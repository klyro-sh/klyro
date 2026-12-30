/**
 * Makes text from GitHub safe to print to a terminal. Issue titles are
 * written by other people; a control character could move the cursor, clear
 * the screen or plant a link, and a bidi override could reorder what the
 * owner reads. Each such character becomes a visible \uXXXX escape, such as \u001b.
 */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** Whether the text holds a character `safeText` escapes. `UNSAFE` has the g flag, so its own `test` would keep state between calls. */
export function hasUnsafeChar(text: string): boolean {
  return text.search(UNSAFE) !== -1;
}

/** The text without the characters `safeText` escapes. */
export function dropUnsafe(text: string): string {
  return text.replace(UNSAFE, "");
}

export function safeText(text: string): string {
  return text.replace(UNSAFE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Replaces the credentials in every URL (`https://user:token@host`), so a remote URL with a token is never written. */
export function redactUrl(text: string): string {
  return text.replace(/:\/\/[^\s/@]+@/g, "://***@");
}

/** Paths on Klyro's machine stay there: an error sent over Tailscale names none. */
export function withoutPaths(message: string): string {
  return message.replace(/(?:~|\/(?:Users|home|private|var|tmp|root|opt))\/[^\s:'"`,)]*/g, "<path>");
}

/** Where a line ends, for any program that may show or read the text. */
export const LINE_END = /\r\n|[\n\r\u2028\u2029]/;

/** What stands before each line of other people's text in a plain listing. */
export const OTHERS_MARK = "| ";

/**
 * The lines of a text other people wrote, each escaped by itself: `safeText`
 * over the whole text would escape its line breaks too.
 */
export function othersLines(text: string): string[] {
  return text.split(LINE_END).map(safeText);
}

/** The same lines behind OTHERS_MARK, so that none can pose as a line Klyro wrote. */
export function markedLines(text: string): string[] {
  return othersLines(text).map((line) => `${OTHERS_MARK}${line}`);
}

/** `text` for a cell of a Markdown table: `safeText`, with `\` and `|` escaped. */
export function tableText(text: string): string {
  return safeText(text.replaceAll("\\", "\\\\").replaceAll("|", "\\|"));
}

/** `text` cut to `max` UTF-16 units, ending with U+2026 when cut, never in the middle of a surrogate pair. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let head = text.slice(0, max - 1);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return `${head}…`;
}

/**
 * `text` cut to `max` UTF-16 units like `cut`, but at the end of a word: at the last whitespace in the second half of
 * the limit. With none there it is cut inside the word, so that a long link after a short word does not lose it all.
 */
export function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  // Up to `max` itself: a word that ends just before the place of the "…" stays whole.
  for (let i = max - 1; i >= max / 2; i--) {
    if (/\s/.test(text.charAt(i))) return `${text.slice(0, i).trimEnd()}…`;
  }
  return cut(text, max);
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
}

/** Whether two texts likely tell of the same thing: they share at least three words and 40% of the words. */
export function sharesWords(a: string, b: string): boolean {
  const [left, right] = [words(a), words(b)];
  const shared = [...left].filter((w) => right.has(w)).length;
  return shared >= 3 && shared / Math.max(left.size, right.size) >= 0.4;
}

/** The longest text `cleanText` keeps unless its caller sets a lower limit. */
const MAX_TEXT = 500;

/** One line of text, 1 to `max` characters. */
export function cleanText(text: string, name: string, max = MAX_TEXT): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const length = [...clean].length;
  if (length === 0) throw new Error(`${name} is empty`);
  if (length > max) throw new Error(`${name} has ${length} characters; keep it to ${max}`);
  return clean;
}

/** Quotes one shell word only when it needs it, so commands stay readable. */
export function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_./:#@%+=,-]+$/.test(word)) return word;
  return singleQuoted(word);
}

/** One shell word in single quotes, whatever it holds. */
export function singleQuoted(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Names as a sentence lists them, such as "a, b or c"; `none` when there are none. */
export function anyOf(names: readonly string[], none: string): string {
  const last = names.at(-1);
  if (last === undefined) return none;
  return names.length === 1 ? last : `${names.slice(0, -1).join(", ")} or ${last}`;
}

/** One word of a printed command: safe in the owner's shell, then safe on the terminal. */
export function commandWord(word: string): string {
  return safeText(shellQuote(word));
}

/** A command as Klyro prints it for the owner, with the variables it sets in front. */
export function commandText(argv: readonly string[], env: Readonly<Record<string, string>> = {}): string {
  const variables = Object.entries(env).map(([name, value]) => `${name}=${commandWord(value)}`);
  return [...variables, ...argv.map(commandWord)].join(" ");
}

/** The longest error reason the clerk shows the owner, in UTF-16 units (src/pipeline/errors.ts). A refusal that lists names keeps within it (src/secret-store/outgoing.ts). */
export const MAX_REASON = 300;
