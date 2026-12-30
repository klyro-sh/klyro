import { parseConfig } from "../src/config.js";
import { resolveRuntime, RUNTIME_KINDS, type RuntimeKind } from "../src/runtimes/index.js";

/** The smallest `runtimes` entry of each kind that loads. A new kind does not compile without one. */
export const MINIMAL_ENTRIES = {
  "claude-code": { kind: "claude-code" },
  codex: { kind: "codex" },
  "local-pi": { kind: "local-pi", local: { server: "rec", model: "flint" } },
  opencode: { kind: "opencode", provider: { api: "anthropic", model: "m-1", secret: "opencode-key" } },
} as const satisfies { readonly [K in RuntimeKind]: { readonly kind: K; readonly [setting: string]: unknown } };

/** The display name of every runtime kind Klyro has, resolved from a config with one `runtimes` entry per kind. */
export function runtimeDisplayNames(): string[] {
  const config = parseConfig({ runtimes: MINIMAL_ENTRIES });
  return RUNTIME_KINDS.map((kind) => resolveRuntime(config, kind).displayName);
}
