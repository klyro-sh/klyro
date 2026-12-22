/**
 * The capability gate (SPEC "AI runtime"): which capabilities a session role
 * needs under this config, and the refusal when its runtime lacks one.
 */
import type { KlyroConfig } from "../config.js";
import { type AgentRuntime, RUNTIME_CAPABILITIES, type RuntimeCapability, type SecurityPolicy } from "./types.js";

type Role = SecurityPolicy["role"];

/**
 * The capabilities `role` needs that `runtime` lacks, in the order of
 * `RUNTIME_CAPABILITIES`. The guard is always needed; deny rules while the
 * sandbox setting is on; and then, for a worker, the OS sandbox too, unless
 * `whenUnavailable` is "guard-only".
 */
export function missingCapabilities(role: Role, runtime: Pick<AgentRuntime, "capabilities">, config: KlyroConfig): RuntimeCapability[] {
  const { enabled, whenUnavailable } = config.sessions.sandbox;
  const needed = new Set<RuntimeCapability>(["pre-tool-hook"]);
  if (enabled) needed.add("file-deny-rules");
  if (enabled && role === "worker" && whenUnavailable === "refuse") needed.add("os-sandbox");
  return RUNTIME_CAPABILITIES.filter((capability) => needed.has(capability) && !runtime.capabilities.has(capability));
}

/** Why a role does not start on a runtime that lacks `missing`. */
export function capabilityRefusal(role: Role, runtime: Pick<AgentRuntime, "id">, missing: readonly RuntimeCapability[]): string {
  return `${role} cannot run on runtime ${runtime.id}: it lacks ${missing.join(", ")}`;
}
