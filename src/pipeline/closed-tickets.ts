import type { KlyroEvent } from "../events/bus.js";
import { formatTicketRef } from "../refs.js";
import type { Ticket } from "../tickets/model.js";
import { traitsFor } from "../tracker/traits.js";
import type { ClerkState } from "./state.js";

/*
 * On a tracker whose closed tickets do not show their last status
 * (`keepsLastStatus`), a ticket that closed still needs the clerk once more: a
 * merged PR may have closed it. These functions keep the last open status on
 * record until that read is done, and tell the manager of the merge once. For
 * every other tracker they change nothing.
 */

type TicketRecord = ClerkState["tickets"][string];

/** The status `ticket` had when the clerk last read it open, when it closed since and the clerk has not finished it; undefined otherwise. */
export function statusBeforeClose(ticket: Ticket, last: TicketRecord | undefined): TicketRecord["status"] | undefined {
  if (!ticket.closed || traitsFor(ticket.ref.provider).keepsLastStatus) return undefined;
  return last === undefined || last.status === "done" ? undefined : last.status;
}

/** Records the ticket as done when this run finished it, or read the PRs of a closed one and found none open. A later run then reads nothing more of it. */
export function settleClosed(ticket: Ticket, known: TicketRecord | undefined, run: { finished: boolean; pullsRead: boolean }): void {
  if (known === undefined || traitsFor(ticket.ref.provider).keepsLastStatus) return;
  if (!run.finished && !(ticket.closed && run.pullsRead)) return;
  known.status = "done";
  known.closed = true;
}

/**
 * The key the `merged` event of `pr` is sent once under, or undefined when
 * `events`, the track's log, already has it: a crash can lose the state that
 * says it was sent, and such a ticket is read once more after it closed.
 */
export async function mergedEventKey(ticket: Ticket, pr: string, events: () => Promise<readonly KlyroEvent[]>): Promise<string | undefined> {
  const key = `merged:${pr.toLowerCase()}`;
  if (traitsFor(ticket.ref.provider).keepsLastStatus) return key;
  const t = formatTicketRef(ticket.ref);
  if ((await events()).some((e) => e.type === "merged" && e.ticket === t && e.pr === pr)) return undefined;
  // A pull request merged by hand can close several of them, and each gets its event.
  return `${key}:${t.toLowerCase()}`;
}
