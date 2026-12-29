import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { DEFAULT_SCREEN_READER, resolveRuntime } from "../src/runtimes/index.js";
import { CLAUDE_CODE_SCREEN } from "../src/runtimes/claude-code/screen.js";
import { CODEX_SCREEN as reader } from "../src/runtimes/codex/screen.js";
import { recordActivity } from "../src/sessions/activity.js";
import { API_ERROR_WORDS } from "../src/sessions/api-errors.js";
import { carryOnPrompt, signedInPrompt } from "../src/sessions/failures.js";
import { checksDoneLine, COMPACT_DONE_LINE, nudgeLine, reviewLine, ticketDoneLine } from "../src/sessions/wait.js";
import { findingFixText, findingStandsText } from "../src/pipeline/held-findings.js";
import { reviewFindingText } from "../src/pipeline/watchdog.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { plainScreen, styledText } from "../src/sessions/screen-redact.js";
import { SessionService, type TmuxHost } from "../src/sessions/service.js";
import { EMPTY_SCREEN as CLAUDE_EMPTY } from "./fixtures/claude-code/screens-2.1.346.js";
import * as codex from "./fixtures/codex/screens-0.180.0.js";
import { FakeClock, fastest, tempDir } from "./helpers.js";

const { bold, box, dim, EMPTY_BOX, PLACEHOLDER, rows, sent, withBox } = codex;
const UNREAD = "unread input";

/** Text of the session that looks like a menu's parts, each above an input box. */
const LIST = ["• Do this:", "", "  1. first", "  2. second"];
const SENT_LIST = [sent("1. do this")];
const QUOTED_KEYS = ["• It says:", "", "  Press enter to confirm or esc to cancel"];
const LOOK_ALIKES = withBox(EMPTY_BOX, ...LIST, "", ...SENT_LIST, "", ...QUOTED_KEYS);

/** A sample plain and styled, as the two kinds of capture give it. */
const both = (screen: string) => [plainScreen(screen), screen];

describe("Codex's input box", () => {
  it.each([
    ["alone", codex.EMPTY],
    ["below a finished answer", withBox(EMPTY_BOX, "• All done.")],
    ["below a busy row", codex.BUSY],
    ["with the Ultra effort's mark", withBox(box(dim(PLACEHOLDER), "»"), "• All done.")],
    ["on a coloured background", withBox(`\x1b[1;48;2;41;41;41m›\x1b[0;48;2;41;41;41m \x1b[2m${PLACEHOLDER}\x1b[0m`)],
  ])("is empty with the dim placeholder %s", (_name, screen) => {
    expect(reader.typedText(screen)).toBeUndefined();
    expect(reader.state(screen)).toBe("running");
    expect(reader.boxShowsMenu(screen)).toBe(false);
  });

  it.each([
    ["typed text", codex.TYPED],
    ["the placeholder's words typed", withBox(box(PLACEHOLDER))],
    ["the placeholder's words typed on a colour with a 2 in it", withBox(box(`\x1b[38;2;2;2;2m${PLACEHOLDER}\x1b[0m`))],
    ["a placeholder with its first character not dim", withBox(box(`A${dim(PLACEHOLDER.slice(1))}`))],
    ["a placeholder with its last character not dim", withBox(box(`${dim(PLACEHOLDER.slice(0, -1))}g`))],
    ["text after the placeholder", withBox(box(`${dim(PLACEHOLDER)} now`))],
    ["a second typed row under an empty first one", rows(box(""), "  second row", "", "  ? for shortcuts")],
    ["shell mode", codex.SHELL],
    ["an empty shell mode", withBox(box(dim(PLACEHOLDER), "!"))],
    ["a dim mark", withBox(`${dim("›")} ${dim(PLACEHOLDER)}`)],
    ["disabled input", codex.DISABLED],
    ["another placeholder", withBox(box(dim("Ask a follow-up question")))],
    ["a pasted-content element", codex.PASTED],
    ["a / popup", codex.SLASH_POPUP],
    ["an approval menu", codex.APPROVE_COMMAND],
    ["the usage banner above an empty input box", codex.USAGE_BANNER],
    ["typed text after the Ultra effort's mark", withBox(box("fix it", "»"))],
    ["a sent message as the last mark", rows(EMPTY_BOX, "", sent("fix it"), "", "• On it.")],
    ["a sent message with the placeholder's words", rows(sent(PLACEHOLDER), "", "• On it.")],
    ["the empty box captured without styles", plainScreen(codex.EMPTY)],
    ["an empty box above the last 25 rows", rows(EMPTY_BOX, ...Array.from({ length: 25 }, (_, i) => `  row ${i}`))],
    ["an empty screen", ""],
    ["Claude Code's empty box", CLAUDE_EMPTY],
  ])("is not proven empty by %s, and the screen's text is not returned", (_name, screen) => {
    expect(reader.typedText(screen)).toBe(UNREAD);
  });
});

