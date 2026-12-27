import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { GitHubClient } from "../src/github/client.js";
import { type CachedPull, LINKED_CACHE_MS, putLinked } from "../src/github/linked-cache.js";
import { parseChangeRef, parseTicketRef } from "../src/refs.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import {
  CHECKS_GRACE_MS,
  MAX_READ_FAILURES,
  type ReviewSnapshot,
  type SeenReview,
  WAIT_POLL_MS,
  WAIT_SLOW_AFTER_MS,
  WAIT_SLOW_POLL_MS,
  WAIT_TIMEOUT_MS,
  TOLD_LIMIT,
  addTold,
  readTold,
  toldFile,
  waitBudget,
  waitForReview,
  waitOutcomeText,
  workerOpenPull,
} from "../src/sessions/wait-review.js";
import { buildProgram } from "../src/cli.js";
import { readReviewSnapshot } from "../src/github/pulls.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import type { CodeHost } from "../src/codehost/codehost.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { appendBudget, BUDGET_DIR, GUARD_LOG } from "../src/github/budget.js";

const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const PR = parseChangeRef("o/r#7");

function snap(over: Partial<ReviewSnapshot> = {}): ReviewSnapshot {
  return { state: "open", headSha: HEAD, decision: "changes_requested", checks: "success", reviews: [], reviewerComments: [], ...over };
}

function review(id: string, over: Partial<SeenReview> = {}): SeenReview {
  return { id, state: "COMMENTED", author: "bee[bot]", commit: HEAD, ...over };
}

/** Each read returns the next snapshot; the last one repeats. */
function reads(...snapshots: ReviewSnapshot[]) {
  let i = 0;
  const calls = { count: 0 };
  const read = async () => {
    calls.count++;
    const s = snapshots[Math.min(i, snapshots.length - 1)];
    i++;
    if (s === undefined) throw new Error("no snapshot");
    return s;
  };
  return { read, calls };
}

