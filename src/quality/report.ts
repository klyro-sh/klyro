import { z } from "zod";
import type { RunResult } from "../exec.js";
import { type TicketRef, ticketShortId } from "../refs.js";
import { SUBMODULE_COMMITS } from "../sessions/safe-git.js";
import { followUpPrefix, trackerClosings, trackerLinks } from "../tracker/closings.js";
import { isBlocking, NOT_PARSED_RULE, SCAN_COMMAND, SCAN_TOOLS, type ScanFinding, type ScannerName, type ScanRecord, SEVERITIES } from "./scan.js";
import { FILE_NAME } from "./stored-secrets.js";
import { jsonProblem, schemaProblems } from "./problems.js";

export const CHECK_KINDS = ["security", "review", "proof", "scenario"] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
/** The kinds reported from a findings file; a scenario (scenario.ts) and a proof (proof.ts) have their own files. */
export type FindingsKind = Exclude<CheckKind, "scenario" | "proof">;

/** The commit status each kind sets on the PR's head; the clerk's quality gate and scenario gate read them. */
export const CHECK_CONTEXT: Readonly<Record<CheckKind, string>> = { security: "klyro/security", review: "klyro/review", proof: "klyro/proof", scenario: "klyro/scenario" };

/** A full commit sha, as findings and proof result files name them. */
export const sha = z.string().regex(/^[0-9a-f]{40}$/, "must be a full 40-character commit sha");
const reason = z.string().trim().min(10, "give the reason and its evidence").max(1000);

const FOLLOW_UP = "must be a GitHub issue's number or a Linear issue's id such as ABC-12";
/**
 * The follow-up of a deferred finding: a GitHub issue's number, or a Linear
 * issue's id in capitals. Each check carries the message, since a union's own
 * shows only when the value has no option's type.
 */
const followUp = z.union(
  [
    z.number(FOLLOW_UP).int(FOLLOW_UP).positive(FOLLOW_UP),
    z
      .string(FOLLOW_UP)
      .regex(/^[A-Za-z][A-Za-z0-9]{0,19}-[1-9][0-9]{0,15}$/, FOLLOW_UP)
      .transform((id) => id.toUpperCase()),
  ],
  FOLLOW_UP,
);

const dispositionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("fixed"), commit: z.string().regex(/^[0-9a-f]{7,40}$/, "must be a commit sha") }),
  z.strictObject({ kind: z.literal("declined"), reason }),
  z.strictObject({ kind: z.literal("deferred"), reason, issue: followUp }),
  /** A leaked secret: revoked and replaced; the reason says where. */
  z.strictObject({ kind: z.literal("rotated"), reason }),
]);

const findingSchema = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,20}$/, "must be a short id such as S1"),
    /** review: a reviewer helper found it and the verify pass kept it. scanner: from `klyro check scan`. */
    source: z.enum(["review", "scanner"]).default("review"),
    tool: z.enum(SCAN_TOOLS).optional(),
    rule: z.string().min(1).max(200).optional(),
    severity: z.enum(SEVERITIES),
    file: z.string().min(1).max(300),
    line: z.number().int().min(1).optional(),
    title: z.string().trim().min(1).max(200),
    /** The concrete way it fails: input, steps, what goes wrong. */
    scenario: z.string().trim().min(1).max(2000).optional(),
    confidence: z.enum(["high", "medium", "low"]).optional(),
    /** The verify pass's verdict; refuted findings are left out of the file. */
    verdict: z.enum(["confirmed", "plausible"]).optional(),
    disposition: dispositionSchema,
  })
  .superRefine((f, ctx) => {
    // Only the store decides: once the value is replaced or removed there, the next scan finds nothing.
    if (f.tool === "secret-store" || f.file.trim() === FILE_NAME) {
      ctx.addIssue({ code: "custom", message: `no entry settles a stored secret in the pull request: the owner replaces it (\`klyro secret set\`) or removes it, and then the same head is scanned and reported again` });
      return;
    }
    if (f.source === "scanner" && (f.tool === undefined || f.rule === undefined)) {
      ctx.addIssue({ code: "custom", message: "a scanner finding names its tool and rule, as `klyro check scan` printed them" });
    }
    if (f.source === "review") {
      for (const key of ["scenario", "confidence", "verdict"] as const) {
        if (f[key] === undefined) ctx.addIssue({ code: "custom", path: [key], message: "a review finding needs it" });
      }
    }
    // A pushed secret stays in GitHub's history: only revoking it settles it.
    if (f.tool === "gitleaks" && f.disposition.kind !== "rotated") {
      ctx.addIssue({ code: "custom", path: ["disposition", "kind"], message: "a gitleaks finding is settled only as rotated, with where the secret was revoked" });
    }
    if (f.disposition.kind === "rotated" && f.tool !== "gitleaks") {
      ctx.addIssue({ code: "custom", path: ["disposition", "kind"], message: "rotated is only for a gitleaks finding" });
    }
  });

