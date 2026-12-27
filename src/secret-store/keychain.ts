import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Runner, RunResult } from "../exec.js";
import { flushToDisk } from "../fsutil.js";
import type { Env } from "../paths.js";
import { Refusal } from "../refusal.js";

/**
 * The age private key of the secret store, in the macOS Keychain or the Linux
 * Secret Service (SPEC "The secret store"). The key goes to a program on its
 * standard input and comes back on its standard output, never in an argument
 * or the environment, and no program's own text is repeated.
 *
 * It calls `security` and `secret-tool` itself, not through `src/platform/`:
 * how the key gets in and out is part of the store's own format and safety
 * rules, and only the store may use it.
 */

/** The entry's service; its account is the key's public recipient. */
const SERVICE = "klyro-secret-store";
const LABEL = "Klyro secret store";
const SECURITY = "/usr/bin/security";
/** The exit code of `security` for errSecItemNotFound. */
const ITEM_NOT_FOUND = 44;
/** `security -i` reads a line into a buffer of 4096 bytes, its end included. */
const MAX_SECURITY_LINE = 4095;
/** The keychain may ask the owner to unlock it. */
export const KEYCHAIN_TIMEOUT_MS = 2 * 60_000;

export const AGE_PRIVATE_KEY = /^AGE-SECRET-KEY-1[A-Z0-9]{58}$/;

/** What asking for an entry says. `unknown`: locked, refused, timed out or any other failure, so nothing may follow from it. */
export type KeyLookup = { readonly state: "found"; readonly key: string } | { readonly state: "missing" } | { readonly state: "unknown" };

export interface Keychain {
  find(recipient: string): Promise<KeyLookup>;
  /** Stores the key; the caller reads it back, since no exit code here proves that it is there. */
  store(recipient: string, key: string): Promise<void>;
  /** Removes the entry. */
  remove(recipient: string): Promise<void>;
  /** Flushes the keychain to the disk where Klyro can: the Secret Service keeps a file of its own. */
  flush(): Promise<void>;
  /** The command the owner removes the entry with by hand. */
  removeCommand(recipient: string): string;
  /** The command that prints the key, as SOPS splits it into words (`SOPS_AGE_KEY_CMD`). */
  readCommand(recipient: string): string;
}

export interface KeychainDeps {
  readonly run: Runner;
  readonly platform: NodeJS.Platform;
  /** The account's real home folder. */
  readonly home: string;
  /** The environment of the keychain's programs. */
  readonly env: Env;
  /** The `secret-tool` to start, or a refusal; asked only on Linux. */
  readonly secretTool: () => Promise<string>;
}

export function cannotTell(): Refusal {
  return new Refusal("the system's keychain did not give a clear answer: it may be locked, or access to it was refused. Unlock the keychain and try again; nothing was changed");
}

/**
 * A word in double quotes. `security -i` and SOPS (google/shlex) read it the
 * same way: a backslash makes the next character plain.
 */
export function quotedWord(text: string): string {
  if (/[\x00-\x1f\x7f]/.test(text)) throw new Refusal("the path to the keychain or its program holds a control character, so Klyro cannot use it");
  return `"${text.replace(/["\\]/g, "\\$&")}"`;
}

export async function openKeychain(deps: KeychainDeps): Promise<Keychain> {
  return deps.platform === "darwin" ? loginKeychain(deps) : secretService(deps, await deps.secretTool());
}

