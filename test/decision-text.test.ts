import { describe, expect, it } from "vitest";
import { type InlinePart, isCopyable, readBlocks, readInline, type TextBlock } from "../src/decisions/decision-text.js";

const t = (text: string): InlinePart => ({ kind: "text", text });
const code = (text: string): InlinePart => ({ kind: "code", text });
const p = (...lines: InlinePart[][]): TextBlock => ({ kind: "paragraph", lines });
const command = (text: string) => ({ kind: "command", command: text }) as const;
const links = (text: string) => readInline(text).flatMap((part) => (part.kind === "link" ? [[part.text, part.href]] : []));
/** The text put together again, without the backticks of code. */
const joined = (parts: readonly InlinePart[]) => parts.map((part) => part.text).join("");

describe("a decision's blocks", () => {
  it("ends a paragraph at an empty line and keeps a single line break, whatever ends the lines", () => {
    expect(readBlocks("a\nb\r\nc\n\nd\n   \ne\u2028f")).toEqual([p([t("a")], [t("b")], [t("c")]), p([t("d")]), p([t("e")], [t("f")])]);
  });

  it("reads - and * as one kind of list, and keeps the numbers that were written", () => {
    expect(readBlocks("- a\n  * b")).toEqual([{ kind: "list", numbered: false, items: [{ blocks: [p([t("a")])] }, { blocks: [p([t("b")])] }] }]);
    expect(readBlocks("3. a\n4. b")).toEqual([{ kind: "list", numbered: true, items: [{ number: 3, blocks: [p([t("a")])] }, { number: 4, blocks: [p([t("b")])] }] }]);
  });

  it("starts a new list where the kind of mark changes", () => {
    expect(readBlocks("1. a\n- b").map((b) => b.kind === "list" && b.numbered)).toEqual([true, false]);
  });

  it("gives a line without a mark to the item before it, until an empty line", () => {
    expect(readBlocks("- a\nmore\n`x y`\nend\n\nafter")).toEqual([
      { kind: "list", numbered: false, items: [{ blocks: [p([t("a")], [t("more")]), command("x y"), p([t("end")])] }] },
      p([t("after")]),
    ]);
  });

  it.each(["-", "- ", "*", "1.", "1. ", "2026. was a year", "1.a", "-a", "+ a", "1) a"])("reads %j as text, not as an item", (text) => {
    expect(readBlocks(text)).toEqual([p([t(text.trim())])]);
  });

  it("reads a text alone between two backticks on its line as a command, with every space inside", () => {
    expect(readBlocks("do\n  ` a  b `  \n1. `c`")).toEqual([p([t("do")]), command(" a  b "), { kind: "list", numbered: true, items: [{ number: 1, blocks: [command("c")] }] }]);
  });

  it.each(["``` rm x ```", "``", "` `", "``x``", "`", "a ` b", "`a``b"])("reads the backticks of %j as text", (text) => {
    expect(readBlocks(text)).toEqual([p([t(text)])]);
  });

  it("reads other text between two backticks as inline code, on one line only", () => {
    expect(readBlocks("`a` and `b`")).toEqual([p([code("a"), t(" and "), code("b")])]);
    expect(readBlocks("Then 1. `a` 2. `b`")).toEqual([p([t("Then 1. "), code("a"), t(" 2. "), code("b")])]);
    expect(readBlocks("x `a\nb` y")).toEqual([p([t("x `a")], [t("b` y")])]);
    expect(readInline("see `o/r#1 https://github.com/o/r/issues/1`")).toEqual([t("see "), code("o/r#1 https://github.com/o/r/issues/1")]);
  });

  it("puts a text on one line, where a mark is text and a command inline code", () => {
    expect(readInline("- a\n`b c`")).toEqual([t("- a"), t(" "), code("b c")]);
  });

  it.each(["# a", "> a", "**a**", "<b>x</b>", "![x](https://example.com/x.png)", "[text](/inbox)"])("shows %j as written", (text) => {
    expect(readBlocks(text)).toEqual([p([t(text)])]);
  });
});

