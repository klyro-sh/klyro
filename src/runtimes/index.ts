import { type KlyroConfig, type RuntimeEntry, runtimeEntries } from "../config.js";
import { CLAUDE_CODE_INHERITED_ENV_PREFIXES, type ClaudeCodeDeps, type ClaudeCodeRuntime, claudeCodeRuntime } from "./claude-code/index.js";
import { CODEX_INHERITED_ENV_PREFIXES, type CodexDeps, type CodexRuntime, codexRuntime } from "./codex/index.js";
import { CLAUDE_CODE_NAME, CLAUDE_CODE_SCREEN } from "./claude-code/screen.js";
import { claudeTranscripts } from "./claude-code/transcripts.js";
import { CODEX_NAME, CODEX_SCREEN } from "./codex/screen.js";
import { codexTranscripts } from "./codex/transcripts.js";
import { boundHelperRuntimes, inboxBlindPickRuntime, sessionRoleRuntime } from "./catalog.js";
import { SESSION_KINDS, type SessionKind, type SessionRole, STARTED_ROLES, type StartedRole } from "./choices.js";
import { type LocalPiDeps, type LocalPiRuntime, localPiRuntime } from "./local-pi/index.js";
import { type OpenCodeDeps, type OpenCodeRuntime, openCodeRuntime } from "./opencode/index.js";
import type { Env } from "../paths.js";
import type { AgentRuntime, RuntimeKind, RuntimeScreen, TranscriptSource } from "./types.js";
export { requirementText, type RuntimeVerdict, runtimeVerdict, versionText } from "./verdict.js";

export {
  DEFAULT_RUNTIME_ID,
  RUNTIME_CAPABILITIES,
  RUNTIME_KINDS,
  type AgentRuntime,
  type AskInput,
  type AskResult,
  type AskSpend,
  type DeliveryInput,
  type HelperInput,
  type LaunchInput,
  type ParsedLaunch,
  type ProbeRun,
  type RuntimeProbe,
  type RuntimeCapability,
  type RuntimeDelivery,
  type RuntimeKind,
  type RuntimeScreen,
  type ScreenReader,
  type ScreenState,
  type TrustProblem,
  type TranscriptFile,
  type TranscriptSource,
  type TrustPromptReader,
  type UsageLine,
} from "./types.js";
export type { HookAdapter, HookEvent, HookReply, NotificationNeed, ToolCall } from "./types.js";
export type { DenyRule, RuntimeSecurity, SandboxPolicy, SecurityPolicy } from "./types.js";

/** A runtime of any kind Klyro has. Each kind's own fields stay on its type. */
export type KnownRuntime = ClaudeCodeRuntime | CodexRuntime | LocalPiRuntime | OpenCodeRuntime;

/** What a caller may pass every constructor; a kind takes what it needs. */
export type RuntimeDeps = ClaudeCodeDeps & LocalPiDeps & CodexDeps & OpenCodeDeps;

/** Each runtime kind's constructor, keyed by kind, as `CODECS` keys ref codecs by provider (src/refs.ts). */
export const RUNTIMES: {
  readonly [K in RuntimeKind]: (id: string, settings: Omit<Extract<RuntimeEntry, { kind: K }>, "kind">, deps?: RuntimeDeps) => Extract<KnownRuntime, { kind: K }>;
} = {
  "claude-code": claudeCodeRuntime,
  codex: codexRuntime,
  "local-pi": localPiRuntime,
  opencode: openCodeRuntime,
};

/** Each runtime kind's variable-name prefixes a session must not inherit, keyed as `RUNTIMES` is. */
const INHERITED_ENV_BY_KIND: Readonly<Record<RuntimeKind, readonly string[]>> = {
  "claude-code": CLAUDE_CODE_INHERITED_ENV_PREFIXES,
  codex: CODEX_INHERITED_ENV_PREFIXES,
  "local-pi": [],
  opencode: [],
};

/** The prefixes no session inherits: the union over every kind Klyro has, whatever the config names. */
export const INHERITED_ENV_PREFIXES: readonly string[] = [
  ...new Set((Object.keys(RUNTIMES) as RuntimeKind[]).flatMap((kind) => INHERITED_ENV_BY_KIND[kind])),
];

/**
 * The runtime configured under `id`. A config that loaded names only ids
 * that resolve (src/config.ts), so this throws only for an id it never named.
 */