export const findingsFileSchema = z
  .strictObject({
    version: z.literal(1),
    /** The head the reviewer helpers read. Later commits must be test-only or the fixes named below. */
    reviewedHead: sha,
    findings: z.array(findingSchema).max(200),
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    for (const [i, f] of file.findings.entries()) {
      if (seen.has(f.id)) ctx.addIssue({ code: "custom", path: ["findings", i, "id"], message: `${f.id} is used twice` });
      seen.add(f.id);
    }
  });

export type FindingsFile = z.infer<typeof findingsFileSchema>;
export type Finding = FindingsFile["findings"][number];

/** Parses a findings file, listing every problem at once. */
export function parseFindings(text: string): { file?: FindingsFile; problems: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { problems: [jsonProblem(error)] };
  }
  const result = findingsFileSchema.safeParse(raw);
  if (!result.success) return { problems: [schemaProblems(result.error)] };
  return { file: result.data, problems: [] };
}

/**
 * What is wrong with the Linear ids a file's findings are deferred to, for
 * the ticket the report is for: an id is another issue of the ticket's own
 * team, and nothing the PR body would say about the finding closes it or links
 * the PR to it: the clerk does not merge a PR linked to a second issue. A
 * number is not checked.
 */
export function followUpProblems(file: FindingsFile, ticket: TicketRef): string[] {
  const own = ticketShortId(ticket);
  const team = followUpPrefix(ticket);
  return file.findings.flatMap((f) => {
    if (f.disposition.kind !== "deferred" || typeof f.disposition.issue === "number") return [];
    const id = f.disposition.issue;
    if (team === undefined) return [`${f.id}: ${id} is a Linear issue's id, but the ticket is not on Linear; give the number of the follow-up's GitHub issue`];
    if (!id.startsWith(team)) return [`${f.id}: ${id} is not an issue of the ticket's own Linear team, whose ids start with ${team}`];
    if (id === own) return [`${f.id}: ${id} is the ticket itself; name the follow-up it is deferred to`];
    const names = (read: typeof trackerClosings) => shownTexts(f).some((text) => read(text, ticket)?.includes(id) === true);
    if (names(trackerLinks)) return [`${f.id}: its title or reason would link the PR to ${id}, and the clerk does not merge a PR linked to a second issue; reword it without a linking word such as "part of" or "related to" before the id`];
    return names(trackerClosings) ? [`${f.id}: its title or reason would close ${id} when the PR merges; reword it without a closing word such as "fix" before the id`] : [];
  });
}

/** A pull request named by itself, as the check of its findings needs it. */
export interface ReportedChange {
  readonly number: number;
  /** The issues that `text` in its body closes when it merges, by its code host's rules. */
  readonly closes: (text: string) => readonly string[];
}

/**
 * The same for a report on a pull request named by itself: its fixes go to a
 * GitHub repo, so only a number fits, and not its own. No finding may close an issue at all:
 * the security and the review report share the PR body, so the words of one can
 * close a follow-up only the other names.
 */
