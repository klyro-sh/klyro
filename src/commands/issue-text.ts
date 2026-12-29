import { formatTicketRef, type TicketRef, ticketUrl } from "../refs.js";
import { markedLines, othersLines } from "../text.js";
import { withoutBrief } from "../tickets/brief.js";
import type { TicketConversation } from "../tracker/tracker.js";
import { commentJson, commentLines, hiddenSays, othersNote } from "./comment-lines.js";

/** What `klyro worker issue` and `klyro ticket text` print of a ticket: the same for both. */

export const ISSUE_NOTE = othersNote("the tracker", "the title, the text and the comments");

/** The plain listing, a line each. `leftOut` is the number of comments `--trusted` left out. */
export function issueLines(ref: TicketRef, { title, body, closed, comments }: TicketConversation, leftOut?: number): string[] {
  const name = formatTicketRef(ref);
  const { briefLeftOut, text } = withoutBrief(body);
  const marked = (others: string) => markedLines(others).map((line) => `    ${line}`);
  const brief = {
    no: [],
    yes: [`  the brief is left out here: \`klyro brief show ${name}\` prints it`],
    "no-end-marker": [`  the brief has no end marker, so all text from its start marker on is left out here: see \`klyro brief show ${name}\``],
  }[briefLeftOut];
  return [
    `${name}  ${closed ? "closed" : "open"}  ${ticketUrl(ref)}`,
    `  ${ISSUE_NOTE}`,
    "  title:",
    ...marked(title),
    ...brief,
    ...(text.trim() !== "" ? ["  text:", ...marked(text)] : [briefLeftOut === "no" ? "  no text" : "  no text besides the brief"]),
    comments.length === 0 ? "  no comments" : `  comments: ${comments.length}`,
    ...comments.flatMap((comment) => commentLines(comment, "comment", hiddenSays(comment.hidden))),
    ...(leftOut === undefined ? [] : [`  ${leftOut} ${leftOut === 1 ? "comment" : "comments"} of others left out`]),
  ];
}

/** The same for `--json`. */
export function issueJson(ref: TicketRef, { title, body, closed, comments }: TicketConversation, leftOut?: number): Record<string, unknown> {
  const { briefLeftOut, text } = withoutBrief(body);
  return {
    ref: formatTicketRef(ref),
    url: ticketUrl(ref),
    closed,
    note: ISSUE_NOTE,
    briefLeftOut,
    title,
    text: text.trim() === "" ? [] : othersLines(text),
    comments: comments.map((comment) => commentJson(comment, { hidden: comment.hidden })),
    ...(leftOut === undefined ? {} : { commentsLeftOut: leftOut }),
  };
}
