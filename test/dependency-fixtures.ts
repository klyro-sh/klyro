/** Shared fixtures for the dependency line and merge question tests. */

/** The n-th made-up dependency line, as `dependencyChanges` writes it for package.json. */
export const depLine = (n: number): string => `package.json: added dep-${String(n).padStart(2, "0")} 1.0.0`;

/** The first `count` made-up dependency lines. */
export const depLines = (count: number): string[] => Array.from({ length: count }, (_, i) => depLine(i + 1));

/** A package.json patch that adds `count` dependencies, dep-01 onwards. */
export const packageJsonPatch = (count: number): string =>
  ["@@ -1,2 +1,99 @@", '   "dependencies": {', ...Array.from({ length: count }, (_, i) => `+    "dep-${String(i + 1).padStart(2, "0")}": "1.0.0",`)].join("\n");

/** Whether a merge question fact is a dependency fact. */
export const isDependencyFact = (fact: string): boolean => fact.startsWith("Dependency: ") || fact.startsWith("Dependencies: ");

/** The dependency lines a merge question's facts show, and the `+M more` of its last fact. */
export function shownDependencies(facts: readonly string[]): { lines: string[]; more: number } {
  const lines = facts
    .filter(isDependencyFact)
    .flatMap((f) => (f.startsWith("Dependency: ") ? [f.slice("Dependency: ".length)] : f.replace(/^Dependencies: /, "").split("; ").filter((p) => !/^\+\d+ more$/.test(p))));
  const more = /; \+(\d+) more$|^Dependencies: \+(\d+) more$/.exec(facts.at(-1) ?? "");
  return { lines, more: Number(more?.[1] ?? more?.[2] ?? 0) };
}
