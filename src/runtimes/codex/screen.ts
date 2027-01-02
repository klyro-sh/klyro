/**
 * Reading a Codex CLI session's screen: its input box, the menu at its bottom
 * (an approval, a question, the usage banner or the folder-trust prompt), its
 * busy row and the errors that end a turn. Read from Codex's source at 0.180.0, not
 * from a running Codex.
 *
 * It holds back when unsure: only a screen that proves the input box empty,
 * by its placeholder drawn dim, reads as nothing typed. Every other screen
 * reads as typed text, so Klyro types nothing into it.
 */

import { INPUT_BOX, plainScreen, printable, styledText } from "../../sessions/screen-redact.js";
import { SESSION_KIND_NAMES } from "../choices.js";
import type { EndedTurn, ScreenReader, ScreenState, TrustProblem } from "../types.js";
import { CODEX_PROJECT_CONFIG } from "./project-config.js";

/** What Codex shows, dim, in an input box that holds no text. */
const PLACEHOLDER = "Ask Codex to do anything";
/** What `typedText` returns for every box not proven empty: a fixed text, never the screen's own. */
const UNREAD = "unread input";
/** How many rows from the bottom are read. */
const BOTTOM_ROWS = 25;

/** The input box's or a sent message's mark, in the first column. `!` is shell mode, `»` the Ultra effort. */
const MARK = /^[›»!](?: |$)/;
/** A menu's option row: spaces, the `›` cursor on the selected one, a number, a dot and a space. */
const OPTION = /^( *(› *)?)(\d{1,2})\. /;
const CONFIRM_KEY = /\b(?:enter|a number)\b/i;
const CONFIRM_WORD = /\b(?:confirm|select|continue|submit|choose)\b/i;
const LEAVE_KEY = /\besc\b/i;
const LEAVE_WORD = /\b(?:cancel|back|quit|dismiss)\b/i;
/**
 * The key line of the usage banner, the one menu shown above an input box: a
 * row that starts with the first text, or holds the second anywhere, since a
 * narrow terminal wraps it onto a row of its own.
 */
const BANNER_KEYS = /(?:^\s*press a number to choose)|(?:\btype to continue\b)/i;

const TRUST_HEADING = "Folder access";
const TRUST_OPTION = "Trust and continue";
const NO_TRUST_OPTION = "Back to Agent Command Center";
/** Shown for a folder that is not the root of the main checkout, with that root under it. */
const TRUST_NOTE = "Note: You\u2019re in a subdirectory of a Git project. Trusting will apply to the repository root:";
const TRUST_TEXT =
  "Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code automatically, even without a model request. Continue only if you trust these files. Your trust decision will be saved.";
const TRUST_KEYS = ["enter continue \u00b7 esc back", "enter continue \u00b7 esc back \u00b7 \u2303c quit"];
/** The trust prompt's two option rows, in order and without the cursor. */
const TRUST_ROWS = [`1. ${TRUST_OPTION}`, `2. ${NO_TRUST_OPTION}`];
/** The first options of the folder-access screens: trust it, open it without trust, open a task that was trusted before. */
const TRUST_OPTIONS = [TRUST_OPTION, "Open restricted", "Open existing task"];

const PERMISSION_TITLE =
  /Would you like to (?:run the following command\?|make the following edits\?|grant these permissions\?|send input to)|Do you want to approve network access to/;
