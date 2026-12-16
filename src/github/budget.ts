import { chmodSync, closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

/**
 * The GitHub budget record (SPEC.md "GitHub budget"): who spends the owner's
 * one GitHub token. Klyro's own client writes each response's rate-limit
 * headers, and the guard hook counts sessions' own `gh` calls, as one JSON
 * line each in `<state>/github-budget/<YYYY-MM-DDTHH>.jsonl`, one file per
 * UTC hour. Writers are synchronous, load no zod and never throw: recording
 * never changes a GitHub call or a hook decision. Readers parse every line
 * with a strict schema (budget-schema.ts, imported lazily).
 */

export const BUDGET_DIR = "github-budget";
/** The name of `klyro doctor`'s budget check; the Now page lifts it into Needs you when it is not ok. */
export const GITHUB_BUDGET_CHECK = "github budget";
/** A line longer than this is never written, and readers skip it. */
export const MAX_LINE_BYTES = 512;
/** Hook lines stop here, so session-driven lines cannot crowd out the client's header lines. */
export const HOOK_FILE_CAP = 2 * 1024 * 1024;
/** Nothing more is written to an hour file this size, and readers refuse a larger one. */
export const CLIENT_FILE_CAP = 4 * 1024 * 1024;
/**
 * Readers accept an hour file up to this size: a single writer never passes
 * CLIENT_FILE_CAP, but writers that check the size at once may each add a line.
 */
export const READ_FILE_CAP = CLIENT_FILE_CAP + 64 * 1024;
/** The highest count one hook line holds. */
export const MAX_HOOK_CALLS = 1000;
/** The window readers look at. */
export const BUDGET_WINDOW_MS = 60 * 60_000;
const HOUR_MS = 60 * 60_000;
/** An hour file is pruned once its hour ended this long ago. */
const KEEP_AFTER_HOUR_MS = 2 * HOUR_MS;

/** The subcommands the hook counts. */
export const GH_SUBCOMMANDS = ["gh api", "gh pr", "gh issue", "gh run", "gh search"] as const;
export type GhSubcommand = (typeof GH_SUBCOMMANDS)[number];

export const CMD_PATTERN = /^[a-z][a-z0-9 -]{0,59}$/;
export const SESSION_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
export const RESOURCE_PATTERN = /^[a-z_]{1,30}$/;
const HOUR_FILE = /^(\d{4}-\d{2}-\d{2}T\d{2})\.jsonl$/;
/** The budget guard's log (src/github/budget-guard.ts), one line per guarded path and budget window. */
export const GUARD_LOG = "guard.log";
/** Nothing more is appended to the guard's log at this size, and pruning empties it. */
export const GUARD_LOG_CAP = 256 * 1024;
/** Who logs a guard note, one mark each per resource and reset: the one list the type and the mark pattern come from. */
export const GUARD_WHO = ["clerk", "runner", "wait-review", "hook"] as const;
export type GuardWho = (typeof GUARD_WHO)[number];
/** The guard's once-per-window marks: `guard-<who>-<resource>-<reset>`. */
export const GUARD_MARK = new RegExp(`^guard-(?:${GUARD_WHO.join("|")})-[a-z_]{1,30}-(\\d{1,15})$`);

export interface ClientBudgetEntry {
  readonly src: "client";
  readonly cmd: string;
  readonly session?: string | undefined;
  readonly resource: string;
  readonly used: number;
  readonly remaining: number;
  readonly limit: number;
  /** Epoch seconds. */
  readonly reset: number;
}

export interface HookBudgetEntry {
  readonly src: "hook";
  readonly cmd: GhSubcommand;
  readonly session?: string | undefined;
  readonly calls: number;
}

export type BudgetEntry = ClientBudgetEntry | HookBudgetEntry;

/** Where the client's recording goes: the state folder and the session, if any. */
export interface BudgetTarget {
  readonly stateDir: string;
  readonly session?: string;
  /** Now, in epoch ms; tests pass a fixed time. Defaults to the system clock. */
  readonly now?: () => number;
}

/** The owner's token client's target: the state folder, and `KLYRO_SESSION` when set. */
export function budgetTarget(stateDir: string, env: { readonly KLYRO_SESSION?: string | undefined }, clock?: { now(): number }): BudgetTarget {
  const session = env.KLYRO_SESSION;
  return {
    stateDir,
    ...(session !== undefined && session !== "" ? { session } : {}),
    ...(clock !== undefined ? { now: () => clock.now() } : {}),
  };
}

let currentCommand = "klyro";

/** Sets the Klyro command path the client's lines name, such as `worker wait-review`. */
export function setBudgetCommand(path: string): void {
  currentCommand = path;
}

/** The command path client lines name; `klyro` until the CLI sets one. */
export function budgetCommand(): string {
  return currentCommand;
}

export function budgetDir(stateDir: string): string {
  return join(stateDir, BUDGET_DIR);
}

/** The hour file's name for `now`: `<YYYY-MM-DDTHH>.jsonl`, in UTC. */
export function budgetFileName(now: number): string {
  return `${new Date(now).toISOString().slice(0, 13)}.jsonl`;
}

const wholeNumber = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

/** The line for an entry, or undefined when a value fails its rule. Only the record's own fields are written. */
function budgetLine(entry: BudgetEntry, now: number): string | undefined {
  if (!wholeNumber(now)) return undefined;
  const session = entry.session !== undefined && SESSION_PATTERN.test(entry.session) ? { session: entry.session } : {};
  let line: Record<string, unknown>;
  if (entry.src === "client") {
    const values = [entry.used, entry.remaining, entry.limit, entry.reset];
    if (!values.every(wholeNumber) || !RESOURCE_PATTERN.test(entry.resource)) return undefined;
    const cmd = CMD_PATTERN.test(entry.cmd) ? entry.cmd : "klyro";
    line = { v: 1, at: now, src: "client", cmd, ...session, resource: entry.resource, used: entry.used, remaining: entry.remaining, limit: entry.limit, reset: entry.reset };
  } else {
    if (!(GH_SUBCOMMANDS as readonly string[]).includes(entry.cmd) || !Number.isSafeInteger(entry.calls) || entry.calls < 1) return undefined;
    line = { v: 1, at: now, src: "hook", cmd: entry.cmd, ...session, calls: Math.min(entry.calls, MAX_HOOK_CALLS) };
  }
  const text = `${JSON.stringify(line)}\n`;
  return Buffer.byteLength(text) - 1 <= MAX_LINE_BYTES ? text : undefined;
}

/** Creates the record's folder owner-only, or tightens an existing one; false when it is not a plain folder. */
export function ensureBudgetDir(dir: string): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) return false;
  if ((stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  return true;
}

/**
 * Appends one line to the hour file. Synchronous, so the hook can call it.
 * The file is opened append-only without following a symlink; a hook line is
 * not written once the file holds HOOK_FILE_CAP bytes, a client line once it
 * holds CLIENT_FILE_CAP, and neither when the line would take it past its cap. Each line is one small write in append mode, so
 * concurrent writers need no lock. Never throws.
 */
export function appendBudget(stateDir: string, entry: BudgetEntry, now: number): void {
  try {
    const line = budgetLine(entry, now);
    if (line === undefined) return;
    const dir = budgetDir(stateDir);
    if (!ensureBudgetDir(dir)) return;
    const fd = openSync(join(dir, budgetFileName(now)), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(fd);
      const cap = entry.src === "hook" ? HOOK_FILE_CAP : CLIENT_FILE_CAP;
      // The line counts against the cap, so one writer never takes the file past it.
      if (!stat.isFile() || stat.size + Buffer.byteLength(line) > cap) return;
      writeSync(fd, line);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Recording is a measure: a failure is never the caller's problem.
  }
}

/**
 * Deletes hour files whose hour ended more than two hours before `now`, and
 * the guard's marks whose budget reset more than two hours before `now`, and
 * empties the guard's log once it holds GUARD_LOG_CAP bytes. Ignores errors.
 */
export function pruneBudget(stateDir: string, now: number): void {
  try {
    const dir = budgetDir(stateDir);
    for (const name of readdirSync(dir)) {
      const hour = HOUR_FILE.exec(name);
      const mark = hour === null ? GUARD_MARK.exec(name) : null;
      let ended: number;
      if (hour !== null) ended = Date.parse(`${hour[1]}:00:00Z`) + HOUR_MS;
      else if (mark !== null) ended = Number(mark[1]) * 1000;
      else continue;
      if (Number.isNaN(ended) || now - ended <= KEEP_AFTER_HOUR_MS) continue;
      try {
        unlinkSync(join(dir, name));
      } catch {
        // Another process pruned it, or it cannot go; the next prune tries again.
      }
    }
    emptyFullGuardLog(join(dir, GUARD_LOG));
  } catch {
    // No folder yet, or unreadable: nothing to prune.
  }
}

/** Empties the guard's log when it holds GUARD_LOG_CAP bytes or more, without following a symlink. Ignores errors. */
function emptyFullGuardLog(path: string): void {
  try {
    const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (stat.isFile() && stat.size >= GUARD_LOG_CAP) ftruncateSync(fd, 0);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing, a symlink, or not writable: left as it is.
  }
}

const pruned = new Set<string>();

/** Prunes the record at most once per process and state folder; the client calls it before its first append. */
export function pruneBudgetOnce(stateDir: string, now: number): void {
  if (pruned.has(stateDir)) return;
  pruned.add(stateDir);
  pruneBudget(stateDir, now);
}

/** A rate-limit header, as a whole number, or NaN. */
function headerNumber(headers: Headers, name: string): number {
  const value = headers.get(name);
  return value !== null && /^\d{1,15}$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
}

/**
 * A fetch that calls `inner` and returns its response unchanged. After each
 * response with an `x-ratelimit-remaining` header it records the response's
 * five `x-ratelimit-*` values, the current command and the session, and
 * nothing else: no URL, body or other header. Never throws from recording.
 */
export function recordingFetch(inner: typeof fetch, target: BudgetTarget): typeof fetch {
  const now = target.now ?? Date.now;
  return async (input, init) => {
    const response = await inner(input, init);
    try {
      const headers = response.headers;
      if (headers.get("x-ratelimit-remaining") !== null) {
        const at = now();
        pruneBudgetOnce(target.stateDir, at);
        appendBudget(
          target.stateDir,
          {
            src: "client",
            cmd: currentCommand,
            session: target.session,
            resource: headers.get("x-ratelimit-resource")?.trim() ?? "unknown",
            used: headerNumber(headers, "x-ratelimit-used"),
            remaining: headerNumber(headers, "x-ratelimit-remaining"),
            limit: headerNumber(headers, "x-ratelimit-limit"),
            reset: headerNumber(headers, "x-ratelimit-reset"),
          },
          at,
        );
      }
    } catch {
      // Recording never changes the response.
    }
    return response;
  };
}

/** The budget left for one resource, from its newest client line. */
export interface ResourceBudget {
  readonly remaining: number;
  readonly limit: number;
  /** Epoch seconds. */
  readonly reset: number;
}

export interface BudgetCaller {
  readonly cmd: string;
  readonly session?: string;
  readonly calls: number;
}

/** The last hour of the record, as doctor, the Now page and the budget guard read it. */
export interface BudgetView {
  readonly resources: ReadonlyMap<string, ResourceBudget>;
  /** The top five callers by calls, ties by cmd then session. */
  readonly callers: readonly BudgetCaller[];
  /** All calls in the window. */
  readonly calls: number;
  /** Why the record could not be read, if it could not. */
  readonly problem?: string;
}

const EMPTY_VIEW: BudgetView = { resources: new Map(), callers: [], calls: 0 };

class BudgetReadProblem extends Error {}

/** Reads one hour file: undefined when missing, its text otherwise. Throws BudgetReadProblem when it is not a plain file within the cap. */
function readHourFile(path: string, name: string): string | undefined {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!stat.isFile()) throw new BudgetReadProblem(`${name} is not a plain file`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new BudgetReadProblem(`${name} is not a plain file`);
    if (opened.size > READ_FILE_CAP) throw new BudgetReadProblem(`${name} is larger than its 4 MiB cap`);
    const buffer = Buffer.alloc(opened.size);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * The last 60 minutes of the record: the newest budget left per resource,
 * the top five callers and the total calls. Reads only the current and the
 * previous hour's files and keeps only lines its strict schema accepts.
 * Never throws: a missing folder is an empty view, any other read error an
 * empty view with a `problem`.
 */
export async function readBudget(stateDir: string, now: number): Promise<BudgetView> {
  try {
    const { parseBudgetLine } = await import("./budget-schema.js");
    const dir = budgetDir(stateDir);
    try {
      if (!lstatSync(dir).isDirectory()) return { ...EMPTY_VIEW, problem: `${BUDGET_DIR} is not a folder` };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_VIEW;
      throw error;
    }
    const texts: string[] = [];
    for (const at of [now - HOUR_MS, now]) {
      const name = budgetFileName(at);
      const text = readHourFile(join(dir, name), name);
      if (text !== undefined) texts.push(text);
    }
    const newest = new Map<string, ResourceBudget & { readonly at: number }>();
    const counts = new Map<string, BudgetCaller>();
    let calls = 0;
    for (const text of texts) {
      for (const raw of text.split("\n")) {
        if (raw === "" || Buffer.byteLength(raw) > MAX_LINE_BYTES) continue;
        const line = parseBudgetLine(raw);
        if (line === undefined || line.at > now || now - line.at >= BUDGET_WINDOW_MS) continue;
        const count = line.src === "client" ? 1 : line.calls;
        calls += count;
        const key = `${line.cmd}\u0000${line.session ?? ""}`;
        const caller = counts.get(key);
        counts.set(key, { cmd: line.cmd, ...(line.session !== undefined ? { session: line.session } : {}), calls: (caller?.calls ?? 0) + count });
        if (line.src === "client") {
          const kept = newest.get(line.resource);
          if (kept === undefined || line.at >= kept.at) newest.set(line.resource, { at: line.at, remaining: line.remaining, limit: line.limit, reset: line.reset });
        }
      }
    }
    const resources = new Map<string, ResourceBudget>();
    for (const [resource, { remaining, limit, reset }] of newest) resources.set(resource, { remaining, limit, reset });
    const callers = [...counts.values()]
      .sort((a, b) => b.calls - a.calls || compare(a.cmd, b.cmd) || compare(a.session ?? "", b.session ?? ""))
      .slice(0, 5);
    return { resources, callers, calls };
  } catch (error) {
    const detail = error instanceof BudgetReadProblem ? error.message : ((error as NodeJS.ErrnoException).code ?? "unreadable");
    return { ...EMPTY_VIEW, problem: `the GitHub budget record could not be read: ${detail}` };
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
