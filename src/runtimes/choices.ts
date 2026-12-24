/**
 * What the pages may offer: the runtime kinds and their fixed choices, and
 * what a role may be set to on its runtime. This file imports nothing, so the
 * browser bundle and src/web/shared.ts can use it.
 */

/** The runtime kinds Klyro has, as a `runtimes.<id>.kind` names them. */
export const RUNTIME_KINDS = ["claude-code", "codex", "local-pi"] as const;
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

/** The id that always resolves, with or without a `runtimes` entry of its own, and the default runtime. */
export const DEFAULT_RUNTIME_ID = "claude-code";

/** The servers a `local-pi` runtime can ask, as its `local.server` names them. */
export const LOCAL_SERVERS = ["rec", "openai-compatible"] as const;
export type LocalServer = (typeof LOCAL_SERVERS)[number];
/** The one model the `rec` server has. */
export const REC_MODEL = "flint";

/** The program each kind runs when its entry names none, and the one Klyro runs for each local server: the page names it before a runtime is added. */
export const RUNTIME_PROGRAMS: Readonly<Record<Exclude<RuntimeKind, "local-pi"> | LocalServer, string>> = {
  "claude-code": "claude",
  codex: "codex",
  rec: "rec",
  "openai-compatible": "pi",
};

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
