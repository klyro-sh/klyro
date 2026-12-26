import { InvalidRequest } from "../refusal.js";

/**
 * The store of secret values (SPEC "The secret store"): each value is under a
 * name. Every method refuses with a text that names a rule, never a value.
 */
export interface SecretStore {
  /** The names, sorted. */
  list(): Promise<string[]>;
  /** The value under `name`, or undefined when there is none. */
  read(name: string): Promise<string | undefined>;
  /** Stores `value` under `name`, in the place of the one that was there. */
  write(name: string, value: string): Promise<{ readonly replaced: boolean }>;
  /** Whether there was one to remove. */
  delete(name: string): Promise<boolean>;
}

/** A secret's name, which becomes part of a placeholder. */
export const SECRET_NAME = /^[a-z][a-z0-9-]{0,62}$/;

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

/** Refuses a value that breaks the rule, without its length or any part of it. */
export function checkSecretValue(value: string): void {
  if (!isSecretValue(value)) {
    throw new InvalidRequest(`a secret's value is one line of 12 to ${MAX_SECRET_LENGTH} printable ASCII characters, with no space at either end; nothing was stored`);
  }
}
