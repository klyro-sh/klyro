// Which ticket is open beside the board: the one the address names, on the track it was opened from.
import { useState } from "react";
import { type NeedItem, type NowView, TICKET_STATUSES, type TrackBoard } from "../../../../src/web/shared";
import { useChosen } from "../../components";
import { entryFor, type Place, sameRef } from "./ticket-state";

/** What the panel says of a ticket that left the answer, and of one whose track cannot be read. */
export const GONE = "This ticket is no longer on the board.";
export const UNREAD = "Klyro cannot read its track now. This is how it was last seen.";

/** The open ticket, as it was last seen. */
export interface OpenTicket {
  readonly ref: string;
  /** The answer this was worked out from. */
  readonly view: NowView;
  readonly place: Place;
  /** What asks the owner about it. */
  readonly entry: NeedItem | undefined;
  /** When it was seen, in ms. */
  readonly now: number;
  /** Why it is not live, once it is not. */
  readonly gone: string | undefined;
}

function placeOn(board: TrackBoard, ref: string): Place | undefined {
  for (const status of TICKET_STATUSES) {
    const card = board.columns[status].find((c) => sameRef(c.ref, ref));
    if (card !== undefined) return { card, status, board };
  }
  return undefined;
}

function firstPlace(view: NowView, ref: string): Place | undefined {
  for (const board of view.tracks) {
    const place = placeOn(board, ref);
    if (place !== undefined) return place;
  }
  return undefined;
}

const seen = (view: NowView, place: Place): OpenTicket => ({
  ref: place.card.ref,
  view,
  place,
  entry: entryFor(view.needsYou, place.card.ref),
  now: Date.parse(view.at),
  gone: undefined,
});

/**
 * The open ticket after an answer or a change of the address. The same object when nothing changed.
 * `clicked` is a card pressed that the address does not name yet: a ref on two tracks opens on its track.
 */
function follow(kept: OpenTicket | undefined, ref: string | undefined, view: NowView | undefined, clicked: Place | undefined): OpenTicket | undefined {
  if (ref === undefined || view === undefined) return undefined;
  if (kept === undefined || !sameRef(kept.ref, ref)) {
    const track = clicked && sameRef(clicked.card.ref, ref) ? view.tracks.find((t) => sameRef(t.ref, clicked.board.ref)) : undefined;
    const place = (track && placeOn(track, ref)) ?? firstPlace(view, ref);
    return place && seen(view, place);
  }
  if (kept.view === view) return kept;
  const track = view.tracks.find((t) => sameRef(t.ref, kept.place.board.ref));
  // A track that could not be read does not say that the ticket left it.
  const unread = track?.error !== undefined;
  const place = (track && placeOn(track, ref)) ?? (unread ? undefined : firstPlace(view, ref));
  return place === undefined ? { ...kept, view, gone: unread ? UNREAD : GONE } : seen(view, place);
}

export function useOpenTicket(view: NowView | undefined) {
  const chosen = useChosen("ticket");
  const [stored, setKept] = useState<OpenTicket>();
  const [clicked, setClicked] = useState<Place>();
  const opened = follow(stored, chosen.id, view, clicked);
  // Set while rendering, so that no frame shows the old one. It settles in one pass: `follow` gives its own answer back.
  if (opened !== stored) setKept(opened);
  // The address has caught up, or the ticket closed: from here `stored` knows the track.
  if (clicked !== undefined && (chosen.id === undefined || sameRef(chosen.id, clicked.card.ref))) setClicked(undefined);

  const isOpen = (place: Place) => opened !== undefined && opened.gone === undefined && sameRef(opened.ref, place.card.ref) && sameRef(opened.place.board.ref, place.board.ref);
  return {
    opened,
    /** The address names a ticket that no card has. */
    unknown: view !== undefined && chosen.id !== undefined && opened === undefined,
    isOpen,
    open(place: Place) {
      if (view === undefined || isOpen(place)) return;
      setClicked(place);
      setKept(seen(view, place));
      chosen.choose(place.card.ref);
    },
    close: chosen.close,
  };
}
