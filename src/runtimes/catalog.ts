/**
 * Each runtime kind's models, effort levels and capabilities, and the checks
 * that keep a config within them (SPEC "AI runtime", Binding). It imports
 * nothing from src/config.ts, which imports it: its inputs are the config's
 * shapes, written out here.
 */
import { CLAUDE_CODE_CAPABILITIES, CLAUDE_CODE_CATALOG } from "./claude-code/index.js";
import { CODEX_CAPABILITIES, CODEX_CATALOG, CODEX_SESSION_ROLES } from "./codex/index.js";
import { type RoleChoices, SESSION_ROLES, type SessionRole, STARTED_ROLES } from "./choices.js";
import { LOCAL_PI_CAPABILITIES, LOCAL_PI_CATALOG } from "./local-pi/index.js";
import { OPENCODE_CAPABILITIES, OPENCODE_CATALOG } from "./opencode/settings.js";
import { DEFAULT_RUNTIME_ID, type RuntimeCapability, type RuntimeCatalog, type RuntimeKind } from "./types.js";

/** Each runtime kind's models and effort levels. */
export const RUNTIME_CATALOGS: Readonly<Record<RuntimeKind, RuntimeCatalog>> = {
  "claude-code": CLAUDE_CODE_CATALOG,
  codex: CODEX_CATALOG,
  "local-pi": LOCAL_PI_CATALOG,
  opencode: OPENCODE_CATALOG,
};

/** Each runtime kind's capabilities, the same set its runtime declares. */
export const RUNTIME_CAPABILITY_SETS: Readonly<Record<RuntimeKind, ReadonlySet<RuntimeCapability>>> = {
  "claude-code": CLAUDE_CODE_CAPABILITIES,
  codex: CODEX_CAPABILITIES,
  "local-pi": LOCAL_PI_CAPABILITIES,
  opencode: OPENCODE_CAPABILITIES,
};

/** The session roles each runtime kind can run, as its runtime's `sessionRoles` says; all of them for a kind whose runtime names none. */
export const RUNTIME_SESSION_ROLES: Readonly<Record<RuntimeKind, readonly SessionRole[]>> = {
  "claude-code": SESSION_ROLES,
  codex: CODEX_SESSION_ROLES,
  "local-pi": SESSION_ROLES,
  opencode: SESSION_ROLES,
};

