import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { repoAccess } from "../codehost/access.js";
import type { Runner, RunResult } from "../exec.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { LEFT_OUT } from "../secret-store/forms.js";
import type { SecretStore } from "../secret-store/store.js";
import { remoteDefaultBranch } from "../sessions/git.js";
import { noRepoEnv, type OpenWorktree, SUBMODULE_COMMITS, type WorktreeGit } from "../sessions/safe-git.js";
import { safeText } from "../text.js";
import type { CheckedRepo } from "./checked.js";
import { type AdvisedRun, type Advisory, advisoryOf, CVE_LITE_INSTALL, CVE_LITE_TIMEOUT_MS, CVE_LITE_VERSION_ARGS, joinWithOsv, probeCveLite, runCveLite } from "./cve-lite.js";
import { DIFF_MAX_BYTES, DIFF_MAX_MB, diffPath, firstLine, overDiffLimit, PLAIN_DIFF, ScanError } from "./diff.js";
import { SEVERITIES, type Severity, severityOfScore } from "./severity.js";
import { cleanRun, openStoredSecrets, scanForStoredSecrets, type StoredSecrets } from "./stored-secrets.js";

export { diffPath, ScanError } from "./diff.js";
export { SEVERITIES, type Severity, severityOfScore } from "./severity.js";

/** The deterministic scanners `klyro check scan` runs, when installed. */
export const SCANNERS = ["gitleaks", "osv-scanner", "semgrep", "cve-lite"] as const;
export type ScannerName = (typeof SCANNERS)[number];

/**
 * Who reported a scan finding: a scanner, or Klyro itself for a diff that
 * changes what the scanners see (their config, ignore files, inline
 * suppressions) or adds a value of the secret store.
 */
export const SCAN_TOOLS = [...SCANNERS, "klyro", "secret-store"] as const;
export type ScanToolName = (typeof SCAN_TOOLS)[number];

/** One scanner finding, the same shape whichever tool found it. Never holds a secret's value. */
export const scanFindingSchema = z.strictObject({
  tool: z.enum(SCAN_TOOLS),
  rule: z.string(),
  severity: z.enum(SEVERITIES),
  file: z.string(),
  line: z.number().int().min(0).optional(),
  message: z.string(),
});
export type ScanFinding = z.infer<typeof scanFindingSchema>;

const toolRunSchema = z.strictObject({
  tool: z.enum(SCAN_TOOLS),
  /** ran: it ran and its output parsed. not-installed: the tool is missing. error: it ran and failed. skipped: nothing in the diff for it. */
  status: z.enum(["ran", "not-installed", "error", "skipped"]),
  detail: z.string(),
  findings: z.array(scanFindingSchema),
  /** Why the check for stored secrets is an error: the store, a commit git could not read, or one over the size limit. */
  cause: z.enum(["store", "commit", "commit-size"]).optional(),
});
export type ToolRun = z.infer<typeof toolRunSchema>;

const scanRecordSchema = z.strictObject({
  version: z.literal(1),
  repo: z.string(),
  head: z.string(),
  base: z.string(),
  mergeBase: z.string(),
  at: z.iso.datetime(),
  tools: z.array(toolRunSchema),
});
export type ScanRecord = z.infer<typeof scanRecordSchema>;

/** How each scanner reports its version; also tells whether it is installed. */
export const VERSION_ARGS: Readonly<Record<ScannerName, readonly string[]>> = {
  gitleaks: ["version"],
  "osv-scanner": ["--version"],
  semgrep: ["--version"],
  "cve-lite": CVE_LITE_VERSION_ARGS,
};

/** The commands that install each scanner; any one of a tool's commands does. */
export const INSTALL_COMMANDS: Readonly<Record<ScannerName, readonly string[]>> = {
  gitleaks: ["brew install gitleaks"],
  "osv-scanner": ["brew install osv-scanner"],
  semgrep: ["pipx install semgrep", "brew install semgrep"],
  "cve-lite": CVE_LITE_INSTALL,
};
export const INSTALL_HINTS: Readonly<Record<ScannerName, string>> = {
  gitleaks: INSTALL_COMMANDS.gitleaks.join(" or "),
  "osv-scanner": INSTALL_COMMANDS["osv-scanner"].join(" or "),
  semgrep: INSTALL_COMMANDS.semgrep.join(" or "),
  "cve-lite": INSTALL_COMMANDS["cve-lite"].join(" or "),
};

const TIMEOUT_MS: Readonly<Record<ScannerName, number>> = {
  gitleaks: 5 * 60_000,
  "osv-scanner": 5 * 60_000,
  semgrep: 10 * 60_000,
  "cve-lite": CVE_LITE_TIMEOUT_MS,
};

