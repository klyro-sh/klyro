import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { lastEntryAt } from "../transcripts.js";
import type { ActivityJson } from "../web/shared.js";
import { CLAUDE_NOTIFICATION_NEEDS } from "../runtimes/claude-code/hooks.js";
import type { NotificationNeed } from "../runtimes/types.js";
import { API_ERROR_WORDS, API_ERRORS, type ApiErrorWord } from "./api-errors.js";

/**
 * What a session last told Klyro through its hooks. Claude Code's hooks write
 * it (`klyro hook …`), and `klyro worker ask` does too. Liveness between hooks
 * comes from the time of the transcript's last activity entry (its subagents'
 * transcripts included), never later than the file's modification time, and
 * from the screen changing, so no hook runs on every tool call. A touch, a
 * compaction or hook output in the transcript is not a sign of life.
 */
export const ACTIVITY_EVENTS = [
  /** SessionStart: the session began or resumed; records where its transcript is. */
  "start",
  /** UserPromptSubmit: a message was typed in (by the owner or by Klyro); a turn begins. */
  "prompt",
  /** Notification: Claude Code shows the owner something (a permission prompt, an idle prompt, a question). */
  "notification",
  /** PreToolUse AskUserQuestion: the session asks in chat and waits for an answer. */
  "ask",
  /** `klyro worker ask`: a worker asked its manager and waits for the answer. */
  "worker-ask",
  /** Stop: the turn ended. */
  "stop",
  /** StopFailure: the turn ended on an API error; says whether Klyro retries it. */
  "stop-failure",
  /** SessionEnd: Claude Code ended (or cleared) the session. */
  "session-end",
] as const;
export type ActivityEvent = (typeof ACTIVITY_EVENTS)[number];

const recordSchema = z.object({
  event: z.enum(ACTIVITY_EVENTS),
  at: z.iso.datetime(),
  transcriptPath: z.string().optional(),
  /** A `start`'s SessionStart source: startup, resume, clear or compact. Missing on records written before Klyro kept it. */
  source: z.string().optional(),
  message: z.string().optional(),
  /** A notification's need (permission, input, idle, other); a record written before #258 holds Claude Code's type, read through notificationNeed. */
  notificationType: z.string().optional(),
  /** A worker's open question: when it was asked, carried on later records until a typed message answers it. */
  askedAt: z.iso.datetime().optional(),
  question: z.string().optional(),
  /** A stop-failure's: the API error, the retries already scheduled in its run of failures, and when that run began. */
  error: z.enum(API_ERROR_WORDS).optional(),
  retries: z.number().int().min(0).optional(),
  runAt: z.iso.datetime().optional(),
  /** When Klyro sends the carry-on prompt; missing when it sends none. */
  retryAt: z.iso.datetime().optional(),
  /** A session-end's: whether the owner ended the session on purpose. Missing on records written before #258. */
  endedByOwner: z.boolean().optional(),
});
export type ActivityRecord = z.infer<typeof recordSchema>;

/** A session with no transcript write or screen change for this long, and no Stop or wait recorded, is quiet: maybe hung. */
export const QUIET_MS = 10 * 60_000;
/**
 * A record counts as newer than the transcript when it is at most this much
 * older than the last write: Claude Code writes the tool result or the hook's
 * own lines just after the hook ran.
 */
export const RECORD_TOLERANCE_MS = 15_000;
/** A retry that has not resumed the session this long after it was due is not coming: the session is stalled. */
export const RETRY_GRACE_MS = 2 * 60_000;

const NOTIFICATION_NEEDS: ReadonlySet<string> = new Set<NotificationNeed>(["permission", "input", "idle", "other"]);

/**
 * A recorded notification type as a need: a need as it is, and a type a
 * build before #258 wrote (Claude Code's own) through its mapping, so an old
 * record reads the same. Anything else, and none, is `other`.
 */
export function notificationNeed(type: string | undefined): NotificationNeed {
  if (type === undefined) return "other";
  if (NOTIFICATION_NEEDS.has(type)) return type as NotificationNeed;
  return (Object.hasOwn(CLAUDE_NOTIFICATION_NEEDS, type) ? CLAUDE_NOTIFICATION_NEEDS[type] : undefined) ?? "other";
}

export const ACTIVITY_STATES = [
  "working",
  "waiting-permission",
  "waiting-input",
  "waiting-manager",
  "idle",
  "retrying",
  "stalled",
  "quiet",
  "needs-trust",
  "exited",
  "gone",
] as const;
export type ActivityState = (typeof ACTIVITY_STATES)[number];

