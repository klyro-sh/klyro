// Which tickets of a track stand in which stage of the Board, in what order, and what its counts say. Without React.
import { type NeedItem, type NowView, type ShippedView, TICKET_STATUSES, type TicketCard, type TicketStatusName, type TrackBoard } from "../../../../src/web/shared";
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

export type StageId = "next" | "building" | "review" | "shipped";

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
/** A ready ticket that cannot start, or a new one that waits for others. */
const isBlocked = ({ place: { card, status } }: StageCard) => (status === "ready" ? card.blocked : status === "new" && card.blockers !== undefined);

/** The cards that need the owner first, then the prioritized ones, then by `look`; equal ones keep their order. */
function inOrder(cards: readonly StageCard[], look: (card: TicketCard) => number = () => 0): readonly StageCard[] {
  return [...cards].sort(
    (a, b) => Number(needsOwner(b)) - Number(needsOwner(a)) || Number(b.place.card.urgent) - Number(a.place.card.urgent) || look(a.place.card) - look(b.place.card),
  );
}

/** The four stages of a track, in the order they are shown. */
export function stagesOf(board: TrackBoard, needsYou: readonly NeedItem[]): readonly Stage[] {
  const column = (status: TicketStatusName): readonly StageCard[] => board.columns[status].map((card) => ({ place: { card, status, board }, entry: entryFor(needsYou, card.ref) }));
  const waiting = [...column("ready"), ...column("new")];
  const behind = (c: StageCard) => isBlocked(c) && !needsOwner(c);
  const blocked = waiting.filter(behind);
  const held = column("held");
  const onHold = held.filter((c) => !needsOwner(c));
  // The tracker's order has the oldest first.
  const done = [...column("done")].reverse();
  const waits = [blocked.length > 0 ? `${blocked.length} blocked` : undefined, onHold.length > 0 ? `${onHold.length} on hold` : undefined].filter((part) => part !== undefined);
  return [
    { id: "next", name: "Up next", cards: inOrder(waiting.filter((c) => !behind(c))), count: waits.length > 0 ? waits.join(", ") : undefined, counted: [...blocked, ...onHold] },
    { id: "building", name: "Building", cards: inOrder(column("working"), needsLook), count: undefined, counted: [] },
    // The clerk puts a ticket on hold as it asks about its merge.
    { id: "review", name: "In review", cards: inOrder([...column("review"), ...held.filter(needsOwner)], needsLook), count: undefined, counted: [] },
    { id: "shipped", name: "Shipped", cards: inOrder(done.filter(needsOwner)), count: done.length > 0 ? `${done.length} done` : undefined, counted: inOrder(done.filter((c) => !needsOwner(c))) },
  ];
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

/** When a track last merged something, from the Shipped page's answer; undefined when that does not say. */
export function lastMerged(shipped: ShippedView | undefined, track: string): string | undefined {
  if (shipped?.unread?.some((ref) => sameRef(ref, track))) return undefined;
  // The server sends the newest first.
  return (shipped?.days ?? []).flatMap((day) => day.items).find((item) => item.closed !== true && sameRef(item.track, track))?.at;
}
