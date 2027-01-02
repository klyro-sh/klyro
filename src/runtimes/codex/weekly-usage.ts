import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { DAY } from "../../clock.js";
import { isNotFound } from "../../fsutil.js";
import { codexHomeDir } from "../../paths.js";
import { NODE_FILES, scanBack, type TranscriptFileSystem } from "../last-entry.js";
import type { WeeklyUsage } from "../types.js";
import { type Candidate, candidatesIn, countedOf, OPEN_FLAGS, parseObject, payloadOf } from "./transcripts.js";

/**
 * How much of the account's weekly usage is spent, from the `token_count`
 * events in the session files of Klyro's own Codex sessions (transcripts.ts
 * says which files count). Written from Codex's source at tag
 * `rust-v0.180.0`; no real session file has confirmed it. Codex repeats the
 * last limits a session knows with a new `timestamp`, so the newest line of
 * all sessions can hold an old number. Only a percentage and two times leave
 * this file.
 */

const MINUTE = 60_000;
/** The most session files read in one call: those modified last. */
const MAX_FILES = 20;
/** The oldest a file's last change can be; also the farthest a week's reset can lie ahead, with a day to spare. */
const MAX_AWAY = 8 * DAY;
/** The windows Codex itself calls weekly: 10080 minutes, give or take 5%. */
const WEEK_MINUTES = { least: 9_576, most: 10_584 } as const;
/** The account's own limit; a model can have one under another id. */
const ACCOUNT_LIMIT = "codex";
/** A line this much older than the newest counts only for the same week. */
const RECENT = 60 * MINUTE;
/** Two resets this close are the same week of the same account. */
const SAME_WEEK = 10 * MINUTE;

type Fields = Readonly<Record<string, unknown>>;

const fieldsOf = (value: unknown): Fields | undefined => (typeof value === "object" && value !== null ? (value as Fields) : undefined);

const isWeekly = (window: Fields | undefined): window is Fields =>
  typeof window?.window_minutes === "number" && window.window_minutes >= WEEK_MINUTES.least && window.window_minutes <= WEEK_MINUTES.most;

/** A weekly window as a line holds it, not checked yet; `at` is NaN when the line's `timestamp` is no time. */
interface Found {
  readonly window: Fields;
  readonly at: number;
}

/** The account's weekly window in one line of a session file. A session at work can write a line later than `now`, which is passed over. */
function weeklyWindowIn(text: string, now: number): Found | undefined {
  const line = parseObject(text);
  if (line?.type !== "event_msg") return undefined;
  const { type, rate_limits } = payloadOf(line);
  const limits = type === "token_count" ? fieldsOf(rate_limits) : undefined;
  if (limits === undefined || (limits.limit_id ?? ACCOUNT_LIMIT) !== ACCOUNT_LIMIT) return undefined;
  const window = [fieldsOf(limits.primary), fieldsOf(limits.secondary)].find(isWeekly);
  const at = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : Number.NaN;
  return window === undefined || at > now ? undefined : { window, at };
}

/** The usage a window tells; undefined when its numbers make no sense or its week is over. A percentage above 100 counts as Codex reports it. */
function usageIn({ window, at }: Found, now: number): WeeklyUsage | undefined {
  const { used_percent: usedPercent, resets_at: seconds } = window;
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0) return undefined;
  if (typeof seconds !== "number" || !Number.isFinite(at)) return undefined;
  const resetsAt = seconds * 1_000;
  return resetsAt > now && resetsAt <= now + MAX_AWAY ? { usedPercent, resetsAt, at } : undefined;
}

/** What the last weekly window of `file` tells, at most TRANSCRIPT_SCAN_BYTES from its end; undefined also when it cannot be read. */
async function lastUsageIn(file: string, now: number, fs: TranscriptFileSystem): Promise<WeeklyUsage | undefined> {
  try {
    const handle = await fs.open(file, OPEN_FLAGS);
    try {
      const info = await handle.stat();
      const found = info.isFile() ? await scanBack(handle, info.size, (text) => weeklyWindowIn(text, now)) : undefined;
      return found === undefined ? undefined : usageIn(found, now);
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    return undefined;
  }
}

/**
 * The highest percentage among the newest report, those at most an hour older
 * and those of the same week: within a week the use only rises, so a lower
 * number there is an old one repeated. A report of another week or account
 * counts for that hour only.
 */
function pick(reports: readonly WeeklyUsage[]): WeeklyUsage | undefined {
  const [newest, ...older] = [...reports].sort((a, b) => b.at - a.at);
  if (newest === undefined) return undefined;
  return older
    .filter(({ at, resetsAt }) => newest.at - at <= RECENT || Math.abs(newest.resetsAt - resetsAt) <= SAME_WEEK)
    .reduce((best, report) => (report.usedPercent > best.usedPercent ? report : best), newest);
}

const ignore = (): void => {};

/**
 * The weekly usage Klyro's own Codex sessions last reported; undefined when no
 * session file tells it. A file or date folder that cannot be read is passed
 * over. Throws when the `sessions` folder is there and cannot be listed, with
 * an error that names no path. `fs` opens the files; tests count with it.
 */
export async function codexWeeklyUsage(stateDir: string, now: number, fs: TranscriptFileSystem = NODE_FILES): Promise<WeeklyUsage | undefined> {
  const sessions = join(codexHomeDir(stateDir), "sessions");
  try {
    await readdir(sessions);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw new Error(`Codex's sessions folder cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
  // By the time of the last change and not by the date folder, which is that of the session's start: a resumed session writes on in its old file.
  const recent: { readonly candidate: Candidate; readonly modified: number }[] = [];
  for (const candidate of await candidatesIn(sessions, ignore)) {
    const modified = await lstat(candidate.file).then((s) => s.mtimeMs, () => undefined);
    if (modified !== undefined && modified >= now - MAX_AWAY) recent.push({ candidate, modified });
  }
  const reports: WeeklyUsage[] = [];
  for (const { candidate } of recent.sort((a, b) => b.modified - a.modified).slice(0, MAX_FILES)) {
    const usage = await lastUsageIn(candidate.file, now, fs);
    // The first line can be long, so it is checked only for a file that gave something.
    if (usage !== undefined && (await countedOf([candidate], fs, ignore)).length > 0) reports.push(usage);
  }
  return pick(reports);
}
