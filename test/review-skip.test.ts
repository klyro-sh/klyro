import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Build, TargetBuilder } from "@zuke/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The review target's skip: marking a pull request ready starts no second AI
 * review of a head the reviewer App already approved. An approval counts
 * towards a merge, so every doubt has to end in a review.
 */

interface ReviewBuild extends Build {
  review: TargetBuilder;
  securityReview: { validate(): Promise<void> };
  generalReview: { validate(): Promise<void> };
}

/** build.ts runs the build when imported, so `run` only keeps the class it is given, and no fetch of the base runs. */
const captured = vi.hoisted(() => ({ build: undefined as (new () => unknown) | undefined }));

vi.mock("@zuke/core", async (importOriginal) => {
  const original = await importOriginal<typeof import("@zuke/core")>();
  return {
    ...original,
    run: async (build: new () => unknown) => {
      captured.build = build;
    },
    ProcessTasks: { ...original.ProcessTasks, run: async () => ({ code: 0, stdout: new TextEncoder().encode("false\n") }) },
  };
});

/** No test waits for real between two reads of GitHub. */
vi.mock("node:timers/promises", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:timers/promises")>()), setTimeout: async () => undefined }));

vi.mock("@zuke/git", async (importOriginal) => {
  const original = await importOriginal<typeof import("@zuke/git")>();
  return { ...original, GitTasks: { ...original.GitTasks, fetch: async () => ({ code: 0 }) } };
});

const { conflictsWithBase, needsReview, readTrigger } = await import("../build.js");
const { execute } = await import("@zuke/core");

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const MARKER = "MARKER-must-not-be-printed";
const BEFORE = "2026-12-20T09:00:00Z";
const APPROVED_AT = "2026-12-20T10:00:00Z";
const AFTER = "2026-12-20T11:00:00Z";
const SKIPPED = "review: klyro-worker-bee already approved aaaaaaa, so this run skips the review.";
const NOT_STANDING = "review: klyro-worker-bee has no approval of aaaaaaa that still stands, so the review runs.";

const approvalBody = (sha: string): string =>
  `<!-- zuke-ai-decision:APPROVE -->\n✅ Zuke AI review (security review, generic review) passed on \`${sha}\` with no open findings.`;

const review = (over: Record<string, unknown> = {}) => ({
  state: "APPROVED",
  submittedAt: APPROVED_AT,
  body: approvalBody(HEAD),
  author: { __typename: "Bot", login: "klyro-worker-bee" },
  commit: { oid: HEAD },
  ...over,
});

interface Pull {
  head?: string;
  reviews?: unknown[];
  comments?: unknown[];
  olderComments?: boolean;
  timeline?: string[];
}

const answer = (pull: Pull = {}) => ({
  data: {
    repository: {
      pullRequest: {
        headRefOid: pull.head ?? HEAD,
        reviews: { nodes: pull.reviews ?? [review()] },
        comments: { pageInfo: { hasPreviousPage: pull.olderComments ?? false }, nodes: pull.comments ?? [] },
        timelineItems: { nodes: (pull.timeline ?? []).map((type) => ({ __typename: type })) },
      },
    },
  },
});

let dir: string;
let lines: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "klyro-review-skip-"));
  lines = [];
  for (const method of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

const payload = (action = "ready_for_review") => ({ action, pull_request: { number: 7, head: { sha: HEAD } } });

/** The environment of a ready-for-review run, with its payload written as GitHub's runner does. */
async function environment(over: Record<string, string | undefined> = {}, event: string = JSON.stringify(payload())): Promise<Record<string, string | undefined>> {
  const file = join(dir, "event.json");
  await writeFile(file, event);
  return {
    GITHUB_EVENT_NAME: "pull_request_target",
    GITHUB_EVENT_PATH: file,
    GITHUB_REPOSITORY: "klyro-sh/klyro",
    GITHUB_TOKEN: `token-${MARKER}`,
    ZUKE_REVIEW_PR: "7",
    ...over,
  };
}

const answering = (body: unknown, status = 200) => vi.fn<typeof fetch>(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));