describe("waitForReview", () => {
  it("ends once a new review on the head shows in two reads in a row", async () => {
    const old = review("r0");
    const landed = snap({ reviews: [old, review("r1")] });
    const { read, calls } = reads(snap({ reviews: [old] }), snap({ reviews: [old] }), landed, landed);
    const clock = new FakeClock();
    const outcome = await waitForReview({ read, clock });
    expect(outcome.kind).toBe("reviewed");
    expect(outcome.kind === "reviewed" ? outcome.fresh.map((r) => r.id) : []).toEqual(["r1"]);
    expect(calls.count).toBe(4);
    expect(clock.sleeps).toEqual([WAIT_POLL_MS, WAIT_POLL_MS, WAIT_POLL_MS]);
  });

  it("waits for a reviewer's second review posted between reads before it ends", async () => {
    const one = snap({ reviews: [review("r1")] });
    const two = snap({ reviews: [review("r1"), review("r2")] });
    const outcome = await waitForReview({ read: reads(snap(), one, two, two).read, clock: new FakeClock() });
    expect(outcome.kind === "reviewed" ? outcome.fresh.map((r) => r.id) : []).toEqual(["r1", "r2"]);
  });

  it("never counts a review that was there before, or one on an older head", async () => {
    const before = review("r0");
    const stale = review("r1", { commit: NEXT });
    const clock = new FakeClock();
    const outcome = await waitForReview({ read: reads(snap({ reviews: [before] }), snap({ reviews: [before, stale] })).read, clock, timeoutMs: 5 * WAIT_POLL_MS });
    expect(outcome.kind).toBe("timeout");
  });

  it("counts a changes-requested review already on the head that no earlier wait printed, after one more read", async () => {
    const comment = review("r0");
    const asked = review("r1", { state: "CHANGES_REQUESTED" });
    const standing = snap({ reviews: [comment, asked] });
    const { read, calls } = reads(standing);
    const clock = new FakeClock();
    const outcome = await waitForReview({ read, clock });
    expect(outcome.kind).toBe("reviewed");
    expect(outcome.kind === "reviewed" ? outcome.fresh.map((r) => r.id) : []).toEqual(["r1"]);
    expect(calls.count).toBe(2);
    expect(clock.sleeps).toEqual([WAIT_POLL_MS]);
  });

  it("waits on as before when an earlier wait printed the standing review, or it is on an older head", async () => {
    const asked = review("r1", { state: "CHANGES_REQUESTED" });
    const told = await waitForReview({ read: reads(snap({ reviews: [asked] })).read, clock: new FakeClock(), timeoutMs: 3 * WAIT_POLL_MS, told: new Set(["r1"]) });
    expect(told.kind).toBe("timeout");
    const older = await waitForReview({ read: reads(snap({ reviews: [review("r2", { state: "CHANGES_REQUESTED", commit: NEXT })] })).read, clock: new FakeClock(), timeoutMs: 3 * WAIT_POLL_MS });
    expect(older.kind).toBe("timeout");
  });

  it("still waits for the head's checks after a standing review", async () => {
    const asked = review("r1", { state: "CHANGES_REQUESTED" });
    const clock = new FakeClock();
    const outcome = await waitForReview({ read: reads(snap({ reviews: [asked], checks: "pending" }), snap({ reviews: [asked], checks: "pending" }), snap({ reviews: [asked] })).read, clock });
    expect(outcome.kind).toBe("reviewed");
    expect(clock.sleeps).toEqual([WAIT_POLL_MS, WAIT_POLL_MS]);
  });

  it("counts a review on a head pushed while it waits", async () => {
    const landed = snap({ headSha: NEXT, reviews: [review("r0"), review("r1", { commit: NEXT })] });
    const outcome = await waitForReview({ read: reads(snap({ reviews: [review("r0")] }), snap({ headSha: NEXT, reviews: [review("r0")] }), landed, landed).read, clock: new FakeClock() });
    expect(outcome.kind).toBe("reviewed");
    expect(outcome.snapshot.headSha).toBe(NEXT);
  });

  it("waits for the head's checks after a review, up to a grace period", async () => {
    const landed = snap({ checks: "pending", reviews: [review("r1")] });
    const done = snap({ checks: "failure", reviews: [review("r1")] });
    const outcome = await waitForReview({ read: reads(snap(), landed, landed, landed, done).read, clock: new FakeClock() });
    expect(outcome.kind).toBe("reviewed");
    expect(outcome.snapshot.checks).toBe("failure");

    const clock = new FakeClock();
    const stuck = await waitForReview({ read: reads(snap(), landed).read, clock });
    expect(stuck.kind).toBe("reviewed");
    expect(stuck.snapshot.checks).toBe("pending");
    expect(clock.sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(CHECKS_GRACE_MS + 3 * WAIT_SLOW_POLL_MS);
  });

  it("ends at once on a PR already approved on its head, or merged", async () => {
    const approved = snap({ decision: "approved", reviews: [review("r1", { state: "APPROVED" })] });
    const clock = new FakeClock();
    expect((await waitForReview({ read: reads(approved).read, clock })).kind).toBe("approved");
    expect((await waitForReview({ read: reads(snap({ state: "merged" })).read, clock })).kind).toBe("merged");
    expect(clock.sleeps).toEqual([]);
  });

  it("stops when the PR closes while it waits", async () => {
    const outcome = await waitForReview({ read: reads(snap(), snap({ state: "closed" })).read, clock: new FakeClock() });
    expect(outcome.kind).toBe("closed");
  });

  it("rides out a failed read and gives up only after several in a row", async () => {
    const landed = snap({ reviews: [review("r1")] });
    let n = 0;
    const flaky = async () => {
      n++;
      if (n === 2 || n === 3) throw new Error("HTTP 502");
      return n === 1 ? snap() : landed;
    };
    expect((await waitForReview({ read: flaky, clock: new FakeClock() })).kind).toBe("reviewed");

    let calls = 0;
    const down = async () => {
      if (calls++ === 0) return snap();
      throw new Error("HTTP 502");
    };
    await expect(waitForReview({ read: down, clock: new FakeClock() })).rejects.toThrow("HTTP 502");
    expect(calls).toBe(1 + MAX_READ_FAILURES);
  });

  it("gives up at its timeout with one read per poll", async () => {
    const { read, calls } = reads(snap());
    const clock = new FakeClock();
    const outcome = await waitForReview({ read, clock });
    expect(outcome.kind).toBe("timeout");
    expect(calls.count).toBe(21);
  });

  it("reads every minute for its first 10 minutes, then every 2 minutes", async () => {
    expect(WAIT_POLL_MS).toBe(60_000);
    expect(WAIT_SLOW_POLL_MS).toBe(120_000);
    expect(WAIT_SLOW_AFTER_MS).toBe(10 * 60_000);
    const { read, calls } = reads(snap());
    const clock = new FakeClock();
    expect((await waitForReview({ read, clock })).kind).toBe("timeout");
    expect(clock.sleeps).toEqual([...Array<number>(10).fill(WAIT_POLL_MS), ...Array<number>(10).fill(WAIT_SLOW_POLL_MS)]);
    expect(calls.count).toBe(1 + 10 + 10);
    expect(WAIT_TIMEOUT_MS).toBe(30 * 60_000);
  });

  it("ends at its timeout when the timeout is not a whole number of slow polls", async () => {
    const { read, calls } = reads(snap());
    const clock = new FakeClock();
    expect((await waitForReview({ read, clock, timeoutMs: 15 * 60_000 })).kind).toBe("timeout");
    expect(clock.sleeps).toEqual([...Array<number>(10).fill(WAIT_POLL_MS), WAIT_SLOW_POLL_MS, WAIT_SLOW_POLL_MS, 60_000]);
    expect(clock.sleeps.reduce((a, b) => a + b, 0)).toBe(15 * 60_000);
    expect(calls.count).toBe(1 + 13);
  });
});

describe("waitForReview with an approval on the head", () => {
  const approval = review("ok", { state: "APPROVED" });
  const approved = (over: Partial<ReviewSnapshot> = {}) => snap({ decision: "approved", checks: "pending", reviews: [approval], ...over });
  const asked = review("cr", { state: "CHANGES_REQUESTED" });
  const total = (clock: FakeClock) => clock.sleeps.reduce((a, b) => a + b, 0);
  /** A budget that is low from its nth question on, with its reset an hour away. */
  const lowFrom = (clock: FakeClock, nth: number) => {
    const reset = Math.floor(clock.now() / 1000) + 3600;
    let questions = 0;
    return () => (++questions >= nth ? { resource: "graphql", reset } : undefined);
  };

  it("ends as reviewed when a change request lands while the checks run", async () => {
    const landed = snap({ checks: "success", reviews: [approval, asked] });
    const outcome = await waitForReview({ read: reads(approved(), approved(), landed, landed).read, clock: new FakeClock() });
    expect(outcome.kind === "reviewed" ? outcome.fresh.map((r) => r.id) : outcome.kind).toEqual(["cr"]);
  });

  it("ends as approved on the read that shows the checks done", async () => {
    for (const checks of ["success", "failure"] as const) {
      const { read, calls } = reads(approved(), approved(), approved({ checks }));
      const outcome = await waitForReview({ read, clock: new FakeClock() });
      expect(outcome).toMatchObject({ kind: "approved", snapshot: { checks } });
      expect(calls.count).toBe(3);
    }
  });

  it("ends at once with one read when the checks are done at the first read", async () => {
    for (const checks of ["success", "failure"] as const) {
      const { read, calls } = reads(approved({ checks }));
      const clock = new FakeClock();
      expect((await waitForReview({ read, clock })).kind).toBe("approved");
      expect(calls.count).toBe(1);
      expect(clock.sleeps).toEqual([]);
    }
  });

  it("ends as approved after the grace period, and says that checks still run", async () => {
    const clock = new FakeClock();
    const outcome = await waitForReview({ read: reads(approved()).read, clock });
    expect(outcome.kind).toBe("approved");
    expect(total(clock)).toBe(CHECKS_GRACE_MS);
    const text = waitOutcomeText(PR, outcome);
    expect(text).toContain("Checks still run and a review may still land");
    expect(text).not.toContain("Nothing is left to settle");
    expect(waitOutcomeText(PR, { kind: "approved", snapshot: approved({ checks: "success" }) })).toBe(
      "o/r#7 at aaaaaaa is approved on its head (checks: success). Nothing is left to settle unless a check fails.",
    );
    const reviewed = waitOutcomeText(PR, { kind: "reviewed", snapshot: approved(), fresh: [approval] });
    expect(reviewed).toContain("a review may still land");
    expect(reviewed).not.toContain("Nothing is left to settle");
  });

  it("counts the grace period from the first read that showed the approval on this head, never past it in slow polls", async () => {
    const moved = new FakeClock();
    const old = { ...approval, commit: NEXT };
    // GitHub moves the approval 5 minutes in, so its grace ends between two slow polls.
    const before = Array.from({ length: 5 }, () => approved({ reviews: [old] }));
    expect((await waitForReview({ read: reads(...before, approved()).read, clock: moved })).kind).toBe("approved");
    expect(total(moved)).toBe(5 * WAIT_POLL_MS + CHECKS_GRACE_MS);
  });

  it("counts an older change request in the first read as already there", async () => {
    const reviews = [asked, approval];
    const outcome = await waitForReview({ read: reads(approved({ reviews }), approved({ reviews }), approved({ reviews, checks: "success" })).read, clock: new FakeClock() });
    expect(outcome.kind).toBe("approved");
  });

  it("ends as reviewed when a comment review comes in the read that first shows the checks done", async () => {
    const landed = approved({ checks: "success", reviews: [approval, review("c1")] });
    const { read, calls } = reads(approved(), landed);
    const outcome = await waitForReview({ read, clock: new FakeClock() });
    expect(outcome.kind === "reviewed" ? outcome.fresh.map((r) => r.id) : outcome.kind).toEqual(["c1"]);
    expect(calls.count).toBe(3);
  });

  it("ends as approved at a timeout shorter than the grace period, also in a sleep for a low budget", async () => {
    const timeoutMs = 3 * WAIT_POLL_MS;
    const clock = new FakeClock();
    expect((await waitForReview({ read: reads(approved()).read, clock, timeoutMs })).kind).toBe("approved");
    expect(total(clock)).toBe(timeoutMs);

    const low = new FakeClock();
    const { read, calls } = reads(approved());
    expect((await waitForReview({ read, clock: low, timeoutMs, budget: lowFrom(low, 2) })).kind).toBe("approved");
    expect(calls.count).toBe(1);
    expect(total(low)).toBe(timeoutMs);
  });

  it("never ends as approved at the timeout while a new review is there", async () => {
    const outcome = await waitForReview({ read: reads(approved(), approved({ reviews: [approval, review("c1")] })).read, clock: new FakeClock(), timeoutMs: WAIT_POLL_MS });
    expect(outcome.kind).toBe("timeout");
  });

  it("ends as approved with one read when the timeout passes in the low budget's first sleep, whatever the checks say", async () => {
    for (const checks of ["pending", "none", "success"] as const) {
      const clock = new FakeClock();
      const { read, calls } = reads(approved({ checks }));
      expect((await waitForReview({ read, clock, timeoutMs: 3 * WAIT_POLL_MS, budget: lowFrom(clock, 1) })).kind).toBe("approved");
      expect(calls.count).toBe(1);
    }
  });

  it("goes on once the approval is dismissed, to its timeout or the next new review", async () => {
    const dismissed = snap({ decision: "review_required", reviews: [{ ...approval, state: "DISMISSED" }] });
    const clock = new FakeClock();
    expect((await waitForReview({ read: reads(approved(), dismissed).read, clock })).kind).toBe("timeout");
    expect(total(clock)).toBe(WAIT_TIMEOUT_MS);
    const landed = snap({ reviews: [...dismissed.reviews, asked] });
    expect((await waitForReview({ read: reads(approved(), dismissed, landed, landed).read, clock: new FakeClock() })).kind).toBe("reviewed");
  });

  it("reads once more when no check is listed yet", async () => {
    const none = approved({ checks: "none" });
    const twice = reads(none);
    expect((await waitForReview({ read: twice.read, clock: new FakeClock() })).kind).toBe("approved");
    expect(twice.calls.count).toBe(2);
    const listed = reads(none, approved(), approved({ checks: "success" }));
    expect(await waitForReview({ read: listed.read, clock: new FakeClock() })).toMatchObject({ kind: "approved", snapshot: { checks: "success" } });
    expect(listed.calls.count).toBe(3);
  });

  it("ends as approved when GitHub moves the approval to a new head, once its checks are done", async () => {
    const onOld = snap({ decision: "review_required", reviews: [{ ...approval, commit: NEXT }] });
    const { read, calls } = reads(onOld, approved(), approved(), approved({ checks: "success" }));
    expect((await waitForReview({ read, clock: new FakeClock() })).kind).toBe("approved");
    expect(calls.count).toBe(4);
  });
});

describe("waitForReview after a review request", () => {
  const T1 = "2026-12-10T12:00:00Z";
  const T2 = "2026-12-10T12:05:00Z";
  const asked = (id: string, submittedAt?: string) => review(id, { state: "CHANGES_REQUESTED", ...(submittedAt !== undefined ? { submittedAt } : {}) });
  const wait = (afterRequest: boolean, told: string[], ...snapshots: ReviewSnapshot[]) =>
    waitForReview({ read: reads(...snapshots).read, clock: new FakeClock(), timeoutMs: 5 * WAIT_POLL_MS, afterRequest, told: new Set(told) });
  const freshIds = (outcome: Awaited<ReturnType<typeof waitForReview>>) => (outcome.kind === "reviewed" ? outcome.fresh.map((r) => r.id) : outcome.kind);

  it("skips a change request older than the author's newest comment, and ends on a later one", async () => {
    const answered = snap({ reviews: [asked("old", T1)], authorCommentedAt: T2 });
    expect(freshIds(await wait(true, [], answered))).toBe("timeout");
    // The author's later comments do not matter: the request's time comes from the first read.
    const landed = snap({ reviews: [asked("old", T1), asked("new", T2)], authorCommentedAt: "2026-12-10T13:00:00Z" });
    expect(freshIds(await wait(true, [], answered, landed, landed))).toEqual(["new"]);
  });

  it("counts a change request as new or newer than that comment, unless an earlier wait printed it", async () => {
    expect(freshIds(await wait(true, [], snap({ reviews: [asked("r", T2)], authorCommentedAt: T1 })))).toEqual(["r"]);
    expect(freshIds(await wait(true, [], snap({ reviews: [asked("r", T1)], authorCommentedAt: "2026-12-10T12:00:00.000Z" })))).toEqual(["r"]);
    expect(freshIds(await wait(true, ["r"], snap({ reviews: [asked("r", T2)], authorCommentedAt: T1 })))).toBe("timeout");
  });

  it("does as without the option when a time is missing or invalid", async () => {
    for (const s of [snap({ reviews: [asked("r", T1)] }), snap({ reviews: [asked("r")], authorCommentedAt: T2 }), snap({ reviews: [asked("r", "soon")], authorCommentedAt: T2 }), snap({ reviews: [asked("r", T1)], authorCommentedAt: "later" })]) {
      expect(freshIds(await wait(true, [], s))).toEqual(["r"]);
    }
  });

  it("changes nothing without the option, with and without a comment by the author", async () => {
    for (const s of [snap({ reviews: [asked("r", T1)] }), snap({ reviews: [asked("r", T1)], authorCommentedAt: T2 })]) {
      expect(freshIds(await wait(false, [], s))).toEqual(["r"]);
    }
  });
});

describe("waitForReview when the reviewer posts only a comment", () => {
  const T1 = "2026-12-10T12:00:00Z";
  const T2 = "2026-12-10T12:05:00Z";
  const T3 = "2026-12-10T12:07:00Z";
  const said = (id: string, at = T2) => ({ id, author: "bee", at });
  const wait = (snapshots: ReviewSnapshot[], over: { afterRequest?: boolean; timeoutMs?: number } = {}) => {
    const clock = new FakeClock();
    const { read, calls } = reads(...snapshots);
    return waitForReview({ read, clock, timeoutMs: 5 * WAIT_POLL_MS, ...over }).then((outcome) => ({ outcome, calls, clock }));
  };
  const ids = (outcome: Awaited<ReturnType<typeof waitForReview>>) => (outcome.kind === "commented" ? outcome.comments.map((c) => c.id) : outcome.kind);

  it("ends as commented once two reads show the new comment (F-478924, F-c90344)", async () => {
    const old = said("old", T1);
    const { outcome, calls } = await wait([snap({ reviewerComments: [old] }), snap({ reviewerComments: [old, said("new")] })]);
    expect(ids(outcome)).toEqual(["new"]);
    expect(calls.count).toBe(3);
  });

  it("never counts a comment from before the wait, unless it is edited while it waits", async () => {
    expect(ids((await wait([snap({ reviewerComments: [said("c", T1)] })])).outcome)).toBe("timeout");
    // Without --after-request the author's newest comment changes nothing.
    expect(ids((await wait([snap({ reviewerComments: [said("c", T2)], authorCommentedAt: T1 })])).outcome)).toBe("timeout");
    expect(ids((await wait([snap({ reviewerComments: [said("c", T1)] }), snap({ reviewerComments: [said("c", T2)] })])).outcome)).toEqual(["c"]);
  });

  it("after a request, counts a comment already there only when it is newer than the request", async () => {
    const at = (time: string, requested?: string) => snap({ reviewerComments: [said("c", time)], ...(requested !== undefined ? { authorCommentedAt: requested } : {}) });
    expect(ids((await wait([at(T2, T1)], { afterRequest: true })).outcome)).toEqual(["c"]);
    for (const s of [at(T1, T2), at(T1, T1), at(T1), at(T1, "later")]) expect(ids((await wait([s], { afterRequest: true })).outcome)).toBe("timeout");
  });

  it("lets a new review go first, also one that lands after the comment", async () => {
    const both = snap({ reviews: [review("r1")], reviewerComments: [said("c")] });
    expect((await wait([snap(), both])).outcome.kind).toBe("reviewed");
    expect((await wait([snap(), snap({ reviewerComments: [said("c")] }), both])).outcome.kind).toBe("reviewed");
  });

  it("waits for the head's checks after a comment, up to the grace period", async () => {
    const pending = snap({ checks: "pending", reviewerComments: [said("c")] });
    const done = await wait([snap(), pending, pending, snap({ checks: "failure", reviewerComments: [said("c")] })]);
    expect(done.outcome).toMatchObject({ kind: "commented", snapshot: { checks: "failure" } });
    expect(done.calls.count).toBe(4);
    const stuck = await wait([snap(), pending], { timeoutMs: WAIT_TIMEOUT_MS });
    expect(stuck.outcome).toMatchObject({ kind: "commented", snapshot: { checks: "pending" } });
    expect(stuck.clock.sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(CHECKS_GRACE_MS);
  });

  it("starts the grace period again when another comment comes", async () => {
    const one = snap({ checks: "pending", reviewerComments: [said("a")] });
    const two = snap({ checks: "pending", reviewerComments: [said("a"), said("b", T3)] });
    const { outcome, clock } = await wait([snap(), one, one, two], { timeoutMs: WAIT_TIMEOUT_MS });
    expect(ids(outcome)).toEqual(["a", "b"]);
    // The second comment first shows in the fourth read, after three sleeps.
    expect(clock.sleeps.slice(3).reduce((x, y) => x + y, 0)).toBeGreaterThanOrEqual(CHECKS_GRACE_MS);
  });

  it("drops the comments up to the read that shows a new head, and counts later ones", async () => {
    const before = snap({ reviewerComments: [said("c1")] });
    const pushed = snap({ headSha: NEXT, reviewerComments: [said("c1"), said("c2")] });
    expect(ids((await wait([snap(), before, pushed])).outcome)).toBe("timeout");
    const later = snap({ headSha: NEXT, reviewerComments: [said("c1"), said("c2"), said("c3", T3)] });
    const { outcome } = await wait([snap(), before, pushed, later]);
    expect(ids(outcome)).toEqual(["c3"]);
    expect(outcome.snapshot.headSha).toBe(NEXT);
  });

  it("never makes an approval of a comment, and leaves an approval on the head to its own rule", async () => {
    // Approved by GitHub's decision, but on another commit than the head.
    const stale = [review("r0", { state: "APPROVED", commit: NEXT })];
    const { outcome } = await wait([snap({ decision: "approved", reviews: stale }), snap({ decision: "approved", reviews: stale, reviewerComments: [said("c")] })]);
    expect(outcome.kind).toBe("commented");
    const held = { decision: "approved", checks: "pending", reviews: [review("r1", { state: "APPROVED" })] } as const;
    expect((await wait([snap(held), snap({ ...held, reviewerComments: [said("c")] }), snap({ ...held, checks: "success", reviewerComments: [said("c")] })])).outcome.kind).toBe("approved");
  });
});

describe("the reviews a session's waits printed", () => {
  it("reads none from a missing or broken file, and keeps only changes-requested ids, newest TOLD_LIMIT", async () => {
    const dir = await tempDir();
    expect(await readTold(dir, "w")).toEqual(new Set());
    await addTold(dir, "w", [review("c"), review("x", { state: "CHANGES_REQUESTED" })], new FakeClock());
    expect(await readTold(dir, "w")).toEqual(new Set(["x"]));
    writeFileSync(toldFile(dir, "w"), JSON.stringify({ version: 1, ids: Array.from({ length: TOLD_LIMIT }, (_, i) => `old${i}`) }));
    await addTold(dir, "w", [review("y", { state: "CHANGES_REQUESTED" })], new FakeClock());
    const kept = await readTold(dir, "w");
    expect(kept.size).toBe(TOLD_LIMIT);
    expect(kept.has("y") && !kept.has("old0")).toBe(true);
    writeFileSync(toldFile(dir, "w"), "{not json");
    expect(await readTold(dir, "w")).toEqual(new Set());
  });

  it("keeps the ids of two waits of one session that end together", async () => {
    const dir = await tempDir();
    const asked = (id: string) => [review(id, { state: "CHANGES_REQUESTED" })];
    // The loser of the lock retries on a clock that stands still, so nothing sleeps for real and the wait never runs out.
    const clock = new FakeClock();
    clock.standStill();
    await Promise.all([addTold(dir, "w", asked("a"), clock), addTold(dir, "w", asked("b"), clock)]);
    expect(await readTold(dir, "w")).toEqual(new Set(["a", "b"]));
  });

  it("never uses a name that is not a session's as a path", async () => {
    await expect(readTold("/s", "../../etc")).rejects.toThrow(/not a Klyro session name/);
  });
});

describe("waitOutcomeText", () => {
  it("names the reviews by login and state only, and says to settle the findings", () => {
    const text = waitOutcomeText(PR, { kind: "reviewed", snapshot: snap(), fresh: [review("r1", { author: "bee[bot]<b>", state: "COMMENTED" })] });
    expect(text).toContain("A review landed on o/r#7 at aaaaaaa: bee[bot]b COMMENTED");
    expect(text).toContain("`klyro change comments o/r#7`");
    expect(text).toContain("`klyro change threads o/r#7`");
    expect(text).not.toContain("gh pr view");
    expect(text).toContain("settle each one now");
  });

  it("says a reviewer posted only a comment, that it is no approval, and how to read it", () => {
    const comments = [{ id: "c1", author: "bee<b>", at: "2026-12-10T12:00:00Z" }, { id: "c2", author: "bee<b>", at: "2026-12-10T12:01:00Z" }];
    const text = waitOutcomeText(PR, { kind: "commented", snapshot: snap(), comments });
    expect(text).toContain("The reviewer posted a summary comment and no review on o/r#7 at aaaaaaa: beeb. The comment is not an approval");
    expect(text).toContain("`klyro change comments o/r#7`");
    expect(text).toContain("`klyro change threads o/r#7`");
  });

  it("tells the worker not to wait again after a timeout", () => {
    expect(waitOutcomeText(PR, { kind: "timeout", snapshot: snap() })).toContain("Do not wait again: end your turn.");
  });

  it("says nothing is left to settle once approved", () => {
    const text = waitOutcomeText(PR, { kind: "reviewed", snapshot: snap({ decision: "approved" }), fresh: [review("r1", { state: "APPROVED" })] });
    expect(text).toContain("It is approved");
  });
});

function client(answer: (query: string, vars: Record<string, unknown>) => unknown): GitHubClient {
  return { graphql: async (query: string, vars: Record<string, unknown>) => answer(query, vars) } as unknown as GitHubClient;
}

describe("readReviewSnapshot", () => {
  it("drops the author's own reviews and reads the head's checks", async () => {
    const gh = client((_q, vars) => {
      expect(vars).toMatchObject({ owner: "o", repo: "r", number: 7 });
      return {
        repository: {
          pullRequest: {
            state: "OPEN",
            headRefOid: HEAD,
            reviewDecision: "CHANGES_REQUESTED",
            author: { login: "Owner" },
            commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { state: "PENDING" } } }] },
            reviews: {
              nodes: [
                { id: "a", state: "COMMENTED", author: { login: "owner" }, commit: { oid: HEAD } },
                { id: "b", state: "CHANGES_REQUESTED", author: { login: "bee[bot]" }, commit: { oid: HEAD } },
                null,
              ],
            },
            comments: { nodes: [] },
          },
        },
      };
    });
    const s = await readReviewSnapshot(gh, PR);
    expect(s).toEqual({ state: "open", headSha: HEAD, decision: "changes_requested", checks: "pending", reviews: [{ id: "b", state: "CHANGES_REQUESTED", author: "bee[bot]", commit: HEAD }], reviewerComments: [] });
  });

  it("reads checks on another commit than the head as pending", async () => {
    const gh = client(() => ({
      repository: {
        pullRequest: {
          state: "MERGED",
          headRefOid: HEAD,
          reviewDecision: null,
          author: null,
          commits: { nodes: [{ commit: { oid: NEXT, statusCheckRollup: { state: "SUCCESS" } } }] },
          reviews: { nodes: [] },
          comments: { nodes: [] },
        },
      },
    }));
    expect(await readReviewSnapshot(gh, PR)).toMatchObject({ state: "merged", decision: "none", checks: "pending" });
  });
});

