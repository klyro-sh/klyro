import { readWait, waitedTicket } from "../sessions/wait.js";
import { DECISION_SLEEP_MS, decisionOpen, type DecisionReader } from "./decision-wait.js";
import type { ClerkState } from "./state.js";

/** The clerk's record of one ticket, as last read from GitHub. */
type TicketInfo = Pick<ClerkState["tickets"][string], "status" | "closed">;

/** Whether a ticket is done or closed: what wakes a worker that waits for it. */
export function isOver(info: TicketInfo): boolean {
  return info.closed || info.status === "done";
}

/**
 * Whether someone has started a ticket and it is not over. A worker sleeps
 * only on such a ticket: one still `new` or `ready` may itself be held back
 * by the sleeper's own files (the overlap check), and neither would move.
 */
export function isUnderWay(info: TicketInfo): boolean {
  return !isOver(info) && (info.status === "working" || info.status === "review" || info.status === "held");
}

/**
 * How long a worker may sleep on another ticket before its manager hears of
 * it like any idle worker. It bounds every wait that nothing would end, such
 * as one on a ticket its manager parked or whose track was removed.
 */
export const TICKET_SLEEP_MS = 4 * 60 * 60_000;

/**
 * Whether a worker sleeps until another ticket ends or the owner answers a
 * decision (`klyro worker waiting ticket` or `decision`), so its idle turn is
 * nothing to report. False once that ticket is over or back in the queue or
 * that decision is no longer open, after TICKET_SLEEP_MS or DECISION_SLEEP_MS,
 * and for a wait or a decision that cannot be read.
 */
export async function sleepsOnWait(stateDir: string, tickets: ClerkState["tickets"], decisions: DecisionReader | undefined, session: string, now: number): Promise<boolean> {
  const wait = await readWait(stateDir, session).catch(() => undefined);
  if (wait?.stoppedAt === undefined || wait.sentAt !== undefined) return false;
  const slept = now - wait.stoppedAt;
  if (wait.decision !== undefined) return slept < DECISION_SLEEP_MS && (await decisionOpen(decisions, wait.decision)) === true;
  const ticket = waitedTicket(wait);
  if (ticket === undefined || slept >= TICKET_SLEEP_MS) return false;
  const other = tickets[ticket.toLowerCase()];
  return other !== undefined && isUnderWay(other);
}
