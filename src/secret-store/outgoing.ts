import type { Clock } from "../clock.js";
import { namesIn, placeholderOf } from "../egress/injection.js";
import { Refusal } from "../refusal.js";
import { MAX_REASON } from "../text.js";
import { type SecretForm, StoredValues } from "./forms.js";
import type { SecretStore } from "./store.js";

/**
 * The check of what Klyro is about to send to GitHub or Linear (SPEC
 * "Redaction and leak detection"): a request that holds a stored value is not
 * sent at all, nor is one from a worker's session that holds the placeholder of
 * a secret of that session (SPEC "Injection"). The same reading of the store
 * looks at the texts sessions hand in (src/commands/session-texts.ts) and
 * cleans a session's screen. Values are in this process's memory alone, and no
 * error from here holds one, a part of the text, or another error as its cause.
 */

/** Klyro did not send a request, so nothing was written: never "it may have been made". */
export class NotSentError extends Refusal {
  constructor(message: string) {
    super(message);
    this.name = "NotSentError";
  }
}

export interface OutgoingCheck {
  /** Resolves when the payload may be sent; throws a NotSentError when it may not. */
  check(to: "GitHub" | "Linear", payload: unknown): Promise<void>;
}

/** The form each stored secret was found in, by its name. */
export type FoundSecrets = ReadonlyMap<string, SecretForm>;

/** How a look treats the store. */
export interface LookOptions {
  /** Reads the store also when every text is too short to hold a value, so that an answer always means that the store could be read. */
  readonly alwaysRead?: boolean;
}

/** The check, and what else asks whether a text holds a stored value. */
export interface StoredSecretCheck extends OutgoingCheck {
  /** What a payload holds, at any depth; or why the store could not be read, in words that hold no value. */
  look(payload: unknown, options?: LookOptions): Promise<{ readonly found: FoundSecrets } | { readonly unread: string }>;
  /** The text with a fixed marker (forms.ts) in place of each line that holds a value, or for all of it when a value spans lines. As it was, with the reason, when the store could not be read. */
  cleanLines(text: string): Promise<{ readonly text: string; readonly unread?: string }>;
}

/** No stored value is shorter (store.ts). */
const SHORTEST_VALUE = 12;
/** How long the values are kept, from the start of their read. */
const KEEP_MS = 60_000;
/** What every placeholder starts with. */
const PLACEHOLDER_START = placeholderOf("");

interface Read {
  readonly at: number;
  readonly values: Promise<{ readonly names: ReadonlySet<string>; readonly stored: StoredValues }>;
}

export interface OutgoingCheckDeps {
  readonly store: SecretStore;
  readonly clock: Clock;
  /** The names of the secrets whose placeholders are refused; asked only for a payload that holds the start of one. */
  readonly placeholderNames?: () => Promise<readonly string[]>;
}

