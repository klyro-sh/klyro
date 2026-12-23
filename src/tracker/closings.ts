import { linearClosings } from "../linear/closing.js";
import type { TicketRef, TrackerId } from "../refs.js";

/** The tickets `text` closes by the tracker's own words, as short ids; undefined when the code host reads closings for it. */
type ReadClosings = (text: string, ticket: TicketRef) => readonly string[] | undefined;

const CLOSINGS: Readonly<Record<TrackerId, ReadClosings>> = { github: () => undefined, linear: linearClosings };

/** The tickets `text` closes in the tracker of `ticket`; undefined where only the code host's closing references count. */
export function trackerClosings(text: string, ticket: TicketRef): readonly string[] | undefined {
  return CLOSINGS[ticket.provider](text, ticket);
}
