/**
 * `klyro change view|checks|list` (klyro-sh/klyro#160): reads of a pull
 * request through the code host. They run outside a worker's sandbox with the
 * owner's token, so these tests also prove what they refuse: another option,
 * a second argument or a crafted ref, before any token read or request.
 */
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { codeHostFor, createCodeHosts } from "../src/codehost/registry.js";
import type { GitHubClient } from "../src/github/client.js";
import { readChangeChecks } from "../src/github/pulls.js";
import { parseChangeRef } from "../src/refs.js";
import { safeText } from "../src/text.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const TOKEN = "fake-test-token";
const PR = parseChangeRef("o/r#10");
const RUN_URL = "https://github.com/o/r/actions/runs/1";

interface Seen {
  url: string;
  method: string;
  authorization: string | null;
  operation: string | undefined;
  query: string | undefined;
}

interface Rollup {
  contexts: { totalCount: number; nodes: unknown[] };
}

const run = (name: string, status: string, conclusion: string | null, detailsUrl: string | null = null) => ({ __typename: "CheckRun", name, status, conclusion, detailsUrl });
const status = (context: string, state: string, targetUrl: string | null = null) => ({ __typename: "StatusContext", context, state, targetUrl });
const rollup = (nodes: unknown[], totalCount = nodes.length): Rollup => ({ contexts: { totalCount, nodes } });

const MIXED = rollup([
  run("lint", "COMPLETED", "FAILURE", RUN_URL),
  run("test", "IN_PROGRESS", null),
  run("docs", "COMPLETED", "NEUTRAL"),
  run("e2e", "COMPLETED", "SKIPPED"),
  run("old", "COMPLETED", "CANCELLED"),
  status("klyro/proof", "SUCCESS", "http://x.example"),
  status("ci/x", "EXPECTED"),
  null,
]);

const checksAnswer = (statusCheckRollup: Rollup | null, oid = HEAD) => ({
  repository: { pullRequest: { headRefOid: HEAD, commits: { nodes: [{ commit: { oid, statusCheckRollup } }] } } },
});

const reviewAnswer = (head: string) => ({
  repository: {
    pullRequest: {
      state: "OPEN",
      headRefOid: head,
      reviewDecision: "APPROVED",
      author: { login: "owner" },
      commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: "SUCCESS" } } }] },
      reviews: { nodes: [] },
      comments: { nodes: [] },
    },
  },
});

const reply = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });

/** Every request any test here sent, checked after each one. */
const sent: Seen[] = [];

/** GitHub as the commands see it, and a way to run them. */
function world(answers: { reviewHead?: string; checks?: unknown; env?: Record<string, string> } = {}) {
  const gh = new FakeGitHub();
  const seen: Seen[] = [];
  /** What each run printed, a failed one included. */
  const printed: string[] = [];
  const { run: runner, calls } = fakeRunner(() => undefined);
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const query = url.endsWith("/graphql") ? (JSON.parse(String(init?.body)) as { query: string }).query.trim() : undefined;
    const operation = query === undefined ? undefined : /^\w+ (\w+)/.exec(query)?.[1];
    const request = { url, method: (init?.method ?? "GET").toUpperCase(), authorization: new Headers(init?.headers).get("authorization"), operation, query };
    seen.push(request);
    sent.push(request);
    if (operation === "KlyroWaitReview") return reply({ data: reviewAnswer(answers.reviewHead ?? HEAD) });
    if (operation === "KlyroChangeChecks") return reply(answers.checks);
    return gh.fetch(input, init);
  }) as typeof globalThis.fetch;
  const klyro = async (...args: string[]): Promise<string> => {
    let out = "";
    const program = buildProgram({
      env: answers.env ?? { GITHUB_TOKEN: TOKEN },
      paths: await tempPaths(),
      run: runner,
      out: (text) => {
        out += text;
      },
      fail: () => {},
      interactive: async () => 0,
      github: { fetch, throttle: false },
      clock: new FakeClock(),
    });
    // Neither setting reaches the subcommands registered already.
    for (const command of [program, ...program.commands.flatMap((c) => [c, ...c.commands])]) command.exitOverride().configureOutput({ writeErr: () => {} });
    try {
      await program.parseAsync(["node", "klyro", "change", ...args]);
    } finally {
      printed.push(out);
      // A run that fails is checked too.
      expect(out).not.toContain(TOKEN);
    }
    return out;
  };
  return { gh, seen, printed, calls, klyro };
}

