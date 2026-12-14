import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Refusal } from "../refusal.js";
import { safeText } from "../text.js";

/**
 * The one list of paths no session may read: the credentials under the home
 * folder and Klyro's own secrets. `buildSessionSettings` turns it into the
 * sessions' `Read(...)` deny rules, and `klyro check report`, which runs
 * outside a worker's sandbox as the owner, refuses a `--file` under it, so a
 * worker cannot make Klyro read for it what its own sandbox keeps from it.
 * Edit-only protections (files a worker may read but not change) are not in
 * it.
 */

/** Credential locations under the home directory, kept from every session's file tools and from sandboxed commands. */
export const CREDENTIAL_PATHS: readonly string[] = [
  "~/.ssh",
  "~/.aws",
  "~/.gnupg",
  "~/.config/gh",
  "~/.config/gcloud",
  "~/.azure",
  "~/.kube",
  "~/.docker/config.json",
  "~/.netrc",
  "~/.git-credentials",
  "~/.config/git/credentials",
  "~/.pypirc",
  "~/.vault-token",
  "~/.terraform.d/credentials.tfrc.json",
  "~/.claude/.credentials.json",
];

/** One of Klyro's read-protected secrets: an absolute path, and whether everything under it is protected too. */
export interface KlyroSecret {
  readonly path: string;
  readonly folder: boolean;
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}

