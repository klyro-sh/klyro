import { DECISION_WAIT_MINUTES } from "../decisions/model.js";
import type { DecisionStore } from "../decisions/store.js";

/**
 * How long a worker may sleep on an owner decision before its manager hears of
 * it: as long as `klyro decision wait` waits by default, since the owner may
 * answer only the next morning and the Inbox shows them the question meanwhile.
 */
export const DECISION_SLEEP_MS = DECISION_WAIT_MINUTES * 60_000;

/** Where a decision wait's decision is read. */
export type DecisionReader = Pick<DecisionStore, "get">;

/** Whether a decision still waits for the owner; undefined when it cannot be read. */
export async function decisionOpen(decisions: DecisionReader | undefined, id: string): Promise<boolean | undefined> {
  try {
    return decisions === undefined ? undefined : (await decisions.get(id)).status === "open";
  } catch {
    return undefined;
  }
}
