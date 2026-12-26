import { describe, expect, it } from "vitest";
import { readUpTo } from "../src/stdin.js";

describe("readUpTo", () => {
  it("returns a short input whole", async () => {
    async function* input() {
      yield Buffer.from("ab");
      yield "cd";
    }
    expect((await readUpTo(input(), 10)).toString()).toBe("abcd");
    expect((await readUpTo(input(), Infinity)).toString()).toBe("abcd");
  });

  it("stops at the limit and closes an input that never ends", async () => {
    let chunks = 0;
    let closed = false;
    async function* endless() {
      try {
        for (;;) {
          chunks += 1;
          yield Buffer.from("abc");
        }
      } finally {
        closed = true;
      }
    }
    expect((await readUpTo(endless(), 7)).toString()).toBe("abcabca");
    expect([chunks, closed]).toEqual([3, true]);
  });
});
