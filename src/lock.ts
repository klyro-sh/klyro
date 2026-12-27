import { createHash } from "node:crypto";
import { open, rm, stat, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import type { Clock } from "./clock.js";
import { ensurePrivateDir, isNotFound } from "./fsutil.js";

/** An empty lock file older than this was left by a holder that died before writing its pid. */
export const EMPTY_LOCK_STALE_MS = 10_000;

/**
 * The lock was not free in time. `holder` is who the caller waited for last:
 * the lock's own holder or, while another process takes a dead lock over, that
 * process, since it is the one to look at and the lock's holder is gone.
 */
export class LockTimeoutError extends Error {
  constructor(file: string, holder: string) {
    super(`another klyro (${holder}) still holds ${file}; try again when it finishes`);
    this.name = "LockTimeoutError";
  }
}

export interface LockOptions {
  readonly clock: Clock;
  /** How long to wait for another holder. */
  readonly waitMs?: number;
  readonly retryMs?: number;
  /** Whether a process is still alive; tests replace it. */
  readonly isAlive?: (pid: number) => boolean;
}

/**
 * Runs `fn` while holding an exclusive lock file, so two `klyro` processes
 * never change the same state at once. The file holds the holder's pid; a
 * lock whose process has died is taken over, so a crash never blocks for good.
 *
 * Only one process at a time removes a dead lock, and only the lock it found
 * dead: it first makes a guard, `<lock>.<id>.lock`, where the id is a hash of
 * that lock's identity, and reads the identity again under it. A guard is
 * taken, judged and freed as a lock is, so a dead one has a guard of its own.
 * A holder removes the file only while it is still the one it made.
 */
export async function withLock<T>(file: string, options: LockOptions, fn: () => Promise<T>): Promise<T> {
  const { clock, waitMs = 15 * 60_000, retryMs = 500, isAlive = processAlive } = options;
  await ensurePrivateDir(dirname(file));
  const deadline = clock.now() + waitMs;
  let handle: FileHandle;
  for (;;) {
    const taken = await take(file);
    if (taken === "lost") continue;
    if (taken !== "exists") {
      handle = taken;
      break;
    }
    const found = await readLock(file);
    let holder = holderOf(found);
    if (found !== undefined && isDead(found, isAlive)) {
      const remover = await removeDead(file, found);
      if (remover === undefined) continue;
      holder = remover;
    }
    if (clock.now() >= deadline) throw new LockTimeoutError(file, holder);
    await clock.sleep(retryMs);
  }
  try {
    return await fn();
  } finally {
    await free(file, handle);
  }
}

/** What tells one lock file from every other one that was ever at its path. */
interface LockIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
  readonly text: string;
}

/** The lock file at the path, or undefined when it is gone or cannot be read. */
async function readLock(file: string): Promise<LockIdentity | undefined> {
  try {
    const handle = await open(file, "r");
    try {
      // The text first: a pid written in between then makes the file look new, never old and empty.
      const text = await handle.readFile("utf8");
      const { dev, ino, mtimeNs } = await handle.stat({ bigint: true });
      return { dev, ino, mtimeNs, text };
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/** The holder as a `LockTimeoutError` names it. */
function holderOf(lock: LockIdentity | undefined): string {
  const text = lock?.text.trim() ?? "";
  return text === "" ? "starting" : `pid ${Number(text)}`;
}

function isDead(lock: LockIdentity, isAlive: (pid: number) => boolean): boolean {
  const text = lock.text.trim();
  // An empty file is a holder that has not written its pid yet: wait for it,
  // unless it has stayed empty long enough that its holder must have died.
  if (text === "") return Date.now() - Number(lock.mtimeNs) / 1e6 > EMPTY_LOCK_STALE_MS;
  const holder = Number(text);
  return !Number.isInteger(holder) || holder <= 0 || !isAlive(holder);
}

/**
 * Removes a dead lock under its guard, unless it is no longer the one that was
 * read. Returns undefined when the caller may try the lock again at once, or
 * who holds the guard when another process is removing it.
 */
async function removeDead(file: string, dead: LockIdentity): Promise<string | undefined> {
  const id = createHash("sha256").update(`${dead.dev}:${dead.ino}:${dead.mtimeNs}:${dead.text}`).digest("hex").slice(0, 16);
  const guard = `${file}.${id}.lock`;
  const taken = await take(guard);
  if (taken === "lost") return undefined;
  if (taken === "exists") {
    const found = await readLock(guard);
    // Never the caller's `isAlive`: it may judge the lock file itself, not the pid.
    if (found !== undefined && isDead(found, processAlive)) return removeDead(guard, found);
    return holderOf(found);
  }
  try {
    const now = await readLock(file);
    const same =
      now !== undefined && now.dev === dead.dev && now.ino === dead.ino && now.mtimeNs === dead.mtimeNs && now.text === dead.text;
    if (same) await rm(file, { force: true });
  } finally {
    await free(guard, taken);
  }
  return undefined;
}

/**
 * Makes the lock file with this pid in it. The handle stays open until `free`,
 * since some file systems give a freed inode to the next new file. "lost" means
 * that this process was suspended so long that its empty file was taken for a
 * dead one.
 */
async function take(file: string): Promise<FileHandle | "exists" | "lost"> {
  let handle: FileHandle;
  try {
    handle = await open(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return "exists";
  }
  let own: boolean;
  try {
    await handle.writeFile(`${process.pid}\n`);
    own = await isOwn(file, handle);
  } catch (error) {
    // The first error is the one to report.
    await free(file, handle).catch(() => {});
    throw error;
  }
  if (own) return handle;
  await handle.close();
  return "lost";
}

/** Removes the lock file if it is still the one behind `handle`, and closes the handle last. */
async function free(file: string, handle: FileHandle): Promise<void> {
  try {
    if (await isOwn(file, handle)) await rm(file, { force: true });
  } finally {
    await handle.close();
  }
}

/** Whether the file at the path is the one behind `handle`; a path that is gone is not. */
async function isOwn(file: string, handle: FileHandle): Promise<boolean> {
  const own = await handle.stat({ bigint: true });
  try {
    const there = await stat(file, { bigint: true });
    return there.dev === own.dev && there.ino === own.ino;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** Whether a process with this pid runs, whoever owns it. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: alive, owned by someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
