import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ChangeRefusal, ChangeRefusedError, type FindingComment, type FindingThread, type FindingThreadsRead, type LinkedPull } from "../src/codehost/codehost.js";
import { Inbox } from "../src/decisions/inbox.js";
import type { Decision } from "../src/decisions/model.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { appendBudget } from "../src/github/budget.js";
import { Clerk, ESCALATE_MS, REVIEW_STUCK_MS, SETTLE_MS } from "../src/pipeline/clerk.js";
import { findingQuestion, type HeldFinding } from "../src/pipeline/held-findings.js";
import { ownerMergeEntry, ownerMergeKey, ownerMergePull } from "../src/pipeline/owner-merge.js";
import { ClerkStateStore, escalationsOf } from "../src/pipeline/state.js";
import { scenarioDigest } from "../src/quality/scenario.js";
import { formatChangeRef, parseChangeRef, parseTicketRef } from "../src/refs.js";
import type { Ticket } from "../src/tickets/model.js";
import { DEFAULT_GATE_SOURCES, DEFAULT_SWITCHES, type TrackSwitches } from "../src/tracks/registry.js";
import { FakeClock, tempDir } from "./helpers.js";

const TRACK = "o/r#1";
const TICKET = "o/r#2";
const PR = "o/r#9";
const HEAD = "c".repeat(40);
const NEXT = "d".repeat(40);
const OLD = "b".repeat(40);
const OTHER_BOT = "other-bee";
const BOT = "klyro-worker-bee";
const ID = "2t2aze85fi6kj";
const SECURITY = "Security review";
const GENERAL = "General review";
const THREAD = "PRRT_kwDO1";
const MARKER = "MARKER-IN-GITHUB-TEXT";
const GATES = ["klyro/security", "klyro/review", "klyro/proof"];
const SCENARIO = "1. Run it.";
const FILES_SENTENCE = "Klyro has not checked it for sensitive files or new dependencies, so look at its files first.";
const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 12, minute)).toISOString();
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

const stored = (id: string, status: string) => ({ id, title: MARKER, severity: "medium", status, file: "src/a.ts", rationale: MARKER });
const block = (findings: unknown) => `<!-- zuke-ai-state:${b64(JSON.stringify({ findings }))} -->`;
/** A reviewer's comment as `@zuke/ai` writes it, with its hidden state. */
const review = (name: string, findings: unknown, extra: Partial<FindingComment> = {}, state = block(findings)): FindingComment => ({
  author: BOT,
  bot: true,
  body: [`<!-- zuke-ai-review:${name} -->`, MARKER, "<details><summary>Commands</summary>", "| `@klyro-worker-bee accept <id> <reason>` | Accepts. |", "</details>", state].join("\n"),
  at: at(10),
  ...extra,
});
const accepted = (...ids: string[]) => review(GENERAL, ids.map((id) => stored(id, "accepted")));
const thread = (id = ID, threadId = THREAD): FindingThread => ({
  id: threadId,
  comments: [{ author: BOT, bot: true, body: `<!-- zuke-ai-finding:a1:${id} -->\nFinding · **medium**\n\n${MARKER}\n\nReply \`@klyro-worker-bee accept <reason>\`.`, at: at(1) }],
});
/** A Bot's change request on an earlier head, standing or dismissed. */
const asked = (author = BOT, bot = true) => ({ author, bot, commit: OLD, at: at(1) });
const readOf = (comments: FindingComment[] = [accepted(ID)], extra: Partial<FindingThreadsRead> = {}): FindingThreadsRead => ({
  author: "owner",
  headSha: HEAD,
  headCommittedAt: at(5),
  changesReviews: [],
  // The reviewer dismissed its own change request once the finding was accepted.
  changesOrDismissed: [asked()],
  threads: [thread()],
  comments: [{ author: "someone", bot: false, body: MARKER, at: at(2) }, ...comments],
  moreComments: false,
  viewerMayBypassRules: true,
  ...extra,
});
const passed = (context: string, description = "") => ({ context, state: "success" as const, creator: "owner", description });
const pullOf = (extra: Partial<LinkedPull> = {}): LinkedPull => ({
  ref: parseChangeRef(PR),
  url: "https://github.com/o/r/pull/9",
  state: "open",
  draft: false,
  headSha: HEAD,
  headRef: MARKER,
  checks: "success",
  mergeState: "blocked",
  reviewDecision: "review_required",
  approvedAtHead: false,
  closesCount: 1,
  author: "owner",
  baseRef: "main",
  defaultBranch: "main",
  conflicting: false,
  statuses: GATES.map((g) => passed(g)),
  checkRuns: [],
  checkRunsTruncated: false,
  ...extra,
});
const ticketOf = (status: Ticket["status"] = "review", closed = false): Ticket => ({
  ref: parseTicketRef(TICKET),
  title: "Ticket 2",
  url: "https://github.com/o/r/issues/2",
  closed,
  status,
  labels: [`klyro:${status}`],
  blockedBy: [],
  blockersUnread: 0,
  askBeforeMerge: false,
});
const FINDING: HeldFinding = { id: ID, threadId: THREAD, mention: "@klyro-worker-bee", severity: "medium", title: "T", reason: "R", contestBy: "owner", contestedAt: at(3) };

