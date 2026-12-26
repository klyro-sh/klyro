import type { Stats } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";
import { isNotFound } from "../../fsutil.js";
import { codexHomeDir } from "../../paths.js";
import { realName } from "../../sessions/credential-files.js";
import { codeOf } from "../../sessions/safe-read.js";
import { safeText, shellQuote } from "../../text.js";
import type { SessionSignIn } from "../types.js";

/**
 * Whether Klyro's own Codex sessions are signed in: they use `codex-home` in
 * the state folder, never the owner's `~/.codex`. It only looks at what is
 * there: it opens and makes nothing, runs no program and never throws. A link
 * may lead to the owner's own sign-in, which two folders must not share, so
 * one never counts as signed in.
 */
export async function codexSessionSignIn(command: string, stateDir: string): Promise<SessionSignIn> {
  const state = realStateDir(stateDir);
  const home = codexHomeDir(state);
  const login = `CODEX_HOME=${word(home)} ${word(command)} login`;

  const folder = await look(home);
  if (folder === undefined) return { signedIn: false, command: `${await makeFolders(state, home)}${login}` };
  if (typeof folder === "string") return { signedIn: null, code: folder, command: login };
  if (!folder.isDirectory()) return { signedIn: null, code: "not a folder", command: login };

  const file = await look(join(home, "auth.json"));
  if (file === undefined) return { signedIn: false, command: login };
  if (typeof file === "string") return { signedIn: null, code: file, command: login };
  return file.isFile() ? { signedIn: true, command: login } : { signedIn: null, code: "not a file", command: login };
}

/** Where that sign-in is made: the folder, and the variable that leads Codex to it. */
export function codexSessionSignInPlace(stateDir: string): { readonly env: Readonly<Record<string, string>>; readonly folder: string } {
  const folder = codexHomeDir(realStateDir(stateDir));
  return { env: { CODEX_HOME: folder }, folder };
}

/** One word of the printed command: safe in the owner's shell, then safe on the terminal. */
const word = (text: string): string => safeText(shellQuote(text));

/** As `sessionEnv` names it. A path that cannot be resolved stays as it is: looking below it then says why. */
function realStateDir(stateDir: string): string {
  try {
    return realName(stateDir);
  } catch {
    return stateDir;
  }
}

/** What is at the path itself, undefined only when nothing is, or the code of the error: `codeOf` gives "error" for one without a code. */
async function look(path: string): Promise<Stats | string | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    return isNotFound(error) ? undefined : codeOf(error);
  }
}

/** Codex refuses a `CODEX_HOME` that is not there, so the command makes the missing folders first, readable by the owner alone. */
async function makeFolders(state: string, home: string): Promise<string> {
  const stateMissing = await stat(state).then(() => false, isNotFound);
  return `${stateMissing ? `(umask 077 && mkdir -p ${word(state)}) && ` : ""}mkdir -m 700 ${word(home)} && `;
}
