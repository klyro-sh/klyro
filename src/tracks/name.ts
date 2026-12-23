import { dropUnsafe, hasUnsafeChar } from "../text.js";

/**
 * A track's short name (SPEC.md "Data and state"): the one the owner set, else
 * one derived from its issue title, else its ref. It is only a label: nothing
 * finds or allows anything by it.
 */

/** The longest name, in code points. */
export const MAX_TRACK_NAME = 40;

/** U+061C, a direction mark that `hasUnsafeChar` does not cover. */
const ARABIC_LETTER_MARK = "\u061c";

export type TrackNameCheck =
  /** The name to store; "" means the derived name shows. */
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly why: string };

/** Checks a name the owner set, and gives it as it is stored: NFC, one space for each run of whitespace, trimmed. */
export function checkTrackName(text: string): TrackNameCheck {
  // Before whitespace is collapsed, which would hide a tab or a newline.
  if (hasUnsafeChar(text) || text.includes(ARABIC_LETTER_MARK)) {
    return { ok: false, why: "a track name holds no tab, newline, control character or hidden direction mark" };
  }
  const name = oneLine(text.normalize("NFC"));
  if (name.startsWith("-")) return { ok: false, why: 'a track name does not start with "-", which the command line reads as an option' };
  const length = [...name].length;
  if (length > MAX_TRACK_NAME) return { ok: false, why: `a track name has at most ${MAX_TRACK_NAME} characters, not ${length}` };
  return { ok: true, name };
}

/** The name `tracks.json` holds, or undefined when it holds none, or one that breaks the rule. */
export function storedTrackName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const checked = checkTrackName(value);
  return checked.ok && checked.name !== "" ? checked.name : undefined;
}

/** The name from the issue title, which other people can write; `ref` when no title is known or nothing is left of it. */
export function derivedTrackName(title: string | undefined, ref: string): string {
  const clean = oneLine(dropUnsafe(title ?? "").replaceAll(ARABIC_LETTER_MARK, ""));
  const [head = ""] = clean.replace(/^track:/i, "").split(/[,:]/, 1);
  const name = [...head.trim()];
  if (name.length === 0) return ref;
  return name.length > MAX_TRACK_NAME ? `${name.slice(0, MAX_TRACK_NAME - 1).join("")}…` : name.join("");
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
