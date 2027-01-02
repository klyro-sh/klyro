import { constants } from "node:fs";
import { access, readlink, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { isInside } from "./paths-inside.js";
import { isProtectedPath } from "./sessions/protected-paths.js";
import { DEFAULT_WRITABLE } from "./sessions/sandbox.js";

/**
 * Which file a runtime's command name starts, when a worker's call starts it
 * outside the worker's sandbox (`klyro helper`, SPEC "Helper agents on another
 * runtime"). A program in a folder a session can write is never started: the
 * session could have planted it.
 */

/** The temp folders a sandboxed command can write. */
export const DEFAULT_TEMP_ROOTS: readonly string[] = ["/tmp", "/var/tmp", "/var/folders", tmpdir()];

/**
 * Where Klyro looks for the programs that get a stored secret, in this order:
 * those of a broker command, and the secret store's own (SPEC "Broker
 * commands" and "The secret store"). A session can start the process that
 * looks, so the order is never that of the caller's `PATH`.
 */
export const PROGRAM_FOLDERS: readonly string[] = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/opt/homebrew/bin", "/usr/local/bin"];

export interface WritableRootsInput {
  /** The session's folder, from its record. */
  readonly cwd: string;
  /** Klyro's state folder: the clones, whose shared `.git` a worker writes, and every worktree. */
  readonly stateDir: string;
  /** The account's real home, for a leading `~/`. */
  readonly home: string;
  readonly tempRoots: readonly string[];
  /** `sessions.sandbox.writable`. */
  readonly writable: readonly string[];
}

/** The folders a worker's sandboxed command can write, each as named and, where it exists, by its real path. */
export async function sessionWritableRoots({ cwd, stateDir, home, tempRoots, writable }: WritableRootsInput): Promise<string[]> {
  const named = [cwd, stateDir, ...tempRoots, ...DEFAULT_WRITABLE, ...writable].map((folder) =>
    resolve(cwd, folder === "~" || folder.startsWith("~/") ? join(home, folder.slice(1)) : folder),
  );
  const real = await Promise.all(named.map((folder) => realpath(folder).catch(() => folder)));
  return [...new Set([...named, ...real])];
}

/** `PATH` without the entries that are empty, relative, not a folder, or in a root by their own path, their real one or a link on the way. */
export async function safePath(path: string | undefined, roots: readonly string[], platform: NodeJS.Platform = process.platform): Promise<string> {
  const kept: string[] = [];
  for (const entry of (path ?? "").split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const isFolder = await stat(entry).then((s) => s.isDirectory(), () => false);
    if (isFolder && (await placeInRoots(entry, roots, platform)) === undefined) kept.push(entry);
  }
  return kept.join(delimiter);
}

/**
 * The file to start for a runtime's `command`, or why none may be: the first
 * executable of that name on `path`, which `safePath` has filtered, or the
 * absolute path itself; a relative path is refused as one. It is given as found, not by its real path, since some
 * CLIs read their own name. `id` is the runtime's, for the refusal.
 */
export async function safeCommand(command: string, path: string, roots: readonly string[], id: string, platform: NodeJS.Platform = process.platform): Promise<{ readonly file: string } | { readonly reason: string }> {
  if (!isAbsolute(command) && command.includes("/")) return { reason: `${command} is a relative path; set runtimes.${id}.command to an absolute path` };
  const notFound = { reason: `${command} is not on PATH outside the folders a session can write; set runtimes.${id}.command to its full path` };
  let file: string | undefined;
  if (isAbsolute(command)) {
    file = command;
  } else {
    for (const entry of path.split(delimiter).filter(isAbsolute)) {
      const candidate = join(entry, command);
      if (!(await isExecutable(candidate))) continue;
      file = candidate;
      break;
    }
  }
  if (file === undefined) return notFound;
  // Before the look at the file itself, so a planted path is named as one whatever is there now.
  const planted = await placeInRoots(file, roots, platform);
  if (planted !== undefined && isAbsolute(command) && planted === resolve(command)) {
    return { reason: `${command} is in a folder a session can write; set runtimes.${id}.command to a path outside them` };
  }
  if (planted !== undefined) return { reason: `${command} is ${planted}, which a session can write` };
  if (!(await isExecutable(file))) return { reason: `${command} is not an executable file; set runtimes.${id}.command to the full path of one` };
  return { file };
}

/**
 * The path as named, its real one, or a place a link on the way leads through,
 * that is inside a root; undefined when none is. Of the places on the way it
 * names the last, which is the link itself and not a folder above it. Folders
 * compare by the rule of `isProtectedPath`; `isInside` keeps what it alone
 * takes as inside, such as a path in a root that the rule shortens.
 */
export async function placeInRoots(path: string, roots: readonly string[], platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const places = [resolve(path), await realpath(path).catch(() => resolve(path)), ...(await placesPassed(path)).reverse()];
  return places.find((place) => isProtectedPath(place, roots, platform) || roots.some((root) => isInside(root, place)));
}

/** The most links followed in one path, as Linux does; a longer chain does not start anyway. */
const MAX_LINKS = 40;

/**
 * Every place the system passes through to reach an absolute path, link by
 * link: a link that leads through a folder a session can write could be
 * pointed elsewhere there, even when both of its ends are safe.
 */
async function placesPassed(path: string): Promise<string[]> {
  const passed: string[] = [];
  const names = (text: string) => text.split("/").filter((name) => name !== "" && name !== ".");
  let rest = names(path);
  let at = "/";
  let links = 0;
  while (rest.length > 0 && links <= MAX_LINKS) {
    const [name = "", ...after] = rest;
    rest = after;
    if (name === "..") {
      at = dirname(at);
      continue;
    }
    const next = join(at, name);
    passed.push(next);
    const target = await readlink(next).catch(() => undefined);
    if (target === undefined) {
      at = next;
      continue;
    }
    links += 1;
    if (isAbsolute(target)) at = "/";
    rest = [...names(target), ...rest];
  }
  return passed;
}

async function isExecutable(path: string): Promise<boolean> {
  if (!(await stat(path).then((s) => s.isFile(), () => false))) return false;
  return access(path, constants.X_OK).then(() => true, () => false);
}
