import { closeSync, constants, fstatSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { type BudgetView, budgetDir, ensureBudgetDir, GUARD_LOG, GUARD_LOG_CAP, RESOURCE_PATTERN } from "./budget.js";

/**
 * The budget guard (SPEC.md "GitHub budget"): when the owner's GraphQL or
 * core budget falls below `github.budgetGuardPercent`, Klyro slows its own
 * reads until the budget resets. The runner skips its reads, the clerk reads
 * only tickets with an open PR, `klyro worker wait-review` sleeps until the
 * reset, and the guard hook refuses sessions' `gh` reads. Each path logs once
 * per budget window to `<state>/github-budget/guard.log`.
 */

/** The guard's default share, in percent; the config schema's default too. */
export const DEFAULT_GUARD_PERCENT = 20;
/** The highest share the setting takes. */
export const MAX_GUARD_PERCENT = 50;
/** The resources the guard watches: GitHub's GraphQL and REST core budgets. */
const GUARDED: readonly string[] = ["graphql", "core"];

/** Who logs a guard note: one mark per path, resource and reset. */
export type GuardWho = "clerk" | "runner" | "wait-review" | "hook";

/** A budget below the guard's share: the resource and its reset, in epoch seconds. */
export interface BudgetLow {
  readonly resource: string;
  readonly reset: number;
}

/**
 * The guarded resource that is below `percent` of its limit and resets after
 * `now` (epoch ms), or undefined. When both are low, the one that resets
 * later. Percent 0 turns the guard off. Pure.
 */
export function budgetLow(view: BudgetView, now: number, percent: number): BudgetLow | undefined {
  if (!(percent > 0)) return undefined;
  let low: BudgetLow | undefined;
  for (const resource of GUARDED) {
    const budget = view.resources.get(resource);
    if (budget === undefined) continue;
    if (!(budget.remaining * 100 < percent * budget.limit) || !(budget.reset * 1000 > now)) continue;
    if (low === undefined || budget.reset > low.reset) low = { resource, reset: budget.reset };
  }
  return low;
}

/** The reset as `HH:MM`, in UTC. */
export function resetTime(reset: number): string {
  return new Date(reset * 1000).toISOString().slice(11, 16);
}

/**
 * `github.budgetGuardPercent` from `config.json`, read with JSON.parse only
 * (the hook loads no zod): the value when it is a whole number from 0 to 50,
 * else the default. Never throws.
 */
export function guardPercent(configFile: string): number {
  try {
    const config: unknown = JSON.parse(readFileSync(configFile, "utf8"));
    const github = typeof config === "object" && config !== null ? (config as Record<string, unknown>).github : undefined;
    const value = typeof github === "object" && github !== null ? (github as Record<string, unknown>).budgetGuardPercent : undefined;
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_GUARD_PERCENT ? value : DEFAULT_GUARD_PERCENT;
  } catch {
    return DEFAULT_GUARD_PERCENT;
  }
}

/**
 * Logs `line` to the guard's log once per `who`, resource and reset. It
 * creates the mark `guard-<who>-<resource>-<reset>` exclusively, without
 * following a symlink, and appends the line only when the mark is new; the log
 * takes nothing more once it holds GUARD_LOG_CAP bytes. Returns whether the
 * mark was new and the line was appended. Synchronous; never throws.
 */
export function noteOnce(stateDir: string, who: GuardWho, resource: string, reset: number, line: string): boolean {
  try {
    if (!RESOURCE_PATTERN.test(resource) || !Number.isSafeInteger(reset) || reset < 0) return false;
    const dir = budgetDir(stateDir);
    if (!ensureBudgetDir(dir)) return false;
    const mark = openSync(join(dir, `guard-${who}-${resource}-${reset}`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    closeSync(mark);
    const fd = openSync(join(dir, GUARD_LOG), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size >= GUARD_LOG_CAP) return false;
      writeSync(fd, `${line.replace(/[\r\n]+/g, " ")}\n`);
      return true;
    } finally {
      closeSync(fd);
    }
  } catch {
    // Already noted this window, or the folder cannot be written: nothing to log.
    return false;
  }
}

/** A guard log line: the time, who, and what it did. Holds no token or command text. */
export function guardLogLine(now: number, who: GuardWho, low: BudgetLow, percent: number, doing: string): string {
  return `${new Date(now).toISOString()} ${who}: ${low.resource} below ${percent}% until ${resetTime(low.reset)} UTC; ${doing}`;
}
