import { z } from "zod";
import type { AskSpend } from "../types.js";

/** Reads what `claude -p --output-format json` prints. */

const printedResult = z.object({ subtype: z.unknown().optional(), is_error: z.unknown().optional(), result: z.unknown().optional(), modelUsage: z.unknown().optional() });

const tokens = z.number().int().nonnegative();
/** By model. Anthropic's documentation names it as the fuller count than `usage`. */
const modelUsage = z.record(z.string(), z.object({ inputTokens: tokens, cacheCreationInputTokens: tokens, cacheReadInputTokens: tokens, outputTokens: tokens }));

export interface ClaudeResult {
  /** Undefined when the call failed or printed no result. */
  readonly reply?: string;
  /** The result's text, also a failed one's; "" without one. */
  readonly text: string;
  readonly spent?: AskSpend;
}

/** The result in `stdout`: one object, or an array of messages, which counts by its last `result`. */
export function readClaudeResult(stdout: string): ClaudeResult {
  let printed: unknown;
  try {
    printed = JSON.parse(stdout);
  } catch {
    return { text: "" };
  }
  const found = printedResult.safeParse(Array.isArray(printed) ? printed.findLast(isResult) : printed).data;
  if (found === undefined) return { text: "" };
  const spent = spendOf(found.modelUsage);
  const spend = spent === undefined ? {} : { spent };
  if (typeof found.result !== "string") return { text: "", ...spend };
  const succeeded = found.subtype === "success" && found.is_error !== true;
  return { text: found.result, ...(succeeded ? { reply: found.result } : {}), ...spend };
}

const isResult = (message: unknown) => z.object({ type: z.literal("result") }).safeParse(message).success;

/** The sum over the models, or undefined when Claude named none or a count makes no sense. */
function spendOf(usage: unknown): AskSpend | undefined {
  const models = Object.values(modelUsage.safeParse(usage).data ?? {});
  if (models.length === 0) return undefined;
  const sum = (count: (model: (typeof models)[number]) => number) => models.reduce((total, model) => total + count(model), 0);
  return {
    newInput: sum((model) => model.inputTokens + model.cacheCreationInputTokens),
    cachedInput: sum((model) => model.cacheReadInputTokens),
    output: sum((model) => model.outputTokens),
  };
}
