/**
 * Reading a session's screen: where Claude Code's input box is, the screen
 * without its escape codes, its rows without the text drawn dim (SGR 2) or
 * in the prompt suggestion's grey (palette 240), and whether the box holds
 * typed text or a menu. It serves the stall watchdog, which shows no screen
 * text, and `peekText` for `klyro session peek`, which shows the screen to
 * the session that runs it, with that hidden text in the input box left out.
 */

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

/** The screen's lines, without the blank ones tmux pads its bottom with. */
export function screenRows(screen: string): string[] {
  const rows = screen.split(/\r?\n/);
  while (rows.length > 0 && (rows[rows.length - 1] ?? "").trim() === "") rows.pop();
  return rows;
}

/** One piece of a screen: text to draw, or an escape sequence (with its CSI parameters and final byte when it has them). */
type Token = { readonly text: string } | { readonly escape: string; readonly params?: string; readonly final?: string };

const ESC = "\x1b";
const BEL = "\x07";

/**
 * Splits a screen into text and escape sequences. A CSI is `ESC [`, parameter
 * bytes 0x30-0x3F, intermediate bytes 0x20-0x2F and one final byte
 * 0x40-0x7E; an OSC is `ESC ]` up to BEL or `ESC \`; any other ESC takes its
 * next byte. A sequence that is not finished before a newline or the end is
 * dropped up to, not including, that newline, so rows never shift.
 */
function* tokens(screen: string): Generator<Token> {
  let i = 0;
  let text = "";
  const flush = function* (): Generator<Token> {
    if (text !== "") yield { text };
    text = "";
  };
  while (i < screen.length) {
    const c = screen[i] ?? "";
    if (c !== ESC) {
      text += c;
      i++;
      continue;
    }
    yield* flush();
    const next = screen[i + 1];
    if (next === undefined || next === "\n" || next === "\r") {
      // A lone ESC at the end of a row or of the screen.
      yield { escape: ESC };
      i++;
      continue;
    }
    if (next === "[") {
      let j = i + 2;
      let params = "";
      while (j < screen.length && /[\x30-\x3f]/.test(screen[j] ?? "")) params += screen[j++];
      while (j < screen.length && /[\x20-\x2f]/.test(screen[j] ?? "")) j++;
      const final = screen[j];
      if (final !== undefined && /[\x40-\x7e]/.test(final)) {
        yield { escape: screen.slice(i, j + 1), params, final };
        i = j + 1;
      } else {
        // No final byte: drop up to the next newline.
        const end = lineEnd(screen, j);
        yield { escape: screen.slice(i, end) };
        i = end;
      }
      continue;
    }
    if (next === "]") {
      let j = i + 2;
      let end: number | undefined;
      while (j < screen.length) {
        const d = screen[j];
        if (d === BEL) {
          end = j + 1;
          break;
        }
        if (d === ESC && screen[j + 1] === "\\") {
          end = j + 2;
          break;
        }
        if (d === "\n" || d === "\r") break;
        j++;
      }
      if (end === undefined) end = lineEnd(screen, i + 2);
      yield { escape: screen.slice(i, end) };
      i = end;
      continue;
    }
    yield { escape: screen.slice(i, i + 2) };
    i += 2;
  }
  yield* flush();
}

/** The index of the next `\r\n` or `\n` at or after `from`, or the end of the screen. */
function lineEnd(screen: string, from: number): number {
  for (let j = from; j < screen.length; j++) {
    const d = screen[j];
    if (d === "\n" || (d === "\r" && screen[j + 1] === "\n")) return j;
  }
  return screen.length;
}

/** The screen with every escape sequence removed; newlines are kept, so its rows match the styled screen's. */
export function plainScreen(screen: string): string {
  let out = "";
  for (const t of tokens(screen)) if ("text" in t) out += t.text;
  return out;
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
  for (const t of tokens(screen)) {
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
 * only to decide: it is never stored, shown or sent.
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

/** A row with a tab as one space and every other C0 control, DEL and C1 control removed. */
function printable(row: string): string {
  return row.replace(/\t/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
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
