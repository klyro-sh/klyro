/**
 * The changed lines of an approved section, as the question to the owner shows
 * them (section-question.ts): whole, escaped, and each behind a word of
 * Klyro's. It imports nothing from node, so the web app's tests load it too.
 */
import { unmistakable } from "../drafts/visible-line.js";

interface Texts {
  readonly lines: readonly string[];
  /** Absent when nobody has the approved text any more. */
  readonly approved?: readonly string[];
}

/** The most facts there may be, and how long one may be in UTF-16 units. */
interface Limits {
  readonly facts: number;
  readonly length: number;
}

/** Every changed line, packed into facts; undefined when they do not all fit. */
export function changedFacts(texts: Texts, max: Limits): string[] | undefined {
  return packed(changedLines(texts), max);
}

/** From the first line that differs to the last: the old ones, then the new ones. Without the approved text, every line is a new one. */
function changedLines({ approved = [], lines }: Texts): string[] {
  const shorter = Math.min(approved.length, lines.length);
  let start = 0;
  while (start < shorter && approved[start] === lines[start]) start++;
  let same = 0;
  while (same < shorter - start && approved[approved.length - 1 - same] === lines[lines.length - 1 - same]) same++;
  const shown = (word: string, text: string) => (text === "" ? word : `${word} ${unmistakable(text)}`);
  return [
    ...approved.slice(start, approved.length - same).map((line) => shown("Removed:", line)),
    ...lines.slice(start, lines.length - same).map((line) => shown("Added:", line)),
  ];
}

/** The lines in at most `max.facts` facts, in order, each with as many whole lines as it takes; undefined when they do not fit. */
function packed(lines: readonly string[], max: Limits): string[] | undefined {
  const facts: string[] = [];
  for (const line of lines) {
    if (line.length > max.length) return undefined;
    const last = facts.at(-1);
    if (last !== undefined && last.length + 1 + line.length <= max.length) facts[facts.length - 1] = `${last}\n${line}`;
    else if (facts.length === max.facts) return undefined;
    else facts.push(line);
  }
  return facts;
}
