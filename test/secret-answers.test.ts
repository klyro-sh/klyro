/**
 * What the clerk does once the owner added a secret that a worker asked for
 * (klyro-sh/klyro#1207), with the real clerk, sessions service, restore,
 * inbox and state file. GitHub, tmux and the two secret stores are fakes.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { egressFile, type EgressFileSecrets } from "../src/egress/session-file.js";
import { EventBus } from "../src/events/bus.js";
import { githubParts } from "../src/github/refs.js";
import { Clerk, type ClerkDeps, ESCALATE_MS } from "../src/pipeline/clerk.js";
import { ClerkStateStore, SENT_RETENTION_MS } from "../src/pipeline/state.js";
import { formatTicketRef, parseTicketRef, type TicketRef } from "../src/refs.js";
import { projectFolderName } from "../src/runtimes/claude-code/transcripts.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { activityFile } from "../src/sessions/activity.js";
import { canaryRecordFile } from "../src/sessions/canary.js";
import { Workspaces } from "../src/sessions/git.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionRestore } from "../src/sessions/restore.js";
import { type ResumeOutcome, SessionService, type SessionServiceDeps } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { deleteWait, recordWait, updateWait } from "../src/sessions/wait.js";
import type { Ticket } from "../src/tickets/model.js";
import { DEFAULT_GATE_SOURCES, DEFAULT_SWITCHES } from "../src/tracks/registry.js";
import { sampleDecision } from "./decision-fixtures.js";
import { entry, FakeEnvironments } from "./egress-serve-fakes.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { EMPTY_SCREEN, TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";
import { FakeClock, offlineTracks, tempDir } from "./helpers.js";

/** What the count of open background shells says: a number, undefined when it cannot be read, or "none" for a runtime without one. */
const shells = vi.hoisted((): { open: number | undefined | "none"; asked: number } => ({ open: 0, asked: 0 }));
vi.mock("../src/runtimes/claude-code/transcripts.js", async (original) => {
  const real = await original<typeof import("../src/runtimes/claude-code/transcripts.js")>();
  return {
    ...real,
    claudeTranscripts: (...args: Parameters<typeof real.claudeTranscripts>) => {
      const { openBackgroundShells: _real, ...source } = real.claudeTranscripts(...args);
      if (shells.open === "none") return source;
      const count = async () => {
        shells.asked += 1;
        return shells.open;
      };
      return { ...source, openBackgroundShells: count };
    },
  };
});
afterEach(() => void Object.assign(shells, { open: 0, asked: 0 }));

const MIN = 60_000;
const TRACK = "acme/app#1";
const TICKET = parseTicketRef("acme/app#12");
const W = SessionService.nameFor("worker", TICKET);
const OPENAI = { secret: "openai", host: "api.example.com" };
const STRIPE = { secret: "stripe", host: "api.stripe.test" };
const iso = (ms: number) => new Date(ms).toISOString();
const NO_BOX = "plain output\n";
const LIMIT = EMPTY_SCREEN.replace(/^/, "Claude usage limit reached; limit will reset at 5pm\n");

const restarted = (what: string) =>
  `Klyro: the owner added the secret ${what}, so Klyro restarted this session with its conversation, and it has the secret now. Processes you started before are gone. Run klyro worker secrets to see how to use it, then carry on where you stopped, and check what already ran before you repeat it.`;
const hasIt = (what: string) => `Klyro: the owner added the secret ${what}, and this session has it. Run klyro worker secrets to see how to use it, then carry on.`;

