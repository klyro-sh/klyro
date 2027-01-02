/**
 * The secrets of a worker at its start, restore and restart, and the workers
 * that never run beside a session with secrets (klyro-sh/klyro#327). The stores
 * are stubs, and no test here binds or asks a port.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { After } from "../src/clock.js";
import { type KlyroConfig, parseConfig } from "../src/config.js";
import { parseAllowlist } from "../src/egress/allowlist.js";
import type * as SessionFile from "../src/egress/session-file.js";
import { egressFile, type EgressFileSecrets, readEgressFile } from "../src/egress/session-file.js";
import type { EnvironmentSecret } from "../src/environments/store.js";
import { githubParts } from "../src/github/refs.js";
import { parseTicketRef, type TicketRef } from "../src/refs.js";
import { projectFolderName } from "../src/runtimes/claude-code/transcripts.js";
import { type KnownRuntime, resolveRuntime } from "../src/runtimes/index.js";
import { activityFile } from "../src/sessions/activity.js";
import { Workspaces } from "../src/sessions/git.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionRestore } from "../src/sessions/restore.js";
import { settingsFile } from "../src/sessions/sandbox.js";
import { launchRecordFile, type ResumeStart, SessionService, type SessionServiceDeps, type StartOptions } from "../src/sessions/service.js";
import { withoutWorkersOutside } from "../src/sessions/session-secrets.js";
import { type NewSessionOptions, TMUX_SOCKET, type TmuxSession } from "../src/sessions/tmux.js";
import type { Track } from "../src/tickets/model.js";
import { entry, FakeEnvironments, part, put } from "./egress-serve-fakes.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, tempDir } from "./helpers.js";

vi.mock("../src/egress/session-file.js", async (original) => {
  const real = await original<typeof SessionFile>();
  return { ...real, readEgressFile: vi.fn(real.readEgressFile) };
});

const TRACK = parseTicketRef("Acme/App#1");
const TICKET = parseTicketRef("Acme/App#12");
const OTHER_TICKET = parseTicketRef("Acme/App#13");
const W = SessionService.nameFor("worker", TICKET);
const OTHER = SessionService.nameFor("worker", OTHER_TICKET);
const PORT = 26_500;
const VALUE = "VALUE-MARKER-9f3Q";
const RUN = Date.UTC(2026, 11, 10, 11, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const exists = (file: string) => stat(file).then(() => true, () => false);

const UNREADABLE = "Klyro cannot read its secret store, so this worker does not start without the secrets of prod; `klyro secret list` says why";
const UNTOLD = "no secrets: Klyro could not tell which workers run";
const outsideNote = (name: string) => `no secrets while ${name} runs, since its network does not go through Klyro's proxy; stop it, then start this worker again`;
const unrecordedNote = (name: string) => `no secrets while ${name} runs, since its network does not go through Klyro's proxy; end it with tmux -L ${TMUX_SOCKET} kill-session -t ${name}`;
const refusal = (name: string) => `${name} has secrets, and this worker's network would not go through Klyro's proxy; run klyro session stop ${name} first`;

/** What the part says of the two secrets every world has at first. */
const PART: EgressFileSecrets = { environment: "prod", track: "acme/app#1", repo: "acme/app", names: ["openai", "stripe"], hosts: ["api.example.com", "api.stripe.test"] };
const TWO = [entry("stripe", { hosts: ["api.example.com", "api.stripe.test"] }), entry("openai")];

interface Options {
  readonly on?: boolean;
  /** Config beside the network's. */
  readonly config?: Record<string, unknown>;
  readonly sessions?: Record<string, unknown>;
  readonly sandboxed?: boolean;
  readonly extra?: Partial<SessionServiceDeps>;
}

/** Codex as the config names it, without what it asks the machine before a start. */
const runtimes = (config: KlyroConfig, id: string): KnownRuntime => {
  const { prepareSession: _none, ...runtime } = resolveRuntime(config, id);
  return runtime;
};

const CODEX: Options = { config: { runtimes: { cx: { kind: "codex" } } }, sessions: { worker: { runtime: "cx", allowPreviewRuntime: true } } };

