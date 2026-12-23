import { ticketIdentity } from "../refs.js";
import type { Ticket, Track } from "../tickets/model.js";
import { isUrgent } from "../tracker/marks.js";

/** A track to count over. Without an `entry` it is not registered here, so its tickets count nothing. */
export interface CountedTrack {
  readonly entry?: { readonly switches: { readonly paused: boolean } };
  readonly track: Track;
}

/**
 * How many distinct open tickets wait on each blocker, directly or through a
 * chain of "blocked by" dependencies, by `ticketIdentity`; a ticket nothing
 * waits on is left out. Only an open ticket on a registered, unpaused, open
 * track waits, and a chain ends at any other. The caller passes only the
 * tracks that may count: the runner leaves out one it could not read fresh.
 */
export function waitingCounts(tracks: Iterable<CountedTrack>): ReadonlyMap<string, number> {
  /** The tickets that wait directly on each blocker. */
  const waiters = new Map<string, Set<string>>();
  for (const { entry, track } of tracks) {
    if (entry === undefined || entry.switches.paused || track.closed) continue;
    for (const ticket of track.tickets) {
      if (ticket.closed) continue;
      for (const blocker of ticket.blockedBy) {
        if (blocker.closed) continue;
        const key = ticketIdentity(blocker.ref);
        const direct = waiters.get(key) ?? new Set<string>();
        waiters.set(key, direct.add(ticketIdentity(ticket.ref)));
      }
    }
  }
  const counts = new Map<string, number>();
  for (const blocker of waiters.keys()) {
    // A Set also walks what is added while it is walked, so each ticket is visited once: cycles end, and no chain is too deep.
    const seen = new Set([blocker]);
    for (const key of seen) for (const waiter of waiters.get(key) ?? []) seen.add(waiter);
    if (seen.size > 1) counts.set(blocker, seen.size - 1);
  }
  return counts;
}

/**
 * The order tickets are claimed in: urgent first, then the one more tickets
 * wait on (`waitingCounts`). It gives 0 on a tie, so callers use a stable
 * sort and keep their own order as the last word.
 */
export function claimOrder(counts: ReadonlyMap<string, number>): (a: Ticket, b: Ticket) => number {
  const count = (ticket: Ticket): number => counts.get(ticketIdentity(ticket.ref)) ?? 0;
  return (a, b) => Number(isUrgent(b)) - Number(isUrgent(a)) || count(b) - count(a);
}
