import { describe, expect, it } from "vitest";
import type { SessionActivity } from "../src/sessions/activity.js";
import { classifyStall } from "../src/pipeline/watchdog.js";
import { boxShowsMenu, peekText, promptBox, typedPromptText, visibleRows } from "../src/runtimes/claude-code/screen.js";
import { plainScreen, screenRows } from "../src/sessions/screen-redact.js";
import {
  DIM_NUMBERED_SCREEN,
  DIM_PREFIX_SCREEN,
  DIM_SCREEN,
  EMPTY_SCREEN,
  GREY_SCREEN,
  GREY_THEN_TYPED_SCREEN,
  MENU_SCREEN,
  MIXED_SCREEN,
  R,
  SUGGESTION,
  TYPED_SCREEN,
} from "./fixtures/claude-code/screens-2.1.346.js";

const FIXTURES = {
  DIM_SCREEN,
  TYPED_SCREEN,
  EMPTY_SCREEN,
  MIXED_SCREEN,
  MENU_SCREEN,
  DIM_PREFIX_SCREEN,
  DIM_NUMBERED_SCREEN,
  GREY_SCREEN,
  GREY_THEN_TYPED_SCREEN,
};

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

describe("visibleRows", () => {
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
    ["\x1b[38;5;240mk", [""]],
    ["\x1b[38:5:240mk", [""]],
    ["a\x1b[38;5;240mb\x1b[39mc", ["ac"]],
    ["\x1b[38;5;240ma\x1b[38;5;2mb", ["b"]],
    ["\x1b[38;5;240ma\x1b[0mb", ["b"]],
    ["\x1b[38;5;240m\x1b[22mk", [""]],
    ["\x1b[38;5;241mk", ["k"]],
    ["\x1b[38;5;245mk", ["k"]],
    ["\x1b[38;5;240ma\x1b[38:5:2mb", ["b"]],
    ["\x1b[38;5;240ma\x1b[38:2::1:1:1mb", ["b"]],
    ["\x1b[48;5;240mk", ["k"]],
    ["\x1b[38;5;240ma\x1b[48;5;2mb", [""]],
  ])("reads %j as %j", (screen, rows) => {
    expect(visibleRows(screen)).toEqual(rows);
  });
});

describe("peekText", () => {
  const TYPED = "Input box: text typed and not sent.";
  const NOTHING = "Input box: nothing typed.";
  const MENU = "Input box: shows a menu, not typed text.";

  it("leaves a dim suggestion in the box out and says nothing is typed", () => {
    const text = peekText(DIM_SCREEN);
    expect(text).not.toContain(SUGGESTION);
    expect(text.endsWith(NOTHING)).toBe(true);
  });

  it("shows typed text and says it is typed and not sent, with no trailing newline", () => {
    const text = peekText(TYPED_SCREEN);
    expect(text).toContain(SUGGESTION);
    expect(text.endsWith(TYPED)).toBe(true);
    expect(text.endsWith("\n")).toBe(false);
  });

  it("says nothing is typed in an empty box", () => {
    expect(peekText(EMPTY_SCREEN).endsWith(NOTHING)).toBe(true);
  });

  it("keeps the typed part of a box and leaves its dim suggestion out", () => {
    const text = peekText(MIXED_SCREEN);
    expect(text).toContain("abc");
    expect(text).not.toContain(SUGGESTION);
    expect(text.endsWith(TYPED)).toBe(true);
  });

  it("shows every option of a menu, dim ones too, and says it is a menu", () => {
    const text = peekText(MENU_SCREEN);
    expect(text).toContain("1. Yes");
    expect(text).toContain("2. No");
    expect(text.endsWith(MENU)).toBe(true);
  });

  it("reads undimmed text after a dim number as typed", () => {
    expect(typedPromptText(DIM_PREFIX_SCREEN)).toBe("abc");
    expect(peekText(DIM_PREFIX_SCREEN).endsWith(TYPED)).toBe(true);
  });

  it("does not take a dim numbered suggestion for a menu", () => {
    expect(typedPromptText(DIM_NUMBERED_SCREEN)).toBeUndefined();
    expect(boxShowsMenu(DIM_NUMBERED_SCREEN)).toBe(false);
    const text = peekText(DIM_NUMBERED_SCREEN);
    expect(text).not.toContain("do it");
    expect(text.endsWith(NOTHING)).toBe(true);
  });

  it("reads the suggestion grey (palette 240) as nothing typed, as it reads dim", () => {
    expect(typedPromptText(GREY_SCREEN)).toBeUndefined();
    expect(typedPromptText(DIM_SCREEN)).toBeUndefined();
    expect(typedPromptText(TYPED_SCREEN)).toBe(SUGGESTION);
    const text = peekText(GREY_SCREEN);
    expect(text).not.toContain("/compact");
    expect(text.endsWith(NOTHING)).toBe(true);
  });

  it("keeps typed text before a suggestion in palette 240 and leaves the suggestion out", () => {
    expect(typedPromptText(GREY_THEN_TYPED_SCREEN)).toBe("abc");
    const text = peekText(GREY_THEN_TYPED_SCREEN);
    expect(text).toContain("abc");
    expect(text).not.toContain(SUGGESTION);
    expect(text.endsWith(TYPED)).toBe(true);
  });

  it("reads a menu only in the menu screen", () => {
    for (const [name, screen] of Object.entries(FIXTURES)) expect(boxShowsMenu(screen), name).toBe(name === "MENU_SCREEN");
  });

  it("prints a screen with no input box as it is, then says no box was found", () => {
    const screen = "first line\n\x1b[2msecond\x1b[0m line\nthird\n\n";
    expect(peekText(screen)).toBe(`${screenRows(plainScreen(screen)).join("\n")}\nInput box: not found on this screen.`);
  });

  it("still prints dim text outside the input box", () => {
    expect(peekText(DIM_SCREEN)).toContain("[OMC#5.0.0] | ctx 12%");
  });

  it("prints no control byte other than a newline, and a tab as one space", () => {
    const hostile = `${DIM_SCREEN}see \x1b]8;;http://x\x07link\x1b]8;;\x07 bell\x07 tab\there csi\u009b31m del\x7f end`;
    const screens = [...Object.values(FIXTURES), hostile];
    for (const screen of screens) {
      const text = peekText(screen);
      expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    }
    const text = peekText(hostile);
    expect(text).toContain("tab here");
    expect(text).toContain("link bell tab");
  });

  it("agrees with the stall watchdog on an unsent prompt, for an idle manager and an idle worker", () => {
    const idle: SessionActivity = { state: "idle", since: 0 };
    const cases = [
      { role: "manager" as const, activity: idle, waiting: 1 },
      { role: "worker" as const, activity: idle, waiting: 0, ticket: { status: "working", closed: false, ciPending: false } },
    ];
    for (const [name, screen] of Object.entries(FIXTURES)) {
      for (const input of cases) {
        const unsent = classifyStall({ ...input, screen })?.cause === "unsent-prompt";
        expect(unsent, `${name} ${input.role}`).toBe(peekText(screen).endsWith(TYPED));
      }
    }
  });
});
