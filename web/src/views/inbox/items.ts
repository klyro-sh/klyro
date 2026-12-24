// The rules for which entries of GET /now the Inbox lists beside its decisions, and what its heading says, without React.
import type { DecisionViewJson, NeedItem } from "../../../../src/web/shared";
import { groupOf, kindOf } from "../../decision-groups";

/** An entry with the id the server always sets. It holds a colon, and a decision's never does. */
export type Item = NeedItem & { readonly id: string };

export const isItemId = (id: string) => id.includes(":");

/** Whether the decision, open or answered and not acted on yet, asks the owner the same thing as the entry. The clerk does not always record its merge question, so one about the same held ticket counts too. */
export function covers(view: DecisionViewJson, entry: NeedItem): boolean {
  if (entry.kind === "decision" || groupOf(view) === "past") return false;
  const { id, ticket } = view.decision.posted;
  if (entry.decision === id) return true;
  return entry.kind === "held" && entry.ticket !== undefined && kindOf(view) === "Merge" && ticket?.toLowerCase() === entry.ticket.toLowerCase();
}

/** The entries that no decision of the first read stands for, oldest first; those with no start come last, in the server's order. */
export function itemsOf(entries: readonly NeedItem[], decisions: readonly DecisionViewJson[]): Item[] {
  return entries
    .filter((entry) => entry.kind !== "decision" && !decisions.some((view) => covers(view, entry)))
    .map((entry) => ({ ...entry, id: entry.id ?? `item:${entry.kind}:${entry.text}` }))
    .sort((a, b) => byTime(a.since, b.since));
}

/** Orders two ISO times, the older first and none last. */
export function byTime(a: string | undefined, b: string | undefined): number {
  const [x, y] = [a, b].map((at) => (at === undefined ? Number.POSITIVE_INFINITY : Date.parse(at))) as [number, number];
  return x < y ? -1 : x > y ? 1 : 0;
}

export interface Read {
  /** Both reads have answered once. */
  readonly answered: boolean;
  /** The last try of each succeeded, the sessions could be listed, and no decision that GET /now knows is missing: only then does a zero mean that nothing waits. */
  readonly whole: boolean;
}

/** How many things need the owner, or undefined while the page cannot say. */
export function needCount(count: number, { answered, whole }: Read): number | undefined {
  return answered && (count > 0 || whole) ? count : undefined;
}

export function headingOf(count: number | undefined): string {
  if (count === undefined) return "Inbox";
  if (count === 0) return "Nothing needs you";
  return count === 1 ? "One needs you" : `${count} need you`;
}

/** What an open item says once it left the items. */
export const GONE = "This no longer needs you.";
/** What it says instead when a decision in the list now asks the same. */
export const ASKED = "This is now a question in the list.";