/** A clerk over one ticket in review whose PR waits only for the owner; `t` is what GitHub and the machine say. */
async function world() {
  const dir = await tempDir();
  const clock = new FakeClock(Date.parse(at(30)));
  const store = new DecisionStore({ dir: join(dir, "decisions"), clock });
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const inbox = new Inbox({
    store,
    passkeys: new PasskeyStore(join(dir, "passkey.json")),
    registry: { list: async () => [] },
    events,
    blindPick: async () => ({ state: "failed", error: "not in tests" }),
    url: "http://localhost:6767/inbox",
    now: () => clock.now(),
  });
  const t = {
    tickets: [ticketOf()],
    pulls: [pullOf()],
    read: readOf(),
    brief: { ships: undefined as string | undefined, scenario: "" },
    switches: {} as Partial<TrackSwitches>,
    tracked: true,
    fresh: true,
    signed: true,
    dry: false,
    fail: { viewer: false, track: false, linked: undefined as Error | undefined, threads: false, brief: false, status: false },
    reads: 0,
    merges: [] as string[],
    writes: [] as string[],
  };
  const failing = (on: boolean) => {
    if (on) throw new Error("HTTP 502");
  };
  const state = new ClerkStateStore(join(dir, "clerk.json"));
  const run = async (ms = 60_000) => {
    clock.advance(ms);
    return new Clerk({
      budgetGuardPercent: 20,
      dryRun: t.dry,
      tracks: {
        readTrustedConversation: () => Promise.reject(new Error("not in tests")),
        read: async (ref) => {
          failing(t.fail.track);
          return { fresh: t.fresh, track: { ref, title: "Track", url: "", closed: false, labelled: true, tickets: t.tickets, ticketsTruncated: false, fetchedAt: at(0) } };
        },
        readTicket: async () => {
          throw new Error("not in tests");
        },
        setStatus: async () => {
          failing(t.fail.status);
          return {} as never;
        },
        readBrief: async () => {
          failing(t.fail.brief);
          return { status: "review", review: "reviewed", brief: { ...(t.brief.ships !== undefined ? { ships: t.brief.ships } : {}), sections: { Scenario: t.brief.scenario } } } as never;
        },
        readResult: async () => {
          throw new Error("not in tests");
        },
      },
      registry: { list: async () => (t.tracked ? [{ ref: parseTicketRef(TRACK), addedAt: at(0), switches: { ...DEFAULT_SWITCHES, ...t.switches }, gateSources: DEFAULT_GATE_SOURCES }] : []) },
      sessions: {
        list: async () => [],
        stop: async () => ({}) as never,
        trustProblems: async () => [],
        answerTrust: async () => {},
        readScreen: async () => undefined,
        send: async () => ({}) as never,
        restart: async () => ({ kind: "not-gone" }) as const,
        compact: async () => ({}) as never,
        endUnproven: async () => undefined,
      },
      events: { append: (ref, list) => events.append(ref, list), read: (ref, after) => events.read(ref, after), cursor: (ref) => events.cursor(ref) },
      pulls: {
        linked: async () => {
          if (t.fail.linked !== undefined) throw t.fail.linked;
          return t.pulls;
        },
        merge: async (pull) => void t.merges.push(formatChangeRef(pull)),
        closeIssue: async () => {},
        body: async () => "",
        files: async () => [{ filename: "src/a.ts", status: "modified", patch: "" }],
        viewer: async () => {
          failing(t.fail.viewer);
          return "owner";
        },
        findingThreads: async () => {
          t.reads += 1;
          failing(t.fail.threads);
          return t.read;
        },
        comment: async (_pull, body) => void t.writes.push(body),
        writeBody: async (_pull, body) => void t.writes.push(body),
      },
      state,
      stateDir: dir,
      clock,
      inbox: {
        post: (input, options) => inbox.post(input, options),
        viewOf: async (d: Decision) => ({ ...(await inbox.viewOf(d)), settled: t.signed, signature: t.signed ? ({ state: "signed" } as const) : ({ state: "none" } as never) }),
        url: inbox.url,
        store,
      },
    }).run();
  };
  const items = async () => Object.entries((await state.read()).escalated).filter(([key]) => key.startsWith("owner-merge:")).map(([key, e]) => ({ key, ...e }));
  const stuck = async () => [
    (await events.read(parseTicketRef(TRACK))).filter((e) => e.type === "review-stuck").length,
    escalationsOf(await state.read()).filter((e) => e.state === "review-stuck").length,
  ];
  /** Posts the clerk's question about a finding on `head` and answers it, a minute later. */
  const answered = async (chosen: string, options: { head?: string; mention?: string } = {}) => {
    const { decision } = await inbox.post(findingQuestion(TRACK, TICKET, pullOf({ headSha: options.head ?? HEAD }), { ...FINDING, ...(options.mention !== undefined ? { mention: options.mention } : {}) }), { clerk: true });
    clock.advance(60_000);
    await store.answer(decision.posted.id, { chosen, by: "page" });
    return decision.posted.id;
  };
  return { t, dir, clock, store, state, run, items, stuck, answered };
}
type World = Awaited<ReturnType<typeof world>>;
const pull = (extra: Partial<LinkedPull>) => (w: World) => void (w.t.pulls = [pullOf(extra)]);
const refused = (code: ChangeRefusal, head = HEAD) => (w: World) => void (w.t.fail.linked = new ChangeRefusedError(parseChangeRef(PR), head, code, "is refused"));
const states = (...comments: FindingComment[]) => (w: World) => void (w.t.read = readOf(comments));
const scenarioOn = (w: World) => {
  w.t.switches = { scenarioBeforeMerge: true };
  w.t.brief.scenario = SCENARIO;
};
const scenarioPassed = (w: World) => {
  scenarioOn(w);
  w.t.pulls = [pullOf({ statuses: [...GATES.map((g) => passed(g)), passed("klyro/scenario", `1 step passed; scenario ${scenarioDigest(SCENARIO)}`)] })];
};
const open = (id: string, trusted: boolean) => ({ id, resolved: false, author: trusted ? BOT : "someone", trusted });

