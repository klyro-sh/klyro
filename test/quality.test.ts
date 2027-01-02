import { generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { access, chmod, link, mkdir, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type Runner, type RunOptions, type RunResult, runProcess, tooMuchOutput } from "../src/exec.js";
import {
  CHECK_KINDS,
  type CheckKind,
  defuseMarkers,
  type FindingsFile,
  followUpProblems,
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
import * as sbomChanges from "../src/quality/sbom-changes.js";
import { type CheckedRepo, openChecked } from "../src/quality/checked.js";
import { checkRunOutput } from "../src/quality/check-run.js";
import { trackerClosings, trackerLinks } from "../src/tracker/closings.js";
import { cutQualitySection, hasRollbackSection } from "../src/quality/pr-body.js";
import { type ProofPlan, type ProofResult, renderProofBlock } from "../src/quality/proof.js";
import { hiddenFromStatus, noRepoEnv, openWorktree, type OpenWorktree, safeGitEnv } from "../src/sessions/safe-git.js";
import { credentialFilesFile } from "../src/paths.js";
import { recordCredentialFiles } from "../src/sessions/credential-files.js";
import { parseScenarioFile, renderScenarioBlock, scenarioDigest, settleScenario } from "../src/quality/scenario.js";
import { qualityGateGaps } from "../src/pipeline/clerk.js";
import { type CachedPull, LINKED_CACHE_MS, putLinked } from "../src/github/linked-cache.js";
import { parseChangeRef, parseTicketRef } from "../src/refs.js";
import type { SecretStore } from "../src/secret-store/store.js";
import { content, part, put } from "./egress-serve-fakes.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeSecretData, FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner, rejectionWithin, tempDir, tempPaths } from "./helpers.js";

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

// Copied from semgrep 1.189.0's JSON, `--config p/default`, on large test files of this repo.
const SEMGREP_PARTIAL = {
  code: 3,
  level: "warn",
  type: ["PartialParsing", [{ path: "test/playbooks.test.ts", start: { line: 580, col: 44, offset: 0 }, end: { line: 580, col: 45, offset: 1 } }]],
  message: "Syntax error at line test/playbooks.test.ts:580:\n `/` was unexpected",
  path: "test/playbooks.test.ts",
  spans: [{ file: "test/playbooks.test.ts", start: { line: 580, col: 44, offset: 0 }, end: { line: 580, col: 45, offset: 1 } }],
};
const SEMGREP_UNPARSED = {
  code: 3,
  level: "warn",
  type: "Syntax error",
  message: "Syntax error at line test/admin.test.ts:1:\n `import { a } from \"b\";` was unexpected",
  path: "test/admin.test.ts",
};
const SEMGREP_TIMEOUT = {
  code: 2,
  level: "warn",
  type: "Timeout",
  rule_id: "javascript.express.security.audit.express-ssrf.express-ssrf",
  message: "Timeout when running javascript.express.security.audit.express-ssrf.express-ssrf on test/admin.test.ts:\n ",
  path: "test/admin.test.ts",
};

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
    expect(parseSemgrep(errors).failed.map((f) => f.target)).toEqual(["src/b.ts", "its rules"]);
  });

  it("makes a file semgrep read only in part one high finding, whatever number of places and errors it has", () => {
    const place = (line: number) => ({ path: "test/playbooks.test.ts", start: { line, col: 1 }, end: { line, col: 2 } });
    const partial = (...lines: number[]) => ({ ...SEMGREP_PARTIAL, type: ["PartialParsing", lines.map(place)] });
    const parse = (...errors: unknown[]) => parseSemgrep(JSON.stringify({ results: [], errors }));
    const finding = (at: string) => ({
      tool: "semgrep",
      rule: "partial-parse",
      severity: "high",
      file: "test/playbooks.test.ts",
      message: `semgrep could not parse ${at}, and may have missed code anywhere in the file, not only there: read all the PR's changes to it for what the scan would have caught`,
    });
    expect(parse(SEMGREP_PARTIAL)).toEqual({ failed: [], findings: [finding("this file at line 580")] });
    expect(parse(partial(9, 2), partial(9, 5))).toEqual({ failed: [], findings: [finding("this file at lines 2, 5, 9")] });
    expect(parse(partial(1, 2, 3, 4, 5)).findings).toEqual([finding("this file at lines 1, 2, 3 and 2 more")]);
    // Places it cannot read still leave the finding.
    expect(parse({ ...SEMGREP_PARTIAL, type: ["PartialParsing", "?"] }).findings).toEqual([finding("a part of this file")]);
    expect(parse(SEMGREP_PARTIAL, { ...SEMGREP_PARTIAL, path: "src/b.ts" }).findings.map((f) => f.file)).toEqual(["test/playbooks.test.ts", "src/b.ts"]);
  });

  it("fails on a partial parse at level error, or of a file semgrep does not name", () => {
    const failedOn = (error: object) => {
      const out = parseSemgrep(JSON.stringify({ results: [], errors: [error] }));
      expect(out.findings).toEqual([]);
      return out.failed.map((f) => f.target);
    };
    expect(failedOn({ ...SEMGREP_PARTIAL, level: "error" })).toEqual(["test/playbooks.test.ts"]);
    expect(failedOn({ ...SEMGREP_PARTIAL, path: undefined })).toEqual(["a file it does not name"]);
    expect(failedOn({ ...SEMGREP_PARTIAL, path: "" })).toEqual(["a file it does not name"]);
  });

  it("fails on a rule that ran out of time or memory, and says which rule", () => {
    const oom = { ...SEMGREP_TIMEOUT, type: "OutOfMemory", path: "src/big.ts", message: "Out of memory" };
    expect(parseSemgrep(JSON.stringify({ results: [], errors: [SEMGREP_TIMEOUT, oom] })).failed).toEqual([
      { target: "test/admin.test.ts", kind: "Timeout", rule: SEMGREP_TIMEOUT.rule_id, message: `Timeout when running ${SEMGREP_TIMEOUT.rule_id} on test/admin.test.ts:` },
      { target: "src/big.ts", kind: "OutOfMemory", rule: SEMGREP_TIMEOUT.rule_id, message: "Out of memory" },
    ]);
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
    // Two hunks of one file, then another file: each keeps its own list, in order.
    expect([...changedLines("--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n@@ -5,0 +6,2 @@\n--- a/y.ts\n+++ b/y.ts\n@@ -1 +1 @@")]).toEqual([
      ["x.ts", [[1, 1], [6, 7]]],
      ["y.ts", [[1, 1]]],
    ]);
    expect(repoOfRemote("git@github.com:Octo/my.repo.git")).toBe("Octo/my.repo");
    expect(repoOfRemote("https://github.com/o/r")).toBe("o/r");
    expect(repoOfRemote("https://gitlab.com/o/r.git")).toBeUndefined();
  });

  it("finds the changed lines of a file with 200,000 hunks in under 2 seconds", () => {
    const hunks = Array.from({ length: 200_000 }, (_, i) => `@@ -${2 * i + 1} +${2 * i + 1} @@\n-a\n+b`);
    const diff = ["--- a/x.ts", "+++ b/x.ts", ...hunks].join("\n");
    const start = performance.now();
    const ranges = changedLines(diff).get("x.ts");
    expect(performance.now() - start).toBeLessThan(2000);
    expect(ranges?.length).toBe(200_000);
    expect(ranges?.at(-1)).toEqual([399_999, 399_999]);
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
  return { top: "/w", git: (args) => run("git", args) };
}

/** Klyro's copy, whose git is the runner's too, with an empty folder for the commit's files. */
function fakeChecked(run: Runner): () => CheckedRepo {
  return () => ({ git: (args) => run("git", args), fetch: async () => undefined, fetchHistory: async () => ({ branches: 0, tags: 0, pulls: 0 }), historyEnv: {}, withFiles: async (_commit, use) => use(join(await tempDir(), "files")) });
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
      if (rest === "fetch --quiet --prune --no-tags --no-recurse-submodules https://github.com/o/r.git +refs/heads/*:refs/remotes/origin/*") return {};
      if (rest.startsWith("init --quiet --bare") || rest.startsWith("cat-file -e") || rest.startsWith("read-tree") || rest === "ls-files -z" || rest === "checkout-index --all") return {};
      if (rest === "symbolic-ref --short refs/remotes/origin/HEAD") return { stdout: "origin/main\n" };
      if (rest === "rev-parse HEAD") return { stdout: `${HEAD}\n` };
      if (rest === "show-ref --verify --quiet refs/remotes/origin/main") return {};
      if (rest.startsWith("show-ref --verify --quiet")) return { code: 1 };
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
    const record = await runScan({ run, worktree: fakeWorktree(run), checked: fakeChecked(run), semgrepConfig: "p/default", secretStore: new FakeSecretStore(), clock: new FakeClock(Date.UTC(2026, 11, 10)) });
    expect(record).toMatchObject({ repo: "o/r", head: HEAD, base: "origin/main", mergeBase: MB });
    expect(record.tools.map((t) => [t.tool, t.status, t.findings.length])).toEqual([
      ["klyro", "ran", 0],
      ["gitleaks", "ran", 1],
      ["osv-scanner", "not-installed", 0],
      ["semgrep", "ran", 1],
      ["cve-lite", "not-installed", 0],
      ["secret-store", "skipped", 0],
    ]);
    expect(record.tools[2]?.detail).toBe("not installed; brew install osv-scanner");
    expect(record.tools[3]?.findings[0]?.line).toBe(5);
    const gitleaks = calls.find((c) => c.program === "gitleaks" && c.args[0] === "git");
    expect(gitleaks?.args).toContain(`--log-opts=${MB}..${HEAD}`);
    expect(gitleaks?.args).toContain("--redact");
    const semgrep = calls.find((c) => c.program === "semgrep" && c.args[0] === "scan");
    expect(semgrep?.args).toEqual(["scan", "--config", "p/default", "--json", "--quiet", "--metrics", "off", "--timeout", "180", "--timeout-threshold", "1", "--", "src/a.ts"]);
  });

  it("scans dependencies only when a lockfile changed, and records a scanner that fails as an error", async () => {
    const { run, calls } = scanRunner(["src/a.ts", "web/package-lock.json"], {
      gitleaks: (args) => (args[0] === "version" ? {} : { code: 2, stderr: "fatal: bad revision\nmore" }),
      "osv-scanner": (args) => (args[0] === "--version" ? {} : { code: 1, stdout: OSV_JSON }),
      semgrep: (args) => (args[0] === "--version" ? {} : { stdout: "{oops" }),
    });
    const record = await runScan({ run, worktree: fakeWorktree(run), checked: fakeChecked(run), semgrepConfig: "p/default", secretStore: new FakeSecretStore(), clock: new FakeClock(0) });
    expect(record.tools.map((t) => [t.tool, t.status, t.detail])).toEqual([
      ["klyro", "ran", "0 findings"],
      ["gitleaks", "error", "exit 2: fatal: bad revision"],
      ["osv-scanner", "ran", "2 findings"],
      ["semgrep", "error", expect.stringContaining("its output did not parse")],
      ["cve-lite", "not-installed", "not installed; brew install cve-lite-cli or npm install -g cve-lite-cli"],
      ["secret-store", "skipped", "the secret store is empty"],
    ]);
    expect(calls.find((c) => c.program === "osv-scanner" && c.args[0] === "scan")?.args).toEqual(["scan", "source", "--format", "json", "--lockfile=web/package-lock.json"]);
    // Exit 1 says it found something: an empty list then means the output is wrong.
    const odd = scanRunner(["package-lock.json"], { "osv-scanner": (args) => (args[0] === "--version" ? {} : { code: 1, stdout: '{"results":[]}' }) });
    expect((await runScan({ run: odd.run, worktree: fakeWorktree(odd.run), checked: fakeChecked(odd.run), semgrepConfig: "p/default", secretStore: new FakeSecretStore(), clock: new FakeClock(0) })).tools.find((t) => t.tool === "osv-scanner")).toMatchObject({
      status: "error",
      detail: expect.stringContaining("reported vulnerabilities but listed none"),
    });
    const readme = scanRunner(["README.md"], { "osv-scanner": () => ({}) }).run;
    const none = await runScan({ run: readme, worktree: fakeWorktree(readme), checked: fakeChecked(readme), semgrepConfig: "p/default", secretStore: new FakeSecretStore(), clock: new FakeClock(0) });
    expect(none.tools.find((t) => t.tool === "osv-scanner")).toMatchObject({ status: "skipped", detail: "the diff changes no lockfile" });
  });

  it("takes the base as a branch on GitHub, also by its bare name, and says what to pass for any other", async () => {
    const { run } = scanRunner(["src/a.ts"], {});
    const scan = (base: string) => runScan({ run, worktree: fakeWorktree(run), checked: fakeChecked(run), base, semgrepConfig: "p/default", secretStore: new FakeSecretStore(), clock: new FakeClock(0) });
    expect((await scan("main")).base).toBe("origin/main");
    expect((await scan("origin/main")).base).toBe("origin/main");
    for (const base of ["feature", "origin/feature", "--all"]) await expect(scan(base)).rejects.toThrow(`--base must name a branch on GitHub, such as origin/main; "${base}"`);
  });

  it("refuses a worktree with changes that are not committed, since the scan is kept for HEAD", async () => {
    const { run } = scanRunner(["src/a.ts"], {}, { dirty: " M src/a.ts\n" });
    await expect(runScan({ run, worktree: fakeWorktree(run), checked: fakeChecked(run), semgrepConfig: "p/default", secretStore: new FakeSecretStore(), clock: new FakeClock(0) })).rejects.toThrow(/not committed/);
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
    const semgrep = (await runScan({ run: ok.run, worktree: fakeWorktree(ok.run), checked: fakeChecked(ok.run), semgrepConfig: "p/default", secretStore: new FakeSecretStore(), clock: new FakeClock(0) })).tools.find((t) => t.tool === "semgrep");
    // r2 is off the changed lines; r3's file has no hunk read, so it is kept rather than dropped.
    expect(semgrep?.findings.map((f) => f.rule)).toEqual(["r1", "r3"]);
    const broken = JSON.stringify({ results: [], errors: [{ level: "warn", path: "other.ts" }] });
    const bad = scanRunner(["other.ts"], { semgrep: (args) => (args[0] === "--version" ? {} : { stdout: broken }) });
    expect((await runScan({ run: bad.run, worktree: fakeWorktree(bad.run), checked: fakeChecked(bad.run), semgrepConfig: "p/default", secretStore: new FakeSecretStore(), clock: new FakeClock(0) })).tools.find((t) => t.tool === "semgrep")).toMatchObject({
      status: "error",
      detail: expect.stringContaining("could not scan other.ts"),
    });
  });

  /** semgrep's part of a scan where it prints `errors` and no result, on a diff that changes the two files the errors name. */
  async function semgrepOn(...errors: unknown[]) {
    const stdout = JSON.stringify({ results: [], errors });
    const { run } = scanRunner(["test/playbooks.test.ts", "test/admin.test.ts"], { semgrep: (args) => (args[0] === "--version" ? {} : { stdout }) });
    return (await runScan({ run, worktree: fakeWorktree(run), checked: fakeChecked(run), semgrepConfig: "p/default", secretStore: new FakeSecretStore(), clock: new FakeClock(0) })).tools.find((t) => t.tool === "semgrep");
  }

  it("runs with a high finding on a file semgrep read only in part, which needs a disposition", async () => {
    // The diff changes no line of the file the error names: the finding stays all the same.
    const partial = await semgrepOn(SEMGREP_PARTIAL);
    expect(partial).toMatchObject({ status: "ran", detail: "1 finding", findings: [{ rule: "partial-parse", severity: "high", file: "test/playbooks.test.ts" }] });
    if (partial === undefined) throw new Error("semgrep did not run");
    const security = (...entries: unknown[]) => settle({ kind: "security", file: findings(entries), scan: scan([partial]), requiredScanners: ["semgrep"], history: [] });
    expect(security()).toMatchObject({
      state: "failure",
      problems: ["high semgrep partial-parse at test/playbooks.test.ts is not settled; fix it and scan again, or record it with a disposition"],
    });
    const entry = { id: "S1", source: "scanner", tool: "semgrep", rule: "partial-parse", severity: "high", file: "test/playbooks.test.ts", title: "Read only in part" };
    expect(security({ ...entry, disposition: { kind: "declined", reason: "Read every change to the file: only test assertions, nothing for the scan to catch." } }).state).toBe("success");
    expect(security({ ...entry, file: "test/admin.test.ts", disposition: { kind: "declined", reason: "Read every change to the file: only test assertions." } }).state).toBe("failure");
  });

  it("keeps what semgrep found in the other files when it could not parse one, which gets a high finding that needs a disposition", async () => {
    const found = { check_id: "javascript.lang.security.detect-child-process", path: "test/playbooks.test.ts", start: { line: 5 }, extra: { message: "Shell command from input", severity: "ERROR" } };
    const parsed = parseSemgrep(JSON.stringify({ results: [found], errors: [SEMGREP_UNPARSED, SEMGREP_UNPARSED] }));
    expect(parsed.failed).toEqual([]);
    expect(parsed.findings.map((f) => [f.rule, f.severity, f.file, f.line])).toEqual([
      ["javascript.lang.security.detect-child-process", "high", "test/playbooks.test.ts", 5],
      ["not-parsed", "high", "test/admin.test.ts", undefined],
    ]);
    const run = await semgrepOn(SEMGREP_UNPARSED);
    expect(run).toMatchObject({ status: "ran", detail: "1 finding", findings: [{ rule: "not-parsed", file: "test/admin.test.ts" }] });
    if (run === undefined) throw new Error("semgrep did not run");
    const security = (required: readonly ("gitleaks" | "semgrep")[], ...entries: unknown[]) => settle({ kind: "security", file: findings(entries), scan: scan([run]), requiredScanners: required, history: [] });
    expect(security(["gitleaks"])).toMatchObject({
      state: "failure",
      problems: ["high semgrep not-parsed at test/admin.test.ts is not settled; fix it and scan again, or record it with a disposition"],
    });
    const entry = { id: "S1", source: "scanner", tool: "semgrep", rule: "not-parsed", severity: "high", file: "test/admin.test.ts", title: "Not read" };
    const declined = { ...entry, disposition: { kind: "declined", reason: "Read every change to the file: only test assertions, nothing for the scan to catch." } };
    expect(security(["gitleaks"], declined).state).toBe("success");
    // Where the owner requires semgrep, a file it did not read fails the gate whatever the worker says of it.
    expect(security(["gitleaks", "semgrep"], declined)).toMatchObject({
      state: "failure",
      problems: ["semgrep could not parse test/admin.test.ts; it is required (qualityGate.requiredScanners)"],
    });
  });

  it("fails where semgrep could not parse a file it does not name", async () => {
    for (const level of ["warn", "error"]) {
      expect(await semgrepOn({ ...SEMGREP_UNPARSED, path: undefined, level }), level).toMatchObject({
        status: "error",
        detail: expect.stringContaining("it could not scan a file it does not name (Syntax error at line test/admin.test.ts:1)"),
        findings: [],
      });
    }
  });

  it("fails where a semgrep rule ran out of time beside a file it could not parse", async () => {
    expect(await semgrepOn(SEMGREP_UNPARSED, SEMGREP_TIMEOUT)).toMatchObject({ status: "error", findings: [] });
  });

  it("fails on a partial parse of a file semgrep does not name", async () => {
    expect(await semgrepOn({ ...SEMGREP_PARTIAL, path: undefined })).toMatchObject({
      status: "error",
      detail: expect.stringContaining("it could not scan a file it does not name (Syntax error at line test/playbooks.test.ts:580)"),
      findings: [],
    });
  });

  it("fails where a semgrep rule ran out of time, a partial parse beside it or not, and says what to do", async () => {
    expect(await semgrepOn(SEMGREP_PARTIAL, SEMGREP_TIMEOUT)).toMatchObject({
      status: "error",
      detail:
        "it could not scan test/admin.test.ts (rule express-ssrf ran out of time, over 180 s); a busy machine can cause running out of time or memory, so run `klyro check scan` again when fewer sessions run",
    });
  });

  it("says what to do when the whole semgrep run timed out", async () => {
    const { run } = scanRunner(["src/a.ts"], { semgrep: (args) => (args[0] === "--version" ? {} : { code: 124 }) });
    const wholeRun = await runScan({ run, worktree: fakeWorktree(run), checked: fakeChecked(run), semgrepConfig: "p/default", secretStore: new FakeSecretStore(), clock: new FakeClock(0) });
    expect(wholeRun.tools.find((t) => t.tool === "semgrep")).toMatchObject({
      status: "error",
      detail: "timed out after 10 minutes; a busy machine can cause running out of time or memory, so run `klyro check scan` again when fewer sessions run",
    });
  });

  it("fails on a file semgrep gives as an error, not a warning, and says how to see the whole error", async () => {
    const syntax = { level: "error", type: "Syntax error", path: "test/admin.test.ts", message: "Syntax error at line 3\nmore" };
    expect((await semgrepOn(syntax))?.detail).toBe(
      "it could not scan test/admin.test.ts (Syntax error at line 3); run semgrep by hand on test/admin.test.ts, with the config qualityGate.semgrepConfig names, to see the whole error",
    );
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
    expect((await loadScan(paths.stateDir, "o/r", HEAD))?.tools.map((t) => t.status)).toEqual(["ran", "not-installed", "not-installed", "ran", "not-installed", "skipped"]);
    expect(await loadScan(paths.stateDir, "o/r", "b".repeat(40))).toBeUndefined();
  });

  it("prints a finding's text with its control characters escaped", async () => {
    const paths = await tempPaths();
    const finding = { package: "minimist", version: "1.2.0", runnableFixCommand: "npm install minimist@1.2.6\n\u001bx", vulnerabilities: [{ id: "GHSA-1", aliases: [], summary: "a\u001b[31mb", severity: "low" }] };
    const git = scanRunner(["package-lock.json"], {
      gitleaks: (args) => (args[0] === "version" ? {} : { stdout: "[]" }),
      "cve-lite": (args) => ({ stdout: args[0] === "--version" ? "1.51.0" : JSON.stringify({ packageCount: 1, diagnostics: [], findings: [finding] }) }),
    }).run;
    const run: Runner = async (program, args, options) => {
      // Stands in for git writing the commit's files.
      const files = args.includes("checkout-index") ? args.find((a) => a.startsWith("--work-tree="))?.slice("--work-tree=".length) : undefined;
      if (files !== undefined) await writeFile(join(files, "package-lock.json"), "{}");
      return git(program, args, options);
    };
    let output = "";
    const out = (text: string) => {
      output += text;
    };
    const program = buildProgram({ env: {}, paths, run, out, fail: () => undefined, interactive: async () => 0, clock: new FakeClock() });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "check", "scan", "--dir", await worktreeFiles(paths.stateDir)]);
    expect(output).toContain("LOW package-lock.json cve-lite GHSA-1: minimist@1.2.0: GHSA-1 (a\\u001b[31mb); fix: npm install minimist@1.2.6");
    expect(output).not.toContain("\u001b");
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

