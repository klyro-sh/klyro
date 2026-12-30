import { askOnce, type OneShotDeps } from "../one-shot-ask.js";
import type { BlindPick, Decision } from "./model.js";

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

/** Asks a fresh agent to pick. */
export async function runBlindPick(decision: Decision, deps: OneShotDeps): Promise<BlindPick> {
  const result = await askOnce(blindPrompt(decision), deps);
  if (!result.ok) return { state: "failed", error: result.error };
  return parseBlindReply(result.reply, decision);
}
