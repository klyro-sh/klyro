import { SECRET_PATTERNS } from "./report.js";
import { safeText } from "../text.js";

/**
 * Reading a session's screen for the owner: where Claude Code's input box is,
 * and the last lines with the input box, private keys and anything that looks
 * like a token or key hidden. Shared by the clerk's stall watchdog and the
 * doctor's `stalls` check.
 */

/** A trimmed line of 10 or more U+2500 and nothing else: the prompt box's border. */
const RULE = /^─{10,}$/;
/** A prompt line, after its leading spaces: `>` or U+276F, then a space or the end of the line. */
const PROMPT_MARK = /^[>❯](?:[  ]|$)/;

/** The screen's lines, without the blank ones tmux pads its bottom with. */
export function screenRows(screen: string): string[] {
  const rows = screen.split(/\r?\n/);
  while (rows.length > 0 && (rows[rows.length - 1] ?? "").trim() === "") rows.pop();
  return rows;
}

/**
 * Where Claude Code's input box is in the last 25 lines: the rule line above
 * the prompt line and the rule line below, as indexes into the screen's
 * lines. The lower rule must be at most 6 lines below the prompt line.
 */
export function promptBox(screen: string): { readonly top: number; readonly bottom: number } | undefined {
  const rows = screenRows(screen);
  const from = Math.max(0, rows.length - 25);
  for (let top = rows.length - 2; top >= from; top--) {
    if (!RULE.test((rows[top] ?? "").trim()) || !PROMPT_MARK.test((rows[top + 1] ?? "").trimStart())) continue;
    const prompt = top + 1;
    for (let end = prompt + 1; end <= prompt + 6 && end < rows.length; end++) {
      if (RULE.test((rows[end] ?? "").trim())) return { top, bottom: end };
    }
    return undefined;
  }
  return undefined;
}

/** The line that replaces one that looks like a token or key. */
const HIDDEN_LINE = "(line hidden: it looks like a token or key)";

/** Screen lines that may show a secret; such a line is never stored or shown. SECRET_PATTERNS match as literal substrings. */
export const SCREEN_SECRET_PATTERNS: readonly { test(line: string): boolean }[] = [
  ...SECRET_PATTERNS.map((p) => ({ test: (line: string) => line.includes(p) })),
  /sk-ant-/,
  /\bsk-[A-Za-z0-9]/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-/,
  /Bearer /,
  /Authorization:/i,
  /[A-Za-z0-9+/=_-]{32,}/,
];

/** The narrowest screen a wrapped row is looked for on: sessions start 200 columns wide. */
const WRAP_MIN_WIDTH = 80;

/** `text` cut to `max` UTF-16 units, ending with U+2026 when cut, never in the middle of a surrogate pair. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let head = text.slice(0, max - 1);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return `${head}…`;
}

/**
 * The last 10 non-blank lines of a screen, for the owner: the input box, any
 * private key block and every line that looks like a token or key are
 * replaced first; each line is escaped and cut to 200 UTF-16 units.
 */
export function screenLines(screen: string | undefined): string {
  if (screen === undefined) return "(the screen could not be read)";
  let rows = screenRows(screen);
  const box = promptBox(screen);
  if (box !== undefined) rows = [...rows.slice(0, box.top), "(prompt line hidden)", ...rows.slice(box.bottom + 1)];
  const out: string[] = [];
  // The row each `out` entry came from; undefined for a private key block's one line.
  const source: (string | undefined)[] = [];
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i] ?? "";
    if (line.includes("BEGIN") && line.includes("PRIVATE KEY")) {
      let end = i + 1;
      while (end < rows.length && !((rows[end] ?? "").includes("END") && (rows[end] ?? "").includes("PRIVATE KEY"))) end++;
      out.push("(lines hidden: a private key)");
      source.push(undefined);
      i = end;
      continue;
    }
    out.push(SCREEN_SECRET_PATTERNS.some((p) => p.test(line)) ? HIDDEN_LINE : line);
    source.push(line);
  }
  // A token the session's own output wrapped across rows. Hide both rows when only their join looks secret, and
  // hide the row after a hidden row that reaches the screen's width: it may hold the rest of that token.
  const width = Math.max(0, ...rows.map((r) => r.trimEnd().length));
  for (let i = 0; i + 1 < out.length; i++) {
    const [a, b] = [source[i], source[i + 1]];
    if (a === undefined || b === undefined || b.trim() === "") continue;
    const [hiddenA, hiddenB] = [out[i] === HIDDEN_LINE, out[i + 1] === HIDDEN_LINE];
    const tail = hiddenA && !hiddenB && width >= WRAP_MIN_WIDTH && a.trimEnd().length >= width;
    const split = !hiddenA && !hiddenB && SCREEN_SECRET_PATTERNS.some((p) => p.test(a + b.trimStart()));
    if (tail || split) {
      out[i] = HIDDEN_LINE;
      out[i + 1] = HIDDEN_LINE;
    }
  }
  return out
    .filter((l) => l.trim() !== "")
    .slice(-10)
    .map((l) => cut(safeText(l.trimEnd()), 200))
    .join(" | ");
}
