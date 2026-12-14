import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Inbox } from "../src/decisions/inbox.js";
import { postSchema } from "../src/decisions/model.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { runDoctor } from "../src/doctor.js";
import { EventBus } from "../src/events/bus.js";
import type { LinkedPull } from "../src/github/pulls.js";
import { Clerk } from "../src/pipeline/clerk.js";
import { ClerkStateStore, emptyState } from "../src/pipeline/state.js";
import {
  classifyStall,
  promptBox,
  readyShortBase,
  SCREEN_SECRET_PATTERNS,
  STALL_CAUSES,
  type StallInput,
  screenLines,
  typedPromptText,
} from "../src/pipeline/watchdog.js";
import type { SessionActivity } from "../src/sessions/activity.js";
import type { SessionView } from "../src/sessions/service.js";
import type { Ticket } from "../src/tickets/model.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { DEFAULT_SWITCHES, type TrackSwitches } from "../src/tracks/registry.js";
import { FakeClock, fakeGraphQlFetch, fakeRunner, tempDir, tempPaths } from "./helpers.js";

/** Runs the doctor offline: a fake runner and a fake GitHub. */
function doctorAt(paths: Awaited<ReturnType<typeof tempPaths>>, now: number, screens: ReadonlyMap<string, string> = new Map()) {
  const body = { data: { viewer: { login: "octo" }, rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } } };
  return runDoctor({
    env: { GITHUB_TOKEN: "test-token" },
    paths,
    run: fakeRunner(() => ({ code: 0, stdout: "1.0" })).run,
    platform: "linux",
    nodeVersion: "v26.0.0",
    now,
    github: { fetch: fakeGraphQlFetch({ body }).fetch, throttle: false },
    readScreen: async (session) => screens.get(session),
  });
}

const MIN = 60_000;
const M = 15 * MIN;
const TRACK = "o/r#1";
const RULE = String.fromCharCode(0x2500).repeat(20);
const CHEVRON = String.fromCharCode(0x276f);
/** Key block lines and a key id built at run time, so secret scanners do not take the fixtures for real keys. */
const KEY = ["PRIVATE", "KEY"].join(" ");
const BEGIN_KEY = `-----BEGIN RSA ${KEY}-----`;
const END_KEY = `-----END RSA ${KEY}-----`;
const KEY_ID = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");

/** A screen whose last lines are Claude Code's input box holding `lines`. */
const boxed = (lines: string[], above = "some output") => [above, RULE, ...lines, RULE, "  ? for shortcuts"].join("\n");

describe("prompt box detectors", () => {
  it("reads the typed text with either prompt mark", () => {
    expect(typedPromptText(boxed(["> fix the bug"]))).toBe("fix the bug");
    expect(typedPromptText(boxed([`${CHEVRON} fix the bug`]))).toBe("fix the bug");
  });

  it("finds nothing typed in an empty box, the placeholder, a menu option, a prompt with no rule above, or a far rule below", () => {
    expect(typedPromptText(boxed(["> "]))).toBeUndefined();
    expect(typedPromptText(boxed(['> Try "refactor this"']))).toBeUndefined();
    expect(typedPromptText(boxed(["> 1. Yes"]))).toBeUndefined();
    expect(typedPromptText(["output", "> fix the bug", RULE].join("\n"))).toBeUndefined();
    expect(typedPromptText([RULE, "> fix the bug", "a", "b", "c", "d", "e", "f", RULE].join("\n"))).toBeUndefined();
    expect(promptBox([RULE, "> fix the bug", "a", "b", "c", "d", "e", RULE].join("\n"))).toEqual({ top: 0, bottom: 7 });
  });

  it("joins a two-line input with one space", () => {
    expect(typedPromptText(boxed(["> fix the", "   bug now"]))).toBe("fix the bug now");
  });
});

const base = { role: "worker" as const, screen: undefined, ticket: { status: "working", closed: false, ciPending: false }, waiting: 0 };
const act = (state: SessionActivity["state"], extra: Partial<SessionActivity> = {}): SessionActivity => ({ state, since: 0, ...extra });

/** One setup per cause, each built so every later rule would match too where it can. */
const CAUSES: Array<[string, StallInput]> = [
  ["folder-trust", { ...base, activity: act("needs-trust"), screen: "Do you want to proceed\nusage limit reached" }],
  ["permission-prompt", { ...base, activity: act("waiting-permission"), screen: "Do you want to proceed?\n1. Yes" }],
  ["menu", { ...base, activity: act("waiting-input", { detail: "Which cache?" }), screen: "usage limit reached" }],
  ["owner-error", { ...base, activity: act("stalled", { failure: { retries: 0, runAt: 1, ownerOnly: true } }), screen: "usage limit reached" }],
  ["usage-limit", { ...base, activity: act("stalled", { failure: { retries: 0, runAt: 1, ownerOnly: false } }), screen: "Claude usage limit reached" }],
  ["api-error", { ...base, activity: act("stalled", { failure: { retries: 2, runAt: 1, ownerOnly: false } }), screen: "gh auth login\nneeds your passkey" }],
  ["gh-login", { ...base, activity: act("idle"), screen: `run gh auth login\nneeds your passkey\n${boxed(["> carry on"])}` }],
  ["passkey", { ...base, activity: act("idle"), screen: `this answer needs your passkey\n${boxed(["> carry on"])}` }],
  [
    "unsent-prompt",
    {
      ...base,
      activity: act("idle"),
      ticket: { status: "review", closed: false, ciPending: false, pull: { pr: "o/r#9", head: "h", approved: false, changesRequested: true } },
      screen: boxed(["> carry on"]),
    },
  ],
  [
    "review-finding",
    {
      ...base,
      activity: act("idle"),
      ticket: { status: "review", closed: false, ciPending: false, pull: { pr: "o/r#9", head: "h", approved: false, changesRequested: true } },
      screen: "done",
    },
  ],
  ["unclassified", { ...base, activity: act("quiet"), screen: "building" }],
];

