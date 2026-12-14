import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import type { Refusal } from "../refusal.js";

/**
 * Reading a file a sandboxed worker named, from outside its sandbox, once.
 * `klyro check report` (protected-paths.ts) and `klyro worker report`
 * (report.ts) share these steps; each brings its own path rule and texts.
 */

/** What a safe read needs from an open file: its own stat, reads and close. */
export interface SafeFileHandle {
  stat(): Promise<{ isFile(): boolean; nlink: number; size: number; dev: number; ino: number }>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

/** The file calls a safe read makes; `node:fs/promises` by default, a fake in tests. */
export interface SafeFileSystem {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<{ isFile(): boolean; dev: number; ino: number }>;
  open(path: string, flags: number): Promise<SafeFileHandle>;
  stat(path: string): Promise<{ dev: number; ino: number }>;
}

export const nodeSafeFileSystem: SafeFileSystem = {
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
  open: (path, flags) => open(path, flags),
  stat: (path) => stat(path),
};

/** The refusals a caller words for its own command. */
export interface SafeReadRefusals {
  readonly changed: () => Refusal;
  readonly notRegular: () => Refusal;
  readonly hardLinks: () => Refusal;
  readonly tooBig: () => Refusal;
  readonly openFailed: (code: string) => Refusal;
}

export interface SafeReadInput {
  /** The path as the worker gave it, resolved again after the open. */
  readonly path: string;
  /** Its real path, already checked by the caller's rule. */
  readonly real: string;
  readonly maxBytes: number;
  /** The caller's rule for the real path the second resolve gives. */
  readonly stillAllowed: (again: string) => boolean;
  readonly refuse: SafeReadRefusals;
}

/** The `code` of a file-system error, or "error" when it has none. */
export function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "error";
}

/**
 * Reads a checked real path once. It must be a regular file before the open
 * (`lstat`, so a FIFO is never opened), and the opened file must be the file
 * that `lstat` saw (its dev and ino). It is
 * opened without following a symlink and without blocking, must have one
 * link and at most `maxBytes`, and the given path must still resolve to an
 * allowed real path naming the same file after the open. The bytes come from
 * the handle only, one past the limit so a file that grew is refused.
 */
export async function readVerified(input: SafeReadInput, fs: SafeFileSystem = nodeSafeFileSystem): Promise<string> {
  const { refuse } = input;
  let checked: { isFile(): boolean; dev: number; ino: number };
  try {
    checked = await fs.lstat(input.real);
  } catch {
    throw refuse.changed();
  }
  if (!checked.isFile()) throw refuse.notRegular();
  let handle: SafeFileHandle;
  try {
    handle = await fs.open(input.real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = codeOf(error);
    if (code === "ELOOP" || code === "ENOENT") throw refuse.changed();
    throw refuse.openFailed(code);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw refuse.notRegular();
    // The file opened is the file lstat saw: an inode is unique on its device.
    if (info.dev !== checked.dev || info.ino !== checked.ino) throw refuse.changed();
    if (info.nlink > 1) throw refuse.hardLinks();
    if (info.size > input.maxBytes) throw refuse.tooBig();
    let again: string;
    try {
      again = await fs.realpath(input.path);
    } catch {
      throw refuse.changed();
    }
    if (!input.stillAllowed(again)) throw refuse.changed();
    let now: { dev: number; ino: number };
    try {
      now = await fs.stat(again);
    } catch {
      throw refuse.changed();
    }
    if (now.dev !== info.dev || now.ino !== info.ino) throw refuse.changed();
    const buffer = new Uint8Array(input.maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > input.maxBytes) throw refuse.tooBig();
    return Buffer.from(buffer.subarray(0, length)).toString("utf8");
  } finally {
    await handle.close();
  }
}
