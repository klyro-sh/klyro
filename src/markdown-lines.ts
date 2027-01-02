/**
 * One sentence per line in Markdown, so that two pull requests conflict in a
 * document only when they touch the same or neighbouring sentences. Only line
 * breaks inside paragraphs and list items move, so the text renders the same.
 * `./zuke reflow` writes the files of SENTENCE_PER_LINE in this form, and
 * test/markdown-lines.test.ts fails when one of them is not in it.
 *
 * Where a rule is in doubt, a line stays as it is: a long line does no harm.
 *
 * The end of a sentence is found by a heuristic: a mark such as a full stop, and
 * the text after it. ABBREVIATION lists the exceptions, such as "e.g.". A wrong
 * break changes only the source, never the page; when a document holds another
 * abbreviation that is split, add it to that list.
 *
 * No imports, so build.ts can load this file directly with Node's type
 * stripping.
 */

/** The files that hold one sentence per line, relative to the repo's root. */
export const SENTENCE_PER_LINE: readonly string[] = ["AGENTS.md", "README.md", "SPEC.md"];

/** Consecutive lines of one paragraph, or of the text of one list item. */
interface Paragraph {
  readonly kind: "paragraph";
  /** The lines as they stand, the first with its indent and list markers. */
  readonly lines: string[];
  /** The length of the first line's indent and list markers. */
  readonly lead: number;
  /** The column a further line of the same list item starts at; 0 outside a list. */
  readonly indent: number;
}

/** A line that stays as it is. */
interface Fixed {
  readonly kind: "fixed";
  readonly line: string;
}

type Block = Paragraph | Fixed;

const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?=\s|$)/;
const HEADING = /^#{1,6}(?:\s|$)/;
const THEMATIC_BREAK = /^([-*_])(?:\s*\1){2,}\s*$/;
const SETEXT_UNDERLINE = /^(?:=+|-+)\s*$/;
const LINK_DEFINITION = /^\[[^\]]*\]:/;
/** The second row of a table, with or without a pipe at its start. */
const TABLE_DELIMITER = /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
const FENCE = /^(?:(`{3,})[^`]*|(~{3,}).*)$/;
/** HTML that ends at its own end mark, not at the next blank line. */
const RAW_HTML: ReadonlyArray<readonly [start: RegExp, end: RegExp]> = [
  // An HTML comment, spelt so that semgrep's parser takes it for no comment of its own.
  [/^<!-{2}/, /-{2}>/],
  [/^<(?:script|pre|style|textarea)(?:[\s>]|$)/i, /<\/(?:script|pre|style|textarea)>/i],
];

const HARD_BREAK = /(?: {2}|\\)$/;