async function world() {
  const stateDir = await tempDir();
  const home = await tempDir();
  const clock = new FakeClock();
  const live = new Map<string, TmuxSession>();
  const calls: unknown[] = [];
  const warned: string[] = [];
  const tmux = {
    newSession: async (options: NewSessionOptions) => {
      calls.push(["new", options]);
      live.set(options.name, { name: options.name, alive: true, createdAt: "" });
    },
    list: async () => [...live.values()],
    send: async () => {},
    capture: async (name: string) => `screen of ${name}\n`,
    kill: async (name: string) => {
      calls.push(["kill", name]);
      return live.delete(name);
    },
    attachCommand: () => [],
  };
  const paths = new Workspaces(() => Promise.reject(new Error("no program runs here")), stateDir);
  const registry = new SessionRegistry(join(stateDir, "sessions.json"));
  const environments = new FakeEnvironments();
  const store = new FakeSecretStore();
  for (const name of ["openai", "stripe"]) store.data.values.set(name, `${VALUE}-${name}`);
  environments.give("prod", ...TWO);
  let ensured = 0;
  let port = PORT;
  const service = ({ on = true, config = {}, sessions = {}, sandboxed = true, extra = {} }: Options = {}) =>
    new SessionService({
      tmux,
      workspaces: {
        ensureWorktree: async (ref: TicketRef) => {
          ensured++;
          const { owner, repo, number } = githubParts(ref);
          const path = paths.worktreePath(ref);
          await mkdir(path, { recursive: true });
          return { repoDir: paths.repoDir(owner, repo), path, branch: `klyro/${number}` };
        },
        removeWorktree: async () => {},
      },
      registry,
      config: parseConfig({ ...config, sessions: { sandbox: { whenUnavailable: "guard-only" }, ...sessions, network: { allow: ["api.example.com", "api.stripe.test"], egressProxy: on } } }),
      stateDir,
      clock,
      env: { CLAUDE_CONFIG_DIR: join(home, ".claude") },
      home,
      warn: (message) => void warned.push(message),
      sandbox: { configDir: "/cfg/klyro", support: async () => ({ ok: sandboxed, detail: "said by the test" }) },
      egressPorts: { free: async (candidate) => candidate === port, answers: async () => true },
      resolveRuntime: runtimes,
      secrets: { environments, store },
      ...extra,
    });
  const svc = service();
  const restore = (sessions = svc) =>
    new SessionRestore({
      sessions,
      clock,
      tracks: async () => ({
        readAll: async () => {
          const ticket = (ref: TicketRef) => ({ ref, title: "t", url: "", closed: false, status: "working", labels: [], blockedBy: [], blockersUnread: 0, askBeforeMerge: false });
          const track = { ref: TRACK, title: "track", url: "", closed: false, labelled: true, tickets: [ticket(TICKET), ticket(OTHER_TICKET)], ticketsTruncated: false } as unknown as Track;
          return [{ entry: { ref: TRACK, addedAt: "2026-12-01T00:00:00.000Z", switches: {} }, view: { entry: { ref: TRACK, addedAt: "", switches: {} }, track, fresh: true } }] as never;
        },
      }),
    });
  const egress = async (name = W) => JSON.parse(await readFile(egressFile(stateDir, name), "utf8")) as { port: number; token: string; secrets?: EgressFileSecrets };
  const start = (options: StartOptions = {}, from = svc) => from.startWorker(TICKET, { prompt: "go", track: TRACK, ...options });
  /** Starts the other worker on a port of its own. */
  const startOther = async (from: SessionService) => {
    port = PORT + 1;
    await from.startWorker(OTHER_TICKET, { prompt: "go", track: TRACK });
    port = PORT;
  };
  /** Gives the started worker a conversation, stalled on an API error. */
  const converse = async () => {
    const { cwd } = (await registry.get(W)) ?? expect.fail("no registry record");
    const id = randomUUID();
    const transcriptPath = join(home, ".claude", "projects", projectFolderName(cwd), `${id}.jsonl`);
    await mkdir(dirname(transcriptPath), { recursive: true });
    await writeFile(transcriptPath, `${JSON.stringify({ type: "user", cwd, sessionId: id })}\n`);
    clock.advance(1000);
    await writeFile(activityFile(stateDir, W), JSON.stringify({ at: iso(clock.now()), event: "stop-failure", error: "overloaded", retries: 3, runAt: iso(RUN), transcriptPath }));
    calls.length = 0;
  };
  /** A real restore of the worker, whose tmux session is gone. */
  const restored = async (sessions = svc, dryRun = false) => {
    live.delete(W);
    return restore(sessions).run({ dryRun });
  };
  const resumeStart = async (sessions = svc): Promise<ResumeStart> => {
    const built = await restore(sessions).resumeStart((await registry.get(W)) ?? expect.fail("no registry record"));
    return "start" in built ? built.start : expect.fail(`no start: ${built.fail}`);
  };
  return { stateDir, home, clock, live, calls, warned, tmux, registry, environments, store, service, svc, egress, start, startOther, converse, restored, resumeStart, ensured: () => ensured, file: egressFile(stateDir, W) };
}
type World = Awaited<ReturnType<typeof world>>;

