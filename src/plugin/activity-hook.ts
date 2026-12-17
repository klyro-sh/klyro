import type { Env } from "../paths.js";
import { CLAUDE_CODE_HOOKS } from "../runtimes/claude-code/hooks.js";
import type { HookEvent } from "../runtimes/types.js";
import { type ActivityInput, recordActivity } from "../sessions/activity.js";
import { clearFailures } from "../sessions/failures.js";
import type { Clock } from "../clock.js";
import { onStop, updateWait, waitLock } from "../sessions/wait.js";

/**
 * The hooks that only record a session's activity. They run on every turn end
 * and notification, so `bin.ts` runs them without loading the whole CLI.
 */
export const ACTIVITY_HOOKS: ReadonlySet<string> = new Set(["notification", "stop", "session-end"]);

/** A hook event as an activity record; undefined for an event that records nothing here. */
export function hookActivity(event: HookEvent): ActivityInput | undefined {
  const path = event.transcriptPath !== undefined ? { transcriptPath: event.transcriptPath } : {};
  switch (event.kind) {
    case "notification":
      return { event: "notification", ...path, ...(event.message !== undefined ? { message: event.message } : {}), notificationType: event.need };
    case "stop":
      return { event: "stop", ...path };
    case "session-end":
      return { event: "session-end", ...path, ...(event.reason !== undefined ? { message: event.reason } : {}), endedByOwner: event.byOwner };
    default:
      return undefined;
  }
}

/**
 * Records one activity hook for the Klyro session in `env`. Never fails and
 * prints nothing: a hook must not break the session.
 */
export async function runActivityHook(hook: string, env: Env, stdin: string, stateDir: string, clock: Clock): Promise<void> {
  const now = clock.now();
  const session = env.KLYRO_SESSION;
  if (session === undefined || session === "") return;
  // Unreadable input still records the event.
  const event = ACTIVITY_HOOKS.has(hook) ? CLAUDE_CODE_HOOKS.event(hook, stdin) : undefined;
  const activity = event !== undefined ? hookActivity(event) : undefined;
  if (activity === undefined) return;
  try {
    await recordActivity(stateDir, session, activity, now);
    // A turn that ended normally ends a run of API errors.
    if (hook === "stop") await clearFailures(stateDir, session);
  } catch {
    // The portal then shows the transcript's age alone.
  }
  // Only a worker records a wait.
  if (hook !== "stop" || env.KLYRO_ROLE !== "worker") return;
  try {
    // The first turn end after `klyro worker waiting` is the one the wait covers.
    await updateWait(stateDir, session, (wait) => onStop(wait, now), waitLock(clock));
  } catch {
    // A wait that cannot be read or written is left as it is: the nudge or the worker-idle event follows.
  }
}
