import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "./clock.js";
import type { KlyroConfig } from "./config.js";
import type { Runner } from "./exec.js";
import { AUTO_SKIP_THRESHOLD } from "./web/shared.js";
import { writeFileAtomic } from "./fsutil.js";
import { withLock } from "./lock.js";
import { PREVIOUS_DIR, short } from "./update.js";
import { type AutoUpdateView, type IsAlive, LAUNCH_LOG, UPDATE_FILES, updateDir, updateRunning, UpdatesService, type UpdatesDeps } from "./updates.js";

/**
 * Auto update (SPEC "Updating"): a scheduled tick every 10 minutes checks the
 * clone's tracked branch every `updates.intervalMinutes`, and when the clone
 * is behind it starts the same run as `klyro update`, detached. Code only: no
 * model runs and no GitHub API is called.
 */

/** Consecutive counted skips after which `klyro doctor` warns. */
export const SKIP_THRESHOLD = AUTO_SKIP_THRESHOLD;
/** A tick may fire a little early; this slack keeps a 10-minute setting from skipping every other tick. */
const DUE_SLACK_MS = 60_000;
/** How long a writer of auto.json waits for the other one. */
const AUTO_LOCK_WAIT_MS = 5_000;
/** The skip that does not count toward the threshold. */
export const RUNNING_MESSAGE = "an update is already running";

export type AutoOutcome = "current" | "started" | "skipped" | "waiting";

export interface AutoState {
  readonly lastCheckAt?: string;
  readonly last?: { readonly outcome: AutoOutcome; readonly message: string };
  readonly skips: number;
  /** Why the last counted skip happened; kept while a started run is out, so a warning still names it. */
  readonly skipReason?: string;
  readonly failed?: { readonly commit: string; readonly at: string; readonly message: string };
}

const autoStateSchema = z.object({
  lastCheckAt: z.string().optional(),
  last: z.object({ outcome: z.enum(["current", "started", "skipped", "waiting"]), message: z.string() }).optional(),
  skips: z.number().int().min(0).default(0),
  skipReason: z.string().optional(),
  failed: z.object({ commit: z.string(), at: z.string(), message: z.string() }).optional(),
});

export function autoFile(stateDir: string): string {
  return join(updateDir(stateDir), UPDATE_FILES.auto);
}

function autoLock(stateDir: string): string {
  return join(updateDir(stateDir), "auto.lock");
}

/** Replaces the credentials in every URL (`https://user:token@host`), so a remote URL with a token is never written. */
export function redactUrl(text: string): string {
  return text.replace(/:\/\/[^\s/@]+@/g, "://***@");
}

/** auto.json; an unreadable or malformed file reads as empty. */
export async function readAutoState(stateDir: string): Promise<AutoState> {
  try {
    const parsed = autoStateSchema.safeParse(JSON.parse(await readFile(autoFile(stateDir), "utf8")));
    if (parsed.success) return stripUndefined(parsed.data);
  } catch {
    // Missing or not JSON: empty.
  }
  return { skips: 0 };
}

async function autoFileExists(stateDir: string): Promise<boolean> {
  return readFile(autoFile(stateDir)).then(
    () => true,
    () => false,
  );
}

function stripUndefined(data: z.infer<typeof autoStateSchema>): AutoState {
  return {
    skips: data.skips,
    ...(data.lastCheckAt !== undefined ? { lastCheckAt: data.lastCheckAt } : {}),
    ...(data.last !== undefined ? { last: data.last } : {}),
    ...(data.skipReason !== undefined ? { skipReason: data.skipReason } : {}),
    ...(data.failed !== undefined ? { failed: data.failed } : {}),
  };
}

/**
 * Re-reads auto.json and writes `change(current)` under auto.lock, so the
 * tick and the run never lose each other's change. Throws LockTimeoutError
 * when the lock is not free within 5 seconds.
 */
export async function updateAutoState(
  stateDir: string,
  clock: Clock,
  change: (current: AutoState) => Promise<AutoState | undefined> | AutoState | undefined,
): Promise<AutoState | undefined> {
  return withLock(autoLock(stateDir), { clock, waitMs: AUTO_LOCK_WAIT_MS }, async () => {
    const next = await change(await readAutoState(stateDir));
    if (next !== undefined) await writeAutoState(stateDir, next);
    return next;
  });
}

async function writeAutoState(stateDir: string, state: AutoState): Promise<void> {
  const clean: AutoState = {
    ...(state.lastCheckAt !== undefined ? { lastCheckAt: state.lastCheckAt } : {}),
    ...(state.last !== undefined ? { last: { outcome: state.last.outcome, message: redactUrl(state.last.message) } } : {}),
    skips: state.skips,
    ...(state.skips > 0 && state.skipReason !== undefined ? { skipReason: redactUrl(state.skipReason) } : {}),
    ...(state.failed !== undefined ? { failed: { ...state.failed, message: redactUrl(state.failed.message) } } : {}),
  };
  await writeFileAtomic(autoFile(stateDir), `${JSON.stringify(clean)}\n`);
}