/** One started worker without secrets, idle with a conversation, and a clerk over it. */
async function world() {
  const dir = await tempDir();
  const home = await tempDir();
  const clock = new FakeClock();
  const live = new Map<string, TmuxSession>();
  const calls: string[] = [];
  const started: NewSessionOptions[] = [];
  const typed: string[] = [];
  /** What the next captures of the screen show, before `screen`; an error fails one. */
  const look: { screen: string | Error; next: Array<string | Error> } = { screen: EMPTY_SCREEN, next: [] };
  /** Runs while the restart waits for the proxy: after its first check, and after it wrote the egress file. */
  const between: { run?: () => Promise<void> | void } = {};
  const activity = async (event: string, more: object = {}) => {
    const last = JSON.parse(await readFile(activityFile(dir, W), "utf8").catch(() => "{}")) as { transcriptPath?: string };
    await writeFile(activityFile(dir, W), JSON.stringify({ at: iso(clock.now()), event, ...(last.transcriptPath === undefined ? {} : { transcriptPath: last.transcriptPath }), ...more }));
  };
  const tmux = {
    newSession: async (options: NewSessionOptions) => {
      calls.push("new");
      started.push(options);
      live.set(options.name, { name: options.name, alive: true, createdAt: "" });
      // The hook of the first message: a turn begins, and it ends the recorded wait.
      await activity("prompt");
      await deleteWait(dir, options.name);
    },
    list: async () => [...live.values()],
    send: async (_name: string, text: string) => void typed.push(text),
    capture: async () => {
      const screen = look.next.shift() ?? look.screen;
      if (screen instanceof Error) throw screen;
      return screen;
    },
    kill: async (name: string) => {
      calls.push("kill");
      return live.delete(name);
    },
    attachCommand: () => [],
  };
  const paths = new Workspaces(() => Promise.reject(new Error("no program runs here")), dir);
  const registry = new SessionRegistry(join(dir, "sessions.json"));
  const environments = new FakeEnvironments();
  const secrets = new FakeSecretStore();
  const service = (allow = [OPENAI.host, STRIPE.host], extra: Partial<SessionServiceDeps> = {}) =>
    new SessionService({
      tmux,
      workspaces: {
        ensureWorktree: async (ref: TicketRef) => {
          const { owner, repo, number } = githubParts(ref);
          const path = paths.worktreePath(ref);
          await mkdir(path, { recursive: true });
          return { repoDir: paths.repoDir(owner, repo), path, branch: `klyro/${number}` };
        },
        removeWorktree: async () => {},
      },
      registry,
      config: parseConfig({ sessions: { sandbox: { whenUnavailable: "guard-only" }, network: { allow, egressProxy: true } } }),
      stateDir: dir,
      clock,
      env: { CLAUDE_CONFIG_DIR: join(home, ".claude") },
      home,
      warn: () => {},
      sandbox: { configDir: "/cfg/klyro", support: async () => ({ ok: true, detail: "said by the test" }) },
      egressPorts: {
        free: async () => true,
        answers: async () => {
          await between.run?.();
          return true;
        },
      },
      secrets: { environments, store: secrets },
      ...extra,
    });
  const svc = service();
  const ticket = { ref: TICKET, title: "t", url: "", closed: false, status: "working", labels: [], blockedBy: [], blockersUnread: 0, askBeforeMerge: false } as unknown as { -readonly [K in keyof Ticket]: Ticket[K] };
  const switches = { ...DEFAULT_SWITCHES };
  const track = () => ({ ref: parseTicketRef(TRACK), title: "track", url: "", closed: false, labelled: true, tickets: [ticket], ticketsTruncated: false, fetchedAt: iso(clock.now()) });
  const registered = () => ({ ref: parseTicketRef(TRACK), addedAt: "2026-12-01T00:00:00.000Z", switches, gateSources: DEFAULT_GATE_SOURCES });
  const restorer = new SessionRestore({
    sessions: svc,
    clock,
    tracks: async () => ({ readAll: async () => [{ entry: registered(), view: { entry: registered(), track: track(), fresh: true } }] as never }),
  });
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const store = new DecisionStore({ dir: join(dir, "decisions"), clock });
  const inbox = new Inbox({
    store,
    passkeys: new PasskeyStore(join(dir, "passkey.json")),
    registry: { list: async () => [] },
    events,
    blindPick: async () => ({ state: "failed", error: "not in tests" }),
    url: "http://localhost:6767/inbox",
    now: () => clock.now(),
    secretRequests: { missing: async () => [], note: async () => "clean" },
  });
  const state = new ClerkStateStore(join(dir, "clerk.json"));
  const github = { down: false };
  const deps = (more: Partial<ClerkDeps> = {}): ClerkDeps => ({
    budgetGuardPercent: 0,
    tracks: { ...offlineTracks, read: async () => ({ fresh: true, track: track() }) as never, setStatus: async () => ({}) as never },
    registry: { list: async () => [registered()] },
    sessions: svc,
    restorer,
    secrets: { environments, store: secrets },
    events,
    pulls: {
      linked: async () => [],
      merge: async () => {},
      closeIssue: async () => {},
      body: async () => "",
      viewer: async () => {
        if (github.down) throw new Error("GitHub is down");
        return "owner";
      },
    },
    state,
    stateDir: dir,
    clock,
    inbox,
    ...more,
  });

  await svc.startWorker(TICKET, { prompt: "go", track: parseTicketRef(TRACK) });
  const record = async () => (await registry.get(W)) ?? expect.fail("no registry record");
  const { cwd } = await record();
  const id = randomUUID();
  const transcriptPath = join(home, ".claude", "projects", projectFolderName(cwd), `${id}.jsonl`);
  await mkdir(dirname(transcriptPath), { recursive: true });
  await writeFile(transcriptPath, `${JSON.stringify({ type: "user", cwd, sessionId: id })}\n`);
  // Its time says when the worker last worked.
  await utimes(transcriptPath, clock.now() / 1000, clock.now() / 1000);
  clock.advance(1000);
  await activity("stop", { transcriptPath });
  clock.advance(1000);
  for (const list of [calls, started]) list.length = 0;

  const ask = async (wanted: typeof OPENAI, name = wanted.secret) => {
    const options = ["added", "decline"].map((option) => ({ id: option, label: option, effect: "x", example: "x" }));
    const posted = sampleDecision({ id: `secret-request-${name}`, track: TRACK, ticket: formatTicketRef(TICKET), session: W, options, recommended: "decline", secretRequest: wanted });
    await inbox.post(posted, { secretRequest: true });
    return `secret-request-${name}`;
  };
  const answer = (decision: string, chosen = "added") => inbox.answer(decision, { chosen, by: "page" });
  /** The signed entry and the value of each. */
  const ready = (...wanted: Array<typeof OPENAI>) => {
    environments.give("prod", ...wanted.map(({ secret, host }) => entry(secret, { hosts: [host] })));
    for (const { secret } of wanted) secrets.data.values.set(secret, `VALUE-${secret}`);
  };
  /** The worker asked for these, and the owner added them. */
  const added = async (...wanted: Array<typeof OPENAI>) => {
    ready(...wanted);
    const ids: string[] = [];
    for (const one of wanted) {
      ids.push(await ask(one));
      await answer(ids.at(-1) ?? "");
    }
    clock.advance(1000);
    return ids;
  };
  const acted = async (decision = "secret-request-openai") => (await store.get(decision)).acted?.chosen;
  const clerk = (more: Partial<ClerkDeps> = {}) => new Clerk(deps(more));
  return {
    dir, clock, live, calls, started, typed, look, between, registry, environments, secrets, service, svc, ticket, switches, restorer, events, store, inbox, state, github,
    activity, record, ask, answer, ready, added, acted, deps, clerk,
    run: (more: Partial<ClerkDeps> = {}) => clerk(more).run(),
    /** Ends this clerk run, and writes its outbox with a second one. */
    settle: async () => {
      clock.advance(MIN);
      return clerk().run();
    },
    prompt: () => started.at(-1)?.command.at(-1),
    failures: async () => (await events.read(parseTicketRef(TRACK))).filter((e) => e.type === "secret-restart-failed"),
    told: async () => (await events.read(parseTicketRef(TRACK))).map((e) => e.type).filter((type) => type.startsWith("worker-")),
    keys: async () => Object.keys((await state.read()).sent).filter((key) => key.startsWith("secret-restart-failed:")),
    egress: async () => JSON.parse(await readFile(egressFile(dir, W), "utf8")) as { secrets?: EgressFileSecrets },
    egressBytes: () => readFile(egressFile(dir, W), "utf8"),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Nothing was stopped, started or typed, and the answer stands. */
async function untouched(w: World, decision?: string) {
  expect(w.calls).toEqual([]);
  expect(w.typed).toEqual([]);
  expect(await w.acted(decision)).toBeUndefined();
}

describe("a worker that waits for a secret the owner added", () => {
  it.each([["ended its turn", false], ["waits with `klyro worker waiting decision`", true]])("is restarted with its conversation once, when it %s", async (_what, waits) => {
    const w = await world();
    if (waits) {
      await recordWait(w.dir, W, { on: "decision", at: w.clock.now(), decision: "secret-request-openai" });
      await updateWait(w.dir, W, (wait) => ({ ...wait, stoppedAt: w.clock.now() }));
    }
    await w.added(OPENAI);
    const report = await w.run();
    expect(w.calls).toEqual(["kill", "new"]);
    expect(w.started[0]?.command).toContain("--resume");
    expect(w.prompt()).toBe(restarted("openai for api.example.com"));
    expect((await w.egress()).secrets).toMatchObject({ environment: "prod", names: ["openai"], hosts: ["api.example.com"] });
    expect(await w.acted()).toBe("added");
    expect(report.actions).toContain(`restart ${W} with the secret openai for api.example.com`);
    await w.settle();
    expect(w.calls).toEqual(["kill", "new"]);
    expect(w.typed).toEqual([]);
    expect(await w.told()).toEqual([]);
    expect(await w.failures()).toEqual([]);
  });

  it("gets one restart for two answers, which names both", async () => {
    const w = await world();
    const ids = await w.added(OPENAI, STRIPE);
    await w.run();
    expect(w.calls).toEqual(["kill", "new"]);
    expect(w.prompt()).toBe(restarted("openai for api.example.com and stripe for api.stripe.test"));
    for (const id of ids) expect(await w.acted(id)).toBe("added");
  });

  const until: Array<[string, (w: World) => unknown, (w: World) => unknown]> = [
    ["a background shell runs", () => (shells.open = 1), () => (shells.open = 0)],
    ["its shells cannot be counted", () => (shells.open = undefined), () => (shells.open = 0)],
    ["text is typed in its box", (w) => (w.look.screen = TYPED_SCREEN), (w) => (w.look.screen = EMPTY_SCREEN)],
    ["its screen shows no box", (w) => (w.look.screen = NO_BOX), (w) => (w.look.screen = EMPTY_SCREEN)],
    ["its screen cannot be read", (w) => (w.look.screen = new Error("tmux is gone")), (w) => (w.look.screen = EMPTY_SCREEN)],
    ["its screen says the usage limit was reached", (w) => (w.look.screen = LIMIT), (w) => (w.look.screen = EMPTY_SCREEN)],
    ["its ticket is held", (w) => (w.ticket.status = "held"), (w) => (w.ticket.status = "working")],
    ["its track is paused", (w) => (w.switches.paused = true), (w) => (w.switches.paused = false)],
    ["GitHub cannot be read", (w) => (w.github.down = true), (w) => (w.github.down = false)],
  ];
  it.each(until)("is left alone in silence while %s, and restarted after", async (_what, begin, end) => {
    const w = await world();
    await w.added(OPENAI);
    await begin(w);
    w.clock.advance(5 * MIN);
    await w.run();
    await untouched(w);
    expect(await w.told()).toEqual([]);
    expect(await w.failures()).toEqual([]);
    await end(w);
    await w.settle();
    expect(w.calls).toEqual(["kill", "new"]);
    expect(await w.acted()).toBe("added");
  });

  const canary = async (w: World, state: string) => writeFile(canaryRecordFile(w.dir, W), JSON.stringify({ version: 1, startedAt: (await w.record()).startedAt, nonce: "0".repeat(16), prompt: "go", state, tries: 1 }));
  const stop = (w: World) => w.activity("stop");
  it.each<[string, (w: World) => unknown, (w: World) => unknown]>([
    ["works", (w) => w.activity("prompt"), stop],
    ["waits on its manager", (w) => w.activity("worker-ask"), stop],
    ["shows a permission menu", (w) => w.activity("notification", { kind: "permission_prompt" }), stop],
    ["has not passed the check of its hooks", (w) => canary(w, "pending"), (w) => canary(w, "passed")],
  ])("is not restarted while it %s, and restarted after", async (_what, begin, end) => {
    const w = await world();
    await w.added(OPENAI);
    await begin(w);
    await w.run();
    await untouched(w);
    expect(await w.failures()).toEqual([]);
    await end(w);
    await w.settle();
    expect(w.calls).toEqual(["kill", "new"]);
    expect(await w.acted()).toBe("added");
  });

  it("is still reported when it waits at a permission menu", async () => {
    const w = await world();
    await w.added(OPENAI);
    await w.activity("notification", { kind: "permission_prompt" });
    w.look.screen = "Do you want to proceed?\n❯ 1. Yes\n  2. No\n";
    w.clock.advance(5 * MIN);
    await w.run();
    await untouched(w);
    expect(await w.told()).toEqual(["worker-waiting"]);
  });

  it("does not wait for shells on a runtime that counts none", async () => {
    const w = await world();
    shells.open = "none";
    await w.added(OPENAI);
    await w.run();
    expect(w.calls).toEqual(["kill", "new"]);
  });

  it("gets no line when the answer came after the run listed the sessions, and the next run restarts it", async () => {
    const w = await world();
    w.ready(OPENAI);
    const id = await w.ask(OPENAI);
    await recordWait(w.dir, W, { on: "decision", at: w.clock.now(), decision: id });
    await updateWait(w.dir, W, (wait) => ({ ...wait, stoppedAt: w.clock.now() }));
    w.clock.advance(5 * MIN);
    const sessions = Object.assign(Object.create(w.svc) as SessionService, {
      list: async () => {
        const listed = await w.svc.list();
        w.clock.advance(1);
        await w.answer(id);
        return listed;
      },
    });
    await w.run({ sessions });
    await untouched(w);
    expect(await w.told()).toEqual([]);
    await w.settle();
    expect(w.calls).toEqual(["kill", "new"]);
  });

  it("gets no line either when the answer came after the clerk read the decisions", async () => {
    const w = await world();
    w.ready(OPENAI);
    const id = await w.ask(OPENAI);
    await recordWait(w.dir, W, { on: "decision", at: w.clock.now(), decision: id });
    await updateWait(w.dir, W, (wait) => ({ ...wait, stoppedAt: w.clock.now() }));
    w.clock.advance(5 * MIN);
    const store = Object.assign(Object.create(w.store) as DecisionStore, {
      list: async (filter?: Parameters<DecisionStore["list"]>[0]) => {
        const listed = await w.store.list(filter);
        if (filter?.status === "answered") await w.answer(id).catch(() => undefined);
        return listed;
      },
    });
    await w.run({ inbox: { store, url: w.inbox.url, post: w.inbox.post.bind(w.inbox), viewOf: w.inbox.viewOf.bind(w.inbox) } });
    await untouched(w);
    expect(await w.told()).toEqual([]);
  });
});

describe("a hold that lasts", () => {
  const LONG = ESCALATE_MS + MIN;
  it.each<[string, (w: World) => unknown, string]>([
    ["a background shell", () => (shells.open = 1), "a background shell of it still runs"],
    ["no input box", (w) => (w.look.screen = NO_BOX), "no input box is on its screen"],
    ["typed text", (w) => (w.look.screen = TYPED_SCREEN), "text is typed in its input box and not sent"],
    ["environments that cannot be read", (w) => (w.environments.failure = new Error("MARKER of the file")), "the environments or the secret store could not be read"],
  ])("is one failed restart for %s, and nothing is stopped", async (_what, begin, reason) => {
    const w = await world();
    const [id] = await w.added(OPENAI);
    await begin(w);
    w.clock.advance(LONG);
    await w.run();
    await untouched(w);
    await w.settle();
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(await w.acted()).toBeUndefined();
    const [failure, ...more] = await w.failures();
    expect(more).toEqual([]);
    expect(failure).toMatchObject({ session: W, ticket: "acme/app#12" });
    expect(failure?.detail).toBe(`${W} was not restarted with the secret openai for api.example.com, which the owner added (${id}): ${reason}. Klyro does not try again; your playbook's item "A worker's request for a secret" says what to do.`);
  });

  it.each<[string, (w: World) => unknown]>([
    ["held ticket", (w) => (w.ticket.status = "held")],
    ["paused track", (w) => (w.switches.paused = true)],
    ["usage limit", (w) => (w.look.screen = LIMIT)],
  ])("is none for a %s", async (_what, begin) => {
    const w = await world();
    await w.added(OPENAI);
    await begin(w);
    w.clock.advance(LONG);
    await w.run();
    await w.settle();
    await untouched(w);
    expect(await w.failures()).toEqual([]);
    expect(await w.keys()).toEqual([]);
  });
});

describe("answers that differ", () => {
  it("restarts with the ready one alone, and tells the manager of the other", async () => {
    const w = await world();
    await w.added(OPENAI, STRIPE);
    w.ready(OPENAI);
    await w.run();
    await w.settle();
    expect(w.calls).toEqual(["kill", "new"]);
    expect(w.prompt()).toBe(restarted("openai for api.example.com"));
    expect(await w.acted("secret-request-openai")).toBe("added");
    expect(await w.acted("secret-request-stripe")).toBeUndefined();
    const failures = await w.failures();
    expect(failures).toHaveLength(1);
    expect(failures[0]?.detail).toContain("stripe for api.stripe.test");
    expect(failures[0]?.detail).not.toContain("openai");
  });

  it("restarts once with both when the session has one already", async () => {
    const w = await world();
    await w.added(OPENAI);
    await w.run();
    await w.store.withdraw(await w.ask(OPENAI, "again"), "not used");
    // The first answer, unmarked as after a clerk that was cut off.
    const file = join(w.dir, "decisions", "secret-request-openai.json");
    const { acted: _acted, ...rest } = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify(rest));
    w.clock.advance(1000);
    await w.activity("stop");
    await w.ask(STRIPE);
    w.ready(OPENAI, STRIPE);
    await w.answer("secret-request-stripe");
    w.calls.length = 0;
    await w.settle();
    expect(w.calls).toEqual(["kill", "new"]);
    expect(w.typed).toEqual([]);
    expect(w.prompt()).toBe(restarted("openai for api.example.com and stripe for api.stripe.test"));
  });
});

describe("a session that has the secret already", () => {
  /** The answer, then a start that looked the secret up. */
  const after = async () => {
    const w = await world();
    await w.added(OPENAI);
    const { start } = (await w.restorer.resumeStart(await w.record())) as { start: Parameters<SessionService["resume"]>[2] };
    w.live.delete(W);
    await w.svc.resume(W, (await w.record()).startedAt, start);
    w.clock.advance(1000);
    await w.activity("stop");
    w.clock.advance(1000);
    w.calls.length = 0;
    return w;
  };

  it("gets one line and no restart", async () => {
    const w = await after();
    await w.run();
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.typed).toEqual([hasIt("openai for api.example.com")]);
    expect(await w.acted()).toBe("added");
  });

  it("gets nothing typed beside text that was typed meanwhile, and the line in the next run", async () => {
    const w = await after();
    // The check reads the empty box, and the send a typed one.
    w.look.next = [EMPTY_SCREEN, EMPTY_SCREEN, TYPED_SCREEN];
    w.look.screen = TYPED_SCREEN;
    const hold = vi.spyOn(w.svc, "idleHold").mockResolvedValueOnce(undefined);
    const report = await w.run();
    hold.mockRestore();
    expect(w.typed).toEqual([]);
    expect(await w.acted()).toBeUndefined();
    expect(report.notes.join()).toContain("not told that it has its secret");
    expect(await w.failures()).toEqual([]);
    w.look.next = [];
    w.look.screen = EMPTY_SCREEN;
    await w.settle();
    expect(w.typed).toEqual([hasIt("openai for api.example.com")]);
    expect(await w.acted()).toBe("added");
  });
});

