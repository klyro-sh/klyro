// What the board says of a ticket, on its card and in its panel, in fixed words and without React. No model writes them.
import { type ChangeRef, changeRepo, changeRepoKey, changeShortId, formatChangeRef, parseChangeRef, parseTicketRef, type TicketRef, ticketRepo, ticketRepoKey, ticketShortId } from "../../../../src/refs";
import { blockersText, heldBlockersText } from "../../../../src/tickets/priority-text";
import { type ActivityJson, activityState, activityText, type NeedItem, type TicketCard, type TicketStatusName, type TrackBoard, type TriagePull } from "../../../../src/web/shared";
import { timeOf } from "../../by-day";
import { byTime } from "../../by-time";
import { type DayPlace, dayOf } from "../../day";

/** A ticket where the board has it: its card, the column it is in and the track. */
export interface Place {
  readonly card: TicketCard;
  readonly status: TicketStatusName;
  readonly board: TrackBoard;
}

/** Refs are compared ignoring case: GitHub does. */
export const sameRef = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The short numbers a card shows, in words; one that is not known is absent. */
export interface CardNumbers {
  readonly issue?: string;
  readonly pull?: string;
}

/** A ref as `parse` reads it, or undefined for a text that is none: a card shows without its number then. */
function read<T>(parse: (text: string) => T, text: string): T | undefined {
  try {
    return parse(text);
  } catch {
    return undefined;
  }
}

/** A pull request's ref in the one form Klyro writes. The parser takes an issue's link too, which names no pull request. */
export function readPull(text: string): ChangeRef | undefined {
  const ref = read(parseChangeRef, text);
  return ref !== undefined && formatChangeRef(ref) === text ? ref : undefined;
}

/** `#12`, or `website#12` where the repository must be named, without its owner. */
const numbered = (id: string, repo: string | undefined) => `${repo === undefined ? "" : repo.slice(repo.indexOf("/") + 1)}#${id}`;

const pullText = (ref: ChangeRef, named: boolean) => `PR ${numbered(changeShortId(ref), named ? changeRepo(ref) : undefined)}`;

function issueText(ref: TicketRef, track: string): string {
  // A Linear key says by itself which issue it is.
  if (ref.provider === "linear") return `Issue ${ticketShortId(ref)}`;
  const own = read(parseTicketRef, track);
  const named = own === undefined || ticketRepoKey(own) !== ticketRepoKey(ref);
  return `Issue ${numbered(ticketShortId(ref), named ? ticketRepo(ref) : undefined)}`;
}

/** A ticket's ref and that of the pull request Klyro knows for it, each only where it can be read. Without the first there is no second. */
export function refsOf(card: Pick<TicketCard, "ref" | "related">): { readonly ticket?: TicketRef; readonly pull?: ChangeRef } {
  const ticket = read(parseTicketRef, card.ref);
  if (ticket === undefined) return {};
  const label = card.related?.find((entry) => entry.kind === "change" && entry.href !== undefined)?.label;
  const pull = label === undefined ? undefined : readPull(label);
  return { ticket, ...(pull !== undefined ? { pull } : {}) };
}

/**
 * The numbers of a ticket and of the pull request Klyro knows for it. Each
 * names its repository only where that is another one: the issue's than its
 * track's, the pull request's than its ticket's.
 */
export function numbersOf({ card, board }: Pick<Place, "card" | "board">): CardNumbers {
  const { ticket, pull } = refsOf(card);
  if (ticket === undefined) return {};
  return {
    issue: issueText(ticket, board.ref),
    ...(pull !== undefined ? { pull: pullText(pull, changeRepoKey(pull) !== ticketRepoKey(ticket)) } : {}),
  };
}

