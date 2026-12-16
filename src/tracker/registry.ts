import type { ContextDeps } from "../context.js";
import type { GitHubClient } from "../github/client.js";
import { GitHubTracker } from "../github/tracker.js";
import { linearKey } from "../linear/config.js";
import { mapping } from "../linear/refs.js";
import { LinearTracker } from "../linear/tracker.js";
import type { TicketRef } from "../refs.js";
import type { Tracker } from "./tracker.js";

/** GitHub is always available. Linear is installed only with an explicit binding. */
export type Trackers = Readonly<{ github: Tracker; linear?: LinearTracker }>;

export function createTrackers(client: GitHubClient, deps?: ContextDeps): Trackers {
  return { github: new GitHubTracker(client), ...(deps && mapping ? { linear: linearTracker(deps) } : {}) };
}

/** The read-only snapshot remains available without credentials. */
export function linearTracker(deps: ContextDeps): LinearTracker {
  return new LinearTracker(deps.paths.cacheDir, deps.env.LINEAR_API_KEY?.trim() || linearKey(deps.paths.configDir));
}

export function trackerFor(trackers: Trackers, ref: TicketRef): Tracker {
  if (ref.provider === "linear") {
    if (!trackers.linear) throw new Error("Linear is not configured");
    return trackers.linear;
  }
  return trackers.github;
}
