import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { CLAUDE_CODE_SCREEN } from "../src/runtimes/claude-code/screen.js";
import { DEFAULT_SCREEN_READER, resolveRuntime } from "../src/runtimes/index.js";
import { OPENCODE_SCREEN as reader } from "../src/runtimes/opencode/screen.js";
import { recordActivity } from "../src/sessions/activity.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { plainScreen } from "../src/sessions/screen-redact.js";
import { SessionService, type TmuxHost } from "../src/sessions/service.js";
import { EMPTY_SCREEN as CLAUDE_EMPTY } from "./fixtures/claude-code/screens-2.1.346.js";
import { EMPTY as CODEX_EMPTY } from "./fixtures/codex/screens-0.180.0.js";
import * as oc from "./fixtures/opencode/screens-2.6.7.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { expectFast, FakeClock, tempDir } from "./helpers.js";
import { MINIMAL_ENTRIES } from "./runtime-names.js";

const UNREAD = "unread input";
const MENU = "Input box: shows a menu, not typed text.";
/** A sample plain and styled, as the two kinds of capture give it. */
const both = (screen: string) => [plainScreen(screen), screen];
/** The screen with the empty box under one row of an answer. */
const under = (...above: readonly string[]) => oc.session(oc.box(), ...above);
/** The last column of the box in a sample of 80 columns. */
const LAST = 77;

const EMPTY_BOXES: readonly (readonly [string, string])[] = [
  ["after a finished answer", oc.EMPTY],
  ["while the agent works", oc.BUSY],
  ["on 40 columns", oc.NARROW],
  ["with session tabs at the left above it", oc.RAIL],
  ...[LAST, LAST - 1].flatMap((last) => [
    [`below wide characters up to column ${last}`, under(oc.answerRow(oc.WIDE, oc.WIDE_CELLS, last))] as const,
    [`below a flag and a joined emoji up to column ${last}`, under(oc.answerRow(oc.EMOJI, oc.EMOJI_CELLS, last))] as const,
  ]),
  ["below combining marks up to its last column", under(oc.answerRow("e\u0301".repeat(9), 9, LAST))],
  ["below a numbered list", under("     1. first", "     2. second")],
  ["below the words of the busy row", under("     Press esc interrupt to stop it.")],
];

const DIALOGS: readonly (readonly [string, string])[] = ["esc", "esc close", "esc/enter"].flatMap((close) => [
  [`a dialog with ${close}`, oc.dialog(close)] as const,
  [`a dialog with ${close} and text right of it`, oc.dialog(close, "  behind")] as const,
]);
const FORMS: readonly (readonly [string, string])[] = [
  ["a form with numbered choices", oc.FORM],
  ["a form without choices", oc.TEXT_FORM],
];
const PERMISSIONS: readonly (readonly [string, string])[] = [
  ["a permission question", oc.PERMISSION],
  ["its second stage", oc.PERMISSION_REJECT],
];
const OPEN: readonly (readonly [string, string])[] = [
  ...DIALOGS,
  ...FORMS,
  ...PERMISSIONS,
  ["the search bar", oc.SEARCH],
  ["a missing location", oc.NO_LOCATION],
  ["a lost connection", oc.DISCONNECTED],
  ["a restart", oc.RESTARTING],
];

