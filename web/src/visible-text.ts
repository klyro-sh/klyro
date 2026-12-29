/** What shows nothing, or only a gap: default-ignorable, format and control characters, every space but the plain one, and letters and symbols drawn blank. */
const UNSEEN = String.raw`\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Zl}\p{Zp}\p{Zs}\u2800\u{16FE4}\u{1D159}\u{13441}\u{13442}`;
const UNSEEN_CHARS = new RegExp(`[${UNSEEN}]`, "gu");
/** With the `u` flag a surrogate matches only when it stands alone. */
const UNSEEN_OR_LONE = new RegExp(`[${UNSEEN}\\p{Surrogate}]`, "gu");

/** Each unseen character but the plain space, a lone surrogate too, as a part of its own for `split`. */
const HIDDEN = new RegExp(`((?! )[${UNSEEN}\\p{Surrogate}])`, "u");

/** A character as its code point, written as the server writes those it escapes. */
function escaped(char: string): string {
  const code = (char.codePointAt(0) ?? 0).toString(16);
  return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
}

/** Why something failed, made visible: an error's message, or whatever else was thrown. */
export function visibleReason(error: unknown): string {
  return visibleText(error instanceof Error ? error.message : String(error));
}

/** `text` without the characters nobody sees. */
export function withoutUnseen(text: string): string {
  return text.replace(UNSEEN_CHARS, "");
}

/** `text` with each unseen character but the plain space as its escape, a line feed too. */
export function escapeUnseen(text: string): string {
  return text.replace(UNSEEN_CHARS, (char) => (char === " " ? char : escaped(char)));
}

/**
 * Someone else's text for the page to show as plain text, with nothing in it hidden: only a line feed breaks a line, and
 * every other unseen character, a carriage return and a lone surrogate among them, shows as its escape.
 */
export function visibleText(text: string): string {
  return text.replace(UNSEEN_OR_LONE, (char) => (char === " " || char === "\n" ? char : escaped(char)));
}

/** A piece of a text: as it stands, or `escaped`, one unseen character as its escape. */
export interface VisiblePart {
  readonly text: string;
  readonly escaped: boolean;
}

/** `text` by the rule of `visibleText`, but with a line feed escaped too, in pieces, so that the page can tell an escape from the same text typed. */
export function visibleParts(text: string): VisiblePart[] {
  // The odd pieces are what the pattern captured.
  return text.split(HIDDEN).flatMap<VisiblePart>((part, i) => (i % 2 === 1 ? [{ text: escaped(part), escaped: true }] : part === "" ? [] : [{ text: part, escaped: false }]));
}

/** The same in one text, for a name or a title that takes no markup. */
export const visibleLine = (text: string): string =>
  visibleParts(text)
    .map((part) => part.text)
    .join("");
