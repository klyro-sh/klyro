import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createClerk } from "../src/context.js";
import { operations } from "../src/linear/operations.js";
import { LinearTracker } from "../src/linear/tracker.js";
import { Refusal } from "../src/refusal.js";
import { createOutgoingCheck, NotSentError } from "../src/secret-store/outgoing.js";
import { briefHash, parseBrief, RESULT_MARKER, withBrief } from "../src/tickets/brief.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import { TicketWriteUnconfirmedError } from "../src/tracker/tracker.js";
import { parseTicketRef, sameTicket } from "../src/refs.js";
import { linearWorld as world, named, mapping, marks, page, issueId, issue, owner } from "./fake-linear.js";
import { trackerContract } from "./tracker-contract.js";

trackerContract("linear", world);

it("reports malformed Linear review receipts with recovery instructions", async () => {
  const { dir, tracker, seed } = await world();
  const ref = seed("Zed/App#100");
  await tracker.writeBody(ref, "approved");
  const folder = join(dir, "linear-reviews");
  const [file] = await readdir(folder);
  await writeFile(join(folder, file!), "corrupt");
  await expect(tracker.readBrief(ref)).rejects.toThrow("Review and save the brief again");
});

it("binds owner review to the current document revision even when previous text returns", async () => {
  const { tracker, seed, issues } = await world();
  const ref = seed("Zed/App#100");
  expect(sameTicket(ref, parseTicketRef("Zed/App#100"))).toBe(false);
  expect(parseTicketRef(ref.key)).toEqual(ref);
  await tracker.writeBody(ref, "approved");
  await tracker.writeBody(ref, "replacement");
  const row = issues.get("APP-100")!;
  row.description = "approved";
  expect((await tracker.readBrief(ref)).editor).toBeUndefined();
  row.description = "replacement";
  row.documentContent.updatedAt = "2026-05-01T00:00:00Z";
  expect((await tracker.readBrief(ref)).editor).toBeUndefined();
});

it("says what to fix when a ticket's status cannot be read or a ticket does not fit", async () => {
  const { tracker, seed, issues } = await world();
  const ref = seed("Zed/App#100");
  const row = issues.get("APP-100")!;
  const problem = async () => (await tracker.readText(ref)).status.problem;
  expect(await problem()).toBeUndefined();
  row.labels.nodes = [named("Done")];
  expect(await problem()).toContain('the label "Done" names another state');
  row.labels = { nodes: [], pageInfo: { ...row.labels.pageInfo, hasNextPage: true } };
  expect(await problem()).toContain("more than 50 labels");
  row.state = named("Triage");
  expect(await problem()).toContain('does not use the Linear state "Triage"; move the issue to one of Backlog, Todo');
  await expect(tracker.setStatus(ref, "ready")).rejects.toThrow('"Triage"');
  row.parent = { identifier: "APP-7" };
  await expect(tracker.linkTicket(seed("Zed/App#101"), ref)).rejects.toThrow("APP-100 already has the parent APP-7");
  await expect(tracker.createUnlinked({ owner: "zed", repo: "other" }, "t", "b")).rejects.toThrow("belong to zed/app");
});

it("marks an issue urgent with the team's own label, whatever its case, and changes nothing else", async () => {
  const { tracker, seed, issues, teamLabels, createdLabels, updates } = await world();
  teamLabels.push("Klyro:Urgent");
  const ref = seed("Zed/App#100", { statuses: ["ready"], askBeforeMerge: true });
  await tracker.setUrgent({ ref }, true);
  expect(issues.get("APP-100")!.labels.nodes.map(l => l.name)).toEqual([marks.askBeforeMerge, "Klyro:Urgent"]);
  await tracker.setUrgent({ ref }, false);
  expect(issues.get("APP-100")!.labels.nodes.map(l => l.name)).toEqual([marks.askBeforeMerge]);
  expect(updates).toEqual([{ addedLabelIds: ["Klyro:Urgent"] }, { removedLabelIds: ["Klyro:Urgent"] }]);
  expect(createdLabels).toEqual([]);
});

it("creates the urgent label in a Linear team that has none, once", async () => {
  const { tracker, seed, createdLabels } = await world();
  await tracker.setUrgent({ ref: seed("Zed/App#100") }, true);
  await tracker.setUrgent({ ref: seed("Zed/App#101") }, true);
  expect(createdLabels).toEqual(["klyro:urgent"]);
});

