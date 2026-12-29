import { afterEach, describe, expect, it, vi } from "vitest";
import { expectFast } from "./helpers.js";

describe("expectFast", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Runs `expectFast` on code whose tries take these times. Gives how many tries it made and the error it failed with, if any. */
  function timed(took: readonly number[], limit?: number): { tries: number; error?: string } {
    let now = 0;
    let tries = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const run = () => {
      now += took[tries] ?? Number.NaN;
      tries += 1;
    };
    try {
      expectFast(run, "the input", limit);
    } catch (error) {
      return { tries, error: (error as Error).message };
    }
    return { tries };
  }

  it("stops at the first try under the limit", () => {
    expect(timed([200])).toEqual({ tries: 1 });
  });

  it("forgives a slow moment", () => {
    expect(timed([1_012, 200])).toEqual({ tries: 2 });
  });

  it("fails code that is slow every time, with the input's name", () => {
    expect(timed([3_000, 1_000, 2_000])).toEqual({ tries: 3, error: expect.stringContaining("the input") });
  });

  it("holds the tries and the check to the same limit", () => {
    expect(timed([700, 400], 500)).toEqual({ tries: 2 });
    expect(timed([700, 600, 500], 500)).toEqual({ tries: 3, error: expect.any(String) });
  });

  it("lets an error of the code through", () => {
    expect(() => expectFast(() => { throw new Error("wrong result"); })).toThrow("wrong result");
  });
});
