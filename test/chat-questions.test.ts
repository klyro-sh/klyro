import { describe, expect, it } from "vitest";
import { chatQuestionsLine, recordSentBack } from "../src/chat-questions.js";
import { tempDir } from "./helpers.js";

describe("the scorecard's line on questions in chat", () => {
  it("counts the turns sent back and those a posted decision followed", async () => {
    const dir = await tempDir();
    const min = 60_000;
    expect(await chatQuestionsLine(dir, [], 0, 0, 1)).toContain("chat: 0 (before: 0)");
    for (const [at, session] of [[5 * min, "m"], [100 * min, "m"], [200 * min, "m"], [300 * min, "n"]] as const) await recordSentBack(dir, { at, session });
    const posted = (at: number, session: string) => ({ postedAt: new Date(at).toISOString(), posted: { session } }) as never;
    const decisions = [posted(110 * min, "m"), posted(216 * min, "m"), posted(301 * min, "m")];
    expect(await chatQuestionsLine(dir, decisions, 50 * min, 0, 400 * min)).toBe(
      "- Managers' turns sent back for a question in chat: 3 (before: 1); followed by a posted decision within 15 min: 1.",
    );
  });
});
