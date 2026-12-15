import type { Clock } from "../clock.js";
import { type GitHubClient, GitHubTracker, githubReadCache } from "../github/tracker.js";
import type { ProviderId, TicketRef } from "../refs.js";
import type { ReadCache, Tracker } from "./tracker.js";

/** One tracker per provider id; every ref names the provider that holds it. */
export type Trackers = Readonly<Record<ProviderId, Tracker>>;

export function createTrackers(client: GitHubClient): Trackers {
  return { github: new GitHubTracker(client) };
}

/** The tracker that holds `ref`: the one way callers reach a tracker. */
export function trackerFor(trackers: Trackers, ref: TicketRef): Tracker {
  return trackers[ref.provider];
}

/** The cache of tracker reads in cacheDir. GitHub's is the only read cache until a second tracker (#161). */
export function createReadCache(cacheDir: string, clock: Clock): ReadCache {
  return githubReadCache(cacheDir, clock);
}
