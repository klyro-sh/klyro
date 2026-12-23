import type { TrackJson } from "../github/ref-json.js";
import { formatTicketRef } from "../refs.js";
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
