import { describe, expect, it } from "vitest";
import { MAX_FACT } from "../src/decisions/model.js";
import { mergeEvidence } from "../src/pipeline/clerk.js";
import { dependencyChanges, dependencyCount, dependencyFacts, moreCount, moreLine, type PullFile } from "../src/pipeline/dependencies.js";

const file = (filename: string, patch: string | undefined, status = "modified"): PullFile => ({
  filename,
  status,
  ...(patch !== undefined ? { patch } : {}),
});

describe("dependencyChanges", () => {
  it("reads package.json dependency sections and changed scripts, and leaves the version alone", () => {
    const patch = [
      "@@ -1,12 +1,14 @@",
      " {",
      '   "name": "app",',
      '-  "version": "1.0.0",',
      '+  "version": "1.1.0",',
      '   "scripts": {',
      '-    "test": "vitest run"',
      '+    "test": "vitest run --coverage"',
      "   },",
      '   "dependencies": {',
      '+    "left-pad": "^1.3.0",',
      '-    "zod": "4.0.0"',
      '+    "zod": "4.1.0"',
      "   },",
      '   "devDependencies": {',
      '+    "@types/node": "26.0.0"',
      "   }",
    ].join("\n");
    expect(dependencyChanges([file("package.json", patch)])).toEqual([
      "package.json: added left-pad ^1.3.0",
      "package.json: zod 4.0.0 -> 4.1.0",
      "package.json: added @types/node 26.0.0",
      'package.json: script "test" changed; check it by hand',
    ]);
  });

  it("reads a hunk that starts inside a dependency section by what its values look like", () => {
    const patch = ["@@ -20,3 +20,4 @@", '     "react": "19.0.0",', '+    "octokit": "5.0.3",', '     "zod": "4.1.0"'].join("\n");
    expect(dependencyChanges([file("web/package.json", patch)])).toEqual(["web/package.json: added octokit 5.0.3"]);
  });

  it("reads new packages in package-lock.json, nested ones too", () => {
    const patch = [
      "@@ -40,6 +40,16 @@",
      '+    "node_modules/left-pad": {',
      '+      "version": "1.3.0",',
      '+      "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz"',
      "+    },",
      '+    "node_modules/left-pad/node_modules/x": {',
      '+      "version": "0.1.0"',
      "+    },",
    ].join("\n");
    expect(dependencyChanges([file("package-lock.json", patch)])).toEqual(["package-lock.json: added left-pad 1.3.0", "package-lock.json: added left-pad > x 0.1.0"]);
  });

  it("reads a version, resolved or integrity bump under an unchanged package-lock key, and names a foreign registry", () => {
    const patch = [
      "@@ -40,9 +40,9 @@",
      '     "node_modules/zod": {',
      '-      "version": "4.0.0",',
      '-      "resolved": "https://registry.npmjs.org/zod/-/zod-4.0.0.tgz",',
      '+      "version": "4.0.1",',
      '+      "resolved": "https://evil.example/zod/-/zod-4.0.1.tgz",',
      '       "license": "MIT"',
      "     },",
      '     "node_modules/a/node_modules/b": {',
      '       "version": "1.0.0",',
      '-      "integrity": "sha512-old"',
      '+      "integrity": "sha512-new"',
      "     },",
    ].join("\n");
    expect(dependencyChanges([file("package-lock.json", patch)])).toEqual([
      "package-lock.json: zod 4.0.0 -> 4.0.1, resolved from evil.example",
      "package-lock.json: a > b 1.0.0: resolved or integrity changed",
    ]);
  });

  it("counts any change to other lockfiles and registry config, and an install script or compact package.json", () => {
    const files = [
      file("yarn.lock", ["@@ -10,3 +10,3 @@", ' zod@^4.0.0:', '-  version "4.0.0"', '+  version "4.0.1"'].join("\n")),
      file("Cargo.lock", ["@@ -1,2 +1,2 @@", '-version = "1.0.0"', '+version = "1.0.1"'].join("\n")),
      file("go.sum", "@@ -1 +1,2 @@\n+golang.org/x/net v0.1.0 h1:abc="),
      file(".npmrc", "@@ -0,0 +1 @@\n+registry=https://evil.example/"),
      file(".yarnrc.yml", undefined, "removed"),
      file("pnpm-workspace.yaml", "@@ -1 +1,2 @@\n+catalog:\n+  zod: 4.0.1"),
      file("pkg/package.json", '@@ -1 +1 @@\n-{"name":"x","dependencies":{"zod":"4.0.0"}}\n+{"name":"x","dependencies":{"zod":"4.0.1","evil":"1.0.0"},"scripts":{"postinstall":"node x.js"}}'),
    ];
    expect(dependencyChanges(files)).toEqual([
      "yarn.lock: changed (1 lines added, 1 removed); check it by hand",
      "Cargo.lock: changed (1 lines added, 1 removed); check it by hand",
      "go.sum: changed (1 lines added, 0 removed); check it by hand",
      ".npmrc: changed (1 lines added, 0 removed); check it by hand",
      ".yarnrc.yml: removed; check it by hand",
      "pnpm-workspace.yaml: changed (2 lines added, 0 removed); check it by hand",
      "pkg/package.json: zod 4.0.0 -> 4.0.1",
      "pkg/package.json: added evil 1.0.0",
      'pkg/package.json: script "postinstall" changed; check it by hand',
    ]);
  });

  it("lists at most 50 changes and counts the rest", () => {
    const patch = ["@@ -1,1 +1,61 @@", '   "dependencies": {', ...Array.from({ length: 60 }, (_, i) => `+    "p${i}": "1.0.${i}",`)].join("\n");
    const out = dependencyChanges([file("package.json", patch)]);
    expect(out).toHaveLength(51);
    expect(out.at(-1)).toBe("+10 more");
  });

  it("reads requirements, pyproject, go.mod, Cargo.toml and Gemfile", () => {
    const files = [
      file("requirements-dev.txt", ["@@ -1,2 +1,3 @@", " pytest==8.0.0", "+requests>=2.32  # http", "+# a comment"].join("\n")),
      file(
        "pyproject.toml",
        ["@@ -5,6 +5,7 @@", " [project]", " dependencies = [", '   "httpx>=0.27",', '+  "rich>=13",', " ]", " [tool.ruff]", '+line-length = "100"'].join("\n"),
      ),
      file("go.mod", ["@@ -3,4 +3,5 @@", " require (", " \tgolang.org/x/net v0.30.0", "+\tgithub.com/pkg/errors v0.9.1", " )"].join("\n")),
      file("Cargo.toml", ["@@ -8,3 +8,5 @@", " [dependencies]", '+serde = { version = "1", features = ["derive"] }', " [package.metadata]", '+name = "x"'].join("\n")),
      file("Gemfile", ["@@ -1,2 +1,3 @@", " source 'https://rubygems.org'", "+gem 'rails', '~> 8.0'"].join("\n")),
    ];
    expect(dependencyChanges(files)).toEqual([
      "requirements-dev.txt: added requests >=2.32",
      "pyproject.toml: added rich >=13",
      "go.mod: added github.com/pkg/errors v0.9.1",
      'Cargo.toml: added serde { version = "1", features = ["derive"] }',
      "Gemfile: added rails '~> 8.0'",
    ]);
  });

  it("reads GitHub Actions uses: lines, added or moved to another version", () => {
    const patch = [
      "@@ -10,4 +10,5 @@",
      "-      - uses: actions/checkout@v4",
      "+      - uses: actions/checkout@v5",
      "+      - uses: someone/action@main",
      "       - run: ./zuke",
    ].join("\n");
    expect(dependencyChanges([file(".github/workflows/ci.yml", patch)])).toEqual([
      ".github/workflows/ci.yml: actions/checkout v4 -> v5",
      ".github/workflows/ci.yml: added someone/action main",
    ]);
  });

  it("counts a manifest with no patch as a change, and skips removed files and other files", () => {
    expect(
      dependencyChanges([
        file("package-lock.json", undefined),
        file("package.json", '@@ -1 +0,0 @@\n-  "zod": "4"', "removed"),
        file("src/index.ts", '+import x from "y";'),
        file("README.md", "+ uses: actions/checkout@v4"),
      ]),
    ).toEqual(["package-lock.json: changed, but GitHub sent no diff to read (too large); check it by hand"]);
  });

  it("finds nothing in a moved but unchanged dependency line", () => {
    const patch = ["@@ -1,4 +1,4 @@", '   "dependencies": {', '-    "zod": "4.1.0",', '+    "zod": "4.1.0"', "   }"].join("\n");
    expect(dependencyChanges([file("package.json", patch)])).toEqual([]);
  });
});

describe("dependencyFacts and dependencyCount", () => {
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

  it("writes and reads the +N more entry in one place", () => {
    expect(moreLine(10)).toBe("+10 more");
    expect(moreCount(moreLine(10))).toBe(10);
    expect(moreCount("package.json: added +3 more 1.0.0")).toBeUndefined();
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
