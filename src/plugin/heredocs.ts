/**
 * The heredoc reader behind the Bash guard (see withoutQuoted in hooks.ts):
 * it finds the heredoc bodies the shell reads, so the guard checks every
 * other line of a command.
 */

/**
 * One heredoc body the reader removed: its raw lines, and whether the shell
 * expands it (an unquoted delimiter). The guard checks the command
 * substitutions in each body that expands (substitutionTexts in hooks.ts),
 * from `readHeredocsExactly(...).bodies`.
 */
export interface HeredocBody {
  readonly text: string;
  readonly expands: boolean;
}

type FrameKind = "$(" | "<(" | ">(" | "(" | "((" | "$((" | "$[" | "${" | "ext";
interface Frame {
  readonly kind: FrameKind;
  /** Inside `((`, `$((`, `$[` or `${`: no comment and no heredoc opener starts here. */
  readonly arith: boolean;
  /** The `$(` was opened inside double quotes, which resume when it closes. */
  readonly outerDouble: boolean;
}
interface Opener {
  readonly delim: string;
  readonly expands: boolean;
  /** The stack depth at the opener: a context that closes below it ends its line early. */
  readonly depth: number;
  readonly rawStart: number;
  readonly outStart: number;
}

const ARITH_KINDS: ReadonlySet<FrameKind> = new Set(["((", "$((", "$[", "${"]);
const CONTEXT_KINDS: ReadonlySet<FrameKind> = new Set(["$(", "<(", ">("]);
const DELIMITER_END = " \t\n;&|<>()";
const EXTGLOB = "?*+@!";

/** What readHeredocs returns: the command as the guard checks it, and the bodies it removed. */
export type HeredocResult = { command: string; bodies: readonly HeredocBody[] };

/**
 * Finds the heredocs the shell would read in a command, in one left-to-right
 * pass, and returns the command with each `<<WORD` turned into `<<HEREDOC`
 * and each body (with its closing line) removed. The rest of an opening line
 * stays, so a command after the opener is still checked. Comment text stays
 * too, with its quotes (and a backslash that ends it) turned into a middle dot, so the
 * quote pass opens no quote there.
 *
 * It models only what it must. When it meets syntax it does not model (a
 * backtick, `$'…'`, a `case` inside a subshell or substitution, a `${`, `$[`
 * or `$((` inside double quotes, an odd delimiter word, an unclosed `${`) it
 * gives up on the whole command: it returns the input unchanged with no
 * bodies. An opener with no closing line keeps its text, and from it on the
 * input is copied unchanged.
 *
 * The guard's readings use only `command`; its substitution check reads
 * `bodies` through readHeredocsExactly (see HeredocBody).
 */
export function readHeredocs(command: string): HeredocResult {
  return readAll(command).result;
}

/**
 * readHeredocs's result, only when the reader was exact: undefined when it
 * gave up on the command, or copied the rest of it after an opener with no
 * closing line. Then body text may still be in `command`.
 */
export function readHeredocsExactly(command: string): HeredocResult | undefined {
  const { result, exact } = readAll(command);
  return exact ? result : undefined;
}

