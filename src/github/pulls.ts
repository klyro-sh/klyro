import { z } from "zod";
import { type ChangeRef, formatChangeRef, formatTicketRef, type TicketRef } from "../refs.js";
import { readIssues } from "./batch.js";
import type { GitHubClient } from "./client.js";
import { type GqlRollup, ROLLUP_CONTEXTS_FIELDS, newestCheckTime, newestEpoch, rollupChecks } from "./rollup.js";
import { changeFromParts, githubParts, refFromNameWithOwner } from "./refs.js";
import type { PullFile } from "../pipeline/dependencies.js";
import { BranchNotFoundError, ChangeWriteUnconfirmedError } from "../codehost/codehost.js";
import type { ChangeCheck, ChangeChecks, ChangeEdit, ChangeRead, CheckRunSummary, CommitStatus, DraftChange, FindingThread, FindingThreadsRead, LinkedPull, ListedChange, MergeState, OpenChange, ReviewDecision, ReviewSnapshot, ReviewThread, HeadChecks } from "../codehost/codehost.js";

export type { CheckRunSummary, ChecksState, CommitStatus, LinkedPull, MergeState, ReviewDecision, ReviewThread } from "../codehost/codehost.js";

/** How many of the App's suites, and latest runs per suite, are read; a run not read is not counted. */
const CHECK_SUITES_PER_HEAD = 10;
const CHECK_RUNS_PER_SUITE = 20;

/**
 * The only GitHub ids that reach Klyro's state keys or event text: no space,
 * colon or other character that could change a key's or a detail's meaning.
 */
export const SAFE_ID = /^[A-Za-z0-9_=-]{1,100}$/;

const PULLS_PER_TICKET = 10;

/**
 * One pull request with its checks, reviews and threads. GitHub charges by
 * the connections a query could return, so the same fields asked for up to
 * PULLS_PER_TICKET pull requests of a ticket cost 12 points, even for a
 * ticket with none; for one pull request they cost one.
 */