export function changeFindingProblems(file: FindingsFile, change: ReportedChange): string[] {
  return file.findings.flatMap((f) => {
    if (f.disposition.kind === "deferred" && typeof f.disposition.issue === "string") {
      return [`${f.id}: ${f.disposition.issue} is a Linear issue's id, but the pull request's fixes go to a GitHub repo; give the number of the follow-up's GitHub issue`];
    }
    if (f.disposition.kind === "deferred" && f.disposition.issue === change.number) return [`${f.id}: #${change.number} is the pull request itself; name the follow-up it is deferred to`];
    const closed = new Set(shownTexts(f).flatMap(change.closes));
    return [...closed].map((issue) => `${f.id}: its title or reason would close ${issue} when the PR merges; reword it without a closing word such as "fix" before the issue`);
  });
}

/** What the PR body shows of a finding. The whole line too: a backtick in one field can end a code span that hides a closing word in another. */
const shownTexts = (f: Finding): string[] => [inline(f.title, 200), dispositionText(f), findingLine(f)];

export interface Settlement {
  readonly state: "success" | "failure";
  /** For the commit status; GitHub keeps 140 characters. */
  readonly description: string;
  /** What keeps the gate closed; empty on success. */
  readonly problems: readonly string[];
  /** Missing scanners the config lets pass, written in the status and the PR body. */
  readonly gaps: readonly string[];
  /** The pull request gets `description` alone: no finding, problem or path of this report. */
  readonly withheld?: true;
}

/**
 * What a pull request says while the scan found a stored secret, or could not
 * look for one. It can be public, and the secret still works: nothing in it may
 * lead a reader to the value.
 */
export const HOLDS_STORED_SECRET = "This pull request holds a stored secret that the owner has to replace.";
export const STORED_SECRET_CHECK_FAILED = "The check of this pull request for stored secrets failed.";

/** Which of the two holds for a scan; undefined when neither does, or for a scan made before that check. */
function storedSecretText(scan: ScanRecord | undefined): string | undefined {
  const runs = scan?.tools ?? [];
  if (runs.some((run) => run.findings.some((f) => f.tool === "secret-store"))) return HOLDS_STORED_SECRET;
  return runs.some((run) => run.tool === "secret-store" && run.status === "error") ? STORED_SECRET_CHECK_FAILED : undefined;
}

/**
 * What is wrong when a required scanner read none of a file: it did not do its
 * work there, and no disposition stands in for it. Undefined for any other finding.
 */
export function requiredUnread(found: ScanFinding, requiredScanners: readonly ScannerName[]): string | undefined {
  if (found.tool !== "semgrep" || found.rule !== NOT_PARSED_RULE || !requiredScanners.includes("semgrep")) return undefined;
  return `semgrep could not parse ${found.file}; it is required (qualityGate.requiredScanners)`;
}

/**
 * Decides a kind's status from a parsed findings file and, for security,
 * the scan of the same head. Every finding in the file already has a
 * disposition (the schema makes sure); this adds what only the scan knows.
 */