const decide = async (values: Record<string, string | undefined>, request: typeof fetch): Promise<boolean> => {
  const env = (name: string) => values[name];
  return needsReview(await readTrigger(env), env, request);
};

describe("needsReview", () => {
  it("skips a ready-for-review run on a head the App already approved, and says so in one line", async () => {
    const request = answering(answer());
    expect(await decide(await environment(), request)).toBe(false);
    expect(lines).toEqual([SKIPPED]);
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0] ?? [];
    expect(url).toBe("https://api.github.com/graphql");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const sent = JSON.parse(String(init?.body)) as { query: string; variables: unknown };
    expect(sent.variables).toEqual({ owner: "klyro-sh", name: "klyro", number: 7 });
    // The filter is what makes the timeline's nodes base changes only.
    expect(sent.query).toContain("itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT, BASE_REF_FORCE_PUSHED_EVENT]");
  });

  it("aborts the read after 15 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await decide(await environment(), answering(answer()));
    expect(timeout).toHaveBeenCalledWith(15_000);
  });

  it("reads the newest decision, whatever plain comments and other accounts' reviews follow it", async () => {
    const reviews = [
      review({ state: "CHANGES_REQUESTED", submittedAt: BEFORE }),
      review(),
      review({ state: "COMMENTED", submittedAt: AFTER, body: "" }),
      review({ state: "COMMENTED", submittedAt: AFTER, author: null, commit: null }),
    ];
    expect(await decide(await environment(), answering(answer({ reviews })))).toBe(false);
  });

  it.each<[string, unknown[]]>([
    ["no review by the App", []],
    ["its newest decision dismissed", [review({ submittedAt: BEFORE }), review({ state: "DISMISSED" })]],
    ["changes requested after an earlier approval", [review({ submittedAt: BEFORE }), review({ state: "CHANGES_REQUESTED" })]],
    ["changes requested in the approval's own second", [review(), review({ state: "CHANGES_REQUESTED" })]],
    ["an approval on an older commit", [review({ commit: { oid: OTHER }, body: approvalBody(OTHER) })]],
    ["an approval GitHub moved to the head, whose body names another SHA", [review({ body: approvalBody(OTHER) })]],
    ["an approval whose body names no SHA", [review({ body: "<!-- zuke-ai-decision:APPROVE -->\nLooks good." })]],
    ["an approval whose body does not start with the marker", [review({ body: ` ${approvalBody(HEAD)}` })]],
    ["an approval by another bot", [review({ author: { __typename: "Bot", login: "another-bee" } })]],
    ["an approval by a person called klyro-worker-bee", [review({ author: { __typename: "User", login: "klyro-worker-bee" } })]],
    ["an approval by github-actions", [review({ author: { __typename: "Bot", login: "github-actions" } })]],
    ["an approval by a deleted account", [review({ author: null })]],
  ])("reviews with %s, and says so in one line", async (_name, reviews) => {
    expect(await decide(await environment(), answering(answer({ reviews })))).toBe(true);
    expect(lines).toEqual([NOT_STANDING]);
  });

  // The query asks only whether a base change exists, not when, so one before the approval and one after it look the same.
  it.each(["BASE_REF_CHANGED_EVENT", "AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT", "BASE_REF_FORCE_PUSHED_EVENT"])("reviews when the timeline holds a %s", async (type) => {
    expect(await decide(await environment(), answering(answer({ timeline: [type] })))).toBe(true);
  });

  it("skips when the base branch only got new commits, which leave the filtered timeline empty", async () => {
    // GitHub's totalCount counts every event of the pull request, whatever the filter.
    const body = answer();
    Object.assign(body.data.repository.pullRequest.timelineItems, { totalCount: 12 });
    expect(await decide(await environment(), answering(body))).toBe(false);
  });

  it.each(["@klyro-worker-bee review", "@klyro-worker-bee accept F1 fine", "@Klyro-Worker-Bee Review"])("reviews when %j is newer than the approval", async (body) => {
    expect(await decide(await environment(), answering(answer({ comments: [{ createdAt: AFTER, body }] })))).toBe(true);
    expect(await decide(await environment(), answering(answer({ comments: [{ createdAt: APPROVED_AT, body }] })))).toBe(true);
  });

  it("skips when the newest request is older than the approval, or a newer comment is no request", async () => {
    const comments = [
      { createdAt: BEFORE, body: "@klyro-worker-bee review" },
      { createdAt: AFTER, body: "Thanks. @klyro-worker-bee review" },
    ];
    expect(await decide(await environment(), answering(answer({ comments })))).toBe(false);
    expect(await decide(await environment(), answering(answer({ comments, olderComments: true })))).toBe(false);
  });

  it("reviews when the comments read do not reach back to the approval", async () => {
    const comments = [{ createdAt: AFTER, body: "A note" }];
    expect(await decide(await environment(), answering(answer({ comments, olderComments: true })))).toBe(true);
  });

  it("reviews when the head on GitHub is not the payload's", async () => {
    const reviews = [review({ commit: { oid: OTHER }, body: approvalBody(OTHER) })];
    expect(await decide(await environment(), answering(answer({ head: OTHER, reviews })))).toBe(true);
    expect(await decide(await environment(), answering(answer({ head: OTHER })))).toBe(true);
  });

  it("reviews every other event without calling GitHub or printing a line", async () => {
    const request = answering(answer());
    for (const action of ["opened", "synchronize", "reopened"]) {
      expect(await decide(await environment({}, JSON.stringify(payload(action))), request), action).toBe(true);
    }
    expect(await decide(await environment({ GITHUB_EVENT_NAME: "issue_comment" }), request)).toBe(true);
    expect(await decide(await environment({ GITHUB_EVENT_NAME: undefined }), request)).toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it.each<[string, Record<string, string | undefined>, string | undefined]>([
    ["is missing", { GITHUB_EVENT_PATH: "/nonexistent/event.json" }, undefined],
    ["has no path", { GITHUB_EVENT_PATH: undefined }, undefined],
    ["is not JSON", {}, `{ ${MARKER}`],
    ["has no action", {}, JSON.stringify({ pull_request: payload().pull_request })],
    ["has no pull request", {}, JSON.stringify({ action: "ready_for_review" })],
    ["has no head SHA", {}, JSON.stringify({ action: "ready_for_review", pull_request: { number: 7, head: {} } })],
    ["has a head that is no SHA", {}, JSON.stringify({ action: "ready_for_review", pull_request: { number: 7, head: { sha: MARKER } } })],
    ["names another pull request", { ZUKE_REVIEW_PR: "8" }, undefined],
    ["has no ZUKE_REVIEW_PR to match", { ZUKE_REVIEW_PR: undefined }, undefined],
    ["comes with an empty GITHUB_TOKEN", { GITHUB_TOKEN: "" }, undefined],
    ["comes with no repository name", { GITHUB_REPOSITORY: undefined }, undefined],
  ])("reviews, with one line and no call, when the payload %s", async (_name, env, event) => {
    const request = answering(answer());
    expect(await decide(await environment(env, event), request)).toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines.join()).not.toContain(MARKER);
  });

  it.each<[string, () => typeof fetch]>([
    ["times out", () => vi.fn<typeof fetch>(async () => Promise.reject(new DOMException(MARKER, "TimeoutError")))],
    ["throws at once", () => () => { throw new Error(MARKER); }],
    ["answers 401", () => answering(answer(), 401)],
    ["answers 502", () => answering(MARKER, 502)],
    ["answers with errors beside data", () => answering({ ...answer(), errors: [{ message: MARKER }] })],
    ["answers no JSON", () => answering(MARKER)],
    ["answers another shape", () => answering({ data: { repository: { pullRequest: null, [MARKER]: MARKER } } })],
    ["answers a head that is no SHA", () => answering(answer({ head: MARKER }))],
  ])("reviews, with one line, when the read %s", async (_name, request) => {
    expect(await decide(await environment(), request())).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines.join()).not.toContain(MARKER);
  });

  it("prints nothing of the token, a review or a comment", async () => {
    const pull = {
      reviews: [review({ state: "COMMENTED", body: MARKER }), review({ body: `${approvalBody(HEAD)} ${MARKER}` })],
      comments: [{ createdAt: AFTER, body: MARKER }],
    };
    expect(await decide(await environment(), answering(answer(pull)))).toBe(false);
    expect(await decide(await environment(), answering(answer({ ...pull, timeline: ["BASE_REF_CHANGED_EVENT"] })))).toBe(true);
    expect(lines).toEqual([SKIPPED, NOT_STANDING]);
  });

  it("matches the approval the installed @zuke/ai writes, so an update that rewords it fails here", async () => {
    // The package exports neither text, so its files are loaded by path.
    const file = (name: string): string => new URL(`../node_modules/@zuke/ai/src/${name}`, import.meta.url).href;
    const { settle } = (await import(file("approval.js"))) as {
      settle(decision: unknown, requestChanges: boolean, names: string[], reviews: unknown, doFetch: unknown): Promise<string | undefined>;
    };
    const { pullReviewMarker } = (await import(file("hosts/github_pull_reviews.js"))) as { pullReviewMarker(event: string): string };
    const bodies: string[] = [];
    const host = {
      staleApprovalRisk: async () => undefined,
      approve: async (_sha: string, body: string) => {
        bodies.push(body);
        return "posted";
      },
      head: async () => ({ sha: HEAD }),
    };
    await settle({ kind: "approve", head: HEAD, base: "main" }, true, ["security review", "generic review"], host, undefined);
    expect(bodies).toHaveLength(1);
    const reviews = [review({ body: `${pullReviewMarker("APPROVE")}\n${bodies[0]}` })];
    expect(await decide(await environment(), answering(answer({ reviews })))).toBe(false);
  });
});