it("asks Linear once who owns the key, and again after a failed read", async () => {
  let asked = 0;
  const request: typeof fetch = async () => (++asked === 1 ? new Response("", { status: 500 }) : Response.json({ data: { viewer: { id: owner } } }));
  const tracker = new LinearTracker({ mapping: () => mapping, key: () => "test-key", cacheDir: "", outgoing: undefined }, request);
  await expect(tracker.owner()).rejects.toThrow("Linear HTTP 500");
  expect(await Promise.all([tracker.owner(), tracker.owner()])).toEqual([owner, owner]);
  expect(await tracker.owner()).toBe(owner);
  expect(asked).toBe(2);
});

describe("the read of a Linear conversation", () => {
  const AT = "2026-03-01T00:00:00.000Z";
  const said = (id: string, fields: Record<string, unknown> = {}) => ({
    id, url: `https://linear.app/example/comment/${id}`, body: `text ${id}`, createdAt: AT, user: { displayName: "alice" }, botActor: null, externalUser: null, ...fields,
  });
  const answer = (nodes: unknown[], endCursor: string | null = null) => Response.json({ data: { issue: { comments: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } } } } });
  async function reading(pagesOf: (after: string | null) => Response) {
    const w = await world();
    const ref = w.seed("Zed/App#100", { title: "T", body: "B" });
    w.pages.answer = pagesOf;
    return { ...w, ref, read: () => w.tracker.readConversation(ref) };
  }

  it("gives two pages that come newest first back oldest first", async () => {
    const at = (minute: number) => ({ createdAt: `2026-03-01T00:0${minute}:00.000Z` });
    const w = await reading((after) => (after === null ? answer([said("d", at(4)), said("c", at(3))], "next") : answer([said("b", at(2)), said("a", at(1))])));
    expect((await w.read()).comments.map((c) => c.id)).toEqual(["a", "b", "c", "d"]);
    expect(w.sent.filter((query) => query === operations.conversation.query)).toHaveLength(2);
  });

  it("keeps comments of one time oldest first, also across pages", async () => {
    const w = await reading((after) => (after === null ? answer([said("c"), said("b")], "next") : answer([said("a")])));
    expect((await w.read()).comments.map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  it.each<[string, Record<string, unknown>, string, boolean]>([
    ["a user", { user: { displayName: "alice" } }, "alice", false],
    ["a bot", { user: null, botActor: { name: "Helper" } }, "Helper", true],
    ["a bot that acts for a user", { botActor: { name: "Helper" } }, "Helper", true],
    ["a bot without a name", { user: null, botActor: { name: null } }, "", true],
    ["an external user", { user: null, externalUser: { displayName: "carol" } }, "carol (external)", false],
    ["an external user with the owner's name", { user: null, externalUser: { displayName: owner } }, `${owner} (external)`, false],
    ["nobody", { user: null }, "", false],
  ])("names %s as the author", async (_, fields, author, bot) => {
    const { comments } = await (await reading(() => answer([said("a", fields)]))).read();
    expect(comments).toEqual([{ id: "a", author, bot, at: AT, url: "https://linear.app/example/comment/a", body: "text a", hidden: false }]);
  });

  it("drops a link that is not https", async () => {
    const w = await reading(() => answer([said("b", { url: "http://linear.app/x" }), said("a", { url: "javascript:alert(1)" })]));
    expect((await w.read()).comments.map((c) => c.url)).toEqual(["", ""]);
  });

  it.each<[string, () => Response, string]>([
    ["fails", () => new Response("", { status: 500 }), "Linear HTTP 500"],
    ["holds an error beside its data", () => Response.json({ data: { issue: { comments: page([]) } }, errors: [{ message: "x" }] }), "partial data"],
    ["has another shape", () => Response.json({ data: { issue: { comments: { nodes: [] } } } }), "partial data"],
    ["lacks a comment", () => answer([null]), "partial data"],
    ["has a comment without a text", () => answer([said("a", { body: undefined })]), "partial data"],
    ["gives the cursor it was asked for", () => answer([said("a")], "next"), "broken page cursor"],
  ])("rejects when the second page %s", async (_, second, message) => {
    const w = await reading((after) => (after === null ? answer([said("b")], "next") : second()));
    await expect(w.read()).rejects.toThrow(message);
  });

  it("leaves the read of a result with the operation it had", async () => {
    const w = await world();
    const ref = w.seed("Zed/App#100");
    await w.tracker.readResult(ref);
    expect(w.sent.at(-1)?.replace(/\s+/g, " ")).toBe(
      "query Results($id: String!, $after: String) { issue(id: $id) { comments(first: 50, after: $after) { nodes { id url body createdAt editedAt user { id } } pageInfo { hasNextPage endCursor } } } }",
    );
  });
});

describe("createTrack on Linear", () => {
  const REPO = { owner: "Zed", repo: "App" };
  const creations = (w: Awaited<ReturnType<typeof world>>) => w.sent.filter((query) => query === operations.createIssue.query).length;

  it("refuses a repository other than the mapped one, and creates nothing", async () => {
    const w = await world();
    await expect(w.tracker.createTrack({ owner: "zed", repo: "other" }, "t", "b")).rejects.toThrow("belong to zed/app");
    expect(w.sent).toEqual([]);
  });

  it("creates a missing track label first, and names no state", async () => {
    const w = await world();
    w.teamLabels.length = 0;
    const { ref } = await w.tracker.createTrack(REPO, "t", "b");
    expect(w.createdLabels).toEqual([marks.track]);
    expect((await w.tracker.readTrack(ref, () => 0)).labelled).toBe(true);
    expect(w.sent).not.toContain(operations.states.query);
  });

  it.each<[string, () => Response]>([
    ["a 500", () => new Response("", { status: 500 })],
    ["an answer that is cut short", () => new Response('{"data":{"issueCr')],
  ])("sends its create request once on %s, and says the write is unconfirmed", async (_, answer) => {
    const w = await world();
    w.instead.set(operations.createIssue.query, answer);
    await expect(w.tracker.createTrack(REPO, "t", "b")).rejects.toBeInstanceOf(TicketWriteUnconfirmedError);
    expect(creations(w)).toBe(1);
  });

  it("gives Linear's own error for a refusal", async () => {
    const w = await world();
    w.instead.set(operations.createIssue.query, () => new Response("", { status: 403 }));
    await expect(w.tracker.createTrack(REPO, "t", "b")).rejects.toMatchObject({ name: "LinearHttpError", status: 403 });
    expect(creations(w)).toBe(1);
  });

  it.each([["read", operations.labels.query], ["creation", operations.createLabel.query]])("gives Linear's own error for a failed label %s, and creates no issue", async (_, query) => {
    const w = await world();
    w.teamLabels.length = 0;
    w.instead.set(query, () => new Response("", { status: 500 }));
    await expect(w.tracker.createTrack(REPO, "t", "b")).rejects.toMatchObject({ name: "LinearHttpError", status: 500 });
    expect(creations(w)).toBe(0);
  });
});

describe("createUnlinked on Linear", () => {
  const REPO = { owner: "Zed", repo: "App" };
  const creations = (w: Awaited<ReturnType<typeof world>>) => w.sent.filter((query) => query === operations.createIssue.query).length;

  it("refuses a repository other than the mapped one, and sends nothing", async () => {
    const w = await world();
    await expect(w.tracker.createUnlinked({ owner: "zed", repo: "other" }, "t", "b")).rejects.toThrow("belong to zed/app");
    expect(w.sent).toEqual([]);
  });

  it("names the state for new in its one create request", async () => {
    const w = await world();
    await w.tracker.createUnlinked(REPO, "t", "b");
    expect(w.creations).toEqual([{ teamId: mapping.team, title: "t", description: "b", stateId: marks.status("new") }]);
  });

  it.each<[string, () => Response]>([
    ["a 500", () => new Response("", { status: 500 })],
    ["an answer that is cut short", () => new Response('{"data":{"issueCr')],
    ["a lost connection", () => {
      throw new TypeError("fetch failed");
    }],
  ])("sends its create request once on %s, and says the write is unconfirmed", async (_, answer) => {
    const w = await world();
    w.instead.set(operations.createIssue.query, answer);
    await expect(w.tracker.createUnlinked(REPO, "t", "b")).rejects.toBeInstanceOf(TicketWriteUnconfirmedError);
    expect(creations(w)).toBe(1);
  });

  it("gives Linear's own error for a refusal", async () => {
    const w = await world();
    w.instead.set(operations.createIssue.query, () => new Response("", { status: 403 }));
    await expect(w.tracker.createUnlinked(REPO, "t", "b")).rejects.toMatchObject({ name: "LinearHttpError", status: 403 });
    expect(creations(w)).toBe(1);
  });

  it("gives Linear's own error for a failed read of the states, and creates no issue", async () => {
    const w = await world();
    w.instead.set(operations.states.query, () => new Response("", { status: 500 }));
    await expect(w.tracker.createUnlinked(REPO, "t", "b")).rejects.toMatchObject({ name: "LinearHttpError", status: 500 });
    expect(creations(w)).toBe(0);
  });
});

describe("addBlocker on Linear", () => {
  /** The ticket APP-100, its blocker APP-101, and APP-102, whose relations fill the first page. */
  async function pair() {
    const w = await world();
    const [ticket, blocker] = [w.seed("Zed/App#100"), w.seed("Zed/App#101")];
    w.seed("Zed/App#102");
    return { ...w, ticket, blocker, add: () => w.tracker.addBlocker(ticket, blocker) };
  }

  it("sends the blocker as issueId and the ticket as relatedIssueId", async () => {
    const w = await pair();
    expect(await w.add()).toBe(true);
    expect(w.relations).toEqual([{ type: "blocks", issueId: "APP-101", relatedIssueId: "APP-100" }]);
  });

  it("sends no write for a link on the second page", async () => {
    const w = await pair();
    w.relate("APP-102", "blocks", "APP-100");
    w.relate("APP-101", "blocks", "APP-100");
    expect(await w.add()).toBe(false);
    expect(w.relations).toEqual([]);
  });

  it("refuses the reverse of a link on the second page", async () => {
    const w = await pair();
    w.issues.delete("APP-101");
    w.seed("Zed/App#101");
    w.relate("APP-100", "blocks", "APP-102");
    w.relate("APP-100", "blocks", "APP-101");
    await expect(w.add()).rejects.toThrow(Refusal);
    expect(w.sent.filter((query) => query === operations.relationsFrom.query)).toHaveLength(2);
    expect(w.relations).toEqual([]);
  });

  it.each([["the blocker", "APP-101", "APP-100"], ["the ticket", "APP-100", "APP-101"]])("refuses to replace a duplicate relation from %s", async (_, from, to) => {
    const w = await pair();
    w.relate(from, "duplicate", to);
    await expect(w.add()).rejects.toThrow(Refusal);
    await expect(w.add()).rejects.toThrow('the relation "duplicate" in Linear');
    expect(w.relations).toEqual([]);
  });

  it.each(["related", "similar"])("may replace a %s relation", async (type) => {
    const w = await pair();
    w.relate("APP-100", type, "APP-101");
    expect(await w.add()).toBe(true);
  });

  it("settles a failed write by reading the links again", async () => {
    const failed = () => new Response("", { status: 500 });
    const there = await pair();
    there.instead.set(operations.createRelation.query, () => {
      there.relate("APP-101", "blocks", "APP-100");
      return failed();
    });
    expect(await there.add()).toBe(true);

    const gone = await pair();
    gone.instead.set(operations.createRelation.query, failed);
    await expect(gone.add()).rejects.toMatchObject({ name: "LinearHttpError", status: 500 });

    const unread = await pair();
    unread.instead.set(operations.createRelation.query, () => {
      unread.instead.set(operations.relationsTo.query, () => new Response("", { status: 403 }));
      return failed();
    });
    await expect(unread.add()).rejects.toMatchObject({ name: "LinearHttpError", status: 500 });
  });
});

describe("a stored secret in what goes to Linear", () => {
  const VALUE = "made-up-value-0001";
  const repo = { owner: "zed", repo: "app" };
  const writes = (sent: readonly string[]) => sent.filter((query) => query.trimStart().startsWith("mutation"));

  async function stored() {
    const w = await world();
    const store = new FakeSecretStore();
    await store.write("openai", VALUE);
    w.sending.check = createOutgoingCheck({ store, clock: new FakeClock() });
    const ref = w.seed("Zed/App#100", { statuses: ["ready"], body: `it holds ${VALUE}` });
    w.sent.length = 0;
    return { ...w, store, ref };
  }

  it("refuses an issue, an update, a comment and a label, and sends no request with it", async () => {
    const w = await stored();
    const text = `see ${VALUE}`;
    const track = w.seed("Zed/App#99", { track: true });
    for (const write of [
      () => w.tracker.createTicket(track, repo, text, "b"),
      () => w.tracker.createUnlinked(repo, "t", text),
      () => w.tracker.createFollowUp(repo, "t", text),
      () => w.tracker.createTrack(repo, text, "b"),
      () => w.tracker.writeBody(w.ref, text),
      () => w.tracker.comment(w.ref, text),
    ]) {
      const error: unknown = await write().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotSentError);
      expect((error as Error).message).toMatch(/^This was not sent to Linear: it holds the stored secret openai \(plain\)/);
    }
    // The label's own name is what is stored.
    await w.store.write("label", marks.urgent);
    await expect(w.tracker.setUrgent({ ref: w.ref }, true)).rejects.toBeInstanceOf(NotSentError);
    expect(writes(w.sent)).toEqual([]);
  });

  it("sends a read, also of an issue that holds the value", async () => {
    const w = await stored();
    w.store.data.listFailure = "down";
    expect((await w.tracker.readText(w.ref)).body).toContain(VALUE);
    await w.tracker.readBrief(w.ref);
  });

  it.each(["listFailure", "failure"] as const)("sends no status change while the store fails (%s)", async (part) => {
    const w = await stored();
    w.store.data[part] = "down";
    // The ids of the fake are short; those of Linear are not.
    w.issues.get("APP-100")!.id = "22222222-2222-4222-8222-222222222222";
    w.issues.set("22222222-2222-4222-8222-222222222222", w.issues.get("APP-100")!);
    await expect(w.tracker.setStatus(w.ref, "working")).rejects.toBeInstanceOf(NotSentError);
    expect(writes(w.sent)).toEqual([]);
  });

  it("decrypts the store once in a clerk run that writes to a Linear and a GitHub ticket", async () => {
    const w = await world();
    const paths = await tempPaths();
    const clock = new FakeClock();
    const providers = { tracker: "linear" as const, linear: mapping };
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ version: 1, providers, gates: { acceptResults: "auto" } }));
    await writeFile(join(paths.configDir, "linear.key"), "fixture\n", { mode: 0o600 });
    const brief = { ...parseBrief("## Goal\n\nG\n\n## Acceptance\n\n- `klyro x` prints y\n\n## Security\n\nNone: only a help line.\n\n## Out of scope\n\nNone.\n\n## Accepted edge cases\n\nNone.", "write"), ships: "none" as const };
    const result = `${RESULT_MARKER}\n\n## Acceptance\n- PASS 1: ${brief.acceptance[0]}\n`;

    const gh = new FakeGitHub();
    gh.repoLabels.set("o/r", new Set(["new", "ready", "working", "review", "held", "done", "track", "ask-before-merge"].map((name) => `klyro:${name}`)));
    gh.addIssue("o/r#1", { labels: ["klyro:track"], subIssues: ["o/r#2"] });
    gh.addIssue("o/r#2", { labels: ["klyro:review"], body: withBrief("", brief, briefHash(brief, parseTicketRef("o/r#2"))) });
    gh.addComment("o/r#2", result);

    const track = w.seed("Zed/App#100", { track: true });
    w.seed("Zed/App#101", { statuses: ["review"] });
    w.issues.get("APP-101")!.parent = { identifier: "APP-100" };
    w.instead.set(operations.attachments.query, () =>
      Response.json({ data: { viewer: { organization: { urlKey: mapping.workspace } }, issue: { identifier: "APP-101", team: { id: mapping.team }, attachments: page([{ url: "https://github.com/zed/app/pull/7", sourceType: "github" }]) } } }),
    );
    // The Linear ticket's pull request merged, so the clerk moves the ticket to done.
    const merged = {
      number: 7, url: "https://github.com/zed/app/pull/7", state: "MERGED", isDraft: false, mergedAt: "2026-12-10T11:00:00Z", headRefName: "klyro/APP-101", headRefOid: "a".repeat(40),
      baseRefName: "main", title: "x", body: "Fixes APP-101", isCrossRepository: false, author: { login: gh.login },
      repository: { nameWithOwner: "zed/app", defaultBranchRef: { name: "main" } }, closingIssuesReferences: { totalCount: 0 },
    };
    const fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(init?.body).includes("query KlyroAssociatedPull") ? Response.json({ data: { repository: { pullRequest: merged } } }) : gh.fetch(input, init)) as typeof globalThis.fetch;

    const registry = new TrackRegistry(join(paths.configDir, "tracks.json"));
    for (const ref of [parseTicketRef("o/r#1"), track]) await registry.add(ref, new Date(clock.now()));

    const secretStore = new FakeSecretStore();
    await secretStore.write("openai", VALUE);
    vi.stubGlobal("fetch", w.request);
    onTestFinished(() => void vi.unstubAllGlobals());
    const deps = { env: { GITHUB_TOKEN: "t" }, paths, clock, run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running on /tmp/x" } : undefined)).run, github: { fetch, throttle: false }, secretStore };
    const report = await (await createClerk(deps)).run();
    expect(report.notes).toEqual([]);
    expect(gh.issue("o/r#2").state).toBe("CLOSED");
    expect(w.issues.get("APP-101")!.state.name).toBe(marks.status("done"));
    expect(secretStore.data.reads).toBe(1);
  });
});
