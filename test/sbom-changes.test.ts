import { describe, expect, it } from "vitest";
import { checkMarkers, defuseMarkers, upsertQualitySection } from "../src/quality/report.js";
import type { SbomLockfile, SbomPackage, SbomRecord } from "../src/quality/sbom.js";
import { compareSboms, renderSbomChanges } from "../src/quality/sbom-changes.js";

const LOCK = "package-lock.json";
const MIT = "MIT";
const GPL = "GPL-3.0-only";

const pkg = (name: string, version = "1.0.0", licence?: string, type = "npm"): SbomPackage => ({ name, version, purl: `pkg:${type}/${name}@${version}`, ...(licence !== undefined ? { licence } : {}) });
const read = (file: string, packages: SbomPackage[], incomplete?: string[]): SbomLockfile => ({ file, packages, cyclonedx: {}, spdx: {}, ...(incomplete !== undefined ? { incomplete } : {}) });
const record = (lockfiles: SbomLockfile[], over: Partial<SbomRecord> = {}): SbomRecord => ({ version: 1, repo: "o/r", commit: "a".repeat(40), at: "2026-12-30T08:00:00.000Z", tool: "1.51.0", lockfiles, leftOut: [], ...over });

const list = (before: SbomRecord, after: SbomRecord, differing: string[]) => renderSbomChanges(compareSboms(before, after, differing));
/** The list for one changed package-lock.json. */
const oneFile = (before: SbomPackage[], after: SbomPackage[]) => list(record([read(LOCK, before)]), record([read(LOCK, after)]), [LOCK]);
const NONE = "Packages: no package changes.";
const NONE_FOUND = "Packages: no change found in what was compared.";
const many = (count: number, name = (i: number) => `p${String(i).padStart(3, "0")}`) => Array.from({ length: count }, (_, i) => pkg(name(i)));

describe("what differs between two SBOMs", () => {
  it("lists the packages added, removed and changed, each in alphabetical order, and none that is equal", () => {
    const text = oneFile([pkg("same"), pkg("gone"), pkg("lodash", "4.17.20", MIT)], [pkg("same"), pkg("zeta"), pkg("alpha", "2.0.0", MIT), pkg("lodash", "4.17.21", MIT)]);
    expect(text).toBe(
      ["Packages:", "", "- `package-lock.json`", "  - Added (2): `alpha 2.0.0 (MIT)`, `zeta 1.0.0`", "  - Removed (1): `gone 1.0.0`", "  - Changed (1): `lodash 4.17.20 → 4.17.21 (MIT)`"].join("\n"),
    );
  });

  it("shows every version of a side, in numeric order", () => {
    expect(oneFile([pkg("a", "2.0.0"), pkg("a", "1.0.0")], [pkg("a", "2.0.0")])).toContain("Changed (1): `a 1.0.0, 2.0.0 → 2.0.0`");
    expect(oneFile([], [pkg("a", "10.0.0"), pkg("a", "2.0.0")])).toContain("Added (1): `a 2.0.0, 10.0.0`");
  });

  it("takes an npm and a PyPI package of one name as two", () => {
    expect(oneFile([pkg("six")], [pkg("six", "1.0.0", undefined, "pypi")])).toMatch(/Added \(1\): `six 1\.0\.0`\n {2}- Removed \(1\): `six 1\.0\.0`$/);
  });

  it("shows the known licences, and a change of them", () => {
    const text = oneFile([pkg("gone", "1.0.0", MIT), pkg("moved", "1.0.0", MIT), pkg("lost", "1.0.0", MIT), pkg("found")], [pkg("both", "1.0.0", MIT), pkg("both", "2.0.0", GPL), pkg("moved", "2.0.0", GPL), pkg("lost", "2.0.0"), pkg("found", "2.0.0", MIT)]);
    for (const part of ["`both 1.0.0, 2.0.0 (GPL-3.0-only, MIT)`", "`gone 1.0.0 (MIT)`", "`moved 1.0.0 → 2.0.0 (MIT → GPL-3.0-only)`", "`lost 1.0.0 → 2.0.0`", "`found 1.0.0 → 2.0.0 (MIT)`"]) expect(text).toContain(part);
  });

  it("does not list a package whose licence alone differs", () => {
    expect(oneFile([pkg("a", "1.0.0", MIT)], [pkg("a", "1.0.0", GPL)])).toBe(NONE);
  });

  it("lists all packages of a lockfile that is added or deleted", () => {
    const [none, some] = [record([]), record([read("web/yarn.lock", [pkg("a"), pkg("b")])])];
    expect(list(none, some, ["web/yarn.lock"])).toBe("Packages:\n\n- `web/yarn.lock`\n  - Added (2): `a 1.0.0`, `b 1.0.0`");
    expect(list(some, none, ["web/yarn.lock"])).toBe("Packages:\n\n- `web/yarn.lock`\n  - Removed (2): `a 1.0.0`, `b 1.0.0`");
  });

  it("leaves out an unchanged lockfile, whatever its entries hold", () => {
    const before = record([read(LOCK, [pkg("a")]), read("x/yarn.lock", [pkg("old")]), { file: "requirements.txt", problem: "not read" }]);
    const after = record([read(LOCK, [pkg("a")]), read("x/yarn.lock", [pkg("new")]), { file: "requirements.txt", problem: "not read" }]);
    expect(list(before, after, [LOCK, "src/a.ts"])).toBe(NONE);
  });
});

