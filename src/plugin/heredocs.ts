/**
 * The heredoc reader behind the Bash guard (see withoutQuoted in hooks.ts):
 * it finds the heredoc bodies the shell reads, so the guard checks every
 * other line of a command.
 */

/**
 * One heredoc body the reader removed: its raw lines, and whether the shell
 * expands it (an unquoted delimiter). The guard does not read bodies yet: the
 * follow-up ticket klyro-sh/klyro#100, which checks command substitutions in
 * unquoted bodies, reads `readHeredocs(...).bodies` and `expands`.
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
 * The guard uses only `command`; `bodies` is for klyro-sh/klyro#100 (see
 * HeredocBody).
 */
export function readHeredocs(command: string): { command: string; bodies: readonly HeredocBody[] } {
  const unsure = { command, bodies: [] };
  const n = command.length;
  const bodies: HeredocBody[] = [];
  const stack: Frame[] = [];
  let pending: Opener[] = [];
  let out = "";
  let inDouble = false;
  let wordStart = true;
  let arithOpen = 0;
  let lastExt = false;
  let i = 0;

  const push = (kind: FrameKind): void => {
    const parent = stack.at(-1);
    const arith = ARITH_KINDS.has(kind) || (parent?.arith === true && (kind === "(" || kind === "ext"));
    stack.push({ kind, arith, outerDouble: inDouble });
    if (ARITH_KINDS.has(kind)) arithOpen += 1;
  };
  const pop = (): void => {
    const frame = stack.pop();
    if (frame === undefined) return;
    if (ARITH_KINDS.has(frame.kind)) arithOpen -= 1;
    inDouble = frame.outerDouble;
  };
  /** From an opener with no closing line on, the input as it was, without the bodies already removed (`cut`). */
  const copyRest = (opener: Opener, cut?: readonly [number, number]) => ({
    command: out.slice(0, opener.outStart) + (cut === undefined ? command.slice(opener.rawStart) : command.slice(opener.rawStart, cut[0]) + command.slice(cut[1])),
    bodies,
  });
  /**
   * After a context closes: an opener inside it has no closing line. Openers
   * wait at a depth that never falls while their line is open, so the last one
   * is the deepest, and only it needs a look on each close.
   */
  const closedEarly = (): Opener | undefined =>
    (pending.at(-1)?.depth ?? 0) > stack.length ? pending.find((opener) => opener.depth > stack.length) : undefined;

  while (i < n) {
    const c = command.charAt(i);
    const ext = lastExt;
    lastExt = false;

    if (inDouble) {
      const top = stack.at(-1);
      if (c === '"') {
        inDouble = false;
        out += c;
        i += 1;
      } else if (c === "\\") {
        out += command.slice(i, i + 2);
        i += 2;
      } else if (c === "`") {
        return unsure;
      } else if (c === "$" && (command.charAt(i + 1) === "{" || command.charAt(i + 1) === "[")) {
        return unsure;
      } else if (c === "$" && command.charAt(i + 1) === "(") {
        if (command.charAt(i + 2) === "(" || top?.kind === "${" || top?.kind === "$[") return unsure;
        push("$(");
        inDouble = false;
        out += "$(";
        i += 2;
        wordStart = true;
      } else {
        out += c;
        i += 1;
      }
      continue;
    }

    const top = stack.at(-1);
    const brace = top?.kind === "${" || top?.kind === "$[";

    if (c === "\n") {
      out += c;
      i += 1;
      wordStart = true;
      const first = pending[0];
      if (first === undefined) continue;
      if (arithOpen > 0) return unsure;
      for (let k = first.depth; k < stack.length; k++) {
        const frame = stack[k];
        if (frame !== undefined && CONTEXT_KINDS.has(frame.kind)) return unsure;
      }
      const bodyStart = i;
      for (const opener of pending) {
        const body = readBody(command, i, opener);
        if (body === undefined) return copyRest(opener, [bodyStart, i]);
        bodies.push({ text: body.text, expands: opener.expands });
        i = body.end;
      }
      pending = [];
      continue;
    }
    if (c === "\\") {
      // A backslash and the character after it; a line continuation keeps the word state.
      out += command.slice(i, i + 2);
      if (command.charAt(i + 1) !== "\n") wordStart = false;
      i += 2;
      continue;
    }
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      const end = close === -1 ? n : close + 1;
      out += command.slice(i, end);
      i = end;
      wordStart = false;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      out += c;
      i += 1;
      wordStart = false;
      continue;
    }
    if (c === "`") return unsure;
    if (c === "$") {
      const next = command.charAt(i + 1);
      if (next === "'") return unsure;
      if (next === "(") {
        if (brace) return unsure;
        if (command.charAt(i + 2) === "(") {
          push("$((");
          out += "$((";
          i += 3;
          wordStart = false;
        } else {
          push("$(");
          out += "$(";
          i += 2;
          wordStart = true;
        }
        continue;
      }
      if (next === "{" || next === "[") {
        push(next === "{" ? "${" : "$[");
        out += c + next;
        i += 2;
        wordStart = false;
        continue;
      }
      out += c;
      i += 1;
      wordStart = false;
      continue;
    }
    if (brace) {
      // Inside `${…}` and `$[…]` parens are text, and only the matching closer acts.
      if ((c === "<" || c === ">") && command.charAt(i + 1) === "(") return unsure;
      if ((c === "}" && top?.kind === "${") || (c === "]" && top?.kind === "$[")) pop();
      out += c;
      i += 1;
      wordStart = c === " " || c === "\t";
      continue;
    }
    if (c === "#" && wordStart && top?.arith !== true) {
      let j = i;
      while (j < n && command.charAt(j) !== "\n") {
        const ch = command.charAt(j);
        out += ch === "'" || ch === '"' || (ch === "\\" && command.charAt(j + 1) === "\n") ? "\u00b7" : ch;
        j += 1;
      }
      i = j;
      continue;
    }
    if (wordStart && stack.length > 0 && command.startsWith("case", i) && (i + 4 === n || /[\s;&|()<>]/.test(command.charAt(i + 4)))) {
      // A `case` pattern's `)` closes nothing, and the reader does not model it.
      return unsure;
    }
    if (c === "<" && top?.arith !== true) {
      const next = command.charAt(i + 1);
      if (next === "<" && command.charAt(i + 2) === "<") {
        out += "<<<";
        i += 3;
        wordStart = true;
        continue;
      }
      if (next === "<") {
        let j = i + 2;
        if (command.charAt(j) === "-") j += 1;
        while (command.charAt(j) === " " || command.charAt(j) === "\t") j += 1;
        const word = readDelimiter(command, j);
        if (word === "unsure") return unsure;
        if (word === undefined) {
          out += "<<";
          i += 2;
          wordStart = true;
          continue;
        }
        pending.push({ delim: word.delim, expands: word.expands, depth: stack.length, rawStart: i, outStart: out.length });
        out += "<<HEREDOC";
        i = word.end;
        wordStart = false;
        continue;
      }
      if (next === "(") {
        push("<(");
        out += "<(";
        i += 2;
        wordStart = true;
        continue;
      }
    }
    if (c === ">" && top?.arith !== true && command.charAt(i + 1) === "(") {
      push(">(");
      out += ">(";
      i += 2;
      wordStart = true;
      continue;
    }
    if (c === "(") {
      if (ext) {
        push("ext");
      } else if (command.charAt(i + 1) === "(") {
        push("((");
        out += "((";
        i += 2;
        wordStart = false;
        continue;
      } else {
        push("(");
      }
      out += c;
      i += 1;
      wordStart = true;
      continue;
    }
    if (c === ")") {
      if (top === undefined) {
        out += c;
        i += 1;
        wordStart = true;
        continue;
      }
      if (top.kind === "((" || top.kind === "$((") {
        if (command.charAt(i + 1) !== ")") return unsure;
        pop();
        out += "))";
        i += 2;
        wordStart = top.kind === "((";
      } else {
        pop();
        out += c;
        i += 1;
        wordStart = top.kind === "(";
      }
      const early = closedEarly();
      if (early !== undefined) return copyRest(early);
      continue;
    }
    out += c;
    i += 1;
    wordStart = c === " " || c === "\t" || c === ";" || c === "&" || c === "|" || c === "<" || c === ">";
    lastExt = EXTGLOB.includes(c);
  }

  if (arithOpen > 0) return unsure;
  const first = pending[0];
  if (first !== undefined) return copyRest(first);
  return { command: out, bodies };
}

/**
 * The delimiter word of a heredoc opener at `start`: undefined when there is
 * none, "unsure" for a word the reader does not model.
 */
function readDelimiter(command: string, start: number): { delim: string; expands: boolean; end: number } | "unsure" | undefined {
  let k = start;
  let delim = "";
  let quoted = false;
  while (k < command.length) {
    const ch = command.charAt(k);
    if (DELIMITER_END.includes(ch)) break;
    if (ch === "'" || ch === '"') {
      const close = command.indexOf(ch, k + 1);
      if (close === -1) return "unsure";
      const inner = command.slice(k + 1, close);
      // Bash keeps a backslash inside the quotes of a delimiter word.
      if (inner.includes("\\")) return "unsure";
      delim += inner;
      quoted = true;
      k = close + 1;
    } else if (ch === "\\") {
      const next = command.charAt(k + 1);
      if (next === "" || next === "\n") return "unsure";
      delim += next;
      quoted = true;
      k += 2;
    } else if (ch === "`") {
      return "unsure";
    } else {
      delim += ch;
      k += 1;
    }
  }
  if (k === start) return undefined;
  if (/\$['"(\[{]/.test(command.slice(start, k))) return "unsure";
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
