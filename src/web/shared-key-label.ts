import { hasUnsafeChar } from "../text.js";

/** The longest label of the mobile app's signing key, as JavaScript's `length` counts. */
export const MAX_KEY_LABEL = 80;

/** U+061C, a direction mark that `hasUnsafeChar` does not cover. */
const ARABIC_LETTER_MARK = "\u061c";

/**
 * What is wrong with the label the owner gives a phone, or undefined. The
 * server refuses such a label and the page says so before it asks for a
 * signature: what is signed is what is stored, so nothing here changes it.
 */
export function keyLabelProblem(label: string): string | undefined {
  if (label === "") return "the label is empty";
  if (label.length > MAX_KEY_LABEL) return `the label is over ${MAX_KEY_LABEL} characters`;
  if (label.trim() !== label) return "the label starts or ends with white space";
  if (hasUnsafeChar(label) || label.includes(ARABIC_LETTER_MARK)) return "the label holds a control character or a hidden mark";
  // With the u flag a pair is one character, so this finds only half of one.
  if (/\p{Surrogate}/u.test(label)) return "the label is not valid Unicode text";
  return undefined;
}
