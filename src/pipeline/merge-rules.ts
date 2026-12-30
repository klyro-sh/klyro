/**
 * The clerk's merge rules that depend only on the pull request, not on a
 * ticket or a track: whether it is ready, its settle time, what its files hold,
 * the quality gate and the evidence of the merge question (SPEC.md "Pipeline").
 * The clerk calls them for a ticket's pull request (src/pipeline/clerk.ts) and
 * for the triage's (src/pipeline/triage-changes.ts).
 */
import { type ChangeRef, formatChangeRef } from "../refs.js";
import type { CheckRunSummary, LinkedPull } from "../codehost/codehost.js";
import { reviewsAllowMerge } from "../codehost/verdicts.js";
import { MAX_EVIDENCE, MAX_FACT } from "../decisions/model.js";
import { safeText } from "../text.js";
import { dependencyChanges, markedFirst, markerTail, moreLine, type PullFile, splitChanges } from "./dependencies.js";
import { fileNames, isExcepted, matchesAny, MAX_PULL_FILES, mayReachOthers, sensitiveFiles } from "./sensitive-paths.js";
import type { ClerkState } from "./state.js";

/** A PR must be ready on the same head this long before it merges, so a quick follow-up push or a late review is not raced. */
export const SETTLE_MS = 120_000;

/** The key of a PR in the clerk's state. */
export const pullKey = (ref: ChangeRef): string => formatChangeRef(ref).toLowerCase();

/** In `state.sent` while a PR's settle time must count from the clerk's own clock. */
const settleAfreshKey = (ref: ChangeRef): string => `settle-afresh:${pullKey(ref)}`;

/**
 * When a PR's settle time starts. `hostTime` is the code host's own time of the
 * last change, undefined when it was not read or is ahead of this machine's
 * clock; `seenSince` is when the clerk first saw this head ready.
 */
function settleStart(hostTime: number | undefined, seenSince: number, afresh: boolean): number {
  if (hostTime === undefined) return seenSince;
  // Something the code host gives no time for kept the PR back, so its time may be too old, but a newer one still counts.
  if (afresh) return Math.max(hostTime, seenSince);
  // It alone decides, so a PR ready long before this run does not wait for another one.
  return hostTime;
}

type SettleState = Pick<ClerkState, "readySince" | "sent">;

/** The PR was kept back by something the code host gives no time for: its next settle counts from when the clerk sees it ready again. */
export function settleAfresh(state: SettleState, ref: ChangeRef, now: number): void {
  state.sent[settleAfreshKey(ref)] = now;
}

/**
 * Whether a PR that is ready on this head has been so for `SETTLE_MS`, with
 * the clerk's note when it has not. It records the first time it sees the
 * head ready, and clears the `settleAfresh` mark once settled.
 */
export function settled(state: SettleState, pull: Pick<LinkedPull, "ref" | "headSha" | "changedAt">, now: number): { readonly settled: true } | { readonly settled: false; readonly note: string } {
  const pr = formatChangeRef(pull.ref);
  const key = pullKey(pull.ref);
  const seen = state.readySince[key];
  if (seen !== undefined && seen.head !== pull.headSha) settleAfresh(state, pull.ref, now);
  const first = seen === undefined || seen.head !== pull.headSha;
  const seenSince = first ? now : seen.since;
  if (first) state.readySince[key] = { head: pull.headSha, since: now };
  const hostTime = pull.changedAt !== undefined && pull.changedAt <= now ? pull.changedAt : undefined;
  const afresh = state.sent[settleAfreshKey(pull.ref)] !== undefined;
  if (now - settleStart(hostTime, seenSince, afresh) < SETTLE_MS) {
    return { settled: false, note: first ? `${pr}: ready; merges after it settles for ${SETTLE_MS / 1000}s` : `${pr}: ready; settling` };
  }
  delete state.sent[settleAfreshKey(pull.ref)];
  return { settled: true };
}

/**
 * One reason a PR is not ready. `timed`: `changedAt` says when it was put
 * right. Set it only for an approval, a check or a gate's status.
 */
export interface UnmetReason {
  readonly why: string;
  readonly timed?: true;
}

/** What the clerk found about a PR, so its reasons and its settle time follow one reading. It is ready when it is mergeable and nothing is unmet. */
export interface Readiness {
  /** Its reviews let it merge. */
  readonly approved: boolean;
  /** Its checks passed. */
  readonly green: boolean;
  /** The code host's merge state lets it merge. */
  readonly mergeable: boolean;
  /** Every reason it is not ready but the merge state itself. */
  readonly unmet: readonly UnmetReason[];
}

