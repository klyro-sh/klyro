import { readWait, waitedTicket } from "../sessions/wait.js";
import { DECISION_SLEEP_MS, decisionOpen, type DecisionReader } from "./decision-wait.js";
import type { ClerkState } from "./state.js";
import { isOver, isUnderWay, TICKET_SLEEP_MS } from "./ticket-wait.js";

/** Which tracks this clerk run read from the tracker, by lowercased name. */
export type TracksRead = Pick<ReadonlyMap<string, unknown>, "has">;

/** What a clerk run knows when it asks whether a worker sleeps. */
export interface SleepInputs {
  readonly tickets: ClerkState["tickets"];
  readonly decisions: DecisionReader | undefined;
  readonly now: number;
  /** The names of every track that runs here. */
  readonly tracks: readonly string[];
  readonly read: TracksRead;
}

/**
 * Whether a worker sleeps until another ticket ends or the owner answers a
 * decision (`klyro worker waiting ticket` or `decision`), so its idle turn is
 * nothing to report. False once that ticket is over or back in the queue or
 * that decision is no longer open, after TICKET_SLEEP_MS or DECISION_SLEEP_MS,
 * and for a wait or a decision that cannot be read. `klyro worker waiting
 * ticket` may have read the ticket after the clerk last did, so a record that
 * says it is in the queue, or none at all, counts only once this run read its
 * track (without a record: every one of `tracks`).
 */
export async function sleepsOnWait(stateDir: string, session: string, { tickets, decisions, now, tracks, read }: SleepInputs): Promise<boolean> {
  const wait = await readWait(stateDir, session).catch(() => undefined);
  if (wait?.stoppedAt === undefined || wait.sentAt !== undefined) return false;
  const slept = now - wait.stoppedAt;
  if (wait.decision !== undefined) return slept < DECISION_SLEEP_MS && (await decisionOpen(decisions, wait.decision)) === true;
  const ticket = waitedTicket(wait);
  if (ticket === undefined || slept >= TICKET_SLEEP_MS) return false;
  const other = tickets[ticket.toLowerCase()];
  if (other !== undefined && (isOver(other) || isUnderWay(other))) return isUnderWay(other);
  return !(other !== undefined ? [other.track] : tracks).every((track) => read.has(track.toLowerCase()));
}
