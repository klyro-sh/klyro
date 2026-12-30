/**
 * A failure of CI on `main` reaches a triage session or the owner
 * (klyro-sh/klyro#856), through the clerk the CLI builds, over a fake GitHub, a
 * fake tmux and real files. test/main-failure.test.ts holds how CI files it.
 */
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type ContextDeps, createClerk } from "../src/context.js";
import { DecisionStore } from "../src/decisions/store.js";
import { appendBudget } from "../src/github/budget.js";
import { giveMainFailures, type MainFailureDeps } from "../src/pipeline/main-failure.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { activityFile } from "../src/sessions/activity.js";
import { MACOS_NOTE } from "../src/tracks/failure-report.js";
import { tracksFile } from "../src/tracks/registry.js";
import { TrackService } from "../src/tracks/service.js";
import { recordTriageStart, recordTriageStartForFailures, TRIAGE_SESSION } from "../src/triage-cost.js";
import { GATE_OFF_PROMPT } from "../src/triage-start.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeGitHub, type FakeComment, type FakeIssue, type FakePull } from "./fake-github.js";
import { EMPTY_SCREEN, MENU_SCREEN, TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** While set, no write of main-failures.json succeeds. */
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("../src/fsutil.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/fsutil.js")>();
  return {
    ...original,
    writeFileAtomic: async (...args: Parameters<typeof original.writeFileAtomic>) => {
      if (disk.full && args[0].endsWith("main-failures.json")) throw new Error("ENOSPC");
      return original.writeFileAtomic(...args);
    },
  };
});
beforeEach(() => {
  disk.full = false;
});

const ISSUE = "o/K#5";
const KEY = "main-failure:o/k#5";
const BOT = "github-actions[bot]";
const HOUR = 60 * 60_000;
const MIN = 1 / 60;
const MARK = "MARKER";
const TRUST = "Do you trust the files in this folder?\n\n ❯ 1. Yes, I trust this folder\n   2. No, exit\n\n Enter to confirm";
const LIST = "GET /repos/o/K/issues";

