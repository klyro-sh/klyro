import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ArtifactDownloadError, ChangeWriteUnconfirmedError, type CodeHost, type LinkedPull, type ListedChange, SAFE_ID } from "../src/codehost/codehost.js";
import { createGitHubClient, type GitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { changeRepo, changeShortId, formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, ticketRepo, type ChangeRef, type TicketRef } from "../src/refs.js";
import {
  type ArtifactSource,
  CODEHOST_CASES,
  codeHostContract,
  type CodeHostWorld,
  type DownloadFailure,
  type SeedArtifact,
  type SeedChange,
  type SeedCiRun,
  type SeedPastReview,
  type SeedProtection,
  type SeedRule,
} from "./codehost-contract.js";
import { FakeCodeHost } from "./fake-codehost.js";
import { FakeGitHub, type FakeProtection, type FakePull, type FakeReview, type FakeThreadComment } from "./fake-github.js";
import { stripComments } from "./strip-comments.js";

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

/** A served artifact: its source, as a case sees it, and the answer to its download. */
interface Served {
  readonly source: ArtifactSource;
  answer(signal: AbortSignal | null | undefined): Response;
}

/** Serves an artifact's pieces one by one, each only once it is asked for. */
function serve({ pieces, holdBack, fails }: SeedArtifact): Served {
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
          },
        }
      : {}),
  };
}

const userType = (bot: boolean | undefined) => (bot === true ? "Bot" : "User");

const pastReview = (r: SeedPastReview): FakeReview => ({ state: r.state, oid: r.commit, by: r.by, type: userType(r.bot), at: r.at });

/** Builds a code host on the client; `plain` reads the addresses that GitHub redirects a download to. */
type MakeHost = (client: GitHubClient, plain: typeof fetch) => CodeHost;

const githubHost = (client: GitHubClient, plain: typeof fetch) => new GitHubCodeHost(client, undefined, plain);