/** The reader's loop: its result, and whether it read every heredoc to its closing line. */
function readAll(command: string): { result: HeredocResult; exact: boolean } {
  const s: Scanner = { command, n: command.length, i: 0, out: "", inDouble: false, wordStart: true, arithOpen: 0, lastExt: false, stack: [], pending: [], bodies: [] };
  const unchanged: HeredocResult = { command, bodies: [] };

  // The only loop that drives the reader: each step consumes at least one
  // character, or ends the read with a result.
  while (s.i < s.n) {
    const c = command.charAt(s.i);
    const ext = s.lastExt;
    s.lastExt = false;

    if (s.inDouble) {
      if (stepDouble(s, c) === UNSURE) return { result: unchanged, exact: false };
      continue;
    }

    const top = s.stack.at(-1);
    const brace = top?.kind === "${" || top?.kind === "$[";

    if (c === "\n") {
      const done = stepNewline(s);
      if (done === UNSURE) return { result: unchanged, exact: false };
      if (typeof done === "object") return { result: done, exact: false };
      continue;
    }
    if (c === "\\") {
      // A backslash and the character after it; a line continuation keeps the word state.
      s.out += command.slice(s.i, s.i + 2);
      if (command.charAt(s.i + 1) !== "\n") s.wordStart = false;
      s.i += 2;
      continue;
    }
    if (c === "'") {
      const close = command.indexOf("'", s.i + 1);
      const end = close === -1 ? s.n : close + 1;
      s.out += command.slice(s.i, end);
      s.i = end;
      s.wordStart = false;
      continue;
    }
    if (c === '"') {
      s.inDouble = true;
      s.out += c;
      s.i += 1;
      s.wordStart = false;
      continue;
    }
    if (c === "`") return { result: unchanged, exact: false };
    if (c === "$") {
      const next = command.charAt(s.i + 1);
      if (next === "'") return { result: unchanged, exact: false };
      if (next === "(") {
        if (brace) return { result: unchanged, exact: false };
        if (command.charAt(s.i + 2) === "(") {
          push(s, "$((");
          s.out += "$((";
          s.i += 3;
          s.wordStart = false;
        } else {
          push(s, "$(");
          s.out += "$(";
          s.i += 2;
          s.wordStart = true;
        }
        continue;
      }
      if (next === "{" || next === "[") {
        push(s, next === "{" ? "${" : "$[");
        s.out += c + next;
        s.i += 2;
        s.wordStart = false;
        continue;
      }
      s.out += c;
      s.i += 1;
      s.wordStart = false;
      continue;
    }
    if (brace) {
      // Inside `${…}` and `$[…]` parens are text, and only the matching closer acts.
      if ((c === "<" || c === ">") && command.charAt(s.i + 1) === "(") return { result: unchanged, exact: false };
      if ((c === "}" && top?.kind === "${") || (c === "]" && top?.kind === "$[")) pop(s);
      s.out += c;
      s.i += 1;
      s.wordStart = c === " " || c === "\t";
      continue;
    }
    if (c === "#" && s.wordStart && top?.arith !== true) {
      let j = s.i;
      while (j < s.n && command.charAt(j) !== "\n") {
        const ch = command.charAt(j);
        s.out += ch === "'" || ch === '"' || (ch === "\\" && command.charAt(j + 1) === "\n") ? "·" : ch;
        j += 1;
      }
      s.i = j;
      continue;
    }
    if (s.wordStart && s.stack.length > 0 && command.startsWith("case", s.i) && (s.i + 4 === s.n || /[\s;&|()<>]/.test(command.charAt(s.i + 4)))) {
      // A `case` pattern's `)` closes nothing, and the reader does not model it.
      return { result: unchanged, exact: false };
    }
    if (c === "<" && top?.arith !== true) {
      const step = stepLess(s);
      if (step === UNSURE) return { result: unchanged, exact: false };
      if (step === HANDLED) continue;
    }
    if (c === ">" && top?.arith !== true && command.charAt(s.i + 1) === "(") {
      push(s, ">(");
      s.out += ">(";
      s.i += 2;
      s.wordStart = true;
      continue;
    }
    if (c === "(") {
      if (ext) {
        push(s, "ext");
      } else if (command.charAt(s.i + 1) === "(") {
        push(s, "((");
        s.out += "((";
        s.i += 2;
        s.wordStart = false;
        continue;
      } else {
        push(s, "(");
      }
      s.out += c;
      s.i += 1;
      s.wordStart = true;
      continue;
    }
    if (c === ")") {
      const done = stepClose(s, top);
      if (done === UNSURE) return { result: unchanged, exact: false };
      if (typeof done === "object") return { result: done, exact: false };
      continue;
    }
    s.out += c;
    s.i += 1;
    s.wordStart = c === " " || c === "\t" || c === ";" || c === "&" || c === "|" || c === "<" || c === ">";
    s.lastExt = EXTGLOB.includes(c);
  }

  if (s.arithOpen > 0) return { result: unchanged, exact: false };
  const first = s.pending[0];
  if (first !== undefined) return { result: copyRest(s, first), exact: false };
  return { result: { command: s.out, bodies: s.bodies }, exact: true };
}


/** The reader's state, which the loop and its steps share. */
interface Scanner {
  readonly command: string;
  readonly n: number;
  i: number;
  out: string;
  inDouble: boolean;
  wordStart: boolean;
  /** Open `((`, `$((`, `$[` and `${` frames. */
  arithOpen: number;
  /** The last character read was a plain `?`, `*`, `+`, `@` or `!`: a `(` after it opens an extglob group. */
  lastExt: boolean;
  readonly stack: Frame[];
  pending: Opener[];
  readonly bodies: HeredocBody[];
}

