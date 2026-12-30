import { describe, expect, it } from "vitest";
import { anyOf, commandText, cutAtWord } from "../src/text.js";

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

describe("commandText", () => {
  it("prints the variables first and quotes only the words that need it", () => {
    expect(commandText(["/opt/my tools/codex", "login"], { CODEX_HOME: "/x/it's" })).toBe("CODEX_HOME='/x/it'\\''s' '/opt/my tools/codex' login");
  });

  it("shows a control character and never prints it", () => {
    expect(commandText(["a\u001b[2Jb"])).toBe("'a\\u001b[2Jb'");
  });
});

describe("cutAtWord", () => {
  it.each([
    ["a text at the limit", "one two three", 13, "one two three"],
    ["a longer one, at the end of a word", "one two three four", 12, "one two…"],
    ["a word that ends exactly at the cut", "one two three four", 14, "one two three…"],
    ["a word that ends one past the cut", "one two three four", 13, "one two…"],
    ["a line break", "one two\nthree four", 12, "one two…"],
    ["several spaces, with none before the end", "one two   three four", 12, "one two…"],
    ["a text without a space", "x".repeat(30), 10, `${"x".repeat(9)}…`],
    ["a short word before a long one", `See ${"x".repeat(400)}`, 200, `See ${"x".repeat(195)}…`],
    ["a surrogate pair at the cut", `${"x".repeat(8)}😀${"x".repeat(8)}`, 10, `${"x".repeat(8)}…`],
  ])("cuts %s", (_name, text, max, wanted) => {
    expect(cutAtWord(text, max)).toBe(wanted);
    expect(wanted.length).toBeLessThanOrEqual(max);
  });
});