async function world(options: { live?: boolean; issue?: Partial<FakeIssue>; self?: Record<string, unknown>; bare?: boolean } = {}) {
  const gh = new FakeGitHub();
  const paths = await tempPaths();
  const clock = new FakeClock();
  const start = clock.now();
  await mkdir(dirname(paths.configFile), { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  const configure = (self: Record<string, unknown> = {}) => writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", selfImprovement: { repo: "o/K", fixes: "prs", ...self } }));
  await configure(options.self);
  const at = (name: string) => join(paths.stateDir, name);
  const addIssue = (ref: string, fields: Partial<FakeIssue> = {}) => gh.addIssue(ref, { title: `CI failed on main: ${MARK}`, body: MARK, author: BOT, labels: ["klyro:new"], ...fields });
  const issue = options.bare === true ? undefined : addIssue(ISSUE, options.issue);

  const hook: { before?: ((op: string) => Response | void) | undefined } = {};
  const calls: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const op = path === "/graphql" ? (/(?:query|mutation)\s+(\w+)/.exec(JSON.parse(String(init?.body)).query)?.[1] ?? "") : `${init?.method ?? "GET"} ${path}`;
    calls.push(op);
    return hook.before?.(op) ?? gh.fetch(input, init);
  }) as typeof globalThis.fetch;

  const tmux = { live: options.live === true, screen: EMPTY_SCREEN, startFails: false };
  /** What gh answers about the owner's push right. */
  const push = { answer: { stdout: "true\n" } as { stdout?: string; code?: number; stderr?: string } };
  const messages: string[] = [];
  const prompts: string[] = [];
  const { run } = fakeRunner((program, args) => {
    if (program === "gh") return args.some((a) => a.includes("permissions.push")) ? push.answer : undefined;
    if (program !== "tmux") return undefined;
    if (args.includes("list-panes")) return tmux.live ? { stdout: `${TRIAGE_SESSION}|0||1\n` } : { code: 1, stderr: "no server running" };
    if (args.includes("new-session")) {
      if (tmux.startFails) return { code: 1, stderr: "no space for a new pane" };
      tmux.live = true;
      prompts.push(args.join(" "));
    }
    if (args.includes("capture-pane")) return { stdout: tmux.screen };
    if (args.includes("set-buffer")) messages.push(args.at(-1) ?? "");
    return { code: 0 };
  });
  const deps = { env: { GITHUB_TOKEN: "t", CLAUDE_CONFIG_DIR: paths.stateDir }, paths, clock, run, github: { fetch, throttle: false } } as ContextDeps;
  const state = new ClerkStateStore(at("clerk.json"));
  const store = new DecisionStore({ dir: at("decisions"), clock });
  const file = at("main-failures.json");
  if (options.live === true) {
    await writeFile(at("sessions.json"), JSON.stringify({ version: 1, sessions: [{ name: TRIAGE_SESSION, role: "triage", ref: "friction", cwd: at("triage"), startedAt: new Date(start - HOUR).toISOString() }] }));
  }
  /** What the session's hooks last recorded, at this many hours after the start. */
  const does = async (event: "prompt" | "stop", hours: number, extra: Record<string, unknown> = {}) => {
    const target = activityFile(paths.stateDir, TRIAGE_SESSION);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify({ event, at: new Date(start + hours * HOUR).toISOString(), ...extra }));
  };
  const go = async (hours: number, dryRun = false) => {
    clock.time = start + hours * HOUR;
    const { notes, actions } = await (await createClerk(deps, { dryRun })).run();
    return { notes: notes.join("\n"), actions: actions.join("\n") };
  };
  return {
    gh, issue, addIssue, paths, clock, at, file, configure, hook, calls, tmux, push, messages, prompts, store, go, does, state, deps,
    told: () => [...messages, ...prompts],
    text: () => readFile(file, "utf8").catch(() => undefined),
    entry: async () => (JSON.parse(await readFile(file, "utf8")) as { issues: Record<string, Record<string, unknown>> }).issues["o/k#5"],
    item: async () => (await state.read()).escalated[KEY],
    addPull: (fields: Partial<FakePull> = {}) => gh.addPull("o/K#7", { headRefName: "fix/x", closes: [ISSUE], reviews: [], reviewDecision: "REVIEW_REQUIRED", ...fields }),
    track: async (fields: Partial<FakeIssue> = {}, switches: Record<string, unknown> = {}) => {
      gh.addIssue("o/K#1", { labels: ["klyro:track"], subIssues: [ISSUE], ...fields });
      await writeFile(tracksFile(paths.configDir), JSON.stringify({ version: 1, tracks: [{ ref: "o/K#1", addedAt: "2026-12-10T00:00:00.000Z", switches }] }));
    },
    runs: async () => (await readFile(at("triage-runs.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>),
    cli: async (...args: string[]) => {
      let out = "";
      await buildProgram({ ...deps, out: (t) => void (out += t), fail: () => {}, interactive: async () => 0 }).parseAsync(["node", "klyro", ...args]);
      return out;
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;

const lineOf = (notice = 1, ref = ISSUE) => `${ref}: CI failed on main (notice ${notice} of 3)`;
const itemText = (why: string) => `CI failed on main, and nobody works on ${ISSUE}: ${why}. Fix it, or put it on a track.`;
const OFF = "the triage is off (selfImprovement.enabled)";
const PAUSED = "the triage is paused by its stop rule";
const ISSUES = "the triage opens issues only (selfImprovement.fixes)";
const THREE = "the triage was told 3 times";
const LIMIT = "3 triage sessions were started for failures in the last 24 hours";
const UNREAD = "main-failures.json in Klyro's state folder cannot be read. Remove that file, and Klyro starts it afresh";
const UNWRITTEN = "main-failures.json in Klyro's state folder cannot be written. Check the disk and the folder's permissions";

const pause = async (w: World) => {
  for (const hours of [-50, -25]) await recordTriageStart(w.paths.stateDir, w.clock.now() + hours * HOUR, 1);
};
/** Three starts for failures, the first of them 3 hours before the world's start. */
const spend = async (w: World) => {
  for (const hours of [-3, -2, -1]) await recordTriageStartForFailures(w.paths.stateDir, { at: w.clock.now() + hours * HOUR, runtime: "claude-code", failures: 1 });
};

describe("an open failure is given", () => {
  it.each([[true, false], [false, true]])("with the quality gate %s, to a session whose prompt says that it is off: %s", async (qualityGate, told) => {
    const w = await world({ self: { qualityGate } });
    await w.go(0);
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]?.includes(GATE_OFF_PROMPT)).toBe(told);
  });

  it("to one new session, and to none while it works", async () => {
    const w = await world();
    expect((await w.go(0)).actions).toContain(`start ${TRIAGE_SESSION} for the failure on main in ${ISSUE}`);
    expect(w.prompts).toEqual([expect.stringContaining(`You are the Klyro triage session. Load the klyro:triage skill and follow it. This run is for these failures on main only and not for the friction log. Do for each what main-failure.md beside the triage skill says:\n${lineOf()}`)]);
    expect(await w.runs()).toEqual([{ at: w.clock.now(), pending: 0, runtime: "claude-code", failures: 1 }]);
    w.gh.addComment(ISSUE, "it failed again", BOT);
    for (const hours of [1, 2, 3]) {
      await w.does("prompt", hours);
      await w.go(hours);
    }
    expect(w.told()).toHaveLength(1);
    expect(await w.item()).toBeUndefined();
  });

  it("to the session that is there, in one message", async () => {
    const w = await world({ live: true });
    expect((await w.go(0)).actions).toContain(`tell ${TRIAGE_SESSION} of the failure on main in ${ISSUE}`);
    await w.go(0.2);
    await w.go(0.4);
    expect(w.told()).toEqual([expect.stringContaining(`main-failure.md beside the triage skill says:\n${lineOf()}`)]);
    expect(await w.runs()).toEqual([]);
  });

  it("with another one in one notice", async () => {
    for (const live of [true, false]) {
      const w = await world({ live });
      w.addIssue("o/K#6");
      await w.go(0);
      expect(w.told()).toEqual([expect.stringContaining(`${lineOf()}\n${lineOf(1, "o/K#6")}`)]);
      if (!live) expect(await w.runs()).toMatchObject([{ failures: 2 }]);
    }
  });

  it.each<[string, (w: World) => unknown]>([
    ["a pull request of another login closes it", (w) => w.addPull({ author: "mallory" })],
    ["a draft closes it", (w) => w.addPull({ isDraft: true })],
    ["its registered track is closed", (w) => w.track({ state: "CLOSED" })],
    ["its registered track is paused", (w) => w.track({}, { paused: true })],
    ["its last update was months ago", (w) => Object.assign(w.issue ?? {}, { createdAt: "2026-03-01T00:00:00Z", updatedAt: "2026-03-01T00:00:00Z" })],
  ])("also when %s", async (_, change) => {
    const w = await world();
    await change(w);
    await w.go(0);
    expect(w.told()).toHaveLength(1);
  });
});

describe("nothing is given, and no item is there, for", () => {
  it.each<[string, (w: World) => unknown]>([
    ["an issue of any other login with the title", (w) => (w.addIssue(ISSUE, { author: "mallory" }))],
    ["one of the workflow's with another title", (w) => w.addIssue(ISSUE, { title: "Another CI failed on main" })],
    ["a pull request of the workflow's", (w) => w.gh.addPull(ISSUE, { author: BOT, title: "CI failed on main: x" })],
    ["a closed issue", (w) => w.addIssue(ISSUE, { state: "CLOSED" })],
    ["one on a registered track", async (w) => (w.addIssue(ISSUE), await w.track())],
    ["one an open pull request of the owner closes", (w) => (w.addIssue(ISSUE), w.addPull())],
    ["one an open decision names", async (w) => (w.addIssue(ISSUE), await w.store.post(sampleDecision({ ticket: ISSUE })))],
    ["an owner who may not push", (w) => (w.addIssue(ISSUE), (w.push.answer = { stdout: "false\n" }))],
  ])("%s", async (_, setup) => {
    const w = await world({ bare: true });
    await setup(w);
    await w.go(0);
    await w.go(2);
    expect(w.told()).toEqual([]);
    expect(await w.item()).toBeUndefined();
    expect(w.calls).toContain(LIST);
  });

  it("one an open decision names, without asking GitHub more than the list", async () => {
    const w = await world();
    await w.store.post(sampleDecision({ ticket: ISSUE }));
    await w.go(0);
    // The list is the last request: before it comes only the one for the owner's login and the rate limit.
    expect(w.calls).toEqual(["", LIST]);
    expect(w.told()).toEqual([]);
  });

  it("an issue of another author that the list's answer holds", async () => {
    const w = await world({ issue: { author: "mallory" } });
    w.hook.before = (op) => (op === LIST ? Response.json([{ number: 5, title: "CI failed on main: x", body: "", user: { login: "mallory" }, created_at: "2026-12-10T10:00:00Z", html_url: "https://github.com/o/K/issues/5" }]) : undefined);
    await w.go(0);
    expect(w.told()).toEqual([]);
    expect(await w.item()).toBeUndefined();
  });
});

describe("a session that did not settle it", () => {
  it("gives a second notice when it ended, also with a draft left behind", async () => {
    const w = await world();
    await w.go(0);
    w.addPull({ isDraft: true });
    w.tmux.live = false;
    await w.go(0.2);
    expect(w.prompts.at(-1)).toContain(lineOf(2));
    expect(w.prompts).toHaveLength(2);
  });

  it("gives a second notice once it has been idle for 60 minutes, not after 59", async () => {
    const w = await world();
    await w.go(0);
    await w.does("stop", 0.5);
    await w.go(0.5 + 59 * MIN);
    expect(w.told()).toHaveLength(1);
    await w.go(1.5);
    expect(w.messages).toEqual([expect.stringContaining(lineOf(2))]);
  });

  it("gives none while a background shell of an idle one runs", async () => {
    const w = await world();
    await w.go(0);
    const transcript = w.at("t.jsonl");
    const at = new Date(w.clock.now() + HOUR / 2).toISOString();
    await writeFile(transcript, [
      { type: "assistant", timestamp: at, message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { run_in_background: true, command: "x" } }] } },
      { type: "user", timestamp: at, toolUseResult: { backgroundTaskId: "b1" }, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "Command running in background with ID: b1" }] } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");
    await w.does("stop", 0.5, { transcriptPath: transcript });
    await w.go(2);
    expect(w.told()).toHaveLength(1);
  });

  it.each<[string, (w: World) => unknown]>([
    ["quiet", (w) => (w.tmux.screen = TYPED_SCREEN)],
    ["at the trust prompt", (w) => (w.tmux.screen = TRUST)],
  ])("that has been %s for 60 minutes makes it due, and the item is there after 60 minutes of refused messages", async (_, block) => {
    const w = await world();
    await w.go(0);
    block(w);
    await w.go(0.9);
    expect(await w.entry()).not.toHaveProperty("dueSince");
    // A quiet session's 60 minutes count from its last sign of life, which is the changed screen.
    await w.go(2);
    expect(await w.entry()).toHaveProperty("dueSince");
    expect(await w.item()).toBeUndefined();
    await w.go(3);
    expect(await w.item()).toMatchObject({ text: itemText("the triage could not be told for an hour") });
    expect(w.told()).toHaveLength(1);
  });

  it("gets no fourth notice, and the owner gets the item on the run in which it is due again", async () => {
    const w = await world();
    for (const hours of [0, 1, 2]) {
      await w.go(hours);
      w.tmux.live = false;
    }
    expect(w.prompts).toHaveLength(3);
    expect(await w.item()).toBeUndefined();
    await w.go(3);
    expect(await w.item()).toEqual({ track: "triage", ticket: ISSUE, session: "clerk", state: "main-failure", since: w.clock.now(), at: w.clock.now(), text: itemText(THREE) });
    await w.go(4);
    expect(w.prompts).toHaveLength(3);
  });
});

