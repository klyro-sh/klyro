// Which tickets of a track stand in which stage of the Board, in what order, and what its counts say. Without React.
import { type NeedItem, type NowView, type ShippedView, TICKET_STATUSES, type TicketCard, type TicketStatusName, type TrackBoard } from "../../../../src/web/shared";
import { byTime } from "../../by-time";
import { entryFor, type Place, sameRef } from "./ticket-state";

/** A stage shows this many cards at first, and always all that need the owner. */
export const FIRST_SHOWN = 5;
/** "N more" shows this many further cards, and a count opens this many. */
export const NEXT_SHOWN = 20;

/** A card in a stage, with what asks the owner about it. */
export interface StageCard {
  readonly place: Place;
  readonly entry: NeedItem | undefined;
}

/** "needs" and "held" are a phone's only. */
export type StageId = "needs" | "next" | "building" | "review" | "held" | "shipped";

export interface Stage {
  readonly id: StageId;
  readonly name: string;
  readonly cards: readonly StageCard[];
  /** What the stage's count says; undefined where it counts nothing. */
  readonly count: string | undefined;
  /** The cards behind the count. */
  readonly counted: readonly StageCard[];
}

/** A card whose worker is anything but working: waiting, idle, retrying, stalled, quiet or missing. */
function stuck(card: TicketCard): boolean {
  return card.activity !== undefined && card.activity.state !== "working";
}

/** A problem first, then a stuck worker, then blocked, then asks before merge; otherwise the board's own order. */
function needsLook(card: TicketCard): number {
  if (card.problem !== undefined) return 0;
  if (stuck(card)) return 1;
  if (card.blocked) return 2;
  if (card.askBeforeMerge) return 3;
  return 4;
}

const needsOwner = (c: StageCard) => c.entry !== undefined;
/** A held ticket whose finished pull request waits its turn. */
const waitsReady = (c: StageCard) => c.place.card.readyPull === true;
/** A ready ticket that cannot start, or a new one that waits for others. */
const isBlocked = ({ place: { card, status } }: StageCard) => (status === "ready" ? card.blocked : status === "new" && card.blockers !== undefined);

/** The cards that need the owner first, then the prioritized ones, then by `look`; equal ones keep their order. */
function inOrder(cards: readonly StageCard[], look: (card: TicketCard) => number = () => 0): readonly StageCard[] {
  return [...cards].sort(
    (a, b) => Number(needsOwner(b)) - Number(needsOwner(a)) || Number(b.place.card.urgent) - Number(a.place.card.urgent) || look(a.place.card) - look(b.place.card),
  );
}

/** A track's cards of one column, each with what asks the owner about it. */
const columnOf = (board: TrackBoard, status: TicketStatusName, needsYou: readonly NeedItem[]): readonly StageCard[] =>
  board.columns[status].map((card) => ({ place: { card, status, board }, entry: entryFor(needsYou, card.ref) }));

/** The four stages of a track, in the order they are shown. */
export function stagesOf(board: TrackBoard, needsYou: readonly NeedItem[]): readonly Stage[] {
  const column = (status: TicketStatusName) => columnOf(board, status, needsYou);
  const waiting = [...column("ready"), ...column("new")];
  const behind = (c: StageCard) => isBlocked(c) && !needsOwner(c);
  const blocked = waiting.filter(behind);
  const held = column("held");
  const others = held.filter((c) => !needsOwner(c));
  const onHold = others.filter((c) => !waitsReady(c));
  // The tracker's order has the oldest first.
  const done = [...column("done")].reverse();
  const waits = [blocked.length > 0 ? `${blocked.length} blocked` : undefined, onHold.length > 0 ? `${onHold.length} on hold` : undefined].filter((part) => part !== undefined);
  return [
    { id: "next", name: "Up next", cards: inOrder(waiting.filter((c) => !behind(c))), count: waits.length > 0 ? waits.join(", ") : undefined, counted: [...blocked, ...onHold] },
    { id: "building", name: "Building", cards: inOrder(column("working"), needsLook), count: undefined, counted: [] },
    // The clerk puts a ticket on hold as it asks about its merge. The held ones that only wait their turn come last.
    { id: "review", name: "In review", cards: [...inOrder([...column("review"), ...held.filter(needsOwner)], needsLook), ...inOrder(others.filter(waitsReady))], count: undefined, counted: [] },
    { id: "shipped", name: "Shipped", cards: inOrder(done.filter(needsOwner)), count: done.length > 0 ? `${done.length} done` : undefined, counted: inOrder(done.filter((c) => !needsOwner(c))) },
  ];
}

