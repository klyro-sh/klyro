import { PassThrough } from "node:stream";

/** Standard input as a terminal: a test writes the keys, and reads how raw mode was set. */
export class FakeTerminal extends PassThrough {
  readonly isTTY = true;
  isRaw = false;
  readonly raws: boolean[] = [];

  setRawMode(raw: boolean): this {
    this.isRaw = raw;
    this.raws.push(raw);
    return this;
  }
}
