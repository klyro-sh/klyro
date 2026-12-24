import { Refusal } from "../refusal.js";
import { EXCLUDED_COMMANDS, WORKER_DENY } from "../sessions/sandbox.js";

/**
 * Which text is a call of EXCLUDED_COMMANDS that `klyro outside-commands`
 * (src/outside-commands.ts) takes, and its arguments. The guard asks the same
 * functions for a worker whose runtime has that server, so the two never
 * disagree. Apart from the server, so that the guard does not load it.
 */

export const NOT_LISTED_REASON = "this tool runs only the commands its description lists; run this one in the shell.";
export const UNREADABLE_REASON = "this call cannot be read exactly. Write its arguments as plain words, and put any other character in single quotes.";

/** One of the lists' patterns: ` *` at the end also matches the bare command, any other `*` any text. */
function patternOf(pattern: string): RegExp {
  const bare = pattern.endsWith(" *") ? pattern.slice(0, -2) : pattern;
  const text = bare.split("*").map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("[\\s\\S]*");
  return new RegExp(`^${text}${bare === pattern ? "" : "(?: [\\s\\S]*)?"}$`);
}

const LISTED = EXCLUDED_COMMANDS.map(patternOf);
const DENIED = WORKER_DENY.map(patternOf);

/** The arguments `sh` would give the program, or undefined for a text with anything but the pieces it knows. */
function cut(text: string): string[] | undefined {
  if (text.includes("\0")) return undefined;
  // A gap, a quoted text, `\'`, plain characters, or the `#` of a reference.
  const next = /([ \t]+)|'([^']*)'|(\\')|([A-Za-z0-9_./:,=@+%-]+|(?<=[A-Za-z0-9_.-])#(?=[0-9]))/y;
  const args: string[] = [];
  let word: string | undefined;
  while (next.lastIndex < text.length) {
    const piece = next.exec(text);
    if (piece === null) return undefined;
    const [, gap, quoted, quote, plain] = piece;
    if (gap === undefined) {
      word = (word ?? "") + (quoted ?? (quote !== undefined ? "'" : (plain ?? "")));
    } else if (word !== undefined) {
      args.push(word);
      word = undefined;
    }
  }
  if (word !== undefined) args.push(word);
  return args;
}

/** The arguments of a call on the list, its program first. Refuses every other text. */
export function readListedCommand(command: string): readonly string[] {
  const text = command.trim().replace(/[ \t]2>&1$/, "").trimEnd();
  // A quoted text and an escaped character stay as they are; only the gaps between words count as one space.
  const spaced = text.replace(/\\[\s\S]|'[^']*'|[ \t]+/g, (part) => (/^[ \t]/.test(part) ? " " : part));
  if (DENIED.some((pattern) => pattern.test(spaced)) || !LISTED.some((pattern) => pattern.test(spaced))) throw new Refusal(NOT_LISTED_REASON);
  const args = cut(text);
  if (args === undefined) throw new Refusal(UNREADABLE_REASON);
  // Once more on what the program gets: a quote inside an option's name hides it from the match above.
  const given = args.join(" ");
  if (DENIED.some((pattern) => pattern.test(given))) throw new Refusal(NOT_LISTED_REASON);
  return args;
}

/** Whether `klyro outside-commands` would take the text as one of its commands. An error that is no refusal is thrown. */
export function isListedCommand(command: string): boolean {
  try {
    readListedCommand(command);
    return true;
  } catch (error) {
    if (error instanceof Refusal) return false;
    throw error;
  }
}
