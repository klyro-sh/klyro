/**
 * One sentence per line in Markdown, so that two pull requests conflict in a
 * document only when they touch the same or neighbouring sentences. Only line
 * breaks inside paragraphs and list items move, so the text renders the same.
 * `./zuke reflow` writes the files of SENTENCE_PER_LINE in this form, and
 * test/markdown-lines.test.ts fails when one of them is not in it.
 *
 * Where a rule is in doubt, a line stays as it is: a long line does no harm.
 *
 * No imports, so build.ts can load this file directly with Node's type
 * stripping.
 */

/** The files that hold one sentence per line, relative to the repo's root. */
export const SENTENCE_PER_LINE: readonly string[] = ["AGENTS.md"];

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
  const lines = text.split("\n");
  const blocks: Block[] = [];
  /** The column the text of each open list item starts at, outermost first. */
  const items: number[] = [];
  let open: Paragraph | undefined;
  let fence: { mark: string; indent: number } | undefined;
  /** The end mark of the HTML the line is in. */
  let rawHtml: RegExp | undefined;
  /** In a block whose every line stays until a blank one: a table, a quote, HTML. */
  let untilBlank = false;

  const keep = (line: string): void => {
    open = undefined;
    blocks.push({ kind: "fixed", line });
  };

  for (const [i, line] of lines.entries()) {
    const trimmed = line.trim();
    if (rawHtml !== undefined) {
      keep(line);
      if (rawHtml.test(line)) rawHtml = undefined;
      continue;
    }
    if (fence !== undefined) {
      // A line left of the fence's list item ends the item, and the fence with it.
      if (trimmed === "" || indentOf(line) >= fence.indent) {
        keep(line);
        if (trimmed.startsWith(fence.mark) && trimmed.replaceAll(fence.mark.charAt(0), "") === "") fence = undefined;
        continue;
      }
      fence = undefined;
    }
    if (trimmed === "") {
      untilBlank = false;
      keep(line);
      continue;
    }

    let lead = line.length - line.trimStart().length;
    let column = indentOf(line);
    let rest = line.slice(lead);
    // The underline of a heading: the lines above it are the heading's text.
    if (open !== undefined && SETEXT_UNDERLINE.test(rest)) {
      const heading: Paragraph = open;
      blocks.pop();
      for (const l of heading.lines) keep(l);
      keep(line);
      continue;
    }

    const listStart = LIST_MARKER.test(rest) && !THEMATIC_BREAK.test(rest);
    if (untilBlank && !listStart && !HEADING.test(rest)) {
      keep(line);
      continue;
    }
    untilBlank = false;
    const starts = startsBlock(rest);
    if (open !== undefined && !starts) {
      if (!TABLE_DELIMITER.test(lines[i + 1]?.trim() ?? "") || !rest.includes("|")) {
        open.lines.push(line);
        continue;
      }
    }

    while (items.length > 0 && column < items.at(-1)!) items.pop();
    // Code by its indent. After an open paragraph the same line would be its text.
    if (open === undefined && column >= (items.at(-1) ?? 0) + 4) {
      keep(line);
      continue;
    }
    let code = false;
    while (!THEMATIC_BREAK.test(rest)) {
      const marker = LIST_MARKER.exec(rest)?.[0];
      if (marker === undefined) break;
      const after = rest.slice(marker.length);
      const text = after.trimStart();
      const gap = after.length - text.length;
      code = gap > 4;
      column += marker.length + (text === "" || code ? 1 : gap);
      items.push(column);
      lead += marker.length + gap;
      rest = text;
      if (code) break;
    }
    const opened = FENCE.exec(rest);
    if (code || rest === "") keep(line);
    else if (opened !== null) {
      keep(line);
      fence = { mark: (opened[1] ?? opened[2])!, indent: items.at(-1) ?? 0 };
    } else if (rest.startsWith("<")) {
      keep(line);
      const raw = RAW_HTML.find(([start]) => start.test(rest));
      if (raw === undefined) untilBlank = true;
      else if (!raw[1].test(rest)) rawHtml = raw[1];
    } else if (/^[|>]/.test(rest) || (rest.includes("|") && TABLE_DELIMITER.test(lines[i + 1]?.trim() ?? ""))) {
      keep(line);
      untilBlank = true;
    } else if (startsBlock(rest)) keep(line);
    else {
      open = { kind: "paragraph", lines: [line], lead, indent: items.at(-1) ?? 0 };
      blocks.push(open);
    }
  }
  return blocks;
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

/** A sentence's end with the closing marks after it, one space, and what may start the next one. */
const SENTENCE_END = /[.!?](?:["'”’)\]}*_~])* (?=[\p{Lu}\d`"'“‘([{*_])/gu;
/** An abbreviation whose full stop does not end a sentence. */
const ABBREVIATION = /(?:^|[^\p{L}\p{N}])(?:e\.g|i\.e|etc|vs)\.$/iu;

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
