import { constants, createReadStream } from "node:fs";
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isNotFound } from "../../fsutil.js";
import type { Env } from "../../paths.js";
import { safeText, tableText } from "../../text.js";
import type { TranscriptFile, TranscriptSource, UsageLine } from "../types.js";

/**
 * Claude Code's transcripts (klyro-sh/klyro#259): its projects folder, its
 * folder names, its JSONL lines and its helpers' `subagents` layout. Only
 * numbers, timestamps, request and message ids, the working folder, the model
 * id (cleaned and cut), a helper's type (cut and escaped) and a conversation
 * id leave this file.
 */

/** What Klyro reads from a transcript line; everything else in it stays unread. Claude Code writes it, so no type here is checked. */
export interface TranscriptLine {
  readonly type?: string;
  readonly timestamp?: string;
  readonly requestId?: string;
  readonly cwd?: string;
  /** The Claude Code session that wrote the line; a resume keeps its id. */
  readonly sessionId?: string;
  /** A line Claude Code added itself (a command's caveat, a hook's context), not typed or a tool's result. */
  readonly isMeta?: boolean;
  /** The summary a compaction writes as a user line. */
  readonly isCompactSummary?: boolean;
  /** A tool result's extra fields; only a background shell's id is read: one it started, or one TaskStop stopped (`task_id`). */
  readonly toolUseResult?: { readonly backgroundTaskId?: unknown; readonly task_id?: unknown };
  /** An `attachment` line's fields; only a `queued_command` that carries a background shell's end notice is read. */
  readonly attachment?: { readonly type?: unknown; readonly commandMode?: unknown; readonly prompt?: unknown };
  /** A `progress` line's kind (`bash_progress`, `hook_progress`, …) and, for a hook, its event. */
  readonly data?: { readonly type?: unknown; readonly hookEvent?: unknown };
  readonly message?: {
    readonly id?: string;
    /** The model that wrote a reply. */
    readonly model?: string;
    /** A user line's text or blocks; only whether it is an array, or how a string starts, is read. */
    readonly content?: unknown;
    readonly usage?: {
      readonly input_tokens?: number;
      readonly cache_creation_input_tokens?: number;
      readonly cache_read_input_tokens?: number;
      readonly output_tokens?: number;
    };
  };
}

export type { TranscriptFile };

/** Claude Code names a project's folder after its path, with every character other than a letter or digit turned into `-`. */
export function projectFolderName(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * The transcripts in one project folder: each session's own
 * (`<session>.jsonl`), and those of the helpers it started
 * (`<session>/subagents/*.jsonl`). A folder that cannot be listed counts as
 * empty; `onError` hears why.
 */
export async function listTranscripts(dir: string, onError: (error: unknown) => void = () => {}): Promise<TranscriptFile[]> {
  const failed = (error: unknown) => {
    onError(error);
    return [];
  };
  const files: TranscriptFile[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(failed)) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push({ file: join(dir, entry.name), session: entry.name.slice(0, -".jsonl".length), helper: false });
    if (entry.isDirectory()) {
      const sub = join(dir, entry.name, "subagents");
      for (const name of await readdir(sub).catch(failed)) if (name.endsWith(".jsonl")) files.push({ file: join(sub, name), session: entry.name, helper: true });
    }
  }
  return files;
}

/** One line of a transcript, or undefined when it is not a JSON object. */
export function parseTranscriptLine(line: string): TranscriptLine | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? (value as TranscriptLine) : undefined;
  } catch {
    return undefined;
  }
}

/** The most bytes `lastEntryAt` reads back from a transcript's end. */
export const TRANSCRIPT_SCAN_BYTES = 2 * 1024 * 1024;
/** One backward read: the size of `TAIL_BYTES` in `src/quality/proof.ts`. */
const SCAN_CHUNK_BYTES = 64 * 1024;
/** The `progress` kinds that report the session's own work. */
const WORK_PROGRESS: ReadonlySet<string> = new Set(["bash_progress", "agent_progress", "mcp_progress"]);
/** Text Claude Code writes as a user line for a slash command or bash mode (`!`): not the session's work. */
const NOT_WORK_TEXT = /^\s*<(command-|local-command-|bash-)/;

/**
 * Whether a line is the session's own work, with a usable time: a model
 * reply, a typed message or tool result, or a tool's, helper's or MCP
 * server's progress report. Every other line (hook output, a
 * compaction's attachments and summary, bookkeeping) is not.
 */
