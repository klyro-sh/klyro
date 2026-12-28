import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemErrorMessage } from "node:util";
import { type Clock, systemClock } from "../clock.js";
import { safeText } from "../text.js";

/**
 * How `klyro prove` keeps out of the way of other work on the machine (SPEC
 * "Quality gate", Proof): one proof at a time takes the machine's turn, a lock
 * file in the temp folder every worker's sandbox shares, and each run waits a
 * while for the load to fall. Proofs that wait for the turn stand in a line, one
 * `wait-` file each beside the lock, and go in the order they came. Both waits
 * are an aid, not a gate: when the turn cannot be taken or the load cannot be
 * read, the proof runs anyway.
 *
 * A live holder or waiter is known by its heartbeat, its file's modification
 * time, and never by its process id: a sandbox with its own process namespace
 * cannot see another session's process.
 */

export const TURN_FILE = "turn.lock";
/** Set to `held` for the test command, so a `klyro prove` that the tests start never waits for the one that runs them. */
export const TURN_ENV = "KLYRO_PROVE_TURN";
export const TURN_HELD = "held";
export const POLL_MS = 1_000;
export const HEARTBEAT_MS = 10_000;
/** A lock or a waiter's file whose token and modification time stay the same this long has no live owner. */
export const STALE_MS = 60_000;
/** One holder that keeps the lock this long is passed; counted from when a waiter first saw its token. */
export const TURN_WAIT_MS = 60 * 60_000;
/** More than this between two polls, or within one, means the machine slept: other proofs had no chance to beat. */
const GAP_MS = STALE_MS / 2;
/** The least time between two lines that say how many proofs are ahead. */
const SAY_MS = 5 * 60_000;
/** A waiter's file, `wait-<milliseconds it came at>-<uuid>`: the order of the names is the order of the line. */
const WAIT_NAME = /^wait-\d{13}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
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
  /** The folder that holds the lock file and the waiters' files; made when missing. */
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

/** Reads the lock file, or a waiter's file, without following a link or waiting on a FIFO. Its text is only ever compared. */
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

/** Makes a file that holds `token`, or gives undefined when something is already at its path. */
async function makeFile(file: string, token: string): Promise<FileHandle | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw error;
  }
  try {
    await handle.writeFile(token);
  } catch (error) {
    // Made a moment ago, so no other proof has taken it over yet.
    await unlink(file).catch(() => undefined);
    await handle.close().catch(() => undefined);
    throw error;
  }
  return handle;
}

/** Runs `beat` every HEARTBEAT_MS until it gives false or the returned stop is called, which waits for a running one. */
function heartbeat(queue: ProveQueue, beat: () => Promise<boolean>): () => Promise<void> {
  let stopped = false;
  let beating: Promise<void> | undefined;
  const once = async () => {
    // After an error the next beat tries again; a file counts as dead only after several missed ones.
    if (!(await beat().catch(() => true))) stop();
  };
  const cancel = queue.every(HEARTBEAT_MS, () => {
    if (!stopped) {
      beating ??= once().finally(() => {
        beating = undefined;
      });
    }
    return beating ?? Promise.resolve();
  });
  const stop = () => {
    stopped = true;
    cancel();
  };
  return async () => {
    stop();
    await beating;
  };
}

/** Moves the file's modification time, through its open handle only. */
async function touch(handle: FileHandle, queue: ProveQueue): Promise<void> {
  const now = new Date(queue.clock.now());
  await handle.utimes(now, now);
}

/** Makes the lock file and keeps it alive until it is released or lost; undefined when something is already at its path. */
async function createLock(file: string, queue: ProveQueue): Promise<Turn | undefined> {
  const token = randomUUID();
  const handle = await makeFile(file, token);
  if (handle === undefined) return undefined;
  let missing = false;
  const stop = heartbeat(queue, async () => {
    const lock = await readLock(file);
    if (lock.kind === "none") {
      // A waiter may have moved it aside for a moment, to check it: only the second miss in a row means it is gone.
      if (missing) return false;
      missing = true;
    } else {
      // Taken over: the turn is no longer this proof's.
      if (lock.kind !== "lock" || lock.token !== token) return false;
      missing = false;
    }
    await touch(handle, queue);
    return true;
  });
  return {
    release: async () => {
      await stop();
      try {
        const lock = await readLock(file);
        // Checked again once moved aside: a waiter may take over a live lock between the two.
        if (lock.kind === "lock" && lock.token === token) await removeStale(file, { token });
      } catch {
        // Left behind, its modification time stands still, so the next proof takes it over.
      }
      await handle.close().catch(() => undefined);
    },
  };
}