const checksWorld = (statusCheckRollup: Rollup | null, oid = HEAD) => world({ checks: { data: checksAnswer(statusCheckRollup, oid) } });

function stubClient(answer: unknown) {
  const variables: Record<string, unknown>[] = [];
  const client = {
    graphql: async (_query: string, vars: Record<string, unknown>) => {
      variables.push(vars);
      return answer;
    },
  } as unknown as GitHubClient;
  return { client, variables };
}

afterEach(() => {
  for (const request of sent.splice(0)) {
    expect(request.url.startsWith("https://api.github.com/"), request.url).toBe(true);
    expect(request.authorization).toBe(`token ${TOKEN}`);
    if (request.method === "GET") continue;
    expect(request).toMatchObject({ method: "POST", url: "https://api.github.com/graphql" });
    expect(request.query?.startsWith("query "), request.query).toBe(true);
    expect(["KlyroWaitReview", "KlyroChangeChecks", "KlyroLinkedChanges"]).toContain(request.operation);
  }
});

describe("klyro change view", () => {
  it("prints the change's state, head, base, checks and review decision", async () => {
    const w = world();
    w.gh.addPull("o/r#10");
    expect(await w.klyro("view", "o/r#10")).toBe(
      ["o/r#10  open", "  https://github.com/o/r/pull/10", `  head: ${HEAD}`, "  base: main", "  checks: success", "  review: approved", ""].join("\n"),
    );
    expect(w.seen.map((r) => r.operation ?? r.url).sort()).toEqual(["KlyroWaitReview", "https://api.github.com/repos/o/r/pulls/10"]);
  });

  it("prints the same as JSON", async () => {
    const w = world();
    w.gh.addPull("o/r#10");
    expect(JSON.parse(await w.klyro("view", "o/r#10", "--json"))).toEqual({
      ref: "o/r#10",
      url: "https://github.com/o/r/pull/10",
      state: "open",
      headSha: HEAD,
      baseRef: "main",
      checks: "success",
      review: "approved",
    });
  });

  it("shows the checks as pending when the head moved between its two reads", async () => {
    const w = world({ reviewHead: OTHER });
    w.gh.addPull("o/r#10");
    const text = await w.klyro("view", "o/r#10");
    expect(text).toContain("\n  checks: pending (head moved)\n");
    expect(text).toContain(`\n  head: ${HEAD}\n`);
    expect(JSON.parse(await w.klyro("view", "o/r#10", "--json"))).toMatchObject({ headSha: HEAD, checks: "pending" });
  });
});

