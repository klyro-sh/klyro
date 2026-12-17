import { type KlyroConfig, runtimeEntries } from "../config.js";
import { CLAUDE_CODE_INHERITED_ENV_PREFIXES, type ClaudeCodeRuntime, type ClaudeCodeSettings, claudeCodeRuntime } from "./claude-code/index.js";
import { inboxBlindPickRuntime, sessionRoleRuntime } from "./catalog.js";
import type { RuntimeKind, RuntimeScreen, ScreenReader } from "./types.js";

export {
  DEFAULT_RUNTIME_ID,
  RUNTIME_CAPABILITIES,
  RUNTIME_KINDS,
  type AgentRuntime,
  type AskInput,
  type AskResult,
  type DeliveryInput,
  type LaunchInput,
  type ParsedLaunch,
  type RuntimeCapability,
  type RuntimeDelivery,
  type RuntimeKind,
  type RuntimeScreen,
  type ScreenReader,
  type ScreenState,
  type TrustProblem,
  type TrustPromptReader,
} from "./types.js";
export type { HookAdapter, HookEvent, HookReply, NotificationNeed, ToolCall } from "./types.js";

/** A runtime of any kind Klyro has. Each kind's own fields stay on its type. */
export type KnownRuntime = ClaudeCodeRuntime;

/** Each runtime kind's constructor, keyed by kind, as `CODECS` keys ref codecs by provider (src/refs.ts). */
export const RUNTIMES: Readonly<Record<RuntimeKind, (id: string, settings: ClaudeCodeSettings) => KnownRuntime>> = {
  "claude-code": claudeCodeRuntime,
};

/** Each runtime kind's variable-name prefixes a session must not inherit, keyed as `RUNTIMES` is. */
const INHERITED_ENV_BY_KIND: Readonly<Record<RuntimeKind, readonly string[]>> = {
  "claude-code": CLAUDE_CODE_INHERITED_ENV_PREFIXES,
};

/** The prefixes no session inherits: the union over every kind Klyro has, whatever the config names. */
export const INHERITED_ENV_PREFIXES: readonly string[] = [
  ...new Set((Object.keys(RUNTIMES) as RuntimeKind[]).flatMap((kind) => INHERITED_ENV_BY_KIND[kind])),
];

/**
 * The runtime configured under `id`. A config that loaded names only ids
 * that resolve (src/config.ts), so this throws only for an id it never named.
 */
export function resolveRuntime(config: KlyroConfig, id: string): KnownRuntime {
  const entry = runtimeEntries(config)[id];
  if (entry === undefined) throw new Error(`unknown runtime "${id}"`);
  const { kind, ...settings } = entry;
  return RUNTIMES[kind](id, settings);
}

/**
 * The runtime id a session role uses: its own `runtime`, else
 * `defaultRuntime`. The triage's null runtime uses the manager's, as its
 * model and effort do.
 *
 * @param _size A worker's size, taken so callers pass what they pass to
 *   `sessionParams`. It never changes the answer: a small worker has no
 *   runtime of its own and runs on the worker's.
 */
export function roleRuntime(config: KlyroConfig, role: "manager" | "worker" | "triage", _size?: "small"): string {
  return sessionRoleRuntime(config, role);
}

/** The runtime id the decision inbox's blind pick runs on: `inbox.blindPickRuntime`, else `defaultRuntime`. */
export function blindPickRuntime(config: KlyroConfig): string {
  return inboxBlindPickRuntime(config);
}

/** The screen reader of the runtime a session role uses (`roleRuntime`). */
export function screenReaderFor(config: KlyroConfig, role: "manager" | "worker" | "triage"): ScreenReader {
  return runtimeScreenFor(config, role).reader;
}

/** The screen reader and display name of the runtime a session role uses, resolved once: the one place both are picked. */
export function runtimeScreenFor(config: KlyroConfig, role: "manager" | "worker" | "triage"): RuntimeScreen {
  const runtime = resolveRuntime(config, roleRuntime(config, role));
  return { reader: runtime.screen, runtimeName: runtime.displayName };
}

export { DEFAULT_SCREEN_READER } from "./default-screen.js";