describe("classifyStall", () => {
  it.each(CAUSES)("names %s, ahead of every later rule", (cause, input) => {
    expect(classifyStall(input)?.cause).toBe(cause);
  });

  it("is owner-only for the causes only the owner can clear, and for a manager's unsent line", () => {
    const owner = CAUSES.filter(([, input]) => classifyStall(input)?.ownerOnly === true).map(([cause]) => cause);
    expect(owner).toEqual(["folder-trust", "permission-prompt", "owner-error", "usage-limit", "gh-login", "passkey"]);
    const manager = { role: "manager" as const, activity: act("idle"), screen: boxed(["> go on"]), waiting: 1 };
    expect(classifyStall(manager)).toEqual({ cause: "unsent-prompt", ownerOnly: true });
    // A screen that could not be read.
    expect(classifyStall({ ...base, activity: act("idle") })?.cause).toBe("unclassified");
  });

  it("names a permission prompt from the notification text when the screen does not show it", () => {
    expect(classifyStall({ ...base, activity: act("waiting-permission", { detail: "Claude needs your permission to use Bash" }) })?.cause).toBe("permission-prompt");
  });

  it("is undefined while the session works or retries, and for a worker waiting on its manager", () => {
    for (const [, input] of CAUSES) {
      for (const state of ["working", "retrying"] as const) expect(classifyStall({ ...input, activity: { ...input.activity, state } })).toBeUndefined();
    }
    expect(classifyStall({ ...base, activity: act("waiting-manager"), screen: "usage limit reached" })).toBeUndefined();
  });

  it("is undefined for a session that should not be working", () => {
    const idle = act("idle");
    const review = { status: "review", closed: false, ciPending: false, pull: { pr: "o/r#9", head: "h", approved: false, changesRequested: false } };
    expect(classifyStall({ ...base, activity: idle, ticket: review })).toBeUndefined();
    expect(classifyStall({ ...base, activity: idle, ticket: { ...review, ciPending: true, pull: { ...review.pull, changesRequested: true } } })).toBeUndefined();
    expect(classifyStall({ ...base, activity: idle, ticket: { status: "working", closed: true, ciPending: false } })).toBeUndefined();
    expect(classifyStall({ role: "manager", activity: idle, screen: undefined, waiting: 0 })).toBeUndefined();
  });
});

describe("screenLines", () => {
  const HIDDEN = "(line hidden: it looks like a token or key)";

  it("says when the screen could not be read", () => {
    expect(screenLines(undefined)).toBe("(the screen could not be read)");
  });

  it("keeps the last 10 non-blank lines, escaped and cut", () => {
    const rows = Array.from({ length: 14 }, (_, i) => `line ${i}`);
    rows.push("", `${String.fromCharCode(27)}[2J`, "ab ".repeat(100));
    const lines = screenLines(rows.join("\n")).split(" | ");
    expect(lines).toHaveLength(10);
    expect(lines[0]).toBe("line 6");
    expect(lines[8]).toBe("\\u001b[2J");
    expect(lines[9]).toHaveLength(200);
    expect(lines[9]?.endsWith("…")).toBe(true);
  });

  it("hides the prompt box", () => {
    const lines = screenLines(boxed(["> secret plan"]));
    expect(lines).toContain("(prompt line hidden)");
    expect(lines).not.toContain("secret plan");
  });

  it.each([
    "token ghp_abc",
    "gho_abc",
    "ghu_abc",
    "ghs_abc",
    "ghr_abc",
    "github_pat_abc",
    END_KEY,
    'curl -H "x: Bearer abc"',
    "sk-ant-abc",
    "key sk-abc123",
    KEY_ID,
    "xoxb-123",
    "Authorization: Bearer abc",
    "A".repeat(40),
  ])("hides %s", (line) => {
    expect(screenLines(`before\n${line}\nafter`)).toBe(`before | ${HIDDEN} | after`);
  });

  it("hides both rows of a token the session's output wrapped, and leaves two plain rows alone", () => {
    const token = ["ghp", "_abcdefghij"].join("");
    expect(screenLines(`a\nsee ${token.slice(0, 3)}\n${token.slice(3)} here\nb`)).toBe(`a | ${HIDDEN} | ${HIDDEN} | b`);
    expect(screenLines("build the\nproject now")).toBe("build the | project now");
  });

  it("hides the row after a hidden row that fills the screen's width, where a long token's tail wraps", () => {
    const border = "─".repeat(100);
    const head = `export GITHUB_TOKEN=${["ghp", "_"].join("")}${"ABCDEFGHIJKLMNOPQRS".padEnd(76, "x")}`;
    expect(head).toHaveLength(100);
    expect(screenLines(`${border}\n${head}\nTUVWXYZ0123456789abcdefg\nlast part\ndone`)).toBe(
      `${border} | ${HIDDEN} | ${HIDDEN} | last part | done`,
    );
    expect(screenLines(`${border}\n${head}\n${head}\nTUVWXYZ0123456789abcdefg\ndone`)).toBe(
      `${border} | ${HIDDEN} | ${HIDDEN} | ${HIDDEN} | done`,
    );
    expect(screenLines(`${border}\nBearer abc\nafter`)).toBe(`${border} | ${HIDDEN} | after`);
  });

  it("has one pattern per listed rule, and leaves ordinary words alone", () => {
    expect(SCREEN_SECRET_PATTERNS).toHaveLength(14);
    expect(screenLines("task-list\nrisk-free")).toBe("task-list | risk-free");
  });

  it("hides a whole private key block, an unterminated one to the end, and a bare base64 line", () => {
    const block = ["start", BEGIN_KEY, "MIIEow", "AKCAQ", END_KEY, "end"].join("\n");
    expect(screenLines(block)).toBe("start | (lines hidden: a private key) | end");
    expect(screenLines(["start", BEGIN_KEY, "MIIEow", "end"].join("\n"))).toBe("start | (lines hidden: a private key)");
    expect(screenLines(`a\n${"Qk9".repeat(21)}a\nb`)).toBe(`a | ${HIDDEN} | b`);
  });
});

const ticket = (n: number, status: Ticket["status"], extra: Partial<Ticket> = {}): Ticket => ({
  ref: parseIssueRef(`o/r#${n}`),
  title: `Ticket ${n}`,
  url: `https://github.com/o/r/issues/${n}`,
  closed: false,
  status,
  labels: [`klyro:${status}`],
  blockedBy: [],
  blockersUnread: 0,
  askBeforeMerge: false,
  ...extra,
});

