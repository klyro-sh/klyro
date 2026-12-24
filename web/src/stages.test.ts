// The Board's stages (views/now/stages.ts): where each card of a track stands, in what order, and what the counts say.
import { describe, expect, it } from "vitest";
import type { NeedItem, NowView, ShippedItem, ShippedView, TicketCard, TicketStatusName, TrackBoard } from "../../src/web/shared";
import { lastMerged, shownAfter, type StageId, stagesOf, trusted, unknownStages } from "./views/now/stages";

const card = (n: number, extra: Partial<TicketCard> = {}): TicketCard => ({ ref: `o/r#${n}`, title: `T${n}`, url: "u", askBeforeMerge: false, blocked: false, urgent: false, ...extra });
const board = (columns: Partial<TrackBoard["columns"]>, extra: Partial<TrackBoard> = {}): TrackBoard => ({
  ref: "o/r#1", title: "t", url: "u", paused: false, requireSignature: false, fresh: true,
  columns: { new: [], ready: [], working: [], review: [], held: [], done: [], ...columns }, ...extra,
});
const need = (n: number): NeedItem => ({ kind: "held", text: "x", ticket: `O/R#${n}` });
const blockers = { open: ["o/r#8"], unread: 0 };
const numbers = (cards: ReadonlyArray<{ place: { card: TicketCard } }>) => cards.map((c) => Number(c.place.card.ref.split("#")[1]));
const stage = (id: StageId, columns: Partial<TrackBoard["columns"]>, needs: readonly number[] = []) => {
  const found = stagesOf(board(columns), needs.map(need)).find((s) => s.id === id);
  if (found === undefined) throw new Error(id);
  return found;
};

describe("the stage of a card", () => {
  const cases: ReadonlyArray<readonly [string, TicketStatusName, Partial<TicketCard>, boolean, string]> = [
    ["ready", "ready", {}, false, "next"],
    ["ready, blocked", "ready", { blocked: true }, false, "next count"],
    ["ready, blocked, needs the owner", "ready", { blocked: true, blockers }, true, "next"],
    ["new", "new", {}, false, "next"],
    ["new with blockers", "new", { blockers }, false, "next count"],
    ["new with blockers, needs the owner", "new", { blockers }, true, "next"],
    // `blocked` is only a ready ticket's: a new one is blocked by its blockers.
    ["new, marked blocked with no blockers", "new", { blocked: true }, false, "next"],
    ["working", "working", { blockers }, false, "building"],
    ["working, needs the owner", "working", {}, true, "building"],
    ["in review", "review", {}, false, "review"],
    ["in review, needs the owner", "review", {}, true, "review"],
    ["held", "held", {}, false, "next count"],
    ["held, needs the owner", "held", {}, true, "review"],
    ["done", "done", {}, false, "shipped count"],
    ["done, needs the owner", "done", {}, true, "shipped"],
  ];
  it.each(cases)("%s: one stage, or behind one count", (_name, status, extra, needs, wanted) => {
    const at = stagesOf(board({ [status]: [card(2, extra)] }), needs ? [need(2)] : []).flatMap((s) => [...s.cards.map(() => s.id as string), ...s.counted.map(() => `${s.id} count`)]);
    expect(at).toEqual([wanted]);
  });

  it("is named and ordered as the page shows it", () => {
    expect(stagesOf(board({}), []).map((s) => [s.id, s.name, s.count])).toEqual([["next", "Up next", undefined], ["building", "Building", undefined], ["review", "In review", undefined], ["shipped", "Shipped", undefined]]);
  });
});

describe("a count", () => {
  const blocked = [card(2, { blocked: true }), card(3, { blocked: true })];
  it.each([
    ["blocked only", { ready: blocked }, "2 blocked"],
    ["on hold only", { held: [card(4)] }, "1 on hold"],
    ["both", { ready: blocked, new: [card(5, { blockers })], held: [card(4)] }, "3 blocked, 1 on hold"],
  ])("says %s", (_name, columns, text) => expect(stage("next", columns).count).toBe(text));

  it("leaves out a held or blocked card that needs the owner, but counts every done one", () => {
    expect(stage("next", { ready: blocked, held: [card(4)] }, [2, 4]).count).toBe("1 blocked");
    const done = stage("shipped", { done: [card(2), card(3), card(4)] }, [3]);
    expect([done.count, numbers(done.cards), numbers(done.counted)]).toEqual(["3 done", [3], [4, 2]]);
  });
});

