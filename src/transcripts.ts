import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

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
  /** A `progress` line's kind (`bash_progress`, `hook_progress`, …) and, for a hook, its event. */
  readonly data?: { readonly type?: unknown; readonly hookEvent?: unknown };
  readonly message?: {
    readonly id?: string;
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

export interface TranscriptFile {
  readonly file: string;
  /** The id of the session that wrote it, or that started the helper that did. */
  readonly session: string;
  /** Written by a helper agent the session started. */
  readonly helper: boolean;
}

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