const NOT_EMPTY: readonly (readonly [string, string])[] = [
  ["a typed word", oc.TYPED],
  ["text in the first blank row", oc.TEXT_ABOVE_INPUT],
  ["text in the third row", oc.TEXT_BELOW_INPUT],
  ["a second typed row under an empty first one", oc.SECOND_ROW],
  ["shell mode", oc.SHELL],
  ["a blank agent row", oc.BLANK_AGENT],
  ["an edge of spaces", oc.TRANSPARENT],
  ["a sidebar", oc.SIDEBAR],
  ["a sidebar on the top rows", oc.SIDEBAR_TOP],
  ["a terminal", oc.TERMINAL],
  ["a terminal with text on the top rows", oc.TERMINAL_TOP],
  ["a terminal's prompt beside wide characters", oc.WIDE_BESIDE_TERMINAL],
  // Each of these is one grapheme, or symbols that are wide in a later Unicode only.
  ["a terminal's prompt beside a run of Hangul consonants", oc.terminalBeside("\u1100".repeat(30), 60)],
  ["a terminal's prompt beside a long chain of joined emoji", oc.terminalBeside("\u{1f469}\u200d".repeat(30), 60)],
  ["a terminal's prompt beside Katakana with half-width marks", oc.terminalBeside("\u30ab\uff9e".repeat(20), 60)],
  ["a terminal's prompt beside symbols of the I Ching", oc.terminalBeside("\u268f".repeat(30), 60)],
  ["session tabs beside the box", oc.RAIL_BESIDE_BOX],
  ["session tabs on the row above the box", oc.RAIL_ABOVE_BOX],
  ["the box at the top of the screen", oc.ONLY_BOX],
  ["the list of commands", oc.COMMANDS],
  ["the list of commands without a match", oc.NO_COMMANDS],
  ["a row under the footer", oc.session([...oc.box(), "  more"])],
  ["a border in the footer", oc.session(oc.box({ footer: "  ┃" }))],
  ["no footer", oc.session(oc.box({ footer: "" }))],
  ...[
    ["wide characters", oc.WIDE, oc.WIDE_CELLS] as const,
    ["a flag and a joined emoji", oc.EMOJI, oc.EMOJI_CELLS] as const,
    ["a heart and a keycap drawn as emoji", "\u2764\ufe0f1\ufe0f\u20e3", 4] as const,
    ["digits with the emoji selector", "1\ufe0f2\ufe0f", 4] as const,
    ["a cluster of two letters", "\u0915\u094d\u0937", 2] as const,
  ].map(([name, text, cells]) => [`${name} one column past the box`, under(oc.answerRow(text, cells, LAST + 1))] as const),
  ...Object.entries(oc.DRAWN).map(([name, screen]) => [`a drawn box above ${name}`, screen] as const),
  ["an empty screen", ""],
  ["Claude Code's empty box", CLAUDE_EMPTY],
  ["Codex's empty box", CODEX_EMPTY],
];

describe("OpenCode's input box", () => {
  it.each(EMPTY_BOXES)("is empty %s", (_name, sample) => {
    for (const screen of both(sample)) {
      expect(reader.typedText(screen)).toBeUndefined();
      expect(reader.boxFound(screen)).toBe(true);
      expect(reader.state(screen)).toBe("running");
      expect(reader.boxShowsMenu(screen)).toBe(false);
    }
  });

  it.each([...NOT_EMPTY, ...OPEN])("is not proven empty by %s, and the screen's text is not returned", (_name, sample) => {
    for (const screen of both(sample)) expect(reader.typedText(screen)).toBe(UNREAD);
  });

  it("the samples of a side terminal hold what they are for", () => {
    const prompt = plainScreen(oc.WIDE_BESIDE_TERMINAL).split("\n")[0]?.indexOf("$") ?? -1;
    expect(prompt).toBeGreaterThan(2);
    expect(prompt).toBeLessThan(LAST);
    expect(plainScreen(oc.TERMINAL_TOP).split("\n").slice(3)).toEqual(plainScreen(oc.EMPTY).split("\n").slice(3));
  });

  it.each([
    ["typed text", oc.TYPED, true],
    ["shell mode", oc.SHELL, true],
    ["session tabs beside it", oc.RAIL_BESIDE_BOX, true],
    ["a dialog above it", oc.DIALOG, true],
    ["an edge of spaces", oc.TRANSPARENT, false],
    ["a permission question", oc.PERMISSION, false],
    ["a form", oc.FORM, false],
    ["an edge with no border above it", oc.rows("  Done.", oc.edge()), false],
    ["an edge of 9 blocks", oc.rows(oc.bar(), oc.edge(9)), false],
    ["an edge with text left of it", oc.rows(oc.bar(), `a ${oc.edge(20, "")}`), false],
    ["an empty screen", "", false],
    ["Claude Code's screen", CLAUDE_EMPTY, false],
  ])("is found or not with %s", (_name, sample, found) => {
    for (const screen of both(sample)) expect(reader.boxFound(screen)).toBe(found);
  });
});

