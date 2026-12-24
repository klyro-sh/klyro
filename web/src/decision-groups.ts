import type { DecisionViewJson } from "../../src/web/shared.js";

/**
 * Where a decision is listed. An answer that still needs its signature leaves
 * the decision open: nobody may act on it until the owner signs.
 */
export function groupOf(view: DecisionViewJson): "open" | "answered" | "past" {
  const d = view.decision;
  if (d.status === "withdrawn" || d.acted !== undefined) return "past";
  return view.settled ? "answered" : "open";
}

/** What a decision asks for, in the words of src/web/needs.ts (test/decision-kind.test.ts holds the two together). It is a word on the page and decides nothing. */
export function kindOf({ decision: { posted } }: DecisionViewJson): "Folder trust" | "Merge" | "Decision" {
  if (posted.askFirst === "trust-folder" || posted.id.startsWith("repo-trust-")) return "Folder trust";
  return posted.session === "clerk" && posted.id.startsWith("merge-") ? "Merge" : "Decision";
}
