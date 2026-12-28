import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspect } from "node:util";
import { tempDir, tempPaths } from "./helpers.js";
import { createCodeHosts } from "../src/codehost/registry.js";
import { ConfigError, parseConfig } from "../src/config.js";
import { parseTicketRef } from "../src/refs.js";
import { createTrackers, trackerFor } from "../src/tracker/registry.js";
import { linearKey, linearSetup } from "../src/linear/config.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ChangeRefusedError } from "../src/codehost/codehost.js";
import { RateLimitedError, TicketNotFoundError } from "../src/tracker/tracker.js";
import { LinearAttachments } from "../src/linear/attachments.js";
import { LinearHttpError, linearQuery } from "../src/linear/client.js";
import { linearRef } from "../src/linear/refs.js";
import { GitHubCodeHost, type GitHubClient } from "../src/github/codehost.js";

const FAKE_KEY = "lin_api_not-a-real-key";
const mapping = { workspace: "example", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "owner/app" };
const ticket = linearRef(mapping, "APP-42");
const identity = { identifier: "APP-42", team: { id: mapping.team } };
const pull = (number: number) => `https://github.com/owner/app/pull/${number}`;
const pageInfo = { hasNextPage: false, endCursor: null };

/** Linear's API: the ticket's attached pull requests over two pages, and the issues each one is attached to. */
function linear(options: { attached?: number[]; issues?: Record<number, unknown[]>; workspace?: string; answer?: () => Response } = {}) {
  const queries: string[] = [];
  const request = (async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body));
    queries.push(query);
    if (options.answer !== undefined) return options.answer();
    if (query.includes("attachmentsForURL")) {
      const issues = options.issues?.[Number(variables.url.split("/").at(-1))] ?? [identity];
      return Response.json({ data: { attachmentsForURL: { nodes: issues.map(issue => ({ issue })), pageInfo } } });
    }
    expect(variables.id).toBe(identity.identifier);
    const links = (options.attached ?? [81]).map(number => ({ url: pull(number), sourceType: "github" }));
    const attachments = variables.after === "next"
      ? { nodes: [...links, ...links], pageInfo }
      : { nodes: [{ url: "https://github.com/other/app/pull/81", sourceType: "github" }, { url: pull(81), sourceType: "custom" },
          { url: pull(81) + "/files", sourceType: "github" },
          // No pull request has a number this large.
          { url: `${pull(81)}${"0".repeat(20)}`, sourceType: "github" }], pageInfo: { hasNextPage: true, endCursor: "next" } };
    return Response.json({ data: { viewer: { organization: { urlKey: options.workspace ?? mapping.workspace } }, issue: { ...identity, attachments } } });
  }) as typeof fetch;
  return { request, queries };
}

const listed = {
  isDraft: false, mergedAt: null, baseRefName: "main", state: "OPEN", headRefName: "custom/feature", headRefOid: "abc", author: { login: "owner" },
  repository: { nameWithOwner: "owner/app", defaultBranchRef: { name: "main" } }, closingIssuesReferences: { totalCount: 0 },
};
const details = {
  reviewDecision: null, mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", commits: { nodes: [] },
  reviewThreads: { pageInfo, nodes: [] }, latestOpinionatedReviews: { pageInfo, nodes: [] }, timelineItems: { nodes: [] },
};

/** A code host over a fake GitHub that holds `pulls` by number, each over an open pull request of the owner's that closes the ticket. */
function world(pulls: Record<number, Record<string, unknown>> = { 81: {} }, options: Omit<NonNullable<Parameters<typeof linear>[0]>, "attached"> = {}) {
  const github: string[] = [];
  const graphql = async (query: string, variables: Record<string, unknown>) => {
    github.push(/query (\w+)/.exec(query)?.[1] ?? query);
    if (query.includes("rateLimit")) return { viewer: { login: "Owner" }, rateLimit: { remaining: 5000, limit: 5000, resetAt: "" } };
    expect(variables).toMatchObject({ owner: "owner", repo: "app" });
    const number = Number(variables.number);
    if (pulls[number]?.thrown !== undefined) throw pulls[number].thrown;
    if (pulls[number]?.missing === true) return { repository: { pullRequest: null } };
    const own = { number, url: pull(number), title: "Add y", body: "Adds y.\n\nFixes APP-42\n", isCrossRepository: false, ...listed, ...details, ...pulls[number] };
    return { repository: { pullRequest: own } };
  };
  const api = linear({ ...options, attached: Object.keys(pulls).map(Number) });
  const host = new GitHubCodeHost({ graphql } as unknown as GitHubClient, new LinearAttachments(mapping, "fixture", api.request));
  return { host, github, linear: api.queries, closing: () => host.changesClosing(ticket, { checksApp: 7 }) };
}
/** GitHub's answer when it cannot give a pull request. */
const gone = (type: string, ...path: string[]) => ({ thrown: Object.assign(new Error("Could not resolve"), { errors: [{ type, path }] }) });
const numbers = (changes: ReadonlyArray<{ ref: { key: string } }>) => changes.map(c => c.ref.key);