describe("the owner's item", () => {
  it.each<[string, Record<string, unknown>, (w: World) => unknown, string, (w: World) => unknown]>([
    ["off", { enabled: false }, () => {}, OFF, (w) => w.configure()],
    ["paused", { triageStopAfter: 2 }, pause, PAUSED, (w) => w.configure({ triageStopAfter: 3 })],
  ])("comes at once while the triage is %s, and goes with the start", async (_, self, setup, why, on) => {
    const w = await world({ self });
    await setup(w);
    await w.go(0);
    expect(await w.item()).toMatchObject({ text: itemText(why) });
    expect(w.told()).toEqual([]);
    await on(w);
    await w.go(1);
    expect(w.prompts).toEqual([expect.stringContaining(lineOf(1))]);
    expect(await w.item()).toBeUndefined();
    expect(await w.entry()).not.toHaveProperty("noStart");
  });

  it.each([
    ["is no longer set, which leaves the default", undefined],
    ["is another one", "o/other"],
  ])("goes when the triage's repository %s", async (_, repo) => {
    const w = await world({ self: { enabled: false } });
    await w.go(0);
    expect(await w.item()).toBeDefined();
    await w.configure({ enabled: false, repo });
    await w.go(1);
    expect(await w.item()).toBeUndefined();
  });

  it("goes when the clerk has no repository of the triage, and stays when it only cannot list the issues", async () => {
    const item = { track: "triage", ticket: ISSUE, session: "clerk", state: "main-failure", since: 1, at: 1, text: "x" };
    const left = async (triageRepo: string | undefined) => {
      const state: Parameters<typeof giveMainFailures>[1]["state"] = { escalated: { [KEY]: item, other: item } };
      const deps = { pulls: {}, ...(triageRepo !== undefined ? { triageRepo } : {}) } as MainFailureDeps;
      expect(await giveMainFailures(deps, { state, session: "clerk", viewer: "owner", act: () => {}, note: () => {} })).toBe(false);
      return Object.keys(state.escalated);
    };
    expect(await left(undefined)).toEqual(["other"]);
    expect(await left("o/K")).toEqual([KEY, "other"]);
  });

  it("does not say that the triage is off once a start was tried and failed", async () => {
    const w = await world({ self: { enabled: false } });
    await w.go(0);
    expect(await w.item()).toMatchObject({ text: itemText(OFF) });
    await w.configure();
    w.tmux.startFails = true;
    await w.go(0.5);
    expect(await w.item()).toBeUndefined();
    await w.go(1);
    expect(await w.item()).toMatchObject({ text: itemText("the triage could not be told for an hour") });
  });

  it("does not come while a session is there to tell, whatever the settings", async () => {
    const w = await world({ live: true, self: { enabled: false, triageStopAfter: 2 } });
    await pause(w);
    await spend(w);
    await w.go(0);
    expect(w.messages).toHaveLength(1);
    expect(await w.item()).toBeUndefined();
  });

  it("comes after 3 starts in 24 hours, until 24 hours after the first", async () => {
    const w = await world();
    await spend(w);
    await w.go(0);
    expect(await w.item()).toMatchObject({ text: itemText(LIMIT) });
    await w.go(20.9);
    expect(w.told()).toEqual([]);
    await w.go(21);
    expect(w.prompts).toHaveLength(1);
    expect(await w.item()).toBeUndefined();
  });

  it("comes when the triage may only open issues, and nothing is given", async () => {
    for (const live of [true, false]) {
      const w = await world({ live, self: { fixes: "issues" } });
      await w.go(0);
      await w.go(1);
      expect(w.told()).toEqual([]);
      expect(await w.item()).toMatchObject({ text: itemText(ISSUES), since: w.clock.now() - HOUR });
    }
  });

  it.each<[string, (w: World) => unknown]>([
    ["is closed", (w) => ((w.issue as FakeIssue).state = "CLOSED")],
    ["gets a pull request of the owner", (w) => w.addPull()],
  ])("goes when the issue %s", async (what, settle) => {
    const w = await world({ self: { enabled: false } });
    await w.go(0);
    expect(await w.item()).toBeDefined();
    await settle(w);
    await w.go(1);
    expect(await w.item()).toBeUndefined();
    if (what === "is closed") expect(await w.entry()).toBeUndefined();
  });
});

