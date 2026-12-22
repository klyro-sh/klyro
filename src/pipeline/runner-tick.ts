import { readFile } from "node:fs/promises";
import { uptime } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { type ContextDeps } from "../context.js";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { writeFileAtomic } from "../fsutil.js";

/** How often the runner job ticks. A run starts at the first tick `runner.intervalMinutes` after the last one, so a new interval needs no `klyro install`. */
export const RUNNER_TICK_MINUTES = 5;

/** A tick can come a little early; without this a run would slip a whole tick. */
const DUE_SLACK_MS = 60_000;

const tickSchema = z.object({ lastRunAt: z.string() });

/** When the runner job last started a run; a `klyro runner` by hand is not counted. */
export function runnerTickFile(stateDir: string): string {
  return join(stateDir, "runner-tick.json");
}

/** The last scheduled run's start in epoch ms; a missing or malformed file reads as none. */
async function readLastRun(stateDir: string): Promise<number | undefined> {
  try {
    const parsed = tickSchema.safeParse(JSON.parse(await readFile(runnerTickFile(stateDir), "utf8")));
    const at = parsed.success ? Date.parse(parsed.data.lastRunAt) : Number.NaN;
    return Number.isNaN(at) ? undefined : at;
  } catch {
    return undefined;
  }
}

/** Whether a scheduled run is due. A run from before the machine started, or from a clock set back since, does not count. */
export function runnerDue(lastRun: number | undefined, intervalMinutes: number, now: number, bootedAt: number): boolean {
  if (lastRun === undefined || lastRun > now || lastRun < bootedAt) return true;
  return now - lastRun >= intervalMinutes * 60_000 - DUE_SLACK_MS;
}

/**
 * Whether the runner job's tick should run now. A tick that should is recorded
 * before the run, so one that fails is tried again an interval later. Reads
 * local files only: a tick that is not due costs no GitHub request.
 */
export async function takeRunnerTick(deps: ContextDeps, uptimeSeconds: () => number = uptime): Promise<boolean> {
  const { config } = await loadConfig(deps.paths.configFile);
  const now = (deps.clock ?? systemClock).now();
  const { stateDir } = deps.paths;
  if (!runnerDue(await readLastRun(stateDir), config.runner.intervalMinutes, now, now - uptimeSeconds() * 1000)) return false;
  await writeFileAtomic(runnerTickFile(stateDir), `${JSON.stringify({ lastRunAt: new Date(now).toISOString() })}\n`);
  return true;
}
