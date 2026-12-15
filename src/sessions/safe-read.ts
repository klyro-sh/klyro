import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { openedPathOf } from "../platform/open-path.js";
import type { Refusal } from "../refusal.js";

/**
 * Reading a file a sandboxed worker named, from outside its sandbox, once.
 * `klyro check report` (protected-paths.ts) and `klyro worker report`
 * (report.ts) share these steps; each brings its own path rule and texts.
 */

/** What a safe read needs from an open file: its own stat, reads and close. */
export interface SafeFileHandle {
  /** The descriptor, where the platform can say which path it names. */
  readonly fd?: number;
  stat(): Promise<SafeOpenedInfo>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

/** What the opened handle's own stat says: its kind, links, size, identity, owner and mode. */
export interface SafeOpenedInfo {
  isFile(): boolean;
  nlink: number;
  size: number;
  dev: number;
  ino: number;
  uid: number;
  mode: number;
}

/** The file calls a safe read makes; `node:fs/promises` by default, a fake in tests. */
export interface SafeFileSystem {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<SafeEntry>;
  open(path: string, flags: number): Promise<SafeFileHandle>;
  stat(path: string): Promise<{ dev: number; ino: number }>;
  /** The path an open handle names, where the platform tells it (Linux); undefined elsewhere. */
  openedPath?(handle: SafeFileHandle): Promise<string | undefined>;
}

/** What `lstat` says about one path: its kind and identity. */
export interface SafeEntry {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  dev: number;
  ino: number;
}

export const nodeSafeFileSystem: SafeFileSystem = {
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
  open: (path, flags) => open(path, flags),
  stat: (path) => stat(path),
  openedPath: async (handle) => (handle.fd === undefined ? undefined : openedPathOf(handle.fd)),
};

/**
 * Each folder above a real path, from the root down, as `lstat` sees it: every
 * one must be a real folder, never a symlink. Undefined when one is not.
 */
async function parentsOf(real: string, fs: SafeFileSystem): Promise<{ dev: number; ino: number }[] | undefined> {
  const folders: string[] = [];
  for (let at = dirname(real); ; at = dirname(at)) {
    folders.unshift(at);
    if (dirname(at) === at) break;
  }
  const seen: { dev: number; ino: number }[] = [];
  for (const folder of folders) {
    const entry = await fs.lstat(folder).catch(() => undefined);
    if (entry === undefined || !entry.isDirectory()) return undefined;
    seen.push({ dev: entry.dev, ino: entry.ino });
  }
  return seen;
}

const sameParents = (a: readonly { dev: number; ino: number }[], b: readonly { dev: number; ino: number }[]): boolean =>
  a.length === b.length && a.every((p, i) => p.dev === b[i]?.dev && p.ino === b[i]?.ino);

/** The refusals a caller words for its own command. */
export interface SafeReadRefusals {
  readonly changed: () => Refusal;
  readonly notRegular: () => Refusal;
  readonly hardLinks: () => Refusal;
  readonly tooBig: () => Refusal;
  readonly openFailed: (code: string) => Refusal;
  /** A symlink at the path (`lstat` sees one, or the open fails with ELOOP); without it, a symlink gets notRegular or changed. */
  readonly symlink?: () => Refusal;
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
  /** A check of the opened handle's stat, after the kind and before the size; a refusal to throw, or undefined. */
  readonly checkOpened?: (info: SafeOpenedInfo) => Refusal | undefined;
}

/** The `code` of a file-system error, or "error" when it has none. */
export function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "error";
}

/**
 * Reads a checked real path once. Every folder above it must be a real folder,
 * not a symlink, and the same folders (dev and ino) before and after the open,
 * since `O_NOFOLLOW` covers only the last name. It must be a regular file
 * before the open (`lstat`, so a FIFO is never opened), and the opened file
 * must be the file that `lstat` saw (its dev and ino); where the platform says
 * which path a handle names (Linux), that must be the checked real path. It is
 * opened without following a symlink and without blocking, must have one
 * link and at most `maxBytes`, and the given path must still resolve to an
 * allowed real path naming the same file after the open. The bytes come from
 * the handle only, one past the limit so a file that grew is refused.
 */
export async function readVerified(input: SafeReadInput, fs: SafeFileSystem = nodeSafeFileSystem): Promise<string> {
  const { refuse } = input;
  const parents = await parentsOf(input.real, fs);
  if (parents === undefined) throw refuse.changed();
  let checked: SafeEntry;
  try {
    checked = await fs.lstat(input.real);
  } catch {
    throw refuse.changed();
  }
  if (refuse.symlink !== undefined && checked.isSymbolicLink()) throw refuse.symlink();
  if (!checked.isFile()) throw refuse.notRegular();
  let handle: SafeFileHandle;
  try {
    handle = await fs.open(input.real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = codeOf(error);
    if (code === "ELOOP" && refuse.symlink !== undefined) throw refuse.symlink();
    if (code === "ELOOP" || code === "ENOENT") throw refuse.changed();
    throw refuse.openFailed(code);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw refuse.notRegular();
    // The file opened is the file lstat saw: an inode is unique on its device.
    if (info.dev !== checked.dev || info.ino !== checked.ino) throw refuse.changed();
    const opened = input.checkOpened?.(info);
    if (opened !== undefined) throw opened;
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
    let openedPath: string | undefined;
    try {
      openedPath = await fs.openedPath?.(handle);
    } catch {
      throw refuse.changed();
    }
    if (openedPath !== undefined && openedPath !== input.real) throw refuse.changed();
    const after = await parentsOf(input.real, fs);
    if (after === undefined || !sameParents(parents, after)) throw refuse.changed();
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
