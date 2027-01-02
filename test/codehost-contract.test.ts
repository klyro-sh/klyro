import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ArtifactDownloadError, BaseMovedError, BranchExistsError, BranchNotFoundError, ChangeWriteUnconfirmedError, type CodeHost, type DownloadLimits, type LinkedPull, type ListedChange, type OpenChangesRead } from "../src/codehost/codehost.js";
import { createGitHubClient, type GitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { changeRepo, changeShortId, formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, ticketRepo, type ChangeRef, type TicketRef } from "../src/refs.js";
import {
  type ArtifactSource,
  CODEHOST_CASES,
  codeHostContract,
  type CodeHostWorld,
  type DownloadFailure,
  DOWNLOADS,
  type SeedChange,
  type SeedCiRun,
  type SeedDownload,
  type SeedPastReview,
  type SeedProtection,
  type SeedRule,
} from "./codehost-contract.js";
import { FakeCodeHost } from "./fake-codehost.js";
import { FakeGitHub, type FakeProtection, type FakePull, type FakeReview, type FakeThreadComment } from "./fake-github.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const STATE = { open: "OPEN", closed: "CLOSED", merged: "MERGED" } as const;
const CHECKS = { success: "SUCCESS", failure: "FAILURE", pending: "PENDING", none: null } as const;

/** A check's state as a finished or running check run gives it. */
const CHECK_RUNS = {
  success: { status: "COMPLETED", conclusion: "SUCCESS" },
  failure: { status: "COMPLETED", conclusion: "FAILURE" },
  skipped: { status: "COMPLETED", conclusion: "SKIPPED" },
  pending: { status: "IN_PROGRESS", conclusion: null },
} as const;

/** A request that writes: any method but GET, or a GraphQL mutation, never a GraphQL query. */
function writes(input: string | URL | Request, init?: RequestInit): boolean {
  if ((init?.method ?? "GET").toUpperCase() === "GET") return false;
  if (new URL(String(input)).pathname !== "/graphql") return true;
  return /^\s*mutation\b/.test((JSON.parse(String(init?.body)) as { query: string }).query);
}

/** Runs a call on fake timers, a second at a time until it settles, and puts the real ones back. */
async function skipWaits<T>(call: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    let settled = false;
    const done = call().finally(() => {
      settled = true;
    });
    done.catch(() => {});
    for (let second = 0; !settled && second < 120; second += 1) await vi.advanceTimersByTimeAsync(1_000);
    if (!settled) throw new Error("the call did not settle in two minutes of fake time");
    return await done;
  } finally {
    vi.useRealTimers();
  }
}

/** A served artifact or log: its source, as a case sees it, and the answer to its download. */
interface Served {
  readonly source: ArtifactSource;
  answer(signal: AbortSignal | null | undefined): Response;
}

/** Serves the pieces of an artifact or a log one by one, each only once it is asked for. */
function serve({ pieces, holdBack, fails }: SeedDownload): Served {
  let taken = 0;
  let tellFirst = () => {};
  const firstTaken = new Promise<void>((resolve) => {
    tellFirst = resolve;
  });
  let release = () => {};
  const rest = new Promise<void>((resolve) => {
    release = resolve;
  });
  if (holdBack !== true) release();
  return {
    source: { firstTaken, taken: () => taken, release },
    answer(signal) {
      if (signal?.aborted === true) throw signal.reason;
      if (fails?.how === "not-started") throw new TypeError(`fetch failed: ${fails.text}`);
      if (fails?.how === "gone") return new Response(fails.text, { status: 410 });
      if (fails?.how === "refused") return new Response(fails.text, { status: 403 });
      let next = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          start: (controller) => signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true }),
          async pull(controller) {
            if (next > 0) await rest;
            if (signal?.aborted === true) return;
            if (next > 0 && fails !== undefined) return controller.error(new Error(`terminated: ${fails.text}`));
            const piece = pieces[next];
            if (piece === undefined) return controller.close();
            next += 1;
            taken += 1;
            controller.enqueue(piece);
            tellFirst();
          },
        },
        // Nothing is read ahead, so every piece taken is one the host asked for.
        { highWaterMark: 0 },
      );
      return new Response(body);
    },
  };
}

/** What guards a branch as GitHub holds it: the second rule as classic protection, unless that cannot be read, and the others as rulesets. */
function protection(branch: string, { rules, partUnreadable }: SeedProtection): FakeProtection {
  const checksOf = (rule: SeedRule) => Array.from({ length: rule.checks ?? 0 }, (_, i) => ({ context: `check-${i + 1}` }));
  const classic = partUnreadable === true ? undefined : rules[1];
  return {
    branch,
    rulesets: rules
      .filter((rule, i) => classic === undefined || i !== 1)
      .map((rule, i) => ({
        id: 31 + i,
        name: `rules ${i + 1}`,
        rules: [
          ...(rule.needsChange ? [{ type: "pull_request", parameters: { required_approving_review_count: rule.approvals ?? 0 } }] : []),
          ...(checksOf(rule).length > 0 ? [{ type: "required_status_checks", parameters: { required_status_checks: checksOf(rule) } }] : []),
          ...(rule.signatures === true ? [{ type: "required_signatures" }] : []),
        ],
        bypass_actors: rule.skippable === true ? [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }] : [],
      })),
    ...(partUnreadable === true ? { classic: "forbidden" as const } : {}),
    ...(classic !== undefined
      ? {
          classic: {
            ...(classic.needsChange ? { required_pull_request_reviews: { required_approving_review_count: classic.approvals ?? 0 } } : {}),
            ...(checksOf(classic).length > 0 ? { required_status_checks: { strict: false, contexts: checksOf(classic).map((c) => c.context), checks: checksOf(classic) } } : {}),
            enforce_admins: { enabled: classic.skippable !== true },
            required_signatures: { enabled: classic.signatures === true },
          },
        }
      : {}),
  };
}

const userType = (bot: boolean | undefined) => (bot === true ? "Bot" : "User");

const pastReview = (r: SeedPastReview): FakeReview => ({ state: r.state, oid: r.commit, by: r.by, type: userType(r.bot), writer: r.writer !== false, at: r.at, body: r.text ?? "", hidden: r.hidden === true });

/** Builds a code host on the client; `plain` reads the addresses that GitHub redirects a download to. */
type MakeHost = (client: GitHubClient, plain: typeof fetch) => CodeHost;

const githubHost = (client: GitHubClient, plain: typeof fetch) => new GitHubCodeHost(client, undefined, plain);

