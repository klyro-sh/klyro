import { type ChangeRef, formatChangeRef, type TicketRef } from "../refs.js";
import type { GitHubClient } from "./client.js";
import { changeFromParts, githubParts, refFromNameWithOwner } from "./refs.js";
import type { PullFile } from "../pipeline/dependencies.js";

/** GitHub's combined state of every check run and commit status on a commit. */
export type ChecksState = "success" | "pending" | "failure" | "none";

/** GitHub's `mergeStateStatus`, lowercased. */
export type MergeState = "behind" | "blocked" | "clean" | "dirty" | "draft" | "has_hooks" | "unknown" | "unstable";

export type ReviewDecision = "approved" | "changes_requested" | "review_required" | "none";

/** A commit status on the head commit, as its newest report per context. */
export interface CommitStatus {
  readonly context: string;
  readonly state: "success" | "pending" | "failure" | "error";
  /** GitHub login of whoever set it; Klyro trusts its own statuses only when the owner's login set them. */
  readonly creator: string;
  /** What its reporter wrote; empty when GitHub has none. */
  readonly description: string;
}

/**
 * A check run on the head commit from the App the clerk was told to read
 * (`github.checksApp.id`): the latest run per name in each of that App's suites.
 */
export interface CheckRunSummary {
  readonly name: string;
  /** The numeric id of the GitHub App whose suite holds the run. */
  readonly appId: number;
  /** The run's numeric id; a newer run has a higher one. */
  readonly id: number;
  /** GitHub's run status, lowercased, such as `queued`, `in_progress` or `completed`. */
  readonly status: string;
  /** GitHub's conclusion, lowercased, such as `success` or `failure`; null until the run completes. */
  readonly conclusion: string | null;
}

/** A pull request that closes a ticket when it merges. */
export interface LinkedPull {
  readonly ref: ChangeRef;
  readonly url: string;
  readonly state: "open" | "closed" | "merged";
  readonly draft: boolean;
  readonly headSha: string;
  readonly headRef: string;
  readonly checks: ChecksState;
  readonly mergeState: MergeState;
  readonly reviewDecision: ReviewDecision;
  /**
   * A reviewer with write access, other than the author, approved the head
   * commit, and no such reviewer's newest verdict asks for changes.
   */
  readonly approvedAtHead: boolean;
  /** How many issues this PR closes on merge. */
  readonly closesCount: number;
  readonly mergedAt?: string;
  /** GitHub login of the PR's author. */
  readonly author: string;
  readonly baseRef: string;
  /** The repo's default branch; Klyro merges only PRs into it. */
  readonly defaultBranch: string;
  /** GitHub's `mergeable`: false only when it found conflicts. */
  readonly conflicting: boolean;
  /** Commit statuses on the head commit; empty when the head has none. */
  readonly statuses: readonly CommitStatus[];
  /**
   * Check runs on the head commit from the App `fetchLinkedPulls` was given;
   * empty without one, and empty when the last commit is not the head.
   */
  readonly checkRuns: readonly CheckRunSummary[];
  /**
   * GitHub holds more of the App's suites, or more latest runs in a suite,
   * than were read: an unread run may be newer than every one read.
   */
  readonly checkRunsTruncated: boolean;
  /**
   * The newest `CHANGES_REQUESTED` review, by `submittedAt`, among the
   * writers' reviews above, whose id passes `SAFE_ID`. Undefined when none.
   */
  readonly lastChangesReview?: { readonly id: string; readonly at: string };
  /** The PR's review threads whose id passes `SAFE_ID`; undefined means none. */
  readonly reviewThreads?: readonly ReviewThread[];
}

/** How many of the App's suites, and latest runs per suite, are read; a run not read is not counted. */
const CHECK_SUITES_PER_HEAD = 10;
const CHECK_RUNS_PER_SUITE = 20;

/** A review thread, by id only: Klyro never reads its text. */
export interface ReviewThread {
  readonly id: string;
  readonly resolved: boolean;
  /** Login of the thread's first comment; "" when GitHub gives none. */
  readonly author: string;
  /** The author is a Bot, or a writer with a review on the PR. */
  readonly trusted: boolean;
}

/**
 * The only GitHub ids that reach Klyro's state keys or event text: no space,
 * colon or other character that could change a key's or a detail's meaning.
 */
export const SAFE_ID = /^[A-Za-z0-9_=-]{1,100}$/;

const PULLS_PER_TICKET = 10;

