import { fileURLToPath } from "node:url";
import type { Runner } from "../exec.js";
import type { LockOptions } from "../lock.js";
import type { Env, KlyroPaths } from "../paths.js";
import { detectPlatform, type Platform } from "../platform/index.js";
import { readActivity, recordActivity } from "../sessions/activity.js";
import { DEFAULT_HOOK_KIND, hookAdapter } from "../runtimes/hook-adapters.js";
import { API_ERRORS, type ApiErrorWord } from "../sessions/api-errors.js";
import { type Failure, FAILURE_RUN_MS, RETRY_WAITS_MS, readFailures, updateFailures } from "../sessions/failures.js";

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
  return sessionLauncher(deps, "carry-on");
}

/** Starts `klyro session resume-wait <session> <at>` the same way, for a compact wait. */
export function resumeWaitLauncher(deps: LauncherDeps): CarryOnLauncher {
  return sessionLauncher(deps, "resume-wait");
}

function sessionLauncher(deps: LauncherDeps, command: "carry-on" | "resume-wait"): CarryOnLauncher {
  const bin = fileURLToPath(new URL("../bin.js", import.meta.url));
  return async (session, at) => {
    const argv = [process.execPath, bin, "session", command, session, String(at)];
    if (deps.detach !== undefined) return deps.detach(argv);
    await detectPlatform({ platform: process.platform, run: deps.run, paths: deps.paths, env: deps.env }).detach(argv);
  };
}

/**
 * `klyro hook stop-failure`: a turn ended on an API error. Records it, and for
 * an error that may pass by itself schedules a carry-on prompt, at most
 * RETRY_WAITS_MS.length times in a run of failures. `options.kind` is the runtime kind
 * that sent the call; one without such a hook records nothing. Never fails and
 * prints nothing: a hook must not break the session.
 */
export async function runStopFailureHook(
  env: Env,
  stdin: string,
  stateDir: string,
  now: number,
  launch: CarryOnLauncher,
  options: { readonly lock?: LockOptions; readonly kind?: string | undefined } = {},
): Promise<void> {
  const { lock, kind = DEFAULT_HOOK_KIND } = options;
  const session = env.KLYRO_SESSION;
  if (session === undefined || session === "") return;
  // Unreadable input counts as an unknown error.
  const event = hookAdapter(kind)?.event("stop-failure", stdin);
  // A subagent's failure: its parent's turn goes on.
  if (event?.kind !== "stop-failure" || event.fromHelper) return;
  try {
    await recordFailure({ session, stateDir, now, launch, lock, error: event.error, transcriptPath: event.transcriptPath });
  } catch {
    // The portal then shows the transcript's age alone.
  }
}

async function recordFailure(f: {
  readonly session: string;
  readonly stateDir: string;
  readonly now: number;
  readonly launch: CarryOnLauncher;
  /** How to wait for the lock on failures.json; tests replace it. */
  readonly lock: LockOptions | undefined;
  readonly error: ApiErrorWord;
  readonly transcriptPath: string | undefined;
}): Promise<void> {
  const { session, stateDir, now, error } = f;
  // A worker that asked its manager resumes on the answer, not on a retry.
  const asking = (await readActivity(stateDir, session))?.askedAt !== undefined;
  const plan = (kept: readonly Failure[]) => {
    const last = kept.at(-1);
    const run = last !== undefined && now - last.at < FAILURE_RUN_MS ? kept : [];
    const retries = run.filter((failure) => failure.retryAt !== undefined).length;
    const wait = API_ERRORS[error].group === "retried" && !asking ? RETRY_WAITS_MS[retries] : undefined;
    return { run, retries, retryAt: wait !== undefined ? now + wait : undefined };
  };
  let planned: ReturnType<typeof plan> | undefined;
  try {
    await updateFailures(
      stateDir,
      session,
      (kept) => {
        planned = plan(kept);
        return [...planned.run, { at: now, error, ...(planned.retryAt !== undefined ? { retryAt: planned.retryAt } : {}) }];
      },
      f.lock,
    );
  } catch {
    // Not counted, so not retried: a retry nobody counts could go on for ever. The session reads as stalled.
    planned = { ...plan(await readFailures(stateDir, session)), retryAt: undefined };
  }
  if (planned === undefined) return;
  const { run, retries, retryAt } = planned;
  const record = (due: number | undefined) =>
    recordActivity(
      stateDir,
      session,
      {
        event: "stop-failure",
        ...(f.transcriptPath !== undefined ? { transcriptPath: f.transcriptPath } : {}),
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
    await updateFailures(
      stateDir,
      session,
      (failures) => (failures.some((failure) => failure.at === now) ? failures.map((failure) => (failure.at === now ? { at: now, error } : failure)) : undefined),
      f.lock,
    ).catch(() => undefined);
    const current = await readActivity(stateDir, session);
    if (current?.event === "stop-failure" && Date.parse(current.at) === now) await record(undefined);
  }
}