describe("conflictsWithBase", () => {
  const CONFLICTS =
    "review: aaaaaaa conflicts with its base branch, so GitHub has no merge of it to review and this run skips the review. The push that solves the conflict starts one.";
  const state = (mergeable: string, head = HEAD, approvals: unknown[] = []) => ({ data: { repository: { pullRequest: { headRefOid: head, mergeable, reviews: { nodes: approvals } } } } });
  /** Answers each read with the next body, and with the last one from then on. */
  const inTurn = (...bodies: unknown[]) => {
    let read = 0;
    return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(bodies[Math.min(read++, bodies.length - 1)])));
  };
  const conflicts = async (request: typeof fetch, env: Record<string, string | undefined> = {}, action = "synchronize", wait = async (_ms: number) => {}) => {
    const values = await environment(env, JSON.stringify(payload(action)));
    const read = (name: string) => values[name];
    return conflictsWithBase(await readTrigger(read), read, request, wait);
  };

  it.each(["opened", "synchronize", "reopened", "ready_for_review"])("holds back the review of a head that conflicts, on %s, and says so in one line", async (action) => {
    const request = inTurn(state("CONFLICTING"));
    const wait = vi.fn(async (_ms: number) => {});
    expect(await conflicts(request, {}, action, wait)).toBe(true);
    expect(lines).toEqual([CONFLICTS]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(wait.mock.calls).toEqual([[3_000]]);
    const sent = JSON.parse(String(request.mock.calls[0]?.[1]?.body)) as { query: string; variables: unknown };
    expect(sent.variables).toEqual({ owner: "klyro-sh", name: "klyro", number: 7 });
    expect(sent.query).toContain("reviews(last: 1, states: [APPROVED])");
  });

  it("waits while GitHub still works it out", async () => {
    expect(await conflicts(inTurn(state("UNKNOWN"), state("UNKNOWN"), state("CONFLICTING")))).toBe(true);
  });

  it.each<[string, unknown[], number]>([
    ["can merge", [state("MERGEABLE")], 1],
    ["can merge once GitHub worked it out", [state("UNKNOWN"), state("MERGEABLE")], 2],
    ["conflicts in one read only", [state("CONFLICTING"), state("MERGEABLE")], 2],
    ["conflicts in two reads that do not follow each other", [state("CONFLICTING"), state("UNKNOWN"), state("CONFLICTING"), state("UNKNOWN")], 5],
    ["stays unknown", [state("UNKNOWN")], 5],
    ["has another head by now", [state("CONFLICTING", OTHER)], 1],
    ["conflicts while an approval stands, which only a review withdraws", [state("CONFLICTING", HEAD, [{ state: "APPROVED" }])], 1],
    ["conflicts and got an approval between the reads", [state("CONFLICTING"), state("CONFLICTING", HEAD, [{ state: "APPROVED" }])], 2],
  ])("does not hold it back, and prints nothing, when the pull request %s", async (_name, bodies, reads) => {
    const request = inTurn(...bodies);
    expect(await conflicts(request)).toBe(false);
    expect(request).toHaveBeenCalledTimes(reads);
    expect(lines).toEqual([]);
  });

  it.each<[string, Record<string, string | undefined>]>([
    ["a comment started", { GITHUB_EVENT_NAME: "issue_comment" }],
    ["is local", { GITHUB_EVENT_NAME: undefined }],
    ["has no token", { GITHUB_TOKEN: "" }],
    ["reviews another pull request", { ZUKE_REVIEW_PR: "8" }],
  ])("asks GitHub nothing for a run that %s", async (_name, env) => {
    const request = inTurn(state("CONFLICTING"));
    expect(await conflicts(request, env)).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it.each<[string, () => typeof fetch]>([
    ["throws", () => async () => Promise.reject(new Error(MARKER))],
    ["answers 502", () => answering(MARKER, 502)],
    ["answers with errors beside data", () => answering({ ...state("CONFLICTING"), errors: [{ message: MARKER }] })],
    ["answers another shape", () => answering(state(MARKER))],
  ])("does not hold it back, with one line, when the read %s", async (_name, request) => {
    expect(await conflicts(request())).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines.join()).not.toContain(MARKER);
  });
});

