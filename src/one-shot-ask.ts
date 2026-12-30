import type { AskOutcome } from "./ask-runs.js";
import type { Runner } from "./exec.js";
import type { Env } from "./paths.js";
import type { AgentRuntime, AskResult } from "./runtimes/types.js";

/** How long one ask may take: the blind pick, or the lookout. */
export const ONE_SHOT_TIMEOUT_MS = 5 * 60_000;

/** What a one-shot ask of Klyro's own needs: the blind pick's, or the lookout's (src/pipeline/lookout.ts). */
export interface OneShotDeps {
  readonly run: Runner;
  readonly env: Env;
  /** The blind pick's runtime (`inbox.blindPickRuntime`, src/runtimes/index.ts), which runs the one-shot ask. */
  readonly runtime: Pick<AgentRuntime, "ask">;
  readonly model: string | null;
  /** Keeps what the ask came to and spent. What it throws is dropped: the record never changes the result. */
  readonly record?: (outcome: AskOutcome) => Promise<void>;
}

/** The environment without what names a Klyro session. */
function outsideSession(from: Env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(from)) {
    if (value !== undefined && !name.startsWith("KLYRO_SESSION") && name !== "KLYRO_ROLE" && name !== "KLYRO_REF") env[name] = value;
  }
  return env;
}

/**
 * Sends one prompt to a fresh agent through its runtime's one-shot ask (no
 * tools, no MCP servers, no skills and no saved session), and records it. It
 * runs outside any Klyro session's environment so Klyro's plugin hooks stay
 * out of it.
 */
export async function askOnce(prompt: string, deps: OneShotDeps): Promise<AskResult> {
  // Awaited, since the command that asks ends soon after.
  const record = async (outcome: AskOutcome): Promise<void> => {
    try {
      await deps.record?.(outcome);
    } catch {
      // The report then misses this call.
    }
  };
  let result: AskResult;
  try {
    result = await deps.runtime.ask(deps.run, { prompt, model: deps.model, env: outsideSession(deps.env), timeoutMs: ONE_SHOT_TIMEOUT_MS });
  } catch (error) {
    await record({ result: "failed" });
    throw error;
  }
  await record({ result: result.ok ? "ok" : "failed", spent: result.spent });
  return result;
}
