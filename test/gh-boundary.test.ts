/**
 * The `gh` boundary (klyro-sh/klyro#279): outside src/github, no source file
 * starts `gh` or names gh's git credential helper. A `gh auth `, `gh repo ` or
 * `gh api ` text outside src/github is allowed only on a line holding one of
 * the texts below for its file: help text, fixes and the sandbox's session
 * rules, not Klyro starting `gh`. Comment lines are skipped.
 */
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");

/** Per file (relative to src), the texts that excuse a `gh auth `, `gh repo ` or `gh api ` line. */
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  "doctor.ts": ['command: "gh auth login"', 'command: "env -u GITHUB_TOKEN -u GH_TOKEN gh auth login"'],
  "commands/extras.ts": ["gh repo fork"],
  "pipeline/watchdog.ts": ["gh auth login"],
  "setup/wizard.ts": ["Run `gh auth login` now?"],
  "sessions/sandbox.ts": ['"gh repo view *"', '"gh api graphql *"', '"gh api repos/*"', '"gh api --paginate repos/*"', '"gh api /repos/*"', '"gh auth *"', '"gh api *--hostname*"'],
};

const EXACT_GH = /(["'`])gh\1/;
const CREDENTIAL_HELPER = "gh auth git-credential";
const GH_COMMAND = /gh (?:auth|repo|api) /;

const isComment = (line: string) => {
  const trimmed = line.trim();
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
};

/** What the boundary refuses in `source`, a file at `file` relative to src, and the allowed texts no line used. */
function check(file: string, source: string): { offences: string[]; unused: string[] } {
  const allowed = ALLOWED[file] ?? [];
  const used = new Set<string>();
  const offences: string[] = [];
  source.split("\n").forEach((line, i) => {
    if (isComment(line)) return;
    const where = `${file}:${i + 1}`;
    for (const text of allowed) if (line.includes(text)) used.add(text);
    if (EXACT_GH.test(line)) offences.push(`${where} names the gh program`);
    if (line.includes(CREDENTIAL_HELPER)) offences.push(`${where} names gh's git credential helper`);
    if (GH_COMMAND.test(line) && !allowed.some((text) => line.includes(text))) offences.push(`${where} runs a gh command`);
  });
  return { offences, unused: allowed.filter((text) => !used.has(text)) };
}

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(path)));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

describe("the gh boundary", () => {
  it("flags a gh program name, the credential helper and a gh command, and skips comments and other text", () => {
    expect(check("foo.ts", 'const GH = "gh"; run(GH, ["api"])').offences).toEqual(["foo.ts:1 names the gh program"]);
    expect(check("foo.ts", "run(`gh`, [])").offences).toEqual(["foo.ts:1 names the gh program"]);
    expect(check("foo.ts", '["-c", "credential.helper=!gh auth git-credential"]').offences).toEqual(["foo.ts:1 names gh's git credential helper", "foo.ts:1 runs a gh command"]);
    expect(check("foo.ts", '  "gh api repos/*",').offences).toEqual(["foo.ts:1 runs a gh command"]);
    expect(check("foo.ts", "// run gh repo clone").offences).toEqual([]);
    expect(check("foo.ts", 'problems.push("gh is not signed in")').offences).toEqual([]);
  });

  it("lets an allowed text excuse only the gh command rule", () => {
    expect(check("sessions/sandbox.ts", '  "gh api repos/*",').offences).toEqual([]);
    expect(check("doctor.ts", 'command: "gh auth login", program: "gh"').offences).toEqual(["doctor.ts:1 names the gh program"]);
    expect(check("pipeline/watchdog.ts", "gh auth login; gh auth git-credential").offences).toEqual(["pipeline/watchdog.ts:1 names gh's git credential helper"]);
    expect(check("commands/extras.ts", "nothing here").unused).toEqual(["gh repo fork"]);
  });

  it("finds no gh start outside src/github, and every allowed text still matches a line", async () => {
    const offences: string[] = [];
    const unused: string[] = [];
    const seen = new Set<string>();
    for (const path of await sourceFiles(SRC)) {
      const file = relative(SRC, path).split("\\").join("/");
      if (file.startsWith("github/")) continue;
      seen.add(file);
      const result = check(file, await readFile(path, "utf8"));
      offences.push(...result.offences);
      unused.push(...result.unused.map((text) => `${file}: ${text}`));
    }
    expect(offences).toEqual([]);
    expect(unused).toEqual([]);
    expect(Object.keys(ALLOWED).filter((file) => !seen.has(file))).toEqual([]);
  });
});