const pull = (n: number, extra: Partial<LinkedPull> = {}): LinkedPull => ({
  ref: parseIssueRef(`o/r#${n}`),
  url: `https://github.com/o/r/pull/${n}`,
  state: "open",
  draft: false,
  headSha: "c".repeat(40),
  headRef: "klyro/2",
  checks: "success",
  mergeState: "blocked",
  reviewDecision: "changes_requested",
  approvedAtHead: false,
  closesCount: 1,
  author: "owner",
  baseRef: "main",
  defaultBranch: "main",
  conflicting: false,
  statuses: [],
  ...extra,
});

const WORKER = "klyro-worker-o-r-2";
const MANAGER = "klyro-manager-o-r-1";

/** A clerk over a fake track and sessions, with a real event bus, decision store and state file. */
async function world(options: { inbox?: boolean; thresholdMinutes?: number } = {}) {
  const dir = await tempDir();
  const clock = new FakeClock();
  const t0 = clock.now();
  const track = { tickets: [ticket(2, "working")] as Ticket[], closed: false, fail: false };
  let switches: TrackSwitches = { ...DEFAULT_SWITCHES };
  let registered = true;
  const sessions: SessionView[] = [];
  const screens = new Map<string, string>();
  const linked = new Map<number, LinkedPull[]>();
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
  });
  const fail: { withdraw?: Error; post?: Error; cursor?: Error } = {};
  const inboxView = {
    post: (input: unknown, opts: { fresh?: boolean; clerk?: boolean } = {}) => {
      if (fail.post !== undefined) return Promise.reject(fail.post);
      return inbox.post(input, opts);
    },
    viewOf: inbox.viewOf.bind(inbox),
    url: inbox.url,
    store: Object.assign(Object.create(store) as DecisionStore, {
      withdraw: (id: string, reason: string) => (fail.withdraw !== undefined ? Promise.reject(fail.withdraw) : store.withdraw(id, reason)),
    }),
  };
  const appended: string[] = [];
  const state = new ClerkStateStore(join(dir, "clerk.json"));
  const screenReads: string[] = [];
  const clerk = (dryRun = false) =>
    new Clerk({
      tracks: {
        read: async (ref) => {
          if (track.fail) throw new Error("GitHub is down");
          return {
            fresh: true,
            track: { ref, title: "Track", url: "", closed: track.closed, labelled: true, tickets: track.tickets, ticketsTruncated: false, fetchedAt: new Date(clock.now()).toISOString() },
          };
        },
        setStatus: async () => ({}) as never,
        readBrief: async () => {
          throw new Error("not in tests");
        },
        readResult: async () => {
          throw new Error("not in tests");
        },
      },
      registry: { list: async () => (registered ? [{ ref: parseIssueRef(TRACK), addedAt: new Date(t0).toISOString(), switches }] : []) },
      sessions: {
        list: async () => [...sessions],
        stop: async () => ({}) as never,
        trustProblems: async () => [{ check: "c" as const, text: "(c) no prompt" }],
        answerTrust: async () => {},
        readScreen: async (name: string) => {
          screenReads.push(name);
          return screens.get(name);
        },
      },
      events: {
        append: async (ref, list) => {
          for (const e of list) appended.push(e.type);
          return events.append(ref, list);
        },
        read: (ref, after) => events.read(ref, after),
        cursor: async (ref) => {
          if (fail.cursor !== undefined) throw fail.cursor;
          return events.cursor(ref);
        },
      },
      pulls: {
        linked: async (ref) => linked.get(ref.number) ?? [],
        merge: async () => {},
        closeIssue: async () => {},
        body: async () => "",
        viewer: async () => "owner",
      },
      state,
      stateDir: dir,
      clock,
      dryRun,
      ...(options.inbox === false ? {} : { inbox: inboxView }),
      ...(options.thresholdMinutes !== undefined ? { watchdog: parseConfig({ watchdog: { thresholdMinutes: options.thresholdMinutes } }).watchdog } : {}),
    });
  const addSession = (name: string, role: "worker" | "manager", ref: string, activity: SessionActivity | undefined, screen?: string) => {
    sessions.push({
      record: { name, role, ref, cwd: "/w", startedAt: new Date(t0 - 60 * MIN).toISOString(), ...(role === "worker" ? { track: TRACK } : {}) },
      state: "running",
      ...(activity !== undefined ? { activity } : {}),
    });
    if (screen !== undefined) screens.set(name, screen);
  };
  return {
    clock,
    t0,
    track,
    sessions,
    screens,
    linked,
    fail,
    store,
    inbox,
    events,
    appended,
    screenReads,
    dir,
    setSwitches: (next: Partial<TrackSwitches>) => {
      switches = { ...switches, ...next };
    },
    unregister: () => {
      registered = false;
    },
    addSession,
    setActivity: (name: string, activity: SessionActivity) => {
      const at = sessions.findIndex((s) => s.record.name === name);
      const view = sessions[at];
      if (view !== undefined) sessions[at] = { ...view, activity };
    },
    worker: (activity: SessionActivity, screen = "plain output") => addSession(WORKER, "worker", "o/r#2", activity, screen),
    manager: (activity: SessionActivity, screen = "plain output") => addSession(MANAGER, "manager", TRACK, activity, screen),
    run: (dryRun = false) => clerk(dryRun).run(),
    state: () => state.read(),
    at: (ms: number) => {
      clock.time = t0 + ms;
    },
  };
}

type World = Awaited<ReturnType<typeof world>>;

const idleAt = (w: World): SessionActivity => ({ state: "idle", since: w.t0 - 5 * MIN });