describe("a Linear ticket's pull requests", () => {
  it("finds the owner's one across attachment pages regardless of branch, and reads its checks from GitHub", async () => {
    const w = world();
    expect(await w.closing()).toMatchObject([{ url: pull(81), state: "open", closesCount: 1 }]);
    expect(numbers(await w.closing())).toEqual(["owner/app#81"]);
  });

  it("takes only a pull request whose title or body closes this ticket", async () => {
    for (const body of ["Part of APP-42", "Related to APP-42", "Refs APP-42", "", "Fixes APP-421", "Fixes APP-4", "Fixes ENG-42", "Fixes APP-7"]) {
      const w = world({ 81: { body } });
      expect(await w.closing(), body).toEqual([]);
      // A mention is not checked any further, so nothing about it can block.
      expect(w.linear.some(q => q.includes("attachmentsForURL")), body).toBe(false);
    }
    expect(numbers(await world({ 81: { body: "Fixes ENG-1, APP-42" } }).closing())).toEqual(["owner/app#81"]);
    expect(numbers(await world({ 81: { title: "Fix APP-42: add y", body: "" } }).closing())).toEqual(["owner/app#81"]);
  });

  it("leaves out another author's, a fork's and a closed one before the strict checks, so none blocks the current one", async () => {
    const broken = { closingIssuesReferences: { totalCount: 1 }, body: "Fixes APP-42, APP-7" };
    const w = world(
      { 78: { ...broken, author: { login: "someone" } }, 79: { ...broken, isCrossRepository: true }, 80: { ...broken, state: "CLOSED" }, 81: {}, 82: { ...broken, author: null } },
      { issues: { 78: [], 79: [], 80: [], 82: [] } },
    );
    const found = await w.closing();
    expect(found.map(p => [p.ref.key, p.state])).toEqual([["owner/app#81", "open"], ["owner/app#80", "closed"]]);
  });

  it("refuses an ambiguous open one of the owner's, with the pull request, the reason and what to do", async () => {
    const other = { ...identity, identifier: "APP-43" };
    const cases: Array<[Record<string, unknown>, unknown[] | undefined, string]> = [
      [{ closingIssuesReferences: { totalCount: 1 } }, undefined, "also a GitHub issue"],
      [{ body: "Fixes APP-42 and APP-43" }, undefined, "closes APP-42 and also APP-43"],
      [{}, [], "Linear does not link it to APP-42 alone"],
      [{}, [identity, other], "Linear does not link it to APP-42 alone"],
      [{}, [other], "Linear does not link it to APP-42 alone"],
      [{ repository: { nameWithOwner: "owner/other", defaultBranchRef: null } }, undefined, "check providers.linear.repo"],
    ];
    for (const [overrides, issues, reason] of cases) {
      const only = issues === undefined ? {} : { issues: { 81: issues } };
      const error = await world({ 81: overrides }, only).closing().then(() => undefined, (e: unknown) => e);
      expect(error, reason).toBeInstanceOf(ChangeRefusedError);
      expect((error as Error).message).toContain(reason);
      expect((error as Error).message).toMatch(/^owner\/\w+#81 /);
      // Once merged it counts for each ticket it closes and blocks nothing, but one from another repo is left out.
      const merged = await world({ 80: { ...overrides, state: "MERGED" }, 81: {} }, { issues: { 80: issues ?? [identity] } }).closing();
      expect(merged.map(p => [p.ref.key, p.state]), reason).toEqual([["owner/app#81", "open"], ...(overrides.repository === undefined ? [["owner/app#80", "merged"]] : [])]);
    }
  });

  it("skips a pull request GitHub says does not exist, and no other failure", async () => {
    for (const missing of [gone("NOT_FOUND", "repository", "pullRequest"), { missing: true }]) expect(numbers(await world({ 80: missing, 81: {} }).closing())).toEqual(["owner/app#81"]);
    for (const failure of [gone("NOT_FOUND", "repository"), gone("FORBIDDEN", "repository", "pullRequest"), { thrown: new Error("Could not resolve") }]) {
      await expect(world({ 80: failure, 81: {} }).closing()).rejects.toThrow("Could not resolve");
    }
  });

  it("does not take a partial answer for a whole one", async () => {
    for (const overrides of [
      { title: undefined }, { latestOpinionatedReviews: { nodes: [{ state: "APPROVED" }] } }, { reviewThreads: { nodes: [{ isResolved: true }] } },
      { commits: { nodes: [{ commit: { oid: "abc", statusCheckRollup: null, status: null } }] } }]) {
      await expect(world({ 81: overrides }).closing()).rejects.toThrow("in full");
    }
    const cut = { nodes: [], pageInfo: { hasNextPage: true } };
    for (const overrides of [{ reviewThreads: cut }, { latestOpinionatedReviews: cut }]) await expect(world({ 81: overrides }).closing()).rejects.toThrow("more than 100");
    await expect(world({ 81: {} }, { workspace: "another" }).closing()).rejects.toThrow("another workspace, team or issue");
    await expect(world({ 81: {} }, { answer: () => Response.json({ errors: [{}], data: {} }) }).closing()).rejects.toThrow("partial data");
  });

  it("does not fail the checks for a cancelled run another run took over, and keeps who reviewed", async () => {
    const run = (conclusion: string, at: string) => ({
      __typename: "CheckRun", name: "AI review", status: "COMPLETED", conclusion, startedAt: at, completedAt: at,
      checkSuite: { app: { databaseId: 15368 }, workflowRun: { event: "pull_request_target", workflow: { databaseId: 1 } } },
    });
    const commits = (nodes: unknown[]) => ({ nodes: [{ commit: {
      oid: "abc", status: null, checkSuites: { totalCount: 0, nodes: [] }, statusCheckRollup: { state: "FAILURE", contexts: { pageInfo: { hasNextPage: false }, nodes } },
    } }] });
    const cancelled = run("CANCELLED", "2026-12-13T10:00:00Z");
    const [taken] = await world({ 81: { commits: commits([cancelled, run("SUCCESS", "2026-12-13T10:01:00Z")]) } }).closing();
    expect(taken?.checks).toBe("success");
    const [alone] = await world({ 81: { commits: commits([cancelled]) } }).closing();
    expect(alone?.checks).toBe("failure");
    // A cancelled run a bot's review came after does not count either: that needs the reviewer's __typename.
    const review = (kind: string) => ({ pageInfo, nodes: [{ id: "R", submittedAt: "2026-12-13T10:05:00Z", state: "APPROVED", author: { __typename: kind, login: "reviewer" }, commit: { oid: "abc" } }] });
    const [bot] = await world({ 81: { commits: commits([cancelled]), latestOpinionatedReviews: review("Bot") } }).closing();
    expect(bot?.checks).toBe("success");
    const [user] = await world({ 81: { commits: commits([cancelled]), latestOpinionatedReviews: review("User") } }).closing();
    expect(user?.checks).toBe("failure");
  });

  it("lists them without reading checks, each ticket on its own", async () => {
    const w = world({ 81: {}, 80: { state: "MERGED", mergedAt: "2026-12-13T10:00:00Z" } });
    const [one, bad] = await w.host.changesClosingEach([ticket, linearRef({ ...mapping, workspace: "another" }, "APP-42")]);
    expect(one).toMatchObject({ status: "fulfilled", value: [{ url: pull(81), state: "open" }, { url: pull(80), state: "merged" }] });
    expect(bad?.status).toBe("rejected");
    expect(w.github).not.toContain("KlyroPullDetails");
    expect(w.github.filter(q => q !== "KlyroAssociatedPull")).toHaveLength(1);
  });
});

describe("linearQuery", () => {
  const EMPTY = { query: "query {}", schema: z.object({}) };
  const ask = (answer: () => Response) => linearQuery("fixture", EMPTY, {}, linear({ answer }).request);

  it("says Linear is rate limited on HTTP 429, or on its RATELIMITED code whatever the status", async () => {
    const limited = { errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] };
    for (const answer of [() => new Response("slow down", { status: 429 }), () => Response.json(limited, { status: 400 }), () => Response.json(limited)]) {
      const error = await ask(answer).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(RateLimitedError);
    }
    await expect(ask(() => new Response("", { status: 429, headers: { "Retry-After": "30" } }))).rejects.toThrow("try again in 30 seconds");
  });

  it("keeps the status of any other failure, and quotes no body", async () => {
    for (const status of [401, 500]) {
      const error = await ask(() => new Response("a body", { status })).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(LinearHttpError);
      expect(error).toMatchObject({ status, message: expect.not.stringContaining("a body") });
    }
    for (const answer of [() => new Response("<html>"), () => Response.json({ data: "a body" })]) {
      await expect(ask(answer)).rejects.toThrow(/^Linear rejected the request or returned partial data \([^)<]*\)\. Check Linear/);
    }
  });

  it("never lets a failed request's error carry the key", async () => {
    // The real fetch refuses this header before it sends anything, and quotes it.
    const error = await linearQuery(`${FAKE_KEY}\nsecond`, EMPTY, {}).then(() => undefined, (e: unknown) => e);
    expect((error as Error).message).toBe("Could not reach Linear");
    expect(inspect(error, { depth: 5, showHidden: true })).not.toContain(FAKE_KEY);
    await expect(ask(() => { throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); })).rejects.toThrow(/^Could not reach Linear \(ENOTFOUND\)$/);
    await expect(ask(() => { throw new DOMException("late", "TimeoutError"); })).rejects.toThrow("did not answer in 20 seconds");
  });
});

