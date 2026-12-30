import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { parseChangeRef, parseTicketRef } from "../src/refs.js";
import { githubParts } from "../src/github/refs.js";
import { Inbox } from "../src/decisions/inbox.js";
import type { Decision } from "../src/decisions/model.js";
import { findingQuestion, type HeldFinding } from "../src/pipeline/held-findings.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { runDoctor } from "../src/doctor.js";
import { EVENT_TYPES, EventBus } from "../src/events/bus.js";
import type { LinkedPull } from "../src/github/pulls.js";
import { Clerk, type ClerkDeps, type ClerkReport, TrackRun } from "../src/pipeline/clerk.js";
import { ClerkStateStore, emptyState, healthStalls, managerKey, type StallFix, STALL_FIX_RETENTION_MS, STALL_FIXES_KEPT } from "../src/pipeline/state.js";
import { STALL_FIX_DAYS, STALL_FIX_ROWS } from "../src/web/shared-admin.js";
import {
  classifyStall,
  isCompaction,
  MANAGER_EVENT_GRACE_MS,
  needsYouText,
  stallLine,
  STALL_CAUSES,
  type StallInput,
  watchStalls,
} from "../src/pipeline/watchdog.js";
import { LockTimeoutError } from "../src/lock.js";
import { unwrap } from "../src/markdown-lines.js";
import type { SessionActivity } from "../src/sessions/activity.js";
import { restartPrompt } from "../src/sessions/failures.js";
import { CLAUDE_CODE_SCREEN, promptBox, typedPromptText } from "../src/runtimes/claude-code/screen.js";
import { CODEX_SCREEN } from "../src/runtimes/codex/screen.js";
import type { ScreenReader } from "../src/runtimes/types.js";
import type { SessionRecord } from "../src/sessions/registry.js";
import type { ResumeOutcome, ResumeStart, SessionView } from "../src/sessions/service.js";
import type { Ticket } from "../src/tickets/model.js";
import { DEFAULT_GATE_SOURCES, DEFAULT_SWITCHES, type TrackSwitches } from "../src/tracks/registry.js";
import { FakeClock, fakeGraphQlFetch, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import * as codex from "./fixtures/codex/screens-0.180.0.js";
import { clerkScreens } from "../src/context.js";
import { DIM_SCREEN, EMPTY_SCREEN, GREY_SCREEN, SUGGESTION, TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";

/** Runs the doctor offline: a fake runner and a fake GitHub. */
function doctorAt(paths: Awaited<ReturnType<typeof tempPaths>>, now: number) {
  const body = { data: { viewer: { login: "octo" }, rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } } };
  return runDoctor({
    env: { GITHUB_TOKEN: "test-token" },
    paths,
    run: fakeRunner(() => ({ code: 0, stdout: "1.0" })).run,
    platform: "linux",
    nodeVersion: "v26.0.0",
    now,
    github: { fetch: fakeGraphQlFetch({ body }).fetch, throttle: false },
  });
}

const MIN = 60_000;
const M = 15 * MIN;
const TRACK = "o/r#1";
const RULE = String.fromCharCode(0x2500).repeat(20);
const CHEVRON = String.fromCharCode(0x276f);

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

  it("is undefined for an idle session whose background shells still run: Claude Code resumes it", () => {
    for (const [cause, input] of CAUSES) {
      if (input.activity.state !== "idle") continue;
      expect(classifyStall({ ...input, activity: { ...input.activity, background: 1 } }), cause).toBeUndefined();
    }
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

const ticket = (n: number, status: Ticket["status"], extra: Partial<Ticket> = {}): Ticket => ({
  ref: parseTicketRef(`o/r#${n}`),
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
  ref: parseChangeRef(`o/r#${n}`),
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
  checkRuns: [],
  checkRunsTruncated: false,
  ...extra,
});

const WORKER = "klyro-worker-o-r-2";
const MANAGER = "klyro-manager-o-r-1";

/** A clerk over a fake track and sessions, with a real event bus, decision store and state file. */
async function world(options: { inbox?: boolean; thresholdMinutes?: number; watchdog?: Record<string, unknown>; restorer?: boolean } = {}) {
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
  const fail: { withdraw?: Error; post?: Error; cursor?: Error; send?: Error; append?: Error; compact?: Error; listCall?: number } = {};
  /** How many times the store was listed; the call `fail.listCall` names fails. */
  const lists = { count: 0 };
  /** Tracks registered besides TRACK; they read as the same tickets. */
  const moreTracks: string[] = [];
  /** When set, what viewOf says of an answered decision's signature, in place of the real passkey check. */
  const views: { signed?: boolean } = {};
  const compacts: string[] = [];
  const inboxView = {
    post: (input: unknown, opts: { fresh?: boolean; clerk?: boolean } = {}) => {
      if (fail.post !== undefined) return Promise.reject(fail.post);
      return inbox.post(input, opts);
    },
    viewOf: async (d: Decision) => {
      const view = await inbox.viewOf(d);
      if (views.signed === undefined) return view;
      return { ...view, settled: d.status === "answered" && views.signed, signature: views.signed ? ({ state: "signed" } as const) : ({ state: "unsigned" } as const) };
    },
    url: inbox.url,
    store: Object.assign(Object.create(store) as DecisionStore, {
      withdraw: (id: string, reason: string) => (fail.withdraw !== undefined ? Promise.reject(fail.withdraw) : store.withdraw(id, reason)),
      list: (filter?: Parameters<DecisionStore["list"]>[0]) => (++lists.count === fail.listCall ? Promise.reject(new Error("disk\n  gone")) : store.list(filter)),
    }),
  };
  const appended: string[] = [];
  const state = new ClerkStateStore(join(dir, "clerk.json"));
  const screenReads: string[] = [];
  const sent: Array<{ name: string; text: string }> = [];
  /** Screens returned by the next readScreen calls, before `screens`: the recheck before a send reads one. */
  const nextScreens: Array<string | undefined> = [];
  /** The restarts asked of the sessions service, and what the next ones answer. */
  const restarts: Array<{ name: string; startedAt: string; expectRunAt: number; start: ResumeStart }> = [];
  const restartWith: { outcome: ResumeOutcome | Error } = { outcome: { kind: "started", startedAt: "2026-12-10T12:00:00.000Z" } };
  const resumeStarts: string[] = [];
  const resumeStartWith: { result: { fail: string } | { start: ResumeStart } } = {
    result: { start: { runtime: "claude-code", argv: ["claude", "--resume", "11111111-1111-4111-8111-111111111111"], launchArgv: ["claude"], settingsSha256: "a".repeat(64), cwd: "/w", env: { A: "1" }, prompt: "restore prompt" } },
  };
  const deps = (dryRun = false): ClerkDeps => ({
      budgetGuardPercent: 20,
      tracks: {
        readTrustedConversation: () => Promise.reject(new Error("not in tests")),
        read: async (ref) => {
          if (track.fail) throw new Error("GitHub is down");
          return {
            fresh: true,
            track: { ref, title: "Track", url: "", closed: track.closed, labelled: true, tickets: track.tickets, ticketsTruncated: false, fetchedAt: new Date(clock.now()).toISOString() },
          };
        },
        readTicket: async () => {
          throw new Error("not in tests");
        },
        setStatus: async () => ({}) as never,
        readBrief: async () => {
          throw new Error("not in tests");
        },
        readResult: async () => {
          throw new Error("not in tests");
        },
      },
      registry: { list: async () => (registered ? [TRACK, ...moreTracks] : []).map((ref) => ({ ref: parseTicketRef(ref), addedAt: new Date(t0).toISOString(), switches, gateSources: DEFAULT_GATE_SOURCES })) },
      sessions: {
        list: async () => [...sessions],
        stop: async () => ({}) as never,
        trustProblems: async () => [{ check: "c" as const, text: "(c) no prompt" }],
        answerTrust: async () => {},
        readScreen: async (name: string) => {
          screenReads.push(name);
          if (nextScreens.length > 0) return nextScreens.shift();
          return screens.get(name);
        },
        send: async (name: string, text: string) => {
          if (fail.send !== undefined) throw fail.send;
          sent.push({ name, text });
          return {} as never;
        },
        endUnproven: async () => undefined,
        compact: async (name: string) => {
          if (fail.compact !== undefined) throw fail.compact;
          compacts.push(name);
          return {} as never;
        },
        restart: async (name: string, startedAt: string, expectRunAt: number, start: ResumeStart) => {
          restarts.push({ name, startedAt, expectRunAt, start });
          if (restartWith.outcome instanceof Error) throw restartWith.outcome;
          return restartWith.outcome;
        },
      },
      ...(options.restorer === false
        ? {}
        : {
            restorer: {
              resumeStart: async (record: SessionRecord) => {
                resumeStarts.push(record.name);
                return resumeStartWith.result;
              },
            },
          }),
      events: {
        append: async (ref, list) => {
          if (fail.append !== undefined) throw fail.append;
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
        linked: async (ref) => linked.get(githubParts(ref).number) ?? [],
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
      ...(options.thresholdMinutes !== undefined || options.watchdog !== undefined
        ? { watchdog: parseConfig({ watchdog: { ...(options.thresholdMinutes !== undefined ? { thresholdMinutes: options.thresholdMinutes } : {}), ...options.watchdog } }).watchdog }
        : {}),
  });
  const clerk = (dryRun = false) => new Clerk(deps(dryRun));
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
    views,
    lists,
    moreTracks,
    store,
    inbox,
    events,
    appended,
    screenReads,
    sent,
    compacts,
    nextScreens,
    restarts,
    restartWith,
    resumeStarts,
    resumeStartWith,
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
    deps,
    state: () => state.read(),
    at: (ms: number) => {
      clock.time = t0 + ms;
    },
  };
}

type World = Awaited<ReturnType<typeof world>>;

const idleAt = (w: World): SessionActivity => ({ state: "idle", since: w.t0 - 5 * MIN });

describe("stall watchdog in the clerk run", () => {
  it("raises a usage limit to the Inbox at the threshold, not a minute before, with its fixed text", async () => {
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
      text: `${WORKER} stopped at the Claude Code usage limit, first seen 15 min ago; once it resets, open its terminal and tell it to carry on`,
    });
    expect(report.actions).toContain(`raise ${WORKER} (usage-limit) to the Inbox`);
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
    ["permission-prompt", { state: "waiting-permission", since: 0 } as SessionActivity, "Do you want to proceed?\n❯ 1. Yes", "has waited 15 min on a Claude Code permission prompt; its track's manager can answer it with `klyro session choose`"],
    ["gh-login", { state: "idle", since: 0 } as SessionActivity, "HTTP 401: Bad credentials", "needs a GitHub login; run gh auth login in a terminal, then open its terminal and tell it to carry on"],
    ["passkey", { state: "idle", since: 0 } as SessionActivity, "the answer needs your passkey", "waits for your passkey; sign the waiting answer in the Inbox on localhost"],
  ])("raises a worker's %s at the threshold, a permission prompt to System > Health and the rest to the Inbox, and posts no decision", async (cause, activity, screen, text) => {
    const key = `${cause === "permission-prompt" ? "manager:" : ""}stall:${cause}:${WORKER}`;
    const w = await world();
    w.worker({ ...activity, since: w.t0 - MIN }, screen);
    await w.run();
    w.at(M - MIN);
    await w.run();
    expect((await w.state()).escalated[key]).toBeUndefined();
    w.at(M);
    await w.run();
    expect((await w.state()).escalated[key]).toMatchObject({ kind: "stall", text: `${WORKER} ${text}` });
    expect(await w.store.list()).toEqual([]);
  });

  it("raises a manager's unsent line to Needs you, never storing the line", async () => {
    const w = await world();
    w.track.tickets = [];
    w.at(-5 * MIN);
    await w.events.append(parseTicketRef(TRACK), [{ type: "ready-low", detail: "x" }]);
    w.at(0);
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
    await nudged(w, w.t0 - MIN);
    w.at(2 * M + MIN);
    await w.run();
    const s = await w.state();
    expect(s.tickets["o/r#2"]?.pull).toEqual({ pr: "o/r#9", head: "c".repeat(40), approved: false, changesRequested: true });
    expect(s.watchdog[`session:${WORKER}`]).toMatchObject({ cause: "review-finding", head: "c".repeat(40), fixes: 1 });
    expect(Object.keys(s.escalated).filter((k) => k.startsWith("stall:"))).toEqual([]);
  });

  it("clears a ticket's stored pull in TrackRun once its linked PRs are read and none is open", async () => {
    const w = await world();
    const stored = { pr: "o/r#9", head: "c".repeat(40), approved: false, changesRequested: true };
    const s = emptyState();
    s.tickets["o/r#2"] = { track: TRACK, status: "review", closed: false, ciPending: false, pull: { ...stored } };
    const report: ClerkReport = { busy: false, actions: [], notes: [], events: 0 };
    const run = new TrackRun(w.deps(), s, report, parseTicketRef(TRACK), { ...DEFAULT_SWITCHES }, DEFAULT_GATE_SOURCES, "owner", async () => {}, []);
    w.linked.set(2, [pull(9, { state: "closed" })]);
    await run.ticket(ticket(2, "review"), true, "idle");
    expect(s.tickets["o/r#2"]).toMatchObject({ track: TRACK, status: "review" });
    expect(s.tickets["o/r#2"]?.pull).toBeUndefined();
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
    w.at(-5 * MIN);
    await w.events.append(parseTicketRef(TRACK), [{ type: "ready-low", detail: "x" }]);
    w.at(0);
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

  it("marks an unclassified worker once at the threshold, stores no screen text, and the doctor shows one line for it", async () => {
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
    const stalls = (await doctorAt(paths, w.t0 + M + 3 * MIN)).find((c) => c.name === "stalls");
    expect(stalls?.status).toBe("warn");
    expect(stalls?.detail).toBe(`1 stalled: ${WORKER}: worker on o/r#2, stalled 18 min, no known cause`);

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
    w.at(-5 * MIN);
    await w.events.append(parseTicketRef(TRACK), [{ type: "ready-low", detail: "x" }]);
    w.at(0);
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
    expect(report.actions).toContain(`would raise ${WORKER} (usage-limit) to the Inbox`);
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

const HEAD = "c".repeat(40);
const HEAD2 = "d".repeat(40);
const HEAD3 = "e".repeat(40);

const fixMessage = (minutes: number, sha = HEAD) =>
  `Klyro: o/r#9 has changes requested on ${sha.slice(0, 7)}, and you have been idle for ${minutes} minutes. Settle each open review finding: fix it and push, or contest it in its thread, or in a PR comment quoting its id when it has no thread. A finding the owner answered with "fix" is fixed, not contested again. Then carry on with your ticket.`;
const sentDetail = (minutes: number, sha = HEAD) =>
  `${WORKER} (o/r#2) has been idle ${minutes} min on o/r#9, which has changes requested on ${sha.slice(0, 7)}. Klyro sent it one message to settle each finding. If it stays idle, peek with \`klyro session peek ${WORKER}\` and send it its next step.`;
const noMessageDetail = (minutes: number, sha = HEAD) =>
  `${WORKER} (o/r#2) has been idle ${minutes} min on o/r#9, which has changes requested on ${sha.slice(0, 7)}. Klyro sent it no message. Peek with \`klyro session peek ${WORKER}\`, then tell it to settle each finding with \`klyro session send ${WORKER} "<text>"\`.`;
const stopItem = (n: number) =>
  `${WORKER} stayed idle on o/r#9 with changes requested after ${n} automatic message(s); its track's manager checks whether a re-review is due and tells it what to do next`;

/** A worker idle in review on o/r#9 with changes requested on HEAD; its stall entry starts at t0. */
async function reviewWorld(options: Parameters<typeof world>[0] = {}) {
  const w = await world(options);
  w.track.tickets = [ticket(2, "review")];
  w.linked.set(2, [pull(9)]);
  w.worker({ state: "idle", since: w.t0 - MIN }, "all done");
  await w.run();
  // These tests are about the watchdog's own message: the clerk's one nudge for this idle spell is taken as sent (test/pipeline.test.ts, "clerk: carry-on lines and the nudge", covers it).
  await nudged(w, w.t0 - MIN);
  return w;
}

/** Marks the clerk's nudge for the worker's idle spell from `since` as sent, so the watchdog's own fixes show alone. */
async function nudged(w: World, since: number) {
  const s = await w.state();
  s.sent[`nudge:${WORKER}:${since}`] = w.clock.now();
  await new ClerkStateStore(join(w.dir, "clerk.json")).write(s, w.clock.now());
}

const stallEvents = async (w: World) => (await w.events.read(parseTicketRef(TRACK))).filter((e) => e.type === "stall");

/** Moves the PR to a new head; the stall entry starts over at the next run. */
const newHead = (w: World, sha: string) => w.linked.set(2, [pull(9, { headSha: sha })]);

/** Writes fix log entries into clerk.json between runs. */
async function seedFixes(w: World, fixes: Array<Partial<StallFix>>) {
  const s = await w.state();
  for (const f of fixes) {
    s.stallFixes.push({
      at: w.clock.now(),
      session: WORKER,
      track: TRACK,
      ticket: "o/r#2",
      pr: "o/r#9",
      head: HEAD,
      cause: "review-finding",
      action: "message",
      what: "seeded",
      outcome: "pending",
      ...f,
    });
  }
  await new ClerkStateStore(join(w.dir, "clerk.json")).write(s, w.clock.now());
}

describe("stall watchdog automatic fixes", () => {
  it("sends no review-finding message in a run where the clerk nudged the worker, and sends it on the next", async () => {
    const w = await world();
    w.track.tickets = [ticket(2, "review")];
    w.linked.set(2, [pull(9)]);
    w.worker({ state: "idle", since: w.t0 - MIN }, "all done");
    await w.run();
    w.at(M);
    await w.run();
    expect(w.sent.map((m) => m.text.slice(0, 40))).toEqual(["Klyro: you have been idle for 16 minutes"]);
    expect(await stallEvents(w)).toEqual([]);
    expect((await w.state()).stallFixes).toEqual([]);
    w.at(M + MIN);
    await w.run();
    expect(w.sent.map((m) => m.text)).toEqual([expect.stringContaining("Klyro: you have been idle"), fixMessage(16)]);
  });

  it("messages a worker idle on changes requested at the threshold, not a minute before, tells the manager and logs both", async () => {
    const w = await reviewWorld();
    w.at(M - MIN);
    await w.run();
    expect(w.sent).toEqual([]);
    expect(await stallEvents(w)).toEqual([]);
    expect((await w.state()).stallFixes).toEqual([]);
    w.at(M);
    const report = await w.run();
    expect(w.sent).toEqual([{ name: WORKER, text: fixMessage(15) }]);
    const events = await stallEvents(w);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "stall", ticket: "o/r#2", pr: "o/r#9", session: WORKER, detail: sentDetail(15) });
    const s = await w.state();
    expect(s.stallFixes).toEqual([
      {
        at: w.t0 + M,
        session: WORKER,
        track: TRACK,
        ticket: "o/r#2",
        pr: "o/r#9",
        head: HEAD,
        cause: "review-finding",
        action: "message",
        what: `sent ${WORKER} a message to settle the review findings on o/r#9 at ccccccc`,
        outcome: "pending",
      },
      {
        at: w.t0 + M,
        session: WORKER,
        track: TRACK,
        ticket: "o/r#2",
        pr: "o/r#9",
        head: HEAD,
        cause: "review-finding",
        action: "report",
        what: `told the manager of ${TRACK} that ${WORKER} is stalled (review-finding)`,
        outcome: "reported",
      },
    ]);
    expect(s.watchdog[`session:${WORKER}`]).toMatchObject({ fixes: 1, lastFixAt: w.t0 + M });
    expect(report.actions).toContain(`send ${WORKER} a message to settle the review findings on o/r#9`);
    expect(s.sent[`stall:review-finding:${WORKER}:${HEAD}`]).toBe(w.t0 + M);
  });

  it("sends one message per head, also after the worker worked and went idle again", async () => {
    const w = await reviewWorld();
    w.at(M);
    await w.run();
    w.at(2 * M);
    await w.run();
    expect(w.sent).toHaveLength(1);
    expect(await stallEvents(w)).toHaveLength(1);
    w.setActivity(WORKER, { state: "working", since: w.t0 + 2 * M });
    w.at(2 * M + MIN);
    await w.run();
    expect((await w.state()).watchdog[`session:${WORKER}`]).toBeUndefined();
    w.setActivity(WORKER, { state: "idle", since: w.t0 + 2 * M + 2 * MIN });
    w.at(2 * M + 2 * MIN);
    await w.run();
    w.at(3 * M + 2 * MIN);
    await w.run();
    // The new idle spell gets the clerk's one nudge; the watchdog sends no second message on this head.
    expect(w.sent.map((m) => m.text.slice(0, 40))).toEqual([fixMessage(15).slice(0, 40), "Klyro: you have been idle for 15 minutes"]);
    expect(await stallEvents(w)).toHaveLength(1);
  });

  it.each([
    [1, 1],
    [2, 2],
  ])("with capPerHour %i, sends %i message(s) when a new head stalls 30 minutes after the first", async (capPerHour, count) => {
    const w = await reviewWorld({ watchdog: { capPerHour } });
    w.at(M);
    await w.run();
    w.at(M + 30 * MIN);
    newHead(w, HEAD2);
    await w.run();
    w.at(2 * M + 30 * MIN);
    await w.run();
    expect(w.sent).toHaveLength(count);
    // The new head's entry counts every message still pending, the first head's too.
    expect((await w.state()).watchdog[`session:${WORKER}`]).toMatchObject({ head: HEAD2, fixes: count });
    if (count === 2) expect(w.sent[1]?.text).toBe(fixMessage(15, HEAD2));
    // The manager hears of the new head either way.
    expect((await stallEvents(w)).map((e) => e.detail)).toEqual([sentDetail(15), count === 2 ? sentDetail(15, HEAD2) : noMessageDetail(15, HEAD2)]);
  });

  /** Two messages on two heads that did not clear, then a third head idle past M. */
  async function stopped() {
    const w = await reviewWorld({ watchdog: { capPerHour: 6, stopAfter: 2 } });
    w.at(M);
    await w.run();
    w.at(M + MIN);
    newHead(w, HEAD2);
    await w.run();
    w.at(2 * M + MIN);
    await w.run();
    w.at(2 * M + 2 * MIN);
    newHead(w, HEAD3);
    await w.run();
    w.at(3 * M + 2 * MIN);
    const report = await w.run();
    return { w, report };
  }

  it("stops after stopAfter messages that did not clear and raises the worker to System > Health", async () => {
    const { w, report } = await stopped();
    expect(w.sent.map((m) => m.text)).toEqual([fixMessage(15), fixMessage(15, HEAD2)]);
    const s = await w.state();
    expect(s.escalated[`manager:stall:review-finding:${WORKER}`]).toMatchObject({ kind: "stall", session: WORKER, ticket: "o/r#2", text: stopItem(2) });
    const messages = s.stallFixes.filter((f) => f.action === "message");
    expect(messages.map((f) => [f.head, f.outcome, f.outcomeAt])).toEqual([
      [HEAD, "not-cleared", w.t0 + 3 * M + 2 * MIN],
      [HEAD2, "not-cleared", w.t0 + 3 * M + 2 * MIN],
    ]);
    const raises = s.stallFixes.filter((f) => f.action === "raise");
    expect(raises).toEqual([
      expect.objectContaining({ outcome: "raised", count: 2, head: HEAD3, pr: "o/r#9", what: `raised ${WORKER} to Health after 2 automatic message(s)` }),
    ]);
    // The stop settled both messages: none is pending any more.
    expect(s.watchdog[`session:${WORKER}`]).toMatchObject({ head: HEAD3, fixes: 0 });
    const first = s.escalated[`manager:stall:review-finding:${WORKER}`];
    // Later runs send nothing, keep the item with the same text, and add no second raise line.
    w.at(3 * M + 12 * MIN);
    const later = await w.run();
    w.at(4 * M + 12 * MIN);
    newHead(w, "f".repeat(40));
    await w.run();
    w.at(5 * M + 12 * MIN);
    const last = await w.run();
    expect(w.sent).toHaveLength(2);
    const after = await w.state();
    expect(after.escalated[`manager:stall:review-finding:${WORKER}`]?.text).toBe(first?.text);
    const raiseLines = [...report.actions, ...later.actions, ...last.actions].filter((a) => /^raise .* after \d+ automatic message\(s\)$/.test(a));
    expect(raiseLines).toEqual([`raise ${WORKER} (review-finding) to System > Health after 2 automatic message(s)`]);
    expect(after.stallFixes.filter((f) => f.action === "raise")).toHaveLength(1);
  });

  it.each([
    ["changes are no longer requested", (w: World) => w.linked.set(2, [pull(9, { reviewDecision: "review_required" })])],
    ["the ticket moves to ready", (w: World) => {
      w.track.tickets = [ticket(2, "ready")];
    }],
  ])("clears pending and raised entries once %s", async (_, change) => {
    const w = await reviewWorld();
    await seedFixes(w, [{ outcome: "pending" }, { action: "raise", outcome: "raised", count: 1 }, { action: "message", outcome: "not-cleared" }]);
    change(w);
    w.at(5 * MIN);
    await w.run();
    expect((await w.state()).stallFixes.map((f) => [f.outcome, f.outcomeAt])).toEqual([
      ["cleared", w.t0 + 5 * MIN],
      ["cleared", w.t0 + 5 * MIN],
      ["not-cleared", undefined],
    ]);
  });

  it("leaves entries unchanged when this run could not read the ticket's PR", async () => {
    const w = await reviewWorld();
    await seedFixes(w, [{ outcome: "pending" }, { action: "raise", outcome: "raised", count: 1 }]);
    w.linked.get = () => {
      throw new Error("GitHub is down");
    };
    const report = await w.run();
    expect(report.notes.some((n) => n.includes("GitHub is down"))).toBe(true);
    expect((await w.state()).tickets["o/r#2"]).toMatchObject({ status: "review" });
    expect((await w.state()).stallFixes.map((f) => [f.outcome, f.outcomeAt])).toEqual([
      ["pending", undefined],
      ["raised", undefined],
    ]);
  });

  it("clears an entry logged with a ticket ref in another case", async () => {
    const w = await reviewWorld();
    await seedFixes(w, [{ ticket: "O/R#2" }]);
    w.linked.set(2, [pull(9, { reviewDecision: "review_required" })]);
    await w.run();
    expect((await w.state()).stallFixes[0]?.outcome).toBe("cleared");
  });

  it("ends the entries of a session that is gone", async () => {
    const w = await reviewWorld();
    await seedFixes(w, [{ outcome: "pending" }, { action: "raise", outcome: "raised", count: 1 }]);
    w.sessions.splice(0);
    await w.run();
    expect((await w.state()).stallFixes.map((f) => f.outcome)).toEqual(["ended", "ended"]);
  });

  it("leaves entries unchanged for a ticket the clerk never read, and for a new head with changes still requested", async () => {
    const w = await reviewWorld();
    await seedFixes(w, [{ ticket: "o/r#77" }, { outcome: "pending" }]);
    newHead(w, HEAD2);
    await w.run();
    expect((await w.state()).stallFixes.map((f) => [f.outcome, f.outcomeAt])).toEqual([
      ["pending", undefined],
      ["pending", undefined],
    ]);
  });

  it("sends nothing with autoFix off, and still tells the manager", async () => {
    const w = await reviewWorld({ watchdog: { autoFix: false } });
    w.at(M);
    await w.run();
    expect(w.sent).toEqual([]);
    expect((await w.state()).stallFixes.map((f) => f.action)).toEqual(["report"]);
    expect((await stallEvents(w)).map((e) => e.detail)).toEqual([noMessageDetail(15)]);
  });

  it("sends nothing when the screen read again shows a typed line, and keeps the line out of everything", async () => {
    const w = await reviewWorld();
    w.at(M);
    w.nextScreens.push("all done", boxed(["> secret plan"]));
    const report = await w.run();
    expect(w.sent).toEqual([]);
    expect(report.notes).toContain(`${WORKER}: its screen could not be read or shows a typed line; no message sent`);
    expect((await stallEvents(w)).map((e) => e.detail)).toEqual([noMessageDetail(15)]);
    expect(JSON.stringify([report, await w.state(), await stallEvents(w)])).not.toContain("secret plan");
  });

  it("sends nothing when the screen cannot be read again", async () => {
    const w = await reviewWorld();
    w.at(M);
    w.nextScreens.push("all done", undefined);
    const report = await w.run();
    expect(w.sent).toEqual([]);
    expect(report.notes).toContain(`${WORKER}: its screen could not be read or shows a typed line; no message sent`);
  });

  it("notes a failed send, logs no message, and sends on the next run", async () => {
    const w = await reviewWorld();
    w.at(M);
    w.fail.send = new Error("tmux is gone");
    const report = await w.run();
    expect(report.notes).toContain(`${WORKER}: the message could not be sent (tmux is gone); tried again next run`);
    expect((await w.state()).stallFixes.filter((f) => f.action === "message")).toEqual([]);
    delete w.fail.send;
    w.at(M + 10 * MIN);
    await w.run();
    expect(w.sent).toEqual([{ name: WORKER, text: fixMessage(25) }]);
  });

  it("tells the manager nothing when review-stuck already named the head, and still messages the worker", async () => {
    const w = await reviewWorld();
    const s = await w.state();
    s.sent[`review-stuck:o/r#9:${HEAD}`] = w.t0;
    await new ClerkStateStore(join(w.dir, "clerk.json")).write(s, w.t0);
    w.at(M);
    await w.run();
    expect(await stallEvents(w)).toEqual([]);
    expect(w.sent).toHaveLength(1);
  });

  it("tells the manager nothing when review-stuck named the head after new review activity", async () => {
    const w = await reviewWorld();
    const s = await w.state();
    s.sent[`review-stuck:o/r#9:${HEAD}:${w.t0}`] = w.t0;
    await new ClerkStateStore(join(w.dir, "clerk.json")).write(s, w.t0);
    w.at(M);
    await w.run();
    expect(await stallEvents(w)).toEqual([]);
    expect(w.sent).toHaveLength(1);
  });

  it("still tells the manager when review-stuck named only another head", async () => {
    const w = await reviewWorld();
    const s = await w.state();
    s.sent[`review-stuck:o/r#9:${HEAD}0:${w.t0}`] = w.t0;
    await new ClerkStateStore(join(w.dir, "clerk.json")).write(s, w.t0);
    w.at(M);
    await w.run();
    expect(await stallEvents(w)).toHaveLength(1);
  });

  it("tells the manager once of a worker's unsent line, never sending to it or keeping the line", async () => {
    const w = await world();
    w.worker({ state: "idle", since: w.t0 - MIN }, boxed(["> secret plan"]));
    await w.run();
    w.at(M);
    const report = await w.run();
    const events = await stallEvents(w);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "stall",
      ticket: "o/r#2",
      session: WORKER,
      detail: `${WORKER} (o/r#2) has been idle 15 min with a line typed in its prompt and not sent. Klyro never sends or shows someone else's typing. Peek with \`klyro session peek ${WORKER}\` and ask the owner to send or clear the line; a \`klyro session send\` now would join that line.`,
    });
    expect(events[0]?.pr).toBeUndefined();
    expect(w.sent).toEqual([]);
    const s = await w.state();
    expect(s.stallFixes).toEqual([
      {
        at: w.t0 + M,
        session: WORKER,
        track: TRACK,
        ticket: "o/r#2",
        cause: "unsent-prompt",
        action: "report",
        what: `told the manager of ${TRACK} that ${WORKER} is stalled (unsent-prompt)`,
        outcome: "reported",
      },
    ]);
    w.at(M + 10 * MIN);
    const second = await w.run();
    expect(await stallEvents(w)).toHaveLength(1);
    const written = await readFile(join(w.dir, "clerk.json"), "utf8");
    expect(JSON.stringify([events, report.actions, report.notes, second.actions, second.notes, written])).not.toContain("secret plan");
  });

  it("never messages a manager or tells of one with a stall event", async () => {
    const w = await world();
    w.track.tickets = [];
    await w.events.append(parseTicketRef(TRACK), [{ type: "ready-low", detail: "x" }]);
    w.manager({ state: "idle", since: w.t0 - MIN }, boxed(["> brief o/r#3"]));
    await w.run();
    w.at(2 * M);
    await w.run();
    w.setActivity(MANAGER, { state: "idle", since: w.t0 });
    w.screens.set(MANAGER, "plain output");
    w.at(4 * M);
    await w.run();
    expect(w.sent).toEqual([]);
    expect(await stallEvents(w)).toEqual([]);
    expect((await w.state()).stallFixes).toEqual([]);
  });

  it.each(["review-finding", "unsent-prompt"])("does nothing for a %s worker on a paused track", async (cause) => {
    const w = cause === "review-finding" ? await reviewWorld() : await world();
    if (cause === "unsent-prompt") {
      w.worker({ state: "idle", since: w.t0 - MIN }, boxed(["> push it"]));
      await w.run();
    }
    w.setSwitches({ paused: true });
    w.at(M);
    await w.run();
    w.at(2 * M);
    await w.run();
    expect(w.sent).toEqual([]);
    expect(await stallEvents(w)).toEqual([]);
    expect((await w.state()).stallFixes).toEqual([]);
  });

  it("keeps a stall event it could not write in the outbox, with a note, and marks it sent", async () => {
    const w = await reviewWorld();
    w.at(M);
    w.fail.append = new Error("disk full");
    const report = await w.run();
    const s = await w.state();
    expect(s.outbox.filter((o) => o.event.type === "stall")).toEqual([{ track: TRACK, event: expect.objectContaining({ type: "stall", detail: sentDetail(15) }) }]);
    expect(report.notes).toContain(`${TRACK}: the stall event for ${WORKER} could not be written (disk full); retried next run`);
    expect(s.sent[`stall:review-finding:${WORKER}:${HEAD}`]).toBe(w.t0 + M);
  });

  it("only says what it would do in a dry run", async () => {
    const w = await reviewWorld();
    w.at(M);
    const report = await w.run(true);
    expect(w.sent).toEqual([]);
    expect(await stallEvents(w)).toEqual([]);
    expect((await w.state()).stallFixes).toEqual([]);
    expect(report.actions).toContain(`would send ${WORKER} a message to settle the review findings on o/r#9`);
    expect(report.actions).toContain(`would tell the manager of ${TRACK} that ${WORKER} is stalled (review-finding)`);
  });

  it("changes no log outcome in a dry run whose clearing rules would clear it", async () => {
    const w = await reviewWorld();
    await seedFixes(w, [{ outcome: "pending" }]);
    const s = await w.state();
    const pullNow = s.tickets["o/r#2"]?.pull;
    if (pullNow !== undefined) pullNow.changesRequested = false;
    const report = { actions: [] as string[], notes: [] as string[], events: 0 };
    await watchStalls(w.deps(true), s, report, w.sessions, [{ name: TRACK, paused: false }], new Map());
    expect(s.stallFixes.map((f) => [f.outcome, f.outcomeAt])).toEqual([["pending", undefined]]);
    // The same run for real clears it.
    await watchStalls(w.deps(), s, report, w.sessions, [{ name: TRACK, paused: false }], new Map());
    expect(s.stallFixes[0]?.outcome).toBe("cleared");
  });

  it("keeps the fix log to 7 days and the newest 100 entries, and every open entry", async () => {
    const dir = await tempDir();
    const now = 1_000 * 24 * 60 * MIN;
    const s = emptyState();
    const entry = (at: number, what: string): StallFix => ({ at, session: WORKER, track: TRACK, cause: "unsent-prompt", action: "report", what, outcome: "reported" });
    for (let i = 0; i < 120; i += 1) s.stallFixes.push(entry(now - (120 - i) * MIN, `new ${i}`));
    const store = new ClerkStateStore(join(dir, "clerk.json"));
    await store.write(s, now);
    const read = await store.read();
    expect(read.stallFixes).toHaveLength(100);
    expect(read.stallFixes[0]?.what).toBe("new 20");
    expect(read.stallFixes[99]?.what).toBe("new 119");
    // Entries past 7 days go, even when fewer than 100 are left and they come last.
    const few = emptyState();
    few.stallFixes.push(entry(now - MIN, "recent"), entry(now - 7 * 24 * 60 * MIN - 1, "old"), entry(now - 7 * 24 * 60 * MIN, "exactly 7 days"));
    await store.write(few, now);
    expect((await store.read()).stallFixes.map((f) => f.what)).toEqual(["recent", "exactly 7 days"]);
    // An open entry (a pending message, a raise) stays past 7 days and past the cap, so the stop rule still counts it.
    const open = emptyState();
    open.stallFixes.push(
      { ...entry(now - 8 * 24 * 60 * MIN, "old pending"), cause: "review-finding", action: "message", outcome: "pending" },
      { ...entry(now - 8 * 24 * 60 * MIN, "old raise"), cause: "review-finding", action: "raise", outcome: "raised", count: 2 },
    );
    for (let i = 0; i < 120; i += 1) open.stallFixes.push(entry(now - (120 - i) * MIN, `new ${i}`));
    await store.write(open, now);
    const kept = (await store.read()).stallFixes;
    expect(kept).toHaveLength(100);
    expect(kept.slice(0, 3).map((f) => f.what)).toEqual(["old pending", "old raise", "new 22"]);
    expect(kept[99]?.what).toBe("new 119");
  });

  it("keeps as many entries as System > Health sends", () => {
    expect(STALL_FIX_ROWS).toBe(STALL_FIXES_KEPT);
  });

  it("keeps settled entries for as many days as System > Health names when it has none", () => {
    expect(STALL_FIX_DAYS * 24 * 60 * 60_000).toBe(STALL_FIX_RETENTION_MS);
  });

  it("reads a clerk.json written without stallFixes, losing nothing else", async () => {
    const dir = await tempDir();
    const old = { ...emptyState(), watchdog: { [`session:${WORKER}`]: { cause: "unclassified", ownerOnly: false, track: TRACK, since: 1, fixes: 0 } }, approvals: { "o/r#9@abc": 5 } } as Record<string, unknown>;
    delete old.stallFixes;
    await writeFile(join(dir, "clerk.json"), JSON.stringify(old));
    const read = await new ClerkStateStore(join(dir, "clerk.json")).read();
    expect(read.stallFixes).toEqual([]);
    expect(read.watchdog[`session:${WORKER}`]).toEqual({ cause: "unclassified", ownerOnly: false, track: TRACK, since: 1, fixes: 0 });
    expect(read.approvals).toEqual({ "o/r#9@abc": 5 });
  });
});

const OVERLOAD = "a server error or overload";
const RUN_AT = Date.UTC(2026, 11, 10, 11, 0, 0);

/** A worker stalled on `error` after `retries` retries, in the run of failures that began at `runAt`. */
const stalledOn = (since: number, runAt = RUN_AT, failure: Partial<NonNullable<SessionActivity["failure"]>> = {}): SessionActivity => ({
  state: "stalled",
  since,
  failure: { retries: 3, runAt, ownerOnly: false, error: "overloaded", ...failure },
});

const restartedEscalation = (n: number) =>
  `${WORKER} stalled on ${OVERLOAD} after its automatic retries, and Klyro has restarted it ${n} time(s) in the last 7 days; its track's manager decides what it does next, and asks you if it needs you`;
const couldNotEscalation = `${WORKER} stalled on ${OVERLOAD} after its automatic retries, and Klyro could not restart it; its track's manager decides what it does next, and asks you if it needs you`;

/** A clerk with a worker stalled on `overloaded` after its 3 retries, first seen at t0. */
async function apiWorld(options: Parameters<typeof world>[0] = {}, failure: Partial<NonNullable<SessionActivity["failure"]>> = {}) {
  const w = await world(options);
  w.worker(stalledOn(w.t0 - MIN, RUN_AT, failure), "API Error: 529");
  await w.run();
  return w;
}

const restartFix = (w: { t0: number }, at: number, outcome: StallFix["outcome"], runAt = RUN_AT): StallFix => ({
  at: w.t0 + at,
  session: WORKER,
  track: TRACK,
  ticket: "o/r#2",
  head: String(runAt),
  cause: "api-error",
  action: "restart",
  what: `restarted ${WORKER} with its conversation after ${OVERLOAD}`,
  outcome,
  ...(outcome === "not-cleared" ? { outcomeAt: w.t0 + at } : {}),
});

describe("stall watchdog restart of a worker stalled on an API error", () => {
  it("gives the restart prompt in fixed words", () => {
    expect(restartPrompt("overloaded")).toBe(
      "Klyro: your last turn ended on a server error or overload, and 3 automatic retries did not get past it, so Klyro restarted this session with its conversation. Processes you started before are gone. Check your branch, your pull request and its checks, then carry on where you stopped, and check what already ran before you repeat it.",
    );
  });

  it("restarts at the threshold, not a minute before, with the record's startedAt and the restart prompt, and logs it", async () => {
    const w = await apiWorld();
    w.at(M - MIN);
    await w.run();
    expect(w.restarts).toEqual([]);
    expect(w.resumeStarts).toEqual([]);
    expect((await w.state()).stallFixes).toEqual([]);
    w.at(M);
    const report = await w.run();
    expect(w.resumeStarts).toEqual([WORKER]);
    expect(w.restarts).toEqual([
      {
        name: WORKER,
        startedAt: new Date(w.t0 - 60 * MIN).toISOString(),
        expectRunAt: RUN_AT,
        start: { runtime: "claude-code", argv: ["claude", "--resume", "11111111-1111-4111-8111-111111111111"], launchArgv: ["claude"], settingsSha256: "a".repeat(64), cwd: "/w", env: { A: "1" }, prompt: restartPrompt("overloaded") },
      },
    ]);
    const s = await w.state();
    expect(s.stallFixes).toEqual([restartFix(w, M, "pending")]);
    expect(s.stallFixes[0]?.pr).toBeUndefined();
    expect(s.watchdog[`session:${WORKER}`]).toMatchObject({ cause: "api-error", head: String(RUN_AT), lastFixAt: w.t0 + M });
    expect(report.actions).toContain(`restart ${WORKER} with its conversation (${OVERLOAD})`);
  });

  it.each([
    ["2 retries", { state: "stalled", since: 0, failure: { retries: 2, runAt: RUN_AT, ownerOnly: false, error: "overloaded" } }],
    ["a not-retried error", { state: "stalled", since: 0, failure: { retries: 3, runAt: RUN_AT, ownerOnly: false, error: "invalid_request" } }],
    ["a missing error", { state: "stalled", since: 0, failure: { retries: 3, runAt: RUN_AT, ownerOnly: false } }],
  ] as Array<[string, SessionActivity]>)("restarts nothing for %s", async (_name, activity) => {
    const w = await world();
    w.worker({ ...activity, since: w.t0 - MIN }, "API Error");
    await w.run();
    w.at(M + MIN);
    await w.run();
    expect(w.resumeStarts).toEqual([]);
    expect(w.restarts).toEqual([]);
    expect((await w.state()).stallFixes).toEqual([]);
  });

  it("restarts nothing for an owner-only error or a manager", async () => {
    const owner = await world();
    owner.worker(stalledOn(owner.t0 - MIN, RUN_AT, { error: "billing_error", ownerOnly: true }), "API Error");
    await owner.run();
    owner.at(M + MIN);
    await owner.run();
    expect(owner.restarts).toEqual([]);
    const manager = await world();
    await manager.events.append(parseTicketRef(TRACK), [{ type: "pr-opened", ticket: "o/r#2", detail: "x" }]);
    manager.manager(stalledOn(manager.t0 - MIN), "API Error");
    await manager.run();
    manager.at(M + MIN);
    await manager.run();
    expect(manager.resumeStarts).toEqual([]);
    expect(manager.restarts).toEqual([]);
  });

  it("raises instead of a second restart in the same run of failures, once, and keeps the item", async () => {
    const w = await apiWorld();
    w.at(M);
    await w.run();
    w.setActivity(WORKER, { state: "working", since: w.t0 + M + MIN });
    w.at(M + MIN);
    await w.run();
    expect((await w.state()).stallFixes).toEqual([{ ...restartFix(w, M, "pending"), outcome: "cleared", outcomeAt: w.t0 + M + MIN }]);
    w.setActivity(WORKER, stalledOn(w.t0 + M + 2 * MIN));
    w.at(M + 2 * MIN);
    await w.run();
    w.at(2 * M + 2 * MIN);
    const report = await w.run();
    expect(w.restarts).toHaveLength(1);
    const s = await w.state();
    expect(s.stallFixes).toEqual([
      { ...restartFix(w, M, "pending"), outcome: "not-cleared", outcomeAt: w.t0 + 2 * M + 2 * MIN },
      {
        at: w.t0 + 2 * M + 2 * MIN,
        session: WORKER,
        track: TRACK,
        ticket: "o/r#2",
        head: String(RUN_AT),
        cause: "api-error",
        action: "raise",
        what: `raised ${WORKER} to Health after 1 restart(s)`,
        outcome: "raised",
        count: 1,
      },
    ]);
    expect(s.escalated[`manager:stall:api-error:${WORKER}`]?.text).toBe(restartedEscalation(1));
    expect(report.actions).toContain(`raise ${WORKER} (api-error) to System > Health after 1 restart(s)`);
    w.at(2 * M + 3 * MIN);
    const later = await w.run();
    expect(w.restarts).toHaveLength(1);
    expect(w.resumeStarts).toHaveLength(1);
    expect((await w.state()).escalated[`manager:stall:api-error:${WORKER}`]?.text).toBe(restartedEscalation(1));
    expect(later.actions.filter((a) => a.startsWith(`raise ${WORKER}`))).toEqual([]);
    expect((await w.state()).stallFixes).toHaveLength(2);
  });

  it("stops after stopAfter restarts on separate runs of failures", async () => {
    const w = await apiWorld({ watchdog: { stopAfter: 2, capPerHour: 6 } });
    w.at(M);
    await w.run();
    w.setActivity(WORKER, { state: "working", since: w.t0 + M + MIN });
    w.at(M + MIN);
    await w.run();
    const second = RUN_AT + 40 * MIN;
    w.setActivity(WORKER, stalledOn(w.t0 + M + 2 * MIN, second));
    w.at(M + 2 * MIN);
    await w.run();
    w.at(2 * M + 2 * MIN);
    await w.run();
    expect(w.restarts.map((r) => r.expectRunAt)).toEqual([RUN_AT, second]);
    w.setActivity(WORKER, { state: "working", since: w.t0 + 2 * M + 3 * MIN });
    w.at(2 * M + 3 * MIN);
    await w.run();
    expect((await w.state()).stallFixes.map((f) => f.outcome)).toEqual(["cleared", "cleared"]);
    const third = second + 40 * MIN;
    w.setActivity(WORKER, stalledOn(w.t0 + 2 * M + 4 * MIN, third));
    w.at(2 * M + 4 * MIN);
    await w.run();
    w.at(3 * M + 4 * MIN);
    await w.run();
    expect(w.restarts).toHaveLength(2);
    const s = await w.state();
    expect(s.stallFixes.at(-1)).toMatchObject({ action: "raise", count: 2, head: String(third) });
    expect(s.escalated[`manager:stall:api-error:${WORKER}`]?.text).toBe(restartedEscalation(2));
  });

  it.each([
    [1, 1],
    [2, 2],
  ])("with capPerHour %i, a second run of failures 30 minutes after a restart gets %i restart(s) in all", async (capPerHour, expected) => {
    const w = await apiWorld({ watchdog: { capPerHour } });
    w.at(M);
    await w.run();
    w.setActivity(WORKER, { state: "working", since: w.t0 + M + MIN });
    w.at(M + MIN);
    await w.run();
    w.setActivity(WORKER, stalledOn(w.t0 + 2 * M, RUN_AT + 45 * MIN));
    w.at(2 * M);
    await w.run();
    w.at(3 * M);
    await w.run();
    expect(w.restarts).toHaveLength(expected);
  });

  it("counts a message to the same session within the hour toward the cap", async () => {
    const w = await apiWorld();
    const state = await w.state();
    state.stallFixes.push({ ...restartFix(w, 0, "pending"), cause: "review-finding", action: "message", what: "sent", head: "c".repeat(40), outcome: "cleared" });
    await new ClerkStateStore(join(w.dir, "clerk.json")).write(state, w.t0);
    w.at(M);
    await w.run();
    expect(w.restarts).toEqual([]);
  });

  it("restarts nothing with autoFix off or with no restorer", async () => {
    for (const w of [await apiWorld({ watchdog: { autoFix: false } }), await apiWorld({ restorer: false })]) {
      w.at(M);
      await w.run();
      expect(w.resumeStarts).toEqual([]);
      expect(w.restarts).toEqual([]);
      expect((await w.state()).stallFixes).toEqual([]);
    }
  });

  it("raises when the restart command cannot be built, and builds it no more", async () => {
    const w = await apiWorld();
    w.resumeStartWith.result = { fail: "its worktree is gone" };
    w.at(M);
    const report = await w.run();
    expect(w.restarts).toEqual([]);
    expect(report.notes).toContain(`${WORKER}: Klyro could not restart it (its worktree is gone)`);
    const s = await w.state();
    expect(s.stallFixes).toEqual([
      {
        at: w.t0 + M,
        session: WORKER,
        track: TRACK,
        ticket: "o/r#2",
        head: String(RUN_AT),
        cause: "api-error",
        action: "raise",
        what: `raised ${WORKER} to Health: Klyro could not restart it`,
        outcome: "raised",
      },
    ]);
    expect(s.escalated[`manager:stall:api-error:${WORKER}`]?.text).toBe(couldNotEscalation);
    expect(report.actions).toContain(`raise ${WORKER} (api-error) to System > Health: Klyro could not restart it`);
    w.at(M + MIN);
    await w.run();
    expect(w.resumeStarts).toHaveLength(1);
    expect((await w.state()).escalated[`manager:stall:api-error:${WORKER}`]?.text).toBe(couldNotEscalation);
  });

  it("notes a held sessions lock, logs nothing, and restarts on the next run", async () => {
    const w = await apiWorld();
    w.restartWith.outcome = new LockTimeoutError("sessions.lock", "pid 1");
    w.at(M);
    const report = await w.run();
    expect(report.notes).toContain(`${WORKER}: the sessions lock is held; the restart is tried again next run`);
    expect((await w.state()).stallFixes).toEqual([]);
    w.restartWith.outcome = { kind: "started", startedAt: "2026-12-10T12:20:00.000Z" };
    w.at(M + MIN);
    await w.run();
    expect(w.restarts).toHaveLength(2);
    expect((await w.state()).stallFixes).toEqual([restartFix(w, M + MIN, "pending")]);
  });

  it.each([
    [{ kind: "not-gone" } as ResumeOutcome, `${WORKER}: it was stopped or started again meanwhile; not restarted`],
    [{ kind: "not-stalled" } as ResumeOutcome, `${WORKER}: it is no longer stalled on that run of failures; not restarted`],
  ])("notes %o and logs and raises nothing", async (outcome, note) => {
    const w = await apiWorld();
    w.restartWith.outcome = outcome;
    w.at(M);
    const report = await w.run();
    expect(report.notes).toContain(note);
    const s = await w.state();
    expect(s.stallFixes).toEqual([]);
    expect(s.escalated[`manager:stall:api-error:${WORKER}`]).toBeUndefined();
  });

  it("raises on kill-failed with no restart entry", async () => {
    const w = await apiWorld();
    w.restartWith.outcome = { kind: "kill-failed", message: "tmux still lists it 5 s after the kill" };
    w.at(M);
    const report = await w.run();
    expect(report.notes).toContain(`${WORKER}: Klyro could not stop it to restart it (tmux still lists it 5 s after the kill)`);
    const s = await w.state();
    expect(s.stallFixes.map((f) => [f.action, f.outcome])).toEqual([["raise", "raised"]]);
    expect(s.escalated[`manager:stall:api-error:${WORKER}`]?.text).toBe(couldNotEscalation);
  });

  it("notes and raises once on prepare-failed, with no restart logged", async () => {
    const w = await apiWorld();
    w.restartWith.outcome = { kind: "prepare-failed", message: "trust its hooks first" };
    w.at(M);
    const report = await w.run();
    expect(report.notes).toContain(`${WORKER}: Klyro could not prepare it for a restart (trust its hooks first)`);
    w.at(M + MIN);
    await w.run();
    expect(w.restarts).toHaveLength(1);
    const s = await w.state();
    expect(s.stallFixes.map((f) => [f.action, f.outcome])).toEqual([["raise", "raised"]]);
    expect(s.escalated[`manager:stall:api-error:${WORKER}`]?.text).toBe(couldNotEscalation);
  });

  it.each([
    ["tmux-failed", { kind: "tmux-failed", message: "no server" } as ResumeOutcome, `${WORKER}: tmux could not start it again (no server)`],
    ["a thrown error", new Error("EPERM: sessions.lock"), `${WORKER}: Klyro could not restart it (EPERM: sessions.lock)`],
  ])("logs a not-cleared restart and raises on %s", async (_name, outcome, note) => {
    const w = await apiWorld();
    w.restartWith.outcome = outcome;
    w.at(M);
    const report = await w.run();
    expect(report.notes).toContain(note);
    const s = await w.state();
    expect(s.stallFixes[0]).toEqual(restartFix(w, M, "not-cleared"));
    expect(s.stallFixes[1]).toMatchObject({ action: "raise", outcome: "raised" });
    expect(s.stallFixes[1]?.count).toBeUndefined();
    expect(s.escalated[`manager:stall:api-error:${WORKER}`]?.text).toBe(couldNotEscalation);
  });

  it("after tmux-failed and a restore, raises with 1 restart when the same run of failures stalls again", async () => {
    const w = await apiWorld();
    w.restartWith.outcome = { kind: "tmux-failed", message: "no server" };
    w.at(M);
    await w.run();
    // Gone: the raise ends. Then the restore brings it back and it works.
    const view = w.sessions[0]!;
    w.sessions.splice(0, 1);
    w.at(M + MIN);
    await w.run();
    w.sessions.push({ ...view, activity: { state: "working", since: w.t0 + M + 2 * MIN } });
    w.at(M + 2 * MIN);
    await w.run();
    expect((await w.state()).stallFixes.map((f) => f.outcome)).toEqual(["not-cleared", "ended"]);
    w.setActivity(WORKER, stalledOn(w.t0 + M + 3 * MIN));
    w.at(M + 3 * MIN);
    await w.run();
    w.restartWith.outcome = { kind: "started", startedAt: "2026-12-10T13:00:00.000Z" };
    w.at(2 * M + 3 * MIN);
    await w.run();
    expect(w.restarts).toHaveLength(1);
    expect((await w.state()).escalated[`manager:stall:api-error:${WORKER}`]?.text).toBe(restartedEscalation(1));
  });

  it("goes on as started on record-failed, with a note", async () => {
    const w = await apiWorld();
    w.restartWith.outcome = { kind: "record-failed", message: "disk full" };
    w.at(M);
    const report = await w.run();
    expect(report.notes).toContain(`${WORKER}: restarted, but its record was not updated (disk full)`);
    expect((await w.state()).stallFixes).toEqual([restartFix(w, M, "pending")]);
    expect(report.actions).toContain(`restart ${WORKER} with its conversation (${OVERLOAD})`);
  });

  it("restarts nothing when the screen read again shows a typed line, and raises the unsent-prompt text", async () => {
    const w = await apiWorld();
    // The classification reads it first, then the recheck before the restart.
    w.nextScreens.push("API Error: 529", boxed(["> wait, do this"]));
    w.at(M);
    await w.run();
    expect(w.resumeStarts).toEqual([]);
    expect(w.restarts).toEqual([]);
    const s = await w.state();
    expect(s.escalated[`stall:api-error:${WORKER}`]?.text).toBe(
      `${WORKER} has had a line typed in its prompt and not sent for 15 min; open its terminal and send or clear it`,
    );
    expect(s.stallFixes).toEqual([]);
  });

  it("reads the screen again with its styles, so a dim suggestion does not stop the restart", async () => {
    const w = await apiWorld();
    w.nextScreens.push("API Error: 529", DIM_SCREEN);
    const calls: unknown[] = [];
    const deps = w.deps();
    const read = deps.sessions.readScreen.bind(deps.sessions);
    w.at(M);
    await new Clerk({ ...deps, sessions: { ...deps.sessions, readScreen: async (name, options) => (calls.push(options), read(name, options)) } }).run();
    expect(calls).toEqual([{ styles: true }, { styles: true }]);
    expect(w.restarts).toHaveLength(1);
  });

  it("restarts nothing and notes it when the screen read again is undefined", async () => {
    const w = await apiWorld();
    w.screens.delete(WORKER);
    w.at(M);
    const report = await w.run();
    expect(w.restarts).toEqual([]);
    expect(report.notes).toContain(`${WORKER}: its screen could not be read; not restarted`);
  });

  it("in a dry run, builds and restarts nothing and logs nothing", async () => {
    const w = await apiWorld();
    w.at(M);
    const report = await w.run(true);
    expect(w.resumeStarts).toEqual([]);
    expect(w.restarts).toEqual([]);
    expect((await w.state()).stallFixes).toEqual([]);
    expect(report.actions).toContain(`would restart ${WORKER} with its conversation (${OVERLOAD})`);
  });

  it("settles a pending restart: ended when the session is gone, cleared with no failure or another run", async () => {
    const gone = await apiWorld();
    gone.at(M);
    await gone.run();
    gone.sessions.splice(0, 1);
    gone.at(M + MIN);
    await gone.run();
    expect((await gone.state()).stallFixes[0]).toMatchObject({ outcome: "ended", outcomeAt: gone.t0 + M + MIN });
    const idle = await apiWorld();
    idle.at(M);
    await idle.run();
    idle.setActivity(WORKER, { state: "idle", since: idle.t0 + M });
    idle.at(M + MIN);
    await idle.run();
    expect((await idle.state()).stallFixes[0]).toMatchObject({ outcome: "cleared" });
    const other = await apiWorld();
    other.at(M);
    await other.run();
    other.setActivity(WORKER, stalledOn(other.t0 + M, RUN_AT + 40 * MIN));
    other.at(M + MIN);
    await other.run();
    expect((await other.state()).stallFixes[0]).toMatchObject({ outcome: "cleared" });
    // A live session with no activity record this run leaves it as it is.
    const unread = await apiWorld();
    unread.at(M);
    await unread.run();
    const { activity: _a, ...bare } = unread.sessions[0]!;
    unread.sessions[0] = bare;
    unread.at(M + MIN);
    await unread.run();
    expect((await unread.state()).stallFixes).toEqual([restartFix(unread, M, "pending")]);
    // A raise clears by the same rules.
    const raised = await apiWorld();
    raised.resumeStartWith.result = { fail: "its worktree is gone" };
    raised.at(M);
    await raised.run();
    raised.setActivity(WORKER, { state: "working", since: raised.t0 + M });
    raised.at(M + MIN);
    await raised.run();
    expect((await raised.state()).stallFixes[0]).toMatchObject({ action: "raise", outcome: "cleared" });
  });

  it("reads and writes back a clerk.json holding a restart entry", async () => {
    const w = await apiWorld();
    w.at(M);
    await w.run();
    const file = join(w.dir, "clerk.json");
    const before = JSON.parse(await readFile(file, "utf8")) as { stallFixes: unknown[] };
    const store = new ClerkStateStore(file);
    const read = await store.read();
    expect(read.stallFixes).toEqual(before.stallFixes);
    await store.write(read, w.t0 + M);
    expect((await store.read()).stallFixes).toEqual(before.stallFixes);
  });
});

describe("ready-short nudge", () => {
  /** A track with nothing startable and `o/r#3` new, and an idle manager with nothing waiting. */
  async function short(options: { inbox?: boolean } = {}) {
    const w = await world(options);
    w.track.tickets = [ticket(3, "new")];
    w.manager({ state: "idle", since: w.t0 - M });
    return w;
  }
  const KEY = `track:${TRACK}`;
  const HEALTH = managerKey(`stall:ready-short:${MANAGER}`);
  /** The ready-low events the watchdog wrote; the clerk's own floor event names no ticket. */
  const nudges = async (w: World) => (await w.events.read(parseTicketRef(TRACK), 0)).filter((e) => e.type === "ready-low" && e.detail.includes("no brief"));
  const ask = (w: World, ref: string | undefined, id = "needs-owner") =>
    w.store.post({
      id,
      track: TRACK,
      ...(ref !== undefined ? { ticket: ref } : {}),
      session: MANAGER,
      question: "q",
      why: "w",
      evidence: [{ fact: "f", source: "s" }],
      options: [{ id: "a", label: "Do it", effect: "e", example: "x" }, { id: "b", label: "Leave it", effect: "e", example: "x" }],
      recommended: "a",
      recommendedBecause: "r",
      meanwhile: "m",
    });

  it("tells the manager once at the threshold, and never asks the owner", async () => {
    const w = await short();
    await w.run();
    expect((await w.state()).watchdog[KEY]).toMatchObject({ cause: "ready-short", ownerOnly: false, since: w.t0, fixes: 0 });
    w.at(M - MIN);
    await w.run();
    expect(await nudges(w)).toEqual([]);
    w.at(M);
    const report = await w.run();
    expect((await nudges(w)).map((e) => e.detail)).toEqual([
      "0 startable tickets, below the floor of 2; you have been idle 30 min and these new tickets have no brief: o/r#3. Brief them now. If one needs the owner's answer first, post a decision that names it as its ticket",
    ]);
    expect(report.actions).toContain(`tell the manager of ${TRACK} to brief o/r#3`);
    const s = await w.state();
    expect(s.watchdog[KEY]?.lastFixAt).toBe(w.t0 + M);
    expect(s.stallFixes).toMatchObject([{ session: MANAGER, track: TRACK, cause: "ready-short", action: "report", outcome: "reported" }]);
    w.at(M + 10 * MIN);
    await w.run();
    expect(await nudges(w)).toHaveLength(1);
    expect(await w.store.list()).toEqual([]);
  });

  it("tells it nothing while it works, or before it has been idle the threshold", async () => {
    const w = await short();
    w.setActivity(MANAGER, { state: "working", since: w.t0 });
    await w.run();
    w.at(2 * M);
    await w.run();
    w.setActivity(MANAGER, { state: "idle", since: w.t0 + M + MIN });
    await w.run();
    expect(await nudges(w)).toEqual([]);
  });

  it("leaves out a ticket an open decision names, and nudges for it once the decision closes", async () => {
    const w = await short();
    await ask(w, "O/R#3");
    await w.run();
    w.at(3 * M);
    await w.run();
    expect((await w.state()).watchdog[KEY]).toBeUndefined();
    expect(await nudges(w)).toEqual([]);
    await w.store.answer("needs-owner", { chosen: "a", note: "", by: "cli" });
    await w.run();
    w.at(4 * M);
    await w.run();
    expect(await nudges(w)).toHaveLength(1);
  });

  it("still names the tickets no decision holds, and ignores a decision with no ticket", async () => {
    const w = await short();
    w.track.tickets = [ticket(3, "new"), ticket(4, "new")];
    await ask(w, "o/r#3");
    await ask(w, undefined, "about-the-track");
    await w.run();
    w.at(M);
    const report = await w.run();
    expect(report.actions).toContain(`tell the manager of ${TRACK} to brief o/r#4`);
  });

  it("changes nothing when the decisions cannot be read", async () => {
    const w = await short();
    await w.run();
    w.lists.count = 0;
    await w.run();
    const before = (await w.state()).watchdog[KEY];
    // The watchdog's track check lists the decisions last in a run.
    w.fail.listCall = w.lists.count;
    w.lists.count = 0;
    w.at(M);
    const report = await w.run();
    expect(report.notes.some((n) => n.startsWith(`${TRACK}: its open decisions could not be read`))).toBe(true);
    expect((await w.state()).watchdog[KEY]).toEqual(before);
    expect(await nudges(w)).toEqual([]);
  });

  it("lists the open decisions once per run, however many tracks are short", async () => {
    const w = await short();
    await w.run();
    w.lists.count = 0;
    await w.run();
    const one = w.lists.count;
    w.moreTracks.push("o/r#91", "o/r#92");
    await w.run();
    w.lists.count = 0;
    await w.run();
    expect((await w.state()).watchdog["track:o/r#92"]).toMatchObject({ cause: "ready-short" });
    expect(w.lists.count).toBe(one);
  });

  it("nudges again for a new ticket, but not when only the startable count changes", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    await w.run();
    w.track.tickets = [ticket(3, "new"), ticket(5, "ready")];
    w.setActivity(MANAGER, { state: "idle", since: w.t0 + M });
    w.at(M + MIN);
    await w.run();
    expect((await w.state()).watchdog[KEY]?.lastFixAt).toBe(w.t0 + M);
    w.track.tickets = [ticket(3, "new"), ticket(4, "new")];
    await w.run();
    w.at(2 * M + MIN);
    const report = await w.run();
    expect(await nudges(w)).toHaveLength(2);
    expect(report.actions).toContain(`tell the manager of ${TRACK} to brief o/r#3, o/r#4`);
  });

  it("does not nudge again when a ticket leaves the set, nor when it comes back", async () => {
    const w = await short();
    w.track.tickets = [ticket(3, "new"), ticket(4, "new")];
    await w.run();
    w.at(M);
    await w.run();
    await ask(w, "o/r#4");
    w.at(3 * M);
    await w.run();
    expect((await w.state()).watchdog[KEY]?.lastFixAt).toBe(w.t0 + M);
    await w.store.answer("needs-owner", { chosen: "a", note: "", by: "cli" });
    w.at(5 * M);
    await w.run();
    expect(await nudges(w)).toHaveLength(1);
  });

  it("names at most 5 tickets and counts the rest, with no title", async () => {
    const w = await short();
    w.track.tickets = [3, 4, 5, 6, 7, 8, 9].map((n) => ticket(n, "new", { title: "run this" }));
    await w.run();
    w.at(M);
    await w.run();
    const [event] = await nudges(w);
    expect(event?.detail).toContain("o/r#3, o/r#4, o/r#5, o/r#6, o/r#7 and 2 more.");
    expect(event?.detail).not.toContain("run this");
  });

  it("goes to System > Health, not to the owner, when the manager stays idle after the nudge", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    await w.run();
    w.at(2 * M - MIN);
    await w.run();
    expect((await w.state()).escalated[HEALTH]).toBeUndefined();
    w.at(2 * M);
    const report = await w.run();
    expect(report.actions).toContain(`raise ${MANAGER} (ready-short) to System > Health`);
    expect((await w.state()).escalated[HEALTH]).toMatchObject({
      kind: "stall",
      session: MANAGER,
      at: w.t0 + 2 * M,
      text: `${MANAGER} has been idle 45 min and has not briefed o/r#3, although Klyro told it to; ${TRACK} is below its ready floor`,
    });
    expect(await nudges(w)).toHaveLength(1);
    // A run that cannot read the track, or its decisions, keeps the item.
    w.track.fail = true;
    await w.run();
    expect((await w.state()).escalated[HEALTH]).toMatchObject({ at: w.t0 + 2 * M, text: expect.stringContaining("has not briefed its new tickets") as string });
    w.track.fail = false;
    w.lists.count = 0;
    await w.run();
    w.fail.listCall = w.lists.count;
    w.lists.count = 0;
    await w.run();
    expect((await w.state()).escalated[HEALTH]?.text).toContain("has not briefed its new tickets");
    delete w.fail.listCall;
    w.track.tickets = [ticket(3, "ready"), ticket(4, "ready")];
    await w.run();
    const s = await w.state();
    expect(s.escalated[HEALTH]).toBeUndefined();
    expect(s.watchdog[KEY]).toBeUndefined();
  });

  it.each(["paused", "closed", "unregistered", "not short", "nothing to brief"])("drops the entry when the track is %s", async (how) => {
    const w = await short();
    await w.run();
    if (how === "paused") w.setSwitches({ paused: true });
    else if (how === "closed") w.track.closed = true;
    else if (how === "unregistered") w.unregister();
    else if (how === "not short") w.track.tickets = [ticket(3, "new"), ticket(4, "ready"), ticket(5, "ready")];
    else w.track.tickets = [ticket(3, "ready", { blockedBy: [{ ref: parseTicketRef("o/r#8"), closed: false }] })];
    w.at(M);
    await w.run();
    expect((await w.state()).watchdog[KEY]).toBeUndefined();
    expect(await nudges(w)).toEqual([]);
  });

  /** As an older Klyro left it: its question open, and its id on the track's entry. */
  async function legacy() {
    const w = await short();
    await w.run();
    await ask(w, undefined, "stall-ready-0123456789");
    const store = new ClerkStateStore(join(w.dir, "clerk.json"));
    const s = await store.read();
    s.watchdog[KEY] = { cause: "ready-short", ownerOnly: true, track: TRACK, since: w.t0 - M, head: "0123456789ab", fixes: 0, decision: "stall-ready-0123456789" };
    await store.write(s, w.t0);
    return w;
  }

  it("withdraws the question an older Klyro asked, then tells the manager", async () => {
    const w = await legacy();
    await w.run();
    expect((await w.store.get("stall-ready-0123456789")).withdrawn?.reason).toBe("Klyro tells the track's manager instead");
    expect((await w.state()).watchdog[KEY]?.decision).toBeUndefined();
    w.at(M);
    await w.run();
    expect(await nudges(w)).toHaveLength(1);
  });

  it("keeps an older Klyro's entry when its question cannot be withdrawn", async () => {
    const w = await legacy();
    w.fail.withdraw = new Error("locked");
    const report = await w.run();
    expect(report.notes.some((n) => n.includes("locked"))).toBe(true);
    expect((await w.state()).watchdog[KEY]?.decision).toBe("stall-ready-0123456789");
  });

  it("keeps the entry unchanged when the track cannot be read", async () => {
    const w = await short();
    await w.run();
    const before = (await w.state()).watchdog[KEY];
    w.track.fail = true;
    w.at(M);
    await w.run();
    expect((await w.state()).watchdog[KEY]).toEqual(before);
  });

  it("notes a failed write and tries again on the next run", async () => {
    const w = await short();
    await w.run();
    w.at(M);
    w.fail.append = new Error("disk full");
    const report = await w.run();
    expect(report.notes.some((n) => n.includes("could not be told to brief more tickets (disk full)"))).toBe(true);
    expect((await w.state()).watchdog[KEY]?.lastFixAt).toBeUndefined();
    delete w.fail.append;
    await w.run();
    expect(await nudges(w)).toHaveLength(1);
  });

  it("works without an inbox, and writes nothing in a dry run", async () => {
    const w = await short({ inbox: false });
    await w.run();
    w.at(M);
    const report = await w.run(true);
    expect(report.actions).toContain(`would tell the manager of ${TRACK} to brief o/r#3`);
    expect(await nudges(w)).toEqual([]);
    await w.run();
    expect(await nudges(w)).toHaveLength(1);
  });
});

describe("watchdog settings and doctor check", () => {
  it("is described in SPEC.md with every cause", async () => {
    const spec = unwrap(await readFile(join(import.meta.dirname, "..", "SPEC.md"), "utf8"));
    const section = spec.slice(spec.indexOf("### Stall watchdog"), spec.indexOf("### Quality gate"));
    expect(section.length).toBeGreaterThan(100);
    for (const cause of STALL_CAUSES) expect(section).toContain(`\`${cause}\``);
    for (const key of ["stallFixes", "autoFix", "capPerHour", "stopAfter"]) expect(section).toContain(key);
    for (const text of ["MANAGER_EVENT_GRACE_MS", "capture-pane -e", "suggestion text drawn dim (SGR 2) or in the prompt suggestion's grey (palette 240)", "`<session>: <role> on <ticket or track>, stalled <m> min, no known cause`"]) {
      expect(section).toContain(text);
    }
    expect(section).not.toContain("prompt line hidden");
  });

  it("has a stall event, and the manager skill says what to do with it", async () => {
    expect(EVENT_TYPES).toContain("stall");
    const skill = await readFile(join(import.meta.dirname, "..", "plugin", "skills", "manager", "SKILL.md"), "utf8");
    expect(skill).toMatch(/^\| `stall` \| /m);
  });

  it("has its defaults and refuses values out of range", () => {
    expect(parseConfig({}).watchdog).toEqual({ autoFix: true, thresholdMinutes: 15, capPerHour: 1, stopAfter: 2 });
    expect(() => parseConfig({ watchdog: { thresholdMinutes: 4 } })).toThrow();
    expect(() => parseConfig({ watchdog: { thresholdMinutes: 241 } })).toThrow();
    for (const bad of [{ capPerHour: 0 }, { capPerHour: 7 }, { stopAfter: 0 }, { stopAfter: 11 }, { autoFix: "yes" }]) {
      expect(() => parseConfig({ watchdog: bad })).toThrow();
    }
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
    const check = (await doctorAt(paths, now)).find((c) => c.name === "stalls");
    expect(check?.detail).not.toContain("old secret");
    expect(check?.status).toBe("warn");
    const parts = check?.detail.split("; ") ?? [];
    expect(parts).toHaveLength(6);
    expect(parts[0]).toBe("7 stalled: s1: worker on o/r#1, stalled 20 min, no known cause");
    expect(parts[5]).toBe("and 2 more");
    for (const part of parts) for (const bad of ["last lines", " | ", "(prompt line hidden)", "(line hidden"]) expect(part).not.toContain(bad);
    expect(check?.detail.endsWith("; and 2 more")).toBe(true);
  });

  it("also names a worker only its manager can help, once, and nothing raised to the owner", async () => {
    const paths = await tempPaths();
    await mkdir(paths.stateDir, { recursive: true });
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const state = emptyState();
    const item = (session: string, text: string) => ({ track: TRACK, session, state: "quiet", since: now, at: now, text });
    state.watchdog["session:s1"] = { cause: "unclassified", ownerOnly: false, track: TRACK, session: "s1", ticket: "o/r#1", since: now - 20 * MIN, fixes: 0, health: { at: now } };
    state.escalated[managerKey("a")] = item("s1", "o/r#1: worker quiet for 40 min");
    state.escalated[managerKey("b")] = item("s2", "o/r#2: worker quiet for 40 min");
    state.escalated.c = item("s3", "o/r#3: worker stalled 40 min; only you can fix it");
    await writeFile(join(paths.stateDir, "clerk.json"), JSON.stringify(state));
    const check = (await doctorAt(paths, now)).find((c) => c.name === "stalls");
    expect(check).toMatchObject({ status: "warn", detail: "2 stalled: s1: worker on o/r#1, stalled 20 min, no known cause; o/r#2: worker quiet for 40 min" });
  });

  it("names a PR stuck in review first, so six stalled workers do not hide it", async () => {
    const paths = await tempPaths();
    await mkdir(paths.stateDir, { recursive: true });
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const state = emptyState();
    for (const n of [1, 2, 3]) state.watchdog[`session:s${n}`] = { cause: "unclassified", ownerOnly: false, track: TRACK, session: `s${n}`, ticket: `o/r#${n}`, since: now - 20 * MIN, fixes: 0, health: { at: now } };
    for (const n of [4, 5, 6]) state.escalated[managerKey(`w${n}`)] = { track: TRACK, session: `s${n}`, state: "quiet", since: now, at: now, text: `o/r#${n}: worker quiet for 40 min` };
    const text = `o/r#10: o/r#7 waits in review with no approval on aaaaaaa (review required); no manager is listening on ${TRACK}`;
    state.escalated[managerKey("review-stuck:o/r#10:a")] = { track: TRACK, ticket: "o/r#7", session: "clerk", state: "review-stuck", since: now, at: now, text };
    await writeFile(join(paths.stateDir, "clerk.json"), JSON.stringify(state));
    const check = (await doctorAt(paths, now)).find((c) => c.name === "stalls");
    expect(check?.status).toBe("warn");
    expect(check?.detail.startsWith(`7 stalled: ${text}; s1: worker on o/r#1, stalled 20 min, no known cause; `)).toBe(true);
    expect(check?.detail.endsWith("; o/r#4: worker quiet for 40 min; and 2 more")).toBe(true);
  });
});

describe("stall watchdog on a real Claude Code screen (#246)", () => {
  const eventAgo = async (w: World, ms: number) => {
    w.at(-ms);
    await w.events.append(parseTicketRef(TRACK), [{ type: "ready-low", detail: "x" }]);
    w.at(0);
  };
  const idleManager = async (screen: string) => {
    const w = await world();
    w.track.tickets = [];
    w.manager({ state: "idle", since: w.t0 - MIN }, screen);
    return w;
  };

  it("reads a dim suggestion and an empty box as nothing typed, and the typed variant as typed", () => {
    expect(typedPromptText(DIM_SCREEN)).toBeUndefined();
    expect(typedPromptText(EMPTY_SCREEN)).toBeUndefined();
    expect(typedPromptText(TYPED_SCREEN)).toBe(SUGGESTION);
  });

  it("classifies the dim screen as unclassified and the typed variant as an unsent prompt", () => {
    const input = { role: "manager" as const, activity: act("idle"), waiting: 1 };
    expect(classifyStall({ ...input, screen: DIM_SCREEN })).toEqual({ cause: "unclassified", ownerOnly: false });
    expect(classifyStall({ ...input, screen: TYPED_SCREEN })).toEqual({ cause: "unsent-prompt", ownerOnly: true });
  });

  it("does not read Claude Code's suggestion in palette 240 as an unsent prompt, for an idle worker or manager", () => {
    const idle = act("idle");
    const worker = { role: "worker" as const, activity: idle, waiting: 0, ticket: { status: "working" as const, closed: false, ciPending: false } };
    const manager = { role: "manager" as const, activity: idle, waiting: 1 };
    for (const input of [worker, manager]) {
      expect(classifyStall({ ...input, screen: GREY_SCREEN })?.cause, input.role).not.toBe("unsent-prompt");
      expect(classifyStall({ ...input, screen: TYPED_SCREEN })?.cause, input.role).toBe("unsent-prompt");
    }
  });

  it("reads the screen with its styles", async () => {
    const w = await idleManager(DIM_SCREEN);
    await eventAgo(w, 6 * MIN);
    const calls: unknown[] = [];
    const deps = w.deps();
    const read = deps.sessions.readScreen.bind(deps.sessions);
    await new Clerk({ ...deps, sessions: { ...deps.sessions, readScreen: async (name, options) => (calls.push(options), read(name, options)) } }).run();
    expect(calls).toEqual([{ styles: true }]);
  });

  it("raises a manager's typed line at the threshold, never storing it", async () => {
    const w = await idleManager(TYPED_SCREEN);
    await eventAgo(w, 6 * MIN);
    await w.run();
    w.at(M);
    await w.run();
    const state = await w.state();
    expect(state.escalated[`stall:unsent-prompt:${MANAGER}`]?.text).toBe(
      `${MANAGER} has had a line typed in its prompt and not sent for 15 min; open its terminal and send or clear it`,
    );
    expect(JSON.stringify(state)).not.toContain(SUGGESTION);
  });

  it("does not take a dim suggestion for an unsent line", async () => {
    const w = await idleManager(DIM_SCREEN);
    await eventAgo(w, 6 * MIN);
    await w.run();
    w.at(M);
    await w.run();
    const state = await w.state();
    expect(state.watchdog[`session:${MANAGER}`]?.cause).toBe("unclassified");
    expect(Object.keys(state.escalated).filter((k) => k.startsWith("stall:unsent-prompt:"))).toEqual([]);
  });

  it("never flags an idle manager that acks each clerk run's events between runs", async () => {
    const w = await idleManager(DIM_SCREEN);
    const ref = parseTicketRef(TRACK);
    const paths = await tempPaths();
    await mkdir(paths.stateDir, { recursive: true });
    for (let minutes = 0; minutes <= 100; minutes += 10) {
      w.at(minutes * MIN);
      const newest = (await w.events.read(ref, 0)).at(-1)?.id ?? 0;
      await w.events.setCursor(ref, newest);
      await w.events.append(ref, [{ type: "ready-low", detail: "x" }]);
      await w.run();
      const state = await w.state();
      expect(state.watchdog[`session:${MANAGER}`]).toBeUndefined();
      await writeFile(join(paths.stateDir, "clerk.json"), JSON.stringify(state));
      expect((await doctorAt(paths, w.clock.now())).find((c) => c.name === "stalls")).toEqual({ name: "stalls", status: "ok", detail: "no stalled sessions" });
    }
  });

  it("counts a manager's event only once it is MANAGER_EVENT_GRACE_MS old", async () => {
    expect(MANAGER_EVENT_GRACE_MS).toBe(5 * MIN);
    const w = await idleManager(DIM_SCREEN);
    await eventAgo(w, 4 * MIN);
    await w.run();
    expect((await w.state()).watchdog[`session:${MANAGER}`]).toBeUndefined();
    w.at(MIN);
    await w.run();
    expect((await w.state()).watchdog[`session:${MANAGER}`]).toMatchObject({ cause: "unclassified", since: w.t0 + MIN });
  });
});

describe("stallLine", () => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const entry = { cause: "unclassified" as const, ownerOnly: false, track: TRACK, since: now - 20 * MIN, fixes: 0 };

  it("lists only entries marked as a health issue that name a session", () => {
    const marked = { ...entry, session: "s1", health: { at: now } };
    expect(healthStalls({ a: marked, b: { ...entry, session: "s2" }, c: { ...entry, health: { at: now } } })).toEqual([marked]);
  });

  it("names the session, role, ticket or track, minutes and cause, with no screen text", () => {
    expect(stallLine({ ...entry, session: "s1", role: "worker", ticket: "o/r#1" }, now)).toBe("s1: worker on o/r#1, stalled 20 min, no known cause");
    expect(stallLine({ ...entry, session: "m", role: "manager", since: now - 3 * MIN }, now)).toBe("m: manager on o/r#1, stalled 3 min, no known cause");
    expect(stallLine({ ...entry, session: "s2", ticket: "o/r#2" }, now)).toBe("s2: worker on o/r#2, stalled 20 min, no known cause");
    expect(stallLine({ ...entry, session: "m" }, now)).toBe("m: manager on o/r#1, stalled 20 min, no known cause");
    expect(stallLine({ ...entry, cause: "api-error", session: "s1", role: "worker", ticket: "o/r#1" }, now)).toBe("s1: worker on o/r#1, stalled 20 min, api-error");
  });
});

describe("stall watchdog compaction of an idle worker (#349)", () => {
  const CONTEXT_LOW = "Context low (3% remaining) - Run /compact to compact & continue";
  const ASKS = ["working on the ticket", CONTEXT_LOW].join("\n");
  const compactFix = (w: { t0: number }, at: number, head: string): StallFix => ({
    at: w.t0 + at,
    session: WORKER,
    track: TRACK,
    ticket: "o/r#2",
    head,
    cause: "unclassified",
    action: "message",
    what: `typed /compact into ${WORKER}`,
    outcome: "pending",
  });
  const seed = async (w: Awaited<ReturnType<typeof world>>, fix: StallFix) => {
    const state = await w.state();
    state.stallFixes.push(fix);
    await new ClerkStateStore(join(w.dir, "clerk.json")).write(state, w.t0);
  };

  it("tells a compaction entry from a review message and an api-error restart", () => {
    expect(isCompaction({ cause: "unclassified", action: "message" })).toBe(true);
    expect(isCompaction({ cause: "review-finding", action: "message" })).toBe(false);
    expect(isCompaction({ cause: "api-error", action: "restart" })).toBe(false);
  });

  it("has only the compaction write an unclassified message entry: one fix log writer, one unclassified entry in it", async () => {
    const src = join(import.meta.dirname, "..", "src");
    const files = (await readdir(src, { recursive: true })).filter((f) => f.endsWith(".ts"));
    const pushes: string[] = [];
    const unclassified: string[] = [];
    for (const file of files) {
      const text = await readFile(join(src, file), "utf8");
      if (text.includes("stallFixes.push(")) pushes.push(file);
      // Every fix entry literal names its cause; classifyStall's own return value carries ownerOnly instead of an action.
      for (const m of text.matchAll(/cause: "unclassified",\s*\n\s*action: "(\w+)"/g)) unclassified.push(`${file}:${m[1]}`);
    }
    expect(pushes).toEqual([join("pipeline", "watchdog.ts")]);
    expect(unclassified).toEqual([`${join("pipeline", "watchdog.ts")}:message`]);
    const source = await readFile(join(src, "pipeline", "watchdog.ts"), "utf8");
    const compact = source.slice(source.indexOf("private async compactWorker("), source.indexOf("/** The fix log entries of one session and cause. */"));
    expect(compact).toMatch(/cause: "unclassified",\s*\n\s*action: "message"/);
  });

  it("compacts an idle worker whose screen asks, once per idle spell, and logs one fix entry", async () => {
    const w = await world();
    const activity = idleAt(w);
    w.worker(activity, ASKS);
    await w.run();
    w.at(M);
    const report = await w.run();
    expect(w.compacts).toEqual([WORKER]);
    expect(report.actions).toContain(`compact ${WORKER}`);
    const s = await w.state();
    expect(s.stallFixes).toEqual([{ ...compactFix(w, M, String(activity.since)) }]);
    // A successful compaction skips the health mark on that run.
    expect(s.watchdog[`session:${WORKER}`]?.health).toBeUndefined();
    w.at(M + 20 * MIN);
    await w.run();
    expect(w.compacts).toEqual([WORKER]);
  });

  it("compacts again once the idle spell changed, and settles the first entry as cleared", async () => {
    const w = await world();
    w.worker(idleAt(w), ASKS);
    await w.run();
    w.at(M);
    await w.run();
    const next = { state: "idle" as const, since: w.t0 + M + 5 * MIN };
    w.setActivity(WORKER, next);
    w.at(M + 70 * MIN);
    await w.run();
    expect(w.compacts).toEqual([WORKER, WORKER]);
    const fixes = (await w.state()).stallFixes;
    expect(fixes.map((f) => [f.head, f.outcome])).toEqual([
      [String(w.t0 - 5 * MIN), "cleared"],
      [String(next.since), "pending"],
    ]);
  });

  it("makes no compact call with autoFix off, and marks the health issue as today", async () => {
    const w = await world({ watchdog: { autoFix: false } });
    w.worker(idleAt(w), ASKS);
    await w.run();
    w.at(M);
    await w.run();
    expect(w.compacts).toEqual([]);
    expect((await w.state()).watchdog[`session:${WORKER}`]?.health).toEqual({ at: w.t0 + M, state: "idle" });
  });

  it("with capPerHour 1, a compaction of another spell 10 minutes earlier stops it", async () => {
    const w = await world({ watchdog: { capPerHour: 1 } });
    w.worker(idleAt(w), ASKS);
    await w.run();
    await seed(w, compactFix(w, M - 10 * MIN, "123"));
    w.at(M);
    await w.run();
    expect(w.compacts).toEqual([]);
  });

  it("with capPerHour 1, a restart of that session 10 minutes earlier stops it", async () => {
    const w = await world({ watchdog: { capPerHour: 1 } });
    w.worker(idleAt(w), ASKS);
    await w.run();
    await seed(w, restartFix(w, M - 10 * MIN, "cleared"));
    w.at(M);
    await w.run();
    expect(w.compacts).toEqual([]);
  });

  it("with capPerHour 1, a compaction of that session 10 minutes earlier stops an api-error restart", async () => {
    const w = await apiWorld({ watchdog: { capPerHour: 1 } });
    await seed(w, { ...compactFix(w, M - 10 * MIN, "123"), outcome: "cleared" });
    w.at(M);
    await w.run();
    expect(w.restarts).toEqual([]);
  });

  it("compacts a worker whose screen is GREY_SCREEN with the context-low line above the box", async () => {
    const w = await world();
    w.worker(idleAt(w), `${CONTEXT_LOW}\n${GREY_SCREEN}`);
    await w.run();
    w.at(M);
    await w.run();
    expect(w.compacts).toEqual([WORKER]);
  });

  it("compacts a worker already marked as a health issue once its idle spell changes", async () => {
    const w = await world();
    w.worker(idleAt(w), "plain output");
    await w.run();
    w.at(M);
    await w.run();
    expect((await w.state()).watchdog[`session:${WORKER}`]?.health).toBeDefined();
    w.setActivity(WORKER, { state: "idle", since: w.t0 + M + MIN });
    w.screens.set(WORKER, ASKS);
    w.at(M + 2 * MIN);
    await w.run();
    expect(w.compacts).toEqual([WORKER]);
  });

  it("marks the health issue when compact is refused, and notes why", async () => {
    const w = await world();
    w.worker(idleAt(w), ASKS);
    await w.run();
    w.fail.compact = new Error(`${WORKER} has text typed in its input box; nothing was typed`);
    w.at(M);
    const report = await w.run();
    expect(report.notes.some((n) => n.startsWith(`${WORKER}: not compacted`))).toBe(true);
    const s = await w.state();
    expect(s.stallFixes).toEqual([]);
    expect(s.watchdog[`session:${WORKER}`]?.health).toEqual({ at: w.t0 + M, state: "idle" });
  });

  it("settles a pending compaction as ended once its session is gone", async () => {
    const w = await world();
    w.worker(idleAt(w), ASKS);
    await w.run();
    w.at(M);
    await w.run();
    w.sessions.splice(0, w.sessions.length);
    w.at(M + MIN);
    await w.run();
    expect((await w.state()).stallFixes.map((f) => f.outcome)).toEqual(["ended"]);
  });

  it("does not compact a worker whose screen does not ask, and marks it as today", async () => {
    const w = await world();
    w.worker(idleAt(w), "plain output");
    await w.run();
    w.at(M);
    await w.run();
    expect(w.compacts).toEqual([]);
    expect((await w.state()).watchdog[`session:${WORKER}`]?.health).toEqual({ at: w.t0 + M, state: "idle" });
  });

  it("does not compact a manager whose screen asks", async () => {
    const w = await world();
    w.manager({ state: "idle", since: w.t0 - 5 * MIN }, ASKS);
    await w.events.append(parseTicketRef(TRACK), [{ type: "ready-low", detail: "x" }]);
    w.at(10 * MIN);
    await w.run();
    w.at(10 * MIN + M);
    await w.run();
    expect(w.compacts).toEqual([]);
  });

  it("lists would compact in a dry run, and compacts and logs nothing", async () => {
    const w = await world();
    w.worker(idleAt(w), ASKS);
    await w.run();
    w.at(M);
    const report = await w.run(true);
    expect(report.actions).toContain(`would compact ${WORKER}`);
    expect(w.compacts).toEqual([]);
    expect((await w.state()).stallFixes).toEqual([]);
  });
});

describe("stall watchdog with the role's runtime's screen reader", () => {
  /** Claude Code's reader with some answers fixed, as another runtime's reader could give them. */
  const stub = (over: Partial<ScreenReader>): ScreenReader => ({ ...CLAUDE_CODE_SCREEN, ...over });
  const withScreens = (w: World, reader: ScreenReader, runtimeName = "Other AI") => new Clerk({ ...w.deps(), screens: () => ({ reader, runtimeName, kind: "claude-code" }) });

  it("names a usage limit by the reader's answer, and the owner text by the runtime's name", async () => {
    const reader = stub({ usageLimit: () => true });
    const input: StallInput = { ...base, activity: act("stalled", { failure: { retries: 0, runAt: 1, ownerOnly: false } }), screen: "API Error: 529", reader };
    expect(classifyStall(input)).toEqual({ cause: "usage-limit", ownerOnly: true });
    expect(needsYouText("usage-limit", WORKER, 15, "Other AI")).toBe(
      `${WORKER} stopped at the Other AI usage limit, first seen 15 min ago; once it resets, open its terminal and tell it to carry on`,
    );
    const w = await world();
    w.worker(stalledOn(w.t0 - MIN, RUN_AT), "API Error: 529");
    await withScreens(w, reader).run();
    w.at(M);
    await withScreens(w, reader).run();
    expect((await w.state()).escalated[`stall:usage-limit:${WORKER}`]?.text).toContain("stopped at the Other AI usage limit");
  });

  it("sends no review-finding message when the reader sees a typed line on the recheck", async () => {
    // The classification's screen has no typed line; the recheck's empty box reads as typed to this reader.
    const reader = stub({ typedText: (screen) => (screen === EMPTY_SCREEN ? "x" : undefined) });
    const w = await reviewWorld();
    w.at(M);
    w.nextScreens.push("all done", EMPTY_SCREEN);
    const report = await withScreens(w, reader).run();
    expect(w.sent).toEqual([]);
    expect(report.notes).toContain(`${WORKER}: its screen could not be read or shows a typed line; no message sent`);
  });

  it("restarts nothing when the reader always sees a typed line", async () => {
    const reader = stub({ typedText: () => "x" });
    const w = await apiWorld();
    w.nextScreens.push("API Error: 529", EMPTY_SCREEN);
    w.at(M);
    await withScreens(w, reader).run();
    expect(w.resumeStarts).toEqual([]);
    expect(w.restarts).toEqual([]);
    expect((await w.state()).escalated[`stall:api-error:${WORKER}`]?.text).toBe(
      `${WORKER} has had a line typed in its prompt and not sent for 15 min; open its terminal and send or clear it`,
    );
  });

  it("does not compact a worker whose screen asks when the reader sees no compaction ask", async () => {
    const reader = stub({ compactAsk: () => false });
    const w = await world();
    w.worker(idleAt(w), "Context low (3% remaining) - Run /compact to compact & continue\nuntil auto-compact");
    await withScreens(w, reader).run();
    w.at(M);
    await withScreens(w, reader).run();
    expect(w.compacts).toEqual([]);
  });
});

describe("stall watchdog on Codex, which runs no hook for a failed turn", () => {
  const { withBox, EMPTY_BOX } = codex;
  const LIMIT = withBox(EMPTY_BOX, "■ You've hit your usage limit. Try again later.");
  const SIGNED_OUT = withBox(EMPTY_BOX, "■ Your access token could not be refreshed because your refresh token was revoked.");
  const onCodex = (w: World) => new Clerk({ ...w.deps(), screens: () => ({ reader: CODEX_SCREEN, runtimeName: "Codex CLI", kind: "codex" }) });
  const LIMIT_TEXT = `${WORKER} stopped at the Codex CLI usage limit, first seen 15 min ago; once it resets, open its terminal and tell it to carry on`;
  const LOGIN_TEXT = `${WORKER} was signed out of Codex CLI; run \`klyro doctor\` for the command that signs in again, then open its terminal and tell it to carry on`;

  it.each([
    ["quiet", "a limit's row", LIMIT, "usage-limit", LIMIT_TEXT],
    ["idle", "a limit's row", LIMIT, "usage-limit", LIMIT_TEXT],
    ["waiting-permission", "the banner", codex.USAGE_BANNER, "usage-limit", LIMIT_TEXT],
    ["quiet", "a lost sign-in", SIGNED_OUT, "runtime-login", LOGIN_TEXT],
  ] as const)("raises a worker that is %s with %s to the owner, and does nothing else", async (state, _what, screen, cause, text) => {
    expect(classifyStall({ ...base, activity: act(state), screen, reader: CODEX_SCREEN })).toEqual({ cause, ownerOnly: true });
    const w = await world();
    w.worker({ state, since: w.t0 - 11 * MIN }, screen);
    await onCodex(w).run();
    w.at(M);
    await onCodex(w).run();
    const s = await w.state();
    expect(s.escalated[`stall:${cause}:${WORKER}`]?.text).toBe(text);
    // Read back whole from clerk.json.
    expect(s.watchdog[`session:${WORKER}`]).toMatchObject({ cause, ownerOnly: true, raisedAt: w.t0 + M });
    expect([w.sent, w.restarts, w.compacts, s.stallFixes]).toEqual([[], [], [], []]);
  });

  it.each([
    ["idle, with the limit's words in its own text", act("idle"), withBox(EMPTY_BOX, "• The page says usage limit reached."), "unclassified", false],
    ["quiet, with neither row", act("quiet"), withBox(EMPTY_BOX, "• Building."), "unclassified", false],
    ["at an approval", act("waiting-permission"), codex.APPROVE_COMMAND, "permission-prompt", true],
    ["at an ordinary menu", act("waiting-permission"), codex.LONG_DESCRIPTIONS, "menu", false],
    ["at the folder-trust prompt", act("needs-trust"), codex.TRUST, "folder-trust", true],
  ] as const)("names a worker %s as before", (_what, activity, screen, cause, ownerOnly) => {
    expect(classifyStall({ ...base, activity, screen, reader: CODEX_SCREEN })).toEqual({ cause, ownerOnly });
  });

  it("leaves a quiet session on Claude Code unclassified, whatever its screen says", () => {
    expect(classifyStall({ ...base, activity: act("quiet"), screen: "usage limit reached" })?.cause).toBe("unclassified");
  });
});

describe("stall watchdog on a session whose role moved to another runtime", () => {
  /** The clerk's own readers, by the kind on each session's record. */
  const run = (w: World) => new Clerk({ ...w.deps(), screens: clerkScreens() }).run();
  const put = (w: World, kind: SessionRecord["kind"]) => {
    const [session] = w.sessions;
    if (session === undefined) throw new Error("no session");
    w.sessions[0] = { ...session, record: { ...session.record, ...(kind !== undefined ? { kind } : {}) } };
  };
  const KINDS = [
    ["codex", "Codex CLI", codex.USAGE_BANNER, codex.TYPED, codex.EMPTY],
    [undefined, "Claude Code", "Claude usage limit reached", TYPED_SCREEN, EMPTY_SCREEN],
  ] as const;

  it.each(KINDS)("reads a record of kind %s as %s and names that to the owner", async (kind, name, limit) => {
    const w = await world();
    w.worker(kind === "codex" ? act("waiting-permission") : stalledOn(w.t0 - MIN, RUN_AT), limit);
    put(w, kind);
    await run(w);
    w.at(M);
    await run(w);
    expect((await w.state()).escalated[`stall:usage-limit:${WORKER}`]?.text).toContain(`${WORKER} stopped at the ${name} usage limit`);
  });

  it.each(KINDS)("on a record of kind %s sends no message about a review finding over a line typed in %s", async (kind, _name, _limit, typed, empty) => {
    for (const [recheck, sent] of [[typed, 0], [empty, 1]] as const) {
      const w = await reviewWorld();
      put(w, kind);
      w.at(M);
      w.nextScreens.push(empty, recheck);
      await run(w);
      expect(w.sent).toHaveLength(sent);
    }
  });

  it.each(KINDS)("on a record of kind %s restarts nothing over a line typed in %s", async (kind, _name, _limit, typed, empty) => {
    for (const [recheck, restarts] of [[typed, 0], [empty, 1]] as const) {
      const w = await apiWorld();
      put(w, kind);
      w.nextScreens.push("API Error: 529", recheck);
      w.at(M);
      await run(w);
      expect(w.restarts).toHaveLength(restarts);
    }
  });
});

describe("stall watchdog and held-finding questions (#247)", () => {
  const FINDING: HeldFinding = {
    id: "2t2aze85fi6kj",
    threadId: "PRRT_1",
    mention: "@klyro-worker-bee",
    severity: "medium",
    path: "src/a.ts",
    line: 3,
    title: "A title",
    reason: "Out of scope: see ## Out of scope",
    contestBy: "owner",
    contestedAt: "2026-12-10T12:00:00Z",
  };
  /** Posts the clerk's held-finding question for the PR at `head`, straight to the store. */
  const ask = async (w: World, head = HEAD) => {
    const posted = await w.store.post(findingQuestion(TRACK, "o/r#2", { ref: parseChangeRef("o/r#9"), url: "https://github.com/o/r/pull/9", headSha: head }, FINDING));
    return posted.decision.posted.id;
  };

  it("sends no review-finding message and no stall event while a question for the PR's head is open", async () => {
    const w = await reviewWorld();
    await ask(w);
    w.at(M);
    await w.run();
    expect(w.sent).toEqual([]);
    expect(await stallEvents(w)).toEqual([]);
    expect((await w.state()).watchdog[`session:${WORKER}`]).toBeUndefined();
  });

  it("sends today's message when the question was acted on, or is tagged for an older head", async () => {
    const acted = await reviewWorld();
    const id = await ask(acted);
    await acted.store.answer(id, { chosen: "fix", by: "page" });
    await acted.store.acted(id, "fix");
    acted.views.signed = true;
    acted.at(M);
    await acted.run();
    expect(acted.sent).toEqual([{ name: WORKER, text: fixMessage(15) }]);
    expect(await stallEvents(acted)).toHaveLength(1);

    const old = await reviewWorld();
    await ask(old, "d".repeat(40));
    old.at(M);
    await old.run();
    expect(old.sent).toEqual([{ name: WORKER, text: fixMessage(15) }]);
    expect(await stallEvents(old)).toHaveLength(1);
  });

  it("stays quiet on an answer signed and not acted on, and not on one that is not signed", async () => {
    const signed = await reviewWorld();
    const id = await ask(signed);
    await signed.store.answer(id, { chosen: "accept", by: "page" });
    signed.views.signed = true;
    signed.at(M);
    await signed.run();
    expect(signed.sent).toEqual([]);
    expect(await stallEvents(signed)).toEqual([]);
    expect((await signed.state()).watchdog[`session:${WORKER}`]).toBeUndefined();

    const unsigned = await reviewWorld();
    const other = await ask(unsigned);
    await unsigned.store.answer(other, { chosen: "accept", by: "page" });
    unsigned.views.signed = false;
    unsigned.at(M);
    await unsigned.run();
    expect(unsigned.sent).toEqual([{ name: WORKER, text: fixMessage(15) }]);
    expect(await stallEvents(unsigned)).toHaveLength(1);
  });

  it("goes on as today, with a note, when the questions cannot be read", async () => {
    const w = await reviewWorld();
    // The watchdog lists the store last in a run: count one run's calls, then fail only the next run's last one.
    w.at(M - MIN);
    const before = w.lists.count;
    await w.run();
    w.fail.listCall = w.lists.count + (w.lists.count - before);
    await ask(w);
    w.at(M);
    const report = await w.run();
    expect(w.sent).toEqual([{ name: WORKER, text: fixMessage(15) }]);
    expect(await stallEvents(w)).toHaveLength(1);
    expect(report.notes).toContain(`${WORKER}: held-finding questions could not be read (disk gone)`); // one line, as errorReason gives it
  });
});
