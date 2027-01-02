import { join } from "node:path";
import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import type { CodeHost, LinkedPull } from "../codehost/codehost.js";
import { codeHostFor } from "../codehost/registry.js";
import { type ContextDeps, createTrackService, outgoingCheck, secretStore, signInCodeHosts } from "../context.js";
import { appKeyProblem, installationClient, postCheckRun, readAppKey, revokeInstallationToken } from "../github/app.js";
import type { GitHubClient } from "../github/codehost.js";
import { CHECK_CONTEXT, CHECK_KINDS, type CheckKind, type Finding, type FindingsFile, type FindingsKind, changeFindingProblems, followUpProblems, historyProblems, parseFindings, renderBlock, requiredUnread, scanCoverage, settle, upsertQualitySection } from "../quality/report.js";
import { hasRollbackSection } from "../quality/pr-body.js";
import { parseProofResult, proofPlan, proofRefusal, prove, renderProofBlock, settleProof } from "../quality/proof.js";
import { realProveQueue } from "../quality/prove-queue.js";
import { NO_SCENARIO, parseScenarioFile, renderScenarioBlock, settleScenario } from "../quality/scenario.js";
import { checkRunOutput } from "../quality/check-run.js";
import { type CheckedRepo, openChecked } from "../quality/checked.js";
import { ScanError } from "../quality/diff.js";
import { changedFiles, holdLockfile, loadSbom, makeSboms } from "../quality/sbom.js";
import { compareSboms, renderSbomChanges } from "../quality/sbom-changes.js";
import { type ChangeScan, cveLitePlace, filterHint, isBlocking, loadScan, runScan, saveScan, SCAN_COMMAND, type ScanRecord, type ToolRun } from "../quality/scan.js";
import { CHECK_CHANGE_TRIAGE_ONLY, refuseInSession } from "../owner-only.js";
import { Refusal } from "../refusal.js";
import { NotSentError } from "../secret-store/outgoing.js";
import { Workspaces } from "../sessions/git.js";
import { protectedReadPathsFor, readCheckFile } from "../sessions/protected-paths.js";
import { readOpenTriageChange, recordedTriageChange } from "../sessions/triage-change.js";
import { hiddenFromStatus, NOT_A_WORKTREE, type OpenWorktree, openWorktree, SUBMODULE_COMMITS, type WorktreeGit } from "../sessions/safe-git.js";
import { numberedSteps } from "../tickets/brief.js";
import { safeText } from "../text.js";
import type { CommandIo } from "./io.js";
import { closingReferences } from "../github/closing.js";
import { githubParts, ticketFromParts } from "../github/refs.js";
import { type ChangeRef, changeRepoKey, changeUrl, formatChangeRef, formatTicketRef, parseTicketRef, type TicketRef, ticketRepoKey } from "../refs.js";
import { type CachedPull, getLinked } from "../github/linked-cache.js";

/** What a report needs of its PR: the clerk's cached read holds these. */
type ReportedPull = Pick<LinkedPull, "ref" | "url" | "headSha" | "baseRef">;

/** The PR a report is for, and its head. */
interface Reported<P extends ReportedPull = ReportedPull> {
  readonly host: CodeHost;
  readonly pull: P;
  readonly head: string;
  /** Before it writes, the report also refuses a PR that closed or changed its base since it was read. */
  readonly recheck: boolean;
}

/** The same, with the worktree that is at that head. */
interface AtHead<P extends ReportedPull> extends Reported<P> {
  readonly git: WorktreeGit;
}

interface SignedIn {
  readonly host: CodeHost;
  readonly viewer: string;
}

const CHANGE_OPTION = "a pull request on the triage's record, as owner/repo#n or its link, in place of a worktree and a ticket; for the triage session and the owner";
/** What to do when GitHub lacks the head it just named: nobody has to push. */
const HEAD_GONE = "GitHub named it as the pull request's head, so run this again";

/** What a report's problems tell the reader to run. Without a text, the one for a worktree stands. */
interface ReportHints {
  readonly scanCommand?: string;
  /** For a scan that starts too late. */
  readonly rescan?: string;
  /** For a head GitHub does not have. */
  readonly missing?: string;
}

function changeHints(change: ChangeRef): ReportHints {
  const scanCommand = `${SCAN_COMMAND} --change ${formatChangeRef(change)}`;
  return { scanCommand, rescan: `run \`${scanCommand}\` again`, missing: HEAD_GONE };
}

/** The list of packages in a security report's block, or the line that says why there is none. */
interface PackageList {
  readonly text: string;
  /** What the list was made from, as the records hold it; undefined without a list. */
  readonly source?: unknown;
}

