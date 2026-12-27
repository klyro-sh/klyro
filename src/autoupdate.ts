import { access, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "./clock.js";
import type { KlyroConfig } from "./config.js";
import type { Runner } from "./exec.js";
import { writeFileAtomic } from "./fsutil.js";
import { LockTimeoutError, withLock } from "./lock.js";
import { releaseName } from "./release-text.js";
import { firstStop, STOP_CODES, type StopCode } from "./update-survey.js";
import { firstLine, PREVIOUS_DIR, short, UpdateError } from "./update.js";
import type { Assert, Matches } from "./web/schema-checks.js";
import { AUTO_OUTCOMES, AUTO_TICK_MINUTES, type AutoFailed, type AutoLast, type AutoOutcome } from "./web/shared.js";
import { type AutoUpdateView, type IsAlive, LAUNCH_LOG, UPDATE_FILES, updateDir, updateRunning, UpdatesService, type UpdatesDeps } from "./updates.js";
import { redactUrl } from "./text.js";

/**
 * Auto update (SPEC "Updating"): a scheduled tick every 10 minutes checks
 * every `updates.intervalMinutes` for what `updates.channel` follows, and when
 * there is something new it starts the same run as `klyro update`, detached. Code only: no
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
  /** Which of the reasons that stop an update that was, when it was one: doctor's fixes go by it. */
  readonly skipCode?: StopCode;
  /** `last` is that counted skip, so its reason still stands. */
  readonly lastCounted?: true;
  readonly failed?: AutoFailed;
}

const autoStateSchema = z.object({
  lastCheckAt: z.string().optional(),
  last: z.object({ outcome: z.enum(AUTO_OUTCOMES), message: z.string() }).optional(),
  skips: z.number().int().min(0).default(0),
  skipReason: z.string().optional(),
  // A code this version does not know, from a newer one, is no reason to drop the rest of the file.
  skipCode: z.enum(STOP_CODES).optional().catch(undefined),
  lastCounted: z.literal(true).optional().catch(undefined),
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
    ...(state.skips > 0 && state.skipCode !== undefined ? { skipCode: state.skipCode } : {}),
    ...(state.skips > 0 && state.lastCounted === true ? { lastCounted: true as const } : {}),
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

/** One outcome as it is recorded; `code` only of a skip for a reason that stops an update. */
interface Outcome {
  readonly outcome: AutoOutcome;
  readonly message: string;
  readonly code?: StopCode | undefined;
  /** A skip that does not count toward the threshold. */
  readonly uncounted?: true;
}

/** `state` with a new newest outcome, which is no counted skip unless `withOutcome` then says so. */
function withLast({ lastCounted: _old, ...rest }: AutoState, last: AutoLast): AutoState {
  return { ...rest, last };
}

/**
 * The state after one outcome of the tick: counted skips add 1, a running
 * update leaves them, current and waiting reset them. Started leaves them
 * too: only a run that succeeds resets them, so a run that keeps failing for
 * a reason other than the build still reaches the doctor's threshold.
 */
function withOutcome(state: AutoState, { outcome, message, code, uncounted }: Outcome): AutoState {
  const counted = outcome === "skipped" && uncounted !== true;
  const skips = counted ? state.skips + 1 : outcome === "skipped" || outcome === "started" ? state.skips : 0;
  const next = { ...withLast(state, { outcome, message }), skips };
  if (!counted) return next;
  const { skipCode: _old, ...rest } = next;
  return { ...rest, lastCounted: true, skipReason: message, ...(code !== undefined ? { skipCode: code } : {}) };
}

/** Whether the newest check was a skip that counted, so that its reason still stands. */
export function newestSkipCounted(state: AutoState): boolean {
  return state.skips > 0 && state.lastCounted === true;
}

function withoutFailed(state: AutoState): AutoState {
  const { failed: _failed, ...rest } = state;
  return rest;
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
    // A failed commit is news only while it is what an update would move to: finding nothing new, or another target, settles it.
    const settled = decided.target !== undefined ? decided.target !== current.failed?.commit : decided.kind === "outcome" && decided.outcome === "current";
    const checked = { ...(settled ? withoutFailed(current) : current), lastCheckAt: checkedAt };
    if (decided.kind === "outcome") return withOutcome(checked, decided);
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
        message = `started an update to ${decided.name}`;
      } catch (error) {
        outcome = "skipped";
        message = `could not start the update: ${firstLine(error instanceof Error ? error.message : String(error))}`;
      }
    }
    return withOutcome(checked, { outcome, message });
  });
  const last = written?.last;
  return { line: `auto update: ${redactUrl(last?.message ?? "")}`, ...(last !== undefined ? { outcome: last.outcome } : {}) };
}

/** What auto update says while it waits on a commit whose update failed. */
function waitingMessage(commit: string): string {
  return `the update to ${short(commit)} failed; waiting for another version or \`klyro update\``;
}

/** What one tick does: record an outcome, or update to a commit, which `name` names for a person. */
type Decision = ({ readonly kind: "outcome"; /** The commit it found, when something else then stopped it. */ readonly target?: string } & Outcome) | { readonly kind: "target"; readonly target: string; readonly name: string };

/**
 * Decides one tick: an outcome, or the commit to update to. An update already
 * running comes first, then the one order of `surveyClone`, whose target it
 * takes as it is, then files left in .klyro-previous/.
 */
async function decide(deps: AutoUpdateDeps): Promise<Decision> {
  const alive = deps.alive;
  if (await updateRunning(deps.stateDir, alive)) return { kind: "outcome", outcome: "skipped", message: RUNNING_MESSAGE, uncounted: true };
  const service = new UpdatesService({
    root: deps.root,
    stateDir: deps.stateDir,
    run: deps.run,
    channel: async () => deps.config.updates.channel,
    node: deps.node,
    launch: deps.launch,
    now: () => deps.clock.now(),
    ...(alive !== undefined ? { alive } : {}),
  });
  const { view, survey } = await service.checkClone();
  const { target } = survey;
  const stop = firstStop(survey);
  if (stop !== undefined) return { kind: "outcome", outcome: "skipped", message: stop.message, code: stop.code };
  if (target?.kind !== "target" || target.commit === survey.head) {
    return { kind: "outcome", outcome: "current", message: view.noRelease ?? `up to date with ${view.upstream ?? "the tracked branch"}` };
  }
  const previous = join(deps.root, PREVIOUS_DIR);
  if ((await readdir(previous).catch(() => [])).length > 0) {
    return { kind: "outcome", target: target.commit, outcome: "skipped", message: `${previous} holds what an interrupted update left; see README "Update"` };
  }
  return { kind: "target", target: target.commit, name: target.tag !== undefined ? releaseName(target) : short(target.commit) };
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
  | { readonly kind: "skipped"; readonly message: string; readonly code?: StopCode }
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
  return { kind: "skipped", message, ...(error instanceof UpdateError && error.stop !== undefined ? { code: error.stop } : {}) };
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
        return { ...withoutFailed(current), skips: 0 };
      }
      case "failed":
        return {
          // The page shows last, so it no longer says the update started.
          ...withLast(current, { outcome: "waiting", message: waitingMessage(record.commit) }),
          failed: { commit: record.commit, at: new Date(clock.now()).toISOString(), message: firstLine(record.message).replace(/:$/, "") },
        };
      case "skipped":
        return withOutcome(current, { outcome: "skipped", message: firstLine(record.message), code: record.code });
      case "locked":
        return withOutcome(current, { outcome: "skipped", message: RUNNING_MESSAGE, uncounted: true });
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