/** Lockfiles osv-scanner reads; a diff that touches none of them needs no dependency scan. */
export const LOCKFILES: ReadonlySet<string> = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "Cargo.lock",
  "go.mod",
  "Gemfile.lock",
  "composer.lock",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "requirements.txt",
  "pdm.lock",
  "mix.lock",
  "pubspec.lock",
  "gradle.lockfile",
  "packages.lock.json",
  "conan.lock",
  "renv.lock",
]);

/** More changed files than this and semgrep is skipped with a note, rather than run on a command line too long. */
const SEMGREP_MAX_FILES = 500;
/** semgrep's --timeout: seconds one rule may take on one file before semgrep gives up on it. */
const SEMGREP_RULE_TIMEOUT_S = 180;

interface ScanSettings {
  readonly run: Runner;
  /** Klyro's copy of the repo (`openChecked`), which every scanned commit and file comes from. */
  readonly checked: (owner: string, repo: string) => CheckedRepo;
  /** Passed to semgrep as --config. */
  readonly semgrepConfig: string;
  /** Its values are looked for in what the PR adds, and in every text of the record. */
  readonly secretStore: SecretStore;
  /** Dates the record, and times the runs of cve-lite, which share one limit. */
  readonly clock: Clock;
}

/** What a worktree has checked out. */
interface WorktreeScan {
  /**
   * The worktree, opened with `openWorktree`: the scan runs outside the sandbox,
   * on a folder a worker writes. Only its HEAD, origin and default branch are
   * read from it.
   */
  readonly worktree: OpenWorktree;
  /** The branch the PR goes into, such as origin/main; the remote's default branch when omitted. */
  readonly base?: string;
}

/** A pull request's head, as the code host names it. */
interface ChangeHead {
  readonly owner: string;
  readonly repo: string;
  readonly head: string;
  /** The name of the branch it goes into, such as main. */
  readonly baseRef: string;
}

/** A pull request named by itself; no worktree is read. */
export interface ChangeScan {
  readonly change: ChangeHead;
}

export type ScanOptions = ScanSettings & (WorktreeScan | ChangeScan);

/** The commit to scan, and how its base is found once Klyro's copy is fetched. */
interface ScanTarget {
  readonly owner: string;
  readonly name: string;
  readonly head: string;
  readonly baseIn: (copy: WorktreeGit) => Promise<string>;
}

/**
 * Scans what a PR changes: the commits since the merge-base with its base
 * branch (gitleaks), the lockfiles it touches (osv-scanner and cve-lite), and
 * the lines it adds or changes (semgrep). Code only; no model runs. A scanner that is not
 * installed is recorded as such, never as a pass.
 *
 * The record names one commit, the worktree's HEAD or the head of the pull
 * request it is given, and the scan reads it
 * only from Klyro's copy of the repo, fetched from GitHub: the diff, the
 * history gitleaks reads and the files semgrep and osv-scanner read are that
 * commit's as GitHub has it, whatever the worker's clone or worktree holds.
 * So the commit must be pushed first. No git call there, or in a scanner,
 * can start a program the repo names.
 *
 * The values of the secret store are looked for in every commit, and no text
 * of the record holds one.
 */
export async function runScan(options: ScanOptions): Promise<ScanRecord> {
  const { owner, name, head, baseIn } = "change" in options ? changeTarget(options) : await worktreeTarget(options);
  const stored = await openStoredSecrets(options.secretStore);
  try {
    return await scanTarget(options, { owner, name, head, baseIn }, stored);
  } catch (error) {
    // Such as git naming a file: the error is printed, so it may not hold a value either.
    if (stored.values?.holds((error as Error).message) === true) throw new ScanError(`the scan failed, and nothing was recorded; its error is ${LEFT_OUT}`);
    throw error;
  }
}

async function scanTarget(options: ScanOptions, { owner, name, head, baseIn }: ScanTarget, stored: StoredSecrets): Promise<ScanRecord> {
  const checked = options.checked(owner, name);
  const missing = await checked.fetch([head]);
  if (missing !== undefined) throw new ScanError(missing);
  const base = await baseIn(checked.git);
  const copy = gitOutput(checked.git);
  const mergeBase = (await copy(["merge-base", base, head])).trim();
  const changed = (await copy(["diff", "--name-only", "--diff-filter=d", "-z", SUBMODULE_COMMITS, mergeBase, head])).split("\0").filter((f) => f !== "");
  const diffArgs = ["-c", "core.quotePath=false", "diff", ...PLAIN_DIFF, "-U0", mergeBase, head];
  const diffed = await checked.git(diffArgs, 60_000, DIFF_MAX_BYTES);
  // Refused, never scanned in part: what the cut leaves out would go unseen.
  if (overDiffLimit(diffed)) {
    throw new ScanError(`the PR's diff is larger than ${DIFF_MAX_MB} MB as text (images count about double), so it was not scanned and nothing was recorded; split the PR into smaller ones`);
  }
  const diff = stdoutOf(diffArgs, diffed);
  const clean: Clean = (text) => stored.values?.clean(text) ?? text;
  const at = new Date(options.clock.now()).toISOString();
  const tools: AdvisedRun[] = [suppressions(diff, changed)];
  await checked.withFiles(head, async (dir) => {
    const place: ScanPlace = { dir, historyEnv: checked.historyEnv };
    for (const tool of SCANNERS) {
      const probe = tool === "cve-lite" ? await probeCveLite(cveLitePlace(options, place)) : await runScanner(options, place, tool, VERSION_ARGS[tool], 15_000);
      if (probe.code === 127) {
        tools.push({ tool, status: "not-installed", detail: `not installed; ${INSTALL_HINTS[tool]}`, findings: [] });
        continue;
      }
      tools.push(await runTool(tool, { ...options, ...place, head, mergeBase, changed, diff, clean, probe }));
    }
  });
  tools.push((await scanForStoredSecrets(checked.git, stored, [`${mergeBase}..${head}`], { head })).run);
  return { version: 1, repo: `${owner}/${name}`, head, base, mergeBase, at, tools: joinWithOsv(tools).map((run) => cleanRun(run, stored.values)) };
}

