/** What the session watch says a session does. It imports nothing, so the web app's tests read the list too. */
export const ACTIVITY_STATES = [
  "working",
  "waiting-permission",
  "waiting-input",
  "waiting-manager",
  "idle",
  "retrying",
  "stalled",
  "quiet",
  "needs-trust",
  "exited",
  "gone",
] as const;
export type ActivityState = (typeof ACTIVITY_STATES)[number];