/** A step gave up on the whole command. */
const UNSURE = "unsure";
/** A step consumed its input; the loop goes on. */
const HANDLED = "handled";
/** A step did not apply; the loop reads the character as plain text. */
const NOT_MINE = "not-mine";
/** What a step returns: a signal for the loop, or the final result when the read ends early. */
type StepResult = typeof UNSURE | typeof HANDLED | typeof NOT_MINE | HeredocResult;

function push(s: Scanner, kind: FrameKind): void {
  const parent = s.stack.at(-1);
  const arith = ARITH_KINDS.has(kind) || (parent?.arith === true && (kind === "(" || kind === "ext"));
  s.stack.push({ kind, arith, outerDouble: s.inDouble });
  if (ARITH_KINDS.has(kind)) s.arithOpen += 1;
}

function pop(s: Scanner): void {
  const frame = s.stack.pop();
  if (frame === undefined) return;
  if (ARITH_KINDS.has(frame.kind)) s.arithOpen -= 1;
  s.inDouble = frame.outerDouble;
}

/** From an opener with no closing line on, the input as it was, without the bodies already removed (`cut`). */
function copyRest(s: Scanner, opener: Opener, cut?: readonly [number, number]): HeredocResult {
  const rest = cut === undefined ? s.command.slice(opener.rawStart) : s.command.slice(opener.rawStart, cut[0]) + s.command.slice(cut[1]);
  return { command: s.out.slice(0, opener.outStart) + rest, bodies: s.bodies };
}

/**
 * After a context closes: an opener inside it has no closing line. Openers
 * wait at a depth that never falls while their line is open, so the last one
 * is the deepest, and only it needs a look on each close.
 */
function closedEarly(s: Scanner): Opener | undefined {
  return (s.pending.at(-1)?.depth ?? 0) > s.stack.length ? s.pending.find((opener) => opener.depth > s.stack.length) : undefined;
}

/** One character (or escape) inside double quotes, where only `$(` opens a context. */
function stepDouble(s: Scanner, c: string): StepResult {
  const top = s.stack.at(-1);
  if (c === '"') {
    s.inDouble = false;
    s.out += c;
    s.i += 1;
  } else if (c === "\\") {
    s.out += s.command.slice(s.i, s.i + 2);
    s.i += 2;
  } else if (c === "`") {
    return UNSURE;
  } else if (c === "$" && (s.command.charAt(s.i + 1) === "{" || s.command.charAt(s.i + 1) === "[")) {
    return UNSURE;
  } else if (c === "$" && s.command.charAt(s.i + 1) === "(") {
    if (s.command.charAt(s.i + 2) === "(" || top?.kind === "${" || top?.kind === "$[") return UNSURE;
    push(s, "$(");
    s.inDouble = false;
    s.out += "$(";
    s.i += 2;
    s.wordStart = true;
  } else {
    s.out += c;
    s.i += 1;
  }
  return HANDLED;
}

/**
 * An unquoted newline. When openers wait, it ends their line, and their
 * bodies are read and removed here, in order.
 */
function stepNewline(s: Scanner): StepResult {
  s.out += "\n";
  s.i += 1;
  s.wordStart = true;
  const first = s.pending[0];
  if (first === undefined) return HANDLED;
  if (s.arithOpen > 0) return UNSURE;
  for (let k = first.depth; k < s.stack.length; k++) {
    const frame = s.stack[k];
    if (frame !== undefined && CONTEXT_KINDS.has(frame.kind)) return UNSURE;
  }
  const bodyStart = s.i;
  for (const opener of s.pending) {
    const body = readBody(s.command, s.i, opener);
    if (body === undefined) return copyRest(s, opener, [bodyStart, s.i]);
    s.bodies.push({ text: body.text, expands: opener.expands });
    s.i = body.end;
  }
  s.pending = [];
  return HANDLED;
}

/** An unquoted `<` outside arithmetic: `<<<`, a heredoc opener, or `<(`. Anything else is plain text. */
function stepLess(s: Scanner): StepResult {
  const next = s.command.charAt(s.i + 1);
  if (next === "<" && s.command.charAt(s.i + 2) === "<") {
    s.out += "<<<";
    s.i += 3;
    s.wordStart = true;
    return HANDLED;
  }
  if (next === "<") {
    let j = s.i + 2;
    if (s.command.charAt(j) === "-") j += 1;
    while (s.command.charAt(j) === " " || s.command.charAt(j) === "\t") j += 1;
    const word = readDelimiter(s.command, j);
    if (word === UNSURE) return UNSURE;
    if (word === undefined) {
      s.out += "<<";
      s.i += 2;
      s.wordStart = true;
      return HANDLED;
    }
    s.pending.push({ delim: word.delim, expands: word.expands, depth: s.stack.length, rawStart: s.i, outStart: s.out.length });
    s.out += "<<HEREDOC";
    s.i = word.end;
    s.wordStart = false;
    return HANDLED;
  }
  if (next === "(") {
    push(s, "<(");
    s.out += "<(";
    s.i += 2;
    s.wordStart = true;
    return HANDLED;
  }
  return NOT_MINE;
}

