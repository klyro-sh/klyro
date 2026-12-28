import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { StoredValues } from "../secret-store/forms.js";
import { Refused } from "./body.js";

/** What of a provider's answer goes back to the program (SPEC.md "The key relay"). Nothing here lets the key through. */

/** The longest body of a failure that goes back. */
const MAX_FAILURE_BYTES = 64 * 1024;
const RETURNED = ["content-type", "retry-after", "request-id", "x-request-id"];

/** A failure of the provider, ready to go back. Without a body, the relay writes its own. */
export interface Failure {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

export class KeyFilter {
  private readonly values: StoredValues;

  constructor(private readonly key: string) {
    this.values = new StoredValues(new Map([["key", key]]));
  }

  /** The headers that go back, but for one that holds the key in any form. */
  headers(from: IncomingHttpHeaders): Record<string, string> {
    return Object.fromEntries(RETURNED.flatMap((name) => {
      const value = from[name];
      return typeof value === "string" && !this.values.holds(value) ? [[name, value]] : [];
    }));
  }

  /** `text` without the key, or undefined when it also holds the key in another form, such as base64. */
  clean(text: string): string | undefined {
    const cleaned = text.replaceAll(this.key, "[the key]");
    return this.values.holds(cleaned) ? undefined : cleaned;
  }
}

/** The whole body, or undefined when it is too long. Rejects when it breaks off. */
async function readShort(answer: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of answer as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_FAILURE_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

/** Undefined for a 2xx answer, which is streamed. Any other becomes a failure, or throws the relay's own answer. */
export async function failureOf(answer: IncomingMessage, filter: KeyFilter): Promise<Failure | undefined> {
  const status = answer.statusCode ?? 0;
  // A provider may repeat a part of the key here, which no filter finds.
  if (status === 401 || status === 403) throw new Refused(status, "The provider refused the key that Klyro's key relay holds");
  if (status < 200 || (status >= 300 && status < 400)) throw new Refused(502, "The provider sent the key relay to another address, or gave no answer it can pass on");
  const encoding = answer.headers["content-encoding"];
  if (encoding !== undefined && encoding.trim().toLowerCase() !== "identity") throw new Refused(502, "The provider's answer has an encoding that the key relay does not pass on");
  if (status < 300) return undefined;
  const text = await readShort(answer);
  const body = text === undefined ? undefined : filter.clean(text);
  return { status, headers: filter.headers(answer.headers), ...(body === undefined ? {} : { body }) };
}
