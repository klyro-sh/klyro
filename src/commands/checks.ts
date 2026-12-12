import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { type ContextDeps, createTrackService, signIn } from "../context.js";
import { fetchViewer, type GitHubClient } from "../github/client.js";
import { fetchLinkedPulls, type LinkedPull, readPull, setCommitStatus, setPullBody } from "../github/pulls.js";
import { CHECK_CONTEXT, CHECK_KINDS, type CheckKind, type FindingsFile, type FindingsKind, historyProblems, parseFindings, renderBlock, scanCoverage, settle, upsertQualitySection } from "../quality/report.js";
import { NO_SCENARIO, parseScenarioFile, renderScenarioBlock, settleScenario } from "../quality/scenario.js";
import { isBlocking, loadScan, runScan, saveScan } from "../quality/scan.js";
import { Workspaces } from "../sessions/git.js";
import { openWorktree } from "../sessions/safe-git.js";
import { numberedSteps } from "../tickets/brief.js";
import { formatIssueRef, type IssueRef, parseIssueRef } from "../tickets/ref.js";
import { safeText } from "../text.js";
import type { CommandIo } from "./tracks.js";

/** `klyro check scan` and `klyro check report`: the quality gate and the scenario result a worker records before its PR is ready. */
export function registerCheckCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const check = program.command("check").description("The quality gate: scan a PR's diff, and record its security and code review, and its scenario, on the PR");

  check
    .command("scan")
    .description("Run the installed scanners (gitleaks, osv-scanner, semgrep) on what this branch changes since its base; no model runs")
    .option("--dir <path>", "the worktree to scan; the current folder when omitted")
    .option("--base <ref>", "the branch the PR goes into, such as origin/main; the remote's default branch when omitted")
    .option("--json", "print the scan as JSON")
    .action(async (options: { dir?: string; base?: string; json?: boolean }) => {
      const { config } = await loadConfig(deps.paths.configFile);
      const record = await runScan({
        run: deps.run,
        dir: options.dir ?? process.cwd(),
        ...(options.base !== undefined ? { base: options.base } : {}),
        semgrepConfig: config.qualityGate.semgrepConfig,
        now: (deps.clock ?? systemClock).now(),
      });
      const file = await saveScan(deps.paths.stateDir, record);
      if (options.json) print(JSON.stringify(record, null, 2));
      else {
        print(`Scanned ${record.repo} at ${record.head.slice(0, 7)} against ${record.base} (merge-base ${record.mergeBase.slice(0, 7)}).`);
        for (const run of record.tools) {
          print(`${run.tool}: ${run.status}, ${safeText(run.detail)}`);
          for (const f of run.findings) {
            print(`  ${f.severity.toUpperCase()} ${safeText(f.file)}${f.line !== undefined ? `:${f.line}` : ""} ${f.tool} ${safeText(f.rule)}: ${safeText(f.message)}`);
          }
        }
        print(`Saved ${file}.`);
      }
      const required = config.qualityGate.requiredScanners;
      const missing = record.tools.filter((t) => (t.status === "not-installed" || t.status === "error") && (required as readonly string[]).includes(t.tool));
      const blocking = record.tools.flatMap((t) => t.findings).filter(isBlocking);
      if (missing.length > 0) print(`BLOCKING: required scanner ${missing.map((t) => `${t.tool} ${t.status}`).join(", ")}; \`klyro doctor\` shows how to install it.`);
      if (blocking.length > 0) print(`BLOCKING: ${blocking.length} high or critical finding${blocking.length === 1 ? "" : "s"}; fix and scan again, or record each in the security report.`);
      if (missing.length > 0 || blocking.length > 0) io.fail();
    });

  check
    .command("report")
    .description("Check a findings or scenario result file, write it into the PR body and set the klyro/security, klyro/review or klyro/scenario status on the PR's head")
    .requiredOption("--kind <kind>", `one of ${CHECK_KINDS.join(", ")}`)
    .requiredOption("--file <path>", "the findings or scenario result file (JSON; see the klyro:worker playbook)")
    .option("--ticket <issue>", "the ticket the PR closes; KLYRO_REF when omitted")
    .option("--dir <path>", "the worktree; the current folder when omitted")
    .action(async (options: { kind: string; file: string; ticket?: string; dir?: string }) => {
      if (!(CHECK_KINDS as readonly string[]).includes(options.kind)) throw new Error(`--kind must be one of ${CHECK_KINDS.join(", ")}, not "${options.kind}"`);
      const kind = options.kind as CheckKind;
      const text = await readFile(options.file, "utf8");
      const ticketText = options.ticket ?? deps.env.KLYRO_REF;
      const ticket = () => {
        if (ticketText === undefined || ticketText === "") throw new Error("name the ticket with --ticket owner/repo#n");
        return parseIssueRef(ticketText);
      };
      const dir = options.dir ?? process.cwd();
      if (kind === "scenario") return reportScenario(text, options.file, ticket, dir);
      const parsed = parseFindings(text);
      if (parsed.file === undefined) {
        print(`${options.file} is not a valid findings file; nothing was reported:`);
        for (const problem of parsed.problems) print(safeText(problem));
        return io.fail();
      }
      await reportFindings(kind, parsed.file, ticket(), dir);
    });

  const gitIn = (dir: string) => (args: readonly string[]) => deps.run("git", ["-C", dir, ...args], { timeoutMs: 30_000 });

  /** The ticket's open PR by the owner, whose head this worktree must be at. */
  const pullAtHead = async (ticket: IssueRef, dir: string): Promise<{ client: GitHubClient; pull: LinkedPull; head: string }> => {
    const client = await signIn(deps);
    const viewer = (await fetchViewer(client)).login;
    const pull = (await fetchLinkedPulls(client, ticket)).find((p) => p.state === "open" && p.author.toLowerCase() === viewer.toLowerCase());
    if (pull === undefined) throw new Error(`${formatIssueRef(ticket)} has no open pull request of yours that closes it`);
    const local = await gitIn(dir)(["rev-parse", "HEAD"]);
    const head = local.stdout.trim();
    if (local.code !== 0 || head !== pull.headSha) {
      throw new Error(`this worktree is at ${head.slice(0, 7) || "an unknown commit"} but ${formatIssueRef(pull.ref)} is at ${pull.headSha.slice(0, 7)}; push or pull first, so the report covers the PR's head`);
    }
    return { client, pull, head };
  };

  /** Writes the block into the PR body, then sets the status: a passed gate always has its record written down. */
  const publish = async (
    at: { client: GitHubClient; pull: LinkedPull; head: string },
    kind: CheckKind,
    block: string,
    outcome: { state: "success" | "failure"; description: string; problems: readonly string[] },
  ): Promise<void> => {
    const { client, pull, head } = at;
    const fresh = await readPull(client, pull.ref);
    if (fresh.headSha !== head) throw new Error(`${formatIssueRef(pull.ref)} got a new push meanwhile (${fresh.headSha.slice(0, 7)}); check and report that head`);
    await setPullBody(client, pull.ref, upsertQualitySection(fresh.body, kind, block));
    await setCommitStatus(client, pull.ref, head, {
      context: CHECK_CONTEXT[kind],
      state: outcome.state,
      description: outcome.description,
      targetUrl: `${pull.url}#security-and-review`,
    });
    print(`${CHECK_CONTEXT[kind]} is ${outcome.state} on ${formatIssueRef(pull.ref)} at ${head.slice(0, 7)}: ${safeText(outcome.description)}`);
    for (const problem of outcome.problems) print(`  open: ${safeText(problem)}`);
    if (outcome.state !== "success") io.fail();
  };

  const reportFindings = async (kind: FindingsKind, findings: FindingsFile, ticket: IssueRef, dir: string): Promise<void> => {
    const git = gitIn(dir);
    const at = await pullAtHead(ticket, dir);
    const { pull, head } = at;
    const { config } = await loadConfig(deps.paths.configFile);
    const scan = kind === "security" ? await loadScan(deps.paths.stateDir, `${pull.ref.owner}/${pull.ref.repo}`, head) : undefined;
    // The PR's own base, fresh: what the scan must cover and what review history is measured against.
    const base = `origin/${pull.baseRef}`;
    await deps.run("git", ["-C", dir, "fetch", "--quiet", "origin", pull.baseRef], { timeoutMs: 120_000 });
    const settlement = settle({
      kind,
      file: findings,
      ...(scan !== undefined ? { scan } : {}),
      requiredScanners: config.qualityGate.requiredScanners,
      history: [...(await scanCoverage(git, scan, base, head)), ...(await historyProblems(git, findings, head, base))],
    });
    await publish(at, kind, renderBlock({ kind, file: findings, settlement, head, ...(scan !== undefined ? { scan } : {}) }), settlement);
  };

  const reportScenario = async (text: string, path: string, ticketRef: () => IssueRef, dir: string): Promise<void> => {
    const { file, problems } = parseScenarioFile(text);
    if (file === undefined) {
      print(`${path} is not a valid scenario result file; nothing was reported:`);
      for (const problem of problems) print(safeText(problem));
      return io.fail();
    }
    const ticket = ticketRef();
    const at = await pullAtHead(ticket, dir);
    if (file.head !== at.head) {
      throw new Error(`the scenario ran on ${file.head.slice(0, 7)} but ${formatIssueRef(at.pull.ref)} is at ${at.head.slice(0, 7)}; run it again on that head with a new helper`);
    }
    // The helper ran the files on disk, and the pass counts for the head: they must be the same, a file never added included.
    const { owner, repo } = at.pull.ref;
    const worktree = await openWorktree(deps.run, new Workspaces(deps.run, deps.paths.stateDir).repoDir(owner, repo), dir);
    if ("problem" in worktree) {
      throw new Error(`a scenario is reported only from a worktree of Klyro's clone of ${owner}/${repo}, and ${dir} cannot be used: ${worktree.problem}; run this in the ticket's worktree or name it with --dir`);
    }
    const dirty = await worktree.git(["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=dirty"]);
    if (dirty.code !== 0) throw new Error(`git status failed in ${dir}: ${dirty.stderr.trim()}`);
    if (dirty.stdout.trim() !== "") {
      const files = dirty.stdout.trimEnd().split("\n");
      throw new Error(
        `the worktree has changes or files that are not committed (${safeText(files.slice(0, 5).map((f) => f.slice(3)).join(", "))}${files.length > 5 ? ` and ${files.length - 5} more` : ""}); ` +
          "commit and push what belongs in the PR and run the scenario again on the new head, or delete what the run left behind",
      );
    }
    const { brief, problem, review } = await (await createTrackService(deps)).readBrief(ticket);
    if (brief === undefined) throw new Error(`${formatIssueRef(ticket)} ${problem === undefined ? "has no brief" : `has a brief that cannot be read: ${problem}`}`);
    if (review === "untrusted") throw new Error(`someone other than the owner last edited ${formatIssueRef(ticket)}; ask your manager with \`klyro worker ask\` before going on`);
    const scenario = brief.sections.Scenario;
    if (scenario === "") {
      const left = at.pull.statuses.find((s) => s.context === CHECK_CONTEXT.scenario);
      if (left === undefined || left.state === "success") throw new Error(`${formatIssueRef(ticket)}'s brief has no "## Scenario", so there is nothing to report`);
      return publish(at, "scenario", "### Scenario: none\n\nThe brief has no scenario any more.", NO_SCENARIO);
    }
    const steps = numberedSteps(scenario);
    if (steps === 0) throw new Error(`${formatIssueRef(ticket)}'s "## Scenario" has no numbered steps, so a run cannot be checked for every step; ask your manager with \`klyro worker ask\` to number them ("1. ", "2. ")`);
    if (file.steps.length < steps) throw new Error(`the scenario has ${steps} numbered steps but the result lists ${file.steps.length}; list every step, with \`not-run\` for one the helper did not run`);
    const outcome = settleScenario(file, scenario);
    await publish(at, "scenario", renderScenarioBlock(file, outcome), outcome);
  };
}
