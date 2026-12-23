/**
 * Each runtime kind's models, effort levels and capabilities, and the checks
 * that keep a config within them (SPEC "AI runtime", Binding). It imports
 * nothing from src/config.ts, which imports it: its inputs are the config's
 * shapes, written out here.
 */
import { CLAUDE_CODE_CAPABILITIES, CLAUDE_CODE_CATALOG } from "./claude-code/index.js";
import { CODEX_CAPABILITIES, CODEX_CATALOG } from "./codex/index.js";
import type { RoleChoices } from "./choices.js";
import { LOCAL_PI_CAPABILITIES, LOCAL_PI_CATALOG } from "./local-pi/index.js";
import { DEFAULT_RUNTIME_ID, type RuntimeCapability, type RuntimeCatalog, type RuntimeKind } from "./types.js";

/** Each runtime kind's models and effort levels. */
export const RUNTIME_CATALOGS: Readonly<Record<RuntimeKind, RuntimeCatalog>> = {
  "claude-code": CLAUDE_CODE_CATALOG,
  codex: CODEX_CATALOG,
  "local-pi": LOCAL_PI_CATALOG,
};

/** Each runtime kind's capabilities, the same set its runtime declares. */
export const RUNTIME_CAPABILITY_SETS: Readonly<Record<RuntimeKind, ReadonlySet<RuntimeCapability>>> = {
  "claude-code": CLAUDE_CODE_CAPABILITIES,
  codex: CODEX_CAPABILITIES,
  "local-pi": LOCAL_PI_CAPABILITIES,
};

/** What a catalog check needs to know of the runtime under an id. */
export interface RuntimeTraits {
  readonly catalog: RuntimeCatalog;
  readonly capabilities: ReadonlySet<RuntimeCapability>;
}

/** A runtime id's traits; called only with ids the config resolves. */
export type RuntimeOf = (id: string) => RuntimeTraits;

/** A session role's settings, as the parsed config holds them (src/config.ts `roleShape`). */
export interface CatalogRole {
  readonly runtime: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly autoCompactPercent: number | null;
  readonly remoteControl: string;
}

/** The parsed config's `sessions`, as far as the catalog checks read it. */
export interface CatalogSessions {
  readonly manager: CatalogRole;
  readonly worker: CatalogRole & { readonly small: { readonly model: string | null; readonly effort: string | null } };
  readonly triage: CatalogRole;
  readonly agents: Readonly<Record<string, string>>;
}

/** The parsed config's `inbox`, as far as the catalog checks read it. */
export interface CatalogInbox {
  readonly blindPickModel: string | null;
  readonly blindPickRuntime: string | null;
}

export type CatalogSessionRole = "manager" | "worker" | "triage";

/** Each session role's built-in `autoCompactPercent` and `remoteControl`, which src/config.ts uses as the schema's defaults. */
export const ROLE_CAPABILITY_DEFAULTS: Readonly<Record<CatalogSessionRole, { readonly autoCompactPercent: number | null; readonly remoteControl: "off" | "owner" }>> = {
  manager: { autoCompactPercent: 50, remoteControl: "owner" },
  worker: { autoCompactPercent: null, remoteControl: "off" },
  triage: { autoCompactPercent: null, remoteControl: "off" },
};

const SESSION_ROLES: readonly CatalogSessionRole[] = ["manager", "worker", "triage"];

/** The runtime id a session role uses: its own, else `defaultRuntime`; the triage's null uses the manager's. */
export function sessionRoleRuntime(config: { readonly defaultRuntime: string; readonly sessions: Pick<CatalogSessions, CatalogSessionRole> }, role: CatalogSessionRole): string {
  const { sessions } = config;
  if (role === "triage") return sessions.triage.runtime ?? sessions.manager.runtime ?? config.defaultRuntime;
  return sessions[role].runtime ?? config.defaultRuntime;
}

/** The runtime id of the decision inbox's blind pick: `inbox.blindPickRuntime`, else `defaultRuntime`. */
export function inboxBlindPickRuntime(config: { readonly defaultRuntime: string; readonly inbox: Pick<CatalogInbox, "blindPickRuntime"> }): string {
  return config.inbox.blindPickRuntime ?? config.defaultRuntime;
}

/** The input of `catalogProblem` and `helperAgentModels`. */
export interface CatalogInput {
  readonly defaultRuntime: string;
  readonly sessions: CatalogSessions;
  readonly inbox: CatalogInbox;
  readonly runtimeOf: RuntimeOf;
}