const PULL_DETAILS_QUERY = `
query KlyroPullDetails($owner: String!, $repo: String!, $number: Int!, $withChecks: Boolean!, $checksApp: Int) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number url state isDraft mergedAt headRefName headRefOid baseRefName mergeable mergeStateStatus reviewDecision
      author { login }
      repository { nameWithOwner defaultBranchRef { name } }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state ${ROLLUP_CONTEXTS_FIELDS} } status { contexts { context state description creator { login } } }
        checkSuites(first: ${CHECK_SUITES_PER_HEAD}, filterBy: {appId: $checksApp}) @include(if: $withChecks) {
          totalCount
          nodes { app { databaseId } checkRuns(first: ${CHECK_RUNS_PER_SUITE}, filterBy: {checkType: LATEST}) { totalCount nodes { databaseId name status conclusion } } }
        } } } }
      closingIssuesReferences(first: 1) { totalCount }
      latestOpinionatedReviews(first: 100, writersOnly: true) { pageInfo { hasNextPage } nodes { id submittedAt state author { __typename login } commit { oid } } }
      reviewThreads(first: 100) { nodes { id isResolved comments(first: 1) { nodes { author { __typename login } } } } }
      timelineItems(last: 1, itemTypes: [READY_FOR_REVIEW_EVENT, REVIEW_DISMISSED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT, BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT, REOPENED_EVENT]) { nodes {
        ... on ReadyForReviewEvent { createdAt } ... on ReviewDismissedEvent { createdAt } ... on HeadRefForcePushedEvent { createdAt }
        ... on BaseRefChangedEvent { createdAt } ... on AutomaticBaseChangeSucceededEvent { createdAt } ... on ReopenedEvent { createdAt }
      } }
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
        statusCheckRollup: GqlRollup | null;
        status?: { contexts: Array<{ context: string; state: string; description?: string | null; creator: { login: string } | null }> } | null;
        checkSuites?: { totalCount?: number | null; nodes: Array<GqlCheckSuite | null> | null } | null;
      };
    } | null> | null;
  };
  closingIssuesReferences: { totalCount: number } | null;
  latestOpinionatedReviews: {
    pageInfo?: { hasNextPage?: boolean | null } | null;
    nodes: Array<{
      id?: string | null;
      submittedAt?: string | null;
      state: string;
      author: { __typename?: string; login: string } | null;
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
  /** The newest event that can make a pull request ready while its checks and reviews stay as old as they were. */
  timelineItems?: { nodes: Array<{ createdAt?: string | null } | null> | null } | null;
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
 * `checksApp`, each open one also carries that App's check runs on its head.
 *
 * Lists them first, then reads each open one in one request each: its state,
 * head, reviews and checks all come from that read. A closed or merged one
 * keeps what the list says, with nothing said of its checks and reviews.
 */
export async function fetchLinkedPulls(
  client: GitHubClient,
  ticket: TicketRef,
  options: { checksApp?: number | null } = {},
): Promise<LinkedPull[]> {
  const [listed] = await fetchLinkedChanges(client, [ticket]);
  if (listed === undefined) throw new Error(`${formatTicketRef(ticket)} was not read`);
  if (listed.status === "rejected") throw listed.reason;
  const pulls: LinkedPull[] = [];
  for (const change of listed.value) {
    pulls.push(change.state === "open" ? toPull(await fetchPullDetails(client, change.ref, options.checksApp)) : finishedPull(change));
  }
  return pulls.sort(openFirst);
}

async function fetchPullDetails(client: GitHubClient, pull: ChangeRef, app: number | null | undefined): Promise<GqlPull> {
  const checksApp = typeof app === "number" ? app : null;
  const data = await client.graphql<{ repository: { pullRequest: GqlPull | null } | null }>(PULL_DETAILS_QUERY, {
    ...githubParts(pull),
    withChecks: checksApp !== null,
    checksApp,
  });
  const node = data.repository?.pullRequest;
  if (node === null || node === undefined) throw new Error(`GitHub has no pull request ${formatChangeRef(pull)}`);
  return node;
}

/** A closed or merged pull request as the list gives it. Nothing merges or is gated on it, so its checks and reviews are not read. */
function finishedPull(change: ListedChange): LinkedPull {
  return {
    ...change,
    checks: "none",
    mergeState: "unknown",
    reviewDecision: "none",
    approvedAtHead: false,
    conflicting: false,
    statuses: [],
    checkRuns: [],
    checkRunsTruncated: false,
  };
}

/** Open pull requests first, then merged, then closed; the newest first within each. */
function openFirst(a: ListedChange, b: ListedChange): number {
  const order = { open: 0, merged: 1, closed: 2 } as const;
  return order[a.state] - order[b.state] || githubParts(b.ref).number - githubParts(a.ref).number;
}

function pullState(state: GqlPull["state"]): LinkedPull["state"] {
  return state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open";
}

const LINKED_CHANGE_FIELDS = `closedByPullRequestsReferences(first: ${PULLS_PER_TICKET}, includeClosedPrs: true) {
    nodes {
      number url state isDraft mergedAt headRefName headRefOid baseRefName
      author { login }
      repository { nameWithOwner defaultBranchRef { name } }
    }
  }`;

type GqlListed = Pick<GqlPull, "number" | "url" | "state" | "isDraft" | "mergedAt" | "headRefName" | "headRefOid" | "baseRefName" | "author" | "repository">;

/** The pull requests that close each of many tickets, open ones first, without their checks and reviews. One request reads many tickets. */
export async function fetchLinkedChanges(client: GitHubClient, tickets: readonly TicketRef[]): Promise<Array<PromiseSettledResult<ListedChange[]>>> {
  const read = await readIssues<{ closedByPullRequestsReferences: { nodes: Array<GqlListed | null> | null } | null }>(client, "KlyroLinkedChanges", LINKED_CHANGE_FIELDS, tickets);
  return read.map((r) => {
    if (r.status === "rejected") return r;
    const nodes = r.value.issue.closedByPullRequestsReferences?.nodes ?? [];
    return { status: "fulfilled", value: nodes.filter((n): n is GqlListed => n !== null).map(toListed).sort(openFirst) };
  });
}

function toListed(node: GqlListed): ListedChange {
  return {
    ref: changeFromParts(refFromNameWithOwner(node.repository.nameWithOwner, node.number)),
    url: node.url,
    state: pullState(node.state),
    draft: node.isDraft,
    headSha: node.headRefOid,
    headRef: node.headRefName,
    ...(node.mergedAt !== null ? { mergedAt: node.mergedAt } : {}),
    author: node.author?.login ?? "",
    baseRef: node.baseRefName,
    defaultBranch: node.repository.defaultBranchRef?.name ?? "",
  };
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
  // Checks on another commit than the head say nothing about the head.
  // A cancelled run another run took over does not fail the head (src/github/rollup.ts).
  const rollup = head?.oid === node.headRefOid ? head.statusCheckRollup : undefined;
  const changedAt = head?.oid === node.headRefOid ? lastChange(node, rollup, reviews) : undefined;
  const checks = head?.oid === node.headRefOid ? rollupChecks(rollup, botReviewTimesAt(reviews, node.headRefOid)) : "pending";
  return {
    ...toListed(node),
    checks,
    ...(checks === "success" && rollup?.state === "FAILURE" ? { cancelledRunSetAside: true as const } : {}),
    mergeState: oneOf(MERGE_STATES, node.mergeStateStatus.toLowerCase(), "unknown"),
    reviewDecision: oneOf(REVIEW_DECISIONS, node.reviewDecision?.toLowerCase(), "none"),
    approvedAtHead:
      reviews.some((r) => r?.state === "APPROVED" && r.commit?.oid === node.headRefOid) &&
      !reviews.some((r) => r?.state === "CHANGES_REQUESTED"),
    closesCount: node.closingIssuesReferences?.totalCount ?? 0,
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
    ...(changedAt !== undefined ? { changedAt } : {}),
  };
}

/** `LinkedPull.changedAt`: undefined when any of the times it rests on was not read. */
function lastChange(node: GqlPull, rollup: GqlRollup | null | undefined, reviews: readonly GqlReview[]): number | undefined {
  if (node.latestOpinionatedReviews?.pageInfo?.hasNextPage !== false) return undefined;
  const events = node.timelineItems?.nodes;
  if (events === undefined || events === null) return undefined;
  const checked = newestCheckTime(rollup);
  // No review leaves the time not known: a PR ready to merge has an approval.
  const reviewed = newestEpoch(reviews.map((r) => r?.submittedAt));
  if (checked === undefined || reviewed === undefined) return undefined;
  // No event is an answer: most PRs never had one of these.
  if (events.length === 0) return Math.max(checked, reviewed);
  const event = newestEpoch(events.map((e) => e?.createdAt));
  return event === undefined ? undefined : Math.max(checked, reviewed, event);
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

/**
 * When each bot's review on the head was submitted. A review workflow posts as
 * a bot, and `reviews` holds only accounts with write access.
 */
function botReviewTimesAt(reviews: readonly GqlReview[], head: string): string[] {
  return reviews.filter((r) => r?.commit?.oid === head && r.author?.__typename === "Bot" && typeof r.submittedAt === "string").map((r) => r?.submittedAt ?? "");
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

/**
 * The open pull requests from `branch` of `at`'s own repo. GitHub is asked for
 * that branch, and its answer is still filtered: only a head with this branch
 * name whose repo has the base repo's id counts, so a fork's branch of the
 * same name, or a head whose repo is gone, never does.
 */
export async function listOpenPullsFrom(client: GitHubClient, at: TicketRef, branch: string): Promise<OpenChange[]> {
  const { owner, repo } = githubParts(at);
  const pulls = await client.paginate(client.rest.pulls.list, { owner, repo, state: "open", head: `${owner}:${branch}`, per_page: 100 });
  return pulls
    .filter((p) => {
      // GitHub sends null for a deleted fork, whatever the client's types say.
      const from = p.head.repo as { id: number } | null;
      return p.state === "open" && p.head.ref === branch && from !== null && from.id === p.base.repo.id;
    })
    .map((p) => ({
      ref: changeFromParts({ owner, repo, number: p.number }),
      author: p.user?.login ?? "",
      draft: p.draft === true,
      // The client's types promise a name; an answer without one must not read as a branch.
      defaultBranch: (p.base.repo.default_branch as string | undefined) ?? "",
    }));
}

/**
 * What to throw for a write that failed: GitHub's own error when it refused
 * the request, else a ChangeWriteUnconfirmedError. Only a 4xx says it refused; the
 * client gives a lost connection the status 500.
 */
function writeFailure(error: unknown): unknown {
  const { status, message } = error as { status?: number; message?: string };
  if (status !== undefined && status >= 400 && status < 500) return error;
  return new ChangeWriteUnconfirmedError(message ?? "no answer", { cause: error });
}

/**
 * Opens a draft pull request from a branch of `at`'s repo into the default
 * branch GitHub names. The create call is sent without the client's retries: a
 * second one after a lost answer could not tell whose pull request it found.
 */
export async function openDraftPull(client: GitHubClient, at: TicketRef, draft: DraftChange): Promise<ChangeRef> {
  const { owner, repo } = githubParts(at);
  const { data: info } = await client.rest.repos.get({ owner, repo });
  if (!(await hasBranch(client, owner, repo, draft.branch))) throw new BranchNotFoundError(draft.branch);
  let number: unknown;
  try {
    const { data } = await client.rest.pulls.create({
      owner,
      repo,
      head: draft.branch,
      base: info.default_branch,
      title: draft.title,
      body: draft.body,
      draft: true,
      request: { retries: 0 },
    });
    number = data.number;
  } catch (error) {
    throw writeFailure(error);
  }
  if (!Number.isSafeInteger(number)) throw new ChangeWriteUnconfirmedError("the answer was cut short");
  return changeFromParts({ owner, repo, number: number as number });
}

/** Whether the repo has exactly this branch: GitHub answers a renamed branch's old name with the new one. */
async function hasBranch(client: GitHubClient, owner: string, repo: string, branch: string): Promise<boolean> {
  try {
    const { data } = await client.rest.repos.getBranch({ owner, repo, branch });
    return data.name === branch;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return false;
    throw error;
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

/** A pull request's body, head, base branch and state, read fresh. */
export async function readPull(client: GitHubClient, pull: ChangeRef): Promise<ChangeRead> {
  const { data } = await client.rest.pulls.get(pullParams(pull));
  const state = data.merged === true ? "merged" : data.state === "open" ? "open" : "closed";
  return { body: data.body ?? "", headSha: data.head.sha, baseRef: data.base.ref, state };
}

export async function setPullBody(client: GitHubClient, pull: ChangeRef, body: string): Promise<void> {
  await client.rest.pulls.update({ ...pullParams(pull), body });
}

/** Writes a pull request's title, body or both, without the client's retries. Any 2xx is done. */
export async function editPull(client: GitHubClient, pull: ChangeRef, edit: ChangeEdit): Promise<void> {
  const { title, body } = edit;
  try {
    await client.rest.pulls.update({
      ...pullParams(pull),
      ...(title !== undefined ? { title } : {}),
      ...(body !== undefined ? { body } : {}),
      request: { retries: 0 },
    });
  } catch (error) {
    throw writeFailure(error);
  }
}

const MARK_READY_MUTATION = `
mutation KlyroMarkReady($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } }
}`;

/** GitHub's error for a query it did not finish: what the query did until then may stand. */
const UNFINISHED = /Something went wrong while executing your query/i;

/** The answer to MARK_READY_MUTATION, as far as GitHub gave one. */
interface MarkReadyAnswer {
  readonly data?: { readonly markPullRequestReadyForReview?: { readonly pullRequest?: { readonly isDraft?: unknown } | null } | null } | null | undefined;
  readonly errors?: unknown;
}

/**
 * GitHub's answer inside an error the client threw for a GraphQL answer with
 * errors; undefined when the error holds none. The graphql client's own error
 * holds the answer as `response`; the throttling plugin's, for a rate limit,
 * holds the whole HTTP response there, with the answer as its `data`.
 */
function answerInError(error: unknown): unknown {
  const { name, response } = error as { name?: string; response?: unknown };
  return name === "GraphqlResponseError" ? response : (response as { data?: unknown } | undefined)?.data;
}

/**
 * Marks a draft pull request ready for review. Only this mutation does it, and
 * it takes the pull request's node id, read first. It is sent without the
 * client's retries, and only its own answer says whether it worked.
 */
export async function markPullReady(client: GitHubClient, pull: ChangeRef): Promise<void> {
  const { data: read } = await client.rest.pulls.get(pullParams(pull));
  // An answer that was cut short is text, whatever the client's types say.
  const id = (read as { node_id?: unknown } | null)?.node_id;
  if (typeof id !== "string" || id === "") throw new Error(`GitHub gave no id for ${formatChangeRef(pull)}, so it was not marked ready; run the same command again`);

  let answer: MarkReadyAnswer | undefined;
  let failure: unknown;
  try {
    answer = { data: await client.graphql<MarkReadyAnswer["data"]>(MARK_READY_MUTATION, { id, request: { retries: 0 } }) };
  } catch (error) {
    failure = error;
    const { status, message } = error as { status?: number; message?: string };
    if (status !== undefined) throw UNFINISHED.test(message ?? "") ? new ChangeWriteUnconfirmedError(message ?? "", { cause: error }) : writeFailure(error);
    answer = answerInError(error) as MarkReadyAnswer | undefined;
  }
  const errors = (Array.isArray(answer?.errors) ? answer.errors : []).map((e: unknown) => String((e as { message?: unknown } | null)?.message ?? "no reason given"));
  const reason = errors.join("; ");
  const options = failure === undefined ? undefined : { cause: failure };
  if (UNFINISHED.test(reason)) throw new ChangeWriteUnconfirmedError(reason, options);
  const result = answer?.data?.markPullRequestReadyForReview;
  if (result?.pullRequest?.isDraft === false) return;
  if (errors.length > 0 && (result === undefined || result === null)) throw new Error(`GitHub did not mark ${formatChangeRef(pull)} ready: ${reason}`, options);
  throw new ChangeWriteUnconfirmedError(reason === "" ? "the answer does not say that the pull request is ready" : reason, options);
}

/** Posts a top-level comment on a pull request (GitHub keeps them as issue comments). */
export async function postPullComment(client: GitHubClient, pull: ChangeRef, body: string): Promise<void> {
  const { owner, repo, number } = githubParts(pull);
  await client.rest.issues.createComment({ owner, repo, issue_number: number, body });
}

/** How many review threads, and comments per thread, one held-finding read takes. */
const FINDING_THREADS = 100;
const FINDING_COMMENTS = 100;
/** How many of the PR's conversation comments one held-finding read takes: the newest ones. */
const FINDING_PR_COMMENTS = 100;

const FINDING_THREADS_QUERY = `
query KlyroFindingThreads($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      author { login }
      headRefOid
      commits(last: 1) { nodes { commit { oid committedDate } } }
      reviews(last: 50, states: [CHANGES_REQUESTED]) { nodes { author { __typename login } commit { oid } submittedAt } }
      reviewThreads(first: ${FINDING_THREADS}) { nodes { id path line comments(first: ${FINDING_COMMENTS}) { totalCount nodes { author { __typename login } body createdAt } } } }
      comments(last: ${FINDING_PR_COMMENTS}) { nodes { author { __typename login } editor { __typename login } body createdAt lastEditedAt } }
    }
  }
}`;

type GqlAuthor = { __typename?: string; login: string } | null;

interface GqlFindingThreads {
  repository: {
    pullRequest: {
      author: { login: string } | null;
      headRefOid: string;
      commits: { nodes: Array<{ commit: { oid: string; committedDate: string | null } | null } | null> | null } | null;
      reviews: { nodes: Array<{ author: GqlAuthor; commit: { oid: string } | null; submittedAt: string | null } | null> | null } | null;
      reviewThreads: {
        nodes: Array<{
          id: string;
          path: string | null;
          line: number | null;
          comments: { totalCount: number; nodes: Array<{ author: GqlAuthor; body: string | null; createdAt: string } | null> | null } | null;
        } | null> | null;
      } | null;
      comments: {
        nodes: Array<{ author: GqlAuthor; editor: GqlAuthor; body: string | null; createdAt: string; lastEditedAt: string | null } | null> | null;
      } | null;
    } | null;
  } | null;
}

/**
 * A PR's review threads with their comments, its head and that commit's
 * date (only when the last commit read is the head), its
 * CHANGES_REQUESTED reviews and its newest conversation comments (with
 * their editor, so a Bot comment a person edited can be told apart), in one
 * GraphQL read. The comment text is data
 * for the held-finding check only. A thread with an unsafe id, or more
 * comments than one read takes (a later one could change its outcome), is
 * dropped.
 */
export async function fetchFindingThreads(client: GitHubClient, pr: ChangeRef): Promise<FindingThreadsRead> {
  const data = await client.graphql<GqlFindingThreads>(FINDING_THREADS_QUERY, { ...githubParts(pr) });
  const pull = data.repository?.pullRequest;
  if (pull === null || pull === undefined) throw new Error(`GitHub has no pull request ${formatChangeRef(pr)}`);
  const who = (author: GqlAuthor) => ({ author: author?.login ?? "", bot: author !== null && author.__typename === "Bot" });
  const threads: FindingThread[] = [];
  for (const t of pull.reviewThreads?.nodes ?? []) {
    if (t === null || typeof t.id !== "string" || !SAFE_ID.test(t.id)) continue;
    const comments = t.comments;
    if (comments === null || comments.totalCount > FINDING_COMMENTS) continue;
    threads.push({
      id: t.id,
      ...(typeof t.path === "string" ? { path: t.path } : {}),
      ...(typeof t.line === "number" ? { line: t.line } : {}),
      comments: (comments.nodes ?? []).filter((c) => c !== null).map((c) => ({ ...who(c.author), body: c.body ?? "", at: c.createdAt })),
    });
  }
  const last = pull.commits?.nodes?.at(-1)?.commit;
  return {
    author: pull.author?.login ?? "",
    headSha: pull.headRefOid,
    ...(last?.oid === pull.headRefOid && typeof last.committedDate === "string" ? { headCommittedAt: last.committedDate } : {}),
    changesReviews: (pull.reviews?.nodes ?? [])
      .filter((r) => r !== null)
      .map((r) => ({ ...who(r.author), commit: r.commit?.oid ?? "", at: r.submittedAt ?? "" })),
    threads,
    comments: (pull.comments?.nodes ?? [])
      .filter((c) => c !== null)
      .map((c) => ({
        ...who(c.author),
        body: c.body ?? "",
        at: c.createdAt,
        ...(typeof c.lastEditedAt === "string" ? { editedAt: c.lastEditedAt } : {}),
        ...(c.editor !== null && c.editor !== undefined ? { editedBy: c.editor.login, editedByBot: c.editor.__typename === "Bot" } : {}),
      })),
  };
}

/** The REST parameters that name a pull request. */
function pullParams(pull: ChangeRef): { owner: string; repo: string; pull_number: number } {
  const { owner, repo, number } = githubParts(pull);
  return { owner, repo, pull_number: number };
}

const REVIEW_QUERY = `
query KlyroWaitReview($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state headRefOid reviewDecision
      author { login }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
      reviews(last: 50) { nodes { id state submittedAt author { login } commit { oid } } }
      comments(last: 50) { nodes { createdAt author { login } } }
    }
  }
}`;

interface GqlWait {
  repository: {
    pullRequest: {
      state: "OPEN" | "CLOSED" | "MERGED";
      headRefOid: string;
      reviewDecision: string | null;
      author: { login: string } | null;
      commits: { nodes: Array<{ commit: { oid: string; statusCheckRollup: { state: string } | null } } | null> | null };
      reviews: { nodes: Array<{ id: string; state: string; submittedAt?: string | null; author: { login: string } | null; commit: { oid: string } | null } | null> | null };
      comments: { nodes: Array<{ createdAt: string; author: { login: string } | null } | null> | null };
    } | null;
  } | null;
}

/** One read of the PR: its head, decision, head checks, reviews by anyone but its author, and when its author last commented. */
export async function readReviewSnapshot(client: GitHubClient, pr: ChangeRef): Promise<ReviewSnapshot> {
  const data = await client.graphql<GqlWait>(REVIEW_QUERY, { ...githubParts(pr) });
  const pull = data.repository?.pullRequest;
  if (pull === null || pull === undefined) throw new Error(`GitHub has no pull request ${formatChangeRef(pr)}`);
  const author = (pull.author?.login ?? "").toLowerCase();
  const head = pull.commits.nodes?.at(-1)?.commit;
  // A PR or a comment without an author matches nobody.
  const authorCommentedAt = newestTime(
    (pull.comments.nodes ?? []).filter((c) => author !== "" && c?.author?.login.toLowerCase() === author).map((c) => c?.createdAt),
  );
  return {
    state: pull.state === "MERGED" ? "merged" : pull.state === "CLOSED" ? "closed" : "open",
    headSha: pull.headRefOid,
    decision: (pull.reviewDecision ?? "none").toLowerCase(),
    // Checks on another commit than the head say nothing about the head.
    checks: head?.oid === pull.headRefOid ? headChecks(head.statusCheckRollup?.state) : "pending",
    reviews: (pull.reviews.nodes ?? [])
      .filter((r): r is NonNullable<typeof r> => r !== null && r.author !== null && r.author.login.toLowerCase() !== author)
      .map((r) => {
        const submittedAt = newestTime([r.submittedAt]);
        return { id: r.id, state: r.state, author: r.author?.login ?? "", commit: r.commit?.oid ?? "", ...(submittedAt !== undefined ? { submittedAt } : {}) };
      }),
    ...(authorCommentedAt !== undefined ? { authorCommentedAt } : {}),
  };
}

/** The newest of these times; one that is missing or does not parse is ignored. */
function newestTime(times: ReadonlyArray<string | null | undefined>): string | undefined {
  let newest: string | undefined;
  for (const time of times) {
    if (typeof time !== "string" || Number.isNaN(Date.parse(time))) continue;
    if (newest === undefined || Date.parse(time) > Date.parse(newest)) newest = time;
  }
  return newest;
}

function headChecks(state: string | undefined): HeadChecks {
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

/** How many checks one read takes; past it the answer says it is truncated. */
const CHECKS_PER_HEAD = 100;

const CHECKS_QUERY = `
query KlyroChangeChecks($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid
      commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: ${CHECKS_PER_HEAD}) { totalCount nodes {
        __typename
        ... on CheckRun { name status conclusion detailsUrl }
        ... on StatusContext { context state targetUrl }
      } } } } } }
    }
  }
}`;

const checkSchema = z.discriminatedUnion("__typename", [
  z.object({ __typename: z.literal("CheckRun"), name: z.string(), status: z.string(), conclusion: z.string().nullable(), detailsUrl: z.string().nullable() }),
  z.object({ __typename: z.literal("StatusContext"), context: z.string(), state: z.string(), targetUrl: z.string().nullable() }),
]);

type GqlCheck = z.infer<typeof checkSchema>;

const rollupSchema = z.object({ contexts: z.object({ totalCount: z.number(), nodes: z.array(checkSchema.nullable()).nullable() }) });

const checksSchema = z.object({
  repository: z
    .object({
      pullRequest: z
        .object({
          headRefOid: z.string(),
          commits: z.object({ nodes: z.array(z.object({ commit: z.object({ oid: z.string(), statusCheckRollup: rollupSchema.nullable() }) }).nullable()).nullable() }),
        })
        .nullable(),
    })
    .nullable(),
});

const CHECK_ORDER = { failure: 0, pending: 1, success: 2, skipped: 3 } as const;

/** Every check run and commit status on the PR's head, failures first, in one GraphQL read. */
export async function readChangeChecks(client: GitHubClient, pr: ChangeRef): Promise<ChangeChecks> {
  const parsed = checksSchema.safeParse(await client.graphql<unknown>(CHECKS_QUERY, { ...githubParts(pr) }));
  if (!parsed.success) throw new Error(`GitHub answered the checks read of ${formatChangeRef(pr)} in an unexpected shape`);
  const pull = parsed.data.repository?.pullRequest;
  if (pull === null || pull === undefined) throw new Error(`GitHub has no pull request ${formatChangeRef(pr)}`);
  const headSha = pull.headRefOid;
  const commit = pull.commits.nodes?.at(-1)?.commit;
  // Checks on another commit than the head say nothing about the head.
  if (commit?.oid !== headSha) return { headSha, stale: true, truncated: false, checks: [] };
  const contexts = commit.statusCheckRollup?.contexts;
  const nodes = contexts?.nodes ?? [];
  const checks = nodes
    .filter((n): n is GqlCheck => n !== null)
    .map(toCheck)
    .sort((a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state] || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { headSha, stale: false, truncated: (contexts?.totalCount ?? 0) > nodes.length, checks };
}

function toCheck(node: GqlCheck): ChangeCheck {
  return node.__typename === "CheckRun"
    ? { name: node.name, state: runState(node.status, node.conclusion), url: httpsUrl(node.detailsUrl) }
    : { name: node.context, state: statusState(node.state), url: httpsUrl(node.targetUrl) };
}

function runState(status: string, conclusion: string | null): ChangeCheck["state"] {
  if (status !== "COMPLETED") return "pending";
  if (conclusion === "SUCCESS" || conclusion === "NEUTRAL") return "success";
  return conclusion === "SKIPPED" ? "skipped" : "failure";
}

function statusState(state: string): ChangeCheck["state"] {
  if (state === "SUCCESS") return "success";
  return state === "PENDING" || state === "EXPECTED" ? "pending" : "failure";
}

/** Whoever reports a check picks its link, so only an https one is kept. */
function httpsUrl(url: string | null): string {
  return url?.startsWith("https://") === true ? url : "";
}
