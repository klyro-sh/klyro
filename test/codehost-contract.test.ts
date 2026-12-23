import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ChangeWriteUnconfirmedError, type CodeHost, type LinkedPull } from "../src/codehost/codehost.js";
import { createGitHubClient, type GitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { changeRepo, changeShortId, formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, ticketRepo, type ChangeRef, type TicketRef } from "../src/refs.js";
import { CODEHOST_CASES, codeHostContract, type CodeHostWorld, type SeedChange, type SeedCiRun } from "./codehost-contract.js";
import { FakeGitHub, type FakePull } from "./fake-github.js";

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

/** GitHubCodeHost (or what `make` builds on the same client) over FakeGitHub, through the real Octokit client. */
function githubWorld(make: (client: GitHubClient) => CodeHost = (c) => new GitHubCodeHost(c)): CodeHostWorld {
  const gh = new FakeGitHub();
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
    host: make(client),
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
        reviews: (c.reviews ?? []).map((r) => ({ state: r.state, oid: r.commit, by: r.by, writer: r.writer ?? true })),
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
      });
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
    addThread(change, { text, by, resolved }): void {
      const id = nextThread++;
      const pull = pullOf(change);
      pull.threads = [...(pull.threads ?? []), { id: `PRRT_${id}`, resolved, comments: [{ id: String(id), author: by, body: text }] }];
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

type MakeHost = (client: GitHubClient) => CodeHost;

/** A GitHubCodeHost with `around` in place of one method; `call` runs the real one. */
function wrapping(method: keyof CodeHost, around: (call: () => Promise<unknown>) => Promise<unknown>): MakeHost {
  return (client) => {
    const host = new GitHubCodeHost(client);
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
  return (client) =>
    new Proxy<CodeHost>(new GitHubCodeHost(client), {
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

  it("has at least 45 cases, with distinct names", () => {
    expect(CODEHOST_CASES.length).toBeGreaterThanOrEqual(45);
    expect(new Set(CODEHOST_CASES.map((c) => c.name)).size).toBe(CODEHOST_CASES.length);
  });

  codeHostContract("GitHubCodeHost", () => githubWorld());

  it("every case resolves on a host without the optional methods, in a world without their hooks", async () => {
    for (const c of CODEHOST_CASES) {
      const { seedCiRun: _seedCiRun, reruns: _reruns, ...world } = githubWorld((client) => {
        const host = new GitHubCodeHost(client);
        for (const method of ["ciJobs", "headRuns", "rerunFailedJobs", "rerunFailedJobsOnce"]) Object.defineProperty(host, method, { value: undefined });
        return host;
      });
      await expect(c.run(world), c.name).resolves.toBeUndefined();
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
      { broken: "lists checks in reverse order", make: checksRead((read) => ({ ...read, checks: [...read.checks].reverse() })), fails: "changeChecks" },
      {
        broken: "lists checks while the head is stale",
        make: checksRead((read) => ({ ...read, checks: read.stale ? [{ name: "unit", state: "success", url: "" }] : read.checks })),
        fails: "changeChecks: stale head",
      },
      { broken: "never says that checks are missing", make: checksRead((read) => ({ ...read, truncated: false })), fails: "changeChecks: more than it gives" },
      { broken: "lists another commit's runs", make: (c) => new OtherCommitsRuns(c), fails: "headRuns" },
      ...FAILURE_MUTATIONS,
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