/** stdout as git wrote it: `-z` lists and diffs keep every byte. */
function stdoutOf(args: readonly string[], result: RunResult): string {
  if (result.code !== 0) throw new ScanError(`git ${args.join(" ")} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  return result.stdout;
}

const gitOutput = (on: WorktreeGit) => async (args: readonly string[]) => stdoutOf(args, await on(args, 60_000));

/** The worktree's HEAD, with every tracked change committed. */
async function worktreeTarget({ worktree, base }: WorktreeScan): Promise<ScanTarget> {
  const inWorktree = gitOutput(worktree.git);
  const [owner, name] = repoOfRemote(await inWorktree(["remote", "get-url", "origin"]))?.split("/") ?? [];
  if (owner === undefined || name === undefined) throw new ScanError("the origin remote is not a GitHub repository");
  const head = (await inWorktree(["rev-parse", "HEAD"])).trim();
  // Only the commit is scanned; a change that is not committed would be left out without a word.
  if ((await inWorktree(["status", "--porcelain", "--untracked-files=no", SUBMODULE_COMMITS])) !== "") {
    throw new ScanError(`the worktree has changes that are not committed; commit and push them, so the scan covers exactly HEAD${await filterHint(worktree.git)}`);
  }
  return { owner, name, head, baseIn: async (copy) => namedBase(copy, base ?? (await defaultBranch(worktree.git, owner, name))) };
}

/** The pull request's head, against the branch it goes into. */
function changeTarget({ change }: ChangeScan): ScanTarget {
  const base = `origin/${change.baseRef}`;
  const baseIn = async (copy: WorktreeGit) => {
    if (await isBranch(copy, change.baseRef)) return base;
    throw new ScanError(`the pull request goes into ${safeText(change.baseRef)}, which is not one of the branches fetched from GitHub`);
  };
  return { owner: change.owner, name: change.repo, head: change.head, baseIn };
}

/** Where the scanners run: the scanned commit's files, and the environment that gives gitleaks' git Klyro's copy. */
interface ScanPlace {
  readonly dir: string;
  readonly historyEnv: NodeJS.ProcessEnv;
}

/**
 * Runs a scanner in the commit's files. Scanners start git themselves (semgrep
 * even for its version): gitleaks' scan gets Klyro's copy, and every other
 * call, which reads only files, gets no repo at all. None gets the scanners'
 * own variables.
 */
async function runScanner(options: ScanSettings, at: ScanPlace, tool: ScannerName, args: readonly string[], timeoutMs: number): Promise<RunResult> {
  const env = tool === "gitleaks" && args[0] === "git" ? at.historyEnv : noRepoEnv();
  return options.run(tool, args, { timeoutMs, cwd: at.dir, env: withoutScannerSettings(env) });
}

/** cve-lite reads settings from the folder it starts in, so it gets folders of its own beside the commit's files. */
export const cveLitePlace = (options: Pick<ScanSettings, "run">, at: Pick<ScanPlace, "dir">) => ({ run: options.run, dir: at.dir, env: withoutScannerSettings(noRepoEnv()) });

/**
 * Variables the scanners read their settings from. Some replace the rules or
 * drop findings (GITLEAKS_CONFIG, SEMGREP_BASELINE_COMMIT), and the record
 * would not show it; the settings come from the repo and Klyro's config.
 */
const SCANNER_SETTING = /^(GITLEAKS|OSV|SEMGREP)_/;

/**
 * The environment without those variables, but with the owner's semgrep
 * sign-in, which `semgrepConfig` may need. A sign-in for another server goes
 * too: without that server's address, semgrep would send it to semgrep.dev.
 */
export function withoutScannerSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const otherSemgrepServer = Boolean(env.SEMGREP_URL) || Boolean(env.SEMGREP_APP_URL);
  return Object.fromEntries(Object.entries(env).filter(([key]) => (key === "SEMGREP_APP_TOKEN" && !otherSemgrepServer) || !SCANNER_SETTING.test(key)));
}

/**
 * The base as Klyro's copy names it: a branch on GitHub, `origin/<branch>`,
 * also when given as a bare branch name. The copy holds GitHub's branches
 * only, so a local branch or an unpushed commit is refused with what to pass.
 */
async function namedBase(git: WorktreeGit, base: string): Promise<string> {
  const branch = base.replace(/^origin\//, "");
  if (!base.startsWith("-") && (await isBranch(git, branch))) return `origin/${branch}`;
  throw new ScanError(`--base must name a branch on GitHub, such as origin/main; "${base}" is not one of the branches fetched from GitHub`);
}

/** Looked up as a ref, spelt in full, since `rev-parse` would also take an expression that names any commit: the copy also holds tags and pull requests' heads after a search, and one of those as the base would hide the commits to scan. */
async function isBranch(git: WorktreeGit, branch: string): Promise<boolean> {
  return (await git(["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`])).code === 0;
}