const environmentsFail = (w: World) => {
  w.environments.failure = new Error("the store's own text");
};
const storeFails = (w: World) => {
  w.store.readAll = async () => {
    throw new Error(`it held ${VALUE}`);
  };
};

async function nothingStarted(w: World) {
  expect(w.ensured()).toBe(0);
  expect(await exists(w.file)).toBe(false);
  expect(w.calls).toEqual([]);
  expect(await w.registry.list()).toEqual([]);
}

describe("a start", () => {
  it("writes the part, and nothing else differs from a start without an environment", async () => {
    const w = await world();
    const seen = async () => ({
      view: await w.start(),
      settings: await readFile(settingsFile(w.stateDir, W), "utf8"),
      launch: await readFile(launchRecordFile(w.stateDir, W), "utf8"),
      record: await w.registry.get(W),
      calls: JSON.stringify(w.calls.splice(0)),
    });
    w.environments.answer = { kind: "none" };
    const without = await seen();
    expect(await w.egress()).not.toHaveProperty("secrets");
    await w.svc.stop(W);
    w.calls.length = 0;
    w.environments.give("prod", ...TWO);
    const given = await seen();
    expect(given).toEqual(without);
    expect(given.view.notes).toEqual([]);
    expect((await w.egress()).secrets).toEqual(PART);
    expect(w.environments.asked).toEqual(["acme/app#1 acme/app", "acme/app#1 acme/app"]);
    expect(JSON.stringify([given, await w.egress(), w.warned])).not.toContain(VALUE);
  });

  it("asks nothing for a session that cannot use the proxy or has no track, and gives no note", async () => {
    const cases: ReadonlyArray<readonly [string, Options, StartOptions]> = [
      ["no track", {}, {}],
      ["the setting off", { on: false }, { track: TRACK }],
      ["no sandbox", { sandboxed: false }, { track: TRACK }],
      ["Codex", CODEX, { track: TRACK }],
    ];
    for (const [what, options, start] of cases) {
      const w = await world();
      const support = vi.fn(async () => ({ ok: options.sandboxed ?? true, detail: "said by the test" }));
      const view = await w.service({ ...options, extra: { sandbox: { configDir: "/cfg/klyro", support } } }).startWorker(TICKET, { prompt: "go", ...start });
      expect(view.notes, what).toEqual([]);
      expect(w.environments.asked, what).toEqual([]);
      expect(w.store.data.reads, what).toBe(0);
      if (what === "Codex") expect(support).toHaveBeenCalledTimes(1);
      if (what === "no track") expect(await w.egress()).not.toHaveProperty("secrets");
      else expect(await exists(w.file), what).toBe(false);
    }
  });

  it("gives no part and no note without a binding, also beside a worker outside the proxy and with a relative CLAUDE_CONFIG_DIR", async () => {
    const w = await world();
    w.environments.answer = { kind: "none" };
    await w.startOther(w.service({ on: false }));
    const { notes } = await w.start({}, w.service({ extra: { env: { CLAUDE_CONFIG_DIR: "relative" } } }));
    expect(notes).toEqual([]);
    expect(await w.egress()).not.toHaveProperty("secrets");
    expect(w.store.data.reads).toBe(0);
  });

  it("notes a refused binding, a refused entry, an entry without a value and a host outside the list", async () => {
    const w = await world();
    w.environments.answer = { kind: "refused", why: "the binding does not count", binding: { kind: "track", target: "acme/app#1" }, environment: "prod" };
    expect((await w.start()).notes).toEqual(["no secrets: the binding does not count"]);
    expect(await w.egress()).not.toHaveProperty("secrets");
    await w.svc.stop(W);

    const refused = [{ secret: "old", why: "it is not signed" }];
    const answer = (secrets: EnvironmentSecret[]) => ({ kind: "environment", name: "prod", binding: { kind: "track", target: "acme/app#1" }, secrets, refused, commands: [], refusedCommands: [] }) as const;
    w.environments.answer = answer([]);
    expect((await w.start()).notes).toEqual(["no secret old: it is not signed"]);
    expect(await w.egress()).not.toHaveProperty("secrets");
    expect(w.store.data.reads).toBe(0);
    await w.svc.stop(W);

    w.environments.answer = answer([entry("openai", { hosts: ["*.example.com", "closed.test"], wildcard: true }), entry("empty")]);
    expect((await w.start()).notes).toEqual([
      "no secret old: it is not signed",
      "*.example.com of secret openai is not in sessions.network.allow",
      "closed.test of secret openai is not in sessions.network.allow",
      "secret empty has no value; store one with klyro secret set empty",
    ]);
    expect((await w.egress()).secrets).toMatchObject({ names: ["empty", "openai"], hosts: ["*.example.com", "api.example.com", "closed.test"] });
  });

  it.each([
    ["the environments cannot be read", environmentsFail, "the store's own text"],
    ["the secret store fails", storeFails, UNREADABLE],
    ["the part is too large", (w: World) => w.environments.give("prod", entry("openai", { hosts: Array.from({ length: 900 }, (_, i) => `h${i}.${"a".repeat(60)}.${"b".repeat(60)}.test`) })), "too long for one session's egress file"],
  ] as const)("makes nothing when %s", async (_what, spoil, message) => {
    const w = await world();
    spoil(w);
    const error = await w.start().catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(message);
    expect(`${(error as Error).stack} ${String((error as Error).cause)} ${w.warned.join()}`).not.toContain(VALUE);
    await nothingStarted(w);
  });

  it("makes nothing when the store has not answered after 30 seconds, and ends the limit once it has", async () => {
    const w = await world();
    const limits: number[] = [];
    let ended = 0;
    const late: After = (ms, fn) => {
      limits.push(ms);
      queueMicrotask(fn);
      return () => {};
    };
    const store = { readAll: () => new Promise<never>(() => {}) };
    await expect(w.start({}, w.service({ extra: { secrets: { environments: w.environments, store, after: late } } }))).rejects.toThrow(UNREADABLE);
    expect(limits).toEqual([30_000]);
    await nothingStarted(w);
    await w.start({}, w.service({ extra: { secrets: { environments: w.environments, store: w.store, after: () => () => void ended++ } } }));
    expect(ended).toBe(1);
  });

  it.each([["relative/folder", "is a relative path"], ["/a/*/b", "holds a character that deny rules read as a pattern"]])("gives no part with CLAUDE_CONFIG_DIR %s, and does not read the store", async (folder, why) => {
    const w = await world();
    const { notes } = await w.start({}, w.service({ extra: { env: { CLAUDE_CONFIG_DIR: folder } } }));
    expect(notes).toEqual([`no secrets: CLAUDE_CONFIG_DIR ${why}`]);
    expect(await w.egress()).not.toHaveProperty("secrets");
    expect(w.store.data.reads).toBe(0);
  });
});