describe("whether Codex's input box is found", () => {
  it.each([
    ["an empty box", codex.EMPTY, true],
    ["typed text", codex.TYPED, true],
    ["shell mode", codex.SHELL, true],
    ["an empty screen", "", false],
    ["a screen with no mark", "All done.\n", false],
    ["a box above the last 25 rows", rows(EMPTY_BOX, ...Array.from({ length: 25 }, (_, i) => `  row ${i}`)), false],
  ])("on %s", (_name, screen, found) => {
    for (const s of both(screen)) expect(reader.boxFound(s)).toBe(found);
  });
});

describe("Codex's menus", () => {
  it.each([
    ["a command", codex.APPROVE_COMMAND, [1, 2, 3]],
    ["an edit", codex.APPROVE_EDIT, [1, 2, 3]],
    ["permissions", codex.APPROVE_PERMISSIONS, [1, 2, 3, 4]],
    ["network access", codex.APPROVE_NETWORK, [1, 2, 3, 4]],
    ["input to a terminal", codex.APPROVE_INPUT, [1, 2]],
  ])("reads the approval of %s, plain and styled", (_name, sample, options) => {
    for (const screen of both(sample)) {
      expect(reader.state(screen)).toBe("menu");
      expect(reader.menuOptions(screen)).toEqual(options);
      expect(reader.boxShowsMenu(screen)).toBe(true);
      expect(reader.permissionPrompt(screen)).toBe(true);
    }
  });

  it("keeps every option of a menu whose descriptions go on over a second row", () => {
    for (const screen of both(codex.LONG_DESCRIPTIONS)) {
      expect(reader.state(screen)).toBe("menu");
      expect(reader.menuOptions(screen)).toEqual([1, 2, 3]);
      expect(reader.permissionPrompt(screen)).toBe(false);
    }
  });

  it("reads the approval form of an MCP tool, whose cursor is indented", () => {
    for (const screen of both(codex.MCP_APPROVAL)) {
      expect(reader.state(screen)).toBe("menu");
      expect(reader.menuOptions(screen)).toEqual([1, 2, 3, 4]);
    }
  });

  it("reads the usage banner above an empty input box as a menu without options", () => {
    for (const screen of [...both(codex.USAGE_BANNER), ...both(codex.USAGE_BANNER_NARROW)]) {
      expect(reader.state(screen)).toBe("menu");
      expect(reader.menuOptions(screen)).toEqual([]);
      expect(reader.boxShowsMenu(screen)).toBe(true);
    }
  });

  it("gives no options for the usage banner without an input box in view", () => {
    const screen = rows("› 1. View usage", "", "  Press a number to choose · esc to dismiss · type to continue");
    expect(reader.state(screen)).toBe("menu");
    expect(reader.menuOptions(screen)).toEqual([]);
  });

  it("takes key lines in any letter case, with only a confirm key or only a leave key, and none without a key", () => {
    const menu = (keys: string) => rows("› 1. One", "  2. Two", "", keys);
    for (const keys of ["  ENTER to Submit", "  Esc back", "  enter select", "  esc to dismiss"]) expect(reader.menuOptions(menu(keys)), keys).toEqual([1, 2]);
    for (const keys of ["  center select", "  enter the room", "  escape back", "  select one"]) expect(reader.state(menu(keys)), keys).toBe("running");
  });

  it.each([
    ["a numbered list in an answer", LIST],
    ["a sent message that starts with a number", SENT_LIST],
    ["an answer that quotes the key line", QUOTED_KEYS],
    ["all three in that order", [...LIST, "", ...SENT_LIST, "", ...QUOTED_KEYS]],
    ["an answer that imitates a whole menu", ["  › 1. Yes", "    2. No", "", "  Press enter to confirm or esc to cancel"]],
  ])("does not take %s above an input box for a menu", (_name, above) => {
    for (const screen of both(withBox(EMPTY_BOX, ...above))) {
      expect(reader.state(screen)).toBe("running");
      expect(reader.menuOptions(screen)).toEqual([]);
      expect(reader.boxShowsMenu(screen)).toBe(false);
    }
  });

  it("does not take a list without a cursor for a menu", () => {
    expect(reader.state(rows("  1. One", "  2. Two", "", "  Press enter to confirm or esc to cancel"))).toBe("running");
  });
});

