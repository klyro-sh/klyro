import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./fsutil.js";
import { ACTIVITY_STATES, type ActivityState } from "./sessions/activity-states.js";

/**
 * Why a due triage did not start: the session of an earlier one is still
 * there. The reasons are a fixed list, so no text from a screen, a
 * transcript, a hook or tmux reaches the daily log, this file or the doctor.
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

/** Each reason in words, for the daily line and the doctor's. */
export const HOLD_WORDS: Readonly<Record<HoldReason, string>> = {
  working: "it is working",
  "waiting-permission": "it waits on a permission prompt",
  "waiting-input": "it waits on a question",
  "waiting-manager": "it waits on a manager",
  retrying: "it retries after an API error",
  stalled: "it is stalled on an API error",
  quiet: "its turn has not ended, and it has gone quiet",
  "needs-trust": "it waits on the folder-trust prompt",
  exited: "its program has ended",
  gone: "its tmux session is gone",
  "idle-recently": "its turn ended less than 60 minutes ago",
  "activity-unreadable": "its activity cannot be read",
  "background-shell": "a background shell it started is still open",
  "shells-unreadable": "its background shells cannot be read",
  menu: "its screen shows a menu or prompt",
  "typed-text": "its input box holds text that was not sent",
  "no-input-box": "its screen shows no input box",
  "screen-unreadable": "its screen cannot be read",
  "not-stopped": "it has finished but could not be stopped",
};

const holdSchema = z.object({
  /** When the hold began. */
  since: z.iso.datetime(),
  /** The held-back session's own start, which tells its hold from a later session's. */
  startedAt: z.iso.datetime(),
  reason: z.enum(HOLD_REASONS as [HoldReason, ...HoldReason[]]),
});
export type TriageHold = z.infer<typeof holdSchema>;

/** `<state>/triage-held.json`: the hold of a due triage, while there is one. */
export function triageHeldFile(stateDir: string): string {
  return join(stateDir, "triage-held.json");
}

/** The recorded hold, or undefined when there is none, it does not parse or it begins in the future. */
export async function readTriageHold(stateDir: string, now: number): Promise<TriageHold | undefined> {
  try {
    const parsed = holdSchema.safeParse(JSON.parse(await readFile(triageHeldFile(stateDir), "utf8")));
    return parsed.success && Date.parse(parsed.data.since) <= now ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Records a hold, keeping the time it began while the same session holds. Never throws: returns what the daily line adds, empty when written. */
export async function recordTriageHold(stateDir: string, held: { readonly startedAt: string; readonly reason: HoldReason }, now: number): Promise<string> {
  const before = await readTriageHold(stateDir, now);
  const since = before?.startedAt === held.startedAt ? before.since : new Date(now).toISOString();
  const hold: TriageHold = { since, startedAt: held.startedAt, reason: held.reason };
  return noted("written", () => writeFileAtomic(triageHeldFile(stateDir), `${JSON.stringify(hold)}\n`));
}

/** Removes the recorded hold. Never throws: returns what the daily line adds, empty when there is none left. */
export async function clearTriageHold(stateDir: string): Promise<string> {
  return noted("removed", () => rm(triageHeldFile(stateDir), { force: true }));
}

async function noted(done: string, change: () => Promise<void>): Promise<string> {
  try {
    await change();
    return "";
  } catch (error) {
    return `; triage-held.json could not be ${done} (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`;
  }
}
