/** The history of a ticket's body, against recorded answers of GitHub (klyro-sh/klyro#1193). */
import { describe, expect, it } from "vitest";
import { sectionChange } from "../src/drafts/approved-sections.js";
import { createGitHubClient } from "../src/github/client.js";
import { GitHubTracker } from "../src/github/tracker.js";
import { parseTicketRef } from "../src/refs.js";
import { TicketNotFoundError } from "../src/tracker/tracker.js";
import { linearWorld } from "./fake-linear.js";

const REF = parseTicketRef("o/r#2");
const CREATED = "2026-12-30T01:00:00Z";
const [LATER, LATEST] = ["2026-12-30T02:00:00Z", "2026-12-30T03:00:00Z"];
const user = (login: string) => ({ __typename: "User", login });
const bot = (login: string) => ({ __typename: "Bot", login });
const entry = (diff: string | null, editor: object | null, editedAt = LATER, deletedAt: string | null = null) => ({ editedAt, deletedAt, diff, editor });

/** GitHub's answer for an issue of the owner with the body "now", edited last at LATEST. */
const issueWith = (nodes: unknown[], fields: object = {}) => ({
  data: { viewer: { login: "olive" }, repository: { issue: { body: "now", createdAt: CREATED, lastEditedAt: LATEST, author: user("olive"), userContentEdits: { nodes }, ...fields } } },
});

function read(answer: unknown) {
  const queries: string[] = [];
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    queries.push(String((JSON.parse(String(init?.body)) as { query: string }).query));
    return Response.json(answer);
  }) as typeof globalThis.fetch;
  const tracker = new GitHubTracker(createGitHubClient({ outgoing: undefined, token: "t", fetch, throttle: false, onWarn: () => {} }));
  return { queries, history: tracker.readBodyHistory(REF) };
}
const editsOf = async (answer: unknown) => (await read(answer).history).edits;
const olive = { login: "olive", isUser: true };

describe("readBodyHistory on GitHub", () => {
  it("gives a body never edited as its one entry, by the author", async () => {
    const { history, queries } = read(issueWith([], { lastEditedAt: null }));
    expect(await history).toEqual({ body: "now", viewer: "olive", edits: [{ body: "now", editor: olive, at: CREATED }] });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("userContentEdits(first: 50)");
    expect(await editsOf(issueWith([], { lastEditedAt: null, author: null }))).toEqual([{ body: "now", at: CREATED }]);
  });

  it("gives each edit with the body after it, newest first, in one request", async () => {
    const { history, queries } = read(issueWith([entry("now", user("mallory"), LATEST), entry("then", user("olive")), entry("first", user("olive"), CREATED)]));
    expect(await history).toEqual({
      body: "now",
      viewer: "olive",
      edits: [{ body: "now", editor: { login: "mallory", isUser: true }, at: LATEST }, { body: "then", editor: olive, at: LATER }, { body: "first", editor: olive, at: CREATED }],
    });
    expect(queries).toHaveLength(1);
  });

  it("leaves no entry out: a deleted one has no body, and a missing one has nothing", async () => {
    const newest = entry("now", user("olive"), LATEST);
    const kept = { body: "now", editor: olive, at: LATEST };
    expect(await editsOf(issueWith([newest, entry("gone", user("olive"), LATER, LATEST)]))).toEqual([kept, { editor: olive, at: LATER }]);
    expect(await editsOf(issueWith([newest, entry(null, user("olive"))]))).toEqual([kept, { editor: olive, at: LATER }]);
    expect(await editsOf(issueWith([newest, null, entry("first", user("olive"), CREATED)]))).toEqual([kept, {}, { body: "first", editor: olive, at: CREATED }]);
  });

  it("gives an edited issue without entries an empty list", async () => {
    expect(await editsOf(issueWith([]))).toEqual([]);
    expect(await editsOf(issueWith([], { userContentEdits: null }))).toEqual([]);
  });

  it("marks an app, whose login never passes for the owner's", async () => {
    const section = (text: string) => `<!-- klyro:approved -->\n${text}\n<!-- /klyro:approved -->`;
    const edited = await read(issueWith([entry(section("b"), bot("olive"), LATEST), entry(section("a"), user("olive"))], { body: section("b") })).history;
    expect(edited.edits[0]?.editor).toEqual({ login: "olive", isUser: false });
    expect(sectionChange(edited, "0".repeat(64))).toMatchObject({ by: "other", login: "olive" });

    const authored = await read(issueWith([], { lastEditedAt: null, author: bot("olive") })).history;
    expect(authored.edits[0]?.editor).toEqual({ login: "olive", isUser: false });
    // The same app as the author of the section's present text, above an older one.
    const opened = { ...authored, body: section("b"), edits: [{ ...authored.edits[0], body: section("b") }, { body: section("a"), editor: olive }] };
    expect(sectionChange(opened, "0".repeat(64))).toMatchObject({ by: "other", login: "olive" });
  });

  it("gives no editor for a deleted account", async () => {
    expect(await editsOf(issueWith([entry("now", null, LATEST)]))).toEqual([{ body: "now", at: LATEST }]);
  });

  it("does not find an issue that is not there", async () => {
    const missing = { data: { viewer: { login: "olive" }, repository: { issue: null } }, errors: [{ type: "NOT_FOUND", path: ["repository", "issue"], message: "Could not resolve to an Issue with the number of 2." }] };
    await expect(read(missing).history).rejects.toBeInstanceOf(TicketNotFoundError);
    await expect(read({ data: { viewer: { login: "olive" }, repository: null } }).history).rejects.toBeInstanceOf(TicketNotFoundError);
  });

  it("refuses an answer of another shape without repeating it", async () => {
    const error = await read(issueWith([{ diff: "a secret text" }])).history.catch((e: unknown) => e as Error);
    expect((error as Error).message).toBe("GitHub answered the body history read of o/r#2 in an unexpected shape; run the same command again");
  });
});

it("gives the body and no entries on Linear", async () => {
  const { tracker, seed, editBodyAs } = await linearWorld();
  const ref = seed("Zed/App#100", { body: "first" });
  editBodyAs(ref, "mallory", "second");
  expect(await tracker.readBodyHistory(ref)).toEqual({ body: "second", viewer: "owner", edits: [] });
});
