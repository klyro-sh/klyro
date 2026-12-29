import { lstatSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { codexHomeDir, type Env } from "../../paths.js";
import { Refusal } from "../../refusal.js";
import { realName, unrecordedCredentialFiles } from "../../sessions/credential-files.js";
import { safeText } from "../../text.js";
import { CODEX_ENV_CREDENTIALS } from "./credentials.js";
import { codexHomeProblem } from "./sandbox.js";

/**
 * Refuses Codex's own sign-in where `CODEX_HOME` names a folder no deny rule
 * can name, or the one of Klyro's own Codex sessions, whose sign-in the
 * owner's must not replace. Otherwise returns what the owner should know
 * before they sign in there; undefined without `CODEX_HOME`.
 */
export function refuseOrNoteCodexOwnSignIn(env: Env, stateDir: string): string | undefined {
  const folder = env.CODEX_HOME;
  if (!folder) return undefined;
  const problem = codexHomeProblem(env);
  if (problem !== undefined) {
    throw new Refusal(`${problem}, so Klyro cannot deny its sessions the sign-in file there. Set it to a plain absolute path, or unset it, then try again`);
  }
  if (isSessionsHome(folder, stateDir)) {
    throw new Refusal("CODEX_HOME names the folder of Klyro's own Codex sessions. Unset it to sign yourself in, or add --sessions to sign those sessions in");
  }
  const note = `CODEX_HOME is set, so the sign-in is made in ${safeText(folder)}. Klyro's helpers use ~/.codex whatever it says.`;
  if (unrecordedCredentialFiles(stateDir, env, CODEX_ENV_CREDENTIALS[0].variable).length === 0) return note;
  return `${note} Klyro does not know that folder yet: run \`klyro install\` in this shell, so that its sessions are denied the sign-in file there.`;
}

/** Whether the folder is `codex-home` in the state folder, by its resolved name, or as the same folder on a disk that ignores letter case. */
function isSessionsHome(folder: string, stateDir: string): boolean {
  const home = codexHomeDir(stateDir);
  let same: boolean;
  try {
    same = realName(folder) === realName(home);
  } catch {
    throw unclear(folder);
  }
  // `realName` leaves a link to nothing as it is, and what it leads to may be Klyro's folder, not made yet.
  if (hasDeadLink(folder)) throw unclear(folder);
  if (same) return true;
  const [a, b] = [folder, home].map((path) => statSync(path, { throwIfNoEntry: false }));
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

const unclear = (folder: string): Refusal =>
  new Refusal(`Klyro could not tell where CODEX_HOME leads (${safeText(folder)}). Set it to a folder you can open, or unset it, then try again`);

/** Whether the path, or a folder above it, is a link to something that is not there. */
function hasDeadLink(folder: string): boolean {
  let path = resolve(folder);
  while (statSync(path, { throwIfNoEntry: false }) === undefined && path !== "/") {
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return true;
    path = dirname(path);
  }
  return false;
}
