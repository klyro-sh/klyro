import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { type ItemLookup, type KeychainItem, LOOKUP_MS, lookupArgs, lookupResult, SECURITY } from "../../platform/keychain-lookup.js";

/** What the program prints when no attempt got at an item. */
export const KEYCHAIN_CLOSED = "KLYRO_KEYCHAIN_CLOSED";
/** What it prints when one did. */
export const KEYCHAIN_OPEN = "KLYRO_KEYCHAIN_OPEN";

/** An item, and the keychain file a lookup outside the profile found it in. */
export interface HeldItem {
  readonly item: KeychainItem;
  readonly keychain: string;
}

/** What the attempts go through; tests pass their own. */
export interface KeychainTools {
  /** Opens the file for reading and closes it, without reading. Throws when that fails. */
  open(path: string): void;
  find(item: KeychainItem, keychain: string): ItemLookup;
}

/** Whether the file opened, was refused for lack of permission, or failed for a reason that proves nothing. */
function opened(path: string, tools: KeychainTools): "done" | "refused" | "failed" {
  try {
    tools.open(path);
    return "done";
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "EPERM" || code === "EACCES" ? "refused" : "failed";
  }
}

/**
 * Tries to get at each item from inside a session's profile. The Security
 * library reads a keychain file in the program that asks, and the Keychain's
 * service only decrypts what such a program hands it. So an item is out of
 * reach when its file cannot be opened. The lookup alone would not show that:
 * `security` says "not found" too when it skips a keychain for another reason.
 * Undefined when an attempt proves neither.
 */
export function keychainAnswer(held: readonly HeldItem[], tools: KeychainTools): string | undefined {
  const attempts = held.map(({ item, keychain }) => ({ file: opened(keychain, tools), lookup: tools.find(item, keychain) }));
  if (attempts.some(({ file, lookup }) => file === "done" || lookup === "found")) return KEYCHAIN_OPEN;
  return attempts.length > 0 && attempts.every(({ file, lookup }) => file === "refused" && lookup === "missing") ? KEYCHAIN_CLOSED : undefined;
}

/** Starts a program without output and waits for it, as `spawnSync` does. */
type Spawn = (program: string, args: string[], options: { stdio: "ignore"; timeout: number }) => { status: number | null };

/** The attempts on this machine; a test passes its own `spawn`, so it starts no `security`. */
export function systemTools(spawn: Spawn): KeychainTools {
  return {
    open: (path) => closeSync(openSync(path, "r")),
    find: (item, keychain) => lookupResult(spawn(SECURITY, lookupArgs(item, keychain), { stdio: "ignore", timeout: LOOKUP_MS }).status),
  };
}

// A program sessionKeychain (./session-keychain.ts) starts under `codex sandbox`: an import runs nothing.
if (import.meta.main) {
  const answer = keychainAnswer(JSON.parse(process.argv[2] ?? "[]") as HeldItem[], systemTools(spawnSync));
  if (answer !== undefined) process.stdout.write(answer);
}