export function settle(input: {
  kind: FindingsKind;
  file: FindingsFile;
  scan?: ScanRecord;
  requiredScanners: readonly ScannerName[];
  /** Problems found in git: the history (historyProblems) and what the scan covered (scanCoverage). */
  history: readonly string[];
  /** A `## Rollback` problem for a risky brief; listed after every other problem. */
  rollback?: string;
  /** What scans this head, for the problem of a missing scan. */
  scanCommand?: string;
}): Settlement {
  const withheld = input.kind === "security" ? storedSecretText(input.scan) : undefined;
  if (withheld !== undefined) {
    const problems = [`run \`${input.scanCommand ?? SCAN_COMMAND}\` to see where and what to do; the pull request does not say it, since it can be public`];
    return { state: "failure", description: withheld, problems, gaps: [], withheld: true };
  }
  const problems = [...input.history];
  const gaps: string[] = [];
  if (input.kind === "security") {
    if (input.scan === undefined) {
      problems.push(`no scan of this head; run \`${input.scanCommand ?? SCAN_COMMAND}\` first`);
    } else {
      for (const run of input.scan.tools) {
        if (run.status !== "not-installed" && run.status !== "error") continue;
        const what = `${run.tool} ${run.status === "error" ? "failed" : "not installed"}`;
        if ((input.requiredScanners as readonly string[]).includes(run.tool)) problems.push(`${what} (${run.detail}); it is required (qualityGate.requiredScanners)`);
        else gaps.push(what);
      }
      for (const found of input.scan.tools.flatMap((run) => run.findings).filter(isBlocking)) {
        const entry = input.file.findings.find(
          (f) => f.source === "scanner" && f.tool === found.tool && f.rule === found.rule && f.file === found.file && (f.line === undefined || f.line === found.line),
        );
        const where = `${found.tool} ${found.rule} at ${found.file}${found.line !== undefined ? `:${found.line}` : ""}`;
        const unread = requiredUnread(found, input.requiredScanners);
        if (unread !== undefined) problems.push(unread);
        else if (entry === undefined) problems.push(`${found.severity} ${where} is not settled; fix it and scan again, or record it with a disposition`);
        else if (entry.disposition.kind === "fixed") problems.push(`${entry.id}: ${where} is recorded as fixed but the scan of this head still finds it`);
      }
    }
  } else if (input.file.findings.some((f) => f.source === "scanner")) {
    problems.push("scanner findings belong in the security report, not the review report");
  }
  if (input.rollback !== undefined) problems.push(input.rollback);
  if (problems.length > 0) return { state: "failure", description: problems[0] ?? "", problems, gaps };
  const counts = countDispositions(input.file);
  const gapText = gaps.length > 0 ? `; allowed gap: ${gaps.join(", ")}` : "";
  return { state: "success", description: `${counts}${gapText}`, problems, gaps };
}

function countDispositions(file: FindingsFile): string {
  if (file.findings.length === 0) return "No findings";
  const by = (kind: string) => file.findings.filter((f) => f.disposition.kind === kind).length;
  const parts = [`${by("fixed")} fixed`, `${by("rotated")} rotated`, `${by("declined")} declined`, `${by("deferred")} deferred`].filter((p) => !p.startsWith("0 "));
  return `${file.findings.length} finding${file.findings.length === 1 ? "" : "s"} settled: ${parts.join(", ")}`;
}

/**
 * A test file by its path: a test folder, or a test or spec suffix as
 * JavaScript, Python, Go and Ruby name them. A `spec/` or `fixtures/` folder
 * alone does not count: it may hold anything.
 */
export function isTestPath(path: string): boolean {
  return (
    /(^|\/)(tests?|__tests__)\//.test(path) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) ||
    /(^|\/)test_[^/]+\.py$|_test\.(py|go)$|_spec\.rb$/.test(path)
  );
}

type Git = (args: readonly string[]) => Promise<RunResult>;

const splitZ = (text: string) => text.split("\0").filter((f) => f !== "");

/**
 * Whether the scan covers the whole PR: it must start at the PR's merge-base
 * with `base` (such as origin/main), or before it. A scan from a later
 * commit (`--base HEAD~1`) would leave part of the PR unscanned. `rescan`
 * says how to scan it again.
 */
export async function scanCoverage(git: Git, scan: ScanRecord | undefined, base: string, head: string, rescan = `run \`${SCAN_COMMAND}\` without --base`): Promise<string[]> {
  if (scan === undefined) return [];
  const mergeBase = await git(["merge-base", base, head]);
  if (mergeBase.code !== 0) return [`could not find the merge-base of ${base} and ${head.slice(0, 7)}: ${mergeBase.stderr.trim()}`];
  const expected = mergeBase.stdout.trim();
  if (scan.mergeBase === expected || (await git(["merge-base", "--is-ancestor", scan.mergeBase, expected])).code === 0) return [];
  return [`the scan started at ${scan.mergeBase.slice(0, 7)}, after the PR's merge-base ${expected.slice(0, 7)} with ${base}; ${rescan}`];
}

