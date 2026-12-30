import type { ConversationComment, ThreadComment } from "../comments.js";
import type { PullFile } from "../pipeline/dependencies.js";
import { type ChangeRef, formatChangeRef, type ProviderId, type TicketRef } from "../refs.js";
import type { DownloadLimits } from "./download.js";

/**
 * The code host: where a ticket's changes live, are reviewed, checked and
 * merged (SPEC "Providers"). GitHub is the only one today
 * (src/github/codehost.ts); the registry (./registry.ts) picks one by a ref's
 * provider.
 */

/**
 * The only host ids that reach Klyro's state keys, its event text or a
 * request that names a review thread: no space, colon or other character that
 * could change a key's or a detail's meaning.
 */
export const SAFE_ID = /^[A-Za-z0-9_=-]{1,100}$/;

/** What guards a repo's default branch: classic branch protection and rulesets together. */
export interface BranchProtection {
  readonly repo: string;
  readonly branch: string;
  /** A pull request is required before anything reaches the branch. */
  readonly requiresPullRequest: boolean;
  /** The most approvals any rule requires. */
  readonly approvals: number;
  /** How many status checks must pass. */
  readonly statusChecks: number;
  /** Set when classic protection could not be read (it needs admin access); rulesets were still read. */
  readonly classicUnreadable?: string;
  /** Who can skip the rules: classic protection that does not bind admins, or a ruleset's bypass list. */
  readonly bypass?: readonly string[];
  /**
   * Whether the branch takes only signed commits. `not-known` when the host did
   * not say, such as when a part of the rules cannot be read: never a no.
   */
  readonly signatures: "required" | "not-required" | "not-known";
}

/** No credentials could be found: `not_signed_in`, not retryable. */
export class NotSignedInError extends Error {}

/** Asking for credentials took too long: `not_signed_in`, retryable. */
export class SignInTimeoutError extends Error {}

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

/** A pull request read fresh on its own: its body, head, base branch and state. */
export interface ChangeRead {
  readonly body: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly state: LinkedPull["state"];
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
  /**
   * True only when `checks` reads success because a cancelled run another run
   * took over was set aside, while the host itself counts it as a failure.
   */
  readonly cancelledRunSetAside?: true;
  readonly mergeState: MergeState;
  readonly reviewDecision: ReviewDecision;
  /**
   * A reviewer with write access, other than the author, approved the head
   * commit, and no such reviewer's newest verdict asks for changes.
   */
  readonly approvedAtHead: boolean;
  /** How many issues this PR closes on merge; undefined on a closed or merged one, where it is not read. */
  readonly closesCount?: number;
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
  /**
   * When what makes the pull request ready last changed, by the host's own
   * clock, in epoch milliseconds: the newest of its head's checks and
   * statuses, its writers' approvals and change requests, and it leaving
   * draft, being reopened, force-pushed or given another base branch, or
   * having a review dismissed. Undefined when any of these times was not read.
   * Other changes, such as a resolved thread, have no time here. The App that
   * reports a check run may set its completion time itself.
   */
  readonly changedAt?: number;
}

/**
 * A review thread, by id only. Two reads give review thread text:
 * `findingThreads`, for held findings (src/pipeline/held-findings.ts), and
 * `reviewThreads`, for `klyro change threads`, `reply` and `resolve`.
 */
export interface ReviewThread {
  readonly id: string;
  readonly resolved: boolean;
  /** Login of the thread's first comment; "" when GitHub gives none. */
  readonly author: string;
  /** The author is a Bot, or a writer with a review on the PR. */
  readonly trusted: boolean;
}

/** One comment of a review thread, as `findingThreads` reads it: GitHub text, data only. */
export interface FindingComment {
  /** The author's login; "" when GitHub gives none. */
  readonly author: string;
  /** The author is a GitHub App (a Bot). */
  readonly bot: boolean;
  readonly body: string;
  /** When it was posted, as GitHub gives it (ISO 8601). */
  readonly at: string;
  /** When it was last edited (ISO 8601). Only PR conversation comments set it. */
  readonly editedAt?: string;
  /** The login of its last editor. Only PR conversation comments set it. */
  readonly editedBy?: string;
  /** Its last editor is a GitHub App (a Bot). Only PR conversation comments set it. */
  readonly editedByBot?: boolean;
}

