/**
 * The gate before every session (SPEC "AI runtime"): which capabilities a
 * session role needs under this config, and why its runtime may not run it.
 */
import type { KlyroConfig } from "../config.js";
import { rolesText, type SessionRole } from "./choices.js";
import { type AgentRuntime, RUNTIME_CAPABILITIES, type RuntimeCapability } from "./types.js";

/**
 * The capabilities `role` needs that `runtime` lacks, in the order of
 * `RUNTIME_CAPABILITIES`. The guard is always needed; deny rules while the
 * sandbox setting is on; and then, for a worker, the OS sandbox too, unless
 * `whenUnavailable` is "guard-only". A track author needs all three, whatever
 * the settings say.
 */
export function missingCapabilities(role: SessionRole, runtime: Pick<AgentRuntime, "capabilities">, config: KlyroConfig): RuntimeCapability[] {
  const { enabled, whenUnavailable } = config.sessions.sandbox;
  const needed = new Set<RuntimeCapability>(["pre-tool-hook"]);
  const author = role === "track-author";
  if (enabled || author) needed.add("file-deny-rules");
  if (author || (enabled && role === "worker" && whenUnavailable === "refuse")) needed.add("os-sandbox");
  return RUNTIME_CAPABILITIES.filter((capability) => needed.has(capability) && !runtime.capabilities.has(capability));
}

/** Whether a role's sessions are started confined (`LaunchInput.confined`), which a restore checks too: a track author's alone, since untrusted text may steer it. */
export function confinedRole(role: SessionRole): boolean {
  return role === "track-author";
}

/** Why a role does not start on a runtime that lacks `missing`. */
export function capabilityRefusal(role: SessionRole, runtime: Pick<AgentRuntime, "id">, missing: readonly RuntimeCapability[]): string {
  return `${role} cannot run on runtime ${runtime.id}: it lacks ${missing.join(", ")}`;
}

/** The least context a worker starts with: its rules and playbook alone are about 45,000 characters. */
export const MIN_WORKER_CONTEXT_TOKENS = 65_536;

/** Why no worker may run on the one model a runtime has on this machine, or undefined when one may. */
function localModelRefusal({ id, runsLocalModel }: Pick<AgentRuntime, "id" | "runsLocalModel">, { sessions: { worker } }: KlyroConfig): string | undefined {
  if (runsLocalModel === undefined) return undefined;
  const { model, contextTokens } = runsLocalModel;
  if (contextTokens < MIN_WORKER_CONTEXT_TOKENS) {
    return `worker cannot run on runtime ${id}: its localModel has contextTokens ${contextTokens}, and a worker needs at least ${MIN_WORKER_CONTEXT_TOKENS}. Raise it, and the model server's own context too`;
  }
  const key = worker.model !== null ? "sessions.worker.model" : worker.small.model !== null ? "sessions.worker.small.model" : undefined;
  return key === undefined ? undefined : `worker cannot run on runtime ${id}: ${key} is set, and this runtime runs only its configured model, ${model}. Clear it with \`klyro config set ${key} null\``;
}

/** What the gate reads of a runtime. */
type GatedRuntime = Pick<AgentRuntime, "id" | "displayName" | "capabilities" | "sessionRoles" | "runsLocalModel" | "workerPreview"> & { readonly security: Pick<AgentRuntime["security"], "sandboxRequired"> };

/**
 * Why `role` may not run on `runtime` under this config, or undefined when it
 * may. The first that applies: a missing capability; a role the runtime does
 * not run; a track author with the sandbox setting off; a worker with the
 * sandbox setting off, where the sandbox is what holds the runtime's deny
 * rules; a worker on a model of this machine with too little context, or with
 * another model set; a worker on a runtime that is a preview for it. Only the last is
 * lifted by a setting made for it, `sessions.worker.allowPreviewRuntime`.
 */
export function roleRefusal(role: SessionRole, runtime: GatedRuntime, config: KlyroConfig): string | undefined {
  const missing = missingCapabilities(role, runtime, config);
  if (missing.length > 0) return capabilityRefusal(role, runtime, missing);
  const { sessionRoles } = runtime;
  if (sessionRoles?.length === 0) return `${role} cannot run on runtime ${runtime.id}: ${runtime.displayName} runs no sessions in Klyro`;
  if (sessionRoles !== undefined && !sessionRoles.includes(role)) {
    return `${role} cannot run on runtime ${runtime.id}: ${runtime.displayName} runs only ${rolesText(sessionRoles)} sessions in Klyro`;
  }
  if (role === "track-author" && !config.sessions.sandbox.enabled) {
    return `track-author cannot run on runtime ${runtime.id}: it runs only in the sandbox, and sessions.sandbox.enabled is off`;
  }
  if (role === "worker" && runtime.security.sandboxRequired === true && !config.sessions.sandbox.enabled) {
    return `worker cannot run on runtime ${runtime.id}: it needs sessions.sandbox.enabled`;
  }
  const local = role === "worker" ? localModelRefusal(runtime, config) : undefined;
  if (local !== undefined) return local;
  if (role === "worker" && runtime.workerPreview !== undefined && !config.sessions.worker.allowPreviewRuntime) {
    return `worker cannot run on runtime ${runtime.id}: it is a preview (${runtime.workerPreview}); sessions.worker.allowPreviewRuntime lets it run`;
  }
  return undefined;
}
