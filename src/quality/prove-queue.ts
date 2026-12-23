import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { type Clock, systemClock } from "../clock.js";
import { safeText } from "../text.js";

/**
 * How `klyro prove` keeps out of the way of other work on the machine (SPEC
 * "Quality gate", Proof): one proof at a time takes the machine's turn, a lock
 * file in the temp folder every worker's sandbox shares, and each run waits a
 * while for the load to fall. Both are an aid, not a gate: when the turn cannot
 * be taken or the load cannot be read, the proof runs anyway.
 *
 * A live holder is known by its heartbeat, the lock file's modification time,
 * and never by its process id: a sandbox with its own process namespace cannot
 * see another session's process.
 */

export const TURN_FILE = "turn.lock";
/** Set to `held` for the test command, so a `klyro prove` that the tests start never waits for the one that runs them. */
export const TURN_ENV = "KLYRO_PROVE_TURN";
export const TURN_HELD = "held";
export const POLL_MS = 1_000;
export const HEARTBEAT_MS = 10_000;
/** A lock whose token and modification time stay the same this long has no live holder. */
export const STALE_MS = 60_000;
export const TURN_WAIT_MS = 60 * 60_000;
export const LOAD_WAIT_MS = 10 * 60_000;
/** The 1-minute load average a run starts at or below, per CPU core. */
export const LOAD_PER_CORE = 1.2;
const LOCK_MAX_BYTES = 1024;

/** Calls `fn` every `ms` without keeping the process alive, and returns a cancel; tests pass their own instead, and await what `fn` does. */
export type Every = (ms: number, fn: () => Promise<void>) => () => void;

const realEvery: Every = (ms, fn) => {
  const timer = setInterval(() => void fn(), ms);
  timer.unref();
  return () => clearInterval(timer);
};

export interface ProveQueue {
  /** The folder that holds the lock file; made when missing. */
  readonly folder: string;
  /** The 1-minute load average. */
  readonly load: () => number | undefined;
  /** The number of CPU cores. */
  readonly cores: () => number;
  readonly clock: Clock;
  readonly every: Every;
}

/** The machine's own queue: `<temp folder>/klyro-prove-<uid>`, which a worker's sandbox can write. */
export function realProveQueue(): ProveQueue {
  return {
    folder: join(tmpdir(), `klyro-prove-${process.getuid?.() ?? "user"}`),
    load: () => loadavg()[0],
    cores: () => availableParallelism(),
    clock: systemClock,
    every: realEvery,
  };
}

/** What a wait needs of `prove`: where its lines go, and whether a signal came. */
export interface WaitIo {
  readonly say: (line: string) => void;
  readonly interrupted: () => boolean;
}

/** The machine's turn, held until `release`, which never throws. */
export interface Turn {
  release(): Promise<void>;
}

// -------------------------------------------------------------------- turn

/** Why the queue's folder cannot be used, or undefined. It is made when missing, and any other folder is left as it is. */
async function folderProblem(folder: string): Promise<string | undefined> {
  await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(folder);
  if (!info.isDirectory()) return `${folder} is not a folder`;
  if (info.uid !== process.getuid?.()) return `${folder} does not belong to you`;
  if ((info.mode & 0o077) !== 0) return `${folder} is open to other users`;
  return undefined;
}

type LockState = { readonly kind: "none" } | { readonly kind: "unusable" } | { readonly kind: "lock"; readonly token: string; readonly mtimeMs: number };

/** Reads the lock file without following a link or waiting on a FIFO. Its text is only ever compared. */
async function readLock(file: string): Promise<LockState> {
  let handle: FileHandle;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > LOCK_MAX_BYTES) return { kind: "unusable" };
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
    throw error;
  }
  try {
    // The path may name another file since the lstat: the open file decides.
    const info = await handle.stat();
    if (!info.isFile() || info.size > LOCK_MAX_BYTES) return { kind: "unusable" };
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(LOCK_MAX_BYTES), 0, LOCK_MAX_BYTES, 0);
    return { kind: "lock", token: buffer.toString("latin1", 0, bytesRead), mtimeMs: info.mtimeMs };
  } finally {
    await handle.close();
  }
}

/** Makes the lock file with a new token, or gives undefined when something is already at its path. */
async function createLock(file: string, queue: ProveQueue): Promise<Turn | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw error;
  }
  const token = randomUUID();
  try {
    await handle.writeFile(token);
  } catch (error) {
    // Made a moment ago, so no waiter has taken it over yet.
    await unlink(file).catch(() => undefined);
    await handle.close().catch(() => undefined);
    throw error;
  }
  return holdLock(file, handle, token, queue);
}

