import type { Env } from "../paths.js";
import type { Runner } from "../exec.js";
import type { AskOutcome } from "../ask-runs.js";
import type { AgentRuntime, AskResult } from "../runtimes/types.js";
import type { BlindPick, Decision } from "./model.js";

/** How long one ask may take: the blind pick, or the lookout. */
export const ONE_SHOT_TIMEOUT_MS = 5 * 60_000;

/**
 * What the second agent reads: the question, why it matters, the facts and
 * the options, in a fixed order that does not hint at the recommendation.
 * It never sees the recommendation, its reason, or what the asker does
 * meanwhile.
 */
export function blindPrompt(decision: Decision): string {
  const p = decision.posted;
  const options = [...p.options].sort((a, b) => (a.id < b.id ? -1 : 1));
  return [
    "You are helping an owner decide a question about their software project. Another agent will also pick;",
    "your pick must be your own. Use only what is written below. Do not use tools.",
    "",
    `Question: ${p.question}`,
    "",
    `Why it needs a decision: ${p.why}`,
    "",
    "What was checked:",
    ...p.evidence.map((e) => `- ${e.fact} (source: ${e.source})`),
    "",
    "Options:",
    ...options.flatMap((o) => [`- id: ${o.id}`, `  label: ${o.label}`, `  what happens: ${o.effect}`, `  example: ${o.example}`]),
    "",
    "Reply with exactly two lines and nothing else:",
    "PICK: <one option id from the list>",
    "REASON: <one or two sentences on what decides it>",
  ].join("\n");
}

export function parseBlindReply(reply: string, decision: Decision): BlindPick {
  const pick = /^\s*PICK:\s*(\S+)\s*$/im.exec(reply)?.[1];
  const reason = /^\s*REASON:\s*(.+)$/im.exec(reply)?.[1]?.trim();
  if (pick === undefined || reason === undefined) return { state: "failed", error: "the second agent did not answer in the asked form" };
  if (!decision.posted.options.some((o) => o.id === pick)) return { state: "failed", error: `the second agent picked "${pick}", which is not an option` };
  return { state: "done", picked: pick, reason: reason.slice(0, 1000) };
}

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

/** Asks a fresh agent to pick. */
export async function runBlindPick(decision: Decision, deps: OneShotDeps): Promise<BlindPick> {
  const result = await askOnce(blindPrompt(decision), deps);
  if (!result.ok) return { state: "failed", error: result.error };
  return parseBlindReply(result.reply, decision);
}
