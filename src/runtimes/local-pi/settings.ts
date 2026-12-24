import { z } from "zod";
import { isLocalAddress, LOCAL_MODEL } from "../../patterns.js";
import { REC_MODEL } from "../choices.js";
import type { RuntimeCapability, RuntimeCatalog } from "../types.js";

/** An OpenAI-compatible base URL or Rec's own endpoint: this machine's loopback only, with its port. */
export const LOOPBACK_ENDPOINT = z.string().refine(isLocalAddress, "Expected an explicit loopback port and /v1");

/** A `local-pi` runtime's `local` settings in the config file. */
export const LOCAL_PI_SETTINGS = z.discriminatedUnion("server", [
  z.strictObject({ server: z.literal("rec"), model: z.literal(REC_MODEL) }),
  z.strictObject({ server: z.literal("openai-compatible"), model: z.string().regex(LOCAL_MODEL), baseUrl: LOOPBACK_ENDPOINT }),
]);
export type LocalPiSettings = z.infer<typeof LOCAL_PI_SETTINGS>;

/** The model is the one its settings name, so the catalog lists none. */
export const LOCAL_PI_CATALOG: RuntimeCatalog = { models: [], acceptsOtherModels: true, effortLevels: [] };

/** None: without `pre-tool-hook` no session role can run on it. */
export const LOCAL_PI_CAPABILITIES: ReadonlySet<RuntimeCapability> = new Set();