/** Whether the PR's reviews let it merge. */
export function isApproved(pull: LinkedPull): boolean {
  return reviewsAllowMerge(pull.approvedAtHead, pull.reviewDecision);
}

/** Whether the PR's checks passed on its head. */
export function isGreen(pull: LinkedPull): boolean {
  return pull.checks === "success";
}

/**
 * Whether an approved PR waits on something that does not come by itself: no
 * check ever reported, or GitHub blocks it while it is green or its checks are
 * pending. A required check that never reports shows as expected, which reads
 * as pending.
 */
export function isStuck(pull: LinkedPull): boolean {
  return pull.checks === "none" || ((isGreen(pull) || pull.checks === "pending") && pull.mergeState === "blocked");
}

/** Whether GitHub's merge state lets the clerk merge this PR. */
export function isMergeable(pull: LinkedPull): boolean {
  // GitHub calls a head "unstable" while a check it counts failed. That is fine only when the one such check is a cancelled run another run took over.
  return pull.mergeState === "clean" || pull.mergeState === "has_hooks" || (pull.mergeState === "unstable" && pull.checks === "success" && pull.cancelledRunSetAside === true);
}

/** Whether the PR has conflicts with its base branch. */
export function hasConflicts(pull: LinkedPull): boolean {
  return !isMergeable(pull) && (pull.conflicting || pull.mergeState === "dirty");
}

/**
 * What the clerk reads of a PR before it settles: whether it is approved,
 * green and mergeable, and every reason it is not ready. `gateGaps` is what
 * `qualityGateGaps` gave, empty where no gate is asked for; `more` holds the
 * caller's own reasons, which come last.
 */
export function readiness(pull: LinkedPull, gateGaps: readonly string[], more: readonly UnmetReason[] = []): Readiness {
  const approved = isApproved(pull);
  const green = isGreen(pull);
  return {
    approved,
    green,
    mergeable: isMergeable(pull),
    unmet: [
      ...(approved ? [] : [{ why: "not approved", timed: true as const }]),
      ...(green ? [] : [{ why: `checks ${pull.checks}`, timed: true as const }]),
      ...(hasConflicts(pull) ? [{ why: "conflicts" }] : []),
      ...(gateGaps.length > 0 ? [{ why: "quality gate not passed", timed: true as const }] : []),
      ...more,
    ],
  };
}

/**
 * What a run in which the PR is not ready does to its settle time. "kept":
 * only GitHub's answer on the merge state is missing, so the time goes on.
 * "dropped": it is gone, and the next one counts afresh unless every reason
 * has a time from GitHub.
 */
export function notReadyTimer(
  state: SettleState,
  pull: Pick<LinkedPull, "ref" | "headSha" | "mergeState">,
  { approved, green, mergeable, unmet }: Readiness,
  now: number,
): "kept" | "dropped" {
  const key = pullKey(pull.ref);
  // GitHub works the merge state out again for every open PR after the base branch moves.
  if (unmet.length === 0 && pull.mergeState === "unknown") {
    const seen = state.readySince[key];
    // A settle time of another head goes, or a branch set back to that head would merge with no new one.
    if (seen !== undefined && seen.head !== pull.headSha) {
      delete state.readySince[key];
      settleAfresh(state, pull.ref, now);
    }
    return "kept";
  }
  // The code host does not say why it blocks a merge: a missing approval or check explains it, and nothing else does.
  const explained = mergeable || pull.mergeState === "unknown" || !approved || !green;
  if (!explained || !unmet.every((u) => u.timed === true)) settleAfresh(state, pull.ref, now);
  delete state.readySince[key];
  return "dropped";
}

/** What the clerk read from a PR's files on its head: the files that make it ask the owner. */
export interface FileChecks {
  /** Each dependency it adds or changes; empty with hold_new_dependencies off. */
  readonly dependencies: readonly string[];
  /** Its files on the sensitive-path list, by the running build's list and the owner's config. */
  readonly sensitive: readonly string[];
  /** Its files that ask whatever `gates.sensitiveExcept` says (`FileRules.alwaysAsk`); none of them is in `sensitive` too. */
  readonly alwaysAsk: readonly string[];
  /** With `klyrosOwn`, its files that may reach other people's machines (`mayReachOthers`); empty without. */
  readonly reachesOthers: readonly string[];
  /** How many of its files would be in `sensitive` but for `gates.sensitiveExcept`. */
  readonly excepted: number;
  /** GitHub listed MAX_PULL_FILES files or more, so the list may be cut off. */
  readonly capped: boolean;
}