/** An unquoted `)`: it closes the top frame (`))` for arithmetic), or with no frame it is text that starts a word. */
function stepClose(s: Scanner, top: Frame | undefined): StepResult {
  if (top === undefined) {
    s.out += ")";
    s.i += 1;
    s.wordStart = true;
    return HANDLED;
  }
  if (top.kind === "((" || top.kind === "$((") {
    if (s.command.charAt(s.i + 1) !== ")") return UNSURE;
    pop(s);
    s.out += "))";
    s.i += 2;
    s.wordStart = top.kind === "((";
  } else {
    pop(s);
    s.out += ")";
    s.i += 1;
    s.wordStart = top.kind === "(";
  }
  const early = closedEarly(s);
  return early === undefined ? HANDLED : copyRest(s, early);
}

/**
 * The delimiter word of a heredoc opener at `start`: undefined when there is
 * none, UNSURE for a word the reader does not model.
 */
function readDelimiter(command: string, start: number): { delim: string; expands: boolean; end: number } | typeof UNSURE | undefined {
  let k = start;
  let delim = "";
  let quoted = false;
  while (k < command.length) {
    const ch = command.charAt(k);
    if (DELIMITER_END.includes(ch)) break;
    if (ch === "'" || ch === '"') {
      const close = command.indexOf(ch, k + 1);
      if (close === -1) return UNSURE;
      const inner = command.slice(k + 1, close);
      // Bash keeps a backslash inside the quotes of a delimiter word.
      if (inner.includes("\\")) return UNSURE;
      delim += inner;
      quoted = true;
      k = close + 1;
    } else if (ch === "\\") {
      const next = command.charAt(k + 1);
      if (next === "" || next === "\n") return UNSURE;
      delim += next;
      quoted = true;
      k += 2;
    } else if (ch === "`") {
      return UNSURE;
    } else {
      delim += ch;
      k += 1;
    }
  }
  if (k === start) return undefined;
  if (/\$['"(\[{]/.test(command.slice(start, k))) return UNSURE;
  return { delim, expands: !quoted, end: k };
}

/**
 * The body of one heredoc from `start`: its raw lines without the closing
 * line, and where the input goes on after the closing line and its newline.
 * Undefined when no line closes it.
 */
function readBody(command: string, start: number, opener: Opener): { text: string; end: number } | undefined {
  const n = command.length;
  let k = start;
  while (k < n) {
    const groupStart = k;
    // One line, or for an unquoted delimiter the lines a trailing odd run of
    // backslashes joins, as the shell joins them.
    const segments: string[] = [];
    let trailing = 0;
    for (;;) {
      const newline = command.indexOf("\n", k);
      const eol = newline === -1 ? n : newline;
      const segment = command.slice(k, eol);
      const run = trailingBackslashes(segment);
      trailing = run === segment.length && segments.length > 0 ? trailing + run : run;
      k = eol;
      if (opener.expands && trailing % 2 === 1 && eol < n) {
        segments.push(segment.slice(0, -1));
        trailing -= 1;
        k = eol + 1;
        continue;
      }
      segments.push(segment);
      break;
    }
    const line = trimSpacesAndTabs(segments.join(""));
    if (line === opener.delim) {
      return { text: groupStart === start ? "" : command.slice(start, groupStart - 1), end: k < n ? k + 1 : n };
    }
    k += 1;
  }
  return undefined;
}

/** Trims spaces and tabs only, never a carriage return, without a regex that could backtrack on a long run. */
function trimSpacesAndTabs(text: string): string {
  let from = 0;
  let to = text.length;
  while (from < to && (text.charAt(from) === " " || text.charAt(from) === "\t")) from += 1;
  while (to > from && (text.charAt(to - 1) === " " || text.charAt(to - 1) === "\t")) to -= 1;
  return text.slice(from, to);
}

function trailingBackslashes(text: string): number {
  let count = 0;
  while (count < text.length && text.charAt(text.length - 1 - count) === "\\") count += 1;
  return count;
}