describe("what the list says it does not cover", () => {
  it("names a changed lockfile with a problem on either side", () => {
    const [good, bad] = [record([read(LOCK, [pkg("a")])]), record([{ file: LOCK, problem: "out of time" }])];
    for (const [before, after] of [[good, bad], [bad, good], [bad, record([])]] as const) {
      expect(list(before, after, [LOCK])).toBe(`${NONE_FOUND}\n\nNot compared: \`package-lock.json\` (\`out of time\`).`);
    }
  });

  it("names a changed lockfile that neither record holds", () => {
    expect(list(record([]), record([]), [LOCK])).toBe(`${NONE_FOUND}\n\nNot compared: \`package-lock.json\` (\`the SBOMs do not name it\`).`);
  });

  it("names the changed files that cve-lite does not read, and says when there are more", () => {
    const side = (over: Partial<SbomRecord>) => record([read(LOCK, [pkg("a")])], over);
    expect(list(side({}), side({ leftOut: ["go.mod", "other/go.mod"] }), [LOCK, "go.mod"])).toBe(`${NONE_FOUND}\n\nAlso changed, but cve-lite does not read them: \`go.mod\`.`);
    expect(list(side({ leftOutMore: 3 }), side({}), [LOCK])).toBe(`${NONE_FOUND}\n\nThere are more files that cve-lite does not read.`);
  });

  it("says that the list may be incomplete, for a compared lockfile only", () => {
    const before = record([read(LOCK, [pkg("a")], ["no manifest"]), read("x/yarn.lock", [pkg("a")], ["other"])]);
    const text = list(before, record([read(LOCK, [pkg("a")])]), [LOCK]);
    expect(text).toBe(`${NONE_FOUND}\n\nThe list may be incomplete, since cve-lite read only a part: \`package-lock.json\` (\`no manifest\`).`);
  });

  it("shows no path of this machine in a problem or a reason", () => {
    const before = record([read(LOCK, [pkg("a")], ["cannot read /Users/someone/.local/state/x"]), { file: "x/yarn.lock", problem: "no /home/someone/y" }]);
    const text = list(before, record([read(LOCK, [pkg("a")])]), [LOCK, "x/yarn.lock"]);
    expect(text).toContain("(`cannot read <path>`)");
    expect(text).toContain("(`no <path>`)");
    expect(text).not.toContain("someone");
  });

  it("compares no lockfile whose path is withheld, and never names one", () => {
    const side = (name: string) => record([read("(file name)", [pkg(name)]), read("(file name)", [pkg("x")]), read(LOCK, [pkg("a")])]);
    const text = list(side("old"), side("new"), [LOCK, "secret-value/yarn.lock"]);
    expect(text).toBe(`${NONE_FOUND}\n\nA lockfile whose path is withheld is not compared.`);
  });
});