/**
 * What in the branch's history the findings file does not cover: a fix
 * commit that is not in the head, or a change after the reviewed head that
 * the reviewers have not read. Tests (added or changed, not deleted) and,
 * in a fix commit, the files of the findings it fixes need no new review.
 * Merge commits count by what they change beyond their parents (a conflict
 * resolution); commits that came from `base` do not count. After a rebase,
 * the files whose content differs from the reviewed head need review.
 */
export async function historyProblems(git: Git, file: FindingsFile, head: string, base: string): Promise<string[]> {
  const problems: string[] = [];
  const fixes = file.findings.flatMap((f) => (f.disposition.kind === "fixed" ? [{ id: f.id, commit: f.disposition.commit, file: f.file }] : []));
  for (const fix of fixes) {
    if ((await git(["merge-base", "--is-ancestor", fix.commit, head])).code !== 0) {
      problems.push(`${fix.id}: the fix commit ${fix.commit} is not in the head ${head.slice(0, 7)}; push it first`);
    }
  }
  const reviewed = file.reviewedHead;
  if (reviewed === head) return problems;
  const needs = (files: readonly string[], why: string) => {
    if (files.length > 0) {
      problems.push(`${why} changes ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""} after the reviewed head ${reviewed.slice(0, 7)}; review that change again`);
    }
  };
  if ((await git(["merge-base", "--is-ancestor", reviewed, head])).code !== 0) {
    // A rebase: what the PR changes now, or changed then, and whose content moved since the review.
    const lists = await Promise.all([
      git(["diff", "--name-only", "-z", "--no-renames", SUBMODULE_COMMITS, `${base}...${head}`]),
      git(["diff", "--name-only", "-z", "--no-renames", SUBMODULE_COMMITS, `${base}...${reviewed}`]),
      git(["diff", "--name-only", "-z", "--no-renames", SUBMODULE_COMMITS, "--no-ext-diff", "--no-textconv", reviewed, head]),
    ]);
    const failed = lists.find((l) => l.code !== 0);
    if (failed !== undefined) {
      problems.push(`the reviewed head ${reviewed.slice(0, 7)} is not in this branch's history and git could not compare it (${failed.stderr.trim()}); review the diff again`);
      return problems;
    }
    const [now = [], then = [], moved = []] = lists.map((l) => splitZ(l.stdout));
    const pr = new Set([...now, ...then]);
    needs(moved.filter((f) => pr.has(f) && !isTestPath(f)), "the rebase");
    return problems;
  }
  const log = await git([
    "-c",
    "core.quotePath=false",
    "log",
    "--format=%x01%H",
    "--name-status",
    "--no-renames",
    SUBMODULE_COMMITS,
    "--diff-merges=dense-combined",
    `${reviewed}..${head}`,
    "--not",
    base,
  ]);
  if (log.code !== 0) {
    problems.push(`git log ${reviewed.slice(0, 7)}..${head.slice(0, 7)} failed: ${log.stderr.trim()}`);
    return problems;
  }
  for (const chunk of log.stdout.split("\x01").filter((c) => c.trim() !== "")) {
    const [commit = "", ...lines] = chunk.split("\n").filter((l) => l.trim() !== "");
    const fixed = new Set(fixes.filter((f) => commit.trim().startsWith(f.commit)).map((f) => f.file));
    const unreviewed = lines.flatMap((line) => {
      const parts = line.split("\t");
      const status = parts[0] ?? "";
      const path = parts.at(-1) ?? "";
      const testOnly = isTestPath(path) && !status.includes("D");
      return testOnly || fixed.has(path) ? [] : [path];
    });
    needs(unreviewed, `commit ${commit.trim().slice(0, 7)}`);
  }
  return problems;
}