/** What a catalog check needs to know of the runtime under an id. */
export interface RuntimeTraits {
  readonly catalog: RuntimeCatalog;
  readonly capabilities: ReadonlySet<RuntimeCapability>;
  readonly sessionRoles: readonly SessionRole[];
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

/**
 * The helper agents whose file (`plugin/agents/<name>.md`) lists only `Read`,
 * `Grep` and `Glob`, in name order: the ones `sessions.agentRuntimes` can bind
 * to a runtime, since `klyro helper` runs no other.
 */
export const READ_ONLY_HELPERS = ["klyro-brief-reviewer", "klyro-code-reviewer", "klyro-premise-checker", "klyro-security-reviewer"] as const;
export type ReadOnlyHelperName = (typeof READ_ONLY_HELPERS)[number];

/**
 * What a runtime with these capabilities lacks to keep a helper that runs as
 * its own process to its tools and its folder. `helper-confinement` holds it
 * alone; without it the deny rules and the read hook must, and for a worker's
 * helper the OS sandbox too. The config check knows no `role`, so a worker's
 * need for `os-sandbox` is checked at the run (src/helper.ts).
 */
export function missingHelperCapabilities(capabilities: ReadonlySet<RuntimeCapability>, role?: CatalogSessionRole): RuntimeCapability[] {
  const needed: RuntimeCapability[] = ["tool-limits"];
  if (!capabilities.has("helper-confinement")) {
    needed.push("file-deny-rules", "pre-tool-hook");
    if (role === "worker") needed.push("os-sandbox");
  }
  return needed.filter((capability) => !capabilities.has(capability));
}

/** The parsed config's `sessions`, as far as the catalog checks read it. */
export interface CatalogSessions {
  readonly manager: CatalogRole;
  readonly worker: CatalogRole & { readonly small: { readonly model: string | null; readonly effort: string | null } };
  readonly triage: CatalogRole;
  readonly "track-author": CatalogRole;
  readonly agents: Readonly<Record<string, string>>;
  /** The runtime id each read-only helper is bound to; null runs it in its session. */
  readonly agentRuntimes: Readonly<Record<ReadOnlyHelperName, string | null>>;
}

/** The parsed config's `inbox`, as far as the catalog checks read it. */
export interface CatalogInbox {
  readonly blindPickModel: string | null;
  readonly blindPickRuntime: string | null;
}

export type CatalogSessionRole = SessionRole;

/** Each session role's built-in `autoCompactPercent` and `remoteControl`, which src/config.ts uses as the schema's defaults. */
export const ROLE_CAPABILITY_DEFAULTS: Readonly<Record<CatalogSessionRole, { readonly autoCompactPercent: number | null; readonly remoteControl: "off" | "owner" }>> = {
  manager: { autoCompactPercent: 50, remoteControl: "owner" },
  worker: { autoCompactPercent: null, remoteControl: "off" },
  triage: { autoCompactPercent: null, remoteControl: "off" },
  "track-author": { autoCompactPercent: null, remoteControl: "off" },
};

/** The runtime id a session role uses: its own, else `defaultRuntime`; the triage's null uses the manager's. */
export function sessionRoleRuntime(config: { readonly defaultRuntime: string; readonly sessions: Pick<CatalogSessions, CatalogSessionRole> }, role: CatalogSessionRole): string {
  const { sessions } = config;
  if (role === "triage") return sessions.triage.runtime ?? sessions.manager.runtime ?? config.defaultRuntime;
  return sessions[role].runtime ?? config.defaultRuntime;
}

/** The runtime id `sessions.agentRuntimes` binds the helper `name` to; null for one not bound, or that cannot be. */
export function boundRuntime(sessions: Pick<CatalogSessions, "agentRuntimes">, name: string): string | null {
  const helper = READ_ONLY_HELPERS.find((known) => known === name);
  return helper === undefined ? null : sessions.agentRuntimes[helper];
}

/** A config as far as a helper's binding needs it. */
interface HelperBindings {
  readonly defaultRuntime: string;
  readonly sessions: Pick<CatalogSessions, CatalogSessionRole | "agentRuntimes">;
}

/** The runtime id the helper `name` runs on when a session of `role` calls it: its binding, else the role's runtime. */
export function helperRuntime(config: HelperBindings, name: string, role: CatalogSessionRole): string {
  return boundRuntime(config.sessions, name) ?? sessionRoleRuntime(config, role);
}

/**
 * The helpers, in name order, bound to another runtime than `role`'s: a
 * session of that role runs them through `klyro helper`. One bound to the
 * role's own runtime stays an agent of the session.
 */
export function routedHelpers(config: HelperBindings, role: CatalogSessionRole): ReadOnlyHelperName[] {
  const own = sessionRoleRuntime(config, role);
  return READ_ONLY_HELPERS.filter((name) => helperRuntime(config, name, role) !== own);
}

/** The runtime ids helpers are bound to, in helper name order; one may come twice. */
export function boundHelperRuntimes(config: { readonly sessions: Pick<CatalogSessions, "agentRuntimes"> }): string[] {
  return READ_ONLY_HELPERS.map((name) => config.sessions.agentRuntimes[name]).filter((id) => id !== null);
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

/** The distinct runtime ids of the session roles Klyro can start whose runtime runs helper agents, in id order. */
function helperRuntimeIds(input: Omit<CatalogInput, "inbox">): string[] {
  const ids = new Set(STARTED_ROLES.map((role) => sessionRoleRuntime(input, role)));
  return [...ids].filter((id) => input.runtimeOf(id).capabilities.has("helper-agents")).sort();
}

/**
 * The models the helper agent `name` may be set to: its own runtime's when it
 * is bound to one, else those every session role's runtime that runs helper
 * agents lists, in the first one's order. With none that runs them, the
 * default runtime's, which saving still refuses.
 */
export function helperAgentModels(input: Omit<CatalogInput, "inbox">, name: string): readonly string[] {
  return helperAgentChoices(input, name).models;
}

/**
 * What the pages offer the helper agent `name`: the models `helperAgentModels`
 * names, and any other model only for a bound helper whose runtime takes one. Its
 * runtime is the one it is bound to, else the first, by id, of those that run
 * helpers (else the default).
 * A helper has no effort, auto-compact or Remote Control setting.
 */
export function helperAgentChoices(input: Omit<CatalogInput, "inbox">, name: string): RoleChoices {
  const only = { acceptsOtherModels: false, effortLevels: [], autoCompact: false, remoteControl: false } as const;
  const bound = boundRuntime(input.sessions, name);
  if (bound !== null) {
    const { models, acceptsOtherModels } = input.runtimeOf(bound).catalog;
    return { ...only, runtime: bound, models, acceptsOtherModels };
  }
  const ids = helperRuntimeIds(input);
  const [first, ...rest] = ids.map((id) => input.runtimeOf(id).catalog.models);
  const models = first === undefined ? input.runtimeOf(input.defaultRuntime).catalog.models : first.filter((model) => rest.every((other) => other.includes(model)));
  return { runtime: ids[0] ?? input.defaultRuntime, models, ...only };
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
 * triage, track author, blind pick, helper agents' runtimes, helper agents' models; within a role model,
 * effort, `autoCompactPercent`, `remoteControl`.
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
    role("track-author", own("track-author", "model"), own("track-author", "effort")) ??
    blindPickProblem() ??
    agentRuntimesProblem(input) ??
    agentsProblem(input)
  );
}

/** The first helper bound to a runtime that could not hold it to its tools and its folder. */
function agentRuntimesProblem(input: CatalogInput): string | undefined {
  for (const name of READ_ONLY_HELPERS) {
    const id = input.sessions.agentRuntimes[name];
    if (id === null) continue;
    const { capabilities } = input.runtimeOf(id);
    const missing = missingHelperCapabilities(capabilities);
    if (missing.length > 0) return `sessions.agentRuntimes.${name}: runtime ${id} cannot run a helper agent: it lacks ${missing.join(", ")}`;
  }
  return undefined;
}

/** A bound helper's model is checked against its own runtime only, any other's against every session role's runtime that runs helpers. */
function agentsProblem(input: CatalogInput): string | undefined {
  const shared = helperRuntimeIds(input);
  for (const [name, value] of Object.entries(input.sessions.agents)) {
    const bound = boundRuntime(input.sessions, name);
    const ids = bound === null ? shared : [bound];
    if (ids.length === 0) return `sessions.agents.${name}: no session role's runtime runs helper agents`;
    for (const id of ids) {
      const { models, acceptsOtherModels } = input.runtimeOf(id).catalog;
      if (bound !== null && acceptsOtherModels) continue;
      if (models.includes(value)) continue;
      // Unbinding a helper leaves it the model of the runtime it was bound to.
      const fix = bound === null && READ_ONLY_HELPERS.some((helper) => helper === name) ? `. To unbind this helper, first run \`klyro role set ${name} model default\`` : "";
      return `sessions.agents.${name}: ${JSON.stringify(value)} is not a model of runtime ${id} (${models.join(", ")})${fix}`;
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
    return { catalog: RUNTIME_CATALOGS[kind], capabilities: RUNTIME_CAPABILITY_SETS[kind], sessionRoles: RUNTIME_SESSION_ROLES[kind] };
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
 * Whether the session role `role` may run on a runtime with these traits:
 * the runtime names the role, and has the guard, which every role needs
 * (src/runtimes/capabilities.ts). One without `pre-tool-hook` answers
 * one-shot asks only.
 */
export function runsSessions(role: SessionRole, { capabilities, sessionRoles }: Pick<RuntimeTraits, "capabilities" | "sessionRoles">): boolean {
  return capabilities.has("pre-tool-hook") && sessionRoles.includes(role);
}

/**
 * Of `ids`, in their order: those each session role may run on, and those every role in `STARTED_ROLES` may, which the
 * default runtime is picked from. A track author runs in the OS sandbox or not at all, so its ids have `os-sandbox` too.
 */
export function sessionRuntimeIds(ids: readonly string[], runtimeOf: RuntimeOf): { readonly sessionIds: string[]; readonly roleIds: Record<SessionRole, string[]> } {
  const idsFor = (role: SessionRole) => ids.filter((id) => runsSessions(role, runtimeOf(id)));
  return {
    sessionIds: ids.filter((id) => STARTED_ROLES.every((role) => runsSessions(role, runtimeOf(id)))),
    roleIds: { manager: idsFor("manager"), worker: idsFor("worker"), triage: idsFor("triage"), "track-author": idsFor("track-author").filter((id) => runtimeOf(id).capabilities.has("os-sandbox")) },
  };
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