/** The distinct runtime ids of the session roles whose runtime runs helper agents, in id order. */
function helperRuntimeIds(input: Omit<CatalogInput, "inbox">): string[] {
  const ids = new Set(SESSION_ROLES.map((role) => sessionRoleRuntime(input, role)));
  return [...ids].filter((id) => input.runtimeOf(id).capabilities.has("helper-agents")).sort();
}

/**
 * The models a helper agent may be set to: those every session role's
 * runtime that runs helper agents lists, in the first one's order. With none
 * that runs them, the default runtime's, which saving still refuses.
 */
export function helperAgentModels(input: Omit<CatalogInput, "inbox">): readonly string[] {
  return helperAgentChoices(input).models;
}

/**
 * What the pages offer a helper agent: the models `helperAgentModels`
 * names, and nothing else, since a helper's model must be one of them. Its
 * runtime is the first, by id, of those that run helpers (else the default).
 * A helper has no effort, auto-compact or Remote Control setting.
 */
export function helperAgentChoices(input: Omit<CatalogInput, "inbox">): RoleChoices {
  const ids = helperRuntimeIds(input);
  const [first, ...rest] = ids.map((id) => input.runtimeOf(id).catalog.models);
  const models = first === undefined ? input.runtimeOf(input.defaultRuntime).catalog.models : first.filter((model) => rest.every((other) => other.includes(model)));
  return { runtime: ids[0] ?? input.defaultRuntime, models, acceptsOtherModels: false, effortLevels: [], autoCompact: false, remoteControl: false };
}

/** A value and the key that holds it, after a role's fallbacks. */
type Held = readonly [key: string, value: string | null];

function modelProblem([key, value]: Held, id: string, catalog: RuntimeCatalog): string | undefined {
  if (value === null || catalog.acceptsOtherModels || catalog.models.includes(value)) return undefined;
  return `${key}: ${JSON.stringify(value)} is not a model of runtime ${id} (${catalog.models.join(", ")})`;
}

function effortProblem([key, value]: Held, id: string, catalog: RuntimeCatalog): string | undefined {
  if (value === null || catalog.effortLevels.includes(value)) return undefined;
  const levels = catalog.effortLevels.length === 0 ? "it has none" : catalog.effortLevels.join(", ");
  return `${key}: ${JSON.stringify(value)} is not an effort level of runtime ${id} (${levels})`;
}

function capabilityProblem(role: CatalogSessionRole, own: CatalogRole, id: string, capabilities: ReadonlySet<RuntimeCapability>): string | undefined {
  const defaults = ROLE_CAPABILITY_DEFAULTS[role];
  if (!capabilities.has("auto-compact") && own.autoCompactPercent !== null && own.autoCompactPercent !== defaults.autoCompactPercent) {
    return `sessions.${role}.autoCompactPercent: runtime ${id} cannot compact at a set share; set it to null`;
  }
  if (!capabilities.has("remote-control") && own.remoteControl !== "off" && own.remoteControl !== defaults.remoteControl) {
    return `sessions.${role}.remoteControl: runtime ${id} has no Remote Control; set it to off`;
  }
  return undefined;
}

/** The first value that is not null, with its key, or the last key with null. */
function held(...pairs: Held[]): Held {
  return pairs.find(([, value]) => value !== null) ?? (pairs.at(-1) as Held);
}

/**
 * The first setting the runtime it runs on cannot honour, as a message, or
 * undefined. Each value is the one the role runs with after its fallbacks,
 * named by the key that holds it. Order: manager, worker, `worker.small`,
 * triage, blind pick, helper agents; within a role model, effort,
 * `autoCompactPercent`, `remoteControl`.
 */
