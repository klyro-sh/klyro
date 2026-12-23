/**
 * The words that make a pull request close an issue when it merges, as Klyro
 * reads them in a title or body a worker wrote. It reads more than GitHub
 * documents, on purpose: a wrong refusal costs the worker a reworded line,
 * while a missed reference could close another issue.
 */
import { ticketClosingLine, ticketIdentity, ticketRepo, type TicketRef } from "../refs.js";
import { Fences } from "../tickets/brief.js";
import { parseRepo, ticketFromParts } from "./refs.js";

/** A closing keyword as a whole word. */
const KEYWORD = /(?<![\p{L}\p{N}])(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)(?![\p{L}\p{N}])/giu;
/** What may stand between the keyword and the reference: space, a colon and the marks of emphasis, code and links. */
const BETWEEN = /[\s:`*_~[(<]*/y;
/**
 * The reference itself, read at one place only. Names are bounded (GitHub's own
 * limits are 39 and 100 characters), so text with many keywords and no
 * reference still costs linear time.
 */
const NAMES = String.raw`([A-Za-z0-9_.][A-Za-z0-9_.-]{0,99})/([A-Za-z0-9_.][A-Za-z0-9_.-]{0,99})`;
const REFERENCE = new RegExp(String.raw`(?:(?:${NAMES})?#(\d+)|https?://(?:www\.)?github\.com/${NAMES}/(?:issues|pull)/(\d+))(?![\p{L}\p{N}])`, "iuy");

/**
 * Each issue or pull request a closing reference in `text` names, in order and
 * without repeats. `#n` means one in the repo of `at`. Its time is linear in
 * the text's length: each run between a keyword and a reference is read once.
 */
export function closingReferences(text: string, at: TicketRef): TicketRef[] {
  const own = parseRepo(ticketRepo(at));
  const found = new Map<string, TicketRef>();
  for (const keyword of text.matchAll(KEYWORD)) {
    BETWEEN.lastIndex = keyword.index + keyword[0].length;
    BETWEEN.exec(text);
    REFERENCE.lastIndex = BETWEEN.lastIndex;
    const match = REFERENCE.exec(text);
    if (match === null) continue;
    const number = Number(match[3] ?? match[6]);
    // No issue has such a number.
    if (!Number.isSafeInteger(number) || number < 1) continue;
    const ref = ticketFromParts({ owner: match[1] ?? match[4] ?? own.owner, repo: match[2] ?? match[5] ?? own.repo, number });
    const id = ticketIdentity(ref);
    if (!found.has(id)) found.set(id, ref);
  }
  return [...found.values()];
}

/**
 * Whether a line of `body` holds only the ticket's closing line (`Closes
 * <owner/repo>#<n>` for a GitHub ticket), where GitHub reads it: not in a code
 * fence, an indented code block or an HTML comment. Letter case, up to 3
 * leading spaces and trailing space do not matter.
 *
 * A comment that starts its line hides whole lines, up to the one that holds
 * `-->`, and a fence inside it is no fence. One that starts later in a line
 * hides what follows it up to `-->`, but a fence there is still a fence.
 * GitHub ends some of those sooner, or reads no comment there (inline code);
 * telling them apart needs a whole Markdown parser, and accepting a line
 * GitHub ignores leaves a pull request linked to no ticket. So any open mark
 * hides the line, and the caller's refusal says so.
 */
export function hasClosingLine(body: string, ticket: TicketRef): boolean {
  const wanted = ticketClosingLine(ticket).toLowerCase();
  const fences = new Fences();
  let block = false;
  let inline = false;
  const leavesOpen = (line: string) => line.lastIndexOf("<!--") > line.lastIndexOf("-->");
  for (const line of body.split(/\r\n|\r|\n/)) {
    if (!block && !fences.open && /^ {0,3}<!--/.test(line)) block = true;
    if (block) {
      if (line.includes("-->")) {
        block = false;
        inline = leavesOpen(line);
      }
      continue;
    }
    if (fences.step(line)) continue;
    if (!inline && /^ {0,3}\S/.test(line) && line.trim().toLowerCase() === wanted) return true;
    if (line.includes("<!--") || line.includes("-->")) inline = leavesOpen(line);
  }
  return false;
}