describe("a ticket that no session works on", () => {
  it.each<[string, (w: World) => unknown]>([
    ["has no live session", (w) => w.live.clear()],
    ["is closed", (w) => Object.assign(w.ticket, { closed: true, status: "done" })],
  ])("gets its answer marked alone when it %s", async (_what, begin) => {
    const w = await world();
    await w.added(OPENAI);
    await begin(w);
    await w.run();
    expect(w.started).toEqual([]);
    expect(w.typed).toEqual([]);
    expect(await w.acted()).toBe("added");
    expect(await w.failures()).toEqual([]);
  });
});

describe("the last look before the kill", () => {
  const changes: Array<[string, (w: World) => unknown, (w: World) => unknown]> = [
    ["text was typed", (w) => (w.look.screen = TYPED_SCREEN), (w) => (w.look.screen = EMPTY_SCREEN)],
    ["a turn began", (w) => w.activity("prompt"), (w) => w.activity("stop")],
    ["the shells could not be counted", () => (shells.open = undefined), () => (shells.open = 0)],
  ];
  it.each(changes)("leaves the worker and its canary record as they are when %s", async (_what, change, back) => {
    const w = await world();
    await w.added(OPENAI);
    const { startedAt } = await w.record();
    const canary = `${JSON.stringify({ version: 1, startedAt, nonce: "0".repeat(16), prompt: "go", state: "passed", tries: 1 })}\n`;
    await writeFile(canaryRecordFile(w.dir, W), canary);
    w.between.run = async () => void (await change(w));
    // A kind that fails closed gets a new canary before the kill.
    const closed = w.service(undefined, { resolveRuntime: (config, id) => ({ ...resolveRuntime(config, id), kind: "codex" }) });
    const restart = vi.spyOn(closed, "restart");
    await w.run({ sessions: closed });
    expect(await restart.mock.results[0]?.value).toEqual({ kind: "not-stalled" });
    await untouched(w);
    expect(await readFile(canaryRecordFile(w.dir, W), "utf8")).toBe(canary);
    // The file names the secret by now, and that proves nothing: the process is the old one.
    expect((await w.egress()).secrets?.names).toEqual(["openai"]);
    expect(await w.failures()).toEqual([]);
    delete w.between.run;
    await back(w);
    await w.settle();
    expect(w.calls).toEqual(["kill", "new"]);
    expect(w.typed).toEqual([]);
    expect(await w.acted()).toBe("added");
  });
});

