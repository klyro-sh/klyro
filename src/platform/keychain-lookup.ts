import { spawnSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { open } from "node:fs/promises";
import type { Runner } from "../exec.js";

/**
 * Whether an item is in a macOS keychain, and never what it holds: no call
 * here has `-w` or `-g`, the two options that make `security` ask for the
 * password, and of a lookup only the exit code is used: what `security`
 * prints then (an account name among it) is never read, returned or logged.
 */

const SECURITY = "/usr/bin/security";
/** The exit code of `security` for errSecItemNotFound. It also ends so when it had to skip the keychain, so this alone does not say that an item is out of reach. */
const ITEM_NOT_FOUND = 44;
/** A lookup asks the owner nothing, so it is quick or stuck. */
const LOOKUP_MS = 5_000;

/** An item as `security` finds it: a generic password by its service, an internet password by its server. */
export interface KeychainItem {
  readonly kind: "generic" | "internet";
  readonly name: string;
}

export type ItemLookup = "found" | "missing" | "unknown";

/** What follows `security` to look for the item in this one keychain file. */
function lookupArgs({ kind, name }: KeychainItem, keychain: string): string[] {
  return [kind === "generic" ? "find-generic-password" : "find-internet-password", "-s", name, keychain];
}

function lookupResult(code: number | null): ItemLookup {
  return code === 0 ? "found" : code === ITEM_NOT_FOUND ? "missing" : "unknown";
}

/** The keychain files `security` searches by itself with this environment; undefined when it does not say, or names one that is no absolute path. */
export async function listKeychains(run: Runner, env: NodeJS.ProcessEnv): Promise<string[] | undefined> {
  const { code, stdout } = await run(SECURITY, ["list-keychains"], { env, timeoutMs: LOOKUP_MS });
  const lines = stdout.split("\n").filter((line) => line.trim() !== "");
  const paths = lines.map((line) => /^\s*"(\/.+)"\s*$/.exec(line)?.[1]);
  return code === 0 && paths.length > 0 && paths.every((path) => path !== undefined) ? paths : undefined;
}

/** Looks for the item in one keychain file. Too much output or a time limit ends with another exit code, so as unknown. */
export async function findItem(run: Runner, item: KeychainItem, keychain: string, env: NodeJS.ProcessEnv): Promise<ItemLookup> {
  const { code } = await run(SECURITY, lookupArgs(item, keychain), { env, timeoutMs: LOOKUP_MS });
  return lookupResult(code);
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
export async function allOpenOrAbsent(keychains: readonly string[], openFile: (path: string) => Promise<void> = openAndClose): Promise<void> {
  await Promise.all(keychains.map((path) =>
    inTime(path, openFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    })));
}

/** What a program inside a session's sandbox tries a keychain with (src/runtimes/codex/keychain-check.ts); tests pass their own. */
export interface KeychainTools {
  /** Opens the file for reading and closes it, without reading. Throws when that fails. */
  open(path: string): void;
  find(item: KeychainItem, keychain: string): ItemLookup;
}

/** Starts a program without output and waits for it, as `spawnSync` does. */
type Spawn = (program: string, args: string[], options: { stdio: "ignore"; timeout: number }) => { status: number | null };

/** The tools on this machine. They wait for `security`, since that program does nothing else, and take no Runner, which would load more than the sandbox may let it read; a test passes its own `spawn`, so it starts no `security`. */
export function systemTools(spawn: Spawn = spawnSync): KeychainTools {
  return {
    open: (path) => closeSync(openSync(path, "r")),
    find: (item, keychain) => lookupResult(spawn(SECURITY, lookupArgs(item, keychain), { stdio: "ignore", timeout: LOOKUP_MS }).status),
  };
}
