import { afterEach, describe, expect, it, vi } from "vitest";
import { fastest } from "./helpers.js";

describe("fastest", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Runs `fastest` on code whose tries take these times, and gives the time it found and how many tries it made. */
  function timed(...took: readonly number[]): { ms: number; tries: number } {
    let now = 0;
    let tries = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const ms = fastest(() => {
      now += took[tries] ?? Number.NaN;
      tries += 1;
    });
    return { ms, tries };
  }

  it("stops at the first try under the limit", () => {
    expect(timed(200)).toEqual({ ms: 200, tries: 1 });
  });

  it("forgives a slow moment", () => {
    expect(timed(1_012, 200)).toEqual({ ms: 200, tries: 2 });
  });

  it("stays over the limit for code that is slow every time", () => {
    expect(timed(3_000, 1_000, 2_000)).toEqual({ ms: 1_000, tries: 3 });
  });

  it("lets an error of the code through", () => {
    expect(() => fastest(() => { throw new Error("wrong result"); })).toThrow("wrong result");
  });
});