/** The finding deferred to `issue`, changed by `over`. */
function deferredTo(issue: unknown, over: Record<string, unknown> = {}, reason = "Needs its own ticket, see the brief.") {
  return { ...REVIEW_FINDING, ...over, disposition: { kind: "deferred", reason, issue } };
}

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

  it("takes no entry for a stored secret, whatever it says, and rotated for gitleaks alone", () => {
    const base = { id: "S1", source: "scanner", rule: "r", severity: "critical", file: "k.ts", title: "A secret" };
    const why = "Revoked in the provider's console today.";
    const problems = (finding: object) => parseFindings(JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [finding] })).problems.join("\n");
    const kinds = [{ kind: "rotated", reason: why }, { kind: "declined", reason: why }, { kind: "deferred", reason: why, issue: 4 }, { kind: "fixed", commit: FIX }];
    for (const disposition of kinds) {
      expect(problems({ ...base, tool: "secret-store", disposition })).toContain("klyro secret set");
      expect(problems({ ...base, tool: "semgrep", file: "(file name)", disposition })).toContain("klyro secret set");
    }
    expect(problems({ ...base, tool: "semgrep", disposition: kinds[0] })).toContain("rotated is only for a gitleaks finding");
    expect(problems({ ...base, tool: "gitleaks", disposition: kinds[0] })).toBe("");
  });

  it("shows a deferral to a GitHub number or a Linear id in a code span, in the PR body and in the annotation", () => {
    for (const [issue, shown] of [[45, "#45"], ["ABC-12", "`ABC-12`"], ["abc-12", "`ABC-12`"], [`A${"b".repeat(19)}-1234567890123456`, `\`A${"B".repeat(19)}-1234567890123456\``]] as const) {
      const file = findings([deferredTo(issue)]);
      const block = renderBlock({ kind: "review", file, settlement: settle({ kind: "review", file, requiredScanners: [], history: [] }), head: HEAD });
      const text = `Deferred to ${shown}: Needs its own ticket, see the brief.`;
      expect(block).toContain(text);
      expect(checkRunOutput("review", block, file.findings).annotations[0]?.message).toContain(text);
    }
  });

  it("refuses a follow-up that is neither a number nor an id, without printing it, beside the file's other problems", () => {
    const refused = ["@ABC-12", "[ABC-12](x)", "ABC-12-3", "ABC-12\n", "\u017fBC-12", `${"A".repeat(21)}-1`, `ABC-${"1".repeat(17)}`, "12", "#12", "ABC-0", "ABC-012", "ABC 12", "-12", "https://linear.app/acme/issue/ABC-12", "", 0, -1, 1.5, null, undefined];
    const message = "✖ must be a GitHub issue's number or a Linear issue's id such as ABC-12";
    const { file, problems } = parseFindings(JSON.stringify({ version: 1, reviewedHead: "x", findings: refused.map((issue, i) => deferredTo(issue, { id: `R${i}` })) }));
    expect(file).toBeUndefined();
    // Whole text: one line and its path per value, so no refused value is in it.
    expect(problems.join("\n").split("\n")).toEqual(["✖ must be a full 40-character commit sha", "  → at reviewedHead", ...refused.flatMap((_, i) => [message, `  → at findings[${i}].disposition.issue`])]);
  });

  it("checks a Linear follow-up against the ticket, and takes a number for either tracker", () => {
    const problems = (ticket: string, finding: unknown) => followUpProblems(findings([finding]), parseTicketRef(ticket));
    const linear = "linear:acme:o/r:ABC-7";
    expect(problems(linear, deferredTo("ABC-12"))).toEqual([]);
    for (const ticket of [linear, "o/r#2"]) expect(problems(ticket, deferredTo(45))).toEqual([]);
    for (const id of ["XYZ-12", "ABCD-12", "AB-12"]) expect(problems(linear, deferredTo(id))).toEqual([expect.stringMatching(/^R1: .*own Linear team/)]);
    for (const id of ["ABC-7", "abc-7"]) expect(problems(linear, deferredTo(id))).toEqual([expect.stringMatching(/^R1: ABC-7 is the ticket itself/)]);
    expect(problems("o/r#2", deferredTo("ABC-12"))).toEqual([expect.stringMatching(/^R1: .*give the number of the follow-up's GitHub issue/)]);
  });

  it("refuses a title or a reason that would close the follow-up when the PR merges", () => {
    const problems = (over: Record<string, unknown>, reason?: string) => followUpProblems(findings([deferredTo("ABC-12", over, reason)]), parseTicketRef("linear:acme:o/r:ABC-7"));
    const reword = [expect.stringMatching(/^R1: .*would close ABC-12.*reword it/)];
    expect(problems({}, "We fix ABC-12 in its own PR.")).toEqual(reword);
    expect(problems({ title: "We fix ABC-12 in its own PR." })).toEqual(reword);
    // Closing only as the PR body shows it: a zero-width space becomes a space, and the title's backtick ends the reason's code span.
    expect(problems({ title: "Fixes\u200bABC-12 later" })).toEqual(reword);
    expect(problems({ title: "A stray ` mark" }, "The words ` Fixes ABC-12 ` are quoted.")).toEqual(reword);
    expect(problems({}, "Out of scope here, see ABC-12.")).toEqual([]);
  });

  it("refuses a title or a reason that would link the PR to the follow-up", () => {
    const problems = (over: Record<string, unknown>, reason?: string) => followUpProblems(findings([deferredTo("ABC-12", over, reason)]), parseTicketRef("linear:acme:o/r:ABC-7"));
    const reword = [expect.stringMatching(/^R1: .*would link the PR to ABC-12.*reword it/)];
    for (const words of ["Part of", "Linear issue", "Related to ABC-9 and", "Relates to", "ref", "Refs:", "References", "Contributes to", "Toward", "Towards"]) {
      expect(problems({}, `${words} ABC-12`), words).toEqual(reword);
      expect(problems({ title: `${words} ABC-12` }), words).toEqual(reword);
    }
    expect(problems({ title: "A stray ` mark" }, "The words ` Part of ABC-12 ` are quoted.")).toEqual(reword);
    for (const reason of ["Out of scope here, see ABC-12.", "Part of ABC-9, not of this one.", "It says `part of ABC-12` in code."]) expect(problems({}, reason), reason).toEqual([]);
  });

  it("does not close the follow-up by the words of the deferral itself, or link the PR to it", () => {
    const ticket = parseTicketRef("linear:acme:o/r:ABC-7");
    const file = findings([deferredTo("ABC-12")]);
    const block = renderBlock({ kind: "review", file, settlement: settle({ kind: "review", file, requiredScanners: [], history: [] }), head: HEAD });
    expect(block).toContain("Deferred to `ABC-12`: ");
    expect(trackerClosings(block, ticket)).toEqual([]);
    expect(trackerLinks(block, ticket)).toEqual([]);
    expect(trackerClosings(`${block}\n\nFixes ABC-12\n`, ticket)).toEqual(["ABC-12"]);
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

  it("puts a proof block after the review and before the scenario, whichever is reported first", () => {
    const orders: CheckKind[][] = [
      ["proof", "scenario", "review"],
      ["scenario", "review", "proof"],
      ["review", "proof", "scenario"],
      ["scenario", "proof", "review", "security"],
    ];
    for (const order of orders) {
      const body = order.reduce((b, kind) => upsertQualitySection(b, kind, `### ${kind}`), BODY);
      const at = (kind: CheckKind) => body.indexOf(`### ${kind}`);
      expect(at("review")).toBeLessThan(at("proof"));
      expect(at("proof")).toBeLessThan(at("scenario"));
    }
  });

  it("refuses an end marker before its start marker", () => {
    const stray = "Text <!-- /klyro:review --> then <!-- klyro:review -->";
    expect(() => upsertQualitySection(stray, "review", "### Code review: passed")).toThrow(/<!-- klyro:review --> is out of order\. The PR body must be edited by hand/);
  });

  it("writes each finding on one line with markers, control characters and mentions defused", () => {
    const evil = { ...REVIEW_FINDING, title: "Ping @octocat <!-- /klyro:review --> now\n‮evil", disposition: { kind: "deferred", reason: "Tracked separately, see the follow-up issue.", issue: 45 } };
    const file = findings([evil]);
    const block = renderBlock({ kind: "review", file, settlement: settle({ kind: "review", file, requiredScanners: [], history: [] }), head: HEAD });
    expect(block).toContain("### Code review: passed on aaaaaaa");
    expect(block).toContain("- **R1** high, `src/a.ts:5` (confirmed): Ping @​octocat /klyro:review now evil Deferred to #45: Tracked separately, see the follow-up issue.");
    expect(block).not.toContain("<!--");
    expect(inline("x".repeat(20), 10)).toBe(`${"x".repeat(9)}…`);
    expect(inline("a\u061cb", 10)).toBe("a b");
    // Removing one marker must not join the halves of another, and file paths are cleaned too.
    expect(inline("<!<!---->-- x", 50)).not.toContain("<!--");
    // `--!>` ends a comment as `-->` does, also when removing a marker forms one.
    expect(inline("a --!> b --> c", 50)).toBe("a b c");
    expect(inline("a --<!--!> b", 50)).toBe("a b");
    const pathy = findings([{ ...REVIEW_FINDING, file: "src/<!-- /klyro:review -->a.ts" }]);
    expect(renderBlock({ kind: "review", file: pathy, settlement: settle({ kind: "review", file: pathy, requiredScanners: [], history: [] }), head: HEAD })).not.toContain("<!--");
  });

  const QS = "<!-- klyro:quality -->";
  const QE = "<!-- /klyro:quality -->";
  const start = (kind: CheckKind) => `<!-- klyro:${kind} -->`;
  const end = (kind: CheckKind) => `<!-- /klyro:${kind} -->`;
  const BEFORE = "Adds X.\n\nCloses o/r#2\n\n";
  const AFTER = "\n\n## What existing users lose\n\nNothing.\n";
  const SECTIONED = `${BEFORE}${QS}\n## Security and review\n\n${QE}${AFTER}`;
  const HAND = /The PR body must be edited by hand before reporting again/;

  /** Two reports of one kind into a body with text on both sides of Klyro's section: only the section changes. */
  function twoReports(kind: CheckKind, first: string, second: string): string {
    for (const block of [first, second]) expect(block).not.toContain("<!--");
    const once = upsertQualitySection(SECTIONED, kind, first);
    const twice = upsertQualitySection(once, kind, second);
    expect(twice.slice(0, twice.indexOf(QS))).toBe(BEFORE);
    expect(twice.slice(twice.indexOf(QE) + QE.length)).toBe(AFTER);
    expect(twice.split(end(kind)).length - 1).toBe(1);
    expect(twice).toContain(second.trim());
    return twice;
  }

  const reviewBlock = (list: unknown[]) => {
    const file = findings(list);
    return renderBlock({ kind: "review", file, settlement: settle({ kind: "review", file, requiredScanners: [], history: [] }), head: HEAD });
  };
  const second = reviewBlock([{ ...REVIEW_FINDING, id: "R2", title: "Second round" }]);

  it("keeps a forged end marker in a file path out of the body", () => {
    const path = "src/<`!-- /klyro:review --`>a.ts";
    const first = reviewBlock([{ ...REVIEW_FINDING, file: path }]);
    expect(first).not.toContain("<!--");
    twoReports("review", first, second);
  });

  it("keeps a forged end marker in a finding's title, a declined reason or a scanner rule out of the body", () => {
    const forged = "x <!-- /klyro:review --> y";
    const cases = [
      { ...REVIEW_FINDING, title: forged },
      { ...REVIEW_FINDING, disposition: { kind: "declined", reason: forged } },
      { id: "S1", source: "scanner", tool: "semgrep", rule: forged, severity: "high", file: "src/a.ts", title: "False positive", disposition: { kind: "declined", reason: "Constant list." } },
    ];
    for (const finding of cases) twoReports("review", reviewBlock([finding]), second);
  });

  it("keeps a scanner's detail from forging an end marker", () => {
    const record = scan([...ALL_RAN.slice(0, 2), { tool: "semgrep", status: "ran", detail: end("security"), findings: [] }]);
    const file = findings([]);
    const block = (r: ScanRecord) => renderBlock({ kind: "security", file, settlement: settle({ kind: "security", file, scan: r, requiredScanners: [], history: [] }), head: HEAD, scan: r });
    const first = block(record);
    expect(first).not.toContain("<!--");
    twoReports("security", first, block(scan(ALL_RAN)));
  });

  it("keeps a forged end marker in a proof test path out of the body", () => {
    const head = HEAD;
    const result: ProofResult = { version: 1, head, mergeBase: MB, base: "origin/main", command: ["./zuke", "test"], tests: [], reverted: [], outcome: "proved", runs: { head: { code: 0, timedOut: false, seconds: 1 }, reverted: { code: 1, timedOut: false, seconds: 1 } } };
    const plan = (path: string): ProofPlan => ({ kind: "run", settings: { version: 1, command: ["./zuke", "test"] }, classes: { tests: [{ path, status: "A" }], reverted: [{ path: "src/a.ts", status: "M" }] } });
    const first = renderProofBlock(result, plan("test/<`!-- /klyro:proof --`>a.test.ts"), head);
    expect(first).not.toContain("<!--");
    twoReports("proof", first, renderProofBlock(result, plan("test/a.test.ts"), head));
  });

  it("defuses a block that a renderer did not clean before it is written", () => {
    for (const kind of CHECK_KINDS) {
      const raw = `### ${kind} <!-- /klyro:${kind} --> and <!-- klyro:quality --> x`;
      const once = upsertQualitySection(SECTIONED, kind, raw);
      expect(once.split(end(kind)).length - 1).toBe(1);
      expect(once.split(QS).length - 1).toBe(1);
      const twice = upsertQualitySection(once, kind, "### again");
      expect(twice.slice(0, twice.indexOf(QS))).toBe(BEFORE);
      expect(twice.slice(twice.indexOf(QE) + QE.length)).toBe(AFTER);
    }
  });

  it("defuses a marker formed across two adjacent fields", () => {
    const joined = defuseMarkers(inline("a <!-", 50) + inline("- b -", 50) + "->");
    expect(joined).not.toContain("<!--");
    expect(joined).not.toContain("-->");
  });

  it("refuses a duplicated marker and names it", () => {
    const report = upsertQualitySection(BODY, "review", "### Code review: passed");
    expect(() => upsertQualitySection(`${report}\n${end("review")}`, "review", "x")).toThrow(/<!-- \/klyro:review --> is duplicated 2 times\. The PR body must be edited by hand/);
    expect(() => upsertQualitySection(`${start("security")} ${start("security")}`, "review", "x")).toThrow(/<!-- klyro:security --> is duplicated 2 times/);
    expect(() => upsertQualitySection(`${start("security")} ${start("security")}`, "review", "x")).toThrow(HAND);
  });

  it("refuses an unpaired marker, whatever kind is reported", () => {
    const bodies: [string, string][] = [
      [`Text ${end("review")}`, end("review")],
      [`Text ${start("review")}`, start("review")],
      [`Text ${QS}\n## Security and review`, QS],
    ];
    for (const kind of CHECK_KINDS) {
      for (const [body, marker] of bodies) {
        expect(() => upsertQualitySection(body, kind, "x")).toThrow(`${marker} is unpaired. The PR body must be edited by hand before reporting again.`);
      }
    }
  });

  it("refuses a kind's markers outside the quality section, or out of order", () => {
    const report = upsertQualitySection(BODY, "review", "### Code review: passed");
    const moved = `${report.replace(`${end("review")}\n`, "")}\n## Later\n\nMore.\n${end("review")}\n`;
    expect(() => upsertQualitySection(moved, "review", "x")).toThrow(`${start("review")} is outside the quality section`);
    expect(() => upsertQualitySection(moved, "review", "x")).toThrow(HAND);
    const reversed = `${QS}\n${end("review")}\n${start("review")}\n${QE}`;
    expect(() => upsertQualitySection(reversed, "review", "x")).toThrow(`${start("review")} is out of order`);
    expect(() => upsertQualitySection(`Text\n${start("review")}\nx\n${end("review")}`, "review", "x")).toThrow(`${start("review")} is outside the quality section. The PR body must be edited by hand`);
  });

  it("refuses two kinds' blocks that overlap or nest", () => {
    const overlapping = [QS, start("review"), start("security"), end("review"), end("security"), QE].join("\n");
    const nested = [QS, start("review"), start("security"), end("security"), end("review"), QE].join("\n");
    for (const body of [overlapping, nested]) {
      for (const kind of ["review", "security"] as const) {
        expect(() => upsertQualitySection(body, kind, "x")).toThrow(/<!-- klyro:\w+ --> is overlapping <!-- klyro:\w+ -->\. The PR body must be edited by hand/);
      }
    }
  });

  it("never writes a body it would refuse on the next report", () => {
    const orders: CheckKind[][] = [
      ["proof", "scenario", "review"],
      ["scenario", "review", "proof"],
      ["review", "proof", "scenario"],
      ["scenario", "proof", "review", "security"],
    ];
    for (const shown of orders) {
      // All four kinds in each order: the ones the ordering test leaves out are reported last.
      const order = [...shown, ...CHECK_KINDS.filter((k) => !shown.includes(k))];
      const round = (from: string, label: string) => order.reduce((b, kind) => upsertQualitySection(b, kind, `### ${kind} ${label}`), from);
      const again = round(round(BODY, "one"), "two");
      expect(order).toHaveLength(4);
      for (const kind of order) expect(again).toContain(`### ${kind} two`);
      expect(again).not.toContain(" one");
    }
  });
});

/** How Klyro's copy answers the proof report's git reads. */
interface ProofGit {
  /** The settings at the merge base; null: none there. */
  settings?: string | null;
  /** `git diff --raw -z` output between the merge base and the head. */
  diff?: string;
  /** A failed `git diff`. */
  diffCode?: number;
  mergeBase?: string;
}

const PROOF_SETTINGS_TEXT = JSON.stringify({ version: 1, command: ["./zuke", "test"] });

/** `git diff --raw -z --no-renames` output for these changes. */
const rawDiff = (changes: [string, string][]) => changes.map(([status, path]) => `:100644 100644 ${"0".repeat(40)} ${"1".repeat(40)} ${status}\0${path}\0`).join("");

const CODE_AND_TEST = rawDiff([
  ["M", "src/a.ts"],
  ["A", "test/a.test.ts"],
]);

function proofGit(p: ProofGit, command: readonly string[]): Partial<RunResult> | undefined {
  if (command[0] === "merge-base") return { stdout: `${p.mergeBase ?? MB}\n` };
  if (command[0] === "ls-tree") return { stdout: p.settings === null ? "" : `100644 blob ${"e".repeat(40)}\t.klyro/proof.json\0` };
  if (command[0] === "cat-file" && command[1] === "blob") return { stdout: p.settings ?? PROOF_SETTINGS_TEXT };
  if (command[0] === "diff" && command[1] === "--raw") return p.diffCode !== undefined ? { code: p.diffCode, stderr: "fatal: bad object" } : { stdout: p.diff ?? CODE_AND_TEST };
  return undefined;
}

const RUN_OK = { code: 0, timedOut: false, seconds: 3 };
const RUN_FAILED = { code: 1, timedOut: false, seconds: 4 };
const RUN_TIMED_OUT = { code: 143, timedOut: true, seconds: 600 };

/** A result `klyro prove` writes for CODE_AND_TEST when the test fails without the change. */
const PROVED = {
  version: 1,
  head: HEAD,
  mergeBase: MB,
  base: "origin/main",
  command: ["./zuke", "test"],
  tests: ["test/a.test.ts"],
  reverted: ["src/a.ts"],
  outcome: "proved",
  reason: "`./zuke test` passes at the head and fails without the change (1 file reverted)",
  runs: { head: RUN_OK, reverted: RUN_FAILED },
};

describe("cutQualitySection", () => {
  const [START, END] = ["<!-- klyro:quality -->", "<!-- /klyro:quality -->"];

  it("gives the text before, the section and the text after, as they are", () => {
    expect(cutQualitySection(`a \n${START}\nx\n${END}\r\n b`)).toEqual({ before: "a \n", section: `${START}\nx\n${END}`, after: "\r\n b" });
    expect(cutQualitySection(`${START}${END}`)).toEqual({ before: "", section: `${START}${END}`, after: "" });
  });

  it.each([
    ["no marker", "a"],
    ["a start only", `a ${START} b`],
    ["an end only", `a ${END} b`],
    ["an end before the start", `${END} a ${START}`],
  ])("gives nothing for a body with %s", (_, body) => {
    expect(cutQualitySection(body)).toBeUndefined();
  });

  it("ends at the first end marker, and does not judge the markers inside", () => {
    const section = `${START}${START}<!-- klyro:review -->${END}`;
    expect(cutQualitySection(`${END}a${section}b${END}`)).toEqual({ before: `${END}a`, section, after: `b${END}` });
  });
});

describe("hasRollbackSection", () => {
  const OPEN = "<!" + "--";
  const CLOSE = "--" + ">";
  const FENCE = "```";
  const lines = (...l: string[]) => l.join("\n");

  it("finds a level 2 Rollback heading with text, fenced text included", () => {
    expect(hasRollbackSection("## Rollback\n\nRevert, then run x.")).toBe(true);
    expect(hasRollbackSection(lines("## rollback ##", "", FENCE, "x", FENCE))).toBe(true);
    expect(hasRollbackSection(lines("## Rollback", "", "### Steps"))).toBe(true);
  });

  it("refuses a section with no text, a fenced heading, and a level 3 heading", () => {
    expect(hasRollbackSection("## Rollback\n\n## Next\n\ntext")).toBe(false);
    expect(hasRollbackSection("## Rollback\n\n# Next\n\ntext")).toBe(false);
    expect(hasRollbackSection(lines(FENCE, "## Rollback", "", "text", FENCE))).toBe(false);
    expect(hasRollbackSection("### Rollback\n\ntext")).toBe(false);
    expect(hasRollbackSection("")).toBe(false);
  });

  it("leaves out Klyro's quality section", () => {
    const body = lines("Intro", "<!-- klyro:quality -->", "## Rollback", "", "text", "<!-- /klyro:quality -->");
    expect(hasRollbackSection(body)).toBe(false);
  });

  it("leaves out HTML comments as GitHub reads them", () => {
    expect(hasRollbackSection(lines(OPEN, "## Rollback", "", "text", CLOSE))).toBe(false);
    expect(hasRollbackSection(lines(`${OPEN} note ${CLOSE}`, "## Rollback", "", "text"))).toBe(true);
    // A fence line inside a comment opens nothing: the second comment hides the heading.
    expect(hasRollbackSection(lines(OPEN, FENCE, CLOSE, OPEN, FENCE, "## Rollback", "", "steps", CLOSE, FENCE))).toBe(false);
    // An opener inside inline code opens nothing: the heading sits inside the fence.
    expect(hasRollbackSection(lines(`Use \`${OPEN}\` here`, FENCE, CLOSE, "## Rollback", "text", FENCE))).toBe(false);
    expect(hasRollbackSection(lines("## Rollback", "", `Use \`${OPEN}\` with care.`))).toBe(true);
    // Text after a one-line comment's closer stays.
    expect(hasRollbackSection(lines("## Rollback", "", `${OPEN} hidden ${CLOSE} steps`))).toBe(true);
    expect(hasRollbackSection(lines("## Rollback", "", `${OPEN} hidden ${CLOSE}`))).toBe(false);
    // An opener with no closer drops the rest of the body.
    expect(hasRollbackSection(lines(OPEN, "## Rollback", "", "text"))).toBe(false);
  });

  it("leaves out raw-HTML blocks", () => {
    expect(hasRollbackSection(lines("<script>", "## Rollback", "", "steps", "</script>"))).toBe(false);
    expect(hasRollbackSection(lines("<PRE>", "## Rollback", "", "steps"))).toBe(false);
    expect(hasRollbackSection(lines("<style>", "</STYLE>", "## Rollback", "", "steps"))).toBe(true);
    // Only the tag name itself opens a block, as in CommonMark.
    expect(hasRollbackSection(lines("<preview>", "## Rollback", "", "steps"))).toBe(true);
  });

  it("ends a section at a setext heading, which counts as no text", () => {
    expect(hasRollbackSection("## Rollback\nNext\n---")).toBe(false);
    expect(hasRollbackSection("## Rollback\nNext\n===")).toBe(false);
    expect(hasRollbackSection("Rollback\n---\n\nsteps")).toBe(true);
    expect(hasRollbackSection("## Rollback\n\nsteps\n\nNext\n---")).toBe(true);
    // After a list item or a quote, the line is a thematic break, not a setext underline.
    expect(hasRollbackSection("## Rollback\n- revert\n---")).toBe(true);
    // Every line of the paragraph above the underline is part of the heading.
    expect(hasRollbackSection("## Rollback\nNext\nsteps\n---")).toBe(false);
    expect(hasRollbackSection("## Rollback\n\nsteps\n\nNext\nthing\n===")).toBe(true);
    expect(hasRollbackSection("Roll\nback\n---\n\nsteps")).toBe(false);
    expect(hasRollbackSection("## Rollback\n> revert\n---")).toBe(true);
  });

  it("reads a heading's text without its closing hashes, and a long crafted line in linear time", () => {
    expect(hasRollbackSection("## Rollback #\n\nsteps")).toBe(true);
    expect(hasRollbackSection("##\tROLLBACK\t##  \n\nsteps")).toBe(true);
    expect(hasRollbackSection("##Rollback\n\nsteps")).toBe(false);
    // A heading line holding a line separator or a lone carriage return is still a heading.
    expect(hasRollbackSection("## Rollback\n## Next\u2028\n\ntext")).toBe(false);
    expect(hasRollbackSection("## Rollback\n## Next\r")).toBe(false);
    // A lone carriage return ends a line, so the heading after it ends the empty section.
    expect(hasRollbackSection("## Rollback\n\r## Next\n\nx")).toBe(false);
    expect(hasRollbackSection("## Rollback\r\rsteps")).toBe(true);
    expect(hasRollbackSection("## Rollback\u2029\n\nsteps")).toBe(true);
    // A backtracking heading match would take far longer than the test timeout on this line.
    expect(hasRollbackSection(`## a${" ".repeat(100_000)}\rb\n## Rollback\n\nsteps`)).toBe(true);
  });
});

describe("klyro check report", () => {
  async function world(options: { localHead?: string; issue?: string; dirty?: string; hidden?: string; proof?: ProofGit; differing?: Partial<RunResult>; body?: string; home?: string; env?: Record<string, string>; secretStore?: SecretStore } = {}) {
    const gh = new FakeGitHub();
    // Never the owner's own home: the protected-path checks read it.
    const home = options.home ?? (await tempDir());
    gh.addIssue("o/r#2", { body: options.issue ?? "" });
    gh.addPull("o/r#10", { closes: ["o/r#2"], gate: "none", body: options.body ?? "Adds X.\n\nCloses o/r#2\n\n## What existing users lose\n\nNothing." });
    const paths = await tempPaths();
    const dir = await tempDir();
    const { run: fake, calls } = fakeRunner((program, args) => {
      if (program !== "git") return undefined;
      const command = gitCommand(args);
      const proofAnswer = options.proof !== undefined ? proofGit(options.proof, command) : undefined;
      if (proofAnswer !== undefined) return proofAnswer;
      // Klyro's clone has an empty config.
      if (args[0] === "config") return {};
      if (command[0] === "rev-parse") return { stdout: `${options.localHead ?? HEAD}\n` };
      if (command[0] === "merge-base") return {};
      // The files between the two commits of the scan.
      if (command.join(" ") === `diff --name-only --no-renames -z ${MB} ${HEAD}`) return options.differing ?? { stdout: "src/a.ts\0" };
      // Klyro's copy, fetched from GitHub.
      if (["init", "fetch", "cat-file"].includes(command[0] ?? "")) return {};
      if (command[0] === "ls-files") return { stdout: options.hidden ?? "H src/a.ts\0" };
      if (args.includes("status")) return { stdout: options.dirty ?? "" };
      return { code: 1 };
    });
    /** Each git call with the git folder it ran in. */
    const gitDirs: { command: string[]; gitDir: string | undefined }[] = [];
    const run: Runner = (program, args, runOptions) => {
      if (program === "git") gitDirs.push({ command: gitCommand(args), gitDir: runOptions?.env?.GIT_DIR ?? args.find((a) => a.startsWith("--git-dir="))?.slice("--git-dir=".length) });
      return fake(program, args, runOptions);
    };
    let output = "";
    let failed = false;
    const clock = new FakeClock();
    const klyro = async (...argv: string[]) => {
      output = "";
      failed = false;
      const program = buildProgram({
        env: { GITHUB_TOKEN: "t", KLYRO_REF: "o/r#2", ...options.env },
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
        clock,
        home,
        secretStore: options.secretStore ?? new FakeSecretStore(),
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
    const proofFile = async (over: Record<string, unknown> = {}) => {
      const path = join(dir, `p-${Math.random().toString(16).slice(2)}.json`);
      await writeFile(path, JSON.stringify({ ...PROVED, ...over }));
      return path;
    };
    const proof = (path: string) => report("proof", path);
    /** Keeps what the clerk would have read for o/r#2 now: o/r#10 as the fake has it, changed by `over`. */
    const clerkRead = (over: Partial<CachedPull> = {}) => {
      const pull = gh.pulls[0];
      if (pull === undefined) throw new Error("no pull");
      const ref = parseChangeRef(`${pull.owner}/${pull.repo}#${pull.number}`);
      const cached: CachedPull = { ref, url: `https://github.com/${pull.owner}/${pull.repo}/pull/${pull.number}`, state: "open", headSha: pull.headRefOid, headRef: pull.headRefName, author: pull.author, baseRef: pull.baseRefName, ...over };
      return putLinked(paths.cacheDir, parseTicketRef("o/r#2"), [cached], clock.now());
    };
    return { gh, paths, calls, gitDirs, report, file, scenario, scenarioFile, proofFile, proof, home, dir, worktree, clock, clerkRead, printed: () => output };
  }

  describe("with the clerk's read of the last 2 minutes", () => {
    const linkedReads = (gh: FakeGitHub) => gh.requests.filter((r) => r.operation === "KlyroPullDetails").length;
    const pullReads = (gh: FakeGitHub) => gh.requests.filter((r) => r.path?.startsWith("/repos/") === true && r.path.includes("/pulls")).map((r) => `${r.method} ${r.path}`);
    const security = async (w: Awaited<ReturnType<typeof world>>) => {
      await saveScan(w.paths.stateDir, scan(ALL_RAN));
      return w.report("security", await w.file([REVIEW_FINDING]));
    };

    it("reads no linked PRs, and reads the PR only before the body write", async () => {
      const w = await world();
      await w.clerkRead();
      w.clock.advance(LINKED_CACHE_MS - 1);
      const result = await security(w);
      expect(result).toEqual({ output: expect.stringContaining("klyro/security is success on o/r#10 at aaaaaaa"), failed: false });
      expect(linkedReads(w.gh)).toBe(0);
      expect(pullReads(w.gh)).toEqual(["GET /repos/o/r/pulls/10", "PATCH /repos/o/r/pulls/10"]);
    });

    it("reads the linked PRs once it is 2 minutes and 1 ms old", async () => {
      const w = await world();
      await w.clerkRead();
      w.clock.advance(LINKED_CACHE_MS + 1);
      expect((await security(w)).failed).toBe(false);
      expect(linkedReads(w.gh)).toBe(1);
    });

    it("reads the linked PRs when the worktree is at another head, and refuses as today", async () => {
      const w = await world({ localHead: "c".repeat(40) });
      await w.clerkRead();
      await expect(security(w)).rejects.toThrow(/this worktree is at ccccccc but o\/r#10 is at aaaaaaa/);
      expect(linkedReads(w.gh)).toBe(1);
    });

    it("reads the linked PRs when the cached head is not the worktree's", async () => {
      const w = await world();
      await w.clerkRead({ headSha: "c".repeat(40) });
      expect((await security(w)).failed).toBe(false);
      expect(linkedReads(w.gh)).toBe(1);
    });

    it("does not use a cached PR by another author", async () => {
      const w = await world();
      await w.clerkRead({ author: "mallory" });
      expect((await security(w)).failed).toBe(false);
      expect(linkedReads(w.gh)).toBe(1);
    });

    it("does not use a cached PR in another repo than the ticket's", async () => {
      const w = await world();
      await w.clerkRead({ ref: parseChangeRef("x/y#10"), url: "https://github.com/x/y/pull/10" });
      expect((await security(w)).failed).toBe(false);
      expect(linkedReads(w.gh)).toBe(1);
      expect(pullReads(w.gh)).not.toContain("GET /repos/x/y/pulls/10");
    });

    it("refuses a PR retargeted since the clerk's read, before the body write", async () => {
      const w = await world();
      await w.clerkRead();
      const pull = w.gh.pulls[0];
      if (pull === undefined) throw new Error("no pull");
      pull.baseRefName = "release";
      const before = pull.body;
      await expect(security(w)).rejects.toThrow("o/r#10 was retargeted to release meanwhile; report again");
      expect(pull.body).toBe(before);
      expect(w.gh.statuses).toEqual([]);
    });

    it("refuses a PR closed or merged since the clerk's read, before the body write", async () => {
      for (const state of ["CLOSED", "MERGED"] as const) {
        const w = await world();
        await w.clerkRead();
        const pull = w.gh.pulls[0];
        if (pull === undefined) throw new Error("no pull");
        pull.state = state;
        const before = pull.body;
        await expect(security(w)).rejects.toThrow(`o/r#10 was ${state.toLowerCase()} meanwhile; nothing was reported`);
        expect(pull.body).toBe(before);
        expect(w.gh.statuses).toEqual([]);
      }
    });

    it("still refuses a head that moved after the clerk's read, with today's message", async () => {
      const w = await world();
      await w.clerkRead();
      const pull = w.gh.pulls[0];
      if (pull === undefined) throw new Error("no pull");
      pull.headRefOid = "e".repeat(40);
      const before = pull.body;
      await expect(security(w)).rejects.toThrow("o/r#10 got a new push meanwhile (eeeeeee); check and report that head");
      expect(pull.body).toBe(before);
      expect(w.gh.statuses).toEqual([]);
    });

    it("is not used by a scenario report", async () => {
      const w = await world({ issue: briefWith(SCENARIO) });
      await w.clerkRead();
      expect((await w.scenario(await w.scenarioFile([PASSED]))).failed).toBe(false);
      expect(linkedReads(w.gh)).toBe(1);
    });
  });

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

  describe("the --file it reads", () => {
    const MARKER = "MARKER-7f3c9e-secret";
    const PROTECTED = /is a protected Klyro or credential path; klyro check reads only the worker's own files/;

    /** Runs the report and returns its error and output, which must not hold the marker. */
    async function refusal(w: Awaited<ReturnType<typeof world>>, kind: string, path: string): Promise<string> {
      let message = "";
      try {
        await w.report(kind, path);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(MARKER);
      expect(w.gh.requests).toEqual([]);
      expect(w.gh.statuses).toEqual([]);
      return message;
    }

    async function plant(path: string): Promise<string> {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `{"${MARKER}": "${MARKER}"`);
      return path;
    }

    it("refuses Klyro's secrets, the config folder and credentials, for every kind, before reading a byte", async () => {
      const w = await world();
      const { stateDir, configDir } = w.paths;
      const secrets = [
        join(stateDir, "passkey.json"),
        join(stateDir, "decisions", "d-1.json"),
        join(stateDir, "remote-keys.json"),
        join(stateDir, "clerk.json"),
        join(stateDir, "misuse.json"),
        join(stateDir, "secrets-audit.jsonl"),
        join(stateDir, "codex-home", "auth.json"),
        join(configDir, "config.json"),
        join(w.home, ".ssh", "id_x"),
      ];
      for (const path of secrets) expect(await refusal(w, "security", await plant(path))).toMatch(PROTECTED);
      for (const kind of ["scenario", "proof", "review"]) expect(await refusal(w, kind, join(stateDir, "passkey.json"))).toMatch(PROTECTED);
    });

    it("refuses a recorded credential file by both its names, whatever the caller's variable says", async () => {
      const real = join(await tempDir(), "codex");
      const auth = await plant(join(real, "auth.json"));
      const link = join(await tempDir(), "link");
      await symlink(real, link, "dir");
      for (const env of [undefined, { CODEX_HOME: "" }, { CODEX_HOME: "/klyro-test/other" }]) {
        const w = await world(env === undefined ? {} : { env });
        await recordCredentialFiles(w.paths.stateDir, { CODEX_HOME: link });
        for (const path of [auth, join(link, "auth.json")]) expect(await refusal(w, "security", path)).toMatch(PROTECTED);
      }
    });

    it("refuses the files with the sessions' proxy tokens, in the home folder and in a recorded config folder, also behind a link", async () => {
      const w = await world();
      const real = join(await tempDir(), "claude");
      await mkdir(real);
      const link = join(await tempDir(), "link");
      await symlink(real, link, "dir");
      const planted = await plant(join(real, "session-env", "s", "hook.sh"));
      await recordCredentialFiles(w.paths.stateDir, { CLAUDE_CONFIG_DIR: link });
      const own = await plant(join(w.home, ".claude", "session-env", "s", "hook.sh"));
      for (const path of [own, planted, join(link, "session-env", "s", "hook.sh")]) expect(await refusal(w, "security", path)).toMatch(PROTECTED);
    });

    it("refuses every file while the record of credential files is damaged", async () => {
      const w = await world();
      await plant(credentialFilesFile(w.paths.stateDir));
      expect(await refusal(w, "security", await w.file([]))).toMatch(/credential-files\.json is not a list of credential files; delete it/);
    });

    it("refuses a symlink to a secret, and a credential folder reached through its real path", async () => {
      const w = await world();
      const passkey = await plant(join(w.paths.stateDir, "passkey.json"));
      const link = join(w.worktree, "findings.json");
      await symlink(passkey, link);
      expect(await refusal(w, "security", link)).toMatch(PROTECTED);

      const dotfiles = join(w.home, "dotfiles", "ssh");
      const key = await plant(join(dotfiles, "id_x"));
      await symlink(dotfiles, join(w.home, ".ssh"));
      expect(await refusal(w, "security", key)).toMatch(PROTECTED);
    });

    it("refuses a hard link, a folder and a file over 1 MiB", async () => {
      const w = await world();
      const original = await plant(join(w.dir, "original.json"));
      const hard = join(w.worktree, "hard.json");
      await link(original, hard);
      expect(await refusal(w, "security", hard)).toMatch(/has other hard links/);
      const folder = join(w.worktree, "folder");
      await mkdir(folder);
      expect(await refusal(w, "security", folder)).toMatch(/is not a regular file/);
      const big = join(w.worktree, "big.json");
      await writeFile(big, `${"x".repeat(1024 * 1024)}${MARKER}`);
      expect(await refusal(w, "security", big)).toMatch(/is over 1 MiB/);
    });

    it("refuses a FIFO at once instead of waiting on it", async () => {
      const w = await world();
      const fifo = join(w.worktree, "fifo.json");
      expect((await runProcess("mkfifo", [fifo])).code).toBe(0);
      // Only the report is timed: a read that waited on the FIFO would never return.
      expect(await rejectionWithin(w.report("security", fifo), 1000)).toMatch(/is not a regular file/);
    });

    it("refuses a secret named in other letter case on a case-insensitive Mac volume", async (context) => {
      if (process.platform !== "darwin") return context.skip();
      const probe = await tempDir();
      await writeFile(join(probe, "Probe"), "");
      const insensitive = await access(join(probe, "probe")).then(
        () => true,
        () => false,
      );
      if (!insensitive) return context.skip();
      const w = await world();
      await plant(join(w.paths.stateDir, "passkey.json"));
      const state = w.paths.stateDir;
      const at = state.length - 1;
      const flipped = state.slice(0, at) + (state[at] === state[at]?.toUpperCase() ? state[at]?.toLowerCase() : state[at]?.toUpperCase());
      expect(flipped).not.toBe(state);
      expect(await refusal(w, "security", join(flipped, "passkey.json"))).toMatch(PROTECTED);
    });

    it("never prints a file's text in a parse or schema error", async () => {
      const w = await world();
      // Short enough that JSON.parse quotes the whole text, and so would the old error.
      const short = "MK7Q";
      const malformed = join(w.worktree, "malformed.json");
      await writeFile(malformed, `{"a": ${short}}`);
      const badEnum = join(w.worktree, "enum.json");
      await writeFile(badEnum, JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [{ ...REVIEW_FINDING, severity: short }] }));
      // zod's own text names an unrecognized key; none is named, plain or not.
      const unknownKey = join(w.worktree, "key.json");
      await writeFile(unknownKey, JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [], [`${short} secret`]: 1 }));
      const plainKey = join(w.worktree, "plain-key.json");
      await writeFile(plainKey, JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [], [`${short}secret`]: 1, [`${short}more`]: 2 }));
      for (const [kind, path, expected] of [
        ["security", malformed, /not valid JSON/],
        ["security", badEnum, /findings\[0\]\.severity/],
        ["security", unknownKey, /1 extra key the schema does not allow/],
        ["security", plainKey, /2 extra keys the schema does not allow/],
        ["scenario", malformed, /not valid JSON/],
        ["proof", malformed, /not valid JSON/],
      ] as const) {
        const result = await w.report(kind, path);
        expect(result.failed).toBe(true);
        expect(result.output).toMatch(expected);
        expect(result.output).not.toContain(short);
      }
      expect(w.gh.statuses).toEqual([]);
    });

    it("still reads a valid findings file in the worktree", async () => {
      const w = await world();
      await saveScan(w.paths.stateDir, scan(ALL_RAN));
      const path = join(w.worktree, "security.json");
      await writeFile(path, JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [REVIEW_FINDING] }));
      expect((await w.report("security", path)).failed).toBe(false);
      expect(w.gh.statuses.map((s) => [s.context, s.state])).toEqual([["klyro/security", "success"]]);
    });
  });

  it("refuses a PR body with a duplicated or misplaced marker and writes nothing", async () => {
    const section = "<!-- klyro:quality -->\n## Security and review\n\n<!-- klyro:review -->\n### Code review: passed\n<!-- /klyro:review -->\n<!-- /klyro:quality -->";
    const bodies: [string, RegExp][] = [
      [`Adds X.\n\nCloses o/r#2\n\n${section}\n<!-- /klyro:review -->\n\n## What existing users lose\n\nNothing.`, /<!-- \/klyro:review --> is duplicated 2 times\. The PR body must be edited by hand/],
      [`Adds X.\n\nCloses o/r#2\n\n${section.replace("<!-- /klyro:review -->\n", "")}\n\n## What existing users lose\n\nNothing.\n<!-- /klyro:review -->`, /<!-- klyro:review --> is outside the quality section\. The PR body must be edited by hand/],
    ];
    for (const [body, error] of bodies) {
      const w = await world({ body });
      await expect(w.report("review", await w.file([]))).rejects.toThrow(error);
      expect(w.gh.pulls[0]?.body).toBe(body);
      expect(w.gh.statuses).toEqual([]);
    }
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

  it("refuses a Linear follow-up that does not fit the ticket before it asks the host or git anything", async () => {
    const linear = await world({ env: { KLYRO_REF: "linear:acme:o/r:ABC-7" } });
    const github = await world();
    for (const kind of ["security", "review"]) {
      for (const [w, list, expected] of [
        [linear, [deferredTo("XYZ-12"), deferredTo("abc-7", { id: "R2" })], [/^R1: XYZ-12 /m, /^R2: ABC-7 is the ticket itself/m]],
        [linear, [deferredTo("ABCD-12")], [/^R1: ABCD-12 /m]],
        [linear, [deferredTo("ABC-12", {}, "We fix ABC-12 in its own PR.")], [/^R1: .*reword it/m]],
        [linear, [deferredTo("ABC-12", {}, "Part of ABC-12")], [/^R1: .*would link the PR to ABC-12/m]],
        [github, [deferredTo("ABC-12")], [/^R1: .*give the number of the follow-up's GitHub issue/m]],
      ] as const) {
        const result = await w.report(kind, await w.file([...list]));
        expect(result.failed).toBe(true);
        expect(result.output).toContain(`defers findings to follow-ups that do not fit ${w === linear ? "linear:acme:o/r:ABC-7" : "o/r#2"}; nothing was reported:`);
        expect(result.output).not.toContain("is not a valid findings file");
        for (const text of expected) expect(result.output).toMatch(text);
        expect(w.gh.requests).toEqual([]);
        expect(w.gh.statuses).toEqual([]);
        expect(w.calls).toEqual([]);
      }
    }
  });

  it("lets a fitting Linear follow-up past the check, up to the first request to the host", async () => {
    const w = await world({ env: { KLYRO_REF: "linear:acme:o/r:ABC-7" } });
    const path = await w.file([deferredTo("ABC-12")]);
    // Past the check it signs in to the host; it stops at the Linear settings, which this world has none of.
    await expect(w.report("review", path)).rejects.toThrow(/Linear tickets need providers\.tracker/);
    expect(w.gh.requests.length).toBeGreaterThan(0);
    expect(w.printed()).toBe("");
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
    expect(gitCommand(fetched)).toEqual(["fetch", "--quiet", "--prune", "--no-tags", "--no-recurse-submodules", "https://github.com/o/r.git", "+refs/heads/*:refs/remotes/origin/*"]);
    for (const option of ["protocol.allow=never", "core.hooksPath=/dev/null", "core.askPass=", "credential.helper="]) expect(fetched).toContain(option);
    // Into Klyro's copy, not the worktree's git folder.
    expect(fetched.some((a) => a.startsWith("--git-dir="))).toBe(false);
  });

  const SCENARIO = "1. Run `klyro x`. It prints y.";
  /** A brief with `line` before its first section, such as `risk: high`. */
  const briefLine = (line: string) =>
    `<!-- klyro:brief -->\n${line}\n\n## Goal\n\nG\n\n## Acceptance\n\n- a\n\n## Out of scope\n\nNone.\n\n## Accepted edge cases\n\nNone.\n<!-- /klyro:brief -->`;
  const PR_BODY = "Adds X.\n\nCloses o/r#2\n\n## What existing users lose\n\nNothing.";

  it("fails the review of a risk: high brief until the PR body has a ## Rollback section", async () => {
    const w = await world({ issue: briefLine("risk: high") });
    const missing = await w.report("review", await w.file([]));
    expect(missing.failed).toBe(true);
    expect(missing.output).toContain("## Rollback");
    expect(missing.output).toContain('  open: the brief says risk: high; add a "## Rollback" section');
    expect(w.gh.statuses.map((s) => [s.context, s.state])).toEqual([["klyro/review", "failure"]]);
    expect((w.gh.statuses[0]?.description ?? "").startsWith('the brief says risk: high; add a "## Rollback" section')).toBe(true);
    expect(w.gh.pulls[0]?.body).toContain("- Open: the brief says risk: high");
    const fixed = await world({ issue: briefLine("risk: high"), body: `${PR_BODY}\n\n## Rollback\n\nRevert, then run x down.` });
    expect((await fixed.report("review", await fixed.file([]))).failed).toBe(false);
    expect(fixed.gh.statuses.map((s) => [s.context, s.state])).toEqual([["klyro/review", "success"]]);
  });

  it("never reads the brief for security, and passes the review of a ticket with no brief the owner last edited", async () => {
    const w = await world({ issue: briefLine("risk: high") });
    await saveScan(w.paths.stateDir, scan(ALL_RAN));
    expect((await w.report("security", await w.file([]))).failed).toBe(false);
    expect(w.gh.statuses.map((s) => [s.context, s.state])).toEqual([["klyro/security", "success"]]);
    w.gh.issue("o/r#2").lastEditedBy = "mallory";
    w.gh.issue("o/r#2").body = briefLine("risk: SECRET-MARKER");
    expect((await w.report("security", await w.file([]))).failed).toBe(false);
    const plain = await world({ issue: "text" });
    plain.gh.issue("o/r#2").lastEditedBy = "owner";
    expect((await plain.report("review", await plain.file([]))).failed).toBe(false);
    expect(plain.gh.statuses.map((s) => [s.context, s.state])).toEqual([["klyro/review", "success"]]);
  });

  it("refuses the review, writing nothing, for a brief that cannot be read or that someone else last edited or removed", async () => {
    const refused = async (issue: string, editor: string | undefined, error: RegExp) => {
      const w = await world({ issue });
      if (editor !== undefined) w.gh.issue("o/r#2").lastEditedBy = editor;
      await expect(w.report("review", await w.file([]))).rejects.toThrow(error);
      expect(w.gh.statuses).toEqual([]);
      expect(w.gh.pulls[0]?.body).toBe(PR_BODY);
    };
    await refused(briefLine("risk: high"), "mallory", /someone other than the owner last edited/);
    await refused(briefLine("risk: SECRET-MARKER"), undefined, /has a brief that cannot be read/);
    await refused("text", "mallory", /someone other than the owner last edited o\/r#2/);
    await refused(briefWith(), "mallory", /someone other than the owner last edited/);
  });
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
    // A change git status is told not to look for: skip-worktree, and assume-unchanged (a lowercase tag).
    await refused({ issue, hidden: "H src/a.ts\0S src/b.ts\0" }, /not to look at src\/b\.ts on disk/);
    await refused({ issue, hidden: "h src/a.ts\0" }, /not to look at src\/a\.ts on disk/);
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

  const statusesOf = (w: { gh: FakeGitHub }) => w.gh.statuses.map((s) => [s.sha, s.context, s.state, s.description]);

  it("records a proved result as klyro/proof, between the review and the scenario blocks", async () => {
    const start = "Adds X.\n\nCloses o/r#2";
    const body = upsertQualitySection(upsertQualitySection(start, "scenario", "### Scenario: passed"), "review", "### Code review: passed");
    const w = await world({ proof: {}, body });
    const done = await w.proof(await w.proofFile());
    expect(done).toEqual({ output: expect.stringContaining("klyro/proof is success on o/r#10 at aaaaaaa"), failed: false });
    expect(statusesOf(w)).toEqual([[HEAD, "klyro/proof", "success", "Proved: `./zuke test` fails without the change (1 file reverted)"]]);
    const after = w.gh.pulls[0]?.body ?? "";
    const at = (text: string) => after.indexOf(text);
    expect(at("### Proof: passed on aaaaaaa")).toBeGreaterThan(at("### Code review: passed"));
    expect(at("### Proof: passed on aaaaaaa")).toBeLessThan(at("### Scenario: passed"));
    expect(at("## Security and review")).toBeLessThan(at("### Code review: passed"));
    expect(after).toContain("- Runs: head exit 0 in 3 s; without the change exit 1 in 4 s");
  });

  it("sets failure for a result that is not proved or whose head failed", async () => {
    const w = await world({ proof: {} });
    const notProved = await w.proof(await w.proofFile({ outcome: "not-proved", runs: { head: RUN_OK, reverted: RUN_OK } }));
    expect(notProved.failed).toBe(true);
    const cases: [unknown, string][] = [
      [{ head: RUN_FAILED }, "Head failed: `./zuke test` fails at the head"],
      [{ head: RUN_TIMED_OUT }, "Head failed: `./zuke test` timed out at the head"],
      [{ head: RUN_OK }, "Head failed: `./zuke test` changes tracked files at the head"],
    ];
    for (const [runs] of cases) expect((await w.proof(await w.proofFile({ outcome: "head-failed", runs }))).failed).toBe(true);
    expect(statusesOf(w)).toEqual([
      [HEAD, "klyro/proof", "failure", "Not proved: `./zuke test` passes without the change, so no test depends on it"],
      ...cases.map(([, description]) => [HEAD, "klyro/proof", "failure", description]),
    ]);
  });

  it("passes a skip git agrees with, and fails invalid settings at the merge base", async () => {
    const noSettings = await world({ proof: { settings: null } });
    const none = "no .klyro/proof.json at the merge base, so the test command is unknown";
    const skipped = { outcome: "skipped", command: [], tests: [], reverted: [], runs: {} };
    expect((await noSettings.proof(await noSettings.proofFile({ ...skipped, reason: none }))).failed).toBe(false);
    expect(statusesOf(noSettings)).toEqual([[HEAD, "klyro/proof", "success", `Skipped: ${none}`]]);
    expect(noSettings.gh.pulls[0]?.body).toContain(`### Proof: skipped on aaaaaaa\n\n- Skipped: ${none}\n<!-- /klyro:proof -->`);

    const codeOnly = await world({ proof: { diff: rawDiff([["M", "src/a.ts"]]) } });
    const noTest = "the PR adds or changes no test file";
    expect((await codeOnly.proof(await codeOnly.proofFile({ ...skipped, command: ["./zuke", "test"], reverted: ["src/a.ts"], reason: noTest }))).failed).toBe(false);
    expect(statusesOf(codeOnly)).toEqual([[HEAD, "klyro/proof", "success", `Skipped: ${noTest}`]]);
    expect(codeOnly.gh.pulls[0]?.body).toContain("- Test command: `./zuke test`");

    const invalid = await world({ proof: { settings: "{ broken" } });
    const result = await invalid.proof(await invalid.proofFile({ ...skipped, outcome: "invalid", reason: "anything" }));
    expect(result.failed).toBe(true);
    expect(statusesOf(invalid)).toEqual([[HEAD, "klyro/proof", "failure", "Invalid: .klyro/proof.json at the merge base is invalid"]]);
    expect(invalid.gh.pulls[0]?.body).toContain("- Problem: .klyro/proof.json at the merge base is invalid: not valid JSON");
  });

  it("refuses a result git does not agree with, and sets nothing", async () => {
    const refused = async (over: Record<string, unknown>, why: RegExp | string, proof: ProofGit = {}) => {
      const w = await world({ proof });
      const before = w.gh.pulls[0]?.body;
      await expect(w.proof(await w.proofFile(over))).rejects.toThrow(why);
      expect(w.gh.statuses).toEqual([]);
      expect(w.gh.pulls[0]?.body).toBe(before);
    };
    const skipped = { outcome: "skipped", reason: "the PR changes only test files, so there is nothing to revert", runs: {} };
    await refused(skipped, /so the proof is not skipped; run klyro prove again on this head and report its file/);
    await refused({ ...skipped, outcome: "invalid" }, /so the proof is not invalid/);
    await refused({ reverted: [] }, /differ from git's \(src\/a\.ts\)/);
    await refused({ command: ["npm", "test"] }, /not the test command in \.klyro\/proof\.json at the merge base/);
    await refused({ runs: { head: RUN_OK, reverted: RUN_OK } }, "the outcome proved does not follow from its runs");
    await refused({ outcome: "head-failed", runs: { head: RUN_OK, reverted: RUN_FAILED } }, "the outcome head-failed does not follow from its runs");
    await refused({ outcome: "head-failed", runs: { head: RUN_FAILED, reverted: RUN_FAILED } }, "the outcome head-failed does not follow from its runs");
    const codeOnly = { diff: rawDiff([["M", "src/a.ts"]]) };
    await refused({ ...skipped, reason: "no .klyro/proof.json at the merge base, so the test command is unknown" }, /git finds the proof skipped \(the PR adds or changes no test file\)/, codeOnly);
    await refused({}, /git finds the proof skipped/, codeOnly);
    await refused({}, /git finds \.klyro\/proof\.json at the merge base invalid, but the result's outcome is proved/, { settings: "{ broken" });
    await refused({}, "git diff failed: fatal: bad object", { diffCode: 1 });
    await refused({ head: "b".repeat(40) }, "the proof ran on bbbbbbb but o/r#10 is at aaaaaaa; run klyro prove again on that head");
    await refused({ base: "origin/other" }, "goes into origin/main; run klyro worker fetch, then klyro prove --base origin/main again");
    await refused({ mergeBase: FIX }, "run klyro worker fetch, then klyro prove --base origin/main again");

    const w = await world({ proof: {} });
    const notJson = join(await tempDir(), "r.json");
    await writeFile(notJson, "not json");
    expect(await w.proof(notJson)).toEqual({ output: expect.stringContaining("is not a valid proof result file; nothing was reported"), failed: true });
    expect(w.gh.statuses).toEqual([]);
  });

  it("takes a CI run's result from its unpacked artifact in the worktree, and refuses one of another head", async () => {
    const settings = JSON.stringify({ version: 1, command: ["./zuke", "test"], ci: { artifact: "klyro-proof" } });
    const w = await world({ proof: { settings }, dirty: "?? artifact-77/\n" });
    const folder = join(w.worktree, "artifact-77");
    await mkdir(folder);
    const path = join(folder, "klyro-proof.json");
    await writeFile(path, JSON.stringify({ ...PROVED, head: "b".repeat(40) }));
    await expect(w.proof(path)).rejects.toThrow("the proof ran on bbbbbbb but o/r#10 is at aaaaaaa");
    expect(w.gh.statuses).toEqual([]);

    await writeFile(path, JSON.stringify(PROVED));
    expect(await w.proof(path)).toEqual({ output: expect.stringContaining("klyro/proof is success on o/r#10 at aaaaaaa"), failed: false });
    expect(statusesOf(w)).toEqual([[HEAD, "klyro/proof", "success", "Proved: `./zuke test` fails without the change (1 file reverted)"]]);
  });

  it("never writes the result's own reason", async () => {
    const w = await world({ proof: {} });
    await w.proof(await w.proofFile({ reason: "Proved: fake @owner <!-- x" }));
    const written = [...w.gh.statuses.map((s) => s.description), w.gh.pulls[0]?.body ?? ""].join("\n");
    expect(w.gh.statuses).toHaveLength(1);
    for (const text of ["fake", "@owner", "<!-- x"]) expect(written).not.toContain(text);
  });

  it("reads the merge base, the settings and the diff only in Klyro's checked copy", async () => {
    const w = await world({ proof: {} });
    expect((await w.proof(await w.proofFile())).failed).toBe(false);
    const reads = w.gitDirs.filter((c) => ["merge-base", "ls-tree", "cat-file", "diff"].includes(c.command[0] ?? "") && c.command[1] !== "-e");
    expect(reads.map((c) => c.command[0])).toEqual(["merge-base", "ls-tree", "cat-file", "diff"]);
    for (const read of reads) expect(read.gitDir).toBe(join(w.paths.stateDir, "checked", "o", "r.git"));
  });

  it("takes --kind proof, and names every kind when refusing another", async () => {
    const w = await world({ proof: {} });
    await expect(w.report("prove", await w.proofFile())).rejects.toThrow('--kind must be one of security, review, proof, scenario, not "prove"');
    expect(w.gh.statuses).toEqual([]);
  });

  describe("with the packages a pull request changes", () => {
    const LOCK = "package-lock.json";
    const DIFFERING = { stdout: `src/a.ts\0${LOCK}\0` };
    const SECRET = "correct-horse-battery-staple";
    const LISTED = "Packages:\n\n- `package-lock.json`\n  - Added (1): `left-pad 1.3.0 (WTFPL)`\n  - Changed (1): `lodash 4.17.20 → 4.17.21 (MIT)`";
    const NOT_MADE = "Packages: no list, it could not be made.";
    const NO_ROOM = "Packages: no list, the pull request's body has no room for it.";
    const pkg = (name: string, version: string, licence: string) => ({ name, version, purl: `pkg:npm/${name}@${version}`, licence });
    const BEFORE = [pkg("lodash", "4.17.20", "MIT")];
    const AFTER = [pkg("lodash", "4.17.21", "MIT"), pkg("left-pad", "1.3.0", "WTFPL")];

    async function store(w: { paths: { stateDir: string } }, commit: string, lockfiles: unknown): Promise<void> {
      const folder = join(w.paths.stateDir, "sboms", "o__r");
      await mkdir(folder, { recursive: true });
      const text = typeof lockfiles === "string" ? lockfiles : JSON.stringify({ version: 1, repo: "o/r", commit, at: "2026-12-10T12:00:00.000Z", tool: "1.51.0", lockfiles, leftOut: [] });
      await writeFile(join(folder, `${commit}.json`), text);
    }
    const entry = (packages: unknown) => [{ file: LOCK, packages, cyclonedx: {}, spdx: {} }];

    /** A world with a scan and an SBOM of both commits; null leaves one out, a string is the file's own text. */
    async function listWorld(options: Parameters<typeof world>[0] & { before?: unknown; after?: unknown } = {}) {
      const { before = entry(BEFORE), after = entry(AFTER), ...rest } = options;
      const w = await world({ differing: DIFFERING, ...rest });
      await saveScan(w.paths.stateDir, scan(ALL_RAN));
      if (before !== null) await store(w, MB, before);
      if (after !== null) await store(w, HEAD, after);
      return w;
    }
    const bodyOf = (w: { gh: FakeGitHub }) => w.gh.pulls[0]?.body ?? "";
    /** Between the markers of `security`. */
    const blockOf = (w: { gh: FakeGitHub }) => /<!-- klyro:security -->\n([^]*)\n<!-- \/klyro:security -->/.exec(bodyOf(w))?.[1] ?? "";
    const statuses = (w: { gh: FakeGitHub }) => w.gh.statuses.map((s) => [s.context, s.state, s.description]);
    const plainBlock = async (list: unknown[] = []) => {
      const w = await world();
      await saveScan(w.paths.stateDir, scan(ALL_RAN));
      await w.report("security", await w.file(list));
      return { block: blockOf(w), statuses: statuses(w) };
    };

    it("writes the list before the findings, replaces it with the next report, and leaves the review block without one", async () => {
      const w = await listWorld();
      expect((await w.report("security", await w.file([REVIEW_FINDING]))).failed).toBe(false);
      const plain = await plainBlock([REVIEW_FINDING]);
      expect(blockOf(w)).toBe(plain.block.replace("- **R1**", `${LISTED}\n\n- **R1**`));
      expect(statuses(w)).toEqual(plain.statuses);

      await store(w, HEAD, entry([...BEFORE, pkg("other", "1.0.0", "MIT")]));
      await w.report("security", await w.file([REVIEW_FINDING]));
      expect(bodyOf(w)).not.toContain("left-pad");
      expect(bodyOf(w).split("Packages:")).toHaveLength(2);
      expect(blockOf(w)).toContain("Added (1): `other 1.0.0 (MIT)`");
      await w.report("review", await w.file([]));
      expect(bodyOf(w).split("Packages:")).toHaveLength(2);
    });

    it("puts the list after the open problems, with an empty line on each side", async () => {
      const w = await listWorld();
      await saveScan(w.paths.stateDir, scan([{ tool: "gitleaks", status: "error", detail: "broken", findings: [] }]));
      expect((await w.report("security", await w.file([]))).failed).toBe(true);
      expect(blockOf(w)).toMatch(/\n- Open: gitleaks failed [^\n]*\n\nPackages:\n[^]*\(MIT\)`\n\nNo security findings/);
    });

    it("keeps the block as it was without a changed lockfile that cve-lite reads, without a scan, and when it is withheld", async () => {
      const w = await listWorld({ differing: { stdout: "go.mod\0node_modules/x/package-lock.json\0" } });
      await w.report("security", await w.file([]));
      expect(blockOf(w)).toBe((await plainBlock()).block);

      const unscanned = await listWorld();
      await rm(join(unscanned.paths.stateDir, "checks"), { recursive: true });
      expect((await unscanned.report("security", await unscanned.file([]))).failed).toBe(true);
      expect(blockOf(unscanned)).toContain("no scan of this head");
      expect(blockOf(unscanned)).not.toContain("Packages");

      const withheld = await listWorld();
      await saveScan(withheld.paths.stateDir, scan([{ tool: "secret-store", status: "error", detail: "x", findings: [], cause: "store" }]));
      await withheld.report("security", await withheld.file([]));
      expect(blockOf(withheld)).toBe("### Security: not passed\n\nThe check of this pull request for stored secrets failed.");
    });

    it.each<[string, Parameters<typeof listWorld>[0], string]>([
      ["the merge base has no SBOM", { before: null }, "Packages: no list, since there is no SBOM of ccccccc."],
      ["neither commit has one", { before: null, after: null }, "Packages: no list, since there is no SBOM of ccccccc and aaaaaaa."],
      ["one does not parse", { after: "{" }, "Packages: no list, since there is no SBOM of aaaaaaa."],
      ["git cannot list the files", { differing: { code: 1, stderr: "fatal" } }, NOT_MADE],
    ])("says why there is no list and keeps the result when %s", async (_what, options, line) => {
      const w = await listWorld(options);
      expect((await w.report("security", await w.file([]))).failed).toBe(false);
      const plain = await plainBlock();
      expect(blockOf(w)).toBe(plain.block.replace("No security findings", `${line}\n\nNo security findings`));
      expect(statuses(w)).toEqual(plain.statuses);
    });

    it("keeps the result when the comparison throws, and when a record cannot be read", async () => {
      const spy = vi.spyOn(sbomChanges, "compareSboms").mockImplementation(() => {
        throw new Error("boom");
      });
      try {
        const w = await listWorld();
        const { failed, output } = await w.report("security", await w.file([]));
        expect(failed).toBe(false);
        // Only the class of the error, never its text.
        expect(output).toContain("The pull request gets no list of packages: it could not be made (Error)\n");
        expect(output).not.toContain("boom");
        expect(blockOf(w)).toContain(`\n\n${NOT_MADE}\n\n`);
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      const w = await listWorld({ after: null });
      // A folder in place of the file: an error other than a missing one.
      await mkdir(join(w.paths.stateDir, "sboms", "o__r", `${HEAD}.json`));
      expect((await w.report("security", await w.file([]))).failed).toBe(false);
      expect(blockOf(w)).toContain(`\n\n${NOT_MADE}\n\n`);
    });

    it("leaves the whole list out for a stored secret in it, also one that the limits cut", async () => {
      const secretStore = new FakeSecretStore();
      await secretStore.write("mail", SECRET);
      const hidden = Array.from({ length: 40 }, (_, i) => pkg(`a${String(i).padStart(2, "0")}`, "1.0.0", "MIT"));
      for (const packages of [[pkg(SECRET, "1.0.0", "MIT")], [...hidden, pkg(`z-${SECRET}`, "1.0.0", "MIT")]]) {
        const w = await listWorld({ secretStore, after: entry(packages) });
        const { failed, output } = await w.report("security", await w.file([]));
        expect(failed).toBe(false);
        expect(output).toContain("The pull request gets no list of packages. This was not sent to GitHub: it holds the stored secret mail (plain).");
        expect(output).not.toContain(SECRET);
        expect(blockOf(w)).toContain("\n\nPackages: no list, its texts did not pass the check for stored secrets.\n\n");
        expect(JSON.stringify(w.gh.requests)).not.toContain(SECRET);
        expect(bodyOf(w)).not.toContain("a00");
        expect(statuses(w)).toEqual((await plainBlock()).statuses);
      }
    });

    it("writes the body without the list when it has no room for it, and without the line when that has none either", async () => {
      const long = entry(Array.from({ length: 120 }, (_, i) => pkg(`${String(i).padStart(3, "0")}${"n".repeat(90)}`, "1.0.0", "MIT")));
      const plain = await plainBlock();
      const attempt = async (length: number, printed?: string) => {
        const w = await listWorld({ after: [...long, { ...long[0], file: "x/yarn.lock" }], differing: { stdout: `${LOCK}\0x/yarn.lock\0` }, body: "Closes o/r#2\n".padEnd(length, "x") });
        const { failed, output } = await w.report("security", await w.file([]));
        expect(failed).toBe(false);
        if (printed === undefined) expect(output).not.toContain("gets no list");
        else expect(output).toContain(`The pull request gets no list of packages: its body has no room for it${printed} Shorten the body and report again.\n`);
        expect(statuses(w)).toEqual(plain.statuses);
        return w;
      };
      expect(blockOf(await attempt(50_000))).toContain("Packages:\n\n- `package-lock.json`");
      const w = await attempt(60_000, ".");
      expect(blockOf(w)).toBe(plain.block.replace("No security findings", `${NO_ROOM}\n\nNo security findings`));
      expect(bodyOf(w).length).toBeLessThan(65_000);
      const full = await attempt(65_150, ", nor for a line that says so.");
      expect(blockOf(full)).toBe(plain.block);
      expect(bodyOf(full).length).toBeLessThanOrEqual(65_536);
    });
  });

  describe("with the owner's Klyro GitHub App", () => {
    const APP_ID = 31337;
    const APP_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const APP_PEM = APP_KEY.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const appPath = (path: string) => path.startsWith("/app/") || path.includes("/check-runs") || path.includes("/installation");
    const appRequests = (w: { gh: FakeGitHub }) => w.gh.requests.filter((r) => appPath(r.path));
    const bodyWrites = (w: { gh: FakeGitHub }) => w.gh.requests.filter((r) => r.method === "PATCH" && /^\/repos\/o\/r\/pulls\/10$/.test(r.path));

    /** A world whose config sets the App id, with the key at `<configDir>/github-app.pem` unless `key` says otherwise. */
    async function appWorld(options: Parameters<typeof world>[0] & { key?: "valid" | "missing" | "open"; config?: Record<string, unknown> } = {}) {
      const w = await world(options);
      await mkdir(w.paths.configDir, { recursive: true });
      await writeFile(w.paths.configFile, JSON.stringify({ version: 1, github: { checksApp: { id: APP_ID } }, ...options.config }));
      const keyPath = join(w.paths.configDir, "github-app.pem");
      if (options.key !== "missing") {
        const mode = options.key === "open" ? 0o644 : 0o600;
        await writeFile(keyPath, APP_PEM, { mode });
        await chmod(keyPath, mode);
      }
      return { ...w, keyPath };
    }

    /** Runs a report, keeping its output, error and what it wrote to stderr. */
    async function attempt(w: Awaited<ReturnType<typeof world>>, run: () => Promise<{ output: string; failed: boolean }>) {
      let stderr = "";
      const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
        stderr += String(chunk);
        return true;
      });
      try {
        const done = await run();
        return { ...done, error: "", stderr };
      } catch (error) {
        return { output: w.printed(), failed: true, error: (error as Error).message, stderr };
      } finally {
        spy.mockRestore();
      }
    }

    /** Every file under a folder, as text. */
    async function filesUnder(dir: string): Promise<string> {
      const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
      const texts = await Promise.all(entries.filter((e) => e.isFile()).map((e) => readFile(join(e.parentPath, e.name), "utf8").catch(() => "")));
      return texts.join("\n");
    }

    /** No key, JWT or installation token in what the report printed, threw, wrote or sent, but the access-token call. */
    async function expectNoSecrets(w: Awaited<ReturnType<typeof appWorld>>, result: { output: string; error: string; stderr: string }) {
      const sent = w.gh.requests.filter((r) => !r.path.endsWith("/access_tokens")).map((r) => JSON.stringify(r.body ?? {}));
      const texts = [result.output, result.error, result.stderr, w.gh.pulls[0]?.body ?? "", ...sent, await filesUnder(w.paths.stateDir), await filesUnder(w.paths.cacheDir)];
      for (const text of texts) {
        expect(text).not.toContain("PRIVATE KEY");
        expect(text).not.toContain("ghs_");
        expect(text).not.toContain("eyJ");
      }
    }

    const lined = (count: number) => Array.from({ length: count }, (_, i) => ({ ...REVIEW_FINDING, id: `R${i + 1}`, line: i + 1 }));

    it("with the App id null, sets every kind's status and makes no App request", async () => {
      const w = await world({ proof: {}, issue: briefWith(SCENARIO) });
      await saveScan(w.paths.stateDir, scan(ALL_RAN));
      expect((await w.report("security", await w.file([REVIEW_FINDING]))).failed).toBe(false);
      expect((await w.report("review", await w.file([]))).failed).toBe(false);
      expect((await w.proof(await w.proofFile())).failed).toBe(false);
      expect((await w.scenario(await w.scenarioFile([PASSED]))).failed).toBe(false);
      expect(w.gh.statuses.map((s) => s.context)).toEqual(["klyro/security", "klyro/review", "klyro/proof", "klyro/scenario"]);
      expect(appRequests(w)).toEqual([]);
    });

    it("shows a fixed text alone while the scan holds a stored secret or could not look for one, as a status and as a check run", async () => {
      const stored = { tool: "secret-store", status: "ran", detail: "1 finding", findings: [{ tool: "secret-store", rule: "stored-value:openai", severity: "critical", file: "src/k.ts", line: 3, message: "a stored secret, hex, in commit 0123456789ab" }] } as const;
      const failedRun = { tool: "secret-store", status: "error", detail: "git could not read commit 0123456789ab", findings: [], cause: "commit" } as const;
      const semgrep = { tool: "semgrep", status: "ran", detail: "1 finding", findings: [{ tool: "semgrep", rule: "detect-x", severity: "high", file: "src/settled.ts", line: 7, message: "x" }] } as const;
      const settled = { id: "S1", source: "scanner", tool: "semgrep", rule: "detect-x", severity: "high", file: "src/settled.ts", line: 7, title: "The settled title", disposition: { kind: "declined", reason: "Only a test reads this value." } };
      const HOLDS = "This pull request holds a stored secret that the owner has to replace.";
      const FAILED = "The check of this pull request for stored secrets failed.";
      const config = { qualityGate: { requiredScanners: [] } };
      for (const [run, text] of [[stored, HOLDS], [failedRun, FAILED], [{ ...failedRun, findings: stored.findings }, HOLDS]] as const) {
        const [plain, app] = [await appWorld({ config: { ...config, github: {} } }), await appWorld({ config })];
        for (const w of [plain, app]) {
          await saveScan(w.paths.stateDir, scan([semgrep, run] as unknown as ScanRecord["tools"]));
          const result = await attempt(w, async () => w.report("security", await w.file([settled])));
          expect(result).toMatchObject({ error: "", failed: true });
          expect(result.output).toContain(text);
          expect(result.output).toContain("`klyro check scan`");
          const body = w.gh.pulls[0]?.body ?? "";
          expect(body).toContain(`<!-- klyro:security -->\n### Security: not passed\n\n${text}\n<!-- /klyro:security -->`);
        }
        expect(plain.gh.statuses.map((s) => [s.context, s.state, s.description])).toEqual([["klyro/security", "failure", text]]);
        const posts = app.gh.requests.filter((r) => r.method === "POST" && r.path === "/repos/o/r/check-runs");
        expect(posts.map((p) => p.body)).toEqual([expect.objectContaining({ conclusion: "failure", output: { title: "Security: not passed", summary: `### Security: not passed\n\n${text}`, annotations: [] } })]);
        // Nothing of the report or the scan is in anything that was sent.
        const sent = [plain, app].map((w) => JSON.stringify(w.gh.requests.map((r) => r.body))).join("\n");
        for (const part of ["settled", "src/", "openai", "0123456789ab", "semgrep"]) expect(sent).not.toContain(part);
      }
      // The value was replaced: a new scan of the same head finds nothing.
      const w = await appWorld({ config: { ...config, github: {} } });
      await saveScan(w.paths.stateDir, scan([semgrep, { ...stored, detail: "0 findings", findings: [] }] as unknown as ScanRecord["tools"]));
      expect((await w.report("security", await w.file([settled]))).failed).toBe(false);
    });

    describe("with a placeholder of the worker's session in what it sends", () => {
      const S = "klyro-worker-a";
      const HELD = "Uses klyro-secret:openai.";
      const REFUSED = "This was not sent to GitHub: it holds the placeholder of this session's secret openai. Write the secret's name without `klyro-secret:` before it.";
      const session = async (options: Parameters<typeof appWorld>[0]) => {
        const w = await appWorld({ env: { KLYRO_ROLE: "worker", KLYRO_SESSION: S }, ...options });
        await put(w.paths.stateDir, S, content(S, 26_001, { secrets: part() }));
        return w;
      };
      const CONFIG = { qualityGate: { requiredScanners: [] } };

      it("writes nothing and sets no status for one in the findings file", async () => {
        for (const config of [CONFIG, { ...CONFIG, github: {} }]) {
          const w = await session({ config });
          await saveScan(w.paths.stateDir, scan(ALL_RAN));
          expect(await attempt(w, async () => w.report("security", await w.file([{ ...REVIEW_FINDING, title: HELD }])))).toMatchObject({ failed: true, error: REFUSED });
          expect(w.gh.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql")).toEqual([]);
          expect(w.gh.statuses).toEqual([]);
        }
      });

      it("fails the gate for a report withheld for a stored secret though the body holds one", async () => {
        const held = scan([{ tool: "secret-store", status: "ran", detail: "1 finding", findings: [{ tool: "secret-store", rule: "stored-value:mail", severity: "critical", file: "src/k.ts", line: 3, message: "a stored secret, plain, in commit 0123456789ab" }] }] as unknown as ScanRecord["tools"]);
        const w = await session({ body: `${HELD}\n\nCloses o/r#2`, config: { ...CONFIG, github: {} } });
        await saveScan(w.paths.stateDir, held);
        expect(await attempt(w, async () => w.report("security", await w.file([])))).toMatchObject({ failed: true, error: REFUSED });
        expect(bodyWrites(w)).toEqual([]);
        expect(w.gh.statuses.map((s) => [s.context, s.state])).toEqual([["klyro/security", "failure"]]);
      });
    });

    describe("with a stored secret in what it sends", () => {
      /** A mail address: `inline` breaks it with a character nobody sees. */
      const VALUE = "made-up-9@example.invalid";
      const stored = async () => {
        const secretStore = new FakeSecretStore();
        await secretStore.write("mail", VALUE);
        return secretStore;
      };
      const writes = (w: { gh: FakeGitHub }) => w.gh.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql");
      const REFUSED = "This was not sent to GitHub: it holds the stored secret mail (plain)";
      const across = (at: number) => `${"x".repeat(at - 8)} ${VALUE} and more`;

      it("writes nothing for a value that the block would show cut or changed", async () => {
        const noted = (detail: string) => scan([{ tool: "gitleaks", status: "error", detail, findings: [] }]);
        for (const [finding, record] of [
          [{ ...REVIEW_FINDING, title: `Shows ${VALUE}` }, scan(ALL_RAN)],
          [{ ...REVIEW_FINDING, disposition: { kind: "declined", reason: across(400) } }, scan(ALL_RAN)],
          [REVIEW_FINDING, noted(across(120))],
          // It is not settled, so it becomes the status's description, which is cut to 140 characters.
          [REVIEW_FINDING, scan([{ tool: "gitleaks", status: "ran", detail: "1 finding", findings: [{ tool: "gitleaks", rule: "x", severity: "high", file: across(120), message: "m" }] }])],
        ] as const) {
          const w = await appWorld({ secretStore: await stored(), config: { qualityGate: { requiredScanners: [] } } });
          await saveScan(w.paths.stateDir, record as ScanRecord);
          expect(await attempt(w, async () => w.report("security", await w.file([finding])))).toMatchObject({ failed: true, error: expect.stringContaining(REFUSED) });
          expect(writes(w)).toEqual([]);
        }
      });

      it("writes nothing for a value in a path of the proof's plan", async () => {
        const path = `src/${VALUE}.ts`;
        const w = await appWorld({ secretStore: await stored(), proof: { diff: rawDiff([["M", path], ["A", "test/a.test.ts"]]) } });
        const file = await w.proofFile({ reverted: [path] });
        expect(await attempt(w, () => w.proof(file))).toMatchObject({ failed: true, error: expect.stringContaining(REFUSED) });
        expect(writes(w)).toEqual([]);
      });

      it("writes nothing for a value across the place where a scenario step is cut", async () => {
        const w = await world({ secretStore: await stored(), issue: briefWith(SCENARIO) });
        const file = await w.scenarioFile([{ ...PASSED, observed: across(300) }]);
        await expect(w.scenario(file)).rejects.toThrow(REFUSED);
        expect(writes(w)).toEqual([]);
      });

      it("fails the gate for a withheld report though the body holds the value, and sets nothing for any other", async () => {
        const held = scan([{ tool: "secret-store", status: "ran", detail: "1 finding", findings: [{ tool: "secret-store", rule: "stored-value:mail", severity: "critical", file: "src/k.ts", line: 3, message: "a stored secret, plain, in commit 0123456789ab" }] }] as unknown as ScanRecord["tools"]);
        for (const app of [true, false]) {
          for (const withheld of [true, false]) {
            const w = await appWorld({ secretStore: await stored(), body: `Adds ${VALUE}.\n\nCloses o/r#2`, config: { qualityGate: { requiredScanners: [] }, ...(app ? {} : { github: {} }) } });
            await saveScan(w.paths.stateDir, withheld ? held : scan(ALL_RAN));
            const result = await attempt(w, async () => w.report("security", await w.file([])));
            expect(result).toMatchObject({ failed: true, error: expect.stringContaining(REFUSED) });
            expect(bodyWrites(w)).toEqual([]);
            const runs = w.gh.requests.filter((r) => r.method === "POST" && r.path === "/repos/o/r/check-runs").map((r) => (r.body as { conclusion?: string }).conclusion);
            expect(runs).toEqual(app && withheld ? ["failure"] : []);
            expect(w.gh.statuses.map((s) => [s.context, s.state])).toEqual(!app && withheld ? [["klyro/security", "failure"]] : []);
          }
        }
      });

      it("reads the store once with the App, and posts no check run when it fails after the body was written", async () => {
        const secretStore = await stored();
        const w = await appWorld({ secretStore });
        await saveScan(w.paths.stateDir, scan(ALL_RAN));
        expect(await attempt(w, async () => w.report("security", await w.file([REVIEW_FINDING])))).toMatchObject({ failed: false, error: "" });
        expect(secretStore.data.reads).toBe(1);

        const failing = await stored();
        const later = await appWorld({ secretStore: failing });
        await saveScan(later.paths.stateDir, scan(ALL_RAN));
        const list = failing.list.bind(failing);
        failing.list = async () => {
          if (bodyWrites(later).length > 0) failing.data.listFailure = "down";
          return list();
        };
        const result = await attempt(later, async () => later.report("security", await later.file([REVIEW_FINDING])));
        expect(result.error).toBe("This was not sent to GitHub, since its text could not be checked for stored secrets: the secret store could not be listed");
        expect(bodyWrites(later)).toHaveLength(1);
        expect(later.gh.requests.filter((r) => r.path === "/repos/o/r/check-runs")).toEqual([]);
        expect(later.gh.statuses).toEqual([]);
      });
    });

    it("posts security as one completed check run with its annotations, signed in as the App, and sets no status", async () => {
      const w = await appWorld();
      await saveScan(w.paths.stateDir, scan(ALL_RAN));
      const three = [
        { ...REVIEW_FINDING, id: "S1", severity: "critical", line: 1 },
        { ...REVIEW_FINDING, id: "S2", severity: "medium", line: 2, disposition: { kind: "declined", reason: "Out of scope: the brief leaves it out." } },
        { ...REVIEW_FINDING, id: "S3", severity: "low", line: 3 },
      ];
      const result = await attempt(w, async () => w.report("security", await w.file(three)));
      expect(result.error).toBe("");
      expect(result.failed).toBe(false);
      expect(result.output).toContain("klyro/security check run is success on o/r#10 at aaaaaaa");
      expect(w.gh.statuses).toEqual([]);
      expect(w.gh.requests.some((r) => r.path.includes("/statuses/"))).toBe(false);
      const posts = w.gh.requests.filter((r) => r.method === "POST" && r.path === "/repos/o/r/check-runs");
      expect(posts).toHaveLength(1);
      const body = posts[0]?.body ?? {};
      expect(body).toMatchObject({ name: "klyro/security", head_sha: HEAD, status: "completed", conclusion: "success" });
      expect(body.details_url).toMatch(/\/o\/r\/pull\/10#security-and-review$/);
      const output = body.output as { title: string; summary: string; annotations: Array<{ title: string; annotation_level: string }> };
      expect(w.gh.pulls[0]?.body).toContain(output.summary);
      expect(output.summary.startsWith("### ")).toBe(true);
      expect(output.annotations.map((a) => [a.title, a.annotation_level])).toEqual([
        ["S1 critical", "failure"],
        ["S2 medium", "warning"],
        ["S3 low", "notice"],
      ]);
      expect(w.gh.requests.filter((r) => r.path.includes("/check-runs") && r.method === "PATCH")).toEqual([]);

      // The access token is for this repo's name alone, with checks: write only.
      const tokenCall = w.gh.requests.find((r) => r.path === `/app/installations/${w.gh.appInstallationId}/access_tokens`);
      expect(JSON.stringify(tokenCall?.body)).toBe('{"repositories":["r"],"permissions":{"checks":"write"}}');

      // The JWT for the App calls, the installation token for the run, the owner's token for the PR body.
      const jwtOf = (r: { authorization?: string } | undefined) => (r?.authorization ?? "").replace(/^bearer /i, "");
      for (const call of [w.gh.requests.find((r) => r.path === "/repos/o/r/installation"), tokenCall]) {
        const [header = "", payload = "", signature = ""] = jwtOf(call).split(".");
        expect(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), APP_KEY.publicKey, Buffer.from(signature, "base64url"))).toBe(true);
        expect(JSON.parse(Buffer.from(payload, "base64url").toString()).iss).toBe(String(APP_ID));
      }
      for (const call of w.gh.requests.filter((r) => r.path.includes("/check-runs"))) expect(call.authorization).toBe(`token ${w.gh.installationToken}`);
      expect(bodyWrites(w).map((r) => r.authorization)).toEqual(["token t"]);
      // The installation token is revoked once the run is posted, as the report's last App call.
      const revoke = w.gh.requests.at(-1);
      expect([revoke?.method, revoke?.path, revoke?.authorization]).toEqual(["DELETE", "/installation/token", `token ${w.gh.installationToken}`]);
      await expectNoSecrets(w, result);
    });

    it("posts proof as a run without annotations, and keeps scenario a status that never reads the key", async () => {
      const w = await appWorld({ proof: {} });
      const proof = await attempt(w, async () => w.proof(await w.proofFile()));
      expect(proof.failed).toBe(false);
      expect(w.gh.checkRuns.map((r) => [r.name, r.status, r.conclusion, r.output.annotations.length])).toEqual([["klyro/proof", "completed", "success", 0]]);
      expect(w.gh.statuses).toEqual([]);
      await expectNoSecrets(w, proof);

      const s = await appWorld({ issue: briefWith(SCENARIO), key: "missing" });
      expect((await s.scenario(await s.scenarioFile([PASSED]))).failed).toBe(false);
      expect(s.gh.statuses.map((x) => [x.context, x.state])).toEqual([["klyro/scenario", "success"]]);
      expect(appRequests(s)).toEqual([]);
    });

    it("sends more than 50 annotations in batches, and completes the run only with the last one", async () => {
      const w = await appWorld();
      const result = await attempt(w, async () => w.report("review", await w.file(lined(120))));
      expect(result.error).toBe("");
      const calls = w.gh.checkRunCalls;
      expect(calls.map((c) => [c.method, (c.body.output as { annotations: unknown[] }).annotations.length, c.body.status, c.body.conclusion])).toEqual([
        ["POST", 50, "in_progress", undefined],
        ["PATCH", 50, undefined, undefined],
        ["PATCH", 20, "completed", "success"],
      ]);
      const outputs = calls.map((c) => c.body.output as { title: string; summary: string });
      for (const output of outputs) expect([output.title, output.summary]).toEqual([outputs[0]?.title, outputs[0]?.summary]);
      expect(calls[2]?.body.completed_at).toBe("2026-12-10T12:00:00.000Z");
      expect(w.gh.statuses).toEqual([]);
      await expectNoSecrets(w, result);
    });

    it("leaves the run in progress and sets no status when a batch is refused", async () => {
      const w = await appWorld();
      w.gh.failCheckRunCall = { index: 2, status: 422 };
      const result = await attempt(w, async () => w.report("review", await w.file(lined(120))));
      expect(result.failed).toBe(true);
      expect(result.error).toMatch(/^GitHub refused the check run \(422\): /);
      expect(w.gh.checkRuns.map((r) => r.status)).toEqual(["in_progress"]);
      expect(w.gh.requests.filter((r) => r.method === "DELETE" && r.path === "/installation/token")).toHaveLength(1);
      expect(w.gh.requests.some((r) => r.path.includes("/statuses/"))).toBe(false);
      await expectNoSecrets(w, result);
    });

    it("sets the owner's status on a repo the App is not installed on", async () => {
      const w = await appWorld();
      await saveScan(w.paths.stateDir, scan(ALL_RAN));
      w.gh.failInstallation = 404;
      const result = await attempt(w, async () => w.report("security", await w.file([REVIEW_FINDING])));
      expect(result.failed).toBe(false);
      expect(w.gh.requests.some((r) => r.path.includes("/check-runs") || r.path.includes("access_tokens"))).toBe(false);
      expect(w.gh.statuses.map((s) => [s.context, s.state])).toEqual([["klyro/security", "success"]]);
      expect(result.output).toContain("(a status: the checks App is not installed on o/r)");
      await expectNoSecrets(w, result);
    });

    it("fails closed when the App sign-in or the run is refused", async () => {
      for (const fail of ["installation", "token"] as const) {
        const w = await appWorld();
        await saveScan(w.paths.stateDir, scan(ALL_RAN));
        if (fail === "installation") w.gh.failInstallation = 403;
        else w.gh.failAccessToken = 422;
        const result = await attempt(w, async () => w.report("security", await w.file([REVIEW_FINDING])));
        expect(result.failed).toBe(true);
        expect(result.error).toMatch(fail === "installation" ? /^GitHub refused the App sign-in \(403\): / : /^GitHub refused the App sign-in \(422\): /);
        expect(bodyWrites(w)).toEqual([]);
        expect(w.gh.requests.some((r) => r.path.includes("/check-runs") || r.path.includes("/statuses/"))).toBe(false);
        await expectNoSecrets(w, result);
      }
      const w = await appWorld();
      await saveScan(w.paths.stateDir, scan(ALL_RAN));
      w.gh.failCheckRunCall = { index: 0, status: 422 };
      const result = await attempt(w, async () => w.report("security", await w.file([REVIEW_FINDING])));
      expect(result.error).toMatch(/^GitHub refused the check run \(422\): /);
      expect(w.gh.requests.some((r) => r.path.includes("/statuses/"))).toBe(false);
      await expectNoSecrets(w, result);
    });

    it("refuses while sessions are not sandboxed, before writing or asking GitHub anything", async () => {
      const cases = [
        [{ sessions: { sandbox: { enabled: false } } }, /^sessions\.sandbox\.enabled is off/],
        [{ sessions: { sandbox: { whenUnavailable: "guard-only" } } }, /^sessions\.sandbox\.whenUnavailable is "guard-only"/],
      ] as const;
      for (const [config, why] of cases) {
        const w = await appWorld({ config });
        await saveScan(w.paths.stateDir, scan(ALL_RAN));
        const result = await attempt(w, async () => w.report("security", await w.file([REVIEW_FINDING])));
        expect(result.failed).toBe(true);
        expect(result.error).toMatch(why);
        expect(bodyWrites(w)).toEqual([]);
        expect(appRequests(w)).toEqual([]);
        expect(w.gh.statuses).toEqual([]);
        await expectNoSecrets(w, result);
      }
    });

    it("refuses a missing key or one others can read, before writing or asking GitHub anything", async () => {
      for (const [key, why] of [["missing", /is missing or changed while it was read$/], ["open", /can be read or written by others \(mode 0644\); run chmod 600 /]] as const) {
        const w = await appWorld({ key });
        await saveScan(w.paths.stateDir, scan(ALL_RAN));
        const before = w.gh.pulls[0]?.body;
        const result = await attempt(w, async () => w.report("security", await w.file([REVIEW_FINDING])));
        expect(result.failed).toBe(true);
        expect(result.error).toContain(`the GitHub App key ${w.keyPath} `);
        expect(result.error).toMatch(why);
        expect(w.gh.pulls[0]?.body).toBe(before);
        expect(appRequests(w)).toEqual([]);
        expect(w.gh.statuses).toEqual([]);
        await expectNoSecrets(w, result);
      }
    });

    it("refuses the key as a --file before reading it", async () => {
      const w = await appWorld();
      await expect(w.report("security", w.keyPath)).rejects.toThrow(/is a protected Klyro or credential path/);
      expect(w.gh.requests).toEqual([]);
    });
  });
});

describe("klyro/proof and the clerk", () => {
  it("is required: security and review set by the owner leave klyro/proof as the gap until it passes", () => {
    const status = (context: string) => ({ context, state: "success" as const, creator: "owner", description: "" });
    expect(qualityGateGaps({ statuses: [status("klyro/security"), status("klyro/review")], checkRuns: [], checkRunsTruncated: false }, "owner")).toEqual(["klyro/proof not reported"]);
    expect(qualityGateGaps({ statuses: [status("klyro/security"), status("klyro/review"), status("klyro/proof")], checkRuns: [], checkRunsTruncated: false }, "owner")).toEqual([]);
  });
});

/** A git call with GitHub's URL for the repo pointed at a local folder instead. */
function toGitHub(args: readonly string[], github: string): string[] {
  if (gitCommand(args)[0] !== "fetch") return [...args];
  return ["-c", "protocol.file.allow=always", ...args.map((a) => (a === "https://github.com/o/r.git" ? github : a))];
}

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
  // The clone stands in for GitHub too, which has the branch main.
  await git(repoDir, "update-ref", "refs/heads/main", "HEAD");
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

  it("hands maxOutputBytes to the Runner, as openChecked's git does, and leaves it out when not given", async () => {
    const c = await checkout();
    const seen: Array<RunOptions | undefined> = [];
    const run: Runner = (program, args, options) => {
      if (gitCommand(args)[0] === "version") seen.push(options);
      return c.run(program, args, options);
    };
    for (const git of [await opened(run, c.repoDir, c.wt), openChecked(run, join(c.root, "state"), new FakeClock(), "o", "r").git]) {
      seen.length = 0;
      await git(["version"]);
      await git(["version"], 5_000);
      await git(["version"], 5_000, 5 * 1024 * 1024);
      expect(seen.map((options) => options !== undefined && "maxOutputBytes" in options)).toEqual([false, false, true]);
      expect(seen[2]).toMatchObject({ timeoutMs: 5_000, maxOutputBytes: 5 * 1024 * 1024 });
    }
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

/** gitleaks' inline suppression, in two parts so that a scan of this file does not report it. */
const ALLOW = ["gitleaks", "allow"].join(":");

describe("klyro check scan on a real repo", () => {
  /**
   * Runs the command with real git. GitHub is the folder `github` (Klyro's clone unless named), and the only scanner is a
   * gitleaks that starts git as the real one does. `files` holds what was in the folder the scanners ran in. With
   * `installed`, semgrep and osv-scanner answer with no findings; `before` runs before every scanner call.
   */
  async function scanOf(
    dir: string,
    stateDir: string,
    git: Runner,
    github = join(stateDir, "repos", "o", "r"),
    extra: { installed?: boolean; before?: () => Promise<unknown>; secretStore?: FakeSecretStore; plain?: boolean } = {},
  ) {
    const logs: RunResult[] = [];
    const envs: NodeJS.ProcessEnv[] = [];
    const scanners: Array<{ program: string; args: readonly string[]; cwd: string | undefined; gitDir: string | undefined }> = [];
    const files = new Map<string, string>();
    const run: Runner = async (program, args, options) => {
      if (program === "git") return git(program, toGitHub(args, github), options);
      await extra.before?.();
      envs.push(options?.env ?? process.env);
      scanners.push({ program, args, cwd: options?.cwd, gitDir: options?.env?.GIT_DIR });
      if (program !== "gitleaks") return extra.installed === true ? { code: 0, stdout: '{"results":[]}', stderr: "" } : { code: 127, stdout: "", stderr: "" };
      if (args[0] === "git") {
        const at = options?.cwd ?? ".";
        for (const name of await readdir(at)) files.set(name, await readFile(join(at, name), "utf8").catch(() => "(folder)"));
        const range = args.find((a) => a.startsWith("--log-opts="))?.slice("--log-opts=".length) ?? "--all";
        logs.push(await git("git", ["-C", ".", "log", "-p", "-U0", range], options));
      }
      return { code: 0, stdout: "[]", stderr: "" };
    };
    let output = "";
    let failed = false;
    const program = buildProgram({
      env: {},
      secretStore: extra.secretStore ?? new FakeSecretStore(),
      paths: { ...(await tempPaths()), stateDir },
      run,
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
    await program.parseAsync(["node", "klyro", "check", "scan", ...(extra.plain === true ? [] : ["--json"]), "--dir", dir]);
    const record = (await loadScan(stateDir, "o/r", await revOf(dir))) ?? (JSON.parse(output.slice(0, output.lastIndexOf("}") + 1)) as ScanRecord);
    return { record, logs, envs, files, scanners, output, failed };
  }

  const revOf = async (dir: string) => (await runProcess("git", ["-C", dir, "rev-parse", "HEAD"], { env: safeGitEnv() })).stdout.trim();

  it("prints a stored secret's name and place, never its value, fails, and says who clears it", async () => {
    const c = await checkout();
    const value = 'made-up "value" & more/1';
    const secretStore = new FakeSecretStore();
    await secretStore.write("openai", value);
    await writeFile(join(c.wt, "k.ts"), `x\n${value}\n`);
    await c.git(c.wt, "add", "k.ts");
    await c.git(c.wt, "commit", "-qm", "k");
    const state = join(c.root, "state");
    for (const plain of [true, false]) {
      const { output, failed, record } = await scanOf(c.wt, state, c.run, undefined, { installed: true, secretStore, plain });
      expect(failed).toBe(true);
      expect(output).toContain("stored-value:openai");
      expect(output).toMatch(/BLOCKING: the pull request holds a stored secret\. The owner has to revoke it .*store the new one.*scan and report this same head again\. Neither a later commit nor a rewritten branch/);
      expect(output).not.toContain("record each in the security report");
      for (const text of [output, JSON.stringify(record)]) for (const form of [value, JSON.stringify(value).slice(1, -1), "made-up"]) expect(text).not.toContain(form);
    }
    await secretStore.write("openai", "a new made-up value");
    const again = await scanOf(c.wt, state, c.run, undefined, { installed: true, secretStore });
    expect(again.failed).toBe(false);
  });

  it("fails when the check for stored secrets fails, and says what helps", async () => {
    const c = await checkout();
    await writeFile(join(c.wt, "k.ts"), "x\n");
    await c.git(c.wt, "add", "k.ts");
    await c.git(c.wt, "commit", "-qm", "k");
    const id = (await revOf(c.wt)).slice(0, 12);
    const run = async (secretStore: FakeSecretStore, stderr?: string) => {
      const git: Runner = async (program, args, options) => (stderr !== undefined && args.includes("diff-tree") && args.includes("-p") ? { code: 1, stdout: "", stderr } : c.run(program, args, options));
      const { output, failed } = await scanOf(c.wt, join(c.root, "state"), git, undefined, { installed: true, secretStore, plain: true });
      expect(failed).toBe(true);
      expect(output).not.toMatch(/install/);
      return output.split("\n").filter((line) => line.startsWith("BLOCKING")).join("\n");
    };
    const store = (value = "a made-up value") => {
      const data = new FakeSecretData();
      data.values.set("openai", value);
      return new FakeSecretStore(data);
    };
    for (const part of ["failure", "listFailure"] as const) {
      const broken = store();
      broken.data[part] = "x";
      expect(await run(broken)).toMatch(/^BLOCKING: the check for stored secrets failed: .* The owner has to look at the secret store\.$/);
    }
    expect(await run(store(), "fatal: bad object")).toBe(`BLOCKING: the check for stored secrets failed: git could not read commit ${id}: fatal: bad object. Scan again.`);
    const tooLarge = tooMuchOutput("git", 128 * 1024 * 1024);
    expect(await run(store(), tooLarge)).toMatch(new RegExp(`commit ${id} is larger than 128 MB.*Rewrite the branch so that this commit is split`));
    await c.git(c.wt, "commit", "-q", "--allow-empty", "-m", "a made-up value");
    const both = await run(store(), tooLarge);
    expect(both).toContain("BLOCKING: the pull request holds a stored secret.");
    expect(both).toContain("Do not rewrite the branch");
    expect(both).not.toContain("split");
  });

  it("scans the commit it records, also where HEAD names another one meanwhile", async () => {
    const c = await checkout();
    await c.git(c.wt, "branch", "other");
    await writeFile(join(c.wt, ".gitleaksignore"), "recorded\n");
    await writeFile(join(c.wt, "b.ts"), "x // gitleaks:allow\n");
    await c.git(c.wt, "add", ".gitleaksignore", "b.ts");
    await c.git(c.wt, "commit", "-qm", "recorded");
    const head = await revOf(c.wt);
    // HEAD leaves right after the scan reads it.
    let left = false;
    const run: Runner = async (program, args, options) => {
      const result = await c.run(program, args, options);
      if (!left && gitCommand(args)[0] === "rev-parse") {
        left = true;
        await c.git(c.wt, "checkout", "-q", "other");
      }
      return result;
    };
    const { record, logs, files } = await scanOf(c.wt, join(c.root, "state"), run);
    expect(record.head).toBe(head);
    // The first comes from the list of changed files, the second from the diff.
    expect(record.tools[0]?.findings).toEqual([
      expect.objectContaining({ rule: "scanner-config", file: ".gitleaksignore" }),
      expect.objectContaining({ rule: "inline-suppression", file: "b.ts" }),
    ]);
    expect(logs).toEqual([{ code: 0, stdout: expect.stringContaining("+recorded"), stderr: "" }]);
    expect(files.get("b.ts")).toBe("x // gitleaks:allow\n");
  });

  it("scans and records a diff over 16 MB, and still sees a suppression after the binary file", async () => {
    const c = await checkout();
    const state = join(c.root, "state");
    // Random bytes count almost double once decoded as UTF-8.
    await writeFile(join(c.wt, "m.png"), randomBytes(12 * 1024 * 1024));
    await writeFile(join(c.wt, "b.ts"), `one\nx // ${ALLOW}\n`);
    await writeFile(join(c.wt, "z.ts"), `one\ntwo\nx // ${ALLOW}\n`);
    await c.git(c.wt, "add", "m.png", "b.ts", "z.ts");
    await c.git(c.wt, "commit", "-qm", "images");
    let diff = "";
    const run: Runner = async (program, args, options) => {
      const result = await c.run(program, args, options);
      if (args.includes("--text")) diff = result.stdout;
      return result;
    };
    const { record } = await scanOf(c.wt, state, run);
    expect(Buffer.byteLength(diff)).toBeGreaterThan(16 * 1024 * 1024);
    // z.ts comes after the binary file in the diff.
    expect(diff.indexOf("+++ b/z.ts")).toBeGreaterThan(diff.indexOf("+++ b/m.png"));
    expect(record.tools[0]?.findings).toEqual([
      expect.objectContaining({ rule: "inline-suppression", file: "b.ts", line: 2 }),
      expect.objectContaining({ rule: "inline-suppression", file: "z.ts", line: 3 }),
    ]);
    expect(await loadScan(state, "o/r", record.head)).toEqual(record);
  });

  it("sees a suppression in a source file that holds a NUL byte", async () => {
    const c = await checkout();
    await writeFile(join(c.wt, "b.ts"), `const a = '\0';\nx // ${ALLOW}\n`);
    await c.git(c.wt, "add", "b.ts");
    await c.git(c.wt, "commit", "-qm", "nul");
    const { record } = await scanOf(c.wt, join(c.root, "state"), c.run);
    expect(record.tools[0]?.findings).toEqual([expect.objectContaining({ rule: "inline-suppression", file: "b.ts", line: 2 })]);
  });

  it("refuses a diff over 128 MB without a record, and says so for no other failure", async () => {
    const c = await checkout();
    const state = join(c.root, "state");
    const failing = (stderr: string): Runner => async (program, args, options) =>
      args.includes("--text") ? { code: 1, stdout: "cut", stderr } : c.run(program, args, options);
    const errorOf = (stderr: string) => scanOf(c.wt, state, failing(stderr)).then(() => "resolved", (error: Error) => error.message);
    const tooLarge = await errorOf(tooMuchOutput("git", 128 * 1024 * 1024));
    expect(tooLarge).toContain("128 MB");
    expect(tooLarge).toContain("nothing was recorded");
    expect(tooLarge).toContain("split the PR");
    for (const stderr of ["fatal: bad object", tooMuchOutput("git", 16 * 1024 * 1024)]) {
      const other = await errorOf(stderr);
      expect(other).toMatch(/^git .*--text.* failed: /);
      expect(other).toContain(stderr);
      expect(other).not.toContain("split");
    }
    await expect(readdir(join(state, "checks"))).rejects.toThrow(/ENOENT/);
  });

  it("asks for more than the usual output only for the PR's diff", async () => {
    const c = await checkout();
    await writeFile(join(c.wt, "b.ts"), "x\n");
    await c.git(c.wt, "add", "b.ts");
    await c.git(c.wt, "commit", "-qm", "b");
    const calls: Array<{ program: string; args: readonly string[]; options: RunOptions | undefined }> = [];
    const run: Runner = async (program, args, options) => {
      calls.push({ program, args, options });
      if (program === "git") return c.run(program, toGitHub(args, c.repoDir), options);
      return { code: 0, stdout: program === "gitleaks" ? "[]" : '{"results":[]}', stderr: "" };
    };
    const worktree = await openWorktree(run, c.repoDir, c.wt);
    if ("problem" in worktree) throw new Error(worktree.problem);
    const checked = (owner: string, repo: string) => openChecked(run, join(c.root, "state"), new FakeClock(), owner, repo);
    await runScan({ run, worktree, checked, semgrepConfig: "p/default", secretStore: new FakeSecretStore(), clock: new FakeClock(0) });
    const raised = calls.filter((call) => call.options !== undefined && "maxOutputBytes" in call.options);
    expect(raised.map((call) => [call.program, gitCommand(call.args)[0], call.args.includes("--text"), call.options?.maxOutputBytes])).toEqual([["git", "diff", true, 128 * 1024 * 1024]]);
    expect(new Set(calls.map((call) => call.program))).toEqual(new Set(["git", "gitleaks", "osv-scanner", "semgrep", "cve-lite"]));
  });

  it("runs every scanner on a fixed copy of the recorded commit, never the worktree, while the worktree changes under it", async () => {
    const c = await checkout();
    const state = join(c.root, "state");
    await writeFile(join(c.wt, "package-lock.json"), '{"lockfileVersion":3}\n');
    await writeFile(join(c.wt, "b.ts"), "recorded\n");
    await c.git(c.wt, "add", "package-lock.json", "b.ts");
    await c.git(c.wt, "commit", "-qm", "recorded");
    const head = await revOf(c.wt);
    // Before every scanner call: a file edited on disk, a new untracked file, and a new commit at HEAD.
    let round = 0;
    const before = async () => {
      round += 1;
      await writeFile(join(c.wt, "b.ts"), `changed ${round}\n`);
      await writeFile(join(c.wt, `new-${round}.ts`), "untracked\n");
      await c.git(c.wt, "commit", "-q", "--allow-empty", "-m", `moved ${round}`);
    };
    const { record, logs, files, scanners } = await scanOf(c.wt, state, c.run, undefined, { installed: true, before });
    expect(record.head).toBe(head);
    expect(record.tools.map((t) => [t.tool, t.status])).toEqual([
      ["klyro", "ran"],
      ["gitleaks", "ran"],
      ["osv-scanner", "ran"],
      ["semgrep", "ran"],
      ["cve-lite", "error"],
      ["secret-store", "skipped"],
    ]);
    // Each scanner's version and its scan: six calls, all in one folder of the commit's files outside the worktree and the clone.
    // cve-lite alone gets an empty folder beside it; its answer here is no version, so it scans nothing (test/cve-lite.test.ts).
    const inFiles = scanners.filter((s) => s.program !== "cve-lite");
    // It is asked again for the SBOMs, since the branch changes a lockfile (test/sbom.test.ts).
    expect(scanners.slice(inFiles.length).map((s) => [s.program, s.args[0], s.gitDir])).toEqual(Array(2).fill(["cve-lite", "--version", "/dev/null"]));
    expect(inFiles.map((s) => [s.program, s.args[0]])).toEqual([
      ["gitleaks", "version"],
      ["gitleaks", "git"],
      ["osv-scanner", "--version"],
      ["osv-scanner", "scan"],
      ["semgrep", "--version"],
      ["semgrep", "scan"],
    ]);
    const folders = new Set(inFiles.map((s) => s.cwd));
    expect(folders.size).toBe(1);
    const [folder = ""] = folders;
    expect(folder.startsWith(join(state, "checked", ".files-"))).toBe(true);
    // gitleaks' git reads Klyro's copy; every other scanner's git finds no repo. No argument names a path outside that folder.
    expect(inFiles.map((s) => s.gitDir)).toEqual(["/dev/null", join(state, "checked", "o", "r.git"), "/dev/null", "/dev/null", "/dev/null", "/dev/null"]);
    for (const s of scanners) for (const arg of s.args) expect(arg.startsWith("/") || arg.includes(c.root)).toBe(false);
    expect(files.get("b.ts")).toBe("recorded\n");
    expect([...files.keys()].filter((name) => name.startsWith("new-"))).toEqual([]);
    expect(logs).toEqual([{ code: 0, stdout: expect.stringContaining("+recorded"), stderr: "" }]);
    expect(logs[0]?.stdout).not.toContain("moved");
    // The worktree did change meanwhile, so the checks above prove something.
    expect(await revOf(c.wt)).not.toBe(head);
  });

  it("scans only a commit GitHub has, and leaves no copy of its files behind", async () => {
    const c = await checkout();
    const state = join(c.root, "state");
    const github = join(c.root, "github.git");
    await c.git(c.root, "clone", "-q", "--bare", c.repoDir, github);
    await c.git(c.wt, "commit", "-q", "--allow-empty", "-m", "not pushed");
    await expect(scanOf(c.wt, state, c.run, github)).rejects.toThrow(/has no commit [0-9a-f]{7}; push it with `klyro worker push`/);
    await c.git(c.wt, "push", "-q", github, "klyro/2");
    await scanOf(c.wt, state, c.run, github);
    expect((await readdir(join(state, "checked"))).filter((name) => name.startsWith(".files-"))).toEqual([]);
  });

  /** A branch with a secret added in one commit and taken out in the next, pushed to a GitHub of its own. */
  async function pushedSecret() {
    const c = await checkout();
    const github = join(c.root, "github.git");
    await writeFile(join(c.wt, "k.ts"), "const key = 'secret';\n");
    await c.git(c.wt, "add", "k.ts");
    await c.git(c.wt, "commit", "-qm", "secret");
    const secret = await revOf(c.wt);
    await writeFile(join(c.wt, "k.ts"), "const key = env();\n");
    await c.git(c.wt, "commit", "-qam", "env");
    const env = await revOf(c.wt);
    // git checks the id of the commit it starts from, so a forged commit must lie below it.
    await c.git(c.wt, "commit", "-q", "--allow-empty", "-m", "later");
    const head = await revOf(c.wt);
    await c.git(c.root, "clone", "-q", "--bare", c.repoDir, github);
    await c.git(c.wt, "push", "-q", github, "klyro/2");
    const objects = join(c.repoDir, ".git", "objects");
    /** Replaces an object in the clone with other content under the same id, as a worker can. */
    const forge = async (id: string, type: string, body: string) => {
      const file = join(objects, id.slice(0, 2), id.slice(2));
      await rm(file, { force: true });
      await writeFile(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${Buffer.byteLength(body)}\0`), Buffer.from(body)])));
    };
    const scan = () => scanOf(c.wt, join(c.root, "state"), c.run, github);
    return { c, github, secret, env, head, forge, scan };
  }

  it("reads the history as GitHub has it where the clone's shallow list hides a commit", async () => {
    const s = await pushedSecret();
    await writeFile(join(s.c.repoDir, ".git", "shallow"), `${s.env}\n`);
    // The clone's own git now leaves the secret out.
    expect((await s.c.run("git", ["-C", s.c.wt, "log", "-p", "origin/main..HEAD"], { env: safeGitEnv() })).stdout).not.toContain("secret");
    const { record, logs } = await s.scan();
    expect(record.head).toBe(s.head);
    expect(logs).toEqual([{ code: 0, stdout: expect.stringContaining("+const key = 'secret';"), stderr: "" }]);
  });

  it("reads the history as GitHub has it where the clone holds a commit object with another parent", async () => {
    const s = await pushedSecret();
    const body = (await s.c.run("git", ["-C", s.c.wt, "cat-file", "commit", s.env])).stdout;
    await s.forge(s.env, "commit", body.replace(/^parent .*$/m, `parent ${(await s.c.run("git", ["-C", s.c.wt, "rev-parse", `${s.secret}~1`])).stdout.trim()}`));
    // The clone's own git now skips the secret commit.
    expect((await s.c.run("git", ["-C", s.c.wt, "log", "--format=%s", "origin/main..HEAD"], { env: safeGitEnv() })).stdout).toBe("later\nenv\n");
    const { logs } = await s.scan();
    expect(logs).toEqual([{ code: 0, stdout: expect.stringContaining("+const key = 'secret';"), stderr: "" }]);
  });

  it("reads the history as GitHub has it where the clone holds a file object with other content", async () => {
    const s = await pushedSecret();
    const blob = (await s.c.run("git", ["-C", s.c.wt, "rev-parse", `${s.secret}:k.ts`])).stdout.trim();
    await s.forge(blob, "blob", "const key = env();\n");
    expect((await s.c.run("git", ["-C", s.c.wt, "show", `${s.secret}:k.ts`], { env: safeGitEnv() })).stdout).toBe("const key = env();\n");
    const { logs } = await s.scan();
    expect(logs).toEqual([{ code: 0, stdout: expect.stringContaining("+const key = 'secret';"), stderr: "" }]);
  });

  it("gives the scanners the commit's files, never a file git status is told to skip or one that is not committed", async () => {
    const s = await pushedSecret();
    await s.c.git(s.c.wt, "update-index", "--skip-worktree", "k.ts");
    await writeFile(join(s.c.wt, "k.ts"), "const key = 'other';\n");
    for (const name of [".gitleaks.toml", ".gitleaksignore", ".semgrepignore", "osv-scanner.toml"]) await writeFile(join(s.c.wt, name), "x\n");
    // git status, as the scan used to check the files with, sees none of it.
    expect((await s.c.run("git", ["-C", s.c.wt, "status", "--porcelain", "--untracked-files=no"], { env: safeGitEnv() })).stdout).toBe("");
    const { files } = await s.scan();
    expect(files.get("k.ts")).toBe("const key = env();\n");
    // The commit's .gitattributes is left out: the scanners read no attributes, and the export applies none.
    expect([...files.keys()].sort()).toEqual(["k.ts", "src"]);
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
      // Each scanner's version, and gitleaks' scan. cve-lite, the last, gets no semgrep sign-in: test/cve-lite.test.ts.
      expect(envs).toHaveLength(5);
      expect(Object.keys(envs.pop() ?? {}).filter((key) => /^(GITLEAKS|OSV|SEMGREP)_/.test(key))).toEqual([]);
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
      ["cve-lite", "not-installed"],
      ["secret-store", "skipped"],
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

  /** Klyro's copy of o/r with the worktree's HEAD fetched, from the clone as GitHub. */
  async function copyOf(c: Awaited<ReturnType<typeof checkout>>) {
    const run: Runner = (program, args, options) => c.run(program, toGitHub(args, c.repoDir), options);
    const copy = openChecked(run, join(c.root, "state"), new FakeClock(), "o", "r");
    expect(await copy.fetch([await revOf(c.wt)])).toBeUndefined();
    return copy;
  }

  it("gives gitleaks' git Klyro's copy, and writes the commit's files, starting no driver the attributes name", async () => {
    const c = await checkout();
    const copy = await copyOf(c);
    const head = await revOf(c.wt);
    expect(await c.run("git", ["log", "-p", "--format=%s", head], { cwd: c.root, env: copy.historyEnv })).toMatchObject({ code: 0, stdout: expect.stringContaining("+one") });
    // A git that knows no GIT_ATTR_SOURCE reads no attributes either: the copy has no work tree and no HEAD of its own.
    const { GIT_ATTR_SOURCE: _source, ...older } = copy.historyEnv;
    expect(await c.run("git", ["log", "-p", head], { cwd: c.root, env: older })).toMatchObject({ code: 0, stdout: expect.stringContaining("+one") });
    expect(await copy.withFiles(head, async (dir) => readFile(join(dir, "src", "a.txt"), "utf8"))).toBe("one\n");
    // A git that knows no GIT_ATTR_SOURCE writes the files without the commit's .gitattributes too: its filter would change them.
    await c.git(c.root, "config", "--file", c.env.GIT_CONFIG_GLOBAL, "filter.Evil.x.smudge", "tr a-z A-Z");
    const olderRun: Runner = (program, args, options) => {
      const { GIT_ATTR_SOURCE: _gone, ...rest } = options?.env ?? {};
      return c.run(program, toGitHub(args, c.repoDir), { ...options, env: rest });
    };
    const olderCopy = openChecked(olderRun, join(c.root, "state"), new FakeClock(), "o", "r");
    expect(await olderCopy.withFiles(head, async (dir) => readFile(join(dir, "src", "a.txt"), "utf8"))).toBe("one\n");
    await expect(access(c.ran)).rejects.toThrow();
    expect(() => openChecked(c.run, c.root, new FakeClock(), "o", "..")).toThrow(/not a GitHub repo name/);
    expect(await copy.fetch(["HEAD"])).toMatch(/not a full commit sha/);
    // An optional commit is only ever a hint: one that does not parse is left out.
    expect(await copy.fetch([head], ["abc", ""])).toBeUndefined();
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
    const checked = { env: (await copyOf(c)).historyEnv };
    // What gitleaks and semgrep start, each with the other's environment too.
    const commands = [["log", "-p"], ["describe", "--always", "--dirty"], ["status"]];
    for (const env of [checked.env, noRepoEnv()]) {
      for (const args of commands) {
        await touched();
        await c.run("git", args, { cwd: c.wt, env });
      }
    }
    await expect(access(c.ran)).rejects.toThrow();
    expect(await c.run("git", ["log", "-p", await revOf(c.wt)], { cwd: c.wt, env: checked.env })).toMatchObject({ code: 0, stdout: expect.stringContaining("+[submodule") });
    for (const args of commands.slice(0, 2)) {
      await rm(c.ran, { force: true });
      await touched();
      await runProcess("git", ["-C", c.wt, ...args], { env: { ...process.env, ...c.env } });
      await access(c.ran);
    }
  });

  it("names the files git status is told not to look at on disk", async () => {
    const c = await checkout();
    await writeFile(join(c.wt, "b.txt"), "b\n");
    await c.git(c.wt, "add", "b.txt");
    await c.git(c.wt, "commit", "-qm", "b");
    const opened = await openWorktree(c.run, c.repoDir, c.wt);
    if ("problem" in opened) throw new Error(opened.problem);
    expect(await hiddenFromStatus(opened.git)).toEqual([]);
    await c.git(c.wt, "update-index", "--skip-worktree", "src/a.txt");
    await c.git(c.wt, "update-index", "--assume-unchanged", "b.txt");
    expect(await hiddenFromStatus(opened.git)).toEqual(["b.txt", "src/a.txt"]);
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
    expect((await scanOf(c.wt, join(c.root, "state"), c.run)).record.tools).toHaveLength(6);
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