/** Klyro's quality section in a PR body; hasRollbackSection (pr-body.ts) leaves it out. */
export const QUALITY_START = "<!-- klyro:quality -->";
export const QUALITY_END = "<!-- /klyro:quality -->";
const kindStart = (kind: CheckKind) => `<!-- klyro:${kind} -->`;
const kindEnd = (kind: CheckKind) => `<!-- /klyro:${kind} -->`;

/** The first marker of the quality section `text` holds, or undefined: only `klyro check report` writes them. */
export function qualityMarkerIn(text: string): string | undefined {
  return [QUALITY_START, QUALITY_END, ...CHECK_KINDS.flatMap((kind) => [kindStart(kind), kindEnd(kind)])].find((marker) => text.includes(marker));
}

/**
 * Puts one kind's block into the PR body's `## Security and review` section,
 * between Klyro's markers. Text outside the markers, Klyro's other contract
 * sections among it, stays as it is. The block is defused here too, whoever
 * rendered it, so the body written always passes the next report's check.
 */
export function upsertQualitySection(body: string, kind: CheckKind, block: string): string {
  checkMarkers(body);
  const wrapped = `${kindStart(kind)}\n${defuseMarkers(block).trim()}\n${kindEnd(kind)}`;
  // Only a start marker with its end marker after it is spliced.
  const start = body.indexOf(kindStart(kind));
  const end = start === -1 ? -1 : body.indexOf(kindEnd(kind), start);
  if (end !== -1) return `${body.slice(0, start)}${wrapped}${body.slice(end + kindEnd(kind).length)}`;
  const qStart = body.indexOf(QUALITY_START);
  const qEnd = qStart === -1 ? -1 : body.indexOf(QUALITY_END, qStart);
  if (qEnd !== -1) {
    // In CHECK_KINDS order, whichever is reported first.
    const later = CHECK_KINDS.slice(CHECK_KINDS.indexOf(kind) + 1).map((k) => body.indexOf(kindStart(k), qStart));
    const at = Math.min(qEnd, ...later.filter((i) => i !== -1));
    return `${body.slice(0, at)}${wrapped}\n${body.slice(at)}`;
  }
  const before = body.trimEnd();
  return `${before}${before === "" ? "" : "\n\n"}${QUALITY_START}\n## Security and review\n\n${wrapped}\n${QUALITY_END}\n`;
}

/**
 * Refuses a PR body whose Klyro markers a splice could misread: a marker more
 * than once, a start without its end or the reverse, a pair out of order, a
 * kind outside the quality section, or two kinds overlapping. A body that
 * passes stays valid after the splice, so Klyro never writes one it refuses.
 */
export function checkMarkers(body: string): void {
  const refuse = (marker: string, rule: string): never => {
    throw new Error(`The PR body's Klyro marker ${marker} is ${rule}. The PR body must be edited by hand before reporting again.`);
  };
  const at = (marker: string): number => {
    let count = 0;
    for (let i = body.indexOf(marker); i !== -1; i = body.indexOf(marker, i + marker.length)) count++;
    if (count > 1) refuse(marker, `duplicated ${count} times`);
    return body.indexOf(marker);
  };
  const pair = (start: string, end: string): { start: number; end: number } | undefined => {
    const s = at(start);
    const e = at(end);
    if (s === -1 && e === -1) return undefined;
    if (s === -1) return refuse(end, "unpaired");
    if (e === -1) return refuse(start, "unpaired");
    if (e < s) refuse(start, "out of order");
    return { start: s, end: e };
  };
  const quality = pair(QUALITY_START, QUALITY_END);
  const kinds: { kind: CheckKind; start: number; end: number }[] = [];
  for (const kind of CHECK_KINDS) {
    const p = pair(kindStart(kind), kindEnd(kind));
    if (p === undefined) continue;
    if (quality === undefined || p.start < quality.start || p.end > quality.end) refuse(kindStart(kind), "outside the quality section");
    kinds.push({ kind, ...p });
  }
  for (const [i, a] of kinds.entries()) {
    for (const b of kinds.slice(i + 1)) {
      if (!(a.end < b.start || b.end < a.start)) refuse(kindStart(b.kind), `overlapping ${kindStart(a.kind)}`);
    }
  }
}

