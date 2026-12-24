import { constants } from "node:fs";
import { open } from "node:fs/promises";

/**
 * When a session's JSONL transcript last recorded work, read back from the
 * file's end. Each runtime's reader says which lines are work.
 */

/** The most bytes a reader takes from a transcript's end. */
export const TRANSCRIPT_SCAN_BYTES = 2 * 1024 * 1024;
/** One backward read: the size of `TAIL_BYTES` in `src/quality/proof.ts`. */
const SCAN_CHUNK_BYTES = 64 * 1024;
/** Sessions come and go; past this many files the oldest scan is dropped. */
const SCAN_CACHE_LIMIT = 1000;

/** What a transcript reader needs from an open file. */
export interface TranscriptFileHandle {
  stat(): Promise<{ isFile(): boolean; ino: number; size: number; mtimeMs: number }>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

/** The file opens a transcript reader makes; `node:fs/promises` by default, a counting wrapper in tests. */
export interface TranscriptFileSystem {
  open(path: string, flags: number): Promise<TranscriptFileHandle>;
}

export const NODE_FILES: TranscriptFileSystem = { open: (path, flags) => open(path, flags) };

/**
 * A reader of a transcript's last work: the `timestamp` of its last line that
 * `isWork` takes, never later than the file's modification time. With no such
 * line within TRANSCRIPT_SCAN_BYTES of the end, it is the modification time.
 * Undefined when the file cannot be opened or is not a regular file: a FIFO
 * or device is never read. It returns only a time, so no transcript text
 * leaves it, and it swallows read errors. Each file's scan is kept while its
 * inode and size stay the same.
 */
export function lastEntryReader(
  isWork: (line: Readonly<Record<string, unknown>>) => boolean,
  options: { readonly noFollow?: boolean } = {},
): (file: string, fs?: TranscriptFileSystem) => Promise<number | undefined> {
  // O_NONBLOCK: opening a FIFO for reading must not wait for a writer.
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (options.noFollow === true ? (constants.O_NOFOLLOW ?? 0) : 0);
  /** Each file's last scan: the time of its last work line, or undefined for none. */
  const scans = new Map<string, { readonly ino: number; readonly size: number; readonly at: number | undefined }>();
  return async (file, fs = NODE_FILES) => {
    let handle: TranscriptFileHandle;
    try {
      handle = await fs.open(file, flags);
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
          at = await scanBack(handle, info.size, isWork);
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
  };
}

/** The time of a line that is work, or undefined for any other line. */
function workAt(text: string, isWork: (line: Readonly<Record<string, unknown>>) => boolean): number | undefined {
  let line: unknown;
  try {
    line = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof line !== "object" || line === null) return undefined;
  const { timestamp } = line as Record<string, unknown>;
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return Number.isFinite(at) && isWork(line as Record<string, unknown>) ? at : undefined;
}

/** The time of the last work line, reading back from `size` in chunks, at most TRANSCRIPT_SCAN_BYTES in all. */
async function scanBack(handle: TranscriptFileHandle, size: number, isWork: (line: Readonly<Record<string, unknown>>) => boolean): Promise<number | undefined> {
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
      const at = workAt(text, isWork);
      if (at !== undefined) return at;
    }
  }
  return undefined;
}