describe("stall watchdog in the clerk run", () => {
  it("raises a usage limit to Needs you at the threshold, not a minute before, with its fixed text", async () => {
    const w = await world();
    w.worker({ state: "idle", since: w.t0 - 5 * MIN }, "Claude usage limit reached; limit will reset at 5pm");
    await w.run();
    w.at(M - MIN);
    let report = await w.run();
    let s = await w.state();
    expect(s.watchdog[`session:${WORKER}`]).toMatchObject({ cause: "usage-limit", ownerOnly: true, since: w.t0, fixes: 0, role: "worker", ticket: "o/r#2" });
    expect(Object.keys(s.escalated).filter((k) => k.startsWith("stall:"))).toEqual([]);
    w.at(M);
    report = await w.run();
    s = await w.state();
    expect(s.escalated[`stall:usage-limit:${WORKER}`]).toEqual({
      kind: "stall",
      track: TRACK,
      ticket: "o/r#2",
      session: WORKER,
      state: "idle",
      since: w.t0 - 5 * MIN,
      at: w.t0 + M,
      text: `${WORKER} stopped at the Claude usage limit, first seen 15 min ago; once it resets, open its terminal and tell it to carry on`,
    });
    expect(report.actions).toContain(`raise ${WORKER} (usage-limit) to Needs you`);
    // The session watch's own item for that worker is replaced.
    expect(Object.values(s.escalated).filter((e) => e.session === WORKER)).toHaveLength(1);
    expect(await w.store.list()).toEqual([]);
    // Later runs write it again, without a second raise line.
    w.at(M + 10 * MIN);
    report = await w.run();
    expect(report.actions.filter((a) => a.startsWith("raise"))).toEqual([]);
    expect((await w.state()).escalated[`stall:usage-limit:${WORKER}`]?.at).toBe(w.t0 + M);
  });

  it.each([
    ["permission-prompt", { state: "waiting-permission", since: 0 } as SessionActivity, "Do you want to proceed?\n❯ 1. Yes", "has waited 15 min on a Claude Code permission prompt that only you can allow or refuse; open its terminal and answer it"],
    ["gh-login", { state: "idle", since: 0 } as SessionActivity, "HTTP 401: Bad credentials", "needs a GitHub login; run gh auth login in a terminal, then open its terminal and tell it to carry on"],
    ["passkey", { state: "idle", since: 0 } as SessionActivity, "the answer needs your passkey", "waits for your passkey; sign the waiting answer on the localhost Decisions page"],
  ])("raises a worker's %s to Needs you at the threshold and posts no decision", async (cause, activity, screen, text) => {
    const w = await world();
    w.worker({ ...activity, since: w.t0 - MIN }, screen);
    await w.run();
    w.at(M - MIN);
    await w.run();
    expect((await w.state()).escalated[`stall:${cause}:${WORKER}`]).toBeUndefined();
    w.at(M);
    await w.run();
    expect((await w.state()).escalated[`stall:${cause}:${WORKER}`]).toMatchObject({ kind: "stall", text: `${WORKER} ${text}` });
    expect(await w.store.list()).toEqual([]);
  });

  it("raises a manager's unsent line to Needs you, never storing the line", async () => {
    const w = await world();
    w.track.tickets = [];
    await w.events.append(parseIssueRef(TRACK), [{ type: "ready-low", detail: "x" }]);
    w.manager({ state: "idle", since: w.t0 - MIN }, boxed(["> brief o/r#3 next"]));
    await w.run();
    w.at(M - MIN);
    await w.run();
    expect((await w.state()).escalated[`stall:unsent-prompt:${MANAGER}`]).toBeUndefined();
    w.at(M);
    await w.run();
    const entry = (await w.state()).escalated[`stall:unsent-prompt:${MANAGER}`];
    expect(entry).toMatchObject({ kind: "stall", track: TRACK, session: MANAGER, text: `${MANAGER} has had a line typed in its prompt and not sent for 15 min; open its terminal and send or clear it` });
    expect(entry?.ticket).toBeUndefined();
    expect(JSON.stringify(await w.state())).not.toContain("brief o/r#3 next");
  });

  it.each([
    ["folder-trust", { state: "needs-trust", since: 0 } as SessionActivity, "Do you trust the files in this folder?"],
    ["menu", { state: "waiting-input", since: 0, detail: "Which cache?" } as SessionActivity, "Which cache?"],
    ["owner-error", { state: "stalled", since: 0, failure: { retries: 0, runAt: 7, ownerOnly: true } } as SessionActivity, "Invalid API key"],
    ["api-error", { state: "stalled", since: 0, failure: { retries: 3, runAt: 7, ownerOnly: false } } as SessionActivity, "API Error: 529"],
    ["unsent-prompt", { state: "idle", since: 0 } as SessionActivity, boxed(["> push it"])],
  ])("records a worker's %s past 2M and adds no item, decision, health or event", async (cause, activity, screen) => {
    const w = await world();
    w.worker({ ...activity, since: w.t0 - MIN }, screen);
    await w.run();
    w.at(2 * M + MIN);
    await w.run();
    const s = await w.state();
    expect(s.watchdog[`session:${WORKER}`]).toMatchObject({ cause, fixes: 0 });
    expect(s.watchdog[`session:${WORKER}`]?.health).toBeUndefined();
    expect(Object.keys(s.escalated).filter((k) => k.startsWith("stall:"))).toEqual([]);
    expect(await w.store.list()).toEqual([]);
    // The same runs with the watchdog never acting append exactly the same events: the watchdog adds none.
    const quiet = await world({ thresholdMinutes: 240 });
    quiet.worker({ ...activity, since: quiet.t0 - MIN }, screen);
    await quiet.run();
    quiet.at(2 * M + MIN);
    await quiet.run();
    expect(w.appended).toEqual(quiet.appended);
  });

  it("records a worker's review-finding with its PR head, and sets the ticket's pull", async () => {
    const w = await world();
    w.track.tickets = [ticket(2, "review")];
    w.linked.set(2, [pull(9)]);
    w.worker({ state: "idle", since: w.t0 - MIN }, "all done");
    await w.run();
    w.at(2 * M + MIN);
    await w.run();
    const s = await w.state();
    expect(s.tickets["o/r#2"]?.pull).toEqual({ pr: "o/r#9", head: "c".repeat(40), approved: false, changesRequested: true });
    expect(s.watchdog[`session:${WORKER}`]).toMatchObject({ cause: "review-finding", head: "c".repeat(40), fixes: 0 });
    expect(Object.keys(s.escalated).filter((k) => k.startsWith("stall:"))).toEqual([]);
  });

  it("counts a failing klyro/review status set by the owner as changes requested, and leaves a worker in review alone otherwise", async () => {
    const w = await world();
    w.track.tickets = [ticket(2, "review")];
    w.linked.set(2, [pull(9, { reviewDecision: "review_required", statuses: [{ context: "klyro/review", state: "failure", creator: "Owner", description: "" }] })]);
    w.worker({ state: "idle", since: w.t0 - MIN }, "all done");
    await w.run();
    expect((await w.state()).tickets["o/r#2"]?.pull?.changesRequested).toBe(true);
    w.linked.set(2, [pull(9, { reviewDecision: "review_required", statuses: [{ context: "klyro/review", state: "failure", creator: "someone", description: "" }] })]);
    await w.run();
    const s = await w.state();
    expect(s.tickets["o/r#2"]?.pull?.changesRequested).toBe(false);
    expect(s.watchdog[`session:${WORKER}`]).toBeUndefined();
    // Changes requested but checks still running: not a candidate either.
    w.linked.set(2, [pull(9, { checks: "pending" })]);
    await w.run();
    expect((await w.state()).watchdog[`session:${WORKER}`]).toBeUndefined();
  });

  it.each(["waiting-permission", "waiting-input", "quiet", "stalled"] as const)("only records a manager that is %s with events waiting", async (state) => {
    const w = await world();
    w.track.tickets = [];
    await w.events.append(parseIssueRef(TRACK), [{ type: "ready-low", detail: "x" }]);
    w.manager({ state, since: w.t0 - MIN, ...(state === "stalled" ? { failure: { retries: 0, runAt: 1, ownerOnly: false } } : {}) }, "Claude usage limit reached");
    await w.run();
    w.at(2 * M + MIN);
    await w.run();
    const s = await w.state();
    expect(s.watchdog[`session:${MANAGER}`]?.cause).toBeDefined();
    expect(s.watchdog[`session:${MANAGER}`]?.health).toBeUndefined();
    expect(Object.keys(s.escalated).filter((k) => k.startsWith("stall:"))).toEqual([]);
    expect(await w.store.list()).toEqual([]);
  });

  it("does not check a manager with no events waiting", async () => {
    const w = await world();
    w.track.tickets = [];
    // No ready-low event either.
    w.setSwitches({ readyFloor: 0 });
    w.manager({ state: "idle", since: w.t0 - MIN }, boxed(["> go"]));
    await w.run();
    expect((await w.state()).watchdog).toEqual({});
  });

  it("keeps since and fixes while the cause and head stand, and starts over on a new API error run", async () => {
    const w = await world();
    w.worker({ state: "stalled", since: w.t0 - MIN, failure: { retries: 1, runAt: 100, ownerOnly: false } }, "API Error");
    await w.run();
    const s = await w.state();
    const key = `session:${WORKER}`;
    expect(s.watchdog[key]).toMatchObject({ cause: "api-error", head: "100", since: w.t0 });
    (s.watchdog[key] as { fixes: number }).fixes = 1;
    await new ClerkStateStore(join(w.dir, "clerk.json")).write(s, w.clock.now());
    w.setActivity(WORKER, { state: "stalled", since: w.t0 + 2 * MIN, failure: { retries: 2, runAt: 100, ownerOnly: false } });
    w.at(5 * MIN);
    await w.run();
    expect((await w.state()).watchdog[key]).toMatchObject({ since: w.t0, fixes: 1, activitySince: w.t0 + 2 * MIN });
    w.setActivity(WORKER, { state: "stalled", since: w.t0 + 6 * MIN, failure: { retries: 0, runAt: 200, ownerOnly: false } });
    w.at(7 * MIN);
    await w.run();
    expect((await w.state()).watchdog[key]).toMatchObject({ head: "200", since: w.t0 + 7 * MIN, fixes: 0 });
  });

  it("marks an unclassified worker once at the threshold, stores no screen text, and the doctor reads its lines live", async () => {
    const w = await world();
    const rows = Array.from({ length: 12 }, (_, i) => `step ${i}`);
    rows.push(`${String.fromCharCode(27)}[2J`, "yz ".repeat(100));
    // Quiet, not idle: an idle worker with a typed line is an unsent prompt.
    w.worker({ state: "quiet", since: w.t0 - 11 * MIN }, `${rows.join("\n")}\n${boxed(["> secret plan"], "z")}`);
    await w.run();
    w.at(M - MIN);
    await w.run();
    expect((await w.state()).watchdog[`session:${WORKER}`]?.health).toBeUndefined();
    w.at(M);
    const report = await w.run();
    const health = (await w.state()).watchdog[`session:${WORKER}`]?.health;
    expect(report.actions).toContain(`record ${WORKER} as stalled (unclassified)`);
    expect(health?.at).toBe(w.t0 + M);
    expect(health).toEqual({ at: w.t0 + M, state: "quiet" });
    const stored = JSON.stringify(await w.state());
    expect(stored).not.toContain("step 11");
    expect(stored).not.toContain("secret plan");

    const paths = await tempPaths();
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(join(paths.stateDir, "clerk.json"), stored);
    const screen = w.screens.get(WORKER) ?? "";
    const doctor = await doctorAt(paths, w.t0 + M + 3 * MIN, new Map([[WORKER, screen]]));
    const stalls = doctor.find((c) => c.name === "stalls");
    expect(stalls?.status).toBe("warn");
    expect(stalls?.detail).toBe(`1 stalled session(s): ${WORKER} (o/r#2): quiet with nothing Klyro can name for 18 min; last lines: ${screenLines(screen)}`);
    const lines = screenLines(screen).split(" | ");
    expect(lines).toHaveLength(10);
    expect(lines).toContain("\\u001b[2J");
    expect(lines).toContain("(prompt line hidden)");
    expect(lines.find((l) => l.startsWith("yz "))).toHaveLength(200);
    expect(stalls?.detail).not.toContain("secret plan");

    const unread = (await doctorAt(paths, w.t0 + M + 3 * MIN)).find((c) => c.name === "stalls");
    expect(unread?.detail).toBe(`1 stalled session(s): ${WORKER} (o/r#2): quiet with nothing Klyro can name for 18 min; its screen could not be read: klyro session peek ${WORKER}`);

    w.screens.set(WORKER, "something else");
    w.at(M + 20 * MIN);
    const again = await w.run();
    expect((await w.state()).watchdog[`session:${WORKER}`]?.health).toEqual(health);
    expect(again.actions.filter((a) => a.startsWith("record"))).toEqual([]);
  });

  it("classifies an idle worker whose screen cannot be read as unclassified", async () => {
    const w = await world();
    w.worker(idleAt(w));
    w.screens.delete(WORKER);
    await w.run();
    w.at(M);
    await w.run();
    expect((await w.state()).watchdog[`session:${WORKER}`]?.health).toEqual({ at: w.t0 + M, state: "idle" });
  });

  it("deletes the entry and the item once the worker works again, or the session is gone", async () => {
    const w = await world();
    w.worker(idleAt(w), "usage limit reached");
    await w.run();
    w.at(M);
    await w.run();
    expect((await w.state()).escalated[`stall:usage-limit:${WORKER}`]).toBeDefined();
    w.setActivity(WORKER, { state: "working", since: w.t0 + M });
    w.at(M + MIN);
    await w.run();
    let s = await w.state();
    expect(s.watchdog[`session:${WORKER}`]).toBeUndefined();
    expect(s.escalated[`stall:usage-limit:${WORKER}`]).toBeUndefined();
    w.setActivity(WORKER, idleAt(w));
    await w.run();
    expect((await w.state()).watchdog[`session:${WORKER}`]).toBeDefined();
    w.sessions.splice(0);
    await w.run();
    s = await w.state();
    expect(s.watchdog).toEqual({});
  });

  it("gives no entry to a session with no activity, on a paused track or on a closed one, and deletes an old one", async () => {
    const w = await world();
    w.worker(idleAt(w));
    await w.run();
    expect((await w.state()).watchdog[`session:${WORKER}`]).toBeDefined();
    w.setSwitches({ paused: true });
    await w.run();
    expect((await w.state()).watchdog[`session:${WORKER}`]).toBeUndefined();
    w.setSwitches({ paused: false });
    await w.run();
    w.track.closed = true;
    await w.run();
    expect((await w.state()).watchdog[`session:${WORKER}`]).toBeUndefined();
    w.track.closed = false;
    await w.run();
    w.sessions[0] = { record: w.sessions[0]!.record, state: "running" };
    await w.run();
    expect((await w.state()).watchdog[`session:${WORKER}`]).toBeUndefined();
  });

  it("does not read the screen of a working session", async () => {
    const w = await world();
    w.worker({ state: "working", since: w.t0 });
    await w.run();
    expect(w.screenReads).toEqual([]);
  });

  it("leaves a manager's entry alone, with a note, when its event cursor cannot be read", async () => {
    const w = await world();
    w.track.tickets = [];
    await w.events.append(parseIssueRef(TRACK), [{ type: "ready-low", detail: "x" }]);
    w.manager({ state: "idle", since: w.t0 - MIN });
    await w.run();
    const before = (await w.state()).watchdog[`session:${MANAGER}`];
    expect(before).toBeDefined();
    w.fail.cursor = new Error("disk");
    w.setActivity(MANAGER, { state: "working", since: w.t0 });
    const report = await w.run();
    expect(report.notes.some((n) => n.includes(MANAGER) && n.includes("disk"))).toBe(true);
    expect((await w.state()).watchdog[`session:${MANAGER}`]).toEqual(before);
  });

  it("waits longer with a larger threshold", async () => {
    const w = await world({ thresholdMinutes: 30 });
    w.worker(idleAt(w), "usage limit reached");
    await w.run();
    w.at(20 * MIN);
    await w.run();
    expect((await w.state()).escalated[`stall:usage-limit:${WORKER}`]).toBeUndefined();
    w.at(30 * MIN);
    await w.run();
    expect((await w.state()).escalated[`stall:usage-limit:${WORKER}`]).toBeDefined();
  });

  it("replaces a worker's API error item from the session watch with its own usage-limit item", async () => {
    const w = await world();
    // No manager listens, so the session watch raises the stalled worker at once.
    w.worker({ state: "stalled", since: w.t0 - 5 * MIN, failure: { retries: 0, runAt: 1, ownerOnly: false } }, "usage limit reached");
    await w.run();
    expect(Object.values((await w.state()).escalated).filter((e) => e.session === WORKER).map((e) => e.kind)).toEqual([undefined]);
    w.at(M);
    await w.run();
    const items = Object.entries((await w.state()).escalated).filter(([, e]) => e.session === WORKER);
    expect(items.map(([k]) => k)).toEqual([`stall:usage-limit:${WORKER}`]);
  });

  it("only says what it would do in a dry run", async () => {
    const w = await world();
    w.worker(idleAt(w), "usage limit reached");
    await w.run();
    w.at(M);
    const report = await w.run(true);
    expect(report.actions).toContain(`would raise ${WORKER} (usage-limit) to Needs you`);
    expect((await w.state()).escalated[`stall:usage-limit:${WORKER}`]).toBeUndefined();
  });

  it("reads a clerk.json written before the watchdog without losing anything", async () => {
    const dir = await tempDir();
    const old = { ...emptyState(), tickets: { "o/r#2": { track: TRACK, status: "working", closed: false, ciPending: false } }, escalated: { k: { track: TRACK, session: "s", state: "idle", since: 1, at: 2, text: "t" } }, approvals: { "o/r#9@abc": 5 } } as Record<string, unknown>;
    delete old.watchdog;
    await writeFile(join(dir, "clerk.json"), JSON.stringify(old));
    const read = await new ClerkStateStore(join(dir, "clerk.json")).read();
    expect(read.watchdog).toEqual({});
    expect(read.tickets["o/r#2"]).toEqual({ track: TRACK, status: "working", closed: false, ciPending: false });
    expect(read.escalated.k).toEqual({ track: TRACK, session: "s", state: "idle", since: 1, at: 2, text: "t" });
    expect(read.approvals).toEqual({ "o/r#9@abc": 5 });
  });
});