/** The block a report writes for its kind: the outcome, the scanners, the list of packages (sbom-changes.ts), and each finding with its disposition. */
export function renderBlock(input: { kind: FindingsKind; file: FindingsFile; settlement: Settlement; head: string; scan?: ScanRecord; packages?: string }): string {
  const { kind, file, settlement, head } = input;
  if (settlement.withheld === true) return `### Security: not passed\n\n${settlement.description}`;
  const title = kind === "security" ? "Security" : "Code review";
  const lines = [`### ${title}: ${settlement.state === "success" ? "passed" : "not passed"} on ${head.slice(0, 7)}`, ""];
  if (kind === "security" && input.scan !== undefined) {
    const tools = input.scan.tools.map((t) => `${t.tool} ${t.status === "ran" ? `ran (${t.detail})` : `${t.status} (${inline(t.detail, 120)})`}`);
    lines.push(`Scanners: ${tools.join(" · ")}.`, "");
  }
  for (const problem of settlement.problems) lines.push(`- Open: ${inline(problem, 300)}`);
  if (input.packages !== undefined) lines.push(...(lines.at(-1) === "" ? [] : [""]), input.packages, "");
  if (file.findings.length === 0) lines.push(kind === "security" ? "No security findings after the verify pass." : "No review findings after the verify pass.");
  for (const f of file.findings) lines.push(findingLine(f));
  // Last, over the whole block: a scanner's detail is not cleaned field by field, and backtick removal or two adjacent fields can still form a marker.
  return defuseMarkers(lines.join("\n"));
}

/** A finding's line in the block, with its markers taken out as the block's are. */
function findingLine(f: Finding): string {
  const where = inline(`${f.file}${f.line !== undefined ? `:${f.line}` : ""}`, 300).replaceAll("`", "");
  const source = f.source === "scanner" ? ` (${f.tool} ${inline(f.rule ?? "", 80)})` : f.verdict !== undefined ? ` (${f.verdict})` : "";
  return defuseMarkers(`- **${f.id}** ${f.severity}, \`${where}\`${source}: ${inline(f.title, 200)} ${dispositionText(f)}`);
}

export function dispositionText(f: Finding): string {
  const d = f.disposition;
  switch (d.kind) {
    case "fixed":
      return `Fixed in ${d.commit.slice(0, 12)}.`;
    case "declined":
      return `Declined: ${inline(d.reason, 400)}`;
    case "deferred":
      // A Linear id stands in a code span, so that a mention does not attach the PR to that issue.
      return `Deferred to ${typeof d.issue === "number" ? `#${d.issue}` : `\`${d.issue}\``}: ${inline(d.reason, 400)}`;
    case "rotated":
      return `Secret rotated: ${inline(d.reason, 400)}`;
  }
}

/**
 * One line of text from a finding for the PR body. Findings quote repo and
 * model text, so control characters and markers are taken out, and an @name is broken with a
 * zero-width space so editing the body notifies no one.
 */
export function inline(text: string, max: number): string {
  // Control and bidi characters could hide or reorder what a reader sees.
  const flat = defuseMarkers(text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, " "))
    .replace(/@(?=[A-Za-z0-9])/g, "@​")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Takes out every comment opener and closer, so no text can end or start one of Klyro's markers. */
export function defuseMarkers(text: string): string {
  // Until none is left: removing one may join the halves of another. A browser ends a comment at `--!>` too.
  let flat = text;
  for (let last = ""; last !== flat; ) {
    last = flat;
    flat = flat.replace(/<!--|--!?>/g, "");
  }
  return flat;
}