/** GitHubCodeHost (or what `make` builds on the same client) over FakeGitHub, through the real Octokit client. */
function githubWorld(make: MakeHost = githubHost): CodeHostWorld {
  const gh = new FakeGitHub();
  /** What each download address serves, by its path. */
  const served = new Map<string, Served>();
  const plain: typeof globalThis.fetch = async (input, init) => {
    const artifact = served.get(new URL(String(input)).pathname);
    if (artifact === undefined) throw new Error(`no artifact at ${String(input)}`);
    return artifact.answer(init?.signal);
  };
  /** What happens to the next request that writes. */
  let fault: { readonly refuse?: string; readonly to?: "branch" | "change" | undefined } | undefined;
  const fetch: typeof gh.fetch = async (input, init) => {
    // As a real fetch does.
    init?.signal?.throwIfAborted();
    if (fault === undefined || !writes(input, init)) return gh.fetch(input, init);
    const { refuse, to } = fault;
    if (to !== undefined && !new URL(String(input)).pathname.endsWith(to === "branch" ? "/git/refs" : "/pulls")) return gh.fetch(input, init);
    fault = undefined;
    if (refuse !== undefined) return new Response(JSON.stringify({ message: refuse }), { status: 403, headers: { "content-type": "application/json" } });
    await gh.fetch(input, init);
    throw new TypeError("the connection broke");
  };
  const client = createGitHubClient({ outgoing: undefined, token: "fake-test-token", fetch, throttle: false, onWarn: () => {} });
  const owner = gh.viewer;
  let nextThread = 5001;
  const pullOf = (change: ChangeRef): FakePull => {
    const key = formatChangeRef(change).toLowerCase();
    const pull = gh.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === key);
    if (pull === undefined) throw new Error(`no pull request ${key}`);
    return pull;
  };
  return {
    host: make(client, plain),
    owner,
    seedTicket(key: string): TicketRef {
      gh.addIssue(key);
      return parseTicketRef(key);
    },
    seedChange(key: string, c: SeedChange): ChangeRef {
      const ref = parseChangeRef(key);
      const headSha = c.headSha ?? "a".repeat(40);
      // The fake keeps a pull request's comments on the issue with its number.
      gh.addIssue(key);
      gh.addPull(key, {
        closes: c.closes.map(formatTicketRef),
        state: STATE[c.state ?? "open"],
        isDraft: c.draft ?? false,
        author: c.author ?? owner,
        headRefOid: headSha,
        headRefName: c.headRef ?? `klyro/${changeShortId(ref)}`,
        baseRefName: c.baseRef ?? "main",
        defaultBranch: c.defaultBranch ?? "main",
        body: c.body ?? "",
        files: (c.files ?? []).map((f) => ({
          filename: f.filename,
          status: f.status,
          ...(f.patch !== undefined ? { patch: f.patch } : {}),
          ...(f.previousFilename !== undefined ? { previous_filename: f.previousFilename } : {}),
        })),
        checks: CHECKS[c.checks ?? "none"],
        ...(c.lastCommitSha !== undefined ? { lastCommitOid: c.lastCommitSha } : {}),
        ...(c.lastCommitAt !== undefined ? { lastCommittedAt: c.lastCommitAt } : {}),
        ...(c.viewerMayBypassRules === true ? { viewerCanMergeAsAdmin: true } : {}),
        reviewDecision: c.decision === undefined || c.decision === "none" ? null : c.decision.toUpperCase(),
        reviews: (c.reviews ?? []).map((r) => ({ state: r.state, oid: r.commit, by: r.by, writer: r.writer ?? true, type: userType(r.bot) })),
        moreReviews: c.moreReviewers === "with-write-access",
        moreReviewers: c.moreReviewers === "in-all",
        reviewHistory: (c.history ?? []).map(pastReview),
        gate: "none",
        ...(c.title !== undefined ? { title: c.title } : {}),
        ...(c.createdAt !== undefined ? { createdAt: c.createdAt } : {}),
        ...(c.authorGone === true ? { authorGone: true } : {}),
        ...(c.fork === true ? { headRepo: "mallory/App" } : {}),
        ...(c.headRepoGone === true ? { headRepo: null } : {}),
      });
      return ref;
    },
    setStatusAs(change, sha, login, status): void {
      gh.statuses.push({
        repo: changeRepo(change),
        sha,
        context: status.context,
        state: status.state,
        description: status.description,
        creator: login,
      });
    },
    seedCiRun(change: ChangeRef, run: SeedCiRun): void {
      gh.ciRuns.push({
        repo: changeRepo(change),
        id: run.id,
        runNumber: run.id,
        headSha: run.headSha,
        status: run.status,
        attempt: run.attempt,
        jobs: run.jobs.map((j) => ({ name: j.name, status: j.status, conclusion: j.conclusion, runner_name: j.runnerName, steps: j.steps })),
        ...(run.earlierJobs !== undefined ? { earlierJobs: run.earlierJobs.map((j) => ({ name: j.name, status: j.status, conclusion: j.conclusion, runner_name: j.runnerName, steps: j.steps })) } : {}),
        ...(run.workflow !== undefined ? { workflow: run.workflow } : {}),
        ...(run.event !== undefined ? { event: run.event } : {}),
        ...(run.conclusion !== undefined ? { conclusion: run.conclusion } : {}),
        ...(run.branch !== undefined ? { headBranch: run.branch } : {}),
        ...(run.fork === true ? { headRepo: "mallory/App" } : {}),
        ...(run.headRepoGone === true ? { headRepo: null } : {}),
      });
    },
    seedArtifact(_at, runId, artifact): ArtifactSource {
      const { id, name, expired, pieces, fails } = artifact;
      const file = serve(artifact);
      served.set(`/${id}`, file);
      gh.artifacts.push({
        runId,
        id,
        name,
        size: pieces.reduce((sum, p) => sum + p.byteLength, 0),
        expired: expired === true,
        location: `https://artifacts.example/${id}?sig=${fails?.text ?? "none"}`,
      });
      return file.source;
    },
    seedJob(change, { headSha, steps, pieces, holdBack, fails, ...job }): ArtifactSource {
      const file = serve({ pieces, holdBack, fails });
      served.set(`/log/${job.id}`, file);
      gh.jobs.push({
        ...job,
        repo: changeRepo(change),
        headSha,
        steps: steps.map(({ startedAt, completedAt, ...step }) => ({ ...step, started_at: startedAt, completed_at: completedAt })),
        location: `https://logs.example/log/${job.id}?sig=${fails?.text ?? "none"}`,
      });
      return file.source;
    },
    setDefaultBranch(at, branch): void {
      gh.defaultBranches.set(ticketRepo(at).toLowerCase(), branch);
    },
    protect(at, seed): void {
      const repo = ticketRepo(at).toLowerCase();
      gh.protections.set(repo, protection(gh.defaultBranches.get(repo) ?? "main", seed));
    },
    hideChangesOf(ticket): void {
      gh.failBatched.set(formatTicketRef(ticket).toLowerCase(), "Resource not accessible");
    },
    addReview(change, review): void {
      pullOf(change).reviewHistory?.push(pastReview(review));
    },
    addComment(change, { by, bot, text, at, edited, hidden }): void {
      const comment = gh.addComment(formatChangeRef(change), text, by);
      Object.assign(comment, { type: userType(bot), hidden: hidden === true }, at !== undefined ? { at } : {});
      if (edited !== undefined) Object.assign(comment, { editedBy: edited.by, editedByType: userType(edited.bot), editedAt: edited.at });
    },
    putBranch(at, branch): void {
      const repo = ticketRepo(at).toLowerCase();
      gh.branches.set(repo, new Set([...(gh.branches.get(repo) ?? []), branch]));
    },
    moveHead(change, sha): void {
      pullOf(change).headRefOid = sha;
    },
    titleOf: (change) => pullOf(change).title,
    commentsOf: (change) => gh.issue(formatChangeRef(change)).comments.map((c) => ({ author: c.author, text: c.body, link: c.url })),
    setChecks(change, { checks, more }): void {
      const pull = pullOf(change);
      pull.headChecks = checks.map((c) => ({ __typename: "CheckRun", name: c.name, ...CHECK_RUNS[c.state], detailsUrl: c.url === "" ? null : c.url }));
      pull.headChecksTotal = checks.length + (more === true ? 1 : 0);
    },
    addThread(change, { resolved, path, line, replies = [], moreComments, ...first }): void {
      const id = nextThread;
      const pull = pullOf(change);
      const seeds = [first, ...replies];
      // One more than the 100 GitHub gives in one read.
      while (moreComments === true && seeds.length < 101) seeds.push({ text: "more", by: first.by });
      const comments = seeds.map((c): FakeThreadComment => ({ id: String(nextThread++), author: c.by, type: userType(c.bot), body: c.text, ...(c.at !== undefined ? { at: c.at } : {}) }));
      pull.threads = [...(pull.threads ?? []), { id: `PRRT_${id}`, resolved, comments, ...(path !== undefined ? { path } : {}), ...(line !== undefined ? { line } : {}) }];
    },
    reruns: () => gh.reruns,
    loseNextAnswer(to): void {
      fault = { to };
    },
    refuseNextWrite(reason): void {
      fault = { refuse: reason };
    },
    skipWaits,
  };
}

/** A world over a FakeCodeHost, or a subclass of it. It has no `skipWaits`: the fake never waits. */
function fakeWorld(host: FakeCodeHost = new FakeCodeHost()): CodeHostWorld {
  return {
    host,
    owner: host.ownerLogin,
    seedTicket: (key) => host.seedTicket(key),
    seedChange: (key, change) => host.seedChange(key, change),
    setStatusAs: (change, sha, login, status) => host.setStatusAs(change, sha, login, status),
    seedCiRun: (change, run) => host.seedCiRun(change, run),
    seedArtifact: (at, runId, artifact) => host.seedArtifact(at, runId, artifact),
    seedJob: (change, job) => host.seedJob(change, job),
    setDefaultBranch: (at, branch) => host.setDefaultBranch(at, branch),
    protect: (at, protection) => host.protect(at, protection),
    hideChangesOf: (ticket) => host.hideChangesOf(ticket),
    addReview: (change, review) => host.addReview(change, review),
    addComment: (change, comment) => host.addComment(change, comment),
    putBranch: (at, branch) => host.putBranch(at, branch),
    moveHead: (change, sha) => host.moveHead(change, sha),
    titleOf: (change) => host.titleOf(change),
    commentsOf: (change) => host.commentsOf(change),
    setChecks: (change, seed) => host.setChecks(change, seed),
    addThread: (change, thread) => host.addThread(change, thread),
    reruns: () => host.reruns(),
    loseNextAnswer: (to) => host.loseNextAnswer(to),
    refuseNextWrite: (reason) => host.refuseNextWrite(reason),
  };
}

/** A GitHubCodeHost with `around` in place of one method; `call` runs the real one. */
function wrapping(method: keyof CodeHost, around: (call: () => Promise<unknown>) => Promise<unknown>): MakeHost {
  return (client, plain) => {
    const host = githubHost(client, plain);
    const real = (host[method] as (...args: unknown[]) => Promise<unknown>).bind(host);
    Object.defineProperty(host, method, { value: (...args: unknown[]) => around(() => real(...args)) });
    return host;
  };
}