/** The width of a line's indent, a tab counted up to the next multiple of four. */
function indentOf(line: string): number {
  let width = 0;
  for (const c of line) {
    if (c === " ") width++;
    else if (c === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

/** The paragraphs of `text`, whose line breaks may move, and every other line. */
function parse(text: string): Block[] {
  return new Parser(text.split("\n")).blocks();
}

/** A line's text after its indent and list markers. */
interface Opening {
  readonly rest: string;
  /** The length of the indent and the markers. */
  readonly lead: number;
  /** Whether the text is indented so far after its marker that it is code. */
  readonly code: boolean;
}

/** Reads a document line by line. Each `continue…` method says whether the line belongs to what is open, and then has taken it. */
class Parser {
  private readonly lines: readonly string[];
  private readonly found: Block[] = [];
  /** The column the text of each open list item starts at, outermost first. */
  private readonly items: number[] = [];
  private paragraph: Paragraph | undefined;
  private fence: { readonly mark: string; readonly indent: number } | undefined;
  /** The end mark of the HTML the line is in. */
  private rawHtml: RegExp | undefined;
  /** In a block whose every line stays until a blank one: a table, a quote, HTML. */
  private untilBlank = false;

  constructor(lines: readonly string[]) {
    this.lines = lines;
  }

  blocks(): Block[] {
    for (const [i, line] of this.lines.entries()) {
      if (this.continueRawHtml(line) || this.continueFence(line) || this.blank(line)) continue;
      if (this.continueHeading(line) || this.continueUntilBlank(line) || this.continueParagraph(line, i)) continue;
      this.start(line, i);
    }
    return this.found;
  }

  /** Takes a line as it is, which ends an open paragraph. */
  private keep(line: string): void {
    this.paragraph = undefined;
    this.found.push({ kind: "fixed", line });
  }

  private continueRawHtml(line: string): boolean {
    if (this.rawHtml === undefined) return false;
    this.keep(line);
    if (this.rawHtml.test(line)) this.rawHtml = undefined;
    return true;
  }

  private continueFence(line: string): boolean {
    if (this.fence === undefined) return false;
    const { mark, indent } = this.fence;
    const trimmed = line.trim();
    // A line left of the fence's list item ends the item, and the fence with it.
    if (trimmed !== "" && indentOf(line) < indent) {
      this.fence = undefined;
      return false;
    }
    this.keep(line);
    if (trimmed.startsWith(mark) && trimmed.replaceAll(mark.charAt(0), "") === "") this.fence = undefined;
    return true;
  }

  private blank(line: string): boolean {
    if (line.trim() !== "") return false;
    this.untilBlank = false;
    this.keep(line);
    return true;
  }

  /** The underline of a heading: the lines of the paragraph above it are the heading's text, and stay too. */
  private continueHeading(line: string): boolean {
    if (this.paragraph === undefined || !SETEXT_UNDERLINE.test(line.trimStart())) return false;
    const { lines } = this.paragraph;
    this.found.pop();
    for (const heading of [...lines, line]) this.keep(heading);
    return true;
  }

  private continueUntilBlank(line: string): boolean {
    if (!this.untilBlank) return false;
    const rest = line.trimStart();
    this.untilBlank = !HEADING.test(rest) && (!LIST_MARKER.test(rest) || THEMATIC_BREAK.test(rest));
    if (this.untilBlank) this.keep(line);
    return this.untilBlank;
  }

  private continueParagraph(line: string, i: number): boolean {
    const rest = line.trimStart();
    if (this.paragraph === undefined || startsBlock(rest) || this.isTableHeader(rest, i)) return false;
    this.paragraph.lines.push(line);
    return true;
  }

  /** Whether the line is a table's first row, by the row of dashes under it. */
  private isTableHeader(rest: string, i: number): boolean {
    return rest.includes("|") && TABLE_DELIMITER.test(this.lines[i + 1]?.trim() ?? "");
  }

  /** Takes a line that starts a block of its own. */
  private start(line: string, i: number): void {
    const column = indentOf(line);
    while (this.items.length > 0 && column < this.items.at(-1)!) this.items.pop();
    // Code by its indent. After an open paragraph the same line would be its text.
    if (this.paragraph === undefined && column >= this.itemIndent() + 4) return this.keep(line);

    const { rest, lead, code } = this.openItems(line, column);
    if (code || rest === "") this.keep(line);
    else if (this.opensFence(rest)) this.keep(line);
    else if (rest.startsWith("<")) {
      this.keep(line);
      this.openHtml(rest);
    } else if (/^[|>]/.test(rest) || this.isTableHeader(rest, i)) {
      this.keep(line);
      this.untilBlank = true;
    } else if (startsBlock(rest)) this.keep(line);
    else {
      this.paragraph = { kind: "paragraph", lines: [line], lead, indent: this.itemIndent() };
      this.found.push(this.paragraph);
    }
  }

  private itemIndent(): number {
    return this.items.at(-1) ?? 0;
  }

  /** Opens an item for each list marker at the line's start, which is at `column`. */
  private openItems(line: string, column: number): Opening {
    let rest = line.trimStart();
    while (!THEMATIC_BREAK.test(rest)) {
      const marker = LIST_MARKER.exec(rest)?.[0];
      if (marker === undefined) break;
      const after = rest.slice(marker.length);
      const text = after.trimStart();
      const gap = after.length - text.length;
      const code = gap > 4;
      column += marker.length + (text === "" || code ? 1 : gap);
      this.items.push(column);
      rest = text;
      if (code) return { rest, lead: line.length - rest.length, code };
    }
    return { rest, lead: line.length - rest.length, code: false };
  }

  private opensFence(rest: string): boolean {
    const opened = FENCE.exec(rest);
    if (opened === null) return false;
    this.fence = { mark: (opened[1] ?? opened[2])!, indent: this.itemIndent() };
    return true;
  }

  private openHtml(rest: string): void {
    const raw = RAW_HTML.find(([start]) => start.test(rest));
    if (raw === undefined) this.untilBlank = true;
    else if (!raw[1].test(rest)) this.rawHtml = raw[1];
  }
}

/** Whether a line that starts with `rest`, after its indent, starts a block of its own even under an open paragraph. */
function startsBlock(rest: string): boolean {
  return (
    /^[|><]/.test(rest) ||
    LIST_MARKER.test(rest) ||
    HEADING.test(rest) ||
    THEMATIC_BREAK.test(rest) ||
    SETEXT_UNDERLINE.test(rest) ||
    LINK_DEFINITION.test(rest) ||
    FENCE.test(rest)
  );
}

/**
 * Whether `rest` could start a block once it stands at the start of a line. It
 * says so more often than `startsBlock`, since only a part of `rest` may stay
 * on that line.
 */
function couldStartBlock(rest: string): boolean {
  return startsBlock(rest) || /^(?:#|[-*_=]\s|```|~~~|\*\*\*|---|___|===)/.test(rest);
}

/** A paragraph's lines joined, one string per part between hard line breaks. */
function joined(paragraph: Paragraph): string[] {
  const parts: string[] = [];
  let hard = true;
  for (const line of paragraph.lines) {
    if (hard) parts.push(line);
    else parts.push(`${parts.pop()!.trimEnd()} ${line.trimStart()}`);
    hard = HARD_BREAK.test(line);
  }
  return parts;
}

/** The end of the code span that starts at `at`; `closed` is false, and `end` the end of its backticks, when no run of as many closes it. */
function codeSpanEnd(text: string, at: number): { end: number; closed: boolean } {
  const mark = /^`+/.exec(text.slice(at))![0];
  for (const m of text.slice(at + mark.length).matchAll(/`+/g)) {
    if (m[0].length === mark.length) return { end: at + mark.length + m.index + mark.length, closed: true };
  }
  return { end: at + mark.length, closed: false };
}

/**
 * For each character, whether it stands inside inline code, square brackets
 * (which may be a link's text), a link's target or an HTML tag.
 */
function protectedAt(text: string): boolean[] {
  const inside = new Array<boolean>(text.length).fill(false);
  const brackets: number[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    let end = i + 1;
    if (c === "\\") end = i + 2;
    else if (c === "`") {
      const span = codeSpanEnd(text, i);
      end = span.end;
      if (span.closed) inside.fill(true, i, end);
    } else if (c === "<") {
      const tag = /^<(?:!--[\s\S]*?--|[A-Za-z/][^>]*)>/.exec(text.slice(i));
      if (tag !== null) {
        end = i + tag[0].length;
        inside.fill(true, i, end);
      }
    } else if (c === "[") brackets.push(i);
    else if (c === "]") {
      const start = brackets.pop();
      if (start !== undefined) {
        const target = /^\((?:[^()\\]|\\.|\([^()]*\))*\)/.exec(text.slice(end));
        if (target !== null) end += target[0].length;
        inside.fill(true, start, end);
      }
    }
    i = end;
  }
  return inside;
}

/**
 * A sentence's end with the closing marks after it, one space, and what may start
 * the next one. Before a lower-case letter a sentence ends only when no quotation
 * mark or backtick is among the closing marks, and not after a run of dots: in
 * `it shows "Run it here." and a link` it goes on.
 */
const SENTENCE_END = /[.!?](?:["'”’)\]}*_~`])* (?=[\p{Lu}\d`"'“‘([{*_])|(?<!\.)[.!?][)\]}*_~]* (?=\p{Ll})/gu;
/** An abbreviation whose full stop does not end a sentence. */
const ABBREVIATION = /(?:^|[^\p{L}\p{N}])(?:e\.g|i\.e|etc|vs|cf|approx|incl)\.$/iu;

/** `parts` with each sentence of a part as a string of its own. The first part starts with `lead` characters that are no text. */
function sentences(parts: readonly string[], lead: number): string[] {
  const text = parts.join("\n");
  const inside = protectedAt(" ".repeat(lead) + text.slice(lead));
  const result: string[] = [];
  let offset = 0;
  for (const part of parts) {
    let start = 0;
    for (const m of part.matchAll(SENTENCE_END)) {
      const next = m.index + m[0].length;
      if (offset + m.index < lead || inside[offset + next - 1] === true) continue;
      if (ABBREVIATION.test(part.slice(0, m.index + 1)) || couldStartBlock(part.slice(next))) continue;
      result.push(part.slice(start, next - 1));
      start = next;
    }
    result.push(part.slice(start));
    offset += part.length + 1;
  }
  return result;
}

/** The lines of each paragraph and list item joined into one line, except at a hard line break. */
export function unwrap(text: string): string {
  return parse(text)
    .flatMap((block) => (block.kind === "fixed" ? [block.line] : joined(block)))
    .join("\n");
}

/** `unwrap`, then each sentence on its own line, indented to the text of its list item. */
export function reflow(text: string): string {
  return parse(text)
    .flatMap((block) => {
      if (block.kind === "fixed") return [block.line];
      const indent = " ".repeat(block.indent);
      const [first, ...others] = sentences(joined(block), block.lead);
      return [first!, ...others.map((sentence) => indent + sentence.trimStart())];
    })
    .join("\n");
}