describe("readReviewSnapshot's times", () => {
  const T = (minute: number) => `2026-12-10T12:0${minute}:00Z`;
  const comment = (login: string | null, createdAt: string) => ({ createdAt, author: login === null ? null : { login } });
  async function readWith(author: string | null, comments: unknown[], submittedAt: string | null = T(0)) {
    const queries: string[] = [];
    const gh = client((query) => {
      queries.push(query);
      return {
        repository: {
          pullRequest: {
            state: "OPEN",
            headRefOid: HEAD,
            reviewDecision: null,
            author: author === null ? null : { login: author },
            commits: { nodes: [] },
            reviews: { nodes: [{ id: "r", state: "CHANGES_REQUESTED", submittedAt, author: { login: "bee" }, commit: { oid: HEAD } }] },
            comments: { nodes: comments },
          },
        },
      };
    });
    return { snapshot: await readReviewSnapshot(gh, PR), queries };
  }

  it("takes the newest comment by the PR's author, and nobody else's", async () => {
    const { snapshot, queries } = await readWith("Owner", [comment("owner", T(3)), comment("OWNER", T(1)), comment("stranger", T(5)), comment(null, T(6)), comment("owner", "not a time"), null]);
    expect(snapshot.authorCommentedAt).toBe(T(3));
    expect(snapshot.reviews[0]?.submittedAt).toBe(T(0));
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("KlyroWaitReview");
    expect(queries[0]).not.toMatch(/\b(body|bodyText|bodyHTML)\b/);
  });

  it("leaves a time out when it is missing, invalid or not the author's", async () => {
    expect((await readWith("owner", [comment("stranger", T(5)), comment(null, T(6))])).snapshot).not.toHaveProperty("authorCommentedAt");
    expect((await readWith(null, [comment("owner", T(3)), comment(null, T(4)), comment("", T(5))])).snapshot).not.toHaveProperty("authorCommentedAt");
    for (const time of [null, "soon"]) expect((await readWith("owner", [], time)).snapshot.reviews[0]).not.toHaveProperty("submittedAt");
  });
});

