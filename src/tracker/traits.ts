import type { TrackerId } from "../refs.js";

/** Where trackers differ in how Klyro works with them, beyond the marks they show (marks.ts). */
export interface TrackerTraits {
  /** Whether a closed ticket still shows the status it had while open. Without it, the clerk goes by the status it last read. */
  readonly keepsLastStatus: boolean;
  /** Whether Klyro keeps the last good copy of each track, to show while the tracker's limit is used up. Without it, every read is fresh or fails. */
  readonly cachesTracks: boolean;
  /** Whether a ticket belongs to a team of the tracker, beside its repository. */
  readonly hasTeams: boolean;
}

const TRAITS: Readonly<Record<TrackerId, TrackerTraits>> = {
  github: { keepsLastStatus: true, cachesTracks: true, hasTeams: false },
  linear: { keepsLastStatus: false, cachesTracks: false, hasTeams: true },
};

/** The traits of the tracker that holds `provider`'s tickets. */
export function traitsFor(provider: TrackerId): TrackerTraits {
  return TRAITS[provider];
}
