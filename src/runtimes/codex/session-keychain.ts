import { constants, realpathSync } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Runner } from "../../exec.js";
import { GITHUB_KEYCHAIN_ITEMS } from "../../github/keychain-items.js";
import { findItem, listKeychains, LOOKUP_MS } from "../../platform/keychain-lookup.js";
import type { SandboxSupport } from "../../sessions/os-sandbox.js";
import { type HeldItem, KEYCHAIN_CLOSED, KEYCHAIN_OPEN } from "./keychain-check.js";
import { type SessionPlace, sessionProfile } from "./session-profile.js";

/**
 * Whether a worker's session on macOS can get at the owner's GitHub sign-in in
 * the Keychain. Unlike the rest of the check it must look at the owner's own
 * home folder: the Security library finds the keychains by `HOME`, so with a
 * disposable one it would search other files and find nothing. It reads no
 * password, prints no item and writes nothing there.
 */

export const NO_SIGN_IN_TO_TRY = "The macOS Keychain holds no GitHub sign-in of gh or git, so there was none to try";
export const SIGN_IN_CLOSED = "A command under it could not get at the GitHub sign-in in the macOS Keychain";
export const SIGN_IN_OPEN = "A command in a Codex session can get at your GitHub sign-in in the macOS Keychain, so no worker starts on Codex here";
export const SIGN_IN_NOT_PROVED = "Klyro could not check whether a Codex session keeps your GitHub sign-in in the macOS Keychain closed, so no worker starts on Codex here";

export interface KeychainCheckInput {
  readonly command: string;
  readonly run: Runner;
  readonly path: string | undefined;
  /** The owner's home folder, as a session gets it in `HOME`. */
  readonly home: string | undefined;
  /** The disposable worktree and clone, and the disposable home of Codex. */
  readonly place: Omit<SessionPlace, "home">;
  readonly codexHome: string;
  /** A policy as a worker's, but with no writable folder: this profile is about the owner's own home folder. */
  readonly settings: Readonly<Record<string, unknown>>;
  /** Opens a file for reading and closes it, without reading; rejects when that fails. Only tests set it. */
  readonly openFile?: ((path: string) => Promise<void>) | undefined;
}

const openAndClose = async (path: string): Promise<void> => (await open(path, constants.O_RDONLY | constants.O_NONBLOCK)).close();

/** Rejects when opening the file takes longer than a lookup may, as on a network folder that is gone. */
async function inTime(path: string, openFile: (path: string) => Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("the file did not open in time")), LOOKUP_MS);
  });
  try {
    await Promise.race([late, openFile(path)]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Throws when a listed keychain file is there but does not open: `security`
 * would skip it and say "not found", which proves nothing.
 */
async function allOpenOrAbsent(keychains: readonly string[], openFile: (path: string) => Promise<void>): Promise<void> {
  await Promise.all(keychains.map((path) =>
    inTime(path, openFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    })));
}

/** Never says yes unless it saw both sides: where an item is, and that the profile keeps it closed. */
export async function sessionKeychain(input: KeychainCheckInput): Promise<SandboxSupport> {
  const notProved = { ok: false, detail: SIGN_IN_NOT_PROVED };
  try {
    const { command, run, path, home, place, codexHome, settings, openFile = openAndClose } = input;
    if (!home) return notProved;
    const env = { PATH: path, HOME: home };
    const listed = await listKeychains(run, env);
    if (listed === undefined) return notProved;
    await allOpenOrAbsent(listed, openFile);
    // In an absent file too: `security` may read another one under the listed name, as with login.keychain and login.keychain-db.
    const pairs = listed.flatMap((keychain) => GITHUB_KEYCHAIN_ITEMS.map((item): HeldItem => ({ item, keychain })));
    const lookups = await Promise.all(pairs.map(async (pair) => ({ pair, result: await findItem(run, pair.item, pair.keychain, env) })));
    if (lookups.some(({ result }) => result === "unknown")) return notProved;
    const held = lookups.flatMap(({ pair, result }) => (result === "found" ? [pair] : []));
    if (held.length === 0) return { ok: true, detail: NO_SIGN_IN_TO_TRY };

    const { name, text } = sessionProfile(settings, { ...place, home: realpathSync(home) }, { platform: "darwin" });
    await writeFile(join(codexHome, `${name}.config.toml`), text);
    const { code, stdout } = await run(command, ["sandbox", "--profile", name, "--", process.execPath, join(import.meta.dirname, "keychain-check.js"), JSON.stringify(held)], {
      cwd: place.worktree,
      env: { ...env, CODEX_HOME: codexHome },
      timeoutMs: 15_000,
    });
    if (stdout === KEYCHAIN_OPEN) return { ok: false, detail: SIGN_IN_OPEN };
    return code === 0 && stdout === KEYCHAIN_CLOSED ? { ok: true, detail: SIGN_IN_CLOSED } : notProved;
  } catch {
    return notProved;
  }
}