describe("a secret the start would lack", () => {
  const otherHost = (w: World) => w.environments.give("prod", entry("openai", { hosts: ["eu.example.com"] }), entry("stripe", { hosts: [OPENAI.host] }));
  it.each<[string, (w: World) => unknown, string]>([
    ["its entry was removed", (w) => w.ready(STRIPE), "openai"],
    ["its entry lost the host, which another one has", otherHost, "api.example.com"],
  ])("stops nothing when %s", async (_what, change, named) => {
    const w = await world();
    await w.added(OPENAI);
    await change(w);
    w.environments.answer = { ...w.environments.answer, refused: [{ secret: "hidden-one", why: "its signature does not count" }] } as typeof w.environments.answer;
    const before = await w.egressBytes();
    await w.run();
    await w.settle();
    await untouched(w);
    expect(await w.egressBytes()).toBe(before);
    const failures = await w.failures();
    expect(failures).toHaveLength(1);
    expect(failures[0]?.detail).toContain(named);
    expect(JSON.stringify(await w.events.read(parseTicketRef(TRACK)))).not.toContain("hidden-one");
  });

  it("names no other secret when the entry does not count because of one", async () => {
    const w = await world();
    await w.added(OPENAI);
    w.ready(STRIPE);
    w.environments.answer = { ...w.environments.answer, refused: [{ secret: "openai", why: "the secret stripe has the same variable" }] } as typeof w.environments.answer;
    await w.run();
    await w.settle();
    await untouched(w);
    expect((await w.failures()).map((e) => e.detail)).toEqual([expect.stringContaining(": the entry of openai in prod does not count; the Environments page says why.")]);
    expect(JSON.stringify(await w.events.read(parseTicketRef(TRACK)))).not.toContain("stripe");
  });

  it.each<[string, (w: World) => unknown, string]>([
    ["the entry went", (w) => w.ready(STRIPE), "prod has no entry for openai that counts, or the secret has no value"],
    ["the entry lost the host, which another one has", otherHost, "the entry of openai in prod does not have the host api.example.com"],
    ["the environment went", (w) => (w.environments.answer = { kind: "none" }), "its environment gives it no secret now"],
  ])("stops nothing when %s after the clerk's own look", async (_what, change, reason) => {
    const w = await world();
    await w.added(OPENAI);
    const resumeStart = w.restorer.resumeStart.bind(w.restorer);
    const before = await w.egressBytes();
    await w.run({ restorer: { resumeStart: async (record) => (await change(w), resumeStart(record)) } });
    await w.settle();
    await untouched(w);
    expect(await w.egressBytes()).toBe(before);
    expect((await w.failures()).map((e) => e.detail)).toEqual([expect.stringContaining(`: ${reason}.`)]);
  });

  it("stops nothing when the network does not let a worker reach the host", async () => {
    const w = await world();
    await w.added(OPENAI);
    const narrow = w.service([STRIPE.host]);
    const restorer = { resumeStart: async (record: Parameters<SessionRestore["resumeStart"]>[0]) => {
      const built = await w.restorer.resumeStart(record);
      return "fail" in built || built.start.egress === undefined ? built : { start: { ...built.start, egress: { ...built.start.egress, hosts: [STRIPE.host] } } };
    } };
    const before = await w.egressBytes();
    await w.run({ sessions: narrow, restorer });
    await w.settle();
    await untouched(w);
    expect(await w.egressBytes()).toBe(before);
    expect((await w.failures()).map((e) => e.detail)).toEqual([expect.stringContaining("api.example.com is not in sessions.network.allow")]);
  });
});