describe("the review target", () => {
  it("skips both reviewers on a push that conflicts with the base branch", async () => {
    for (const [name, value] of Object.entries(await environment({}, JSON.stringify(payload("synchronize"))))) vi.stubEnv(name, value);
    vi.stubGlobal("fetch", answering({ data: { repository: { pullRequest: { headRefOid: HEAD, mergeable: "CONFLICTING", reviews: { nodes: [] } } } } }));
    if (captured.build === undefined) throw new Error("build.ts passed no build to run");
    const build = new captured.build() as ReviewBuild;
    const security = vi.spyOn(build.securityReview, "validate").mockResolvedValue();
    const general = vi.spyOn(build.generalReview, "validate").mockResolvedValue();
    expect((await execute(build, build.review, { silent: true, cache: false })).ok).toBe(true);
    expect(security).not.toHaveBeenCalled();
    expect(general).not.toHaveBeenCalled();
  });

  it.each([
    ["skips both reviewers and succeeds", [review()], 0, 1],
    ["runs both reviewers", [], 1, 2],
  ])("%s", async (_name, reviews, calls, reads) => {
    for (const [name, value] of Object.entries(await environment())) vi.stubEnv(name, value);
    const body = answer({ reviews });
    Object.assign(body.data.repository.pullRequest, { mergeable: "MERGEABLE" });
    const request = answering(body);
    vi.stubGlobal("fetch", request);
    if (captured.build === undefined) throw new Error("build.ts passed no build to run");
    const build = new captured.build() as ReviewBuild;
    const security = vi.spyOn(build.securityReview, "validate").mockResolvedValue();
    const general = vi.spyOn(build.generalReview, "validate").mockResolvedValue();

    const result = await execute(build, build.review, { silent: true, cache: false });

    expect(result.ok).toBe(true);
    expect(request).toHaveBeenCalledTimes(reads);
    expect(security).toHaveBeenCalledTimes(calls);
    expect(general).toHaveBeenCalledTimes(calls);
  });
});
