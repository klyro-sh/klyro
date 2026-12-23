import type { NewEvent } from "../events/bus.js";
import { formatTicketRef, type TicketRef, ticketIdentity } from "../refs.js";
import { safeText } from "../text.js";
import type { Blocker, Ticket, Track } from "../tickets/model.js";
import { isUrgent } from "../tracker/marks.js";
import { waitingCounts } from "../tracks/claim-order.js";
import type { TrackEntry } from "../tracks/registry.js";

/**
 * The two waits a manager is told about: its ticket without a brief that holds
 * up others, and its held ticket whose last open blocker closed (SPEC.md
 * "Pipeline"). Plain code over the tracks a clerk run read anyway. What it
 * remembers is in `sent`, so clerk.json has no field an older Klyro refuses.
 */

/** In `sent` while the manager knows that this `new` ticket holds up others. */
const UNBRIEFED = "blocker-unbriefed:";
/** In `sent` while this held ticket waits, or its event waits for its track to be resumed: when a run last saw it so. */
const HELD_WAITS = "held-waits:";

/** The most blockers a detail names. */
const NAMED_BLOCKERS = 5;

/** A registered track as this run read it fresh. */
export interface FreshTrack {
  readonly entry: Pick<TrackEntry, "ref" | "switches">;
  readonly track: Track;
}

export interface BlockerPass {
  /** The tracks this run read fresh, in the registry's order, paused ones included. */
  readonly tracks: readonly FreshTrack[];
  /** Whether `tracks` holds every registered track: only then does a ticket nothing waits on count as such. */
  readonly everyTrack: boolean;
  /** Whether the clerk itself holds the ticket for a merge answer, or did when the run started. */
  readonly clerkHolds: (ticket: TicketRef) => boolean;
  readonly now: number;
}

/** The events now due, by the track whose manager gets them. Updates the two kinds of keys in `sent`. */
export function blockerEvents(sent: Record<string, number>, pass: BlockerPass): Map<string, NewEvent[]> {
  const { tracks, now } = pass;
  const due = new Map<string, NewEvent[]>();
  const counts = waitingCounts(tracks);
  /** Tickets whose UNBRIEFED key stays, though nothing may count as waiting on them. */
  const keep = new Set<string>();
  for (const { entry, track } of tracks) {
    const name = formatTicketRef(entry.ref);
    const paused = isIdle({ entry, track });
    const tell = (type: NewEvent["type"], ticket: Ticket, detail: string) => {
      due.set(name, [...(due.get(name) ?? []), { type, ticket: formatTicketRef(ticket.ref), detail }]);
    };
    for (const ticket of track.tickets) {
      const id = ticketIdentity(ticket.ref);
      const [told, waits] = [`${UNBRIEFED}${id}`, `${HELD_WAITS}${id}`];
      if (!ticket.closed && ticket.statusProblem !== undefined) {
        // Its status is a guess: remember what was known until the labels are fixed.
        for (const key of [told, waits]) if (sent[key] !== undefined) sent[key] = now;
        keep.add(id);
        continue;
      }

      const count = counts.get(id) ?? 0;
      if (ticket.closed || ticket.status !== "new") delete sent[told];
      else if (paused) keep.add(id);
      else if (count > 0 && !isUrgent(ticket) && sent[told] === undefined) {
        sent[told] = now;
        tell("blocker-unbriefed", ticket, unbriefedDetail(ticket, count, tracks));
      }

      if (ticket.closed || ticket.status !== "held" || !hasBlocker(ticket) || pass.clerkHolds(ticket.ref)) delete sent[waits];
      else if (isBlocked(ticket)) sent[waits] = now;
      else if (sent[waits] !== undefined) {
        if (paused) sent[waits] = now;
        else {
          delete sent[waits];
          tell("held-unblocked", ticket, unblockedDetail(ticket));
        }
      }
    }
  }
  if (pass.everyTrack) {
    for (const key of Object.keys(sent)) {
      if (!key.startsWith(UNBRIEFED)) continue;
      const id = key.slice(UNBRIEFED.length);
      if (!counts.has(id) && !keep.has(id)) delete sent[key];
    }
  }
  return due;
}

/** No manager works on it, and its tickets wait for nothing, by the rule of `waitingCounts`. */
function isIdle({ entry, track }: FreshTrack): boolean {
  return entry.switches.paused || track.closed;
}

/** A blocker Klyro cannot read is one too: it was not removed. */
function hasBlocker(ticket: Ticket): boolean {
  return ticket.blockedBy.length > 0 || ticket.blockersUnread > 0;
}

function isBlocked(ticket: Ticket): boolean {
  return ticket.blockersUnread > 0 || ticket.blockedBy.some((b) => !b.closed);
}

const shown = (ref: TicketRef): string => safeText(formatTicketRef(ref));

function unbriefedDetail(ticket: Ticket, count: number, tracks: readonly FreshTrack[]): string {
  const waiter = firstWaiter(ticketIdentity(ticket.ref), tracks);
  const blocks = waiter === undefined ? "" : ` and blocks ${shown(waiter.ticket)} on track ${shown(waiter.track)}`;
  const waiting = count === 1 ? "1 open ticket waits on it" : `${count} open tickets wait on it`;
  return `${shown(ticket.ref)} has no brief yet${blocks}; ${waiting}. Brief it before tickets that are not urgent`;
}

/** The first ticket that waits directly on `blocker` as `waitingCounts` counts it, other than itself. */
function firstWaiter(blocker: string, tracks: readonly FreshTrack[]): { readonly ticket: TicketRef; readonly track: TicketRef } | undefined {
  const waitsOnIt = (b: Blocker): boolean => !b.closed && ticketIdentity(b.ref) === blocker;
  for (const fresh of tracks) {
    if (isIdle(fresh)) continue;
    const ticket = fresh.track.tickets.find((t) => !t.closed && ticketIdentity(t.ref) !== blocker && t.blockedBy.some(waitsOnIt));
    if (ticket !== undefined) return { ticket: ticket.ref, track: fresh.entry.ref };
  }
  return undefined;
}

function unblockedDetail(ticket: Ticket): string {
  const named = ticket.blockedBy.slice(0, NAMED_BLOCKERS).map((b) => shown(b.ref)).join(", ");
  const more = ticket.blockedBy.length - NAMED_BLOCKERS;
  return `${shown(ticket.ref)} is held and nothing blocks it any more: ${named}${more > 0 ? ` and ${more} more` : ""} closed. Set it back to ready, or to review when it has a PR, or record why it stays held`;
}
