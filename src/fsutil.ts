import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Owner-only permissions for Klyro's own directories and files. */
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/**
 * Creates `dir` if needed and makes it owner-only. `mkdir` applies the mode
 * only to directories it creates, so an existing one is tightened too.
 * Use it only for Klyro's own directories.
 */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  await chmod(dir, PRIVATE_DIR_MODE);
}

/** What `writeFileAtomic` calls the temporary file of a file with this name. */
export const temporaryName = (name: string) => `.${name}.${randomBytes(6).toString("hex")}.tmp`;

/** The name of the file that a temporary file of `writeFileAtomic`, left when it was killed, was for; undefined for any other name. */
export function temporaryFor(name: string): string | undefined {
  return /^\.(.+)\.[0-9a-f]{12}\.tmp$/.exec(name)?.[1];
}

/**
 * Writes a file so that a reader never sees it half written: the content goes
 * to a temporary file in the same directory, is flushed to disk, and is then
 * renamed over the target. Missing parent directories are created owner-only;
 * an existing parent is left as it is.
 */
export async function writeFileAtomic(
  file: string,
  content: string,
  mode: number = PRIVATE_FILE_MODE,
): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const tmp = join(dir, temporaryName(basename(file)));
  try {
    const handle = await open(tmp, "w", mode);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/** Flushes a file, or the names in a folder, to the disk. */
export async function flushToDisk(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/**
 * Appends one line to an owner-only file. It never follows a symlink and never
 * blocks on a FIFO; anything but a regular file in the file's place is an
 * error, and nothing is written.
 */
export async function appendPrivateLine(file: string, line: string): Promise<void> {
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(file, flags, PRIVATE_FILE_MODE);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("it is not a regular file");
    await handle.writeFile(`${line}\n`);
  } finally {
    await handle.close();
  }
}

/** The whole lines in the last `maxBytes` of a regular file, never following a symlink. */
export async function readTail(file: string, maxBytes: number): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return "";
    const length = Math.min(info.size, maxBytes);
    const start = info.size - length;
    const buffer = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await handle.read(buffer, got, length - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const text = buffer.subarray(0, got).toString("utf8");
    // Unless the file's start was read, the first line may be cut.
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    await handle.close();
  }
}

/** What changes when a file or folder is written, renamed over or removed. */
export async function fileStamp(path: string): Promise<string> {
  const info = await stat(path).catch(() => undefined);
  return info === undefined ? "" : `${info.ino}:${info.size}:${info.mtimeMs}`;
}