describe("the limits of the list", () => {
  it("shows 30 packages of a line and 10 lockfiles, and counts the rest", () => {
    expect(oneFile([], many(30))).not.toContain("more");
    expect(oneFile([], many(31))).toMatch(/Added \(31\): .*`p029 1\.0\.0` and 1 more$/);
    const files = Array.from({ length: 12 }, (_, i) => `d${String(i).padStart(2, "0")}/yarn.lock`);
    const text = list(record([]), record(files.map((file) => read(file, [pkg("a")]))), files);
    expect(text).toContain("`d09/yarn.lock`");
    expect(text).not.toContain("d10/");
    expect(text).toMatch(/\n- and 2 more lockfiles$/);
    expect(list(record([]), record(files.slice(1).map((file) => read(file, [pkg("a")]))), files.slice(1))).toMatch(/\n- and 1 more lockfile$/);
  });

  it("cuts a list over 8,000 characters between two packages and says so, notes included", () => {
    const files = Array.from({ length: 12 }, (_, i) => `d${String(i).padStart(2, "0")}/yarn.lock`);
    const long = many(30, (i) => `${String(i).padStart(3, "0")}${"n".repeat(90)}`);
    const problems = Array.from({ length: 12 }, (_, i) => ({ file: `e${i}/${"f".repeat(400)}/yarn.lock`, problem: "p".repeat(400) }));
    for (const failed of [[], problems]) {
      const text = list(record([]), record([...files.map((file) => read(file, long)), ...failed]), [...files, ...failed.map(({ file }) => file)]);
      expect(text.length).toBeLessThanOrEqual(8_000);
      const lines = text.split("\n");
      const cut = lines.indexOf("- The list is cut here, since it is too long.");
      expect(cut).toBeGreaterThan(3);
      // Each span is a whole package.
      expect(lines[cut - 1]).toMatch(/^ {2}- Added \(30\): (`\d{3}n{90} 1\.0\.0`(, |$))+$/);
      if (failed.length > 0) expect(text).toMatch(/\n\nNot compared: .* and \d+ more\.$/);
      else expect(text.length).toBeGreaterThan(7_500);
    }
  });

  it("shows no part of a package that is over the limit alone", () => {
    const versions = Array.from({ length: 2_000 }, (_, i) => pkg("a", `${i}.0.0`));
    expect(oneFile([], versions)).toBe("Packages:\n\n- `package-lock.json`\n- The list is cut here, since it is too long.");
  });
});

describe("texts that try to leave the list", () => {
  const MARKER = "<!-- /klyro:quality -->";
  const ODD: [string, string][] = [
    ["a marker", MARKER],
    ["a marker with backticks in it", "<`!-- /klyro:quality --`>"],
    ["a backtick", "a`b"],
    ["only backticks", "``"],
    ["a line end", "a\n\n## Rollback"],
    ["control and bidi characters", "a\u001b[31m\u202eb"],
    ["a mention", "@someone"],
    ["5,000 characters", "x".repeat(5_000)],
    ["nested markers", "<!--".repeat(1).padStart(3_000, "<!-")],
    ["half a surrogate pair", `${"x".repeat(98)}\u{1f600}\ud83d`],
    ["HTML and a link", "`<img src=x>[a](https://example.com)"],
  ];

  it.each(ODD)("keeps %s in one code span on one line, as every text of a record", (_what, odd) => {
    const file = `${odd}/yarn.lock`;
    const text = list(
      record([{ file: LOCK, problem: odd }, read("bun.lock", [pkg("a")], [odd])]),
      record([read(file, [pkg(odd), pkg("v", odd), pkg("l", "1.0.0", odd)]), read("bun.lock", [pkg("a")])], { leftOut: [`${odd}/go.mod`] }),
      [LOCK, "bun.lock", file, `${odd}/go.mod`],
    );
    // Whatever defuses the block later finds nothing left to change.
    expect(defuseMarkers(text)).toBe(text);
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u202e`]{2}|\u001b|\u202e|\p{Surrogate}/u);
    const outside = text.replace(/`[^`\n]+`/g, "_");
    expect(outside).toBe(
      ["Packages:", "", "- _", "  - Added (3): _, _, _", "", "Not compared: _ (_). Also changed, but cve-lite does not read them: _. The list may be incomplete, since cve-lite read only a part: _ (_)."].join("\n"),
    );
    expect(text).not.toContain("@someone");
    const body = upsertQualitySection("Closes o/r#2", "security", text);
    expect(() => checkMarkers(body)).not.toThrow();
    expect(body.split(MARKER)).toHaveLength(2);
  });

  it("cuts each text at its own limit", () => {
    const long = "x".repeat(5_000);
    const spans = (text: string) => [...text.matchAll(/x+…/g)].map(([part]) => part.length);
    expect(spans(oneFile([], [pkg(long, long, long)]))).toEqual([100, 60, 60]);
    const text = list(record([]), record([{ file: `${long}/yarn.lock`, problem: long }]), [`${long}/yarn.lock`]);
    expect(spans(text)).toEqual([300, 200]);
  });
});