/** Whether these file checks keep the PR for the owner's go-ahead. */
export function filesHold(files: FileChecks): boolean {
  return files.dependencies.length > 0 || files.sensitive.length > 0 || files.alwaysAsk.length > 0 || files.capped;
}

/** What the file checks of a PR go by, besides its files. */
export interface FileRules {
  /** The repos whose sensitive lists apply, `owner/repo`: at least one, since no repo would mean no list. */
  readonly repos: readonly [string, ...string[]];
  /** Whether the dependencies it adds or changes are held too. */
  readonly holdDependencies: boolean;
  /** The owner's own globs (config `sensitivePaths`). */
  readonly sensitivePaths: readonly string[];
  /** The owner's `gates.sensitiveExcept`. */
  readonly sensitiveExcept: readonly string[];
  /** Globs of files that ask in every repo, whatever `sensitiveExcept` says; none for a ticket's PR. */
  readonly alwaysAsk?: readonly string[];
  /** Whether to name the files that may reach other people's machines: only for a merge without asking in Klyro's own repo. */
  readonly klyrosOwn?: boolean;
}

/**
 * The PR's sensitive files and, with `holdDependencies`, the dependencies it
 * adds or changes. Its files are read once per head: the names are kept in
 * the clerk's state and matched against the current list on every run, so a
 * new glob or a Klyro upgrade applies to a PR already read. No files, and the
 * clerk's note, when they could not be read or the host has no way to read
 * them: the PR then waits instead of merging unread.
 */
export async function pullFileChecks(
  host: { files?(pull: ChangeRef): Promise<PullFile[]> },
  state: Pick<ClerkState, "pullFiles" | "dependencies">,
  pull: Pick<LinkedPull, "ref" | "headSha">,
  now: number,
  rules: FileRules,
): Promise<{ readonly files: FileChecks } | { readonly files: undefined; readonly note: string }> {
  const pr = formatChangeRef(pull.ref);
  if (host.files === undefined) return { files: undefined, note: `${pr}: Klyro cannot read its files to check for sensitive paths; not merged this run` };
  const key = pullKey(pull.ref);
  const { holdDependencies, sensitivePaths: extra, sensitiveExcept: except, alwaysAsk = [] } = rules;
  let kept = state.pullFiles[key];
  let changes = state.dependencies[key];
  if (kept?.head !== pull.headSha || (holdDependencies && changes?.head !== pull.headSha)) {
    let files: PullFile[];
    try {
      files = await host.files(pull.ref);
    } catch (error) {
      return { files: undefined, note: `${pr}: could not read its files to check dependencies and sensitive paths (${(error as Error).message}); not merged this run` };
    }
    kept = { head: pull.headSha, at: now, names: fileNames(files), capped: files.length >= MAX_PULL_FILES };
    state.pullFiles[key] = kept;
    if (holdDependencies) {
      changes = { head: pull.headSha, at: now, changes: dependencyChanges(files) };
      state.dependencies[key] = changes;
    }
  }
  const { names, capped } = kept;
  const repos = new Set(rules.repos.map((repo) => repo.toLowerCase()));
  const always = names.filter((name) => matchesAny(name, alwaysAsk));
  const asked = new Set(always);
  const others = names.filter((name) => !asked.has(name));
  const listed = [...repos].flatMap((repo) => sensitiveFiles(repo, others, extra).map((name) => ({ name, excepted: isExcepted(repo, name, extra, except) })));
  // Sensitive for one of the repos with no exception there is enough to ask.
  const sensitive = new Set(listed.filter((f) => !f.excepted).map((f) => f.name));
  return {
    files: {
      dependencies: holdDependencies && changes !== undefined ? changes.changes : [],
      sensitive: names.filter((name) => sensitive.has(name)),
      alwaysAsk: always,
      reachesOthers: rules.klyrosOwn === true ? names.filter(mayReachOthers) : [],
      excepted: new Set(listed.map((f) => f.name).filter((name) => !sensitive.has(name))).size,
      capped,
    },
  };
}

/** The commit statuses the quality gate needs on a PR's head (SPEC "Quality gate"). */
export const QUALITY_CONTEXTS = ["klyro/security", "klyro/review", "klyro/proof"] as const;
type QualityContext = (typeof QUALITY_CONTEXTS)[number];

/**
 * The check run that decides `context` on a PR's head: the one with the
 * highest id among the runs named `context` from the App `checksApp`, whatever
 * order GitHub returned them in. Runs from any other App, or from GitHub
 * Actions, never count; with `checksApp` null, none does.
 */