async function loginKeychain({ run, home, env }: KeychainDeps): Promise<Keychain> {
  const file = join(home, "Library", "Keychains", "login.keychain-db");
  if (!(await stat(file).then((s) => s.isFile(), () => false))) {
    throw new Refusal("your login keychain (~/Library/Keychains/login.keychain-db) was not found, and Klyro keeps the key of its secret store only there; nothing was changed");
  }
  const entry = (recipient: string) => ["-s", SERVICE, "-a", recipient];
  const security = (args: readonly string[], input?: string) => run(SECURITY, args, { env, cwd: "/", timeoutMs: KEYCHAIN_TIMEOUT_MS, ...(input !== undefined ? { input } : {}) });
  return {
    find: async (recipient) => {
      const result = await security(["find-generic-password", ...entry(recipient), "-w", file]);
      return foundKey(result) ?? { state: result.code === ITEM_NOT_FOUND ? "missing" : "unknown" };
    },
    store: async (recipient, key) => {
      const line = ["add-generic-password", ...entry(recipient), "-l", quotedWord(LABEL), "-w", key, quotedWord(file)].join(" ");
      if (Buffer.byteLength(line) >= MAX_SECURITY_LINE) throw new Refusal("the path to your login keychain is too long for the security program; nothing was changed");
      await security(["-i"], `${line}\n`);
    },
    remove: async (recipient) => {
      const { code } = await security(["delete-generic-password", ...entry(recipient), file]);
      if (code !== 0 && code !== ITEM_NOT_FOUND) throw cannotTell();
    },
    flush: async () => {
      await flushToDisk(file);
      // The keychain may replace its file, so the folder's names count too.
      await flushToDisk(dirname(file));
    },
    removeCommand: (recipient) => ["security", "delete-generic-password", ...entry(recipient), "~/Library/Keychains/login.keychain-db"].join(" "),
    readCommand: (recipient) => [SECURITY, "find-generic-password", ...entry(recipient), "-w", quotedWord(file)].join(" "),
  };
}

/** What `secret-tool` says, with `LC_ALL=C`, when it reaches no Secret Service at all. */
const NO_SERVICE = /org\.freedesktop\.secrets\b|ServiceUnknown|Could not connect|Cannot (?:autolaunch|spawn a message bus|determine session bus address)/i;

export const NO_SECRET_SERVICE =
  "Klyro keeps the key of its secret store only in a Secret Service, such as GNOME Keyring or KWallet, and none can be reached. Start one in this login session and try again; nothing was changed";

/** What the runner puts in the place of an empty standard error when a program fails (src/exec.ts); the program itself said nothing. */
const NOTHING_SAID = /^Command failed: [^\n]*\n?$/;

function secretService({ run, env }: KeychainDeps, program: string): Keychain {
  const entry = (recipient: string) => ["service", SERVICE, "account", recipient];
  const tool = async (args: readonly string[], input?: string): Promise<RunResult> => {
    const result = await run(program, args, { env, cwd: "/", timeoutMs: KEYCHAIN_TIMEOUT_MS, ...(input !== undefined ? { input } : {}) });
    if (result.code !== 0 && NO_SERVICE.test(result.stderr)) throw new Refusal(NO_SECRET_SERVICE);
    return NOTHING_SAID.test(result.stderr) ? { ...result, stderr: "" } : result;
  };
  const silent = (result: RunResult) => result.stdout === "" && result.stderr === "";
  return {
    find: async (recipient) => {
      const result = await tool(["lookup", ...entry(recipient)]);
      const found = foundKey(result);
      if (found !== undefined) return found;
      if (result.code !== 1 || !silent(result)) return { state: "unknown" };
      // `lookup` ends the same way for an entry that is not there and for a locked one the owner did not
      // unlock. `search` also prints a locked one, and nothing when there is none.
      const search = await tool(["search", ...entry(recipient)]);
      return { state: search.code === 0 && silent(search) ? "missing" : "unknown" };
    },
    store: async (recipient, key) => {
      const { code } = await tool(["store", "--label", LABEL, ...entry(recipient)], key);
      if (code !== 0) throw cannotTell();
    },
    remove: async (recipient) => {
      const { code } = await tool(["clear", ...entry(recipient)]);
      if (code !== 0) throw cannotTell();
    },
    flush: async () => {},
    removeCommand: (recipient) => ["secret-tool", "clear", ...entry(recipient)].join(" "),
    readCommand: (recipient) => [quotedWord(program), "lookup", ...entry(recipient)].join(" "),
  };
}

function foundKey({ code, stdout }: RunResult): KeyLookup | undefined {
  const key = stdout.replace(/\n$/, "");
  return code === 0 && AGE_PRIVATE_KEY.test(key) ? { state: "found", key } : undefined;
}
