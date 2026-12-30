/**
 * One line of other people's text with nothing hidden in it, for the issues of
 * a published draft and for the question about a changed one. It imports
 * nothing, so the web app's tests load it too.
 */

/** The characters `web/src/visible-text.ts` counts as unseen, and lone surrogates; a test holds the two sets together. */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Zl}\p{Zp}\p{Zs}\p{Cs}\u2800\u{16FE4}\u{1D159}\u{13441}\u{13442}]/gu;

/** A character as the escape of its code point. */
function escapeOf(char: string): string {
  const code = (char.codePointAt(0) ?? 0).toString(16);
  return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
}

/** `line` with each unseen character as its escape, as the approval page shows it; a plain space stays. */
export function visible(line: string): string {
  return line.replace(UNSEEN, (char) => (char === " " ? char : escapeOf(char)));
}

/**
 * One line of an issue for the evidence of a decision, which shows no two
 * different lines alike: the page drops the backticks of inline code and
 * collapses spaces. Beside what `visible` escapes, so is each backtick, each
 * backslash, so that a typed escape differs from Klyro's, each space at the
 * start or end of the line and each space after another space.
 */
export function unmistakable(line: string): string {
  return visible(line.replace(/[\\`]|^ +| +$|(?<= ) +/g, (found) => [...found].map(escapeOf).join("")));
}