export function resolveRuntime(config: KlyroConfig, id: string, deps: RuntimeDeps = {}): KnownRuntime {
  const entry = runtimeEntries(config)[id];
  if (entry === undefined) throw new Error(`unknown runtime "${id}"`);
  switch (entry.kind) {
    case "claude-code":
      return RUNTIMES[entry.kind](id, entry, deps);
    case "codex":
      return RUNTIMES[entry.kind](id, entry, deps);
    case "local-pi":
      return RUNTIMES[entry.kind](id, entry, deps);
    case "opencode":
      return RUNTIMES[entry.kind](id, entry, { ...deps, writable: config.sessions.sandbox.writable });
  }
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
export function roleRuntime(config: KlyroConfig, role: SessionRole, _size?: "small"): string {
  return sessionRoleRuntime(config, role);
}

/** The runtime id the decision inbox's blind pick runs on: `inbox.blindPickRuntime`, else `defaultRuntime`. */
export function blindPickRuntime(config: KlyroConfig): string {
  return inboxBlindPickRuntime(config);
}

/**
 * The screen reader and display name of the runtime a new session of this
 * role will use. A session that exists is read by its own kind
 * (`sessionScreen`), since the owner may have moved its role meanwhile.
 */
export function runtimeScreenFor(config: KlyroConfig, role: StartedRole): RuntimeScreen {
  const runtime = resolveRuntime(config, roleRuntime(config, role));
  return { reader: runtime.screen, runtimeName: runtime.displayName, kind: runtime.kind };
}

/** The screen reader and display name of each kind that runs sessions, whatever the config names. */
export const SESSION_SCREENS = {
  "claude-code": { reader: CLAUDE_CODE_SCREEN, runtimeName: CLAUDE_CODE_NAME, kind: "claude-code" },
  codex: { reader: CODEX_SCREEN, runtimeName: CODEX_NAME, kind: "codex" },
} as const satisfies Record<SessionKind, RuntimeScreen>;

/** The transcripts of each kind that runs sessions, whatever the config names. */
const SESSION_TRANSCRIPTS: Readonly<Record<SessionKind, (env: Env, home: string) => TranscriptSource>> = {
  "claude-code": claudeTranscripts,
  codex: (env, home) => codexTranscripts(env, home),
};

/** What a session's record says of its runtime (`SessionRecord`, src/sessions/registry.ts). */
export interface RecordedKind {
  /** Unset for Claude Code. */
  readonly kind?: SessionKind | undefined;
}

/**
 * What a session's record keeps of the runtime it starts on: nothing for
 * Claude Code. Throws for a kind that runs no sessions, which `roleRefusal`
 * (src/runtimes/capabilities.ts) refuses before a start gets this far.
 */
export function recordedKind(kind: RuntimeKind): { readonly kind?: SessionKind } {
  const found = SESSION_KINDS.find((k) => k === kind);
  if (found === undefined) throw new Error(`a runtime of kind ${kind} runs no sessions`);
  return found === "claude-code" ? {} : { kind: found };
}

/** The screen reader and display name of the runtime a session runs on, from its record alone: it still works once the config names no such runtime. */
export function sessionScreen(record: RecordedKind): RuntimeScreen & { readonly kind: SessionKind } {
  return SESSION_SCREENS[record.kind ?? "claude-code"];
}

/** The transcripts of the runtime a session runs on, from its record alone. */
export function sessionTranscripts(record: RecordedKind, env: Env, home: string): TranscriptSource {
  return SESSION_TRANSCRIPTS[record.kind ?? "claude-code"](env, home);
}

/** The session roles whose transcripts the cost reports read. */
export type TranscriptRole = StartedRole;
export const TRANSCRIPT_ROLES: readonly TranscriptRole[] = STARTED_ROLES;

/** The transcript sources of the session roles' runtimes, and the runtimes and roles whose spend is unknown. */
export interface TranscriptSources {
  /** One per distinct `location`, by runtime id order. */
  readonly sources: readonly TranscriptSource[];
  /** The ids, sorted, of the roles' runtimes that have no transcript source. */
  readonly noUsage: readonly string[];
  /** The roles bound to those runtimes. */
  readonly unknownRoles: readonly TranscriptRole[];
  /** By a source's `location`: the ids, sorted, of the roles' runtimes that share it. */
  readonly runtimeIds: Readonly<Record<string, readonly string[]>>;
  /** Each role's runtime id. */
  readonly roleIds: Readonly<Record<TranscriptRole, string>>;
}

/**
 * The transcript sources of the runtimes the manager, worker and triage
 * roles use (`roleRuntime`). Two ids whose sources share a folder are read
 * once. A runtime without `transcripts` reports no usage: its roles' spend is
 * unknown, never zero.
 */
export function transcriptSources(
  config: KlyroConfig,
  env: Env,
  home: string,
  resolve: (id: string) => AgentRuntime = (id) => resolveRuntime(config, id),
): TranscriptSources {
  const roleIds = Object.fromEntries(TRANSCRIPT_ROLES.map((role) => [role, roleRuntime(config, role)])) as Record<TranscriptRole, string>;
  const ids = [...new Set(Object.values(roleIds))].sort();
  const sources = new Map<string, TranscriptSource>();
  const runtimeIds: Record<string, string[]> = {};
  const noUsage: string[] = [];
  for (const id of ids) {
    const source = resolve(id).transcripts?.(env, home);
    if (source === undefined) {
      noUsage.push(id);
      continue;
    }
    if (!sources.has(source.location)) sources.set(source.location, source);
    (runtimeIds[source.location] ??= []).push(id);
  }
  return { sources: [...sources.values()], noUsage, unknownRoles: TRANSCRIPT_ROLES.filter((role) => noUsage.includes(roleIds[role])), runtimeIds, roleIds };
}

export { DEFAULT_SCREEN_READER } from "./default-screen.js";

/**
 * The distinct runtime ids the session roles Klyro can start, the blind pick and the bound helper agents use, sorted,
 * as `providersInUse` lists providers (src/config.ts): what doctor and the
 * setup wizard probe (klyro-sh/klyro#263).
 */
export function runtimesInUse(config: KlyroConfig): string[] {
  const roles = STARTED_ROLES.map((role) => roleRuntime(config, role));
  return [...new Set([...roles, blindPickRuntime(config), ...boundHelperRuntimes(config)])].sort();
}
