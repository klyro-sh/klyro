import type { Env } from "../paths.js";
import { DEFAULT_HOOK_KIND, failsClosed, hookAdapter } from "../runtimes/hook-adapters.js";
import type { HookEvent } from "../runtimes/types.js";
import { type ActivityInput, recordActivity } from "../sessions/activity.js";
import { clearFailures } from "../sessions/failures.js";
import type { Clock } from "../clock.js";
import { asksInChat, CHAT_QUESTION_REASON } from "./chat-question.js";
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
 * Records one activity hook for the Klyro session in `env`, and returns what
 * the hook prints: "" but for a manager's turn that ends on a question in
 * chat, which goes on once so the question reaches the inbox, and for a worker
 * whose canary is not settled, which goes on with what it gets next. `kind` is the
 * runtime kind that sent the call; one without an adapter records nothing.
 * Never fails: a hook must not break the session.
 */
export async function runActivityHook(hook: string, env: Env, stdin: string, stateDir: string, clock: Clock, options: { readonly kind?: string | undefined } = {}): Promise<string> {
  const { kind = DEFAULT_HOOK_KIND } = options;
  const now = clock.now();
  const session = env.KLYRO_SESSION;
  if (session === undefined || session === "") return "";
  const adapter = hookAdapter(kind);
  if (adapter === undefined) return "";
  // Unreadable input still records the event.
  const event = ACTIVITY_HOOKS.has(hook) ? adapter.event(hook, stdin) : undefined;
  const activity = event !== undefined ? hookActivity(event) : undefined;
  if (activity === undefined) return "";
  // A worker on a kind that fails closed gets its own prompt only here, once its canary passed (src/sessions/canary.ts).
  if (event?.kind === "stop" && failsClosed(kind)) {
    const { settleCanary } = await import("../sessions/canary.js");
    // An error hands nothing over; the clerk then ends the session.
    const reason = await settleCanary({ stateDir, session, worktree: env.KLYRO_ROOT, clock }).catch(() => undefined);
    // Not recorded as a turn's end: the turn goes on.
    if (reason !== undefined) return adapter.reply("stop", { kind: "go-on", reason });
  }
  // Not recorded as a turn's end, since the turn goes on; at most once a turn, so it always ends.
  if (event?.kind === "stop" && env.KLYRO_ROLE === "manager" && event.continued !== true && asksInChat(event.lastMessage ?? "")) {
    // Counted for the scorecard: what the extra turns cost against what they brought.
    await import("../chat-questions.js").then(({ recordSentBack }) => recordSentBack(stateDir, { at: now, session })).catch(() => {});
    return adapter.reply("stop", { kind: "go-on", reason: CHAT_QUESTION_REASON });
  }
  try {
    await recordActivity(stateDir, session, activity, now);
    // A turn that ended normally ends a run of API errors.
    if (hook === "stop") await clearFailures(stateDir, session);
  } catch {
    // The portal then shows the transcript's age alone.
  }
  // Only a worker records a wait.
  if (hook !== "stop" || env.KLYRO_ROLE !== "worker") return "";
  try {
    // The first turn end after `klyro worker waiting` is the one the wait covers.
    await updateWait(stateDir, session, (wait) => onStop(wait, now), waitLock(clock));
  } catch {
    // A wait that cannot be read or written is left as it is: the nudge or the worker-idle event follows.
  }
  return "";
}