const noList = (why: string) => `Packages: no list, ${why}`;
/** The longest body that gets the list, which leaves room below GitHub's own limit. */
const BODY_WITH_LIST_MAX = 65_000;
/** GitHub refuses a longer body. */
const BODY_MAX = 65_536;

/** What to do about the scan's check for stored secrets, one text per thing that blocks; none when it passed or had nothing to look for. */
function storedSecretHelp({ status, detail, findings, cause }: ToolRun): string[] {
  const found = findings.length > 0;
  const texts = found
    ? ["the pull request holds a stored secret. The owner has to revoke it where it was made and store the new one with `klyro secret set`; then scan and report this same head again. Neither a later commit nor a rewritten branch takes the value back."]
    : [];
  if (status !== "error") return texts;
  const help = {
    store: "The owner has to look at the secret store.",
    commit: "Scan again.",
    "commit-size": found ? "Do not rewrite the branch while it holds a stored secret." : "Rewrite the branch so that this commit is split into smaller ones, push it and scan again.",
  }[cause ?? "store"];
  return [...texts, `the check for stored secrets failed: ${detail}. ${help}`];
}

/** `klyro check scan` and `klyro check report`: the quality gate and the scenario result a worker records before its PR is ready. */
export function registerCheckCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const workspaces = new Workspaces(deps.run, deps.paths.stateDir);
  /** Klyro's copy of a repo, fetched from GitHub: what the scan and the reports read commits from. */
  const checkedRepo = (owner: string, repo: string, missing?: string) => openChecked(deps.run, deps.paths.stateDir, deps.clock ?? systemClock, owner, repo, missing);

  /** Refuses `--change` in a session that may not use it, before anything else is read, and beside an option it replaces. */
  const checkChangeOptions = (options: { readonly change?: string; readonly dir?: string; readonly ticket?: string; readonly base?: string }): void => {
    if (options.change === undefined) return;
    refuseInSession(deps.env, CHECK_CHANGE_TRIAGE_ONLY, "triage");
    for (const other of ["dir", "ticket", "base"] as const) {
      if (options[other] !== undefined) throw new Refusal(`--change takes no --${other}: the pull request's head and base come from GitHub`);
    }
  };

  /** A recorded pull request of the triage's, read fresh: open, and into the default branch. */
  const readRecorded = async (change: ChangeRef): Promise<Reported> => {
    const host = codeHostFor(await signInCodeHosts(deps), change);
    const { headSha, baseRef } = await readOpenTriageChange(host, change);
    return { host, pull: { ref: change, url: changeUrl(change), headSha, baseRef }, head: headSha, recheck: true };
  };

  const changeToScan = async (change: ChangeRef): Promise<ChangeScan> => {
    const { pull, head } = await readRecorded(change);
    const { owner, repo } = githubParts(change);
    return { change: { owner, repo, head, baseRef: pull.baseRef } };
  };

  /**
   * These commands run outside the sandbox, so they run git only in a worktree
   * of Klyro's clone: a worker can write any other checkout's git config.
   */
  const openAt = async (repoDir: string | undefined, dir: string): Promise<OpenWorktree> => {
    const opened = repoDir === undefined ? { problem: NOT_A_WORKTREE } : await openWorktree(deps.run, repoDir, dir);
    if ("problem" in opened) {
      throw new Error(`\`klyro check\` works only in a worktree of Klyro's own clone of the repo, and ${dir} cannot be used: ${opened.problem}; use the ticket's worktree, ${join(deps.paths.stateDir, "worktrees")}/<owner>/<repo>/<issue number>, as the current folder or with --dir`);
    }
    return opened;
  };

  // Not `klyro check prove`: `klyro check *` runs outside the worker's sandbox, and the test command is the PR's code.
  program
    .command("prove")
    .description("Show the PR's tests depend on its change: run the repo's test command at the head (it must pass), then with the non-test files put back to the merge base (it must fail); runs in the sandbox, no model")
    .option("--base <ref>", "the PR's base branch as origin/<branch>, fetched first with `klyro worker fetch`")
    .option("--out <file>", "where to write the result (JSON), outside the worktree")
    .option("--dir <path>", "the worktree; the current folder when omitted")
    .option("--here", "run the proof on this machine although the repo makes it in CI; only when your manager says so")
    .option("--restore", "only put back the files of an interrupted klyro prove")
    .action(async (options: { base?: string; out?: string; dir?: string; here?: boolean; restore?: boolean }) => {
      const end = await prove(
        {
          dir: options.dir ?? process.cwd(),
          ...(options.base !== undefined ? { base: options.base } : {}),
          ...(options.out !== undefined ? { out: options.out } : {}),
          ...(options.here === true ? { here: true } : {}),
          ...(options.restore === true ? { restore: true } : {}),
        },
        { run: deps.run, env: { ...deps.env }, ...(deps.clock !== undefined ? { clock: deps.clock } : {}), queue: deps.proveQueue ?? realProveQueue(), out: print },
      );
      if (end.code === 1) io.fail();
      else if (end.code !== 0) process.exitCode = end.code;
    });

  const check = program.command("check").description("The quality gate: scan a PR's diff, and record its security and code review, its proof and its scenario, on the PR");

  check
    .command("scan")
    .description("Run the installed scanners (gitleaks, osv-scanner, semgrep, cve-lite) on what this branch changes since its base, and look in its commits for values of the secret store; no model runs")
    .option("--dir <path>", "the ticket's worktree, made by Klyro; the current folder when omitted")
    .option("--base <ref>", "the branch the PR goes into, such as origin/main; the remote's default branch when omitted")
    .option("--change <change>", CHANGE_OPTION)
    .option("--json", "print the scan as JSON")
    .action(async (options: { dir?: string; base?: string; change?: string; json?: boolean }) => {
      checkChangeOptions(options);
      const change = options.change !== undefined ? await recordedTriageChange(deps.paths.stateDir, options.change) : undefined;
      const { config } = await loadConfig(deps.paths.configFile);
      const worktree = async () => {
        const dir = options.dir ?? process.cwd();
        return { worktree: await openAt(await workspaces.repoDirOf(dir), dir), ...(options.base !== undefined ? { base: options.base } : {}) };
      };
      const record = await runScan({
        run: deps.run,
        ...(change !== undefined ? await changeToScan(change) : await worktree()),
        checked: (owner, repo) => checkedRepo(owner, repo, change !== undefined ? HEAD_GONE : undefined),
        semgrepConfig: config.qualityGate.semgrepConfig,
        secretStore: secretStore(deps),
        clock: deps.clock ?? systemClock,
      });
      const file = await saveScan(deps.paths.stateDir, record);
      if (options.json) print(JSON.stringify(record, null, 2));
      else {
        print(`Scanned ${record.repo} at ${record.head.slice(0, 7)} against ${safeText(record.base)} (merge-base ${record.mergeBase.slice(0, 7)}).`);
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
      const found = record.tools.flatMap((t) => t.findings).filter((f) => isBlocking(f) && f.tool !== "secret-store");
      const unread = found.flatMap((f) => requiredUnread(f, required) ?? []);
      const blocking = found.filter((f) => requiredUnread(f, required) === undefined);
      const stored = record.tools.flatMap((t) => (t.tool === "secret-store" ? storedSecretHelp(t) : []));
      if (missing.length > 0) print(`BLOCKING: required scanner ${missing.map((t) => `${t.tool} ${t.status}`).join(", ")}; \`klyro doctor\` shows how to install it.`);
      for (const text of unread) print(`BLOCKING: ${safeText(text)}, so no disposition settles it; change the file until semgrep can read it, or ask the owner.`);
      if (blocking.length > 0) print(`BLOCKING: ${blocking.length} high or critical finding${blocking.length === 1 ? "" : "s"}; fix and scan again, or record each in the security report.`);
      for (const text of stored) print(`BLOCKING: ${safeText(text)}`);
      if (missing.length > 0 || unread.length > 0 || blocking.length > 0 || stored.length > 0) io.fail();
      // Last: the gate's result is saved, printed and set, and nothing of this can change it.
      const [owner = "", repo = ""] = record.repo.split("/");
      const lines = await makeSboms({
        place: (dir) => cveLitePlace({ run: deps.run }, { dir }),
        clock: deps.clock ?? systemClock,
        stateDir: deps.paths.stateDir,
        checked: checkedRepo(owner, repo),
        secretStore: secretStore(deps),
        repo: record.repo,
        mergeBase: record.mergeBase,
        head: record.head,
      });
      if (!options.json) for (const line of lines) print(line);
    });

  check
    .command("report")
    .description("Check a findings, proof or scenario result file, write it into the PR body and set the klyro/security, klyro/review, klyro/proof or klyro/scenario status on the PR's head")
    .requiredOption("--kind <kind>", `one of ${CHECK_KINDS.join(", ")}`)
    .requiredOption("--file <path>", "the findings file, the klyro prove result file (for klyro/proof) or the scenario result file (JSON; see the klyro:worker playbook)")
    .option("--ticket <issue>", "the ticket the PR closes; KLYRO_REF when omitted")
    .option("--dir <path>", "the ticket's worktree, made by Klyro; the current folder when omitted")
    .option("--change <change>", `${CHANGE_OPTION}; only for security and review`)
    .action(async (options: { kind: string; file: string; ticket?: string; dir?: string; change?: string }) => {
      checkChangeOptions(options);
      if (!(CHECK_KINDS as readonly string[]).includes(options.kind)) throw new Error(`--kind must be one of ${CHECK_KINDS.join(", ")}, not "${options.kind}"`);
      const kind = options.kind as CheckKind;
      if (options.change !== undefined && (kind === "proof" || kind === "scenario")) throw new Refusal(`--change takes no --kind ${kind}: Klyro asks a pull request of the triage's only for security and review`);
      const change = options.change !== undefined ? await recordedTriageChange(deps.paths.stateDir, options.change) : undefined;
      // This runs outside the worker's sandbox as the owner: never read for it what its deny rules keep from it.
      const list = await protectedReadPathsFor({ ...deps.paths, ...(deps.home !== undefined ? { home: deps.home } : {}) });
      const text = await readCheckFile(options.file, list);
      const ticketText = options.ticket ?? deps.env.KLYRO_REF;
      const ticket = () => {
        if (ticketText === undefined || ticketText === "") throw new Error("name the ticket with --ticket owner/repo#n");
        return parseTicketRef(ticketText);
      };
      const dir = options.dir ?? process.cwd();
      if (kind === "scenario") return reportScenario(text, options.file, ticket, dir);
      if (kind === "proof") return reportProof(text, options.file, ticket, dir);
      const parsed = parseFindings(text);
      const refuse = (heading: string, problems: readonly string[]) => {
        print(`${heading}; nothing was reported:`);
        for (const problem of problems) print(safeText(problem));
        io.fail();
      };
      if (parsed.file === undefined) return refuse(`${options.file} is not a valid findings file`, parsed.problems);
      if (change !== undefined) {
        const own = githubParts(change);
        const closes = (text: string) => closingReferences(text, ticketFromParts(own)).map(formatTicketRef);
        const problems = changeFindingProblems(parsed.file, { number: own.number, closes });
        if (problems.length > 0) return refuse(`${options.file} holds findings that do not fit ${formatChangeRef(change)}`, problems);
        return reportFindings(kind, parsed.file, await readRecorded(change), { hints: changeHints(change) });
      }
      const ref = ticket();
      const problems = followUpProblems(parsed.file, ref);
      if (problems.length > 0) return refuse(`${options.file} defers findings to follow-ups that do not fit ${formatTicketRef(ref)}`, problems);
      const at = await pullAtHead(ref, dir);
      const rollback = kind === "review" ? await briefRiskProblem(ref, at) : undefined;
      await reportFindings(kind, parsed.file, at, rollback !== undefined ? { rollback } : {});
    });

  /** The ticket's open PR by the owner, read fresh from GitHub, whose head this worktree must be at. */
  const freshPullAtHead = async (ticket: TicketRef, dir: string, signed?: SignedIn): Promise<AtHead<LinkedPull>> => {
    const { host, viewer } = signed ?? (await signInFor(ticket));
    const pull = (await host.changesClosing(ticket)).find((p) => p.state === "open" && p.author.toLowerCase() === viewer);
    if (pull === undefined) throw new Error(`${formatTicketRef(ticket)} has no open pull request of yours that closes it`);
    const at = await worktreeAt(pull, dir);
    if (at.head !== pull.headSha) {
      throw new Error(`this worktree is at ${at.head.slice(0, 7) || "an unknown commit"} but ${formatChangeRef(pull.ref)} is at ${pull.headSha.slice(0, 7)}; push or pull first, so the report covers the PR's head`);
    }
    return { host, pull, ...at, recheck: false };
  };

  /**
   * The same PR for a security, review or proof report, taken from the
   * clerk's read of the last 2 minutes (src/github/linked-cache.ts) when that
   * read holds the viewer's own open PR in the ticket's repo at the
   * worktree's exact head; otherwise read fresh. `publish` reads the PR from
   * GitHub again before it writes. A scenario report always reads fresh: it
   * needs the head's statuses, which the cache does not keep.
   */
  const pullAtHead = async (ticket: TicketRef, dir: string): Promise<AtHead<ReportedPull>> => {
    const signed = await signInFor(ticket);
    const mine = (p: CachedPull) =>
      p.state === "open" && p.author.toLowerCase() === signed.viewer && p.ref.provider === ticket.provider && changeRepoKey(p.ref) === ticketRepoKey(ticket);
    const cached = (await getLinked(deps.paths.cacheDir, ticket, (deps.clock ?? systemClock).now()))?.find(mine);
    if (cached !== undefined) {
      const at = await worktreeAt(cached, dir);
      if (at.head === cached.headSha) return { host: signed.host, pull: cached, ...at, recheck: true };
    }
    return freshPullAtHead(ticket, dir, signed);
  };

  /** The code host of the ticket, signed in, and the viewer's login in lower case. */
  const signInFor = async (ticket: TicketRef): Promise<SignedIn> => {
    const host = codeHostFor(await signInCodeHosts(deps), ticket);
    return { host, viewer: (await host.owner()).toLowerCase() };
  };

  /** The worktree of the PR's repo at `dir`, and its HEAD; an empty head when git cannot read it. */
  const worktreeAt = async (pull: ReportedPull, dir: string): Promise<{ head: string; git: WorktreeGit }> => {
    const pullRef = githubParts(pull.ref);
    const { git } = await openAt(workspaces.repoDir(pullRef.owner, pullRef.repo), dir);
    const local = await git(["rev-parse", "HEAD"]);
    return { head: local.code === 0 ? local.stdout.trim() : "", git };
  };

  /** Klyro's copy of the repo with the PR's head and the branches fetched from GitHub. */
  const fetched = async (owner: string, repo: string, head: string, optional: readonly string[] = [], missing?: string): Promise<CheckedRepo> => {
    const checked = checkedRepo(owner, repo, missing);
    const problem = await checked.fetch([head], optional.filter((c) => c !== head));
    if (problem !== undefined) throw new Error(problem);
    return checked;
  };

  /**
   * With `github.checksApp.id` set, signs in as the owner's Klyro GitHub App
   * for a security, review or proof report, before anything is written. Any
   * failure throws: no PR body write, no run and no status. Undefined for a
   * scenario report, with the id null, or when the App is not installed on
   * the PR's repo: the App is optional per repo, and the report then sets the
   * owner's status as without it. The clerk reads that status for a head with
   * no run from the App.
   */
  const appClientFor = async (kind: CheckKind, pull: ReportedPull): Promise<{ readonly client?: GitHubClient; readonly notInstalledOn?: string }> => {
    if (kind === "scenario") return {};
    const { config } = await loadConfig(deps.paths.configFile);
    const appId = config.github.checksApp.id;
    if (appId === null) return {};
    // The key is kept from sessions by their sandbox and deny rules: without them it is not.
    const problem = appKeyProblem(config);
    if (problem !== undefined) throw new Error(problem);
    const key = await readAppKey(deps.paths.configDir);
    const now = Math.floor((deps.clock ?? systemClock).now() / 1000);
    const parts = githubParts(pull.ref);
    const client = await installationClient({ appId, key, repo: parts, now, github: deps.github, outgoing: outgoingCheck(deps) });
    return client !== undefined ? { client } : { notInstalledOn: `${parts.owner}/${parts.repo}` };
  };

  /**
   * Writes the block into the PR body, then sets the status, or posts the
   * check run as the owner's Klyro GitHub App: a passed gate always has its
   * record written down. `source` is what the block was made from, as it was
   * read. It is checked for stored secrets first: the block's texts are cut
   * and changed, and could hold a part of a value that no comparison finds.
   */
  const publish = async (
    at: Reported,
    kind: CheckKind,
    { block: plain, packages, outcome, source, findings }: {
      readonly block: string;
      /** The same block with a list of packages, which the body gets only when it has room for it. */
      readonly packages?: { readonly text: string; readonly blockWith: (text: string) => string };
      readonly outcome: { state: "success" | "failure"; description: string; problems: readonly string[]; withheld?: true };
      /** What the block was made from, as it was read: never the block, whose texts are cut and changed. */
      readonly source: unknown;
      readonly findings?: readonly Finding[];
    },
  ): Promise<void> => {
    const { host, pull, head } = at;
    const withheld = outcome.withheld === true;
    // A withheld report sends fixed texts alone, and nothing of its source.
    await outgoingCheck(deps).check("GitHub", withheld ? [outcome] : [outcome, source]);
    const { client: app, notInstalledOn } = await appClientFor(kind, pull);
    const targetUrl = `${pull.url}#security-and-review`;
    let bodyNotSent: NotSentError | undefined;
    try {
      const fresh = await host.readChange(pull.ref);
      if (fresh.headSha !== head) throw new Error(`${formatChangeRef(pull.ref)} got a new push meanwhile (${fresh.headSha.slice(0, 7)}); check and report that head`);
      // The PR was open when it was first read (by the clerk, or for --change); it may have been closed or merged since.
      if (at.recheck && fresh.state !== "open") throw new Error(`${formatChangeRef(pull.ref)} was ${fresh.state} meanwhile; nothing was reported`);
      // The report measured its history against the base first read: a retarget since then voids it.
      if (at.recheck && fresh.baseRef !== pull.baseRef) throw new Error(`${formatChangeRef(pull.ref)} was retargeted to ${safeText(fresh.baseRef)} meanwhile; report again`);
      let block = plain;
      if (packages !== undefined) {
        const length = (candidate: string) => upsertQualitySection(fresh.body, kind, candidate).length;
        const full = packages.blockWith(packages.text);
        if (length(full) <= BODY_WITH_LIST_MAX) block = full;
        else {
          const short = packages.blockWith(noList("the pull request's body has no room for it."));
          // The line itself must not be what makes GitHub refuse the body.
          const fits = length(short) <= BODY_MAX;
          if (fits) block = short;
          print(`The pull request gets no list of packages: its body has no room for it${fits ? "" : ", nor for a line that says so"}. Shorten the body and report again.`);
        }
      }
      try {
        await host.writeChangeBody(pull.ref, upsertQualitySection(fresh.body, kind, block));
      } catch (error) {
        // The body already holds the value, or the placeholder of a secret of this session, so Klyro cannot
        // write it. The gate has to fail all the same.
        if (!withheld || !(error instanceof NotSentError)) throw error;
        bodyNotSent = error;
      }
      if (app !== undefined && kind !== "scenario") {
        await postCheckRun(app, githubParts(pull.ref), {
          name: CHECK_CONTEXT[kind],
          headSha: head,
          conclusion: outcome.state,
          completedAt: new Date((deps.clock ?? systemClock).now()).toISOString(),
          detailsUrl: targetUrl,
          output: checkRunOutput(kind, block, findings),
        });
      } else {
        await host.setStatus(pull.ref, head, { context: CHECK_CONTEXT[kind], state: outcome.state, description: outcome.description, targetUrl });
      }
      const recorded = app !== undefined && kind !== "scenario" ? `${CHECK_CONTEXT[kind]} check run` : CHECK_CONTEXT[kind];
      // A repo without the checks App keeps the owner's status; the result line says why it is a status.
      const why = notInstalledOn !== undefined ? ` (a status: the checks App is not installed on ${notInstalledOn})` : "";
      print(`${recorded} is ${outcome.state} on ${formatChangeRef(pull.ref)} at ${head.slice(0, 7)}${why}: ${safeText(outcome.description)}`);
    } finally {
      // The token dies with the report, whatever happened after the sign-in.
      if (app !== undefined) await revokeInstallationToken(app);
    }
    for (const problem of outcome.problems) print(`  open: ${safeText(problem)}`);
    if (bodyNotSent !== undefined) throw bodyNotSent;
    if (outcome.state !== "success") io.fail();
  };

  /**
   * The review report's check of the ticket's brief, run for every ticket
   * whether or not its brief has a `risk:` line. Throws, so nothing is
   * written and no status is set, when the brief cannot be read, when someone
   * other than the owner last edited it, or when the body has no brief and
   * someone other than the owner last edited it (a brief someone removed).
   * Otherwise returns the open problem for a `risk:` brief whose PR body has
   * no `## Rollback` section with text, or undefined. The problem is fixed
   * text and the level, never text from the brief or the body.
   */
  const briefRiskProblem = async (ticket: TicketRef, at: { host: CodeHost; pull: ReportedPull }): Promise<string | undefined> => {
    const { brief, problem, review, editedByOther } = await (await createTrackService(deps)).readBrief(ticket);
    if (problem !== undefined) throw new Error(`${formatTicketRef(ticket)} has a brief that cannot be read: ${problem}`);
    if (review === "untrusted" || (brief === undefined && editedByOther === true)) {
      throw new Error(`someone other than the owner last edited ${formatTicketRef(ticket)}; ask your manager with \`klyro worker ask\` before going on`);
    }
    if (brief?.risk === undefined) return undefined;
    const { body } = await at.host.readChange(at.pull.ref);
    if (hasRollbackSection(body)) return undefined;
    return `the brief says risk: ${brief.risk}; add a "## Rollback" section to the PR body saying how to undo this change, then report again`;
  };

  /**
   * The packages the pull request changes, by the two SBOMs of the scan;
   * undefined when it changes no lockfile. Never throws: the list changes
   * nothing about the gate.
   */
  const packageList = async (git: WorktreeGit, { repo, mergeBase, head }: ScanRecord): Promise<PackageList | undefined> => {
    let source: unknown;
    let text: string;
    try {
      const files = await changedFiles(git, mergeBase, head);
      if (!holdLockfile(files)) return undefined;
      const load = (commit: string) =>
        loadSbom(deps.paths.stateDir, repo, commit).catch((error: unknown) => {
          // One that does not parse counts as missing: the next scan makes it again.
          if (error instanceof ScanError) return undefined;
          throw error;
        });
      const [before, after] = [await load(mergeBase), await load(head)];
      if (before === undefined || after === undefined) {
        const missing = [...(before === undefined ? [mergeBase] : []), ...(after === undefined ? [head] : [])];
        return { text: noList(`since there is no SBOM of ${missing.map((commit) => commit.slice(0, 7)).join(" and ")}.`) };
      }
      const changes = compareSboms(before, after, files);
      text = renderSbomChanges(changes);
      source = [changes, text];
    } catch (error) {
      // Only its code or class: its own text could hold a text of a record.
      const { code, name } = error as NodeJS.ErrnoException;
      print(`The pull request gets no list of packages: it could not be made (${safeText(code ?? name)})`);
      return { text: noList("it could not be made.") };
    }
    try {
      // By itself, so that a text of a lockfile stops only the list and never the report.
      await outgoingCheck(deps).check("GitHub", source);
    } catch (error) {
      // A NotSentError says whether a secret was found or the store could not be read, and holds no value.
      print(`The pull request gets no list of packages. ${error instanceof NotSentError ? safeText(error.message) : "The check for stored secrets failed."}`);
      return { text: noList("its texts did not pass the check for stored secrets.") };
    }
    return { text, source };
  };

  /** Settles a security or review report and publishes it. */
  const reportFindings = async (kind: FindingsKind, findings: FindingsFile, at: Reported, { hints = {}, rollback }: { hints?: ReportHints; rollback?: string }): Promise<void> => {
    const { pull, head } = at;
    const pullRef = githubParts(pull.ref);
    const { config } = await loadConfig(deps.paths.configFile);
    const scan = kind === "security" ? await loadScan(deps.paths.stateDir, `${pullRef.owner}/${pullRef.repo}`, head, hints.scanCommand) : undefined;
    // The PR's own base, fresh: what the scan must cover and what review history is measured against.
    const base = `origin/${pull.baseRef}`;
    // The history comes from Klyro's copy, as GitHub has it: a worker's clone can show other content under a sha.
    // A reviewed head a rebase left behind may be gone from GitHub; the history then asks for that review again.
    const { git } = await fetched(pullRef.owner, pullRef.repo, head, [findings.reviewedHead], hints.missing);
    const settlement = settle({
      kind,
      file: findings,
      ...(scan !== undefined ? { scan } : {}),
      requiredScanners: config.qualityGate.requiredScanners,
      ...(hints.scanCommand !== undefined ? { scanCommand: hints.scanCommand } : {}),
      history: [...(await scanCoverage(git, scan, base, head, hints.rescan)), ...(await historyProblems(git, findings, head, base))],
      ...(rollback !== undefined ? { rollback } : {}),
    });
    const block = (packages?: string) =>
      renderBlock({ kind, file: findings, settlement, head, ...(scan !== undefined ? { scan } : {}), ...(packages !== undefined ? { packages } : {}) });
    const list = scan !== undefined && settlement.withheld !== true ? await packageList(git, scan) : undefined;
    await publish(at, kind, {
      block: block(),
      ...(list !== undefined ? { packages: { text: list.text, blockWith: block } } : {}),
      outcome: settlement,
      source: { findings, scan, packages: list?.source },
      findings: settlement.withheld === true ? [] : findings.findings,
    });
  };

  /**
   * Records `klyro prove`'s result as `klyro/proof`. Everything git decides
   * (the base, the merge base, the settings, the files, the skip) is read
   * again from Klyro's copy; only the runs are taken as the file says.
   */
  const reportProof = async (text: string, path: string, ticketRef: () => TicketRef, dir: string): Promise<void> => {
    const parsed = parseProofResult(text);
    if ("problems" in parsed) {
      print(`${path} is not a valid proof result file; nothing was reported:`);
      for (const problem of parsed.problems) print(safeText(problem));
      return io.fail();
    }
    const { result } = parsed;
    const at = await pullAtHead(ticketRef(), dir);
    const { pull, head } = at;
    const pullRef = githubParts(pull.ref);
    if (result.head !== head) {
      throw new Error(`the proof ran on ${result.head.slice(0, 7)} but ${formatChangeRef(pull.ref)} is at ${head.slice(0, 7)}; run klyro prove again on that head`);
    }
    // Never the worker's clone: it can show other content under a sha.
    const { git } = await fetched(pullRef.owner, pullRef.repo, head);
    const base = `origin/${pull.baseRef}`;
    const again = `run klyro worker fetch, then klyro prove --base ${base} again`;
    if (result.base !== base) throw new Error(`the proof ran against ${safeText(result.base)} but ${formatChangeRef(pull.ref)} goes into ${base}; ${again}`);
    const mb = await git(["merge-base", base, head]);
    if (mb.code !== 0) throw new Error(`could not find the merge base of ${base} and ${head.slice(0, 7)}: ${safeText(mb.stderr.trim())}`);
    const mergeBase = mb.stdout.trim();
    if (result.mergeBase !== mergeBase) {
      throw new Error(`the proof used the merge base ${result.mergeBase.slice(0, 7)} but GitHub's ${base} and ${head.slice(0, 7)} have ${mergeBase.slice(0, 7)}; ${again}`);
    }
    const plan = await proofPlan(git, mergeBase, head);
    const refusal = proofRefusal(result, plan);
    if (refusal !== undefined) throw new Error(refusal);
    await publish(at, "proof", { block: renderProofBlock(result, plan, head), outcome: settleProof(result, plan), source: { result, plan } });
  };

  const reportScenario = async (text: string, path: string, ticketRef: () => TicketRef, dir: string): Promise<void> => {
    const { file, problems } = parseScenarioFile(text);
    if (file === undefined) {
      print(`${path} is not a valid scenario result file; nothing was reported:`);
      for (const problem of problems) print(safeText(problem));
      return io.fail();
    }
    const ticket = ticketRef();
    const at = await freshPullAtHead(ticket, dir);
    if (file.head !== at.head) {
      throw new Error(`the scenario ran on ${file.head.slice(0, 7)} but ${formatChangeRef(at.pull.ref)} is at ${at.head.slice(0, 7)}; run it again on that head with a new helper`);
    }
    // The helper ran the files on disk, and the pass counts for the head: they must be the same, a file never added included.
    const hidden = await hiddenFromStatus(at.git);
    if (hidden.length > 0) {
      throw new Error(
        `git is told not to look at ${safeText(hidden.slice(0, 5).join(", "))}${hidden.length > 5 ? ` and ${hidden.length - 5} more` : ""} on disk (skip-worktree or assume-unchanged), so a change to them would not show; ` +
          "clear that with `git update-index --no-skip-worktree --no-assume-unchanged` on those files and run the scenario again",
      );
    }
    const dirty = await at.git(["status", "--porcelain", "--untracked-files=normal", SUBMODULE_COMMITS]);
    if (dirty.code !== 0) throw new Error(`git status failed in ${dir}: ${dirty.stderr.trim()}`);
    if (dirty.stdout.trim() !== "") {
      const files = dirty.stdout.trimEnd().split("\n");
      throw new Error(
        `the worktree has changes or files that are not committed (${safeText(files.slice(0, 5).map((f) => f.slice(3)).join(", "))}${files.length > 5 ? ` and ${files.length - 5} more` : ""}); ` +
          `commit and push what belongs in the PR and run the scenario again on the new head, or delete what the run left behind${await filterHint(at.git)}`,
      );
    }
    const { brief, problem, review } = await (await createTrackService(deps)).readBrief(ticket);
    if (brief === undefined) throw new Error(`${formatTicketRef(ticket)} ${problem === undefined ? "has no brief" : `has a brief that cannot be read: ${problem}`}`);
    if (review === "untrusted") throw new Error(`someone other than the owner last edited ${formatTicketRef(ticket)}; ask your manager with \`klyro worker ask\` before going on`);
    const scenario = brief.sections.Scenario;
    if (scenario === "") {
      const left = at.pull.statuses.find((s) => s.context === CHECK_CONTEXT.scenario);
      if (left === undefined || left.state === "success") throw new Error(`${formatTicketRef(ticket)}'s brief has no "## Scenario", so there is nothing to report`);
      return publish(at, "scenario", { block: "### Scenario: none\n\nThe brief has no scenario any more.", outcome: NO_SCENARIO, source: file });
    }
    const steps = numberedSteps(scenario);
    if (steps === 0) throw new Error(`${formatTicketRef(ticket)}'s "## Scenario" has no numbered steps, so a run cannot be checked for every step; ask your manager with \`klyro worker ask\` to number them ("1. ", "2. ")`);
    if (file.steps.length < steps) throw new Error(`the scenario has ${steps} numbered steps but the result lists ${file.steps.length}; list every step, with \`not-run\` for one the helper did not run`);
    const outcome = settleScenario(file, scenario);
    await publish(at, "scenario", { block: renderScenarioBlock(file, outcome), outcome, source: file });
  };
}