describe("what is open on OpenCode's screen", () => {
  it.each(OPEN)("is a menu without options: %s", (_name, sample) => {
    for (const screen of both(sample)) {
      expect(reader.state(screen)).toBe("menu");
      expect(reader.boxShowsMenu(screen)).toBe(true);
      expect(reader.menuOptions(screen)).toEqual([]);
    }
  });

  it.each(["esc", "esc close", "esc dismiss", "esc cancel", "esc/enter"])("goes by %s only when it is set apart", (key) => {
    for (const row of [key, `  ${key}`, `a  ${key}`, `a  ${key}  b`]) expect(reader.state(row), row).toBe("menu");
    for (const row of [`a ${key}`, `a  ${key} b`, `a  ${key}s`, `press ${key} now`]) expect(reader.state(row), row).toBe("running");
  });

  it("is nothing on the other samples", () => {
    for (const [name, screen] of NOT_EMPTY.filter(([name]) => !/form|permission/.test(name))) expect(reader.state(screen), name).toBe("running");
  });
});

describe("OpenCode's own texts", () => {
  it("are a permission question by its two titles", () => {
    for (const [, sample] of PERMISSIONS) for (const screen of both(sample)) expect(reader.permissionPrompt(screen)).toBe(true);
    for (const screen of ["Permission required", "△ Session location unavailable", "△ Permission", oc.FORM]) expect(reader.permissionPrompt(screen), screen).toBe(false);
  });

  it("are the busy row by its key", () => {
    for (const line of ["   ⠹ esc interrupt", "  esc again to interrupt", "\x1b[1mesc \x1b[2minterrupt\x1b[0m"]) expect(reader.statusLine(line), line).toBe(true);
    for (const line of ["  interrupt", "  esc close", "  esc to stop, or interrupt", "  ~/project:main"]) expect(reader.statusLine(line), line).toBe(false);
  });

  it("are the usage limit by the free messages or the plan's limit on one row", () => {
    for (const tail of ["You've used today's free messages.", "You\u2019ve used today\u2019s free messages", "a\n  OpenCode Go weekly limit reached", "OpenCode limit reached"]) expect(reader.usageLimit(tail), tail).toBe(true);
    for (const tail of ["You've used 3 free messages", "limit reached", "limit reached in OpenCode", "OpenCode\nlimit reached", "OpenCode Go limit"]) expect(reader.usageLimit(tail), tail).toBe(false);
  });

  it("never ask for a compaction or for trust in a folder", () => {
    for (const [name, screen] of [...EMPTY_BOXES, ...NOT_EMPTY, ...OPEN]) {
      expect(reader.compactAsk(screen), name).toBe(false);
      expect(reader.state(screen), name).not.toBe("needs-trust");
    }
    expect(reader.trust.read(oc.EMPTY, "/workspace/project", "/home/owner", "no")).toEqual([{ check: "d", text: "(d) OpenCode 2.6.7 asks for no trust in a folder" }]);
  });
});

describe("messages OpenCode would not take as text", () => {
  it.each([
    ...["/compact", "!ls", " /x", "\n!x"].map((text) => [text, /starts with `\/` or `!`/] as const),
    ...["@src/a.ts is wrong", "see @src/a.ts", "see\n@a"].map((text) => [text, /an `@`/] as const),
    ...["see \x1b[201~", "see \0", "see \x7f", "see \u009b"].map((text) => [text, /control character/] as const),
  ])("refuses %j without quoting it", (text, words) => {
    const problem = reader.messageProblem?.(text);
    expect(problem).toMatch(words);
    expect(problem).not.toContain(text.trim());
  });

  it.each(["see !ls", "ls /tmp", "write to a@b.example", "one\n\ttwo\r\nthree", "Klyro: carry on"])("lets %j through", (text) => {
    expect(reader.messageProblem?.(text)).toBeUndefined();
  });
});

