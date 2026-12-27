import type { Clock } from "../clock.js";
import { Refusal } from "../refusal.js";
import { type SecretForm, StoredValues } from "./forms.js";
import type { SecretStore } from "./store.js";

/**
 * The check of what Klyro is about to send to GitHub or Linear (SPEC
 * "Redaction and leak detection"): a request that holds a stored value is not
 * sent at all. Values are in this process's memory alone, and no error from
 * here holds one, a part of the request, or another error as its cause.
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

/** No stored value is shorter (store.ts). */
const SHORTEST_VALUE = 12;
/** How long the values are kept, from the start of their read. */
const KEEP_MS = 60_000;

interface Read {
  readonly at: number;
  readonly values: Promise<{ readonly names: ReadonlySet<string>; readonly stored: StoredValues }>;
}

export function createOutgoingCheck({ store, clock }: { readonly store: SecretStore; readonly clock: Clock }): OutgoingCheck {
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

  return {
    check: async (to, payload) => {
      const texts = stringsIn(payload).filter((text) => text.length >= SHORTEST_VALUE);
      if (texts.length === 0) return;
      let stored: StoredValues | undefined;
      try {
        stored = await storedValues();
      } catch (error) {
        // Any other error's text could hold anything, a value too.
        const why = error instanceof Refusal ? error.message : "the secret store could not be read";
        throw new NotSentError(`This was not sent to ${to}, since its text could not be checked for stored secrets: ${why}`);
      }
      if (stored === undefined) return;
      const found = new Map<string, SecretForm>();
      for (const text of texts) {
        for (const [name, { form }] of stored.find(text)) if (!found.has(name)) found.set(name, form);
      }
      if (found.size > 0) throw new NotSentError(foundText(to, found));
    },
  };
}

function foundText(to: string, found: ReadonlyMap<string, SecretForm>): string {
  const names = [...found].map(([name, form]) => `${name} (${form})`).join(", ");
  const [secret, value, it] = found.size === 1 ? ["secret", "value", "the secret"] : ["secrets", "values", "each secret"];
  return `This was not sent to ${to}: it holds the stored ${secret} ${names}. Take the ${value} out of the text. The owner has to revoke ${it} where it was made and replace it with \`klyro secret set\``;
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
