import type { CiJob, DefaultBranchCiRun } from "../codehost/codehost.js";
import { type TicketRef, ticketRepo, ticketRepoKey } from "../refs.js";
import { errorReason } from "./errors.js";

/**
 * The CI job GitHub sometimes never gives a runner and cancels after about 15
 * minutes. Matched by name, never by matrix or job id, so it holds whether
 * the macOS check is a matrix entry or its own job (klyro-sh/klyro#354).
 */
export const MACOS_JOB = "Full check (macos-latest)";

/**
 * How many times a CI run of a PR is re-run: Klyro's rules allow re-running a
 * CI failure up to three times. Two uses share it: the clerk's re-run of a
 * macOS job that got no runner (MACOS_RERUNS, counted per head), and a worker's
 * `klyro change rerun` (src/sessions/own-change.ts, counted per run by the
 * attempt GitHub gives).
 */
export const CI_RUN_RERUNS = 3;

/**
 * How many times the clerk re-runs a macOS job that got no runner, per head;
 * after the last re-run also loses its runner, the clerk stops and tells the
 * manager.
 */
export const MACOS_RERUNS = CI_RUN_RERUNS;

/**
 * True when a run lost its macOS job for want of a runner: that job was
 * cancelled without a runner and before any step, and every other job
 * succeeded or was skipped. A macOS job cancelled after it ran steps (a newer
 * push, a real timeout), or a run where another job failed, is not a loss.
 */
export function runnerLess(jobs: readonly CiJob[]): boolean {
  const macos = jobs.find((job) => job.name === MACOS_JOB);
  if (macos === undefined) return false;
  const lost =
    macos.status === "completed" && macos.conclusion === "cancelled" && (macos.runnerName === null || macos.runnerName === "") && macos.steps === 0;
  return lost && jobs.every((job) => job === macos || job.conclusion === "success" || job.conclusion === "skipped");
}

/**
 * The last attempt of a default branch's CI run the clerk starts. Nothing
 * waits on that run the way a PR's worker does, so the clerk keeps trying for
 * hours; GitHub refuses a run's 51st attempt.
 */
export const DEFAULT_BRANCH_ATTEMPTS = 40;

/** What the default branch re-run needs from the clerk. */
export interface DefaultBranchRerunDeps {
  read(at: TicketRef): Promise<DefaultBranchCiRun | undefined>;
  rerun(at: TicketRef, runId: number): Promise<void>;
  readonly dryRun: boolean;
}

/**
 * Re-runs a repo's default branch CI when its newest run lost only the macOS
 * job, for want of a runner. Only the newest run counts: its commit holds
 * every earlier merge, so testing it tests them all, and older lost runs would
 * only take runners from it. Keeps no state: a run that was just re-run is not
 * completed, and GitHub counts the attempts. Never throws. `once` keys a note that would
 * come back every run until something changes: the caller says it once.
 */
export async function rerunDefaultBranch(at: TicketRef, deps: DefaultBranchRerunDeps): Promise<{ readonly action?: string; readonly note?: string; readonly once?: string }> {
  const repo = ticketRepo(at);
  let run: DefaultBranchCiRun | undefined;
  try {
    run = await deps.read(at);
  } catch (error) {
    return { note: `${repo}: could not read its default branch's CI run (${errorReason(error)}); read again next run` };
  }
  if (run === undefined || run.status !== "completed" || !runnerLess(run.jobs)) return {};
  const once = `main-rerun-note:${ticketRepoKey(at)}:${run.id}:${run.attempt}`;
  const where = `${repo} ${run.branch} at ${run.headSha.slice(0, 7)}`;
  if (run.attempt >= DEFAULT_BRANCH_ATTEMPTS) {
    return { note: `${where}: GitHub had no runner for ${MACOS_JOB} in ${run.attempt} attempts; not re-run again. Run: ${run.url}`, once };
  }
  const what = `re-run ${MACOS_JOB} on ${where} (no runner, attempt ${run.attempt + 1} of ${DEFAULT_BRANCH_ATTEMPTS})`;
  if (deps.dryRun) return { action: `would ${what}` };
  try {
    await deps.rerun(at, run.id);
  } catch (error) {
    return { note: `${where}: the macOS re-run failed (${errorReason(error)}); tried again each run`, once };
  }
  return { action: what };
}