describe("OpenCode's peek", () => {
  const last = (screen: string) => reader.peek(screen).split("\n").at(-1);

  it("says what the box holds", () => {
    expect(last(oc.EMPTY)).toBe("Input box: nothing typed.");
    expect(last(oc.TYPED)).toBe("Input box: text typed and not sent.");
    for (const [name, screen] of OPEN) expect(last(screen), name).toBe(MENU);
    for (const screen of ["All done.\n", "", oc.TRANSPARENT]) expect(last(screen)).toBe("Input box: not found on this screen.");
    expect(reader.peek(oc.TYPED)).toContain("┃  drop the table");
  });

  it("lets no escape sequence or control byte through", () => {
    const out = reader.peek(under("\x1b]52;c;c2VjcmV0\x07a\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\", "\x1b[2Jb\x9b2Jc\x07\x08", "unfinished \x1b]0;title"));
    expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    expect(out).not.toMatch(/c2VjcmV0|http|title/);
    expect(out).toContain("alink");
  });
});

it.each([
  " ", "esc ", "  esc", "esc  close", "┃", "╹", "▀", "╹▀▀▀▀▀▀▀▀▀▀", "△ ", "△ Permission ", "Connection ", "esc again to ", "You've used today's ", "OpenCode ", "limit reached ",
  "@", " @", "/", "漢", "e\u0301", "\u0301", "\u200d", oc.EMOJI, "\u{1f469}\u200d", "\x1b[2m", "\x1b]",
])("reads a row of 100,000 characters of %j within a second", (part) => {
  const row = part.repeat(Math.ceil(100_000 / part.length));
  for (const screen of [row, oc.session(oc.box(), row), `${row}\n${oc.edge()}`]) {
    expectFast(() => {
      reader.typedText(screen);
      reader.boxFound(screen);
      reader.state(screen);
      reader.peek(screen);
      reader.permissionPrompt(screen);
      reader.usageLimit(screen);
      reader.statusLine(screen);
      reader.messageProblem?.(screen);
    });
  }
});

describe("the opencode runtime's reader", () => {
  it("is OpenCode's own, and the default stays Claude Code's", () => {
    const config = parseConfig({ runtimes: { oc: MINIMAL_ENTRIES.opencode } });
    expect(resolveRuntime(config, "oc", { secrets: new FakeSecretStore() }).screen).toBe(reader);
    expect(DEFAULT_SCREEN_READER).toBe(CLAUDE_CODE_SCREEN);
  });
});

describe("the session service with OpenCode's reader", () => {
  const NAME = "klyro-worker-o-r-2-abcdef";

  /** A service over one idle worker whose tmux shows `screen`; a capture without styles gets it plain. `keys` holds all that was typed or pressed. */
  async function setup(screen: string) {
    const stateDir = await tempDir();
    const cwd = join(stateDir, "work");
    await mkdir(cwd);
    const clock = new FakeClock();
    const registry = new SessionRegistry(join(stateDir, "sessions.json"), { clock });
    await registry.put({ name: NAME, role: "worker", ref: "o/r#2", cwd, startedAt: new Date(clock.now() - 60_000).toISOString() });
    await recordActivity(stateDir, NAME, { event: "stop" }, clock.now());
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
      screens: () => ({ reader, runtimeName: "OpenCode", kind: "opencode" }),
    });
    return { svc, keys };
  }

  it("types a plain message and /compact into the empty box", async () => {
    const { svc, keys } = await setup(oc.EMPTY);
    await svc.send(NAME, "go on");
    await svc.compact(NAME);
    expect(keys).toEqual(["go on", "/compact"]);
  });

  it.each([
    ["typed text", oc.TYPED, /text typed in its input box/],
    ["shell mode", oc.SHELL, /text typed in its input box/],
    ["a side terminal", oc.TERMINAL_TOP, /text typed in its input box/],
    ["an empty screen", "", /text typed in its input box/],
    ["a dialog", oc.DIALOG, /needs-attention/],
    ["a permission question", oc.PERMISSION, /needs-attention/],
  ])("types nothing on %s", async (_name, screen, refusal) => {
    const { svc, keys } = await setup(screen);
    await expect(svc.compact(NAME)).rejects.toThrow(refusal);
    await expect(svc.send(NAME, "go on")).rejects.toThrow();
    expect(keys).toEqual([]);
  });

  it.each(["/compact", "!ls"])("types no message that is a command: %s", async (text) => {
    const { svc, keys } = await setup(oc.EMPTY);
    await expect(svc.send(NAME, text)).rejects.toThrow(/as a command/);
    expect(keys).toEqual([]);
  });

  it.each([["a dialog", oc.DIALOG] as const, ...PERMISSIONS, ...FORMS])("chooses nothing on %s", async (_name, screen) => {
    const { svc, keys } = await setup(screen);
    await expect(svc.choose(NAME, 1)).rejects.toThrow(/shows no menu/);
    expect(keys).toEqual([]);
  });
});