describe("Codex's folder-trust prompt", () => {
  it.each([
    ["on a wide screen", codex.TRUST],
    ["40 columns wide", codex.TRUST_NARROW],
    ["with the heading out of view", codex.TRUST_NO_HEADING],
    ["with its option wrapped", rows("› 1. Trust and", "     continue", "  2. Quit", "  enter continue · esc quit")],
    ["to open a folder restricted", codex.OPEN_RESTRICTED],
    ["to open an existing task", codex.OPEN_EXISTING],
    ["known by its heading alone", rows("  Folder access", "  /workspace/project", "", "› 1. Something new", "  2. Quit", "", "  enter continue · esc quit")],
  ])("is needs-trust %s, with no options", (_name, sample) => {
    for (const screen of both(sample)) {
      expect(reader.state(screen)).toBe("needs-trust");
      expect(reader.menuOptions(screen)).toEqual([]);
      expect(reader.typedText(screen)).toBe(UNREAD);
    }
  });

  it("is not seen in an answer with the same words above an input box", () => {
    const quoted = plainScreen(codex.TRUST).trimEnd().split("\n").map((row) => `  ${row}`);
    for (const screen of both(withBox(EMPTY_BOX, ...quoted))) expect(reader.state(screen)).toBe("running");
  });

});

describe("Klyro's checks of Codex's folder-trust prompt", () => {
  const FOLDER = "/srv/klyro-state/worktrees/some-owner/some-repository/1234";
  const CLONE = "/srv/klyro-state/repos/some-owner/some-repository";
  const SCREEN = plainScreen(codex.trustScreen({ folder: FOLDER, clone: CLONE }));
  const read = (screen: string, { folder = FOLDER, clone = CLONE as string | undefined, cursor = "trust" as "no" | "trust" } = {}) => reader.trust.read(screen, folder, "/home/owner", cursor, clone);
  const checks = (...args: Parameters<typeof read>) => [...new Set(read(...args).map(({ check }) => check))];
  const TRUST_ROW = "› 1. Trust and continue";
  const BACK_ROW = "  2. Back to Agent Command Center";
  /** SCREEN with one text replaced, which must be there. */
  const changed = (from: string, to: string, screen = SCREEN) => {
    expect(screen).toContain(from);
    return screen.replace(from, () => to);
  };

  it("pass on a worktree's prompt, wide and with every part wrapped, plain and styled", () => {
    for (const width of [200, 44, 38]) {
      const sample = codex.trustScreen({ folder: FOLDER, clone: CLONE, width });
      expect(plainScreen(sample).includes("⌃c quit"), String(width)).toBe(width !== 38);
      if (width < 200) for (const path of [FOLDER, CLONE]) expect(plainScreen(sample)).not.toContain(path);
      for (const screen of both(sample)) {
        expect(reader.state(screen)).toBe("needs-trust");
        expect(read(screen), String(width)).toEqual([]);
      }
    }
    for (const screen of both(codex.TRUST_WORKTREE)) expect(read(screen, { folder: "/srv/remote/project/nested", clone: "/srv/remote/project" })).toEqual([]);
  });

  it("pass for a folder without a clone and without the note", () => {
    const screen = codex.trustScreen({ folder: "/srv/managers/1" });
    expect(reader.trust.read(screen, "/srv/managers/1", "/home/owner", "trust")).toEqual([]);
  });

  it.each([
    ["another folder", changed(FOLDER, "/srv/elsewhere")],
    ["a folder below it", changed(FOLDER, `${FOLDER}/x`)],
    ["another clone", changed(`  ${CLONE}\n`, "  /srv/repos/other\n")],
    ["no note", plainScreen(codex.trustScreen({ folder: FOLDER }))],
    ["a note without its path", changed(`  ${CLONE}\n`, "")],
    ["a path cut in its middle", changed(FOLDER, "/srv/klyro-state/…/1234")],
    ["a path with a space more", changed(FOLDER, FOLDER.replace("some-owner", "some- owner"))],
    ["a path with a no-break space at its end", changed(FOLDER, `${FOLDER}\u00a0`)],
    ["a blank row in a path", changed(FOLDER, `${FOLDER.slice(0, 20)}\n\n  ${FOLDER.slice(20)}`)],
    ["a second heading", changed("  Folder access", "  Folder access\n  Folder access")],
    ["a second heading at the top", `  Folder access\n${SCREEN}`],
    ["a further sentence at the end of the text", changed("will be saved.", "will be saved. It covers more.")],
    ["a further row under the text", changed("will be saved.", "will be saved.\n\n  It covers more.")],
    ["a further sentence in the text", changed("Continue only", "It covers more. Continue only")],
    ["the error after a failed save", changed(`${BACK_ROW}\n`, `${BACK_ROW}\n\n${codex.TRUST_ERROR.join("\n")}\n`)],
    ["text below the key line", `${SCREEN.trimEnd()}\n  more\n`],
    ["another key line", changed("esc back", "esc leave")],
    ["no key line", changed("  enter continue · esc back · ⌃c quit", "")],
  ])("give (d) alone for %s", (_name, screen) => {
    expect(checks(screen)).toEqual(["d"]);
  });

  it("give (d) for a note when no clone is given, and for a space too few", () => {
    expect(SCREEN).toContain("Note:");
    expect(reader.trust.read(SCREEN, FOLDER, "/home/owner", "trust").map(({ check }) => check)).toEqual(["d"]);
    const spaced = FOLDER.replace("some-owner", "some- owner");
    expect(checks(SCREEN, { folder: spaced })).toEqual(["d"]);
  });

  it.each([
    ["a third option", changed(BACK_ROW, `${BACK_ROW}\n  3. Quit`)],
    ["swapped options", changed(`${TRUST_ROW}\n${BACK_ROW}`, "› 1. Back to Agent Command Center\n  2. Trust and continue")],
    ["the form with Quit", codex.TRUST],
    ["Open restricted", codex.OPEN_RESTRICTED],
    ["Open existing task", codex.OPEN_EXISTING],
    ["another menu above", `  1. One\n  2. Two\n${SCREEN}`],
    ["a cursor above", `› something\n${SCREEN}`],
    ["a menu's key line above", `  Press enter to confirm\n${SCREEN}`],
    ["a longer option", changed("Trust and continue", "Trust and continue always")],
  ])("give (f) for %s", (_name, screen) => {
    for (const s of both(screen)) expect(checks(s)).toContain("f");
  });

  it.each([
    ["on the second option", changed(`${TRUST_ROW}\n${BACK_ROW}`, "  1. Trust and continue\n› 2. Back to Agent Command Center")],
    ["on none", changed(TRUST_ROW, "  1. Trust and continue")],
    ["on both", changed(BACK_ROW, "› 2. Back to Agent Command Center")],
  ])("give (g) alone for the cursor %s", (_name, screen) => {
    expect(checks(screen)).toEqual(["g"]);
  });

  it("give (g) when the cursor is expected on the option that goes back, and none when it is there", () => {
    expect(checks(SCREEN, { cursor: "no" })).toEqual(["g"]);
    expect(read(changed(`${TRUST_ROW}\n${BACK_ROW}`, "  1. Trust and continue\n› 2. Back to Agent Command Center"), { cursor: "no" })).toEqual([]);
  });

  it("never repeat what the screen shows", () => {
    const marked = SCREEN.replaceAll("/srv/klyro-state", "/screen-only").replace("will be saved.", "screen-only").replace("Agent Command", "screen-only").replace("esc back", "screen-only");
    const problems = read(marked);
    expect(problems.length).toBeGreaterThan(2);
    for (const { text } of problems) expect(text).not.toContain("screen-only");
  });
});