const USAGE_LIMIT = /you['\u2019]ve hit your usage limit|usage limit reached|out of credits|you hit your spend cap/i;
/**
 * The first row of the error of a failed turn, as Codex's history draws it: `■ `
 * in the first column, then the error's text. Its further rows have no mark.
 */
const LIMIT_ERROR =
  /^■ (?:You['\u2019]ve hit your usage limit|Your workspace is out of credits|You['\u2019]re out of credits|You hit your spend cap|Usage limit reached)/;
/** How all five errors for a lost sign-in in Codex's `login/src/auth/manager.rs` start. */
const SIGN_IN_ERROR = /^■ Your access token could not be refreshed/;

/** A message Codex takes as a shell command (`!`) or as one of its own commands (`/`). */
const COMMAND_MESSAGE = /^\s*[!/]/;
/** A control character other than a tab, a line feed or a carriage return. */
const CONTROL = /[^\P{Cc}\t\n\r]/u;
/** The busy row's `(12s • esc to interrupt)`; its key can be remapped. */
const BUSY = /\(\d[\dhms ]* • [^()•]+ to interrupt\)/;

/** A row's text, and whether each of its characters is drawn dim. */
interface Row {
  readonly text: string;
  readonly dim: readonly boolean[];
}

/** The screen's rows without escape sequences and without the blank ones at its bottom. */
function styledRows(screen: string): Row[] {
  const rows: { text: string; dim: boolean[] }[] = [];
  let row = { text: "", dim: [] as boolean[] };
  for (const { text, dim } of styledText(screen)) {
    for (const [i, part] of text.split("\n").entries()) {
      if (i > 0) {
        rows.push(row);
        row = { text: "", dim: [] };
      }
      row.text += part;
      for (let k = 0; k < part.length; k++) row.dim.push(dim);
    }
  }
  rows.push(row);
  while (rows.length > 0 && rows.at(-1)?.text.trim() === "") rows.pop();
  return rows.map(({ text, dim }) => ({ text: text.replace(/\r$/, ""), dim }));
}

/** A run of option rows and the indented rows that carry on a description. */
interface OptionBlock {
  readonly first: number;
  last: number;
  cursor: boolean;
  readonly options: { readonly n: number; text: string }[];
}

function optionBlocks(rows: readonly string[]): OptionBlock[] {
  const blocks: OptionBlock[] = [];
  let block: OptionBlock | undefined;
  let numberColumn = 0;
  for (const [i, row] of rows.entries()) {
    const match = OPTION.exec(row);
    if (match !== null) {
      if (block === undefined) blocks.push((block = { first: i, last: i, cursor: false, options: [] }));
      numberColumn = (match[1] ?? "").length;
      block.cursor ||= match[2] !== undefined;
      block.options.push({ n: Number(match[3]), text: row.slice(match[0].length).trim() });
      block.last = i;
      continue;
    }
    const option = block?.options.at(-1);
    // Deeper than the number: a key line right under the options is not.
    if (block !== undefined && option !== undefined && row.search(/\S/) > numberColumn) {
      option.text += ` ${row.trim()}`;
      block.last = i;
    } else block = undefined;
  }
  return blocks;
}

const isKeyLine = (row: string): boolean => (CONFIRM_KEY.test(row) && CONFIRM_WORD.test(row)) || (LEAVE_KEY.test(row) && LEAVE_WORD.test(row));

interface Menu {
  readonly kind: "trust" | "usage-banner" | "ordinary";
  readonly options: readonly number[];
}

/**
 * The menu at the bottom of the screen: the last option block that holds the
 * cursor and has a key line below it. An input box or a sent message below it
 * means the rows are text of the session, unless the usage banner's key line
 * comes first.
 */
function menuIn(rows: readonly string[]): Menu | undefined {
  for (const block of optionBlocks(rows).reverse()) {
    if (!block.cursor) continue;
    const below = rows.slice(block.last + 1).filter((row) => row.trim() !== "");
    const coveredByMark = below.some((row) => MARK.test(row));
    const banner = (coveredByMark ? below.slice(0, 1) : below).some((row) => BANNER_KEYS.test(row));
    if (!banner && (coveredByMark || !below.some(isKeyLine))) continue;
    // When unsure, call it the trust prompt: a session may answer an ordinary menu, but only the owner answers this one.
    const trust =
      rows.slice(0, block.first).some((row) => row.trim() === TRUST_HEADING) ||
      block.options.some(({ text }) => TRUST_OPTIONS.some((option) => text.startsWith(option)));
    return { kind: trust ? "trust" : banner ? "usage-banner" : "ordinary", options: block.options.map(({ n }) => n) };
  }
  return undefined;
}

/** Whether a mark's row is an input box that takes text and holds none: a mark that is not dim, then the placeholder, all of it dim. */
function isEmptyBox({ text, dim }: Row): boolean {
  if (!/^[›»] /.test(text) || dim[0] === true || text.slice(1).trim() !== PLACEHOLDER) return false;
  const start = text.indexOf(PLACEHOLDER);
  return dim.slice(start, start + PLACEHOLDER.length).every(Boolean);
}

/** One reading of a screen, which every function of the reader below works from. */
interface Reading {
  readonly rows: readonly Row[];
  /** The index of the input box's row: the last one in the bottom rows with a mark, or -1. */
  readonly boxAt: number;
  readonly menu: Menu | undefined;
  readonly state: ScreenState;
  /** Whether the screen proves that the input box is empty. */
  readonly empty: boolean;
}

function read(screen: string): Reading {
  const rows = styledRows(screen);
  const top = Math.max(0, rows.length - BOTTOM_ROWS);
  const menu = menuIn(rows.slice(top).map((row) => row.text));
  const lastMark = rows.findLastIndex((row) => MARK.test(row.text));
  const boxAt = lastMark >= top ? lastMark : -1;
  const box = rows[boxAt];
  return {
    rows,
    boxAt,
    menu,
    state: menu === undefined ? "running" : menu.kind === "trust" ? "needs-trust" : "menu",
    empty: menu === undefined && box !== undefined && isEmptyBox(box),
  };
}

function peek(screen: string): string {
  const { rows, boxAt, menu, empty } = read(screen);
  const out = rows.map((row, i) => printable(i === boxAt && isEmptyBox(row) ? row.text.slice(0, 1) : row.text));
  let verdict: string;
  if (menu !== undefined) verdict = INPUT_BOX.menu;
  else if (boxAt === -1) verdict = INPUT_BOX.notFound;
  else verdict = empty ? INPUT_BOX.empty : INPUT_BOX.typed;
  return [...out, verdict].join("\n");
}

function messageProblem(text: string): string | undefined {
  if (COMMAND_MESSAGE.test(text)) return "Codex CLI takes a message that starts with `!` or `/` as a command of its own; start the message with a word";
  if (CONTROL.test(text)) return "the message holds a control character, which Codex CLI could take as a key";
  return undefined;
}

/**
 * The usage banner decides first, then the last row that starts as one of the
 * errors. The last row with a mark is the input box; an error above another
 * mark is from before a later message and does not count.
 */
function endedTurn(tail: string): EndedTurn | undefined {
  const { rows, menu } = read(tail);
  if (menu?.kind === "usage-banner") return "usage-limit";
  const marks = rows.flatMap(({ text }, i) => (MARK.test(text) ? [i] : []));
  for (const { text } of rows.slice((marks.at(-2) ?? -1) + 1).reverse()) {
    if (LIMIT_ERROR.test(text)) return "usage-limit";
    if (SIGN_IN_ERROR.test(text)) return "signed-out";
  }
  return undefined;
}

/** A row without the spaces at its ends. Only spaces: any other white space belongs to what the row shows. */
function unpadded(row: string): string {
  let start = 0;
  let end = row.length;
  while (start < end && row[start] === " ") start++;
  while (end > start && row[end - 1] === " ") end--;
  return row.slice(start, end);
}

/** The first row from `at` on that is not blank, or the number of rows. */
function nextShown(rows: readonly string[], at: number): number {
  let i = at;
  while (rows[i] === "") i++;
  return i;
}

/**
 * The index after the rows that show exactly `text`, wrapped, from the first
 * row at or after `at` that is not blank; undefined when they show anything
 * else. `glue` is what Codex left out where it wrapped.
 */
function pastText(rows: readonly string[], at: number, text: string, glue: "" | " "): number | undefined {
  let shown = "";
  for (let i = nextShown(rows, at); i < rows.length; i++) {
    const row = rows[i] ?? "";
    if (row === "") return undefined;
    shown = shown === "" ? row : `${shown}${glue}${row}`;
    if (shown === text) return i + 1;
    if (!text.startsWith(shown)) return undefined;
  }
  return undefined;
}

/**
 * Checks (d), (f) and (g) on Codex's prompt as `onboarding/trust_directory.rs`
 * draws it before a session. Every part is compared whole, and anything more
 * is a problem: a path Codex cut, one wrapped at a space of its own, and the
 * error after a failed save are left to the owner.
 */
function readTrustPrompt(screen: string, folder: string, cursorOn: "no" | "trust", clone: string | undefined): TrustProblem[] {
  const problems: TrustProblem[] = [];
  const add = (check: TrustProblem["check"], text: string) => problems.push({ check, text: `(${check}) ${text}` });
  const rows = styledRows(screen).map(({ text }) => unpadded(text));
  const optionRows = rows.flatMap((row, i) => (OPTION.test(row) ? [i] : []));
  const [first] = optionRows;
  const last = optionRows.at(-1);

  // (d) Under the heading: the folder, the clone where there is one, and Codex's text, up to the options.
  const headings = rows.flatMap((row, i) => (row === TRUST_HEADING ? [i] : []));
  const [heading] = headings;
  if (headings.length !== 1 || heading === undefined) add("d", `the screen shows "${TRUST_HEADING}" on ${headings.length} rows, not on exactly one`);
  else {
    const parts = [
      { what: `the folder ${folder}`, text: folder, glue: "" },
      ...(clone === undefined
        ? []
        : ([
            { what: "the note about the repository root", text: TRUST_NOTE, glue: " " },
            { what: `the clone ${clone}`, text: clone, glue: "" },
          ] as const)),
      { what: "Codex's question", text: TRUST_TEXT, glue: " " },
    ] as const;
    let at: number | undefined = heading + 1;
    for (const { what, text, glue } of parts) {
      at = pastText(rows, at, text, glue);
      if (at !== undefined) continue;
      add("d", `the prompt does not show ${what}, whole and in its place`);
      break;
    }
    if (at !== undefined && nextShown(rows, at) !== first) add("d", "the prompt shows more than Klyro expects above its options");
  }
  if (last !== undefined) {
    const keys = nextShown(rows, last + 1);
    if (!TRUST_KEYS.includes(rows[keys] ?? "")) add("d", "the key line is not the next thing below the options");
    else if (nextShown(rows, keys + 1) < rows.length) add("d", "the prompt is not the last thing on the screen");
  }

  // (f) Exactly the two options, and no other menu.
  const label = (at: number) => (rows[at] ?? "").replace(/^› */, "");
  if (first === undefined || last !== first + 1 || optionRows.length !== 2 || label(first) !== TRUST_ROWS[0] || label(last) !== TRUST_ROWS[1]) {
    add("f", `the prompt's options are not exactly "${TRUST_ROWS[0]}" then "${TRUST_ROWS[1]}"`);
  }
  const cursors = rows.flatMap((row, i) => (row.startsWith("›") ? [i] : []));
  if (cursors.some((i) => !optionRows.includes(i)) || rows.slice(0, first ?? 0).some(isKeyLine)) add("f", "another menu shows on the screen");

  // (g) The cursor on the expected option alone.
  const wanted = cursorOn === "trust" ? TRUST_ROWS[0] : TRUST_ROWS[1];
  const [cursor] = cursors;
  if (cursors.length !== 1 || cursor === undefined || label(cursor) !== wanted) {
    add("g", `the cursor is not on "${cursorOn === "trust" ? TRUST_OPTION : NO_TRUST_OPTION}" alone`);
  }
  return problems;
}

/** Codex CLI's screen reader. */
export const CODEX_SCREEN: ScreenReader = {
  state: (screen) => read(screen).state,
  // The usage banner's options spend the owner's money or write to their workspace's owner, so no session picks one.
  menuOptions(screen) {
    const { menu } = read(screen);
    return menu?.kind === "ordinary" ? [...menu.options] : [];
  },
  typedText: (screen) => (read(screen).empty ? undefined : UNREAD),
  boxFound: (screen) => read(screen).boxAt !== -1,
  boxShowsMenu: (screen) => read(screen).menu !== undefined,
  peek,
  permissionPrompt: (bottom) => PERMISSION_TITLE.test(plainScreen(bottom)),
  usageLimit: (tail) => USAGE_LIMIT.test(plainScreen(tail)),
  // Codex compacts by itself and never asks for it.
  compactAsk: () => false,
  statusLine: (line) => BUSY.test(plainScreen(line)),
  messageProblem,
  endedTurn,
  trust: {
    // Codex shows every path in full, so the home folder is not needed.
    read: (screen, folder, _home, cursorOn, clone) => readTrustPrompt(screen, folder, cursorOn, clone),
    option: TRUST_OPTION,
    noOption: NO_TRUST_OPTION,
    startsOn: "trust",
    projectConfig: CODEX_PROJECT_CONFIG,
    keys: { toTrust: "Down", confirm: "Enter" },
  },
};

/** What owner texts call this kind: its runtime's `displayName`. */
export const CODEX_NAME = SESSION_KIND_NAMES.codex;