/** A GitHubCodeHost whose `changesClosing` breaks one rule after reading. */
function breaking(change: (pulls: LinkedPull[]) => LinkedPull[]): MakeHost {
  return wrapping("changesClosing", async (call) => change((await call()) as LinkedPull[]));
}

const ApprovesAnyCommit = breaking((pulls) => pulls.map((p) => ({ ...p, approvedAtHead: true })));
const TrustsStaleChecks = breaking((pulls) => pulls.map((p) => ({ ...p, checks: "success" })));
const OwnerOnEveryStatus = breaking((pulls) => pulls.map((p) => ({ ...p, statuses: p.statuses.map((s) => ({ ...s, creator: "owner" })) })));
const OwnerOnEveryChange = breaking((pulls) => pulls.map((p) => ({ ...p, author: "owner" })));
const ClosedFirst = breaking((pulls) => [...pulls].reverse());
const TrustsStaleStatuses = breaking((pulls) =>
  pulls.map((p) => ({
    ...p,
    statuses: p.statuses.length === 0 ? [{ context: "klyro/review", state: "success", creator: "owner", description: "ok" }] : p.statuses,
  })),
);
const SomebodyElsesStatus = breaking((pulls) => pulls.map((p) => ({ ...p, statuses: p.statuses.map((s) => ({ ...s, creator: "mallory" })) })));

class MergesAnyHead extends GitHubCodeHost {
  override async merge(change: ChangeRef): Promise<void> {
    return super.merge(change, (await this.readChange(change)).headSha);
  }
}

class StatusOnTheHead extends GitHubCodeHost {
  override async setStatus(...[change, , status]: Parameters<CodeHost["setStatus"]>): Promise<void> {
    return super.setStatus(change, (await this.readChange(change)).headSha, status);
  }
}

class TitleEditWritesBody extends GitHubCodeHost {
  override editChange(...[change, edit]: Parameters<CodeHost["editChange"]>): Promise<void> {
    return super.editChange(change, { body: "", ...edit });
  }
}

class OpensReady extends GitHubCodeHost {
  override async openDraftChange(...args: Parameters<CodeHost["openDraftChange"]>): Promise<ChangeRef> {
    const ref = await super.openDraftChange(...args);
    await this.markChangeReady(ref);
    return ref;
  }
}

class ReplyResolves extends GitHubCodeHost {
  override async replyToThreadOnce(...[change, commentId, body]: Parameters<CodeHost["replyToThreadOnce"]>): Promise<string | undefined> {
    const link = await super.replyToThreadOnce(change, commentId, body);
    const { threads } = await this.reviewThreads(change);
    for (const t of threads) if (t.comments[0]?.id === commentId) await this.resolveThreadOnce(change, t.id);
    return link;
  }
}

class OtherCommitsRuns extends GitHubCodeHost {
  override async headRuns(...[change, headSha]: Parameters<GitHubCodeHost["headRuns"]>): ReturnType<GitHubCodeHost["headRuns"]> {
    return [...(await super.headRuns(change, headSha)), ...(await super.headRuns(change, "b".repeat(40)))];
  }
}

/** Lists the changes from a branch, with the closed ones or those of forks too. */
function listing(also: "closed" | "forks"): MakeHost {
  return (client) => {
    const host = new GitHubCodeHost(client);
    host.openChangesFrom = async (_at, branch) => {
      const { data } = await client.rest.pulls.list({ owner: "Zed", repo: "App", state: also === "closed" ? "all" : "open", per_page: 100 });
      return data
        .filter((p) => p.head.ref === branch && (also === "forks" || p.head.repo.id === p.base.repo.id))
        .map((p) => ({ ref: parseChangeRef(`Zed/App#${p.number}`), author: p.user?.login ?? "", draft: p.draft === true, defaultBranch: p.base.repo.default_branch }));
    };
    return host;
  };
}

/** Changes what `openChanges` read. */
function openRead(change: (read: OpenChangesRead) => OpenChangesRead): MakeHost {
  return wrapping("openChanges", async (call) => change((await call()) as OpenChangesRead));
}

/** Changes what `changeChecks` read. */
function checksRead(change: (read: Awaited<ReturnType<CodeHost["changeChecks"]>>) => Awaited<ReturnType<CodeHost["changeChecks"]>>): MakeHost {
  return wrapping("changeChecks", async (call) => change((await call()) as Awaited<ReturnType<CodeHost["changeChecks"]>>));
}

/** Runs `instead` when the call fails with a lost answer, or with a refusal. */
function onFailure(kind: "lost" | "refused", instead: (call: () => Promise<unknown>, error: Error) => Promise<unknown>) {
  return async (call: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await call();
    } catch (error) {
      if (error instanceof ChangeWriteUnconfirmedError !== (kind === "lost")) throw error;
      return instead(call, error as Error);
    }
  };
}

/** A GitHubCodeHost that notes in `called` each method called on it from outside. */
function recording(called: Set<string>): MakeHost {
  return (client, plain) =>
    new Proxy<CodeHost>(githubHost(client, plain), {
      get(target, name) {
        const value: unknown = Reflect.get(target, name, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]): unknown => {
          called.add(String(name));
          return Reflect.apply(value, target, args);
        };
      },
    });
}

type Read<M extends keyof CodeHost> = NonNullable<CodeHost[M]> extends (...args: never[]) => Promise<infer R> ? R : never;

/** A GitHubCodeHost that changes what one of its reads of a change gives. */
function misreading<M extends "readReview" | "findingThreads" | "changeVerdicts" | "changeComments">(
  method: M,
  change: (read: Read<M>, host: CodeHost, ref: ChangeRef) => Read<M> | Promise<Read<M>>,
): MakeHost {
  return (client, plain) => {
    const host = githubHost(client, plain);
    const real = host[method].bind(host) as (ref: ChangeRef) => Promise<Read<M>>;
    Object.defineProperty(host, method, { value: async (ref: ChangeRef) => change(await real(ref), host, ref) });
    return host;
  };
}

/** `authorCommentedAt` from the comments `pick` chooses, given oldest first. */
const commentedAt = (pick: (times: Array<{ author: string; at: string }>, author: string) => { at: string } | undefined) =>
  misreading("readReview", async ({ authorCommentedAt: _authorCommentedAt, ...read }, host, ref) => {
    const { comments, author } = await host.findingThreads(ref);
    const picked = pick([...comments], author);
    return { ...read, ...(picked !== undefined ? { authorCommentedAt: picked.at } : {}) };
  });

const everyAuthor = (bot: boolean) =>
  misreading("findingThreads", (read) => ({
    ...read,
    changesReviews: read.changesReviews.map((r) => ({ ...r, bot })),
    threads: read.threads.map((t) => ({ ...t, comments: t.comments.map((c) => ({ ...c, bot })) })),
    comments: read.comments.map((c) => ({ ...c, bot })),
  }));

