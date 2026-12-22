/**
 * Reading a Claude Code session's screen: where Claude Code's input box is,
 * its rows without the text drawn dim (SGR 2) or in the prompt suggestion's
 * grey (palette 240), and whether the box holds typed text or a menu; the
 * state its bottom shows (the folder-trust prompt, another menu, or neither),
 * its menu's options, busy line, permission dialog, usage limit and
 * compaction ask. It serves the stall watchdog, which shows no screen text,
 * and `peekText` for `klyro session peek`, which shows the screen to the
 * session that runs it, with that hidden text in the input box left out.
 * Plain terminal handling (escape codes, rows) is src/sessions/screen-redact.ts.
 */

import { plainScreen, printable, screenRows, screenTokens } from "../../sessions/screen-redact.js";
import type { ScreenReader, ScreenState } from "../types.js";
import { MENU_PROMPT, NO_OPTION, readTrustPrompt, TRUST_OPTION } from "./trust-prompt.js";

/** A trimmed line of 10 or more U+2500 and nothing else: the prompt box's border. */
const RULE = /^\u2500{10,}$/;
/** A top rule that carries a title, such as the session name: rule characters, a space, the title, a space, rule characters. */
const TITLED_RULE = /^\u2500{3,} .*\S.* \u2500+$/;
/** A prompt line, after its leading spaces: `>` or U+276F, then a space or the end of the line. */
const PROMPT_MARK = /^[>\u276f](?:[ \u00a0]|$)/;

/** Whether a trimmed row is the input box's top rule: a plain rule, or a titled one with at least 10 rule characters. */
function isTopRule(row: string): boolean {
  if (RULE.test(row)) return true;
  if (!TITLED_RULE.test(row)) return false;
  let n = 0;
  for (const c of row) if (c === "\u2500") n++;
  return n >= 10;
}

/** The line without its leading prompt mark and the one space after it. */
export function withoutPromptMark(line: string): string {
  return line.replace(PROMPT_MARK, "");
}

/** What hides a character: dim (SGR 2), and the prompt suggestion's grey (foreground palette 240). */
type Hidden = { readonly dim: boolean; readonly grey: boolean };

/** The palette index Claude Code draws its prompt suggestion in. */
const SUGGESTION_GREY = "240";

/** The hidden state after one SGR sequence's parameters, from the state before it. */
function sgrHidden(params: string, state: Hidden): Hidden {
  let { dim, grey } = state;
  const list = params === "" ? ["0"] : params.split(";");
  for (let k = 0; k < list.length; k++) {
    const p = list[k] === "" ? "0" : (list[k] ?? "0");
    if (p.includes(":")) {
      // The colon form carries a colour's arguments in one param: 38:5:n or 38:2::r:g:b.
      const sub = p.split(":");
      if (sub[0] === "38") grey = sub[1] === "5" && sub[2] === SUGGESTION_GREY;
    } else if (p === "0") {
      dim = false;
      grey = false;
    } else if (p === "22") dim = false;
    else if (p === "2") dim = true;
    else if (p === "39" || /^(?:3[0-7]|9[0-7])$/.test(p)) grey = false;
    else if (p === "38" || p === "48" || p === "58") {
      // A colour takes its arguments with it: 5;n or 2;r;g;b. Only a foreground turns the grey on or off.
      const mode = list[k + 1];
      if (mode === "5") {
        if (p === "38") grey = list[k + 2] === SUGGESTION_GREY;
        k += 2;
      } else if (mode === "2") {
        if (p === "38") grey = false;
        k += 4;
      }
    }
  }
  return { dim, grey };
}

/**
 * The screen's rows, split as `screenRows` splits them but with trailing
 * rows kept, with every escape sequence and every character drawn dim
 * (SGR 2) or in the prompt suggestion's grey (palette 240) removed. The SGR
 * state carries across rows.
 */
export function visibleRows(screen: string): string[] {
  let hidden: Hidden = { dim: false, grey: false };
  let out = "";
  for (const t of screenTokens(screen)) {
    if ("text" in t) {
      // Newlines always stay, so rows never shift.
      out += hidden.dim || hidden.grey ? t.text.replace(/[^\r\n]/g, "") : t.text;
    } else if (t.final === "m") hidden = sgrHidden(t.params ?? "", hidden);
  }
  return out.split(/\r?\n/);
}

/**
 * Where Claude Code's input box is in the last 25 lines: the rule line above
 * the prompt line and the rule line below, as indexes into the screen's
 * lines. The top rule may carry a title; the lower rule must be at most 6
 * lines below the prompt line. The screen may hold escape codes.
 */
export function promptBox(screen: string): { readonly top: number; readonly bottom: number } | undefined {
  const rows = screenRows(plainScreen(screen));
  const from = Math.max(0, rows.length - 25);
  for (let top = rows.length - 2; top >= from; top--) {
    if (!isTopRule((rows[top] ?? "").trim()) || !PROMPT_MARK.test((rows[top + 1] ?? "").trimStart())) continue;
    const prompt = top + 1;
    for (let end = prompt + 1; end <= prompt + 6 && end < rows.length; end++) {
      if (RULE.test((rows[end] ?? "").trim())) return { top, bottom: end };
    }
    return undefined;
  }
  return undefined;
}

/**
 * The input box's text without hidden characters (dim or palette 240): the rows strictly between its
 * rules, the prompt mark removed from the first, each row trimmed, empty rows
 * dropped, the rest joined with one space.
 */
