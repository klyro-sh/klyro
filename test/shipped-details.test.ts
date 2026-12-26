import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gatesReader, parseConfig } from "../src/config.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus, type NewEvent } from "../src/events/bus.js";
import type { GitHubClient } from "../src/github/codehost.js";
import { type ShippedGitHub, ShippedReader } from "../src/github/shipped-details.js";
import { formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, type ChangeRef, type TicketRef } from "../src/refs.js";
import { InvalidRequest } from "../src/refusal.js";
import { createReadCache } from "../src/tracker/registry.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { shippedDetailsSchema } from "../src/web/schemas.js";
import { TRACK_TTL_MS, WebViews } from "../src/web/views.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeClock, tempDir } from "./helpers.js";

const OID = "c".repeat(40);
const ENTRY = "---\ntype: feature\n---\nThe page shows more.\n";
const PR = parseChangeRef("o/r#10");
const TICKET = parseTicketRef("o/r#2");
const BEE = { __typename: "Bot", login: "bee" };

type Part = Record<string, unknown>;
const review = (state: string, at: string, author: Part | null = BEE) => ({ state, submittedAt: `2026-12-0${at}T00:00:00Z`, author });
const pull = (extra: Part = {}): Part => ({
  title: "feat: a PR",
  changedFiles: 3,
  additions: 40,
  deletions: 5,
  mergeCommit: { oid: OID },
  files: { nodes: [{ path: "src/a.ts", changeType: "MODIFIED" }, { path: "changes/README.md", changeType: "ADDED" }, { path: "changes/old.md", changeType: "MODIFIED" }, { path: "changes/klyro-2.md", changeType: "ADDED" }] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
  reviews: { nodes: [review("CHANGES_REQUESTED", "1"), review("APPROVED", "2")] },
  ...extra,
});
const BARE = { files: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: null } }] }, reviews: { nodes: [] } };
const blocked = (number: number, state = "OPEN", title = `Next ${number}`) => ({ number, title, state, repository: { nameWithOwner: "o/r" } });
const issue = (extra: Part = {}): Part => ({ title: "Show more", blocking: { totalCount: 2, nodes: [blocked(3), blocked(4, "CLOSED")] }, ...extra });
const blob = (text: string | null, byteSize = text === null ? 9 : Buffer.byteLength(text)) => ({ __typename: "Blob", byteSize, text });

const graphqlError = (errors: Part[], data: Part | null = null) => Object.assign(new Error("Request failed: secret detail"), { errors, data });
const rateLimit = () => graphqlError([{ type: "RATE_LIMITED", message: "API rate limit exceeded" }]);
const badGateway = () => Object.assign(new Error("502 Bad Gateway /Users/someone ghp_secret"), { status: 502 });

/** GitHub as the reader sees it: each part may be replaced, or be a function that throws. */
class Hub {
  pull: Part | null = pull();
  issue: Part | null = issue();
  /** The ticket's repository is gone, not only its issue. */
  noRepository = false;
  blob: unknown = blob(ENTRY);
  errors: Part[] = [];
  /** Thrown by the named operation, or by every one under "all". */
  readonly fail = new Map<string, () => Error>();
  readonly calls: Array<{ name: string; query: string; variables: Part }> = [];

  readonly client = {
    graphql: async (query: string, variables: Part) => {
      const name = /query Klyro(\w+)/.exec(query)?.[1] ?? "";
      this.calls.push({ name, query, variables });
      const failure = this.fail.get(name) ?? this.fail.get("all");
      if (failure !== undefined) throw failure();
      if (name === "ShippedEntry") return { repository: { object: this.blob } };
      const data = {
        ...(name.includes("Pull") ? { pull: { pullRequest: this.pull } } : {}),
        ...(name.includes("Ticket") ? { ticket: this.noRepository ? null : { issue: this.issue } } : {}),
      };
      if (this.errors.length > 0) throw graphqlError(this.errors, data);
      return data;
    },
  } as unknown as GitHubClient;

  /** The operations asked for since the last call. */
  names(): string[] {
    return this.calls.splice(0).map((c) => c.name);
  }
}

