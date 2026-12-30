import type { BranchProtection, ChangeChecks, ChangeCommentsRead, ChangeEdit, ChangeOrigin, ChangeRead, ChangeThreadsRead, ChangeVerdicts, CiArtifact, CiJob, CiJobRead, CiRun, CiRunSource, CodeHost, DefaultBranchCiRun, DownloadLimits, DraftChange, FilesChange, FindingThreadsRead, HeadRun, LinkedPull, ListedChange, OpenChange, OpenChangesRead, PushRun, ReviewSnapshot, StatusWrite } from "../codehost/codehost.js";
import { readByProvider } from "../batch.js";
import type { Runner } from "../exec.js";
import { retryingOnce } from "../once.js";
import type { Env } from "../paths.js";
import type { PullFile } from "../pipeline/dependencies.js";
import type { ChangeRef, TicketRef } from "../refs.js";
import { downloadArtifact, downloadJobLog, latestCiRun, latestDefaultBranchRun, pushRuns, readJob, rerunFailedJobs, runArtifacts, runJobs, runJobsInRepo, runsOnHead, runSource } from "./actions.js";
import { createGitHubClient, fetchTokenAccess, fetchViewer, type GitHubClient, type GitHubClientOptions, type TokenAccess, type ViewerInfo, type ViewerOptions } from "./client.js";
import { readBranchProtection } from "./protection.js";
import { parseRepo } from "./refs.js";
import {
  editPull,
  fetchFindingThreads,
  fetchAssociatedChanges,
  fetchAssociatedPulls,
  fetchLinkedChanges,
  fetchLinkedPulls,
  fetchPullFiles,
  fetchPullInFull,
  listOpenPulls,
  listOpenPullsFrom,
  markPullReady,
  markTriagePull,
  openDraftPull,
  openFilesPull,
  postPullComment,
  postPullCommentOnce,
  readChangeChecks,
  readChangeComments,
  readChangeVerdicts,
  readPull,
  readPullOrigin,
  readReviewSnapshot,
  readReviewThreads,
  replyToThreadOnce,
  resolveThreadOnce,
  setCommitStatus,
  setPullBody,
  squashMerge,
  type TicketLinks,
  writeFailure,
} from "./pulls.js";
import { resolveToken, type TokenSource } from "./token.js";

export type { GitHubClient, TokenAccess, ViewerInfo } from "./client.js";
export type { PullLink, TicketLinks } from "./pulls.js";
export { type GhSignIn, ghSignIn, type TokenSource, tokenVariable } from "./token.js";

/** How the client reaches GitHub, and the check of what it sends; tests pass a fake fetch. */
export type GitHubConnection = Pick<GitHubClientOptions, "fetch" | "throttle" | "maxRetryAfterSeconds" | "onWarn" | "budget" | "outgoing">;

/** The owner's sign-in: a client that carries the token, and where the token came from. Never the token itself. */
export interface GitHubCredentials {
  readonly client: GitHubClient;
  readonly source: TokenSource;
}

/**
 * Obtain credentials (SPEC.md "Providers"): finds the owner's token and builds
 * a client with it. The resolved token wins over any `token` a connection
 * carries. Throws a NotSignedInError or a SignInTimeoutError.
 */
export async function obtainCredentials(env: Env, run: Runner, connection: GitHubConnection): Promise<GitHubCredentials> {
  const token = await resolveToken(env, run);
  return { client: createGitHubClient({ ...connection, token: token.token }), source: token.source };
}

/**
 * GitHub as a code host: each method is one call into src/github/pulls.ts,
 * the only module that reads or writes pull requests. Nothing else in src
 * imports pulls.ts.
 */
export class GitHubCodeHost implements CodeHost {
  readonly provider = "github" as const;

  /** `plainFetch` reads the addresses GitHub redirects a download to, without the token; the global fetch when unset. */
  constructor(
    private readonly client: GitHubClient,
    private readonly links?: TicketLinks,
    private readonly plainFetch?: typeof fetch,
  ) {}

  /** The owner's login for tickets GitHub does not hold, read once: only the owner's changes are followed there. */
  private readonly login = retryingOnce(() => this.owner());

