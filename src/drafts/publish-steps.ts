/**
 * The steps that publish a draft (SPEC "Publishing a draft"), in the one order
 * they are taken in. The store records them by name and lets none be skipped.
 * Nothing here reads a file or calls anything.
 */
import type { DraftContent, DraftTicket } from "./model.js";

/** One step. `ticket` and `by` are ids of tickets in the draft. */
export type PublishStep =
  | { readonly kind: "parent" | "register" | "event"; readonly name: string }
  | { readonly kind: "ticket" | "child"; readonly name: string; readonly ticket: string }
  | { readonly kind: "blocked"; readonly name: string; readonly ticket: string; readonly by: string };

/**
 * The steps of this content, each name once; the same content gives the same
 * list. It throws, with no text of the draft, for tickets that wait for each
 * other, a repeated id and a dependency on no ticket: the checks before a
 * review let none of these through.
 */
export function publishSteps(content: Pick<DraftContent, "tickets">): PublishStep[] {
  const tickets = inOrder(content.tickets);
  return [
    { kind: "parent", name: "parent" },
    ...tickets.flatMap(({ id }): PublishStep[] => [
      { kind: "ticket", name: `ticket ${id}`, ticket: id },
      { kind: "child", name: `child ${id}`, ticket: id },
    ]),
    ...tickets.flatMap(({ id, dependsOn }) => [...new Set(dependsOn)].map((by): PublishStep => ({ kind: "blocked", name: `blocked ${id} by ${by}`, ticket: id, by }))),
    { kind: "register", name: "register" },
    { kind: "event", name: "event" },
  ];
}

/** The tickets, each time the first in the draft's order that depends on none still to come. */
function inOrder(tickets: readonly DraftTicket[]): DraftTicket[] {
  const ids = new Set(tickets.map(({ id }) => id));
  if (ids.size !== tickets.length) throw new Error("two tickets share an id");
  if (tickets.some(({ dependsOn }) => dependsOn.some((id) => !ids.has(id)))) throw new Error("a ticket depends on one that the draft does not have");
  const left = [...tickets];
  const ordered: DraftTicket[] = [];
  while (left.length > 0) {
    const next = left.findIndex(({ dependsOn }) => !dependsOn.some((id) => ids.has(id)));
    if (next === -1) throw new Error("some tickets wait for each other");
    for (const ticket of left.splice(next, 1)) {
      ordered.push(ticket);
      // From here on `ids` holds the tickets still to come.
      ids.delete(ticket.id);
    }
  }
  return ordered;
}