describe("the item for the owner's own merge", () => {
  it.each<[string, (w: World) => void]>([
    ["the decision review_required", () => {}],
    ["the decision none", pull({ reviewDecision: "none" })],
    ["an approval of an older head only", pull({ reviewDecision: "approved" })],
    ["an approval of this head that GitHub does not count as enough", pull({ approvedAtHead: true })],
    ["a passed scenario", scenarioPassed],
    ["a missing gate status on a track with the gate off", (w) => {
      w.t.switches = { qualityGate: false };
      w.t.pulls = [pullOf({ statuses: [] })];
    }],
    ["another reviewer that stores an empty list", states(accepted(ID), review(SECURITY, []))],
    ["a change request that still stands on an earlier head", (w) => void (w.t.read = readOf(undefined, { changesReviews: [asked()] }))],
    ["the other findings settled", states(review(GENERAL, [stored(ID, "accepted"), stored("a", "fixed"), stored("b", "dismissed"), stored("c", "refuted")]))],
  ])("is there once with %s", async (_, set) => {
    const w = await world();
    set(w);
    await w.run();
    await w.run();
    const [item, ...more] = await w.items();
    expect(more).toEqual([]);
    expect(item).toMatchObject({ key: ownerMergeKey(PR, HEAD), track: TRACK, ticket: TICKET, session: "clerk", state: "owner-merge" });
    expect(item?.text).toContain(`${PR} is ready on ccccccc, but Klyro cannot merge it: a maintainer accepted finding ${ID}, and the AI reviewer approves no pull request with an accepted finding.`);
    expect(item?.text).toContain(FILES_SENTENCE);
    expect(formatChangeRef(ownerMergePull(item?.key ?? "") ?? parseChangeRef("x/y#1"))).toBe(PR);
    expect(JSON.stringify(item)).not.toContain(MARKER);
  });

  const absent: ReadonlyArray<[string, (w: World) => void | Promise<void>]> = [
    ["a conflict", pull({ conflicting: true })],
    ["a dirty merge state", pull({ mergeState: "dirty" })],
    ["checks pending", pull({ checks: "pending" })],
    ["checks failed", pull({ checks: "failure" })],
    ...GATES.map((gate): [string, (w: World) => void] => [`${gate} missing`, pull({ statuses: GATES.filter((g) => g !== gate).map((g) => passed(g)) })]),
    ["a scenario that is missing", scenarioOn],
    ["a scenario that could not be read", (w) => {
      scenarioOn(w);
      w.t.fail.brief = true;
    }],
    ["a change request", pull({ reviewDecision: "changes_requested" })],
    ["a finding that is open", states(review(GENERAL, [stored(ID, "accepted"), stored("a", "open")]))],
    ["a finding that is upheld", states(review(GENERAL, [stored(ID, "accepted"), stored("a", "upheld")]))],
    ["a draft", pull({ draft: true })],
    ["merge state behind", pull({ mergeState: "behind" })],
    ["no accepted finding", states(review(GENERAL, [stored(ID, "fixed")]))],
    ["no reviewer at all", states()],
    ["a ticket held by the owner", (w) => void (w.t.tickets = [ticketOf("held")])],
    ["a pull request that closes two tickets", pull({ closesCount: 2 })],
    ["another base branch", pull({ baseRef: "next" })],
    ["a brief with ships: none", (w) => void (w.t.brief.ships = "none")],
    ["a state older than the head commit", (w) => void (w.t.read = readOf(undefined, { headCommittedAt: at(11) }))],
    ["another reviewer's state older than the head commit", states(accepted(ID), review(SECURITY, [], { at: at(4) }))],
    ["no date of the head commit", (w) => {
      const { headCommittedAt: _date, ...rest } = readOf();
      w.t.read = rest;
    }],
    ["threads read for another head", (w) => void (w.t.read = readOf(undefined, { headSha: NEXT }))],
    ["an accept in a person's comment", states(review(GENERAL, [stored(ID, "accepted")], { author: "someone", bot: false }))],
    ["an accept in a comment a person edited", states(review(GENERAL, [stored(ID, "accepted")], { editedAt: at(11), editedBy: "someone", editedByBot: false }))],
    ["another reviewer's newest comment edited by a person", states(accepted(ID), review(SECURITY, [], { editedAt: at(11), editedBy: "someone", editedByBot: false }))],
    ["another reviewer's block that does not decode", states(accepted(ID), review(SECURITY, [], {}, "<!-- zuke-ai-state:=a=b -->"))],
    ["another reviewer's comment with no block", states(accepted(ID), review(SECURITY, [], {}, ""))],
    ["another reviewer's finding with an unknown status", states(accepted(ID), review(SECURITY, [stored("a", "waiting")]))],
    ["a panel member with no block", states(accepted(ID), review(`panel:${SECURITY} + Other review`, []))],
    ["a panel with an empty member", states(accepted(ID), review(`panel:${SECURITY} + `, [], {}, `<!-- zuke-ai-state@${b64(SECURITY)}:${b64(JSON.stringify({ findings: [] }))} -->`))],
    ["a reviewer's marker that cannot be read", states(accepted(ID), review("x".repeat(101), []))],
    ["no review by the Bot that stores the accepted finding, as when it only commented", (w) => void (w.t.read = readOf(undefined, { changesOrDismissed: [] }))],
    ["reviews that the host did not give", (w) => {
      const { changesOrDismissed: _reviews, ...rest } = readOf();
      w.t.read = rest;
    }],
    ["a change request by another Bot only", (w) => void (w.t.read = readOf(undefined, { changesOrDismissed: [asked(OTHER_BOT)] }))],
    ["a change request by a person with the Bot's login", (w) => void (w.t.read = readOf(undefined, { changesOrDismissed: [asked(BOT, false)] }))],
    ["two accepted findings and only one of their Bots asking for changes", states(accepted(ID), review(SECURITY, [stored("a", "accepted")], { author: OTHER_BOT }))],
    ["a second Bot's newer empty state over a reviewer's open finding", states(accepted(ID), review(SECURITY, [stored("a", "open")]), review(SECURITY, [], { author: OTHER_BOT, at: at(12) }))],
    ["a second Bot's newer panel over a reviewer's open finding", states(
      accepted(ID),
      review(SECURITY, [stored("a", "open")]),
      review(`panel:${SECURITY} + Other review`, [], { author: OTHER_BOT, at: at(12) }, [SECURITY, "Other review"].map((n) => `<!-- zuke-ai-state@${b64(n)}:${b64(JSON.stringify({ findings: [] }))} -->`).join("\n")),
    )],
    ["more comments than were read", (w) => void (w.t.read = readOf(undefined, { moreComments: true }))],
    ["not known whether there are more comments", (w) => {
      const { moreComments: _more, ...rest } = readOf();
      w.t.read = rest;
    }],
    ["another trusted thread that is unresolved", pull({ reviewThreads: [open(THREAD, true), open("PRRT_other", true)] })],
    ["an unresolved thread of a finding no state stores", (w) => {
      w.t.pulls = [pullOf({ reviewThreads: [open("PRRT_2", true)] })];
      w.t.read = readOf(undefined, { threads: [thread(), thread("zzz", "PRRT_2")] });
    }],
    ["an unread track", (w) => void (w.t.fail.track = true)],
    ["GitHub out of reach", (w) => void (w.t.fail.viewer = true)],
    ["merge state unknown", pull({ mergeState: "unknown" })],
    ["threads that could not be read", (w) => void (w.t.fail.threads = true)],
    ["a brief that could not be read", (w) => void (w.t.fail.brief = true)],
    ["pull requests that could not be read", (w) => void (w.t.fail.linked = new Error("HTTP 502"))],
    ["GitHub rate limited", (w) => void (w.t.fresh = false)],
    ["a ticket whose follow throws", (w) => throwAfterRead(w)],
    ["a ticket the budget guard skips", (w) => skipByBudget(w)],
  ];
  it.each(absent)("is not there with %s", async (_, set) => {
    const w = await world();
    await set(w);
    await w.run();
    expect(await w.items()).toEqual([]);
  });

  it("reads the threads only when the checks are green, the gate passed and nothing approves it, and once per run", async () => {
    for (const extra of [{ checks: "pending" }, { statuses: [] }, { approvedAtHead: true, reviewDecision: "approved" }] as const) {
      const w = await world();
      w.t.pulls = [pullOf(extra)];
      await w.run();
      expect(w.t.reads).toBe(0);
    }
    const w = await world();
    await w.run();
    expect(w.t.reads).toBe(1);
  });

  it("merges an approved pull request with an accepted finding as today, with no item", async () => {
    const w = await world();
    w.t.switches = { autoMerge: true };
    w.t.pulls = [pullOf({ approvedAtHead: true, reviewDecision: "approved", mergeState: "clean" })];
    await w.run();
    await w.run(SETTLE_MS);
    expect(w.t.merges).toEqual([PR]);
    expect(await w.items()).toEqual([]);
  });

  it("sends GitHub nothing, posts no decision, and writes nothing in a dry run", async () => {
    const w = await world();
    await w.run();
    expect([w.t.merges, w.t.writes, await w.store.list()]).toEqual([[], [], []]);
    const dry = await world();
    dry.t.dry = true;
    await dry.run();
    await expect(readFile(join(dry.dir, "clerk.json"), "utf8")).rejects.toThrow("ENOENT");
  });

  it("uses only the entry fields an older Klyro reads", async () => {
    const w = await world();
    await w.run();
    const [item] = await w.items();
    expect(Object.keys(item ?? {}).sort()).toEqual(["at", "key", "session", "since", "state", "text", "ticket", "track"]);
  });
});

