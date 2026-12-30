/**
 * Claude Code's own credential files, home-relative. Every session denies
 * them whichever runtime it runs on (src/runtimes/credentials.ts). A leaf
 * file: the session policy and the check report import it, so it imports
 * nothing.
 */
export const CLAUDE_CODE_CREDENTIAL_PATHS: readonly string[] = ["~/.claude/.credentials.json"];

/** The variable that names another config folder. */
export const CLAUDE_CODE_CONFIG_VARIABLE = "CLAUDE_CONFIG_DIR";

/** The same file where that variable names another config folder. */
export const CLAUDE_CODE_ENV_CREDENTIALS = [{ variable: CLAUDE_CODE_CONFIG_VARIABLE, file: ".credentials.json" }] as const;

/**
 * The folder of the files `SessionStart` hooks wrote for every session
 * (`CLAUDE_ENV_FILE`), home-relative. They hold the token of a session's
 * egress proxy (shell.ts), so no session reads the folder. Claude Code reads
 * them itself, outside the sandbox, so a session's own still work.
 */
export const CLAUDE_CODE_SESSION_ENV = "~/.claude/session-env";

/**
 * That folder in the config folder that holds `credentialFile`; undefined for
 * another runtime's file. The record keeps paths alone, so the file's name
 * tells whose it is: no other runtime's entry may have the same one
 * (test/credential-files.test.ts).
 */
export function claudeCodeSessionEnv(credentialFile: string): string | undefined {
  const name = `/${CLAUDE_CODE_ENV_CREDENTIALS[0].file}`;
  return credentialFile.endsWith(name) ? `${credentialFile.slice(0, -name.length)}/session-env` : undefined;
}
