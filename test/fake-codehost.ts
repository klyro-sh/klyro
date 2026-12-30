/**
 * An in-memory code host that passes the code host contract
 * (test/codehost-contract.ts), for tests that need a `CodeHost` without
 * GitHub. It uses no network, file, clock or timer: every time it stamps is
 * its `now` option.
 *
 * It gives what it holds and works nothing out that a seed says:
 * - `checks`, `setChecks`, `reviews`, `history` and `decision` are apart, each
 *   given as seeded. A push (`moveHead`) leaves the old head's checks behind;
 * - a change closes the tickets its seed names, whatever its body says, and
 *   one opened through the fake closes none;
 * - no hook puts conflicts, another merge state, check runs of an App or
 *   `changedAt` on it, so they read as nothing there.
 *
 * It refuses only what the interface says a host refuses, so it merges a draft
 * and gives an expired artifact's bytes.
 */
import {
  ArtifactDownloadError,
  BaseMovedError,
  BranchExistsError,
  type BranchProtection,
  BranchNotFoundError,
  type ChangeCheck,
  type ChangeChecks,
  type ChangeCommentsRead,
  type ChangeEdit,
  type ChangeOrigin,
  type ChangeRead,
  type ChangeThread,
  type ChangeThreadsRead,
  type ChangeVerdicts,
  ChangeWriteUnconfirmedError,
  type ChecksState,
  type CiArtifact,
  type CiJob,
  type CiJobRead,
  type CiRun,
  type CiRunSource,
  type CodeHost,
  type CommitStatus,
  type DefaultBranchCiRun,
  type DownloadLimits,
  type DraftChange,
  type FilesChange,
  type FindingThreadsRead,
  type HeadRun,
  type LinkedPull,
  type ListedChange,
  OPEN_CHANGES,
  type OpenChange,
  type OpenChangesRead,
  PUSH_RUNS,
  type PushRun,
  type ReviewDecision,
  type ReviewerVerdict,
  type ReviewSnapshot,
  type ReviewThread,
  type StatusWrite,
  THREAD_COMMENTS,
} from "../src/codehost/codehost.js";
import { approvesHead, countedVerdicts, neverCounts, reviewsAllowMerge, type Verdict } from "../src/codehost/verdicts.js";
import type { PullFile } from "../src/pipeline/dependencies.js";
import {
  changeIdentity,
  changeRepo,
  changeRepoKey,
  changeShortId,
  changeUrl,
  type ChangeRef,
  formatChangeRef,
  formatTicketRef,
  parseChangeRef,
  parseTicketRef,
  sameTicket,
  ticketIdentity,
  ticketRepo,
  ticketRepoKey,
  ticketShortId,
  type TicketRef,
} from "../src/refs.js";
import type {
  ArtifactSource,
  CiJobSeed,
  HeldComment,
  SeedArtifact,
  SeedChange,
  SeedChecks,
  SeedCiRun,
  SeedComment,
  SeedConversationComment,
  SeedDownload,
  SeedJob,
  SeedPastReview,
  SeedProtection,
  SeedThread,
} from "./codehost-contract.js";

/** A reviewer's newest verdict, in the shape src/codehost/verdicts.ts judges. */
interface FakeVerdict extends Verdict {
  readonly id: string;
  readonly at: string;
  readonly commit: { readonly oid: string };
  readonly writer: boolean;
  readonly bot: boolean;
}

interface FakeComment {
  /** A string of digits. */
  readonly id: string;
  readonly author: string;
  readonly bot: boolean;
  readonly body: string;
  readonly at: string;
  readonly url: string;
  readonly edited?: { readonly by: string; readonly bot: boolean; readonly at: string };
  readonly hidden: boolean;
}

interface FakePastReview extends SeedPastReview {
  readonly id: string;
  /** Its number, a string of digits. */
  readonly number: string;
}

interface FakeThread {
  readonly id: string;
  resolved: boolean;
  readonly path: string;
  readonly line: number | undefined;
  /** Oldest first, the thread's first comment included. */
  readonly comments: FakeComment[];
  /** The thread holds more comments than `comments` does. */
  readonly more: boolean;
}

interface FakeChange {
  readonly ref: ChangeRef;
  readonly closes: readonly TicketRef[];
  state: LinkedPull["state"];
  mergedAt: string | undefined;
  draft: boolean;
  readonly author: string;
  headSha: string;
  readonly headRef: string;
  /** The head is in another repo, or in one that is gone. */
  readonly fork: boolean;
  readonly headRepoGone: boolean;
  /** It has the triage's mark. */
  triageMark: boolean;
  /** It has the mark that asks the owner before a merge. */
  readonly askBeforeMerge: boolean;
  readonly createdAt: string;
  readonly baseRef: string;
  title: string;
  body: string;
  readonly files: readonly PullFile[];
  lastCommitSha: string;
  lastCommitAt: string | undefined;
  readonly viewerMayBypassRules: boolean;
  /** The head's combined checks. */
  checks: ChecksState;
  /** The head's checks one by one. */
  headChecks: SeedChecks;
  readonly verdicts: readonly FakeVerdict[];
  readonly moreReviewers: SeedChange["moreReviewers"];
  readonly decision: ReviewDecision;
  readonly history: FakePastReview[];
  readonly comments: FakeComment[];
  readonly threads: FakeThread[];
}

interface FakeRun {
  readonly id: number;
  readonly url: string;
  readonly workflow: { readonly id: number; readonly name: string };
  readonly event: string;
  readonly branch: string;
  readonly headSha: string;
  /** The head is in the repo itself; false for a fork and where the head's repo is gone. */
  readonly ownHead: boolean;
  status: string;
  conclusion: string | null;
  attempt: number;
  jobs: readonly CiJobSeed[];
}

interface FakeArtifact {
  readonly runId: number;
  readonly file: CiArtifact;
  readonly served: Served;
}

