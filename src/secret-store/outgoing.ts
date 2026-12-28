import type { Clock } from "../clock.js";
import { Refusal } from "../refusal.js";
import { type SecretForm, StoredValues } from "./forms.js";
import type { SecretStore } from "./store.js";

/**
 * The check of what Klyro is about to send to GitHub or Linear (SPEC
 * "Redaction and leak detection"): a request that holds a stored value is not
 * sent at all. The same reading of the store looks at the texts sessions hand
 * in (src/commands/session-texts.ts) and cleans a session's screen. Values are
 * in this process's memory alone, and no error from here holds one, a part of
 * the text, or another error as its cause.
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

/** The check, and what else asks whether a text holds a stored value. */
export interface StoredSecretCheck extends OutgoingCheck {
  /** What a payload holds, at any depth; or why the store could not be read, in words that hold no value. */
  look(payload: unknown): Promise<{ readonly found: FoundSecrets } | { readonly unread: string }>;
  /** The text with a fixed marker (forms.ts) in place of each line that holds a value, or for all of it when a value spans lines. As it was, with the reason, when the store could not be read. */
  cleanLines(text: string): Promise<{ readonly text: string; readonly unread?: string }>;
}

/** No stored value is shorter (store.ts). */
const SHORTEST_VALUE = 12;
/** How long the values are kept, from the start of their read. */
const KEEP_MS = 60_000;

interface Read {
  readonly at: number;
  readonly values: Promise<{ readonly names: ReadonlySet<string>; readonly stored: StoredValues }>;
}

export function createOutgoingCheck({ store, clock }: { readonly store: SecretStore; readonly clock: Clock }): StoredSecretCheck {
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
  const valuesIn = async (texts: readonly string[]): Promise<{ readonly stored: StoredValues | undefined } | { readonly unread: string }> => {
    if (texts.every((text) => text.length < SHORTEST_VALUE)) return { stored: undefined };
    try {
      return { stored: await storedValues() };
    } catch (error) {
      // Any other error's text could hold anything, a value too.
      return { unread: error instanceof Refusal ? error.message : "the secret store could not be read" };
    }
  };

  const look: StoredSecretCheck["look"] = async (payload) => {
    const texts = stringsIn(payload).filter((text) => text.length >= SHORTEST_VALUE);
    const values = await valuesIn(texts);
    if ("unread" in values) return values;
    const found = new Map<string, SecretForm>();
    const { stored } = values;
    if (stored === undefined) return { found };
    for (const text of texts) {
      for (const [name, { form }] of stored.find(text)) if (!found.has(name)) found.set(name, form);
    }
    return { found };
  };

  return {
    look,
    check: async (to, payload) => {
      const looked = await look(payload);
      if ("unread" in looked) throw new NotSentError(`This was not sent to ${to}, since its text could not be checked for stored secrets: ${looked.unread}`);
      if (looked.found.size > 0) throw new NotSentError(foundText(`This was not sent to ${to}`, looked.found));
    },
    cleanLines: async (text) => {
      const values = await valuesIn([text]);
      if ("unread" in values) return { text, unread: values.unread };
      const { stored } = values;
      if (stored === undefined) return { text };
      return { text: stored.clean(text.split("\n").map((line) => stored.clean(line)).join("\n")) };
    },
  };
}

/** What did not happen and why: each secret with its form, never a value, and what to do now. */
export function foundText(notDone: string, found: FoundSecrets): string {
  const names = [...found].map(([name, form]) => `${name} (${form})`).join(", ");
  const [secret, value, it] = found.size === 1 ? ["secret", "value", "the secret"] : ["secrets", "values", "each secret"];
  return `${notDone}: it holds the stored ${secret} ${names}. Take the ${value} out of the text. The owner has to revoke ${it} where it was made and replace it with \`klyro secret set\``;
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
