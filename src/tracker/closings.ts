import { linearClosings, linearLinks } from "../linear/closing.js";
import type { TicketRef, TrackerId } from "../refs.js";

/** The tickets a tracker's own words in `text` name, as short ids; undefined where the tracker's words do not count. */
type ReadIds = (text: string, ticket: TicketRef) => readonly string[] | undefined;

/** The tickets `text` closes; undefined where the code host reads closings. */
const CLOSINGS: Readonly<Record<TrackerId, ReadIds>> = { github: () => undefined, linear: linearClosings };
/** The tickets `text` links a change to without closing them; undefined where a link stops no merge. */
const LINKS: Readonly<Record<TrackerId, ReadIds>> = { github: () => undefined, linear: linearLinks };

/** The tickets `text` closes in the tracker of `ticket`; undefined where only the code host's closing references count. */
export function trackerClosings(text: string, ticket: TicketRef): readonly string[] | undefined {
  return CLOSINGS[ticket.provider](text, ticket);
}

/** The tickets that `text` links a change to by the tracker's own words, without closing them; undefined where a link stops no merge. */
export function trackerLinks(text: string, ticket: TicketRef): readonly string[] | undefined {
  return LINKS[ticket.provider](text, ticket);
}
