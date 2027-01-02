import { useId, useState } from "react";
import type { NeedItem } from "../../../../src/web/shared";
import { ago } from "../../api";
import { Button } from "../../components";
import { Numbers } from "./Numbers";
import { NEXT_SHOWN, shownAfter, type Stage, type StageCard } from "./stages";
import { numbersOf, type Place, ticketState } from "./ticket-state";

/** A stage's button that a new answer or a press can take away, by what it does. */
export type Part = "more" | "fewer" | "count" | "more-counted";

/** How far the owner expanded one stage. */
interface Expanded {
  /** How often "N more" was pressed. */
  readonly presses: number;
  /** How many times 20 cards show under the count; 0 while it is closed. */
  readonly countPages: number;
}
const COLLAPSED: Expanded = { presses: 0, countPages: 0 };

/** What is expanded, by track and stage. The page holds it, so that it outlives each answer and every press draws the page again. */
export function useExpandedStages() {
  const [expanded, setExpanded] = useState<ReadonlyMap<string, Expanded>>(new Map());
  return {
    of: (key: string) => expanded.get(key) ?? COLLAPSED,
    set: (key: string, next: Partial<Expanded>) => setExpanded((now) => new Map(now).set(key, { ...(now.get(key) ?? COLLAPSED), ...next })),
  };
}

export interface CardsProps {
  /** When the answer was made, in ms. */
  readonly now: number;
  readonly isOpen: (place: Place) => boolean;
  readonly onOpen: (place: Place) => void;
}

export interface StageProps extends CardsProps {
  /** For the focus: no other stage on the page has it. A row's holds its track; a phone shows each stage once, whatever is picked. */
  readonly id: string;
  readonly stage: Stage;
  /** The name of a card's track, where the cards stand under more than one. */
  readonly trackOf?: ((ref: string) => string) | undefined;
  readonly expanded: Expanded;
  readonly onChange: (next: Partial<Expanded>) => void;
  readonly merged: string | undefined;
}

/** What stands under a stage's heading: its cards, its count and what they open. */
export function StageCards({ id, stage, expanded, onChange, merged, ...cards }: StageProps) {
  const listId = useId();
  const shown = shownAfter(stage, expanded.presses);
  const hidden = stage.cards.length - shown;
  // It is there only while it would hide something.
  const fewer = expanded.presses > 0 && stage.cards.length > shownAfter(stage, 0);
  const countShown = expanded.countPages * NEXT_SHOWN;
  const more = stage.counted.length - countShown;
  const part = (name: Part) => ({ "data-stage": id, "data-part": name });
  return (
    <>
      <Tickets list={stage.cards.slice(0, shown)} {...cards} />
      {(hidden > 0 || fewer) && (
        <div className="now-more">
          {hidden > 0 && (
            <Button variant="text" {...part("more")} onClick={() => onChange({ presses: expanded.presses + 1 })}>
              {hidden} more
            </Button>
          )}
          {fewer && (
            <Button variant="text" {...part("fewer")} onClick={() => onChange({ presses: 0 })}>
              Show fewer
            </Button>
          )}
        </div>
      )}
      {stage.count !== undefined &&
        (stage.counted.length === 0 ? (
          <p className="now-count">{stage.count}</p>
        ) : (
          <Button variant="text" className="now-count" aria-expanded={expanded.countPages > 0} aria-controls={expanded.countPages > 0 ? listId : undefined} {...part("count")} onClick={() => onChange({ countPages: expanded.countPages > 0 ? 0 : 1 })}>
            {stage.count}
          </Button>
        ))}
      {stage.count !== undefined && merged !== undefined && <p className="muted small now-merged">Last merged {ago(merged)}</p>}
      {expanded.countPages > 0 && stage.counted.length > 0 && (
        <div id={listId} role="group" aria-label={stage.count}>
          <Tickets list={stage.counted.slice(0, countShown)} {...cards} />
          {more > 0 && (
            <Button variant="text" {...part("more-counted")} onClick={() => onChange({ countPages: expanded.countPages + 1 })}>
              {more} more
            </Button>
          )}
        </div>
      )}
      {stage.cards.length === 0 && stage.count === undefined && <p className="muted now-nothing">Nothing</p>}
    </>
  );
}

/** How often "N more" was pressed in each stage during a search. */
export interface Paging {
  readonly of: (stage: string) => number;
  readonly more: (stage: string) => void;
}

export interface FoundProps extends CardsProps, Pick<StageProps, "id" | "trackOf"> {
  /** The stage's matches. */
  readonly found: readonly StageCard[];
  /** How often "N more" was pressed for this text. */
  readonly presses: number;
  readonly onMore: () => void;
}

/** What stands under a stage's heading during a search: its matches, 20 at a time, with no count. */
export function FoundCards({ id, found, presses, onMore, ...cards }: FoundProps) {
  const shown = (presses + 1) * NEXT_SHOWN;
  const hidden = found.length - shown;
  const part: Part = "more";
  return (
    <>
      <Tickets list={found.slice(0, shown)} {...cards} />
      {hidden > 0 && (
        <div className="now-more">
          <Button variant="text" data-stage={id} data-part={part} onClick={onMore}>
            {hidden} more
          </Button>
        </div>
      )}
      {found.length === 0 && <p className="muted now-nothing">Nothing</p>}
    </>
  );
}

function Tickets({ list, now, isOpen, onOpen, trackOf }: CardsProps & { readonly list: readonly StageCard[] } & Pick<StageProps, "trackOf">) {
  // One ref can stand on two tracks.
  return list.map(({ place, entry }) => (
    <Ticket key={`${place.board.ref} ${place.status} ${place.card.ref}`} place={place} entry={entry} track={trackOf?.(place.board.ref)} now={now} chosen={isOpen(place)} onOpen={() => onOpen(place)} />
  ));
}

/** A ticket's card: its title, its state and its numbers, which open it beside the board. */
function Ticket({ place, entry, track, now, chosen, onOpen }: { place: Place; entry: NeedItem | undefined; track: string | undefined; now: number; chosen: boolean; onOpen: () => void }) {
  const { card } = place;
  return (
    <button type="button" className={entry === undefined ? "now-ticket" : "now-ticket now-ticket-needs"} title={card.ref} aria-pressed={chosen} onClick={onOpen}>
      <span className="now-ticket-title">{card.title}</span>{" "}
      <span className="now-ticket-state">
        {entry !== undefined && "Needs you: "}
        {card.urgent && "Prioritized, "}
        {ticketState(place, now)}
        {track !== undefined && `, ${track}`}
      </span>
      <Numbers {...numbersOf(place)} />
    </button>
  );
}
