/**
 * What Codex loads from a repository, and would merge into Klyro's settings or
 * run outside the sandbox. A security rule in two places: a session on Codex
 * does not start (`session-file.ts`), and Klyro does not answer its
 * folder-trust prompt (`src/pipeline/trust.ts`, through the screen reader's
 * `projectConfig`), while a worktree or its clone has one of these.
 */
export const CODEX_PROJECT_CONFIG = [".codex/config.toml", ".codex/hooks.json", ".codex/rules", ".codex/agents"] as const;
