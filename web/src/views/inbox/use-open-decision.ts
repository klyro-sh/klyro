// The open decision and the past ones. The second read, of the newest 100 of all, only gives the past ones and an open
// decision that the first does not have.
import { useState } from "react";
import type { DecisionsResponse, DecisionViewJson } from "../../../../src/web/shared";
import { read } from "../../api";
import { groupOf } from "../../decision-groups";
import { usePoll } from "../../usePoll";
import { isItemId } from "./items";
import { find, idOf, shownView } from "./open-decision";

export interface OpenDecisionRead {
  /** The open id, an item's or a decision's. */
  readonly openId: string | undefined;
  /** The first read. */
  readonly data: DecisionsResponse | undefined;
  /** The past ones show. */
  readonly past: boolean;
}

export function useOpenDecision({ openId, data, past }: OpenDecisionRead) {
  // No decision's id is an item's, so it is never looked for among them.
  const id = openId === undefined || isItemId(openId) ? undefined : openId;
  const listed = find(data, id);
  const missing = data !== undefined && listed === undefined ? id : undefined;
  // `asked` is the decision an answer was read for: an older answer says nothing about it.
  const second = usePoll(async () => ({ asked: missing, list: await read<DecisionsResponse>("/api/decisions?all=1") }), 15_000, {
    on: ["decision"],
    off: !past && missing === undefined,
    key: missing ?? "",
  });
  const older = find(second.data?.list, id);
  const answered = missing !== undefined && second.data?.asked === missing;
  const [last, setLast] = useState<DecisionViewJson>();
  const view = shownView({ id, listed, older, answered, last });
  if (view !== undefined && view !== last) setLast(view);

  return {
    view,
    /** The view comes from the first read, so it can be answered. */
    current: view !== undefined && view === listed,
    /** Neither read has the decision. */
    unknown: answered && view === undefined,
    /** The past decisions the second read has and the first does not list. */
    pastOnes: (second.data?.list.decisions ?? []).filter((v) => groupOf(v) === "past" && find(data, idOf(v)) === undefined),
    /** The second read's error, while the page needs that read. */
    olderError: past || missing !== undefined ? second.error : undefined,
    reloadOlder: second.reload,
  };
}