/** Whether a check is due: none yet, an unreadable or future `lastCheckAt`, or the interval (less a minute) has passed. */
export function checkDue(state: AutoState, intervalMinutes: number, now: number): boolean {
  if (state.lastCheckAt === undefined) return true;
  const last = Date.parse(state.lastCheckAt);
  if (Number.isNaN(last) || last > now) return true;
  return now - last >= intervalMinutes * 60_000 - DUE_SLACK_MS;
}

/** When the next check is due, as the page shows it; none before the first check. */
export function nextCheckAt(state: AutoState, intervalMinutes: number): string | undefined {
  if (state.lastCheckAt === undefined) return undefined;
  const last = Date.parse(state.lastCheckAt);
  if (Number.isNaN(last)) return undefined;
  return new Date(last + intervalMinutes * 60_000).toISOString();
}

/**
 * The state after one outcome of the tick: counted skips add 1, a running
 * update leaves them, current and waiting reset them. Started leaves them
 * too: only a run that succeeds resets them, so a run that keeps failing for
 * a reason other than the build still reaches the doctor's threshold.
 */
function withOutcome(state: AutoState, outcome: AutoOutcome, message: string, countsAsSkip: boolean): AutoState {
  const counted = outcome === "skipped" && countsAsSkip;
  const skips = counted ? state.skips + 1 : outcome === "skipped" || outcome === "started" ? state.skips : 0;
  return { ...state, last: { outcome, message }, skips, ...(counted ? { skipReason: message } : {}) };
}

export interface AutoUpdateDeps {
  readonly config: Pick<KlyroConfig, "updates">;
  readonly stateDir: string;
  /** The clone Klyro runs from. */
  readonly root: string;
  readonly run: Runner;
  readonly clock: Clock;
  /** The Node that runs Klyro. */
  readonly node: string;
  readonly launch: UpdatesDeps["launch"];
  readonly alive?: IsAlive;
}

/** What one tick did: the line it printed. */
export interface TickResult {
  readonly line: string;
  readonly outcome?: AutoOutcome;
}

/**
 * One scheduled tick (`klyro update --scheduled`). It never takes update.lock
 * and never writes status.json or update.log; it only reads them. Every due
 * tick writes auto.json. Throws only on an unexpected error, such as auto.lock
 * held by another writer for more than 5 seconds.
 */
export async function autoUpdateTick(deps: AutoUpdateDeps): Promise<TickResult> {
  const { auto, intervalMinutes } = deps.config.updates;
  if (!auto) return { line: "auto update: off" };
  const before = await readAutoState(deps.stateDir);
  // Read once, when the check is due: it is the lastCheckAt written and what a later run's start is compared with.
  const now = deps.clock.now();
  if (!checkDue(before, intervalMinutes, now)) {
    return { line: `auto update: next check at ${nextCheckAt(before, intervalMinutes) ?? ""}` };
  }
  const checkedAt = new Date(now).toISOString();

  const decided = await decide(deps);
  let launchArgv: readonly string[] | undefined;
  const written = await updateAutoState(deps.stateDir, deps.clock, async (current) => {
    let outcome = decided.outcome;
    let message = decided.message;
    if (decided.target !== undefined) {
      const target = decided.target;
      if (current.failed?.commit === target) {
        outcome = "waiting";
        message = `the update to ${short(target)} failed; waiting for a newer commit or \`klyro update\``;
      } else if (current.last?.outcome === "started" && current.lastCheckAt !== undefined && !(await ranSince(deps, current.lastCheckAt))) {
        outcome = "skipped";
        message = `the update started at ${current.lastCheckAt} did not run; see ${join(updateDir(deps.stateDir), LAUNCH_LOG)}`;
      } else {
        const log = join(updateDir(deps.stateDir), LAUNCH_LOG);
        launchArgv = [deps.node, join(deps.root, "dist", "bin.js"), "update", "--auto", target];
        try {
          await writeFile(log, "", { mode: 0o600 });
          await deps.launch(launchArgv, { log });
          outcome = "started";
          message = `started an update to ${short(target)}`;
        } catch (error) {
          outcome = "skipped";
          message = `could not start the update: ${firstLine(error instanceof Error ? error.message : String(error))}`;
        }
      }
    }
    // Only the skip for a running update does not count.
    const countsAsSkip = decided.uncounted !== true;
    return withOutcome({ ...current, lastCheckAt: checkedAt }, outcome, message, countsAsSkip);
  });
  const last = written?.last;
  return { line: `auto update: ${redactUrl(last?.message ?? "")}`, ...(last !== undefined ? { outcome: last.outcome } : {}) };
}