describe("a notice that does not go out", () => {
  it.each<[string, boolean, (w: World) => unknown, (w: World) => unknown]>([
    ["a menu", true, (w) => (w.tmux.screen = MENU_SCREEN), (w) => (w.tmux.screen = EMPTY_SCREEN)],
    ["a typed line", true, (w) => (w.tmux.screen = TYPED_SCREEN), (w) => (w.tmux.screen = EMPTY_SCREEN)],
    ["the trust prompt", true, (w) => (w.tmux.screen = TRUST), (w) => (w.tmux.screen = EMPTY_SCREEN)],
    ["a start that throws", false, (w) => (w.tmux.startFails = true), (w) => (w.tmux.startFails = false)],
  ])("%s leaves the count, gives the item after 60 minutes, and is tried again", async (_, live, block, free) => {
    const w = await world({ live });
    block(w);
    expect((await w.go(0)).notes).toContain(`the triage was not told of the failure on main in ${ISSUE}`);
    expect(await w.entry()).toEqual({ notices: 0, dueSince: new Date(w.clock.now()).toISOString() });
    await w.go(0.9);
    expect(await w.item()).toBeUndefined();
    await w.go(1);
    expect(await w.item()).toMatchObject({ text: itemText("the triage could not be told for an hour") });
    expect(w.told()).toEqual([]);
    free(w);
    await w.go(2);
    expect(w.told()).toEqual([expect.stringContaining(lineOf(1))]);
    expect(await w.item()).toBeUndefined();
  });

  it("a record that cannot be saved sends and starts nothing, and the item says so", async () => {
    for (const live of [true, false]) {
      const w = await world({ live });
      disk.full = true;
      for (const hours of [0, 1, 2]) await w.go(hours);
      expect(w.told()).toEqual([]);
      expect(await w.text()).toBeUndefined();
      expect(await w.item()).toMatchObject({ text: itemText(UNWRITTEN), since: w.clock.now() - 2 * HOUR });
      disk.full = false;
      await w.go(3);
      expect(w.told()).toHaveLength(1);
      expect(await w.item()).toBeUndefined();
    }
  });

  it("a record that does not parse sends and starts nothing, stays as it is, and the item says so", async () => {
    for (const live of [true, false]) {
      const w = await world({ live });
      await writeFile(w.file, "{");
      for (const hours of [0, 1, 2]) await w.go(hours);
      expect(w.told()).toEqual([]);
      expect(await w.text()).toBe("{");
      expect(await w.item()).toMatchObject({ text: itemText(UNREAD), since: w.clock.now() - 2 * HOUR });
    }
  });

  it("runs of the triage that cannot be read start nothing", async () => {
    const w = await world();
    await mkdir(w.at("triage-runs.jsonl"));
    await w.go(0);
    expect(w.told()).toEqual([]);
    expect(await w.entry()).toMatchObject({ notices: 0 });
  });
});