export function catalogProblem(input: CatalogInput): string | undefined {
  const { sessions } = input;
  const role = (name: CatalogSessionRole, model: Held, effort: Held): string | undefined => {
    const id = sessionRoleRuntime(input, name);
    const { catalog, capabilities } = input.runtimeOf(id);
    return modelProblem(model, id, catalog) ?? effortProblem(effort, id, catalog) ?? capabilityProblem(name, sessions[name], id, capabilities);
  };
  const own = (name: CatalogSessionRole, key: "model" | "effort"): Held => [`sessions.${name}.${key}`, sessions[name][key]];
  const smallProblem = (): string | undefined => {
    const id = sessionRoleRuntime(input, "worker");
    const { catalog } = input.runtimeOf(id);
    const small = (key: "model" | "effort"): Held => held([`sessions.worker.small.${key}`, sessions.worker.small[key]], own("worker", key));
    return modelProblem(small("model"), id, catalog) ?? effortProblem(small("effort"), id, catalog);
  };
  const blindPickProblem = (): string | undefined => {
    const id = inboxBlindPickRuntime(input);
    return modelProblem(["inbox.blindPickModel", input.inbox.blindPickModel], id, input.runtimeOf(id).catalog);
  };
  return (
    role("manager", own("manager", "model"), own("manager", "effort")) ??
    role("worker", own("worker", "model"), own("worker", "effort")) ??
    smallProblem() ??
    role("triage", held(own("triage", "model"), own("manager", "model")), held(own("triage", "effort"), own("manager", "effort"))) ??
    blindPickProblem() ??
    agentsProblem(input)
  );
}

function agentsProblem(input: CatalogInput): string | undefined {
  const names = Object.keys(input.sessions.agents);
  if (names.length === 0) return undefined;
  const ids = helperRuntimeIds(input);
  for (const name of names) {
    const value = input.sessions.agents[name] as string;
    if (ids.length === 0) return `sessions.agents.${name}: no session role's runtime runs helper agents`;
    for (const id of ids) {
      const { models } = input.runtimeOf(id).catalog;
      if (!models.includes(value)) return `sessions.agents.${name}: ${JSON.stringify(value)} is not a model of runtime ${id} (${models.join(", ")})`;
    }
  }
  return undefined;
}

/** A loaded config, as far as `effectiveCapabilitySettings` reads it. */
export interface CapabilityConfig {
  readonly defaultRuntime: string;
  readonly runtimes: Readonly<Record<string, { readonly kind: RuntimeKind }>>;
  readonly sessions: Pick<CatalogSessions, CatalogSessionRole>;
}

/** The traits of a runtime id in a loaded config: its entry's kind, and `claude-code` for the id that needs no entry. */
export function configRuntimeOf(config: Pick<CapabilityConfig, "runtimes">): RuntimeOf {
  return (id) => {
    const kind = config.runtimes[id]?.kind ?? (id === DEFAULT_RUNTIME_ID ? "claude-code" : undefined);
    if (kind === undefined) throw new Error(`unknown runtime "${id}"`);
    return { catalog: RUNTIME_CATALOGS[kind], capabilities: RUNTIME_CAPABILITY_SETS[kind] };
  };
}

/**
 * `autoCompactPercent` and `remoteControl` on a runtime with these
 * capabilities: null and `off` where it lacks `auto-compact` or
 * `remote-control`, else as given.
 */
export function capabilitySettings<R extends string>(
  settings: { readonly autoCompactPercent: number | null; readonly remoteControl: R },
  capabilities: ReadonlySet<RuntimeCapability>,
): { autoCompactPercent: number | null; remoteControl: R | "off" } {
  return {
    autoCompactPercent: capabilities.has("auto-compact") ? settings.autoCompactPercent : null,
    remoteControl: capabilities.has("remote-control") ? settings.remoteControl : "off",
  };
}

/** A role's `capabilitySettings` on the runtime the config binds it to. */
export function effectiveCapabilitySettings(
  config: CapabilityConfig,
  role: CatalogSessionRole,
  runtimeOf: RuntimeOf = configRuntimeOf(config),
): { autoCompactPercent: number | null; remoteControl: string } {
  const { capabilities } = runtimeOf(sessionRoleRuntime(config, role));
  return capabilitySettings(config.sessions[role], capabilities);
}

/**
 * Whether a session role may run on a runtime with these traits. Every role
 * needs the guard (src/runtimes/capabilities.ts), so one without
 * `pre-tool-hook` answers one-shot asks only.
 */
export function runsSessions({ capabilities }: Pick<RuntimeTraits, "capabilities">): boolean {
  return capabilities.has("pre-tool-hook");
}

/** What the pages may offer a session role, from its runtime. */
export function runtimeChoices(id: string, runtimeOf: RuntimeOf): RoleChoices {
  const { catalog, capabilities } = runtimeOf(id);
  return {
    runtime: id,
    models: catalog.models,
    acceptsOtherModels: catalog.acceptsOtherModels,
    effortLevels: catalog.effortLevels,
    autoCompact: capabilities.has("auto-compact"),
    remoteControl: capabilities.has("remote-control"),
  };
}