/** Steps 3 to 8 of the tick: the outcome, or the commit to update to. */
async function decide(deps: AutoUpdateDeps): Promise<{ outcome: AutoOutcome; message: string; target?: string; uncounted?: true }> {
  const alive = deps.alive;
  if (await updateRunning(deps.stateDir, alive)) return { outcome: "skipped", message: RUNNING_MESSAGE, uncounted: true };
  const service = new UpdatesService({
    root: deps.root,
    stateDir: deps.stateDir,
    run: deps.run,
    node: deps.node,
    launch: deps.launch,
    now: () => deps.clock.now(),
    ...(alive !== undefined ? { alive } : {}),
  });
  const view = await service.check();
  if (view.blocked !== undefined) return { outcome: "skipped", message: view.blocked };
  const upstream = view.upstream ?? "the tracked branch";
  if (view.fetchFailed === true) return { outcome: "skipped", message: `could not fetch ${upstream}` };
  if (view.behind === 0) return { outcome: "current", message: `up to date with ${upstream}` };
  const previous = join(deps.root, PREVIOUS_DIR);
  if ((await readdir(previous).catch(() => [])).length > 0) {
    return { outcome: "skipped", message: `${previous} holds what an interrupted update left; see README "Update"` };
  }
  const target = await deps.run("git", ["-C", deps.root, "rev-parse", "@{u}"], { timeoutMs: 30_000 });
  if (target.code !== 0) return { outcome: "skipped", message: `could not read ${upstream}: ${firstLine(target.stderr)}` };
  return { outcome: "started", message: "", target: target.stdout.trim() };
}

/** Whether status.json holds a run that started at or after `since`, or an update is running now. */
async function ranSince(deps: AutoUpdateDeps, since: string): Promise<boolean> {
  if (await updateRunning(deps.stateDir, deps.alive)) return true;
  const sinceMs = Date.parse(since);
  try {
    const status = startedSchema.safeParse(JSON.parse(await readFile(join(updateDir(deps.stateDir), UPDATE_FILES.status), "utf8")));
    return status.success && Date.parse(status.data.startedAt) >= sinceMs;
  } catch {
    return false;
  }
}

/** The one field of status.json the tick reads: when the last run started. */
const startedSchema = z.object({ startedAt: z.string() });

/** What a `klyro update` run records in auto.json when it ends. */
export type RunRecord =
  | { readonly kind: "succeeded" }
  | { readonly kind: "failed"; readonly commit: string; readonly message: string }
  | { readonly kind: "skipped"; readonly message: string }
  | { readonly kind: "locked" };

/**
 * Records how a run ended. A success clears `failed` and the skips (only when
 * auto.json exists: there is nothing to clear otherwise); a build failure of
 * the auto run records `failed`; any other failure of the auto run is a
 * counted skip; a run refused by update.lock notes the skip and counts nothing.
 */
export async function recordRun(stateDir: string, clock: Clock, record: RunRecord): Promise<void> {
  if (record.kind === "succeeded" && !(await autoFileExists(stateDir))) return;
  await updateAutoState(stateDir, clock, (current) => {
    switch (record.kind) {
      case "succeeded": {
        const { failed: _failed, ...rest } = current;
        return { ...rest, skips: 0 };
      }
      case "failed":
        return { ...current, failed: { commit: record.commit, at: new Date(clock.now()).toISOString(), message: firstLine(record.message) } };
      case "skipped":
        return { ...current, last: { outcome: "skipped", message: firstLine(record.message) }, skips: current.skips + 1, skipReason: firstLine(record.message) };
      case "locked":
        return { ...current, last: { outcome: "skipped", message: RUNNING_MESSAGE } };
    }
  });
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

/** What the Updates page shows of auto update. */
export async function autoUpdateView(config: Pick<KlyroConfig, "updates">, stateDir: string): Promise<AutoUpdateView> {
  const { auto, intervalMinutes } = config.updates;
  const state = await readAutoState(stateDir);
  const next = nextCheckAt(state, intervalMinutes);
  return {
    enabled: auto,
    intervalMinutes,
    skips: state.skips,
    ...(state.lastCheckAt !== undefined ? { lastCheckAt: state.lastCheckAt } : {}),
    ...(next !== undefined ? { nextCheckAt: next } : {}),
    ...(state.last !== undefined ? { last: { outcome: state.last.outcome, message: redactUrl(state.last.message) } } : {}),
    ...(state.failed !== undefined ? { failed: { ...state.failed, message: redactUrl(state.failed.message) } } : {}),
  };
}