/** origin's default branch, such as origin/main; asks GitHub when the clone never recorded it. */
async function defaultBranch(git: WorktreeGit, owner: string, repo: string): Promise<string> {
  const head = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head.code === 0) return head.stdout.trim();
  const asked = await remoteDefaultBranch(git, owner, repo);
  if ("problem" in asked) throw new ScanError(`could not find origin's default branch (${asked.problem}); pass --base origin/<branch>`);
  return `origin/${asked.branch}`;
}

/** A text as it may be recorded; called on a scanner's own text before that is cut. */
type Clean = (text: string) => string;
const asItIs: Clean = (text) => text;

interface ToolContext extends ScanSettings, ScanPlace {
  readonly head: string;
  readonly mergeBase: string;
  readonly changed: readonly string[];
  /** `git diff -U0` of the PR, in a fixed format whatever the user's git config. */
  readonly diff: string;
  readonly clean: Clean;
  /** What the tool's version call gave. */
  readonly probe: RunResult;
}

/**
 * What to add to a "not committed" error when a changed file has a git filter;
 * empty otherwise. Klyro's git runs no filter, so it can take such a file for
 * a changed one until a later `git status` records it as unchanged.
 */
export async function filterHint(git: WorktreeGit): Promise<string> {
  const changed = (await git(["diff", "--name-only", "-z", SUBMODULE_COMMITS, "HEAD"])).stdout.split("\0").filter((f) => f !== "");
  if (changed.length === 0) return "";
  // Reading attributes starts no program. Output: path, attribute and value, each ended by a NUL.
  const fields = (await git(["check-attr", "-z", "filter", "--", ...changed.slice(0, 200)])).stdout.split("\0");
  if (!fields.some((value, i) => i % 3 === 2 && value !== "unspecified" && value !== "unset")) return "";
  return ". If `git status` shows no change, a git filter such as Git LFS is why: run `git status` again a few seconds after the last change, then retry";
}

/** Files that change what the scanners report; a PR touching them needs the owner's eye. */
const SCANNER_CONFIG = new Set([".gitleaks.toml", ".gitleaksignore", ".semgrepignore", ".semgrep.yml", ".semgrep.yaml", "osv-scanner.toml"]);
/** cve-lite's exclusions and accepted findings. */
const CVE_LITE_CONFIG = /(^|\/)\.cve-lite\/(config|baseline[^/]*)\.json$/;
const SUPPRESSION = /gitleaks:allow|nosemgrep/;

/**
 * Findings for a diff that switches the scanners off for itself: it adds or
 * changes a scanner's config or ignore file, or adds an inline suppression.
 * Each is high, so it needs a recorded disposition before the gate passes.
 */
export function suppressions(diff: string, changed: readonly string[]): ToolRun {
  const findings: ScanFinding[] = [];
  for (const file of changed) {
    if (SCANNER_CONFIG.has(file.split("/").at(-1) ?? "") || CVE_LITE_CONFIG.test(file)) {
      findings.push({ tool: "klyro", rule: "scanner-config", severity: "high", file, message: "the PR changes a scanner's config or ignore file" });
    }
  }
  let file: string | undefined;
  let line = 0;
  let previous = "";
  for (const text of diff.split("\n")) {
    const header = previous.startsWith("--- ") && text.startsWith("+++ ");
    previous = text;
    if (header) {
      file = diffPath(text.slice(4));
      continue;
    }
    const hunk = HUNK.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (text.startsWith("+") && file !== undefined) {
      if (SUPPRESSION.test(text)) findings.push({ tool: "klyro", rule: "inline-suppression", severity: "high", file, line, message: "the PR adds an inline scanner suppression" });
      line += 1;
    }
  }
  return { tool: "klyro", status: "ran", detail: `${findings.length} finding${findings.length === 1 ? "" : "s"}`, findings };
}

