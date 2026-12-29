import { LINE_END, safeText } from "../text.js";

// The error of an ask or a helper run that failed (`AgentRuntime.ask`, `runHelper`): one cleaned line, never an environment value.

const MAX_ERROR = 500;
/**
 * A shorter value stays: replacing it would garble ordinary words. Every value
 * from this length on is replaced, whatever its variable is called, so an error
 * loses some useful paths and words too (`PATH`, `HOME`). That is on purpose:
 * the error is stored with the decision, and a list of names that are "not
 * secret" would let through the value of one that is.
 */
const MIN_VALUE = 8;

type AskEnv = Readonly<Record<string, string | undefined>>;

/** A stretch of the text that holds environment values, with the name of the longest one. */
interface Held {
  readonly from: number;
  readonly to: number;
  readonly name: string;
  readonly length: number;
}

/** Each text to look for with the variable it is from: every value, and every line of one with line breaks. */
function needles(env: AskEnv): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const [name, value = ""] of Object.entries(env)) {
    for (const text of [value, ...value.split(LINE_END)]) if (text.length >= MIN_VALUE && !found.has(text)) found.set(text, name);
  }
  return found;
}

/**
 * `text` with `[value of <NAME>]` for each value of `env`. All are looked for
 * in the text as it was, and values that overlap are replaced together, under
 * the longest one's name: replaced one by one, the first would leave a part of
 * the second behind.
 */
function withoutEnvValues(text: string, env: AskEnv): string {
  const held: Held[] = [];
  for (const [value, name] of needles(env)) {
    for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) held.push({ from: at, to: at + value.length, name, length: value.length });
  }
  held.sort((a, b) => a.from - b.from || b.length - a.length);
  const merged: Held[] = [];
  for (const next of held) {
    const last = merged.at(-1);
    if (last === undefined || next.from >= last.to) merged.push(next);
    else merged[merged.length - 1] = { ...(next.length > last.length ? next : last), from: last.from, to: Math.max(last.to, next.to) };
  }
  let clean = "";
  let done = 0;
  for (const { from, to, name } of merged) {
    clean += `${text.slice(done, from)}[value of ${name}]`;
    done = to;
  }
  return clean + text.slice(done);
}

/** The values go first, from the whole text: a value may span lines, and the cut may end inside one. */
function errorLine(start: string, text: string, env: AskEnv): string {
  const last = withoutEnvValues(text, env).trim().split(LINE_END).at(-1) ?? "";
  return `${start}: ${safeText(last)}`.slice(0, MAX_ERROR);
}

/** `<command> exited <code>: ` and the last line of `text`, what the program said about it. */
export const exitError = (command: string, code: number, text: string, env: AskEnv): string => errorLine(`${command} exited ${code}`, text, env);

/** Why `command` was not started. */
export const startError = (command: string, error: unknown, env: AskEnv): string =>
  errorLine(`${command} was not started`, error instanceof Error ? error.message : String(error), env);