it("leaves GitHub tickets alone while the Linear settings are bad, and says what is wrong at a Linear one", async () => {
  const paths = await tempPaths();
  const setup = (providers: Parameters<typeof linearSetup>[1]) => linearSetup(paths, providers, undefined);
  const client = {} as GitHubClient;
  const at = (linear?: ReturnType<typeof setup>) => {
    const trackers = createTrackers(client, linear);
    expect(trackerFor(trackers, parseTicketRef("o/r#1")).provider).toBe("github");
    // The Linear tracker itself is always there to name or copy; only its methods read the settings.
    const tracker = trackerFor({ ...trackers }, ticket);
    expect(tracker.provider).toBe("linear");
    return tracker.readTicket(ticket);
  };
  const good = parseConfig({ providers: { tracker: "linear", linear: mapping } }).providers;
  await expect(at(setup(new ConfigError(paths.configFile, "at providers.linear.team")))).rejects.toThrow(`${paths.configFile}: at providers.linear.team`);
  await expect(at(setup(parseConfig({}).providers))).rejects.toThrow(`${paths.configFile}: Linear tickets need providers.tracker "linear" and providers.linear with workspace, prefix, team`);
  await expect(at(setup(good))).rejects.toThrow(`No Linear API key in ${join(paths.configDir, "linear.key")}. Set it with \`klyro linear key set\``);
  await expect(createCodeHosts({ graphql: async () => ({ viewer: { login: "o" }, rateLimit: {} }) } as unknown as GitHubClient, setup(good)).github.changesClosing(ticket)).rejects.toThrow("No Linear API key in");
  // A caller that passed no settings is at fault, not the owner.
  await expect(at()).rejects.toThrow("not in your settings");
  await mkdir(paths.configDir, { recursive: true });
  // Settings put right are read again: the same tracker gets as far as the ticket.
  const { linear: again } = createTrackers(client, setup(good));
  const elsewhere = linearRef({ ...mapping, workspace: "another" }, "APP-42");
  await expect(again.readTicket(elsewhere)).rejects.toThrow("No Linear API key in");
  await writeFile(join(paths.configDir, "linear.key"), "fixture", { mode: 0o600 });
  await expect(again.readTicket(elsewhere)).rejects.toThrow(TicketNotFoundError);
});

