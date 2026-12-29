/**
 * How a decision's text is read (SPEC.md, "The open decision"): a small, fixed
 * set of formatting, which is not Markdown. A session wrote the text and it can
 * hold text from outside, so whatever no rule here names stays text. Nothing
 * here escapes: whoever shows a part makes its unseen characters visible. Like
 * src/refs.ts, it imports nothing from node, so the web app uses it too.
 */
import { githubPageUrl, githubShortRef, ticketFromParts } from "../github/refs.js";
import { ticketUrl } from "../refs.js";
import { LINE_END } from "../text.js";

/** A part of a line. A link's text is exactly what was written. */
export type InlinePart = { readonly kind: "text" | "code"; readonly text: string } | { readonly kind: "link"; readonly text: string; readonly href: string };

export interface Paragraph {
  readonly kind: "paragraph";
  /** Each line as it was written, in its parts. */
  readonly lines: readonly (readonly InlinePart[])[];
}

/** A command alone on its line, exactly as it stands between its backticks. */
export interface Command {
  readonly kind: "command";
  readonly command: string;
}

export interface ListItem {
  /** The number that was written; undefined in a list without numbers. */
  readonly number?: number;
  readonly blocks: readonly (Paragraph | Command)[];
}

export interface List {
  readonly kind: "list";
  readonly numbered: boolean;
  readonly items: readonly ListItem[];
}

export type TextBlock = Paragraph | Command | List;

/** A text as blocks: paragraphs, commands and lists. */
export function readBlocks(text: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  /** The list the lines now belong to, and the blocks of its last item. */
  let list: { numbered: boolean; items: ListItem[]; last: Array<Paragraph | Command> } | undefined;
  /** The lines of the paragraph that goes on. */
  let lines: InlinePart[][] | undefined;

  const add = (line: string) => {
    const into = list?.last ?? blocks;
    const command = commandOf(line);
    if (command !== undefined) {
      into.push({ kind: "command", command });
      lines = undefined;
      return;
    }
    if (lines === undefined) into.push({ kind: "paragraph", lines: (lines = []) });
    lines.push(inlineParts(line));
  };

  for (const written of text.split(LINE_END)) {
    const line = trimSpaces(written);
    if (line === "") {
      list = undefined;
      lines = undefined;
      continue;
    }
    const mark = markOf(line);
    if (mark === undefined) {
      add(line);
      continue;
    }
    const numbered = mark.number !== undefined;
    if (list === undefined || list.numbered !== numbered) {
      list = { numbered, items: [], last: [] };
      blocks.push({ kind: "list", numbered, items: list.items });
    }
    list.last = [];
    list.items.push({ ...(mark.number !== undefined ? { number: mark.number } : {}), blocks: list.last });
    lines = undefined;
    add(mark.rest);
  }
  return blocks;
}

/** A text on one line, with inline code and links only: each line end is a space. */
export function readInline(text: string): InlinePart[] {
  return text.split(LINE_END).flatMap((line, i) => (i === 0 ? inlineParts(line) : [{ kind: "text" as const, text: " " }, ...inlineParts(line)]));
}

/** How many commands stand alone on their line. */
export function countCommands(blocks: readonly TextBlock[]): number {
  return blocks.reduce((n, b) => n + (b.kind === "command" ? 1 : b.kind === "list" ? b.items.reduce((m, item) => m + countCommands(item.blocks), 0) : 0), 0);
}

/** Whether a command may be offered for copying: printable ASCII only, so that nothing in it is unseen or poses as another character. */
export function isCopyable(command: string): boolean {
  return /^[ -~]+$/.test(command);
}

/** The text without the spaces at its ends. By hand: a pattern for the end would try each run of spaces inside. */
function trimSpaces(text: string): string {
  let [start, end] = [0, text.length];
  while (start < end && text[start] === " ") start++;
  while (end > start && text[end - 1] === " ") end--;
  return text.slice(start, end);
}