async function reader(options: { signIn?: () => Promise<GitHubClient> } = {}) {
  const hub = new Hub();
  const clock = new FakeClock();
  const cache = createReadCache(await tempDir(), clock);
  const shipped = new ShippedReader({ client: options.signIn ?? (async () => hub.client), cache, clock, issueTtlMs: TRACK_TTL_MS });
  return { hub, clock, cache, shipped, read: (ticket: TicketRef | undefined = TICKET) => shipped.read(PR, ticket) };
}

const FULL: ShippedGitHub = {
  change: { type: "feature", text: "The page shows more." },
  review: { verdict: "approved", rounds: 2 },
  checks: "success",
  size: { files: 3, added: 40, removed: 5 },
  next: { items: [{ ref: "o/r#3", title: "Next 3" }], more: 0 },
};
const { next: _next, ...PULL_ONLY } = FULL;
const { change: _change, ...NO_CHANGE } = FULL;

describe("ShippedReader", () => {
  it("reads every field in two requests", async () => {
    const { hub, read } = await reader();
    expect(await read()).toEqual(FULL);
    expect(hub.calls.map((c) => c.variables)).toEqual([
      { owner: "o", repo: "r", number: 10, ticketOwner: "o", ticketRepo: "r", ticketNumber: 2 },
      { owner: "o", repo: "r", expression: `${OID}:changes/klyro-2.md` },
    ]);
    expect(hub.names()).toEqual(["ShippedPullAndTicket", "ShippedEntry"]);
  });

  it("reads only the pull request when there is no ticket", async () => {
    const { hub, shipped } = await reader();
    hub.pull = pull(BARE);
    expect(await shipped.read(PR, undefined)).toEqual({ change: { text: "feat: a PR" }, size: FULL.size });
    expect(hub.names()).toEqual(["ShippedPull"]);
  });

  it("reads only the pull request for a ticket GitHub does not hold", async () => {
    const { hub, shipped } = await reader();
    expect(await shipped.read(PR, parseTicketRef("linear:example:o/r:APP-42"))).toEqual(PULL_ONLY);
    expect(hub.names()).toEqual(["ShippedPull", "ShippedEntry"]);
  });

  it("does not take an entry for missing when files were left unread, and reads the pull request once", async () => {
    const { hub, read } = await reader();
    hub.pull = pull({ changedFiles: 101, files: { nodes: Array.from({ length: 100 }, (_, i) => ({ path: `src/${i}.ts`, changeType: "ADDED" })) } });
    const first = await read();
    expect(first).not.toHaveProperty("change");
    expect(first.size).toMatchObject({ files: 101 });
    hub.names();
    expect(await read()).toEqual(first);
    expect(hub.names()).toEqual([]);
  });

  it("still tells the change by the title when only the size cannot be read", async () => {
    const { hub, read } = await reader();
    hub.pull = pull({ additions: "many", files: { nodes: [{ path: "src/a.ts", changeType: "ADDED" }] } });
    const details = await read();
    expect(details.change).toEqual({ text: "Show more" });
    expect(details).not.toHaveProperty("size");
  });

  it("keeps a missing entry when every file was read", async () => {
    const { hub, read } = await reader();
    hub.pull = pull({ changedFiles: 100, files: { nodes: Array.from({ length: 100 }, (_, i) => ({ path: `src/${i}.ts`, changeType: "ADDED" })) } });
    expect((await read()).change).toEqual({ text: "Show more" });
    hub.names();
    await read();
    expect(hub.names()).toEqual([]);
  });

  it.each([
    ["no entry file", pull({ files: { nodes: [{ path: "src/a.ts", changeType: "ADDED" }, null] } }), blob(ENTRY)],
    ["an entry that does not parse", pull(), blob("no front matter")],
    ["a binary entry", pull(), blob(null)],
    ["an entry of 9 KB", pull(), blob(ENTRY + " ".repeat(9 * 1024))],
  ])("tells the change by the ticket's title with %s, and keeps the read", async (_name, pullPart, blobPart) => {
    const { hub, read } = await reader();
    hub.pull = pullPart;
    hub.blob = blobPart;
    expect((await read()).change).toEqual({ text: "Show more" });
    hub.names();
    expect((await read()).change).toEqual({ text: "Show more" });
    expect(hub.names()).toEqual([]);
  });

  it("keeps a complete pull request for good and reads only the issue after its time", async () => {
    const { hub, clock, read } = await reader();
    await read();
    hub.names();
    clock.advance(TRACK_TTL_MS - 1);
    expect(await read()).toEqual(FULL);
    expect(hub.names()).toEqual([]);
    clock.advance(1);
    hub.issue = issue({ blocking: { totalCount: 0, nodes: [] } });
    expect(await read()).toEqual({ ...FULL, next: { items: [], more: 0 } });
    expect(hub.names()).toEqual(["ShippedTicket"]);
  });

  it("keeps a pull request with no review, no checks and no entry", async () => {
    const { hub, read } = await reader();
    hub.pull = pull(BARE);
    const first = await read();
    expect(first).toEqual({ change: { text: "Show more" }, size: FULL.size, next: FULL.next });
    hub.names();
    expect(await read()).toEqual(first);
    expect(hub.names()).toEqual([]);
  });

  it("reads a kept value of another shape again", async () => {
    const { hub, cache, read } = await reader();
    await cache.search("shipped-pull:o/r#10", async () => ({ title: 1 }));
    expect(await read()).toEqual(FULL);
    expect(hub.names()).toEqual(["ShippedPullAndTicket", "ShippedEntry"]);
  });

  it("shares one read between requests at the same time, whatever the case of the ref", async () => {
    const { hub, shipped, read } = await reader();
    const [a, b] = await Promise.all([read(), shipped.read(parseChangeRef("O/R#10"), TICKET)]);
    expect(a).toEqual(b);
    expect(hub.names()).toEqual(["ShippedPullAndTicket", "ShippedEntry"]);
  });

  describe("reviews", () => {
    const verdict = async (nodes: unknown[]) => {
      const { hub, read } = await reader();
      hub.pull = pull({ reviews: { nodes } });
      return (await read()).review;
    };
    it("counts a dismissed review as a round and takes the newest that stands", async () => {
      expect(await verdict([review("CHANGES_REQUESTED", "1"), review("DISMISSED", "2")])).toEqual({ verdict: "changes-requested", rounds: 2 });
    });
    it("leaves the field out when all were dismissed", async () => {
      expect(await verdict([review("DISMISSED", "1"), review("DISMISSED", "2")])).toBeUndefined();
    });
    it("does not count people, comments or a deleted account", async () => {
      const person = { __typename: "User", login: "alice" };
      expect(await verdict([review("APPROVED", "1", person), review("COMMENTED", "2"), review("APPROVED", "3", null), null])).toBeUndefined();
      expect(await verdict([review("CHANGES_REQUESTED", "1"), review("COMMENTED", "2"), review("APPROVED", "3", person)])).toEqual({ verdict: "changes-requested", rounds: 1 });
    });
    it("reads the bot whose review is newest, whatever the order", async () => {
      expect(await verdict([review("APPROVED", "5"), review("CHANGES_REQUESTED", "1"), review("CHANGES_REQUESTED", "3", { __typename: "Bot", login: "other" })])).toEqual({ verdict: "approved", rounds: 2 });
    });
  });

  it.each([
    ["FAILURE", "failure"],
    ["ERROR", "failure"],
    ["PENDING", "pending"],
    ["EXPECTED", "pending"],
  ])("reads the check state %s as %s", async (state, checks) => {
    const { hub, read } = await reader();
    hub.pull = pull({ commits: { nodes: [{ commit: { statusCheckRollup: { state } } }] } });
    expect((await read()).checks).toBe(checks);
  });

  it("lists only open issues and counts those GitHub did not return", async () => {
    const { hub, read } = await reader();
    hub.issue = issue({ blocking: { totalCount: 25, nodes: Array.from({ length: 20 }, (_, i) => blocked(100 + i, i < 2 ? "CLOSED" : "OPEN")) } });
    const next = (await read()).next;
    expect(next?.items).toHaveLength(18);
    expect(next?.more).toBe(5);
  });

  describe("parts GitHub does not answer as expected", () => {
    it.each([
      ["reviews", { reviews: { nodes: [{ state: 1 }] } }, "review"],
      ["checks", { commits: null }, "checks"],
      ["size", { additions: "many" }, "size"],
      ["files", { files: null }, "change"],
      ["merge commit", { mergeCommit: { oid: "main" } }, "change"],
    ] as const)("loses only its own field for %s, and is read again", async (_name, extra, field) => {
      const { hub, read } = await reader();
      hub.pull = pull(extra);
      const { [field]: _lost, ...rest } = FULL;
      expect(await read()).toEqual(rest);
      hub.names();
      hub.pull = pull();
      expect(await read()).toEqual(FULL);
      // The issue was complete, so it was kept.
      expect(hub.names()).toEqual(["ShippedPull", "ShippedEntry"]);
    });

    it("does not take a part GitHub answered with an error as one the PR does not have", async () => {
      const { hub, read } = await reader();
      hub.pull = pull({ commits: { nodes: [{ commit: { statusCheckRollup: null } }] } });
      hub.errors = [{ type: "FORBIDDEN", path: ["pull", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup"] }];
      const { checks: _checks, ...rest } = FULL;
      expect(await read()).toEqual(rest);
      hub.errors = [];
      hub.pull = pull();
      expect(await read()).toEqual(FULL);
    });

    it("leaves out a change whose file is not at the merge commit, and keeps nothing", async () => {
      const { hub, read } = await reader();
      hub.blob = null;
      expect(await read()).toEqual(NO_CHANGE);
      hub.blob = blob(ENTRY);
      expect(await read()).toEqual(FULL);
    });

    it("loses only next for a malformed blocking list, and does not stop the PR from being kept", async () => {
      const { hub, read } = await reader();
      hub.issue = issue({ blocking: 7 });
      expect(await read()).toEqual(PULL_ONLY);
      hub.names();
      hub.issue = issue();
      expect(await read()).toEqual(FULL);
      expect(hub.names()).toEqual(["ShippedTicket"]);
    });

    it.each([
      ["issue", ["ticket", "issue"]],
      ["repository", ["ticket"]],
    ])("keeps a missing %s as missing", async (name, path) => {
      const { hub, clock, read } = await reader();
      hub.pull = pull(BARE);
      hub.issue = null;
      hub.noRepository = name === "repository";
      hub.errors = [{ type: "NOT_FOUND", path }];
      const expected = { change: { text: "feat: a PR" }, size: FULL.size };
      expect(await read()).toEqual(expected);
      expect(hub.names()).toEqual(["ShippedPullAndTicket"]);
      expect(await read()).toEqual(expected);
      expect(hub.names()).toEqual([]);
      clock.advance(TRACK_TTL_MS);
      expect(await read()).toEqual(expected);
      expect(hub.names()).toEqual(["ShippedTicket"]);
    });
  });

  describe("failures", () => {
    it("answers a rate limit on the entry with the first request's fields, and keeps nothing", async () => {
      const { hub, clock, read } = await reader();
      hub.fail.set("ShippedEntry", rateLimit);
      expect(await read()).toEqual({ ...NO_CHANGE, limited: true });
      hub.names();
      // Paused: nothing was kept, and GitHub is not called.
      expect(await read()).toEqual({ limited: true });
      expect(hub.names()).toEqual([]);
      hub.fail.clear();
      clock.advance(61_000);
      expect(await read()).toEqual(FULL);
      expect(hub.names()).toEqual(["ShippedPullAndTicket", "ShippedEntry"]);
    });

    it("answers the kept pull request during a rate limit, without an expired next", async () => {
      const { hub, clock, read } = await reader();
      await read();
      hub.names();
      hub.fail.set("all", rateLimit);
      clock.advance(TRACK_TTL_MS);
      expect(await read()).toEqual({ ...PULL_ONLY, limited: true });
      expect(await read()).toEqual({ ...PULL_ONLY, limited: true });
      expect(hub.names()).toEqual(["ShippedTicket"]);
    });

    it("still tells the change by the kept ticket title once next expired", async () => {
      const { hub, clock, read } = await reader();
      hub.pull = pull(BARE);
      await read();
      clock.advance(TRACK_TTL_MS);
      hub.fail.set("all", rateLimit);
      expect((await read()).change).toEqual({ text: "Show more" });
      clock.advance(61_000);
      hub.fail.set("all", badGateway);
      expect(await read()).toEqual({ change: { text: "Show more" }, size: FULL.size });
    });

    it("answers a 502 without `limited`, and tries again", async () => {
      const { hub, read } = await reader();
      hub.fail.set("all", badGateway);
      expect(await read()).toEqual({});
      hub.fail.clear();
      hub.fail.set("ShippedEntry", badGateway);
      expect(await read()).toEqual(NO_CHANGE);
      hub.fail.clear();
      expect(await read()).toEqual(FULL);
    });

    it("answers a failed sign-in without `limited`, and tries again", async () => {
      let signedIn = false;
      const hub = new Hub();
      const { read } = await reader({
        signIn: async () => {
          if (!signedIn) throw new Error("no token in /Users/someone/.config/gh");
          return hub.client;
        },
      });
      expect(await read()).toEqual({});
      signedIn = true;
      expect(await read()).toEqual(FULL);
    });
  });

  describe("untrusted text", () => {
    it("escapes and cuts titles", async () => {
      const { hub, read } = await reader();
      hub.pull = pull(BARE);
      hub.issue = issue({ title: `a\nb\u202e${"x".repeat(5000)}`, blocking: { totalCount: 1, nodes: [blocked(3, "OPEN", `c\n\u202e${"y".repeat(5000)}`)] } });
      const answer = await read();
      for (const text of [answer.change?.text ?? "", answer.next?.items[0]?.title ?? ""]) {
        expect(text).toHaveLength(200);
        expect(text).toContain("\\u000a");
        expect(text).toContain("\\u202e");
        expect(text).not.toMatch(/[\n\u202e]/);
      }
    });

    it("escapes the entry's text and cuts what escaping made longer", async () => {
      const { hub, read } = await reader();
      hub.blob = blob(`---\ntype: fix\n---\n${"\u202e".repeat(500)}`);
      const change = (await read()).change;
      expect(change?.type).toBe("fix");
      expect(change?.text).toHaveLength(600);
      expect(change?.text).not.toContain("\u202e");
    });

    it("sends a file path to GitHub as a variable only", async () => {
      const { hub, read } = await reader();
      const path = 'changes/a"}) { viewer { login } } #.md';
      hub.pull = pull({ files: { nodes: [{ path, changeType: "ADDED" }] } });
      expect((await read()).change).toEqual(FULL.change);
      const call = hub.calls.at(-1);
      expect(call?.variables["expression"]).toBe(`${OID}:${path}`);
      expect(call?.query).not.toContain("viewer");
    });
  });
});

async function world(read: (pr: ChangeRef, ticket: TicketRef | undefined) => Promise<ShippedGitHub> = async () => FULL) {
  const dir = await tempDir();
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(dir, "tracks.json"), clock, gatesReader(join(dir, "config.json")));
  for (const ref of ["o/r#1", "o/r#50"]) await registry.add(parseTicketRef(ref), new Date(0));
  const bus = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const store = new DecisionStore({ dir: join(dir, "decisions"), clock });
  const reads: Array<[string, string | undefined]> = [];
  let unreadable: string | undefined;
  let storeFails = false;
  const none = async (): Promise<never> => {
    throw new Error("not used");
  };
  const views = new WebViews({
    registry,
    tracks: none,
    sessions: none,
    store: {
      list: async () => {
        if (storeFails) throw new Error("EACCES /Users/someone/decisions");
        return store.list();
      },
    },
    settled: async () => false,
    events: {
      read: async (track, after) => {
        if (formatTicketRef(track) === unreadable) throw new Error("EACCES");
        return bus.read(track, after);
      },
      cursor: async () => 0,
    },
    doctor: async () => [],
    config: async () => parseConfig({}),
    settings: { recent: async () => [] },
    clock,
    shippedDetail: (pr, ticket) => {
      reads.push([formatChangeRef(pr), ticket === undefined ? undefined : formatTicketRef(ticket)]);
      return read(pr, ticket);
    },
  });
  /** Appends one event, then lets an hour pass. */
  const event = async (e: Omit<NewEvent, "detail">, track = "o/r#1") => {
    const [added] = await bus.append(parseTicketRef(track), [{ detail: "d", ...e }]);
    clock.advance(3_600_000);
    return added?.at ?? "";
  };
  /** The clerk's merge question about o/r#10, answered and acted on as asked. */
  const question = async (id: string, options: { answer?: "merge" | "hold"; acted?: boolean; withdraw?: boolean; pr?: string; triage?: boolean } = {}) => {
    await store.post(
      sampleDecision({
        id,
        session: "clerk",
        kind: "approval",
        askFirst: "merge",
        pr: options.pr ?? "O/r#10",
        options: [
          { id: "merge", label: "Merge", effect: "It merges", example: "x" },
          { id: "hold", label: "Hold", effect: "It stays", example: "x" },
        ],
        recommended: "merge",
        ...(options.triage === true ? { triage: true, track: "o/r#10", ticket: undefined } : {}),
      }),
    );
    clock.advance(1000);
    const at = new Date(clock.now()).toISOString();
    if (options.answer !== undefined) await store.answer(id, { chosen: options.answer, by: "page" });
    clock.advance(1000);
    if (options.acted === true && options.answer !== undefined) await store.acted(id, options.answer);
    if (options.withdraw === true) await store.withdraw(id, "a new push");
    clock.advance(1000);
    return at;
  };
  return { views, registry, reads, event, question, clock, setUnreadable: (track: string) => (unreadable = track), failStore: () => (storeFails = true) };
}

/** The details of a PR that a registered track merged. */
async function detailsOf(w: Awaited<ReturnType<typeof world>>, pr: string) {
  const details = await w.views.shippedDetails(pr);
  if (details === undefined) throw new Error(`${pr} has no details`);
  return details;
}

describe("WebViews.shippedDetails", () => {
  it("answers every field, from the event and never from the request", async () => {
    const w = await world();
    await w.event({ type: "claimed", ticket: "O/R#2" });
    await w.event({ type: "claimed", ticket: "o/r#2" });
    await w.event({ type: "claimed", ticket: "o/r#9" });
    const approvedAt = await w.question("merge-1", { answer: "merge", acted: true });
    const mergedAt = await w.event({ type: "merged", ticket: "o/r#2", pr: "o/r#10" });
    await w.event({ type: "claimed", ticket: "o/r#2" });
    const answer = await detailsOf(w, "O/R#10");
    expect(shippedDetailsSchema.parse(answer)).toEqual({
      pr: "o/r#10",
      track: "o/r#1",
      mergedAt,
      ticket: "o/r#2",
      builtMs: 3 * 3_600_000 + 3000,
      owner: { approvedAt },
      related: [
        { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
        { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" },
        { kind: "change", label: "o/r#10", href: "https://github.com/o/r/pull/10" },
      ],
      ...FULL,
    });
    expect(w.reads).toEqual([["o/r#10", "o/r#2"]]);
  });

  it("leaves out builtMs when the claim is gone, and the ticket when the event names none", async () => {
    const w = await world(async () => PULL_ONLY);
    await w.event({ type: "merged", ticket: "o/r#2", pr: "o/r#10" });
    await w.event({ type: "merged", pr: "o/r#11" });
    expect(await w.views.shippedDetails("o/r#10")).not.toHaveProperty("builtMs");
    const answer = await detailsOf(w, "o/r#11");
    for (const field of ["ticket", "builtMs", "next"]) expect(answer).not.toHaveProperty(field);
    expect(answer.related?.[1]).toEqual({ kind: "ticket", label: "Ticket", missing: "no ticket recorded" });
    expect(w.reads.at(-1)).toEqual(["o/r#11", undefined]);
  });

  it("takes the newest merge over all tracks, and skips an unreadable log", async () => {
    const w = await world();
    await w.event({ type: "merged", ticket: "o/r#2", pr: "o/r#10" }, "o/r#50");
    await w.event({ type: "merged", ticket: "o/r#3", pr: "o/r#10" });
    expect(await w.views.shippedDetails("o/r#10")).toMatchObject({ track: "o/r#1", ticket: "o/r#3" });
    w.setUnreadable("o/r#1");
    expect(await w.views.shippedDetails("o/r#10")).toMatchObject({ track: "o/r#50", ticket: "o/r#2" });
  });

  it("answers nothing, with no GitHub read, for a PR no registered track merged", async () => {
    const w = await world();
    await w.event({ type: "pr-opened", ticket: "o/r#2", pr: "o/r#10" });
    await w.event({ type: "merged", ticket: "o/r#3", pr: "o/r#11" }, "o/r#50");
    expect(await w.views.shippedDetails("o/r#10")).toBeUndefined();
    expect(await w.views.shippedDetails("x/private#11")).toBeUndefined();
    await w.registry.remove(parseTicketRef("o/r#50"));
    expect(await w.views.shippedDetails("o/r#11")).toBeUndefined();
    expect(w.reads).toEqual([]);
  });

  it.each([null, "", "10", "o/r", "o/../r#1", "o/r#0"])("refuses pr=%s", async (pr) => {
    const w = await world();
    await expect(w.views.shippedDetails(pr)).rejects.toThrow(InvalidRequest);
    expect(w.reads).toEqual([]);
  });

  it("answers the local fields alone when the GitHub read fails, with nothing of the error", async () => {
    const w = await world(async () => {
      throw badGateway();
    });
    const mergedAt = await w.event({ type: "merged", ticket: "o/r#2", pr: "o/r#10" });
    const answer = await detailsOf(w, "o/r#10");
    expect(Object.keys(answer).sort()).toEqual(["mergedAt", "pr", "related", "ticket", "track"]);
    expect(answer.mergedAt).toBe(mergedAt);
    expect(JSON.stringify(answer)).not.toMatch(/502|Users|ghp_/);
  });

  it("passes on what GitHub gave during a rate limit", async () => {
    const w = await world(async () => ({ ...PULL_ONLY, limited: true }));
    await w.event({ type: "merged", ticket: "o/r#2", pr: "o/r#10" });
    expect(shippedDetailsSchema.parse(await w.views.shippedDetails("o/r#10"))).toMatchObject({ ticket: "o/r#2", size: FULL.size, limited: true });
  });

  describe("owner", () => {
    const ownerOf = async (ask: (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>) => {
      const w = await world();
      await ask(w);
      await w.event({ type: "merged", ticket: "o/r#2", pr: "o/r#10" });
      return (await detailsOf(w, "o/r#10")).owner;
    };
    it("takes the newest question answered merge and acted on", async () => {
      let newest = "";
      const owner = await ownerOf(async (w) => {
        await w.question("merge-1", { answer: "merge", acted: true });
        newest = await w.question("merge-2", { answer: "merge", acted: true });
        await w.question("merge-3", { answer: "merge", acted: true, pr: "o/r#11" });
        await w.question("merge-triage-10-x", { answer: "merge", acted: true, triage: true });
      });
      expect(owner).toEqual({ approvedAt: newest });
    });
    it.each([
      ["no question", {}, "none"],
      ["one not acted on", { answer: "merge" }, "merge-1"],
      ["one answered hold", { answer: "hold", acted: true }, "merge-1"],
      ["one withdrawn", { withdraw: true }, "merge-1"],
      ["one that is not a merge question", { answer: "merge", acted: true }, "other-1"],
    ] as const)("is left out with %s", async (_name, options, id) => {
      expect(await ownerOf(async (w) => (id === "none" ? undefined : w.question(id, options)))).toBeUndefined();
    });
    it("is left out when the store cannot be read", async () => {
      expect(
        await ownerOf(async (w) => {
          await w.question("merge-1", { answer: "merge", acted: true });
          w.failStore();
        }),
      ).toBeUndefined();
    });
  });
});
