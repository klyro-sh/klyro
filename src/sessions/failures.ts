import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../fsutil.js";
import { sessionDir } from "./activity.js";
import { API_ERROR_WORDS, API_ERRORS, type ApiErrorWord } from "./api-errors.js";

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

/** Replaces the run of failures. */
export async function writeFailures(stateDir: string, session: string, failures: readonly Failure[]): Promise<void> {
  await writeFileAtomic(failuresFile(stateDir, session), `${JSON.stringify({ failures })}\n`);
}

/** Ends the run of failures: a turn ended normally, or the session starts without its old work. */
export async function clearFailures(stateDir: string, session: string): Promise<void> {
  await rm(failuresFile(stateDir, session), { force: true });
}

/** What a session reads when Klyro resumes it after an API error. */
export function carryOnPrompt(error: ApiErrorWord, retries: number): string {
  return (
    `Klyro: your last turn ended on ${API_ERRORS[error].what}, not because you finished. ` +
    `This is automatic retry ${retries + 1} of ${RETRY_WAITS_MS.length}. ` +
    "Carry on where you stopped, and check what already ran before you repeat it."
  );
}
