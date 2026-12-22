import { rm } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir, writeFileAtomic } from "../fsutil.js";

/**
 * Files Klyro writes for a session's helper agents, which have no shell: a
 * worker's code and security reviewers read the brief from here. Each session
 * has its own folder, `<state>/handoff/<session>/`, so two sessions never
 * share a file. A worker's sandbox cannot write here: only Klyro does, from
 * outside it, so nothing in the folder can be a link a session planted. Klyro
 * removes the folder when the session stops, and the janitor removes one left
 * behind.
 */

/** A session name as Klyro makes them; anything else is never a folder name. */
export const SESSION_NAME = /^[A-Za-z0-9_-]{1,200}$/;

export function handoffRoot(stateDir: string): string {
  return join(stateDir, "handoff");
}

export function handoffDir(stateDir: string, session: string): string {
  if (!SESSION_NAME.test(session)) throw new Error(`not a Klyro session name: ${JSON.stringify(session)}`);
  return join(handoffRoot(stateDir), session);
}

function handoffFile(stateDir: string, session: string, name: string): string {
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(name) || name.startsWith(".")) throw new Error(`not a handoff file name: ${JSON.stringify(name)}`);
  return join(handoffDir(stateDir, session), name);
}

/** Removes `name` from the session's handoff folder, if it is there. */
export async function removeHandoff(stateDir: string, session: string, name: string): Promise<void> {
  await rm(handoffFile(stateDir, session, name), { force: true });
}

/** Writes `name` in the session's handoff folder, replacing an earlier copy, and returns its path. */
export async function writeHandoff(stateDir: string, session: string, name: string, content: string): Promise<string> {
  const file = handoffFile(stateDir, session, name);
  await ensurePrivateDir(handoffRoot(stateDir));
  await ensurePrivateDir(handoffDir(stateDir, session));
  await writeFileAtomic(file, content);
  return file;
}
