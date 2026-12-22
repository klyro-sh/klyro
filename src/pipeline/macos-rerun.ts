import type { CiJob } from "../codehost/codehost.js";

/**
 * The CI job GitHub sometimes never gives a runner and cancels after about 15
 * minutes. Matched by name, never by matrix or job id, so it holds whether
 * the macOS check is a matrix entry or its own job (klyro-sh/klyro#354).
 */
export const MACOS_JOB = "Full check (macos-latest)";

/**
 * How many times the clerk re-runs a macOS job that got no runner, per head.
 * Klyro's rules allow re-running a CI failure unrelated to the change up to
 * three times; after the third re-run also loses its runner, the clerk stops
 * and tells the manager.
 */
export const MACOS_RERUNS = 3;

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