/** The host's side of a download: what a case sees of it, and a fresh start of the pieces. */
interface Served {
  readonly source: ArtifactSource;
  open(): AsyncGenerator<Uint8Array, void>;
}

interface FakeJob {
  readonly read: CiJobRead;
  readonly served: Served;
}

interface FakeRepo {
  /** `owner/repo`, as first written. */
  readonly name: string;
  defaultBranch: string;
  /** The commit each branch is at. */
  readonly branches: Map<string, string>;
  /** What guards a branch, by its name. */
  readonly protections: Map<string, SeedProtection>;
  /** Every report on every commit, oldest first. */
  readonly statuses: Array<CommitStatus & { readonly sha: string }>;
  readonly runs: Map<number, FakeRun>;
  readonly artifacts: Map<number, FakeArtifact>;
  readonly jobs: Map<number, FakeJob>;
}

const HEAD = "a".repeat(40);

/** The repo's CI workflow: that of a run whose seed names none. */
const CI = { id: 1, name: "CI" } as const;

/** How many of a change's conversation comments `findingThreads` gives: its last ones, as the interface says. */
const CONVERSATION_COMMENTS = 100;

/** The order `changeChecks` lists checks in. */
const CHECK_ORDER: Readonly<Record<ChangeCheck["state"], number>> = { failure: 0, pending: 1, success: 2, skipped: 3 };

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The change's last commit is not its head, so nothing is known of the head's checks. */
const isStale = (change: FakeChange): boolean => change.lastCommitSha !== change.headSha;

/** The thread holds more comments than one read gives. */
const isCut = (thread: FakeThread): boolean => thread.more || thread.comments.length > THREAD_COMMENTS;

/** The verdicts that count: of reviewers with write access, but for the change's author and deleted accounts. */
const counted = (change: FakeChange): FakeVerdict[] => countedVerdicts(change.verdicts.filter((v) => v.writer), change.author);

/** A promise, and what settles it. */
function gate(): { readonly opened: Promise<undefined>; open(): void } {
  let open = () => {};
  const opened = new Promise<undefined>((resolve) => {
    open = () => resolve(undefined);
  });
  return { opened, open };
}

/** Serves the pieces of an artifact or a log, each only once it is asked for. */
function serve({ pieces, holdBack, fails }: SeedDownload): Served {
  let taken = 0;
  const first = gate();
  const rest = gate();
  if (holdBack !== true) rest.open();
  return {
    source: { firstTaken: first.opened, taken: () => taken, release: rest.open },
    async *open() {
      if (fails !== undefined && fails.how !== "broken-off") throw Object.assign(new Error(`${fails.how}: ${fails.text}`), { gone: fails.how === "gone" });
      for (let next = 0; ; next += 1) {
        if (next > 0) {
          await rest.opened;
          if (fails !== undefined) throw new Error(`${fails.how}: ${fails.text}`);
        }
        const piece = pieces[next];
        if (piece === undefined) return;
        taken += 1;
        first.open();
        yield piece;
      }
    },
  };
}

/** What `openFilesChange` asks a host for, in this order: the base branch, the new one, the commit, the new branch and the change. */
export type FilesRequest = "base" | "look" | "commit" | "branch" | "change";

export class FakeCodeHost implements CodeHost {
  readonly provider = "github" as const;
  readonly ownerLogin: string;
  readonly now: string;
  /** The tickets the host knows, by `ticketKey`. */
  private readonly tickets = new Map<string, TicketRef>();
  /** The tickets whose changes cannot be read, by `ticketKey`. */
  private readonly hidden = new Set<string>();
  /** Changes keyed by `changeIdentity`, in the order they were made. */
  private readonly changes = new Map<string, FakeChange>();
  /** Repos keyed by `ticketRepoKey`. */
  private readonly repos = new Map<string, FakeRepo>();
  private readonly rerunIds: number[] = [];
  private nextId = 1;
  /** What happens to the next write: the host refuses it, or its answer is lost. */
  private fault: { readonly refuse: string } | { readonly loseAnswerTo: "branch" | "change" | undefined } | undefined;
  /** Every commit `openFilesChange` made, by its id, a commit without a branch too. */
  readonly commits = new Map<string, FilesChange>();
  /**
   * Runs before each request of `openFilesChange` and after the last one: it
   * may throw, as a failed request does, change the host, or wait.
   */
  during: (request: FilesRequest | "answer") => Promise<void> | void = () => {};

  constructor(options: { owner?: string; now?: string } = {}) {
    this.ownerLogin = options.owner ?? "owner";
    this.now = options.now ?? "2026-12-10T12:00:00Z";
  }

  // Test hooks: what another account or an earlier run left on the host.

  seedTicket(key: string): TicketRef {
    const ref = parseTicketRef(key);
    this.tickets.set(ticketKey(ref), ref);
    this.repoNamed(ticketRepoKey(ref), ticketRepo(ref));
    return ref;
  }