export function decisiveCheckRun(pull: Pick<LinkedPull, "checkRuns">, context: string, checksApp: number | null): CheckRunSummary | undefined {
  if (checksApp === null) return undefined;
  let decisive: CheckRunSummary | undefined;
  for (const run of pull.checkRuns) {
    if (run.appId !== checksApp || run.name !== context) continue;
    if (decisive === undefined || run.id > decisive.id) decisive = run;
  }
  return decisive;
}

/**
 * What keeps a PR from passing the quality gate, one line per context. With
 * `checksApp` set, the newest check run from that App for a context decides
 * it alone, and passes only completed with success. Otherwise only a status
 * the owner's login set counts: anyone with write access, or an app, could set
 * one with the same name.
 *
 * `contexts` are the ones to check. A ticket's PR always needs all of them, so
 * the clerk names none for it. Only the triage's own PRs (klyro-sh/klyro#841)
 * may name fewer: `klyro/security` and `klyro/review`, since they are not
 * asked for a proof. An empty list would pass a gate nobody checked, so it
 * throws, also when a cast got it past the type.
 */
export function qualityGateGaps(
  pull: Pick<LinkedPull, "statuses" | "checkRuns" | "checkRunsTruncated">,
  viewer: string,
  checksApp: number | null = null,
  contexts: readonly [QualityContext, ...QualityContext[]] = QUALITY_CONTEXTS,
): string[] {
  if (contexts.length < 1) throw new Error("the quality gate was asked to check no context");
  // Without the owner's login no creator can be checked, so nothing passes.
  if (viewer.trim() === "") return contexts.map((context) => `${context} cannot be checked: the GitHub login is unknown`);
  // An unread App run may be newer than every run read, and would decide: nothing passes until all can be read.
  if (checksApp !== null && pull.checkRunsTruncated) {
    return contexts.map((context) => `${context} cannot be checked: the head has more check suites or runs from the App than Klyro reads`);
  }
  const gaps: string[] = [];
  for (const context of contexts) {
    const run = decisiveCheckRun(pull, context, checksApp);
    if (run !== undefined) {
      // The App's run decides alone: an owner status for the same context is not read.
      if (run.status !== "completed" || run.conclusion !== "success") {
        if (run.status !== "completed") gaps.push(`${context} check run is ${run.status}`);
        else if (run.conclusion === null) gaps.push(`${context} check run completed without a conclusion`);
        else gaps.push(`${context} check run is ${run.conclusion}`);
      }
      continue;
    }
    const status = pull.statuses.find((s) => s.context === context);
    if (status === undefined) gaps.push(`${context} not reported`);
    else if (status.creator.toLowerCase() !== viewer.toLowerCase()) gaps.push(`${context} was set by ${status.creator || "an unknown account"}, not ${viewer}`);
    else if (status.state !== "success") gaps.push(`${context} is ${status.state}`);
  }
  return gaps;
}

/** The most of a marked line's tail a cut fact keeps after its `…`. */
const MAX_MARKER_TAIL = 300;

const isHighSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

/**
 * One line as its own fact, cut with `…` when it is longer than a fact may
 * be. A marked line keeps its marker tail (the hand check, or the hosts it
 * resolves from) after the `…`, so a long name cannot hide it.
 */
function singleFact(line: string): string {
  const fact = `Dependency: ${line}`;
  if (fact.length <= MAX_FACT) return fact;
  let tail = markerTail(line) ?? "";
  if (tail.length > MAX_MARKER_TAIL) {
    tail = tail.slice(-MAX_MARKER_TAIL);
    if (isLowSurrogate(tail.charCodeAt(0))) tail = tail.slice(1);
  }
  let cut = fact.slice(0, MAX_FACT - 1 - tail.length);
  // Never leave half of a surrogate pair at the end.
  if (isHighSurrogate(cut.charCodeAt(cut.length - 1))) cut = cut.slice(0, -1);
  return `${cut}…${tail}`;
}

/** The last fact: whole lines in order, then how many are not shown. */
function listFact(lines: readonly string[], notShown: number): string {
  return `Dependencies: ${[...lines, ...(notShown > 0 ? [moreLine(notShown)] : [])].join("; ")}`;
}

/**
 * The merge question's dependency facts, at most `room` of them, each within
 * `MAX_FACT`. Each line is its own fact while they all fit; otherwise the
 * last fact lists as many more whole lines as fit and how many are not
 * shown. With dependencies and no room it throws, so the clerk never posts
 * a question that hides them.
 */
