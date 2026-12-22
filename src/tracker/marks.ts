import { GITHUB_MARKS } from "../github/labels.js";
import type { ProviderId } from "../refs.js";
import type { Ticket } from "../tickets/model.js";
import type { TicketStatus } from "../tickets/status.js";

/** How a tracker shows Klyro's state on a ticket, named and read without a request. */
export interface TrackerMarks {
  /** The mark that runs a parent as a track. */
  readonly track: string;
  /** The mark that makes the clerk ask the owner before a merge. */
  readonly askBeforeMerge: string;
  /** The mark that puts a ticket ahead of every other one. */
  readonly urgent: string;
  /** The mark of one status. */
  status(status: TicketStatus): string;
  /** Every status the ticket is marked with, in STATUSES order, open or closed: a closed ticket reads as done, and this is the state it last carried. */
  marked(ticket: Ticket): readonly TicketStatus[];
}

const MARKS: Readonly<Record<ProviderId, TrackerMarks>> = { github: GITHUB_MARKS };

/** The marks of the tracker that holds `provider`'s tickets. Text that names no ticket passes "github", the only tracker until #161. */
export function marksFor(provider: ProviderId): TrackerMarks {
  return MARKS[provider];
}

/** Whether a ticket is marked urgent: its manager is told at once while it is new, and the runner claims it before other tickets. */
export function isUrgent(ticket: Ticket): boolean {
  const { urgent } = marksFor(ticket.ref.provider);
  return ticket.labels.some((label) => label.toLowerCase() === urgent);
}

/** The tickets with the urgent ones first, each group in the order given. */
export function urgentFirst(tickets: readonly Ticket[]): Ticket[] {
  return [...tickets.filter(isUrgent), ...tickets.filter((ticket) => !isUrgent(ticket))];
}
