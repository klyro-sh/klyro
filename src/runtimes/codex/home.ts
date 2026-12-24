import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Clock, systemClock } from "../../clock.js";
import { isNotFound, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "../../fsutil.js";
import { withLock } from "../../lock.js";
import { codexHomeDir } from "../../paths.js";
import { Refusal } from "../../refusal.js";
import { safeText } from "../../text.js";

/**
 * The home folder of Klyro's own Codex sessions, `<state>/codex-home`, written
 * from Codex's source at tag `rust-v0.180.0`. Codex reads its settings,
 * sign-in, hooks, MCP servers and rules from one folder and runs what they
 * name outside a session's sandbox, so these sessions never use the owner's.
 * No session is started on Codex yet (klyro-sh/klyro#630).
 */

/** The whole `config.toml`. Written fresh each time, so a folder trust Codex noted in it ends with its session. */
export const CODEX_HOME_CONFIG = `# Klyro writes this file before each Codex session it starts. Changes here are lost.
cli_auth_credentials_store = "file"

[history]
persistence = "none"
`;

/** What Codex would load into every later session. Klyro puts none of it there. */
export const CODEX_HOME_REMOVED: readonly string[] = [
  "hooks.json",
  "rules",
  "AGENTS.md",
  "AGENTS.override.md",
  "agents",
  "plugins",
  "memories",
  "memories_v2",
  "memories_extensions",
  ".env",
  "environments.toml",
];

/** The skills Codex writes itself, the only entry of `skills` that stays. */
const SYSTEM_SKILLS = ".system";

/** The file calls `prepareCodexHome` makes. None opens a file but `write`. */
export interface CodexHomeFiles {
  /** Of the path itself, never of what a link points to. */
  readonly lstat: (path: string) => Promise<Pick<Stats, "uid" | "isDirectory" | "isFile" | "isSymbolicLink">>;
  readonly mkdir: (path: string, mode: number) => Promise<unknown>;
  readonly chmod: (path: string, mode: number) => Promise<void>;
  readonly readdir: (path: string) => Promise<string[]>;
  /** Removes a file, a link itself or a folder with what is in it, following no link. */
  readonly remove: (path: string) => Promise<void>;
  /** Replaces the file, or the link in its place, in one step. */
  readonly write: (path: string, content: string, mode: number) => Promise<void>;
}

export const NODE_CODEX_HOME_FILES: CodexHomeFiles = {
  lstat: (path) => lstat(path),
  mkdir: (path, mode) => mkdir(path, { mode }),
  chmod: (path, mode) => chmod(path, mode),
  readdir: (path) => readdir(path),
  remove: (path) => rm(path, { recursive: true, force: true }),
  write: writeFileAtomic,
};

/** Only tests set these. */
export interface CodexHomeOptions {
  readonly files?: CodexHomeFiles;
  /** The user the folder must belong to; undefined where the system has no user ids. */
  readonly uid?: number | undefined;
  readonly clock?: Clock;
}

/** How long a start waits for another one that prepares the folder. */
const LOCK = { waitMs: 30_000, retryMs: 50 } as const;

/**
 * Makes the folder ready for a session to start, and gives its path. Refuses,
 * with nothing in it changed, when the folder, its `config.toml` or its
 * `auth.json` is not what Klyro or Codex put there. `auth.json` is only ever
 * looked at from outside: never opened, moved or deleted.
 */
export async function prepareCodexHome(stateDir: string, options: CodexHomeOptions = {}): Promise<string> {
  const { files = NODE_CODEX_HOME_FILES, clock = systemClock } = options;
  const uid = "uid" in options ? options.uid : process.getuid?.();
  const home = codexHomeDir(stateDir);
  await withLock(`${home}.lock`, { clock, ...LOCK }, async () => {
    const exists = await checkHome(home, files, uid);
    if (!exists) await files.mkdir(home, PRIVATE_DIR_MODE);
    // Also after mkdir, whose mode the umask cuts.
    await files.chmod(home, PRIVATE_DIR_MODE);
    for (const name of CODEX_HOME_REMOVED) await files.remove(join(home, name));
    await clearSkills(join(home, "skills"), files);
    await files.write(join(home, "config.toml"), CODEX_HOME_CONFIG, PRIVATE_FILE_MODE);
  });
  return home;
}

/** What is at `path` itself, or undefined when nothing is. */
async function entryAt(path: string, files: CodexHomeFiles) {
  try {
    return await files.lstat(path);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** Whether the folder is there. Throws a Refusal when Klyro must not use it as it is; changes nothing. */
async function checkHome(home: string, files: CodexHomeFiles, uid: number | undefined): Promise<boolean> {
  const folder = await entryAt(home, files);
  if (folder === undefined) return false;
  const refuse = (path: string, problem: string, fix: string) => new Refusal(`${safeText(path)} ${problem}, so Klyro does not use it for its Codex sessions. ${fix}`);
  if (folder.isSymbolicLink()) throw refuse(home, "is a link", "Remove the link; Klyro makes the folder itself.");
  if (!folder.isDirectory()) throw refuse(home, "is not a folder", "Move it away; Klyro makes the folder itself.");
  if (uid !== undefined && folder.uid !== uid) throw refuse(home, "belongs to another user", "Move it away, or give it back to the user that runs Klyro.");
  const config = join(home, "config.toml");
  if ((await entryAt(config, files))?.isDirectory() === true) throw refuse(config, "is a folder", "Move it away; Klyro writes the file itself.");
  const signIn = join(home, "auth.json");
  if ((await entryAt(signIn, files))?.isFile() === false) {
    throw refuse(signIn, "is not a regular file", `Remove it, then sign in with \`codex login\` while CODEX_HOME is ${safeText(home)}: a sign-in shared with another folder can sign you out.`);
  }
  return true;
}

/** Leaves only Codex's own skills. Nothing behind a link is listed or removed. */
async function clearSkills(skills: string, files: CodexHomeFiles): Promise<void> {
  const entry = await entryAt(skills, files);
  if (entry === undefined) return;
  if (!entry.isDirectory()) return files.remove(skills);
  for (const name of await files.readdir(skills)) {
    const path = join(skills, name);
    if (name !== SYSTEM_SKILLS || (await entryAt(path, files))?.isSymbolicLink() === true) await files.remove(path);
  }
}