/** A review thread with its comments, oldest first. */
export interface FindingThread {
  readonly id: string;
  readonly path?: string;
  readonly line?: number;
  readonly comments: readonly FindingComment[];
}

/** One review of a PR in `FindingThreadsRead`: login, Bot or not, the commit it is on, submittedAt. */
export interface FindingReview {
  readonly author: string;
  readonly bot: boolean;
  readonly commit: string;
  readonly at: string;
}

/** What one read of a PR's review threads returns, for the held-finding check (src/pipeline/held-findings.ts). */
export interface FindingThreadsRead {
  /** The PR author's login. */
  readonly author: string;
  readonly headSha: string;
  /** The head commit's committer date, set by whoever made the commit; unset when the read did not give the head's own. */
  readonly headCommittedAt?: string;
  /** CHANGES_REQUESTED reviews, newest last. */
  readonly changesReviews: readonly FindingReview[];
  /** CHANGES_REQUESTED and DISMISSED reviews (the last 50), newest last: who ever asked for changes, also where that was dismissed since. Unset when the host did not say. */
  readonly changesOrDismissed?: readonly FindingReview[];
  readonly threads: readonly FindingThread[];
  /** The PR's conversation comments (its last 100), oldest first. */
  readonly comments: readonly FindingComment[];
  /** Whether the PR has older conversation comments than `comments`; unset when the host did not say. */
  readonly moreComments?: boolean;
  /** Whether the host lets the signed-in account merge the PR past its branch rules; unset when the host did not say. */
  readonly viewerMayBypassRules?: boolean;
}

/** How many comments of one thread `reviewThreads` gives: its first ones. */
export const THREAD_COMMENTS = 100;

/** A review thread with its first THREAD_COMMENTS comments, oldest first. */
export interface ChangeThread {
  /** Passes `SAFE_ID`. */
  readonly id: string;
  readonly resolved: boolean;
  readonly outdated: boolean;
  readonly path: string;
  /** Unset on a thread about a whole file, or one whose line is gone. */
  readonly line?: number;
  readonly comments: readonly ThreadComment[];
  /** The host holds more comments than `comments` does. */
  readonly moreComments: boolean;
}

/** A change's state and every review thread it has. */
export interface ChangeThreadsRead {
  readonly state: LinkedPull["state"];
  readonly threads: readonly ChangeThread[];
}

/** A comment of a change's conversation, with who edited it last, as `changeComments` reads it. */
export interface ChangeComment extends ConversationComment, Pick<FindingComment, "editedAt" | "editedBy" | "editedByBot"> {}

/** A submitted review with its text, as `changeComments` reads it; `at` is when it was submitted. */
export interface ReviewText extends ConversationComment {
  /** The host's word for it, lowercased, such as `commented` or `changes_requested`. */
  readonly state: string;
}

/** A change's state, and what its conversation says outside the review threads. */
export interface ChangeCommentsRead {
  readonly state: LinkedPull["state"];
  /** Every comment, oldest first. */
  readonly comments: readonly ChangeComment[];
  /** Every submitted review whose text is more than white space, oldest first. */
  readonly reviews: readonly ReviewText[];
}

export type HeadChecks = "success" | "failure" | "pending" | "none";

/** A review on the PR, by anyone but its author. */
export interface SeenReview {
  /** GitHub's node id: a new review has an id not seen before. */
  readonly id: string;
  /** GitHub's state, such as `COMMENTED`, `CHANGES_REQUESTED` or `APPROVED`. */
  readonly state: string;
  /** The reviewer's login. */
  readonly author: string;
  /** The commit the review is on. */
  readonly commit: string;
  /** When the review was submitted; left out when the host gives no valid time. */
  readonly submittedAt?: string;
}

/** A comment in the PR's conversation by one of its reviewers. Its text is not read. */
export interface ReviewerComment {
  readonly id: string;
  /** The reviewer's login. */
  readonly author: string;
  /** When it was posted or last edited, whichever is later. */
  readonly at: string;
}

