import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { credentialFilesFile, type Env } from "../paths.js";
import { Refusal } from "../refusal.js";
import { CLAUDE_CODE_SESSION_ENV, claudeCodeSessionEnv, type CredentialVariable, RUNTIME_ENV_CREDENTIALS } from "../runtimes/credentials.js";

/** Control characters, and those a deny rule reads as a pattern. */
export const PATTERN_CHARACTERS = /[\x00-\x1f*?[\]\\]/;

/**
 * Why no deny rule can name a file in the folder that `variable` names: a
 * relative folder is another one in each session. Undefined for a folder one
 * can name, and for no folder at all: an empty value counts as unset.
 */
export function namedFolderProblem(variable: string, folder: string | undefined): string | undefined {
  if (folder === undefined || folder === "") return undefined;
  if (!isAbsolute(folder)) return `${variable} is a relative path`;
  return PATTERN_CHARACTERS.test(folder) ? `${variable} holds a character that deny rules read as a pattern` : undefined;
}

/** The credential files `env` names, without those no deny rule can name. */
function namedBy(env: Env): string[] {
  return RUNTIME_ENV_CREDENTIALS.flatMap(({ variable, file }) => {
    const folder = env[variable];
    return folder && namedFolderProblem(variable, folder) === undefined ? [join(folder, file)] : [];
  });
}

const recordSchema = z.array(z.string().refine((path) => isAbsolute(path)));

/** The recorded paths; none without a file. Throws on a file it cannot read, so a caller never takes it for "none". */
function recorded(stateDir: string): string[] {
  const file = credentialFilesFile(stateDir);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Refused below, as any other content is.
  }
  const read = recordSchema.safeParse(json);
  if (!read.success) {
    throw new Refusal(`${file} is not a list of credential files; delete it, then run \`klyro install\` in a shell that has your usual environment`);
  }
  return read.data;
}

/** The credential files `env` names that are not recorded yet; with `variable`, only the ones that variable names. */
export function unrecordedCredentialFiles(stateDir: string, env: Env, variable?: CredentialVariable): string[] {
  const known = recorded(stateDir);
  return namedBy(variable === undefined ? env : { [variable]: env[variable] }).filter((path) => !known.includes(path));
}

/** Records the credential files `env` names. Writes nothing when all are recorded. */
export async function recordCredentialFiles(stateDir: string, env: Env, clock: Clock = systemClock): Promise<void> {
  if (unrecordedCredentialFiles(stateDir, env).length === 0) return;
  const file = credentialFilesFile(stateDir);
  await withLock(`${file}.lock`, { clock, waitMs: 10_000, retryMs: 20 }, async () => {
    await writeFileAtomic(file, `${JSON.stringify([...recorded(stateDir), ...unrecordedCredentialFiles(stateDir, env)])}\n`);
  });
}

/** The recorded credential files and those `env` names, each by its given and its real path. */
export function credentialFiles(stateDir: string, env: Env = {}): string[] {
  return namesOf([...recorded(stateDir), ...namedBy(env)]);
}

/**
 * The `session-env` folders of Claude Code's config folders that no session
 * may read, beside `~/.claude/session-env` as written: its real path when that
 * is another one, and the one in each config folder that is recorded or that
 * `env` names, by its given and its real path. The folder is resolved by
 * itself, since the credentials file beside it may be a link to elsewhere.
 */
export function sessionEnvFolders(stateDir: string, home: string, env: Env = {}): string[] {
  const own = join(home, CLAUDE_CODE_SESSION_ENV.slice(2));
  const others = [...recorded(stateDir), ...namedBy(env)].flatMap((path) => claudeCodeSessionEnv(path) ?? []);
  return namesOf([own, ...others]).filter((path) => path !== own);
}

/** Each path by its given and its real name, or by its given one alone when the other cannot be told. */
function namesOf(paths: readonly string[]): string[] {
  const names = paths.flatMap((path) => {
    try {
      return bothNames(path);
    } catch {
      return [path];
    }
  });
  return [...new Set(names)];
}

/** A path with its symlinks resolved, also when it, or a folder above it, does not exist yet. Only tests set `resolve`. */
export function realName(path: string, resolve: (path: string) => string = realpathSync): string {
  let parent = path;
  for (;;) {
    try {
      return join(resolve(parent), relative(parent, path));
    } catch (error) {
      if (!isNotFound(error) || parent === "/") throw error;
      parent = dirname(parent);
    }
  }
}

/** A path as given and as `realName` has it, once when they are the same. */
export const bothNames = (path: string, resolve?: (path: string) => string): string[] => [...new Set([path, realName(path, resolve)])];
