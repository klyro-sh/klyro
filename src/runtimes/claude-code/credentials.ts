/**
 * Claude Code's own credential files, home-relative. Every session denies
 * them whichever runtime it runs on (src/runtimes/credentials.ts). A leaf
 * file: the session policy and the check report import it, so it imports
 * nothing.
 */
export const CLAUDE_CODE_CREDENTIAL_PATHS: readonly string[] = ["~/.claude/.credentials.json"];
