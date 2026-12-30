import { join } from "node:path";
import { z } from "zod";
import { RUNTIME_ID } from "./config.js";
import { appendPrivateLine } from "./fsutil.js";
import { readRunLines } from "./run-lines.js";
import { modelId } from "./runtimes/transcript-fields.js";
import type { AskSpend } from "./runtimes/types.js";

/**
 * `<state>/ask-runs.jsonl`: each one-shot model call Klyro made for itself,
 * for the owner's reports only (klyro-sh/klyro#1132). Such a call leaves no
 * transcript. The record has no field for the prompt, the reply, an error or
 * what the call was about. A session can write to the file too, so every
 * field is checked when it is read, and nothing decides on it.
 */
export function askRunsFile(stateDir: string): string {
  return join(stateDir, "ask-runs.jsonl");
}

/** A safe whole number of 0 or more: `z.int()` takes only safe ones. */
const whole = z.int().min(0);

const runSchema = z.object({
  /** When the ask started, in epoch ms, and how long it took. */
  at: whole,
  ms: whole,
  purpose: z.enum(["blind-pick", "lookout"]),
  runtime: z.string().regex(RUNTIME_ID),
  /** As configured, cleaned for a report; null when none is. */
  model: z
    .string()
    .min(1)
    .transform((model) => modelId(model) ?? null)
    .nullable(),
  /** Of the ask: `ok` also when its reply was of no use. */
  result: z.enum(["ok", "failed"]),
  /** Absent when the runtime did not say what the call used. */
  spent: z.object({ newInput: whole, cachedInput: whole, output: whole }).optional(),
});

/** One recorded call, as the reader gives it. */
export type AskRun = Readonly<z.output<typeof runSchema>>;

/** What the caller of an ask knows about it once it ended. */
export interface AskOutcome {
  readonly result: AskRun["result"];
  readonly spent?: AskSpend | undefined;
}

/** Appends one call (appendPrivateLine), field by field, so that nothing else a caller holds gets in. */
export function recordAskRun(stateDir: string, run: Omit<AskRun, "result" | "spent"> & AskOutcome): Promise<void> {
  const { at, ms, purpose, runtime, model, result, spent } = run;
  const counts = spent === undefined ? undefined : { newInput: spent.newInput, cachedInput: spent.cachedInput, output: spent.output };
  return appendPrivateLine(askRunsFile(stateDir), JSON.stringify({ at, ms, purpose, runtime, model, result, spent: counts }));
}

/** The valid calls of the `days` days up to `now`, read as `readRunLines` reads. */
export function readAskRuns(stateDir: string, now: number, days: number): Promise<AskRun[]> {
  return readRunLines(askRunsFile(stateDir), runSchema, now, days);
}