async function runTool(tool: ScannerName, ctx: ToolContext): Promise<AdvisedRun> {
  const run = (args: readonly string[]) => runScanner(ctx, ctx, tool, args, TIMEOUT_MS[tool]);
  const failed = (code: number, stderr: string): ToolRun => ({
    tool,
    status: "error",
    detail: code === 124 ? `timed out after ${TIMEOUT_MS[tool] / 60_000} minutes` : `exit ${code}: ${firstLine(ctx.clean(stderr))}`,
    findings: [],
  });
  switch (tool) {
    case "gitleaks": {
      // --redact keeps secret values out of its output; the parser drops them too.
      const args = ["git", "--no-banner", "--redact", "--exit-code", "0", "--report-format", "json", "--report-path", "-", `--log-opts=${ctx.mergeBase}..${ctx.head}`, "."];
      const result = await run(args);
      if (result.code !== 0) return failed(result.code, result.stderr);
      return parsed(ctx, tool, result.stdout, parseGitleaks);
    }
    case "osv-scanner": {
      const lockfiles = ctx.changed.filter((f) => LOCKFILES.has(f.split("/").at(-1) ?? ""));
      if (lockfiles.length === 0) return { tool, status: "skipped", detail: "the diff changes no lockfile", findings: [] };
      const args = ["scan", "source", "--format", "json", ...lockfiles.map((f) => `--lockfile=${f}`)];
      const result = await run(args);
      // 0: nothing known; 1: vulnerabilities found. Anything else did not scan.
      if (result.code !== 0 && result.code !== 1) return failed(result.code, result.stderr);
      let advisories = new Map<ScanFinding, Advisory>();
      const osv = parsed(ctx, tool, result.stdout, (stdout) => {
        const found = parseOsvPackages(stdout, ctx.dir);
        if (result.code === 1 && found.length === 0) throw new Error("it reported vulnerabilities but listed none");
        advisories = new Map(found.map(({ finding, ...pkg }) => [finding, advisoryOf(finding, pkg)]));
        return found.map(({ finding }) => finding);
      });
      return { ...osv, advisories };
    }
    case "semgrep": {
      if (ctx.changed.length === 0) return { tool, status: "skipped", detail: "the diff changes no file", findings: [] };
      if (ctx.changed.length > SEMGREP_MAX_FILES) {
        return { tool, status: "error", detail: `the diff changes ${ctx.changed.length} files, over ${SEMGREP_MAX_FILES}; scan it by hand`, findings: [] };
      }
      // semgrep's own limit per rule and file is 5 seconds of wall time, which a large file passes on a busy machine;
      // a whole run is still bounded by TIMEOUT_MS. One rule out of time already fails the scan, so semgrep gives up
      // on that file then (its default is after three) and the run ends in time to name the rule and the file.
      const args = ["scan", "--config", ctx.semgrepConfig, "--json", "--quiet", "--metrics", "off", "--timeout", String(SEMGREP_RULE_TIMEOUT_S), "--timeout-threshold", "1", "--", ...ctx.changed];
      const result = await run(args);
      if (result.code === 124) return { tool, status: "error", detail: `timed out after ${TIMEOUT_MS[tool] / 60_000} minutes; ${BUSY_MACHINE}`, findings: [] };
      if (result.code !== 0 && result.code !== 1) return failed(result.code, result.stderr);
      const lines = changedLines(ctx.diff);
      const known = new Set(ctx.changed);
      return parsedThen(ctx, tool, result.stdout, (stdout) => parseSemgrep(stdout, ctx.clean), ({ findings, failed: unscanned }) => {
        if (unscanned.length > 0) return { tool, status: "error", detail: semgrepFailure(unscanned), findings: [] };
        // A finding is dropped only when its file's changed lines are known and it is on none of them.
        return ran(tool, findings.filter((f) => f.line === undefined || !known.has(f.file) || !lines.has(f.file) || touches(lines, f.file, f.line)));
      });
    }
    case "cve-lite":
      return runCveLite({ ...cveLitePlace(ctx, ctx), clock: ctx.clock, probe: ctx.probe, changed: ctx.changed, clean: ctx.clean });
  }
}

function ran(tool: ScannerName, findings: ScanFinding[]): ToolRun {
  return { tool, status: "ran", detail: `${findings.length} finding${findings.length === 1 ? "" : "s"}`, findings };
}

function parsed(ctx: ToolContext, tool: ScannerName, stdout: string, parse: (stdout: string) => ScanFinding[]): ToolRun {
  return parsedThen(ctx, tool, stdout, parse, (findings) => ran(tool, findings));
}

