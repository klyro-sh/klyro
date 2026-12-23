import { parseConfig } from "../src/config.js";
import { resolveRuntime, RUNTIME_KINDS } from "../src/runtimes/index.js";

/** The display name of every runtime kind Klyro has, resolved from a config with one `runtimes` entry per kind. */
export function runtimeDisplayNames(): string[] {
  const config = parseConfig({ runtimes: Object.fromEntries(RUNTIME_KINDS.map((kind) => [kind, { kind, ...(kind === "local-pi" ? { local: { server: "rec", model: "flint" } } : {}) }])) });
  return RUNTIME_KINDS.map((kind) => resolveRuntime(config, kind).displayName);
}
