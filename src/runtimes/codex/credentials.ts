/**
 * Codex's own credential files, home-relative. Every session denies them
 * whichever runtime it runs on. A leaf file, as Claude Code's is.
 */
export const CODEX_CREDENTIAL_PATHS = ["~/.codex/auth.json"] as const;

/** The same file where `CODEX_HOME` names another home folder for Codex. */
export const CODEX_ENV_CREDENTIALS = [{ variable: "CODEX_HOME", file: "auth.json" }] as const;
