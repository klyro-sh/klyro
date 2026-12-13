import { access, mkdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type Runner, type RunResult, runProcess } from "../src/exec.js";
import {
  type FindingsFile,
  historyProblems,
  inline,
  isTestPath,
  parseFindings,
  renderBlock,
  scanCoverage,
  settle,
  upsertQualitySection,
} from "../src/quality/report.js";
import {
  changedLines,
  diffPath,
  loadScan,
  parseGitleaks,
  parseOsv,
  parseSemgrep,
  repoOfRemote,
  runScan,
  saveScan,
  type ScanRecord,
  severityOfScore,
  suppressions,
} from "../src/quality/scan.js";
import { noRepoEnv, openWorktree, type OpenWorktree, safeGitEnv } from "../src/sessions/safe-git.js";
import { parseScenarioFile, renderScenarioBlock, scenarioDigest, settleScenario } from "../src/quality/scenario.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const HEAD = "a".repeat(40);
const MB = "c".repeat(40);
const FIX = "d".repeat(40);

const GITLEAKS_JSON = JSON.stringify([
  {
    RuleID: "github-pat",
    Description: "GitHub Personal Access Token",
    File: "src/config.ts",
    StartLine: 12,
    Commit: "1234567890abcdef1234567890abcdef12345678",
    Secret: "ghp_realsecretvalue",
    Match: "token = ghp_realsecretvalue",
  },
]);

const OSV_JSON = JSON.stringify({
  results: [
    {
      source: { path: "/w/package-lock.json", type: "lockfile" },
      packages: [
        {
          package: { name: "lodash", version: "4.17.15", ecosystem: "npm" },
          vulnerabilities: [
            { id: "GHSA-p6mc-m468-83gw", summary: "Prototype pollution in lodash", database_specific: { severity: "HIGH" } },
            { id: "CVE-2020-8203" },
          ],
          groups: [{ ids: ["GHSA-p6mc-m468-83gw", "CVE-2020-8203"], max_severity: "7.4" }],
        },
        {
          package: { name: "minimist", version: "1.2.0", ecosystem: "npm" },
          vulnerabilities: [{ id: "GHSA-xvch-5gv4-984h", database_specific: { severity: "CRITICAL" } }],
          groups: [],
        },
      ],
    },
  ],
});

const SEMGREP_JSON = JSON.stringify({
  results: [
    { check_id: "javascript.lang.security.detect-child-process", path: "src/a.ts", start: { line: 5, col: 1 }, extra: { message: "Shell command from input\nmore", severity: "ERROR" } },
    { check_id: "javascript.lang.best-practice.x", path: "src/a.ts", start: { line: 40, col: 1 }, extra: { message: "Old code", severity: "WARNING" } },
  ],
  errors: [],
});

const DIFF_U0 = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -3,0 +4,3 @@ function x() {",
  "+a",
  "+b",
  "+c",
  "@@ -50 +52,0 @@",
  "-gone",
  "diff --git a/old.ts b/old.ts",
  "--- a/old.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
].join("\n");

describe("scanner output", () => {
  it("reads gitleaks' report as critical findings and never keeps the secret", () => {
    const findings = parseGitleaks(GITLEAKS_JSON);
    expect(findings).toEqual([
      { tool: "gitleaks", rule: "github-pat", severity: "critical", file: "src/config.ts", line: 12, message: "GitHub Personal Access Token in commit 1234567890ab" },
    ]);
    expect(JSON.stringify(findings)).not.toContain("realsecretvalue");
  });

  it("reads osv-scanner's groups at their highest score, with the lockfile path relative to the worktree", () => {
    expect(parseOsv(OSV_JSON, "/w")).toEqual([
      {
        tool: "osv-scanner",
        rule: "GHSA-p6mc-m468-83gw",
        severity: "high",
        file: "package-lock.json",
        message: "lodash@4.17.15: GHSA-p6mc-m468-83gw, CVE-2020-8203 (Prototype pollution in lodash)",
      },
      { tool: "osv-scanner", rule: "GHSA-xvch-5gv4-984h", severity: "critical", file: "package-lock.json", message: "minimist@1.2.0: GHSA-xvch-5gv4-984h" },
    ]);
    expect([severityOfScore("9.8", undefined), severityOfScore("4.0", undefined), severityOfScore("", "LOW"), severityOfScore(undefined, undefined)]).toEqual([
      "critical",
      "medium",
      "low",
      "medium",
    ]);
  });

  it("reads semgrep's results with its severities mapped", () => {
    expect(parseSemgrep(SEMGREP_JSON).findings.map((f) => [f.rule, f.severity, f.line, f.message])).toEqual([
      ["javascript.lang.security.detect-child-process", "high", 5, "Shell command from input"],
      ["javascript.lang.best-practice.x", "medium", 40, "Old code"],
    ]);
    expect(() => parseSemgrep("not json")).toThrow();
    const errors = JSON.stringify({ results: [], errors: [{ level: "warn", path: "src/b.ts", message: "Syntax error" }, { level: "error", message: "rules failed" }] });
    expect(parseSemgrep(errors).failedOn).toEqual(["src/b.ts", "its rules"]);
  });

  it("needs a JSON document from every scanner: empty output is not a pass", () => {
    expect(() => parseGitleaks("")).toThrow();
    expect(() => parseOsv("", "/w")).toThrow();
    expect(parseGitleaks("[]")).toEqual([]);
  });

  it("finds the lines a diff adds, and the repo of a GitHub remote", () => {
    expect([...changedLines(DIFF_U0)]).toEqual([["src/a.ts", [[4, 6]]]]);
    // git ends a path holding a space with a tab, and C-quotes unusual ones.
    expect(diffPath("b/my file.ts\t")).toBe("my file.ts");
    expect(diffPath('"b/caf\\303\\251 \\"q\\".ts"')).toBe('café "q".ts');
    expect(diffPath("/dev/null")).toBeUndefined();
    // An added line that starts with "++" is content, not a header.
    expect([...changedLines("--- a/x.ts\n+++ b/x.ts\n@@ -1,0 +2,2 @@\n+++ not a header\n+y")]).toEqual([["x.ts", [[2, 3]]]]);
    expect(repoOfRemote("git@github.com:Octo/my.repo.git")).toBe("Octo/my.repo");
    expect(repoOfRemote("https://github.com/o/r")).toBe("o/r");
    expect(repoOfRemote("https://gitlab.com/o/r.git")).toBeUndefined();
  });
});

/** What a git call does, without the git folder, worktree and `-c` options `openWorktree` puts before it. */
function gitCommand(args: readonly string[]): string[] {
  let at = 0;
  for (;;) {
    if (args[at] === "-c") at += 2;
    else if (args[at]?.startsWith("--git-dir=") === true || args[at]?.startsWith("--work-tree=") === true) at += 1;
    else return args.slice(at);
  }
}

/** The opened worktree `/w`, whose git is the runner's. */
function fakeWorktree(run: Runner): OpenWorktree {
  return { top: "/w", git: (args) => run("git", args), historyEnv: async () => ({ env: {} }) };
}

/** Ticket o/r#2's worktree and its record in Klyro's clone, as git writes them. */
async function worktreeFiles(stateDir: string): Promise<string> {
  const worktree = join(stateDir, "worktrees", "o", "r", "2");
  const admin = join(stateDir, "repos", "o", "r", ".git", "worktrees", "2");
  await mkdir(admin, { recursive: true });
  await mkdir(worktree, { recursive: true });
  await writeFile(join(admin, "gitdir"), `${worktree}/.git\n`);
  await writeFile(join(admin, "commondir"), "../..\n");
  await writeFile(join(worktree, ".git"), `gitdir: ${admin}\n`);
  return worktree;
}

