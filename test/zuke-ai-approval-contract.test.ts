import { describe, expect, it } from "vitest";

/**
 * A contract with the installed @zuke/ai, whose code decides whether the AI
 * reviewer approves. The question about a held finding (src/pipeline/held-findings.ts)
 * tells the owner that the reviewer does not approve a PR with an accepted
 * finding. The package exports nothing that states this rule, so the test asks
 * its own `decide`. When an update breaks this test, no code of Klyro's is
 * wrong yet: read the message, look at @zuke/ai, and correct the test or that text.
 */
const FILE = "@zuke/ai/src/approval.js";
const HEAD = "a".repeat(40);

type Decide = (facts: readonly unknown[], now: unknown) => { readonly kind: string };

async function decide(): Promise<Decide> {
  const module = (await import(new URL(`../node_modules/${FILE}`, import.meta.url).href).catch(() => ({}))) as { decide?: Decide };
  if (typeof module.decide !== "function") throw new Error(`${FILE} has no decide() any more: find where @zuke/ai decides on an approval, and update this test`);
  return module.decide;
}

describe("the installed @zuke/ai", () => {
  it("approves a clean head, but not once a maintainer accepted a finding", async () => {
    const run = await decide();
    const kind = (accepted: readonly string[]) => run([{ head: HEAD, findings: 0, complete: true, tripped: false, accepted: new Set(accepted) }], { sha: HEAD, base: "main" }).kind;
    expect(kind([]), `decide() of ${FILE} takes other facts now: a clean review no longer reads as one, so update the facts in this test`).toBe("approve");
    expect(kind(["f1"]), "@zuke/ai now treats an accepted finding another way: the text of the held-finding question may be wrong").toBe("held");
  });
});
