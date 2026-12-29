import { describe, expect, it } from "vitest";
import { shownName } from "./client-name";
import { visibleLine, visibleParts, visibleReason, visibleText } from "./visible-text";

describe("visibleText", () => {
  it.each([
    ["a right-to-left override", "a\u202eb", "a\\u202eb"],
    ["a zero-width space", "a\u200bb", "a\\u200bb"],
    ["a soft hyphen", "a\u00adb", "a\\u00adb"],
    ["a tag character", "a\u{e0041}b", "a\\u{e0041}b"],
    ["a lone high surrogate", "a\ud800b", "a\\ud800b"],
    ["a lone low surrogate", "a\udc00", "a\\udc00"],
    ["a tab", "a\tb", "a\\u0009b"],
    ["a carriage return", "a\r\nb", "a\\u000d\nb"],
    ["a line separator", "a\u2028b", "a\\u2028b"],
    ["a paragraph separator", "a\u2029b", "a\\u2029b"],
    ["a no-break space", "a\u00a0b", "a\\u00a0b"],
  ])("shows %s as its escape", (_what, text, shown) => {
    expect(visibleText(text)).toBe(shown);
  });

  it("keeps line feeds, runs of spaces and every letter, a character outside the first plane too", () => {
    const text = "  one  two\n\n    três 漢字 😀 <b>&amp;</b>\n";
    expect(visibleText(text)).toBe(text);
  });

  it("gives a reason for whatever was thrown", () => {
    expect([new Error("a\u200b"), "b\u200b", undefined].map(visibleReason)).toEqual(["a\\u200b", "b\\u200b", "undefined"]);
  });

  it("leaves shownName as it was: a line feed is escaped there, and a lone surrogate is not", () => {
    expect(shownName("a\nb")).toBe("a\\u000ab");
    expect(shownName("a\ud800b")).toBe("a\ud800b");
  });
});

describe("visibleParts", () => {
  it("gives each unseen character as a piece of its own, a line feed and a lone surrogate too, and leaves spaces", () => {
    expect(visibleParts("a  b\u00a0\n\ud800c")).toEqual([
      { text: "a  b", escaped: false },
      { text: "\\u00a0", escaped: true },
      { text: "\\u000a", escaped: true },
      { text: "\\ud800", escaped: true },
      { text: "c", escaped: false },
    ]);
    expect(visibleParts("")).toEqual([]);
    expect(visibleParts("\\u202e 😀")).toEqual([{ text: "\\u202e 😀", escaped: false }]);
    expect(visibleLine("a\u202e\nb")).toBe("a\\u202e\\u000ab");
  });
});