/** An absolute path without a trailing slash; the root stays `/`. */
function trimEnd(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/**
 * Klyro's secrets in the state and config folders, each folder by the name it
 * was given and, behind a symlink, by its real one (`realPaths`): the sandbox
 * matches real paths. The order is the order of the deny rules.
 */
export function klyroSecretPaths(stateDir: string, configDir: string, realPaths?: Readonly<Record<string, string>>): KlyroSecret[] {
  const both = (dir: string) => unique([dir, realPaths?.[dir] ?? dir].map(trimEnd));
  const states = both(stateDir);
  const file = (path: string): KlyroSecret => ({ path, folder: false });
  const folder = (path: string): KlyroSecret => ({ path, folder: true });
  return [
    ...states.flatMap((d) => [
      folder(join(d, "decisions")),
      file(join(d, "passkey.json")),
      file(join(d, "remote-keys.json")),
      file(join(d, "remote-enroll.json")),
      file(join(d, "remote-serve.json")),
      file(join(d, "clerk.json")),
    ]),
    // How each session started (launch.json), the registry and the restore list: a session that edits them could widen its next start.
    ...states.flatMap((d) => [folder(join(d, "sessions")), file(join(d, "sessions.json")), file(join(d, "restore.json"))]),
    ...both(configDir).map(folder),
  ];
}

export interface ProtectedPathsInput {
  readonly stateDir: string;
  readonly configDir: string;
  /** The home folder the deny rules' `~/` means. */
  readonly home: string;
  /** `stateDir` and `configDir` mapped to their real paths, where a symlink makes them differ. */
  readonly realPaths?: Readonly<Record<string, string>>;
  /** Resolves a path's symlinks; `node:fs/promises` by default. A path that does not resolve is left out. */
  readonly realpath?: (path: string) => Promise<string>;
}

/**
 * Every path the sessions' `Read(...)` deny rules protect, as absolute paths,
 * each a file or a folder: the credential paths under the given home and
 * under its real path, each credential path's own real path where it
 * resolves elsewhere (`~/.ssh` as a symlink into a dotfiles folder), and
 * Klyro's secrets in both forms.
 */
export async function protectedReadPaths(input: ProtectedPathsInput): Promise<string[]> {
  const resolveReal = input.realpath ?? ((path: string) => realpath(path));
  const real = async (path: string): Promise<string | undefined> => {
    try {
      return await resolveReal(path);
    } catch {
      return undefined;
    }
  };
  const home = trimEnd(input.home);
  const homes = unique([home, trimEnd((await real(home)) ?? home)]);
  const credentials: string[] = [];
  for (const h of homes) {
    for (const p of CREDENTIAL_PATHS) {
      const path = join(h, p.slice(2));
      credentials.push(path);
      const resolved = await real(path);
      if (resolved !== undefined) credentials.push(trimEnd(resolved));
    }
  }
  return unique([...credentials, ...klyroSecretPaths(input.stateDir, input.configDir, input.realPaths).map((s) => s.path)]);
}

/**
 * Whether a real path is one of `list` or inside one. Both sides are real
 * paths. On macOS the comparison ignores letter case: the default APFS
 * volume does.
 */
export function isProtectedPath(realPath: string, list: readonly string[], platform: NodeJS.Platform = process.platform): boolean {
  const fold = (path: string) => (platform === "darwin" ? path.toLowerCase() : path);
  const path = fold(trimEnd(realPath));
  return list.some((entry) => {
    const e = fold(trimEnd(entry));
    return path === e || path.startsWith(e === "/" ? "/" : `${e}/`);
  });
}

/** The most bytes `klyro check report` reads from a file. */
export const MAX_CHECK_FILE_BYTES = 1024 * 1024;

/** What `readCheckFile` needs from an open file: its own stat, reads and close. */
export interface CheckFileHandle {
  stat(): Promise<{ isFile(): boolean; nlink: number; size: number; dev: number; ino: number }>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

/** The file reads `readCheckFile` makes; `node:fs/promises` by default, a fake in tests. */
export interface CheckFileSystem {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<{ isFile(): boolean }>;
  open(path: string, flags: number): Promise<CheckFileHandle>;
  stat(path: string): Promise<{ dev: number; ino: number }>;
}

export const nodeCheckFileSystem: CheckFileSystem = {
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
  open: (path, flags) => open(path, flags),
  stat: (path) => stat(path),
};

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "error";
}

/**
 * Reads a file `klyro check report` was given, from outside the worker's
 * sandbox, once. A path whose real path is protected is refused before any
 * byte is read; so is anything but a regular file (a FIFO never blocks: it is
 * refused before the open, and the open does not wait), a file with other
 * hard links, and a file over MAX_CHECK_FILE_BYTES. The file is opened by its
 * checked real path without following a symlink, and must still be the same
 * file under the same real path after the open. Every refusal quotes the path
 * as given, never the file's content.
 */
export async function readCheckFile(path: string, list: readonly string[], fs: CheckFileSystem = nodeCheckFileSystem, platform: NodeJS.Platform = process.platform): Promise<string> {
  const named = safeText(path);
  const guarded = () => new Refusal(`${named} is a protected Klyro or credential path; klyro check reads only the worker's own files`);
  const changed = () => new Refusal(`${named} changed while Klyro read it`);
  const notRegular = () => new Refusal(`${named} is not a regular file`);
  const tooBig = () => new Refusal(`${named} is over 1 MiB; klyro check reads only small result files`);
  let real: string;
  try {
    real = await fs.realpath(path);
  } catch (error) {
    if (isProtectedPath(resolve(path), list, platform)) throw guarded();
    const code = codeOf(error);
    if (code === "ENOENT") throw new Refusal(`${named} does not exist`);
    throw new Refusal(`${named} could not be opened (${code})`);
  }
  if (isProtectedPath(real, list, platform)) throw guarded();
  try {
    if (!(await fs.lstat(real)).isFile()) throw notRegular();
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw changed();
  }
  let handle: CheckFileHandle;
  try {
    handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = codeOf(error);
    if (code === "ELOOP" || code === "ENOENT") throw changed();
    throw new Refusal(`${named} could not be opened (${code})`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw notRegular();
    if (info.nlink > 1) throw new Refusal(`${named} has other hard links; klyro check reads only a file with one name`);
    if (info.size > MAX_CHECK_FILE_BYTES) throw tooBig();
    let again: string;
    try {
      again = await fs.realpath(path);
    } catch {
      throw changed();
    }
    if (again !== real) throw changed();
    let now: { dev: number; ino: number };
    try {
      now = await fs.stat(again);
    } catch {
      throw changed();
    }
    if (now.dev !== info.dev || now.ino !== info.ino) throw changed();
    // Read one byte past the limit, so a file that grew after the check is refused, not cut.
    const buffer = new Uint8Array(MAX_CHECK_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_CHECK_FILE_BYTES) throw tooBig();
    return Buffer.from(buffer.subarray(0, length)).toString("utf8");
  } finally {
    await handle.close();
  }
}
