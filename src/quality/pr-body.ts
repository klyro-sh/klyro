/**
 * Reading a PR body: where Klyro's quality section stands in it, and, as the
 * owner sees it on GitHub, whether it has a `## Rollback` section with text,
 * for a brief that says `risk:`.
 */

import { Fences } from "../tickets/brief.js";
import { QUALITY_END, QUALITY_START } from "./report.js";

/** A text cut at its quality section. */
export interface QualityCut {
  readonly before: string;
  /** From QUALITY_START through the next QUALITY_END. */
  readonly section: string;
  readonly after: string;
}

/**
 * Cuts `text` at its first quality section; undefined when no QUALITY_START
 * has a QUALITY_END after it. It only cuts: whether the markers in the parts
 * are valid is for `checkMarkers` (report.ts) to say.
 */
export function cutQualitySection(text: string): QualityCut | undefined {
  const start = text.indexOf(QUALITY_START);
  const close = start === -1 ? -1 : text.indexOf(QUALITY_END, start);
  if (close === -1) return undefined;
  const end = close + QUALITY_END.length;
  return { before: text.slice(0, start), section: text.slice(start, end), after: text.slice(end) };
}

/** A line's place in the rendered PR body, as hasRollbackSection reads it; `paragraph` is a plain text line's text, which a setext underline can make a heading. */
type BodyLine = { kind: "heading"; level: number; text: string } | { kind: "text"; paragraph?: string } | { kind: "blank" } | { kind: "dropped" };

/** A setext underline: only `=` or only `-`, after up to 3 spaces. */
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
// Once `[ \t]+` has matched, `(.*)` takes the rest of the line in one go, so a long line from GitHub cannot backtrack;
// the closing `#` run and the spaces around the text are taken off in headingText. `s` lets the text hold a Unicode
// line separator, which GitHub keeps inside the heading line.
const HEADING = /^(#{1,2})[ \t]+(.*)$/s;
/** A line that opens a list item or a block quote: never a setext heading's text. */
const NOT_PARAGRAPH = /^ {0,3}(?:[-*+]|\d+[.)])(?:[ \t]|$)|^ {0,3}>/;
/** An HTML comment's opener at the start of a line (CommonMark HTML block type 2). */
const COMMENT_OPEN = /^ {0,3}<!--/;
const COMMENT_CLOSE = "-->";
/** A raw-HTML block's opener (CommonMark HTML block type 1); its content is not markdown. */
const RAW_OPEN = /^ {0,3}<(script|style|pre|textarea)(?=[\s>]|$)/i;

/** An ATX heading's text: without the closing `#` run and the spaces around it. */
function headingText(rest: string): string {
  let text = rest.trimEnd();
  while (text.endsWith("#")) text = text.slice(0, -1);
  return text.trim();
}

/**
 * Whether a PR body has a `## Rollback` section with text, as the owner sees
 * it on GitHub: Klyro's quality block, HTML comments, raw-HTML blocks and
 * code fences are left out, and a setext heading ends a section. Only a
 * level 2 heading counts; the section ends at the next level 1 or 2 heading.
 */
export function hasRollbackSection(body: string): boolean {
  const cut = cutQualitySection(body);
  const text = cut === undefined ? body : `${cut.before}${cut.after}`;
  const lines: BodyLine[] = [];
  const fences = new Fences();
  let comment = false;
  let rawEnd: string | undefined;
  // A lone carriage return ends a line too, as in CommonMark.
  for (const line of text.split(/\r\n?|\n/)) {
    if (comment) {
      // Every line through the closer line is dropped, and none reaches Fences.
      if (line.includes(COMMENT_CLOSE)) comment = false;
      lines.push({ kind: "dropped" });
      continue;
    }
    if (rawEnd !== undefined) {
      if (line.toLowerCase().includes(rawEnd)) rawEnd = undefined;
      lines.push({ kind: "dropped" });
      continue;
    }
    if (!fences.open) {
      const opener = COMMENT_OPEN.exec(line);
      if (opener !== null) {
        const at = opener[0].length - 4;
        const close = line.indexOf(COMMENT_CLOSE, at + 2);
        if (close === -1) {
          comment = true;
          lines.push({ kind: "dropped" });
          continue;
        }
        // A one-line comment: the rest of the line stays, as text only.
        const rest = `${line.slice(0, at)}${line.slice(close + COMMENT_CLOSE.length)}`;
        lines.push(rest.trim() === "" ? { kind: "blank" } : { kind: "text" });
        continue;
      }
      const raw = RAW_OPEN.exec(line);
      if (raw !== null) {
        const end = `</${(raw[1] ?? "").toLowerCase()}>`;
        if (!line.toLowerCase().includes(end)) rawEnd = end;
        lines.push({ kind: "dropped" });
        continue;
      }
    }
    if (fences.step(line)) {
      lines.push(line.trim() === "" ? { kind: "blank" } : { kind: "text" });
      continue;
    }
    const heading = HEADING.exec(line);
    const previous = lines[lines.length - 1];
    if (heading !== null) {
      lines.push({ kind: "heading", level: (heading[1] ?? "").length, text: headingText(heading[2] ?? "") });
    } else if (SETEXT.test(line)) {
      // Right after a paragraph it makes the whole paragraph one heading, as in CommonMark; none of its lines counts as text.
      if (previous?.kind === "text" && previous.paragraph !== undefined) {
        let first = lines.length - 1;
        for (let at = first - 1; at >= 0; at--) {
          const earlier = lines[at];
          if (earlier?.kind !== "text" || earlier.paragraph === undefined) break;
          first = at;
        }
        const words = lines.slice(first).map((l) => (l.kind === "text" ? (l.paragraph ?? "") : ""));
        lines.splice(first, lines.length - first, ...words.slice(1).map(() => ({ kind: "dropped" as const })));
        lines.push({ kind: "heading", level: line.trim().startsWith("=") ? 1 : 2, text: words.join(" ") });
      }
      lines.push({ kind: "dropped" });
    } else {
      lines.push(line.trim() === "" ? { kind: "blank" } : NOT_PARAGRAPH.test(line) ? { kind: "text" } : { kind: "text", paragraph: line.trim() });
    }
  }
  let inSection = false;
  let hasText = false;
  for (const line of lines) {
    if (line.kind === "heading") {
      if (inSection && hasText) return true;
      inSection = line.level === 2 && line.text.toLowerCase() === "rollback";
      hasText = false;
    } else if (line.kind === "text" && inSection) {
      hasText = true;
    }
  }
  return inSection && hasText;
}