/** Keeps the lock's modification time moving, through its open handle only, until it is released or lost. */
function holdLock(file: string, handle: FileHandle, token: string, queue: ProveQueue): Turn {
  let stopped = false;
  let beating: Promise<void> | undefined;
  const beat = async () => {
    try {
      const lock = await readLock(file);
      if (lock.kind !== "lock" || lock.token !== token) {
        // Taken over or removed: the turn is no longer this proof's.
        stop();
        return;
      }
      const now = new Date(queue.clock.now());
      await handle.utimes(now, now);
    } catch {
      // The next beat tries again; a waiter takes over only after several missed ones.
    }
  };
  const cancel = queue.every(HEARTBEAT_MS, () => {
    if (!stopped) {
      beating ??= beat().finally(() => {
        beating = undefined;
      });
    }
    return beating ?? Promise.resolve();
  });
  const stop = () => {
    stopped = true;
    cancel();
  };
  return {
    release: async () => {
      stop();
      await beating;
      try {
        const lock = await readLock(file);
        if (lock.kind === "lock" && lock.token === token) await unlink(file);
      } catch {
        // Left behind, its modification time stands still, so the next proof takes it over.
      }
      await handle.close().catch(() => undefined);
    },
  };
}

/**
 * Removes a lock seen unchanged for STALE_MS, unless it changed since. It is
 * moved aside first and checked there: another waiter may have removed the
 * stale lock and made its own at this path a moment ago, and that one is put
 * back, unless a third has the path by then.
 */
export async function removeStale(file: string, seen: { readonly token: string; readonly mtimeMs: number }): Promise<void> {
  const aside = `${file}.${randomUUID()}`;
  try {
    await rename(file, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const moved = await readLock(aside);
    if (moved.kind !== "lock" || moved.token !== seen.token || moved.mtimeMs !== seen.mtimeMs) {
      await link(aside, file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
  } finally {
    // Also when the check or the link failed: nothing else ever removes it.
    await unlink(aside).catch(() => undefined);
  }
}

/**
 * Waits for the machine's turn and takes it. Undefined when the proof goes on
 * without it: it cannot be taken, it did not come free in time (each said in
 * one line), or a signal came.
 */
export async function takeTurn(queue: ProveQueue, io: WaitIo): Promise<Turn | undefined> {
  const { clock } = queue;
  const file = join(queue.folder, TURN_FILE);
  const goOn = (why: string) => {
    io.say(`Running without waiting for other proofs: ${safeText(why)}.`);
    return undefined;
  };
  const deadline = clock.now() + TURN_WAIT_MS;
  let seen: { token: string; mtimeMs: number; since: number } | undefined;
  let told = false;
  try {
    while (!io.interrupted()) {
      const problem = await folderProblem(queue.folder);
      if (problem !== undefined) return goOn(problem);
      const turn = await createLock(file, queue);
      if (turn !== undefined) return turn;
      const lock = await readLock(file);
      if (lock.kind === "unusable") return goOn(`${file} is not a lock file klyro prove made`);
      if (lock.kind === "lock") {
        if (seen === undefined || seen.token !== lock.token || seen.mtimeMs !== lock.mtimeMs) {
          seen = { token: lock.token, mtimeMs: lock.mtimeMs, since: clock.now() };
        } else if (clock.now() - seen.since >= STALE_MS) {
          await removeStale(file, seen);
          seen = undefined;
          continue;
        }
      }
      if (clock.now() >= deadline) {
        io.say(`Another klyro prove still runs on this machine after ${TURN_WAIT_MS / 60_000} minutes; going on beside it.`);
        return undefined;
      }
      if (!told) {
        io.say(`Waiting for another klyro prove on this machine to end, up to ${TURN_WAIT_MS / 60_000} minutes.`);
        told = true;
      }
      await clock.sleep(POLL_MS);
    }
    return undefined;
  } catch (error) {
    return goOn((error as Error).message);
  }
}

// -------------------------------------------------------------------- load

/** A reading that can be used: a finite number above 0. */
function reading(read: () => number | undefined): number | undefined {
  try {
    const value = read();
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Waits while the 1-minute load average is above the limit, up to LOAD_WAIT_MS or a signal. */
export async function waitForLoad(queue: ProveQueue, io: WaitIo): Promise<void> {
  const { clock } = queue;
  const cores = reading(queue.cores);
  if (cores === undefined) return;
  const limit = LOAD_PER_CORE * cores;
  const deadline = clock.now() + LOAD_WAIT_MS;
  let told = false;
  while (!io.interrupted()) {
    const load = reading(queue.load);
    if (load === undefined || load <= limit) return;
    if (clock.now() >= deadline) {
      io.say(`The load average is still ${load.toFixed(2)} after ${LOAD_WAIT_MS / 60_000} minutes; going on.`);
      return;
    }
    if (!told) {
      io.say(`The machine is busy: the load average is ${load.toFixed(2)}, above ${limit.toFixed(2)} (${LOAD_PER_CORE} for each of ${cores} cores). Waiting up to ${LOAD_WAIT_MS / 60_000} minutes for it to fall.`);
      told = true;
    }
    await clock.sleep(POLL_MS);
  }
}
