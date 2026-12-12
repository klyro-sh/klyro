import { fileURLToPath } from "node:url";
import type { Runner } from "../exec.js";
import type { Env, KlyroPaths } from "../paths.js";
import { detectPlatform, type Platform } from "../platform/index.js";
import { readActivity, recordActivity } from "../sessions/activity.js";
import { API_ERRORS, type ApiErrorWord, apiErrorWord } from "../sessions/api-errors.js";
import { FAILURE_RUN_MS, readFailures, RETRY_WAITS_MS, writeFailures } from "../sessions/failures.js";

/** Starts the process that sends the carry-on prompt once the retry is due. */
export type CarryOnLauncher = (session: string, at: number) => Promise<void>;

export interface LauncherDeps {
  readonly run: Runner;
  readonly paths: KlyroPaths;
  readonly env: Env;
  /** Starts a process that outlives this one; tests pass a fake. Defaults to the platform's. */
  readonly detach?: Platform["detach"];
}

/** The real launcher: this build's own `bin.js`, since a bare `klyro` may be missing from PATH or be another version. */
export function carryOnLauncher(deps: LauncherDeps): CarryOnLauncher {
  const bin = fileURLToPath(new URL("../bin.js", import.meta.url));
  return async (session, at) => {
    const argv = [process.execPath, bin, "session", "carry-on", session, String(at)];
    if (deps.detach !== undefined) return deps.detach(argv);
    await detectPlatform({ platform: process.platform, run: deps.run, paths: deps.paths, env: deps.env }).detach(argv);
  };
}

/**
 * `klyro hook stop-failure`: a turn ended on an API error. Records it, and for
 * an error that may pass by itself schedules a carry-on prompt, at most
 * RETRY_WAITS_MS.length times in a run of failures. Never fails and prints
 * nothing: a hook must not break the session.
 */
export async function runStopFailureHook(env: Env, stdin: string, stateDir: string, now: number, launch: CarryOnLauncher): Promise<void> {
  const session = env.KLYRO_SESSION;
  if (session === undefined || session === "") return;
  let input: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(stdin);
    if (typeof value === "object" && value !== null) input = value as Record<string, unknown>;
  } catch {
    // Unreadable input counts as an unknown error.
  }
  // A subagent's failure: its parent's turn goes on.
  if (input.agent_id !== undefined) return;
  try {
    await recordFailure({ session, stateDir, now, launch, error: apiErrorWord(input.error), transcriptPath: input.transcript_path });
  } catch {
    // The portal then shows the transcript's age alone.
  }
}

async function recordFailure(f: {
  readonly session: string;
  readonly stateDir: string;
  readonly now: number;
  readonly launch: CarryOnLauncher;
  readonly error: ApiErrorWord;
  readonly transcriptPath: unknown;
}): Promise<void> {
  const { session, stateDir, now, error } = f;
  const kept = await readFailures(stateDir, session);
  const last = kept.at(-1);
  const run = last !== undefined && now - last.at < FAILURE_RUN_MS ? kept : [];
  const retries = run.filter((failure) => failure.retryAt !== undefined).length;
  const wait = API_ERRORS[error].group === "retried" ? RETRY_WAITS_MS[retries] : undefined;
  // A worker that asked its manager resumes on the answer, not on a retry.
  const asking = (await readActivity(stateDir, session))?.askedAt !== undefined;
  const retryAt = wait !== undefined && !asking ? now + wait : undefined;

  await writeFailures(stateDir, session, [...run, { at: now, error, ...(retryAt !== undefined ? { retryAt } : {}) }]);
  const record = (due: number | undefined) =>
    recordActivity(
      stateDir,
      session,
      {
        event: "stop-failure",
        ...(typeof f.transcriptPath === "string" ? { transcriptPath: f.transcriptPath } : {}),
        failure: { error, retries, runAt: run[0]?.at ?? now, ...(due !== undefined ? { retryAt: due } : {}) },
      },
      now,
    );
  await record(retryAt);
  if (retryAt === undefined) return;
  try {
    await f.launch(session, now);
  } catch {
    // Nothing will send the prompt, so it does not count as a retry and the session must not read as retrying.
    // What the session did while the launch failed stands.
    const failures = await readFailures(stateDir, session);
    if (failures.some((failure) => failure.at === now)) {
      await writeFailures(stateDir, session, failures.map((failure) => (failure.at === now ? { at: now, error } : failure)));
    }
    const current = await readActivity(stateDir, session);
    if (current?.event === "stop-failure" && Date.parse(current.at) === now) await record(undefined);
  }
}
