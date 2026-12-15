import { access, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "./clock.js";
import type { KlyroConfig } from "./config.js";
import type { Runner } from "./exec.js";
import { writeFileAtomic } from "./fsutil.js";
import { LockTimeoutError, withLock } from "./lock.js";
import { firstLine, PREVIOUS_DIR, short, UpdateError } from "./update.js";
import type { Assert, Matches } from "./web/schema-checks.js";
import { AUTO_OUTCOMES, AUTO_TICK_MINUTES, type AutoFailed, type AutoLast, type AutoOutcome } from "./web/shared.js";
import { type AutoUpdateView, type IsAlive, LAUNCH_LOG, UPDATE_FILES, updateDir, updateRunning, UpdatesService, type UpdatesDeps } from "./updates.js";

/**
 * Auto update (SPEC "Updating"): a scheduled tick every 10 minutes checks the
 * clone's tracked branch every `updates.intervalMinutes`, and when the clone
 * is behind it starts the same run as `klyro update`, detached. Code only: no
 * model runs and no GitHub API is called.
 */

/** A tick may fire a little early; this slack keeps a 10-minute setting from skipping every other tick. */
const DUE_SLACK_MS = 60_000;
/** How long a writer of auto.json waits for the other one. */
const AUTO_LOCK_WAIT_MS = 5_000;
/** The skip that does not count toward the threshold. */
export const RUNNING_MESSAGE = "an update is already running";

export type { AutoOutcome };

export interface AutoState {
  readonly lastCheckAt?: string;
  readonly last?: AutoLast;
  readonly skips: number;
  /** Why the last counted skip happened; kept while a started run is out, so a warning still names it. */
  readonly skipReason?: string;
  readonly failed?: AutoFailed;
}

const autoStateSchema = z.object({
  lastCheckAt: z.string().optional(),
  last: z.object({ outcome: z.enum(AUTO_OUTCOMES), message: z.string() }).optional(),
  skips: z.number().int().min(0).default(0),
  skipReason: z.string().optional(),
  failed: z.object({ commit: z.string(), at: z.string(), message: z.string() }).optional(),
});
// auto.json's schema and AutoState cannot drift apart: this fails to compile when they do.
export type AutoStateCheck = Assert<Matches<z.infer<typeof autoStateSchema>, AutoState>>;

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
  return access(autoFile(stateDir)).then(
    () => true,
    () => false,
  );
}

/** `T` with the keys zod gave as undefined left out, as exactOptionalPropertyTypes wants an absent key. */
type Defined<T> = { [K in keyof T]: Exclude<T[K], undefined> };

