import { z } from "zod";
import { type ChangeRef, formatChangeRef, formatTicketRef, type TicketRef, ticketRepo } from "../refs.js";
import { readIssues } from "./batch.js";
import type { GitHubClient } from "./client.js";
import { ASK_BEFORE_MERGE_SPEC, TRIAGE_SPEC } from "./labels.js";
import { hasLabel, labelNames, labelOf } from "./repo-labels.js";
import { CONVERSATION_COMMENT_FIELDS, conversationCommentSchema, httpsUrl, PER_PAGE, readEveryPage, threadCommentSchema, toComment, toConversationComment, unexpectedShape } from "./comment-pages.js";
import { type BotReview, type GqlRollup, newestCheckTime, newestEpoch, rollupChecks } from "./rollup.js";
import { ASSOCIATED_PULL_QUERY, associatedDetailsSchema, associatedPullSchema, type GqlCheckSuite, type GqlCheckSuites, type GqlListed, type GqlPull, type GqlReview, PULL_DETAILS_QUERY, REVIEWS_PAGE } from "./pull-details.js";
import { changeFromParts, githubParts, parseRepo, refFromNameWithOwner, ticketFromParts } from "./refs.js";
import type { PullFile } from "../pipeline/dependencies.js";
import { BaseMovedError, BranchExistsError, BranchNotFoundError, ChangeRefusedError, ChangeWriteUnconfirmedError, OPEN_CHANGES, SAFE_ID, THREAD_COMMENTS } from "../codehost/codehost.js";
import type { ChangeCheck, ChangeChecks, ChangeCommentsRead, ChangeEdit, ChangeOrigin, ChangeRead, ChangeThread, ChangeThreadsRead, ChangeVerdicts, CheckRunSummary, ClosedTickets, CommitStatus, DraftChange, FilesChange, FindingReview, FindingThread, FindingComment, FindingThreadsRead, LinkedPull, ListedChange, MergeState, OpenChange, OpenChangesRead, ReviewerVerdict, ReviewSnapshot, ReviewText, ReviewThread, HeadChecks } from "../codehost/codehost.js";
import { approvesHead, countedVerdicts, neverCounts, readDecision, reviewsAllowMerge } from "../codehost/verdicts.js";
import { NotSentError } from "../secret-store/outgoing.js";

export type { CheckRunSummary, ChecksState, CommitStatus, LinkedPull, MergeState, ReviewDecision, ReviewThread } from "../codehost/codehost.js";

const PULLS_PER_TICKET = 10;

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