export function createOutgoingCheck({ store, clock, placeholderNames }: OutgoingCheckDeps): StoredSecretCheck {
  let kept: Read | undefined;

  const startRead = (): Read => {
    const read: Read = { at: clock.now(), values: store.readAll().then((all) => ({ names: new Set(all.keys()), stored: new StoredValues(all) })) };
    kept = read;
    read.values.catch(() => {
      if (kept === read) kept = undefined;
    });
    return read;
  };

  const isFresh = (read: Read): boolean => {
    const age = clock.now() - read.at;
    return age >= 0 && age < KEEP_MS;
  };

  /** The values, read again when they are old or the store's names are no longer those they were read with. */
  const valuesFor = async (names: readonly string[]): Promise<StoredValues> => {
    while (kept !== undefined && isFresh(kept)) {
      const read = kept;
      const values = await read.values;
      if (values.names.size === names.length && names.every((name) => values.names.has(name))) return values.stored;
      // Another check may have started a newer read meanwhile.
      if (kept === read) break;
    }
    return (await startRead().values).stored;
  };

  /** The stored values; undefined when nothing is stored, and then nothing is decrypted. */
  const storedValues = async (): Promise<StoredValues | undefined> => {
    const names = await store.list();
    return names.length === 0 ? undefined : valuesFor(names);
  };

  /** The stored values these texts could hold: undefined when there are none. */
  const valuesIn = async (texts: readonly string[], alwaysRead = false): Promise<{ readonly stored: StoredValues | undefined } | { readonly unread: string }> => {
    if (!alwaysRead && texts.every((text) => text.length < SHORTEST_VALUE)) return { stored: undefined };
    try {
      return { stored: await storedValues() };
    } catch (error) {
      // Any other error's text could hold anything, a value too.
      return { unread: error instanceof Refusal ? error.message : "the secret store could not be read" };
    }
  };

  const look: StoredSecretCheck["look"] = async (payload, { alwaysRead = false } = {}) => {
    const texts = stringsIn(payload).filter((text) => text.length >= SHORTEST_VALUE);
    const values = await valuesIn(texts, alwaysRead);
    if ("unread" in values) return values;
    const found = new Map<string, SecretForm>();
    const { stored } = values;
    if (stored === undefined) return { found };
    for (const text of texts) {
      for (const [name, { form }] of stored.find(text)) if (!found.has(name)) found.set(name, form);
    }
    return { found };
  };

  /** The names whose placeholders the payload holds, each once, in alphabetical order. */
  const placeholdersIn = async (payload: unknown): Promise<string[]> => {
    if (placeholderNames === undefined) return [];
    const texts = stringsIn(payload).filter((text) => text.includes(PLACEHOLDER_START));
    if (texts.length === 0) return [];
    const names = new Set(await placeholderNames());
    return [...new Set(texts.flatMap((text) => namesIn(text, names)))].sort();
  };

  return {
    look,
    check: async (to, payload) => {
      const looked = await look(payload);
      if ("unread" in looked) throw new NotSentError(`This was not sent to ${to}, since its text could not be checked for stored secrets: ${looked.unread}`);
      if (looked.found.size > 0) throw new NotSentError(foundText(`This was not sent to ${to}`, looked.found));
      const placeholders = await placeholdersIn(payload);
      if (placeholders.length > 0) throw new NotSentError(placeholderText(to, placeholders));
    },
    cleanLines: async (text) => {
      const values = await valuesIn([text]);
      if ("unread" in values) return { text, unread: values.unread };
      const { stored } = values;
      return { text: stored === undefined ? text : stored.cleanLines(text) };
    },
  };
}

/** What did not happen and why: each secret with its form, never a value, and what to do now. */
export function foundText(notDone: string, found: FoundSecrets): string {
  const names = [...found].map(([name, form]) => `${name} (${form})`).join(", ");
  const [secret, value, it] = found.size === 1 ? ["secret", "value", "the secret"] : ["secrets", "values", "each secret"];
  return `${notDone}: it holds the stored ${secret} ${names}. Take the ${value} out of the text. The owner has to revoke ${it} where it was made and replace it with \`klyro secret set\``;
}

/** Why a text with placeholders was not sent, with as many of the names as fit, and what to write instead. */
function placeholderText(to: "GitHub" | "Linear", names: readonly string[]): string {
  const [holds, write] = names.length === 1 ? ["the placeholder of this session's secret", "the secret's name"] : ["the placeholders of this session's secrets", "each secret's name"];
  const withNames = (shown: number): string => {
    const more = shown < names.length ? ` and ${names.length - shown} more` : "";
    return `This was not sent to ${to}: it holds ${holds} ${names.slice(0, shown).join(", ")}${more}. Write ${write} without \`${PLACEHOLDER_START}\` before it.`;
  };
  let shown = names.length;
  while (shown > 1 && withNames(shown).length > MAX_REASON) shown -= 1;
  return withNames(shown);
}

/** Every string in a payload, at any depth. Names of fields are left out. */
function stringsIn(payload: unknown): string[] {
  const texts: string[] = [];
  const seen = new Set<object>();
  const rest: unknown[] = [payload];
  while (rest.length > 0) {
    const value = rest.pop();
    if (typeof value === "string") texts.push(value);
    else if (typeof value === "object" && value !== null && !seen.has(value)) {
      seen.add(value);
      for (const item of Object.values(value)) rest.push(item);
    }
  }
  return texts;
}

/** Whether a GraphQL document can only read. What this cannot tell counts as a write, so it is checked. */
export function onlyReads(document: string): boolean {
  return /^\s*(?:query\b|\{)/.test(document) && !document.includes("mutation");
}