export interface SessionActivity {
  readonly state: ActivityState;
  /** When this state began, as epoch milliseconds. */
  readonly since: number;
  /** The prompt's text or the question, when there is one. */
  readonly detail?: string;
  /** For `retrying` and `stalled`: the run of API errors it is in. */
  readonly failure?: {
    /** Automatic retries scheduled before this failure. */
    readonly retries: number;
    /** When the run's first failure happened, as epoch milliseconds. */
    readonly runAt: number;
    /** A login, account or billing problem: no retry or message helps. */
    readonly ownerOnly: boolean;
    /** The API error word, when the record has one. */
    readonly error?: ApiErrorWord;
  };
}

/** Session names are tmux-safe (`[A-Za-z0-9_-]`); anything else is never used as a path. */
export const SAFE_NAME = /^[A-Za-z0-9_-]{1,200}$/;

/** `sessions/<session>/` under the state directory; throws on a name that is not a session's. */
export function sessionDir(stateDir: string, session: string): string {
  if (!SAFE_NAME.test(session)) throw new Error(`not a Klyro session name: ${session}`);
  return join(stateDir, "sessions", session);
}

export function activityFile(stateDir: string, session: string): string {
  return join(sessionDir(stateDir, session), "activity.json");
}

export async function readActivity(stateDir: string, session: string): Promise<ActivityRecord | undefined> {
  let text: string;
  try {
    text = await readFile(activityFile(stateDir, session), "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  try {
    const parsed = recordSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface ActivityInput {
  readonly event: ActivityEvent;
  readonly transcriptPath?: string;
  readonly message?: string;
  /**
   * A notification's need. Typed as a string so a type an older build wrote
   * still records and reads; notificationNeed reads either.
   */
  readonly notificationType?: NotificationNeed | (string & {});
  /** For a `session-end`: whether the owner ended the session on purpose. */
  readonly endedByOwner?: boolean;
  /** For a `start`: the SessionStart source (startup, resume, clear or compact). */
  readonly source?: string;
  /** Set for a `stop-failure`; times as epoch milliseconds. */
  readonly failure?: { readonly error: ApiErrorWord; readonly retries: number; readonly runAt: number; readonly retryAt?: number };
}

/**
 * Records what a session just did, keeping the transcript path an earlier hook
 * gave. Five rules keep a wait from being lost:
 * - a worker's open question (`askedAt`, `question`) is carried on every
 *   record until a typed message (the answer) or a new start replaces it;
 * - a Stop or an API error while a question is open records the worker as waiting
 *   on its manager again, from when it asked, with the time of the Stop;
 * - an idle-prompt notification does not replace a wait or a Stop already recorded;
 * - only a notification that asks for something replaces an API error, so the
 *   scheduled retry still finds its record;
 * - a start from a compaction keeps whatever was recorded before it (a Stop,
 *   a wait, an API error, an open question): a compaction is not new work.
 *   With nothing recorded yet, it is a `start` with source "compact".
 */
export async function recordActivity(stateDir: string, session: string, input: ActivityInput, now: number): Promise<ActivityRecord> {
  const previous = await readActivity(stateDir, session).catch(() => undefined);
  const at = new Date(now).toISOString();
  const transcriptPath = input.transcriptPath ?? previous?.transcriptPath;
  const path = transcriptPath !== undefined ? { transcriptPath } : {};
  let asking: { askedAt?: string; question?: string } = {};
  if (input.event === "worker-ask") {
    asking = { askedAt: at, ...(input.message !== undefined ? { question: input.message.slice(0, 500) } : {}) };
  } else if (input.event !== "prompt" && input.event !== "start" && previous?.askedAt !== undefined) {
    asking = { askedAt: previous.askedAt, ...(previous.question !== undefined ? { question: previous.question } : {}) };
  }
  let record: ActivityRecord;
  if (input.event === "start" && input.source === "compact") {
    record = previous !== undefined ? { ...previous, ...path } : { event: "start", at, ...path, source: "compact" };
  } else if ((input.event === "stop" || input.event === "stop-failure") && asking.askedAt !== undefined) {
    record = { event: "worker-ask", at, ...path, ...asking, ...(asking.question !== undefined ? { message: asking.question } : {}) };
  } else if (
    previous !== undefined &&
    input.event === "notification" &&
    (previous.event === "stop-failure"
      ? !asksForSomething(input.notificationType)
      : notificationNeed(input.notificationType) === "idle" && previous.event !== "start" && previous.event !== "prompt")
  ) {
    record = { ...previous, ...path };
  } else if (input.event === "stop-failure" && input.failure !== undefined) {
    const { error, retries, runAt, retryAt } = input.failure;
    record = {
      event: "stop-failure",
      at,
      ...path,
      message: API_ERRORS[error].what,
      error,
      retries,
      runAt: new Date(runAt).toISOString(),
      ...(retryAt !== undefined ? { retryAt: new Date(retryAt).toISOString() } : {}),
    };
  } else {
    record = {
      event: input.event,
      at,
      ...path,
      ...(input.message !== undefined && input.message !== "" ? { message: input.message.slice(0, 500) } : {}),
      ...(input.notificationType !== undefined ? { notificationType: input.notificationType } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.event === "session-end" && input.endedByOwner !== undefined ? { endedByOwner: input.endedByOwner } : {}),
      ...asking,
    };
  }
  await writeFileAtomic(activityFile(stateDir, session), `${JSON.stringify(record)}\n`);
  return record;
}

function asksForSomething(notificationType: string | undefined): boolean {
  const need = notificationNeed(notificationType);
  return need === "permission" || need === "input";
}

/**
 * When the session last did work in a transcript: its own, or one of its
 * subagents' (`<project>/<session id>/subagents/*.jsonl`, written while a Task
 * runs), each from `lastEntryAt`. Undefined when none can be read.
 */
export async function transcriptWrittenAt(path: string | undefined): Promise<number | undefined> {
  if (path === undefined) return undefined;
  let best = await lastEntryAt(path);
  const subagents = join(dirname(path), basename(path, ".jsonl"), "subagents");
  const files = await readdir(subagents).catch((): string[] => []);
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    const full = join(subagents, file);
    if (best !== undefined) {
      // lastEntryAt is never later than the file's mtime, so a file not modified since cannot win.
      const info = await stat(full).catch(() => undefined);
      if (info === undefined || info.mtimeMs <= best) continue;
    }
    const at = await lastEntryAt(full);
    if (at !== undefined && (best === undefined || at > best)) best = at;
  }
  return best;
}

/**
 * The screen with what changes while nothing happens taken out: the status
 * line ("esc to interrupt", its elapsed time and token count), digits and
 * spinner glyphs. What is left changes when the session prints something.
 */
export function screenDigest(screen: string): string {
  const kept = screen
    .split("\n")
    .filter((line) => !/esc to interrupt/i.test(line))
    .map((line) => line.replace(/[^A-Za-z\s.,:;/_()[\]'"`-]/g, "").replace(/\s+/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n");
  return createHash("sha256").update(kept).digest("hex");
}

/** `changedAt` is missing until Klyro has seen the screen change once. */
const screenSchema = z.object({ digest: z.string(), changedAt: z.number().optional() });

/**
 * When the session's screen last changed, as far as Klyro saw: each look keeps
 * a digest of it. Undefined on the first look, which proves nothing yet.
 */
export async function screenChangedAt(stateDir: string, session: string, screen: string, now: number): Promise<number | undefined> {
  const file = join(sessionDir(stateDir, session), "screen.json");
  const digest = screenDigest(screen);
  let kept: z.infer<typeof screenSchema> | undefined;
  try {
    const parsed = screenSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    if (parsed.success) kept = parsed.data;
  } catch {
    kept = undefined;
  }
  if (kept?.digest === digest) return kept.changedAt;
  const changedAt = kept === undefined ? undefined : now;
  await writeFileAtomic(file, `${JSON.stringify({ digest, ...(changedAt !== undefined ? { changedAt } : {}) })}\n`);
  return changedAt;
}

/**
 * The option numbers of the Claude Code menu at the bottom of a screen: the
 * last run of numbered lines in it that holds the `❯` cursor. A numbered list
 * in the session's own text has no cursor, so it never counts.
 */
export function menuOptions(screen: string): number[] {
  const lines = screen.trimEnd().split("\n").slice(-25);
  let block: Array<{ n: number; cursor: boolean }> = [];
  let last: typeof block = [];
  for (const line of lines) {
    const match = /^\s*(❯)?\s*(\d)\.\s/.exec(line);
    if (match !== null) {
      block.push({ n: Number(match[2]), cursor: match[1] !== undefined });
      continue;
    }
    // A wrapped option's second line keeps the block going.
    if (block.length > 0 && /^\s{3,}\S/.test(line)) continue;
    if (block.some((b) => b.cursor)) last = block;
    block = [];
  }
  if (block.some((b) => b.cursor)) last = block;
  return last.map((b) => b.n);
}

export interface DeriveInput {
  /** What tmux and the screen say: running, needs-trust, needs-attention (a menu), exited or gone. */
  readonly tmux: "running" | "needs-trust" | "needs-attention" | "exited" | "gone";
  readonly record?: ActivityRecord;
  /** When the transcript last recorded work, from transcriptWrittenAt. */
  readonly transcriptAt?: number;
  /** When the screen last changed, from screenChangedAt; it keeps a session that prints from going quiet. */
  readonly screenChangedAt?: number;
  /** When the session started, epoch milliseconds. */
  readonly startedAt: number;
  readonly now: number;
}

/**
 * What a session is doing, from tmux, its screen, its last hook record and
 * when its transcript last recorded work. Pure: the caller reads the files and the clock.
 */
export function deriveActivity(input: DeriveInput): SessionActivity {
  const { record, now } = input;
  const recordAt = record !== undefined ? Date.parse(record.at) : undefined;
  // The last sign of life: a transcript write, the start, or a hook that begins work.
  // A start from a compaction is not one: the session did no new work.
  let lastWrite = Math.max(input.transcriptAt ?? -Infinity, input.startedAt);
  if (record !== undefined && recordAt !== undefined && ((record.event === "start" && record.source !== "compact") || record.event === "prompt")) {
    lastWrite = Math.max(lastWrite, recordAt);
  }
  const detail = record?.message !== undefined ? { detail: record.message } : {};

  if (input.tmux === "exited" || input.tmux === "gone") return { state: input.tmux, since: lastWrite };
  if (input.tmux === "needs-trust") return { state: "needs-trust", since: lastWrite };
  if (input.tmux === "needs-attention") {
    // The screen shows a menu; a recorded permission notification says since when and what.
    const fromRecord = record?.event === "notification" && recordAt !== undefined && recordAt + RECORD_TOLERANCE_MS >= lastWrite;
    return { state: "waiting-permission", since: fromRecord ? Math.min(recordAt, now) : lastWrite, ...(fromRecord ? detail : {}) };
  }

  const current = record !== undefined && recordAt !== undefined && recordAt + RECORD_TOLERANCE_MS >= lastWrite;
  if (current && record !== undefined && recordAt !== undefined) {
    switch (record.event) {
      case "notification": {
        const need = notificationNeed(record.notificationType);
        // A permission prompt counts only while the screen shows its menu (handled above):
        // with no menu it was answered, and the tool it allowed may run a long time.
        if (need === "permission") break;
        if (need === "input") return { state: "waiting-input", since: recordAt, ...detail };
        if (need === "idle") return { state: "idle", since: Math.min(lastWrite, recordAt) };
        break;
      }
      case "ask":
        return { state: "waiting-input", since: recordAt, ...detail };
      case "worker-ask":
        return { state: "waiting-manager", since: Date.parse(record.askedAt ?? record.at), ...detail };
      case "stop":
      case "session-end":
        return { state: "idle", since: recordAt };
      case "stop-failure": {
        const failure = {
          retries: record.retries ?? 0,
          runAt: record.runAt !== undefined ? Date.parse(record.runAt) : recordAt,
          ownerOnly: record.error !== undefined && API_ERRORS[record.error].group === "owner",
          ...(record.error !== undefined ? { error: record.error } : {}),
        };
        const retrying = record.retryAt !== undefined && now < Date.parse(record.retryAt) + RETRY_GRACE_MS;
        return { state: retrying ? "retrying" : "stalled", since: recordAt, ...detail, failure };
      }
      default:
        break;
    }
  }
  // A screen that keeps changing (a build printing output) is alive even while the transcript is still.
  const alive = Math.max(lastWrite, input.screenChangedAt ?? -Infinity);
  if (now - alive > QUIET_MS) return { state: "quiet", since: alive };
  return { state: "working", since: lastWrite };
}

/** The activity as the web page and the CLI's JSON show it. */
export function activityJson(activity: SessionActivity): ActivityJson {
  return {
    state: activity.state,
    since: new Date(activity.since).toISOString(),
    ...(activity.detail !== undefined ? { detail: activity.detail } : {}),
  };
}
