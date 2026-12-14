/**
 * The substitution reader behind the Bash guard (see guardBash in hooks.ts):
 * it finds the text of every `$(…)`, backtick, `<(…)` and `>(…)` the shell
 * would run, so the guard checks each as its own command.
 *
 * It is one forward loop with an explicit stack of open frames, no
 * recursion, and it runs after heredoc bodies are removed (readHeredocs), so
 * it never needs to know about heredocs. Where bash's reading is ambiguous or
 * not modelled, it returns undefined and the guard refuses the call.
 */

type Kind = "sub" | "paren" | "dq" | "bt" | "brace" | "arith" | "arithB";
type Origin = "command" | "double" | "body";

interface Frame {
  readonly kind: Kind;
  /** The quoting the frame sits in. */
  readonly origin: Origin;
  /** Where the frame's inner text starts. */
  readonly start: number;
  /** For `arith`: opened by `$((` (an expansion in a word), not `((` (a command). */
  readonly dollar: boolean;
  /** `(` open inside an arithmetic frame. */
  count: number;
  /** `[` open inside a `$[` frame. */
  bracket: number;
}

/** A substitution opener anywhere in the text. */
const OPENER = /\$\(|`|[<>]\(/;
/** What ends the word `case`. */
const CASE_END = " \t\n;&|()<>";

/**
 * The inner text of each outermost substitution in `text`, left to right.
 * In `"body"` mode the text is an unquoted heredoc body: quotes are text, and
 * only `$` and backticks expand. Undefined when the text ends with a frame or
 * quote still open and holds a substitution opener, or when it meets syntax
 * the reader refuses to model.
 */
export function readSubstitutions(text: string, mode: "command" | "body" = "command"): string[] | undefined {
  const n = text.length;
  const hasOpener = OPENER.test(text);
  const texts: string[] = [];
  const stack: Frame[] = [];
  /** Open `$(`, `<(`, `>(` and backtick frames. */
  let openSubs = 0;
  /** Open plain `(` frames. */
  let openParens = 0;
  let wordStart = true;
  /** The last character read, in the text with line continuations dropped. */
  let lastChar = "";
  /** What the last character closed: a plain `(`, a `((` command, or neither. */
  let closer: "none" | "paren" | "arith" = "none";
  /** A `'` or `$'` string ran to the end of the text. */
  let openString = false;
  /** Where the loop reads; each step moves it forward by at least one character. */
  let i = 0;

  /** The first position at or after `j` that is not a line continuation. */
  const skip = (j: number): number => {
    let k = j;
    while (text.charAt(k) === "\\" && text.charAt(k + 1) === "\n") k += 2;
    return k;
  };

  const push = (kind: Kind, start: number, dollar = false): void => {
    const top = stack.at(-1);
    let origin: Origin;
    if (top === undefined) origin = mode === "body" ? "body" : "command";
    else if (top.kind === "sub" || top.kind === "paren") origin = "command";
    else if (top.kind === "brace") origin = top.origin;
    else origin = "double";
    stack.push({ kind, origin, start, dollar, count: 0, bracket: 0 });
    if (kind === "sub" || kind === "bt") openSubs += 1;
    if (kind === "paren") openParens += 1;
  };

  /** Pops the top frame, whose text ends at `end`, and records it when it was the outermost substitution. */
  const pop = (end: number): void => {
    const frame = stack.pop();
    if (frame === undefined) return;
    if (frame.kind === "paren") openParens -= 1;
    if (frame.kind !== "sub" && frame.kind !== "bt") return;
    openSubs -= 1;
    if (openSubs > 0) return;
    const inner = text.slice(frame.start, end);
    texts.push(frame.kind === "bt" ? inner.replace(frame.origin === "double" ? /\\([`$\\"])/g : /\\([`$\\])/g, "$1") : inner);
  };

  /** Skips a `'` string whose opening quote is at `open`; a backslash in it is text. */
  const skipSingle = (open: number): void => {
    const close = text.indexOf("'", open + 1);
    if (close === -1) {
      openString = true;
      i = n;
    } else {
      i = close + 1;
    }
  };

  /** Skips a `$'` string whose quote is at `open`; false on a line continuation in it. */
  const skipAnsi = (open: number): boolean => {
    let j = open + 1;
    while (j < n) {
      const ch = text.charAt(j);
      if (ch === "\\") {
        if (text.charAt(j + 1) === "\n") return false;
        j += 2;
      } else if (ch === "'") {
        i = j + 1;
        return true;
      } else {
        j += 1;
      }
    }
    openString = true;
    i = n;
    return true;
  };

  /** True when the word `case` starts at `i` (read with line continuations dropped). */
  const startsCase = (): boolean => {
    let j = i;
    for (const ch of "case") {
      j = skip(j);
      if (text.charAt(j) !== ch) return false;
      j += 1;
    }
    j = skip(j);
    return j >= n || CASE_END.includes(text.charAt(j));
  };

  while (i < n) {
    // The reader step: a line continuation is dropped before any rule sees it.
    if (text.charAt(i) === "\\" && text.charAt(i + 1) === "\n") {
      i += 2;
      continue;
    }
    const c = text.charAt(i);
    const top = stack.at(-1);
    const kind = top?.kind;

    if (kind === "bt") {
      // Only a backslash and the closing backtick act; the text is read again on its own.
      if (c === "\\") {
        i += 2;
      } else if (c === "`") {
        pop(i);
        i += 1;
        wordStart = false;
        lastChar = c;
        closer = "none";
      } else {
        i += 1;
      }
      continue;
    }

    if (c === "\\") {
      // A backslash and the character it escapes, which starts no word.
      i += 2;
      wordStart = false;
      lastChar = "\\";
      closer = "none";
      continue;
    }

    const command = kind === undefined ? mode === "command" : kind === "sub" || kind === "paren";
    const arith = kind === "arith" || kind === "arithB";

    if (mode === "body" && openSubs > 0 && c === "<" && text.charAt(skip(i + 1)) === "<") return undefined;

    if (command && c === "#" && wordStart) {
      if (hasOpener && (openParens > 0 || lastChar === "|" || closer === "paren" || closer === "arith")) return undefined;
      // A comment runs to the end of its line; a backslash in it is text.
      const newline = text.indexOf("\n", i);
      i = newline === -1 ? n : newline;
      continue;
    }
    if (command && wordStart && openSubs > 0 && c === "c" && startsCase()) return undefined;

    const prevWordStart = wordStart;
    const prevChar = lastChar;
    wordStart = false;
    closer = "none";
    lastChar = c;

    // Wherever `$` expands: command, double quotes, body, `${…}` and arithmetic.
    if (c === "$") {
      const j1 = skip(i + 1);
      const c1 = text.charAt(j1);
      if (c1 === "(") {
        const j2 = skip(j1 + 1);
        if (text.charAt(j2) === "(") {
          push("arith", j2 + 1, true);
          i = j2 + 1;
          lastChar = "(";
        } else {
          push("sub", j1 + 1);
          i = j1 + 1;
          wordStart = true;
          lastChar = "(";
        }
        continue;
      }
      if (c1 === "[" || c1 === "{") {
        push(c1 === "[" ? "arithB" : "brace", j1 + 1);
        i = j1 + 1;
        lastChar = c1;
        continue;
      }
      if (c1 === "'") {
        const quoted = command || (kind === "brace" && top?.origin === "command");
        if (kind === "brace" && !quoted) return undefined;
        if (quoted) {
          if (!skipAnsi(j1)) return undefined;
          lastChar = "'";
          continue;
        }
      }
      i += 1;
      continue;
    }
    if (c === "`") {
      push("bt", i + 1);
      i += 1;
      continue;
    }

    if (kind === "dq" || (!command && kind === undefined)) {
      // Double quotes, or the top level of a body, where `"` is text.
      if (c === '"' && kind === "dq") pop(i);
      i += 1;
      continue;
    }

    if (kind === "brace") {
      if (c === "}") {
        pop(i);
      } else if (c === '"') {
        push("dq", i + 1);
      } else if (c === "'") {
        if (top?.origin !== "command") return undefined;
        skipSingle(i);
        continue;
      }
      i += 1;
      continue;
    }

    if (arith && top !== undefined) {
      if (c === "'") return undefined;
      if (c === "#") {
        // Base notation (`16#ff`) and `$#` only.
        if (!/^[A-Za-z0-9_$]$/.test(prevChar)) return undefined;
      } else if (c === '"') {
        push("dq", i + 1);
      } else if (c === "(") {
        top.count += 1;
      } else if (c === "[" && kind === "arithB") {
        top.bracket += 1;
      } else if (c === "]" && kind === "arithB") {
        if (top.bracket > 0) top.bracket -= 1;
        else pop(i);
      } else if (c === ")") {
        if (top.count > 0) {
          top.count -= 1;
        } else {
          const j1 = skip(i + 1);
          if (kind !== "arith" || text.charAt(j1) !== ")") return undefined;
          pop(i);
          i = j1 + 1;
          if (!top.dollar) {
            wordStart = true;
            closer = "arith";
          }
          continue;
        }
      }
      i += 1;
      continue;
    }

    // Command context: the top level of a command, or inside `$(`, `<(`, `>(` or `(`.
    if (c === "'") {
      skipSingle(i);
      continue;
    }
    if (c === '"') {
      push("dq", i + 1);
      i += 1;
      continue;
    }
    if ((c === "<" || c === ">") && text.charAt(skip(i + 1)) === "(") {
      const j1 = skip(i + 1);
      push("sub", j1 + 1);
      i = j1 + 1;
      wordStart = true;
      lastChar = "(";
      continue;
    }
    if (c === "(") {
      const j1 = skip(i + 1);
      if (prevWordStart && text.charAt(j1) === "(") {
        push("arith", j1 + 1);
        i = j1 + 1;
      } else {
        push("paren", i + 1);
        i += 1;
        wordStart = true;
      }
      continue;
    }
    if (c === ")") {
      if (kind === "sub") {
        pop(i);
      } else {
        if (kind === "paren") {
          pop(i);
          closer = "paren";
        }
        wordStart = true;
      }
      i += 1;
      continue;
    }
    wordStart = c === " " || c === "\t" || c === "\n" || c === ";" || c === "&" || c === "|" || c === "<" || c === ">";
    i += 1;
  }

  if ((stack.length > 0 || openString) && hasOpener) return undefined;
  return texts;
}
