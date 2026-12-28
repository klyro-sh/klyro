/**
 * The gate before every session (SPEC "AI runtime"): which capabilities a
 * session role needs under this config, and why its runtime may not run it.
 */
import type { KlyroConfig } from "../config.js";
import { rolesText, type StartedRole } from "./choices.js";
import { type AgentRuntime, RUNTIME_CAPABILITIES, type RuntimeCapability } from "./types.js";

/**
 * The capabilities `role` needs that `runtime` lacks, in the order of
 * `RUNTIME_CAPABILITIES`. The guard is always needed; deny rules while the
 * sandbox setting is on; and then, for a worker, the OS sandbox too, unless
 * `whenUnavailable` is "guard-only".
 */
export function missingCapabilities(role: StartedRole, runtime: Pick<AgentRuntime, "capabilities">, config: KlyroConfig): RuntimeCapability[] {
  const { enabled, whenUnavailable } = config.sessions.sandbox;
  const needed = new Set<RuntimeCapability>(["pre-tool-hook"]);
  if (enabled) needed.add("file-deny-rules");
  if (enabled && role === "worker" && whenUnavailable === "refuse") needed.add("os-sandbox");
  return RUNTIME_CAPABILITIES.filter((capability) => needed.has(capability) && !runtime.capabilities.has(capability));
}

/** Why a role does not start on a runtime that lacks `missing`. */
export function capabilityRefusal(role: StartedRole, runtime: Pick<AgentRuntime, "id">, missing: readonly RuntimeCapability[]): string {
  return `${role} cannot run on runtime ${runtime.id}: it lacks ${missing.join(", ")}`;
}

/** What the gate reads of a runtime. */
type GatedRuntime = Pick<AgentRuntime, "id" | "displayName" | "capabilities" | "sessionRoles" | "runsLocalModel" | "workerPreview"> & { readonly security: Pick<AgentRuntime["security"], "sandboxRequired"> };

/**
 * Why `role` may not run on `runtime` under this config, or undefined when it
 * may. The first that applies: a missing capability; a role the runtime does
 * not run; a worker with the sandbox setting off, where the sandbox is what
 * holds the runtime's deny rules; a worker on a runtime that is a preview for
 * it. Only the last is lifted by a setting made for it,
 * `sessions.worker.allowPreviewRuntime`.
 */
export function roleRefusal(role: StartedRole, runtime: GatedRuntime, config: KlyroConfig): string | undefined {
  const missing = missingCapabilities(role, runtime, config);
  if (missing.length > 0) return capabilityRefusal(role, runtime, missing);
  const { sessionRoles } = runtime;
  if (runtime.runsLocalModel === true) {
    return `${role} cannot run on runtime ${runtime.id}: it runs a model on this machine, which Klyro uses only for the blind pick and the read-only helpers`;
  }
  if (sessionRoles?.length === 0) return `${role} cannot run on runtime ${runtime.id}: ${runtime.displayName} runs no sessions in Klyro`;
  if (sessionRoles !== undefined && !sessionRoles.includes(role)) {
    return `${role} cannot run on runtime ${runtime.id}: ${runtime.displayName} runs only ${rolesText(sessionRoles)} sessions in Klyro`;
  }
  if (role === "worker" && runtime.security.sandboxRequired === true && !config.sessions.sandbox.enabled) {
    return `worker cannot run on runtime ${runtime.id}: it needs sessions.sandbox.enabled`;
  }
  if (role === "worker" && runtime.workerPreview !== undefined && !config.sessions.worker.allowPreviewRuntime) {
    return `worker cannot run on runtime ${runtime.id}: it is a preview (${runtime.workerPreview}); sessions.worker.allowPreviewRuntime lets it run`;
  }
  return undefined;
}
