import { ACTIVITY_STATES, type ActivityState } from "./activity-states.js";

/**
 * Why a triage session does not count as finished, or could not be stopped:
 * a fixed list, so no text from a screen, a transcript or a hook is in it.
 * `src/triage-held.ts` has each in words.
 */

/** The reasons that are not an activity state. */
const OTHER_REASONS = [
  "idle-recently",
  "activity-unreadable",
  "background-shell",
  "shells-unreadable",
  "menu",
  "typed-text",
  "no-input-box",
  "screen-unreadable",
  "not-stopped",
] as const;

export type HoldReason = Exclude<ActivityState, "idle"> | (typeof OTHER_REASONS)[number];
export const HOLD_REASONS: readonly HoldReason[] = [...ACTIVITY_STATES.filter((state) => state !== "idle"), ...OTHER_REASONS];
