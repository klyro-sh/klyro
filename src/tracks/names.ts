import { z } from "zod";
import type { TrackJson } from "../github/ref-json.js";
import { ticketFromParts } from "../github/refs.js";
import { formatTicketRef, type TicketRef } from "../refs.js";
import type { ReadCache } from "../tracker/tracker.js";
import { derivedTrackName } from "./name.js";
import type { TrackEntry, TrackRegistry } from "./registry.js";
import { trackKey } from "./service.js";

export interface NamedTrack {
  readonly entry: TrackEntry;
  /** The name to show: the one the owner set, else the derived one. */
  readonly name: string;
  /** Whether the owner set it. */
  readonly set: boolean;
}

/**
 * Every registered track with the name it shows. The CLI and the server both
 * use this, so they give the same name. Titles come from the last read the
 * track cache keeps, so it calls no GitHub.
 */
export async function namedTracks(registry: Pick<TrackRegistry, "list">, cache: Pick<ReadCache, "peek">): Promise<NamedTrack[]> {
  return Promise.all(
    (await registry.list()).map(async (entry) => {
      if (entry.name !== undefined) return { entry, name: entry.name, set: true };
      // A cache file is read with only a cast, so its title may be missing or no text.
      const title: unknown = (await cache.peek<TrackJson>(trackKey(entry.ref)).catch(() => undefined))?.title;
      return { entry, name: derivedTrackName(typeof title === "string" ? title : undefined, formatTicketRef(entry.ref)), set: false };
    }),
  );
}

/** What of a kept track the titles need. The cache reads its file with only a cast, so each ticket is checked on its own. */
const keptTickets = z.object({ tickets: z.array(z.unknown()) });
const keptTicket = z.object({
  ref: z.object({ owner: z.string().min(1), repo: z.string().min(1), number: z.int().positive() }),
  title: z.string().refine((title) => title.trim() !== ""),
});

/**
 * The titles of a track's tickets, by lowercase ref, from the last read the
 * track cache keeps, so it calls no GitHub. A ticket that does not parse costs
 * only its own title, and a cache that cannot be read costs the titles, never
 * the caller's answer.
 */
export async function keptTicketTitles(cache: Pick<ReadCache, "peek">, track: TicketRef): Promise<ReadonlyMap<string, string>> {
  const titles = new Map<string, string>();
  const kept = keptTickets.safeParse(await cache.peek<unknown>(trackKey(track)).catch(() => undefined));
  for (const value of kept.success ? kept.data.tickets : []) {
    const ticket = keptTicket.safeParse(value);
    if (ticket.success) titles.set(formatTicketRef(ticketFromParts(ticket.data.ref)).toLowerCase(), ticket.data.title);
  }
  return titles;
}