export function dependencyFacts(changes: readonly string[], room: number): string[] {
  const split = splitChanges(changes);
  // Lines marked for a look come first, so they get their own fact; the rest keep their order.
  const lines = markedFirst(split.lines).map(safeText);
  const more = split.more;
  if (lines.length + more === 0) return [];
  if (room < 1) throw new Error("no room in the merge question for the dependency facts");
  if (more === 0 && lines.length <= room) return lines.map(singleFact);
  const singles = Math.min(room - 1, lines.length);
  const facts = lines.slice(0, singles).map(singleFact);
  let listed = 0;
  for (let i = singles; i < lines.length; i++) {
    const notShown = lines.length - i - 1 + more;
    if (listFact(lines.slice(singles, i + 1), notShown).length > MAX_FACT) break;
    listed += 1;
  }
  facts.push(listFact(lines.slice(singles, singles + listed), lines.length - singles - listed + more));
  return facts;
}

/** One text cut with `…` to fit a fact, never leaving half a surrogate pair. */
function cutFact(fact: string): string {
  if (fact.length <= MAX_FACT) return fact;
  let cut = fact.slice(0, MAX_FACT - 1);
  if (isHighSurrogate(cut.charCodeAt(cut.length - 1))) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * The merge question's sensitive-path facts, at most `room` of them: first
 * that the file list may be cut off, then each sensitive file as its own fact
 * while they fit, else a last fact listing as many more as fit and how many
 * are not shown. With something to say and no room it throws, so the clerk
 * never posts a question that hides them.
 */
export function sensitiveFacts(files: readonly string[], capped: boolean, room: number): string[] {
  const names = files.map(safeText);
  const facts = capped ? [`GitHub lists ${MAX_PULL_FILES} files or more for this PR, so its file list may be cut off and a sensitive file may not be shown`] : [];
  if (facts.length + names.length === 0) return [];
  if (room < facts.length + (names.length > 0 ? 1 : 0)) throw new Error("no room in the merge question for the sensitive-path facts");
  const left = room - facts.length;
  if (names.length <= left) return [...facts, ...names.map((name) => cutFact(`Sensitive file: ${name}`))];
  const singles = left - 1;
  facts.push(...names.slice(0, singles).map((name) => cutFact(`Sensitive file: ${name}`)));
  const rest = names.slice(singles);
  const list = (n: number) => `Sensitive files: ${[...rest.slice(0, n), ...(rest.length - n > 0 ? [moreLine(rest.length - n)] : [])].join("; ")}`;
  let listed = 0;
  while (listed < rest.length && list(listed + 1).length <= MAX_FACT) listed += 1;
  facts.push(cutFact(list(listed)));
  return facts;
}

/** The facts every merge question starts with: the checks, the approval and the merge state. */
export function pullFacts(pull: Pick<LinkedPull, "url" | "headSha" | "mergeState" | "baseRef">): Array<{ fact: string; source: string }> {
  return [
    { fact: `Checks passed on the head commit ${pull.headSha.slice(0, 7)}`, source: pull.url },
    { fact: "A reviewer with write access approved this head, and no change request stands", source: `${pull.url}/files` },
    { fact: `GitHub reports the merge as ${pull.mergeState}, into the default branch ${pull.baseRef}`, source: pull.url },
  ];
}

/**
 * The merge question's evidence: the fixed facts, then the sensitive-path
 * facts, then the dependency facts in the room left (one kept for them when
 * there are any). It refuses evidence the inbox would refuse, so a fact added
 * outside the fixed ones fails here rather than in the store.
 */
export function mergeEvidence(
  fixed: readonly { fact: string; source: string }[],
  dependencies: readonly string[],
  source: string,
  sensitive: { readonly files: readonly string[]; readonly capped: boolean } = { files: [], capped: false },
): Array<{ fact: string; source: string }> {
  const keptForDependencies = dependencies.length > 0 ? 1 : 0;
  const paths = sensitiveFacts(sensitive.files, sensitive.capped, MAX_EVIDENCE - fixed.length - keptForDependencies);
  const evidence = [
    ...fixed,
    ...paths.map((fact) => ({ fact, source })),
    ...dependencyFacts(dependencies, MAX_EVIDENCE - fixed.length - paths.length).map((fact) => ({ fact, source })),
  ];
  if (evidence.length > MAX_EVIDENCE) throw new Error(`merge question has ${evidence.length} facts; the inbox allows ${MAX_EVIDENCE}`);
  return evidence;
}
