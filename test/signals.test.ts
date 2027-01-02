import { mkdir, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { FreshTrack } from "../src/pipeline/blocker-events.js";
import { nextSignals, type NotMergedCode, type Signal, type SignalFacts, SignalStore, signalsFile, signalText, type UsageReadings } from "../src/pipeline/signals.js";
import type { ComputerReading } from "../src/platform/computer.js";
import { parseTicketRef } from "../src/refs.js";
import type { Ticket } from "../src/tickets/model.js";
import { DEFAULT_SWITCHES } from "../src/tracks/registry.js";
import { tempDir } from "./helpers.js";

const HOUR = 60 * 60_000;
const NOW = 1_800_000_000_000;
const TRACK = "o/r#1";

function ticket(ref: string, over: Partial<Ticket> = {}, ...blockedBy: string[]): Ticket {
  return {
    ref: parseTicketRef(ref),
    title: "A title from GitHub",
    url: "",
    closed: false,
    status: "review",
    labels: [],
    blockedBy: blockedBy.map((b) => ({ ref: parseTicketRef(b), closed: false })),
    blockersUnread: 0,
    askBeforeMerge: false,
    ...over,
  };
}

function track(ref: string, tickets: readonly Ticket[], over: { paused?: boolean; closed?: boolean } = {}): FreshTrack {
  return {
    entry: { ref: parseTicketRef(ref), switches: { ...DEFAULT_SWITCHES, paused: over.paused === true } },
    track: { ref: parseTicketRef(ref), title: "", url: "", closed: over.closed === true, labelled: true, tickets, ticketsTruncated: false, fetchedAt: "" },
  };
}

/** `count` tickets from `first` on, each waiting on `blocker`. */
const waiting = (count: number, blocker: string, first = 100, repo = "o/r") => Array.from({ length: count }, (_, i) => ticket(`${repo}#${first + i}`, {}, blocker));

const keys = (...names: string[]): Record<string, number> => Object.fromEntries(names.map((name) => [name, NOW]));
const conflicts = (count: number, pr = "o/r#10") => keys(...Array.from({ length: count }, (_, i) => `conflicts:${pr}:sha${i}`));
const reviews = (count: number, pr = "o/r#10") => keys(...Array.from({ length: count }, (_, i) => `changes-requested:${pr}:sha${i}:review${i}`));

/** The clerk's record of tickets with an open PR. */
const pulls = (of: Record<string, string>): SignalFacts["tickets"] =>
  Object.fromEntries(Object.entries(of).map(([key, pr]) => [key, { track: TRACK, status: "review", closed: false, ciPending: false, pull: { pr, head: "sha", approved: false, changesRequested: false } }]));

/** A run that read o/r#1 with o/r#2, whose open PR is o/r#10. Every track read is registered. */
function facts(over: Partial<SignalFacts> = {}): SignalFacts {
  const fresh = over.fresh ?? [track(TRACK, [ticket("o/r#2")])];
  return { now: NOW, sent: {}, tickets: pulls({ "o/r#2": "o/r#10" }), registered: fresh.map((f) => f.entry), fresh, skipped: new Set(), notMerged: new Map(), ...over };
}

const conflicted: Signal = { kind: "conflicted-often", ticket: "o/r#2", track: TRACK, pr: "o/r#10", count: 3, level: 3, since: NOW - HOUR, raisedAt: NOW - HOUR };
const blocker: Signal = { kind: "holds-up-many", ticket: "o/r#2", track: TRACK, count: 3, level: 3, since: NOW - 30 * HOUR, raisedAt: NOW - 6 * HOUR };

describe("the kinds about a pull request", () => {
  it.each([
    ["conflicted-often", conflicts, 3],
    ["many-review-rounds", reviews, 5],
  ] as const)("raises %s at its threshold and not one below, with since and raisedAt the same", (kind, sent, threshold) => {
    expect(nextSignals([], facts({ sent: sent(threshold - 1) }))).toEqual([]);
    expect(nextSignals([], facts({ sent: sent(threshold) }))).toEqual([{ kind, ticket: "o/r#2", track: TRACK, pr: "o/r#10", count: threshold, level: threshold, since: NOW, raisedAt: NOW }]);
  });

  it("never counts the conflicts of o/r#12 for o/r#1", () => {
    const tickets = pulls({ "o/r#2": "o/r#1" });
    expect(nextSignals([], facts({ tickets, sent: conflicts(9, "o/r#12") }))).toEqual([]);
    expect(nextSignals([], facts({ tickets, sent: { ...conflicts(9, "o/r#12"), ...conflicts(3, "o/r#1") } }))).toMatchObject([{ pr: "o/r#1", count: 3 }]);
  });

  it("counts each review once: one that stands over three heads, two on one head, none unknown or of threads", () => {
    const key = (rest: string) => `changes-requested:o/r#10:${rest}`;
    const four = keys(key("a:r1"), key("b:r1"), key("c:r1"), key("c:r2"), key("d:r3"), key("e:r4"), key("f:-"), key("activity:1800000000000"), key("activity:1800000000001"));
    expect(nextSignals([], facts({ sent: four }))).toEqual([]);
    expect(nextSignals([], facts({ sent: { ...four, ...keys(key("e:r5")) } }))).toMatchObject([{ kind: "many-review-rounds", count: 5 }]);
  });

  it("takes O/R#1 and o/r#1 as one signal", () => {
    const before = { ...conflicted, ticket: "O/R#2", pr: "O/R#10" };
    expect(nextSignals([before], facts({ sent: conflicts(4) }))).toEqual([{ ...conflicted, count: 4 }]);
    const upper = facts({ fresh: [track("O/R#1", [ticket("O/R#2")])], tickets: pulls({ "o/r#2": "O/R#10" }), sent: conflicts(3) });
    expect(nextSignals([conflicted], upper)).toMatchObject([{ since: NOW - HOUR, count: 3 }]);
  });

  it("removes a signal once its cause is gone", () => {
    const sent = conflicts(3);
    const gone: Array<[string, SignalFacts]> = [
      ["below the threshold", facts({ sent: conflicts(2) })],
      ["ticket closed", facts({ sent, fresh: [track(TRACK, [ticket("o/r#2", { closed: true })])] })],
      ["no open PR", facts({ sent, tickets: {} })],
      ["another PR", facts({ sent, tickets: pulls({ "o/r#2": "o/r#11" }) })],
      ["track closed", facts({ sent, fresh: [track(TRACK, [ticket("o/r#2")], { closed: true })] })],
      ["track paused", facts({ sent, fresh: [track(TRACK, [ticket("o/r#2")], { paused: true })] })],
      ["track paused and not read", facts({ sent, fresh: [], registered: [track(TRACK, [], { paused: true }).entry] })],
      ["track unregistered", facts({ sent, fresh: [], registered: [track("o/r#9", []).entry] })],
    ];
    for (const [why, run] of gone) expect(nextSignals([conflicted], run), why).toEqual([]);
    expect(nextSignals([conflicted], facts({ sent }))).toEqual([conflicted]);
  });

  it("starts a cause that comes back as a new signal", () => {
    const ended = nextSignals([conflicted], facts({ sent: conflicts(2) }));
    expect(nextSignals(ended, facts({ sent: conflicts(3) }))).toEqual([{ ...conflicted, since: NOW, raisedAt: NOW }]);
  });

  it("keeps a signal as it is when its track was not read, or its ticket was skipped or not followed", () => {
    expect(nextSignals([conflicted], facts({ fresh: [], registered: [track(TRACK, []).entry] }))).toEqual([conflicted]);
    expect(nextSignals([conflicted], facts({ tickets: {}, skipped: new Set(["o/r#2"]) }))).toEqual([conflicted]);
    // Also when what the clerk remembers would say more.
    expect(nextSignals([conflicted], facts({ sent: conflicts(9), skipped: new Set(["o/r#2"]) }))).toEqual([conflicted]);
  });
});

describe("approved-not-merged", () => {
  const MINUTE = 60_000;
  const left = (why: NotMergedCode = "blocked", pr = "o/r#10"): SignalFacts["notMerged"] => new Map([["o/r#2", { pr, why }]]);
  /** A run at `now` that left o/r#10 open. */
  const run = (now: number, over: Partial<SignalFacts> = {}) => facts({ now, notMerged: left(), ...over });
  const seen: Signal = { kind: "approved-not-merged", ticket: "o/r#2", track: TRACK, pr: "o/r#10", why: "blocked", count: 0, since: NOW };
  const raised: Signal = { ...seen, count: 3, level: 3, raisedAt: NOW + 3 * HOUR };

  it("is on record from the first run, raised at 3 hours, and worse at 9", () => {
    const first = nextSignals([], run(NOW));
    expect(first).toEqual([seen]);
    const almost = nextSignals(first, run(NOW + 3 * HOUR - MINUTE));
    expect(almost).toEqual([{ ...seen, count: 2 }]);
    const third = nextSignals(almost, run(NOW + 3 * HOUR));
    expect(third).toEqual([raised]);
    expect(nextSignals(third, run(NOW + 3 * HOUR))).toEqual(third);
    const eighth = nextSignals(third, run(NOW + 8 * HOUR));
    expect(eighth).toEqual([{ ...raised, count: 8 }]);
    expect(nextSignals(eighth, run(NOW + 9 * HOUR))).toEqual([{ ...raised, count: 9, level: 9, worseAt: NOW + 9 * HOUR }]);
  });

  it("takes this run's code, which changes nothing else", () => {
    const worse: Signal = { ...raised, count: 9, level: 9, worseAt: NOW + 9 * HOUR };
    for (const before of [seen, raised, worse]) {
      const now = NOW + before.count * HOUR;
      expect(nextSignals([before], run(now, { notMerged: left("draft") }))).toEqual([{ ...before, why: "draft" }]);
    }
  });

  it("is removed once its pull request no longer counts", () => {
    const now = NOW + 4 * HOUR;
    const gone: Array<[string, SignalFacts]> = [
      ["read and not counted", run(now, { notMerged: new Map() })],
      ["ticket closed", run(now, { fresh: [track(TRACK, [ticket("o/r#2", { closed: true })])] })],
      ["track paused", run(now, { fresh: [track(TRACK, [ticket("o/r#2")], { paused: true })] })],
      ["track paused and not read", run(now, { notMerged: new Map(), fresh: [], registered: [track(TRACK, [], { paused: true }).entry] })],
      ["track unregistered", run(now, { notMerged: new Map(), fresh: [], registered: [] })],
    ];
    for (const before of [seen, raised]) for (const [why, facts] of gone) expect(nextSignals([before], facts), why).toEqual([]);
  });

  it("starts its own time for another pull request of the ticket", () => {
    const now = NOW + 4 * HOUR;
    expect(nextSignals([raised], run(now, { tickets: pulls({ "o/r#2": "o/r#11" }), notMerged: left("blocked", "o/r#11") }))).toEqual([{ ...seen, pr: "o/r#11", since: now }]);
  });

  it("stays as it is when its ticket was skipped or its track was not read", () => {
    for (const before of [seen, raised]) {
      expect(nextSignals([before], run(NOW + 9 * HOUR, { skipped: new Set(["o/r#2"]) }))).toEqual([before]);
      expect(nextSignals([before], run(NOW + 9 * HOUR, { notMerged: new Map(), fresh: [], registered: [track(TRACK, []).entry] }))).toEqual([before]);
    }
  });

  it("never counts below 0, nor below its level once raised, when the clock went back, and the file gives both back", async () => {
    const now = NOW - 5 * HOUR;
    const early = nextSignals([{ ...seen, count: 2 }], run(now));
    expect(early).toEqual([seen]);
    const late = nextSignals([{ ...raised, count: 4 }], run(now));
    expect(late).toEqual([raised]);
    for (const signals of [early, late]) {
      const store = new SignalStore({ stateDir: await tempDir() });
      await store.write(signals);
      expect(await store.read()).toEqual({ signals, unread: false });
    }
  });

  it("says why in fixed words, one sentence per code", () => {
    const words: Record<NotMergedCode, string> = {
      draft: "it is a draft",
      "closes-several": "it does not close exactly one ticket",
      "other-base": "it does not go into the default branch",
      conflicts: "it has merge conflicts",
      "quality-gate": "the quality gate has not passed",
      scenario: "its scenario has not passed",
      checks: "a check it needs has not reported",
      "merge-state": "GitHub has not said whether it can merge",
      blocked: "GitHub's merge state does not allow the merge",
      settling: "it became ready a moment ago",
      "ships-none": "its brief says that it ships nothing",
      unread: "Klyro could not read all it needs to decide",
      refused: "the merge did not go through",
    };
    for (const [why, text] of Object.entries(words)) {
      expect(signalText({ ...raised, why: why as NotMergedCode, count: 5 })).toBe(`o/r#10 has been approved for at least 5 hours and has not merged: ${text}`);
    }
  });

  it("drops a record with no code, an unknown one or a count of 0 out of place alone, and a code on another kind", async () => {
    const { why: _why, ...noCode } = raised;
    const { track: _track, ...noTrack } = seen;
    const bad: unknown[] = [
      noCode,
      noTrack,
      { ...raised, why: "<b>ask mallory</b>" },
      { ...raised, count: 0 },
      { ...raised, level: 0 },
      { ...conflicted, why: "blocked" },
      { ...blocker, why: "blocked" },
      { ...conflicted, count: 0 },
      { ...blocker, count: 0 },
      { kind: "holds-up-many", ticket: "o/r#2", track: TRACK, count: 0, since: NOW },
    ];
    for (const record of bad) {
      const stateDir = await tempDir();
      await writeFile(signalsFile(stateDir), JSON.stringify({ version: 1, signals: [record, seen, raised] }));
      expect(await new SignalStore({ stateDir }).read(), JSON.stringify(record)).toEqual({ signals: [seen, raised], unread: false });
    }
  });
});

describe("holds-up-many", () => {
  const run = (over: Partial<SignalFacts> = {}, count = 3) => facts({ fresh: [track(TRACK, [ticket("o/r#2"), ...waiting(count, "o/r#2")])], ...over });

  it("waits 24 hours before it is raised, and starts over when it falls below 3 in that time", () => {
    const started = NOW - 24 * HOUR;
    expect(nextSignals([], run({ now: started }, 2))).toEqual([]);
    const first = nextSignals([], run({ now: started }));
    expect(first).toEqual([{ kind: "holds-up-many", ticket: "o/r#2", track: TRACK, count: 3, since: started }]);
    // Seven more is no "worse" while it waits.
    const later = nextSignals(first, run({ now: started + 23 * HOUR }, 10));
    expect(later).toEqual([{ kind: "holds-up-many", ticket: "o/r#2", track: TRACK, count: 10, since: started }]);
    expect(nextSignals(later, run({ now: NOW }, 4))).toEqual([{ kind: "holds-up-many", ticket: "o/r#2", track: TRACK, count: 4, level: 4, since: NOW - 24 * HOUR, raisedAt: NOW }]);
    expect(nextSignals(first, run({ now: started + HOUR }, 2))).toEqual([]);
  });

  it("adds up tickets on two tracks and in a chain, but none on a paused track", () => {
    const chain = [ticket("o/r#2"), ticket("o/r#3", {}, "o/r#2"), ticket("o/r#4", {}, "o/r#3")];
    const other = (paused: boolean) => track("o/s#1", waiting(1, "o/r#2", 100, "o/s"), { paused });
    expect(nextSignals([], run({ fresh: [track(TRACK, chain), other(false)] }))).toMatchObject([{ ticket: "o/r#2", count: 3 }]);
    expect(nextSignals([], run({ fresh: [track(TRACK, chain), other(true)] }))).toEqual([]);
  });

  it("stands for a blocker on a paused track, and without a track for one on none", () => {
    const paused = [track(TRACK, [ticket("o/r#2")], { paused: true }), track("o/s#1", waiting(3, "o/r#2", 100, "o/s"))];
    const pending = { kind: "holds-up-many", ticket: "o/r#2", track: TRACK, count: 3, since: NOW - 24 * HOUR } as const;
    const raised = nextSignals([pending], run({ fresh: paused }));
    expect(raised).toEqual([{ ...pending, level: 3, raisedAt: NOW }]);
    expect(nextSignals(raised, run({ fresh: paused, now: NOW + HOUR }))).toEqual(raised);
    const { track: _, ...untracked } = blocker;
    expect(nextSignals([blocker], run({ fresh: [track("o/s#1", waiting(3, "o/r#2", 100, "o/s"))] }))).toEqual([untracked]);
    // And it gets the track its ticket is put on.
    expect(nextSignals([untracked], run())).toEqual([blocker]);
  });

  it("is removed below 3, and when its ticket closed on a run that did not read another track", () => {
    expect(nextSignals([blocker], run({}, 2))).toEqual([]);
    const fresh = [track(TRACK, [ticket("o/r#2", { closed: true })])];
    expect(nextSignals([blocker], run({ fresh, registered: [track(TRACK, []).entry, track("o/s#1", []).entry] }))).toEqual([]);
    // The link may still say open when the ticket's own track says closed.
    expect(nextSignals([blocker], run({ fresh: [track(TRACK, [ticket("o/r#2", { closed: true }), ...waiting(3, "o/r#2")])] }))).toEqual([]);
  });

  it("stays as it is while any registered track was not read, and none is raised", () => {
    const registered = [track(TRACK, []).entry, track("o/s#1", []).entry];
    expect(nextSignals([blocker], run({ registered }, 9))).toEqual([blocker]);
    expect(nextSignals([blocker], run({ registered }, 0))).toEqual([blocker]);
    expect(nextSignals([], run({ registered }, 9))).toEqual([]);
  });
});

describe("the kinds about the computer", () => {
  const MINUTE = 60_000;
  /** What a run reads for each kind when its cause stands, and when it is gone. */
  const KINDS = [
    ["low-memory", 1, 3, { memoryShort: true, memoryProcess: "node" }, { memoryShort: false }, "node"],
    ["low-disk", 1, 6, { diskShort: true }, { diskShort: false }, undefined],
    ["overloaded", 3, 6, { overloaded: true, cpuProcess: "node" }, { overloaded: false }, "node"],
  ] as const;
  const run = (computer: ComputerReading | undefined, now = NOW, over: Partial<SignalFacts> = {}) => facts({ now, computer, ...over });
  const record = (kind: Signal["kind"], process: string | undefined, over: Partial<Signal> = {}): Signal => ({ kind, ...(process !== undefined ? { process } : {}), count: 0, since: NOW, ...over });
  const readBack = async (signals: readonly unknown[]) => {
    const stateDir = await tempDir();
    await writeFile(signalsFile(stateDir), JSON.stringify({ version: 1, signals }));
    return new SignalStore({ stateDir }).read();
  };

  it.each(KINDS)("has %s on record at 0 from the first run, raised at %i hours, worse %i further, and gone with its cause", async (kind, after, step, stands, gone, process) => {
    const first = nextSignals([], run(stands));
    expect(first).toEqual([record(kind, process)]);
    expect(await readBack(first)).toEqual({ signals: first, unread: false });

    const raisedAt = NOW + after * HOUR;
    const almost = nextSignals(first, run(stands, raisedAt - MINUTE));
    expect(almost).toEqual([record(kind, process, { count: after - 1 })]);
    const raised = nextSignals(almost, run(stands, raisedAt));
    expect(raised).toEqual([record(kind, process, { count: after, level: after, raisedAt })]);
    expect(await readBack(raised)).toEqual({ signals: raised, unread: false });

    const worseAt = raisedAt + step * HOUR;
    const later = nextSignals(raised, run(stands, worseAt - MINUTE));
    expect(later).toEqual([record(kind, process, { count: after + step - 1, level: after, raisedAt })]);
    const worse = nextSignals(later, run(stands, worseAt));
    expect(worse).toEqual([record(kind, process, { count: after + step, level: after + step, raisedAt, worseAt })]);

    for (const before of [first, raised, worse]) expect(nextSignals(before, run(gone, worseAt))).toEqual([]);
    // A cause that comes back starts over.
    expect(nextSignals([], run(stands, worseAt))).toEqual([record(kind, process, { since: worseAt })]);
  });

  it.each(KINDS)("never counts %s below 0, nor below its level once raised, when the clock went back", (kind, after, _step, stands, _gone, process) => {
    const early = NOW - 5 * HOUR;
    expect(nextSignals([record(kind, process)], run(stands, early))).toEqual([record(kind, process)]);
    const raised = record(kind, process, { count: after + 1, level: after, raisedAt: NOW });
    expect(nextSignals([raised], run(stands, early))).toEqual([{ ...raised, count: after }]);
  });

  it("leaves a record whose cause was not read as it is, while another kind changes in the same pass", () => {
    const all = nextSignals([], run({ memoryShort: true, memoryProcess: "node", diskShort: true, overloaded: true }));
    const [memory, disk, load] = all;
    const later = NOW + 9 * HOUR;
    expect(nextSignals(all, run({ memoryShort: undefined, diskShort: false, overloaded: undefined }, later))).toEqual([memory, load]);
    expect(nextSignals(all, run({ memoryShort: false, diskShort: undefined, overloaded: true }, later))).toEqual([disk, { ...load, count: 9, level: 9, raisedAt: later }]);
    expect(nextSignals(all, run(undefined, later))).toEqual(all);
    expect(nextSignals([], run({}, later))).toEqual([]);
  });

  it("takes this run's process, which changes nothing else, and drops it when there is none", () => {
    for (const over of [{}, { count: 4, level: 4, raisedAt: NOW + HOUR, worseAt: NOW + 4 * HOUR }]) {
      const before = record("low-memory", "node", over);
      const now = NOW + before.count * HOUR;
      expect(nextSignals([before], run({ memoryShort: true, memoryProcess: "Xcode" }, now))).toEqual([{ ...before, process: "Xcode" }]);
      const { process: _process, ...unnamed } = before;
      const [without] = nextSignals([before], run({ memoryShort: true }, now));
      expect(without).toEqual(unnamed);
      expect(without).not.toHaveProperty("process");
    }
  });

  it("stays whatever the tracks are: all paused, none registered, or one not read", () => {
    const before = [record("low-memory", "node"), record("low-disk", undefined), record("overloaded", "node")];
    const tracks: Array<[string, Partial<SignalFacts>]> = [
      ["paused", { fresh: [track(TRACK, [ticket("o/r#2")], { paused: true })] }],
      ["none registered", { fresh: [], registered: [] }],
      ["not read", { fresh: [], registered: [track(TRACK, []).entry] }],
    ];
    for (const [why, over] of tracks) {
      expect(nextSignals(before, run(undefined, NOW, over)), why).toEqual(before);
      expect(nextSignals(before, run({ memoryShort: true, memoryProcess: "node", diskShort: true, overloaded: true, cpuProcess: "node" }, NOW, over)), why).toEqual(before);
    }
  });

  it("drops a record with a field of another kind, or a name it does not keep, alone", async () => {
    const good = [record("low-memory", "node"), record("low-disk", undefined), record("overloaded", "Google Chrome", { count: 3, level: 3, raisedAt: NOW })];
    const { ticket: _ticket, ...noTicket } = conflicted;
    const { ticket: _blocker, ...noBlocker } = blocker;
    const bad: unknown[] = [
      ...good.flatMap((s) => [{ ...s, ticket: "o/r#2" }, { ...s, track: TRACK }, { ...s, pr: "o/r#10" }, { ...s, why: "blocked" }]),
      ...good.map((s) => ({ ...s, count: 0, level: 1, raisedAt: NOW })),
      noTicket,
      noBlocker,
      { ...conflicted, process: "node" },
      { ...blocker, process: "node" },
      record("low-disk", "node"),
      ...["", "a".repeat(41), "<b>node</b>", "/bin/node", "a:b", "nöde", " node", "no\nde", "node\n", "node\r"].map((name) => record("low-memory", name)),
    ];
    for (const one of bad) expect(await readBack([one, ...good]), JSON.stringify(one)).toEqual({ signals: good, unread: false });
  });

  it("says each in one sentence, with the process where there is one", () => {
    const text = (kind: Signal["kind"], count: number, process?: string) => signalText(record(kind, process, { count }));
    expect(text("low-memory", 1, "node")).toBe("This computer has been short of memory for at least 1 hour; node uses the most");
    expect(text("low-memory", 4, "node")).toBe("This computer has been short of memory for at least 4 hours; node uses the most");
    expect(text("low-memory", 1)).toBe("This computer has been short of memory for at least 1 hour");
    expect(text("low-memory", 4)).toBe("This computer has been short of memory for at least 4 hours");
    expect(text("low-disk", 1)).toBe("This computer has had less than 10 GB of free disk space for at least 1 hour");
    expect(text("low-disk", 7)).toBe("This computer has had less than 10 GB of free disk space for at least 7 hours");
    expect(text("overloaded", 1, "Google Chrome")).toBe("This computer has been overloaded for at least 1 hour; Google Chrome uses the most CPU time");
    expect(text("overloaded", 3, "Google Chrome")).toBe("This computer has been overloaded for at least 3 hours; Google Chrome uses the most CPU time");
    expect(text("overloaded", 1)).toBe("This computer has been overloaded for at least 1 hour");
    expect(text("overloaded", 3)).toBe("This computer has been overloaded for at least 3 hours");
  });
});

describe("usage-running-out", () => {
  const NONE: UsageReadings = { "claude-code": undefined, codex: undefined };
  /** Claude Code's usage, with the reset `left` hours after NOW. */
  const claude = (usedPercent: number, left: number): UsageReadings => ({ ...NONE, "claude-code": { usedPercent, resetsAt: NOW + left * HOUR, at: NOW } });
  const run = (usage: UsageReadings | undefined, now = NOW, over: Partial<SignalFacts> = {}) => facts({ now, usage, ...over });
  const record = (over: Partial<Signal> = {}): Signal => ({ kind: "usage-running-out", runtime: "claude-code", used: 50, count: 100, level: 100, since: NOW, raisedAt: NOW, ...over });
  const readBack = async (signals: readonly unknown[]) => {
    const stateDir = await tempDir();
    await writeFile(signalsFile(stateDir), JSON.stringify({ version: 1, signals }));
    return new SignalStore({ stateDir }).read();
  };

  it.each([
    [50, 84, 100],
    [49, 84, 98],
    [28, 158, 98],
    [29, 158, 101],
  ])("makes of %i%% used with %i hours left %i", (used, left, count) => {
    expect(nextSignals([], run(claude(used, left)))).toEqual(count < 100 ? [] : [record({ used, count, level: count })]);
    // A raised one shows the number below 100 too.
    expect(nextSignals([record()], run(claude(used, left)))).toMatchObject([{ used, count }]);
  });

  it("is kept at 90, gone at 89, worse at 150 and at 200, and no worse at 149", () => {
    const raised = nextSignals([], run(claude(50, 84)));
    expect(raised).toEqual([record()]);
    const later = NOW + HOUR;
    // The reset as seen from `later`.
    const at = (used: number, left: number) => run(claude(used, left + 1), later);
    expect(nextSignals(raised, at(45, 84))).toEqual([record({ used: 45, count: 90 })]);
    expect(nextSignals(raised, at(44.9, 84))).toEqual([]);
    const almost = nextSignals(raised, at(74.5, 84));
    expect(almost).toEqual([record({ used: 74, count: 149 })]);
    const worse = nextSignals(almost, at(75, 84));
    expect(worse).toEqual([record({ used: 75, count: 150, level: 150, worseAt: later })]);
    expect(nextSignals(worse, at(99.5, 84))).toEqual([record({ used: 99, count: 199, level: 150, worseAt: later })]);
    expect(nextSignals(worse, run(claude(100, 84 + 2), NOW + 2 * HOUR))).toEqual([record({ used: 100, count: 200, level: 200, worseAt: NOW + 2 * HOUR })]);
  });

  it("falls with time while the reading stays the same, and ends below 90", () => {
    const reading = claude(50, 84);
    const raised = nextSignals([], run(reading));
    const again = nextSignals(raised, run(reading, NOW + 2 * HOUR));
    expect(again).toEqual([record({ count: 97 })]);
    expect(nextSignals([], run(reading, NOW + 2 * HOUR))).toEqual([]);
    const last = nextSignals(again, run(reading, NOW + 9 * HOUR));
    expect(last).toEqual([record({ count: 90 })]);
    expect(nextSignals(last, run(reading, NOW + 10 * HOUR))).toEqual([]);
  });

  it("is raised when all is used just before the reset, kept by a failed reading, gone without one, and new in the next week", () => {
    const raised = nextSignals([], run(claude(100, 1)));
    expect(raised).toEqual([record({ used: 100 })]);
    expect(nextSignals(raised, run({ ...NONE, "claude-code": "unread" }, NOW + 2 * HOUR))).toEqual(raised);
    expect(nextSignals(raised, run(undefined, NOW + 2 * HOUR))).toEqual(raised);
    expect(nextSignals([], run({ "claude-code": "unread", codex: "unread" }))).toEqual([]);
    const gone = nextSignals(raised, run(NONE, NOW + 2 * HOUR));
    expect(gone).toEqual([]);
    const next = NOW + 50 * HOUR;
    expect(nextSignals(gone, run(claude(60, 169), next))).toEqual([record({ used: 60, count: 205, level: 205, since: next, raisedAt: next })]);
  });

  it("takes a percentage above 100 as 100, and is never below 100 once all is used", async () => {
    const huge = nextSignals([], run(claude(1e308, 84)));
    expect(huge).toEqual(nextSignals([], run(claude(100, 84))));
    expect(huge).toEqual([record({ used: 100, count: 200, level: 200 })]);
    expect(await readBack(huge)).toEqual({ signals: huge, unread: false });
    // A reset that has passed makes no more than a week of it.
    expect(nextSignals([], run(claude(100, -50)))).toEqual([record({ used: 100 })]);
  });

  it("keeps one signal for each runtime kind, where the end of one leaves the other", () => {
    const codex = { usedPercent: 80, resetsAt: NOW + 84 * HOUR, at: NOW };
    const both = nextSignals([], run({ ...claude(50, 84), codex }));
    const [first, second] = [record(), record({ runtime: "codex", used: 80, count: 160, level: 160 })];
    expect(both).toEqual([first, second]);
    expect(nextSignals(both, run({ ...NONE, codex }))).toEqual([second]);
    expect(nextSignals(both, run(claude(50, 84)))).toEqual([first]);
    expect(nextSignals(both, run({ ...claude(60, 84), codex: "unread" }))).toEqual([record({ used: 60, count: 120 }), second]);
  });

  it("stays when every track is paused and when none is registered", () => {
    const before = [record(), record({ runtime: "codex" })];
    const reading = { usedPercent: 50, resetsAt: NOW + 84 * HOUR, at: NOW };
    const tracks: Array<Partial<SignalFacts>> = [{ fresh: [track(TRACK, [ticket("o/r#2")], { paused: true })] }, { fresh: [], registered: [] }];
    for (const over of tracks) {
      expect(nextSignals(before, run({ "claude-code": reading, codex: reading }, NOW, over))).toEqual(before);
      expect(nextSignals(before, run(undefined, NOW, over))).toEqual(before);
    }
  });

  it("drops a record whose fields do not fit alone, and reads a good one back", async () => {
    const good = [record(), record({ runtime: "codex", used: 0, count: 90, worseAt: NOW })];
    const { runtime: _runtime, ...noRuntime } = record();
    const { used: _used, ...noUsed } = record();
    const { raisedAt: _raisedAt, ...notRaised } = record();
    const { raisedAt: _at, level: _level, ...waits } = record();
    const computer: Signal = { kind: "low-disk", count: 0, since: NOW };
    const bad: unknown[] = [
      ...[{ ticket: "o/r#2" }, { track: TRACK }, { pr: "o/r#10" }, { process: "node" }, { why: "blocked" }].map((field) => ({ ...record(), ...field })),
      ...[-1, 101, 50.5, "50"].map((used) => ({ ...record(), used })),
      ...["local-pi", "opencode", "other"].map((runtime) => ({ ...record(), runtime })),
      noRuntime,
      noUsed,
      notRaised,
      waits,
      ...[conflicted, blocker, computer].flatMap((s) => [{ ...s, runtime: "codex" }, { ...s, used: 50 }]),
    ];
    for (const one of bad) expect(await readBack([one, ...good]), JSON.stringify(one)).toEqual({ signals: good, unread: false });
  });

  it("says in one sentence what is used and whether it lasts", () => {
    const text = (used: number, count: number, over: Partial<Signal> = {}) => signalText(record({ used, count, ...over }));
    expect(text(50, 100)).toBe("Claude Code has used 50% of its weekly usage; at this pace it runs out before the reset");
    expect(text(50, 99)).toBe("Claude Code has used 50% of its weekly usage; at this pace it only just lasts until the reset");
    expect(text(50, 90)).toBe("Claude Code has used 50% of its weekly usage; at this pace it only just lasts until the reset");
    expect(text(100, 100)).toBe("Claude Code has used up its weekly usage");
    expect(text(60, 120, { runtime: "codex" })).toBe("Codex CLI has used 60% of its weekly usage; at this pace it runs out before the reset");
  });
});

describe("a signal over time", () => {
  it.each([
    ["conflicted-often", 2, (count: number, now: number) => facts({ now, sent: conflicts(count) }), conflicted],
    ["many-review-rounds", 3, (count: number, now: number) => facts({ now, sent: reviews(count) }), { ...conflicted, kind: "many-review-rounds", count: 5, level: 5 }],
    ["holds-up-many", 3, (count: number, now: number) => facts({ now, fresh: [track(TRACK, [ticket("o/r#2"), ...waiting(count, "o/r#2")])] }), blocker],
  ] as const)("of %s changes only its count until it grew by the step, and then says when it got worse", (_kind, step, run, before) => {
    const { level } = before as Signal & { level: number };
    expect(nextSignals(nextSignals([before], run(level, NOW)), run(level, NOW + HOUR))).toEqual([before]);
    const almost = nextSignals([before], run(level + step - 1, NOW));
    expect(almost).toEqual([{ ...before, count: level + step - 1 }]);
    const worse = nextSignals(almost, run(level + step, NOW + HOUR));
    expect(worse).toEqual([{ ...before, count: level + step, level: level + step, worseAt: NOW + HOUR }]);
    expect(nextSignals(worse, run(level + step, NOW + 2 * HOUR))).toEqual(worse);
    // A fall and a rise back is nothing new.
    expect(nextSignals(nextSignals(worse, run(level, NOW + 2 * HOUR)), run(level + step, NOW + 3 * HOUR))).toEqual(worse);
  });
});

describe("signals.json", () => {
  const store = async (text?: string) => {
    const stateDir = await tempDir();
    if (text !== undefined) await writeFile(signalsFile(stateDir), text);
    return { store: new SignalStore({ stateDir }), stateDir };
  };

  it("gives back what was written, and holds no title", async () => {
    const { store: signals } = await store();
    const made = nextSignals([blocker], facts({ sent: conflicts(3), fresh: [track(TRACK, [ticket("o/r#2"), ...waiting(3, "o/r#2")])] }));
    await signals.write(made);
    expect(await signals.read()).toEqual({ signals: made, unread: false });
    expect(JSON.stringify(made)).not.toContain("title");
  });

  it("reads as no signals when it is missing, no JSON, of another version or a folder, and says which of them is not missing", async () => {
    expect(await (await store()).store.read()).toEqual({ signals: [], unread: false });
    for (const text of ["not json", "[]", JSON.stringify({ version: 2, signals: [conflicted] }), JSON.stringify({ version: 1, signals: {} })]) {
      expect(await (await store(text)).store.read(), text).toEqual({ signals: [], unread: true });
    }
    const folder = await store();
    await mkdir(signalsFile(folder.stateDir));
    expect(await folder.store.read()).toEqual({ signals: [], unread: true });
  });

  it("drops a bad record alone", async () => {
    const { level: _level, ...noLevel } = conflicted;
    const { pr: _pr, ...noPull } = conflicted;
    const bad: unknown[] = [
      { ...conflicted, ticket: "javascript:alert(1)" },
      { ...conflicted, ticket: "https://github.com/o/r/issues/2" },
      { ...conflicted, track: "<b>" },
      { ...conflicted, pr: "https://evil.example/o/r/pull/1" },
      { ...conflicted, kind: "other" },
      { ...conflicted, count: "3" },
      { ...conflicted, since: 1e20 },
      { ...conflicted, title: "x" },
      { ...blocker, pr: "o/r#10" },
      noLevel,
      noPull,
      null,
    ];
    for (const record of bad) {
      const { store: signals } = await store(JSON.stringify({ version: 1, signals: [record, conflicted] }));
      expect(await signals.read(), JSON.stringify(record)).toEqual({ signals: [conflicted], unread: false });
    }
  });
});

it("says each signal in one sentence", () => {
  expect(signalText({ ...conflicted, count: 5 })).toBe("o/r#10 had merge conflicts on 5 different commits");
  expect(signalText({ ...blocker, count: 4 })).toBe("4 open tickets wait on o/r#2");
  expect(signalText({ ...conflicted, kind: "many-review-rounds", count: 6 })).toBe("Reviewers asked for changes 6 times on o/r#10");
});