  async owner(): Promise<string> {
    return (await fetchViewer(this.client)).login;
  }

  changesClosing(ticket: TicketRef, options?: { checksApp?: number | null }): Promise<LinkedPull[]> {
    if (ticket.provider !== this.provider) return this.ofLinks((owner, links) => fetchAssociatedPulls(this.client, ticket, owner, links, options));
    return fetchLinkedPulls(this.client, ticket, options);
  }

  changesClosingEach(tickets: readonly TicketRef[]): Promise<Array<PromiseSettledResult<ListedChange[]>>> {
    if (tickets.some((ticket) => ticket.provider !== this.provider)) {
      return readByProvider(tickets, (refs, first) =>
        first.provider !== this.provider
          ? Promise.allSettled(refs.map((ref) => this.ofLinks((owner, links) => fetchAssociatedChanges(this.client, ref, owner, links))))
          : fetchLinkedChanges(this.client, refs),
      );
    }
    return fetchLinkedChanges(this.client, tickets);
  }

  private async ofLinks<T>(read: (owner: string, links: TicketLinks) => Promise<T>): Promise<T> {
    if (this.links === undefined) throw new Error("This GitHub code host was made for GitHub tickets only");
    return read(await this.login(), this.links);
  }

  openChangesFrom(at: TicketRef, branch: string): Promise<OpenChange[]> {
    return listOpenPullsFrom(this.client, at, branch);
  }

  async openChanges(repo: string): Promise<OpenChangesRead> {
    return listOpenPulls(this.client, parseRepo(repo));
  }

  openDraftChange(at: TicketRef, draft: DraftChange): Promise<ChangeRef> {
    return openDraftPull(this.client, at, draft);
  }

  async openFilesChange(repo: string, change: FilesChange, signal: AbortSignal): Promise<ChangeRef> {
    return openFilesPull(this.client, parseRepo(repo), change, signal);
  }

  readChange(change: ChangeRef): Promise<ChangeRead> {
    return readPull(this.client, change);
  }

  changeOrigin(change: ChangeRef, options?: { closes?: boolean }): Promise<ChangeOrigin | undefined> {
    return readPullOrigin(this.client, change, options);
  }

  changeInFull(change: ChangeRef, options?: { checksApp?: number | null }): Promise<LinkedPull> {
    return fetchPullInFull(this.client, change, options);
  }

  markTriageChange(change: ChangeRef): Promise<void> {
    return markTriagePull(this.client, change);
  }

  changeFiles(change: ChangeRef): Promise<PullFile[]> {
    return fetchPullFiles(this.client, change);
  }

  readReview(change: ChangeRef): Promise<ReviewSnapshot> {
    return readReviewSnapshot(this.client, change);
  }

  changeChecks(change: ChangeRef): Promise<ChangeChecks> {
    return readChangeChecks(this.client, change);
  }

  changeVerdicts(change: ChangeRef): Promise<ChangeVerdicts> {
    return readChangeVerdicts(this.client, change);
  }

  writeChangeBody(change: ChangeRef, body: string): Promise<void> {
    return setPullBody(this.client, change, body);
  }

  editChange(change: ChangeRef, edit: ChangeEdit): Promise<void> {
    return editPull(this.client, change, edit);
  }

  markChangeReady(change: ChangeRef): Promise<void> {
    return markPullReady(this.client, change);
  }

  findingThreads(change: ChangeRef): Promise<FindingThreadsRead> {
    return fetchFindingThreads(this.client, change);
  }

  reviewThreads(change: ChangeRef): Promise<ChangeThreadsRead> {
    return readReviewThreads(this.client, change);
  }

  changeComments(change: ChangeRef): Promise<ChangeCommentsRead> {
    return readChangeComments(this.client, change);
  }

  replyToThreadOnce(change: ChangeRef, commentId: string, body: string): Promise<string | undefined> {
    return replyToThreadOnce(this.client, change, commentId, body);
  }

  resolveThreadOnce(change: ChangeRef, threadId: string): Promise<void> {
    return resolveThreadOnce(this.client, change, threadId);
  }

