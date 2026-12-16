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
  /** The mark of one status. */
  status(status: TicketStatus): string;
  /** Every status the ticket is marked with, in STATUSES order, open or closed: a closed ticket reads as done, and this is the state it last carried. */
  marked(ticket: Ticket): readonly TicketStatus[];
}

// Linear shares the track, approval and hold labels. Other marks are workflow states.
const linearStates = { ready: "Todo", new: "Backlog", working: "In Progress", review: "In Review", done: "Done", held: GITHUB_MARKS.status("held") };
const MARKS: Readonly<Record<ProviderId, TrackerMarks>> = {
  github: GITHUB_MARKS,
  linear: {
    track: GITHUB_MARKS.track,
    askBeforeMerge: GITHUB_MARKS.askBeforeMerge,
    status: (status) => linearStates[status],
    marked: (ticket) => [ticket.status],
  },
};

/** The marks of the tracker that holds `provider`'s tickets. */
export function marksFor(provider: ProviderId): TrackerMarks {
  return MARKS[provider];
}
