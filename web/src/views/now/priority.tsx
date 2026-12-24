import type { TicketCard } from "../../../../src/web/shared";

/** The cards with the prioritized ones first, each group in the order given. */
export function prioritizedFirst(cards: readonly TicketCard[]): readonly TicketCard[] {
  return [...cards.filter((c) => c.urgent), ...cards.filter((c) => !c.urgent)];
}