function stripUndefined<T extends object>(data: T): Defined<T> {
  const defined: Partial<Defined<T>> = {};
  for (const key of Object.keys(data) as (keyof T)[]) {
    const value = data[key];
    if (value !== undefined) defined[key] = value as Defined<T>[typeof key];
  }
  return defined as Defined<T>;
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

/** `last` and `failed` with URL credentials taken out of their messages: what auto.json and the page hold. */
function redactedOutcomes(state: AutoState): Pick<AutoState, "last" | "failed"> {
  return {
    ...(state.last !== undefined ? { last: { outcome: state.last.outcome, message: redactUrl(state.last.message) } } : {}),
    ...(state.failed !== undefined ? { failed: { ...state.failed, message: redactUrl(state.failed.message) } } : {}),
  };
}

async function writeAutoState(stateDir: string, state: AutoState): Promise<void> {
  const clean: AutoState = {
    ...(state.lastCheckAt !== undefined ? { lastCheckAt: state.lastCheckAt } : {}),
    ...redactedOutcomes(state),
    skips: state.skips,
    ...(state.skips > 0 && state.skipReason !== undefined ? { skipReason: redactUrl(state.skipReason) } : {}),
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

/**
 * When the next check runs, as the page and the tick show it; none before the first check. The job
 * ticks every AUTO_TICK_MINUTES from the last check, so this is the first tick at which `checkDue`
 * holds: 15 minutes after a check at 14:00 is the 14:20 tick, not 14:15.
 */
export function nextCheckAt(state: AutoState, intervalMinutes: number): string | undefined {
  if (state.lastCheckAt === undefined) return undefined;
  const last = Date.parse(state.lastCheckAt);
  if (Number.isNaN(last)) return undefined;
  const tickMs = AUTO_TICK_MINUTES * 60_000;
  const ticks = Math.ceil((intervalMinutes * 60_000 - DUE_SLACK_MS) / tickMs);
  return new Date(last + ticks * tickMs).toISOString();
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
  const written = await updateAutoState(deps.stateDir, deps.clock, async (current) => {
    const checked = { ...current, lastCheckAt: checkedAt };
    // Only the skip for a running update does not count.
    if (decided.kind === "outcome") return withOutcome(checked, decided.outcome, decided.message, decided.uncounted !== true);
    const target = decided.target;
    let outcome: AutoOutcome;
    let message: string;
    const log = join(updateDir(deps.stateDir), LAUNCH_LOG);
    if (current.failed?.commit === target) {
      outcome = "waiting";
      message = waitingMessage(target);
    } else if (current.last?.outcome === "started" && current.lastCheckAt !== undefined && !(await ranSince(deps, current.lastCheckAt))) {
      outcome = "skipped";
      message = `the update started at ${current.lastCheckAt} did not run; see ${log}`;
    } else {
      const launchArgv = [deps.node, join(deps.root, "dist", "bin.js"), "update", "--auto", target];
      // Launched under auto.lock on purpose: the run's own record (recordRun) then always lands after this
      // tick's `started`, so a run refused at once is never overwritten by it. detach returns once started.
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
    return withOutcome(checked, outcome, message, true);
  });
  const last = written?.last;
  return { line: `auto update: ${redactUrl(last?.message ?? "")}`, ...(last !== undefined ? { outcome: last.outcome } : {}) };
}

/** What auto update says while it waits on a commit whose update failed. */
function waitingMessage(commit: string): string {
  return `the update to ${short(commit)} failed; waiting for a newer commit or \`klyro update\``;
}

/** What one tick does: record an outcome, or update to a commit. */
type Decision =
  | { readonly kind: "outcome"; readonly outcome: AutoOutcome; readonly message: string; readonly uncounted?: true }
  | { readonly kind: "target"; readonly target: string };

/**
 * Decides one tick: an outcome, or the commit to update to. It checks, in order, for an update
 * already running, a blocked clone, a failed fetch, a clone that is current with its upstream and
 * files left in .klyro-previous/, and then reads the commit @{u} points at.
 */
async function decide(deps: AutoUpdateDeps): Promise<Decision> {
  const alive = deps.alive;
  if (await updateRunning(deps.stateDir, alive)) return { kind: "outcome", outcome: "skipped", message: RUNNING_MESSAGE, uncounted: true };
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
  if (view.blocked !== undefined) return { kind: "outcome", outcome: "skipped", message: view.blocked };
  const upstream = view.upstream ?? "the tracked branch";
  if (view.fetchFailed === true) return { kind: "outcome", outcome: "skipped", message: `could not fetch ${upstream}` };
  if (view.behind === 0) return { kind: "outcome", outcome: "current", message: `up to date with ${upstream}` };
  const previous = join(deps.root, PREVIOUS_DIR);
  if ((await readdir(previous).catch(() => [])).length > 0) {
    return { kind: "outcome", outcome: "skipped", message: `${previous} holds what an interrupted update left; see README "Update"` };
  }
  const target = await deps.run("git", ["-C", deps.root, "rev-parse", "@{u}"], { timeoutMs: 30_000 });
  if (target.code !== 0) return { kind: "outcome", outcome: "skipped", message: `could not read ${upstream}: ${firstLine(target.stderr)}` };
  return { kind: "target", target: target.stdout.trim() };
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
 * What a failed auto run to `commit` records: the lock refused it before it
 * started (`held` false), it failed at a step that commits to the update
 * (build, install or start), or it stopped earlier and counts as a skip.
 */
export function runRecordFor(error: unknown, commit: string, held: boolean): RunRecord {
  if (error instanceof LockTimeoutError && !held) return { kind: "locked" };
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof UpdateError && error.kind === "commit") return { kind: "failed", commit, message };
  return { kind: "skipped", message };
}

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
        return {
          ...current,
          // The page shows last, so it no longer says the update started.
          last: { outcome: "waiting", message: waitingMessage(record.commit) },
          failed: { commit: record.commit, at: new Date(clock.now()).toISOString(), message: firstLine(record.message).replace(/:$/, "") },
        };
      case "skipped":
        return withOutcome(current, "skipped", firstLine(record.message), true);
      case "locked":
        return withOutcome(current, "skipped", RUNNING_MESSAGE, false);
    }
  });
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
    ...redactedOutcomes(state),
  };
}