it("refuses shared or symlinked API keys", async () => {
  const dir = await tempDir();
  const key = join(dir, "linear.key");
  expect(linearKey(dir)).toBeUndefined();
  await writeFile(key, "fixture", { mode: 0o600 });
  expect(linearKey(dir)).toBe("fixture");
  await writeFile(key, `${FAKE_KEY}\r\n`);
  expect(linearKey(dir)).toBe(FAKE_KEY);
  for (const bad of [`${FAKE_KEY}\nsecond`, `${FAKE_KEY}\n\n`, `${FAKE_KEY}\u0000`, `${FAKE_KEY}\u00e9`, `\ufeff${FAKE_KEY}`]) {
    await writeFile(key, bad);
    expect(() => linearKey(dir)).toThrow(`${key} must hold only the Linear API key, on one line of plain characters. Set the key again with \`klyro linear key set\``);
  }
  await chmod(key, 0o640);
  expect(() => linearKey(dir)).toThrow("only you can read. Set the key again with `klyro linear key set`");
  await chmod(key, 0o600);
  const other = await tempDir();
  await symlink(key, join(other, "linear.key"));
  expect(() => linearKey(other)).toThrow("must be a regular file");
});

it("reads the Linear settings once for all tickets, and again after a failure", async () => {
  let asked = 0;
  const setup = { mapping: () => mapping, key: () => { if (++asked === 1) throw new Error("no key yet"); return FAKE_KEY; }, cacheDir: "", outgoing: undefined };
  const { github } = createCodeHosts({ graphql: async () => ({ viewer: { login: "o" }, rateLimit: {} }) } as unknown as GitHubClient, setup);
  const elsewhere = linearRef({ ...mapping, repo: "owner/other" }, "APP-42");
  await expect(github.changesClosing(elsewhere)).rejects.toThrow("no key yet");
  await expect(github.changesClosing(elsewhere)).rejects.toThrow("is not a ticket of the team and repo");
  await expect(github.changesClosing(elsewhere)).rejects.toThrow("is not a ticket of the team and repo");
  expect(asked).toBe(2);
});