describe("a failed restart", () => {
  const failing = (w: World, kind: string): Partial<ClerkDeps> => {
    if (kind === "no start") return { restorer: { resumeStart: async () => ({ fail: "MARKER why" }) } };
    const outcome = { kind, message: "MARKER why" } as ResumeOutcome;
    return { sessions: Object.assign(Object.create(w.svc) as SessionService, { restart: async () => outcome }) };
  };

  it.each(["no start", "prepare-failed", "kill-failed", "tmux-failed"])("is told once and never tried again: %s", async (kind) => {
    const w = await world();
    const [id = ""] = await w.added(OPENAI);
    const more = failing(w, kind);
    let cut = "";
    const write = w.state.write.bind(w.state);
    vi.spyOn(w.state, "write").mockImplementation(async (...args) => {
      await write(...args);
      const text = await readFile(join(w.dir, "clerk.json"), "utf8");
      if (cut === "" && text.includes("secret-restart-failed:")) cut = text;
    });
    await w.run(more);
    // As after a clerk that was cut off right after the failure.
    await writeFile(join(w.dir, "clerk.json"), cut);
    await w.settle();
    w.live.clear();
    await w.settle();
    w.clock.advance(SENT_RETENTION_MS + 24 * 60 * MIN);
    await w.settle();
    await untouched(w);
    const failures = await w.failures();
    expect(failures).toHaveLength(1);
    expect(failures[0]?.detail).toContain(`(${id}): MARKER why.`);
    expect(await w.keys()).toHaveLength(1);
    // What `klyro decision acted` does.
    await w.store.acted(id, "added");
    await w.settle();
    expect(await w.keys()).toEqual([]);
    expect(await w.failures()).toHaveLength(1);
  });

  it("is marked once its ticket is closed", async () => {
    const w = await world();
    await w.added(OPENAI);
    await w.run(failing(w, "kill-failed"));
    Object.assign(w.ticket, { closed: true, status: "done" });
    await w.settle();
    expect(await w.acted()).toBe("added");
  });

  it("is none for a session that is not there any more, or while the sessions lock is held", async () => {
    const w = await world();
    await w.added(OPENAI);
    await w.run(failing(w, "not-gone"));
    await untouched(w);
    const lock = join(w.dir, "sessions.lock");
    await writeFile(lock, `${process.pid}\n`);
    const report = await w.run();
    await untouched(w);
    expect(report.notes.join()).toContain("the sessions lock is held");
    expect(await w.keys()).toEqual([]);
    await rm(lock);
    await w.settle();
    expect(w.calls).toEqual(["kill", "new"]);
    expect(await w.failures()).toEqual([]);
  });

  it("is none when only the record could not be written, or the answer not be marked", async () => {
    const w = await world();
    await w.added(OPENAI);
    const report = await w.run(failing(w, "record-failed"));
    expect(await w.acted()).toBe("added");
    expect(report.notes.filter((note) => note.includes("its record could not be written"))).toHaveLength(1);

    const unmarked = await world();
    await unmarked.added(OPENAI);
    vi.spyOn(unmarked.store, "acted").mockRejectedValueOnce(new Error("disk full"));
    const noted = await unmarked.run();
    expect(unmarked.calls).toEqual(["kill", "new"]);
    expect(noted.notes.filter((note) => note.includes("could not be marked"))).toHaveLength(1);
    expect([...(await w.keys()), ...(await unmarked.keys())]).toEqual([]);
  });
});

