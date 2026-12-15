import { describe, expect, it } from "vitest";
import { plainScreen, promptBox, undimmedRows } from "../src/sessions/screen-redact.js";
import { DIM_SCREEN, EMPTY_SCREEN, R, TYPED_SCREEN } from "./screen-fixtures.js";

describe("promptBox", () => {
  it("finds the box of a real Claude Code 2.1.346 capture, whose top rule carries the session name", () => {
    expect(promptBox(DIM_SCREEN)).toEqual({ top: 0, bottom: 2 });
    expect(promptBox(TYPED_SCREEN)).toEqual({ top: 0, bottom: 2 });
    expect(promptBox(EMPTY_SCREEN)).toEqual({ top: 0, bottom: 2 });
    expect(promptBox(plainScreen(DIM_SCREEN))).toEqual({ top: 0, bottom: 2 });
  });

  it("finds the box below a survey", () => {
    const screen = ["How is Claude doing this session?", "1: Bad  2: Fine  3: Good  0: Dismiss", DIM_SCREEN].join("\n");
    expect(promptBox(screen)).toEqual({ top: 2, bottom: 4 });
  });

  it("refuses a top rule with text before it, one with fewer than 10 rule characters, and a titled rule with no prompt below", () => {
    const below = `${String.fromCharCode(0x276f)} go\n${R.repeat(20)}`;
    expect(promptBox(`abc ${R.repeat(20)}\n${below}`)).toBeUndefined();
    expect(promptBox(`${R.repeat(3)} x ${R}\n${below}`)).toBeUndefined();
    expect(promptBox(`${R.repeat(20)} name ${R}\nno prompt here\n${R.repeat(20)}`)).toBeUndefined();
  });
});

describe("plainScreen", () => {
  it("removes CSI and OSC sequences and keeps newlines", () => {
    expect(plainScreen("a\x1b[2mb\x1b[0m\nc\x1b]8;;http://x\x07d")).toBe("ab\ncd");
  });

  it.each(["a\x1b\nb", "a\x1b[12\nb", "a\x1b]8;;x\nb"])("drops an unfinished sequence up to the newline: %j", (screen) => {
    expect(plainScreen(screen)).toBe("a\nb");
  });
});

describe("undimmedRows", () => {
  it.each<[string, string[]]>([
    ["x\x1b[2my\x1b[22mz", ["xz"]],
    ["\x1b[2ma\nb\x1b[0mc", ["", "c"]],
    ["\x1b[38;2;2;2;2mk", ["k"]],
    ["a\x1b\nb", ["a", "b"]],
    ["a\x1b[12\nb", ["a", "b"]],
    ["a\x1b]8;;x\nb", ["a", "b"]],
    ["\x1b[2mx\x1b[my", ["y"]],
    ["x\x1b[0;2mz\x1b[0my", ["xy"]],
    ["\x1b[38;5;2mk", ["k"]],
    ["\x1b[38:2::2:2:2mk", ["k"]],
    ["\x1b[48;2;1;1;1;2mk", [""]],
  ])("reads %j as %j", (screen, rows) => {
    expect(undimmedRows(screen)).toEqual(rows);
  });
});
