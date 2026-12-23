import type { TicketCard } from "../../../../src/web/shared";
import type { ActionSpec } from "../../action-dialog";
import { specs } from "../../action-specs";
import { Badge, type MenuItem } from "../../components";

/** A prioritized ticket's flag on its card; nothing on any other. */
export function PriorityFlag({ card }: { card: TicketCard }) {
  return card.urgent ? (
    <Badge tone="accent" className="now-flag">
      Prioritized
    </Badge>
  ) : null;
}

/** The menu's item that sets or removes an open ticket's priority; none for a closed one. */
export function priorityItems(card: TicketCard, ask: (spec: ActionSpec) => void): MenuItem[] {
  if (card.closed === true) return [];
  return [{ label: card.urgent ? "Remove priority" : "Prioritize", onSelect: () => ask(specs.priority(card.ref, !card.urgent, card.blockers)) }];
}

/** The cards with the prioritized ones first, each group in the order given. */
export function prioritizedFirst(cards: readonly TicketCard[]): readonly TicketCard[] {
  return [...cards.filter((c) => c.urgent), ...cards.filter((c) => !c.urgent)];
}
