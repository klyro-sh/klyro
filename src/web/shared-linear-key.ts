/**
 * What the `klyro linear key` command, the server and the Settings page share
 * about the owner's Linear API key. The browser bundle uses this file, so it
 * takes nothing of Node's. No text here holds a value, its length or a part of it.
 */

/** Whether a usable key is set. It says nothing about the value, not its length nor its end. */
export type LinearKeyStatus = { readonly state: "set" } | { readonly state: "none" } | { readonly state: "problem"; readonly message: string };

/** What the page shows of the key, and what its removal would stop. */
export interface LinearKeyView {
  readonly status: LinearKeyStatus;
  /** `providers.tracker`; null when the config cannot be read. */
  readonly tracker: string | null;
  /** The registered Linear tracks; null when they cannot be read. */
  readonly tracks: readonly string[] | null;
}

/** What a key must be. It names the rule only. */
export const LINEAR_KEY_RULE = "A Linear API key is 1 to 512 plain characters on one line, with no space inside. Nothing was changed.";
const USABLE = /^[\x21-\x7e]{1,512}$/;

const isBlank = (char: string | undefined): boolean => char === " " || char === "\t";

/** The key in what was given, without one line end after it and the spaces and tabs around it, or why it is none. */
export function readLinearKey(given: string): { readonly key: string } | { readonly refusal: string } {
  const line = given.replace(/\r?\n$/, "");
  // Not a pattern: one that ends in blanks takes quadratic time on a long run of them.
  let start = 0;
  let end = line.length;
  while (start < end && isBlank(line[start])) start++;
  while (end > start && isBlank(line[end - 1])) end--;
  const key = line.slice(start, end);
  return USABLE.test(key) ? { key } : { refusal: LINEAR_KEY_RULE };
}

/** What stops when the key is removed, to ask the owner first; undefined when Linear is not the tracker. */
export function linearKeyRemovalStops({ tracker, tracks }: Pick<LinearKeyView, "tracker" | "tracks">): string | undefined {
  if (tracker !== null && tracker !== "linear") return undefined;
  const config = tracker === null ? "The settings cannot be read, so Linear may be the tracker. " : "";
  return `${config}Without a key Klyro can read and change no Linear ticket until one is set. ${tracksText(tracks)}`;
}

function tracksText(tracks: readonly string[] | null): string {
  if (tracks === null) return "The registered tracks cannot be read, so Linear tracks may be among them.";
  return tracks.length === 0 ? "No Linear track is registered." : `Registered Linear tracks: ${tracks.join(", ")}.`;
}
