import type { GitHubClient } from "../github/client.js";
import { GitHubTracker } from "../github/tracker.js";
import type { ProviderId, TicketRef } from "../refs.js";
import type { Tracker } from "./tracker.js";

/** One tracker per provider id; every ref names the provider that holds it. */
export type Trackers = Readonly<Record<ProviderId, Tracker>>;

export function createTrackers(client: GitHubClient): Trackers {
  return { github: new GitHubTracker(client) };
}

/** The tracker that holds `ref`: the one way callers reach a tracker. */
export function trackerFor(trackers: Trackers, ref: TicketRef): Tracker {
  return trackers[ref.provider];
}
