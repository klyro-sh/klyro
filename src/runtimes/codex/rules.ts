/**
 * Codex's delivery constant, in a module that imports nothing, for the reason
 * src/runtimes/claude-code/rules.ts gives: the SessionStart hook reads it on
 * the guard path.
 */

/** The file under `plugin/rules/` appended to the shared rules for a Codex session. */
export const CODEX_RULES_APPENDIX = "codex.md";