const REVIEW_MUTATIONS: readonly Mutation[] = [
  {
    broken: "readReview lists the author's own review",
    make: misreading("readReview", (read) => ({ ...read, reviews: [...read.reviews, { id: "PRR_own", state: "COMMENTED", author: "Mallory", commit: "a".repeat(40) }] })),
    fails: "readReview: every review but the author's, oldest first",
  },
  {
    broken: "readReview leaves out reviews that only comment",
    make: misreading("readReview", (read) => ({ ...read, reviews: read.reviews.filter((r) => r.state !== "COMMENTED") })),
    fails: "readReview: every review but the author's, oldest first",
  },
  {
    broken: "readReview lists the newest review first",
    make: misreading("readReview", (read) => ({ ...read, reviews: [...read.reviews].reverse() })),
    fails: "readReview: every review but the author's, oldest first",
  },
  {
    broken: "readReview trusts checks on a stale head",
    make: misreading("readReview", async (read, host, ref) => ({ ...read, checks: (await host.changeChecks(ref)).stale ? "success" : read.checks })),
    fails: "readReview: stale head",
  },
  { broken: "readReview takes anybody's comment for the author's", make: commentedAt((comments) => comments.at(-1)), fails: "readReview: the author's newest comment" },
  { broken: "readReview gives the author's oldest comment", make: commentedAt((comments, author) => comments.find((c) => c.author === author)), fails: "readReview: the author's newest comment" },
  {
    broken: "readReview gives anybody's comment as a reviewer's",
    make: misreading("readReview", async (read, host, ref) => ({
      ...read,
      reviewerComments: (await host.changeComments(ref)).comments.map((c) => ({ id: c.id, author: c.author, at: c.at })),
    })),
    fails: "readReview: the comments of reviewers with write access",
  },
  {
    broken: "readReview gives no reviewer's comment",
    make: misreading("readReview", (read) => ({ ...read, reviewerComments: [] })),
    fails: "readReview: the comments of reviewers with write access",
  },
  {
    broken: "readReview gives new review ids on every read",
    make: (client, plain) => {
      let reads = 0;
      return misreading("readReview", (read) => {
        reads += 1;
        return { ...read, reviews: read.reviews.map((r) => ({ ...r, id: `${r.id}_${reads}` })) };
      })(client, plain);
    },
    fails: "readReview: a review keeps its id",
  },
  ...["findingThreads: threads", "findingThreads: conversation", "findingThreads: reviews that ask for changes"].flatMap((fails): Mutation[] => [
    { broken: "findingThreads calls every author a bot", make: everyAuthor(true), fails },
    { broken: "findingThreads calls no author a bot", make: everyAuthor(false), fails },
  ]),
  {
    broken: "findingThreads takes a comment for a change request",
    make: misreading("findingThreads", async (read, host, ref) => {
      const comments = (await host.readReview(ref)).reviews.filter((r) => r.state === "COMMENTED");
      return { ...read, changesReviews: [...read.changesReviews, ...comments.map((r) => ({ author: r.author, bot: false, commit: r.commit, at: r.submittedAt ?? "" }))] };
    }),
    fails: "findingThreads: reviews that ask for changes",
  },
  {
    broken: "findingThreads leaves the dismissed reviews out",
    make: misreading("findingThreads", (read) => ({ ...read, changesOrDismissed: read.changesReviews })),
    fails: "findingThreads: reviews that ask for changes",
  },
  {
    broken: "findingThreads gives the time of a commit that is not the head",
    make: misreading("findingThreads", (read) => ({ headCommittedAt: "2026-12-01T10:01:00Z", ...read })),
    fails: "findingThreads: stale head",
  },
  {
    broken: "findingThreads gives a cut thread",
    make: misreading("findingThreads", async (read, host, ref) => ({ ...read, threads: (await host.reviewThreads(ref)).threads })),
    fails: "findingThreads: a thread with more comments than the host gives",
  },
  {
    broken: "findingThreads leaves out who edited a comment",
    make: misreading("findingThreads", (read) => ({ ...read, comments: read.comments.map(({ author, bot, body, at }) => ({ author, bot, body, at })) })),
    fails: "findingThreads: conversation",
  },
  {
    broken: "findingThreads does not say that older comments were left out",
    make: misreading("findingThreads", (read) => ({ ...read, moreComments: false })),
    fails: "findingThreads: conversation",
  },
  {
    broken: "findingThreads always lets the owner merge past the rules",
    make: misreading("findingThreads", (read) => ({ ...read, viewerMayBypassRules: true })),
    fails: "findingThreads: author, head and its time",
  },
  {
    broken: "findingThreads gives other ids than reviewThreads",
    make: misreading("findingThreads", (read) => ({ ...read, threads: read.threads.map((t) => ({ ...t, id: `${t.id}_2` })) })),
    fails: "findingThreads: threads",
  },
];

class LastRulesApprovals extends GitHubCodeHost {
  constructor(private readonly api: GitHubClient) {
    super(api);
  }

  override async branchProtection(owner: string, repo: string): ReturnType<CodeHost["branchProtection"]> {
    const read = await super.branchProtection(owner, repo);
    // The world serves the second rule as classic protection.
    const { data } = await this.api.request("GET /repos/{owner}/{repo}/branches/{branch}/protection", { owner, repo, branch: read.branch });
    return { ...read, approvals: data.required_pull_request_reviews?.required_approving_review_count ?? 0 };
  }
}

function protectionRead(change: (read: Read<"branchProtection">) => Read<"branchProtection">): MakeHost {
  return wrapping("branchProtection", async (call) => change((await call()) as Read<"branchProtection">));
}

/** Changes what `changesClosingEach` gives. */
function closingEach(change: (results: Array<PromiseSettledResult<ListedChange[]>>) => Array<PromiseSettledResult<ListedChange[]>>): MakeHost {
  return wrapping("changesClosingEach", async (call) => change((await call()) as Array<PromiseSettledResult<ListedChange[]>>));
}

const LIST_MUTATIONS: readonly Mutation[] = [
  { broken: "branchProtection gives the approvals of the last rule", make: (c) => new LastRulesApprovals(c), fails: "branchProtection: the most approvals of two rules" },
  { broken: "branchProtection names nobody who may skip a rule", make: protectionRead(({ bypass: _bypass, ...read }) => read), fails: "branchProtection: who may skip a rule" },
  {
    broken: "branchProtection does not mention the part it could not read",
    make: protectionRead(({ classicUnreadable: _classicUnreadable, ...read }) => read),
    fails: "branchProtection: a part that cannot be read",
  },
  {
    broken: "branchProtection fails as a whole when a part cannot be read",
    make: protectionRead((read) => {
      if (read.classicUnreadable !== undefined) throw new Error(read.classicUnreadable);
      return read;
    }),
    fails: "branchProtection: a part that cannot be read",
  },
  {
    broken: "branchProtection takes signed commits it does not know about for not required",
    make: protectionRead((read) => ({ ...read, signatures: read.signatures === "not-known" ? "not-required" : read.signatures })),
    fails: "branchProtection: not known whether signed commits are required",
  },
  { broken: "changesClosingEach gives the results in another order", make: closingEach((results) => [...results].reverse()), fails: "changesClosingEach" },
  {
    broken: "changesClosingEach leaves out a ticket it could not read",
    make: closingEach((results) => results.filter((r) => r.status === "fulfilled")),
    fails: "changesClosingEach: a ticket that cannot be read",
  },
  {
    broken: "changesClosingEach is rejected when one ticket cannot be read",
    make: closingEach((results) => {
      for (const r of results) if (r.status === "rejected") throw r.reason;
      return results;
    }),
    fails: "changesClosingEach: a ticket that cannot be read",
  },
  {
    broken: "changesClosingEach lists closed changes first",
    make: closingEach((results) => results.map((r) => (r.status === "fulfilled" ? { ...r, value: [...r.value].reverse() } : r))),
    fails: "changesClosingEach",
  },
];

/** Gives the newest run on the default branch that `counts`, of any workflow and event. */
function newestRun(counts: (run: { event: string; workflow_id: number }) => boolean): MakeHost {
  return (client, plain) => {
    const host = githubHost(client, plain);
    host.defaultBranchCi = async () => {
      const at = { owner: "Zed", repo: "App" };
      const { data: info } = await client.rest.repos.get(at);
      const { data } = await client.rest.actions.listWorkflowRunsForRepo({ ...at, per_page: 100 });
      const run = data.workflow_runs.filter((r) => r.head_branch === info.default_branch && counts(r)).sort((a, b) => b.run_number - a.run_number)[0];
      if (run === undefined) return undefined;
      return { id: run.id, status: run.status ?? "", attempt: run.run_attempt ?? 1, url: run.html_url, jobs: [], branch: info.default_branch, headSha: run.head_sha };
    };
    return host;
  };
}

/** Lists the runs on a branch that `counts`, of any workflow and event. */
function runsOf(counts: (run: { event: string; workflow_id: number; head_branch: string | null }) => boolean): MakeHost {
  return (client, plain) => {
    const host = githubHost(client, plain);
    host.pushRuns = async (repo, _branch, signal) => {
      const [owner = "", name = ""] = repo.split("/");
      signal.throwIfAborted();
      const { data } = await client.rest.actions.listWorkflowRunsForRepo({ owner, repo: name, per_page: 100 });
      return data.workflow_runs
        .filter(counts)
        .sort((a, b) => b.run_number - a.run_number)
        .map((r) => ({ id: r.id, headSha: r.head_sha, runNumber: r.run_number, status: r.status ?? "", conclusion: r.conclusion }));
    };
    return host;
  };
}

/** Lists the jobs of every attempt of a run. */
const EveryAttempt: MakeHost = (client, plain) => {
  const host = githubHost(client, plain);
  host.runJobs = async (_repo, runId, signal) => {
    signal.throwIfAborted();
    const { data } = await client.rest.actions.listJobsForWorkflowRun({ owner: "Zed", repo: "App", run_id: runId, filter: "all" });
    return data.jobs.map((j) => ({ name: j.name, status: j.status, conclusion: j.conclusion, runnerName: j.runner_name, steps: j.steps?.length ?? 0, url: j.html_url ?? "" }));
  };
  return host;
};

/** Reads a run's artifacts with other rules than the interface's. */
function artifactsRead(per: { name?: string; pages: "all" | "first" }, keep: (name: string) => boolean): MakeHost {
  return (client, plain) => {
    const host = githubHost(client, plain);
    host.ciArtifacts = async (_at, runId) => {
      const params = { owner: "Zed", repo: "App", run_id: runId, per_page: 100, ...(per.name !== undefined ? { name: per.name } : {}) };
      const list = client.rest.actions.listWorkflowRunArtifacts;
      const artifacts = per.pages === "all" ? await client.paginate(list, params) : (await list(params)).data.artifacts;
      return artifacts.filter((a) => keep(a.name)).map((a) => ({ id: a.id, name: a.name, bytes: a.size_in_bytes, expired: a.expired }));
    };
    return host;
  };
}