describe("Codex's other screen text", () => {
  it("knows its usage limit, and not the warning before it", () => {
    for (const text of ["■ You've hit your usage limit.", "■ You\u2019ve hit your usage limit.", "■ Usage limit reached. Try again later.", "■ Your workspace is out of credits.", "■ You hit your spend cap."]) {
      expect(reader.usageLimit(text), text).toBe(true);
    }
    for (const text of ["Approaching rate limits", "All done."]) expect(reader.usageLimit(text), text).toBe(false);
  });

  it("knows its busy row, whatever the word, the key and the text after it", () => {
    for (const row of [
      "• Working (12s • esc to interrupt)",
      "• Working (12s • esc to interrupt) · 1 background terminal running · /ps to view",
      "Working (1m 02s • ctrl + c to interrupt)",
      `${dim("•")} Analyzing ${dim("(1h 02m 03s • esc to interrupt)")}`,
    ]) {
      expect(reader.statusLine(row), row).toBe(true);
    }
    for (const row of ["PASS test/a.test.ts (12s)", "• Working (12s)", "press esc to interrupt"]) expect(reader.statusLine(row), row).toBe(false);
  });

  it("never asks for a compaction", () => {
    expect(reader.compactAsk("context low, run /compact")).toBe(false);
  });
});

describe("messages Codex would not take as text", () => {
  const COMMAND = "Codex CLI takes a message that starts with `!` or `/` as a command of its own; start the message with a word";
  const CONTROL = "the message holds a control character, which Codex CLI could take as a key";

  it.each([
    ...["!ls", "/compact", " !ls", "\n/x", "/Users/x/file is wrong"].map((text) => [text, COMMAND] as const),
    ...["see \x1b[201~", "see \0", "see \x7f", "see \u009b"].map((text) => [text, CONTROL] as const),
    ...["see !ls", "ls /tmp", "one\n\ttwo\r\nthree", "Klyro: carry on"].map((text) => [text, undefined] as const),
  ])("answers for %j", (text, problem) => {
    expect(reader.messageProblem?.(text)).toBe(problem);
  });

  it.each<readonly [string, string]>([
    ...API_ERROR_WORDS.map((word) => ["carry-on", carryOnPrompt(word, 0)] as const),
    ["signed in, worker", signedInPrompt("worker")],
    ["signed in, manager", signedInPrompt("manager")],
    ["compaction done", COMPACT_DONE_LINE],
    ["checks", checksDoneLine("o/r#9")],
    ["review", reviewLine("o/r#9")],
    ["ticket", ticketDoneLine("o/r#3")],
    ["nudge", nudgeLine(20, "o/r#2", "working")],
    ["held finding, fix", findingFixText("2t2aze85fi6kj", "o/r#9", "finding-1")],
    ["held finding, stands", findingStandsText("2t2aze85fi6kj", "o/r#9", "ccccccc", "finding-1")],
    ["review finding", reviewFindingText("o/r#9", "ccccccc", 15)],
  ])("lets Klyro's own message through: %s", (_name, text) => {
    expect(reader.messageProblem?.(text)).toBeUndefined();
  });
});