  /** A repo has one default branch, so a seed that names one names it for the whole repo. */
  seedChange(key: string, seed: SeedChange): ChangeRef {
    const ref = parseChangeRef(key);
    const repo = this.repoNamed(changeRepoKey(ref), changeRepo(ref));
    if (seed.defaultBranch !== undefined) repo.defaultBranch = seed.defaultBranch;
    const headSha = seed.headSha ?? HEAD;
    const change: FakeChange = {
      ...this.blankChange(ref),
      closes: [...seed.closes],
      state: seed.state ?? "open",
      mergedAt: seed.state === "merged" ? this.now : undefined,
      draft: seed.draft ?? false,
      author: seed.authorGone === true ? "" : (seed.author ?? this.ownerLogin),
      headSha,
      headRef: seed.headRef ?? `klyro/${changeShortId(ref)}`,
      fork: seed.fork === true || seed.headRepoGone === true,
      headRepoGone: seed.headRepoGone === true,
      createdAt: seed.createdAt ?? this.now,
      title: seed.title ?? `Change ${formatChangeRef(ref)}`,
      baseRef: seed.baseRef ?? "main",
      body: seed.body ?? "",
      files: structuredClone(seed.files ?? []),
      lastCommitSha: seed.lastCommitSha ?? headSha,
      lastCommitAt: seed.lastCommitAt,
      viewerMayBypassRules: seed.viewerMayBypassRules === true,
      checks: seed.checks ?? "none",
      verdicts: (seed.reviews ?? []).map((r) => ({
        id: `verdict-${this.nextId++}`,
        at: this.now,
        state: r.state,
        author: r.by === null ? null : { login: r.by },
        commit: { oid: r.commit },
        writer: r.writer ?? true,
        bot: r.bot ?? false,
      })),
      moreReviewers: seed.moreReviewers,
      decision: seed.decision ?? "none",
      history: (seed.history ?? []).map((r) => this.pastReview(r)),
    };
    this.changes.set(changeIdentity(ref), change);
    if (change.state === "open" && !change.fork) repo.branches.set(change.headRef, headSha);
    return ref;
  }

  setStatusAs(ref: ChangeRef, sha: string, login: string, { context, state, description }: Omit<CommitStatus, "creator">): void {
    this.repoOfChange(ref).statuses.push({ sha, context, state, description, creator: login });
  }

  seedCiRun(ref: ChangeRef, run: SeedCiRun): void {
    this.repoOfChange(ref).runs.set(run.id, {
      id: run.id,
      // src/refs.ts has no function that builds a run's link. This is the one
      // shape its `changeRunUrl` accepts, on the repo the change's own link names.
      url: `${new URL(changeUrl(ref)).origin}/${changeRepo(ref)}/actions/runs/${run.id}`,
      workflow: { ...(run.workflow ?? CI) },
      event: run.event ?? "",
      branch: run.branch ?? "",
      headSha: run.headSha,
      ownHead: run.fork !== true && run.headRepoGone !== true,
      status: run.status,
      conclusion: run.conclusion ?? null,
      attempt: run.attempt,
      jobs: structuredClone(run.jobs),
    });
  }

  seedArtifact(at: TicketRef, runId: number, artifact: SeedArtifact): ArtifactSource {
    const repo = this.repoOfTicket(at);
    this.getRun(repo, runId);
    const { id, name, expired = false } = artifact;
    const pieces = artifact.pieces.map((p) => Uint8Array.from(p));
    const served = serve({ ...artifact, pieces });
    repo.artifacts.set(id, { runId, file: { id, name, bytes: pieces.reduce((sum, p) => sum + p.byteLength, 0), expired }, served });
    return served.source;
  }

  seedJob(ref: ChangeRef, { pieces, holdBack, fails, ...job }: SeedJob): ArtifactSource {
    const served = serve({ pieces: pieces.map((p) => Uint8Array.from(p)), holdBack, fails });
    const url = `${new URL(changeUrl(ref)).origin}/${changeRepo(ref)}/actions/runs/1/job/${job.id}`;
    this.repoOfChange(ref).jobs.set(job.id, { read: { ...structuredClone(job), url }, served });
    return served.source;
  }

  setDefaultBranch(at: TicketRef, branch: string): void {
    this.repoOfTicket(at).defaultBranch = branch;
  }

  protect(at: TicketRef, protection: SeedProtection): void {
    const repo = this.repoOfTicket(at);
    repo.protections.set(repo.defaultBranch, structuredClone(protection));
  }

  hideChangesOf(ticket: TicketRef): void {
    this.repoOfTicket(ticket);
    this.hidden.add(ticketKey(ticket));
  }

  addReview(ref: ChangeRef, review: SeedPastReview): void {
    this.get(ref).history.push(this.pastReview(review));
  }

  addComment(ref: ChangeRef, comment: SeedConversationComment): void {
    this.get(ref).comments.push(this.newComment(ref, comment));
  }

  putBranch(at: TicketRef, branch: string): void {
    this.repoOfTicket(at).branches.set(branch, HEAD);
  }

  /** Puts a branch at a commit, in a repo that needs no ticket; without one, deletes the branch. */
  setBranch(name: string, branch: string, sha?: string): void {
    const { branches } = this.repoNamed(name.toLowerCase(), name);
    if (sha === undefined) branches.delete(branch);
    else branches.set(branch, sha);
  }

  branchesOf(name: string): string[] {
    return [...(this.repos.get(name.toLowerCase())?.branches.keys() ?? [])].sort();
  }

  /** Changes a change as its author would on the host's own page. */
  edit(ref: ChangeRef, fields: Partial<Pick<FakeChange, "state" | "draft" | "title" | "body">>): void {
    Object.assign(this.get(ref), fields);
  }

  /** The pushed commit is the change's last one, and has no checks yet. */
  moveHead(ref: ChangeRef, sha: string): void {
    const change = this.get(ref);
    change.headSha = sha;
    change.lastCommitSha = sha;
    change.lastCommitAt = undefined;
    change.checks = "none";
    change.headChecks = { checks: [] };
    if (!change.fork) this.repoOfChange(ref).branches.set(change.headRef, sha);
  }

  titleOf(ref: ChangeRef): string {
    return this.get(ref).title;
  }

  commentsOf(ref: ChangeRef): HeldComment[] {
    return this.get(ref).comments.map((c) => ({ author: c.author, text: c.body, link: c.url }));
  }

  setChecks(ref: ChangeRef, seed: SeedChecks): void {
    this.get(ref).headChecks = structuredClone(seed);
  }

  addThread(ref: ChangeRef, { resolved, path, line, replies = [], moreComments, ...first }: SeedThread): void {
    this.get(ref).threads.push({
      id: `thread-${this.nextId++}`,
      resolved,
      path: path ?? "src/a.ts",
      line,
      comments: [first, ...replies].map((c) => this.newComment(ref, c)),
      more: moreComments ?? false,
    });
  }

