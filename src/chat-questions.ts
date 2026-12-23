import { join } from "node:path";
import { z } from "zod";
import type { Decision } from "./decisions/model.js";
import { appendPrivateLine, ensurePrivateDir, readTail } from "./fsutil.js";

/**
 * `<state>/chat-questions.jsonl`: each turn the Stop hook sent back because a
 * manager asked in chat, for the scorecard's cost report only. A session can
 * write to it too, so nothing in it is trusted.
 */
export function chatQuestionsFile(stateDir: string): string {
  return join(stateDir, "chat-questions.jsonl");
}

/** A decision the same session posted this soon after a turn was sent back counts as what the turn brought. */
const BROUGHT_MS = 15 * 60_000;

const sentBackSchema = z.object({ at: z.number(), session: z.string() });

export type SentBack = Readonly<z.infer<typeof sentBackSchema>>;

export async function recordSentBack(stateDir: string, entry: SentBack): Promise<void> {
  await ensurePrivateDir(stateDir);
  await appendPrivateLine(chatQuestionsFile(stateDir), JSON.stringify({ at: entry.at, session: entry.session }));
}

/** The most the report reads, from the file's end. */
const READ_BYTES = 1024 * 1024;

async function readSentBack(stateDir: string): Promise<SentBack[]> {
  const out: SentBack[] = [];
  for (const line of (await readTail(chatQuestionsFile(stateDir), READ_BYTES).catch(() => "")).split("\n")) {
    try {
      const parsed = sentBackSchema.safeParse(JSON.parse(line));
      if (parsed.success) out.push(parsed.data);
    } catch {
      // An empty or torn line: skip it.
    }
  }
  return out;
}

/** The scorecard's line: the extra turns the check cost in [from, now], and how many were followed by a posted decision. */
export async function chatQuestionsLine(stateDir: string, decisions: readonly Pick<Decision, "postedAt" | "posted">[], from: number, before: number, now: number): Promise<string> {
  const all = await readSentBack(stateDir);
  const count = (start: number, end: number) => {
    const turns = all.filter((s) => s.at >= start && s.at < end);
    const brought = turns.filter((s) =>
      decisions.some((d) => d.posted.session === s.session && Date.parse(d.postedAt) >= s.at && Date.parse(d.postedAt) <= s.at + BROUGHT_MS),
    );
    return { turns: turns.length, brought: brought.length };
  };
  const period = count(from, now + 1);
  return `- Managers' turns sent back for a question in chat: ${period.turns} (before: ${count(before, from).turns}); followed by a posted decision within ${BROUGHT_MS / 60_000} min: ${period.brought}.`;
}
