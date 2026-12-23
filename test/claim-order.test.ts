import { describe, expect, it } from "vitest";
import { parseTicketRef, ticketIdentity } from "../src/refs.js";
import type { Blocker, Ticket, Track } from "../src/tickets/model.js";
import { claimOrder, type CountedTrack, waitingCounts } from "../src/tracks/claim-order.js";

const open = (ref: string): Blocker => ({ ref: parseTicketRef(ref), closed: false });

/** An open `new` ticket waiting on the open blockers `by`. */
function ticket(ref: string, by: readonly string[] = [], fields: Partial<Ticket> = {}): Ticket {
  return { ref: parseTicketRef(ref), title: ref, url: "", closed: false, status: "new", labels: [], blockedBy: by.map(open), blockersUnread: 0, askBeforeMerge: false, ...fields };
}

function track(tickets: readonly Ticket[], options: { closed?: boolean; paused?: boolean; registered?: boolean } = {}): CountedTrack {
  const parent: Track = { ref: parseTicketRef("o/r#900"), title: "T", url: "", closed: options.closed ?? false, labelled: true, tickets, ticketsTruncated: false, fetchedAt: "" };
  return { track: parent, ...(options.registered === false ? {} : { entry: { switches: { paused: options.paused ?? false } } }) };
}

/** The count of each ref named, over these tracks. */
function countsOf(tracks: readonly CountedTrack[], ...refs: string[]): number[] {
  const counts = waitingCounts(tracks);
  return refs.map((ref) => counts.get(ticketIdentity(parseTicketRef(ref))) ?? 0);
}

const [A, B, C, D, X] = ["o/r#1", "o/r#2", "o/r#3", "o/r#4", "o/r#9"] as const;

describe("waitingCounts", () => {
  it("counts a direct blocker, a chain, and a ticket behind a diamond once", () => {
    expect(countsOf([track([ticket(A), ticket(B, [A])])], A, B)).toEqual([1, 0]);
    expect(countsOf([track([ticket(A), ticket(B, [A]), ticket(C, [B])])], A, B, C)).toEqual([2, 1, 0]);
    expect(countsOf([track([ticket(A), ticket(B, [A]), ticket(C, [A]), ticket(D, [B, C])])], A, B, C, D)).toEqual([3, 1, 1, 0]);
  });

  it("counts across tracks, and follows a chain from one to the other", () => {
    expect(countsOf([track([ticket(A)]), track([ticket("p/q#5", [A])]), track([ticket(C, ["p/q#5"])])], A, "p/q#5")).toEqual([2, 1]);
  });

  it.each(["new", "ready", "working", "review", "held", "done"] as const)("counts an open ticket whose status is %s", (status) => {
    expect(countsOf([track([ticket(A), ticket(B, [A], { status })])], A)).toEqual([1]);
  });

  it("counts nothing for a closed ticket, a paused, closed or unregistered track, or a blocker listed as closed", () => {
    expect(countsOf([track([ticket(B, [A], { closed: true, status: "done" })])], A)).toEqual([0]);
    expect(countsOf([track([ticket(B, [A])], { paused: true })], A)).toEqual([0]);
    expect(countsOf([track([ticket(B, [A])], { closed: true })], A)).toEqual([0]);
    expect(countsOf([track([ticket(B, [A])], { registered: false })], A)).toEqual([0]);
    expect(countsOf([track([ticket(B, [], { blockedBy: [{ ref: parseTicketRef(A), closed: true }] })])], A)).toEqual([0]);
  });

  it("ends a chain at a ticket on a paused track and at an issue on no track", () => {
    // C waits on B, and B waits on A, but B itself does not wait here.
    expect(countsOf([track([ticket(A), ticket(C, [B])]), track([ticket(B, [A])], { paused: true })], A, B)).toEqual([0, 1]);
    // Nothing here says what the issue X waits on.
    expect(countsOf([track([ticket(A), ticket(C, [X])])], A, X)).toEqual([0, 1]);
  });

  it("ends at a cycle, counting each ticket once, and never a ticket for itself", () => {
    expect(countsOf([track([ticket(A, [B, X]), ticket(B, [A]), ticket(X)])], X, A, B)).toEqual([2, 1, 1]);
    expect(countsOf([track([ticket(A, [A])])], A)).toEqual([0]);
    expect(countsOf([track([ticket(A, [A]), ticket(B, [A])])], A)).toEqual([1]);
  });

  it("walks a chain of 1,000 tickets", () => {
    const chain = Array.from({ length: 1000 }, (_, i) => ticket(`o/r#${i + 1}`, i === 0 ? [] : [`o/r#${i}`]));
    expect(countsOf([track(chain)], "o/r#1", "o/r#999", "o/r#1000")).toEqual([999, 1, 0]);
  });

  it("walks 40 stacked diamonds, whose paths double at each layer", () => {
    const layers = Array.from({ length: 40 }, (_, i) => [i * 2 + 1, i * 2 + 2].map((n) => ticket(`o/r#${n}`, i === 0 ? [] : [`o/r#${i * 2 - 1}`, `o/r#${i * 2}`])));
    expect(countsOf([track(layers.flat())], "o/r#1", "o/r#2", "o/r#80")).toEqual([78, 78, 0]);
  });

  it("takes two spellings of one ticket as one", () => {
    expect(countsOf([track([ticket(A), ticket("O/R#2", ["O/R#1"]), ticket(C, ["o/r#2", A])]), track([ticket("o/R#2", [A])])], A, B)).toEqual([2, 1]);
  });
});

describe("claimOrder", () => {
  const counts = new Map([[B, 1], [C, 5]]);
  const urgent = ticket(D, [], { labels: ["Klyro:Urgent"] });

  it("puts urgent first, then the higher count, and keeps the given order on a tie", () => {
    const sorted = [ticket(A), ticket(B), ticket(X), ticket("O/R#3"), urgent].sort(claimOrder(counts));
    expect(sorted.map((t) => t.title)).toEqual([D, "O/R#3", B, A, X]);
    expect(claimOrder(counts)(ticket(A), ticket(X))).toBe(0);
  });
});