describe("the text of the item", () => {
  it("offers the owner's merge past the rules only when GitHub says they may", async () => {
    const w = await world();
    await w.run();
    expect((await w.items())[0]?.text).toContain("Merge it on GitHub, where you confirm that you bypass the missing approval, or have another account with write access approve this head and Klyro goes on with it. Klyro has not");
    const { viewerMayBypassRules: _may, ...unsaid } = readOf();
    for (const read of [readOf(undefined, { viewerMayBypassRules: false }), unsaid]) {
      w.t.read = read;
      await w.run();
      const [item] = await w.items();
      expect(item?.state).toBe("owner-approval");
      expect(item?.text).toContain("GitHub does not let you merge it without an approval: have another account with write access approve this head, and Klyro goes on with it.");
      expect(item?.text).not.toContain("Merge it on GitHub");
    }
    w.t.pulls = [pullOf({ mergeState: "clean" })];
    await w.run();
    expect(await w.items()).toEqual([expect.objectContaining({ state: "owner-merge", text: expect.stringContaining("Merge it on GitHub, or have another account") })]);
  });

  it("asks to resolve the open threads with merge state blocked, trusted or not", async () => {
    const w = await world();
    const ask = "Resolve its open review threads on GitHub too.";
    for (const [threads, mergeState, asks] of [
      [[open(THREAD, true)], "blocked", true],
      [[open("PRRT_x", false)], "blocked", true],
      [[{ ...open(THREAD, true), resolved: true }], "blocked", false],
      [[open(THREAD, true)], "clean", false],
    ] as const) {
      w.t.pulls = [pullOf({ reviewThreads: threads, mergeState })];
      await w.run();
      expect((await w.items()).map((i) => i.text.includes(ask))).toEqual([asks]);
    }
  });

  it("names up to five findings and says how many more there are", () => {
    const text = (ids: string[]) => ownerMergeEntry(pullOf(), { accepted: ids.map((findingId) => ({ findingId, mention: "@a" })), byOwner: true, mayBypass: true }).text;
    expect(text(["b", "a"])).toContain("you accepted findings a, b, and");
    expect(text(["a", "b", "c", "d", "e", "f", "g"])).toContain("you accepted findings a, b, c, d, e and 2 more, and");
    expect(text(["a", "a"])).toContain("you accepted finding a, and");
  });

  it("reads the pull request only from its own key", () => {
    expect(ownerMergePull(ownerMergeKey("O/r#9", HEAD))).toEqual(parseChangeRef(PR));
    for (const key of ["", `owner-merge:${PR}`, `owner-merge::${HEAD}`, `review-stuck:${PR}:${HEAD}`, `x owner-merge:${PR}:${HEAD}`, `owner-merge:${PR}:${HEAD.slice(0, 7)}`, `owner-merge:https://github.com/o/r/pull/9:${HEAD}`, `owner-merge:github.com/o/r/pull/9:${HEAD}`, `owner-merge:nothing:${HEAD}`]) expect(ownerMergePull(key), key).toBeUndefined();
  });

  const who = async (w: World) => {
    await w.run();
    return /: (you|a maintainer) accepted /.exec((await w.items())[0]?.text ?? "")?.[1];
  };

  it("says that you accepted with a signed accept as the newest answer for each finding", async () => {
    const w = await world();
    await w.answered("accept", { head: NEXT });
    expect(await who(w)).toBe("you");
    w.t.read = readOf([accepted(ID, "other")]);
    expect(await who(w)).toBe("a maintainer");
  });

  it.each<[string, (w: World) => Promise<unknown>]>([
    ["no answer", async () => {}],
    ["an unsigned accept", async (w) => {
      w.t.signed = false;
      await w.answered("accept");
    }],
    ["an accept followed by a newer fix", async (w) => {
      await w.answered("accept", { head: NEXT });
      await w.answered("fix");
    }],
    ["an accept for another reviewer's finding with the same id", (w) => w.answered("accept", { mention: "@other-bee" })],
    ["decisions that cannot be read", async (w) => {
      await w.answered("accept");
      w.store.list = async () => {
        throw new Error("EACCES");
      };
    }],
  ])("says that a maintainer accepted with %s", async (_, set) => {
    const w = await world();
    await set(w);
    expect(await who(w)).toBe("a maintainer");
  });
});