/** The run `use` makes of a scanner's parsed output; output that does not parse fails the scan. */
function parsedThen<T>(ctx: ToolContext, tool: ScannerName, stdout: string, parse: (stdout: string) => T, use: (output: T) => ToolRun): ToolRun {
  let output: T;
  try {
    output = parse(stdout);
  } catch (error) {
    // The parser quotes the output, cut anywhere.
    const why = ctx.clean(stdout) === stdout ? (error as Error).message : LEFT_OUT;
    return { tool, status: "error", detail: `its output did not parse: ${why}`, findings: [] };
  }
  return use(output);
}

const gitleaksSchema = z.array(
  z.looseObject({ RuleID: z.string(), Description: z.string().optional(), File: z.string(), StartLine: z.number().optional(), Commit: z.string().optional() }),
);

/**
 * gitleaks' JSON report. Every leak is critical: a secret pushed to GitHub is
 * exposed whatever its kind. Only the rule, file, line and commit are kept;
 * `Secret` and `Match` are dropped, so no secret reaches the state or a PR.
 */
export function parseGitleaks(stdout: string): ScanFinding[] {
  return gitleaksSchema.parse(JSON.parse(stdout)).map((leak) => ({
    tool: "gitleaks",
    rule: leak.RuleID,
    severity: "critical",
    file: leak.File,
    ...(leak.StartLine !== undefined ? { line: leak.StartLine } : {}),
    message: `${leak.Description ?? leak.RuleID}${leak.Commit ? ` in commit ${leak.Commit.slice(0, 12)}` : ""}`,
  }));
}

const osvSchema = z.looseObject({
  results: z
    .array(
      z.looseObject({
        source: z.looseObject({ path: z.string() }),
        packages: z
          .array(
            z.looseObject({
              package: z.looseObject({ name: z.string(), version: z.string().optional(), ecosystem: z.string().optional() }),
              vulnerabilities: z
                .array(
                  z.looseObject({
                    id: z.string(),
                    aliases: z.array(z.string()).nullish(),
                    summary: z.string().optional(),
                    database_specific: z.looseObject({ severity: z.string().optional() }).optional(),
                  }),
                )
                .default([]),
              groups: z.array(z.looseObject({ ids: z.array(z.string()), aliases: z.array(z.string()).nullish(), max_severity: z.string().optional() })).default([]),
            }),
          )
          .default([]),
      }),
    )
    .default([]),
});

/** A finding of osv-scanner, with the package it is about and every id of its vulnerability. */
interface OsvFinding {
  readonly finding: ScanFinding;
  readonly name: string;
  readonly version: string | undefined;
  readonly ids: readonly string[];
}

/** osv-scanner's JSON: one finding per group of aliased advisories, at the group's highest CVSS score. */
export function parseOsv(stdout: string, dir: string): ScanFinding[] {
  return parseOsvPackages(stdout, dir).map(({ finding }) => finding);
}

function parseOsvPackages(stdout: string, dir: string): OsvFinding[] {
  const data = osvSchema.parse(JSON.parse(stdout));
  const findings: OsvFinding[] = [];
  const prefix = dir.endsWith("/") ? dir : `${dir}/`;
  for (const result of data.results) {
    const file = result.source.path.startsWith(prefix) ? result.source.path.slice(prefix.length) : result.source.path;
    for (const pkg of result.packages) {
      const groups = pkg.groups.length > 0 ? pkg.groups : pkg.vulnerabilities.map((v) => ({ ids: [v.id], aliases: undefined, max_severity: undefined }));
      for (const group of groups) {
        const vulns = pkg.vulnerabilities.filter((v) => group.ids.includes(v.id));
        const named = vulns.map((v) => v.database_specific?.severity).find((s) => s !== undefined);
        const id = group.ids[0] ?? "unknown";
        const finding: ScanFinding = {
          tool: "osv-scanner",
          rule: id,
          severity: severityOfScore(group.max_severity, named),
          file,
          message: `${pkg.package.name}${pkg.package.version ? `@${pkg.package.version}` : ""}: ${group.ids.join(", ")}${vulns[0]?.summary ? ` (${vulns[0].summary})` : ""}`,
        };
        const ids = [...group.ids, ...(group.aliases ?? []), ...vulns.flatMap((v) => v.aliases ?? [])];
        findings.push({ finding, name: pkg.package.name, version: pkg.package.version, ids });
      }
    }
  }
  return findings;
}

const semgrepSchema = z.looseObject({
  results: z
    .array(
      z.looseObject({
        check_id: z.string(),
        path: z.string(),
        start: z.looseObject({ line: z.number() }),
        extra: z.looseObject({ message: z.string().optional(), severity: z.string().optional() }),
      }),
    )
    .default([]),
  errors: z
    .array(
      z.looseObject({
        path: z.string().optional(),
        level: z.string().optional(),
        // A name ("Timeout"), or a name and its places (["PartialParsing", [{ start: { line } }]]).
        type: z.union([z.string(), z.tuple([z.string()]).rest(z.unknown())]).optional(),
        rule_id: z.string().optional(),
        message: z.string().optional(),
      }),
    )
    .default([]),
});