it("an entry covers a wildcard host only when it covers all of its names, on port 443", () => {
  const covers = (list: string[]) => parseAllowlist(list).allowsBelow(".a.example.com", 443);
  expect([["*.example.com"], ["*.a.example.com:443"], ["*.a.example.com"]].map(covers)).toEqual([true, true, true]);
  expect([["a.example.com"], ["x.a.example.com"], ["*.b.a.example.com"], ["*.example.com:8443"], ["*.le.com"]].map(covers)).toEqual([false, false, false, false, false]);
});

it("the sessions lock is free while the store is read, at a start and at a restore", async () => {
  const w = await world();
  const stopped: string[] = [];
  const readAll = w.store.readAll.bind(w.store);
  w.store.readAll = async () => {
    if (w.live.has(OTHER)) stopped.push((await w.svc.stop(OTHER)).record.name);
    return readAll();
  };
  const plain = w.service({ extra: { secrets: { environments: { forTicket: async () => ({ kind: "none" }) }, store: w.store } } });
  await w.startOther(plain);
  await w.start();
  await w.converse();
  await w.startOther(plain);
  expect(await w.restored()).toMatchObject({ restored: [{ session: W }], failed: [] });
  expect(stopped).toEqual([OTHER, OTHER]);
});

describe("a restore", () => {
  it("writes the part of now, and keeps the port and the token", async () => {
    const w = await world();
    await w.start();
    await w.converse();
    const { port, token } = await w.egress();
    const steps: ReadonlyArray<readonly [EnvironmentSecret[], string[] | undefined]> = [
      [[...TWO, entry("added")], ["added", "openai", "stripe"]],
      [[entry("openai")], ["openai"]],
      [[], undefined],
    ];
    for (const [secrets, names] of steps) {
      w.environments.give("prod", ...secrets);
      expect(await w.restored()).toMatchObject({ restored: [{ session: W }], failed: [] });
      const now = await w.egress();
      expect(now).toMatchObject({ port, token });
      expect(now.secrets?.names).toEqual(names);
      await w.converse();
    }
    expect(w.warned).toEqual([`${W}: secret added has no value; store one with klyro secret set added`]);
    w.environments.give("prod", ...TWO);
    await w.restored();
    expect((await w.egress()).secrets).toEqual(PART);
    await w.converse();
    w.environments.answer = { kind: "none" };
    await w.restored();
    expect(await w.egress()).not.toHaveProperty("secrets");
  });

  it.each([
    ["the environments", environmentsFail, "the store's own text"],
    ["the secret store", storeFails, UNREADABLE],
  ] as const)("and a restart start and kill nothing when %s cannot be read, and give the reason", async (_what, spoil, reason) => {
    const w = await world();
    await w.start();
    await w.converse();
    spoil(w);
    // The watchdog builds its restart from this too, before it kills anything.
    expect(await w.svc.launchCurrent((await w.registry.get(W))!).catch((e: Error) => e.message)).toBe(reason);
    for (const dryRun of [true, false]) expect(await w.restored(w.svc, dryRun)).toMatchObject({ restored: [], failed: [{ session: W, reason }] });
    expect(w.calls).toEqual([]);
  });

  it("as a dry run looks the secrets up and writes nothing", async () => {
    const w = await world();
    await w.start();
    await w.converse();
    const before = await readFile(w.file, "utf8");
    w.environments.give("prod", entry("added"));
    w.environments.asked.length = 0;
    expect(await w.restored(w.svc, true)).toMatchObject({ restored: [{ session: W }], failed: [] });
    expect(w.environments.asked).toHaveLength(1);
    expect(await readFile(w.file, "utf8")).toBe(before);
    expect(w.calls).toEqual([]);
  });
});