const LINKED_PULLS_QUERY = `
query KlyroLinkedPulls($owner: String!, $repo: String!, $number: Int!, $withChecks: Boolean!, $checksApp: Int) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      closedByPullRequestsReferences(first: ${PULLS_PER_TICKET}, includeClosedPrs: true) {
        nodes {
          number url state isDraft mergedAt headRefName headRefOid baseRefName mergeable mergeStateStatus reviewDecision
          author { login }
          repository { nameWithOwner defaultBranchRef { name } }
          commits(last: 1) { nodes { commit { oid statusCheckRollup { state } status { contexts { context state description creator { login } } }
            checkSuites(first: ${CHECK_SUITES_PER_HEAD}, filterBy: {appId: $checksApp}) @include(if: $withChecks) {
              totalCount
              nodes { app { databaseId } checkRuns(first: ${CHECK_RUNS_PER_SUITE}, filterBy: {checkType: LATEST}) { totalCount nodes { databaseId name status conclusion } } }
            } } } }
          closingIssuesReferences(first: 1) { totalCount }
          latestOpinionatedReviews(first: 100, writersOnly: true) { nodes { id submittedAt state author { login } commit { oid } } }
          reviewThreads(first: 100) { nodes { id isResolved comments(first: 1) { nodes { author { __typename login } } } } }
        }
      }
    }
  }
}`;

interface GqlPull {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  mergedAt: string | null;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  mergeable: string;
  mergeStateStatus: string;
  reviewDecision: string | null;
  author: { login: string } | null;
  repository: { nameWithOwner: string; defaultBranchRef: { name: string } | null };
  commits: {
    nodes: Array<{
      commit: {
        oid: string;
        statusCheckRollup: { state: string } | null;
        status?: { contexts: Array<{ context: string; state: string; description?: string | null; creator: { login: string } | null }> } | null;
        checkSuites?: { totalCount?: number | null; nodes: Array<GqlCheckSuite | null> | null } | null;
      };
    } | null> | null;
  };
  closingIssuesReferences: { totalCount: number } | null;
  latestOpinionatedReviews: {
    nodes: Array<{
      id?: string | null;
      submittedAt?: string | null;
      state: string;
      author: { login: string } | null;
      commit: { oid: string } | null;
    } | null> | null;
  } | null;
  reviewThreads?: {
    nodes: Array<{
      id: string;
      isResolved: boolean;
      comments: { nodes: Array<{ author: { __typename?: string; login: string } | null } | null> | null } | null;
    } | null> | null;
  } | null;
}

interface GqlCheckSuite {
  app: { databaseId: number | null } | null;
  checkRuns: {
    totalCount?: number | null;
    nodes: Array<{ databaseId: number | null; name: string; status: string; conclusion: string | null } | null> | null;
  } | null;
}

/**
 * Every pull request that closes `ticket` on merge, open ones first. With
 * `checksApp`, each also carries that App's check runs on its head.
 */
export async function fetchLinkedPulls(
  client: GitHubClient,
  ticket: TicketRef,
  options: { checksApp?: number | null } = {},
): Promise<LinkedPull[]> {
  const checksApp = typeof options.checksApp === "number" ? options.checksApp : null;
  const data = await client.graphql<{
    repository: { issue: { closedByPullRequestsReferences: { nodes: Array<GqlPull | null> | null } } | null } | null;
  }>(LINKED_PULLS_QUERY, {
    ...githubParts(ticket),
    withChecks: checksApp !== null,
    checksApp,
  });
  const nodes = data.repository?.issue?.closedByPullRequestsReferences.nodes ?? [];
  const order = { open: 0, merged: 1, closed: 2 } as const;
  return nodes
    .filter((n): n is GqlPull => n !== null)
    .map(toPull)
    .sort((a, b) => order[a.state] - order[b.state] || githubParts(b.ref).number - githubParts(a.ref).number);
}

