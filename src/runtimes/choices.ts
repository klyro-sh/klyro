/**
 * What the pages may offer: the runtime kinds and their fixed choices, and
 * what a role may be set to on its runtime. This file imports nothing, so the
 * browser bundle and src/web/shared.ts can use it.
 */

/** The runtime kinds Klyro has, as a `runtimes.<id>.kind` names them. */
export const RUNTIME_KINDS = ["claude-code", "codex", "local-pi", "opencode"] as const;
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

/** The kinds that can run a session. A session's record keeps its kind (src/sessions/registry.ts), and src/runtimes/index.ts has a screen and transcripts for each. */
export const SESSION_KINDS = ["claude-code", "codex"] as const satisfies readonly RuntimeKind[];
export type SessionKind = (typeof SESSION_KINDS)[number];

/** The name owner texts call each of those kinds by: the runtime's `displayName`. */
export const SESSION_KIND_NAMES = { "claude-code": "Claude Code", codex: "Codex CLI" } as const satisfies Record<SessionKind, string>;

/** The id that always resolves, with or without a `runtimes` entry of its own, and the default runtime. */
export const DEFAULT_RUNTIME_ID = "claude-code";

/** Every session role the owner can tune, in the order every text names them. */
export const SESSION_ROLES = ["manager", "worker", "triage", "track-author"] as const;
export type SessionRole = (typeof SESSION_ROLES)[number];

/** The session roles Klyro can start today; klyro-sh/klyro#811 puts `track-author` in. */
export const STARTED_ROLES = ["manager", "worker", "triage"] as const satisfies readonly SessionRole[];
export type StartedRole = (typeof STARTED_ROLES)[number];

/** `roles` as a text names them, in the order of `SESSION_ROLES`, such as "manager and worker". */
export function rolesText(roles: readonly SessionRole[]): string {
  return SESSION_ROLES.filter((role) => roles.includes(role)).join(" and ");
}

/** What the pages offer a role, from the runtime it runs on (src/runtimes/catalog.ts builds it; src/web/shared.ts re-exports it for the pages). */
export interface RoleChoices {
  /** The runtime id. */
  readonly runtime: string;
  /** The models offered; a helper agent's are those every runtime that runs helpers lists. */
  readonly models: readonly string[];
  /** True when a model outside `models`, such as a full model id, may also be typed. */
  readonly acceptsOtherModels: boolean;
  /** Empty when the runtime has no effort setting. */
  readonly effortLevels: readonly string[];
  /** Whether the runtime has `auto-compact`. */
  readonly autoCompact: boolean;
  /** Whether the runtime has `remote-control`. */
  readonly remoteControl: boolean;
}
