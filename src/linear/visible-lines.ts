import { Fences } from "../tickets/brief.js";

/** What stands before the text of a line in a list or a quote: the marks and the indent. */
const NESTING = /^[ \t]*(?:(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]))[ \t]*)*/;
/** What may stand before the end of a fence in a list or a quote: the item's indent, not its mark. */
const NESTED_INDENT = /^[ \t>]*/;
/** A fence line that is in no list or quote. */
const TOP_LEVEL_FENCE = /^ {0,3}(?:`{3}|~{3})/;

/** Whether a line ends inside an HTML comment that it opened. */
const leavesOpen = (line: string): boolean => line.lastIndexOf("<!--") > line.lastIndexOf("-->");

/**
 * The lines of `body` that Markdown shows as text: not in a code fence, also
 * one in a list or a quote, an indented code block or an HTML comment.
 *
 * Comments hide lines as they do for GitHub's closing line (`hasClosingLine`
 * in src/github/closing.ts): any open mark hides what follows it.
 *
 * An empty line stands where a blank line or a fence ends a paragraph. An
 * indented line after a paragraph's text gives only its backticks, since a code
 * span may end there.
 */
export function* visibleLines(body: string): Generator<string> {
  const fences = new Fences();
  let inCommentBlock = false;
  let inInlineComment = false;
  let inParagraph = false;
  let fenceIsNested = false;
  for (const line of body.split(/\r\n|\r|\n/)) {
    if (!inCommentBlock && !fences.open && /^ {0,3}<!--/.test(line)) inCommentBlock = true;
    if (inCommentBlock) {
      if (line.includes("-->")) {
        inCommentBlock = false;
        inInlineComment = leavesOpen(line);
      }
      continue;
    }

    if (!fences.open) fenceIsNested = !TOP_LEVEL_FENCE.test(line);
    const before = fences.open ? NESTED_INDENT : NESTING;
    const fenceLine = fenceIsNested ? line.replace(before, "") : line;
    if (fences.step(fenceLine) || line.trim() === "") {
      inParagraph = false;
      yield "";
      continue;
    }

    if (/^ {0,3}\S/.test(line)) {
      inParagraph = true;
      if (!inInlineComment) yield line;
    } else if (inParagraph && !inInlineComment) {
      yield line.replace(/[^`]/g, " ");
    }
    if (line.includes("<!--") || line.includes("-->")) inInlineComment = leavesOpen(line);
  }
}
