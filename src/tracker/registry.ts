import type { Clock } from "../clock.js";
import { type GitHubClient, GitHubTracker, githubReadCache, rateLimitedUntil } from "../github/tracker.js";
import { type LinearSetup, NO_SETUP } from "../linear/config.js";
import { LinearTracker } from "../linear/tracker.js";
import type { TicketRef, TrackerId } from "../refs.js";
import { RateLimitedError, type ReadCache, type Tracker } from "./tracker.js";

/** One tracker per provider id; every ref names the provider that holds it. */
export type Trackers = Readonly<Record<TrackerId, Tracker>>;

/** The Linear tracker reads `linear` when one of its methods is called, so bad Linear settings stop no GitHub ticket. */
export function createTrackers(client: GitHubClient, linear: LinearSetup = NO_SETUP): Trackers {
  return { github: new GitHubTracker(client), linear: new LinearTracker(linear) };
}

/** The tracker that holds `ref`: the one way callers reach a tracker. */
export function trackerFor(trackers: Trackers, ref: TicketRef): Tracker {
  return trackers[ref.provider];
}

/** The cache of tracker reads in cacheDir. GitHub's is the only read cache until a second tracker (#161). */
export function createReadCache(cacheDir: string, clock: Clock): ReadCache {
  return githubReadCache(cacheDir, clock);
}

/** Whether an error says that a provider's rate limit is used up, in Klyro's own words or in a provider's answer. */
export function isRateLimit(error: unknown, now: number): boolean {
  return error instanceof RateLimitedError || rateLimitedUntil(error, now, 0) !== undefined;
}
