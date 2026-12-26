import { describe, expect, it } from "vitest";
import { anyOf, commandText } from "../src/text.js";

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
