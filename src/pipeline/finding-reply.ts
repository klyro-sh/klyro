import { Refusal } from "../refusal.js";

/**
 * The mark with which a worker's reply about an AI review finding says that it
 * fixed the finding (SPEC "Held review findings"). `klyro change reply` and
 * `klyro change comment` write it with `--fixed`, and `heldFindings` reads it.
 * Pure: it makes and reads the mark, and no other code spells it. It also has
 * the check of a finding id that a command takes, which the mark relies on.
 */

/** A finding id as the AI reviewer writes it. */
const FINDING_ID = "[0-9a-z]{1,16}";
const WHOLE_ID = new RegExp(`^${FINDING_ID}$`);

/** The id, when it can be one. The refusal never repeats what was given. */
export function checkedFindingId(text: string): string {
  if (!WHOLE_ID.test(text)) throw new Refusal("that is not a finding id: one has 1 to 16 lowercase letters and digits, as `klyro change comments` shows it");
  return text;
}

/** What every form of the mark holds: a worker's own text may not hold it. */
export const REPLY_FIXED_TEXT = "klyro:reply-fixed";

/** One line that is exactly a mark; a line cut at `\n` may keep its `\r`. */
const MARK = new RegExp(`^<!-- ${REPLY_FIXED_TEXT}(?::(${FINDING_ID}))? -->\\r?$`);

/** The mark of a reply in a finding's thread, or, with the finding's id, of a PR comment. */
function markOf(findingId?: string): string {
  return `<!-- ${REPLY_FIXED_TEXT}${findingId === undefined ? "" : `:${findingId}`} -->`;
}

function withMarks(text: string, marks: readonly string[]): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "\n" || text[end - 1] === "\r")) end -= 1;
  return `${text.slice(0, end)}\n\n${marks.join("\n")}`;
}

/** A thread reply's text, without its trailing line breaks, with the mark after an empty line. */
export function markThreadReply(text: string): string {
  return withMarks(text, [markOf()]);
}

/** The same for a PR comment, with one mark for each of `findingIds`, which the caller has checked. */
export function markComment(text: string, findingIds: readonly string[]): string {
  return withMarks(text, findingIds.map((id) => markOf(id)));
}

/** What a reply says besides its text. */
export interface ReadReply {
  /** The body without the run of marks that ends it. */
  readonly text: string;
  /** Whether that run holds the mark without an id, which counts in a thread. */
  readonly fixedThread: boolean;
  /** The ids that run names, which count in a PR comment. */
  readonly fixedIds: ReadonlySet<string>;
}

/** Reads the run of marks that ends a body: from the last non-blank line up, until a line that is not exactly a mark. */
export function readReply(body: string): ReadReply {
  const lines = body.split("\n");
  let start = lines.length;
  while (start > 0 && (lines[start - 1] ?? "").trim() === "") start -= 1;
  let fixedThread = false;
  const fixedIds = new Set<string>();
  for (; start > 0; start -= 1) {
    const mark = MARK.exec(lines[start - 1] ?? "");
    if (mark === null) break;
    if (mark[1] === undefined) fixedThread = true;
    else fixedIds.add(mark[1]);
  }
  return { text: lines.slice(0, start).join("\n"), fixedThread, fixedIds };
}