describe("workerOpenPull", () => {
  async function world(env: Record<string, string>, record?: Partial<SessionRecord>) {
    const paths = await tempPaths();
    const worktree = await tempDir();
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: "klyro-worker-a",
      role: "worker",
      ref: "o/r#2",
      cwd: worktree,
      worktree: { repoDir: join(paths.stateDir, "repos", "o", "r"), path: worktree, branch: "klyro/2" },
      startedAt: "2026-12-10T12:00:00.000Z",
      ...record,
    } as SessionRecord);
    return { env: { KLYRO_ROLE: "worker", KLYRO_SESSION: "klyro-worker-a", ...env }, stateDir: paths.stateDir };
  }

  /** GitHub answers as the owner `owner`, with these PRs closing the ticket. */
  function linkedTo(...nodes: ReturnType<typeof pullNode>[]): CodeHost {
    return new GitHubCodeHost(client((query, vars) => linkedAnswer(nodes, query, vars)));
  }
  const linked = linkedTo(pullNode(5, "CLOSED"), pullNode(7, "OPEN"));

  it("finds the open PR of the session's own ticket", async () => {
    const pr = await workerOpenPull(await world({}), linked);
    expect(pr.key).toBe("o/r#7");
  });

  it("refuses outside a worker session and a KLYRO_REF naming another ticket", async () => {
    await expect(workerOpenPull({ env: { KLYRO_ROLE: "manager" }, stateDir: "/nowhere" }, linked)).rejects.toThrow(/only inside a Klyro worker session/);
    await expect(workerOpenPull(await world({ KLYRO_REF: "o/r#3" }), linked)).rejects.toThrow(/is not this session's ticket/);
  });

  it("says so when the ticket has no open PR", async () => {
    await expect(workerOpenPull(await world({}), linkedTo(pullNode(5, "CLOSED")))).rejects.toThrow(/has no open PR of yours from klyro\/2/);
  });

  it("never picks a PR another account opened, or one from another branch, to close the ticket", async () => {
    const outsider = linkedTo(pullNode(9, "OPEN", { author: "stranger" }), pullNode(8, "OPEN", { head: "feature" }), pullNode(7, "OPEN"));
    expect((await workerOpenPull(await world({}), outsider)).key).toBe("o/r#7");
    await expect(workerOpenPull(await world({}), linkedTo(pullNode(9, "OPEN", { author: "stranger" })))).rejects.toThrow(/has no open PR of yours/);
  });

  it("refuses when more than one of the owner's open PRs from the branch closes the ticket", async () => {
    await expect(workerOpenPull(await world({}), linkedTo(pullNode(7, "OPEN"), pullNode(6, "OPEN")))).rejects.toThrow(/more than one open PR/);
  });

  describe("with the clerk's read of the last 2 minutes", () => {
    const clock = new FakeClock();
    /** GitHub as `linkedTo` answers it, counting the linked PR queries. */
    function counted(...nodes: ReturnType<typeof pullNode>[]): { host: CodeHost; linkedQueries: () => number } {
      let queries = 0;
      const host = new GitHubCodeHost(client((query, vars) => {
        if (query.includes("KlyroLinkedChanges")) queries += 1;
        return linkedAnswer(nodes, query, vars);
      }));
      return { host, linkedQueries: () => queries };
    }
    const mine = (n: number, over: Partial<CachedPull> = {}): CachedPull => ({
      ref: parseChangeRef(`o/r#${n}`),
      url: `https://github.com/o/r/pull/${n}`,
      state: "open",
      headSha: HEAD,
      headRef: "klyro/2",
      author: "owner",
      baseRef: "main",
      ...over,
    });
    /** A worker session whose cache holds these pulls for o/r#2, read by the clerk now. */
    async function cachedWorld(pulls: CachedPull[] | undefined) {
      const deps = await world({});
      const cacheDir = await tempDir();
      if (pulls !== undefined) await putLinked(cacheDir, parseTicketRef("o/r#2"), pulls, clock.now());
      return { ...deps, cacheDir, clock };
    }

    it("takes the one cached PR of the worker's without reading GitHub's list", async () => {
      const { host, linkedQueries } = counted(pullNode(7, "OPEN"));
      const pr = await workerOpenPull(await cachedWorld([mine(5, { state: "closed" }), mine(11), mine(9, { author: "stranger" }), mine(8, { headRef: "feature" })]), host);
      expect(pr.key).toBe("o/r#11");
      expect(linkedQueries()).toBe(0);
    });

    it("reads GitHub's list as today with no cache, no match or two matches", async () => {
      for (const pulls of [undefined, [mine(9, { author: "stranger" }), mine(8, { headRef: "feature" }), mine(6, { state: "merged" }), mine(4, { ref: parseChangeRef("x/y#4") })], [mine(11), mine(12)]]) {
        const { host, linkedQueries } = counted(pullNode(5, "CLOSED"), pullNode(7, "OPEN"));
        expect((await workerOpenPull(await cachedWorld(pulls), host)).key).toBe("o/r#7");
        expect(linkedQueries()).toBe(1);
      }
      const { host, linkedQueries } = counted(pullNode(7, "OPEN"), pullNode(6, "OPEN"));
      await expect(workerOpenPull(await cachedWorld([mine(11), mine(12)]), host)).rejects.toThrow(/more than one open PR/);
      expect(linkedQueries()).toBe(1);
    });

    it("reads GitHub's list once the clerk's read is older than 2 minutes", async () => {
      const deps = await cachedWorld([mine(11)]);
      const { host, linkedQueries } = counted(pullNode(7, "OPEN"));
      const later = new FakeClock(clock.now() + LINKED_CACHE_MS + 1);
      expect((await workerOpenPull({ ...deps, clock: later }, host)).key).toBe("o/r#7");
      expect(linkedQueries()).toBe(1);
    });
  });
});

