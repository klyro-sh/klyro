import { appendFile, readFile } from "node:fs/promises";
import type { Env } from "../../paths.js";

/**
 * Shell lines every Bash command of a session runs first, after Claude Code
 * loaded the owner's shell snapshot.
 *
 * - No aliases: the snapshot carries the owner's own, so `ls` may be another
 *   program, and a short alias hides what a command does from the guard, which
 *   reads the command as written. zsh keeps its suffix aliases (`alias -s`)
 *   apart, so they go in a line of their own, which fails harmlessly in bash.
 * - stdin is /dev/null: a command in the background gets an open socket, so
 *   one that reads stdin (`eza` with no path, a bare `cat`) never ends, and
 *   the session waits for it without a sign. A pipe, a redirect or a heredoc
 *   in the command still gives that command its input.
 */
export const SHELL_PREAMBLE = "unalias -a 2>/dev/null || true\nunalias -as 2>/dev/null || true\nexec </dev/null\n";

/**
 * Adds SHELL_PREAMBLE to the file Claude Code gives a SessionStart hook in
 * `CLAUDE_ENV_FILE` and runs before each Bash command. Appends, since other
 * hooks may write there too, and only once. Never fails: a session without it
 * still works.
 * https://code.claude.com/docs/en/hooks#persist-environment-variables
 */
export async function prepareShell(env: Env): Promise<void> {
  const file = env.CLAUDE_ENV_FILE;
  if (file === undefined || file === "") return;
  try {
    const now = await readFile(file, "utf8").catch(() => "");
    if (now.includes(SHELL_PREAMBLE)) return;
    await appendFile(file, `${now === "" || now.endsWith("\n") ? "" : "\n"}${SHELL_PREAMBLE}`);
  } catch {
    // The session then runs with the owner's aliases, as it would without Klyro.
  }
}
