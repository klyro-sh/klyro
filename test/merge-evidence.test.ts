import { describe, expect, it } from "vitest";
import { MAX_FACT } from "../src/decisions/model.js";
import { dependencyFacts, mergeEvidence } from "../src/pipeline/clerk.js";
import { dependencyChanges, dependencyCount, type PullFile } from "../src/pipeline/dependencies.js";

const file = (filename: string, patch: string | undefined, status = "modified"): PullFile => ({
  filename,
  status,
  ...(patch !== undefined ? { patch } : {}),
});

describe("dependencyFacts and mergeEvidence", () => {
  const line = (n: number) => `package.json: added dep-${String(n).padStart(2, "0")} 1.0.0`;
  const lines = (count: number) => Array.from({ length: count }, (_, i) => line(i + 1));
  /** The dependency lines a set of facts shows, and the last fact's `+M more`. */
  const shown = (facts: readonly string[]) => {
    const last = facts.at(-1) ?? "";
    const more = /; \+(\d+) more$|^Dependencies: \+(\d+) more$/.exec(last);
    const listed = facts.flatMap((f) => (f.startsWith("Dependency: ") ? [f.slice("Dependency: ".length)] : f.replace(/^Dependencies: /, "").split("; ").filter((p) => !/^\+\d+ more$/.test(p))));
    return { listed, more: Number(more?.[1] ?? more?.[2] ?? 0) };
  };

  it("gives one fact per line while they fit", () => {
    expect(dependencyFacts(lines(3), 7)).toEqual(lines(3).map((l) => `Dependency: ${l}`));
    expect(dependencyFacts(lines(7), 7)).toEqual(lines(7).map((l) => `Dependency: ${l}`));
  });

  it("lists the lines that do not get their own fact in the last one, with no tail when all fit", () => {
    expect(dependencyFacts(lines(7), 6)).toEqual([...lines(5).map((l) => `Dependency: ${l}`), `Dependencies: ${line(6)}; ${line(7)}`]);
  });

  it("lists as many as fit in the last fact and counts the rest", () => {
    const facts = dependencyFacts(lines(50), 7);
    expect(facts).toHaveLength(7);
    for (const fact of facts) expect(fact.length).toBeLessThanOrEqual(MAX_FACT);
    expect(facts.slice(0, 6)).toEqual(lines(6).map((l) => `Dependency: ${l}`));
    expect(facts[6]?.startsWith(`Dependencies: ${line(7)}; `)).toBe(true);
    expect(facts[6]).toMatch(/; \+\d+ more$/);
    const { listed, more } = shown(facts);
    expect(listed).toEqual(lines(listed.length));
    expect(listed.length + more).toBe(50);
  });

  it("counts the +N more entry of dependencyChanges and never shows it as a dependency", () => {
    const patch = ["@@ -1,2 +1,62 @@", '   "dependencies": {', ...Array.from({ length: 60 }, (_, i) => `+    "dep-${String(i + 1).padStart(2, "0")}": "1.0.0",`)].join("\n");
    const changes = dependencyChanges([file("package.json", patch)]);
    expect(changes).toHaveLength(51);
    expect(changes.at(-1)).toBe("+10 more");
    expect(dependencyCount(changes)).toBe(60);
    const facts = dependencyFacts(changes, 7);
    expect(facts).toHaveLength(7);
    expect(facts).not.toContain("Dependency: +10 more");
    const { listed, more } = shown(facts);
    expect(more).toBe(60 - listed.length);
  });

  it("shows a +K more entry that follows lines that fit as its own last fact", () => {
    expect(dependencyFacts([...lines(3), "+5 more"], 7)).toEqual([...lines(3).map((l) => `Dependency: ${l}`), "Dependencies: +5 more"]);
    expect(dependencyCount([...lines(3), "+5 more"])).toBe(8);
  });

  it("reads a line that only contains +N more as a line", () => {
    const changes = ["package.json: added +3 more 1.0.0"];
    expect(dependencyFacts(changes, 7)).toEqual(["Dependency: package.json: added +3 more 1.0.0"]);
    expect(dependencyCount(changes)).toBe(1);
  });

  it("cuts one long line's fact to MAX_FACT with an ellipsis, and only when it is too long", () => {
    const [long] = dependencyFacts(["x".repeat(2000)], 7);
    expect(long).toHaveLength(1000);
    expect(long?.startsWith("Dependency: ")).toBe(true);
    expect(long?.endsWith("…")).toBe(true);
    const [fits] = dependencyFacts(["x".repeat(988)], 7);
    expect(fits).toHaveLength(1000);
    expect(fits).toBe(`Dependency: ${"x".repeat(988)}`);
    const [over] = dependencyFacts(["x".repeat(989)], 7);
    expect(over).toHaveLength(1000);
    expect(over?.endsWith("…")).toBe(true);
  });

  it("never splits a surrogate pair when it cuts", () => {
    const text = `${"x".repeat(986)}😀${"y".repeat(50)}`;
    expect(text.charCodeAt(986)).toBeGreaterThanOrEqual(0xd800);
    const [fact = ""] = dependencyFacts([text], 7);
    expect(fact.length).toBeLessThanOrEqual(1000);
    expect(fact.endsWith("…")).toBe(true);
    expect(fact).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("never cuts a line in the last fact: one that does not fit is counted", () => {
    expect(dependencyFacts(["x".repeat(2000), "y".repeat(2000)], 1)).toEqual(["Dependencies: +2 more"]);
  });

  it("escapes bidi and control characters", () => {
    const [fact = ""] = dependencyFacts(["package.json: added evil\u202e 1.0.0\u001b[2J"], 7);
    expect(fact).toContain("\\u202e");
    expect(fact).toContain("\\u001b");
    expect(fact).not.toContain("\u202e");
    expect(fact).not.toContain("\u001b");
  });

  it("puts a line marked for a hand check first, so it gets its own fact, and keeps the others in order", () => {
    const risky = "yarn.lock: changed (3 lines added, 1 removed); check it by hand";
    const changes = lines(50).map((l, i) => (i === 39 ? risky : l));
    const facts = dependencyFacts(changes, 7);
    expect(facts).toHaveLength(7);
    expect(facts[0]).toBe(`Dependency: ${risky}`);
    expect(facts.slice(1, 6)).toEqual(lines(5).map((l) => `Dependency: ${l}`));
    const resolved = "package-lock.json: added evil 1.0.0, resolved from evil.example";
    expect(dependencyFacts([...lines(49), resolved], 7)[0]).toBe(`Dependency: ${resolved}`);
  });

  it("keeps a line marked for a look past the 50-line cut of dependencyChanges", () => {
    const patch = ["@@ -1,2 +1,62 @@", '   "dependencies": {', ...Array.from({ length: 60 }, (_, i) => `+    "dep-${String(i + 1).padStart(2, "0")}": "1.0.0",`)].join("\n");
    const changes = dependencyChanges([file("package.json", patch), file("yarn.lock", "@@ -1 +1 @@\n-a\n+b")]);
    const marked = "yarn.lock: changed (1 lines added, 1 removed); check it by hand";
    expect(changes[0]).toBe(marked);
    expect(changes.at(-1)).toBe("+11 more");
    expect(dependencyCount(changes)).toBe(61);
    expect(dependencyFacts(changes, 7)[0]).toBe(`Dependency: ${marked}`);
  });

  it("refuses to drop the dependencies when there is no room", () => {
    expect(() => dependencyFacts([line(1)], 0)).toThrow("no room in the merge question for the dependency facts");
    expect(dependencyFacts([], 0)).toEqual([]);
  });

  it("mergeEvidence refuses a question over the inbox's limit", () => {
    const fixed = (n: number) => Array.from({ length: n }, (_, i) => ({ fact: `fact ${i}`, source: "s" }));
    expect(() => mergeEvidence(fixed(13), [], "f")).toThrow("merge question has 13 facts; the inbox allows 12");
    expect(mergeEvidence(fixed(12), [], "f")).toHaveLength(12);
    expect(() => mergeEvidence(fixed(12), [line(1)], "f")).toThrow("no room in the merge question for the dependency facts");
    expect(mergeEvidence(fixed(4), lines(2), "f")).toEqual([...fixed(4), ...lines(2).map((l) => ({ fact: `Dependency: ${l}`, source: "f" }))]);
  });
});
