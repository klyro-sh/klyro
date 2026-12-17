/**
 * Claude Code's delivery constants, in a module that imports nothing: the
 * SessionStart hook (src/plugin/hooks.ts) is on the guard path, so it reads
 * them here and never loads the plugin builder, the config or the runtime
 * registry, whose load error would fail the guard open.
 */

/** Claude Code caps the context a SessionStart hook may add. */
export const CLAUDE_CODE_CONTEXT_LIMIT = 10_000;

/** The file under `plugin/rules/` appended to the shared rules for a Claude Code session. */
export const CLAUDE_CODE_RULES_APPENDIX = "claude-code.md";
