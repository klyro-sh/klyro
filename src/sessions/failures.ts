import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { systemClock } from "../clock.js";
import { writeFileAtomic } from "../fsutil.js";
import { type LockOptions, withLock } from "../lock.js";
import type { StartedRole } from "../runtimes/choices.js";
import { sessionDir } from "./activity.js";
import { API_ERROR_WORDS, API_ERRORS, type ApiErrorWord, LOGIN_PROBLEM } from "./api-errors.js";

/** How long a session waits before each automatic retry; after the last one it stalls until someone helps. */
export const RETRY_WAITS_MS: readonly number[] = [60_000, 3 * 60_000, 10 * 60_000];
/** A failure this long after the last one starts a new run of failures. */
export const FAILURE_RUN_MS = 30 * 60_000;

const failuresSchema = z.object({
  failures: z.array(z.object({ at: z.number(), error: z.enum(API_ERROR_WORDS), retryAt: z.number().optional() })),
});
/** One turn that ended on an API error; `retryAt` is set when a retry was scheduled. */
export type Failure = z.infer<typeof failuresSchema>["failures"][number];

/** `sessions/<session>/failures.json`: the session's current run of failures. */
export function failuresFile(stateDir: string, session: string): string {
  return join(sessionDir(stateDir, session), "failures.json");
}

/** The current run of failures; a missing or broken file counts as none. */
export async function readFailures(stateDir: string, session: string): Promise<Failure[]> {
  try {
    const parsed = failuresSchema.safeParse(JSON.parse(await readFile(failuresFile(stateDir, session), "utf8")));
    return parsed.success ? parsed.data.failures : [];
  } catch {
    return [];
  }
}

/** Two hooks of one session change the file one after the other; the wait is short, since a hook holds up its session. */
export const failuresLock: LockOptions = { clock: systemClock, waitMs: 2_000, retryMs: 20 };

/**
 * Changes the run of failures under its lock: `change` gets the run as it is
 * and returns the new one, or undefined to leave it. Throws when the lock
 * cannot be taken in time, with nothing changed.
 */
export async function updateFailures(
  stateDir: string,
  session: string,
  change: (failures: readonly Failure[]) => readonly Failure[] | undefined,
  lock: LockOptions = failuresLock,
): Promise<void> {
  const file = failuresFile(stateDir, session);
  await withLock(`${file}.lock`, lock, async () => {
    const next = change(await readFailures(stateDir, session));
    if (next !== undefined) await writeFileAtomic(file, `${JSON.stringify({ failures: next })}\n`);
  });
}

/**
 * Ends the run of failures: a turn ended normally, or the session starts
 * without its old work. Never fails: a run that could not be ended is over 30
 * minutes after its last failure.
 */
export async function clearFailures(stateDir: string, session: string, lock: LockOptions = failuresLock): Promise<void> {
  try {
    const file = failuresFile(stateDir, session);
    await withLock(`${file}.lock`, lock, () => rm(file, { force: true }));
  } catch {
    // The run stays until it is too old to count.
  }
}

/** What a session reads when Klyro resumes it after an API error. */
export function carryOnPrompt(error: ApiErrorWord, retries: number): string {
  return (
    `Klyro: your last turn ended on ${API_ERRORS[error].what}, not because you finished. ` +
    `This is automatic retry ${retries + 1} of ${RETRY_WAITS_MS.length}. ` +
    "Carry on where you stopped, and check what already ran before you repeat it."
  );
}

/** What a session reads when Klyro resumes it after the owner signed in again. */
export function signedInPrompt(role: StartedRole): string {
  return (
    `Klyro: your last turn ended on ${LOGIN_PROBLEM}, not because you finished. The runtime is signed in again. ` +
    "Carry on where you stopped, and check what already ran before you repeat it." +
    (role === "manager" ? " Make sure exactly one `klyro events wait` watcher is running." : "")
  );
}

/** What a worker reads when the stall watchdog restarts it with its conversation after its automatic retries; Klyro's fixed words only. */
export function restartPrompt(error: ApiErrorWord): string {
  return (
    `Klyro: your last turn ended on ${API_ERRORS[error].what}, and ${RETRY_WAITS_MS.length} automatic retries did not get past it, ` +
    "so Klyro restarted this session with its conversation. Processes you started before are gone. " +
    "Check your branch, your pull request and its checks, then carry on where you stopped, and check what already ran before you repeat it."
  );
}
