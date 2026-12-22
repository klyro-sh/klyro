import type { Env } from "./paths.js";
import { Refusal } from "./refusal.js";

/** Why each of the owner's commands is refused in a session. The guard (src/plugin/hooks.ts) refuses the calls with the same texts. */
export const TRACK_SET_OWNER_ONLY = "Only the owner changes a track switch, in a terminal or on the Settings page; a Klyro session never does.";
export const TRACK_REMOVE_OWNER_ONLY = "Only the owner removes a track, in a terminal or on the web page; a Klyro session never does.";
export const DECISION_ANSWER_OWNER_ONLY = "Only the owner answers decisions, in a terminal or on the inbox page; a Klyro session never does.";
export const GATE_OWNER_ONLY = "Only the owner changes a gate, in a terminal or on the Settings page; a Klyro session never does.";
export const APPROVE_MERGE_OWNER_ONLY = "Only the owner approves a merge, in a terminal or on the inbox page; a Klyro session never does.";

/**
 * Refuses a command inside any Klyro session. Called first in the command's
 * action, before an argument is parsed or a file is read. It belongs to the
 * command only: the web server calls the same services for the owner.
 */
export function refuseInSession(env: Env, reason: string): void {
  // An empty value counts as set: a session never unsets its way past this.
  if (env.KLYRO_ROLE !== undefined || env.KLYRO_SESSION !== undefined) throw new Refusal(reason);
}