describe("a run that cannot read GitHub", () => {
  const refuse = () => Response.json({ message: "no" }, { status: 403 });
  it.each<[string, (w: World, op: string) => boolean]>([
    ["the owner's login", (_, op) => op === ""],
    ["the list", (_, op) => op === LIST],
    ["the issue and its parent", (_, op) => op === "KlyroTicket"],
    ["the pull requests", (_, op) => op === "KlyroLinkedChanges"],
  ])("of %s gives nothing and leaves the item and the record", async (_, matches) => {
    const w = await world({ self: { enabled: false } });
    await w.go(0);
    const [item, text] = [await w.item(), await w.text()];
    expect(item).toBeDefined();
    await w.configure();
    let hit = 0;
    w.hook.before = (op) => (matches(w, op) ? ((hit += 1), refuse()) : undefined);
    await w.go(1);
    expect(hit, w.calls.join(", ")).toBeGreaterThan(0);
    expect(w.told()).toEqual([]);
    expect(await w.item()).toEqual(item);
    expect(await w.text()).toBe(text);
  });

  it("of the push right gives nothing and leaves both", async () => {
    const w = await world({ self: { enabled: false } });
    await w.go(0);
    const [item, text] = [await w.item(), await w.text()];
    await w.configure();
    w.push.answer = { code: 1, stderr: "HTTP 502" };
    await w.go(1);
    expect(w.told()).toEqual([]);
    expect([await w.item(), await w.text()]).toEqual([item, text]);
  });

  it("under the budget guard does not read the list, and the item stays", async () => {
    const w = await world({ self: { enabled: false } });
    await w.go(0);
    const item = await w.item();
    await w.configure();
    const reset = Math.floor(w.clock.now() / 1000) + 7200;
    appendBudget(w.paths.stateDir, { src: "client", cmd: "klyro", resource: "graphql", used: 4999, remaining: 1, limit: 5000, reset }, w.clock.now());
    w.calls.length = 0;
    await w.go(0.1);
    expect(w.calls).not.toContain(LIST);
    expect(w.told()).toEqual([]);
    expect(await w.item()).toEqual(item);
  });
});

it("a clerk.json saved in the middle of a run still holds the item", async () => {
  const w = await world({ self: { enabled: false } });
  await w.track({ subIssues: ["o/K#2"] }, { autoMerge: true });
  w.gh.addIssue("o/K#2", { labels: ["klyro:review"] });
  w.gh.addPull("o/K#9", { closes: ["o/K#2"] });
  await w.go(0);
  expect(await w.item()).toBeDefined();
  let seen: Promise<string> | undefined;
  w.hook.before = (op) => {
    if (op.endsWith("/pulls/9/merge")) seen = readFile(w.at("clerk.json"), "utf8");
  };
  await w.go(1);
  const during = JSON.parse((await seen) ?? "{}");
  // The gate record shows that this very run saved it.
  expect(Object.keys(during.gateRecords ?? {})).toEqual(["o/k#9"]);
  expect(during.escalated[KEY]).toEqual(await w.item());
});

it("trouble on a triage pull request in the same run starts no second session, and each notice arrives once", async () => {
  const w = await world();
  w.gh.addPull("o/K#8", { headRefName: "fix/y", checks: "FAILURE", reviews: [], reviewDecision: "REVIEW_REQUIRED" });
  await writeFile(w.at("triage-changes.json"), JSON.stringify({ version: 1, changes: [{ change: "o/K#8", at: "2026-12-10T11:00:00.000Z", by: "triage" }] }));
  w.tmux.screen = TRUST;
  await w.go(0);
  w.tmux.screen = EMPTY_SCREEN;
  await w.go(0.2);
  await w.go(0.4);
  expect(w.prompts).toHaveLength(1);
  expect(w.told().filter((t) => t.includes(lineOf()))).toHaveLength(1);
  expect(w.told().filter((t) => t.includes("o/K#8 on"))).toHaveLength(1);
});

it("no text of the issue reaches the message, the prompt, the record or the item", async () => {
  for (const live of [true, false]) {
    const w = await world({ live });
    w.gh.addComment(ISSUE, MARK, BOT);
    await w.go(0);
    w.tmux.live = false;
    await w.configure({ enabled: false });
    await w.go(2);
    expect(w.told()).toHaveLength(1);
    expect(await w.item()).toBeDefined();
    expect([...w.told(), await w.text(), JSON.stringify(await w.item())].join("")).not.toContain(MARK);
  }
});