/** A worktree whose git answers as a branch with `files` changed since MB. */
function scanRunner(
  files: string[],
  tools: Partial<Record<string, (args: readonly string[]) => Partial<RunResult> | undefined>>,
  options: { dirty?: string; diff?: string } = {},
) {
  return fakeRunner((program, args) => {
    if (program === "git") {
      const rest = gitCommand(args).join(" ");
      if (rest.startsWith("config ")) return {};
      if (rest.startsWith("hash-object ")) return { stdout: "4b825dc\n" };
      if (rest === "remote get-url origin") return { stdout: "git@github.com:o/r.git\n" };
      if (rest === "fetch --quiet --no-tags --no-recurse-submodules https://github.com/o/r.git +refs/heads/*:refs/remotes/origin/*") return {};
      if (rest === "symbolic-ref --short refs/remotes/origin/HEAD") return { stdout: "origin/main\n" };
      if (rest === "rev-parse HEAD") return { stdout: `${HEAD}\n` };
      if (rest === "status --porcelain --untracked-files=no --ignore-submodules=dirty") return { stdout: options.dirty ?? "" };
      if (rest === `merge-base origin/main ${HEAD}`) return { stdout: `${MB}\n` };
      if (rest.startsWith("diff --name-only")) return { stdout: files.map((f) => `${f}\0`).join("") };
      if (rest.startsWith("diff --ignore-submodules=dirty --submodule=short --no-ext-diff --no-textconv --no-color --text --src-prefix=a/ --dst-prefix=b/ -U0")) return { stdout: options.diff ?? DIFF_U0 };
      return { code: 1, stderr: `unexpected git ${rest}` };
    }
    return tools[program]?.(args);
  });
}

describe("klyro check scan", () => {
  it("runs each installed scanner on the diff, records a missing one as not installed, and keeps only semgrep findings on changed lines", async () => {
    const { run, calls } = scanRunner(["src/a.ts"], {
      gitleaks: (args) => (args[0] === "version" ? { stdout: "8.24.0" } : { stdout: GITLEAKS_JSON }),
      semgrep: (args) => (args[0] === "--version" ? { stdout: "1.100.0" } : { stdout: SEMGREP_JSON }),
    });
    const record = await runScan({ run, worktree: fakeWorktree(run), semgrepConfig: "p/default", now: Date.UTC(2026, 11, 10) });
    expect(record).toMatchObject({ repo: "o/r", head: HEAD, base: "origin/main", mergeBase: MB });
    expect(record.tools.map((t) => [t.tool, t.status, t.findings.length])).toEqual([
      ["klyro", "ran", 0],
      ["gitleaks", "ran", 1],
      ["osv-scanner", "not-installed", 0],
      ["semgrep", "ran", 1],
    ]);
    expect(record.tools[2]?.detail).toBe("not installed; brew install osv-scanner");
    expect(record.tools[3]?.findings[0]?.line).toBe(5);
    const gitleaks = calls.find((c) => c.program === "gitleaks" && c.args[0] === "git");
    expect(gitleaks?.args).toContain(`--log-opts=${MB}..${HEAD}`);
    expect(gitleaks?.args).toContain("--redact");
    const semgrep = calls.find((c) => c.program === "semgrep" && c.args[0] === "scan");
    expect(semgrep?.args).toEqual(["scan", "--config", "p/default", "--json", "--quiet", "--metrics", "off", "--", "src/a.ts"]);
  });

  it("scans dependencies only when a lockfile changed, and records a scanner that fails as an error", async () => {
    const { run, calls } = scanRunner(["src/a.ts", "web/package-lock.json"], {
      gitleaks: (args) => (args[0] === "version" ? {} : { code: 2, stderr: "fatal: bad revision\nmore" }),
      "osv-scanner": (args) => (args[0] === "--version" ? {} : { code: 1, stdout: OSV_JSON }),
      semgrep: (args) => (args[0] === "--version" ? {} : { stdout: "{oops" }),
    });
    const record = await runScan({ run, worktree: fakeWorktree(run), semgrepConfig: "p/default", now: 0 });
    expect(record.tools.map((t) => [t.tool, t.status, t.detail])).toEqual([
      ["klyro", "ran", "0 findings"],
      ["gitleaks", "error", "exit 2: fatal: bad revision"],
      ["osv-scanner", "ran", "2 findings"],
      ["semgrep", "error", expect.stringContaining("its output did not parse")],
    ]);
    expect(calls.find((c) => c.program === "osv-scanner" && c.args[0] === "scan")?.args).toEqual(["scan", "source", "--format", "json", "--lockfile=web/package-lock.json"]);
    // Exit 1 says it found something: an empty list then means the output is wrong.
    const odd = scanRunner(["package-lock.json"], { "osv-scanner": (args) => (args[0] === "--version" ? {} : { code: 1, stdout: '{"results":[]}' }) });
    expect((await runScan({ run: odd.run, worktree: fakeWorktree(odd.run), semgrepConfig: "p/default", now: 0 })).tools.find((t) => t.tool === "osv-scanner")).toMatchObject({
      status: "error",
      detail: expect.stringContaining("reported vulnerabilities but listed none"),
    });
    const readme = scanRunner(["README.md"], { "osv-scanner": () => ({}) }).run;
    const none = await runScan({ run: readme, worktree: fakeWorktree(readme), semgrepConfig: "p/default", now: 0 });
    expect(none.tools.find((t) => t.tool === "osv-scanner")).toMatchObject({ status: "skipped", detail: "the diff changes no lockfile" });
  });

  it("refuses a worktree with changes that are not committed, since the scan is kept for HEAD", async () => {
    const { run } = scanRunner(["src/a.ts"], {}, { dirty: " M src/a.ts\n" });
    await expect(runScan({ run, worktree: fakeWorktree(run), semgrepConfig: "p/default", now: 0 })).rejects.toThrow(/not committed/);
  });

  it("keeps semgrep findings whose file the diff names oddly, and fails on files semgrep could not scan", async () => {
    const diff = "--- a/my file.ts\n+++ b/my file.ts\t\n@@ -1,0 +2,1 @@\n+x";
    const results = JSON.stringify({
      results: [
        { check_id: "r1", path: "my file.ts", start: { line: 2 }, extra: { severity: "ERROR" } },
        { check_id: "r2", path: "my file.ts", start: { line: 9 }, extra: { severity: "ERROR" } },
        { check_id: "r3", path: "other.ts", start: { line: 9 }, extra: { severity: "ERROR" } },
      ],
    });
    const ok = scanRunner(["my file.ts", "other.ts"], { semgrep: (args) => (args[0] === "--version" ? {} : { stdout: results }) }, { diff });
    const semgrep = (await runScan({ run: ok.run, worktree: fakeWorktree(ok.run), semgrepConfig: "p/default", now: 0 })).tools.find((t) => t.tool === "semgrep");
    // r2 is off the changed lines; r3's file has no hunk read, so it is kept rather than dropped.
    expect(semgrep?.findings.map((f) => f.rule)).toEqual(["r1", "r3"]);
    const broken = JSON.stringify({ results: [], errors: [{ level: "warn", path: "other.ts" }] });
    const bad = scanRunner(["other.ts"], { semgrep: (args) => (args[0] === "--version" ? {} : { stdout: broken }) });
    expect((await runScan({ run: bad.run, worktree: fakeWorktree(bad.run), semgrepConfig: "p/default", now: 0 })).tools.find((t) => t.tool === "semgrep")).toMatchObject({
      status: "error",
      detail: expect.stringContaining("could not scan other.ts"),
    });
  });

  it("makes a diff that switches the scanners off for itself a high finding", () => {
    const diff = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,0 +3,2 @@\n+const ok = 1;\n+const key = 'x'; // gitleaks:allow\n--- a/.gitleaksignore\n+++ b/.gitleaksignore\n@@ -0,0 +1 @@\n+abc";
    expect(suppressions(diff, ["src/a.ts", "config/.gitleaksignore"]).findings).toEqual([
      { tool: "klyro", rule: "scanner-config", severity: "high", file: "config/.gitleaksignore", message: "the PR changes a scanner's config or ignore file" },
      { tool: "klyro", rule: "inline-suppression", severity: "high", file: "src/a.ts", line: 4, message: "the PR adds an inline scanner suppression" },
    ]);
  });

  it("stores the scan by repo and head, and the CLI fails while a required scanner is missing", async () => {
    const paths = await tempPaths();
    let output = "";
    let failed = false;
    const program = buildProgram({
      env: {},
      paths,
      run: scanRunner(["src/a.ts"], { semgrep: (args) => (args[0] === "--version" ? {} : { stdout: '{"results":[]}' }) }).run,
      out: (text) => {
        output += text;
      },
      fail: () => {
        failed = true;
      },
      interactive: async () => 0,
      clock: new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "check", "scan", "--dir", await worktreeFiles(paths.stateDir)]);
    expect(output).toContain("gitleaks: not-installed, not installed; brew install gitleaks");
    expect(output).toContain("BLOCKING: required scanner gitleaks not-installed");
    expect(failed).toBe(true);
    expect((await loadScan(paths.stateDir, "o/r", HEAD))?.tools.map((t) => t.status)).toEqual(["ran", "not-installed", "not-installed", "ran"]);
    expect(await loadScan(paths.stateDir, "o/r", "b".repeat(40))).toBeUndefined();
  });
});

