import { z } from "zod";
import type { RuntimeCapability, RuntimeCatalog } from "../types.js";

/** An OpenAI-compatible base URL or Rec's own endpoint: this machine's loopback only, with its port. */
export const LOOPBACK_ENDPOINT = z.string().regex(/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/v1$/)
  .refine((value) => URL.canParse(value), "Expected an explicit loopback port and /v1");

/** A `local-pi` runtime's `local` settings in the config file. */
export const LOCAL_PI_SETTINGS = z.discriminatedUnion("server", [
  z.strictObject({ server: z.literal("rec"), model: z.literal("flint") }),
  z.strictObject({ server: z.literal("openai-compatible"), model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/), baseUrl: LOOPBACK_ENDPOINT }),
]);
export type LocalPiSettings = z.infer<typeof LOCAL_PI_SETTINGS>;

/** The model is the one its settings name, so the catalog lists none. */
export const LOCAL_PI_CATALOG: RuntimeCatalog = { models: [], acceptsOtherModels: true, effortLevels: [] };

/** None: without `pre-tool-hook` no session role can run on it. */
export const LOCAL_PI_CAPABILITIES: ReadonlySet<RuntimeCapability> = new Set();