describe("an answer the clerk does not act on", () => {
  it("is one that the owner changed to decline before the restart", async () => {
    const w = await world();
    const [id = ""] = await w.added(OPENAI);
    await w.run({ restorer: { resumeStart: async (record) => (await w.answer(id, "decline"), w.restorer.resumeStart(record)) } });
    expect(w.calls).toEqual([]);
    expect(await w.acted()).toBeUndefined();
    expect(await w.failures()).toEqual([]);
  });

  it("is decline, whose event is the manager's as before, while the one for added asks nothing of it", async () => {
    const w = await world();
    w.ready(OPENAI, STRIPE);
    const declined = await w.ask(OPENAI);
    await w.answer(declined, "decline");
    w.clock.advance(1000);
    await w.run();
    await untouched(w);
    await w.answer(await w.ask(STRIPE));
    const details = (await w.events.read(parseTicketRef(TRACK))).filter((e) => e.type === "decision-answered").map((e) => e.detail);
    expect(details[0]).toContain(`klyro decision acted ${declined} decline`);
    expect(details[1]).toContain("Klyro's clerk restarts the worker");
    expect(details[1]).not.toContain("klyro decision acted");
  });
});

describe("a dry run", () => {
  it("says what it would do and changes nothing", async () => {
    const w = await world();
    await w.added(OPENAI, STRIPE);
    w.ready(OPENAI);
    const before = [await w.egressBytes(), JSON.stringify(await w.events.read(parseTicketRef(TRACK)))];
    const { actions } = await w.run({ dryRun: true });
    expect(actions).toContain(`would restart ${W} with the secret openai for api.example.com`);
    expect(actions.join("\n")).toContain(`would tell the manager of ${TRACK} that ${W} was not restarted with the secret stripe for api.stripe.test`);
    await untouched(w);
    await untouched(w, "secret-request-stripe");
    expect([await w.egressBytes(), JSON.stringify(await w.events.read(parseTicketRef(TRACK)))]).toEqual(before);
    expect(await w.keys()).toEqual([]);
  });
});