/**
 * A phone's stages, over all of `boards` together, without those that have no card and no count. What needs the owner
 * stands in the first stage alone, whatever its column.
 */
export function phoneStagesOf(boards: readonly TrackBoard[], needsYou: readonly NeedItem[]): readonly Stage[] {
  const all = (status: TicketStatusName) => boards.flatMap((board) => columnOf(board, status, needsYou));
  const others = (status: TicketStatusName) => all(status).filter((c) => !needsOwner(c));
  const asking = boards.flatMap((board) => TICKET_STATUSES.flatMap((status) => columnOf(board, status, needsYou))).filter(needsOwner);
  // Every ready one stands before any new one, also behind the count.
  const waiting = [...others("ready"), ...others("new")];
  const blocked = waiting.filter(isBlocked);
  const held = others("held");
  const done = boards.flatMap((board) => [...columnOf(board, "done", needsYou)].reverse());
  const uncounted = { count: undefined, counted: [] };
  const stages: readonly Stage[] = [
    { id: "needs", name: "Needs you", cards: asking.sort((a, b) => byTime(a.entry?.since, b.entry?.since)), ...uncounted },
    { id: "building", name: "Building", cards: inOrder(others("working"), needsLook), ...uncounted },
    { id: "review", name: "In review", cards: [...inOrder(others("review"), needsLook), ...inOrder(held.filter(waitsReady))], ...uncounted },
    { id: "next", name: "Up next", cards: inOrder(waiting.filter((c) => !isBlocked(c))), count: blocked.length > 0 ? `${blocked.length} blocked` : undefined, counted: inOrder(blocked) },
    { id: "held", name: "On hold", cards: inOrder(held.filter((c) => !waitsReady(c))), ...uncounted },
    { id: "shipped", name: "Shipped", cards: [], count: done.length > 0 ? `${done.length} done` : undefined, counted: inOrder(done.filter((c) => !needsOwner(c))) },
  ];
  return stages.filter((stage) => stage.cards.length > 0 || stage.count !== undefined);
}

/** How many cards of a stage show after `presses` of "N more". */
export function shownAfter(stage: Stage, presses: number): number {
  return Math.max(FIRST_SHOWN, stage.cards.filter(needsOwner).length) + presses * NEXT_SHOWN;
}

/** Whether nothing is known of a track's tickets: it could not be read, and no earlier copy has a card. */
export function unknownStages(board: TrackBoard): boolean {
  return board.error !== undefined && TICKET_STATUSES.every((status) => board.columns[status].length === 0);
}

/**
 * The view as it can be trusted. While the sessions could not be listed the server calls every worker missing, which
 * nobody knows: then no card says what its worker does, and none names a missing session.
 */
export function trusted(view: NowView): NowView {
  if (view.sessionsError === undefined) return view;
  const clean = ({ activity: _unknown, ...card }: TicketCard): TicketCard =>
    card.related === undefined ? card : { ...card, related: card.related.filter((link) => link.kind !== "worker-session" || link.href !== undefined) };
  return {
    ...view,
    tracks: view.tracks.map((track) => {
      const { new: created, ready, working, review, held, done } = track.columns;
      return {
        ...track,
        columns: { new: created.map(clean), ready: ready.map(clean), working: working.map(clean), review: review.map(clean), held: held.map(clean), done: done.map(clean) },
      };
    }),
  };
}

/** When any of these tracks last merged something, from the Shipped page's answer; undefined when that does not say, or could not read one of them. */
export function lastMerged(shipped: ShippedView | undefined, ...tracks: readonly string[]): string | undefined {
  const among = (ref: string) => tracks.some((track) => sameRef(ref, track));
  if (shipped?.unread?.some(among)) return undefined;
  // The server sends the newest first.
  return (shipped?.days ?? []).flatMap((day) => day.items).find((item) => item.closed !== true && among(item.track))?.at;
}