describe("readChangeChecks", () => {
  it("maps check runs and statuses to one state each, failures first, with only https links", async () => {
    const { client, variables } = stubClient(checksAnswer(MIXED));
    expect(await readChangeChecks(client, PR)).toEqual({
      headSha: HEAD,
      stale: false,
      truncated: false,
      checks: [
        { name: "lint", state: "failure", url: RUN_URL },
        { name: "old", state: "failure", url: "" },
        { name: "ci/x", state: "pending", url: "" },
        { name: "test", state: "pending", url: "" },
        { name: "docs", state: "success", url: "" },
        { name: "klyro/proof", state: "success", url: "" },
        { name: "e2e", state: "skipped", url: "" },
      ],
    });
    expect(variables).toEqual([{ owner: "o", repo: "r", number: 10 }]);
  });

  it("counts a completed run without a conclusion, and an error status, as failures", async () => {
    const { client } = stubClient(checksAnswer(rollup([run("odd", "COMPLETED", null), status("ci/y", "ERROR"), status("ci/z", "PENDING")])));
    expect((await readChangeChecks(client, PR)).checks.map((c) => [c.name, c.state])).toEqual([["ci/y", "failure"], ["odd", "failure"], ["ci/z", "pending"]]);
  });

  it("orders names by code unit, not by locale", async () => {
    const { client } = stubClient(checksAnswer(rollup(["b", "a", "B"].map((name) => run(name, "COMPLETED", "SUCCESS")))));
    expect((await readChangeChecks(client, PR)).checks.map((c) => c.name)).toEqual(["B", "a", "b"]);
  });

  it("says so when GitHub has no such pull request", async () => {
    const { client } = stubClient({ repository: { pullRequest: null } });
    await expect(readChangeChecks(client, PR)).rejects.toThrow("GitHub has no pull request o/r#10");
  });

  it.each([
    ["no commits", { repository: { pullRequest: { headRefOid: HEAD } } }],
    ["a check of a kind it does not know", checksAnswer(rollup([{ __typename: "Other", name: "x" }]))],
    ["no repository field", {}],
  ])("names the pull request when GitHub's answer has %s", async (_case, answer) => {
    await expect(readChangeChecks(stubClient(answer).client, PR)).rejects.toThrow("GitHub answered the checks read of o/r#10 in an unexpected shape");
  });

  it("is what the code host answers with", async () => {
    const { client } = stubClient(checksAnswer(MIXED));
    expect(await codeHostFor(createCodeHosts(client), PR).changeChecks(PR)).toEqual(await readChangeChecks(client, PR));
  });
});

describe("klyro change checks", () => {
  it("prints the counts, then each check, and does not fail on a failed check", async () => {
    const lines = (await checksWorld(MIXED).klyro("checks", "o/r#10")).split("\n");
    expect(lines.slice(0, 3)).toEqual([`o/r#10 head ${HEAD}: 2 failed, 2 pending, 2 passed, 1 skipped`, `  failure  lint  ${RUN_URL}`, "  failure  old"]);
    expect(lines).toHaveLength(9);
  });

  it("lists no check while the last commit is not the head yet", async () => {
    const w = checksWorld(MIXED, OTHER);
    expect(await w.klyro("checks", "o/r#10")).toBe(`o/r#10 head ${HEAD}: checks not reported for the head yet\n`);
    expect(JSON.parse(await w.klyro("checks", "o/r#10", "--json"))).toEqual({ ref: "o/r#10", headSha: HEAD, stale: true, truncated: false, checks: [] });
  });

  it("says when the head has no checks", async () => {
    expect(await checksWorld(null).klyro("checks", "o/r#10")).toBe(`o/r#10 head ${HEAD}: no checks\n`);
  });

  it("says when GitHub holds more checks than were read", async () => {
    const w = checksWorld(rollup([run("lint", "COMPLETED", "SUCCESS")], 150));
    expect((await w.klyro("checks", "o/r#10")).trimEnd().split("\n").at(-1)).toBe("  more checks than shown");
    expect(JSON.parse(await w.klyro("checks", "o/r#10", "--json"))).toMatchObject({ truncated: true, checks: [{ name: "lint", state: "success", url: "" }] });
  });

  it("writes out a terminal escape in a check's name", async () => {
    const text = await checksWorld(rollup([run("evil\u001b[2Jname", "COMPLETED", "SUCCESS")])).klyro("checks", "o/r#10");
    expect(text).toContain(String.raw`evil\u001b[2Jname`);
    expect(text).not.toContain("\u001b");
  });

  it("writes out C1 and bidi characters, in text and in JSON", async () => {
    const name = "a\u009b2Jb\u202ec";
    const w = checksWorld(rollup([status(name, "SUCCESS")]));
    const [text, json] = [await w.klyro("checks", "o/r#10"), await w.klyro("checks", "o/r#10", "--json")];
    for (const out of [text, json]) expect(out).not.toMatch(/[\u009b\u202e]/);
    expect((JSON.parse(json) as { checks: Array<{ name: string }> }).checks[0]?.name).toBe(safeText(name));
  });
});

