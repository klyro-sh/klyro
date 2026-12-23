import type { DecisionViewJson } from "../../src/web/shared";

/**
 * Where a decision is listed. An answer that still needs its signature leaves
 * the decision open: nobody may act on it until the owner signs.
 */
export function groupOf(view: DecisionViewJson): "open" | "answered" | "past" {
  const d = view.decision;
  if (d.status === "withdrawn" || d.acted !== undefined) return "past";
  return view.settled ? "answered" : "open";
}
