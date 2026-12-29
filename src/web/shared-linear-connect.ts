/**
 * What connecting a Linear team stops, and the words that say so, for the
 * `klyro linear` commands and the localhost page, and the mapping's type. The
 * browser bundle uses this file, so it takes nothing of Node's.
 */
import { linearParts } from "../linear/refs.js";

/** `providers.linear`: the Linear team, its workspace and the repo its tickets are worked on in. */
export interface TeamMapping {
  readonly workspace: string;
  readonly prefix: string;
  readonly team: string;
  readonly repo: string;
}

/** Whether a registered Linear track is one of this mapping, as far as its ref says: it holds no team id. */
function isOf(track: string, { workspace, prefix, repo }: TeamMapping): boolean {
  const parts = linearParts(track);
  return parts.workspace === workspace && parts.repo === repo && parts.id === `${prefix}-${parts.number}`;
}

/**
 * The registered Linear tracks that a save stops; null when the tracks cannot
 * be read. `tracks` holds the refs of every registered track, `saved` the
 * mapping in the settings, and `next` the one to save, or null to disconnect.
 */
export function linearSaveStops(tracks: readonly string[] | null, saved: TeamMapping | null, next: TeamMapping | null): readonly string[] | null {
  if (tracks === null) return null;
  const linear = tracks.filter((track) => track.startsWith("linear:"));
  if (next === null) return linear;
  // An issue's team must match too, and a ref does not name it: with another team id, every track of the saved mapping stops.
  const old = saved !== null && saved.team !== next.team ? saved : null;
  return linear.filter((track) => !isOf(track, next) || (old !== null && isOf(track, old)));
}

/** What to tell the owner before a mapping is saved; undefined when the save replaces and stops nothing. `saved` is the mapping in the settings. */
export function connectStops({ saved, replaces, stops }: { readonly saved: TeamMapping | null; readonly replaces: boolean; readonly stops: readonly string[] | null }): string | undefined {
  if (!replaces && !mayStop(stops)) return undefined;
  const replaced = replaces && saved !== null ? `This replaces the saved mapping: workspace ${saved.workspace}, team ${saved.prefix} (${saved.team}), repo ${saved.repo}. ` : "";
  return `${replaced}${stoppedTracks(stops)}`;
}

/** Whether a save stops a track, or may: the tracks could not be read. */
export const mayStop = (stops: readonly string[] | null): boolean => stops === null || stops.length > 0;

export function stoppedTracks(stops: readonly string[] | null): string {
  if (stops === null) return "The registered tracks cannot be read, so Linear tracks may be among those that stop.";
  return stops.length === 0 ? "No registered track stops." : `Klyro stops working on these registered Linear tracks: ${stops.join(", ")}.`;
}