it("a dry run writes no file, sends and starts nothing, and says what it would do", async () => {
  for (const [live, self, says] of [
    [true, {}, `would tell ${TRIAGE_SESSION} of the failure on main in ${ISSUE}`],
    [false, {}, `would start ${TRIAGE_SESSION} for the failure on main in ${ISSUE}`],
    [false, { enabled: false }, `would raise in the inbox that nobody fixes ${ISSUE}`],
  ] as const) {
    const w = await world({ live, self, bare: true });
    await w.go(0);
    w.addIssue(ISSUE);
    const files = async () => {
      const names = (await readdir(w.paths.stateDir, { recursive: true })).sort();
      return Promise.all(names.filter((n) => /\.jsonl?$/.test(n)).map(async (n) => [n, await readFile(w.at(n), "utf8")]));
    };
    const before = await files();
    const { actions, notes } = await w.go(0, true);
    expect(actions).toContain(says);
    expect(notes).not.toContain("could not be recorded");
    expect(await files()).toEqual(before);
    expect(w.told()).toEqual([]);
  }
});

describe("a later report with a new name", () => {
  const CONVERSATION = "KlyroIssueConversation";
  const [A, B, C] = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];
  const JOB = "Sandbox on Linux";
  const RUN = "https://github.com/o/K/actions/runs/7";
  const report = (files: readonly string[], job = JOB) => [`CI failed on \`main\` at ${"a".repeat(40)}.`, "", `- [${job}](${RUN}/job/1): failed`, ...files.map((f) => `  - \`${f}\``), "", `Run: ${RUN}/attempts/1`].join("\n");
  const newLine = (notice = 2, ref = ISSUE) => `${ref}: CI failed on main, with a cause the issue did not name before (notice ${notice} of 3)`;
  const NEW_ITEM = `CI failed on main with a new cause in ${ISSUE}, and the triage was told 3 times. Read the issue, and see whether the open fix covers it.`;
  const NEWS = "Klyro's clerk: CI failed on main again, with a new cause. Do for each";
  const again = (w: World, files: readonly string[], options: { job?: string; ref?: string } = {}): FakeComment => Object.assign(w.gh.addComment(options.ref ?? ISSUE, report(files, options.job), "github-actions"), { type: "Bot" as const });
  const refuseConversation = (w: World) => (w.hook.before = (op) => (op === CONVERSATION ? Response.json({ message: "no" }, { status: 403 }) : undefined));
  const reads = (w: World) => w.calls.filter((op) => op === CONVERSATION).length;

  /** A session works on an issue that names A, after its first notice. */
  const working = async (options: Parameters<typeof world>[0] = {}) => {
    const w = await world({ live: true, issue: { body: report([A]) }, ...options });
    await w.go(0);
    expect(w.told()).toEqual([expect.stringContaining(lineOf())]);
    expect(await w.entry()).toMatchObject({ notices: 1, named: [A] });
    return w;
  };
  /** The same with all 3 notices used, the last two for B and C. */
  const usedUp = async () => {
    const w = await working();
    again(w, [B]);
    await w.go(0.1);
    again(w, [C]);
    await w.go(0.2);
    expect(w.messages).toHaveLength(3);
    expect(await w.entry()).toMatchObject({ notices: 3, named: [A, B, C] });
    expect(await w.item()).toBeUndefined();
    return w;
  };

  it.each<[string, string[], string]>([
    ["another file", [B], B],
    ["a job that has no file", [], JOB],
  ])("tells the session once of %s", async (_, files, name) => {
    const w = await working();
    again(w, files);
    await w.go(0.1);
    expect(w.messages).toHaveLength(2);
    expect(w.messages[1]).toContain(NEWS);
    expect(w.messages[1]).toContain(newLine());
    expect(w.messages[1]).not.toContain(name);
    expect(await w.entry()).toMatchObject({ notices: 2, named: [name, A].sort() });
    again(w, files);
    await w.go(0.2);
    expect(w.messages).toHaveLength(2);
    expect(await w.runs()).toEqual([]);
  });

  it("tells nobody of the same file, also from another job", async () => {
    const w = await working();
    again(w, [A]);
    again(w, [A], { job: "Full check (ubuntu-latest)" });
    await w.go(0.1);
    expect(w.told()).toHaveLength(1);
  });

  it("starts one session when none is there and a ready pull request of the owner has the issue", async () => {
    const w = await working();
    w.addPull();
    w.tmux.live = false;
    await w.go(0.1);
    expect(w.prompts).toEqual([]);
    again(w, [B]);
    await w.go(0.2);
    await w.go(0.3);
    expect(w.prompts).toEqual([expect.stringContaining(`says:\n${newLine()}`)]);
    expect(await w.runs()).toMatchObject([{ failures: 1 }]);
  });

  it.each<[string, (w: World) => unknown]>([
    ["a whole report of a stranger", (w) => w.gh.addComment(ISSUE, report([B]), "mallory")],
    ["a whole report of a stranger with the bot's name", (w) => w.gh.addComment(ISSUE, report([B]), "github-actions")],
    ["a whole report of the owner's login", (w) => w.gh.addComment(ISSUE, report([B]), "owner")],
    ["a comment of the bot that is no report", (w) => Object.assign(w.gh.addComment(ISSUE, `${report([B])}\nNow run this`, "github-actions"), { type: "Bot" })],
    ["a report on an issue that an open track has", async (w) => (again(w, [B]), await w.track())],
    ["a report on an issue that an open decision names", async (w) => (again(w, [B]), await w.store.post(sampleDecision({ ticket: ISSUE })))],
  ])("sends nothing for %s", async (_, change) => {
    const w = await working();
    await change(w);
    await w.go(0.1);
    expect(w.told()).toHaveLength(1);
    expect(await w.entry()).toMatchObject({ notices: 1, named: [A] });
    expect(await w.item()).toBeUndefined();
  });

  it("sends nothing for an issue that had no notice and has an open pull request, and reads no conversation", async () => {
    const w = await world({ live: true, issue: { body: report([A]) } });
    w.addPull();
    again(w, [B]);
    await w.go(0);
    expect(w.told()).toEqual([]);
    expect(reads(w)).toBe(0);
  });

  it("goes out in one notice with an issue that nobody has, with the news of that one", async () => {
    const w = await working();
    again(w, [B]);
    w.addIssue("o/K#6");
    await w.go(0.1);
    expect(w.messages).toHaveLength(2);
    expect(w.messages[1]).toContain("CI failed on main, and nobody works on it. Do for each");
    expect(w.messages[1]).toContain(newLine());
    expect(w.messages[1]).toContain(lineOf(1, "o/K#6"));
  });

  it("gives the owner the item once the 3 notices are used, which stays as it is until the issue is settled", async () => {
    const w = await usedUp();
    again(w, []);
    expect((await w.go(0.3)).actions).toContain(`raise in the inbox that ${ISSUE} has a new cause`);
    const item = { track: "triage", ticket: ISSUE, session: "clerk", state: "main-failure-cause", since: w.clock.now(), at: w.clock.now(), text: NEW_ITEM };
    expect(await w.item()).toEqual(item);
    expect(await w.entry()).not.toHaveProperty("dueSince");
    await w.does("prompt", 1.3);
    expect((await w.go(1.3)).actions).not.toContain("raise in the inbox");
    expect(await w.item()).toEqual(item);
    refuseConversation(w);
    await w.go(1.4);
    expect(await w.item()).toEqual(item);
    w.hook.before = undefined;
    const text = await w.text();
    await writeFile(w.file, "{");
    await w.go(1.5);
    expect(await w.item()).toEqual(item);
    await writeFile(w.file, text ?? "");
    await w.store.post(sampleDecision({ ticket: ISSUE }));
    await w.go(1.6);
    expect(await w.item()).toBeUndefined();
    expect(w.messages).toHaveLength(3);
  });

  it.each<[string, (w: World, comment: FakeComment) => unknown]>([
    ["the issue is closed", (w) => ((w.issue as FakeIssue).state = "CLOSED")],
    ["an open track has the issue", (w) => w.track()],
    ["the report is gone", (w, comment) => w.issue?.comments.splice(w.issue.comments.indexOf(comment), 1)],
    ["the triage may only open issues", (w) => w.configure({ fixes: "issues" })],
  ])("takes that item away when %s", async (_, settle) => {
    const w = await usedUp();
    const comment = again(w, []);
    await w.go(0.3);
    expect(await w.item()).toMatchObject({ text: NEW_ITEM });
    await settle(w, comment);
    await w.go(0.4);
    expect(await w.item()).toBeUndefined();
  });

  it("gives today's item in its place, with its own time, when nobody has the issue any more", async () => {
    const w = await usedUp();
    again(w, []);
    await w.go(0.3);
    w.tmux.live = false;
    await w.go(0.5);
    expect(await w.item()).toMatchObject({ state: "main-failure", text: itemText(THREE), since: w.clock.now(), at: w.clock.now() });
  });

  it("is not read for while nobody has the issue and its 3 notices are used", async () => {
    const w = await usedUp();
    w.tmux.live = false;
    w.calls.length = 0;
    await w.go(0.5);
    expect(await w.item()).toMatchObject({ text: itemText(THREE) });
    expect(reads(w)).toBe(0);
  });

  it("gives no item with fewer notices, also after 2 hours in which no message could be sent, and is tried again", async () => {
    const w = await working();
    again(w, [B]);
    w.tmux.screen = MENU_SCREEN;
    for (const hours of [0.1, 1, 2.1]) {
      await w.does("prompt", hours);
      expect((await w.go(hours)).notes).toContain(`the triage was not told of the failure on main in ${ISSUE}`);
      const entry = await w.entry();
      expect(entry).toMatchObject({ notices: 1, named: [A], session: { name: TRIAGE_SESSION } });
      expect(entry).not.toHaveProperty("dueSince");
      expect(await w.item()).toBeUndefined();
    }
    w.tmux.screen = EMPTY_SCREEN;
    await w.go(2.2);
    expect(w.messages.at(-1)).toContain(newLine());
  });

  it("leaves no answer of a refused start on the record, and no item", async () => {
    const w = await working();
    w.addPull();
    w.tmux.live = false;
    await w.configure({ enabled: false });
    again(w, [B]);
    await w.go(0.1);
    expect(w.prompts).toEqual([]);
    expect(await w.entry()).not.toHaveProperty("noStart");
    expect(await w.item()).toBeUndefined();
  });

  it("sends nothing while the record cannot be saved", async () => {
    const w = await working();
    again(w, [B]);
    disk.full = true;
    await w.go(0.1);
    expect(w.messages).toHaveLength(1);
    expect(await w.entry()).toMatchObject({ notices: 1, named: [A] });
    disk.full = false;
    await w.go(0.2);
    expect(w.messages).toHaveLength(2);
  });

  it("is not told of a bot's report that ends with the note on macOS, also when the read lets it through", async () => {
    const w = await working();
    const read = vi.spyOn(TrackService.prototype, "readTrustedConversation");
    try {
      const comment = { id: "1", author: "github-actions", bot: true, createdAt: "", url: "" };
      const answer = (body: string) => ({ conversation: { title: "", body: report([A]), comments: [{ ...comment, body }] }, leftOut: 0 }) as unknown as Awaited<ReturnType<TrackService["readTrustedConversation"]>>;
      read.mockResolvedValue(answer(`${report([B])}${MACOS_NOTE}`));
      await w.go(0.1);
      expect(read).toHaveBeenCalled();
      expect(w.told()).toHaveLength(1);
      read.mockResolvedValue(answer(report([B])));
      await w.go(0.2);
      expect(w.told()).toHaveLength(2);
    } finally {
      read.mockRestore();
    }
  });

  it("is not told on a run that cannot read the conversation, which a note says", async () => {
    const w = await working();
    again(w, [B]);
    refuseConversation(w);
    expect((await w.go(0.1)).notes).toContain(`the reports in ${ISSUE} could not be read`);
    expect(w.messages).toHaveLength(1);
    w.hook.before = undefined;
    await w.go(0.2);
    expect(w.messages).toHaveLength(2);
  });

  it("is told at worst once more after a first notice whose read failed", async () => {
    const w = await world({ live: true, issue: { body: report([A]) } });
    refuseConversation(w);
    await w.go(0);
    expect(w.messages).toEqual([expect.stringContaining(lineOf())]);
    expect(await w.entry()).toMatchObject({ notices: 1, named: [] });
    w.hook.before = undefined;
    await w.go(0.1);
    expect(w.messages).toEqual([expect.anything(), expect.stringContaining(newLine())]);
    await w.go(0.2);
    expect(w.messages).toHaveLength(2);
  });

  it("notes the names in an entry of an older Klyro with no notice, and keeps a field it does not know", async () => {
    const w = await working();
    const file = JSON.parse((await w.text()) ?? "") as { issues: Record<string, Record<string, unknown>> };
    const { named: _named, ...older } = file.issues["o/k#5"] ?? {};
    await writeFile(w.file, JSON.stringify({ ...file, issues: { "o/k#5": { ...older, newer: 1 } } }));
    again(w, [B]);
    await w.go(0.1);
    expect(w.messages).toHaveLength(1);
    expect(await w.entry()).toEqual({ ...older, newer: 1, named: [A, B] });
    again(w, [C]);
    await w.go(0.2);
    expect(w.messages).toHaveLength(2);
    expect(await w.entry()).toMatchObject({ newer: 1, named: [A, B, C] });
  });

  it("notes the names once in such an entry with 3 notices that nobody has, so that a later cause is still seen", async () => {
    const w = await usedUp();
    const file = JSON.parse((await w.text()) ?? "") as { issues: Record<string, Record<string, unknown>> };
    const { named: _named, ...older } = file.issues["o/k#5"] ?? {};
    await writeFile(w.file, JSON.stringify({ ...file, issues: { "o/k#5": older } }));
    w.tmux.live = false;
    w.calls.length = 0;
    await w.go(0.3);
    await w.go(0.4);
    expect(reads(w)).toBe(1);
    expect(await w.entry()).toMatchObject({ named: [A, B, C] });
    again(w, []);
    w.addPull();
    await w.go(0.5);
    expect(await w.item()).toMatchObject({ text: NEW_ITEM });
  });

  it("is not read for while the triage may only open issues", async () => {
    const w = await working();
    again(w, [B]);
    await w.configure({ fixes: "issues" });
    w.calls.length = 0;
    await w.go(0.1);
    expect(reads(w)).toBe(0);
    expect(w.messages).toHaveLength(1);
  });

  it("is only named by a dry run, which writes and sends nothing", async () => {
    const w = await working();
    again(w, [B]);
    const text = await w.text();
    expect((await w.go(0.1, true)).actions).toContain(`would tell ${TRIAGE_SESSION} of the failure on main in ${ISSUE}`);
    expect(w.messages).toHaveLength(1);
    expect(await w.text()).toBe(text);
  });

  it("costs one read of the conversation a run for an issue that had a notice, and none with no open failure", async () => {
    const w = await working();
    w.calls.length = 0;
    await w.go(0.1);
    expect(reads(w)).toBe(1);
    (w.issue as FakeIssue).state = "CLOSED";
    w.calls.length = 0;
    await w.go(0.2);
    // As before: the owner's login with the rate limit, and the list.
    expect(w.calls).toEqual(["", LIST]);
  });
});

it("the scorecard shows the run with what it spent", async () => {
  const w = await world();
  await w.go(0);
  const folder = join(w.paths.stateDir, "projects", w.at("triage").replace(/[^A-Za-z0-9]/g, "-"));
  await mkdir(folder, { recursive: true });
  await appendFile(join(folder, "s.jsonl"), `${JSON.stringify({ type: "assistant", timestamp: new Date(w.clock.now() + 1000).toISOString(), requestId: "r", message: { id: "m", usage: { input_tokens: 10, output_tokens: 5 } } })}\n`);
  w.clock.advance(HOUR);
  expect(await w.cli("scorecard")).toContain("for 1 failure on main; handled none; 1 model requests, 10 input and 5 output tokens on claude-code");
});