/** A file or the run semgrep could not scan, and why. */
export interface SemgrepFailure {
  /** The file, "its rules" for an error that stops the whole run, or "a file it does not name". */
  target: string;
  /** semgrep's error type, such as Timeout, OutOfMemory or Syntax error. */
  kind: string;
  /** The rule it was running, when semgrep names one. */
  rule?: string;
  /** The first line of semgrep's message. */
  message?: string;
}

export interface SemgrepOutput {
  findings: ScanFinding[];
  /** What semgrep could not scan: the gate fails on any of these. */
  failed: SemgrepFailure[];
}

/**
 * semgrep's JSON; ERROR is high, WARNING medium, INFO low, and its newer
 * labels map as named. A PartialParsing warning means semgrep could not parse
 * a part of the file and ran its rules on the rest: the scan still counts, and
 * the file gets one high `partial-parse` finding. That finding has no line, so
 * the filter on changed lines keeps it: the places semgrep reports are not all
 * it missed, and code on one line can put the error on another. A "Syntax
 * error" warning means it could not parse the file at all: the other files were
 * scanned, and this one gets one high `not-parsed` finding, with no line either.
 * Any other error that names a file (a rule that ran out of time or memory)
 * goes in `failed`, as do a parse error of a file it does not name and an error
 * that stops the whole run. `clean` gets each text
 * that is kept only in part, before the cut.
 */
export function parseSemgrep(stdout: string, clean = asItIs): SemgrepOutput {
  const data = semgrepSchema.parse(JSON.parse(stdout));
  const failed: SemgrepFailure[] = [];
  const partial = new Map<string, number[]>();
  const unparsed = new Set<string>();
  for (const e of data.errors) {
    const kind = (Array.isArray(e.type) ? e.type[0] : e.type) ?? "error";
    const atError = e.level?.toLowerCase() === "error";
    if (e.path && kind === "PartialParsing" && !atError) {
      partial.set(e.path, [...(partial.get(e.path) ?? []), ...(Array.isArray(e.type) ? partialLines(e.type[1]) : [])]);
      continue;
    }
    if (e.path && kind === "Syntax error" && !atError) {
      unparsed.add(e.path);
      continue;
    }
    if (e.path === undefined && !PARSE_ERRORS.has(kind) && !atError) continue;
    const message = e.message === undefined ? undefined : firstLine(clean(e.message));
    failed.push({ target: e.path || (PARSE_ERRORS.has(kind) ? NO_FILE : "its rules"), kind, ...(e.rule_id !== undefined && { rule: clean(e.rule_id) }), ...(message !== undefined && message !== "" && { message }) });
  }
  const findings: ScanFinding[] = data.results.map((r) => ({
    tool: "semgrep",
    rule: r.check_id,
    severity: semgrepSeverity(r.extra.severity),
    file: r.path,
    line: r.start.line,
    message: firstLine(clean(r.extra.message ?? r.check_id)),
  }));
  for (const file of unparsed) findings.push({ tool: "semgrep", rule: NOT_PARSED_RULE, severity: "high", file, message: NOT_PARSED });
  for (const [file, lines] of partial) findings.push({ tool: "semgrep", rule: "partial-parse", severity: "high", file, message: partialMessage(lines) });
  return { findings, failed };
}

/** The rule of the finding for a file semgrep could not parse at all; where semgrep is required, no disposition settles it (`settle`). */
export const NOT_PARSED_RULE = "not-parsed";
const NOT_PARSED = "semgrep could not parse this file and scanned none of it: read all the PR's changes to it for what the scan would have caught";

const NO_FILE = "a file it does not name";

/** The types semgrep gives a file it could not parse in part, or at all. */
const PARSE_ERRORS = new Set(["PartialParsing", "Syntax error"]);

/** The lines a PartialParsing error names; none when its places do not read. */
function partialLines(places: unknown): number[] {
  const parsed = z.array(z.looseObject({ start: z.looseObject({ line: z.number() }) })).safeParse(places);
  return parsed.success ? parsed.data.map((p) => p.start.line) : [];
}

function partialMessage(lines: readonly number[]): string {
  const at = [...new Set(lines)].sort((a, b) => a - b).map(String);
  const where = at.length === 0 ? "a part of this file" : `this file at line${at.length === 1 ? "" : "s"} ${listed(at)}`;
  return `semgrep could not parse ${where}, and may have missed code anywhere in the file, not only there: read all the PR's changes to it for what the scan would have caught`;
}

