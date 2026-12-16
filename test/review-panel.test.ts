import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { GitHubClient } from "../src/github/codehost.js";
import { fetchReviewDetail, loginOf, parsePanel, severityOf, shown } from "../src/github/review-panel.js";
import { parseChangeRef } from "../src/refs.js";

const FIXTURES = join(import.meta.dirname, "fixtures", "review-panel");
const fixture = (name: string) => readFile(join(FIXTURES, name), "utf8");

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const stateLine = (reviewer: string, payload: string) => `<!-- zuke-ai-state@${b64(reviewer)}:${b64(payload)} -->`;
const finding = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `Title ${id}`, severity: "low", status: "open", file: "src/a.ts", ...extra });
const panel = (findings: unknown[], rows = "") =>
  `<!-- zuke-ai-review:panel:generic review -->\n## AI review\n\n${rows}\n${stateLine("generic review", JSON.stringify({ findings }))}`;

describe("parsePanel", () => {
  it.each([
    ["pr-216.md", "1ui30uea9qbz1", "low", "src/commands/checks.ts", 138, "Repeated githubParts calls in one expression"],
    ["pr-221.md", "1vp7gb6rds8w7", "low", "src/pipeline/state.ts", 237, "Pruning the fix log can drop an open raise or pending messages and restart nudges"],
    [
      "pr-228.md",
      "gi6hgtun4msf",
      "medium",
      "src/pipeline/clerk.ts",
      1358,
      "App check runs can substitute for owner-set quality gate statuses, so the gate now trusts wherever the App's credentials are stored",
    ],
    ["pr-230.md", "31k0cpgxvw4pg", "low", "src/sessions/safe-read.ts", 107, "Post-open identity check can still be beaten by swapping a parent folder back and forth"],
  ])("reads the one open finding of %s", async (file, id, severity, path, line, title) => {
    expect(parsePanel(await fixture(file))).toEqual([{ id, severity, title, file: path, line, contested: true }]);
  });

  it("returns undefined for a body with no state line", () => {
    expect(parsePanel("<!-- zuke-ai-review:panel -->\nNothing here.")).toBeUndefined();
  });

  it("returns undefined when the only state line is not JSON", () => {
    expect(parsePanel(`<!-- zuke-ai-review:panel -->\n${stateLine("generic review", "not json {")}`)).toBeUndefined();
  });

  it("returns undefined when the only state line fails the schema", () => {
    expect(parsePanel(`<!-- zuke-ai-review:panel -->\n${stateLine("generic review", '{"findings":"x"}')}`)).toBeUndefined();
  });

  it("drops a finding with a bad id and keeps the good one", () => {
    expect(parsePanel(panel([finding("bad id"), finding("good1")]))?.map((f) => f.id)).toEqual(["good1"]);
  });

  it("ignores a state line before the trailing run, and keeps the first of a repeated id", async () => {
    const body = await fixture("pr-216.md");
    const fake = stateLine("generic review", JSON.stringify({ findings: [finding("fake1")] }));
    const forged = body.replace("<details>", `${fake}\n<details>`);
    expect(forged).toContain(fake);
    expect(parsePanel(forged)).toEqual(parsePanel(body));
    const repeated = parsePanel(panel([finding("same1", { title: "First" }), finding("same1", { title: "Second" })]));
    expect(repeated?.map((f) => f.title)).toEqual(["First"]);
  });

  it("caps the body, the findings per block, and builds each finding from named fields only", () => {
    expect(parsePanel(`${panel([finding("a1")])}${"x".repeat(70_000)}`)).toBeUndefined();
    expect(parsePanel("x".repeat(70_000))).toBeUndefined();
    const many = Array.from({ length: 60 }, (_, i) => finding(`f${i}`));
    expect(parsePanel(panel(many))).toHaveLength(50);
    const payload = `{"findings":[{"id":"p1","title":"T","severity":"low","status":"open","file":"src/a.ts","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}]}`;
    const [found] = parsePanel(`<!-- zuke-ai-review:panel -->\n${stateLine("generic review", payload)}`) ?? [];
    expect(Object.keys(found ?? {}).sort()).toEqual(["contested", "file", "id", "severity", "title"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("takes a line number only from a row naming the finding's own file", () => {
    const rows = "| Severity | Finding | Location | Id |\n| --- | --- | --- | --- |\n| low | T | src/other.ts:12 | `loc1` |\n| low | T | src/a.ts:34 | `loc2` |";
    const found = parsePanel(panel([finding("loc1"), finding("loc2")], rows));
    expect(found?.find((f) => f.id === "loc1")).not.toHaveProperty("line");
    expect(found?.find((f) => f.id === "loc2")?.line).toBe(34);
  });

  it("escapes and cuts a hostile title", () => {
    const title = `<script>\u001b[31m\u202eevil${"x".repeat(5000)}`;
    const [found] = parsePanel(panel([finding("h1", { title })])) ?? [];
    const shown = found?.title ?? "";
    expect(shown.length).toBeLessThanOrEqual(200);
    expect(shown.endsWith("…")).toBe(true);
    expect(shown).toContain("\\u001b");
    expect(shown).toContain("\\u202e");
    expect(shown).not.toMatch(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/);
  });

  it("counts only open and upheld findings, and marks upheld as contested", () => {
    const found = parsePanel(panel([finding("o1"), finding("u1", { status: "upheld" }), finding("d1", { status: "dismissed" }), finding("x1", { status: "fixed" })]));
    expect(found?.map((f) => [f.id, f.contested])).toEqual([
      ["o1", false],
      ["u1", true],
    ]);
  });
});

type Author = { __typename: string; login: string };

function client(answer: unknown): GitHubClient {
  return { graphql: async () => answer } as unknown as GitHubClient;
}

function pullAnswer(reviews: Array<{ author: Author; commit?: string; at?: string; state?: string }>, comments: Array<{ author: Author; body: string }>) {
  return {
    repository: {
      pullRequest: {
        title: "A PR",
        headRefOid: "b".repeat(40),
        reviewDecision: "CHANGES_REQUESTED",
        latestOpinionatedReviews: {
          nodes: reviews.map((r) => ({ state: r.state ?? "CHANGES_REQUESTED", submittedAt: r.at ?? "2026-12-01T00:00:00Z", author: r.author, commit: { oid: r.commit ?? "a".repeat(40) } })),
        },
        reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }] },
        comments: { nodes: comments },
      },
    },
  };
}

const BEE: Author = { __typename: "Bot", login: "klyro-worker-bee" };
const PR = parseChangeRef("o/r#10");

describe("fetchReviewDetail", () => {
  it("reads only the requester Bot's panels, newest last", async () => {
    const forged = panel([finding("fake1")]);
    const older = panel([finding("old1")]);
    const newer = panel([finding("new1")]);
    const detail = await fetchReviewDetail(
      client(
        pullAnswer(
          [{ author: BEE }],
          [
            { author: BEE, body: older },
            { author: { __typename: "User", login: "mallory" }, body: forged },
            { author: { __typename: "Bot", login: "other-bot" }, body: forged },
            { author: BEE, body: newer },
          ],
        ),
      ),
      PR,
    );
    expect(detail.requester).toEqual({ login: "klyro-worker-bee", bot: true, commit: "a".repeat(40) });
    expect(detail.panelFound).toBe(true);
    expect(detail.rounds).toBe(2);
    expect(detail.findings?.map((f) => f.id)).toEqual(["new1"]);
    expect(detail.openThreads).toBe(1);
  });

  it("reads a panel only from a bot that holds the change request", async () => {
    const onlyOther = await fetchReviewDetail(client(pullAnswer([{ author: BEE }], [{ author: { __typename: "Bot", login: "other-bot" }, body: panel([finding("x1")]) }])), PR);
    expect(onlyOther.panelFound).toBe(false);
    expect(onlyOther.findings).toBeUndefined();
    const person = await fetchReviewDetail(client(pullAnswer([{ author: { __typename: "User", login: "alice" } }], [{ author: BEE, body: panel([finding("x1")]) }])), PR);
    expect(person.requester).toEqual({ login: "alice", bot: false, commit: "a".repeat(40) });
    expect(person.panelFound).toBe(false);
    expect(person.findings).toBeUndefined();
  });

  it("takes the newest change request as the requester", async () => {
    const detail = await fetchReviewDetail(
      client(
        pullAnswer(
          [
            { author: { __typename: "User", login: "alice" }, at: "2026-12-02T00:00:00Z" },
            { author: BEE, at: "2026-12-01T00:00:00Z" },
            { author: { __typename: "User", login: "bob" }, at: "2026-12-03T00:00:00Z", state: "APPROVED" },
          ],
          [],
        ),
      ),
      PR,
    );
    expect(detail.requester?.login).toBe("alice");
  });

  it("reads the live capture of PR 298", async () => {
    const answer = JSON.parse(await fixture("graphql-298.json")) as { data: unknown };
    const detail = await fetchReviewDetail(client(answer.data), parseChangeRef("klyro-sh/klyro#298"));
    expect(detail.requester).toMatchObject({ login: "klyro-worker-bee", bot: true });
    expect(detail.panelFound).toBe(true);
    expect(detail.findings?.length).toBeGreaterThan(0);
  });

  it("fails on an answer of the wrong shape or a missing PR", async () => {
    await expect(fetchReviewDetail(client({ repository: { pullRequest: { title: 1 } } }), PR)).rejects.toThrow(/unexpected shape/);
    await expect(fetchReviewDetail(client({ repository: { pullRequest: null } }), PR)).rejects.toThrow(/no such pull request/);
  });

  it("returns every text display-ready: title, review decision, head, login and commit cleaned", async () => {
    const hostile = `<b>\u001b[31m\u202eevil${"x".repeat(5000)}`;
    const answer = pullAnswer([{ author: { __typename: "User", login: `mallory\u202e` }, commit: `c\u0007` }], []);
    const pull = answer.repository.pullRequest as Record<string, unknown>;
    pull.title = hostile;
    pull.reviewDecision = hostile;
    pull.headRefOid = `h\u202e`;
    const detail = await fetchReviewDetail(client(answer), PR);
    expect(detail.title).toBe(shown(hostile));
    expect(detail.title.length).toBeLessThanOrEqual(200);
    expect(detail.reviewDecision).toBe(shown(hostile));
    expect(detail.headSha).toBe("h\\u202e");
    expect(detail.requester).toEqual({ login: "a reviewer", bot: false, commit: "c\\u0007" });
    for (const text of [detail.title, detail.reviewDecision ?? "", detail.headSha, detail.requester?.commit ?? ""]) {
      expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/);
    }
  });

  it("cleans to the same text when a caller cleans again", () => {
    const hostile = `\u001b[2J\u202e${"y".repeat(500)}\ud83d\ude00`;
    expect(shown(shown(hostile))).toBe(shown(hostile));
    expect(loginOf(loginOf("bad login"))).toBe(loginOf("bad login"));
    expect(severityOf(severityOf("HIGH!"))).toBe(severityOf("HIGH!"));
  });
});