describe("ready-short decision", () => {
  /** A track with nothing startable and `o/r#3` new, and an idle manager with nothing waiting. */
  async function short(options: { inbox?: boolean } = {}) {
    const w = await world(options);
    w.track.tickets = [ticket(3, "new")];
    w.manager({ state: "idle", since: w.t0 - M });
    return w;
  }
  const base = readyShortBase(TRACK);

  it("asks once at the threshold, with a valid decision, and not again", async () => {
    const w = await short();
    await w.run();
    expect(await w.store.list()).toEqual([]);
    expect((await w.state()).watchdog[`track:${TRACK}`]).toMatchObject({ cause: "ready-short", ownerOnly: true, since: w.t0, fixes: 0 });
    w.at(M - MIN);
    await w.run();
    expect(await w.store.list()).toEqual([]);
    w.at(M);
    const report = await w.run();
    const [decision] = await w.store.list();
    expect(decision?.posted.id).toMatch(/^stall-ready-[0-9a-f]{10}$/);
    expect(decision?.posted.id).toBe(base);
    expect(decision?.posted.options.map((o) => o.id)).toEqual(["brief", "leave"]);
    expect(decision?.posted.recommended).toBe("brief");
    expect(postSchema.safeParse(decision?.posted).success).toBe(true);
    expect(decision?.posted.question).toBe(`Brief more tickets on ${TRACK}? It has 0 startable, below its floor of 2.`);
    expect(decision?.posted.evidence.map((e) => e.fact)).toEqual([
      "Startable tickets: 0; readyFloor: 2",
      "New tickets with no open blocker: o/r#3 Ticket 3",
      `${MANAGER} has been idle since ${new Date(w.t0 - M).toISOString()}`,
    ]);
    expect(report.actions).toContain(`ask the owner ${base} (${TRACK} is short)`);
    expect((await w.state()).watchdog[`track:${TRACK}`]?.decision).toBe(base);
    w.at(M + 10 * MIN);
    await w.run();
    expect(await w.store.list()).toHaveLength(1);
  });

  it("asks nothing while the manager works, or before it has been idle the threshold", async () => {
    const w = await short();
    w.setActivity(MANAGER, { state: "working", since: w.t0 });
    await w.run();
    w.at(2 * M);
    await w.run();
    expect(await w.store.list()).toEqual([]);
    w.setActivity(MANAGER, { state: "idle", since: w.t0 + M + MIN });
    await w.run();
    expect(await w.store.list()).toEqual([]);
  });

  it("withdraws the question when the track is no longer short, or its new tickets change, and asks again a threshold later", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    await w.run();
    w.track.tickets = [ticket(3, "new"), ticket(4, "new")];
    w.at(M + MIN);
    let report = await w.run();
    expect((await w.store.get(base)).status).toBe("withdrawn");
    expect((await w.store.get(base)).withdrawn?.reason).toBe(`${TRACK}'s startable count or new tickets changed`);
    expect(report.actions).toContain(`withdraw ${base} (${TRACK}'s startable count or new tickets changed)`);
    w.at(2 * M);
    await w.run();
    expect((await w.store.list()).filter((d) => d.status === "open")).toHaveLength(0);
    w.at(2 * M + MIN);
    report = await w.run();
    expect((await w.store.get(`${base}-2`)).status).toBe("open");
    w.track.tickets = [ticket(3, "new"), ticket(5, "ready"), ticket(6, "ready")];
    w.at(2 * M + 2 * MIN);
    await w.run();
    expect((await w.store.get(`${base}-2`)).withdrawn?.reason).toBe(`${TRACK} is no longer short of startable tickets`);
    expect((await w.state()).watchdog[`track:${TRACK}`]).toBeUndefined();
  });

  it("withdraws it when the only new ticket becomes ready but cannot start", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    await w.run();
    w.track.tickets = [ticket(3, "ready", { blockedBy: [{ ref: parseIssueRef("o/r#8"), closed: false }] })];
    await w.run();
    expect((await w.store.get(base)).withdrawn?.reason).toBe(`${TRACK} has no new ticket left to brief`);
  });

  it.each(["paused", "closed"])("withdraws it when the track is %s", async (how) => {
    const w = await short();
    await w.run();
    w.at(M);
    await w.run();
    if (how === "paused") w.setSwitches({ paused: true });
    else w.track.closed = true;
    await w.run();
    expect((await w.store.get(base)).withdrawn?.reason).toBe(`${TRACK} is paused or closed`);
    expect((await w.state()).watchdog[`track:${TRACK}`]).toBeUndefined();
  });

  it("withdraws it when the track is no longer registered", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    await w.run();
    w.unregister();
    await w.run();
    expect((await w.store.get(base)).withdrawn?.reason).toBe(`${TRACK} is no longer registered`);
    expect((await w.state()).watchdog).toEqual({});
  });

  it("neither withdraws nor asks again once the owner answered", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    await w.run();
    await w.store.answer(base, { chosen: "leave", note: "", by: "cli" });
    w.at(3 * M);
    await w.run();
    expect((await w.store.list()).map((d) => d.status)).toEqual(["answered"]);
  });

  it("adopts an open question already under its id", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    w.fail.post = new Error("crashed after posting");
    await w.run();
    expect((await w.state()).watchdog[`track:${TRACK}`]?.decision).toBeUndefined();
    // As if an earlier run posted and crashed before writing its state.
    delete w.fail.post;
    await w.inbox.post({ id: base, track: TRACK, session: "clerk", question: "q", why: "w", evidence: [{ fact: "f", source: "s" }], options: [{ id: "brief", label: "Brief it", effect: "e", example: "x" }, { id: "leave", label: "Leave it", effect: "e", example: "x" }], recommended: "brief", recommendedBecause: "r", meanwhile: "m" }, { clerk: true });
    await w.run();
    expect((await w.state()).watchdog[`track:${TRACK}`]?.decision).toBe(base);
    expect(await w.store.list()).toHaveLength(1);
  });

  it("notes a failed post and posts on the next run", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    w.fail.post = new Error("disk full");
    const report = await w.run();
    expect(report.notes.some((n) => n.includes("disk full"))).toBe(true);
    expect((await w.state()).watchdog[`track:${TRACK}`]?.decision).toBeUndefined();
    delete w.fail.post;
    await w.run();
    expect((await w.state()).watchdog[`track:${TRACK}`]?.decision).toBe(base);
  });

  it("keeps the entry and its decision when the withdraw fails", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    await w.run();
    w.fail.withdraw = new Error("locked");
    w.setSwitches({ paused: true });
    const report = await w.run();
    expect(report.notes.some((n) => n.includes("locked"))).toBe(true);
    expect((await w.state()).watchdog[`track:${TRACK}`]?.decision).toBe(base);
  });

  it("keeps the entry unchanged when the track cannot be read", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    await w.run();
    const before = (await w.state()).watchdog[`track:${TRACK}`];
    w.track.fail = true;
    w.at(M + MIN);
    await w.run();
    expect((await w.state()).watchdog[`track:${TRACK}`]).toEqual(before);
  });

  it("posts nothing without an inbox, and says so", async () => {
    const w = await short({ inbox: false });
    await w.run();
    w.at(M);
    const report = await w.run();
    expect(report.notes).toContain(`${TRACK} is short of startable tickets, but there is no inbox to ask the owner in`);
  });

  it("posts and withdraws nothing in a dry run", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    let report = await w.run(true);
    expect(report.actions).toContain(`would ask the owner ${base} (${TRACK} is short)`);
    expect(await w.store.list()).toEqual([]);
    await w.run();
    w.setSwitches({ paused: true });
    report = await w.run(true);
    expect(report.actions).toContain(`would withdraw ${base} (${TRACK} is paused or closed)`);
    expect((await w.store.get(base)).status).toBe("open");
  });

  it("escapes and cuts ticket titles in its evidence", async () => {
    const w = await short();
    w.track.tickets = [ticket(3, "new", { title: `evil${String.fromCharCode(0x202e)}txt` }), ticket(4, "new", { title: "t".repeat(500) })];
    await w.run();
    w.at(M);
    await w.run();
    const fact = (await w.store.get(base)).posted.evidence[1]?.fact ?? "";
    expect(fact).toContain("evil\\u202etxt");
    expect(fact).not.toContain(String.fromCharCode(0x202e));
    const long = fact.split("; ")[1] ?? "";
    expect(long.slice("o/r#4 ".length)).toHaveLength(120);
  });
});

