import type { SessionActivity } from "./activity.js";
import type { SessionState, SessionView } from "./service.js";

/** States in which a worker's program is up, so it can hold a working slot. */
const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

/** How long after its turn ended a worker is asleep: an answer that comes at once keeps its slot. */
export const ASLEEP_AFTER_MS = 2 * 60_000;

/** The most sleeping workers left out of the count, per slot, so a long absence never piles up sessions without end. */
export const SLEEPERS_PER_SLOT = 2;

export function liveWorkers(sessions: readonly SessionView[]): SessionView[] {
  return sessions.filter((v) => v.record.role === "worker" && LIVE.has(v.state));
}

/**
 * When a worker's turn ended, for one that only a typed line starts again: it
 * waits on an answer, a review, a merge or another ticket. Undefined while it
 * may still work: a turn that asked a question goes on, and a background shell
 * runs and resumes the turn.
 */
function turnEndedAt(activity: SessionActivity): number | undefined {
  if ((activity.background ?? 0) > 0) return undefined;
  if (activity.state === "idle") return activity.since;
  return activity.state === "waiting-manager" ? activity.turnEndedAt : undefined;
}

/**
 * How many working slots the live workers take, and how many sleep without
 * taking one. Only a worker whose turn ended ASLEEP_AFTER_MS ago sleeps. One
 * that works, runs a background shell, shows a prompt, went quiet or stalled
 * on an error takes its slot, and so does one whose activity is not known.
 */
export function workerSlots(live: readonly SessionView[], limit: number, now: number): { readonly taken: number; readonly asleep: number } {
  const sleeping = live.filter((v) => {
    const ended = v.state === "running" && v.activity !== undefined ? turnEndedAt(v.activity) : undefined;
    return ended !== undefined && now - ended >= ASLEEP_AFTER_MS;
  });
  const asleep = Math.min(sleeping.length, limit * SLEEPERS_PER_SLOT);
  return { taken: live.length - asleep, asleep };
}

/** What a "limit reached" text adds for the sleeping workers it did not count. */
export function asleepClause(asleep: number): string {
  return asleep === 0 ? "" : `, besides ${asleep} asleep`;
}