describe("klyro change list", () => {
  it("prints the changes that close a ticket, or that none does", async () => {
    const w = world();
    w.gh.addIssue("o/r#2");
    w.gh.addIssue("o/r#3");
    w.gh.addPull("o/r#9", { state: "CLOSED", isDraft: true, closes: ["o/r#2"] });
    w.gh.addPull("o/r#10", { closes: ["o/r#2"] });
    expect(await w.klyro("list", "o/r#2")).toBe("o/r#10  open  owner  https://github.com/o/r/pull/10\no/r#9  closed draft  owner  https://github.com/o/r/pull/9\n");
    expect(JSON.parse(await w.klyro("list", "o/r#2", "--json"))).toEqual([
      { ref: "o/r#10", url: "https://github.com/o/r/pull/10", state: "open", draft: false, author: "owner" },
      { ref: "o/r#9", url: "https://github.com/o/r/pull/9", state: "closed", draft: true, author: "owner" },
    ]);
    expect(await w.klyro("list", "o/r#3")).toBe("no change closes o/r#3\n");
    expect(JSON.parse(await w.klyro("list", "o/r#3", "--json"))).toEqual([]);
    // One request each, however many changes are open.
    expect(w.seen.map((r) => r.operation)).toEqual(Array(4).fill("KlyroLinkedChanges"));
  });

  it.each([[[]], [["--json"]]])("fails with the read's own error when the ticket cannot be read, and prints nothing: %j", async (options) => {
    const w = world();
    w.gh.addIssue("o/r#2");
    w.gh.failBatched.set("o/r#2", "zz-list-error");
    for (const [ticket, message] of [
      ["o/r#2", "zz-list-error"],
      ["o/r#4", "o/r#4 was not found, or this token cannot read it"],
    ] as const) {
      const error = await w.klyro("list", ticket, ...options).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(message);
      expect((error as Error).message).not.toContain(TOKEN);
    }
    expect(w.printed).toEqual(["", ""]);
  });
});

describe("what klyro change refuses", () => {
  it.each([
    [["view", "o/r#10", "--hostname", "evil.example"]],
    [["view", "o/r#10", "-R", "evil/r"]],
    [["view", "o/r#10", "o/r#11"]],
    [["checks", "o/r#10", "--repo", "evil/r"]],
    [["list", "o/r#2", "--search", "x"]],
    [["view", "-x/r#1"]],
  ])("another option or argument, with no request: %j", async (args) => {
    // Without a token in the environment, a sign-in would run gh.
    for (const env of [{ GITHUB_TOKEN: TOKEN }, {}]) {
      const w = world({ env });
      await expect(w.klyro(...args)).rejects.toThrow(/unknown option|too many arguments/);
      expect(w.seen).toEqual([]);
      expect(w.calls).toEqual([]);
    }
  });

  it.each([
    [["view", "--", "-x/r#1"]],
    [["view", "../r#1"]],
    [["view", "https://evil.example/o/r/issues/1"]],
    [["view", "o/r#0"]],
    [["checks", "../r#1"]],
    [["list", "o/r"]],
  ])("a ref it cannot read, before any sign-in or request: %j", async (args) => {
    // Without a token in the environment, a sign-in would run gh.
    for (const env of [{ GITHUB_TOKEN: TOKEN }, {}]) {
      const w = world({ env });
      await expect(w.klyro(...args)).rejects.toThrow("owner/repo#123");
      expect(w.seen).toEqual([]);
      expect(w.calls).toEqual([]);
    }
  });

  it.each([[[]], [["--json"]]])("never puts the token in an error or the output of a failed run: %j", async (options) => {
    const missing = world();
    const failed = world({ checks: { data: null, errors: [{ message: "zz-error-marker" }] } });
    const errors = [
      await missing.klyro("view", "o/r#10", ...options).catch((e: unknown) => e),
      await failed.klyro("checks", "o/r#10", ...options).catch((e: unknown) => e),
    ];
    expect(errors[0]).toMatchObject({ status: 404 });
    expect(String(errors[1])).toContain("zz-error-marker");
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(TOKEN);
    }
  });
});
