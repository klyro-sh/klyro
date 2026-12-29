/**
 * Whether a command clears the environment, for the guard. The text is what
 * withoutQuoted in hooks.ts makes of the command. This file imports nothing.
 */

/** What withoutQuoted writes for a space or separator inside quotes. */
export const QUOTED_SEPARATOR = "\u00b7";

/** What parts two words, in quotes or not. */
const WORD_GAP = new RegExp(`[\\s${QUOTED_SEPARATOR}]+`);

/** Whether the text clears the environment, with `env -i` or `exec -c` in any of their forms. */
export function clearsEnvironment(text: string): boolean {
  return hasOption(text, "env", isEnvClearOption) || hasOption(text, "exec", isExecClearOption);
}

/** Whether a word is this program, by name or path, also right after a `(`. Not `printenv` or `.env` for `env`. */
export function isProgram(word: string, name: string): boolean {
  return word.toLowerCase().endsWith(name) && !/[a-z0-9_.-]/i.test(word.charAt(word.length - name.length - 1));
}

/**
 * Whether any word after the program passes the test, quoted or not. It does
 * not work out where the program's own options end, since names, quotes and
 * joined values make that easy to mislead: so `exec bash -c 'klyro session
 * start …'` is refused too, though that `-c` is the shell's.
 */
export function hasOption(text: string, program: string, clears: (word: string) => boolean): boolean {
  const words = text.split(WORD_GAP);
  const at = words.findIndex((word) => isProgram(word, program));
  return at !== -1 && words.slice(at + 1).some(clears);
}

/** `-`, `-i`, also in a group (`-iv`), or `--ignore-environment`, which may be shortened; each also joined to `-S` or `--split-string=`. */
export function isEnvClearOption(word: string): boolean {
  const option = word.replace(/^(?:-[A-Za-z0-9]*S|--split-string=)(?=-)/, "");
  return option === "-" || option.startsWith("--i") || /^-[A-Za-z0-9]*i/.test(option);
}

/** `-c`, also in a group (`-lc`). */
export function isExecClearOption(word: string): boolean {
  return /^-[A-Za-z]*c/.test(word);
}