/** Makes following the ticket throw right after its pull requests were read. */
const throwAfterRead = (w: World) => {
  const broken = pullOf({ state: "closed" });
  Object.defineProperty(broken, "ref", {
    get: () => {
      throw new Error("the disk is full");
    },
  });
  w.t.pulls = [...w.t.pulls, broken];
};

/** Makes GitHub's budget low, so the guard skips each ticket whose last read had no open PR. */
const skipByBudget = async (w: World) => {
  const now = w.clock.now();
  appendBudget(w.dir, { src: "client", cmd: "klyro", resource: "graphql", used: 4001, remaining: 999, limit: 5000, reset: Math.floor(now / 1000) + 1800 }, now);
  const state = await w.state.read();
  delete state.tickets[TICKET]?.pull;
  await w.state.write(state, now);
};

describe("when the item goes", () => {
  it.each<[string, (w: World) => void]>([
    ["a merge", (w) => {
      w.t.pulls = [pullOf({ state: "merged" })];
      w.t.tickets = [ticketOf("review", true)];
    }],
    ["a close", pull({ state: "closed" })],
    ["a new head that is not ready", pull({ headSha: NEXT, checks: "pending" })],
    ["a conflict", pull({ conflicting: true })],
    ["checks pending", pull({ checks: "pending" })],
    ["checks failed", pull({ checks: "failure" })],
    ["a gate status gone", pull({ statuses: [] })],
    ["a change request", pull({ reviewDecision: "changes_requested" })],
    ["a draft", pull({ draft: true })],
    ["a finding open again", states(review(GENERAL, [stored(ID, "open")]))],
    ["a reviewer's comment that no longer decodes", states(review(GENERAL, [], {}, "<!-- zuke-ai-state:=a=b -->"))],
    ["more comments than are read", (w) => void (w.t.read = readOf(undefined, { moreComments: true }))],
    ["an approval", pull({ approvedAtHead: true, reviewDecision: "approved" })],
    ["the ticket leaving review", (w) => void (w.t.tickets = [ticketOf("working")])],
    ["the ticket held by the owner", (w) => void (w.t.tickets = [ticketOf("held")])],
    ["the ticket closed by hand", (w) => void (w.t.tickets = [ticketOf("review", true)])],
    ["the ticket taken off the track", (w) => void (w.t.tickets = [])],
    ["the pull request no longer closing the ticket", (w) => void (w.t.pulls = [])],
    ["the track removed", (w) => void (w.t.tracked = false)],
    ["the track removed while GitHub is out of reach", (w) => {
      w.t.tracked = false;
      w.t.fail.viewer = true;
    }],
    ...(["other-repo", "github-issue", "other-ticket", "not-alone"] as const).map((code): [string, (w: World) => void] => [`the pull request refused as ${code}`, refused(code)]),
    ["a new head that Klyro refuses to follow", refused("too-many-reviews", NEXT)],
    ["a conflict while the merge state is unknown", pull({ conflicting: true, mergeState: "unknown" })],
    ["checks failed while the threads cannot be read", (w) => {
      pull({ checks: "failure" })(w);
      w.t.fail.threads = true;
    }],
    ["the ticket back in working and its pull requests unread", (w) => {
      w.t.tickets = [ticketOf("working")];
      w.t.fail.linked = new Error("HTTP 502");
    }],
  ])("is gone on the next run after %s", async (_, set) => {
    const w = await world();
    await w.run();
    expect(await w.items()).toHaveLength(1);
    set(w);
    await w.run();
    expect(await w.items()).toEqual([]);
  });

  it("comes back once a new head is ready, with a new start", async () => {
    const w = await world();
    await w.run();
    const [first] = await w.items();
    w.t.pulls = [pullOf({ headSha: NEXT, checks: "pending" })];
    await w.run();
    w.t.pulls = [pullOf({ headSha: NEXT })];
    w.t.read = readOf(undefined, { headSha: NEXT });
    await w.run();
    const [item, ...more] = await w.items();
    expect([item?.key, more]).toEqual([ownerMergeKey(PR, NEXT), []]);
    expect(item?.since).toBe((first?.since ?? 0) + 2 * 60_000);
  });

  it.each<[string, (w: World) => void | Promise<void>]>([
    ["GitHub cannot be reached", (w) => void (w.t.fail.viewer = true)],
    ["GitHub is rate limited", (w) => void (w.t.fresh = false)],
    ["the track cannot be read", (w) => void (w.t.fail.track = true)],
    ["the ticket's pull requests cannot be read", (w) => void (w.t.fail.linked = new Error("HTTP 502"))],
    ["Klyro refuses to follow the pull request", refused("too-many-reviews")],
    ["the threads cannot be read", (w) => void (w.t.fail.threads = true)],
    ["the brief cannot be read", (w) => void (w.t.fail.brief = true)],
    ["the threads were read for another head", (w) => void (w.t.read = readOf(undefined, { headSha: NEXT }))],
    ["the budget guard skips the ticket", skipByBudget],
    ["the merge state is unknown", pull({ mergeState: "unknown" })],
  ])("stays as it is when %s", async (_, set) => {
    const w = await world();
    await w.run();
    const before = await w.items();
    expect(before).toHaveLength(1);
    await set(w);
    await w.run();
    await w.run();
    expect(await w.items()).toEqual(before);
  });

  it("stays as it is when the scenario cannot be read", async () => {
    const w = await world();
    scenarioPassed(w);
    await w.run();
    const before = await w.items();
    expect(before).toHaveLength(1);
    // Nothing kept of the scenario, so the brief is read again.
    const state = await w.state.read();
    state.scenarios = {};
    await w.state.write(state, w.clock.now());
    w.t.fail.brief = true;
    await w.run();
    expect(await w.items()).toEqual(before);
  });

  it("stays as it is when following the ticket throws after its pull request was read, unless that read speaks against it", async () => {
    const w = await world();
    await w.run();
    const before = await w.items();
    throwAfterRead(w);
    expect((await w.run()).notes.join("\n")).toContain("the disk is full");
    expect(await w.items()).toEqual(before);
    w.t.pulls = [pullOf({ checks: "failure" })];
    throwAfterRead(w);
    expect((await w.run()).notes.join("\n")).toContain("the disk is full");
    expect(await w.items()).toEqual([]);
    // The same with a new head.
    const other = await world();
    await other.run();
    other.t.pulls = [pullOf({ headSha: NEXT })];
    throwAfterRead(other);
    await other.run();
    expect(await other.items()).toEqual([]);
  });

  it("keeps its start over several runs on one head", async () => {
    const w = await world();
    await w.run();
    const [first] = await w.items();
    await w.run();
    await w.run();
    expect((await w.items())[0]?.since).toBe(first?.since);
  });
});

describe("the manager's wait", () => {
  it("does not run while the item is there, written or only kept, and starts once a new finding is open", async () => {
    const w = await world();
    await w.run();
    await w.run(REVIEW_STUCK_MS);
    await w.run(3 * ESCALATE_MS);
    expect(await w.stuck()).toEqual([0, 0]);
    w.t.pulls = [pullOf({ mergeState: "unknown" })];
    await w.run(REVIEW_STUCK_MS);
    await w.run(3 * ESCALATE_MS);
    w.t.fail.track = true;
    await w.run(3 * ESCALATE_MS);
    expect(await w.stuck()).toEqual([0, 0]);
    expect(await w.items()).toHaveLength(1);
    w.t.fail.track = false;
    w.t.pulls = [pullOf()];
    w.t.read = readOf([review(GENERAL, [stored(ID, "accepted"), stored("a", "open")])]);
    await w.run();
    expect(await w.items()).toEqual([]);
    await w.run(REVIEW_STUCK_MS - 1);
    expect(await w.stuck()).toEqual([0, 0]);
    await w.run(1);
    expect(await w.stuck()).toEqual([1, 1]);
  });
});
