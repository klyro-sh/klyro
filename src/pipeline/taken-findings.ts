import type { Clock } from "../clock.js";
import type { EventBus, KlyroEvent } from "../events/bus.js";
import { FindingStore, namesTicket, type Settlement, type TakenLink } from "../findings.js";
import { formatTicketRef, type TicketRef } from "../refs.js";
import type { Ticket } from "../tickets/model.js";
import type { ClerkState } from "./state.js";

/**
 * How the clerk ends the link of a finding that a ticket took in (`klyro
 * finding take`; SPEC.md "Findings"): the finding is fixed once the ticket's PR
 * merged, and open again once the ticket closed without a merge. Plain code
 * over what the run read anyway. It goes by ids, refs and dates, and never
 * reads or prints a finding's text.
 */

/** A finding's link as it was before the run read the track. */
export interface FindingLink {
  readonly id: string;
  readonly taken: TakenLink;
}

/** What one clerk run knows of a track it read fresh and followed. */
export interface FollowedTrack {
  readonly ref: TicketRef;
  readonly tickets: readonly Ticket[];
  /** The PR that finished each ticket on this run, keyed by the lowercased ticket. */
  readonly merged: ReadonlyMap<string, string>;
  /** The lowercased tickets whose PRs this run read and found neither open nor merged. */
  readonly unmerged: ReadonlySet<string>;
  /** Whether the clerk still had something to do for the ticket when the run began. */
  readonly needed: (ticket: Ticket) => boolean;
  /** The events not written yet, of every track. */
  readonly outbox: ClerkState["outbox"];
}

export interface TakenFindingsDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  readonly events: Pick<EventBus, "read">;
  readonly dryRun: boolean;
  readonly act: (line: string) => void;
  readonly note: (line: string) => void;
}

/** One clerk run's look at the links. After a failure it leaves the rest of them to the next run. */
export class TakenFindings {
  private readonly store: FindingStore;
  private failed = false;

  constructor(private readonly deps: TakenFindingsDeps) {
    this.store = new FindingStore(deps);
  }

  /** The links there are now. Read once, before the first track is, so a link made later waits for the next run. */
  async links(): Promise<FindingLink[]> {
    return this.guarded([], async () => (await this.store.list()).flatMap(({ id, taken }) => (taken === undefined ? [] : [{ id, taken }])));
  }

  /** Ends the links of the track's tickets that merged or closed. */
  async settle(links: readonly FindingLink[], track: FollowedTrack): Promise<void> {
    await this.guarded(undefined, async () => {
      const mergedNow = (ticket: Ticket) => track.merged.has(formatTicketRef(ticket.ref).toLowerCase());
      // An open ticket that this run did not merge changes nothing, so it costs no read of the log.
      const ended = links.flatMap((link) => {
        const ticket = track.tickets.find((t) => namesTicket(link.taken.ticket, t.ref));
        return ticket !== undefined && (ticket.closed || mergedNow(ticket)) ? [{ link, ticket }] : [];
      });
      if (ended.length === 0) return;
      // A merge of this run needs no log, so one that cannot be read does not hold it back.
      const events = ended.every(({ ticket }) => mergedNow(ticket)) ? [] : await this.deps.events.read(track.ref);
      const settlements = ended.flatMap(({ link, ticket }): Settlement[] => {
        const pr = mergedPull(link.taken, ticket, track, events);
        if (pr !== undefined) return [{ ...link, pr }];
        return closedUnmerged(ticket, track) ? [link] : [];
      });
      for (const { id, taken, pr } of await this.store.settle(settlements, { dryRun: this.deps.dryRun })) {
        this.deps.act(pr !== undefined ? `close finding ${id} (${pr} merged for ${taken.ticket})` : `open finding ${id} again (${taken.ticket} closed without a merge)`);
      }
    });
  }

  /** The note is fixed: the error's message can quote findings.json. */
  private async guarded<T>(otherwise: T, work: () => Promise<T>): Promise<T> {
    if (this.failed) return otherwise;
    try {
      return await work();
    } catch {
      this.failed = true;
      this.deps.note("the findings that tickets took in could not be followed; tried again next run. `klyro finding list` says whether findings.json can be read");
      return otherwise;
    }
  }
}

/** The PR that merged for the ticket since the link was made: on this run, or by the clerk's own event in the track's log. */
function mergedPull(taken: TakenLink, ticket: Ticket, track: FollowedTrack, events: readonly KlyroEvent[]): string | undefined {
  const now = track.merged.get(formatTicketRef(ticket.ref).toLowerCase());
  if (now !== undefined) return now;
  return events.find((e) => isMerged(e, ticket) && e.pr !== undefined && Date.parse(e.at) >= Date.parse(taken.at))?.pr;
}

/** Closed, with no merge still to be told, and nothing of it left unread. */
function closedUnmerged(ticket: Ticket, track: FollowedTrack): boolean {
  if (!ticket.closed || track.outbox.some(({ event }) => isMerged(event, ticket))) return false;
  return track.unmerged.has(formatTicketRef(ticket.ref).toLowerCase()) || !track.needed(ticket);
}

function isMerged(event: { readonly type?: unknown; readonly ticket?: unknown }, ticket: Ticket): boolean {
  return event.type === "merged" && typeof event.ticket === "string" && namesTicket(event.ticket, ticket.ref);
}
