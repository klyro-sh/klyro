import { SECRET_NAME } from "../patterns.js";
import { InvalidRequest, Refusal } from "../refusal.js";

// The Environments page checks a name and a value with this file's rules before it asks the passkey, so it imports nothing from node.

/** On purpose: the pattern is in src/patterns.ts for the Settings page, and the server's code takes it from here with the rest of the store's rules. */
export { SECRET_NAME };

/**
 * The store of secret values (SPEC "The secret store"): each value is under a
 * name. Every method refuses with a text that names a rule, never a value.
 */
export interface SecretStore {
  /** The names, sorted. */
  list(): Promise<string[]>;
  /** The value under `name`, or undefined when there is none. */
  read(name: string): Promise<string | undefined>;
  /** Every value by its name; empty when nothing is stored. */
  readAll(): Promise<ReadonlyMap<string, string>>;
  /**
   * Stores `value` under `name`, in the place of the one that was there.
   * With `replace` it refuses by `checkReplace`, in the same step as the write.
   */
  write(name: string, value: string, replace?: boolean): Promise<{ readonly replaced: boolean }>;
  /** Whether there was one to remove. */
  delete(name: string): Promise<boolean>;
  /**
   * Replaces the key that opens the store; names and values stay the same.
   * It rejects when it could not rotate the key, and resolves to `unconfirmed`
   * when it cannot tell which key opens the store.
   */
  rotateKey(): Promise<KeyRotation>;
}

/** How a rotation of the store's key ended. */
export type KeyRotation =
  /** Nothing was ever stored, so there is no key. */
  | { readonly state: "empty" }
  | { readonly state: "rotated" }
  /** Rotated, but the old key may still be there; `how` is the command that removes it by hand. */
  | { readonly state: "old-key-left"; readonly how: string }
  /** The store could not make sure that the new key opens it, and removed no key. */
  | { readonly state: "unconfirmed" };

/** The longest value, in characters. */
export const MAX_SECRET_LENGTH = 8192;
/** Below 12 characters, redacting a value would garble ordinary text. */
const SECRET_VALUE = /^(?! )[\x20-\x7e]{12,8192}(?<! )$/;

export function isSecretValue(value: string): boolean {
  return SECRET_VALUE.test(value);
}

/** Refuses a name that breaks the pattern, without repeating it: the owner may have typed the value in its place. */
export function checkSecretName(name: string): void {
  if (!SECRET_NAME.test(name)) {
    throw new InvalidRequest("a secret's name is 1 to 63 lowercase letters, digits and hyphens, and starts with a letter; the name given is not, and is not repeated here");
  }
}

/** Refuses a write that says it replaces a value when `there` is none, or that it replaces none when one is. */
export function checkReplace(name: string, there: boolean, replace: boolean): void {
  if (there && !replace) throw new Refusal(`a value is stored under ${name} already`);
  if (!there && replace) throw new Refusal(`no value is stored under ${name}`);
}

/** Klyro keeps the owner's push keys under the names that start so (src/push/credentials.ts). */
export const PUSH_PREFIX = "klyro-push-";

/** The same for a name whose value the owner stores on the Environments page, which takes none of Klyro's own. */
export function checkOwnersSecretName(name: string): void {
  checkSecretName(name);
  if (name.startsWith(PUSH_PREFIX)) throw new InvalidRequest(`a name that starts with ${PUSH_PREFIX} is one of Klyro's own, for its push keys, and takes no value here`);
}

/** Refuses a value that breaks the rule, without its length or any part of it. */
export function checkSecretValue(value: string): void {
  if (!isSecretValue(value)) {
    throw new InvalidRequest(`a secret's value is one line of 12 to ${MAX_SECRET_LENGTH} printable ASCII characters, with no space at either end; nothing was stored`);
  }
}