/**
 * Removes a file that holds the token seen in it, and gives whether it did. With
 * a modification time, that must be unchanged too: its owner is taken for dead.
 * It is moved aside first and checked there: another waiter may have removed the
 * stale lock and made its own at this path a moment ago, and that one is put
 * back, unless a third has the path by then.
 */
export async function removeStale(file: string, seen: { readonly token: string; readonly mtimeMs?: number }): Promise<boolean> {
  const aside = `${file}.${randomUUID()}`;
  try {
    await rename(file, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    const moved = await readLock(aside);
    if (moved.kind === "lock" && moved.token === seen.token && (seen.mtimeMs === undefined || moved.mtimeMs === seen.mtimeMs)) return true;
    await link(aside, file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    return false;
  } finally {
    // Also when the check or the link failed: nothing else ever removes it.
    await unlink(aside).catch(() => undefined);
  }
}

// -------------------------------------------------------------------- line

/** This proof's place in the line: a file of its own, kept alive until `leave`, which never throws. */
interface Place {
  readonly name: string;
  /** Makes the file again when it is gone. */
  keep(): Promise<void>;
  leave(): Promise<void>;
}

/** What went wrong with a file, without its path, which the message of a system error holds. */
function withoutPath(error: unknown): string {
  const { code, errno, message } = error as NodeJS.ErrnoException;
  if (code === undefined) return message;
  return errno === undefined ? code : `${code}: ${getSystemErrorMessage(errno)}`;
}

async function joinLine(queue: ProveQueue, came: number): Promise<Place> {
  const name = `wait-${String(came).padStart(13, "0")}-${randomUUID()}`;
  const file = join(queue.folder, name);
  const token = randomUUID();
  /** Any problem with the file, told without its name. */
  const failed = (error: unknown) => new Error(`its own file in ${queue.folder} cannot be used: ${withoutPath(error)}`);
  const make = () =>
    makeFile(file, token).catch((error: unknown) => {
      throw failed(error);
    });
  const made = await make();
  if (made === undefined) throw failed(new Error("another file has its name"));
  let handle = made;
  const stop = heartbeat(queue, async () => {
    await touch(handle, queue);
    return true;
  });
  return {
    name,
    keep: async () => {
      const mine = await readLock(file).catch((error: unknown) => {
        throw failed(error);
      });
      if (mine.kind === "lock" && mine.token === token) return;
      if (mine.kind !== "none") throw failed(new Error("another file has its name"));
      const again = await make();
      // Another waiter had moved it aside and has just put it back: the next poll looks again.
      if (again === undefined) return;
      const old = handle;
      handle = again;
      await old.close().catch(() => undefined);
    },
    leave: async () => {
      await stop();
      try {
        const mine = await readLock(file);
        if (mine.kind === "lock" && mine.token === token) await unlink(file);
      } catch {
        // Left behind, it stands still, and the other waiters pass it over.
      }
      await handle.close().catch(() => undefined);
    },
  };
}

/** A file as a waiter saw it, and the time of the first poll that saw it so. */
interface Sighting {
  readonly token: string;
  readonly mtimeMs: number;
  readonly since: number;
}

/** What a waiter saw of the other waiters' files, by name. */
type Files = ReadonlyMap<string, Sighting>;

/** What a waiter counts about the lock from one poll to the next. */
export interface LockCounts {
  readonly lock?: Sighting;
  /** The token in the lock and when it was first seen there, whatever the lock's modification time does. */
  readonly held?: { readonly token: string; readonly since: number };
  /** Since when every poll found no lock. */
  readonly free?: number;
}

const sight = (before: Sighting | undefined, file: { readonly token: string; readonly mtimeMs: number }, now: number): Sighting =>
  before !== undefined && before.token === file.token && before.mtimeMs === file.mtimeMs ? before : { token: file.token, mtimeMs: file.mtimeMs, since: now };

/**
 * Counts the live waiters before `own` and removes the files of dead ones. A
 * file that cannot be read or removed is ignored for this poll. Undefined when
 * `late` says that the machine slept since the poll began: then nothing counts.
 */
async function readLine(folder: string, own: string, before: Files, now: number, late: () => boolean): Promise<{ ahead: number; files: Files } | undefined> {
  const files = new Map<string, Sighting>();
  let ahead = 0;
  for (const name of await readdir(folder)) {
    if (name === own || !WAIT_NAME.test(name)) continue;
    const path = join(folder, name);
    const file = await readLock(path).catch(() => undefined);
    if (file?.kind !== "lock") continue;
    const seen = sight(before.get(name), file, now);
    files.set(name, seen);
    if (now - seen.since >= STALE_MS) {
      if (late()) return undefined;
      // Not removed means that its owner touched it after all.
      if (await removeStale(path, seen).catch(() => true)) continue;
    }
    if (name < own) ahead += 1;
  }
  return { ahead, files };
}

/**
 * What a waiter with `ahead` live files before its own does about the lock it
 * found: `make` one, `remove` a dead one, `pass` a holder that kept the turn too
 * long, or `wait`. A file in front that beats and never takes the turn costs
 * those behind it STALE_MS each, and does not hold them up for ever.
 */
export function judgeLock(before: LockCounts, lock: Exclude<LockState, { kind: "unusable" }>, ahead: number, now: number): { act: "make" | "remove" | "pass" | "wait"; counts: LockCounts } {
  const grace = ahead * STALE_MS;
  if (lock.kind === "none") {
    const free = before.free ?? now;
    return { act: now - free >= grace ? "make" : "wait", counts: { free } };
  }
  const seen = sight(before.lock, lock, now);
  const held = before.held?.token === lock.token ? before.held : { token: lock.token, since: now };
  const counts = { lock: seen, held };
  if (now - seen.since >= STALE_MS) return { act: "remove", counts };
  return { act: now - held.since >= TURN_WAIT_MS + grace ? "pass" : "wait", counts };
}

/** What a waiter says about its wait, at most one count of those ahead in SAY_MS. */
export interface Teller {
  waits(ahead: number, now: number): void;
  /** The clock may have gone back: the next line waits no longer than SAY_MS from now. */
  clockMoved(now: number): void;
  took(waitedMs: number, beside: boolean): void;
}

export function teller(say: (line: string) => void): Teller {
  let said: { readonly ahead: number; readonly at: number } | undefined;
  return {
    waits: (ahead, now) => {
      if (ahead === 0 || ahead === said?.ahead || (said !== undefined && now - said.at < SAY_MS)) return;
      say(`Waiting for another klyro prove on this machine to end: ${ahead} ahead.`);
      said = { ahead, at: now };
    },
    clockMoved: (now) => {
      if (said !== undefined) said = { ahead: said.ahead, at: Math.min(said.at, now) };
    },
    took: (waitedMs, beside) => {
      const minutes = Math.floor(waitedMs / 60_000);
      if (beside) say(`Another klyro prove has held the turn for ${TURN_WAIT_MS / 60_000} minutes; going on beside it.`);
      else if (said !== undefined && minutes >= 1) say(`Its turn came after ${minutes} minute${minutes === 1 ? "" : "s"}.`);
    },
  };
}

/**
 * Waits in the line for the machine's turn and takes it. A holder that keeps it
 * for TURN_WAIT_MS is passed: the lock is taken over, and this proof runs beside
 * it. Undefined when the proof goes on without the turn: it cannot be taken
 * (said in one line), or a signal came.
 */
export async function takeTurn(queue: ProveQueue, io: WaitIo): Promise<Turn | undefined> {
  const { clock } = queue;
  const file = join(queue.folder, TURN_FILE);
  const goOn = (why: string) => {
    io.say(`Running without waiting for other proofs: ${safeText(why)}.`);
    return undefined;
  };
  const came = clock.now();
  const tell = teller(io.say);
  let place: Place | undefined;
  let files: Files = new Map();
  let counts: LockCounts = {};
  let last = came;
  try {
    while (!io.interrupted()) {
      const start = clock.now();
      const late = () => {
        const now = clock.now();
        return now < start || now - start > GAP_MS;
      };
      if (start < last || start - last > GAP_MS) {
        files = new Map();
        counts = {};
        tell.clockMoved(start);
      }
      last = start;
      const problem = await folderProblem(queue.folder);
      if (problem !== undefined) return goOn(problem);
      if (place === undefined) place = await joinLine(queue, came);
      else await place.keep();

      const line = await readLine(queue.folder, place.name, files, start, late);
      if (line === undefined) {
        await clock.sleep(POLL_MS);
        continue;
      }
      files = line.files;
      const lock = await readLock(file);
      if (lock.kind === "unusable") return goOn(`${file} is not a lock file klyro prove made`);
      const judged = judgeLock(counts, lock, line.ahead, start);
      counts = judged.counts;

      let turn: Turn | undefined;
      let beside = false;
      if (judged.act === "make") {
        turn = await createLock(file, queue);
        // Without a turn another proof made it first, so there was a lock.
        counts = {};
      } else if (lock.kind === "lock" && judged.act !== "wait") {
        if (late()) {
          await clock.sleep(POLL_MS);
          continue;
        }
        if (judged.act === "remove") {
          await removeStale(file, lock);
          continue;
        }
        // Its holder lives, so its modification time may have moved since the read: only the token counts.
        beside = await removeStale(file, { token: lock.token });
        turn = await createLock(file, queue);
      }
      if (turn !== undefined) {
        tell.took(start - came, beside);
        return turn;
      }
      tell.waits(line.ahead + (lock.kind === "lock" ? 1 : 0), start);
      await clock.sleep(POLL_MS);
    }
    return undefined;
  } catch (error) {
    return goOn((error as Error).message);
  } finally {
    await place?.leave();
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

/** A 1-minute load average above the limit, and the number of CPU cores it was read on. */
export interface HighLoad {
  readonly load: number;
  readonly cores: number;
}

/**
 * What a wait for the load ended with: `calm` at or below the limit, `busy` when it gave up above it, `unknown`
 * with no load or cores to read. `high` is the last load it read above the limit.
 */
export type LoadWait = { readonly ended: "busy"; readonly high: HighLoad } | { readonly ended: "calm" | "unknown"; readonly high?: HighLoad };

/** The 1-minute load average when it is above the limit now; undefined when it is not or cannot be read. */
export function highLoad(queue: ProveQueue): HighLoad | undefined {
  const cores = reading(queue.cores);
  const load = reading(queue.load);
  return cores !== undefined && load !== undefined && load > LOAD_PER_CORE * cores ? { load, cores } : undefined;
}

/** Waits while the 1-minute load average is above the limit, up to LOAD_WAIT_MS or a signal, after which what it gives means nothing. */
export async function waitForLoad(queue: ProveQueue, io: WaitIo): Promise<LoadWait> {
  const { clock } = queue;
  const cores = reading(queue.cores);
  if (cores === undefined) return { ended: "unknown" };
  const limit = LOAD_PER_CORE * cores;
  const deadline = clock.now() + LOAD_WAIT_MS;
  let high: HighLoad | undefined;
  const ended = (how: "calm" | "unknown"): LoadWait => ({ ended: how, ...(high !== undefined ? { high } : {}) });
  while (!io.interrupted()) {
    const load = reading(queue.load);
    if (load === undefined) return ended("unknown");
    if (load <= limit) return ended("calm");
    const first = high === undefined;
    high = { load, cores };
    if (clock.now() >= deadline) {
      io.say(`The load average is still ${load.toFixed(2)} after ${LOAD_WAIT_MS / 60_000} minutes; going on.`);
      return { ended: "busy", high };
    }
    if (first) {
      io.say(`The machine is busy: the load average is ${load.toFixed(2)}, above ${limit.toFixed(2)} (${LOAD_PER_CORE} for each of ${cores} cores). Waiting up to ${LOAD_WAIT_MS / 60_000} minutes for it to fall.`);
    }
    await clock.sleep(POLL_MS);
  }
  return ended("unknown");
}
