import type { IncomingMessage } from "node:http";

/** The body of a request: read up to a limit, and parsed with a limit on its depth (SPEC.md "The key relay"). */

/** An answer in the relay's own words. The text goes to the program as it is, so it holds no value of the request. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_DEPTH = 100;
const FIRST_BUFFER = 64 * 1024;

/**
 * Bytes in one buffer that grows up to a limit. Chunks are copied into it,
 * since bytes that come one at a time would otherwise cost a hundred times
 * their size.
 */
export class ByteBuffer {
  private buffer: Buffer;
  private used = 0;

  constructor(private readonly limit: number) {
    this.buffer = Buffer.allocUnsafe(Math.min(FIRST_BUFFER, limit));
  }

  get size(): number {
    return this.used;
  }

  /** Adds `chunk`, or nothing and says so when that would pass the limit. */
  add(chunk: Buffer): boolean {
    const size = this.used + chunk.length;
    if (size > this.limit) return false;
    if (size > this.buffer.length) {
      const larger = Buffer.allocUnsafe(Math.min(this.limit, Math.max(this.buffer.length * 2, size)));
      this.buffer.copy(larger, 0, 0, this.used);
      this.buffer = larger;
    }
    chunk.copy(this.buffer, this.used);
    this.used = size;
    return true;
  }

  /** What is in it, until the next change. */
  bytes(): Buffer {
    return this.buffer.subarray(0, this.used);
  }

  clear(): void {
    this.used = 0;
  }
}

/**
 * Reads a body, and no further than `take` allows: it gets the size of each
 * chunk and throws to stop.
 */
export function readBody(request: IncomingMessage, limit: number, take: (bytes: number) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const body = new ByteBuffer(limit);
    const stop = (error: Error): void => {
      request.off("data", onData);
      request.pause();
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      try {
        take(chunk.length);
        if (!body.add(chunk)) throw new Refused(413, "The key relay refused the request: its body is too long");
      } catch (error) {
        return stop(error as Error);
      }
    };
    request.on("data", onData);
    request.once("end", () => resolve(body.bytes()));
    request.once("close", () => reject(new Error("the program went away")));
  });
}

/** Whether brackets nest deeper than MAX_DEPTH. A quote or bracket byte is never part of another UTF-8 character. */
function tooDeep(body: Buffer): boolean {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < body.length; i++) {
    const byte = body[i];
    if (quoted) {
      if (byte === 0x5c) i++;
      else if (byte === 0x22) quoted = false;
    } else if (byte === 0x22) quoted = true;
    else if (byte === 0x5b || byte === 0x7b) {
      if (++depth > MAX_DEPTH) return true;
    } else if (byte === 0x5d || byte === 0x7d) depth--;
  }
  return false;
}

export function parseBody(body: Buffer): unknown {
  if (tooDeep(body)) throw new Refused(400, `The key relay refused the request: its body is nested deeper than ${MAX_DEPTH} levels`);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    // The parser's own message repeats a part of the body.
    throw new Refused(400, "The key relay refused the request: its body is not JSON");
  }
}