/** One pull request by its number, with the read and the rules `fetchLinkedPulls` has for an open one. */
export async function fetchPullInFull(client: GitHubClient, pull: ChangeRef, options: { checksApp?: number | null } = {}): Promise<LinkedPull> {
  return toPull(await fetchPullDetails(client, pull, options.checksApp));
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

/** A pull request attached to a ticket of another tracker, by its number and the link the tracker holds. */
export interface PullLink {
  readonly number: number;
  readonly url: string;
}

/** What says which pull requests belong to a ticket GitHub does not hold: its own tracker. */
export interface TicketLinks {
  /** Every pull request of the ticket's repo attached to it, closing it or not. */
  attached(ticket: TicketRef): Promise<readonly PullLink[]>;
  /**
   * Whether the owner's pull request, read through `link`, closes the ticket.
   * Throws a ChangeRefusedError for an open one that may close more than it.
   */
  closes(ticket: TicketRef, link: PullLink, pull: ListedChange & { title: string; body: string; closesGitHubIssue: boolean }): Promise<boolean>;
}

/** Whether GitHub says only that the pull request does not exist: it was deleted, or its author's account is gone. */
function pullIsMissing(error: unknown): boolean {
  const { errors } = error as { errors?: Array<{ type?: string; path?: unknown[] }> };
  return Array.isArray(errors) && errors.length > 0 && errors.every((e) => e.type === "NOT_FOUND" && e.path?.join(".") === "repository.pullRequest");
}

/**
 * The owner's pull requests that close a ticket GitHub does not hold, open
 * ones first, without their checks and reviews. `links` names the candidates
 * and judges each one. One by another author or from a fork is left out.
 */
export async function fetchAssociatedChanges(client: GitHubClient, ticket: TicketRef, owner: string, links: TicketLinks): Promise<ListedChange[]> {
  const at = parseRepo(ticketRepo(ticket));
  const changes: ListedChange[] = [];
  for (const link of await links.attached(ticket)) {
    const { number } = link;
    const data = await client.graphql<unknown>(ASSOCIATED_PULL_QUERY, { ...at, number }).catch((error: unknown) => {
      if (pullIsMissing(error)) return { repository: { pullRequest: null } };
      throw error;
    });
    const read = z.object({ repository: z.object({ pullRequest: associatedPullSchema.nullable() }) }).safeParse(data);
    if (!read.success) throw new Error(`GitHub did not give pull request ${ticketRepo(ticket)}#${number} in full; it is read again next time`);
    const pull = read.data.repository.pullRequest;
    if (pull === null || pull.isCrossRepository || pull.author?.login.toLowerCase() !== owner.toLowerCase()) continue;
    const change = toListed(pull);
    const { title, body, closingIssuesReferences } = pull;
    if (await links.closes(ticket, link, { ...change, title, body, closesGitHubIssue: closingIssuesReferences.totalCount > 0 })) changes.push(change);
  }
  return changes.sort(openFirst);
}

/** `fetchAssociatedChanges`, each open one with its checks, reviews and threads. */
export async function fetchAssociatedPulls(
  client: GitHubClient,
  ticket: TicketRef,
  owner: string,
  links: TicketLinks,
  options: { checksApp?: number | null } = {},
): Promise<LinkedPull[]> {
  const pulls: LinkedPull[] = [];
  for (const change of await fetchAssociatedChanges(client, ticket, owner, links)) {
    if (change.state !== "open") {
      pulls.push(finishedPull(change));
      continue;
    }
    const read = associatedDetailsSchema.safeParse(await fetchPullDetails(client, change.ref, options.checksApp));
    if (!read.success || (typeof options.checksApp === "number" && read.data.commits.nodes.some((n) => n.commit.checkSuites === undefined))) {
      throw new Error(`GitHub did not give the checks and reviews of ${formatChangeRef(change.ref)} in full; they are read again next time`);
    }
    const pull = read.data;
    if (pull.latestOpinionatedReviews.pageInfo.hasNextPage || pull.reviewThreads.pageInfo.hasNextPage) {
      throw new ChangeRefusedError(change.ref, change.headSha, "too-many-reviews", `has more than ${REVIEWS_PAGE} reviews or review threads, so Klyro cannot read them all; merge it yourself or open a new PR`);
    }
    pulls.push({ ...toPull(pull), closesCount: 1 });
  }
  return pulls.sort(openFirst);
}

function toPull(node: GqlPull): LinkedPull {
  const head = node.commits?.nodes?.at(-1)?.commit;
  const author = node.author?.login ?? "";
  // Only reviewers with write access count (writersOnly), and never the author.
  const reviews = countedVerdicts(node.latestOpinionatedReviews?.nodes ?? [], author);
  const lastChangesReview = newestChangesReview(reviews);
  const reviewThreads = threadsOf(node, new Set(reviews.map((r) => r?.author?.login.toLowerCase() ?? "")));
  // Checks on another commit than the head say nothing about the head.
  // A cancelled run another run took over does not fail the head (src/github/rollup.ts).
  const rollup = head?.oid === node.headRefOid ? head.statusCheckRollup : undefined;
  const changedAt = head?.oid === node.headRefOid ? lastChange(node, rollup, reviews) : undefined;
  const checks = head?.oid === node.headRefOid ? rollupChecks(rollup, botReviewsAt(reviews, node.headRefOid)) : "pending";
  return {
    ...toListed(node),
    checks,
    ...(checks === "success" && rollup?.state === "FAILURE" ? { cancelledRunSetAside: true as const } : {}),
    mergeState: oneOf(MERGE_STATES, node.mergeStateStatus.toLowerCase(), "unknown"),
    reviewDecision: readDecision(node.reviewDecision),
    approvedAtHead: approvesHead(reviews, node.headRefOid),
    closesCount: node.closingIssuesReferences?.totalCount ?? 0,
    conflicting: node.mergeable === "CONFLICTING",
    // Statuses on another commit than the head say nothing about the head.
    statuses:
      head?.oid === node.headRefOid
        ? (head.status?.contexts ?? [])
            .filter((c) => c !== null)
            .map((c) => ({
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
function truncated(suites: GqlCheckSuites | null | undefined): boolean {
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
function botReviewsAt(reviews: readonly GqlReview[], head: string): BotReview[] {
  return reviews.filter((r) => r?.commit?.oid === head && r.author?.__typename === "Bot" && typeof r.submittedAt === "string").map((r) => ({ at: r?.submittedAt ?? "", approved: r?.state === "APPROVED" }));
}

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
  const { owner, repo } = parseRepo(ticketRepo(at));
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

/** An entry of GitHub's list of pull requests. It names no user for a deleted account, and no head repo for a deleted fork. */
const openPullSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  draft: z.boolean().optional(),
  user: z.object({ login: z.string() }).nullable(),
  created_at: z.string(),
  head: z.object({ ref: z.string().nullable(), repo: z.object({ id: z.number() }).nullable() }),
  base: z.object({ ref: z.string(), repo: z.object({ id: z.number() }) }),
});

/** The newest OPEN_CHANGES open pull requests of a repo, with one request: whether GitHub has more is whether its answer names a next page. */
export async function listOpenPulls(client: GitHubClient, { owner, repo }: { readonly owner: string; readonly repo: string }): Promise<OpenChangesRead> {
  const { data, headers } = await client.rest.pulls.list({ owner, repo, state: "open", sort: "created", direction: "desc", per_page: OPEN_CHANGES });
  const pulls = z.array(openPullSchema).safeParse(data);
  if (!pulls.success) throw unexpectedShape("open pull requests", `${owner}/${repo}`);
  return {
    changes: pulls.data.map((p) => ({
      ref: changeFromParts({ owner, repo, number: p.number }),
      draft: p.draft === true,
      fork: p.head.repo?.id !== p.base.repo.id,
      author: p.user?.login ?? "",
      title: p.title,
      headRef: p.head.ref ?? "",
      baseRef: p.base.ref,
      createdAt: p.created_at,
    })),
    truncated: /\brel="next"/.test(headers.link ?? ""),
  };
}

/**
 * What to throw for a write that failed: GitHub's own error when it refused
 * the request, else a ChangeWriteUnconfirmedError. Only a 4xx says it refused; the
 * client gives a lost connection the status 500. A NotSentError stays as it is.
 */
export function writeFailure(error: unknown): unknown {
  if (error instanceof NotSentError) return error;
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
  const { owner, repo } = parseRepo(ticketRepo(at));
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
  return openedPull(owner, repo, number);
}

/** The pull request GitHub's answer to a create call names. */
function openedPull(owner: string, repo: string, number: unknown): ChangeRef {
  if (!Number.isSafeInteger(number)) throw new ChangeWriteUnconfirmedError("the answer was cut short");
  return changeFromParts({ owner, repo, number: number as number });
}

/** Whether the repo has exactly this branch. */
async function hasBranch(client: GitHubClient, owner: string, repo: string, branch: string): Promise<boolean> {
  return (await readBranch(client, { owner, repo, branch })) !== undefined;
}

/** GitHub's answer about exactly this branch, or undefined without one: it answers a renamed branch's old name with the new one. */
async function readBranch(client: GitHubClient, at: { readonly owner: string; readonly repo: string; readonly branch: string }, signal?: AbortSignal): Promise<unknown> {
  try {
    const { data } = await client.rest.repos.getBranch({ ...at, ...(signal !== undefined ? { request: { signal } } : {}) });
    return data.name === at.branch ? data : undefined;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
}

/** The commit a branch is at, and that commit's tree. */
const branchTipSchema = z.object({ commit: z.object({ sha: z.string(), commit: z.object({ tree: z.object({ sha: z.string() }) }) }) });
const madeSchema = z.object({ sha: z.string() });

/**
 * Opens a pull request from files alone, through GitHub's git routes. The
 * commit names no author, so GitHub credits the signed-in account. No write is
 * repeated, and the signal is looked at before each request.
 */
export async function openFilesPull(client: GitHubClient, { owner, repo }: { readonly owner: string; readonly repo: string }, change: FilesChange, signal: AbortSignal): Promise<ChangeRef> {
  const { parent, branch, base, files, message, title, body } = change;
  const once = { owner, repo, request: { retries: 0, noRateLimitRetry: true, signal } };
  const branchThere = async (): Promise<boolean> => {
    signal.throwIfAborted();
    return (await readBranch(client, { owner, repo, branch }, signal)) !== undefined;
  };

  signal.throwIfAborted();
  const read = await readBranch(client, { owner, repo, branch: base }, signal);
  if (read === undefined) throw new BranchNotFoundError(base);
  const tip = branchTipSchema.safeParse(read);
  if (!tip.success) throw unexpectedShape("branch", `${owner}/${repo}`);
  if (tip.data.commit.sha !== parent) throw new BaseMovedError(base);
  if (await branchThere()) throw new BranchExistsError(branch);

  // Neither a tree nor a commit shows to anyone until a branch leads to it.
  signal.throwIfAborted();
  const tree = await client.rest.git.createTree({ ...once, base_tree: tip.data.commit.commit.tree.sha, tree: files.map(({ path, text }) => ({ path, mode: "100644", type: "blob", content: text })) });
  signal.throwIfAborted();
  const commit = await client.rest.git.createCommit({ ...once, message, tree: madeSchema.parse(tree.data).sha, parents: [parent] });
  const { sha } = madeSchema.parse(commit.data);

  signal.throwIfAborted();
  try {
    await client.rest.git.createRef({ ...once, ref: `refs/heads/${branch}`, sha });
  } catch (error) {
    const failure = writeFailure(error);
    // GitHub refused it: most often since another machine made the branch after the look above.
    const refused = !(failure instanceof ChangeWriteUnconfirmedError) && !(failure instanceof NotSentError);
    if (refused && (await branchThere().catch(() => false))) throw new BranchExistsError(branch);
    throw failure;
  }
  signal.throwIfAborted();
  let number: unknown;
  try {
    const { data } = await client.rest.pulls.create({ ...once, head: branch, base, title, body, draft: false });
    number = data.number;
  } catch (error) {
    throw writeFailure(error);
  }
  return openedPull(owner, repo, number);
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

/** A pull request as `readPullOrigin` needs it. GitHub gives a null head repo for a deleted fork; a missing one is not read as that. */
const originSchema = z.object({
  title: z.string(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean(),
  draft: z.boolean(),
  user: z.object({ login: z.string().min(1) }),
  head: z.object({ ref: z.string().min(1), sha: z.string().min(1), repo: z.object({ id: z.number() }).nullable() }),
  base: z.object({ ref: z.string().min(1), repo: z.object({ id: z.number(), default_branch: z.string().min(1) }) }),
  labels: z.array(z.object({ name: z.string() })),
});

/** The most closing issues one read takes; with more, the list is shorter than the count. */
const CLOSED_ISSUES = 100;

const CLOSED_ISSUES_QUERY = `
query KlyroClosedIssues($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: ${CLOSED_ISSUES}) { totalCount nodes { number repository { nameWithOwner } } }
    }
  }
}`;

const closedIssuesSchema = z.object({
  repository: z.object({
    pullRequest: z.object({
      closingIssuesReferences: z.object({
        totalCount: z.number().int().nonnegative(),
        nodes: z.array(z.object({ number: z.number().int().positive(), repository: z.object({ nameWithOwner: z.string() }) }).nullable()),
      }),
    }),
  }),
});

/** The issues a pull request closes on merge. One GitHub left out is missing from the list but in the count; undefined when the answer lacks the list or the count. */
async function readClosedIssues(client: GitHubClient, pull: ChangeRef): Promise<ClosedTickets | undefined> {
  const parsed = closedIssuesSchema.safeParse(await client.graphql<unknown>(CLOSED_ISSUES_QUERY, { ...githubParts(pull) }));
  if (!parsed.success) return undefined;
  const { totalCount, nodes } = parsed.data.repository.pullRequest.closingIssuesReferences;
  return {
    count: totalCount,
    tickets: nodes.flatMap((node) => (node === null ? [] : [ticketFromParts(refFromNameWithOwner(node.repository.nameWithOwner, node.number))])),
  };
}

/** Who opened a pull request, from which branch into which, read fresh with one request, and with `closes` a second one for the issues it closes; undefined when GitHub has none with this number. */
export async function readPullOrigin(client: GitHubClient, pull: ChangeRef, options: { closes?: boolean } = {}): Promise<ChangeOrigin | undefined> {
  let data: unknown;
  try {
    ({ data } = await client.rest.pulls.get(pullParams(pull)));
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
  const parsed = originSchema.safeParse(data);
  if (!parsed.success) throw unexpectedShape("pull request", formatChangeRef(pull));
  const { title, state, merged, draft, user, head, base, labels } = parsed.data;
  const closes = options.closes === true ? await readClosedIssues(client, pull) : undefined;
  return {
    title,
    state: merged ? "merged" : state,
    author: user.login,
    head: head.repo === null ? "gone" : head.repo.id === base.repo.id ? "own" : "fork",
    headRef: head.ref,
    headSha: head.sha,
    baseRef: base.ref,
    defaultBranch: base.repo.default_branch,
    draft,
    triageMark: hasLabel(labelNames(labels), TRIAGE_SPEC),
    askBeforeMerge: hasLabel(labelNames(labels), ASK_BEFORE_MERGE_SPEC),
    ...(closes !== undefined ? { closes } : {}),
  };
}

/** Sets the triage's label on a pull request, created in the repo when it is missing. */
export async function markTriagePull(client: GitHubClient, pull: ChangeRef): Promise<void> {
  const { owner, repo, number } = githubParts(pull);
  const label = await labelOf(client, { owner, repo }, TRIAGE_SPEC);
  const { data } = await client.rest.issues.addLabels({ owner, repo, issue_number: number, labels: [label] });
  if (!hasLabel(labelNames(data), TRIAGE_SPEC)) throw new Error("GitHub's answer does not show the label");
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

/** The answer to a mutation that is sent once, as far as GitHub gave one. */
interface MutationAnswer {
  readonly data?: Readonly<Record<string, unknown>> | null | undefined;
  readonly errors?: unknown;
}

/** A mutation that takes one node id, and how its answer is read. */
interface OnceMutation {
  readonly query: string;
  readonly id: string;
  /** The field of the answer that holds the mutation's result. */
  readonly field: string;
  /** Whether that result says that the change was made. */
  readonly done: (result: unknown) => boolean;
  /** What GitHub did not do when it refused, such as "mark o/r#7 ready". */
  readonly action: string;
  /** What to say when the answer holds neither an error nor the wanted state. */
  readonly unsaid: string;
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
 * Sends a mutation without the client's retries. Only its own answer says
 * whether it worked: done when the result says so, GitHub's reason when it
 * refused, else a ChangeWriteUnconfirmedError.
 */
async function mutateOnce(client: GitHubClient, { query, id, field, done, action, unsaid }: OnceMutation): Promise<void> {
  let answer: MutationAnswer | undefined;
  let failure: unknown;
  try {
    answer = { data: await client.graphql<MutationAnswer["data"]>(query, { id, request: { retries: 0 } }) };
  } catch (error) {
    if (error instanceof NotSentError) throw error;
    failure = error;
    const { status, message } = error as { status?: number; message?: string };
    if (status !== undefined) throw UNFINISHED.test(message ?? "") ? new ChangeWriteUnconfirmedError(message ?? "", { cause: error }) : writeFailure(error);
    answer = answerInError(error) as MutationAnswer | undefined;
  }
  const errors = (Array.isArray(answer?.errors) ? answer.errors : []).map((e: unknown) => String((e as { message?: unknown } | null)?.message ?? "no reason given"));
  const reason = errors.join("; ");
  const options = failure === undefined ? undefined : { cause: failure };
  if (UNFINISHED.test(reason)) throw new ChangeWriteUnconfirmedError(reason, options);
  const result = answer?.data?.[field];
  if (done(result)) return;
  if (errors.length > 0 && (result === undefined || result === null)) throw new Error(`GitHub did not ${action}: ${reason}`, options);
  throw new ChangeWriteUnconfirmedError(reason === "" ? unsaid : reason, options);
}

/**
 * Marks a draft pull request ready for review. Only this mutation does it, and
 * it takes the pull request's node id, read first.
 */
export async function markPullReady(client: GitHubClient, pull: ChangeRef): Promise<void> {
  const { data: read } = await client.rest.pulls.get(pullParams(pull));
  // An answer that was cut short is text, whatever the client's types say.
  const id = (read as { node_id?: unknown } | null)?.node_id;
  if (typeof id !== "string" || id === "") throw new Error(`GitHub gave no id for ${formatChangeRef(pull)}, so it was not marked ready; run the same command again`);
  await mutateOnce(client, {
    query: MARK_READY_MUTATION,
    id,
    field: "markPullRequestReadyForReview",
    done: (result) => (result as { pullRequest?: { isDraft?: unknown } | null } | null | undefined)?.pullRequest?.isDraft === false,
    action: `mark ${formatChangeRef(pull)} ready`,
    unsaid: "the answer does not say that the pull request is ready",
  });
}

/** Posts a top-level comment on a pull request (GitHub keeps them as issue comments). */
export async function postPullComment(client: GitHubClient, pull: ChangeRef, body: string): Promise<void> {
  const { owner, repo, number } = githubParts(pull);
  await client.rest.issues.createComment({ owner, repo, issue_number: number, body });
}

/** Posts the same comment without the client's retries. Any 2xx is done; gives the comment's link when the answer holds one. */
export async function postPullCommentOnce(client: GitHubClient, pull: ChangeRef, body: string): Promise<string | undefined> {
  const { owner, repo, number } = githubParts(pull);
  let answer: unknown;
  try {
    ({ data: answer } = await client.rest.issues.createComment({ owner, repo, issue_number: number, body, request: { retries: 0 } }));
  } catch (error) {
    throw writeFailure(error);
  }
  return linkIn(answer);
}

/** The https link in the answer to a comment that was posted, if it holds one. An answer that was cut short is text, whatever the client's types say. */
function linkIn(answer: unknown): string | undefined {
  const url = (answer as { html_url?: unknown } | null | undefined)?.html_url;
  return typeof url === "string" && url.startsWith("https://") ? url : undefined;
}

const REVIEW_THREADS_QUERY = `
query KlyroReviewThreads($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      reviewThreads(first: ${PER_PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line
          comments(first: ${THREAD_COMMENTS}) {
            pageInfo { hasNextPage }
            nodes { fullDatabaseId author { __typename login } createdAt url body }
          }
        }
      }
    }
  }
}`;

const reviewThreadSchema = z.object({
  id: z.string().regex(SAFE_ID),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  path: z.string(),
  line: z.number().nullable(),
  comments: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }), nodes: z.array(threadCommentSchema) }),
});

const PULL_STATE = { OPEN: "open", CLOSED: "closed", MERGED: "merged" } as const;

function toThread(node: z.infer<typeof reviewThreadSchema>): ChangeThread {
  return {
    id: node.id,
    resolved: node.isResolved,
    outdated: node.isOutdated,
    path: node.path,
    ...(node.line !== null ? { line: node.line } : {}),
    comments: node.comments.nodes.map(toComment),
    moreComments: node.comments.pageInfo.hasNextPage,
  };
}

/** A list of a pull request that is read page by page. */
interface PagedList<Node extends z.ZodType> {
  /** Asks for the pull request's state and one page of the list, after the cursor `$after`. */
  readonly query: string;
  /** The field of the pull request that holds the list. */
  readonly field: "reviewThreads" | "comments" | "reviews";
  readonly node: Node;
  /** What an error calls the list. */
  readonly what: string;
}

const pullAnswerSchema = z.object({
  repository: z.object({ pullRequest: z.looseObject({ state: z.enum(["OPEN", "CLOSED", "MERGED"]) }).nullable() }).nullable(),
});

/** A pull request's state, as the last page gives it, and every node of one of its lists, by the rules of `readEveryPage`. */
async function readAllPages<Node extends z.ZodType>(client: GitHubClient, pr: ChangeRef, { query, field, node, what }: PagedList<Node>): Promise<{ state: LinkedPull["state"]; nodes: z.infer<Node>[] }> {
  const unexpected = () => unexpectedShape(what, formatChangeRef(pr));
  const read = async (after: string | null) => {
    const answer = pullAnswerSchema.safeParse(await client.graphql<unknown>(query, { ...githubParts(pr), after }));
    if (!answer.success) throw unexpected();
    const pull = answer.data.repository?.pullRequest;
    if (pull === null || pull === undefined) throw new Error(`GitHub has no pull request ${formatChangeRef(pr)}`);
    return pull;
  };
  const { holder, nodes } = await readEveryPage({ read, field, node, unexpected });
  return { state: PULL_STATE[holder.state], nodes };
}

/** A pull request's state and all its review threads. */
export async function readReviewThreads(client: GitHubClient, pr: ChangeRef): Promise<ChangeThreadsRead> {
  const { state, nodes } = await readAllPages(client, pr, { query: REVIEW_THREADS_QUERY, field: "reviewThreads", node: reviewThreadSchema, what: "review threads" });
  return { state, threads: nodes.map(toThread) };
}

const CHANGE_COMMENTS_QUERY = `
query KlyroChangeComments($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      comments(first: ${PER_PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { ${CONVERSATION_COMMENT_FIELDS} lastEditedAt editor { __typename login } }
      }
    }
  }
}`;

const CHANGE_REVIEW_TEXTS_QUERY = `
query KlyroChangeReviewTexts($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      reviews(first: ${PER_PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { fullDatabaseId author { __typename login } state submittedAt url body isMinimized }
      }
    }
  }
}`;

const changeCommentSchema = conversationCommentSchema.extend({ lastEditedAt: z.string().nullable(), editor: threadCommentSchema.shape.author });

/** Who edited a conversation comment last, and when; nothing for what GitHub does not say. */
function lastEdit({ lastEditedAt, editor }: { readonly lastEditedAt?: string | null; readonly editor?: GqlAuthor }): Pick<FindingComment, "editedAt" | "editedBy" | "editedByBot"> {
  return {
    ...(typeof lastEditedAt === "string" ? { editedAt: lastEditedAt } : {}),
    ...(editor !== null && editor !== undefined ? { editedBy: editor.login, editedByBot: editor.__typename === "Bot" } : {}),
  };
}

/** Only a review that is not submitted yet has no `submittedAt`. */
const reviewTextSchema = conversationCommentSchema
  .omit({ createdAt: true })
  .extend({ state: z.enum(["PENDING", "COMMENTED", "APPROVED", "CHANGES_REQUESTED", "DISMISSED"]), submittedAt: z.string().nullable() })
  .refine((review) => review.submittedAt !== null || review.state === "PENDING");

/** The review with its text; none for one that is not submitted yet, or whose text is empty or only white space. */
function toReviewText({ state, submittedAt, ...node }: z.infer<typeof reviewTextSchema>): ReviewText[] {
  if (state === "PENDING" || submittedAt === null || node.body.trim() === "") return [];
  return [{ ...toConversationComment({ ...node, createdAt: submittedAt }), state: state.toLowerCase() }];
}

/** A pull request's conversation comments, then its reviews' texts, and its state as the last answer gives it. */
export async function readChangeComments(client: GitHubClient, pr: ChangeRef): Promise<ChangeCommentsRead> {
  const comments = await readAllPages(client, pr, { query: CHANGE_COMMENTS_QUERY, field: "comments", node: changeCommentSchema, what: "comments" });
  const reviews = await readAllPages(client, pr, { query: CHANGE_REVIEW_TEXTS_QUERY, field: "reviews", node: reviewTextSchema, what: "reviews" });
  return { state: reviews.state, comments: comments.nodes.map((node) => ({ ...toConversationComment(node), ...lastEdit(node) })), reviews: reviews.nodes.flatMap(toReviewText) };
}

/** Replies to a review thread's first comment without the client's retries. Any 2xx is done; gives the reply's link when the answer holds one. */
export async function replyToThreadOnce(client: GitHubClient, pull: ChangeRef, commentId: string, body: string): Promise<string | undefined> {
  let answer: unknown;
  try {
    ({ data: answer } = await client.rest.pulls.createReplyForReviewComment({
      ...pullParams(pull),
      // It only fills the path. As text it stays exact, where a number past 2^53 would not.
      comment_id: commentId as unknown as number,
      body,
      request: { retries: 0 },
    }));
  } catch (error) {
    throw writeFailure(error);
  }
  return linkIn(answer);
}

const RESOLVE_THREAD_MUTATION = `
mutation KlyroResolveThread($id: ID!) {
  resolveReviewThread(input: { threadId: $id }) { thread { isResolved } }
}`;

/** Resolves a review thread by its node id. */
export async function resolveThreadOnce(client: GitHubClient, pull: ChangeRef, threadId: string): Promise<void> {
  await mutateOnce(client, {
    query: RESOLVE_THREAD_MUTATION,
    id: threadId,
    field: "resolveReviewThread",
    done: (result) => (result as { thread?: { isResolved?: unknown } | null } | null | undefined)?.thread?.isResolved === true,
    action: `resolve the thread of ${formatChangeRef(pull)}`,
    unsaid: "the answer does not say that the thread is resolved",
  });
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
      changesOrDismissed: reviews(last: 50, states: [CHANGES_REQUESTED, DISMISSED]) { nodes { author { __typename login } commit { oid } submittedAt } }
      reviewThreads(first: ${FINDING_THREADS}) { nodes { id path line comments(first: ${FINDING_COMMENTS}) { totalCount nodes { author { __typename login } body createdAt } } } }
      comments(last: ${FINDING_PR_COMMENTS}) { nodes { author { __typename login } editor { __typename login } body createdAt lastEditedAt } pageInfo { hasPreviousPage } }
      viewerCanMergeAsAdmin
    }
  }
}`;

type GqlAuthor = { __typename?: string; login: string } | null;

type GqlFindingReviews = { nodes: Array<{ author: GqlAuthor; commit: { oid: string } | null; submittedAt: string | null } | null> | null } | null;

interface GqlFindingThreads {
  repository: {
    pullRequest: {
      author: { login: string } | null;
      headRefOid: string;
      commits: { nodes: Array<{ commit: { oid: string; committedDate: string | null } | null } | null> | null } | null;
      reviews: GqlFindingReviews;
      changesOrDismissed?: GqlFindingReviews;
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
        pageInfo?: { hasPreviousPage?: boolean } | null;
      } | null;
      viewerCanMergeAsAdmin?: boolean | null;
    } | null;
  } | null;
}

/**
 * A PR's review threads with their comments, its head and that commit's
 * date (only when the last commit read is the head), its
 * CHANGES_REQUESTED reviews, those with the DISMISSED ones, and its newest conversation comments (with
 * their editor, so a Bot comment a person edited can be told apart, and
 * whether there are older ones), and whether the owner may merge it past the
 * branch rules, in one GraphQL read. The comment text is data
 * for the held-finding check only. A thread with an unsafe id, or more
 * comments than one read takes (a later one could change its outcome), is
 * dropped.
 */
export async function fetchFindingThreads(client: GitHubClient, pr: ChangeRef): Promise<FindingThreadsRead> {
  const data = await client.graphql<GqlFindingThreads>(FINDING_THREADS_QUERY, { ...githubParts(pr) });
  const pull = data.repository?.pullRequest;
  if (pull === null || pull === undefined) throw new Error(`GitHub has no pull request ${formatChangeRef(pr)}`);
  const who = (author: GqlAuthor) => ({ author: author?.login ?? "", bot: author !== null && author.__typename === "Bot" });
  const reviews = (read: GqlFindingReviews | undefined): FindingReview[] =>
    (read?.nodes ?? []).filter((r) => r !== null).map((r) => ({ ...who(r.author), commit: r.commit?.oid ?? "", at: r.submittedAt ?? "" }));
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
  const moreComments = pull.comments?.pageInfo?.hasPreviousPage;
  return {
    author: pull.author?.login ?? "",
    headSha: pull.headRefOid,
    ...(last?.oid === pull.headRefOid && typeof last.committedDate === "string" ? { headCommittedAt: last.committedDate } : {}),
    changesReviews: reviews(pull.reviews),
    ...(pull.changesOrDismissed?.nodes ? { changesOrDismissed: reviews(pull.changesOrDismissed) } : {}),
    threads,
    comments: (pull.comments?.nodes ?? [])
      .filter((c) => c !== null)
      .map((c) => ({
        ...who(c.author),
        body: c.body ?? "",
        at: c.createdAt,
        ...lastEdit(c),
      })),
    ...(typeof moreComments === "boolean" ? { moreComments } : {}),
    ...(typeof pull.viewerCanMergeAsAdmin === "boolean" ? { viewerMayBypassRules: pull.viewerCanMergeAsAdmin } : {}),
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
      reviews(last: 50) { nodes { id state submittedAt authorCanPushToRepository author { __typename login } commit { oid } } }
      comments(last: 50) { nodes { id createdAt lastEditedAt author { __typename login } } }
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
      reviews: { nodes: Array<{ id: string; state: string; submittedAt?: string | null; authorCanPushToRepository: boolean; author: GqlAuthor; commit: { oid: string } | null } | null> | null };
      comments: { nodes: Array<{ id: string; createdAt: string; lastEditedAt: string | null; author: GqlAuthor } | null> | null };
    } | null;
  } | null;
}

/** One read of the PR: its head, decision, head checks, reviews by anyone but its author, when its author last commented, and its reviewers' comments. */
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
  // A person can hold a bot's login, so an account is its type and its login.
  const account = (a: NonNullable<GqlAuthor>) => `${a.__typename}:${a.login.toLowerCase()}`;
  const reviewers = new Set(
    (pull.reviews.nodes ?? []).flatMap((r) =>
      r !== null && r.author !== null && r.authorCanPushToRepository === true && r.author.login.toLowerCase() !== author ? [account(r.author)] : [],
    ),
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
    reviewerComments: (pull.comments.nodes ?? []).flatMap((c) => {
      const at = newestTime([c?.createdAt, c?.lastEditedAt]);
      return c !== null && c.author !== null && at !== undefined && reviewers.has(account(c.author)) ? [{ id: c.id, author: c.author.login, at }] : [];
    }),
  };
}

const VERDICTS_FIELDS = "{ pageInfo { hasNextPage } nodes { id state author { __typename login } commit { oid } } }";

const VERDICTS_QUERY = `
query KlyroChangeVerdicts($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state headRefOid reviewDecision
      author { login }
      writers: latestOpinionatedReviews(first: ${REVIEWS_PAGE}, writersOnly: true) ${VERDICTS_FIELDS}
      everybody: latestOpinionatedReviews(first: ${REVIEWS_PAGE}) ${VERDICTS_FIELDS}
    }
  }
}`;

const verdictsPageSchema = z.object({
  pageInfo: z.object({ hasNextPage: z.boolean() }),
  nodes: z.array(
    z.object({
      id: z.string().min(1),
      state: z.string(),
      author: z.object({ __typename: z.string(), login: z.string() }).nullable(),
      commit: z.object({ oid: z.string() }).nullable(),
    }),
  ),
});

const verdictsSchema = z.object({
  repository: z
    .object({
      pullRequest: z
        .object({
          state: z.enum(["OPEN", "CLOSED", "MERGED"]),
          headRefOid: z.string().min(1),
          reviewDecision: z.string().nullable(),
          author: z.object({ login: z.string() }).nullable(),
          writers: verdictsPageSchema,
          everybody: verdictsPageSchema,
        })
        .nullable(),
    })
    .nullable(),
});

/**
 * Each reviewer's newest verdict on a pull request, and whether they approve
 * its head as the clerk judges it, in one read. An answer that lacks a part
 * fails the read: a part must not look like the whole.
 */
export async function readChangeVerdicts(client: GitHubClient, pr: ChangeRef): Promise<ChangeVerdicts> {
  const data = await client.graphql<unknown>(VERDICTS_QUERY, { ...githubParts(pr) }).catch((error: unknown) => {
    if (pullIsMissing(error)) return { repository: { pullRequest: null } };
    throw error;
  });
  const parsed = verdictsSchema.safeParse(data);
  if (!parsed.success) throw new Error(`GitHub answered the reviews read of ${formatChangeRef(pr)} in an unexpected shape; run the same command again`);
  const pull = parsed.data.repository?.pullRequest;
  if (pull === null || pull === undefined) throw new Error(`GitHub has no pull request ${formatChangeRef(pr)}`);
  const { writers, everybody, headRefOid: headSha } = pull;
  const author = pull.author?.login ?? "";
  const decision = readDecision(pull.reviewDecision);
  const writersCut = writers.pageInfo.hasNextPage;
  const writerIds = new Set(writers.nodes.map((r) => r.id));
  const all = [...new Map([...writers.nodes, ...everybody.nodes].map((r) => [r.id, r])).values()];
  const standing = (r: (typeof all)[number]): ReviewerVerdict["standing"] => {
    const never = neverCounts(r, author);
    if (never !== undefined) return never;
    if (writerIds.has(r.id)) return "counts";
    return writersCut ? "access-not-known" : "no-write-access";
  };
  return {
    state: PULL_STATE[pull.state],
    headSha,
    decision,
    ...(writersCut ? {} : { approved: reviewsAllowMerge(approvesHead(countedVerdicts(writers.nodes, author), headSha), decision) }),
    truncated: writersCut || everybody.pageInfo.hasNextPage,
    reviews: all.map((r) => ({
      author: r.author?.login ?? "",
      bot: r.author?.__typename === "Bot",
      verdict: r.state.toLowerCase(),
      commit: r.commit?.oid ?? "",
      standing: standing(r),
    })),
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
