/**
 * Plain terminal handling for a session's screen: its rows, the screen
 * without its escape codes, the escape-sequence tokenizer and the control
 * filter. What a runtime's own screen means (its input box, menus and
 * prompts) is read behind the runtime seam, as in
 * src/runtimes/claude-code/screen.ts.
 */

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

/** A row with a tab as one space and every other C0 control, DEL and C1 control removed. */
export function printable(row: string): string {
  return row.replace(/\t/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}