/** The machine cannot read the other session's egress file, as with too many open files. */
const otherUnreadable = async () => {
  const { readEgressFile: real } = await vi.importActual<typeof SessionFile>("../src/egress/session-file.js");
  vi.mocked(readEgressFile).mockImplementation((stateDir, session) =>
    session === OTHER ? Promise.reject(Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" })) : real(stateDir, session),
  );
  return () => void vi.mocked(readEgressFile).mockImplementation(real);
};

/** Changes the launch record of the other worker. */
const editLaunch = async (w: World, change: Record<string, unknown>) => {
  const file = launchRecordFile(w.stateDir, OTHER);
  await writeFile(file, JSON.stringify({ ...(JSON.parse(await readFile(file, "utf8")) as object), ...change }));
};

describe("a worker outside the proxy", () => {
  const codexToo = (w: World) => w.service({ config: { runtimes: { cx: { kind: "codex" } } } });
  /** What makes the other worker, whose start is a good one on Codex unless it says otherwise, one outside. */
  const outside: ReadonlyArray<readonly [what: string, make: (w: World) => Promise<unknown>, note?: string]> = [
    ["names Claude Code in its launch record", (w) => rm(launchRecordFile(w.stateDir, OTHER)).then(() => w.live.delete(OTHER)).then(() => w.registry.remove(OTHER)).then(() => w.startOther(w.service({ on: false })))],
    ["has no launch record", (w) => rm(launchRecordFile(w.stateDir, OTHER))],
    ["has a launch record that does not parse", (w) => writeFile(launchRecordFile(w.stateDir, OTHER), "{")],
    ["has no sandbox", (w) => editLaunch(w, { sandbox: false })],
    ["names a runtime that is not in the config", (w) => editLaunch(w, { runtime: "gone" })],
    ["names Codex with the command line of Claude Code", (w) => editLaunch(w, { argv: ["claude", "--name", OTHER] })],
    ["has no registry record", (w) => w.registry.remove(OTHER), unrecordedNote(OTHER)],
  ];

  it.each(outside.map(([what, make, note = outsideNote(OTHER)]) => [what, make, note] as const))("that %s keeps a start from its secrets, and a restore takes them out", async (_what, make, note) => {
    const w = await world();
    const svc = codexToo(w);
    await w.start({}, svc);
    await w.converse();
    expect((await w.egress()).secrets).toEqual(PART);
    await w.startOther(w.service(CODEX));
    // Its record is changed as an older or broken one would be; for a start outside the proxy the part must not stand.
    const { secrets, ...without } = await w.egress();
    await writeFile(w.file, JSON.stringify(without));
    await make(w);
    await writeFile(w.file, JSON.stringify({ ...without, secrets }));
    expect(await w.restored(svc)).toMatchObject({ restored: [{ session: W }], failed: [] });
    expect(await w.egress()).not.toHaveProperty("secrets");
    expect(w.warned).toEqual([`${W}: ${note}`]);

    await svc.stop(W);
    expect((await w.start({}, svc)).notes).toEqual([note]);
    expect(await w.egress()).not.toHaveProperty("secrets");
  });

  it("is none that ended, no manager, none with a good egress file and none on Codex in its sandbox", async () => {
    const w = await world();
    const svc = codexToo(w);
    w.live.set("klyro-worker-ended", { name: "klyro-worker-ended", alive: false, createdAt: "" });
    w.live.set("klyro-manager-m", { name: "klyro-manager-m", alive: true, createdAt: "" });
    for (const other of [w.svc, w.service(CODEX)]) {
      await w.startOther(other);
      expect((await w.start({}, svc)).notes).toEqual([]);
      expect((await w.egress()).secrets).toEqual(PART);
      await svc.stop(W);
      await svc.stop(OTHER);
    }
  });

  it("cannot be ruled out when tmux fails after the start's first reads", async () => {
    const w = await world();
    const list = w.tmux.list;
    const readAll = vi.spyOn(w.tmux, "list");
    // The check that it does not run already, and the count of the workers.
    readAll.mockImplementationOnce(list).mockImplementationOnce(list).mockRejectedValueOnce(new Error("no answer"));
    expect((await w.start()).notes).toEqual([UNTOLD]);
    expect(await w.egress()).not.toHaveProperty("secrets");
  });

  it("cannot be ruled out when the registry or another session's file cannot be read", async () => {
    const w = await world();
    await w.startOther(w.svc);
    const readable = await otherUnreadable();
    const { notes } = await w.start();
    readable();
    expect(notes).toEqual([UNTOLD]);
    expect(await w.egress()).not.toHaveProperty("secrets");

    const registry = { list: () => Promise.reject(new Error("no answer")), get: async () => undefined };
    const found = { secrets: PART, notes: ["an earlier note"] };
    expect(await withoutWorkersOutside({ stateDir: w.stateDir, tmux: w.tmux, registry }, W, found, () => expect.fail("no runtime is asked for"))).toEqual({ notes: ["an earlier note", UNTOLD] });
  });
});

describe("while another session has secrets", () => {
  /** The other session with a part and a record. */
  const beside = async (w: World) => {
    await w.startOther(w.svc);
    expect((await w.egress(OTHER)).secrets).toEqual(PART);
  };
  const outsiders: ReadonlyArray<readonly [string, Options]> = [["the setting off", { on: false }], ["no sandbox", { sandboxed: false }]];

  it.each(outsiders)("a worker with %s is refused at a start, also once tmux no longer has the other", async (_what, options) => {
    const w = await world();
    await beside(w);
    const made = w.ensured();
    for (const gone of [false, true]) {
      if (gone) w.live.delete(OTHER);
      await expect(w.start({}, w.service(options))).rejects.toThrow(refusal(OTHER));
      expect(w.ensured()).toBe(made);
      expect(w.live.has(W)).toBe(false);
    }
  });

  it.each(outsiders)("a worker with %s is refused at a restore and a restart, which kills nothing", async (_what, options) => {
    const w = await world();
    const svc = w.service(options);
    await w.start({}, svc);
    await w.converse();
    const start = await w.resumeStart(svc);
    await put(w.stateDir, OTHER, JSON.stringify({ version: 1, port: PORT + 1, token: "t".repeat(43), hosts: [], secrets: PART }));
    await w.registry.put({ name: OTHER, role: "worker", ref: "acme/app#13", cwd: "/w", startedAt: iso(RUN) });
    w.live.set(OTHER, { name: OTHER, alive: true, createdAt: "" });
    const { startedAt } = (await w.registry.get(W))!;
    expect(await svc.restart(W, startedAt, RUN, start)).toEqual({ kind: "prepare-failed", message: refusal(OTHER) });
    expect(w.live.has(W)).toBe(true);
    expect(await w.restored(svc)).toMatchObject({ restored: [], failed: [{ session: W, reason: refusal(OTHER) }] });
    expect(w.calls).toEqual([]);
  });

  it("a worker on Codex in its sandbox starts, and is restored", async () => {
    const w = await world();
    await beside(w);
    const svc = w.service(CODEX);
    await w.start({}, svc);
    expect(w.live.has(W)).toBe(true);
    const { startedAt, cwd } = (await w.registry.get(W)) ?? expect.fail("no registry record");
    const { argv, settingsSha256 } = JSON.parse(await readFile(launchRecordFile(w.stateDir, W), "utf8")) as Pick<ResumeStart, "argv" | "settingsSha256">;
    w.live.delete(W);
    expect(await svc.resume(W, startedAt, { runtime: "cx", argv, launchArgv: argv, settingsSha256, cwd, env: {}, prompt: "go on" })).toMatchObject({ kind: "started" });
  });

  it("a worker outside the proxy is refused beside a file that the machine cannot read", async () => {
    const w = await world();
    await beside(w);
    const readable = await otherUnreadable();
    const error = await w.start({}, w.service({ on: false })).catch((e: unknown) => e as Error);
    readable();
    expect((error as Error).message).toBe(refusal(OTHER));
    expect(w.live.has(W)).toBe(false);
  });

  it("a worker with a part of its own earlier run alone starts, and that file is gone", async () => {
    const w = await world();
    await put(w.stateDir, W, JSON.stringify({ version: 1, port: PORT, token: "t".repeat(43), hosts: [], secrets: PART }));
    await w.start({}, w.service({ on: false }));
    expect(await exists(w.file)).toBe(false);
  });

  it("a left file without a record is the janitor's, and a manager starts all the same", async () => {
    const w = await world();
    await put(w.stateDir, OTHER, JSON.stringify({ version: 1, port: PORT + 1, token: "t".repeat(43), hosts: [], secrets: part() }));
    const off = w.service({ on: false });
    await expect(w.start({}, off)).rejects.toThrow(`${OTHER} has secrets, and this worker's network would not go through Klyro's proxy; the janitor removes what is left of it`);
    await off.startManager(TRACK);
  });
});