describe("the order", () => {
  it("has what needs the owner first, then the prioritized, then the board's own, ready before new", () => {
    expect(numbers(stage("next", { ready: [card(2), card(3, { urgent: true })], new: [card(4), card(5), card(6, { urgent: true })] }, [5]).cards)).toEqual([5, 3, 6, 2, 4]);
  });

  it("puts what needs a look before the rest in Building and In review only", () => {
    const cards = [card(2), card(3, { askBeforeMerge: true }), card(4, { blocked: true }), card(5, { activity: { state: "stalled" } }), card(6, { problem: "p" }), card(7, { urgent: true }), card(8)];
    expect(numbers(stage("building", { working: cards }, [8]).cards)).toEqual([8, 7, 6, 5, 4, 3, 2]);
    expect(numbers(stage("review", { review: cards, held: [card(9, { problem: "p" })] }, [8, 9]).cards)).toEqual([9, 8, 7, 6, 5, 4, 3, 2]);
    expect(numbers(stage("next", { ready: [card(2), card(6, { problem: "p" })] }).cards)).toEqual([2, 6]);
  });

  it("has the newest done first, and the blocked before those on hold", () => {
    expect(numbers(stage("shipped", { done: [card(2), card(3), card(4)] }).counted)).toEqual([4, 3, 2]);
    expect(numbers(stage("next", { held: [card(2)], new: [card(3, { blockers })], ready: [card(4, { blocked: true })] }).counted)).toEqual([4, 3, 2]);
  });
});

it("shows five cards first, or all that need the owner, and 20 more with each press", () => {
  const review = Array.from({ length: 45 }, (_, i) => card(i + 10));
  expect([0, 1, 2].map((presses) => shownAfter(stage("review", { review }), presses))).toEqual([5, 25, 45]);
  expect(shownAfter(stage("review", { review }, [10, 11, 12, 13, 14, 40]), 0)).toBe(6);
});

it("knows nothing of a track's stages only with an error and no card", () => {
  expect([board({}, { error: "x" }), board({ done: [card(2)] }, { error: "x" }), board({})].map(unknownStages)).toEqual([true, false, false]);
});

describe("trusted", () => {
  const missing = { kind: "worker-session", label: "Worker session", missing: "no worker running" } as const;
  const live = { kind: "worker-session", label: "w", href: "/sessions?session=w" } as const;
  const change = { kind: "change", label: "PR", missing: "no PR yet" } as const;
  const view: NowView = { at: "2026-12-10T12:00:00Z", needsYou: [], tracks: [board({ working: [card(2, { activity: { state: "no-worker" }, related: [missing, live, change] })], review: [card(3, { activity: { state: "no-worker" } })] })], sessions: [], health: [] };

  it("gives the same view back while the sessions were listed", () => expect(trusted(view)).toBe(view));

  it("drops what nobody knows of the workers when they were not", () => {
    const { columns } = trusted({ ...view, sessionsError: "tmux" }).tracks[0]!;
    expect(columns.working).toEqual([card(2, { related: [live, change] })]);
    expect(columns.review).toEqual([card(3)]);
  });
});

describe("lastMerged", () => {
  const item = (track: string, at: string, extra: Partial<ShippedItem> = {}): ShippedItem => ({ track, at, detail: "merged", ...extra });
  const shipped: ShippedView = {
    days: [{ date: "b", items: [item("o/r#1", "3", { closed: true }), item("o/r#5", "2")] }, { date: "a", items: [item("O/R#1", "1"), item("o/r#1", "0")] }],
    timeZone: "UTC", total: 4,
  };
  it("is the newest item of the track that was not closed without a merge", () => expect(lastMerged(shipped, "o/r#1")).toBe("1"));
  it("is unknown without an answer, without an item, and for a track whose events could not be read", () => {
    expect([lastMerged(undefined, "o/r#1"), lastMerged({} as ShippedView, "o/r#1"), lastMerged(shipped, "o/r#9"), lastMerged({ ...shipped, unread: ["O/R#1"] }, "o/r#1")]).toEqual([undefined, undefined, undefined, undefined]);
  });
});