export function isActivityEntry(line: TranscriptLine): boolean {
  if (typeof line.timestamp !== "string" || !Number.isFinite(Date.parse(line.timestamp))) return false;
  if (line.type === "assistant") return true;
  if (line.type === "user") {
    if (line.isMeta === true || line.isCompactSummary === true) return false;
    const message: unknown = line.message;
    const content = typeof message === "object" && message !== null ? (message as { content?: unknown }).content : undefined;
    return Array.isArray(content) || (typeof content === "string" && !NOT_WORK_TEXT.test(content));
  }
  if (line.type === "progress") {
    // Only a tool's, a helper's or an MCP server's progress is work. A hook's is not (a compaction runs the
    // SessionStart hooks, and hooks run while the session is idle), and neither is a kind Klyro does not know.
    const data: unknown = line.data;
    const kind = typeof data === "object" && data !== null ? (data as { type?: unknown }).type : undefined;
    return typeof kind === "string" && WORK_PROGRESS.has(kind);
  }
  return false;
}

/** What `lastEntryAt` needs from an open file. */
export interface TranscriptFileHandle {
  stat(): Promise<{ isFile(): boolean; ino: number; size: number; mtimeMs: number }>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

/** The file opens `lastEntryAt` makes; `node:fs/promises` by default, a counting wrapper in tests. */
export interface TranscriptFileSystem {
  open(path: string, flags: number): Promise<TranscriptFileHandle>;
}

const nodeTranscriptFileSystem: TranscriptFileSystem = { open: (path, flags) => open(path, flags) };

/** Each file's last scan: the time of its last activity entry, or undefined for none, kept while its inode and size stay the same. */
const scans = new Map<string, { readonly ino: number; readonly size: number; readonly at: number | undefined }>();
/** Sessions come and go; past this many files the oldest scan is dropped. */
const SCAN_CACHE_LIMIT = 1000;

/**
 * When a transcript last recorded the session's work: the time of its last
 * activity entry (`isActivityEntry`), never later than the file's
 * modification time. A file touched, or grown only by a compaction or hook
 * output, keeps the time of its last real entry. With no activity entry
 * within TRANSCRIPT_SCAN_BYTES of the end, it is the modification time.
 * Undefined when the file cannot be opened or is not a regular file: a FIFO
 * or device is never read. It returns only a time, so no transcript text
 * leaves it, and it swallows read errors.
 */
export async function lastEntryAt(file: string, fs: TranscriptFileSystem = nodeTranscriptFileSystem): Promise<number | undefined> {
  let handle: TranscriptFileHandle;
  try {
    // O_NONBLOCK: opening a FIFO for reading must not wait for a writer.
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    const kept = scans.get(file);
    let at: number | undefined;
    if (kept !== undefined && kept.ino === info.ino && kept.size === info.size) {
      at = kept.at;
    } else {
      try {
        at = await scanBack(handle, info.size);
      } catch {
        return info.mtimeMs;
      }
      scans.delete(file);
      if (scans.size >= SCAN_CACHE_LIMIT) scans.delete(scans.keys().next().value as string);
      scans.set(file, { ino: info.ino, size: info.size, at });
    }
    return at === undefined ? info.mtimeMs : Math.min(at, info.mtimeMs);
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The time of the last activity entry, reading back from `size` in chunks, at most TRANSCRIPT_SCAN_BYTES in all. */
async function scanBack(handle: TranscriptFileHandle, size: number): Promise<number | undefined> {
  let end = size;
  let scanned = 0;
  // The start of a line whose beginning lies in a chunk not read yet.
  let carry: Buffer = Buffer.alloc(0);
  while (end > 0 && scanned < TRANSCRIPT_SCAN_BYTES) {
    const length = Math.min(SCAN_CHUNK_BYTES, end, TRANSCRIPT_SCAN_BYTES - scanned);
    const start = end - length;
    const chunk = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await handle.read(chunk, got, length - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    scanned += length;
    end = start;
    const data = Buffer.concat([chunk.subarray(0, got), carry]);
    // Unless the file's start was reached, the text before the first newline may be cut.
    const cut = start === 0 ? -1 : data.indexOf(0x0a);
    if (start > 0 && cut === -1) {
      carry = data;
      continue;
    }
    carry = data.subarray(0, cut + 1 > 0 ? cut : 0);
    const lines = data.subarray(cut + 1).toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const text = lines[i] ?? "";
      if (text.trim() === "") continue;
      const line = parseTranscriptLine(text);
      if (line !== undefined && isActivityEntry(line)) return Date.parse(line.timestamp as string);
    }
  }
  return undefined;
}

/** The id inside the notice Claude Code writes when a background shell ends: `<task-notification>…<task-id>ID</task-id>`. */
const TASK_ENDED = /^\s*<task-notification>[\s\S]*?<task-id>([A-Za-z0-9_-]{1,100})<\/task-id>/;

/**
 * The id of the background shell a line says has ended. Claude Code writes the
 * notice as a user line when it wakes an idle session, and as a queued
 * `task-notification` attachment when the turn still runs; a shell the model
 * stopped with TaskStop gets no notice, only that tool's result.
 */
function endedShell(line: TranscriptLine): string | undefined {
  const stopped = line.toolUseResult?.task_id;
  if (typeof stopped === "string") return stopped;
  const queued = line.type === "attachment" && line.attachment?.type === "queued_command" && line.attachment.commandMode === "task-notification";
  const notice: unknown = queued ? line.attachment?.prompt : line.type === "user" ? line.message?.content : undefined;
  return typeof notice === "string" ? TASK_ENDED.exec(notice)?.[1] : undefined;
}

/** Each file's last read: when each shell that has not ended started, kept while its inode and size stay the same. */
const shellReads = new Map<string, { readonly ino: number; readonly size: number; readonly startedAt: readonly number[] }>();

/**
 * How many background shells a transcript shows started at or after `since`
 * and not ended: a tool result with a `backgroundTaskId`, and no later line
 * that says that id ended (`endedShell`). Reads at most
 * TRANSCRIPT_SCAN_BYTES from the file's end; a shell started before that
 * counts as ended. The file is read again only once it changed. Only a count
 * leaves it. 0 when the file cannot be read or is not a regular file.
 */
export async function runningBackgroundShells(file: string, since: number, fs: TranscriptFileSystem = nodeTranscriptFileSystem): Promise<number> {
  let handle: TranscriptFileHandle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    return 0;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return 0;
    const count = (startedAt: readonly number[]) => startedAt.filter((at) => at >= since).length;
    const kept = shellReads.get(file);
    if (kept !== undefined && kept.ino === info.ino && kept.size === info.size) return count(kept.startedAt);
    const length = Math.min(info.size, TRANSCRIPT_SCAN_BYTES);
    const start = info.size - length;
    const buffer = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await handle.read(buffer, got, length - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const lines = buffer.subarray(0, got).toString("utf8").split("\n");
    // Unless the file's start was read, the first line may be cut.
    if (start > 0) lines.shift();
    const running = new Map<string, number>();
    for (const text of lines) {
      if (text.trim() === "") continue;
      const line = parseTranscriptLine(text);
      if (line === undefined) continue;
      const id = line.toolUseResult?.backgroundTaskId;
      const at = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : Number.NaN;
      if (typeof id === "string" && Number.isFinite(at)) running.set(id, at);
      const ended = endedShell(line);
      if (ended !== undefined) running.delete(ended);
    }
    const startedAt = [...running.values()];
    shellReads.delete(file);
    if (shellReads.size >= SCAN_CACHE_LIMIT) shellReads.delete(shellReads.keys().next().value as string);
    shellReads.set(file, { ino: info.ino, size: info.size, startedAt });
    return count(startedAt);
  } catch {
    return 0;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Where Claude Code keeps its transcripts: `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`. */
export function claudeProjectsDir(env: Env, home: string = homedir()): string {
  return join(env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "projects");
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

/** A helper's type from the `agent-<id>.meta.json` beside its transcript, cut and escaped for a Markdown table. */
export async function helperType(transcript: string): Promise<string> {
  let type: unknown;
  try {
    type = (JSON.parse(await readFile(transcript.replace(/\.jsonl$/, ".meta.json"), "utf8")) as { agentType?: unknown } | null)?.agentType;
  } catch {
    // Missing or broken: its tokens still count.
  }
  if (typeof type !== "string" || type.trim() === "") return "unknown";
  return tableText([...type.slice(0, 120)].slice(0, 60).join(""));
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** A model id as a report may print it: transcript text, so only a few characters stay and it is cut. Undefined when it is no text. */
function modelId(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value.replace(/[^A-Za-z0-9._:/@-]/gu, "?").slice(0, 60) : undefined;
}

/** Every line of `text` that parses as a JSON object, reduced to the fields a consumer may use. */
export function usageLines(text: string): UsageLine[] {
  const lines: UsageLine[] = [];
  for (const raw of text.split("\n")) {
    const record = parseTranscriptLine(raw);
    // An array parses too, but is no line Claude Code writes.
    if (record === undefined || Array.isArray(record)) continue;
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
    const message: unknown = record.message;
    const fields = typeof message === "object" && message !== null ? (message as { id?: unknown; usage?: unknown; model?: unknown }) : {};
    const usage = fields.usage;
    const counted =
      record.type === "assistant" && typeof usage === "object" && usage !== null
        ? (usage as Record<string, unknown>)
        : undefined;
    const model = counted !== undefined ? modelId(fields.model) : undefined;
    lines.push({
      length: raw.length,
      ...(Number.isFinite(at) ? { at } : {}),
      ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
      ...(typeof record.requestId === "string" ? { requestId: record.requestId } : {}),
      ...(typeof fields.id === "string" ? { messageId: fields.id } : {}),
      ...(counted !== undefined
        ? {
            usage: {
              input: tokens(counted.input_tokens),
              cacheCreation: tokens(counted.cache_creation_input_tokens),
              cacheRead: tokens(counted.cache_read_input_tokens),
              output: tokens(counted.output_tokens),
            },
          }
        : {}),
      ...(model !== undefined ? { model } : {}),
    });
  }
  return lines;
}

const NOT_A_CONVERSATION = "its transcript is not a Claude Code conversation";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The id of the conversation to resume: a regular file
 * `<projects>/<folder>/<uuid>.jsonl` whose folder is `cwd`'s, or whose first
 * line with a `cwd` names `cwd` and that id. Only the id leaves it.
 */
export async function conversationIn(projectsDir: string, path: string, cwd: string): Promise<{ readonly fail: string } | { readonly id: string }> {
  if (resolve(path) !== path) return { fail: NOT_A_CONVERSATION };
  const projects = resolve(projectsDir);
  const folderDir = dirname(path);
  const folder = basename(folderDir);
  const file = basename(path);
  if (dirname(folderDir) !== projects || folder === "" || !file.endsWith(".jsonl")) return { fail: NOT_A_CONVERSATION };
  const id = file.slice(0, -".jsonl".length);
  if (!UUID.test(id)) return { fail: NOT_A_CONVERSATION };
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    return { fail: isNotFound(error) ? "its transcript is gone" : NOT_A_CONVERSATION };
  }
  if (!info.isFile()) return { fail: NOT_A_CONVERSATION };
  const real = await realpath(cwd).catch(() => undefined);
  const names = new Set([cwd, ...(real !== undefined ? [real] : [])].map(projectFolderName));
  if (names.has(folder)) return { id };
  // Claude Code, not Klyro, names the folder: the transcript's own first `cwd` line decides then.
  const first = await firstCwdLine(path).catch(() => undefined);
  if (first !== undefined && first.cwd === cwd && first.sessionId === id) return { id };
  return { fail: "its transcript belongs to another folder" };
}

/** The transcript's first line that has a string `cwd`; reading stops there. */
async function firstCwdLine(file: string): Promise<{ cwd: string; sessionId: string | undefined } | undefined> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const parsed = parseTranscriptLine(line);
      if (typeof parsed?.cwd === "string") return { cwd: parsed.cwd, sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : undefined };
    }
    return undefined;
  } finally {
    lines.close();
    stream.destroy();
  }
}

/** Claude Code's transcripts under `$CLAUDE_CONFIG_DIR` or `home`, as a TranscriptSource. */
export function claudeTranscripts(env: Env, home: string): TranscriptSource {
  const location = claudeProjectsDir(env, home);
  return {
    location,
    async folders() {
      try {
        return { names: (await readdir(location, { withFileTypes: true })).filter((e) => !e.isFile()).map((e) => e.name) };
      } catch (error) {
        const folder = safeText(location);
        if (isNotFound(error)) return { unavailable: `there is no Claude Code transcripts folder at ${folder} (ENOENT); check CLAUDE_CONFIG_DIR if Claude Code keeps its files elsewhere` };
        return { unavailable: `Claude Code's transcripts folder ${folder} cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}); check its permissions` };
      }
    },
    folderOf: projectFolderName,
    list: (folder, onError) => listTranscripts(join(location, folder), onError),
    usageLines,
    helperType,
    lastWorkAt: (path) => transcriptWrittenAt(path),
    backgroundShells: (path, since) => runningBackgroundShells(path, since),
    async writtenAfter(paths, since) {
      for (const folder of new Set(paths.map(projectFolderName))) {
        for (const transcript of await listTranscripts(join(location, folder))) {
          const mtime = await stat(transcript.file).then((s) => s.mtimeMs, () => undefined);
          if (mtime !== undefined && mtime > since) return true;
        }
      }
      return false;
    },
    conversation: (path, cwd) => conversationIn(location, path, cwd),
  };
}