describe("a turn of Codex that ended on an error", () => {
  const LIMIT = "■ You've hit your usage limit. Try again later.";
  const SIGN_IN = "■ Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.";
  /** The answer for a screen, the same plain, styled and without its blank rows. */
  const ended = (screen: string) => {
    const tail = plainScreen(screen).split("\n").filter((row) => row.trim() !== "").join("\n");
    const answers = [...both(screen), tail].map((s) => reader.endedTurn?.(s));
    expect(new Set(answers).size, screen).toBe(1);
    return answers[0];
  };

  it.each<readonly [string, string]>([
    ["the usage banner", codex.USAGE_BANNER],
    ["the usage banner on a narrow screen", codex.USAGE_BANNER_NARROW],
    ...["You've hit your usage limit", "You\u2019ve hit your usage limit", "Your workspace is out of credits", "You're out of credits", "You\u2019re out of credits", "You hit your spend cap", "Usage limit reached"].map(
      (text) => [text, withBox(EMPTY_BOX, sent("fix it"), "", `■ ${text}. More.`)] as const,
    ),
  ])("is at the usage limit with %s", (_name, screen) => {
    expect(ended(screen)).toBe("usage-limit");
  });

  it("is signed out with the error of a lost sign-in, on one row and broken after any word past its beginning", () => {
    expect(ended(withBox(EMPTY_BOX, SIGN_IN))).toBe("signed-out");
    const parts = SIGN_IN.split(" ");
    const beginning = "■ Your access token could not be refreshed".split(" ").length;
    for (let n = beginning; n < parts.length; n++) {
      expect(ended(withBox(EMPTY_BOX, parts.slice(0, n).join(" "), parts.slice(n).join(" "))), String(n)).toBe("signed-out");
    }
  });

  it.each<readonly [string, string]>([
    ["the words without the mark", withBox(EMPTY_BOX, LIMIT.slice(2), SIGN_IN.slice(2))],
    ["indented rows", withBox(EMPTY_BOX, `  ${LIMIT}`, `  ${SIGN_IN}`)],
    ["a sent message", withBox(EMPTY_BOX, sent(LIMIT), `  ${SIGN_IN}`)],
    ["the input box", withBox(box(LIMIT), "• All done.")],
    ["another error", withBox(EMPTY_BOX, "■ stream disconnected before completion")],
    ["an ordinary menu", codex.APPROVE_COMMAND],
    ["errors with a sent message below them", withBox(EMPTY_BOX, LIMIT, SIGN_IN, "", sent("go on"), "", "• On it.")],
    ["an empty screen", ""],
  ])("is not read from %s", (_name, screen) => {
    expect(ended(screen)).toBeUndefined();
  });

  it("goes by the last error, and by the banner before any", () => {
    expect(ended(withBox(EMPTY_BOX, LIMIT, "", SIGN_IN))).toBe("signed-out");
    expect(ended(withBox(EMPTY_BOX, SIGN_IN, "", LIMIT))).toBe("usage-limit");
    expect(ended(withBox(EMPTY_BOX, SIGN_IN, "", ...plainScreen(codex.USAGE_BANNER).split("\n").slice(0, 5)))).toBe("usage-limit");
  });

  it("counts an error with no marked row below it", () => {
    expect(ended(rows("• Working on it.", LIMIT))).toBe("usage-limit");
    expect(ended(rows(sent("fix it"), "", SIGN_IN))).toBe("signed-out");
  });
});