describe("the links of a decision", () => {
  const issue = "https://github.com/o/r/issues/1";

  it.each([
    ["o/r#1 is open", "o/r#1"],
    ["(see o/r#1).", "o/r#1"],
    ["“o/r#1”,", "o/r#1"],
    ["'o/r#1'", "o/r#1"],
    ['[("o/r#1")]!?', "o/r#1"],
    ["«o/r#1»;", "o/r#1"],
  ])("finds the ref in %j", (text, ref) => {
    expect(links(text)).toEqual([[ref, issue]]);
    expect(joined(readInline(text))).toBe(text);
  });

  it.each([
    "issues/1",
    "pull/2",
    "pull/2/files",
    "commit/0123abc",
    `commit/${"a".repeat(40)}`,
    "actions/runs/12",
    "actions/runs/12/job/34",
    "releases/tag/v1.2",
    "blob/main/src/a.ts",
    "tree/main/src",
    "blob/main/a.ts#L1-L2",
    "issues/1#issuecomment-5",
  ])("links the page /%s", (page) => {
    const url = `https://github.com/o/r/${page}`;
    expect(links(url)).toEqual([[url, url]]);
  });

  it.each([`${issue}, then`, `<${issue}>`, `[text](${issue})`, `(${issue}).`])("finds the address in %j", (text) => {
    expect(links(text)).toEqual([[issue, issue]]);
    expect(joined(readInline(text))).toBe(text);
  });

  it("finds several, each between spaces", () => {
    expect(links(`o/r#1 and ${issue} and a/b#2`).map(([text]) => text)).toEqual(["o/r#1", issue, "a/b#2"]);
  });

  it.each([
    "http://github.com/o/r/issues/1",
    "https://github.com.evil.example/o/r/issues/1",
    "https://github.com@evil.example/",
    "https://GitHub.com:444/o/r/issues/1",
    "https://github.com:444/o/r/issues/1",
    "https://example.com/",
    "https://github.com/",
    "https://github.com/o/r",
    "https://github.com/login/oauth/authorize?client_id=x",
    "https://github.com/o/r/issues/new?title=x",
    "https://github.com/o/r/releases/download/v1/x.zip",
    "https://github.com/o/r/issues/1?x=y",
    "https://github.com/o/r/issues/0",
    "https://github.com/o/r/issues/12345678901234567",
    "https://github.com/o/r/pull/1/merge",
    "https://github.com/o/r/commit/abc",
    "https://github.com/o/r/blob/../../login",
    "https://github.com/o/r/blob/%2e%2e/%2e%2e/%2e%2e/login/device",
    "https://github.com/o/r/blob/.%2E/x",
    "https://github.com/o/r/blob/..\\..\\..\\login",
    "https://github.com/o/r/issues/1#a\\b",
    "https://github.com/../login/issues/1",
    "https://github.com/o/r/releases/tag/../../../../login",
    "https://github.com/o/r/blob/main/ü",
    "xhttps://github.com/o/r/issues/1",
    "o/r#1's",
    "o/r#1-2",
    "o/r#1/x",
    "`x`o/r#1",
    "o/r#1`x`",
    "o/r#1\u00a0",
    "javascript:alert(1)",
    "/api/decisions",
    "a/b/c#1",
    "o/r#0",
    "../r#1",
    "linear:acme:o/r:APP-1",
  ])("finds no link in %j", (text) => {
    expect(links(text)).toEqual([]);
    expect(joined(readInline(text))).toBe(text.replaceAll("`", ""));
  });
});

describe("the rest", () => {
  it("offers only printable ASCII for copying", () => {
    expect(isCopyable("a; b | c ~ 'd'")).toBe(true);
    for (const hidden of ["\u200b", "\u202e", "\u00a0", "\t", "а", "ü", "\u007f"]) expect(isCopyable(`rm a${hidden}b`)).toBe(false);
  });

  it.each([
    ["backticks", "`".repeat(2000)],
    ["single backticks", "` ".repeat(1000)],
    ["opening marks", "[".repeat(2000)],
    ["a/", "a/".repeat(1000)],
    ["spaces", `a${" ".repeat(1998)}b`],
    ["addresses that each fail", "(https://github.com/o/r/blob/x".repeat(66) + "/../"],
  ])("reads 2,000 characters of %s in under 100 ms", (_, text) => {
    // The processor time of this thread alone, in microseconds, not the time on the clock: a busy machine that makes the
    // test wait adds nothing to it. The fastest of five reads leaves out a cold start and a collection of garbage.
    const times = Array.from({ length: 5 }, () => {
      const start = process.threadCpuUsage();
      readBlocks(text);
      readInline(text);
      const spent = process.threadCpuUsage(start);
      return spent.user + spent.system;
    });
    expect(Math.min(...times)).toBeLessThan(100_000);
  });
});