  reruns(): readonly number[] {
    return [...this.rerunIds];
  }

  loseNextAnswer(to?: "branch" | "change"): void {
    this.fault = { loseAnswerTo: to };
  }

  refuseNextWrite(reason: string): void {
    this.fault = { refuse: reason };
  }

  // The CodeHost interface: reads.

  async owner(): Promise<string> {
    return this.ownerLogin;
  }

  async changesClosing(ticket: TicketRef, _options?: { checksApp?: number | null }): Promise<LinkedPull[]> {
    return this.closing(ticket).map((change) => this.toLinked(change));
  }

  changesClosingEach(tickets: readonly TicketRef[]): Promise<Array<PromiseSettledResult<ListedChange[]>>> {
    return Promise.allSettled(tickets.map(async (ticket) => this.closing(ticket).map((change) => this.toListed(change))));
  }

  async openChangesFrom(at: TicketRef, branch: string): Promise<OpenChange[]> {
    const { defaultBranch } = this.repoOfTicket(at);
    return [...this.changes.values()]
      .filter((c) => changeRepoKey(c.ref) === ticketRepoKey(at) && c.state === "open" && !c.fork && c.headRef === branch)
      .map((c) => ({ ref: c.ref, author: c.author, draft: c.draft, defaultBranch }));
  }