function boxText(screen: string, box: { readonly top: number; readonly bottom: number }): string {
  const rows = visibleRows(screen).slice(box.top + 1, box.bottom);
  const first = withoutPromptMark((rows[0] ?? "").trimStart());
  return [first, ...rows.slice(1)]
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .join(" ")
    .trim();
}

/**
 * The text typed and not sent in the input box, or undefined for an empty
 * box, Claude Code's placeholder, dim suggestion text or a menu option. Used
 * only to decide: it is never stored, shown or sent. Undefined also when no
 * box is found: Claude Code always draws the box on a running session, and
 * every guarded caller already refuses when the screen cannot be read.
 */
export function typedPromptText(screen: string): string | undefined {
  const box = promptBox(screen);
  if (box === undefined) return undefined;
  const text = boxText(screen, box);
  if (text === "" || text.startsWith('Try "') || /^[0-9]\. /.test(text)) return undefined;
  return text;
}

/** Whether the input box's visible text starts like a menu option: a digit, a dot and a space. */
export function boxShowsMenu(screen: string): boolean {
  const box = promptBox(screen);
  if (box === undefined) return false;
  return /^[0-9]\. /.test(boxText(screen, box));
}

/**
 * The screen for `klyro session peek`, from a capture with SGR codes (`-e`):
 * its rows without escape codes or control bytes, with dim text inside the
 * input box left out unless the box shows a menu, then one `Input box:` line
 * that says whether the box holds typed text, a menu or nothing. No trailing
 * newline.
 */
export function peekText(screen: string): string {
  const rows = screenRows(plainScreen(screen));
  const box = promptBox(screen);
  const menu = boxShowsMenu(screen);
  const visible = box !== undefined && !menu ? visibleRows(screen) : undefined;
  const out = rows.map((row, i) => {
    const inBox = box !== undefined && i > box.top && i < box.bottom;
    if (!inBox) return printable(row);
    return printable(visible?.[i] ?? row).trimEnd();
  });
  let verdict: string;
  if (box === undefined) verdict = "Input box: not found on this screen.";
  else if (typedPromptText(screen) !== undefined) verdict = "Input box: text typed and not sent.";
  else if (menu) verdict = "Input box: shows a menu, not typed text.";
  else verdict = "Input box: nothing typed.";
  return [...out, verdict].join("\n");
}


/**
 * Claude Code asks whether to trust each folder it has not seen,
 * and its default answer is "No, exit". Klyro answers it only through
 * `answerTrust`, from the owner's passkey-signed answer to the clerk's trust
 * decision or the owner's standing approval for the repository. Until then nothing is sent, so an Enter cannot pick the default.
 */
const TRUST_PROMPT = /Yes, I trust this folder|Do you trust the files in this folder/;

/** What the bottom of a running session's screen says: a trust prompt, another menu, or neither. */
export function screenState(screen: string): ScreenState {
  const bottom = screen.trimEnd().split("\n").slice(-25).join("\n");
  if (TRUST_PROMPT.test(bottom)) return "needs-trust";
  if (MENU_PROMPT.test(bottom)) return "menu";
  return "running";
}

/**
 * The option numbers of the Claude Code menu at the bottom of a screen: the
 * last run of numbered lines in it that holds the `❯` cursor. A numbered list
 * in the session's own text has no cursor, so it never counts.
 */
export function menuOptions(screen: string): number[] {
  const lines = screen.trimEnd().split("\n").slice(-25);
  let block: Array<{ n: number; cursor: boolean }> = [];
  let last: typeof block = [];
  for (const line of lines) {
    const match = /^\s*(❯)?\s*(\d)\.\s/.exec(line);
    if (match !== null) {
      block.push({ n: Number(match[2]), cursor: match[1] !== undefined });
      continue;
    }
    // A wrapped option's second line keeps the block going.
    if (block.length > 0 && /^\s{3,}\S/.test(line)) continue;
    if (block.some((b) => b.cursor)) last = block;
    block = [];
  }
  if (block.some((b) => b.cursor)) last = block;
  return last.map((b) => b.n);
}

/** Claude Code's busy status line ("esc to interrupt", its elapsed time and token count). */
export function isStatusLine(line: string): boolean {
  return /esc to interrupt/i.test(line);
}

/** Claude Code's permission dialog. */
const PERMISSION_PROMPT = /Do you want to (proceed|make this edit|create|allow)|needs your permission/i;
const USAGE_LIMIT = /usage limit reached|you've hit your (usage )?limit|limit will reset at/i;
/** Claude Code's own ask for a compaction, in the last lines of an idle worker's screen. */
export const COMPACT_ASK = /run \/compact|context low|until auto-compact/i;

/** Claude Code's screen reader: the functions above behind the runtime seam's `ScreenReader`. */
export const CLAUDE_CODE_SCREEN: ScreenReader = {
  state: screenState,
  menuOptions,
  typedText: typedPromptText,
  boxShowsMenu,
  peek: peekText,
  permissionPrompt: (bottom) => PERMISSION_PROMPT.test(bottom),
  usageLimit: (tail) => USAGE_LIMIT.test(tail),
  compactAsk: (tail) => COMPACT_ASK.test(tail),
  statusLine: isStatusLine,
  trust: {
    read: readTrustPrompt,
    option: TRUST_OPTION,
    noOption: NO_OPTION,
    keys: { toTrust: "Down", confirm: "Enter" },
  },
};