/** GitHubCodeHost (or what `make` builds on the same client) over FakeGitHub, through the real Octokit client. */
function githubWorld(make: MakeHost = githubHost): CodeHostWorld {
  const gh = new FakeGitHub();
  const served = new Map<number, Served>();
  const plain: typeof globalThis.fetch = async (input, init) => {
    const artifact = served.get(Number(new URL(String(input)).pathname.slice(1)));
    if (artifact === undefined) throw new Error(`no artifact at ${String(input)}`);
    return artifact.answer(init?.signal);
  };
  /** What happens to the next request that writes. */
  let fault: { readonly refuse?: string } | undefined;
  const fetch: typeof gh.fetch = async (input, init) => {
    if (fault === undefined || !writes(input, init)) return gh.fetch(input, init);
    const { refuse } = fault;
    fault = undefined;
    if (refuse !== undefined) return new Response(JSON.stringify({ message: refuse }), { status: 403, headers: { "content-type": "application/json" } });
    await gh.fetch(input, init);
    throw new TypeError("the connection broke");
  };
  const client = createGitHubClient({ token: "fake-test-token", fetch, throttle: false, onWarn: () => {} });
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
        reviewDecision: c.decision === undefined || c.decision === "none" ? null : c.decision.toUpperCase(),
        reviews: (c.reviews ?? []).map((r) => ({ state: r.state, oid: r.commit, by: r.by, writer: r.writer ?? true, type: userType(r.bot) })),
        moreReviews: c.moreReviewers === "with-write-access",
        moreReviewers: c.moreReviewers === "in-all",
        reviewHistory: (c.history ?? []).map(pastReview),
        gate: "none",
        ...(c.fork === true ? { headRepo: "mallory/App" } : {}),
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
      served.set(id, file);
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
    addComment(change, { by, bot, text, at, edited }): void {
      const comment = gh.addComment(formatChangeRef(change), text, by);
      Object.assign(comment, { type: userType(bot) }, at !== undefined ? { at } : {});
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
    loseNextAnswer(): void {
      fault = {};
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
    loseNextAnswer: () => host.loseNextAnswer(),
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
function misreading<M extends "readReview" | "findingThreads" | "changeVerdicts">(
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

type DownloadArgs = Parameters<GitHubCodeHost["downloadCiArtifact"]>;

/** A GitHubCodeHost whose download is `instead`; `real` runs its own. */
function downloading(instead: (real: GitHubCodeHost["downloadCiArtifact"], ...args: DownloadArgs) => Promise<readonly Uint8Array[]>): MakeHost {
  return (client, plain) => {
    const host = githubHost(client, plain);
    const real = host.downloadCiArtifact.bind(host);
    host.downloadCiArtifact = (...args) => instead(real, ...args);
    return host;
  };
}

const GivesAnySize = downloading((real, at, id, { signal }) => real(at, id, { maxBytes: Number.POSITIVE_INFINITY, signal }));
const ReadsAllFirst = downloading(async (real, at, id, { maxBytes, signal }) => {
  const pieces = await real(at, id, { maxBytes: Number.POSITIVE_INFINITY, signal });
  if (pieces.reduce((sum, p) => sum + p.byteLength, 0) > maxBytes) throw new ArtifactDownloadError("too large");
  return pieces;
});
const IgnoresSignal = downloading((real, at, id, { maxBytes }) => real(at, id, { maxBytes, signal: new AbortController().signal }));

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

const GivesWhatItRead: MakeHost = (client, plain) => {
  const read: Uint8Array[] = [];
  const host = githubHost(client, async (input, init) => {
    const { body } = await plain(input, init);
    return new Response(body === null ? null : watched(body, (piece) => read.push(piece), () => {}));
  });
  const real = host.downloadCiArtifact.bind(host);
  host.downloadCiArtifact = (at, id, limits) =>
    real(at, id, limits).catch((error: unknown) => {
      if (limits.signal.aborted) return read;
      throw error;
    });
  return host;
};

/** Its download error repeats what the host answered, or the error that broke the download. */
const RepeatsTheHost: MakeHost = (client, plain) => {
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
  const real = host.downloadCiArtifact.bind(host);
  host.downloadCiArtifact = (...args) =>
    real(...args).catch((error: Error) => {
      throw new ArtifactDownloadError(`${error.message}: ${said}`);
    });
  return host;
};

const DOWNLOAD_FAILURES: Record<DownloadFailure, string> = { refused: "refused", "not-started": "fails before the first byte", "broken-off": "breaks off midway" };

const CI_MUTATIONS: readonly Mutation[] = [
  { broken: "defaultBranchCi gives a pull request's run", make: newestRun((r) => r.workflow_id === 1), fails: "defaultBranchCi" },
  { broken: "defaultBranchCi gives another workflow's run", make: newestRun((r) => r.event === "push"), fails: "defaultBranchCi" },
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
  { broken: "downloadCiArtifact gives more than it may", make: GivesAnySize, fails: "downloadCiArtifact: one byte too many" },
  { broken: "downloadCiArtifact reads all and then refuses", make: ReadsAllFirst, fails: "downloadCiArtifact: stops reading once over the limit" },
  { broken: "downloadCiArtifact ignores the signal", make: IgnoresSignal, fails: "downloadCiArtifact: aborted before the call" },
  { broken: "downloadCiArtifact ignores the signal", make: IgnoresSignal, fails: "downloadCiArtifact: aborted after the first piece" },
  { broken: "downloadCiArtifact gives what it read before the abort", make: GivesWhatItRead, fails: "downloadCiArtifact: aborted after the first piece" },
  ...Object.values(DOWNLOAD_FAILURES).map((name): Mutation => ({
    broken: "downloadCiArtifact repeats the host's text",
    make: RepeatsTheHost,
    fails: `downloadCiArtifact: ${name}`,
  })),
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

/** The optional methods of `CodeHost`, and the hooks of a world that belong to them. */
const OPTIONAL_METHODS = ["ciJobs", "defaultBranchCi", "rerunFailedJobs", "headRuns", "rerunFailedJobsOnce", "ciRunSource", "ciArtifacts", "downloadCiArtifact"] as const;
const OPTIONAL_HOOKS = ["seedCiRun", "seedArtifact", "reruns"] as const;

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
    return super.downloadCiArtifact(...args).catch((error: Error) => {
      throw new ArtifactDownloadError(`${error.message}: ${this.said}`);
    });
  }
}

/** What a module's text imports, static, type and dynamic, as paths from the repo's root or package names. An import whose module is not a plain string gives "?". */
function importsOf(file: string, text: string): string[] {
  const plain = /\b(?:from|import)\s*(["'])([^"'\n]+)\1/g;
  const called = /\b(?:import|require)\s*\((?:\s*(["'])([^"'\n]+)\1)?/g;
  const code = stripComments(text);
  return [...code.matchAll(plain), ...code.matchAll(called)].map(([, , module = "?"]) =>
    module.startsWith(".") ? relative(ROOT, resolve(ROOT, dirname(file), module)).replaceAll("\\", "/").replace(/\.js$/, ".ts") : module,
  );
}

/** An import that ties a module to GitHub, or that cannot be told. */
const namesGitHub = (module: string): boolean => module === "?" || module.startsWith("src/github/") || module === "test/fake-github.ts" || /octokit/i.test(module);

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

  it("has at least 91 cases, with distinct names", () => {
    expect(CODEHOST_CASES.length).toBeGreaterThanOrEqual(91);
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

  describe("FakeCodeHost alone", () => {
    const H = "a".repeat(40);
    const B = "b".repeat(40);
    const NOW = "2026-12-05T08:00:00Z";

    /** A fake with one ticket and one change that closes it. */
    function start(seed: Partial<SeedChange> = {}) {
      const host = new FakeCodeHost({ now: NOW });
      const ticket = host.seedTicket("Zed/App#100");
      const change = host.seedChange("Zed/App#110", { closes: [ticket], ...seed });
      const linked = async () => {
        const [pull] = await host.changesClosing(ticket);
        if (pull === undefined) throw new Error("no change closes the ticket");
        return pull;
      };
      return { host, ticket, change, linked };
    }

    const reviews: SeedChange["reviews"] = [
      { by: "rita", state: "CHANGES_REQUESTED", commit: H },
      { by: "sam", state: "CHANGES_REQUESTED", commit: B },
      { by: "nora", state: "CHANGES_REQUESTED", commit: H, writer: false },
      { by: "mallory", state: "CHANGES_REQUESTED", commit: H },
    ];

    it("gives an open change's threads and its newest change request by a writer", async () => {
      const { host, change, linked } = start({ author: "mallory", reviews });
      host.addThread(change, { text: "one", by: "Rita", resolved: false, replies: [{ text: "two", by: "nora" }] });
      host.addThread(change, { text: "three", by: "nora", resolved: true });
      host.addThread(change, { text: "four", by: "review-bee", bot: true, resolved: false });
      const { threads } = await host.reviewThreads(change);
      const pull = await linked();
      expect(pull.reviewThreads).toEqual([
        { id: threads[0]?.id, resolved: false, author: "Rita", trusted: true },
        { id: threads[1]?.id, resolved: true, author: "nora", trusted: false },
        { id: threads[2]?.id, resolved: false, author: "review-bee", trusted: true },
      ]);
      const newest = pull.lastChangesReview;
      expect(newest).toEqual({ id: expect.stringMatching(SAFE_ID), at: NOW });

      const first = start({ author: "mallory", reviews: reviews.slice(0, 1) });
      expect((await first.linked()).lastChangesReview?.id, "the last seeded is the newest").not.toBe(newest?.id);
      const none = await start({ author: "mallory", reviews: reviews.slice(2) }).linked();
      expect(none).not.toHaveProperty("lastChangesReview");
      expect(none).not.toHaveProperty("reviewThreads");
    });

    it("does not call a head approved while verdicts of writers are missing", async () => {
      const approval = { by: "rita", state: "APPROVED", commit: H } as const;
      expect((await start({ reviews: [approval] }).linked()).approvedAtHead).toBe(true);
      expect((await start({ reviews: [approval], moreReviewers: "with-write-access" }).linked()).approvedAtHead).toBe(false);
    });

    it.each(["closed", "merged"] as const)("gives a %s change without checks, reviews and threads", async (state) => {
      const { host, change, linked } = start({ state, checks: "success", decision: "approved", reviews: [...reviews, { by: "kim", state: "APPROVED", commit: H }] });
      host.setStatusAs(change, H, "owner", { context: "klyro/review", state: "success", description: "ok" });
      host.addThread(change, { text: "one", by: "rita", resolved: false });
      const pull = await linked();
      expect(pull).toMatchObject({ state, checks: "none", reviewDecision: "none", approvedAtHead: false, statuses: [], checkRuns: [] });
      for (const field of ["closesCount", "lastChangesReview", "reviewThreads"]) expect(pull).not.toHaveProperty(field);
    });

    it("names what it does not know", async () => {
      const { host, ticket, change } = start();
      const gone = parseChangeRef("Zed/App#999");
      const noTicket = parseTicketRef("Zed/App#998");
      const limits = { maxBytes: 1, signal: new AbortController().signal };
      await expect(host.readChange(gone)).rejects.toThrow("Zed/App#999");
      await expect(host.merge(gone, H)).rejects.toThrow("Zed/App#999");
      await expect(host.changesClosing(noTicket)).rejects.toThrow("Zed/App#998");
      expect((await host.changesClosingEach([ticket, noTicket])).map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
      await expect(host.rerunFailedJobs(change, 77)).rejects.toThrow("77");
      await expect(host.ciArtifacts(ticket, 77, "report")).rejects.toThrow("77");
      await expect(host.resolveThreadOnce(change, "thread-x")).rejects.toThrow("thread-x");
      await expect(host.replyToThreadOnce(change, "123456", "text")).rejects.toThrow("123456");
      await expect(host.branchProtection("Zed", "Other")).rejects.toThrow("Zed/Other");
      for (const [at, id, name] of [[ticket, 77, "77"], [noTicket, 1, "Zed/App#998"]] as const) {
        const error: unknown = await host.downloadCiArtifact(at, id, limits).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ArtifactDownloadError);
        expect((error as Error).message).toContain(name);
      }
    });

    it("a read stays the same after a later write", async () => {
      const { host, ticket, change, linked } = start({ draft: true, files: [{ filename: "src/a.ts", status: "added" }] });
      host.addThread(change, { text: "one", by: "rita", resolved: false });
      host.seedCiRun(change, { id: 7, headSha: H, status: "completed", conclusion: "failure", attempt: 1, jobs: [{ name: "test", status: "completed", conclusion: "failure", runnerName: "r", steps: 2 }] });
      const read = async () => [
        await linked(),
        await host.readChange(change),
        await host.readReview(change),
        await host.reviewThreads(change),
        await host.findingThreads(change),
        await host.ciJobs(change, H),
        await host.headRuns(change, H),
        await host.openChangesFrom(ticket, "klyro/110"),
        host.commentsOf(change),
        host.reruns(),
      ];
      const before = await read();
      const copy = structuredClone(before);
      const thread = (await host.reviewThreads(change)).threads[0];
      await host.editChange(change, { title: "feat: two", body: "Two." });
      await host.markChangeReady(change);
      await host.commentOnChange(change, "done");
      await host.replyToThreadOnce(change, thread?.comments[0]?.id ?? "", "done");
      await host.resolveThreadOnce(change, thread?.id ?? "");
      await host.setStatus(change, H, { context: "klyro/review", state: "success", description: "ok" });
      await host.rerunFailedJobs(change, 7);
      await host.merge(change, H);
      expect(before).toEqual(copy);
      const after = await read();
      for (const [i, value] of after.entries()) expect(value, `read ${i}`).not.toEqual(copy[i]);
    });

    it("refuses the next write alone, and a read does not use that up", async () => {
      const { host, change } = start({ body: "One." });
      host.refuseNextWrite("not today");
      expect((await host.readChange(change)).body).toBe("One.");
      await expect(host.writeChangeBody(change, "Two.")).rejects.toThrow("not today");
      expect((await host.readChange(change)).body).toBe("One.");
      await host.writeChangeBody(change, "Three.");
      expect((await host.readChange(change)).body).toBe("Three.");
    });

    it("loses the answer to the next write alone, and a read does not use that up", async () => {
      const { host, change } = start();
      const texts = () => host.commentsOf(change).map((c) => c.text);
      host.loseNextAnswer();
      expect((await host.readChange(change)).state).toBe("open");
      const error: unknown = await host.commentOnChange(change, "one").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ChangeWriteUnconfirmedError);
      expect(texts()).toEqual(["one"]);
      await host.commentOnChange(change, "two");
      expect(texts()).toEqual(["one", "two"]);
    });

    it("a push leaves the old head's checks and approval behind", async () => {
      const { host, change, linked } = start({ checks: "success", reviews: [{ by: "rita", state: "APPROVED", commit: H }] });
      host.setChecks(change, { checks: [{ name: "unit", state: "success", url: "" }] });
      expect(await linked()).toMatchObject({ checks: "success", approvedAtHead: true });
      host.moveHead(change, B);
      expect(await linked()).toMatchObject({ headSha: B, checks: "none", approvedAtHead: false });
      expect(await host.changeChecks(change)).toEqual({ headSha: B, stale: false, truncated: false, checks: [] });
    });

    it("a re-run is a new attempt of the jobs that failed or were cancelled", async () => {
      const { host, change } = start();
      const job = { status: "completed", runnerName: "ubuntu-24", steps: 3 };
      const passed = { ...job, name: "lint", conclusion: "success" };
      const jobs = [passed, { ...job, name: "test", conclusion: "failure" }, { ...job, name: "build", conclusion: "cancelled" }];
      host.seedCiRun(change, { id: 7, headSha: H, status: "completed", conclusion: "failure", attempt: 1, jobs });
      await host.rerunFailedJobs(change, 7);
      const run = await host.ciJobs(change, H);
      expect(run).toMatchObject({ id: 7, status: "queued", attempt: 2 });
      const waiting = { status: "queued", conclusion: null, runnerName: null, steps: 0 };
      expect(run?.jobs.map(({ url: _url, ...rest }) => rest)).toEqual([passed, { name: "test", ...waiting }, { name: "build", ...waiting }]);
    });

    it("imports nothing of GitHub's", () => {
      const file = "test/fake-codehost.ts";
      const imports = importsOf(file, readFileSync(join(ROOT, file), "utf8"));
      expect(imports).toEqual(expect.arrayContaining(["src/codehost/codehost.ts", "src/refs.ts", "test/codehost-contract.ts"]));
      expect(imports.filter(namesGitHub)).toEqual([]);

      const banned = [
        'import { a } from "../src/github/client.js";',
        'import type {\n  A,\n} from "../src/github/pulls.js";',
        'export * from "./fake-github.js";',
        'import "@octokit/core";',
        'type A = import("octokit").Octokit;',
        'const a = await import("../src/github/client.js");',
        "const a = await import(name);",
      ];
      for (const text of banned) expect(importsOf(file, text).filter(namesGitHub), text).toHaveLength(1);
    });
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