describe("watchdog settings, inbox guard and doctor check", () => {
  it("is described in SPEC.md with every cause", async () => {
    const { readFile } = await import("node:fs/promises");
    const spec = await readFile(join(import.meta.dirname, "..", "SPEC.md"), "utf8");
    const section = spec.slice(spec.indexOf("### Stall watchdog"), spec.indexOf("### Quality gate"));
    expect(section.length).toBeGreaterThan(100);
    for (const cause of STALL_CAUSES) expect(section).toContain(`\`${cause}\``);
  });

  it("has its defaults and refuses values out of range", () => {
    expect(parseConfig({}).watchdog).toEqual({ thresholdMinutes: 15 });
    expect(() => parseConfig({ watchdog: { thresholdMinutes: 4 } })).toThrow();
    expect(() => parseConfig({ watchdog: { thresholdMinutes: 241 } })).toThrow();
    // The automatic fixes' settings come with the fixes (klyro-sh/klyro#142).
    expect(() => parseConfig({ watchdog: { autoFix: true } })).toThrow();
  });

  it("refuses a stall-ready- decision from anyone but the clerk", async () => {
    const w = await world();
    const input = {
      id: "stall-ready-0123456789",
      track: TRACK,
      session: "klyro-manager-o-r-1",
      question: "q",
      why: "w",
      evidence: [{ fact: "f", source: "s" }],
      options: [{ id: "brief", label: "Brief it", effect: "e", example: "x" }, { id: "leave", label: "Leave it", effect: "e", example: "x" }],
      recommended: "brief",
      recommendedBecause: "r",
      meanwhile: "m",
    };
    await expect(w.inbox.post(input)).rejects.toThrow(`only Klyro's clerk asks whether to brief a short track; a session cannot post a decision whose id starts with "stall-ready-"`);
    await expect(w.inbox.post({ ...input, id: " Stall-Ready-0123456789" })).rejects.toThrow("stall-ready-");
    expect((await w.inbox.post(input, { clerk: true })).created).toBe(true);
  });

  it("is ok with no stalled sessions, and lists at most 5 of 7", async () => {
    const paths = await tempPaths();
    await mkdir(paths.stateDir, { recursive: true });
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const doctor = () => doctorAt(paths, now);
    expect((await doctor()).find((c) => c.name === "stalls")).toEqual({ name: "stalls", status: "ok", detail: "no stalled sessions" });
    const state = emptyState();
    for (let i = 1; i <= 7; i++) {
      state.watchdog[`session:s${i}`] = { cause: "unclassified", ownerOnly: false, track: TRACK, session: `s${i}`, ticket: `o/r#${i}`, since: now - 20 * MIN, fixes: 0, health: { at: now } };
    }
    // An entry from before the state was recorded reads as idle; a recorded state is printed as it is.
    state.watchdog["session:s2"] = { ...state.watchdog["session:s2"]!, health: { at: now, state: "stalled" } };
    // An older file kept the lines in clerk.json: they still load, and are dropped.
    state.watchdog["session:s3"] = { ...state.watchdog["session:s3"]!, health: { at: now, lines: "old secret" } as never };
    await writeFile(join(paths.stateDir, "clerk.json"), JSON.stringify(state));
    const screens = new Map(Array.from({ length: 7 }, (_, i) => [`s${i + 1}`, i === 1 ? "c" : "a\nb"] as const));
    const check = (await doctorAt(paths, now, screens)).find((c) => c.name === "stalls");
    expect(check?.detail).not.toContain("old secret");
    expect(check?.status).toBe("warn");
    expect(check?.detail.startsWith("7 stalled session(s): s1 (o/r#1): idle with nothing Klyro can name for 20 min; last lines: a | b; ")).toBe(true);
    expect(check?.detail).toContain("; s2 (o/r#2): stalled with nothing Klyro can name for 20 min; last lines: c; ");
    expect(check?.detail.match(/idle with nothing/g)).toHaveLength(4);
    expect(check?.detail.endsWith("; and 2 more")).toBe(true);
  });
});
