import type { Clock } from "../clock.js";
import { type CanaryRead, NO_ANSWER, NO_REFUSAL_SEEN, readCanary, RECORD_UNREADABLE, unproven } from "../sessions/canary.js";
import { DEFAULT_SCREEN_READER } from "../runtimes/index.js";
import type { SessionService, SessionState, SessionView } from "../sessions/service.js";
import { errorReason } from "./errors.js";
import type { ClerkState } from "./state.js";
import { endedTurnOn, type WatchdogDeps } from "./watchdog.js";

/** How long a session has for its canary, not counting the time it waits for the owner. */
export const CANARY_WAIT_MS = 20 * 60_000;
/** A clerk run longer ago than this means the machine slept or the clerk stood still: the wait starts again. */
export const CLERK_GAP_MS = 15 * 60_000;

const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

export interface CanaryWatchDeps {
  readonly sessions: Pick<SessionService, "readScreen" | "endUnproven">;
  readonly stateDir: string;
  readonly clock: Clock;
  readonly dryRun?: boolean;
  readonly screens?: NonNullable<WatchdogDeps["screens"]> | undefined;
}

export interface CanaryWatch {
  /** The sessions ended in this run, by name, with the reason: no later step follows them. */
  readonly ended: ReadonlyMap<string, string>;
  /** The live sessions whose canary has not passed, by name: nothing may be typed into them. */
  readonly unproven: ReadonlySet<string>;
}

/** What the manager reads of a session Klyro ended because of its canary, in its `worker-gone` event. */
export function endedDetail(session: string, reason: string): string {
  return `Klyro ended ${session}: its check of the hooks did not pass: ${reason}. Hold the ticket and tell the owner, who decides whether to start it again`;
}

/**
 * Ends each live worker whose canary failed, or that still waits for it after
 * CANARY_WAIT_MS (src/sessions/canary.ts). Local files and screens only, so it
 * runs also when GitHub cannot be reached. A run that cannot end a session
 * notes why, and the next one tries again.
 */
export async function watchCanaries(
  deps: CanaryWatchDeps,
  state: ClerkState,
  report: { readonly actions: string[]; readonly notes: string[] },
  sessions: readonly SessionView[],
): Promise<CanaryWatch> {
  const ended = new Map<string, string>();
  const waiting = new Set<string>();
  for (const session of sessions) {
    const { name, role, startedAt } = session.record;
    if (role !== "worker" || !LIVE.has(session.state)) continue;
    const read = await readCanary(deps.stateDir, name);
    if (!unproven(read, startedAt)) continue;
    waiting.add(name);
    const reason = failure(read) ?? ((await waitedTooLong(deps, state, session)) ? NO_ANSWER : undefined);
    if (reason === undefined) continue;
    if (deps.dryRun === true) {
      report.actions.push(`would end ${name}`);
      continue;
    }
    try {
      const stands = await deps.sessions.endUnproven(name, startedAt, reason);
      if (stands === undefined) continue;
      waiting.delete(name);
      ended.set(name, stands);
      report.actions.push(`end ${name} (its check of the hooks did not pass: ${stands})`);
    } catch (error) {
      report.notes.push(`${name}: could not be ended although its check of the hooks did not pass (${errorReason(error)}); tried again next run`);
    }
  }
  return { ended, unproven: waiting };
}

/** Why the canary failed already, or undefined while it is pending. */
function failure(read: CanaryRead): string | undefined {
  if (read.kind === "unreadable") return RECORD_UNREADABLE;
  return read.kind === "ok" && read.canary.state === "failed" ? (read.canary.reason ?? NO_REFUSAL_SEEN) : undefined;
}

/** Whether a pending session had its time. The wait starts again on each run that finds it waiting for the owner, and after a gap between two clerk runs. */
async function waitedTooLong(deps: CanaryWatchDeps, state: ClerkState, session: SessionView): Promise<boolean> {
  const { name, role, startedAt } = session.record;
  const now = deps.clock.now();
  const key = `canary:${name.toLowerCase()}:${startedAt}`;
  const seenKey = `${key}:seen`;
  const started = Date.parse(startedAt);
  // Not seen before: no clerk ran since the start.
  const gap = now - (state.sent[seenKey] ?? started) > CLERK_GAP_MS;
  state.sent[seenKey] = now;
  if (gap || session.state !== "running" || (await turnEndedOnOwner(deps, name, role))) {
    state.sent[key] = now;
    return false;
  }
  return now - (state.sent[key] ?? started) >= CANARY_WAIT_MS;
}

/** Whether the session's screen says that its turn ended on a usage limit or a missing sign-in. */
async function turnEndedOnOwner(deps: CanaryWatchDeps, name: string, role: SessionView["record"]["role"]): Promise<boolean> {
  const screen = await deps.sessions.readScreen(name, { styles: true });
  return endedTurnOn(deps.screens?.(role).reader ?? DEFAULT_SCREEN_READER, screen) !== undefined;
}
