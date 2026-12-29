// The Board's stages (views/now/stages.ts): where each card of a track stands, in what order, and what the counts say.
import { describe, expect, it } from "vitest";
import type { NeedItem, NowView, ShippedItem, ShippedView, TicketCard, TicketStatusName, TrackBoard } from "../../src/web/shared";
import { lastMerged, phoneStagesOf, shownAfter, type StageId, stagesOf, trusted, unknownStages } from "./views/now/stages";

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
    ["held with a ready pull request", "held", { readyPull: true }, false, "review"],
    ["held with a ready pull request, needs the owner", "held", { readyPull: true }, true, "review"],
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

  it("has the held ones with a ready pull request last in In review, and leaves them out of the count", () => {
    const ready = Array.from({ length: 7 }, (_, i) => card(i + 10, { readyPull: true }));
    const review = [card(2), card(3)];
    expect(numbers(stage("review", { review, held: ready }).cards)).toEqual([2, 3, 10, 11, 12, 13, 14, 15, 16]);
    expect(stage("next", { review, held: ready }).count).toBeUndefined();
    expect(stage("next", { review, held: [...ready, card(20)] }).count).toBe("1 on hold");
  });

  it("puts the prioritized first among those, and no problem before the others", () => {
    const held = [card(4, { readyPull: true }), card(5, { readyPull: true, problem: "p" }), card(6, { readyPull: true, urgent: true }), card(7, { readyPull: true }), card(8)];
    expect(numbers(stage("review", { review: [card(2), card(3)], held }, [7, 8]).cards)).toEqual([7, 8, 2, 3, 6, 4, 5]);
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
  it("is the newest over several tracks, and unknown when one of them could not be read", () => {
    expect(lastMerged(shipped, "o/r#1", "o/r#5")).toBe("2");
    expect(lastMerged({ ...shipped, unread: ["O/R#1"] }, "o/r#5", "o/r#1")).toBeUndefined();
  });
  it("is unknown without an answer, without an item, and for a track whose events could not be read", () => {
    expect([lastMerged(undefined, "o/r#1"), lastMerged({} as ShippedView, "o/r#1"), lastMerged(shipped, "o/r#9"), lastMerged({ ...shipped, unread: ["O/R#1"] }, "o/r#1")]).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe("a phone's stages", () => {
  const blocked = { blocked: true, blockers };
  const phone = (boards: readonly TrackBoard[], needs: readonly NeedItem[] = []) => phoneStagesOf(boards, needs);
  const at = (stages: ReturnType<typeof phone>) => stages.flatMap((s) => [...s.cards.map(() => s.id as string), ...s.counted.map(() => `${s.id} count`)]);

  it.each<readonly [string, TicketStatusName, Partial<TicketCard>, string]>([
    ["new", "new", {}, "next"],
    ["new, blocked", "new", { blockers }, "next count"],
    ["ready", "ready", {}, "next"],
    ["ready, blocked", "ready", blocked, "next count"],
    ["working", "working", {}, "building"],
    ["working, blocked", "working", blocked, "building"],
    ["in review", "review", {}, "review"],
    ["in review, blocked", "review", blocked, "review"],
    ["held", "held", {}, "held"],
    ["held, blocked", "held", blocked, "held"],
    ["held with a ready pull request", "held", { readyPull: true }, "review"],
    ["done", "done", {}, "shipped count"],
    ["done, blocked", "done", blocked, "shipped count"],
  ])("%s: stands once, and in the first stage alone when it needs the owner", (_name, status, extra, wanted) => {
    const boards = [board({ [status]: [card(2, extra)] })];
    expect(at(phone(boards))).toEqual([wanted]);
    expect(at(phone(boards, [need(2)]))).toEqual(["needs"]);
  });

  it("stand in the page's order, without those that have no card and no count", () => {
    const all = board({ new: [card(2)], ready: [card(3)], working: [card(4)], review: [card(5)], held: [card(6)], done: [card(7)] });
    expect(phone([all], [need(2)]).map((s) => s.name)).toEqual(["Needs you", "Building", "In review", "Up next", "On hold", "Shipped"]);
    expect(phone([board({ ready: [card(3, blocked)] })]).map((s) => [s.id, s.cards.length, s.count])).toEqual([["next", 0, "1 blocked"]]);
    expect(phone([board({})])).toEqual([]);
  });

  it("have the held ones with a ready pull request last in In review, over all tracks", () => {
    const one = board({ review: [card(2)], held: [card(3, { readyPull: true }), card(4, { readyPull: true }), card(5, { readyPull: true, problem: "p" })] });
    const two = board({ review: [card(12)], held: [card(13, { readyPull: true, urgent: true })] }, { ref: "o/r#5" });
    const stages = phone([one, two], [need(4)]);
    expect(stages.map((s) => [s.id, numbers(s.cards)])).toEqual([["needs", [4]], ["review", [2, 12, 13, 3, 5]]]);
  });

  it("have the longest waiting first, from any column, and those without a time last", () => {
    const times = [undefined, "2026-12-10T09:00:00Z", "2026-12-10T11:00:00Z", "2026-12-10T08:00:00Z", undefined, "2026-12-10T10:00:00Z", "2026-12-10T07:00:00Z"];
    const needs = times.map((since, i) => ({ ...need(i + 2), ...(since === undefined ? {} : { since }) }));
    const [first, ...rest] = phone([board({ new: [card(2)], ready: [card(3, blocked)], working: [card(4)], review: [card(5)] }), board({ held: [card(6)], done: [card(7), card(8, { urgent: true })] }, { ref: "o/r#5" })], needs);
    expect(numbers(first!.cards)).toEqual([8, 5, 3, 7, 4, 2, 6]);
    expect(shownAfter(first!, 0)).toBe(7);
    // A done one is counted, but is not listed behind its count.
    expect(rest.map((s) => [s.id, s.count, s.counted.length])).toEqual([["shipped", "2 done", 0]]);
  });

  it("order the cards over all tracks together", () => {
    const busy = board({ ready: Array.from({ length: 10 }, (_, i) => card(i + 10)), new: [card(30), card(31, blocked)], working: [card(40), card(41, { askBeforeMerge: true })], done: [card(50), card(51)] });
    const other = board(
      { ready: [card(20), card(21, { urgent: true }), card(22, blocked)], new: [card(32, { urgent: true }), card(33, { ...blocked, urgent: true })], working: [card(42, { problem: "p" }), card(43, { urgent: true })], done: [card(52), card(53, { urgent: true }), card(54)] },
      { ref: "o/r#5" },
    );
    const stages = phone([busy, other]);
    const by = (id: StageId) => stages.find((s) => s.id === id)!;
    expect(numbers(by("next").cards)).toEqual([21, 32, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 30]);
    expect([by("next").count, numbers(by("next").counted)]).toEqual(["3 blocked", [33, 22, 31]]);
    expect(numbers(by("building").cards)).toEqual([43, 42, 41, 40]);
    expect([by("shipped").count, numbers(by("shipped").counted)]).toEqual(["5 done", [53, 51, 50, 54, 52]]);
  });
});