/** The download of an artifact or a log, whichever ref it takes. */
type AnyDownload = (at: never, id: number, limits: DownloadLimits) => Promise<readonly Uint8Array[]>;
type DownloadMethod = (typeof DOWNLOADS)[number];

/** Puts `instead` in place of the host's `method`; `real` runs its own. */
function replaceDownload<H extends CodeHost>(host: H, method: DownloadMethod, instead: (real: AnyDownload, ...args: Parameters<AnyDownload>) => Promise<readonly Uint8Array[]>): H {
  const real = (host[method] as AnyDownload).bind(host);
  Object.defineProperty(host, method, { value: (...args: Parameters<AnyDownload>) => instead(real, ...args) });
  return host;
}

type DownloadMutation = (method: DownloadMethod) => MakeHost;

const downloading =
  (instead: Parameters<typeof replaceDownload>[2]): DownloadMutation =>
  (method) =>
  (client, plain) =>
    replaceDownload(githubHost(client, plain), method, instead);

const GivesAnySize = downloading((real, at, id, { signal }) => real(at, id, { maxBytes: Number.POSITIVE_INFINITY, signal }));
const ReadsAllFirst = downloading(async (real, at, id, { maxBytes, signal }) => {
  const pieces = await real(at, id, { maxBytes: Number.POSITIVE_INFINITY, signal });
  if (pieces.reduce((sum, p) => sum + p.byteLength, 0) > maxBytes) throw new ArtifactDownloadError("too large");
  return pieces;
});
const IgnoresSignal = downloading((real, at, id, { maxBytes }) => real(at, id, { maxBytes, signal: new AbortController().signal }));
const NeverSaysGone = downloading((real, ...args) =>
  real(...args).catch((error: Error) => {
    throw new ArtifactDownloadError(error.message);
  }),
);

