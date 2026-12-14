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

/** The reader's state, which the loop and its steps share. */
interface Scanner {
  readonly text: string;
  readonly n: number;
  readonly mode: "command" | "body";
  /** The text holds a substitution opener somewhere. */
  readonly hasOpener: boolean;
  /** Where the loop reads; each step moves it forward by at least one character. */
  i: number;
  readonly stack: Frame[];
  readonly texts: string[];
  /** Open `$(`, `<(`, `>(` and backtick frames. */
  openSubs: number;
  /** Open plain `(` frames. */
  openParens: number;
  wordStart: boolean;
  /** The last character read, in the text with line continuations dropped. */
  lastChar: string;
  /** What the last character closed: a plain `(`, a `((` command, or neither. */
  closer: "none" | "paren" | "arith";
  /** A `'` or `$'` string ran to the end of the text. */
  openString: boolean;
}

/** A step met syntax the reader refuses to model: the whole read returns undefined. */
const REFUSE = "refuse";
/** A step read its input; the loop goes on. */
const DONE = "done";
/** A step did not apply; the loop tries the next one. */
const NOT_MINE = "not-mine";
type Step = typeof REFUSE | typeof DONE | typeof NOT_MINE;

/** A substitution opener anywhere in the text. */
const OPENER = /\$\(|`|[<>]\(/;
/** What ends the word `case`. */
const CASE_END = " \t\n;&|()<>";
/** After one of these, unescaped, a word starts in command context. */
const WORD_BREAK = " \t\n;&|<>";

/**
 * The inner text of each outermost substitution in `text`, left to right.
 * In `"body"` mode the text is an unquoted heredoc body: quotes are text, and
 * only `$` and backticks expand. Undefined when the text ends with a frame or
 * quote still open and holds a substitution opener, or when it meets syntax
 * the reader refuses to model.
 *
 * `holdsOpener` says the whole call holds a substitution opener, where
 * `text` is only part of it (the heredoc reader's command, without the
 * bodies it removed): the refusals that depend on an opener then apply even
 * when the opener is in a removed body.
 */
export function readSubstitutions(text: string, mode: "command" | "body" = "command", holdsOpener = false): string[] | undefined {
  const s: Scanner = {
    text,
    n: text.length,
    mode,
    // Looked for with every line continuation dropped, as the loop reads
    // `$`+pair+`(` as `$(`; that can only find more openers.
    hasOpener: holdsOpener || OPENER.test(text.replaceAll("\\\n", "")),
    i: 0,
    stack: [],
    texts: [],
    openSubs: 0,
    openParens: 0,
    wordStart: true,
    lastChar: "",
    closer: "none",
    openString: false,
  };

  // The only loop that drives the reader.
  while (s.i < s.n) {
    // The reader step: a line continuation is dropped before any rule sees it.
    if (text.charAt(s.i) === "\\" && text.charAt(s.i + 1) === "\n") {
      s.i += 2;
      continue;
    }
    if (step(s) === REFUSE) return undefined;
  }

  if ((s.stack.length > 0 || s.openString) && s.hasOpener) return undefined;
  return s.texts;
}

/** One character (or construct) at `s.i`, read by the rules of the context on top of the stack. */
function step(s: Scanner): Step {
  const c = s.text.charAt(s.i);
  const top = s.stack.at(-1);
  if (top?.kind === "bt") return stepBacktick(s, c);
  if (c === "\\") {
    // A backslash and the character it escapes, which starts no word.
    s.i += 2;
    s.wordStart = false;
    s.lastChar = "\\";
    s.closer = "none";
    return DONE;
  }

  const command = top === undefined ? s.mode === "command" : top.kind === "sub" || top.kind === "paren";
  if (s.mode === "body" && s.openSubs > 0 && c === "<" && s.text.charAt(skip(s, s.i + 1)) === "<") return REFUSE;
  if (command) {
    const before = stepWordStart(s, c);
    if (before !== NOT_MINE) return before;
  }

  const prevWordStart = s.wordStart;
  const prevChar = s.lastChar;
  s.wordStart = false;
  s.closer = "none";
  s.lastChar = c;

  const expanded = stepExpansion(s, c, top, command);
  if (expanded !== NOT_MINE) return expanded;
  if (top === undefined && !command) return stepText(s);
  if (top?.kind === "dq") {
    if (c === '"') pop(s, s.i);
    return stepText(s);
  }
  if (top?.kind === "brace") return stepBrace(s, c, top);
  if (top?.kind === "arith" || top?.kind === "arithB") return stepArith(s, c, top, prevChar);
  return stepCommand(s, c, top, prevWordStart);
}

/** Inside a backtick only a backslash and the closing backtick act; the text is read again on its own. */
function stepBacktick(s: Scanner, c: string): Step {
  if (c === "\\") {
    s.i += 2;
  } else if (c === "`") {
    pop(s, s.i);
    s.i += 1;
    s.wordStart = false;
    s.lastChar = c;
    s.closer = "none";
  } else {
    s.i += 1;
  }
  return DONE;
}

/** At a word start in command context: a comment, or a `case` the reader does not model. */
function stepWordStart(s: Scanner, c: string): Step {
  if (!s.wordStart) return NOT_MINE;
  if (c === "#") {
    // Bash does not read a comment here in every case, and a misread one could hide a substitution.
    if (s.hasOpener && (s.openParens > 0 || s.lastChar === "|" || s.closer === "paren" || s.closer === "arith")) return REFUSE;
    // A comment runs to the end of its line; a backslash in it is text.
    const newline = s.text.indexOf("\n", s.i);
    s.i = newline === -1 ? s.n : newline;
    return DONE;
  }
  // A `case` pattern's `)` would close the substitution early.
  if (c === "c" && s.openSubs > 0 && startsCase(s)) return REFUSE;
  return NOT_MINE;
}

/** Wherever `$` expands (command, double quotes, body, `${…}` and arithmetic): `$(`, `$((`, `$[`, `${`, `$'` and backticks. */
function stepExpansion(s: Scanner, c: string, top: Frame | undefined, command: boolean): Step {
  if (c === "`") {
    push(s, "bt", s.i + 1);
    s.i += 1;
    return DONE;
  }
  if (c !== "$") return NOT_MINE;
  const j1 = skip(s, s.i + 1);
  const c1 = s.text.charAt(j1);
  if (c1 === "(") {
    const j2 = skip(s, j1 + 1);
    if (s.text.charAt(j2) === "(") {
      push(s, "arith", j2 + 1, true);
      s.i = j2 + 1;
    } else {
      push(s, "sub", j1 + 1);
      s.i = j1 + 1;
      s.wordStart = true;
    }
    s.lastChar = "(";
    return DONE;
  }
  if (c1 === "[" || c1 === "{") {
    push(s, c1 === "[" ? "arithB" : "brace", j1 + 1);
    s.i = j1 + 1;
    s.lastChar = c1;
    return DONE;
  }
  if (c1 === "'") {
    // An ANSI-C string where `'` quotes; in a `${…}` that sits in double quotes or a body, bash's reading is ambiguous.
    if (top?.kind === "brace") {
      if (top.origin !== "command") return REFUSE;
      return skipAnsi(s, j1);
    }
    if (command) return skipAnsi(s, j1);
  }
  s.i += 1;
  return DONE;
}

/** Text in double quotes or at the top level of a body. */
function stepText(s: Scanner): Step {
  s.i += 1;
  return DONE;
}

/**
 * Inside `${…}`: `}` closes, `"` opens double quotes, and where the `${` sits
 * in command context `'` quotes. There bash also runs a `<(` or `>(`, but
 * its text ends at the first `}`, not at its `)`, and holds no comment: the
 * reader does not model that, so it refuses.
 */
function stepBrace(s: Scanner, c: string, top: Frame): Step {
  if (c === "'") {
    if (top.origin !== "command") return REFUSE;
    skipSingle(s);
    return DONE;
  }
  if ((c === "<" || c === ">") && top.origin === "command" && s.text.charAt(skip(s, s.i + 1)) === "(") return REFUSE;
  if (c === "}") pop(s, s.i);
  else if (c === '"') push(s, "dq", s.i + 1);
  s.i += 1;
  return DONE;
}

/** Inside `((…))`, `$((…))` or `$[…]`: parens and brackets are counted, and no `'` or comment is read. */
function stepArith(s: Scanner, c: string, top: Frame, prevChar: string): Step {
  if (c === "'") return REFUSE;
  if (c === "#") {
    // Base notation (`16#ff`) and `$#` only.
    if (!/^[A-Za-z0-9_$]$/.test(prevChar)) return REFUSE;
  } else if (c === '"') {
    push(s, "dq", s.i + 1);
  } else if (c === "(") {
    top.count += 1;
  } else if (c === "[" && top.kind === "arithB") {
    top.bracket += 1;
  } else if (c === "]" && top.kind === "arithB") {
    if (top.bracket > 0) top.bracket -= 1;
    else pop(s, s.i);
  } else if (c === ")") {
    if (top.count > 0) {
      top.count -= 1;
    } else {
      // Only the `))` that closes a `((` frame; bash may read anything else as subshells.
      const j1 = skip(s, s.i + 1);
      if (top.kind !== "arith" || s.text.charAt(j1) !== ")") return REFUSE;
      pop(s, s.i);
      s.i = j1 + 1;
      if (!top.dollar) {
        s.wordStart = true;
        s.closer = "arith";
      }
      return DONE;
    }
  }
  s.i += 1;
  return DONE;
}

/** Command context: the top level of a command, or inside `$(`, `<(`, `>(` or `(`. */
function stepCommand(s: Scanner, c: string, top: Frame | undefined, prevWordStart: boolean): Step {
  if (c === "'") {
    skipSingle(s);
    return DONE;
  }
  if (c === '"') {
    push(s, "dq", s.i + 1);
    s.i += 1;
    return DONE;
  }
  if (c === "<" || c === ">") {
    const j1 = skip(s, s.i + 1);
    if (s.text.charAt(j1) === "(") {
      push(s, "sub", j1 + 1);
      s.i = j1 + 1;
      s.wordStart = true;
      s.lastChar = "(";
      return DONE;
    }
  }
  if (c === "(") {
    const j1 = skip(s, s.i + 1);
    if (prevWordStart && s.text.charAt(j1) === "(") {
      push(s, "arith", j1 + 1);
      s.i = j1 + 1;
    } else {
      push(s, "paren", s.i + 1);
      s.i += 1;
      s.wordStart = true;
    }
    return DONE;
  }
  if (c === ")") {
    if (top?.kind === "sub") {
      pop(s, s.i);
    } else {
      // It closes a plain `(`, or nothing; either way a word starts after it.
      if (top?.kind === "paren") {
        pop(s, s.i);
        s.closer = "paren";
      }
      s.wordStart = true;
    }
    s.i += 1;
    return DONE;
  }
  s.wordStart = WORD_BREAK.includes(c);
  s.i += 1;
  return DONE;
}

/** The first position at or after `j` that is not a line continuation. */
function skip(s: Scanner, j: number): number {
  let k = j;
  while (s.text.charAt(k) === "\\" && s.text.charAt(k + 1) === "\n") k += 2;
  return k;
}

function push(s: Scanner, kind: Kind, start: number, dollar = false): void {
  const top = s.stack.at(-1);
  let origin: Origin;
  if (top === undefined) origin = s.mode === "body" ? "body" : "command";
  else if (top.kind === "sub" || top.kind === "paren") origin = "command";
  else if (top.kind === "brace") origin = top.origin;
  else origin = "double";
  s.stack.push({ kind, origin, start, dollar, count: 0, bracket: 0 });
  if (kind === "sub" || kind === "bt") s.openSubs += 1;
  if (kind === "paren") s.openParens += 1;
}

/** Pops the top frame, whose text ends at `end`, and records it when it was the outermost substitution. */
function pop(s: Scanner, end: number): void {
  const frame = s.stack.pop();
  if (frame === undefined) return;
  if (frame.kind === "paren") s.openParens -= 1;
  if (frame.kind !== "sub" && frame.kind !== "bt") return;
  s.openSubs -= 1;
  if (s.openSubs > 0) return;
  const inner = s.text.slice(frame.start, end);
  s.texts.push(frame.kind === "bt" ? inner.replace(frame.origin === "double" ? /\\([`$\\"])/g : /\\([`$\\])/g, "$1") : inner);
}

/** Skips the `'` string at `s.i`; a backslash in it is text. */
function skipSingle(s: Scanner): void {
  const close = s.text.indexOf("'", s.i + 1);
  if (close === -1) {
    s.openString = true;
    s.i = s.n;
  } else {
    s.i = close + 1;
  }
}

/** Skips the `$'` string whose quote is at `open`; a line continuation in it is refused. */
function skipAnsi(s: Scanner, open: number): Step {
  let j = open + 1;
  while (j < s.n) {
    const ch = s.text.charAt(j);
    if (ch === "\\") {
      if (s.text.charAt(j + 1) === "\n") return REFUSE;
      j += 2;
    } else if (ch === "'") {
      s.i = j + 1;
      s.lastChar = "'";
      return DONE;
    } else {
      j += 1;
    }
  }
  s.openString = true;
  s.i = s.n;
  return DONE;
}

/** True when the word `case` starts at `s.i` (read with line continuations dropped). */
function startsCase(s: Scanner): boolean {
  let j = s.i;
  for (const ch of "case") {
    j = skip(s, j);
    if (s.text.charAt(j) !== ch) return false;
    j += 1;
  }
  j = skip(s, j);
  return j >= s.n || CASE_END.includes(s.text.charAt(j));
}
