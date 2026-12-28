/**
 * The read behind `klyro worker issue` on GitHub (klyro-sh/klyro#730): an
 * issue's title, body and every comment, whole or not at all.
 */
import { describe, expect, it } from "vitest";
import { createGitHubClient } from "../src/github/client.js";
import { parseTicketRef } from "../src/refs.js";
import { createTrackers } from "../src/tracker/registry.js";
import { TicketNotFoundError } from "../src/tracker/tracker.js";
import { type FakeComment, FakeGitHub } from "./fake-github.js";

const REF = parseTicketRef("o/r#2");

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** `answers` holds what the nth request gets in place of the fake's answer. */
function world(answers: Readonly<Record<number, () => Response>> = {}) {
  const gh = new FakeGitHub();
  let asked = 0;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => answers[++asked]?.() ?? gh.fetch(input, init)) as typeof globalThis.fetch;
  const tracker = createTrackers(createGitHubClient({ outgoing: undefined, token: "t", fetch, throttle: false, onWarn: () => {} })).github;
  const say = (body: string, fields: Partial<FakeComment> = {}) => Object.assign(gh.addComment("o/r#2", body, "alice"), fields);
  return { gh, say, asked: () => asked, read: () => tracker.readConversation(REF) };
}

/** An issue with 101 comments, so that its read takes two pages. */
function twoPages(second?: () => Response) {
  const w = world(second === undefined ? {} : { 2: second });
  w.gh.addIssue("o/r#2", { title: "T", body: "B" });
  for (let i = 1; i <= 101; i++) w.say(`comment ${i}`);
  return w;
}

const node = { fullDatabaseId: "1", author: null, createdAt: "2026-12-10T10:00:00Z", url: "https://github.com/x", body: "x", isMinimized: false };
const page = (nodes: unknown[], hasNextPage = false, endCursor: string | null = null) => ({
  data: { repository: { issue: { title: "T", body: "B", state: "OPEN", comments: { pageInfo: { hasNextPage, endCursor }, nodes } } } },
});

describe("the read of a GitHub issue's conversation", () => {
  it("gives 101 comments whole and in order over two pages", async () => {
    const w = twoPages();
    const { comments, ...rest } = await w.read();
    expect(rest).toEqual({ title: "T", body: "B", closed: false });
    expect(comments.map((c) => c.body)).toEqual(Array.from({ length: 101 }, (_, i) => `comment ${i + 1}`));
    expect(w.gh.requests.map((r) => [r.operation, r.variables?.after])).toEqual([
      ["KlyroIssueConversation", null],
      ["KlyroIssueConversation", "cursor-100"],
    ]);
  });

  it("says that a closed issue is closed", async () => {
    const w = world();
    w.gh.addIssue("o/r#2", { state: "CLOSED" });
    expect(await w.read()).toMatchObject({ closed: true, comments: [] });
  });

  it.each<[string, () => Response, string]>([
    ["is refused", () => reply({ message: "zz-forbidden" }, 403), "zz-forbidden"],
    ["holds an error beside its data", () => reply({ ...page([node]), errors: [{ message: "zz-partial" }] }), "zz-partial"],
    ["has another shape", () => reply({ data: { repository: { issue: { title: "T", body: "B", state: "OPEN" } } } }), "unexpected shape"],
    ["has no title", () => reply({ data: { repository: { issue: { body: "B", state: "OPEN" } } } }), "unexpected shape"],
    ["has a null node", () => reply(page([node, null])), "unexpected shape"],
    ["says there are more and gives no cursor", () => reply(page([node], true)), "unexpected shape"],
    ["says there are more and gives the cursor it was asked for", () => reply(page([node], true, "cursor-100")), "unexpected shape"],
  ])("rejects when the second page %s", async (_, second, message) => {
    const w = twoPages(second);
    await expect(w.read()).rejects.toThrow(message);
    expect(w.asked()).toBe(2);
  });

  it("reads a bot, a deleted account, a hidden comment and a link that is not https", async () => {
    const w = world();
    w.gh.addIssue("o/r#2");
    w.say("a", { author: "klyro-bee", type: "Bot", at: "2026-12-10T10:00:00Z" });
    w.say("b", { authorGone: true });
    w.say("c", { hidden: true });
    w.say("d", { url: "javascript:alert(1)" });
    const { comments } = await w.read();
    expect(comments[0]).toEqual({ id: "9001", author: "klyro-bee", bot: true, at: "2026-12-10T10:00:00Z", url: "https://github.com/o/r/issues/2#issuecomment-9001", body: "a", hidden: false });
    expect(comments.slice(1)).toMatchObject([
      { author: "", bot: false, hidden: false },
      { author: "alice", bot: false, hidden: true },
      { url: "", body: "d" },
    ]);
  });

  it("does not find a pull request's number", async () => {
    const w = world();
    w.gh.addIssue("o/r#2");
    w.gh.addPull("o/r#2");
    const error = await w.read().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TicketNotFoundError);
    expect((error as TicketNotFoundError).ref).toEqual(REF);
  });

  it("passes any other error on", async () => {
    const forbidden = { data: { repository: { issue: null } }, errors: [{ type: "FORBIDDEN", path: ["repository", "issue"], message: "zz-forbidden" }] };
    const error = await world({ 1: () => reply(forbidden) }).read().catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(TicketNotFoundError);
    expect(String(error)).toContain("zz-forbidden");
  });
});
