import { describe, expect, it } from "vitest";
import { linearClosings } from "../src/linear/closing.js";
import { hasClosingLine } from "../src/github/closing.js";
import { linearRef } from "../src/linear/refs.js";

const mapping = { workspace: "example", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "owner/app" };
const ticket = linearRef(mapping, "APP-42");
const closes = (text: string) => linearClosings(text, ticket);

describe("linearClosings", () => {
  it("reads every closing word Linear documents, in any letter case", () => {
    const words = ["close", "closes", "closed", "closing", "fix", "fixes", "fixed", "fixing", "resolve", "resolves", "resolved", "resolving",
      "complete", "completes", "completed", "completing", "implement", "implements", "implemented", "implementing", "FIXES", "Closes:"];
    for (const word of words) expect(closes(`${word} APP-42`), word).toEqual(["APP-42"]);
    expect(closes("This pull request fixes app-42.")).toEqual(["APP-42"]);
  });

  it("reads no closing in a word that only links or relates, nor in a bare id", () => {
    for (const text of ["Part of APP-42", "Ref APP-42", "Refs APP-42", "References APP-42", "Contributes to APP-42", "Towards APP-42",
      "Relates to APP-42", "Related to APP-42", "Linear issue APP-42", "Skip APP-42", "Ignore APP-42", "APP-42", "prefixes APP-42", "un-fixed APP-42", "Fixes the bug in APP-42"]) {
      expect(closes(text), text).toEqual([]);
    }
  });

  it("reads each id of a list, and a link of the ticket's own workspace", () => {
    expect(closes("Fixes APP-1, APP-42 and APP-7")).toEqual(["APP-1", "APP-42", "APP-7"]);
    expect(closes("Fixes ENG-1, APP-42, and APP-7.")).toEqual(["APP-42", "APP-7"]);
    expect(closes("Fixes APP-42 & APP-43")).toEqual(["APP-42", "APP-43"]);
    expect(closes("Fixes APP-42&APP-43, & APP-44")).toEqual(["APP-42", "APP-43"]);
    expect(closes("Closes https://linear.app/example/issue/APP-42/some-title")).toEqual(["APP-42"]);
    expect(closes("Closes [APP-42](https://linear.app/example/issue/APP-42/some-title), APP-7")).toEqual(["APP-42", "APP-7"]);
    expect(closes("Closes https://linear.app/another/issue/APP-42")).toEqual([]);
    expect(closes("Fixes APP-1. Part of APP-42")).toEqual(["APP-1"]);
  });

  it("reads the whole id, so a longer one with the same start is another issue", () => {
    expect(closes("Fixes APP-421")).toEqual(["APP-421"]);
    expect(closes("Fixes APP-4")).toEqual(["APP-4"]);
    expect(closes("Fixes APP-42x")).toEqual([]);
    expect(closes("Fixes MYAPP-42")).toEqual([]);
    expect(closes("fix UTF-8 handling")).toEqual([]);
  });

  it("ignores what Markdown does not show as text", () => {
    for (const text of ["```\nFixes APP-42\n```", "    Fixes APP-42", "<!-- Fixes APP-42 -->", "<!--\nFixes APP-42\n-->", "Write `Fixes APP-42` in the body", "Do <!-- not --> it <!-- Fixes APP-42 -->"]) {
      expect(closes(text), text).toEqual([]);
    }
  });

  it("ignores a comment that starts within a line and goes on over others, and reads what follows it", () => {
    expect(closes("Adds y. <!-- Fixes APP-42\nFixes APP-42\nFixes APP-42 -->")).toEqual([]);
    expect(closes("Adds y. <!-- a\nb -->\nFixes APP-42")).toEqual(["APP-42"]);
    expect(closes("Adds y. <!-- a --> Fixes APP-42")).toEqual(["APP-42"]);
    expect(closes("Fixes <!-- a --> APP-42")).toEqual([]);
  });

  it("does not read negation, as GitHub does not", () => {
    expect(closes("This does not close APP-42")).toEqual(["APP-42"]);
  });

  it("ignores a code span with any number of backticks, on one line or over several", () => {
    for (const text of ["Write ``Fixes APP-42`` here", "Write `` ` Fixes APP-42 `` here", "Write `a\nFixes APP-42\nb` here", "Write ``a ` b\nFixes APP-42`` here",
      "Write `a\n    b\nFixes APP-42` here", "> `a\n> Fixes APP-42`", "Write \\\\`Fixes APP-42`"]) {
      expect(closes(text), text).toEqual([]);
    }
    // No code span: the backticks do not match, are escaped, or stand in two blocks.
    for (const text of ["A ` mark. Fixes APP-42", "A `` mark ` here. Fixes APP-42", "`x` Fixes APP-42 `y`", "``x ` y`` Fixes APP-42 ` z", "A \\` mark. Fixes APP-42 `y`",
      "One ` mark\n\nFixes APP-42 `y`", "- one ` mark\n- Fixes APP-42 `y`", "One ` mark\n```\ncode\n```\nFixes APP-42 `y`", "x\n\n    code ` here\nFixes APP-42 `y`"]) {
      expect(closes(text), text).toEqual(["APP-42"]);
    }
  });

  it("ignores a fenced block of either kind, indented or in a list or a quote, and reads what follows it", () => {
    for (const mark of ["```", "~~~", "~~~~"]) {
      for (const block of [`${mark}\nFixes APP-42\n${mark}`, `   ${mark}ts\nFixes APP-42\n   ${mark}`, `- a\n\n    ${mark}\n    Fixes APP-42\n    ${mark}`,
        `- a\n    ${mark}\n    Fixes APP-42\n    ${mark}`, `1. a\n   ${mark}\n   Fixes APP-42\n   ${mark}`, `- ${mark}\n  Fixes APP-42\n  ${mark}`,
        `> ${mark}\n> Fixes APP-42\n> ${mark}`, `${mark}\n    ${mark}\nFixes APP-42\n${mark}`, `${mark}\n- ${mark}\nFixes APP-42\n${mark}`]) {
        expect(closes(block), block).toEqual([]);
        expect(closes(`${block}\n\nFixes APP-7`), block).toEqual(["APP-7"]);
      }
    }
    expect(closes("```\nFixes APP-42\n~~~\nFixes APP-42")).toEqual([]);
  });
});

it("wants the ticket's own closing line for a Linear ticket", () => {
  expect(hasClosingLine("Adds y.\n\nFixes APP-42\n", ticket)).toBe(true);
  expect(hasClosingLine("Fixes APP-421", ticket)).toBe(false);
  expect(hasClosingLine("Closes owner/app#42", ticket)).toBe(false);
});