/** A stream that hands on what `body` gives, and tells `onError` what broke it. */
function watched(body: ReadableStream<Uint8Array>, onPiece: (piece: Uint8Array) => void, onError: (error: unknown) => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) return controller.close();
          onPiece(next.value);
          controller.enqueue(next.value);
        } catch (error) {
          onError(error);
          controller.error(error);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

const GivesWhatItRead: DownloadMutation = (method) => (client, plain) => {
  const read: Uint8Array[] = [];
  const host = githubHost(client, async (input, init) => {
    const { body } = await plain(input, init);
    return new Response(body === null ? null : watched(body, (piece) => read.push(piece), () => {}));
  });
  return replaceDownload(host, method, (real, at, id, limits) =>
    real(at, id, limits).catch((error: unknown) => {
      if (limits.signal.aborted) return read;
      throw error;
    }),
  );
};

/** Its download error repeats what the host answered, or the error that broke the download. */
const RepeatsTheHost: DownloadMutation = (method) => (client, plain) => {
  let said = "";
  const note = (error: unknown) => {
    said = String(error);
  };
  const host = githubHost(client, async (input, init) => {
    const response = await plain(input, init).catch((error: unknown) => {
      note(error);
      throw error;
    });
    if (response.status !== 200) note(await response.clone().text());
    return response.body === null ? response : new Response(watched(response.body, () => {}, note), { status: response.status });
  });
  return replaceDownload(host, method, (real, ...args) =>
    real(...args).catch((error: ArtifactDownloadError) => {
      throw new ArtifactDownloadError(`${error.message}: ${said}`, { gone: error.gone === true });
    }),
  );
};

const DOWNLOAD_FAILURES: Record<DownloadFailure, string> = { refused: "refused", gone: "gone", "not-started": "fails before the first byte", "broken-off": "breaks off midway" };

const CI_MUTATIONS: readonly Mutation[] = [
  { broken: "defaultBranchCi gives a pull request's run", make: newestRun((r) => r.workflow_id === 1), fails: "defaultBranchCi" },
  { broken: "defaultBranchCi gives another workflow's run", make: newestRun((r) => r.event === "push"), fails: "defaultBranchCi" },
  { broken: "pushRuns gives a run that no push started", make: runsOf((r) => r.workflow_id === 1 && r.head_branch === "trunk"), fails: "pushRuns" },
  { broken: "pushRuns gives another workflow's run", make: runsOf((r) => r.event === "push" && r.head_branch === "trunk"), fails: "pushRuns" },
  { broken: "pushRuns gives another branch's run", make: runsOf((r) => r.event === "push" && r.workflow_id === 1), fails: "pushRuns" },
  { broken: "runJobs gives the jobs of every attempt", make: EveryAttempt, fails: "runJobs" },
  {
    broken: "ciRunSource calls a fork's run the repo's own",
    make: wrapping("ciRunSource", async (call) => {
      const run = (await call()) as Read<"ciRunSource">;
      return run === undefined ? undefined : { ...run, fromOwnRepo: true };
    }),
    fails: "ciRunSource",
  },
  {
    broken: "ciArtifacts leaves out expired ones",
    make: wrapping("ciArtifacts", async (call) => ((await call()) as Read<"ciArtifacts">).filter((a) => !a.expired)),
    fails: "ciArtifacts",
  },
  { broken: "ciArtifacts ignores letter case", make: artifactsRead({ pages: "all" }, (name) => name.toLowerCase() === "report"), fails: "ciArtifacts" },
  { broken: "ciArtifacts gives only the first 100", make: artifactsRead({ name: "report", pages: "first" }, () => true), fails: "ciArtifacts: 101 of one name" },
  ...DOWNLOADS.flatMap((method): Mutation[] => [
    { broken: `${method} gives more than it may`, make: GivesAnySize(method), fails: `${method}: one byte too many` },
    { broken: `${method} reads all and then refuses`, make: ReadsAllFirst(method), fails: `${method}: stops reading once over the limit` },
    { broken: `${method} ignores the signal`, make: IgnoresSignal(method), fails: `${method}: aborted before the call` },
    { broken: `${method} ignores the signal`, make: IgnoresSignal(method), fails: `${method}: aborted after the first piece` },
    { broken: `${method} gives what it read before the abort`, make: GivesWhatItRead(method), fails: `${method}: aborted after the first piece` },
    { broken: `${method} never says that it is gone`, make: NeverSaysGone(method), fails: `${method}: gone` },
    ...Object.values(DOWNLOAD_FAILURES).map((name): Mutation => ({ broken: `${method} repeats the host's text`, make: RepeatsTheHost(method), fails: `${method}: ${name}` })),
  ]),
  {
    broken: "ciJob gives a job of any repo",
    make: (client, plain) => {
      const host = githubHost(client, plain);
      const real = host.ciJob.bind(host);
      host.ciJob = (_change, id) => real(parseChangeRef("Zed/App#110"), id);
      return host;
    },
    fails: "ciJob",
  },
];

type Verdicts = Read<"changeVerdicts">;

const verdicts = (change: (read: Verdicts) => Verdicts): MakeHost => misreading("changeVerdicts", change);

/** Makes the verdicts of one standing count, and judges the head by them too. */
const alsoCounting = (standing: Verdicts["reviews"][number]["standing"]): MakeHost =>
  verdicts((read) => {
    const reviews = read.reviews.map((r) => (r.standing === standing ? { ...r, standing: "counts" as const } : r));
    return { ...read, reviews, approved: reviews.some((r) => r.standing === "counts" && r.verdict === "approved" && r.commit === read.headSha) };
  });

/** Judges the head by the counting reviews alone, with `rule`. */
const approvedBy = (rule: (counting: Verdicts["reviews"], read: Verdicts) => boolean): MakeHost =>
  verdicts((read) => ({ ...read, approved: rule(read.reviews.filter((r) => r.standing === "counts"), read) }));

const VERDICT_MUTATIONS: readonly Mutation[] = [
  { broken: "changeVerdicts counts a reviewer without write access", make: alsoCounting("no-write-access"), fails: "changeVerdicts: reviewers and their standing" },
  { broken: "changeVerdicts counts a reviewer without write access", make: alsoCounting("no-write-access"), fails: "changeVerdicts: approved" },
  { broken: "changeVerdicts counts the author's own verdict", make: alsoCounting("change-author"), fails: "changeVerdicts: reviewers and their standing" },
  {
    broken: "changeVerdicts takes an approval of another commit for one of the head",
    make: approvedBy((counting, { decision }) => decision !== "review_required" && counting.some((r) => r.verdict === "approved") && !counting.some((r) => r.verdict === "changes_requested")),
    fails: "changeVerdicts: approved",
  },
  {
    broken: "changeVerdicts leaves the host's decision out of approved",
    make: approvedBy((counting, { headSha }) => counting.some((r) => r.verdict === "approved" && r.commit === headSha) && !counting.some((r) => r.verdict === "changes_requested")),
    fails: "changeVerdicts: approved",
  },
  {
    broken: "changeVerdicts says not approved where it is not known",
    make: verdicts((read) => ({ ...read, approved: read.approved ?? false })),
    fails: "changeVerdicts: more reviewers with write access than one read takes",
  },
  ...["with write access", "in all"].map((which): Mutation => ({
    broken: "changeVerdicts never says that reviewers are missing",
    make: verdicts((read) => ({ ...read, truncated: false })),
    fails: `changeVerdicts: more reviewers ${which} than one read takes`,
  })),
  {
    broken: "changeVerdicts calls every reviewer a person",
    make: verdicts((read) => ({ ...read, reviews: read.reviews.map((r) => ({ ...r, bot: false })) })),
    fails: "changeVerdicts: reviewers and their standing",
  },
  {
    broken: "changeVerdicts lists the reviewers in reverse order",
    make: verdicts((read) => ({ ...read, reviews: [...read.reviews].reverse() })),
    fails: "changeVerdicts: reviewers and their standing",
  },
];

type Comments = Read<"changeComments">;

const COMMENT_MUTATIONS: readonly Mutation[] = [
  ...["conversation", "reviews with and without a text"].flatMap((which): Mutation[] => {
    const fails = `changeComments: ${which}`;
    const both = (change: <T extends Comments["comments"][number]>(entries: readonly T[]) => T[]) =>
      misreading("changeComments", (read) => ({ ...read, comments: change(read.comments), reviews: change(read.reviews) }));
    return [
      { broken: "changeComments leaves out what the host hides", make: both((entries) => entries.filter((e) => !e.hidden)), fails },
      { broken: "changeComments never says that the host hides one", make: both((entries) => entries.map((e) => ({ ...e, hidden: false }))), fails },
      { broken: "changeComments lists the newest first", make: both((entries) => [...entries].reverse()), fails },
      { broken: "changeComments calls every author a person", make: both((entries) => entries.map((e) => ({ ...e, bot: false }))), fails },
    ];
  }),
  {
    broken: "changeComments gives a review without a text",
    make: misreading("changeComments", async (read, host, ref) => {
      const { reviews } = await host.readReview(ref);
      return { ...read, reviews: reviews.map((r) => ({ id: "1", author: r.author, bot: false, at: r.submittedAt ?? "", url: "", body: "", hidden: false, state: r.state.toLowerCase() })) };
    }),
    fails: "changeComments: reviews with and without a text",
  },
];

/** The optional methods of `CodeHost`, and the hooks of a world that belong to them. */
const OPTIONAL_METHODS = ["ciJobs", "defaultBranchCi", "rerunFailedJobs", "headRuns", "rerunFailedJobsOnce", "ciRunSource", "ciArtifacts", "downloadCiArtifact", "ciJob", "ciJobLog", "pushRuns", "runJobs", "openFilesChange"] as const;
const OPTIONAL_HOOKS = ["seedCiRun", "seedArtifact", "seedJob", "reruns"] as const;

/** One broken host, and the case it fails. */
interface Mutation {
  readonly broken: string;
  readonly make: MakeHost;
  readonly fails: string;
}

const PLAIN_METHODS = ["writeChangeBody", "commentOnChange", "setStatus", "merge", "rerunFailedJobs"] as const;
const ONCE_METHODS = ["openDraftChange", "editChange", "markChangeReady", "commentOnChangeOnce", "replyToThreadOnce", "resolveThreadOnce", "rerunFailedJobsOnce"] as const;

/** What a method that hides its failure resolves with. */
const hidden = (method: string) => async () => (method === "openDraftChange" ? parseChangeRef("Zed/App#999") : undefined);

const resolvesRefused = (method: keyof CodeHost): Mutation => ({
  broken: `${method} resolves after a refusal`,
  make: wrapping(method, onFailure("refused", hidden(method))),
  fails: `${method}: refused`,
});

const FAILURE_MUTATIONS: readonly Mutation[] = [
  ...PLAIN_METHODS.map(resolvesRefused),
  ...ONCE_METHODS.flatMap((method): Mutation[] => [
    { broken: `${method} tries again after a lost answer`, make: wrapping(method, onFailure("lost", (call) => call())), fails: `${method}: lost answer` },
    { broken: `${method} resolves after a lost answer`, make: wrapping(method, onFailure("lost", hidden(method))), fails: `${method}: lost answer` },
    resolvesRefused(method),
    {
      broken: `${method} calls a refusal unconfirmed`,
      make: wrapping(method, onFailure("refused", (_call, error) => Promise.reject(new ChangeWriteUnconfirmedError(error.message)))),
      fails: `${method}: refused`,
    },
  ]),
];

/** A host whose `openFilesChange` hides the errors `which` picks, and no other. */
const hidingFiles = (which: (error: unknown) => boolean): MakeHost =>
  wrapping("openFilesChange", (call) =>
    call().catch((error: unknown) => {
      if (!which(error)) throw error;
      return hidden("openDraftChange")();
    }),
  );
/** GitHub's own refusal, which is none of the errors that have a class. */
const isRefusal = (error: unknown): boolean => ![BaseMovedError, BranchExistsError, ChangeWriteUnconfirmedError].some((known) => error instanceof known);

const FILES_MUTATIONS: readonly Mutation[] = [
  {
    broken: "openFilesChange opens a draft",
    make: (client) => {
      const create = client.rest.pulls.create;
      Object.defineProperty(client.rest.pulls, "create", { value: (params: object) => create({ ...params, draft: true } as Parameters<typeof create>[0]) });
      return new GitHubCodeHost(client);
    },
    fails: "openFilesChange",
  },
  { broken: "openFilesChange tries again after a lost answer", make: wrapping("openFilesChange", onFailure("lost", (call) => call())), fails: "openFilesChange: lost answer to the branch" },
  { broken: "openFilesChange resolves after a lost answer", make: wrapping("openFilesChange", onFailure("lost", hidden("openDraftChange"))), fails: "openFilesChange: lost answer to the change" },
  { broken: "openFilesChange resolves after a refusal", make: hidingFiles(isRefusal), fails: "openFilesChange: refused" },
  { broken: "openFilesChange resolves when the branch is there", make: hidingFiles((error) => error instanceof BranchExistsError), fails: "openFilesChange: the branch is there" },
  { broken: "openFilesChange resolves when the base moved", make: hidingFiles((error) => error instanceof BaseMovedError), fails: "openFilesChange: the base moved" },
  {
    broken: "openFilesChange ignores the signal",
    make: (client, plain) => {
      const host = githubHost(client, plain);
      const real = host.openFilesChange.bind(host);
      host.openFilesChange = (repo, change) => real(repo, change, new AbortController().signal);
      return host;
    },
    fails: "openFilesChange: aborted",
  },
];

type FakeDownload = Parameters<FakeCodeHost["downloadCiArtifact"]>;

/** Sends a comment again when its answer was lost. */
class CommentsAgain extends FakeCodeHost {
  override async commentOnChangeOnce(change: ChangeRef, body: string): Promise<string | undefined> {
    return super.commentOnChangeOnce(change, body).catch((error: unknown) => {
      if (!(error instanceof ChangeWriteUnconfirmedError)) throw error;
      return super.commentOnChangeOnce(change, body);
    });
  }
}

/** Reads on after an abort. */
class ReadsPastAbort extends FakeCodeHost {
  override downloadCiArtifact(...[at, id, { maxBytes }]: FakeDownload): Promise<readonly Uint8Array[]> {
    return super.downloadCiArtifact(at, id, { maxBytes, signal: new AbortController().signal });
  }
}

/** Reads an artifact to its end before it looks at the limit. */
class ReadsWholeArtifact extends FakeCodeHost {
  override async downloadCiArtifact(...[at, id, { maxBytes, signal }]: FakeDownload): Promise<readonly Uint8Array[]> {
    const pieces = await super.downloadCiArtifact(at, id, { maxBytes: Number.POSITIVE_INFINITY, signal });
    if (pieces.reduce((sum, p) => sum + p.byteLength, 0) > maxBytes) throw new ArtifactDownloadError("too large");
    return pieces;
  }
}

/** Its download error repeats what the host's side said. */
class RepeatsItsHost extends FakeCodeHost {
  private said = "";

  protected override openArtifact(at: TicketRef, artifactId: number): AsyncGenerator<Uint8Array, void> | undefined {
    const served = super.openArtifact(at, artifactId);
    if (served === undefined) return undefined;
    const next = served.next.bind(served);
    served.next = () =>
      next().catch((error: unknown) => {
        this.said = String(error);
        throw error;
      });
    return served;
  }

  override async downloadCiArtifact(...args: FakeDownload): Promise<readonly Uint8Array[]> {
    return super.downloadCiArtifact(...args).catch((error: ArtifactDownloadError) => {
      throw new ArtifactDownloadError(`${error.message}: ${this.said}`, { gone: error.gone === true });
    });
  }
}

describe("GitHub's requests for a change made from files", () => {
  const PARENT = "a".repeat(40);
  const FILES = [{ path: "package.json", text: '{ "version": "1.4.0" }\n' }, { path: "changes/version-1.4.0.md", text: "Ünïcode — kept.\n" }];
  const CHANGE = { parent: PARENT, branch: "version-1.4.0", base: "main", files: FILES, message: "chore: message", title: "chore: title", body: "Body." };
  const [BASE, LOOK, TREE, COMMIT, REF, PULL] = ["GET /branches/main", "GET /branches/version-1.4.0", "POST /git/trees", "POST /git/commits", "POST /git/refs", "POST /pulls"];

  function setup() {
    const gh = new FakeGitHub();
    gh.branches.set("o/r", new Set(["main"]));
    // The client's own retries and rate limit waits stay on, so that a repeated request would show.
    const host = new GitHubCodeHost(createGitHubClient({ outgoing: undefined, token: "fake-test-token", fetch: gh.fetch, throttle: false, onWarn: () => {} }));
    const limit = new AbortController();
    const open = () => host.openFilesChange("o/r", CHANGE, limit.signal);
    const sent = () => gh.requests.map((r) => `${r.method} ${r.path.replace("/repos/o/r", "")}`);
    const answer = (status: number, message: string) => new Response(JSON.stringify({ message }), { status, headers: { "content-type": "application/json", ...(status === 403 ? { "retry-after": "0" } : {}) } });
    /** Answers one request, by its method and the end of its path. */
    const on = (request: string, then: () => Response | Promise<Response | undefined> | undefined) => {
      gh.intercept = (method, path) => (`${method} ${path.replace("/repos/o/r", "")}` === request ? then() : undefined);
    };
    return { gh, limit, open, sent, on, answer };
  }

  it("are two reads, then the tree, the commit, the branch and the pull request, once each", async () => {
    const s = setup();
    expect(formatChangeRef(await s.open())).toBe("o/r#1");
    expect(s.sent()).toEqual([BASE, LOOK, TREE, COMMIT, REF, PULL]);
    const [sha, commit] = [...s.gh.commits][0] ?? [];
    // No author is named, and the texts are sent as they are.
    expect(commit).toEqual({ parents: [PARENT], message: "chore: message", files: FILES.map(({ path, text }) => ({ path, mode: "100644", type: "blob", content: text })) });
    expect(s.gh.requests.map((r) => r.body).slice(2)).toEqual([
      expect.objectContaining({ base_tree: `tree-of-${PARENT}` }),
      { message: "chore: message", tree: expect.any(String), parents: [PARENT] },
      { ref: "refs/heads/version-1.4.0", sha },
      { head: "version-1.4.0", base: "main", title: "chore: title", body: "Body.", draft: false },
    ]);
  });

  it.each([
    [TREE, 500], [TREE, 403], [COMMIT, 500], [COMMIT, 403], [REF, 502], [REF, 403], [PULL, 502], [PULL, 403],
  ])("send %s once when GitHub answers %i, and no write after it", async (request, status) => {
    const s = setup();
    s.on(request, () => s.answer(status, "You have exceeded a secondary rate limit"));
    const error: unknown = await s.open().catch((e: unknown) => e);
    expect(error instanceof ChangeWriteUnconfirmedError).toBe(status >= 500 && (request === REF || request === PULL));
    const writes = s.sent().filter((line) => line.startsWith("POST"));
    expect(writes).toEqual([TREE, COMMIT, REF, PULL].slice(0, [TREE, COMMIT, REF, PULL].indexOf(request) + 1));
    expect(s.gh.branches.get("o/r")?.has("version-1.4.0")).toBe(request === PULL);
    expect(s.gh.pulls).toEqual([]);
  });

  it("look at the branch once more when GitHub refuses it", async () => {
    const taken = setup();
    taken.on(REF, () => {
      taken.gh.branches.get("o/r")?.add("version-1.4.0");
      return undefined;
    });
    await expect(taken.open()).rejects.toBeInstanceOf(BranchExistsError);
    expect(taken.sent()).toEqual([BASE, LOOK, TREE, COMMIT, REF, LOOK]);

    const refused = setup();
    refused.on(REF, () => refused.answer(422, "a rule forbids it"));
    await expect(refused.open()).rejects.toThrow("a rule forbids it");
    expect(refused.sent()).toEqual([BASE, LOOK, TREE, COMMIT, REF, LOOK]);
  });

  it("stop before the first write when the base is elsewhere or gone, or the branch is there", async () => {
    const moved = setup();
    moved.gh.branches.get("o/r")?.add("version-1.4.0");
    moved.gh.branchHeads.set("o/r:main", "b".repeat(40));
    await expect(moved.open()).rejects.toBeInstanceOf(BaseMovedError);
    expect(moved.sent()).toEqual([BASE]);

    const gone = setup();
    gone.gh.branches.get("o/r")?.delete("main");
    await expect(gone.open()).rejects.toBeInstanceOf(BranchNotFoundError);
    expect(gone.sent()).toEqual([BASE]);

    const there = setup();
    there.gh.branches.get("o/r")?.add("version-1.4.0");
    await expect(there.open()).rejects.toBeInstanceOf(BranchExistsError);
    expect(there.sent()).toEqual([BASE, LOOK]);
  });

  it.each([BASE, LOOK, TREE, COMMIT, REF, PULL])("end with the signal: none follows %s when it fires there", async (request) => {
    const s = setup();
    s.on(request, () => {
      s.limit.abort();
      return undefined;
    });
    const done = s.open().then(() => "opened", () => "failed");
    // Only a request that was sent already may still have worked.
    expect(await done).toBe(request === PULL ? "opened" : "failed");
    const all = [BASE, LOOK, TREE, COMMIT, REF, PULL];
    expect(s.sent()).toEqual(all.slice(0, all.indexOf(request) + 1));
  });
});

describe("with the network off", () => {
  /** The delays of 500 ms or more a real timer was asked for. */
  const slowTimers: number[] = [];

  beforeAll(() => {
    const realSetTimeout = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", (run: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
      if (delay >= 500) {
        slowTimers.push(delay);
        throw new Error(`the code host contract set a real timer of ${delay} ms`);
      }
      return realSetTimeout(run, delay, ...args);
    });
    vi.stubGlobal("fetch", () => {
      throw new Error("the code host contract reached the network");
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  // Cleared before it fails, so that one slow case does not fail the next. A caught error cannot hide a timer.
  afterEach(() => {
    expect(slowTimers.splice(0), "real timers of 500 ms or more").toEqual([]);
  });

  it("no real timer of 500 ms or more", () => {
    expect(() => setTimeout(() => {}, 500)).toThrow("the code host contract set a real timer of 500 ms");
    expect(slowTimers.splice(0)).toEqual([500]);
    expect(() => clearTimeout(setTimeout(() => {}, 0))).not.toThrow();
    expect(slowTimers).toEqual([]);
  });

  it("skipping waits puts the timers back, also when the call fails", async () => {
    const before = globalThis.setTimeout;
    const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 5_000));
    await expect(skipWaits(() => pause().then(() => "done"))).resolves.toBe("done");
    await expect(skipWaits(() => pause().then(() => Promise.reject(new Error("failed"))))).rejects.toThrow("failed");
    expect(vi.isFakeTimers()).toBe(false);
    expect(globalThis.setTimeout).toBe(before);
  });

  it("the network is off", () => {
    expect(() => fetch("https://api.github.com/")).toThrow("the code host contract reached the network");
  });

  it("has at least 104 cases, with distinct names", () => {
    expect(CODEHOST_CASES.length).toBeGreaterThanOrEqual(104);
    expect(new Set(CODEHOST_CASES.map((c) => c.name)).size).toBe(CODEHOST_CASES.length);
  });

  codeHostContract("GitHubCodeHost", () => githubWorld());
  codeHostContract("FakeCodeHost", () => fakeWorld());

  it("every case resolves on a host without the optional methods, in a world without their hooks", async () => {
    for (const c of CODEHOST_CASES) {
      const world = githubWorld((client, plain) => {
        const host = githubHost(client, plain);
        for (const method of OPTIONAL_METHODS) Object.defineProperty(host, method, { value: undefined });
        return host;
      });
      for (const hook of OPTIONAL_HOOKS) delete world[hook];
      await expect(c.run(world), c.name).resolves.toBeUndefined();
    }
  });

  it("the GitHub world has every optional method and hook", () => {
    /** The optional methods an interface declares, by its source. */
    const optional = (path: string, name: string) => {
      const body = new RegExp(`^export interface ${name} \\{\\n(.*?)^\\}`, "ms").exec(readFileSync(join(ROOT, path), "utf8"))?.[1] ?? "";
      return [...body.matchAll(/^ {2}(\w+)\?(?=[(<])/gm)].map((m) => m[1] ?? "");
    };
    const world = githubWorld();
    const methods = optional("src/codehost/codehost.ts", "CodeHost");
    expect(methods.sort()).toEqual([...OPTIONAL_METHODS].sort());
    for (const method of OPTIONAL_METHODS) expect(world.host[method], method).toBeTypeOf("function");
    const hooks = optional("test/codehost-contract.ts", "CodeHostWorld");
    expect(hooks.sort()).toEqual([...OPTIONAL_HOOKS, "skipWaits"].sort());
    for (const hook of [...OPTIONAL_HOOKS, "skipWaits"] as const) expect(world[hook], hook).toBeTypeOf("function");
  });

  it("the fake's world has every optional method and hook, and no skipWaits", () => {
    const world = fakeWorld();
    for (const method of OPTIONAL_METHODS) expect(world.host[method], method).toBeTypeOf("function");
    for (const hook of OPTIONAL_HOOKS) expect(world[hook], hook).toBeTypeOf("function");
    expect(world).not.toHaveProperty("skipWaits");
  });

  describe("a broken FakeCodeHost fails its case", () => {
    const mutations: Array<{ broken: string; make: () => FakeCodeHost; fails: string }> = [
      { broken: "commentOnChangeOnce tries again after a lost answer", make: () => new CommentsAgain(), fails: "commentOnChangeOnce: lost answer" },
      { broken: "downloadCiArtifact ignores the signal", make: () => new ReadsPastAbort(), fails: "downloadCiArtifact: aborted after the first piece" },
      { broken: "downloadCiArtifact reads all and then refuses", make: () => new ReadsWholeArtifact(), fails: "downloadCiArtifact: stops reading once over the limit" },
      ...Object.values(DOWNLOAD_FAILURES).map((name) => ({
        broken: "downloadCiArtifact repeats the host's text",
        make: () => new RepeatsItsHost(),
        fails: `downloadCiArtifact: ${name}`,
      })),
    ];
    for (const { broken, make, fails } of mutations) {
      it(`${broken}: "${fails}" fails`, async () => {
        const c = CODEHOST_CASES.find((x) => x.name === fails);
        if (c === undefined) throw new Error(`no case ${fails}`);
        await expect(c.run(fakeWorld(make()))).rejects.toMatchObject({ name: "AssertionError" });
        await expect(c.run(fakeWorld())).resolves.toBeUndefined();
      });
    }
  });

  describe("a broken GitHubCodeHost fails its case", () => {
    const mutations: Mutation[] = [
      { broken: "approves any commit", make: ApprovesAnyCommit, fails: "approval at head" },
      { broken: "trusts checks on a stale head", make: TrustsStaleChecks, fails: "stale head" },
      { broken: "names the owner on every status", make: OwnerOnEveryStatus, fails: "status creator" },
      { broken: "names the owner on every change", make: OwnerOnEveryChange, fails: "change author" },
      { broken: "lists closed changes first", make: ClosedFirst, fails: "open first" },
      { broken: "trusts statuses on a stale head", make: TrustsStaleStatuses, fails: "stale head" },
      { broken: "merges whatever head the change has", make: (c) => new MergesAnyHead(c), fails: "merge: moved head" },
      { broken: "sets a status on the head, not on its commit", make: (c) => new StatusOnTheHead(c), fails: "setStatus: newest per context, on its commit" },
      { broken: "names somebody else on a status it set", make: SomebodyElsesStatus, fails: "setStatus" },
      { broken: "writes the body with a title", make: (c) => new TitleEditWritesBody(c), fails: "editChange: only what it is given" },
      { broken: "opens a ready change", make: (c) => new OpensReady(c), fails: "openDraftChange" },
      { broken: "does nothing for a resolve", make: wrapping("resolveThreadOnce", async () => undefined), fails: "resolveThreadOnce" },
      { broken: "resolves the thread it replies in", make: (c) => new ReplyResolves(c), fails: "replyToThreadOnce" },
      { broken: "lists a closed change from the branch", make: listing("closed"), fails: "openChangesFrom" },
      { broken: "lists a fork's change from the branch", make: listing("forks"), fails: "openChangesFrom" },
      { broken: "lists the oldest open change first", make: openRead((read) => ({ ...read, changes: [...read.changes].reverse() })), fails: "openChanges" },
      { broken: "gives a fork's branch as the repo's own", make: openRead((read) => ({ ...read, changes: read.changes.map((c) => ({ ...c, fork: false })) })), fails: "openChanges" },
      { broken: "reads a fork as the repo itself", make: wrapping("changeOrigin", async (call) => ((read) => read && { ...read, head: "own" })((await call()) as object | undefined)), fails: "changeOrigin" },
      { broken: "does nothing for the triage's mark", make: wrapping("markTriageChange", async () => undefined), fails: "markTriageChange" },
      { broken: "never says that open changes are missing", make: openRead((read) => ({ ...read, truncated: false })), fails: "openChanges: more than it gives" },
      { broken: "lists checks in reverse order", make: checksRead((read) => ({ ...read, checks: [...read.checks].reverse() })), fails: "changeChecks" },
      {
        broken: "lists checks while the head is stale",
        make: checksRead((read) => ({ ...read, checks: read.stale ? [{ name: "unit", state: "success", url: "" }] : read.checks })),
        fails: "changeChecks: stale head",
      },
      { broken: "never says that checks are missing", make: checksRead((read) => ({ ...read, truncated: false })), fails: "changeChecks: more than it gives" },
      { broken: "lists another commit's runs", make: (c) => new OtherCommitsRuns(c), fails: "headRuns" },
      ...FAILURE_MUTATIONS,
      ...REVIEW_MUTATIONS,
      ...LIST_MUTATIONS,
      ...CI_MUTATIONS,
      ...VERDICT_MUTATIONS,
      ...COMMENT_MUTATIONS,
      ...FILES_MUTATIONS,
    ];
    for (const { broken, make, fails } of mutations) {
      it(`${broken}: "${fails}" fails`, async () => {
        const c = CODEHOST_CASES.find((x) => x.name === fails);
        if (c === undefined) throw new Error(`no case ${fails}`);
        await expect(c.run(githubWorld(make))).rejects.toMatchObject({ name: "AssertionError" });
        await expect(c.run(githubWorld())).resolves.toBeUndefined();
      });
    }
  });

  it("docs/providers.md and the suite's top comment list exactly the methods no case calls", async () => {
    const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
    const body = /^export interface CodeHost \{\n(.*?)^\}/ms.exec(read("src/codehost/codehost.ts"))?.[1] ?? "";
    const methods = [...body.matchAll(/^ {2}(\w+)\??\(/gm)].map((m) => m[1] ?? "");
    expect(methods).toEqual(expect.arrayContaining(["owner", "merge", "ciJobs", "resolveThreadOnce"]));

    const called = new Set<string>();
    for (const c of CODEHOST_CASES) await c.run(githubWorld(recording(called)));
    const uncalled = methods.filter((name) => !called.has(name)).sort();
    const listed = (text: string) => {
      const sentence = /It does not cover (.*?) yet\./.exec(text.replace(/\n \* ?|\n/g, " "))?.[1] ?? "";
      return [...sentence.matchAll(/`(\w+)`/g)].map((m) => m[1] ?? "").sort();
    };
    expect(listed(read("docs/providers.md"))).toEqual(uncalled);
    expect(listed(read("test/codehost-contract.ts"))).toEqual(uncalled);
  });

  it("docs/providers.md and the suite's top comment name the in-memory code host and the same rules of the contract's own", () => {
    const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
    const comment = (/^\/\*\*\n(.*?)^ \*\//ms.exec(read("test/codehost-contract.ts"))?.[1] ?? "").replace(/^ \* ?/gm, "");
    /** The names in each point of the list after the sentence on the contract's own rules. */
    const rules = (text: string) => {
      const list = /sets rules that the interface's comments do not say:\n+((?:- .*\n(?: {2}.*\n)*)+)/.exec(text)?.[1] ?? "";
      return list.split(/^- /m).slice(1).map((point) => [...point.matchAll(/`([\w…]+)`/g)].map((m) => m[1]));
    };
    const own = [[], ["…"], ["findingThreads"], ["pending"], ["classicUnreadable"], [], ["changeUrl", "changeRunUrl"]];
    for (const text of [read("docs/providers.md"), comment]) {
      expect(text).toContain("test/fake-codehost.ts");
      expect(rules(text)).toEqual(own);
    }
  });

  it("docs/providers.md names only files that exist", () => {
    const doc = readFileSync(join(ROOT, "docs/providers.md"), "utf8");
    const paths = [...doc.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "").filter((t) => /^(src|test)\/[A-Za-z0-9_./-]+\.ts$/.test(t));
    expect(paths.length).toBeGreaterThanOrEqual(12);
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
    for (const name of ["codeHostContract", "trackerContract", "PROVIDER_IDS", "createCodeHosts", "createTrackers", "repoAccess"]) {
      expect(doc).toContain(name);
    }
    expect(doc).not.toMatch(/\.ts:\d/);
  });
});
