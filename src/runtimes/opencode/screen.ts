/**
 * Reading an OpenCode session's screen: its input box, what is open over it or
 * in its place, its busy row and its limits. Written from OpenCode's source at
 * v2.6.7 (`packages/tui`); no real OpenCode has drawn a screen for it.
 *
 * It holds back when unsure: only a screen that shows the whole layout of an
 * empty input box reads as nothing typed. Every other screen reads as typed
 * text, so Klyro types nothing into it. It goes by plain text alone.
 *
 * One case plain text cannot tell: a terminal open at the right of the box with
 * nothing at all on it, its prompt included, looks like no terminal. When it has
 * the keys, a message would run in its shell. Only a person in the window opens
 * one; whatever starts a session on OpenCode has to rule it out first.
 */

import { INPUT_BOX, plainScreen, printable, screenRows } from "../../sessions/screen-redact.js";
import type { ScreenReader } from "../types.js";
import { OPENCODE_SOURCE_VERSION } from "./preview.js";

/** What `typedText` returns for every box not proven empty: a fixed text, never the screen's own. */
const UNREAD = "unread input";

const BORDER = "┃";
/** The input box's lower edge, with nothing but spaces left of it. */
const EDGE = /^( *)╹▀{10,}/;
/** An empty box's rows above its edge: a blank one, the input, a blank one and the agent row. */
const BOX_ROWS = 4;
/** The agent row's first word in shell mode, where a message would run as a command. */
const SHELL_MODE = /^ *Shell(?![\p{L}\p{N}_])/u;

/** The key that closes a dialog, a form, the search bar or a panel, set apart by spaces. Read on a row without the spaces at its ends. */
const CLOSE_KEY = /(?:^| {2})esc(?: close| dismiss| cancel|\/enter)?(?= {2}|$)/;
/** The titles of a permission question's two stages. */
const PERMISSION_TITLE = /△ (?:Permission required|Reject permission)/;
const BLOCKED = /Connection lost|Restarting service|Session location unavailable/;
const BUSY = /esc (?:again to )?interrupt/;
const FREE_LIMIT = /You['\u2019]ve used today['\u2019]s free messages/;

/** A message OpenCode takes as one of its own commands (`/`) or as a shell command (`!`). */
const COMMAND_MESSAGE = /^\s*[!/]/;
/** An `@` that opens OpenCode's list of files and agents. */
const MENTION = /(?:^|\s)@/;
/** A control character other than a tab, a line feed or a carriage return. */
const CONTROL = /[^\P{Cc}\t\n\r]/u;

const GRAPHEMES = new Intl.Segmenter("en", { granularity: "grapheme" });
/** One emoji or flag as Unicode lists them, also of several code points: two cells as a whole. */
const LISTED_EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v"); // No literal: the build targets a language version without the flag.
/**
 * Every code point that can take two cells: emoji, symbols that became wide in
 * a later Unicode, and East Asian text, punctuation and full-width forms, by
 * block. Private-use characters, whose width is the font's, count too.
 */
const WIDE =
  /[\p{Extended_Pictographic}\p{Regional_Indicator}\u1100-\u11ff\u2329\u232a\u2600-\u27bf\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe10-\ufe1f\ufe30-\ufe6f\uff00-\uffef\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{1d300}-\u{1d37f}\u{1f000}-\u{1faff}\u{20000}-\u{3fffd}\p{Co}]/u;
/** What takes no cell of its own: combining marks and joiners, but for the selector that makes a character an emoji, and so wider. */
const NO_CELL = /(?!\ufe0f)[\p{Mn}\p{Me}\p{Cf}]/u;

/**
 * The terminal cells a grapheme takes. Where that is uncertain it is the larger
 * number: text then seems further right, which can only lead to typing nothing.
 * So a cluster that is no listed emoji counts each of its code points, since a
 * terminal may draw them apart.
 */
function cellsOf(grapheme: string): number {
  if (grapheme.length === 1 && grapheme >= " " && grapheme <= "~") return 1;
  if (LISTED_EMOJI.test(grapheme)) return 2;
  let cells = 0;
  for (const point of grapheme) if (!NO_CELL.test(point)) cells += WIDE.test(point) ? 2 : 1;
  return Math.max(1, cells);
}

/** The grapheme that covers the cell `column`, or undefined when the row ends before it. */
function graphemeAt(row: string, column: number): string | undefined {
  let end = 0;
  for (const { segment } of GRAPHEMES.segment(row)) {
    end += cellsOf(segment);
    if (end > column) return segment;
  }
  return undefined;
}

/** Whether a row holds anything but spaces. Any other white space counts as something. */
const holdsText = (row: string): boolean => /[^ ]/.test(row);

/** A row without the spaces at its ends. */
function trimmed(row: string): string {
  let start = 0;
  let end = row.length;
  while (start < end && row[start] === " ") start++;
  while (end > start && row[end - 1] === " ") end--;
  return row.slice(start, end);
}

