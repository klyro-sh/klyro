import { z } from "zod";
import { SECRET_NAME } from "../../secret-store/store.js";
import type { RuntimeCapability, RuntimeCatalog } from "../types.js";
import { MODEL } from "./launch.js";

/**
 * What src/config.ts and src/runtimes/catalog.ts need of the kind. They import
 * this file and not ./index.ts, so that loading a config loads neither the
 * key relay nor the sandbox.
 */

/** An `opencode` runtime's `provider` in the config file. `secret` is a name in Klyro's secret store, never a key. */
export const OPENCODE_PROVIDER = z.strictObject({
  api: z.enum(["anthropic", "openai"]),
  model: z.string().regex(MODEL),
  secret: z
    .string()
    .regex(SECRET_NAME, "Expected the name of a secret, not its value: 1 to 63 lowercase letters, digits and hyphens, a letter first")
    // Such as the push keys (src/push/credentials.ts), which must never go to an AI provider.
    .refine((name) => !name.startsWith("klyro-"), "Names that start with klyro- are Klyro's own secrets; store the API key under another name"),
});
export type OpenCodeProvider = z.infer<typeof OPENCODE_PROVIDER>;

/** An `opencode` runtime's settings, resolved from its config entry (src/config.ts `runtimeEntries`). */
export interface OpenCodeSettings {
  readonly command: string;
  readonly provider: OpenCodeProvider;
}

/** OpenCode's program, found on PATH, for an entry that sets no command. */
export const OPENCODE_DEFAULT_COMMAND = "opencode";

/** The model is the one its settings name, so the catalog lists none. */
export const OPENCODE_CATALOG: RuntimeCatalog = { models: [], acceptsOtherModels: true, effortLevels: [] };

/** What a read-only helper needs, which Klyro's sandbox holds. Without `pre-tool-hook` no session role can run on it. */
export const OPENCODE_CAPABILITIES: ReadonlySet<RuntimeCapability> = new Set<RuntimeCapability>(["tool-limits", "helper-confinement"]);
