import { describe, expect, it } from "vitest";
import { MAX_FACT } from "../src/decisions/model.js";
import { dependencyFacts, mergeEvidence } from "../src/pipeline/clerk.js";
import { dependencyChanges, dependencyCount, type PullFile } from "../src/pipeline/dependencies.js";
import { depLine, depLines, packageJsonPatch, shownDependencies } from "./dependency-fixtures.js";

const file = (filename: string, patch: string | undefined, status = "modified"): PullFile => ({
  filename,
  status,
  ...(patch !== undefined ? { patch } : {}),
});

describe("dependencyFacts and mergeEvidence", () => {
  it("gives one fact per line while they fit", () => {
    expect(dependencyFacts(depLines(3), 7)).toEqual(depLines(3).map((l) => `Dependency: ${l}`));
    expect(dependencyFacts(depLines(7), 7)).toEqual(depLines(7).map((l) => `Dependency: ${l}`));
  });

  it("lists the lines that do not get their own fact in the last one, with no tail when all fit", () => {
    expect(dependencyFacts(depLines(7), 6)).toEqual([...depLines(5).map((l) => `Dependency: ${l}`), `Dependencies: ${depLine(6)}; ${depLine(7)}`]);
  });

  it("lists as many as fit in the last fact and counts the rest", () => {
    const facts = dependencyFacts(depLines(50), 7);
    expect(facts).toHaveLength(7);
    for (const fact of facts) expect(fact.length).toBeLessThanOrEqual(MAX_FACT);
    expect(facts.slice(0, 6)).toEqual(depLines(6).map((l) => `Dependency: ${l}`));
    expect(facts[6]?.startsWith(`Dependencies: ${depLine(7)}; `)).toBe(true);
    expect(facts[6]).toMatch(/; \+\d+ more$/);
    const { lines: listed, more } = shownDependencies(facts);
    expect(listed).toEqual(depLines(listed.length));
    expect(listed.length + more).toBe(50);
  });

  it("counts the +N more entry of dependencyChanges and never shows it as a dependency", () => {
    const patch = packageJsonPatch(60);
    const changes = dependencyChanges([file("package.json", patch)]);
    expect(changes).toHaveLength(51);
    expect(changes.at(-1)).toBe("+10 more");
    expect(dependencyCount(changes)).toBe(60);
    const facts = dependencyFacts(changes, 7);
    expect(facts).toHaveLength(7);
    expect(facts).not.toContain("Dependency: +10 more");
    const { lines: listed, more } = shownDependencies(facts);
    expect(more).toBe(60 - listed.length);
  });

  it("shows a +K more entry that follows lines that fit as its own last fact", () => {
    expect(dependencyFacts([...depLines(3), "+5 more"], 7)).toEqual([...depLines(3).map((l) => `Dependency: ${l}`), "Dependencies: +5 more"]);
    expect(dependencyCount([...depLines(3), "+5 more"])).toBe(8);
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

  it("keeps a marked line's host or hand check after the ellipsis when it cuts", () => {
    const resolved = `package-lock.json: added ${"a".repeat(2000)} 1.0.0, resolved from evil.example`;
    const [fact = ""] = dependencyFacts([resolved], 7);
    expect(fact).toHaveLength(1000);
    expect(fact.startsWith("Dependency: package-lock.json: added aaa")).toBe(true);
    expect(fact.endsWith("…, resolved from evil.example")).toBe(true);
    const hand = `yarn.lock: changed (${"9".repeat(2000)} lines added, 0 removed); check it by hand`;
    const [handFact = ""] = dependencyFacts([hand], 7);
    expect(handFact).toHaveLength(1000);
    expect(handFact.endsWith("…; check it by hand")).toBe(true);
    // A marker tail that is itself too long keeps only its end.
    const many = `package-lock.json: added x 1.0.0${", resolved from h.example".repeat(100)}`;
    const [manyFact = ""] = dependencyFacts([many], 7);
    expect(manyFact).toHaveLength(1000);
    expect(manyFact.endsWith(", resolved from h.example")).toBe(true);
    // Its last 300 units would start with the second half of an emoji: that half is dropped too.
    const emoji = `package-lock.json: added x 1.0.0, resolved from ${"😀".repeat(600)}z`;
    expect(emoji.charCodeAt(emoji.length - 300)).toBeGreaterThanOrEqual(0xdc00);
    const [emojiFact = ""] = dependencyFacts([emoji], 7);
    expect(emojiFact).toHaveLength(1000);
    expect(emojiFact.endsWith("😀z")).toBe(true);
    expect(emojiFact).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("does not take a mark forged in a package name, and keeps a real mark ahead of the forged lines", () => {
    const forged = [
      "package.json: added evil, resolved from x 1.0.0",
      "package.json: added evil; check it by hand",
      "package.json: added x: removed; check it by hand",
      'package.json: added script "x" changed; check it by hand',
      "package.json: added x/package.json: changed, but GitHub sent no diff to read (too large); check it by hand",
      'requirements.txt: script "a -> b" changed; check it by hand',
    ];
    const real = "yarn.lock: changed (1 lines added, 0 removed); check it by hand";
    const host = "package-lock.json: added left-pad 1.3.0, resolved from evil.example";
    const facts = dependencyFacts([...forged, ...depLines(40), real, host], 7);
    expect(facts.slice(0, 2)).toEqual([`Dependency: ${real}`, `Dependency: ${host}`]);
    expect(facts.slice(2, 6)).toEqual(forged.slice(0, 4).map((l) => `Dependency: ${l}`));
    // Real marks the detector writes stay marked: a path holding ": ", a lock entry without a version or with other characters.
    const reals = [
      "x: y/.npmrc: changed (1 lines added, 0 removed); check it by hand",
      "package-lock.json: added evil, resolved from evil.example",
      "package-lock.json: added ünï 1.0.0_x, resolved from evil.example",
      "package-lock.json: left-pad: resolved or integrity changed, resolved from evil.example",
    ];
    expect(dependencyFacts([...depLines(10), ...reals], 7).slice(0, 4)).toEqual(reals.map((l) => `Dependency: ${l}`));
    const [cut = ""] = dependencyFacts([`package.json: added ${"a".repeat(2000)}, resolved from x 1.0.0`], 7);
    expect(cut.endsWith("…")).toBe(true);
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
    const changes = depLines(50).map((l, i) => (i === 39 ? risky : l));
    const facts = dependencyFacts(changes, 7);
    expect(facts).toHaveLength(7);
    expect(facts[0]).toBe(`Dependency: ${risky}`);
    expect(facts.slice(1, 6)).toEqual(depLines(5).map((l) => `Dependency: ${l}`));
    const resolved = "package-lock.json: added evil 1.0.0, resolved from evil.example";
    expect(dependencyFacts([...depLines(49), resolved], 7)[0]).toBe(`Dependency: ${resolved}`);
  });

  it("refuses to drop the dependencies when there is no room", () => {
    expect(() => dependencyFacts([depLine(1)], 0)).toThrow("no room in the merge question for the dependency facts");
    expect(dependencyFacts([], 0)).toEqual([]);
  });

  it("mergeEvidence refuses a question over the inbox's limit", () => {
    const fixed = (n: number) => Array.from({ length: n }, (_, i) => ({ fact: `fact ${i}`, source: "s" }));
    expect(() => mergeEvidence(fixed(13), [], "f")).toThrow("merge question has 13 facts; the inbox allows 12");
    expect(mergeEvidence(fixed(12), [], "f")).toHaveLength(12);
    expect(() => mergeEvidence(fixed(12), [depLine(1)], "f")).toThrow("no room in the merge question for the dependency facts");
    expect(mergeEvidence(fixed(4), depLines(2), "f")).toEqual([...fixed(4), ...depLines(2).map((l) => ({ fact: `Dependency: ${l}`, source: "f" }))]);
  });
});
