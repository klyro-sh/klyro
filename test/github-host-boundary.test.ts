/**
 * The github.com boundary (klyro-sh/klyro#319): outside src/github, no source
 * file in src/ or web/src names a github.com address. GitHub's hosts, origin
 * forms and links live in its `RepoAccess` (src/github/repo-access.ts). A line
 * outside src/github may name github.com only through one of the texts below
 * for its file: an install hint, the guard's session rules and design-page
 * sample data, not Klyro reaching GitHub. Comment lines are skipped.
 */
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const DIRS = ["src", join("web", "src")];

/** Per file (relative to the repo root), the texts that may name github.com. */
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  "src/setup/wizard.ts": ["https://github.com/gitleaks/gitleaks"],
  "src/plugin/hooks.ts": [String.raw`(?!github\\.com[\\/:])`, String.raw`api\\.github\\.com.*\\/statuses\\/`, "gh talks only to github.com in a Klyro session."],
  "web/src/views/design-components.tsx": ['const HOSTS = ["github.com", "*.npmjs.org"];'],
};

/** github.com, also written with escaped dots in a string or a regex. */
const GITHUB_HOST = /github\\*\.com/i;

const isComment = (line: string) => {
  const trimmed = line.trim();
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
};

/** What the boundary refuses in `source`, a file at `file` relative to the repo root, and the allowed texts no line used. */
function check(file: string, source: string): { offences: string[]; unused: string[] } {
  const allowed = ALLOWED[file] ?? [];
  const used = new Set<string>();
  const offences: string[] = [];
  source.split("\n").forEach((line, i) => {
    if (isComment(line)) return;
    let rest = line;
    for (const text of allowed) {
      if (!rest.includes(text)) continue;
      used.add(text);
      rest = rest.split(text).join("");
    }
    if (GITHUB_HOST.test(rest)) offences.push(`${file}:${i + 1} names github.com`);
  });
  return { offences, unused: allowed.filter((text) => !used.has(text)) };
}

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(path)));
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(path);
  }
  return out;
}

describe("the github.com boundary", () => {
  it("flags github.com in code, escaped or in any case, and skips comments and other GitHub hosts", () => {
    expect(check("src/web/views.ts", 'const u = "https://github.com/o/r";').offences).toEqual(["src/web/views.ts:1 names github.com"]);
    expect(check("src/web/views.ts", String.raw`const re = /^git@github\.com:/;`).offences).toEqual(["src/web/views.ts:1 names github.com"]);
    expect(check("src/web/views.ts", String.raw`const re = new RegExp("github\\.com");`).offences).toEqual(["src/web/views.ts:1 names github.com"]);
    expect(check("src/web/views.ts", 'const host = "API.GitHub.com";').offences).toEqual(["src/web/views.ts:1 names github.com"]);
    expect(check("src/web/views.ts", "// from github.com").offences).toEqual([]);
    expect(check("src/web/views.ts", " * github.com").offences).toEqual([]);
    expect(check("src/web/views.ts", 'const host = "*.githubusercontent.com";').offences).toEqual([]);
  });

  it("lets an allowed text excuse only its own file and only its own part of a line", () => {
    expect(check("src/foo.ts", 'hint: "https://github.com/gitleaks/gitleaks"').offences).toEqual(["src/foo.ts:1 names github.com"]);
    expect(check("src/setup/wizard.ts", 'hint: "https://github.com/gitleaks/gitleaks"').offences).toEqual([]);
    expect(check("src/setup/wizard.ts", 'hint: "https://github.com/gitleaks/gitleaks https://github.com/x"').offences).toEqual(["src/setup/wizard.ts:1 names github.com"]);
    expect(check("src/setup/wizard.ts", "nothing here").unused).toEqual(["https://github.com/gitleaks/gitleaks"]);
  });

  it("finds no github.com outside src/github, and every allowed text still matches a line", async () => {
    const offences: string[] = [];
    const unused: string[] = [];
    const seen = new Set<string>();
    for (const dir of DIRS) {
      for (const path of await sourceFiles(join(ROOT, dir))) {
        const file = relative(ROOT, path).split("\\").join("/");
        if (file.startsWith("src/github/")) continue;
        seen.add(file);
        const result = check(file, await readFile(path, "utf8"));
        offences.push(...result.offences);
        unused.push(...result.unused.map((text) => `${file}: ${text}`));
      }
    }
    expect(seen.has("src/updates.ts")).toBe(true);
    expect(seen.has("web/src/views/Updates.tsx")).toBe(true);
    expect(offences).toEqual([]);
    expect(unused).toEqual([]);
    expect(Object.keys(ALLOWED).filter((file) => !seen.has(file))).toEqual([]);
  });
});
