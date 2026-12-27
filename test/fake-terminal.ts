import { PassThrough } from "node:stream";

/** Standard input as a terminal: a test writes the keys, and reads how raw mode was set. */
export class FakeTerminal extends PassThrough {
  readonly isTTY = true;
  isRaw = false;
  readonly raws: boolean[] = [];

  /** Input to come: each is sent as its own, one turn of the event loop after what was read before it. */
  later: string[] = [];

  // Not a listener for "data": adding one would start the stream before the question.
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    const heard = super.emit(event, ...args);
    const next = event === "data" ? this.later.shift() : undefined;
    if (next !== undefined) setImmediate(() => this.write(next));
    return heard;
  }

  setRawMode(raw: boolean): this {
    this.isRaw = raw;
    this.raws.push(raw);
    return this;
  }
}