/** Whether anything stands right of the cell `column`. */
function standsRightOf(row: string, column: number): boolean {
  let end = row.length;
  while (end > 0 && row[end - 1] === " ") end--;
  // No character takes more than two cells, so a short row needs no count.
  return end * 2 > column + 1 && graphemeAt(row.slice(0, end), column + 1) !== undefined;
}

/** Where the input box's lower edge stands: its row, the border's column and the box's last column. Only spaces stand left of it, so cells and string indexes agree there. */
interface Edge {
  readonly at: number;
  readonly left: number;
  readonly right: number;
}

/** The last row that is a lower edge. */
function findEdge(rows: readonly string[]): Edge | undefined {
  for (let at = rows.length - 1; at >= 0; at--) {
    const match = EDGE.exec(rows[at] ?? "");
    if (match !== null) return { at, left: (match[1] ?? "").length, right: match[0].length - 1 };
  }
  return undefined;
}

/** Whether the screen shows an empty input box: every part of its layout, and nothing beside it or below its footer. */
function showsEmptyBox(rows: readonly string[], { at, left, right }: Edge): boolean {
  const first = at - BOX_ROWS;
  if (first < 1) return false;
  // The row above the box: a border there is a second typed row, or a list of commands or files.
  const above = rows[first - 1] ?? "";
  if (holdsText(above.slice(0, left)) || above[left] === BORDER) return false;
  for (let i = first; i < at; i++) {
    const row = rows[i] ?? "";
    if (holdsText(row.slice(0, left)) || row[left] !== BORDER) return false;
    const inside = row.slice(left + 1);
    if (i < at - 1 ? holdsText(inside) : !holdsText(inside) || SHELL_MODE.test(inside)) return false;
  }
  // The footer is the last row, so a box drawn in an answer never counts: the real one stands below it.
  const footer = rows[at + 1];
  if (footer === undefined || at + 2 !== rows.length || /[┃╹]/.test(footer)) return false;
  // A side terminal can have text on the screen's top rows alone.
  return !rows.some((row) => standsRightOf(row, right));
}

/** One reading of a screen, which every function of the reader below works from. */
interface Reading {
  readonly rows: readonly string[];
  /** Whether a dialog, a form, a question or another overlay is open. */
  readonly open: boolean;
  readonly boxFound: boolean;
  /** Whether the screen proves that the input box is empty. */
  readonly empty: boolean;
}

function read(screen: string): Reading {
  const rows = screenRows(plainScreen(screen));
  const open = rows.some((row) => CLOSE_KEY.test(trimmed(row)) || BLOCKED.test(row) || PERMISSION_TITLE.test(row));
  const edge = findEdge(rows);
  return {
    rows,
    open,
    boxFound: edge !== undefined && graphemeAt(rows[edge.at - 1] ?? "", edge.left) === BORDER,
    empty: !open && edge !== undefined && showsEmptyBox(rows, edge),
  };
}

function peek(screen: string): string {
  const { rows, open, boxFound, empty } = read(screen);
  let verdict: string;
  if (open) verdict = INPUT_BOX.menu;
  else if (!boxFound) verdict = INPUT_BOX.notFound;
  else verdict = empty ? INPUT_BOX.empty : INPUT_BOX.typed;
  return [...rows.map(printable), verdict].join("\n");
}

/** Whether one row names an OpenCode plan and then its limit. */
function planLimit(row: string): boolean {
  const name = row.indexOf("OpenCode");
  return name !== -1 && row.includes("limit reached", name);
}

function messageProblem(text: string): string | undefined {
  if (COMMAND_MESSAGE.test(text)) return "OpenCode takes a message that starts with `/` or `!` as a command; start the message with a word";
  if (MENTION.test(text)) return "OpenCode opens a list of files and agents for an `@` at the start of a word; write the name without it";
  if (CONTROL.test(text)) return "the message holds a control character, which OpenCode could take as a key";
  return undefined;
}

/** OpenCode's screen reader. */
export const OPENCODE_SCREEN: ScreenReader = {
  state: (screen) => (read(screen).open ? "menu" : "running"),
  // A permission question takes no digits, and no session answers a form of OpenCode through Klyro.
  menuOptions: () => [],
  typedText: (screen) => (read(screen).empty ? undefined : UNREAD),
  boxFound: (screen) => read(screen).boxFound,
  boxShowsMenu: (screen) => read(screen).open,
  peek,
  permissionPrompt: (bottom) => PERMISSION_TITLE.test(plainScreen(bottom)),
  usageLimit: (tail) => screenRows(plainScreen(tail)).some((row) => FREE_LIMIT.test(row) || planLimit(row)),
  // OpenCode compacts by itself and never asks for it.
  compactAsk: () => false,
  statusLine: (line) => BUSY.test(plainScreen(line)),
  messageProblem,
  // OpenCode has no folder-trust prompt: `state` never says `needs-trust`, and nothing uses the members after `read`.
  trust: {
    read: () => [{ check: "d", text: `(d) OpenCode ${OPENCODE_SOURCE_VERSION} asks for no trust in a folder` }],
    option: "Trust",
    noOption: "No",
    startsOn: "no",
    projectConfig: [],
    keys: { toTrust: "Down", confirm: "Enter" },
  },
};