/** The mark of a list's item, and the text after it. The line has no space at its ends, so a mark with no text after it does not match. */
function markOf(line: string): { number?: number; rest: string } | undefined {
  const mark = /^(?:[-*]|(\d{1,3})\.) /.exec(line);
  if (mark === null) return undefined;
  const rest = trimSpaces(line.slice(mark[0].length));
  return mark[1] === undefined ? { rest } : { number: Number(mark[1]), rest };
}

/** The command of a line that holds nothing but one text between two backticks. */
function commandOf(line: string): string | undefined {
  const [part, ...others] = codeParts(line);
  return part?.code === true && others.length === 0 ? line.slice(part.start + 1, part.end - 1) : undefined;
}

/** A stretch of a line: inline code with its two backticks, or what is left. */
interface Stretch {
  readonly code: boolean;
  readonly start: number;
  readonly end: number;
}

/** A line as inline code and the rest, in order. A run of two or more backticks is text, and so are two with nothing but spaces between them. */
function codeParts(line: string): Stretch[] {
  const parts: Stretch[] = [];
  let done = 0;
  /** The single backtick that may open code. */
  let open: number | undefined;
  for (const { 0: run, index } of line.matchAll(/`+/g)) {
    if (run.length > 1) {
      open = undefined;
    } else if (open === undefined) {
      open = index;
    } else {
      if (trimSpaces(line.slice(open + 1, index)) !== "") {
        if (open > done) parts.push({ code: false, start: done, end: open });
        parts.push({ code: true, start: open, end: index + 1 });
        done = index + 1;
      }
      open = undefined;
    }
  }
  if (done < line.length) parts.push({ code: false, start: done, end: line.length });
  return parts;
}

function inlineParts(line: string): InlinePart[] {
  return codeParts(line).flatMap(({ code, start, end }) => (code ? [{ kind: "code" as const, text: line.slice(start + 1, end - 1) }] : linkParts(line, start, end)));
}

/** What a ref or an address may stand after, beside a space and the line's start. */
const OPENING = "([{<\"'“‘«";
/** What is taken off the end of a ref or an address. */
const CLOSING = ".,;:!?)]}>\"'”’»";

/** The text of `line` from `start` to `end`, which holds no code, with its links. */
function linkParts(line: string, start: number, end: number): InlinePart[] {
  const parts: InlinePart[] = [];
  let done = start;
  const text = (to: number) => {
    if (to > done) parts.push({ kind: "text", text: line.slice(done, to) });
  };
  for (let from = start; from < end; ) {
    const space = line.indexOf(" ", from);
    const stop = space === -1 ? line.length : space;
    // What runs into code, or out of it, is no ref or address as a whole.
    const link = stop > end ? undefined : linkIn(line, from, stop, from === 0 || line[from - 1] === " ");
    if (link !== undefined) {
      text(link.start);
      parts.push({ kind: "link", text: line.slice(link.start, link.end), href: link.href });
      done = link.end;
    }
    from = stop + 1;
  }
  text(end);
  return parts;
}

/** The first ref or address between two spaces; `whole` when it may start with the first character. */
function linkIn(line: string, from: number, stop: number, whole: boolean): { start: number; end: number; href: string } | undefined {
  let end = stop;
  while (end > from && CLOSING.includes(line[end - 1] ?? "")) end--;
  /** The last place a ref or an address may start: a ref holds no opening mark, so only it can be one. */
  let last: number | undefined;
  for (let start = from; start < end; start++) {
    if (start === from ? !whole : !OPENING.includes(line[start - 1] ?? "")) continue;
    last = start;
    // Every address starts so; the check spares a copy of the rest at each mark.
    if (!line.startsWith("https://", start)) continue;
    const href = githubPageUrl(line.slice(start, end));
    if (href !== undefined) return { start, end, href };
  }
  if (last === undefined) return undefined;
  const ref = githubShortRef(line.slice(last, end));
  return ref === undefined ? undefined : { start: last, end, href: ticketUrl(ticketFromParts(ref)) };
}