/** What one read of the PR returns. */
export interface ReviewSnapshot {
  readonly state: "open" | "closed" | "merged";
  readonly headSha: string;
  /** GitHub's review decision, lowercased; `none` when it has none. */
  readonly decision: string;
  /** The head commit's combined checks. */
  readonly checks: HeadChecks;
  /** Reviews on the PR by anyone but its author, oldest first. */
  readonly reviews: readonly SeenReview[];
  /** When the PR's author last commented on it; left out when no comment read is the author's. */
  readonly authorCommentedAt?: string;
  /**
   * The comments of the PR's reviewers, oldest first: accounts with write
   * access, other than its author, that submitted a review on it. Anyone can
   * comment on a public PR, and anyone can review it, so nobody else counts.
   */
  readonly reviewerComments: readonly ReviewerComment[];
}

/** One reviewer's newest verdict on a change. The login is other people's text: data only. */
export interface ReviewerVerdict {
  /** The reviewer's login; "" for a deleted account. */
  readonly author: string;
  /** The reviewer is an app (a bot). */
  readonly bot: boolean;
  /** The host's word for it, lowercased, such as `approved` or `changes_requested`. */
  readonly verdict: string;
  /** The commit it was given on; "" when the host names none. */
  readonly commit: string;
  /**
   * Whether it counts by the rule in ./verdicts.ts, or why not.
   * `access-not-known`: the host lists more reviewers with write access than
   * were read, and this one is not among those read.
   */
  readonly standing: "counts" | "no-write-access" | "change-author" | "deleted-account" | "access-not-known";
}

/** A change's state and head, and its reviewers' newest verdicts. */
export interface ChangeVerdicts {
  readonly state: LinkedPull["state"];
  readonly headSha: string;
  readonly decision: ReviewDecision;
  /**
   * The reviews let the clerk merge this head (./verdicts.ts). Unset when not
   * known: the host has more reviewers with write access than were read.
   */
  readonly approved?: boolean;
  /** The host has more reviewers, with write access or in all, than one read takes. */
  readonly truncated: boolean;
  /** Each reviewer once, those with write access first. */
  readonly reviews: readonly ReviewerVerdict[];
}

/** One check on a change's head: a check run or a commit status. url is an https link to its details, or empty. */
export interface ChangeCheck {
  readonly name: string;
  readonly state: "success" | "failure" | "pending" | "skipped";
  readonly url: string;
}

/**
 * The checks on a change's head. stale: the last commit is not the head yet,
 * so no check is listed. truncated: the host holds more checks than were read.
 */
export interface ChangeChecks {
  readonly headSha: string;
  readonly stale: boolean;
  readonly truncated: boolean;
  /** Failures first, then pending, success and skipped; by name within each. */
  readonly checks: readonly ChangeCheck[];
}

/** A commit status to set on a change's head. Its context is Klyro's own name, such as `klyro/review`. */
export interface StatusWrite {
  context: string;
  state: "success" | "failure" | "pending";
  description: string;
  targetUrl?: string;
}

/** One job of a CI run, as the code host's jobs list gives it (its latest attempt). */
export interface CiJob {
  readonly name: string;
  /** `queued`, `in_progress`, `completed` and the like. */
  readonly status: string;
  /** `success`, `failure`, `cancelled`, `skipped` and the like; null while it runs. */
  readonly conclusion: string | null;
  /** The runner it ran on; empty or null when it never got one. */
  readonly runnerName: string | null;
  /** How many steps it ran. */
  readonly steps: number;
  readonly url: string;
}

