// The rules for what the Inbox has open by itself and what it shows of an open decision, without React.
import type { DecisionsResponse, DecisionViewJson } from "../../../../src/web/shared";
import { groupOf } from "../../decision-groups";

export const idOf = (view: DecisionViewJson) => view.decision.posted.id;
export const find = (list: DecisionsResponse | undefined, id: string | undefined) => list?.decisions.find((v) => idOf(v) === id);

/** The id of the decision or item that opened by itself: undefined before the first answer, null once that is over for good. */
export type Auto = string | null | undefined;

export interface Seen {
  /** The address names one. */
  readonly named: boolean;
  /** The first read of the decisions and that of the items have answered or failed. */
  readonly loaded: boolean;
  readonly narrow: boolean;
  /** The id of the oldest open decision or item. */
  readonly oldest: string | undefined;
}

/** What opened by itself after `auto`, now that the page sees this. Asked again with its own answer it gives it back, so setting it while rendering settles in one pass. */
export function autoAfter(auto: Auto, { named, loaded, narrow, oldest }: Seen): Auto {
  if (named || (loaded && narrow)) return null;
  return auto === undefined && loaded ? (oldest ?? null) : auto;
}

export interface Known {
  readonly id: string | undefined;
  /** The decision in the first read, and in the second. */
  readonly listed: DecisionViewJson | undefined;
  readonly older: DecisionViewJson | undefined;
  /** The second read was answered for this id. */
  readonly answered: boolean;
  /** The view shown last, of this decision or another. */
  readonly last: DecisionViewJson | undefined;
}

/**
 * What the page shows of the open decision. The first read wins, unless the second shows the decision acted on or
 * withdrawn; one that left the first read stays as it was last seen until the second has answered. With its own answer
 * as `last` it gives the same view, so keeping that while rendering settles in one pass.
 */
export function shownView({ id, listed, older, answered, last }: Known): DecisionViewJson | undefined {
  if (older !== undefined && groupOf(older) === "past") return older;
  if (listed !== undefined || answered) return listed ?? older;
  return last !== undefined && last.decision.posted.id === id ? last : older;
}