function toPull(node: GqlPull): LinkedPull {
  const head = node.commits.nodes?.at(-1)?.commit;
  const author = node.author?.login ?? "";
  // Only reviewers with write access count (writersOnly), and never the author.
  const reviews = (node.latestOpinionatedReviews?.nodes ?? []).filter(
    (r) => r !== null && r.author !== null && r.author.login.toLowerCase() !== author.toLowerCase(),
  );
  const lastChangesReview = newestChangesReview(reviews);
  const reviewThreads = threadsOf(node, new Set(reviews.map((r) => r?.author?.login.toLowerCase() ?? "")));
  return {
    ref: changeFromParts(refFromNameWithOwner(node.repository.nameWithOwner, node.number)),
    url: node.url,
    state: node.state === "MERGED" ? "merged" : node.state === "CLOSED" ? "closed" : "open",
    draft: node.isDraft,
    headSha: node.headRefOid,
    headRef: node.headRefName,
    // Checks on another commit than the head say nothing about the head.
    checks: head?.oid === node.headRefOid ? checksState(head.statusCheckRollup?.state) : "pending",
    mergeState: oneOf(MERGE_STATES, node.mergeStateStatus.toLowerCase(), "unknown"),
    reviewDecision: oneOf(REVIEW_DECISIONS, node.reviewDecision?.toLowerCase(), "none"),
    approvedAtHead:
      reviews.some((r) => r?.state === "APPROVED" && r.commit?.oid === node.headRefOid) &&
      !reviews.some((r) => r?.state === "CHANGES_REQUESTED"),
    ...(node.mergedAt !== null ? { mergedAt: node.mergedAt } : {}),
    author,
    closesCount: node.closingIssuesReferences?.totalCount ?? 0,
    baseRef: node.baseRefName,
    defaultBranch: node.repository.defaultBranchRef?.name ?? "",
    conflicting: node.mergeable === "CONFLICTING",
    // Statuses on another commit than the head say nothing about the head.
    statuses:
      head?.oid === node.headRefOid
        ? (head.status?.contexts ?? []).map((c) => ({
            context: c.context,
            state: oneOf(STATUS_STATES, c.state.toLowerCase(), "pending"),
            creator: c.creator?.login ?? "",
            description: c.description ?? "",
          }))
        : [],
    // Runs on another commit than the head say nothing about the head.
    checkRuns: head?.oid === node.headRefOid ? checkRuns(head.checkSuites?.nodes ?? []) : [],
    checkRunsTruncated: head?.oid === node.headRefOid && truncated(head.checkSuites),
    ...(lastChangesReview !== undefined ? { lastChangesReview } : {}),
    ...(reviewThreads.length > 0 ? { reviewThreads } : {}),
  };
}

/** Whether GitHub counts more suites, or more runs in a suite read, than it returned. */
function truncated(suites: { totalCount?: number | null; nodes: Array<GqlCheckSuite | null> | null } | null | undefined): boolean {
  if (suites === null || suites === undefined) return false;
  const nodes = suites.nodes ?? [];
  if ((suites.totalCount ?? 0) > nodes.length) return true;
  return nodes.some((suite) => suite !== null && (suite.checkRuns?.totalCount ?? 0) > (suite.checkRuns?.nodes ?? []).length);
}

/** The runs of every suite whose App GitHub names; a suite with no App, or a run with no id, is dropped. */
function checkRuns(suites: ReadonlyArray<GqlCheckSuite | null>): CheckRunSummary[] {
  const runs: CheckRunSummary[] = [];
  for (const suite of suites) {
    const appId = suite?.app?.databaseId;
    if (typeof appId !== "number") continue;
    for (const run of suite?.checkRuns?.nodes ?? []) {
      if (run === null || typeof run.databaseId !== "number") continue;
      runs.push({
        name: run.name,
        appId,
        id: run.databaseId,
        status: run.status.toLowerCase(),
        conclusion: run.conclusion === null ? null : run.conclusion.toLowerCase(),
      });
    }
  }
  return runs;
}

type GqlReview = NonNullable<NonNullable<GqlPull["latestOpinionatedReviews"]>["nodes"]>[number];

/** The newest writer `CHANGES_REQUESTED` review with a safe id and a submit time. */
function newestChangesReview(reviews: readonly GqlReview[]): { id: string; at: string } | undefined {
  let best: { id: string; at: string; ms: number } | undefined;
  for (const r of reviews) {
    if (r?.state !== "CHANGES_REQUESTED") continue;
    const id = r.id ?? "";
    const at = r.submittedAt ?? "";
    const ms = Date.parse(at);
    if (!SAFE_ID.test(id) || Number.isNaN(ms)) continue;
    if (best === undefined || ms > best.ms) best = { id, at, ms };
  }
  return best === undefined ? undefined : { id: best.id, at: best.at };
}