  async openChanges(repo: string): Promise<OpenChangesRead> {
    const open = [...this.changes.values()]
      .filter((c) => changeRepo(c.ref).toLowerCase() === repo.toLowerCase() && c.state === "open")
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || Number(changeShortId(b.ref)) - Number(changeShortId(a.ref)));
    return {
      changes: open.slice(0, OPEN_CHANGES).map(({ ref, draft, fork, author, title, headRef, baseRef, createdAt }) => ({ ref, draft, fork, author, title, headRef, baseRef, createdAt })),
      truncated: open.length > OPEN_CHANGES,
    };
  }

  async readChange(ref: ChangeRef): Promise<ChangeRead> {
    const { body, headSha, baseRef, state } = this.get(ref);
    return { body, headSha, baseRef, state };
  }

  async changeOrigin(ref: ChangeRef, options: { closes?: boolean } = {}): Promise<ChangeOrigin | undefined> {
    const change = this.changes.get(changeIdentity(ref));
    if (change === undefined) return undefined;
    const { title, state, author, headRepoGone, fork, headRef, headSha, baseRef, triageMark, askBeforeMerge, draft, closes } = change;
    if (author === "") throw new Error(`fake code host: ${formatChangeRef(ref)} has no author`);
    return { title, state, author, head: headRepoGone ? "gone" : fork ? "fork" : "own", headRef, headSha, baseRef, defaultBranch: this.repoOfChange(ref).defaultBranch, draft, triageMark, askBeforeMerge, ...(options.closes === true ? { closes: { tickets: [...closes], count: closes.length } } : {}) };
  }

  async changeInFull(ref: ChangeRef, _options?: { checksApp?: number | null }): Promise<LinkedPull> {
    return this.toLinked(this.get(ref));
  }

  async changeFiles(ref: ChangeRef): Promise<PullFile[]> {
    return this.get(ref).files.map((file) => ({ ...file }));
  }

  async readReview(ref: ChangeRef): Promise<ReviewSnapshot> {
    const change = this.get(ref);
    const commented = change.comments.filter((c) => sameLogin(c.author, change.author)).map((c) => c.at);
    const newest = commented.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
    return {
      state: change.state,
      headSha: change.headSha,
      decision: change.decision,
      checks: isStale(change) ? "pending" : change.checks,
      reviews: change.history
        .filter((r) => !sameLogin(r.by, change.author))
        .map((r) => ({ id: r.id, state: r.state, author: r.by, commit: r.commit, ...(Number.isNaN(Date.parse(r.at)) ? {} : { submittedAt: r.at }) })),
      ...(newest !== undefined ? { authorCommentedAt: newest } : {}),
      reviewerComments: change.comments
        .filter((c) => change.history.some((r) => (r.writer ?? true) && (r.bot ?? false) === c.bot && sameLogin(r.by, c.author) && !sameLogin(r.by, change.author)))
        .map((c) => ({ id: c.id, author: c.author, at: c.edited?.at ?? c.at })),
    };
  }

  async changeChecks(ref: ChangeRef): Promise<ChangeChecks> {
    const change = this.get(ref);
    const { headSha, headChecks } = change;
    if (isStale(change)) return { headSha, stale: true, truncated: false, checks: [] };
    const checks = headChecks.checks
      .map((c) => ({ name: c.name, state: c.state, url: c.url.startsWith("https://") ? c.url : "" }))
      .sort((a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state] || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { headSha, stale: false, truncated: headChecks.more ?? false, checks };
  }

  async changeVerdicts(ref: ChangeRef): Promise<ChangeVerdicts> {
    const change = this.get(ref);
    const { state, headSha, decision, moreReviewers } = change;
    const writersCut = moreReviewers === "with-write-access";
    const standing = (v: FakeVerdict): ReviewerVerdict["standing"] =>
      neverCounts(v, change.author) ?? (v.writer ? "counts" : writersCut ? "access-not-known" : "no-write-access");
    return {
      state,
      headSha,
      decision,
      ...(writersCut ? {} : { approved: reviewsAllowMerge(approvesHead(counted(change), headSha), decision) }),
      truncated: moreReviewers !== undefined,
      reviews: [...change.verdicts.filter((v) => v.writer), ...change.verdicts.filter((v) => !v.writer)].map((v) => ({
        author: v.author?.login ?? "",
        bot: v.bot,
        verdict: v.state.toLowerCase(),
        commit: v.commit.oid,
        standing: standing(v),
      })),
    };
  }

  async findingThreads(ref: ChangeRef): Promise<FindingThreadsRead> {
    const change = this.get(ref);
    const reviews = (...states: string[]) => change.history.filter((r) => states.includes(r.state)).map((r) => ({ author: r.by, bot: r.bot ?? false, commit: r.commit, at: r.at }));
    return {
      author: change.author,
      headSha: change.headSha,
      ...(change.lastCommitAt !== undefined && !isStale(change) ? { headCommittedAt: change.lastCommitAt } : {}),
      changesReviews: reviews("CHANGES_REQUESTED"),
      changesOrDismissed: reviews("CHANGES_REQUESTED", "DISMISSED"),
      threads: change.threads
        .filter((t) => !isCut(t))
        .map((t) => ({
          id: t.id,
          path: t.path,
          ...(t.line !== undefined ? { line: t.line } : {}),
          comments: t.comments.map(({ author, bot, body, at }) => ({ author, bot, body, at })),
        })),
      comments: change.comments.slice(-CONVERSATION_COMMENTS).map(({ author, bot, body, at, edited }) => ({
        author,
        bot,
        body,
        at,
        ...(edited !== undefined ? { editedAt: edited.at, editedBy: edited.by, editedByBot: edited.bot } : {}),
      })),
      moreComments: change.comments.length > CONVERSATION_COMMENTS,
      viewerMayBypassRules: change.viewerMayBypassRules,
    };
  }

  async reviewThreads(ref: ChangeRef): Promise<ChangeThreadsRead> {
    const { state, threads } = this.get(ref);
    return {
      state,
      threads: threads.map(
        (t): ChangeThread => ({
          id: t.id,
          resolved: t.resolved,
          outdated: false,
          path: t.path,
          ...(t.line !== undefined ? { line: t.line } : {}),
          comments: t.comments.slice(0, THREAD_COMMENTS).map(({ id, author, bot, at, url, body }) => ({ id, author, bot, at, url, body })),
          moreComments: isCut(t),
        }),
      ),
    };
  }

  async changeComments(ref: ChangeRef): Promise<ChangeCommentsRead> {
    const { state, comments, history } = this.get(ref);
    return {
      state,
      comments: comments.map(({ id, author, bot, at, url, body, hidden, edited }) => ({
        id, author, bot, at, url, body, hidden,
        ...(edited !== undefined ? { editedAt: edited.at, editedBy: edited.by, editedByBot: edited.bot } : {}),
      })),
      reviews: history
        .filter((r) => (r.text ?? "").trim() !== "")
        .map((r) => ({
          id: r.number,
          author: r.by,
          bot: r.bot ?? false,
          at: r.at,
          url: `${changeUrl(ref)}#review-${r.number}`,
          body: r.text ?? "",
          hidden: r.hidden ?? false,
          state: r.state.toLowerCase(),
        })),
    };
  }

  /** Where several rules guard the branch, the most approvals and the most status checks of one rule count. */
  async branchProtection(owner: string, repo: string): Promise<BranchProtection> {
    const name = `${owner}/${repo}`;
    const held = this.repos.get(name.toLowerCase());
    if (held === undefined) throw new Error(`fake code host: no repo ${name}`);
    const { rules, partUnreadable } = held.protections.get(held.defaultBranch) ?? { rules: [] };
    const bypass = rules.flatMap((rule, i) => (rule.skippable === true ? [`whoever may skip rule ${i + 1}`] : []));
    return {
      repo: name,
      branch: held.defaultBranch,
      requiresPullRequest: rules.some((rule) => rule.needsChange),
      approvals: Math.max(0, ...rules.map((rule) => rule.approvals ?? 0)),
      statusChecks: Math.max(0, ...rules.map((rule) => rule.checks ?? 0)),
      ...(partUnreadable === true ? { classicUnreadable: "a part of the rules cannot be read" } : {}),
      ...(bypass.length > 0 ? { bypass } : {}),
      signatures: rules.some((rule) => rule.signatures === true) ? "required" : partUnreadable === true ? "not-known" : "not-required",
    };
  }

  async ciJobs(ref: ChangeRef, headSha: string): Promise<CiRun | undefined> {
    const run = newestCiRun(this.repoOfChange(ref), (r) => r.headSha === headSha);
    return run === undefined ? undefined : toCiRun(run);
  }

  async defaultBranchCi(at: TicketRef): Promise<DefaultBranchCiRun | undefined> {
    const repo = this.repoOfTicket(at);
    const run = newestCiRun(repo, (r) => r.event === "push" && r.ownHead && r.branch === repo.defaultBranch);
    return run === undefined ? undefined : { ...toCiRun(run), branch: run.branch, headSha: run.headSha };
  }

  async pushRuns(repo: string, branch: string, signal: AbortSignal): Promise<readonly PushRun[]> {
    signal.throwIfAborted();
    return [...(this.repos.get(repo.toLowerCase())?.runs.values() ?? [])]
      .filter((r) => r.workflow.id === CI.id && r.event === "push" && r.branch === branch)
      .sort((a, b) => b.id - a.id)
      .slice(0, PUSH_RUNS)
      .map(({ id, headSha, status, conclusion }) => ({ id, headSha, runNumber: id, status, conclusion }));
  }

  async runJobs(repo: string, runId: number, signal: AbortSignal): Promise<readonly CiJob[]> {
    signal.throwIfAborted();
    const run = this.repos.get(repo.toLowerCase())?.runs.get(runId);
    if (run === undefined) throw new Error(`fake code host: no run ${runId} in ${repo}`);
    return toCiRun(run).jobs;
  }

  async headRuns(ref: ChangeRef, headSha: string): Promise<HeadRun[]> {
    const runs = [...this.repoOfChange(ref).runs.values()];
    return runs
      .filter((r) => r.headSha === headSha && r.ownHead)
      .map((r) => ({
        id: r.id,
        workflowId: r.workflow.id,
        workflow: r.workflow.name,
        event: r.event,
        // A higher id is a newer run, whatever order they were seeded in.
        runNumber: runs.filter((other) => other.workflow.id === r.workflow.id && other.id <= r.id).length,
        headBranch: r.branch,
        status: r.status,
        conclusion: r.conclusion,
        attempt: r.attempt,
        url: r.url,
      }));
  }

  async ciRunSource(at: TicketRef, runId: number): Promise<CiRunSource | undefined> {
    const run = this.repoOfTicket(at).runs.get(runId);
    return run === undefined ? undefined : { status: run.status, fromOwnRepo: run.ownHead, headBranch: run.branch, headSha: run.headSha };
  }

  async ciArtifacts(at: TicketRef, runId: number, name: string): Promise<CiArtifact[]> {
    const repo = this.repoOfTicket(at);
    this.getRun(repo, runId);
    return [...repo.artifacts.values()].filter((a) => a.runId === runId && a.file.name === name).map((a) => ({ ...a.file }));
  }

  async downloadCiArtifact(at: TicketRef, artifactId: number, limits: DownloadLimits): Promise<readonly Uint8Array[]> {
    return this.download(`artifact ${artifactId} of ${formatTicketRef(at)}'s repo`, this.openArtifact(at, artifactId), limits);
  }

  async ciJob(ref: ChangeRef, jobId: number): Promise<CiJobRead | undefined> {
    return structuredClone(this.repoOfChange(ref).jobs.get(jobId)?.read);
  }

  async ciJobLog(ref: ChangeRef, jobId: number, limits: DownloadLimits): Promise<readonly Uint8Array[]> {
    return this.download(`the log of job ${jobId} of ${formatChangeRef(ref)}'s repo`, this.openJobLog(ref, jobId), limits);
  }

  /** Reads what the host's side serves. The host's own words stay out of every error. */
  private async download(what: string, served: AsyncGenerator<Uint8Array, void> | undefined, { maxBytes, signal }: DownloadLimits): Promise<readonly Uint8Array[]> {
    const fail = (why: string, gone = false) => new ArtifactDownloadError(`fake code host: ${what} ${why}`, { gone });
    if (served === undefined) throw fail("was not found", true);
    const abort = gate();
    signal.addEventListener("abort", abort.open, { once: true });
    try {
      const read: Uint8Array[] = [];
      let bytes = 0;
      while (!signal.aborted) {
        const next = await Promise.race([served.next().catch((error: { gone?: boolean }) => ({ gone: error.gone === true })), abort.opened]);
        if (signal.aborted || next === undefined) break;
        if ("gone" in next) throw fail("could not be downloaded", next.gone);
        if (next.done === true) return read;
        bytes += next.value.byteLength;
        if (bytes > maxBytes) throw fail(`is over ${maxBytes} bytes`);
        read.push(Uint8Array.from(next.value));
      }
      throw fail("was not read to its end: the download was stopped");
    } finally {
      signal.removeEventListener("abort", abort.open);
      // Not awaited: the host's side may still hold the next piece back.
      void served.return();
    }
  }

  // The CodeHost interface: writes.

  async openDraftChange(at: TicketRef, { branch, title, body }: DraftChange): Promise<ChangeRef> {
    return this.write("once", `opening a change from ${branch}`, () => {
      const repo = this.repoOfTicket(at);
      const headSha = repo.branches.get(branch);
      if (headSha === undefined) throw new BranchNotFoundError(branch);
      const ref = parseChangeRef(`${repo.name}#${this.nextNumber(ticketRepoKey(at))}`);
      this.changes.set(changeIdentity(ref), { ...this.blankChange(ref), draft: true, headSha, lastCommitSha: headSha, headRef: branch, baseRef: repo.defaultBranch, title, body });
      return ref;
    });
  }

  async openFilesChange(name: string, change: FilesChange, signal: AbortSignal): Promise<ChangeRef> {
    const { parent, branch, base, files, title, body } = change;
    const repo = this.repoNamed(name.toLowerCase(), name);
    const before = async (request: FilesRequest): Promise<void> => {
      signal.throwIfAborted();
      await this.during(request);
      signal.throwIfAborted();
    };
    await before("base");
    if (repo.branches.get(base) !== parent) throw new BaseMovedError(base);
    await before("look");
    if (repo.branches.has(branch)) throw new BranchExistsError(branch);
    await before("commit");
    const sha = (this.commits.size + 1).toString(16).padStart(40, "e");
    this.commits.set(sha, structuredClone(change));
    await before("branch");
    this.write("once", `making the branch ${branch}`, () => {
      if (repo.branches.has(branch)) throw new BranchExistsError(branch);
      repo.branches.set(branch, sha);
    }, "branch");
    await before("change");
    const ref = this.write("once", `opening a change from ${branch}`, () => {
      const made = parseChangeRef(`${repo.name}#${this.nextNumber(name.toLowerCase())}`);
      this.changes.set(changeIdentity(made), { ...this.blankChange(made), headSha: sha, lastCommitSha: sha, headRef: branch, baseRef: base, title, body, files: files.map(({ path }) => ({ filename: path, status: "modified" })) });
      return made;
    }, "change");
    await this.during("answer");
    return ref;
  }

  async writeChangeBody(ref: ChangeRef, body: string): Promise<void> {
    this.write("plain", `writing the body of ${formatChangeRef(ref)}`, () => {
      this.get(ref).body = body;
    });
  }

  async markTriageChange(ref: ChangeRef): Promise<void> {
    this.write("plain", `marking ${formatChangeRef(ref)} as the triage's`, () => {
      this.get(ref).triageMark = true;
    });
  }

  async editChange(ref: ChangeRef, { title, body }: ChangeEdit): Promise<void> {
    this.write("once", `editing ${formatChangeRef(ref)}`, () => {
      const change = this.get(ref);
      if (title !== undefined) change.title = title;
      if (body !== undefined) change.body = body;
    });
  }

  async markChangeReady(ref: ChangeRef): Promise<void> {
    this.write("once", `marking ${formatChangeRef(ref)} ready`, () => {
      this.get(ref).draft = false;
    });
  }

  async replyToThreadOnce(ref: ChangeRef, commentId: string, body: string): Promise<string | undefined> {
    return this.write("once", `replying on ${formatChangeRef(ref)}`, () => {
      const thread = this.get(ref).threads.find((t) => t.comments[0]?.id === commentId);
      if (thread === undefined) throw new Error(`fake code host: no thread of ${formatChangeRef(ref)} starts with comment ${commentId}`);
      const reply = this.newComment(ref, { text: body, by: this.ownerLogin });
      thread.comments.push(reply);
      return reply.url;
    });
  }

  async resolveThreadOnce(ref: ChangeRef, threadId: string): Promise<void> {
    this.write("once", `resolving a thread of ${formatChangeRef(ref)}`, () => {
      const thread = this.get(ref).threads.find((t) => t.id === threadId);
      if (thread === undefined) throw new Error(`fake code host: no thread ${threadId} on ${formatChangeRef(ref)}`);
      thread.resolved = true;
    });
  }

  async commentOnChange(ref: ChangeRef, body: string): Promise<void> {
    this.write("plain", `commenting on ${formatChangeRef(ref)}`, () => this.addComment(ref, { text: body, by: this.ownerLogin }));
  }

  async commentOnChangeOnce(ref: ChangeRef, body: string): Promise<string | undefined> {
    return this.write("once", `commenting on ${formatChangeRef(ref)}`, () => {
      this.addComment(ref, { text: body, by: this.ownerLogin });
      return this.get(ref).comments.at(-1)?.url;
    });
  }

  /** Keeps a long description whole: the fake has no limit on one. */
  async setStatus(ref: ChangeRef, sha: string, status: StatusWrite): Promise<void> {
    this.write("plain", `setting a status on ${formatChangeRef(ref)}`, () => this.setStatusAs(ref, sha, this.ownerLogin, status));
  }

  async merge(ref: ChangeRef, headSha: string): Promise<void> {
    this.write("plain", `merging ${formatChangeRef(ref)}`, () => {
      const change = this.get(ref);
      if (change.headSha !== headSha) throw new Error(`fake code host: the head of ${formatChangeRef(ref)} is ${change.headSha}, not ${headSha}`);
      change.state = "merged";
      change.mergedAt = this.now;
    });
  }

  async rerunFailedJobs(at: ChangeRef | TicketRef, runId: number): Promise<void> {
    this.write("plain", `re-running run ${runId}`, () => this.rerun(at, runId));
  }

  async rerunFailedJobsOnce(at: ChangeRef | TicketRef, runId: number): Promise<void> {
    this.write("once", `re-running run ${runId}`, () => this.rerun(at, runId));
  }

  // Internals.

  /** The host's side of a download, for `downloadCiArtifact` to read; undefined when it has no such ticket or artifact. */
  protected openArtifact(at: TicketRef, artifactId: number): AsyncGenerator<Uint8Array, void> | undefined {
    if (!this.tickets.has(ticketKey(at))) return undefined;
    return this.repoOfTicket(at).artifacts.get(artifactId)?.served.open();
  }

  /** The same for `ciJobLog`. */
  protected openJobLog(ref: ChangeRef, jobId: number): AsyncGenerator<Uint8Array, void> | undefined {
    return this.repoOfChange(ref).jobs.get(jobId)?.served.open();
  }

  /**
   * Runs one write, once. A refused one is not run. One whose answer is lost
   * is run and then fails: as unconfirmed where the interface says the write is
   * sent once. `part` names a write of `openFilesChange`; an answer to lose that
   * names another one waits for it.
   */
  private write<T>(sent: "once" | "plain", what: string, run: () => T, part?: "branch" | "change"): T {
    const { fault } = this;
    if (fault !== undefined && "loseAnswerTo" in fault && fault.loseAnswerTo !== undefined && fault.loseAnswerTo !== part) return run();
    this.fault = undefined;
    if (fault !== undefined && "refuse" in fault) throw new Error(`fake code host: ${what} was refused: ${fault.refuse}`);
    const result = run();
    if (fault === undefined) return result;
    const lost = `the answer to ${what} was lost`;
    throw sent === "once" ? new ChangeWriteUnconfirmedError(lost) : new Error(`fake code host: ${lost}`);
  }

  private get(ref: ChangeRef): FakeChange {
    const change = this.changes.get(changeIdentity(ref));
    if (change === undefined) throw new Error(`fake code host: no change ${formatChangeRef(ref)}`);
    return change;
  }

  private getRun(repo: FakeRepo, runId: number): FakeRun {
    const run = repo.runs.get(runId);
    if (run === undefined) throw new Error(`fake code host: no CI run ${runId} in ${repo.name}`);
    return run;
  }

  /** The repo a known ticket's changes are in. */
  private repoOfTicket(ref: TicketRef): FakeRepo {
    if (!this.tickets.has(ticketKey(ref))) throw new Error(`fake code host: no ticket ${formatTicketRef(ref)}`);
    return this.repoNamed(ticketRepoKey(ref), ticketRepo(ref));
  }

  /** The repo a known change is in. */
  private repoOfChange(ref: ChangeRef): FakeRepo {
    this.get(ref);
    return this.repoNamed(changeRepoKey(ref), changeRepo(ref));
  }

  /** The repo with this key, made when there is none yet. */
  private repoNamed(key: string, name: string): FakeRepo {
    const found = this.repos.get(key);
    if (found !== undefined) return found;
    const repo: FakeRepo = { name, defaultBranch: "main", branches: new Map(), protections: new Map(), statuses: [], runs: new Map(), artifacts: new Map(), jobs: new Map() };
    this.repos.set(key, repo);
    return repo;
  }

  /** One past the highest number of a ticket or change in the repo. */
  private nextNumber(repoKey: string): number {
    const tickets = [...this.tickets.values()].filter((t) => t.provider === this.provider && ticketRepoKey(t) === repoKey).map(ticketShortId);
    const changes = [...this.changes.values()].filter((c) => changeRepoKey(c.ref) === repoKey).map((c) => changeShortId(c.ref));
    return Math.max(0, ...[...tickets, ...changes].map(Number)) + 1;
  }

  /** The changes that close the ticket, open ones first. */
  private closing(ticket: TicketRef): FakeChange[] {
    this.repoOfTicket(ticket);
    if (this.hidden.has(ticketKey(ticket))) throw new Error(`fake code host: the changes of ${formatTicketRef(ticket)} cannot be read`);
    const changes = [...this.changes.values()].filter((c) => c.closes.some((t) => sameTicket(t, ticket)));
    return [...changes.filter((c) => c.state === "open"), ...changes.filter((c) => c.state !== "open")];
  }

  private toListed(change: FakeChange): ListedChange {
    const { ref, state, draft, headSha, headRef, author, baseRef, mergedAt } = change;
    const { defaultBranch } = this.repoOfChange(ref);
    return { ref, url: changeUrl(ref), state, draft, headSha, headRef, author, baseRef, defaultBranch, ...(mergedAt !== undefined ? { mergedAt } : {}) };
  }

  private toLinked(change: FakeChange): LinkedPull {
    const nothing = { mergeState: "clean", conflicting: false, checkRuns: [], checkRunsTruncated: false } as const;
    if (change.state !== "open") {
      return { ...this.toListed(change), ...nothing, checks: "none", reviewDecision: "none", approvedAtHead: false, statuses: [] };
    }
    const verdicts = counted(change);
    const changesReview = verdicts.filter((v) => v.state === "CHANGES_REQUESTED").at(-1);
    const reviewThreads = change.threads.map((t): ReviewThread => {
      const { author, bot } = t.comments[0] ?? { author: "", bot: false };
      return { id: t.id, resolved: t.resolved, author, trusted: bot || verdicts.some((v) => sameLogin(v.author?.login ?? "", author)) };
    });
    return {
      ...this.toListed(change),
      ...nothing,
      checks: isStale(change) ? "pending" : change.checks,
      reviewDecision: change.decision,
      // A writer whose verdict was not read may ask for changes.
      approvedAtHead: change.moreReviewers !== "with-write-access" && approvesHead(verdicts, change.headSha),
      closesCount: change.closes.length,
      statuses: isStale(change) ? [] : this.statusesOn(change),
      ...(changesReview !== undefined ? { lastChangesReview: { id: changesReview.id, at: changesReview.at } } : {}),
      ...(reviewThreads.length > 0 ? { reviewThreads } : {}),
    };
  }

  /** The newest report per context on the change's head. */
  private statusesOn({ ref, headSha }: FakeChange): CommitStatus[] {
    const newest = new Map<string, CommitStatus>();
    for (const { sha, ...status } of this.repoOfChange(ref).statuses) if (sha === headSha) newest.set(status.context, status);
    return [...newest.values()];
  }

  /** An open change of the owner's that closes nothing and holds nothing yet. */
  private blankChange(ref: ChangeRef): FakeChange {
    return {
      ref,
      closes: [],
      state: "open",
      mergedAt: undefined,
      draft: false,
      author: this.ownerLogin,
      headSha: HEAD,
      headRef: "",
      fork: false,
      headRepoGone: false,
      triageMark: false,
      askBeforeMerge: false,
      createdAt: this.now,
      baseRef: "main",
      title: `Change ${formatChangeRef(ref)}`,
      body: "",
      files: [],
      lastCommitSha: HEAD,
      lastCommitAt: undefined,
      viewerMayBypassRules: false,
      checks: "none",
      headChecks: { checks: [] },
      verdicts: [],
      moreReviewers: undefined,
      decision: "none",
      history: [],
      comments: [],
      threads: [],
    };
  }

  private pastReview(review: SeedPastReview): FakePastReview {
    const number = String(this.nextId++);
    return { ...review, id: `review-${number}`, number };
  }

  private newComment(ref: ChangeRef, { text, by, bot = false, at = this.now, edited, hidden = false }: SeedComment & Pick<SeedConversationComment, "edited" | "hidden">): FakeComment {
    const id = String(this.nextId++);
    return { id, author: by, bot, body: text, at, url: `${changeUrl(ref)}#comment-${id}`, hidden, ...(edited !== undefined ? { edited: { ...edited } } : {}) };
  }

  /** A new attempt: the failed and cancelled jobs wait for a runner again, and the others stay. */
  private rerun(at: ChangeRef | TicketRef, runId: number): void {
    const run = this.getRun(at.kind === "change" ? this.repoOfChange(at) : this.repoOfTicket(at), runId);
    run.attempt += 1;
    run.status = "queued";
    run.conclusion = null;
    run.jobs = run.jobs.map((job) =>
      job.conclusion === "failure" || job.conclusion === "cancelled" ? { name: job.name, status: "queued", conclusion: null, runnerName: null, steps: 0 } : job,
    );
    this.rerunIds.push(runId);
  }
}

/** The string two tickets are equal by, whichever tracker holds them. */
function ticketKey(ref: TicketRef): string {
  return `${ref.provider} ${ticketIdentity(ref)}`;
}

/** The newest run of the repo's CI workflow that `counts`. */
function newestCiRun(repo: FakeRepo, counts: (run: FakeRun) => boolean): FakeRun | undefined {
  return [...repo.runs.values()]
    .filter((r) => r.workflow.id === CI.id && counts(r))
    .sort((a, b) => a.id - b.id)
    .at(-1);
}

function toCiRun({ id, status, attempt, url, jobs }: FakeRun): CiRun {
  return { id, status, attempt, url, jobs: jobs.map((job, i): CiJob => ({ ...job, url: `${url}/job/${i + 1}` })) };
}
