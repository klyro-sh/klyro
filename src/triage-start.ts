/**
 * What decides whether a triage session may start, and the start the clerk
 * makes for pull requests of the triage (SPEC.md "Triage pull requests") and for
 * failures on `main` (SPEC.md "A failure on `main`"). The
 * daily step's own start is `triageIfDue` in ./commands/extras.ts.
 */
import type { Clock } from "./clock.js";
import type { KlyroConfig } from "./config.js";
import type { FrictionLog } from "./friction.js";
import { errorReason } from "./pipeline/errors.js";
import { roleRuntime } from "./runtimes/index.js";
import type { SessionService, SessionView } from "./sessions/service.js";
import { readResumedAt, readTriageRuns, recordTriageStartForFailures, recordTriageStartForPulls, TRIAGE_SESSION, triagePause } from "./triage-cost.js";

/** How the prompt of every triage session begins. */
export const TRIAGE_PROMPT = "You are the Klyro triage session. Load the klyro:triage skill and follow it.";

/**
 * What the prompt of every triage session also holds while
 * `selfImprovement.qualityGate` is off, whatever the session is for. The
 * triage's playbook says that this text goes before its own.
 */
export const GATE_OFF_PROMPT =
  "The quality gate is off (selfImprovement.qualityGate): do not follow quality-gate.md. When you open a pull request from a branch of the repository, open it ready for review, and still run `klyro triage follow` on it. " +
  "Mark an open draft of the triage ready once its fix is complete, but leave one as it is that waits for an answer of the owner or in which a scan found a secret. " +
  "Only when `klyro/security` or `klyro/review` failed on a head, settle that result as quality-gate.md says, and never push only to make it go away. This does not change whether you open pull requests or issues.";

/** Whether the triage session is among these and has not ended. */
export const triageIsLive = (sessions: readonly SessionView[]): boolean =>
  sessions.some((v) => v.record.name === TRIAGE_SESSION && v.state !== "exited" && v.state !== "gone");

export interface TriageStateDeps {
  readonly sessions: Pick<SessionService, "list" | "transcriptsFor">;
  readonly friction: Pick<FrictionLog, "read">;
  readonly stateDir: string;
}

export interface TriageStateOptions {
  /** Also read what each run spent, from transcripts changed since this time. */
  readonly usageSince?: number;
  /** False records nothing about the sessions it lists (a dry run). */
  readonly record?: boolean;
}

/** The stop rule's state, from the recorded runs and the friction log. */
export async function triageState({ sessions, friction, stateDir }: TriageStateDeps, stopAfter: number, { usageSince, record = true }: TriageStateOptions = {}) {
  const transcripts = usageSince !== undefined ? sessions.transcriptsFor("triage") : undefined;
  const runs = await readTriageRuns({
    stateDir,
    friction: await friction.read(),
    ...(transcripts !== undefined ? { transcripts } : {}),
    usage: usageSince !== undefined,
    ...(usageSince !== undefined ? { usageSince } : {}),
  });
  const inFlight = triageIsLive(await sessions.list({ record }));
  return { runs, inFlight, ...triagePause(runs, stopAfter, await readResumedAt(stateDir), inFlight) };
}

/** `off`: `selfImprovement.enabled` is off. `paused`: the stop rule holds the triage. */
export type TriageStartAnswer = "started" | "off" | "paused";

/** What the clerk starts a session for: this many pull requests of the triage, or this many failures on `main`. */
export type TriageRunFor = { readonly pulls: number } | { readonly failures: number };

/** Starts a triage session with this prompt. Throws when it could not start. */
export type StartTriage = (prompt: string, what: TriageRunFor, note: (line: string) => void) => Promise<TriageStartAnswer>;

export interface TriageStarterDeps extends TriageStateDeps {
  readonly sessions: Pick<SessionService, "list" | "transcriptsFor" | "startTriage">;
  readonly config: KlyroConfig;
  readonly clock: Clock;
  /** Answers what a start would, and starts and records nothing. */
  readonly dryRun?: boolean | undefined;
}

/** The start for the clerk. It leaves `triage.last` alone, so the daily triage still comes. */
export function triageStarter(deps: TriageStarterDeps): StartTriage {
  const { config, sessions, stateDir, clock } = deps;
  const dryRun = deps.dryRun === true;
  return async (prompt, what, note) => {
    if (!config.selfImprovement.enabled) return "off";
    if ((await triageState(deps, config.selfImprovement.triageStopAfter, { record: !dryRun })).paused) return "paused";
    if (dryRun) return "started";
    try {
      await sessions.startTriage(prompt);
    } catch (error) {
      // The start can fail after tmux made the session, or because another start came first: one that is there is enough.
      if (!triageIsLive(await sessions.list().catch(() => []))) throw error;
      note(`a triage session is there, though its start failed (${errorReason(error)}); this run is not in the triage's cost report`);
      return "started";
    }
    try {
      const run = { at: clock.now(), runtime: roleRuntime(config, "triage") };
      await ("failures" in what ? recordTriageStartForFailures(stateDir, { ...run, ...what }) : recordTriageStartForPulls(stateDir, { ...run, ...what }));
    } catch (error) {
      note(`the triage session started, but its run could not be recorded for the cost report (${errorReason(error)})`);
    }
    return "started";
  };
}
