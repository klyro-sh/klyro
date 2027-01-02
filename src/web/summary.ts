import { newestSignals, type RaisedSignal, type Signal, signalText } from "../pipeline/signals.js";
import { changeUrl, parseChangeRef, parseTicketRef, ticketUrl } from "../refs.js";
import {
  type NowView,
  SUMMARY_GROUPS,
  type SummaryGroup,
  type SummaryGroupId,
  type SummaryLink,
  type SummarySlow,
  type SummaryTicket,
  type SummaryTrack,
  type SummaryView,
  TICKET_STATUSES,
  type TicketCard,
  type TicketStatusName,
  type TrackBoard,
  type TrackNamesView,
} from "./shared.js";

/*
 * The summary of how work is going (SPEC.md "API", **Summary**), which
 * `GET /now/summary` answers and `klyro now` prints. It reads no file, no
 * clock and no network, and calls no model.
 */

/** The most signals in `slow`. */
const SLOW_MAX = 5;

/** What a group says after its count, for one ticket and for more. */
const GROUP_WORDS: Readonly<Record<SummaryGroupId, readonly [one: string, more: string]>> = {
  "needs-you": ["needs you", "need you"],
  stuck: ["has no worker at work", "have no worker at work"],
  building: ["being built", "being built"],
  review: ["in review", "in review"],
  "on-hold": ["on hold", "on hold"],
  waits: ["waits for other tickets", "wait for other tickets"],
  "cannot-start": ["cannot start yet", "cannot start yet"],
  ready: ["ready", "ready"],
  "needs-brief": ["needs a brief", "need a brief"],
};

export function summaryOf(
  view: NowView,
  names: TrackNamesView["names"],
  { signals, unread }: { readonly signals: readonly Signal[]; readonly unread: boolean },
): SummaryView {
  const nameOf = new Map(names.map(({ ref, name }) => [ref.toLowerCase(), name]));
  const asking = new Set(view.needsYou.flatMap(({ ticket }) => (ticket === undefined ? [] : [ticket.toLowerCase()])));
  const groupOf = (card: TicketCard, status: OpenStatus): SummaryGroupId =>
    asking.has(card.ref.toLowerCase()) ? "needs-you" : groupByState(card, status, view.sessionsError === undefined);
  // How much of the owner's plan is used leaves the machine only on System > Health, with `remote.full` on.
  const raised = newestSignals(signals).filter(({ kind }) => kind !== "usage-running-out");
  return {
    at: view.at,
    needsYou: view.needsYou,
    slow: raised.slice(0, SLOW_MAX).map(slowOf),
    slowMore: Math.max(0, raised.length - SLOW_MAX),
    ...(unread ? { slowUnread: true as const } : {}),
    tracks: view.tracks.map((board) => trackOf(board, nameOf.get(board.ref.toLowerCase()) ?? board.ref, groupOf)),
    ...(view.sessionsError !== undefined ? { sessionsError: view.sessionsError } : {}),
  };
}

/** Without the process a signal about the computer names: the summary also leaves the machine, and there a signal adds only refs, counts, times and fixed words. */
function slowOf({ process: _process, ...signal }: RaisedSignal): SummarySlow {
  const ticket = linkOrNone(signal.ticket, ticketLink);
  const pr = linkOrNone(signal.pr, (ref) => ({ ref, url: changeUrl(parseChangeRef(ref)) }));
  return { text: signalText(signal), ...(ticket !== undefined ? { ticket } : {}), ...(pr !== undefined ? { pr } : {}), since: new Date(signal.raisedAt).toISOString() };
}

/** The link of a ref; none for an absent ref, or for one that does not parse, which so costs no more than its link. */
function linkOrNone(ref: string | undefined, link: (ref: string) => SummaryLink): SummaryLink | undefined {
  if (ref === undefined) return undefined;
  try {
    return link(ref);
  } catch {
    return undefined;
  }
}

type OpenStatus = Exclude<TicketStatusName, "done">;
const OPEN_STATUSES = TICKET_STATUSES.filter((status): status is OpenStatus => status !== "done");

/** The first group that fits a ticket no item of `needsYou` names. While the sessions could not be listed, nobody knows whether a worker is at work. */
function groupByState(card: TicketCard, status: OpenStatus, sessionsKnown: boolean): SummaryGroupId {
  switch (status) {
    case "working":
      return sessionsKnown && isStuck(card, ["working"]) ? "stuck" : "building";
    case "review":
      // A worker whose pull request is in review has ended its turn.
      return sessionsKnown && isStuck(card, ["working", "idle"]) ? "stuck" : "review";
    case "held":
      return card.readyPull === true ? "review" : "on-hold";
    case "ready":
      if (card.blockers !== undefined) return "waits";
      return card.blocked ? "cannot-start" : "ready";
    case "new":
      return card.blockers !== undefined ? "waits" : "needs-brief";
  }
}

function isStuck({ activity }: TicketCard, fine: readonly string[]): boolean {
  return activity !== undefined && !fine.includes(activity.state);
}

function trackOf(board: TrackBoard, name: string, groupOf: (card: TicketCard, status: OpenStatus) => SummaryGroupId): SummaryTrack {
  const { ref, url, paused, fresh, fetchedAt, error, columns } = board;
  const placed = OPEN_STATUSES.flatMap((status) => columns[status].map((card) => ({ card, group: groupOf(card, status) })));
  const groups = SUMMARY_GROUPS.flatMap((id): SummaryGroup[] => {
    const tickets = placed.filter(({ group }) => group === id).map(({ card }) => ticketOf(card, id));
    const [one, more] = GROUP_WORDS[id];
    return tickets.length === 0 ? [] : [{ id, text: `${tickets.length} ${tickets.length === 1 ? one : more}`, tickets }];
  });
  return { ref, name, url, paused, fresh, ...(fetchedAt !== undefined ? { fetchedAt } : {}), ...(error !== undefined ? { error } : {}), groups };
}

function ticketOf({ ref, url, related = [], blockers }: TicketCard, group: SummaryGroupId): SummaryTicket {
  // An entry without an address names no pull request.
  const pr = related.flatMap(({ kind, label, href }) => (kind === "change" && href !== undefined ? [{ ref: label, url: href }] : []))[0];
  return {
    ref,
    url,
    ...(pr !== undefined ? { pr } : {}),
    ...(group === "waits" && blockers !== undefined ? { waitsFor: waitsForOf(blockers) } : {}),
  };
}

/** A blocker whose ref does not parse counts as one Klyro cannot read. */
function waitsForOf({ open, unread }: NonNullable<TicketCard["blockers"]>): NonNullable<SummaryTicket["waitsFor"]> {
  const links = open.flatMap((ref) => linkOrNone(ref, ticketLink) ?? []);
  return { open: links, unread: unread + open.length - links.length };
}

function ticketLink(ref: string): SummaryLink {
  return { ref, url: ticketUrl(parseTicketRef(ref)) };
}