function queryOf(init: RequestInit | undefined): [string, Record<string, unknown>] {
  const body = JSON.parse(String(init?.body)) as { query: string; variables?: Record<string, unknown> };
  return [body.query, body.variables ?? {}];
}

/** GitHub's answer as the owner `Owner`, with `nodes` closing the ticket. */
function linkedAnswer(nodes: ReturnType<typeof pullNode>[], query: string, vars: Record<string, unknown>): unknown {
  if (query.includes("KlyroLinkedChanges")) {
    // The name the query itself gives the ticket's repository.
    const alias = /(\w+): repository\(/.exec(query)?.[1];
    if (alias === undefined) throw new Error(`no aliased repository in the query: ${query}`);
    return { viewer: { login: "Owner" }, [alias]: { issue: { closedByPullRequestsReferences: { nodes } } } };
  }
  if (query.includes("KlyroPullDetails")) return { repository: { pullRequest: nodes.find((n) => n.number === vars.number) ?? null } };
  return { viewer: { login: "Owner" }, rateLimit: { remaining: 1, limit: 1, resetAt: "" } };
}

function pullNode(number: number, state: "OPEN" | "CLOSED", over: { author?: string; head?: string } = {}) {
  return {
    number,
    url: `https://github.com/o/r/pull/${number}`,
    state,
    isDraft: false,
    mergedAt: null,
    headRefName: over.head ?? "klyro/2",
    headRefOid: HEAD,
    baseRefName: "main",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: null,
    author: { login: over.author ?? "owner" },
    repository: { nameWithOwner: "o/r", defaultBranchRef: { name: "main" } },
    commits: { nodes: [] },
    closingIssuesReferences: { totalCount: 1 },
    latestOpinionatedReviews: { nodes: [] },
  };
}

describe("klyro worker wait-review", () => {
  it("refuses a --timeout outside 1 to 120 whole minutes before any GitHub call", async () => {
    const paths = await tempPaths();
    for (const timeout of ["0", "121", "1.5", "x"]) {
      const program = buildProgram({
        env: { KLYRO_ROLE: "worker", KLYRO_SESSION: "klyro-worker-a" },
        paths,
        run: fakeRunner(() => {
          throw new Error("no command may run");
        }).run,
        out: () => {},
        fail: () => {},
        interactive: async () => 0,
        clock: new FakeClock(),
      });
      program.exitOverride();
      await expect(program.parseAsync(["node", "klyro", "worker", "wait-review", "--timeout", timeout])).rejects.toThrow(/--timeout takes whole minutes from 1 to 120/);
    }
  });

  /** A worker session on o/r#2 whose PR o/r#7 has one change request, and a way to run its wait. */
  async function waitingWorker(over: { submittedAt?: string; comments?: unknown[] } = {}) {
    const paths = await tempPaths();
    const worktree = await tempDir();
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: "klyro-worker-a",
      role: "worker",
      ref: "o/r#2",
      cwd: worktree,
      worktree: { repoDir: join(paths.stateDir, "repos", "o", "r"), path: worktree, branch: "klyro/2" },
      startedAt: "2026-12-10T12:00:00.000Z",
    } as SessionRecord);
    const github = { checks: "SUCCESS" };
    const answer = (query: string, vars: Record<string, unknown>) => {
      if (query.includes("KlyroLinkedChanges") || query.includes("KlyroPullDetails")) return linkedAnswer([pullNode(7, "OPEN")], query, vars);
      if (query.includes("viewer")) return { viewer: { login: "owner" }, rateLimit: { remaining: 1, limit: 1, resetAt: "" } };
      const pullRequest = {
        state: "OPEN",
        headRefOid: HEAD,
        reviewDecision: "CHANGES_REQUESTED",
        author: { login: "owner" },
        commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { state: github.checks } } }] },
        reviews: { nodes: [{ id: "r1", state: "CHANGES_REQUESTED", submittedAt: over.submittedAt ?? null, author: { login: "bee" }, commit: { oid: HEAD } }] },
        comments: { nodes: over.comments ?? [] },
      };
      return { repository: { pullRequest } };
    };
    const fetch = (async (_url: string | URL | Request, init?: RequestInit) =>
      new Response(JSON.stringify({ data: answer(...queryOf(init)) }), {
        headers: { "content-type": "application/json" },
      })) as typeof globalThis.fetch;
    const wait = async (...options: string[]) => {
      let output = "";
      const program = buildProgram({
        env: { GITHUB_TOKEN: "t", KLYRO_ROLE: "worker", KLYRO_SESSION: "klyro-worker-a", KLYRO_REF: "o/r#2" },
        paths,
        run: fakeRunner(() => undefined).run,
        out: (text) => {
          output += text;
        },
        fail: () => {},
        interactive: async () => 0,
        github: { fetch, throttle: false },
        clock: new FakeClock(),
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "worker", "wait-review", ...options, "--timeout", "3"]);
      return output;
    };
    return { github, wait, told: () => readTold(paths.stateDir, "klyro-worker-a") };
  }

  it("with --after-request, waits on past a change request older than the author's newest comment", async () => {
    const answered = { submittedAt: "2026-12-10T12:00:00Z", comments: [{ createdAt: "2026-12-10T12:05:00Z", author: { login: "Owner" } }] };
    await expect((await waitingWorker(answered)).wait("--after-request")).rejects.toThrow(/No new review landed on o\/r#7/);
    expect(await (await waitingWorker(answered)).wait()).toContain("A review landed on o/r#7");
  });

  it("records a standing review only once it printed it, and the next wait on the same head waits on", async () => {
    const { github, wait, told } = await waitingWorker();
    github.checks = "PENDING";
    // The checks still run at the timeout, so the review was not printed and is not recorded.
    await expect(wait()).rejects.toThrow(/No new review landed on o\/r#7/);
    expect(await told()).toEqual(new Set());
    github.checks = "SUCCESS";
    expect(await wait()).toContain("A review landed on o/r#7");
    expect(await told()).toEqual(new Set(["r1"]));
    await expect(wait()).rejects.toThrow(/No new review landed on o\/r#7/);
  });
});

describe("waitForReview under the budget guard", () => {
  /** A state folder whose record says graphql is at 1/5000 until `reset` (epoch seconds), written at `now`. */
  const lowRecord = async (now: number, reset: number): Promise<string> => {
    const stateDir = await tempDir();
    appendBudget(stateDir, { src: "client", cmd: "klyro", resource: "graphql", used: 4999, remaining: 1, limit: 5000, reset }, now);
    return stateDir;
  };

  it("sleeps until 10 s past the reset before the first read, and prints its line once", async () => {
    const clock = new FakeClock();
    const reset = Math.floor(clock.now() / 1000) + 600;
    const stateDir = await lowRecord(clock.now(), reset);
    const lines: string[] = [];
    const readAt: number[] = [];
    const landed = snap({ reviews: [review("r1")] });
    const { read } = reads(snap(), landed, landed);
    const budget = waitBudget(stateDir, clock, 20, (line) => lines.push(line));
    // A second low answer in the same window prints nothing more.
    await budget();
    const outcome = await waitForReview({ read: async () => (readAt.push(clock.now()), read()), clock, budget });
    expect(outcome.kind).toBe("reviewed");
    expect(readAt[0]).toBe(reset * 1000 + 10_000);
    expect(lines).toEqual([`GitHub's graphql budget is below 20%; waiting until ${new Date(reset * 1000).toISOString().slice(11, 16)} UTC before reading\n`]);
    expect(readFileSync(join(stateDir, BUDGET_DIR, GUARD_LOG), "utf8").split("\n").filter((l) => l !== "")).toHaveLength(1);
  });

  it("is off at 0: never low, no line and no mark", async () => {
    const clock = new FakeClock();
    const stateDir = await lowRecord(clock.now(), Math.floor(clock.now() / 1000) + 600);
    const lines: string[] = [];
    expect(await waitBudget(stateDir, clock, 0, (line) => lines.push(line))()).toBeUndefined();
    expect(lines).toEqual([]);
    expect(readdirSync(join(stateDir, BUDGET_DIR)).filter((n) => n.startsWith("guard-"))).toEqual([]);
  });

  it("writes the wait-review mark once across two waits in one window", async () => {
    const clock = new FakeClock();
    const reset = Math.floor(clock.now() / 1000) + 600;
    const stateDir = await lowRecord(clock.now(), reset);
    for (let run = 0; run < 2; run += 1) await waitBudget(stateDir, new FakeClock(clock.now()), 20, () => {})();
    expect(readdirSync(join(stateDir, BUDGET_DIR)).filter((n) => n.startsWith("guard-"))).toEqual([`guard-wait-review-graphql-${reset}`]);
    expect(readFileSync(join(stateDir, BUDGET_DIR, GUARD_LOG), "utf8").split("\n").filter((l) => l !== "")).toHaveLength(1);
  });

  it("with the reset after the timeout, sleeps to the timeout, reads once and returns timeout with that snapshot", async () => {
    const clock = new FakeClock();
    const timeoutMs = 5 * WAIT_POLL_MS;
    const reset = Math.floor(clock.now() / 1000) + 3600;
    const { read, calls } = reads(snap({ checks: "pending" }));
    const outcome = await waitForReview({ read, clock, timeoutMs, budget: () => ({ resource: "core", reset }) });
    expect(outcome).toEqual({ kind: "timeout", snapshot: snap({ checks: "pending" }) });
    expect(calls.count).toBe(1);
    expect(clock.sleeps).toEqual([timeoutMs]);
  });

  it("ends on what that one read shows when the PR was merged or approved during the sleep", async () => {
    const reset = Math.floor(Date.UTC(2026, 11, 10, 12, 0, 0) / 1000) + 3600;
    const merged = await waitForReview({ read: reads(snap({ state: "merged" })).read, clock: new FakeClock(), timeoutMs: 5 * WAIT_POLL_MS, budget: () => ({ resource: "core", reset }) });
    expect(merged.kind).toBe("merged");
    const approved = snap({ decision: "approved", reviews: [review("r1", { state: "APPROVED" })] });
    expect((await waitForReview({ read: reads(approved).read, clock: new FakeClock(), timeoutMs: 5 * WAIT_POLL_MS, budget: () => ({ resource: "core", reset }) })).kind).toBe("approved");
  });

  it("ends at the timeout when the budget runs low between reads", async () => {
    const clock = new FakeClock();
    const timeoutMs = 5 * WAIT_POLL_MS;
    const reset = Math.floor(clock.now() / 1000) + 3600;
    let asked = 0;
    const { read, calls } = reads(snap());
    const outcome = await waitForReview({ read, clock, timeoutMs, budget: () => (++asked > 1 ? { resource: "graphql", reset } : undefined) });
    expect(outcome.kind).toBe("timeout");
    expect(calls.count).toBe(1);
    expect(clock.sleeps).toEqual([WAIT_POLL_MS, timeoutMs - WAIT_POLL_MS]);
  });

  it("keeps the schedule without a budget, or with one that is never low", async () => {
    const landed = snap({ reviews: [review("r1")] });
    const plain = new FakeClock();
    await waitForReview({ read: reads(snap(), snap(), landed, landed).read, clock: plain });
    const guarded = new FakeClock();
    await waitForReview({ read: reads(snap(), snap(), landed, landed).read, clock: guarded, budget: () => undefined });
    expect(guarded.sleeps).toEqual(plain.sleeps);
    expect(plain.sleeps).toEqual([WAIT_POLL_MS, WAIT_POLL_MS, WAIT_POLL_MS]);
  });
});
