/**
 * Plain terminal handling for a session's screen: its rows, the screen
 * without its escape codes, the escape-sequence tokenizer, which text is drawn
 * dim or in a palette colour, and the control filter, with the `Input box:`
 * lines every reader's `peek` ends with. What a runtime's own screen means
 * (its input box, menus and prompts) is read behind the runtime seam, as in
 * src/runtimes/claude-code/screen.ts.
 */

/** The last line of a reader's `peek`: what the input box holds. Managers and playbooks read these texts. */
export const INPUT_BOX = {
  menu: "Input box: shows a menu, not typed text.",
  notFound: "Input box: not found on this screen.",
  typed: "Input box: text typed and not sent.",
  empty: "Input box: nothing typed.",
} as const;

/** Whether a line is exactly one of Klyro's own on the input box, and so holds nothing of a session's. */
export function isInputBoxLine(line: string | undefined): line is string {
  return line !== undefined && Object.values<string>(INPUT_BOX).includes(line);
}

/** The screen's lines, without the blank ones tmux pads its bottom with. */
export function screenRows(screen: string): string[] {
  const rows = screen.split(/\r?\n/);
  while (rows.length > 0 && (rows[rows.length - 1] ?? "").trim() === "") rows.pop();
  return rows;
}

/** The last `n` lines of a screen that are not blank, without its escape codes. */
export function lastNonBlank(screen: string | undefined, n: number): string {
  return screen === undefined ? "" : screenRows(plainScreen(screen)).filter((l) => l.trim() !== "").slice(-n).join("\n");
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
export function* screenTokens(screen: string): Generator<Token> {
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
  for (const t of screenTokens(screen)) if ("text" in t) out += t.text;
  return out;
}

/** How a character is drawn: dim (SGR 2), and its foreground's palette index, undefined for the default colour and for a direct one. */
interface TextStyle {
  readonly dim: boolean;
  readonly foreground: number | undefined;
}

/** A palette index as an SGR parameter gives it; undefined for anything but digits. */
const paletteIndex = (param: string | undefined): number | undefined => (param !== undefined && /^\d+$/.test(param) ? Number(param) : undefined);

/** The style after one SGR sequence's parameters, from the style before it. */
function sgrStyle(params: string, style: TextStyle): TextStyle {
  let { dim, foreground } = style;
  const list = params === "" ? ["0"] : params.split(";");
  for (let k = 0; k < list.length; k++) {
    const p = list[k] === "" ? "0" : (list[k] ?? "0");
    if (p.includes(":")) {
      // The colon form carries a colour's arguments in one param: 38:5:n or 38:2::r:g:b.
      const sub = p.split(":");
      if (sub[0] === "38") foreground = sub[1] === "5" ? paletteIndex(sub[2]) : undefined;
    } else if (p === "0") {
      dim = false;
      foreground = undefined;
    } else if (p === "22") dim = false;
    else if (p === "2") dim = true;
    else if (p === "39") foreground = undefined;
    else if (/^3[0-7]$/.test(p)) foreground = Number(p) - 30;
    else if (/^9[0-7]$/.test(p)) foreground = Number(p) - 82;
    else if (p === "38" || p === "48" || p === "58") {
      // A colour takes its arguments with it: 5;n or 2;r;g;b. Only 38 sets the foreground.
      const mode = list[k + 1];
      if (mode === "5") {
        if (p === "38") foreground = paletteIndex(list[k + 2]);
        k += 2;
      } else if (mode === "2") {
        if (p === "38") foreground = undefined;
        k += 4;
      }
    }
  }
  return { dim, foreground };
}

/**
 * The screen's text without its escape sequences, in pieces whose characters
 * are all drawn one way. Newlines are kept, and the style carries across rows.
 */
export function* styledText(screen: string): Generator<{ readonly text: string } & TextStyle> {
  let style: TextStyle = { dim: false, foreground: undefined };
  for (const t of screenTokens(screen)) {
    if ("text" in t) yield { text: t.text, ...style };
    else if (t.final === "m") style = sgrStyle(t.params ?? "", style);
  }
}

/** A row with a tab as one space and every other C0 control, DEL and C1 control removed. */
export function printable(row: string): string {
  return row.replace(/\t/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}