/** The detail for a semgrep run that could not scan something: what, why, and what to do. */
function semgrepFailure(failed: readonly SemgrepFailure[]): string {
  const byTarget = new Map<string, SemgrepFailure[]>();
  for (const f of failed) byTarget.set(f.target, [...(byTarget.get(f.target) ?? []), f]);
  const what = listed([...byTarget].map(([target, fs]) => `${target} (${[...new Set(fs.map(reason))].join("; ")})`));
  const todo: string[] = [];
  if (failed.some((f) => OUT_OF_RESOURCES.has(f.kind))) todo.push(BUSY_MACHINE);
  const other = failed.find((f) => !OUT_OF_RESOURCES.has(f.kind));
  if (other !== undefined) todo.push(`run semgrep by hand${other.target === "its rules" || other.target === NO_FILE ? "" : ` on ${other.target}`}, with the config qualityGate.semgrepConfig names, to see the whole error`);
  return `it could not scan ${what}; ${todo.join("; ")}`;
}

const BUSY_MACHINE = "a busy machine can cause running out of time or memory, so run `klyro check scan` again when fewer sessions run";

const OUT_OF_RESOURCES = new Set(["Timeout", "OutOfMemory"]);

function reason(f: SemgrepFailure): string {
  const rule = f.rule === undefined ? "" : ` ${f.rule.split(".").at(-1) ?? f.rule}`;
  switch (f.kind) {
    case "Timeout":
      return `rule${rule} ran out of time, over ${SEMGREP_RULE_TIMEOUT_S} s`;
    case "OutOfMemory":
      return `rule${rule} ran out of memory`;
    default:
      return f.message?.replace(/:$/, "") ?? f.kind;
  }
}

function listed(items: readonly string[]): string {
  return `${items.slice(0, 3).join(", ")}${items.length > 3 ? ` and ${items.length - 3} more` : ""}`;
}

function semgrepSeverity(label: string | undefined): Severity {
  switch (label?.toUpperCase()) {
    case "CRITICAL":
      return "critical";
    case "ERROR":
    case "HIGH":
      return "high";
    case "WARNING":
    case "MEDIUM":
      return "medium";
    default:
      return "low";
  }
}

/** The new-side lines each file's hunks add or change, from `git diff -U0`. */
export function changedLines(diff: string): Map<string, Array<readonly [number, number]>> {
  const map = new Map<string, Array<readonly [number, number]>>();
  let file: string | undefined;
  let previous = "";
  for (const line of diff.split("\n")) {
    const header = previous.startsWith("--- ") && line.startsWith("+++ ");
    previous = line;
    if (header) {
      file = diffPath(line.slice(4));
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk && file !== undefined) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count === 0) continue;
      const ranges = map.get(file);
      if (ranges === undefined) map.set(file, [[start, start + count - 1]]);
      else ranges.push([start, start + count - 1]);
    }
  }
  return map;
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

function touches(lines: Map<string, Array<readonly [number, number]>>, file: string, line: number): boolean {
  return (lines.get(file) ?? []).some(([from, to]) => line >= from && line <= to);
}

/** owner/repo from a GitHub remote URL (https or ssh); undefined for any other host. */
export function repoOfRemote(url: string): string | undefined {
  const found = repoAccess.github.originRepo(url);
  return found === undefined ? undefined : `${found.owner}/${found.repo}`;
}

/** Where a scan of one repo at one head is kept: `<state>/checks/<owner>__<repo>/<head>.json`. */
export function scanFile(stateDir: string, repo: string, head: string): string {
  return commitFile(stateDir, "checks", repo, head);
}

/** The file of one commit of a repo in a folder of the state: `<state>/<folder>/<owner>__<repo>/<commit>.json`. */
export function commitFile(stateDir: string, folder: "checks" | "sboms", repo: string, commit: string): string {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new ScanError(`"${commit}" is not a commit sha`);
  return join(repoFolder(stateDir, folder, repo), `${commit}.json`);
}

/** The folder of a repo's files in a folder of the state. */
export function repoFolder(stateDir: string, folder: "checks" | "sboms", repo: string): string {
  return join(stateDir, folder, repo.toLowerCase().replace("/", "__").replace(/[^a-z0-9_.-]/g, "-"));
}

export async function saveScan(stateDir: string, record: ScanRecord): Promise<string> {
  const file = scanFile(stateDir, record.repo, record.head);
  await ensurePrivateDir(dirname(file));
  await writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

/** The command that scans a worktree; for a pull request named by itself, `--change` follows. */
export const SCAN_COMMAND = "klyro check scan";

/** The scan of this repo at this head, or undefined when none was run. `command` is what the error of a damaged one says to run. */
export async function loadScan(stateDir: string, repo: string, head: string, command = SCAN_COMMAND): Promise<ScanRecord | undefined> {
  let text: string;
  try {
    text = await readFile(scanFile(stateDir, repo, head), "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  const damaged = () => new ScanError(`the stored scan of ${repo} at ${head.slice(0, 7)} does not parse; run \`${command}\` again`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw damaged();
  }
  const parsed = scanRecordSchema.safeParse(raw);
  if (!parsed.success) throw damaged();
  return parsed.data;
}

/** Scanner findings that block the security gate until settled. */
export function isBlocking(finding: ScanFinding): boolean {
  return finding.severity === "critical" || finding.severity === "high";
}