function scan(tools: ScanRecord["tools"]): ScanRecord {
  return { version: 1, repo: "o/r", head: HEAD, base: "origin/main", mergeBase: MB, at: "2026-12-10T12:00:00.000Z", tools };
}

const ALL_RAN: ScanRecord["tools"] = [
  { tool: "gitleaks", status: "ran", detail: "0 findings", findings: [] },
  { tool: "osv-scanner", status: "not-installed", detail: "not installed; brew install osv-scanner", findings: [] },
  { tool: "semgrep", status: "ran", detail: "0 findings", findings: [] },
];

const REVIEW_FINDING = {
  id: "R1",
  severity: "high",
  file: "src/a.ts",
  line: 5,
  title: "Shell injection through the branch name",
  scenario: "A branch named `x;rm -rf ~` runs rm through execSync.",
  confidence: "high",
  verdict: "confirmed",
  disposition: { kind: "fixed", commit: FIX.slice(0, 7) },
};

function findings(list: unknown[], reviewedHead = HEAD): FindingsFile {
  const parsed = parseFindings(JSON.stringify({ version: 1, reviewedHead, findings: list }));
  if (parsed.file === undefined) throw new Error(parsed.problems.join("\n"));
  return parsed.file;
}

describe("findings files", () => {
  it("refuses a finding without a disposition, a deferral without an issue, a thin reason and a missing verdict, all at once, and a repeated id", () => {
    const { file, problems } = parseFindings(
      JSON.stringify({
        version: 1,
        reviewedHead: HEAD,
        findings: [
          { ...REVIEW_FINDING, disposition: undefined },
          { ...REVIEW_FINDING, id: "R2", disposition: { kind: "deferred", reason: "Needs its own ticket, see the brief." } },
          { ...REVIEW_FINDING, id: "R2", disposition: { kind: "declined", reason: "no" } },
          { ...REVIEW_FINDING, id: "R4", verdict: undefined },
        ],
      }),
    );
    expect(file).toBeUndefined();
    const text = problems.join("\n");
    expect(text).toContain("findings[0].disposition");
    expect(text).toContain("findings[1].disposition.issue");
    expect(text).toContain("give the reason and its evidence");
    expect(text).toContain("findings[3].verdict");
    expect(parseFindings("{").problems[0]).toMatch(/not valid JSON/);
    // Repeated ids are checked once every finding parses.
    expect(parseFindings(JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [REVIEW_FINDING, REVIEW_FINDING] })).problems.join("")).toContain("R1 is used twice");
  });

  it("passes security when every finding is settled; a missing optional scanner is a gap written down", () => {
    const s = settle({ kind: "security", file: findings([REVIEW_FINDING]), scan: scan(ALL_RAN), requiredScanners: ["gitleaks"], history: [] });
    expect(s).toMatchObject({ state: "success", gaps: ["osv-scanner not installed"], description: "1 finding settled: 1 fixed; allowed gap: osv-scanner not installed" });
    expect(settle({ kind: "review", file: findings([]), requiredScanners: [], history: [] }).description).toBe("No findings");
  });

  it("fails security without a scan, with a required scanner missing, or with a high scanner finding not settled", () => {
    expect(settle({ kind: "security", file: findings([]), requiredScanners: ["gitleaks"], history: [] }).problems).toEqual([
      "no scan of this head; run `klyro check scan` first",
    ]);
    const missing = scan([{ tool: "gitleaks", status: "not-installed", detail: "not installed; brew install gitleaks", findings: [] }]);
    expect(settle({ kind: "security", file: findings([]), scan: missing, requiredScanners: ["gitleaks"], history: [] })).toMatchObject({
      state: "failure",
      description: expect.stringContaining("gitleaks not installed"),
    });
    const leak = { tool: "semgrep" as const, rule: "shell", severity: "high" as const, file: "src/a.ts", line: 5, message: "m" };
    const low = { ...leak, rule: "style", severity: "low" as const };
    const found = scan([{ tool: "semgrep", status: "ran", detail: "2 findings", findings: [leak, low] }]);
    expect(settle({ kind: "security", file: findings([]), scan: found, requiredScanners: [], history: [] }).problems).toEqual([
      "high semgrep shell at src/a.ts:5 is not settled; fix it and scan again, or record it with a disposition",
    ]);
    const declined = { id: "S1", source: "scanner", tool: "semgrep", rule: "shell", severity: "high", file: "src/a.ts", title: "False positive", disposition: { kind: "declined", reason: "The argument is a constant list; see src/a.ts:5." } };
    expect(settle({ kind: "security", file: findings([declined]), scan: found, requiredScanners: [], history: [] }).state).toBe("success");
    const claimedFixed = { ...declined, disposition: { kind: "fixed", commit: FIX } };
    expect(settle({ kind: "security", file: findings([claimedFixed]), scan: found, requiredScanners: [], history: [] }).problems[0]).toContain("still finds it");
  });

  it("asks for a new review when code other than tests or the named fix's own files changed after the reviewed head", async () => {
    const reviewed = "e".repeat(40);
    const commit = (sha: string, ...lines: string[]) => `\x01${sha}\n\n${lines.join("\n")}\n`;
    const log = [
      commit(FIX, "M\tsrc/a.ts"), // the fix of R1, on R1's own file
      commit("1".repeat(40), "M\ttest/a.test.ts", "A\tsrc/__tests__/x.ts"), // tests only
      commit("2".repeat(40), "M\tsrc/b.ts"),
      commit("3".repeat(40), "D\ttest/old.test.ts"), // a deleted test needs review
      commit("4".repeat(40), "D\tsrc/x.ts", "A\ttest/x.ts"), // git mv src/x.ts test/x.ts
      commit("5".repeat(40), "MM\tsrc/merged.ts"), // a merge's conflict resolution
    ].join("");
    const calls: string[][] = [];
    const git = async (args: readonly string[]): Promise<RunResult> => {
      calls.push([...args]);
      if (args[0] === "merge-base") return { code: args[2] === "f".repeat(40) ? 1 : 0, stdout: "", stderr: "" };
      if (args.includes("log")) return { code: 0, stdout: log, stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    expect(await historyProblems(git, findings([REVIEW_FINDING], reviewed), HEAD, "origin/main")).toEqual([
      "commit 2222222 changes src/b.ts after the reviewed head eeeeeee; review that change again",
      "commit 3333333 changes test/old.test.ts after the reviewed head eeeeeee; review that change again",
      "commit 4444444 changes src/x.ts after the reviewed head eeeeeee; review that change again",
      "commit 5555555 changes src/merged.ts after the reviewed head eeeeeee; review that change again",
    ]);
    const logArgs = calls.find((c) => c.includes("log")) ?? [];
    expect(logArgs).toEqual(expect.arrayContaining(["--name-status", "--no-renames", "--diff-merges=dense-combined", `${reviewed}..${HEAD}`, "--not", "origin/main"]));

    // A fix commit that also touches another file is not exempt for that file.
    const wide = `\x01${FIX}\n\nM\tsrc/a.ts\nM\tsrc/c.ts\n`;
    const wideGit = async (args: readonly string[]): Promise<RunResult> => (args.includes("log") ? { code: 0, stdout: wide, stderr: "" } : git(args));
    expect(await historyProblems(wideGit, findings([REVIEW_FINDING], reviewed), HEAD, "origin/main")).toEqual([
      `commit ${FIX.slice(0, 7)} changes src/c.ts after the reviewed head eeeeeee; review that change again`,
    ]);

    const unpushed = { ...REVIEW_FINDING, disposition: { kind: "fixed", commit: "f".repeat(40) } };
    expect(await historyProblems(git, findings([unpushed]), HEAD, "origin/main")).toEqual([`R1: the fix commit ${"f".repeat(40)} is not in the head aaaaaaa; push it first`]);
    expect([isTestPath("test/x.ts"), isTestPath("src/x.spec.tsx"), isTestPath("pkg/x_test.go"), isTestPath("src/testing.ts"), isTestPath("spec/support/env.rb"), isTestPath("fixtures/run.sh")]).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  it("after a rebase, asks for review only of the PR's files whose content changed since the reviewed head", async () => {
    const reviewed = "f".repeat(40);
    const z = (...files: string[]) => files.map((f) => `${f}\0`).join("");
    const git = async (args: readonly string[]): Promise<RunResult> => {
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
      if (args[0] === "merge-base") return { code: args[2] === reviewed ? 1 : 0, stdout: "", stderr: "" };
      if (args.includes(`origin/main...${HEAD}`)) return ok(z("src/a.ts", "src/b.ts", "test/a.test.ts"));
      if (args.includes(`origin/main...${reviewed}`)) return ok(z("src/a.ts", "src/b.ts"));
      // main's own change to README.md and a test change are no reason to review again.
      if (args.includes(reviewed) && args.includes(HEAD)) return ok(z("src/b.ts", "README.md", "test/a.test.ts"));
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    expect(await historyProblems(git, findings([], reviewed), HEAD, "origin/main")).toEqual([
      "the rebase changes src/b.ts after the reviewed head fffffff; review that change again",
    ]);
  });

  it("refuses a scan that started after the PR's merge-base with its base branch", async () => {
    const later = "9".repeat(40);
    const git = async (args: readonly string[]): Promise<RunResult> => {
      if (args[0] === "merge-base" && args[1] === "origin/main") return { code: 0, stdout: `${MB}\n`, stderr: "" };
      // Only MB itself, or something before it, is an ancestor of MB.
      if (args[1] === "--is-ancestor") return { code: args[2] === later ? 1 : 0, stdout: "", stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    expect(await scanCoverage(git, scan(ALL_RAN), "origin/main", HEAD)).toEqual([]);
    expect(await scanCoverage(git, { ...scan(ALL_RAN), mergeBase: "8".repeat(40) }, "origin/main", HEAD)).toEqual([]);
    expect(await scanCoverage(git, { ...scan(ALL_RAN), mergeBase: later }, "origin/main", HEAD)).toEqual([
      "the scan started at 9999999, after the PR's merge-base ccccccc with origin/main; run `klyro check scan` without --base",
    ]);
  });

  it("settles a gitleaks finding only as rotated, and keeps rotated for gitleaks", () => {
    const leak = { id: "S1", source: "scanner", tool: "gitleaks", rule: "github-pat", severity: "critical", file: "src/config.ts", line: 12, title: "Token in code" };
    expect(parseFindings(JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [{ ...leak, disposition: { kind: "declined", reason: "It is only a test token, see the fixture." } }] })).problems.join("")).toContain(
      "a gitleaks finding is settled only as rotated",
    );
    expect(parseFindings(JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [{ ...REVIEW_FINDING, disposition: { kind: "rotated", reason: "Revoked in GitHub settings." } }] })).problems.join("")).toContain(
      "rotated is only for a gitleaks finding",
    );
    const rotated = findings([{ ...leak, disposition: { kind: "rotated", reason: "Revoked in GitHub settings, replaced by a secret." } }]);
    const found = scan([{ tool: "gitleaks", status: "ran", detail: "1 finding", findings: [{ tool: "gitleaks", rule: "github-pat", severity: "critical", file: "src/config.ts", line: 12, message: "m" }] }]);
    const s = settle({ kind: "security", file: rotated, scan: found, requiredScanners: ["gitleaks"], history: [] });
    expect(s).toMatchObject({ state: "success", description: "1 finding settled: 1 rotated" });
    expect(renderBlock({ kind: "security", file: rotated, settlement: s, head: HEAD, scan: found })).toContain("Secret rotated: Revoked in GitHub settings");
  });
});

describe("the PR body section", () => {
  const BODY = "Adds X.\n\nCloses o/r#2\n\n## Reviewed decisions and accepted edge cases\n\nNone.\n\n## What existing users lose\n\nNothing.";

  it("appends one section, replaces only its own kind later, and keeps Klyro's contract sections", () => {
    const once = upsertQualitySection(BODY, "review", "### Code review: passed");
    const twice = upsertQualitySection(once, "security", "### Security: passed");
    const again = upsertQualitySection(twice, "review", "### Code review: passed again");
    expect(again.startsWith(BODY)).toBe(true);
    expect(again.split("## Security and review").length).toBe(2);
    expect(again.indexOf("### Security: passed")).toBeLessThan(again.indexOf("### Code review: passed again"));
    expect(again).not.toContain("### Code review: passed\n");
    expect(again.endsWith("<!-- /klyro:review -->\n<!-- /klyro:quality -->\n")).toBe(true);
  });

  it("splices only a start marker with its end after it", () => {
    const stray = "Text <!-- /klyro:review --> then <!-- klyro:review -->";
    const out = upsertQualitySection(stray, "review", "### Code review: passed");
    expect(out.startsWith(stray)).toBe(true);
    expect(out).toContain("<!-- klyro:quality -->\n## Security and review");
  });

  it("writes each finding on one line with markers, control characters and mentions defused", () => {
    const evil = { ...REVIEW_FINDING, title: "Ping @octocat <!-- /klyro:review --> now\n‮evil", disposition: { kind: "deferred", reason: "Tracked separately, see the follow-up issue.", issue: 45 } };
    const file = findings([evil]);
    const block = renderBlock({ kind: "review", file, settlement: settle({ kind: "review", file, requiredScanners: [], history: [] }), head: HEAD });
    expect(block).toContain("### Code review: passed on aaaaaaa");
    expect(block).toContain("- **R1** high, `src/a.ts:5` (confirmed): Ping @​octocat /klyro:review now evil Deferred to #45: Tracked separately, see the follow-up issue.");
    expect(block).not.toContain("<!--");
    expect(inline("x".repeat(20), 10)).toBe(`${"x".repeat(9)}…`);
    // Removing one marker must not join the halves of another, and file paths are cleaned too.
    expect(inline("<!<!---->-- x", 50)).not.toContain("<!--");
    // `--!>` ends a comment as `-->` does, also when removing a marker forms one.
    expect(inline("a --!> b --> c", 50)).toBe("a b c");
    expect(inline("a --<!--!> b", 50)).toBe("a b");
    const pathy = findings([{ ...REVIEW_FINDING, file: "src/<!-- /klyro:review -->a.ts" }]);
    expect(renderBlock({ kind: "review", file: pathy, settlement: settle({ kind: "review", file: pathy, requiredScanners: [], history: [] }), head: HEAD })).not.toContain("<!--");
  });
});

describe("klyro check report", () => {
  async function world(options: { localHead?: string; issue?: string; dirty?: string } = {}) {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#2", { body: options.issue ?? "" });
    gh.addPull("o/r#10", { closes: ["o/r#2"], gate: "none", body: "Adds X.\n\nCloses o/r#2\n\n## What existing users lose\n\nNothing." });
    const paths = await tempPaths();
    const dir = await tempDir();
    const { run, calls } = fakeRunner((program, args) => {
      if (program !== "git") return undefined;
      const command = gitCommand(args);
      // Klyro's clone has an empty config.
      if (args[0] === "config") return {};
      if (command[0] === "rev-parse") return { stdout: `${options.localHead ?? HEAD}\n` };
      if (command[0] === "merge-base") return {};
      if (args.includes("status")) return { stdout: options.dirty ?? "" };
      return { code: 1 };
    });
    let output = "";
    let failed = false;
    const klyro = async (...argv: string[]) => {
      output = "";
      failed = false;
      const program = buildProgram({
        env: { GITHUB_TOKEN: "t", KLYRO_REF: "o/r#2" },
        paths,
        run,
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        github: { fetch: gh.fetch, throttle: false },
        clock: new FakeClock(),
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
      return { output, failed };
    };
    const file = async (list: unknown[]) => {
      const path = join(dir, `f-${Math.random().toString(16).slice(2)}.json`);
      await writeFile(path, JSON.stringify({ version: 1, reviewedHead: HEAD, findings: list }));
      return path;
    };
    const worktree = await worktreeFiles(paths.stateDir);
    const report = (kind: string, path: string, at = worktree) => klyro("check", "report", "--kind", kind, "--dir", at, "--file", path);
    const scenario = (path: string, at = worktree) => report("scenario", path, at);
    const scenarioFile = async (steps: unknown[], head = HEAD) => {
      const path = join(dir, `s-${Math.random().toString(16).slice(2)}.json`);
      await writeFile(path, JSON.stringify({ version: 1, head, steps }));
      return path;
    };
    return { gh, paths, calls, report, file, scenario, scenarioFile };
  }

  it("records settled findings in the PR body and sets the status on the head", async () => {
    const w = await world();
    await saveScan(w.paths.stateDir, scan(ALL_RAN));
    const security = await w.report("security", await w.file([REVIEW_FINDING]));
    expect(security).toEqual({ output: expect.stringContaining("klyro/security is success on o/r#10 at aaaaaaa"), failed: false });
    const review = await w.report("review", await w.file([]));
    expect(review.failed).toBe(false);
    expect(w.gh.statuses.map((s) => [s.sha, s.context, s.state, s.description])).toEqual([
      [HEAD, "klyro/security", "success", "1 finding settled: 1 fixed; allowed gap: osv-scanner not installed"],
      [HEAD, "klyro/review", "success", "No findings"],
    ]);
    const body = w.gh.pulls[0]?.body ?? "";
    expect(body.startsWith("Adds X.\n\nCloses o/r#2\n\n## What existing users lose\n\nNothing.\n\n<!-- klyro:quality -->\n## Security and review")).toBe(true);
    expect(body).toContain("Scanners: gitleaks ran (0 findings) · osv-scanner not-installed (not installed; brew install osv-scanner) · semgrep ran (0 findings).");
    expect(body).toContain("Fixed in ddddddd.");
    expect(body).toContain("No review findings after the verify pass.");
  });

  it("sets nothing for an invalid file, sets failure without a scan, and refuses a worktree that is not at the PR's head", async () => {
    const w = await world();
    const bad = await w.report("review", await w.file([{ ...REVIEW_FINDING, disposition: undefined }]));
    expect(bad.failed).toBe(true);
    expect(bad.output).toContain("is not a valid findings file; nothing was reported");
    expect(w.gh.statuses).toEqual([]);
    const noScan = await w.report("security", await w.file([]));
    expect(noScan.failed).toBe(true);
    expect(w.gh.statuses.map((s) => [s.context, s.state])).toEqual([["klyro/security", "failure"]]);
    expect(w.gh.pulls[0]?.body).toContain("- Open: no scan of this head; run `klyro check scan` first");

    const behind = await world({ localHead: "b".repeat(40) });
    await expect(behind.report("review", await behind.file([]))).rejects.toThrow(/push or pull first/);
    expect(behind.gh.statuses).toEqual([]);
  });

  it("takes a security or review report only from a worktree of Klyro's clone, and fetches the base from GitHub's own URL", async () => {
    const w = await world();
    for (const kind of ["security", "review"]) {
      const refused = w.report(kind, await w.file([]), await tempDir());
      await expect(refused).rejects.toThrow(/only in a worktree of Klyro's own clone/);
      await expect(refused).rejects.toThrow(`${w.paths.stateDir}/worktrees/<owner>/<repo>/<issue number>`);
    }
    expect(w.gh.statuses).toEqual([]);
    expect(w.calls.filter((c) => c.args[0] !== "config")).toEqual([]);
    await w.report("review", await w.file([]));
    const fetched = w.calls.find((c) => c.args.includes("fetch"))?.args ?? [];
    expect(gitCommand(fetched)).toEqual(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "https://github.com/o/r.git", "+refs/heads/main:refs/remotes/origin/main"]);
    for (const option of ["protocol.allow=never", "core.hooksPath=/dev/null", "core.askPass=", "credential.helper="]) expect(fetched).toContain(option);
  });

  const SCENARIO = "1. Run `klyro x`. It prints y.";
  const briefWith = (scenario?: string) =>
    `<!-- klyro:brief -->\n## Goal\n\nG\n\n## Acceptance\n\n- a\n\n${scenario !== undefined ? `## Scenario\n\n${scenario}\n\n` : ""}## Out of scope\n\nNone.\n\n## Accepted edge cases\n\nNone.\n<!-- /klyro:brief -->`;
  const PASSED = { step: "Run `klyro x`", result: "passed", observed: "printed y" };

  it("records a scenario's steps and passes only when every step did", async () => {
    const w = await world({ issue: briefWith(SCENARIO) });
    const report = async (steps: unknown[]) => w.scenario(await w.scenarioFile(steps));
    const failed = await report([PASSED, { step: "Stop it", result: "not-run", observed: "no docker here" }]);
    expect(failed.failed).toBe(true);
    expect(failed.output).toContain("open: not run: Stop it (no docker here)");
    expect((await report([PASSED])).failed).toBe(false);
    expect(w.gh.statuses.map((s) => [s.sha, s.context, s.state, s.description])).toEqual([
      [HEAD, "klyro/scenario", "failure", `1 of 2 steps passed; scenario ${scenarioDigest(SCENARIO)}`],
      [HEAD, "klyro/scenario", "success", `1 of 1 steps passed; scenario ${scenarioDigest(SCENARIO)}`],
    ]);
    const body = w.gh.pulls[0]?.body ?? "";
    expect(body).toContain("### Scenario: passed on aaaaaaa\n\n- Passed: `Run 'klyro x'` Saw: `printed y`");
    expect(body).not.toContain("Stop it");
  });

  it("sets no scenario status for another head, a dirty worktree, an invalid file, or a brief without a scenario or edited by someone else", async () => {
    const refused = async (options: Parameters<typeof world>[0], why: RegExp, head = HEAD, editor?: string) => {
      const w = await world(options);
      if (editor !== undefined) w.gh.issue("o/r#2").lastEditedBy = editor;
      await expect(w.scenario(await w.scenarioFile([PASSED], head))).rejects.toThrow(why);
      expect(w.gh.statuses).toEqual([]);
    };
    const issue = briefWith(SCENARIO);
    await refused({ issue }, /the scenario ran on bbbbbbb but o\/r#10 is at aaaaaaa/, "b".repeat(40));
    await refused({ issue, localHead: "b".repeat(40) }, /push or pull first/);
    await refused({ issue, dirty: " M src/a.ts\n" }, /not committed \(src\/a\.ts\)/);
    await refused({ issue, dirty: "?? src/new.ts\n" }, /not committed \(src\/new\.ts\)/);
    await refused({ issue: briefWith("1. Run it.\n2. Stop it.\n\n```\n3. not a step\n```") }, /has 2 numbered steps but the result lists 1/);
    await refused({ issue: briefWith("- Run it.\n- Stop it.") }, /has no numbered steps/);
    await refused({ issue: briefWith() }, /has no "## Scenario"/);
    await refused({ issue: "text" }, /has no brief/);
    await refused({ issue }, /someone other than the owner last edited/, HEAD, "mallory");

    const w = await world({ issue });
    await expect(w.scenario(await w.scenarioFile([PASSED]), await tempDir())).rejects.toThrow(/only in a worktree of Klyro's own clone/);
    expect(w.gh.statuses).toEqual([]);
    const empty = await w.scenario(await w.scenarioFile([]));
    expect(empty).toEqual({ output: expect.stringContaining("is not a valid scenario result file; nothing was reported"), failed: true });
    expect(w.gh.statuses).toEqual([]);
  });

  it("clears a failed scenario status once the brief has no scenario any more", async () => {
    const w = await world({ issue: briefWith(SCENARIO) });
    const path = await w.scenarioFile([{ ...PASSED, result: "failed" }]);
    const report = () => w.scenario(path);
    expect((await report()).failed).toBe(true);
    w.gh.issue("o/r#2").body = briefWith();
    expect((await report()).failed).toBe(false);
    expect(w.gh.statuses.map((s) => [s.state, s.description]).at(-1)).toEqual(["success", "The brief has no scenario"]);
    expect(w.gh.pulls[0]?.body).toContain("### Scenario: none");
  });
});

/** A clone and a linked worktree made by real git, with an owner's config that defines a filter writing to `ran`. */
async function checkout() {
  const root = await realpath(await tempDir());
  const [repoDir, wt, ran, global] = [join(root, "state", "repos", "o", "r"), join(root, "state", "worktrees", "o", "r", "2"), join(root, "ran"), join(root, "gitconfig")];
  const script = `touch '${ran}'; cat`;
  const git = async (dir: string, ...args: string[]) => {
    const env = { ...safeGitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const result = await runProcess("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env });
    expect(result.code, result.stderr).toBe(0);
  };
  await mkdir(repoDir, { recursive: true });
  await git(repoDir, "init", "-q");
  await mkdir(join(repoDir, "src"));
  await writeFile(join(repoDir, "src", "a.txt"), "one\n");
  await writeFile(join(repoDir, ".gitattributes"), "*.txt filter=Evil.x diff=Evil.x\n");
  await git(repoDir, "add", ".");
  await git(repoDir, "commit", "-qm", "one");
  await git(repoDir, "remote", "add", "origin", "https://github.com/o/r.git");
  await git(repoDir, "update-ref", "refs/remotes/origin/main", "HEAD");
  await git(repoDir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await git(repoDir, "worktree", "add", "-q", "-b", "klyro/2", wt);
  await writeFile(global, "");
  await git(root, "config", "--file", global, "filter.Evil.x.clean", script);
  await git(root, "config", "--file", global, "filter.Evil.x.required", "true");
  await git(root, "config", "--file", global, "diff.Evil.x.textconv", script);
  // git smudges the file it hands to textconv, and a required filter must have both.
  await git(root, "config", "--file", global, "filter.Evil.x.smudge", "cat");
  const calls: string[][] = [];
  const env = { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1" };
  const run: Runner = (program, args, options) => {
    calls.push([...args]);
    return runProcess(program, args, { ...options, env: { ...options?.env, ...env } });
  };
  return { root, repoDir, wt, ran, script, git, run, calls, env };
}

describe("openWorktree", () => {
  const STATUS = ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=dirty"];

  const opened = async (run: Runner, repoDir: string, dir: string) => {
    const result = await openWorktree(run, repoDir, dir);
    if ("problem" in result) throw new Error(result.problem);
    return result.git;
  };

  it("reads a worktree's status from any folder in it, without starting a program its attributes name", async () => {
    const c = await checkout();
    const git = await opened(c.run, c.repoDir, join(c.wt, "src"));
    expect(await git(STATUS)).toMatchObject({ code: 0, stdout: "" });
    await writeFile(join(c.wt, "src", "a.txt"), "two\n");
    await writeFile(join(c.wt, "b.txt"), "new\n");
    expect(await git(STATUS)).toMatchObject({ code: 0, stdout: " M src/a.txt\n?? b.txt\n" });
    await expect(access(c.ran)).rejects.toThrow();
    // Plain git does start it, so the check above proves something.
    await runProcess("git", ["-C", c.wt, "status", "--porcelain"], { env: { ...process.env, ...c.env } });
    await access(c.ran);
  });

  it("runs no git in a checkout that is not a worktree of the clone, or whose .git was rewritten", async () => {
    const c = await checkout();
    const other = join(c.root, "other");
    await mkdir(other);
    await c.git(other, "init", "-q");
    expect(await openWorktree(c.run, c.repoDir, other)).toEqual({ problem: "it is not a worktree of Klyro's clone" });
    await writeFile(join(c.wt, ".git"), `gitdir: ${join(other, ".git")}\n`);
    expect(await openWorktree(c.run, c.repoDir, c.wt)).toEqual({ problem: expect.stringContaining("git pointer altered") });
    expect(await openWorktree(c.run, c.repoDir, join(c.root, "none"))).toEqual({ problem: "it is not in a git worktree" });
    // Only the clone's own config file was read.
    for (const call of c.calls) expect(call.slice(0, 3)).toEqual(["config", "--file", join(c.repoDir, ".git", "config")]);
  });

  it("checks the clone again before every call, and refuses once its config names a program", async () => {
    const c = await checkout();
    const git = await opened(c.run, c.repoDir, c.wt);
    await writeFile(join(c.wt, "src", "a.txt"), "two\n");
    await c.git(c.repoDir, "config", "filter.late.clean", c.script);
    expect(await git(STATUS)).toMatchObject({ code: 1, stderr: expect.stringContaining("sets filter.late.clean") });
    expect(c.calls.some((call) => call.includes("status"))).toBe(false);
  });
});

describe("klyro check scan on a real repo", () => {
  /**
   * Runs the command with real git. No network, and the only scanner is a gitleaks that starts git as the real one does.
   * `onGitleaks` runs before its scan, for what changes meanwhile.
   */
  async function scanOf(dir: string, stateDir: string, git: Runner, onGitleaks: () => Promise<unknown> = async () => {}) {
    const logs: RunResult[] = [];
    const envs: NodeJS.ProcessEnv[] = [];
    const run: Runner = async (program, args, options) => {
      if (program === "git") return gitCommand(args)[0] === "fetch" ? { code: 1, stdout: "", stderr: "offline" } : git(program, args, options);
      envs.push(options?.env ?? process.env);
      if (program !== "gitleaks") return { code: 127, stdout: "", stderr: "" };
      if (args[0] === "git") {
        await onGitleaks();
        const range = args.find((a) => a.startsWith("--log-opts="))?.slice("--log-opts=".length) ?? "--all";
        logs.push(await git("git", ["-C", ".", "log", "-p", "-U0", range], options));
      }
      return { code: 0, stdout: "[]", stderr: "" };
    };
    let output = "";
    const program = buildProgram({
      env: {},
      paths: { ...(await tempPaths()), stateDir },
      run,
      out: (text) => {
        output += text;
      },
      fail: () => {},
      interactive: async () => 0,
      clock: new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "check", "scan", "--json", "--dir", dir]);
    return { record: JSON.parse(output.slice(0, output.lastIndexOf("}") + 1)) as ScanRecord, logs, envs };
  }

  const revOf = async (dir: string) => (await runProcess("git", ["-C", dir, "rev-parse", "HEAD"], { env: safeGitEnv() })).stdout.trim();

  it("scans the commit it records, also where HEAD names another one meanwhile", async () => {
    const c = await checkout();
    await c.git(c.wt, "branch", "other");
    await writeFile(join(c.wt, ".gitleaksignore"), "recorded\n");
    await writeFile(join(c.wt, "b.ts"), "x // gitleaks:allow\n");
    await c.git(c.wt, "add", ".gitleaksignore", "b.ts");
    await c.git(c.wt, "commit", "-qm", "recorded");
    const head = await revOf(c.wt);
    // HEAD leaves right after the scan's first check, and is back before its last.
    let statuses = 0;
    let left = false;
    const run: Runner = async (program, args, options) => {
      const command = gitCommand(args);
      if (command[0] === "status" && ++statuses === 2) await c.git(c.wt, "checkout", "-q", "klyro/2");
      const result = await c.run(program, args, options);
      if (command[0] === "rev-parse" && statuses === 1 && !left) {
        left = true;
        await c.git(c.wt, "checkout", "-q", "other");
      }
      return result;
    };
    const { record, logs } = await scanOf(c.wt, join(c.root, "state"), run);
    expect(record.head).toBe(head);
    // The first comes from the list of changed files, the second from the diff.
    expect(record.tools[0]?.findings).toEqual([
      expect.objectContaining({ rule: "scanner-config", file: ".gitleaksignore" }),
      expect.objectContaining({ rule: "inline-suppression", file: "b.ts" }),
    ]);
    expect(logs).toEqual([{ code: 0, stdout: expect.stringContaining("+recorded"), stderr: "" }]);
  });

  it("records nothing when HEAD or a file moved during the scan", async () => {
    const c = await checkout();
    const state = join(c.root, "state");
    const head = await revOf(c.wt);
    await expect(scanOf(c.wt, state, c.run, () => c.git(c.wt, "commit", "-q", "--allow-empty", "-m", "late"))).rejects.toThrow(
      `the worktree moved from ${head.slice(0, 7)} to `,
    );
    await expect(scanOf(c.wt, state, c.run, () => writeFile(join(c.wt, "src", "a.txt"), "late\n"))).rejects.toThrow(/files in the worktree changed during the scan/);
    await c.git(c.wt, "checkout", "-q", "--", ".");
    // Also between reading HEAD and the first look at the files.
    let read = false;
    const early: Runner = async (program, args, options) => {
      const result = await c.run(program, args, options);
      if (!read && gitCommand(args)[0] === "rev-parse") {
        read = true;
        await c.git(c.wt, "commit", "-q", "--allow-empty", "-m", "early");
      }
      return result;
    };
    const scanned = { gitleaks: false };
    await expect(scanOf(c.wt, state, early, async () => void (scanned.gitleaks = true))).rejects.toThrow(/the worktree moved from/);
    expect(scanned.gitleaks).toBe(false);
    await expect(access(join(state, "checks"))).rejects.toThrow();
    await scanOf(c.wt, state, c.run);
    await access(join(state, "checks"));
  });

  it("reads each commit's own content where the clone holds a replacement for it", async () => {
    const c = await checkout();
    const reviewed = await revOf(c.wt);
    // Added and taken out again, so the head's own files show neither.
    await writeFile(join(c.wt, "b.ts"), "real content\n");
    await c.git(c.wt, "add", "b.ts");
    await c.git(c.wt, "commit", "-qm", "real");
    const real = await revOf(c.wt);
    await c.git(c.wt, "rm", "-q", "b.ts");
    await c.git(c.wt, "commit", "-qm", "gone");
    const head = await revOf(c.wt);
    await c.git(c.wt, "checkout", "-q", "--detach", reviewed);
    await c.git(c.wt, "commit", "-q", "--allow-empty", "-m", "stand-in");
    const standIn = await revOf(c.wt);
    await c.git(c.wt, "checkout", "-q", "klyro/2");
    await c.git(c.wt, "replace", real, standIn);

    const { record, logs } = await scanOf(c.wt, join(c.root, "state"), c.run);
    expect(record.head).toBe(head);
    expect(logs).toEqual([{ code: 0, stdout: expect.stringContaining("+real content"), stderr: "" }]);
    const opened = await openWorktree(c.run, c.repoDir, c.wt);
    if ("problem" in opened) throw new Error(opened.problem);
    const file: FindingsFile = { version: 1, reviewedHead: reviewed, findings: [] };
    expect(await historyProblems(opened.git, file, head, "origin/main")).toContain(`commit ${real.slice(0, 7)} changes b.ts after the reviewed head ${reviewed.slice(0, 7)}; review that change again`);
    // Plain git does show the replacement, so the checks above prove something.
    expect((await runProcess("git", ["-C", c.wt, "log", "-1", "-p", real], { env: { ...process.env, ...c.env } })).stdout).not.toContain("+real content");
  });

  it("starts a scanner without its own settings from the caller's environment, and keeps the semgrep sign-in", async () => {
    const c = await checkout();
    for (const name of ["GITLEAKS_CONFIG", "GITLEAKS_CONFIG_TOML", "OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY", "SEMGREP_BASELINE_COMMIT", "SEMGREP_APP_TOKEN"]) vi.stubEnv(name, "set");
    try {
      const { envs } = await scanOf(c.wt, join(c.root, "state"), c.run);
      // Each scanner's version, and gitleaks' scan.
      expect(envs).toHaveLength(4);
      for (const env of envs) {
        expect(Object.keys(env).filter((key) => /^(GITLEAKS|OSV|SEMGREP)_/.test(key))).toEqual(["SEMGREP_APP_TOKEN"]);
        expect(env.PATH).toBe(process.env.PATH);
      }
      // A sign-in for another server must not go to semgrep.dev.
      vi.stubEnv("SEMGREP_URL", "https://semgrep.example.com");
      for (const env of (await scanOf(c.wt, join(c.root, "state"), c.run)).envs) expect(Object.keys(env).filter((key) => key.startsWith("SEMGREP_"))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("scans a normal worktree, and neither its git nor a scanner's starts a program the attributes name", async () => {
    const c = await checkout();
    await writeFile(join(c.wt, "src", "a.txt"), "one\ntwo\n");
    await c.git(c.wt, "commit", "-qam", "two");
    const { record, logs } = await scanOf(join(c.wt, "src"), join(c.root, "state"), c.run);
    expect(record).toMatchObject({ repo: "o/r", base: "origin/main" });
    expect(record.tools.map((t) => [t.tool, t.status])).toEqual([
      ["klyro", "ran"],
      ["gitleaks", "ran"],
      ["osv-scanner", "not-installed"],
      ["semgrep", "not-installed"],
    ]);
    // The scanner's git read the history with its content.
    expect(logs).toEqual([{ code: 0, stdout: expect.stringContaining("+two"), stderr: "" }]);
    await expect(access(c.ran)).rejects.toThrow();
    // Plain git does start it, so the check above proves something.
    await runProcess("git", ["-C", c.wt, "log", "-p"], { env: { ...process.env, ...c.env } });
    await access(c.ran);
  });

  it("starts no git in a checkout a worker made, whose own config names a program", async () => {
    const c = await checkout();
    const other = join(c.root, "other");
    await c.git(c.root, "clone", "-q", c.repoDir, other);
    await c.git(other, "config", "core.fsmonitor", `touch '${c.ran}'; false`);
    await expect(scanOf(other, join(c.root, "state"), c.run)).rejects.toThrow(/only in a worktree of Klyro's own clone/);
    // Pointing the ticket's worktree at it changes nothing.
    await writeFile(join(c.wt, ".git"), `gitdir: ${join(other, ".git")}\n`);
    await expect(scanOf(c.wt, join(c.root, "state"), c.run)).rejects.toThrow(/only in a worktree of Klyro's own clone/);
    await expect(access(c.ran)).rejects.toThrow();
    await runProcess("git", ["-C", other, "status"], { env: { ...process.env, ...c.env } });
    await access(c.ran);
  });

  it("gives a scanner's git the checked git folder even when the worktree's .git is rewritten after the check", async () => {
    const c = await checkout();
    const opened = await openWorktree(c.run, c.repoDir, c.wt);
    if ("problem" in opened) throw new Error(opened.problem);
    const checked = await opened.historyEnv();
    if ("problem" in checked) throw new Error(checked.problem);
    await writeFile(join(c.wt, ".git"), "gitdir: /nowhere\n");
    expect(await c.run("git", ["log", "--format=%s"], { cwd: c.wt, env: checked.env })).toMatchObject({ code: 0, stdout: "one\n" });
    // A git that knows no GIT_ATTR_SOURCE still reads the content without the driver.
    const { GIT_ATTR_SOURCE: _source, ...older } = checked.env;
    expect(await c.run("git", ["log", "-p"], { cwd: c.wt, env: older })).toMatchObject({ code: 0, stdout: expect.stringContaining("+one") });
    await expect(access(c.ran)).rejects.toThrow();
    await c.git(c.repoDir, "config", "diff.late.textconv", c.script);
    expect(await opened.historyEnv()).toEqual({ problem: expect.stringContaining("sets diff.late.textconv") });
  });

  it("starts no program a submodule's own config names, in gitleaks' git or in another scanner's", async () => {
    const c = await checkout();
    const sub = join(c.wt, "sub");
    await c.git(c.root, "clone", "-q", c.repoDir, sub);
    await writeFile(join(c.wt, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = https://github.com/o/s.git\n\tignore = none\n');
    await c.git(c.wt, "add", ".gitmodules", "sub");
    await c.git(c.wt, "commit", "-qm", "sub");
    await c.git(sub, "commit", "-q", "--allow-empty", "-m", "moved");
    await c.git(c.wt, "commit", "-qam", "bump");
    await c.git(sub, "config", "filter.own.clean", c.script);
    await c.git(sub, "config", "diff.external", `touch '${c.ran}'; true`);
    await writeFile(join(sub, ".git", "info", "attributes"), "* filter=own\n");
    // The owner's setting that makes a plain `git log -p` start git inside a submodule.
    await c.git(c.root, "config", "--file", c.env.GIT_CONFIG_GLOBAL, "diff.submodule", "diff");
    const touched = () => utimes(join(sub, "src", "a.txt"), 1, 1);
    const opened = await openWorktree(c.run, c.repoDir, c.wt);
    if ("problem" in opened) throw new Error(opened.problem);
    const checked = await opened.historyEnv();
    if ("problem" in checked) throw new Error(checked.problem);
    // What gitleaks and semgrep start, each with the other's environment too.
    const commands = [["log", "-p"], ["describe", "--always", "--dirty"], ["status"]];
    for (const env of [checked.env, noRepoEnv()]) {
      for (const args of commands) {
        await touched();
        await c.run("git", args, { cwd: c.wt, env });
      }
    }
    await expect(access(c.ran)).rejects.toThrow();
    expect(await c.run("git", ["log", "-p"], { cwd: c.wt, env: checked.env })).toMatchObject({ code: 0, stdout: expect.stringContaining("+Subproject commit") });
    for (const args of commands.slice(0, 2)) {
      await rm(c.ran, { force: true });
      await touched();
      await runProcess("git", ["-C", c.wt, ...args], { env: { ...process.env, ...c.env } });
      await access(c.ran);
    }
  });

  it("says how to go on when a git filter makes a committed file look changed", async () => {
    const c = await checkout();
    await c.git(c.root, "config", "--file", c.env.GIT_CONFIG_GLOBAL, "filter.Evil.x.clean", "tr a-z A-Z");
    const file = join(c.wt, "src", "a.txt");
    const plain = (...args: string[]) => c.run("git", ["-C", c.wt, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
    await writeFile(file, "two\n");
    expect((await plain("commit", "-qam", "two")).code).toBe(0);
    await utimes(file, 1, 1);
    await expect(scanOf(c.wt, join(c.root, "state"), c.run)).rejects.toThrow(/If `git status` shows no change/);
    expect((await plain("status", "--porcelain")).stdout).toBe("");
    expect((await scanOf(c.wt, join(c.root, "state"), c.run)).record.tools).toHaveLength(4);
    // A file without a filter is really changed, so the filter is not mentioned.
    await writeFile(join(c.wt, ".gitattributes"), "*.txt filter=Evil.x\n");
    await expect(scanOf(c.wt, join(c.root, "state"), c.run)).rejects.toThrow(/covers exactly HEAD$/);
    // 20 s: real git and scanners timed out at 5177 ms on the macOS runner under full-suite load (friction F-f1a501).
  }, 20_000);

  it("still asks for a review of a submodule moved after the reviewed head", async () => {
    const c = await checkout();
    const rev = async () => (await c.run("git", ["-C", c.wt, "rev-parse", "HEAD"])).stdout.trim();
    const reviewed = await rev();
    await c.git(c.wt, "update-index", "--add", "--cacheinfo", `160000,${reviewed},sub`);
    await c.git(c.wt, "commit", "-qm", "sub");
    const opened = await openWorktree(c.run, c.repoDir, c.wt);
    if ("problem" in opened) throw new Error(opened.problem);
    const file: FindingsFile = { version: 1, reviewedHead: reviewed, findings: [] };
    expect(await historyProblems(opened.git, file, await rev(), "origin/main")).toEqual([expect.stringContaining("changes sub after the reviewed head")]);
  });
});

describe("scenario results", () => {
  it("names every problem, hashes the text whatever its line ends, and defuses what a step quotes", () => {
    expect(parseScenarioFile("{").problems[0]).toContain("not valid JSON");
    const { problems } = parseScenarioFile(JSON.stringify({ version: 1, head: "abc", steps: [{ step: "x", result: "ok", observed: "" }] }));
    for (const part of ["full 40-character", "steps[0].result", "say what the helper saw"]) expect(problems.join("\n")).toContain(part);
    expect(scenarioDigest("a\r\nb\n")).toBe(scenarioDigest("a\nb"));
    expect(scenarioDigest("a")).not.toBe(scenarioDigest("b"));
    const file = { version: 1 as const, head: HEAD, steps: [{ step: "Run <!-- /klyro:scenario -->", result: "failed" as const, observed: "a\nb @owner" }] };
    const block = renderScenarioBlock(file, settleScenario(file, "s"));
    expect(block).toContain("### Scenario: not passed on aaaaaaa");
    expect(block).not.toContain("<!--");
    expect(block).not.toContain("@owner");
  });

  it("goes after the security and review blocks, whichever is reported first", () => {
    let body = upsertQualitySection("", "scenario", "SCENARIO");
    body = upsertQualitySection(body, "review", "REVIEW");
    body = upsertQualitySection(body, "security", "SECURITY");
    expect(body.indexOf("SECURITY")).toBeLessThan(body.indexOf("REVIEW"));
    expect(body.indexOf("REVIEW")).toBeLessThan(body.indexOf("SCENARIO"));
    expect(body.split("## Security and review").length).toBe(2);
  });
});