/** Review threads with a safe id; a writer reviewer or a Bot starting one is trusted. */
function threadsOf(node: GqlPull, writers: ReadonlySet<string>): ReviewThread[] {
  const threads: ReviewThread[] = [];
  for (const t of node.reviewThreads?.nodes ?? []) {
    if (t === null || typeof t.id !== "string" || !SAFE_ID.test(t.id)) continue;
    const first = t.comments?.nodes?.[0]?.author ?? null;
    const login = first?.login ?? "";
    const trusted = first !== null && (first.__typename === "Bot" || (login !== "" && writers.has(login.toLowerCase())));
    threads.push({ id: t.id, resolved: t.isResolved === true, author: login, trusted });
  }
  return threads;
}

const STATUS_STATES: ReadonlyArray<CommitStatus["state"]> = ["success", "pending", "failure", "error"];

const MERGE_STATES: readonly MergeState[] = ["behind", "blocked", "clean", "dirty", "draft", "has_hooks", "unknown", "unstable"];
const REVIEW_DECISIONS: readonly ReviewDecision[] = ["approved", "changes_requested", "review_required", "none"];

/** A value GitHub may extend later reads as `fallback` until Klyro knows it. */
function oneOf<T extends string>(known: readonly T[], value: string | undefined, fallback: T): T {
  return (known as readonly string[]).includes(value ?? "") ? (value as T) : fallback;
}

function checksState(state: string | undefined): ChecksState {
  switch (state) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "none";
  }
}

export class MergeError extends Error {
  constructor(
    readonly pull: ChangeRef,
    readonly status: number | undefined,
    detail: string,
  ) {
    super(`${formatChangeRef(pull)}: ${detail}`);
    this.name = "MergeError";
  }
}

/**
 * Squash-merges a PR, but only while its head is still `headSha`: a push
 * after the clerk looked makes GitHub refuse, so nothing unchecked merges.
 */
export async function squashMerge(client: GitHubClient, pull: ChangeRef, headSha: string): Promise<void> {
  try {
    await client.rest.pulls.merge({
      ...pullParams(pull),
      merge_method: "squash",
      sha: headSha,
    });
  } catch (error) {
    const e = error as { status?: number; message?: string };
    throw new MergeError(pull, e.status, e.message ?? String(error));
  }
}

/** A PR's changed files with their patches (GitHub returns at most 3000 files). */
export async function fetchPullFiles(client: GitHubClient, pull: ChangeRef): Promise<PullFile[]> {
  const files = await client.paginate(client.rest.pulls.listFiles, { ...pullParams(pull), per_page: 100 });
  return files.map((f) => ({
    filename: f.filename,
    status: f.status,
    ...(f.patch !== undefined ? { patch: f.patch } : {}),
    ...(typeof f.previous_filename === "string" ? { previousFilename: f.previous_filename } : {}),
  }));
}

/** Closes a ticket as completed, for a PR that merged without closing it. */
export async function closeIssue(client: GitHubClient, ref: TicketRef): Promise<void> {
  const { owner, repo, number } = githubParts(ref);
  await client.rest.issues.update({
    owner,
    repo,
    issue_number: number,
    state: "closed",
    state_reason: "completed",
  });
}

/** Sets a commit status. GitHub keeps every report; the newest per context counts. */
export async function setCommitStatus(
  client: GitHubClient,
  pull: ChangeRef,
  sha: string,
  status: { context: string; state: "success" | "failure" | "pending"; description: string; targetUrl?: string },
): Promise<void> {
  const { owner, repo } = githubParts(pull);
  await client.rest.repos.createCommitStatus({
    owner,
    repo,
    sha,
    context: status.context,
    state: status.state,
    // GitHub refuses a description over 140 characters.
    description: status.description.length > 140 ? `${status.description.slice(0, 139)}…` : status.description,
    ...(status.targetUrl !== undefined ? { target_url: status.targetUrl } : {}),
  });
}

/** A pull request's body and head, read fresh. */
export async function readPull(client: GitHubClient, pull: ChangeRef): Promise<{ body: string; headSha: string }> {
  const { data } = await client.rest.pulls.get(pullParams(pull));
  return { body: data.body ?? "", headSha: data.head.sha };
}

export async function setPullBody(client: GitHubClient, pull: ChangeRef, body: string): Promise<void> {
  await client.rest.pulls.update({ ...pullParams(pull), body });
}

/** The REST parameters that name a pull request. */
function pullParams(pull: ChangeRef): { owner: string; repo: string; pull_number: number } {
  const { owner, repo, number } = githubParts(pull);
  return { owner, repo, pull_number: number };
}
