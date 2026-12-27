/**
 * What GitHub's branch protection says about signed commits
 * (klyro-sh/klyro#701): a part that could not be read must never pass for
 * "not required", or a manager lets workers push commits that cannot merge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGitHubClient } from "../src/github/client.js";
import { readBranchProtection } from "../src/github/protection.js";

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

const documentation_url = "https://docs.github.com/rest/branches/branch-protection#get-branch-protection";
const classic = (body: Record<string, unknown>): Answer => ({ status: 200, body: { enforce_admins: { enabled: true }, ...body } });
const refused = (status: number, message: string): Answer => ({ status, body: { message, documentation_url, status: String(status) } });

const ENABLED = classic({ required_signatures: { enabled: true } });
const DISABLED = classic({ required_signatures: { enabled: false } });
const NOT_PROTECTED = refused(404, "Branch not protected");
const FORBIDDEN = refused(403, "Resource not accessible by personal access token");

const SIGNED = { type: "required_signatures", ruleset_id: 7 };
const OTHER = { type: "deletion", ruleset_id: 7 };

/** Reads the protection of o/r's branch `trunk` from these answers. */
async function read(rules: readonly unknown[], protection: Answer) {
  const requests: string[] = [];
  const answers: Record<string, Answer> = {
    "/repos/o/r": { status: 200, body: { default_branch: "trunk" } },
    "/repos/o/r/rules/branches/trunk?per_page=100": { status: 200, body: rules },
    "/repos/o/r/branches/trunk/protection": protection,
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = `${url.pathname}${url.search}`;
    requests.push(`${init?.method ?? "GET"} ${path}`);
    const answer = answers[path] ?? { status: 200, body: { name: "main", bypass_actors: [] } };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  const client = createGitHubClient({ outgoing: undefined, token: "t", fetch, throttle: false, onWarn: () => {} });
  const pending = readBranchProtection(client, "o", "r");
  // The client waits between its tries after a 500.
  await vi.runAllTimersAsync();
  return { protection: await pending, requests };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("readBranchProtection: signed commits", () => {
  it.each<[string, readonly unknown[], Answer, string]>([
    ["a rule, and no classic protection", [OTHER, SIGNED], NOT_PROTECTED, "required"],
    ["a rule, and classic protection that cannot be read", [SIGNED], FORBIDDEN, "required"],
    ["a rule, and classic protection without it", [SIGNED], DISABLED, "required"],
    ["a rule on a full page", [...Array<unknown>(99).fill(OTHER), SIGNED], DISABLED, "required"],
    ["classic protection alone", [], ENABLED, "required"],
    ["classic protection, and a full page of other rules", Array<unknown>(100).fill(OTHER), ENABLED, "required"],
    ["classic protection without it", [OTHER], DISABLED, "not-required"],
    ["no classic protection", [], NOT_PROTECTED, "not-required"],
    ["99 other rules", Array<unknown>(99).fill(OTHER), DISABLED, "not-required"],
    ["classic protection answered 403", [OTHER], FORBIDDEN, "not-known"],
    ["classic protection answered 500", [], refused(500, "Server Error"), "not-known"],
    ["classic protection answered 404 with another message", [], refused(404, "Not Found"), "not-known"],
    ["a 403 with the message of a branch without protection", [], refused(403, "Branch not protected"), "not-known"],
    ["classic protection that does not say", [], classic({}), "not-known"],
    ["classic protection that says something else", [], classic({ required_signatures: { enabled: "false" } }), "not-known"],
    ["a full page of other rules, and classic protection without it", Array<unknown>(100).fill(OTHER), DISABLED, "not-known"],
    ["a full page of other rules, and no classic protection", Array<unknown>(100).fill(OTHER), NOT_PROTECTED, "not-known"],
  ])("%s", async (_case, rules, protection, signatures) => {
    expect((await read(rules, protection)).protection.signatures).toBe(signatures);
  });

  it("keeps classicUnreadable as it was: set for a 403, not for a 404", async () => {
    expect((await read([], FORBIDDEN)).protection.classicUnreadable).toBe("classic protection needs admin access to read");
    expect((await read([], refused(404, "Not Found"))).protection).not.toHaveProperty("classicUnreadable");
  });

  it("sends the repo, the branch's rules, classic protection and one request per ruleset, and no other", async () => {
    const { requests } = await read([SIGNED, OTHER, { type: "pull_request", ruleset_id: 8 }], DISABLED);
    expect(requests).toEqual([
      "GET /repos/o/r",
      "GET /repos/o/r/rules/branches/trunk?per_page=100",
      "GET /repos/o/r/branches/trunk/protection",
      "GET /repos/o/r/rulesets/7",
      "GET /repos/o/r/rulesets/8",
    ]);
  });
});