  commentOnChange(change: ChangeRef, body: string): Promise<void> {
    return postPullComment(this.client, change, body);
  }

  commentOnChangeOnce(change: ChangeRef, body: string): Promise<string | undefined> {
    return postPullCommentOnce(this.client, change, body);
  }

  setStatus(change: ChangeRef, sha: string, status: StatusWrite): Promise<void> {
    return setCommitStatus(this.client, change, sha, status);
  }

  merge(change: ChangeRef, headSha: string): Promise<void> {
    return squashMerge(this.client, change, headSha);
  }

  branchProtection(owner: string, repo: string): Promise<BranchProtection> {
    return readBranchProtection(this.client, owner, repo);
  }

  /** The newest `ci.yml` run on headSha and its jobs: one runs read, then one jobs read when there is a run. */
  async ciJobs(change: ChangeRef, headSha: string): Promise<CiRun | undefined> {
    const run = await latestCiRun(this.client, change, headSha);
    if (run === undefined) return undefined;
    const jobs = await runJobs(this.client, change, run.id);
    return { id: run.id, status: run.status, attempt: run.attempt, url: run.url, jobs };
  }

  /** The newest `ci.yml` run a push to the default branch started: one repo read, one runs read, then one jobs read when there is a run. */
  async defaultBranchCi(at: TicketRef): Promise<DefaultBranchCiRun | undefined> {
    const run = await latestDefaultBranchRun(this.client, at);
    if (run === undefined) return undefined;
    const jobs = await runJobs(this.client, at, run.id);
    return { id: run.id, status: run.status, attempt: run.attempt, url: run.url, branch: run.branch, headSha: run.headSha, jobs };
  }

  async pushRuns(repo: string, branch: string, signal: AbortSignal): Promise<readonly PushRun[]> {
    return pushRuns(this.client, repo, branch, signal);
  }

  async runJobs(repo: string, runId: number, signal: AbortSignal): Promise<readonly CiJob[]> {
    return runJobsInRepo(this.client, repo, runId, signal);
  }

  rerunFailedJobs(at: ChangeRef | TicketRef, runId: number): Promise<void> {
    return rerunFailedJobs(this.client, at, runId);
  }

  headRuns(change: ChangeRef, headSha: string): Promise<HeadRun[]> {
    return runsOnHead(this.client, change, headSha);
  }

  async rerunFailedJobsOnce(at: ChangeRef | TicketRef, runId: number): Promise<void> {
    try {
      await rerunFailedJobs(this.client, at, runId, { once: true });
    } catch (error) {
      throw writeFailure(error);
    }
  }

  ciRunSource(at: TicketRef, runId: number): Promise<CiRunSource | undefined> {
    return runSource(this.client, at, runId);
  }

  ciArtifacts(at: TicketRef, runId: number, name: string): Promise<CiArtifact[]> {
    return runArtifacts(this.client, at, runId, name);
  }

  downloadCiArtifact(at: TicketRef, artifactId: number, limits: DownloadLimits): Promise<readonly Uint8Array[]> {
    return downloadArtifact(this.client, this.plainFetch ?? globalThis.fetch, at, artifactId, limits);
  }

  ciJob(change: ChangeRef, jobId: number): Promise<CiJobRead | undefined> {
    return readJob(this.client, change, jobId);
  }

  ciJobLog(change: ChangeRef, jobId: number, limits: DownloadLimits): Promise<readonly Uint8Array[]> {
    return downloadJobLog(this.client, this.plainFetch ?? globalThis.fetch, change, jobId, limits);
  }

  /** The signed-in login and GitHub's rate limit; GitHub's alone, so not on CodeHost. */
  viewer(options?: ViewerOptions): Promise<ViewerInfo> {
    return fetchViewer(this.client, options);
  }

  /** The token's scopes and push access on one repo, read once without retries; GitHub's alone, so not on CodeHost. */
  tokenAccess(owner: string, repo: string): Promise<TokenAccess> {
    return fetchTokenAccess(this.client, owner, repo);
  }
}