/** The number of each of the triage's pull requests, in their order; all name their repository once two of them differ in it. */
export function pullNumbers(pulls: readonly Pick<TriagePull, "ref">[]): (string | undefined)[] {
  const refs = pulls.map(({ ref }) => readPull(ref));
  const repos = new Set(refs.flatMap((ref) => (ref === undefined ? [] : [changeRepoKey(ref)])));
  return refs.map((ref) => (ref === undefined ? undefined : pullText(ref, repos.size > 1)));
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const sentence = (text: string) => (/[.!?…]$/.test(text) ? capital(text) : `${capital(text)}.`);

/** Why a ticket cannot start yet, or undefined when no blocker holds it. */
const waitsFor = ({ blockers }: TicketCard) => (blockers === undefined ? undefined : blockersText(blockers.open, blockers.unread));

/** What a held ticket waits for, or undefined when no blocker is known. */
const heldFor = ({ blockers }: TicketCard) => (blockers === undefined ? undefined : heldBlockersText(blockers.open, blockers.unread));

/** How a worker's activity reads: `activityState` on a card, `activityText`, with the whole question or error, in the open ticket. */
type ActivityWords = (activity: ActivityJson, now: number) => string;

/** What a ticket's worker does, where that says more than its column. In review an ended turn is the rule. */
function workerState({ activity }: TicketCard, status: TicketStatusName, now: number, words: ActivityWords): string | undefined {
  if (activity === undefined || activity.state === "working") return undefined;
  if (status !== "working" && (status !== "review" || activity.state === "idle")) return undefined;
  return capital(words(activity, now));
}

/** When a hold should be over, in the reader's time, with the date when it is not today. */
function untilText(until: string, now: number, dayPlace: DayPlace | undefined): string {
  const day = dayOf(until, new Date(now), dayPlace);
  return `until ${day === "today" ? "" : `${day}, `}${timeOf(until, dayPlace)}${Date.parse(until) <= now ? " (passed)" : ""}`;
}

/** What a manager said of its hold. */
function holdText({ reason, until }: NonNullable<TicketCard["hold"]>, now: number, dayPlace: DayPlace | undefined): string {
  const time = until === undefined ? undefined : untilText(until, now, dayPlace);
  if (reason === undefined) return time === undefined ? "On hold" : `On hold ${time}`;
  return `On hold: ${reason}${time === undefined ? "" : `, ${time}`}`;
}

/** Where a ticket stands, with its worker's activity in `words`. */
function stateIn(words: ActivityWords, { card, status }: Pick<Place, "card" | "status">, now: number, dayPlace: DayPlace | undefined): string {
  if (card.problem !== undefined) return card.problem;
  const worker = workerState(card, status, now, words);
  if (worker !== undefined) return worker;
  switch (status) {
    case "new":
      return "Needs a brief";
    case "ready":
      if (waitsFor(card) !== undefined) return "Waits for other tickets";
      return card.blocked ? "Cannot start yet" : "Ready";
    case "working":
      return "Building";
    case "review":
      return "In review";
    case "held":
      if (card.heldReason !== undefined) return capital(card.heldReason);
      if (card.hold !== undefined) return holdText(card.hold, now, dayPlace);
      return heldFor(card) === undefined ? "On hold" : "On hold, waits for other tickets";
    case "done":
      return "Done";
  }
}

/** Where a ticket stands, in a few words for its card. `dayPlace` is the reader's own when left out. */
export function ticketState(place: Pick<Place, "card" | "status">, now: number, dayPlace?: DayPlace): string {
  return stateIn(activityState, place, now, dayPlace);
}

/** A ticket's status in words, for the row that changes it. */
export const STATUS_WORDS: Readonly<Record<TicketStatusName, string>> = { new: "New", ready: "Ready", working: "Working", review: "In review", held: "On hold", done: "Done" };

/** The entry of `needsYou` that asks the owner about a ticket: a decision before any other, then the oldest. */
export function entryFor(needsYou: readonly NeedItem[], ref: string): NeedItem | undefined {
  const own = needsYou.filter((e) => e.ticket !== undefined && sameRef(e.ticket, ref));
  return own.sort((a, b) => Number(b.kind === "decision") - Number(a.kind === "decision") || byTime(a.since, b.since))[0];
}

/** What comes next for a ticket; undefined where the board has nothing to add. */
function nextStep({ card, status, board }: Place, entry: NeedItem | undefined): string | undefined {
  if (entry !== undefined) return entry.title ?? entry.text;
  if (card.problem !== undefined) return undefined;
  if (board.paused && (status === "new" || status === "ready" || status === "working")) return "Its track is paused.";
  switch (status) {
    case "new":
      return waitsFor(card) ?? "Its manager writes the brief.";
    case "ready":
      return waitsFor(card) ?? (card.blocked ? undefined : "Klyro starts it when a worker is free and its brief is reviewed.");
    case "review":
      // The answer does not say whether the track merges by itself, so nothing here promises a merge.
      return "Its checks and its review come first.";
    case "held":
      if (card.heldReason !== undefined) return undefined;
      return heldFor(card) ?? (card.hold === undefined ? "The board cannot say why." : undefined);
    case "working":
    case "done":
      return undefined;
  }
}

/** Where an open ticket stands and what comes next, in sentences. */
export function standing(place: Place, entry: NeedItem | undefined, now: number, dayPlace?: DayPlace): string {
  const { card, status } = place;
  return [
    card.urgent ? "Prioritized." : undefined,
    sentence(stateIn(activityText, place, now, dayPlace)),
    nextStep(place, entry),
    card.askBeforeMerge && status !== "done" && entry === undefined ? "Klyro merges it only with your go-ahead." : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(" ");
}
