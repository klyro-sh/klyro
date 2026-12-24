/**
 * The words that make Linear complete an issue when a pull request merges
 * (https://linear.app/docs/github). Linear's API does not say whether an
 * attachment is a closing link or only a mention, so Klyro reads the pull
 * request's own title and body. It reads only the documented form, a closing
 * word followed by an issue or a list of issues: a reference it does not
 * recognise closes nothing. "Linear issue APP-42" is read as a mention. Like
 * GitHub, it does not read negation: "does not fix APP-42" closes APP-42.
 */
import type { TicketRef } from "../refs.js";
import { linearParts } from "./refs.js";
import { visibleLines } from "./visible-lines.js";

/** A closing word on its own. "part of", "ref" and "related to" are not among them. */
const KEYWORD = /(?<![\p{L}\p{N}_-])(?:close[sd]?|closing|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|complet(?:e[sd]?|ing)|implement(?:s|ed|ing)?):?[ \t]+/giu;
/** The words Linear's documentation says link a pull request to an issue without closing it, and "Linear issue", which it lists as a magic word and Klyro reads as a mention. */
const LINKING = /(?<![\p{L}\p{N}_-])(?:refs?|references|part[ \t]+of|contributes[ \t]+to|towards?|relates[ \t]+to|related[ \t]+to|linear[ \t]+issue):?[ \t]+/giu;
/** One issue: its id or its linear.app link, bare or as a Markdown link. The whole number is read, so APP-42 is never APP-4. */
const ISSUE = /\[?(?:https:\/\/linear\.app\/([a-z0-9-]+)\/issue\/)?([A-Z][A-Z0-9]{0,19}-[1-9]\d{0,15})(?![\p{L}\p{N}_-])(?:\/[\w-]*)?(?:\]\([^\s()]*\))?/iuy;
/** What stands between two issues of one list. */
const SEPARATOR = /[ \t]*(?:[,&][ \t]*(?:and[ \t]+)?|[ \t]and[ \t]+)/iy;
/** What may hide text: an escaped backtick, which hides none, a code span (as many backticks at its end as at its start) or the start of a comment. */
const MARK = /\\[\\`]|(?<!`)(`+)(?!`)[^]*?(?<!`)\1(?!`)|<!--/g;
/** A list item or a heading: like an empty line, it ends the paragraph before it, and no code span crosses it. */
const NEW_BLOCK = /^$|^[ \t]*(?:[-*+]|\d{1,9}[.)]|#{1,6})[ \t]/;

/** Where the comment that starts at `start` ends: after its `-->`, or at the end of its line, since `visibleLines` leaves out the lines it goes on over. */
function commentEnd(text: string, start: number): number {
  const inside = start + "<!--".length;
  const newline = text.indexOf("\n", inside);
  const lineEnd = newline === -1 ? text.length : newline;
  const close = text.slice(inside, lineEnd).indexOf("-->");
  return close === -1 ? lineEnd : inside + close + "-->".length;
}

/** `text` with a mark no closing word reads past in place of each code span and comment. */
function withoutHidden(text: string): string {
  let shown = "";
  let at = 0;
  for (;;) {
    MARK.lastIndex = at;
    const match = MARK.exec(text);
    if (match === null) return shown + text.slice(at);
    const [mark] = match;
    shown += text.slice(at, match.index);
    at = match.index + mark.length;
    if (mark === "<!--") {
      shown += "\u0000";
      at = commentEnd(text, match.index);
    } else {
      shown += mark.startsWith("\\") ? mark : "`";
    }
  }
}

/** The paragraphs of `text` as Markdown shows them, without code and comments. */
function paragraphs(text: string): string[] {
  const found: string[][] = [[]];
  for (const line of visibleLines(text)) {
    if (NEW_BLOCK.test(line)) found.push([]);
    found.at(-1)?.push(line);
  }
  return found.map((lines) => withoutHidden(lines.join("\n")));
}

/**
 * Each issue of the ticket's own team, as `APP-42`, that a closing word in
 * `text` names. Text Markdown does not show (comments, code) does not count,
 * and neither does another prefix: "fix UTF-8" names no issue.
 */
export function linearClosings(text: string, ticket: TicketRef): string[] {
  return issuesAfter(KEYWORD, text, ticket);
}

/** Each issue of the ticket's own team that a linking word in `text` names, read as `linearClosings` reads its words: Linear attaches the pull request to it. */
export function linearLinks(text: string, ticket: TicketRef): string[] {
  return issuesAfter(LINKING, text, ticket);
}

/** What the ids of the ticket's own team start with, such as `APP-`. */
export function linearTeamPrefix(ticket: TicketRef): string {
  const { id } = linearParts(ticket.key);
  return id.slice(0, id.lastIndexOf("-") + 1);
}

/** The issues of the ticket's own team that stand right after a match of `words`, alone or in a list. */
function issuesAfter(words: RegExp, text: string, ticket: TicketRef): string[] {
  const { workspace } = linearParts(ticket.key);
  const team = linearTeamPrefix(ticket);
  const found = new Set<string>();
  for (const shown of paragraphs(text)) {
    for (const keyword of shown.matchAll(words)) {
      let at = keyword.index + keyword[0].length;
      for (;;) {
        ISSUE.lastIndex = at;
        const issue = ISSUE.exec(shown);
        if (issue === null) break;
        const named = (issue[2] ?? "").toUpperCase();
        if (named.startsWith(team) && (issue[1] === undefined || issue[1].toLowerCase() === workspace)) found.add(named);
        SEPARATOR.lastIndex = ISSUE.lastIndex;
        if (SEPARATOR.exec(shown) === null) break;
        at = SEPARATOR.lastIndex;
      }
    }
  }
  return [...found];
}
