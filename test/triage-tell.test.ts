/**
 * What newly stands against a pull request of the triage reaches a triage
 * session (klyro-sh/klyro#845), through the clerk the CLI builds, over a fake
 * GitHub, a fake tmux and real files. test/triage-trouble.test.ts holds the
 * causes themselves and the item after 24 hours.
 */
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type ContextDeps, createClerk } from "../src/context.js";
import { DecisionStore } from "../src/decisions/store.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { parseChangeRef } from "../src/refs.js";
import { recordTriageStart, TRIAGE_SESSION } from "../src/triage-cost.js";
import { TriageTrouble } from "../src/triage-trouble.js";
import { sampleTriageDecision } from "./decision-fixtures.js";
import { FakeGitHub, type FakePull } from "./fake-github.js";
import { EMPTY_SCREEN, MENU_SCREEN, TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** The one place that pins the words of GATE_OFF_PROMPT. */
const GATE_OFF = "The quality gate is off (selfImprovement.qualityGate): do not follow quality-gate.md. When you open a pull request from a branch of the repository, open it ready for review, and still run `klyro triage follow` on it. Mark an open draft of the triage ready once its fix is complete, but leave one as it is that waits for an answer of the owner or in which a scan found a secret. Only when `klyro/security` or `klyro/review` failed on a head, settle that result as quality-gate.md says, and never push only to make it go away. This does not change whether you open pull requests or issues.";

const PR = "o/K#7";
const KEY = "triage-stuck:o/k#7";
const A = "a".repeat(40);
const B = "b".repeat(40);
const HOUR = 60 * 60_000;
const MARK = "MARKER";
const TRUST = "Do you trust the files in this folder?\n\n ❯ 1. Yes, I trust this folder\n   2. No, exit\n\n Enter to confirm";

async function world(options: { live?: boolean; pull?: Partial<FakePull>; self?: Record<string, unknown> } = {}) {
  const gh = new FakeGitHub();
  const paths = await tempPaths();
  const clock = new FakeClock();
  const start = clock.now();
  await mkdir(dirname(paths.configFile), { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  const configure = (self: Record<string, unknown> = {}) => writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", selfImprovement: { repo: "o/K", ...self } }));
  await configure(options.self);
  const at = (name: string) => join(paths.stateDir, name);
  const addPull = (ref: string, fields: Partial<FakePull> = {}) => gh.addPull(ref, { headRefName: `fix/${MARK}`, title: MARK, body: MARK, reviews: [], reviewDecision: "REVIEW_REQUIRED", ...fields });
  const pull = addPull(PR, options.pull);
  const record = (...refs: string[]) => writeFile(at("triage-changes.json"), JSON.stringify({ version: 1, changes: refs.map((change) => ({ change, at: "2026-12-10T11:00:00.000Z", by: "triage" })) }));
  await record(PR);

  const hook: { before?: ((op: string) => Promise<Response | void> | Response | void) | undefined } = {};
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const op = path === "/graphql" ? (/(?:query|mutation)\s+(\w+)/.exec(JSON.parse(String(init?.body)).query)?.[1] ?? "") : `${init?.method ?? "GET"} ${path}`;
    return (await hook.before?.(op)) ?? gh.fetch(input, init);
  }) as typeof globalThis.fetch;

  /** `startFails`: tmux refuses a new session; `after`: it makes the session all the same. `listFails`: from that many looks on, tmux lists nothing. */
  const tmux = { live: false, screen: EMPTY_SCREEN, startFails: false as boolean | "after", listFails: Number.POSITIVE_INFINITY, looks: 0 };
  const messages: string[] = [];
  const prompts: string[] = [];
  const { run } = fakeRunner((program, args) => {
    if (program !== "tmux") return undefined;
    if (args.includes("list-panes")) {
      tmux.looks += 1;
      if (tmux.looks >= tmux.listFails) return { code: 1, stderr: "lost server" };
      return tmux.live ? { stdout: `${TRIAGE_SESSION}|0||1\n` } : { code: 1, stderr: "no server running" };
    }
    if (args.includes("new-session")) {
      if (tmux.startFails !== true) tmux.live = true;
      if (tmux.startFails !== false) return { code: 1, stderr: "no space for a new pane" };
      prompts.push(args.join(" "));
    }
    if (args.includes("capture-pane")) return { stdout: tmux.screen };
    if (args.includes("set-buffer")) messages.push(args.at(-1) ?? "");
    return { code: 0 };
  });
  const deps = { env: { GITHUB_TOKEN: "t", CLAUDE_CONFIG_DIR: paths.stateDir }, paths, clock, run, github: { fetch, throttle: false } } as ContextDeps;
  const state = new ClerkStateStore(at("clerk.json"));
  const store = new DecisionStore({ dir: at("decisions"), clock });
  const file = at("triage-trouble.json");
  if (options.live === true) {
    tmux.live = true;
    await writeFile(at("sessions.json"), JSON.stringify({ version: 1, sessions: [{ name: TRIAGE_SESSION, role: "triage", ref: "friction", cwd: at("triage"), startedAt: new Date(start - HOUR).toISOString() }] }));
  }

  /** One clerk run this many hours after the start. */
  const go = async (hours: number, dryRun = false) => {
    clock.time = start + hours * HOUR;
    tmux.looks = 0;
    const { notes, actions } = await (await createClerk(deps, { dryRun })).run();
    return { notes: notes.join("\n"), actions: actions.join("\n") };
  };
  return {
    gh, pull, addPull, paths, clock, at, file, record, configure, hook, tmux, messages, prompts, store, go,
    /** Everything the triage was told, by a message or a start. */
    told: () => [...messages, ...prompts],
    text: () => readFile(file, "utf8").catch(() => undefined),
    entry: async () => (JSON.parse(await readFile(file, "utf8")) as { changes: Array<Record<string, unknown>> }).changes[0],
    item: async () => (await state.read()).escalated[KEY],
    runs: async () => (await readFile(at("triage-runs.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>),
    cli: async (...args: string[]) => {
      let out = "";
      await buildProgram({ ...deps, out: (t) => void (out += t), fail: () => {}, interactive: async () => 0 }).parseAsync(["node", "klyro", ...args]);
      return out;
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;

const fails = (w: World) => Object.assign(w.pull, { checks: "FAILURE" });
const passes = (w: World) => Object.assign(w.pull, { checks: "SUCCESS" });
const asks = (w: World, id = "R1", oid = w.pull.headRefOid) => Object.assign(w.pull, { reviewDecision: "CHANGES_REQUESTED", reviews: [{ state: "CHANGES_REQUESTED", oid, id, at: "2026-12-10T11:30:00Z" }] });
const conflicts = (w: World) => Object.assign(w.pull, { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" });
const lineOf = (causes: string, notice = 1, sha = A, pr = PR) => `${pr} on ${sha.slice(0, 7)}: ${causes} (notice ${notice} of 5)`;
const itemText = (why: string, causes: string, sha = A) => `${PR} of the triage has stood still on ${sha.slice(0, 7)}, and ${why}: ${causes}. Fix it, close it, or tell the triage what to do.`;
const FIVE = "the triage was told 5 times";
const OFF = "the triage is off (selfImprovement.enabled)";
const PAUSED = "the triage is paused by its stop rule";

const CAUSES: Array<[string, (w: World) => unknown, string]> = [
  ["checks", fails, "its checks failed"],
  ["changes", asks, "changes are asked for"],
  ["conflict", conflicts, "it conflicts with its base branch"],
];

/** A world whose pull request was told 5 times, each on a head of its own; its checks pass now. */
async function spent(): Promise<World> {
  const w = await world({ live: true });
  for (let i = 1; i <= 5; i++) {
    w.pull.headRefOid = String(i).repeat(40);
    fails(w);
    await w.go(i / 10);
  }
  expect(w.messages).toHaveLength(5);
  expect(w.messages.at(-1)).toContain("(notice 5 of 5)");
  passes(w);
  await w.go(0.6);
  expect(await w.item()).toBeUndefined();
  return w;
}

describe("the text about a quality gate that is off", () => {
  it("tells a session it starts that the quality gate is off, as the config says right then, and not one that runs", async () => {
    const gateIn = async (options: Parameters<typeof world>[0], config?: string) => {
      const w = await world(options);
      fails(w);
      let started = false;
      w.hook.before = async (op) => {
        if (config !== undefined && op === "KlyroPullDetails" && !started) {
          started = true;
          await writeFile(w.paths.configFile, config);
        }
      };
      await w.go(0);
      expect(w.told()).toHaveLength(1);
      return w.told()[0]?.includes(GATE_OFF);
    };
    const off = { selfImprovement: { repo: "o/K", qualityGate: false } };
    expect(await gateIn({ self: { qualityGate: false } })).toBe(true);
    expect(await gateIn({})).toBe(false);
    expect(await gateIn({}, JSON.stringify(off))).toBe(true);
    expect(await gateIn({ self: { qualityGate: false } }, "{")).toBe(false);
    expect(await gateIn({ live: true, self: { qualityGate: false } })).toBe(false);
  });
});

describe("a cause is told once", () => {
  it.each(CAUSES)("%s: one message to a session that is there", async (_, begin, words) => {
    const w = await world({ live: true });
    begin(w);
    expect((await w.go(0)).actions).toContain(`tell ${TRIAGE_SESSION} what stands against ${PR}`);
    await w.go(1);
    expect(w.told()).toEqual([expect.stringContaining(`pull-request.md beside the triage skill says:\n${lineOf(words)}`)]);
    expect(await w.runs()).toEqual([]);
  });

  it.each(CAUSES)("%s: one session when none is there", async (_, begin, words) => {
    const w = await world();
    begin(w);
    expect((await w.go(0)).actions).toContain(`start ${TRIAGE_SESSION} for what stands against ${PR}`);
    w.tmux.live = false;
    await w.go(1);
    expect(w.told()).toEqual([expect.stringContaining(lineOf(words))]);
    expect(w.prompts[0]).toContain("You are the Klyro triage session. Load the klyro:triage skill and follow it. This run is for these pull requests only and not for the friction log.");
    expect(await w.runs()).toEqual([{ at: w.clock.now() - HOUR, pending: 0, runtime: "claude-code", pulls: 1 }]);
    await expect(readFile(w.at("triage.last"))).rejects.toThrow("ENOENT");
  });

  it("a failure that ends and comes back on the head, also over a draft, is not told again", async () => {
    const w = await world({ live: true });
    const steps = [fails, passes, fails, (x: World) => (x.pull.isDraft = true), (x: World) => (x.pull.isDraft = false)];
    for (const [hour, change] of steps.entries()) {
      change(w);
      await w.go(hour);
    }
    expect(w.messages).toHaveLength(1);
  });

  it("two pull requests give one message, or one start, that names both", async () => {
    for (const live of [true, false]) {
      const w = await world({ live });
      fails(w);
      w.addPull("o/K#8", { headRefOid: B, checks: "FAILURE" });
      await w.record(PR, "o/K#8");
      await w.go(0);
      expect(w.told()).toEqual([expect.stringContaining(`${lineOf("its checks failed")}\n${lineOf("its checks failed", 1, B, "o/K#8")}`)]);
      if (!live) expect(await w.runs()).toMatchObject([{ pulls: 2 }]);
    }
  });

  it("a request for changes is told once per review, and checks and a conflict once per head", async () => {
    const w = await world({ live: true });
    asks(w);
    await w.go(0);
    w.pull.headRefOid = B;
    await w.go(1);
    expect(w.messages).toHaveLength(1);
    expect(await w.entry()).toMatchObject({ notices: 1 });
    asks(w, "R2");
    await w.go(2);
    asks(w, "R3");
    await w.go(3);
    await w.go(4);
    expect(w.messages.slice(1)).toEqual([2, 3].map((n) => expect.stringContaining(lineOf("changes are asked for", n, B))));
    fails(w);
    conflicts(w);
    await w.go(5);
    w.pull.headRefOid = A;
    await w.go(6);
    expect(w.messages.slice(3)).toEqual([[4, B], [5, A]].map(([n, sha]) => expect.stringContaining(lineOf("its checks failed; it conflicts with its base branch", Number(n), String(sha)))));
  });

  it("a request without an id is told once per head", async () => {
    const w = await world({ live: true });
    Object.assign(w.pull, { reviewDecision: "CHANGES_REQUESTED" });
    await w.go(0);
    await w.go(1);
    w.pull.headRefOid = B;
    await w.go(2);
    expect(w.messages).toHaveLength(2);
  });
});

describe("nothing is told", () => {
  const hold = async (w: World) => {
    await w.store.post(sampleTriageDecision({ id: "merge-triage-7-x", pr: PR, track: PR, evidence: [{ fact: `The head commit is ${A}, and the base branch is main`, source: "x" }] }));
    await w.store.answer("merge-triage-7-x", { chosen: "hold", by: "cli" });
    await w.store.acted("merge-triage-7-x", "hold");
  };
  it.each<[string, (w: World) => unknown]>([
    ["a draft", (w) => (w.pull.isDraft = true)],
    ["another base branch", (w) => (w.pull.baseRefName = "next")],
    ["one off the triage's record", (w) => w.record()],
    ["a hold on this head", hold],
    ["checks that still run", (w) => (w.pull.checks = "PENDING")],
  ])("for %s", async (_, change) => {
    const w = await world({ live: true });
    fails(w);
    await change(w);
    await w.go(0);
    expect(w.told()).toEqual([]);
  });

  it("for a cause that only the record holds", async () => {
    const w = await world({ live: true });
    fails(w);
    w.tmux.screen = TYPED_SCREEN;
    await w.go(0);
    w.tmux.screen = EMPTY_SCREEN;
    w.hook.before = (op) => (op === "KlyroPullDetails" ? Response.json({ message: "no" }, { status: 403 }) : undefined);
    await w.go(1);
    expect(w.told()).toEqual([]);
    w.hook.before = undefined;
    w.pull.checks = "PENDING";
    await w.go(2);
    expect(w.told()).toEqual([]);
    fails(w);
    await w.go(3);
    expect(w.messages).toHaveLength(1);
  });
});

describe("a notice that does not go out", () => {
  it.each<[string, boolean, (w: World) => unknown, (w: World) => unknown]>([
    ["a menu", true, (w) => (w.tmux.screen = MENU_SCREEN), (w) => (w.tmux.screen = EMPTY_SCREEN)],
    ["a typed line", true, (w) => (w.tmux.screen = TYPED_SCREEN), (w) => (w.tmux.screen = EMPTY_SCREEN)],
    ["the trust prompt", true, (w) => (w.tmux.screen = TRUST), (w) => (w.tmux.screen = EMPTY_SCREEN)],
    ["a start that throws", false, (w) => (w.tmux.startFails = true), (w) => (w.tmux.startFails = false)],
    ["sessions that cannot be listed", true, (w) => (w.tmux.listFails = 2), (w) => (w.tmux.listFails = Number.POSITIVE_INFINITY)],
  ])("%s leaves the record as it was, and the next run tries again", async (_, live, block, free) => {
    const w = await world({ live });
    fails(w);
    block(w);
    const first = await w.go(0);
    expect(first.notes).toContain(`the triage was not told what stands against ${PR}`);
    const before = await w.text();
    expect(JSON.parse(before ?? "").changes[0]).not.toHaveProperty("notices");
    await w.go(1);
    expect(await w.text()).toBe(before);
    expect(w.told()).toEqual([]);
    expect(await w.item()).toBeUndefined();
    free(w);
    await w.go(2);
    expect(w.told()).toEqual([expect.stringContaining(lineOf("its checks failed"))]);
  });

  it("a start that throws after tmux made the session counts as one", async () => {
    const w = await world();
    fails(w);
    w.tmux.startFails = "after";
    // The clerk that lost the start still has the record of an earlier session of that name.
    await writeFile(w.at("sessions.json"), JSON.stringify({ version: 1, sessions: [{ name: TRIAGE_SESSION, role: "triage", ref: "friction", cwd: w.at("triage"), startedAt: new Date(w.clock.now() - HOUR).toISOString() }] }));
    expect((await w.go(0)).actions).toContain(`start ${TRIAGE_SESSION}`);
    expect(await w.entry()).toMatchObject({ notices: 1 });
  });

  it("a record that cannot be written sends and starts nothing over several runs", async () => {
    for (const live of [true, false]) {
      const w = await world({ live });
      fails(w);
      await writeFile(w.at("triage-trouble.lock"), String(process.pid));
      for (const hours of [0, 1, 2]) expect((await w.go(hours)).notes).toContain("triage-trouble.json could not be written");
      expect(w.told()).toEqual([]);
      await rm(w.at("triage-trouble.lock"));
      await w.go(3);
      expect(w.told()).toHaveLength(1);
    }
  });

  it("a record that cannot be read tells nothing", async () => {
    const w = await world({ live: true });
    fails(w);
    await writeFile(w.file, "{");
    await w.go(0);
    expect(w.told()).toEqual([]);
    expect(await w.text()).toBe("{");
  });

  it("a run that cannot be recorded still counts, and at most 5 sessions start", async () => {
    const w = await world();
    await mkdir(w.at("triage-runs.jsonl"));
    fails(w);
    for (let i = 1; i <= 8; i++) {
      w.pull.headRefOid = String(i).repeat(40);
      w.tmux.live = false;
      const { notes } = await w.go(i / 10);
      if (i <= 5) expect(notes).toContain("its run could not be recorded for the cost report");
    }
    expect(w.prompts).toHaveLength(5);
  });
});

describe("after 5 notices", () => {
  it.each<[string, (w: World) => Promise<unknown>]>([
    ["at once", async () => {}],
    ["after a draft", async (w) => {
      w.pull.isDraft = true;
      await w.go(1);
      w.pull.isDraft = false;
    }],
    ["after a run that did not follow it", async (w) => {
      w.pull.baseRefName = "next";
      await w.go(1);
      w.pull.baseRefName = "main";
    }],
    ["after it was off the triage's record", async (w) => {
      await w.record();
      await w.go(1);
      await w.record(PR);
    }],
  ])("%s, new trouble gives the item with its reason and no notice", async (_, between) => {
    const w = await spent();
    await between(w);
    w.pull.headRefOid = B;
    fails(w);
    await w.go(2);
    expect(await w.item()).toMatchObject({ text: itemText(FIVE, "its checks failed", B) });
    w.tmux.live = false;
    await w.go(3);
    expect(w.told()).toHaveLength(5);
  });

  it("what was told goes 30 days after the entry left the record, and at once when it is closed", async () => {
    const w = await spent();
    await w.record();
    // The end of the last failure, at 0.6 hours, was its last change.
    await w.go(29 * 24);
    expect(await w.entry()).toMatchObject({ notices: 5 });
    await w.go(31 * 24);
    expect(await w.entry()).toBeUndefined();

    const closed = await spent();
    closed.pull.state = "CLOSED";
    await closed.go(1);
    expect(await closed.entry()).toBeUndefined();
  });
});

describe("a triage that is off or paused", () => {
  const pause = async (w: World) => {
    for (const hours of [-50, -25]) await recordTriageStart(w.paths.stateDir, w.clock.now() + hours * HOUR, 1);
  };
  const setups: Array<[string, () => Promise<World>, string, (w: World) => unknown]> = [
    ["off", () => world({ self: { enabled: false } }), OFF, (w) => w.configure()],
    ["paused", async () => {
      const w = await world({ self: { triageStopAfter: 2 } });
      await pause(w);
      return w;
    }, PAUSED, (w) => w.configure({ triageStopAfter: 3 })],
  ];

  it.each(setups)("%s: the item with its reason on that run, until a start", async (_, make, why, on) => {
    const w = await make();
    fails(w);
    await w.go(0);
    expect(await w.item()).toMatchObject({ text: itemText(why, "its checks failed") });
    const before = await w.text();
    await w.go(1);
    expect(await w.text()).toBe(before);
    expect(await w.item()).toMatchObject({ at: w.clock.now() - HOUR });
    expect(w.told()).toEqual([]);
    await on(w);
    await w.go(2);
    expect(w.prompts).toHaveLength(1);
    expect(await w.item()).toBeUndefined();
    expect(await w.entry()).not.toHaveProperty("noStart");
  });

  it("a session that is there is still told", async () => {
    const w = await world({ live: true, self: { enabled: false } });
    fails(w);
    await w.go(0);
    expect(w.messages).toHaveLength(1);
    expect(await w.item()).toBeUndefined();
  });

  it("the item goes with the cause that was not told, and comes back for the told one after its 24 hours", async () => {
    const w = await world();
    fails(w);
    await w.go(0);
    w.tmux.live = false;
    await w.configure({ enabled: false });
    conflicts(w);
    await w.go(1);
    expect(await w.item()).toMatchObject({ text: itemText(OFF, "its checks failed; it conflicts with its base branch") });
    Object.assign(w.pull, { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" });
    await w.go(2);
    expect(await w.item()).toBeUndefined();
    await w.go(24);
    expect((await w.item())?.text).toContain("for over a day: its checks failed.");
  });
});

it("no text of the pull request reaches the message, the prompt or the item", async () => {
  for (const live of [true, false]) {
    const w = await world({ live, pull: { checks: "FAILURE", rollupContexts: [{ __typename: "StatusContext", context: MARK, state: "FAILURE", description: MARK }] } });
    Object.assign(w.pull, { reviewDecision: "CHANGES_REQUESTED", reviews: [{ state: "CHANGES_REQUESTED", oid: A, by: MARK, id: MARK, at: "2026-12-10T11:30:00Z" }] });
    conflicts(w);
    await w.go(0);
    await w.go(24);
    expect(w.told()).toEqual([expect.stringContaining(lineOf("its checks failed; changes are asked for; it conflicts with its base branch"))]);
    expect(await w.item()).toBeDefined();
    expect(w.told().join("") + JSON.stringify(await w.item())).not.toContain(MARK);
  }
});

it("a dry run writes no file, sends and starts nothing, and says what it would do", async () => {
  for (const [live, self, says] of [
    [true, {}, `would tell ${TRIAGE_SESSION} what stands against ${PR}`],
    [false, {}, `would start ${TRIAGE_SESSION} for what stands against ${PR}`],
    [false, { enabled: false }, `would raise in the inbox that ${PR} of the triage stands still`],
  ] as const) {
    const w = await world({ live, self });
    await w.go(0);
    fails(w);
    const files = async () => {
      const names = (await readdir(w.paths.stateDir, { recursive: true })).sort();
      const texts = await Promise.all(names.filter((n) => n.endsWith(".json") || n.endsWith(".jsonl")).map(async (n) => [n, await readFile(w.at(n), "utf8")]));
      return { names, texts };
    };
    const before = await files();
    expect((await w.go(0, true)).actions).toContain(says);
    expect(await files()).toEqual(before);
    expect(w.told()).toEqual([]);
  }
});

it("the scorecard shows the run with what it spent", async () => {
  const w = await world();
  fails(w);
  await w.go(0);
  const folder = join(w.paths.stateDir, "projects", w.at("triage").replace(/[^A-Za-z0-9]/g, "-"));
  await mkdir(folder, { recursive: true });
  await appendFile(join(folder, "s.jsonl"), `${JSON.stringify({ type: "assistant", timestamp: new Date(w.clock.now() + 1000).toISOString(), requestId: "r", message: { id: "m", usage: { input_tokens: 10, output_tokens: 5 } } })}\n`);
  w.clock.advance(HOUR);
  expect(await w.cli("scorecard")).toContain("for 1 pull request; handled none; 1 model requests, 10 input and 5 output tokens on claude-code");
});

describe("the order of the calls on the record", () => {
  const change = parseChangeRef(PR);
  const failing = { checks: true, changes: false, conflict: false };
  const open = async () => TriageTrouble.open({ stateDir: (await tempPaths()).stateDir, clock: new FakeClock() });
  const raise = (trouble: TriageTrouble) => trouble.raise({ escalated: {} }, "clerk", true, () => {});

  it("refuses the items before the telling", async () => {
    await expect(raise(await open())).rejects.toThrow("out of order");
  });

  it("refuses a read, a second telling and the items while a notice is sent, and puts the entries back", async () => {
    const trouble = await open();
    trouble.judge(change, A, failing);
    const result = await trouble.tell(async () => {
      expect(() => trouble.judge(change, B, failing)).toThrow("out of order");
      await expect(trouble.tell(async () => undefined)).rejects.toThrow("out of order");
      await expect(raise(trouble)).rejects.toThrow("out of order");
      throw new Error("no pane");
    });
    expect(result).toMatchObject({ as: "failed", why: "no pane", restored: true });
  });

  it("refuses a read and a second telling after it", async () => {
    const trouble = await open();
    expect(await trouble.tell(async () => undefined)).toEqual({ as: "nothing" });
    expect(() => trouble.judge(change, A, failing)).toThrow("out of order");
    expect(() => trouble.sawHead(change, A)).toThrow("out of order");
    expect(() => trouble.clear(change, A)).toThrow("out of order");
    expect(() => trouble.keepOnly([])).toThrow("out of order");
    await expect(trouble.remove(change)).rejects.toThrow("out of order");
    await expect(trouble.tell(async () => undefined)).rejects.toThrow("out of order");
    await raise(trouble);
  });
});