describe("Codex's peek", () => {
  const last = (screen: string) => reader.peek(screen).split("\n").at(-1);

  it("leaves the placeholder out of an empty box and says nothing is typed", () => {
    const out = reader.peek(withBox(EMPTY_BOX, "• All done."));
    expect(out).not.toContain(PLACEHOLDER);
    expect(out.split("\n").slice(0, 3)).toEqual(["• All done.", "", "›"]);
    expect(out.endsWith("\nInput box: nothing typed.")).toBe(true);
    expect(reader.peek(codex.USAGE_BANNER)).not.toContain(PLACEHOLDER);
  });

  it("says what else the box holds", () => {
    expect(last(codex.TYPED)).toBe("Input box: text typed and not sent.");
    expect(reader.peek(codex.TYPED)).toContain("› short");
    for (const screen of [codex.APPROVE_COMMAND, codex.MCP_APPROVAL, codex.USAGE_BANNER, codex.TRUST]) expect(last(screen)).toBe("Input box: shows a menu, not typed text.");
    for (const screen of ["All done.\n", ""]) expect(last(screen)).toBe("Input box: not found on this screen.");
  });

  it("ends with the same texts as Claude Code's reader", () => {
    expect(last(codex.EMPTY)).toBe(CLAUDE_CODE_SCREEN.peek(CLAUDE_EMPTY).split("\n").at(-1));
  });

  it("lets no escape sequence or control byte through", () => {
    const out = reader.peek(withBox(EMPTY_BOX, "\x1b]52;c;c2VjcmV0\x07a\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\", "\x1b[2Jb\x9b2Jc\x07\x08", "unfinished \x1b]0;title", bold("d")));
    expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    expect(out).not.toMatch(/c2VjcmV0|http|title/);
    expect(out).toContain("alink");
  });
});

it("reads a row of 100,000 characters in linear time", () => {
  const long = ["(", "(1 ", "(1 • a", "(1 • a to interrupt", " ", "enter ", "a number ", "\u001b[2m", "\u001b]", "1. ", "› ", "you've hit your ", "■ You've hit your ", "■ Usage limit reached\n", "Would you like to "].flatMap((part) => {
    const row = part.repeat(Math.ceil(100_000 / part.length));
    return [row, `› 1. ${row}\n${row}\n  enter select`];
  });
  for (const screen of long) {
    const took = fastest(() => {
      reader.typedText(screen);
      reader.menuOptions(screen);
      reader.peek(screen);
      reader.permissionPrompt(screen);
      reader.usageLimit(screen);
      reader.endedTurn?.(screen);
      reader.messageProblem?.(screen);
      reader.statusLine(screen);
      reader.trust.read(screen, "/workspace/project", "/home/owner", "trust", "/workspace");
    });
    expect(took, JSON.stringify(screen.slice(0, 20))).toBeLessThan(1_000);
  }
});

describe("styledText", () => {
  it("gives each piece its dim flag and foreground palette index, across rows", () => {
    const pieces = [...styledText("a\x1b[2;38;5;240mb\nc\x1b[22;31md\x1b[95me\x1b[38;2;2;2;2mf\x1b[38:5:7mg\x1b[48;5;2mh\x1b[39mi\x1b[0mj")];
    expect(pieces).toEqual([
      { text: "a", dim: false, foreground: undefined },
      { text: "b\nc", dim: true, foreground: 240 },
      { text: "d", dim: false, foreground: 1 },
      { text: "e", dim: false, foreground: 13 },
      { text: "f", dim: false, foreground: undefined },
      { text: "g", dim: false, foreground: 7 },
      { text: "h", dim: false, foreground: 7 },
      { text: "i", dim: false, foreground: undefined },
      { text: "j", dim: false, foreground: undefined },
    ]);
  });
});

describe("the codex runtime's reader", () => {
  it("is Codex's own, and the default stays Claude Code's", () => {
    const config = parseConfig({ runtimes: { cx: { kind: "codex" } } });
    expect(resolveRuntime(config, "cx").screen).toBe(reader);
    expect(DEFAULT_SCREEN_READER).toBe(CLAUDE_CODE_SCREEN);
  });
});

describe("the session service with Codex's reader", () => {
  const NAME = "klyro-worker-o-r-2-abcdef";

  /** A service over one idle worker whose tmux shows `screen`; a capture without styles gets it plain. `keys` holds all that was typed or pressed. */
  async function setup(screen: string) {
    const stateDir = await tempDir();
    const cwd = join(stateDir, "work");
    await mkdir(cwd);
    const clock = new FakeClock();
    const startedAt = new Date(clock.now() - 60_000).toISOString();
    const registry = new SessionRegistry(join(stateDir, "sessions.json"), { clock });
    await registry.put({ name: NAME, role: "worker", ref: "o/r#2", cwd, startedAt });
    const keys: string[] = [];
    const press = async (_name: string, key: string) => void keys.push(key);
    const tmux: TmuxHost = {
      newSession: async () => {},
      list: async () => [{ name: NAME, alive: true, createdAt: "" }],
      send: press,
      sendKey: press,
      sendNamedKey: press,
      capture: async (_name, _lines, options) => (options?.styles === true ? screen : plainScreen(screen)),
      kill: async () => true,
      attachCommand: () => [],
    };
    const svc = new SessionService({
      tmux,
      workspaces: { ensureWorktree: async () => ({ repoDir: "", path: "", branch: "" }), removeWorktree: async () => {} },
      registry,
      config: parseConfig({}),
      stateDir,
      clock,
      env: {},
      home: stateDir,
      screens: () => ({ reader, runtimeName: "Codex CLI", kind: "codex" }),
    });
    return { svc, keys, cwd, startedAt, stateDir, clock };
  }

  /** The same with an activity record that says the session is idle. */
  async function idle(screen: string) {
    const made = await setup(screen);
    await recordActivity(made.stateDir, NAME, { event: "stop" }, made.clock.now());
    return made;
  }

  it("types /compact on an empty box", async () => {
    const { svc, keys } = await idle(codex.EMPTY);
    await svc.compact(NAME);
    expect(keys).toEqual(["/compact"]);
  });

  it.each([
    ["a menu", codex.APPROVE_COMMAND, /needs-attention/],
    ["typed text", codex.TYPED, /text typed/],
    ["a screen that cannot be read", "All done.\n", /text typed/],
  ])("types nothing for compact on %s", async (_name, screen, error) => {
    const { svc, keys } = await idle(screen);
    await expect(svc.compact(NAME)).rejects.toThrow(error);
    expect(keys).toEqual([]);
  });

  it("presses the digit of an ordinary menu, and nothing on look-alikes, the banner or the trust prompt", async () => {
    const menu = await setup(codex.APPROVE_COMMAND);
    await menu.svc.choose(NAME, 1);
    expect(menu.keys).toEqual(["1"]);
    for (const [screen, error] of [
      [LOOK_ALIKES, /shows no menu/],
      [codex.USAGE_BANNER, /shows no menu/],
      [codex.TRUST, /only the owner answers that/],
      [codex.TRUST_NO_HEADING, /only the owner answers that/],
    ] as const) {
      const { svc, keys } = await setup(screen);
      await expect(svc.choose(NAME, 1)).rejects.toThrow(error);
      expect(keys).toEqual([]);
    }
  });

});
