/**
 * What connecting a Linear team stops, for the `klyro linear` commands and the
 * localhost page, and the mapping's type. The browser bundle uses this file,
 * so it takes nothing of Node's.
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
