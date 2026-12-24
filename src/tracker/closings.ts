import { linearClosings, linearLinks, linearTeamPrefix } from "../linear/closing.js";
import type { TicketRef, TrackerId } from "../refs.js";

/** The tickets a tracker's own words in `text` name, as short ids; undefined where the tracker's words do not count. */
type ReadIds = (text: string, ticket: TicketRef) => readonly string[] | undefined;

/** The tickets `text` closes; undefined where the code host reads closings. */
const CLOSINGS: Readonly<Record<TrackerId, ReadIds>> = { github: () => undefined, linear: linearClosings };
/** The tickets `text` links a change to without closing them; undefined where a link stops no merge. */
const LINKS: Readonly<Record<TrackerId, ReadIds>> = { github: () => undefined, linear: linearLinks };
/** What a Linear id must start with to name a follow-up of the ticket; undefined for a tracker whose tickets have no Linear team. */
const FOLLOW_UP_PREFIX: Readonly<Record<TrackerId, (ticket: TicketRef) => string | undefined>> = { github: () => undefined, linear: linearTeamPrefix };

/** The tickets `text` closes in the tracker of `ticket`; undefined where only the code host's closing references count. */
export function trackerClosings(text: string, ticket: TicketRef): readonly string[] | undefined {
  return CLOSINGS[ticket.provider](text, ticket);
}

/** The tickets that `text` links a change to by the tracker's own words, without closing them; undefined where a link stops no merge. */
export function trackerLinks(text: string, ticket: TicketRef): readonly string[] | undefined {
  return LINKS[ticket.provider](text, ticket);
}

/** What a Linear id must start with to name a follow-up of `ticket`, such as `APP-`; undefined where no such id fits and a follow-up is named by its GitHub number. */
export function followUpPrefix(ticket: TicketRef): string | undefined {
  return FOLLOW_UP_PREFIX[ticket.provider](ticket);
}
