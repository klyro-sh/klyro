import type { KlyroConfig } from "../src/config.js";
import { agentOverrides, readAgents } from "../src/roles.js";
import { buildRolePlugin as buildCopy } from "../src/runtimes/claude-code/plugin.js";

export { rolePluginRoot } from "../src/runtimes/claude-code/plugin.js";

/**
 * Today's role plugin build as the role-plugin tests call it (one input with
 * the config and the additions folder): the overrides from `agentOverrides`,
 * then Claude Code's build, as a session start does (src/sessions/service.ts).
 */
export async function buildRolePlugin(input: { pluginDir: string; stateDir: string; configDir: string; config: KlyroConfig; bin: string; inUse?: readonly string[]; now?: number }): Promise<string> {
  const agents = await readAgents(input.pluginDir);
  const overrides = await agentOverrides(input.config, input.configDir, agents);
  return buildCopy({ pluginDir: input.pluginDir, stateDir: input.stateDir, bin: input.bin, agents, overrides, leaveOut: [], ...(input.inUse !== undefined ? { inUse: input.inUse } : {}), ...(input.now !== undefined ? { now: input.now } : {}) });
}