/** One step of a CI job. */
export interface CiStep {
  readonly number: number;
  readonly name: string;
  /** `success`, `failure`, `cancelled`, `skipped` and the like; null while it runs. */
  readonly conclusion: string | null;
  /** When it started and ended, in ISO 8601 and whole seconds; null when the host gives none. */
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

/** One CI job read by its id, with the commit it ran on and its steps. */
export interface CiJobRead {
  readonly id: number;
  readonly name: string;
  /** `queued`, `in_progress`, `completed` and the like. */
  readonly status: string;
  /** `success`, `failure`, `cancelled`, `skipped` and the like; null while it runs. */
  readonly conclusion: string | null;
  readonly headSha: string;
  readonly url: string;
  readonly steps: readonly CiStep[];
}

/** The newest run of the repo's CI workflow on a head, with its jobs. */
export interface CiRun {
  readonly id: number;
  /** `queued`, `in_progress`, `completed` and the like. */
  readonly status: string;
  /** 1 for the first attempt, 2 after one re-run, and so on. */
  readonly attempt: number;
  readonly url: string;
  readonly jobs: readonly CiJob[];
}

/** The newest CI run a push to the repo's default branch started. */
export interface DefaultBranchCiRun extends CiRun {
  readonly branch: string;
  readonly headSha: string;
}

/** How many runs `pushRuns` gives: the newest ones. */
export const PUSH_RUNS = 50;

/** One run of the repo's CI workflow that a push started. */
export interface PushRun {
  readonly id: number;
  readonly headSha: string;
  /** Counts up within the workflow; a re-run keeps it. */
  readonly runNumber: number;
  /** `queued`, `in_progress`, `completed` and the like. */
  readonly status: string;
  /** `success`, `failure`, `cancelled`, `skipped` and the like; null while it runs. */
  readonly conclusion: string | null;
}

/** One run of any CI workflow on a commit of the repo itself, as the host's list of runs gives it. */
export interface HeadRun {
  readonly id: number;
  /** Tells workflows apart: two of them may have the same name. */
  readonly workflowId: number;
  readonly workflow: string;
  /** What started it, such as `push` or `pull_request`. */
  readonly event: string;
  /** Counts up within a workflow; a re-run keeps it. */
  readonly runNumber: number;
  /** The branch it ran on; "" when the host gives none. */
  readonly headBranch: string;
  /** `queued`, `in_progress`, `completed` and the like. */
  readonly status: string;
  /** `success`, `failure`, `cancelled`, `skipped` and the like; null when the host gives none. */
  readonly conclusion: string | null;
  /** 1 for the first attempt, 2 after one re-run, and so on; null when the host gives none. */
  readonly attempt: number | null;
  readonly url: string;
}

/** One run of any CI workflow, and what it ran on. */
export interface CiRunSource {
  /** `queued`, `in_progress`, `completed` and the like. */
  readonly status: string;
  /** The run's head is in the repo itself, not in a fork; false when the host names no head repo. */
  readonly fromOwnRepo: boolean;
  /** The branch it ran on; "" when the host gives none. */
  readonly headBranch: string;
  readonly headSha: string;
}

/** A file a CI run uploaded, as the code host lists it. */
export interface CiArtifact {
  readonly id: number;
  readonly name: string;
  /** The size the host lists, in bytes. */
  readonly bytes: number;
  readonly expired: boolean;
}

export { ArtifactDownloadError, type DownloadLimits } from "./download.js";

/** A change that closes a ticket as a list of them gives it: everything but its checks, reviews and threads. */
export type ListedChange = Pick<LinkedPull, "ref" | "url" | "state" | "draft" | "headSha" | "headRef" | "mergedAt" | "author" | "baseRef" | "defaultBranch">;

/** Which change closes a ticket, and whose it is: all that a check of many tickets needs. */
export type LinkedChange = Pick<LinkedPull, "ref" | "state" | "draft" | "author">;

/**
 * Where a change comes from and goes to, for the check that it is the triage's
 * own. The names are other people's text: data only. None is empty: a host
 * that does not name one fails the read.
 */
export interface ChangeOrigin {
  /** As the host has it: other people's text, neither escaped nor cut. */
  readonly title: string;
  readonly state: LinkedPull["state"];
  readonly author: string;
  /** Whether its head is in the repo itself, in another one, or in one the host no longer names. */
  readonly head: "own" | "fork" | "gone";
  readonly headRef: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly defaultBranch: string;
  readonly draft: boolean;
  /** It has the triage's mark (`marksFor(…).triage`), found ignoring case. */
  readonly triageMark: boolean;
  /** It has the mark that keeps it for the owner's go-ahead (`marksFor(…).askBeforeMerge`), found ignoring case. */
  readonly askBeforeMerge: boolean;
  /** The tickets of the host itself it closes on merge. Unset when not asked for, and when the host's answer lacks them: never read that as none. */
  readonly closes?: ClosedTickets;
}

/** What a change closes on merge. `tickets` can be shorter than `count`: the host then named only some. */
export interface ClosedTickets {
  readonly tickets: readonly TicketRef[];
  /** How many there are, by the host's own count. */
  readonly count: number;
}

/** An open change from one branch, and who opened it. */
export interface OpenChange {
  readonly ref: ChangeRef;
  /** The author's login; "" when the host gives none. */
  readonly author: string;
  readonly draft: boolean;
  /** The repo's default branch; "" when the host names none. */
  readonly defaultBranch: string;
}

/** How many open changes `openChanges` gives: the newest ones. */
export const OPEN_CHANGES = 100;

/** One open change of a repo. Its title, branches and author are other people's text: data only. */
export interface RepoChange {
  readonly ref: ChangeRef;
  readonly draft: boolean;
  /** Its head is in another repo, or in one that is gone: `headRef` is then no branch of the repo itself. */
  readonly fork: boolean;
  /** The author's login; "" when the host gives none. */
  readonly author: string;
  readonly title: string;
  /** "" when the host gives none. */
  readonly headRef: string;
  readonly baseRef: string;
  /** When it was opened (ISO 8601). */
  readonly createdAt: string;
}

/** A repo's open changes. */
export interface OpenChangesRead {
  /** The newest OPEN_CHANGES of them, newest first. */
  readonly changes: readonly RepoChange[];
  /** The host has more open changes than `changes` holds. */
  readonly truncated: boolean;
}

/** What to write to a change: only the fields given are sent. */
export interface ChangeEdit {
  readonly title?: string;
  readonly body?: string;
}

/** A draft change to open: from which branch, and its texts. */
export interface DraftChange {
  readonly branch: string;
  readonly title: string;
  readonly body: string;
}

/** A change to open from files alone: one commit on a new branch, and a change from it that is ready for review. */
export interface FilesChange {
  /** The full id of the commit the new one stands on. The base branch must be at it. */
  readonly parent: string;
  /** The branch to make. It must not exist. */
  readonly branch: string;
  /** The branch the change goes into. */
  readonly base: string;
  /** Each file as a whole, as a regular file that is not executable; every other file stays as it is in `parent`. */
  readonly files: ReadonlyArray<{ readonly path: string; readonly text: string }>;
  /** The commit's message. */
  readonly message: string;
  readonly title: string;
  readonly body: string;
}

/** Why a change was refused. State keys hold it, so a reworded message is not told again. */
export type ChangeRefusal = "other-repo" | "github-issue" | "other-ticket" | "not-alone" | "too-many-reviews";

/**
 * A change of the owner's closes the ticket, but Klyro cannot take it for the
 * ticket's alone, so nothing may follow or merge it. The message says why and
 * what to do; the clerk sends it to the track's manager, once per head and `code`.
 */
export class ChangeRefusedError extends Error {
  constructor(readonly change: ChangeRef, readonly headSha: string, readonly code: ChangeRefusal, reason: string) {
    super(`${formatChangeRef(change)} ${reason}`);
    this.name = "ChangeRefusedError";
  }
}

/** The host has no such branch, so no change was opened from it. */
export class BranchNotFoundError extends Error {
  constructor(readonly branch: string) {
    super(`the code host has no branch ${branch}`);
    this.name = "BranchNotFoundError";
  }
}

/** The base branch is not, or no longer, at the commit the new one was to stand on, so nothing was written. */
export class BaseMovedError extends Error {
  constructor(readonly branch: string) {
    super(`the branch ${branch} on the code host is at another commit`);
    this.name = "BaseMovedError";
  }
}

/** The host has a branch of that name, and it was left as it is. */
export class BranchExistsError extends Error {
  constructor(readonly branch: string) {
    super(`the code host has a branch ${branch} already`);
    this.name = "BranchExistsError";
  }
}

/** The host did not say how a write to a change ended (opening it, editing it, marking it ready, commenting on it, replying in or resolving one of its review threads, re-running its CI): it may have worked. */
export class ChangeWriteUnconfirmedError extends Error {
  constructor(detail: string, options?: ErrorOptions) {
    super(`the code host did not confirm the write: ${detail}`, options);
    this.name = "ChangeWriteUnconfirmedError";
  }
}

export interface CodeHost {
  readonly provider: ProviderId;
  /** The login Klyro writes with: the owner. Only changes it opened and statuses it set count. */
  owner(): Promise<string>;
  /**
   * Changes that close the ticket on merge, open ones first; with checksApp,
   * that App's check runs on each open one's head. Only an open change's
   * checks, reviews and threads are read; a closed or merged one's are empty.
   */
  changesClosing(ticket: TicketRef, options?: { checksApp?: number | null }): Promise<LinkedPull[]>;
  /** The changes `changesClosing` would list, for many tickets in few requests: one result per ticket, in order. Never rejects. */
  changesClosingEach(tickets: readonly TicketRef[]): Promise<Array<PromiseSettledResult<ListedChange[]>>>;
  /** The open changes from `branch` of `at`'s own repo, read fresh: never one from a fork's branch of the same name. */
  openChangesFrom(at: TicketRef, branch: string): Promise<OpenChange[]>;
  /** The repo's open changes, a fork's too, read fresh with one request. `repo` is `owner/repo`; the host checks it by its own rules for names before any request. */
  openChanges(repo: string): Promise<OpenChangesRead>;
  /**
   * Opens a draft change from a branch of `at`'s repo into its default branch,
   * with one request that is never repeated after a failure. Throws a
   * BranchNotFoundError when the host has no such branch, and a
   * ChangeWriteUnconfirmedError when it does not say whether the change was made.
   */
  openDraftChange(at: TicketRef, draft: DraftChange): Promise<ChangeRef>;
  /**
   * Opens a change that is ready for review from files alone: makes one commit,
   * then the new branch at it, then the change, as the owner. `repo` is
   * `owner/repo`, as `openChanges` takes it. Before it writes, it reads the base
   * branch and then the new one: it throws a BaseMovedError when the base is not
   * at `parent`, whether or not the new branch exists, and a BranchExistsError
   * when the new branch does, also when another one makes it first. It never
   * writes to a branch that exists. The branch and the change are each sent with
   * one request that is never repeated, and a ChangeWriteUnconfirmedError says
   * that the answer to one was lost. When the change is not opened, the branch
   * stays. `signal` ends it: no request starts after it.
   */
  openFilesChange?(repo: string, change: FilesChange, signal: AbortSignal): Promise<ChangeRef>;
  readChange(change: ChangeRef): Promise<ChangeRead>;
  /**
   * Read fresh with one request; undefined when the host has no change with this number there, such as a ticket's.
   * Fails when its answer lacks a part. With `closes`, a second request reads what the change closes; only a part
   * missing there leaves `closes` unset.
   */
  changeOrigin(change: ChangeRef, options?: { closes?: boolean }): Promise<ChangeOrigin | undefined>;
  /** One change by its number, as `changesClosing` reads an open one: its checks, reviews and merge state in full, with checksApp also that App's check runs. */
  changeInFull(change: ChangeRef, options?: { checksApp?: number | null }): Promise<LinkedPull>;
  /** Sets the triage's mark on the change, and touches no other. A mark the repo has is found ignoring case; a missing one is created. Fails when the host's answer does not show it. */
  markTriageChange(change: ChangeRef): Promise<void>;
  changeFiles(change: ChangeRef): Promise<PullFile[]>;
  readReview(change: ChangeRef): Promise<ReviewSnapshot>;
  /** Every check on the change's head, read fresh. */
  changeChecks(change: ChangeRef): Promise<ChangeChecks>;
  /** Each reviewer's newest verdict, and whether the head is approved by the rule the clerk merges by, read fresh. Fails as a whole when a part of the read is missing. */
  changeVerdicts(change: ChangeRef): Promise<ChangeVerdicts>;
  writeChangeBody(change: ChangeRef, body: string): Promise<void>;
  /**
   * Edits a change's title, body or both with one request that is never
   * repeated after a failure: a late second one could overwrite a newer body.
   * Throws a ChangeWriteUnconfirmedError when the host does not say whether it worked.
   */
  editChange(change: ChangeRef, edit: ChangeEdit): Promise<void>;
  /** Marks a draft change ready for review, sent once like `editChange`; throws a ChangeWriteUnconfirmedError when the host does not confirm it. */
  markChangeReady(change: ChangeRef): Promise<void>;
  /** The PR's review threads with their comments, its head and its changes-requested reviews, in one read. */
  findingThreads(change: ChangeRef): Promise<FindingThreadsRead>;
  /** The change's state and all its review threads, resolved ones too, read fresh. Fails as a whole when a part of the read does. */
  reviewThreads(change: ChangeRef): Promise<ChangeThreadsRead>;
  /** The change's state, all its conversation comments and the text of all its submitted reviews, hidden ones too, read fresh. Fails as a whole when a part of the read does. */
  changeComments(change: ChangeRef): Promise<ChangeCommentsRead>;
  /**
   * Replies in the review thread whose first comment is `commentId`, with one
   * request that is never repeated after a failure, and gives the reply's
   * link, or undefined when the host's answer holds none. Throws a
   * ChangeWriteUnconfirmedError when the host does not say whether it worked.
   */
  replyToThreadOnce(change: ChangeRef, commentId: string, body: string): Promise<string | undefined>;
  /** Resolves a review thread of the change, sent once like `editChange`; throws a ChangeWriteUnconfirmedError when the host does not confirm it. */
  resolveThreadOnce(change: ChangeRef, threadId: string): Promise<void>;
  /** Posts a top-level comment on the change from the owner's login. */
  commentOnChange(change: ChangeRef, body: string): Promise<void>;
  /**
   * Posts the same comment with one request that is never repeated after a
   * failure, and gives its link, or undefined when the host's answer holds
   * none. Throws a ChangeWriteUnconfirmedError when the host does not say
   * whether it worked.
   */
  commentOnChangeOnce(change: ChangeRef, body: string): Promise<string | undefined>;
  setStatus(change: ChangeRef, sha: string, status: StatusWrite): Promise<void>;
  /** Merges only while the head is still headSha. */
  merge(change: ChangeRef, headSha: string): Promise<void>;
  /**
   * Read branch protection (SPEC "Providers"): the rules that guard owner/repo's
   * default branch. owner and repo are GitHub-shaped until a second code host
   * needs a provider-neutral repo id (#161).
   */
  branchProtection(owner: string, repo: string): Promise<BranchProtection>;
  /** The newest run of the repo's CI workflow on headSha with its jobs; undefined when the repo has no such run. */
  ciJobs?(change: ChangeRef, headSha: string): Promise<CiRun | undefined>;
  /** The newest run of the CI workflow a push to the default branch of `at`'s repo started, with its jobs; undefined when there is none. */
  defaultBranchCi?(at: TicketRef): Promise<DefaultBranchCiRun | undefined>;
  /**
   * The newest PUSH_RUNS runs of the CI workflow that a push to `branch` of the repo started, newest first, read with
   * one request; none when the repo has no such workflow. `repo` is `owner/repo`, as `openChanges` takes it. `signal` ends the read.
   */
  pushRuns?(repo: string, branch: string, signal: AbortSignal): Promise<readonly PushRun[]>;
  /** The latest attempt of each job of that CI run of the repo, read with one request, which `signal` ends. */
  runJobs?(repo: string, runId: number, signal: AbortSignal): Promise<readonly CiJob[]>;
  /** Re-runs the failed and cancelled jobs of a CI run in `at`'s repo. */
  rerunFailedJobs?(at: ChangeRef | TicketRef, runId: number): Promise<void>;
  /** Every CI run, of any workflow, on exactly headSha whose head is in the change's repo itself, not in a fork. */
  headRuns?(change: ChangeRef, headSha: string): Promise<HeadRun[]>;
  /** `rerunFailedJobs` with one request that is never repeated after a failure; throws a ChangeWriteUnconfirmedError when the host does not say whether it worked. */
  rerunFailedJobsOnce?(at: ChangeRef | TicketRef, runId: number): Promise<void>;
  /** A CI run of `at`'s repo by its id; undefined when the repo has no such run. */
  ciRunSource?(at: TicketRef, runId: number): Promise<CiRunSource | undefined>;
  /** Every artifact of that run whose name is exactly `name`, expired ones included. */
  ciArtifacts?(at: TicketRef, runId: number, name: string): Promise<CiArtifact[]>;
  /**
   * An artifact's archive as the host serves it, in the pieces it came in: joining
   * them would hold it in memory twice. Reading stops, with an
   * ArtifactDownloadError, once it is over `maxBytes` or `signal` aborts.
   */
  downloadCiArtifact?(at: TicketRef, artifactId: number, limits: DownloadLimits): Promise<readonly Uint8Array[]>;
  /** One CI job of the change's own repo by its id, whatever commit it ran on; undefined when the repo has no such job. */
  ciJob?(change: ChangeRef, jobId: number): Promise<CiJobRead | undefined>;
  /** The log of that job, read as `downloadCiArtifact` reads an archive, with the same limits and the same error. */
  ciJobLog?(change: ChangeRef, jobId: number, limits: DownloadLimits): Promise<readonly Uint8Array[]>;
}
