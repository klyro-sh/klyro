import { describe, expect, it } from "vitest";
import { anyOf } from "../src/text.js";

describe("anyOf", () => {
  it.each([
    [[], "nothing"],
    [[".a"], ".a"],
    [[".a", ".b"], ".a or .b"],
    [[".a", ".b", ".c"], ".a, .b or .c"],
  ])("lists %j as a sentence reads it", (names, text) => {
    expect(anyOf(names, "nothing")).toBe(text);
  });
});
