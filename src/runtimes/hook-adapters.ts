import { CLAUDE_CODE_HOOKS } from "./claude-code/hooks.js";
import { CODEX_HOOKS } from "./codex/hooks.js";
import type { HookAdapter, RuntimeKind } from "./types.js";

/**
 * The hook adapter of each runtime kind, for the hook commands (`klyro hook
 * <name> --runtime <kind>`). The guard loads this file on every tool call, so
 * it imports only the adapters' own files: a config that fails to load must
 * not crash the guard. A kind that is not here has no hooks.
 */
const ADAPTERS: ReadonlyMap<string, HookAdapter> = new Map<RuntimeKind, HookAdapter>([
  ["claude-code", CLAUDE_CODE_HOOKS],
  ["codex", CODEX_HOOKS],
]);

/** The kind of a hook command that names none. */
export const DEFAULT_HOOK_KIND: RuntimeKind = "claude-code";

/** The adapter of a kind, or undefined for one without hooks or one Klyro does not know. */
export function hookAdapter(kind: string): HookAdapter | undefined {
  return ADAPTERS.get(kind);
}

/** Whether the tool hooks refuse a call they cannot check: on every kind but Claude Code, whose guard lets it run (SPEC "Session sandbox", "Not covered"). */
export function failsClosed(kind: string): boolean {
  return kind !== "claude-code";
}
