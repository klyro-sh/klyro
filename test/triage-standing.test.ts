/**
 * Where the triage's pull requests stand (klyro-sh/klyro#847): what the clerk
 * the CLI builds keeps in triage-standing.json over a fake GitHub and real
 * files, and what GET /now says of them, through the views the server builds.
 */
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type ContextDeps, createClerk, createWebViews, trackRegistry } from "../src/context.js";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { SETTLE_MS } from "../src/pipeline/merge-rules.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { parseTicketRef } from "../src/refs.js";
import { nowSchema } from "../src/web/schemas.js";
import { sampleDecision, sampleTriageDecision } from "./decision-fixtures.js";
import { FakeGitHub, type FakePull } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

// The setup checks look at this machine and take seconds; no test here is about them.
vi.mock("../src/doctor.js", async (original) => ({ ...(await original<typeof import("../src/doctor.js")>()), runDoctor: async () => [] }));

const PR = "o/k#7";
const A = "a".repeat(40);
const B = "b".repeat(40);
const TITLE = "Pull o/k#7";
const READ_ERROR = "Klyro could not read which pull requests the triage opened.";
const STANDING_ERROR = "Klyro could not read where these pull requests stand.";

async function world(options: { readonly pull?: Partial<FakePull>; readonly track?: boolean; readonly autoMerge?: boolean } = {}) {
  const gh = new FakeGitHub();
  const paths = await tempPaths();
  const clock = new FakeClock();
  await mkdir(dirname(paths.configFile), { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ selfImprovement: { repo: "o/k", autoMerge: options.autoMerge === true } }));
  const pull = gh.addPull(PR, { headRefName: "fix/cause", ...options.pull });
  const registry = trackRegistry(paths);
  if (options.track === true) {
    gh.repoLabels.set("o/k", new Set(["new", "ready", "working", "review", "held", "done", "track"].map((n) => `klyro:${n}`)));
    gh.addIssue("o/k#1", { labels: ["klyro:track"], subIssues: ["o/k#2"] });
    gh.addIssue("o/k#2", { labels: ["klyro:new"] });
    await registry.add(parseTicketRef("o/k#1"), new Date(clock.now()));
  }
  const at = (name: string) => join(paths.stateDir, name);
  const file = at("triage-standing.json");
  const record = (...refs: string[]) => writeFile(at("triage-changes.json"), JSON.stringify({ version: 1, changes: refs.map((change) => ({ change, at: "2026-12-10T11:00:00.000Z", by: "triage" })) }));
  await record(PR);

  const hook: { before?: ((op: string) => Promise<Response | void> | Response | void) | undefined } = {};
  const ops: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const op = path === "/graphql" ? (/(?:query|mutation)\s+(\w+)/.exec(JSON.parse(String(init?.body)).query)?.[1] ?? "") : `${init?.method ?? "GET"} ${path}`;
    ops.push(op);
    return ((await hook.before?.(op)) as Response | undefined) ?? gh.fetch(input, init);
  }) as typeof globalThis.fetch;
  const deps = { env: { GITHUB_TOKEN: "t" }, paths, clock, run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run, github: { fetch, throttle: false } } as ContextDeps;

  const store = new DecisionStore({ dir: at("decisions"), clock });
  const passkeys = new PasskeyStore(at("passkey.json"));
  const inbox = new Inbox({ store, passkeys, registry, events: new EventBus({ dir: at("events"), clock }), blindPick: async () => ({ state: "failed", error: "off" }), url: "http://localhost/inbox", now: () => clock.now() });
  const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
  const key = new SoftAuthenticator();
  await signer.register(key.register(await signer.registrationOptions()) as never);

  const last = async () => {
    const decision = (await store.list()).at(-1);
    if (decision === undefined) throw new Error("no question");
    return decision;
  };
  const answer = async (chosen: string) => {
    clock.advance(1000);
    const decision = await last();
    const assertion = key.sign(await signer.answerOptions(decision, chosen, "")) as never;
    await inbox.answer(decision.posted.id, { chosen, by: "page", digest: decision.digest, assertion }, signer);
  };
  const run = async (dryRun = false) => {
    clock.advance(60_000);
    ops.length = 0;
    const { notes, actions } = await (await createClerk(deps, { dryRun })).run();
    return { notes: notes.join("\n"), actions: actions.join("\n"), ops: [...ops] };
  };
  /** Runs until the question of a ready pull request is posted. */
  const ask = async () => {
    await run();
    clock.advance(SETTLE_MS);
    await run();
    expect((await last()).status).toBe("open");
  };
  const entries = async () => (JSON.parse(await readFile(file, "utf8")) as { changes: Array<Record<string, unknown>> }).changes;
  return {
    gh, pull, clock, at, file, record, hook, store, registry, last, answer, run, ask, entries,
    entry: async () => (await entries())[0],
    standing: async () => (await entries())[0]?.standing,
    state: new ClerkStateStore(at("clerk.json")),
    now: async () => {
      const now = await createWebViews(deps, inbox).now();
      nowSchema.parse(now);
      return now;
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;

const CONFLICT = { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" } as const;
const CLEAN = { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" } as const;
const UNKNOWN = { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" } as const;
const FAILED = { checks: "FAILURE" } as const;
const PENDING = { checks: "PENDING" } as const;
const CHANGES = { reviewDecision: "CHANGES_REQUESTED", reviews: [{ state: "CHANGES_REQUESTED", oid: A }] };
const UNREVIEWED = { reviewDecision: "REVIEW_REQUIRED", reviews: [] };
const fails = () => new Response("{}", { status: 502 });
/** The full read alone; the first one is `GET /repos/o/k/pulls/7` with `KlyroClosedIssues`. */
const fullReadFails = (w: World) => {
  let first = false;
  w.hook.before = (op) => {
    if (op === "KlyroClosedIssues") first = true;
    else if (first && op.startsWith("Klyro")) return fails();
  };
};

describe("one clerk run", () => {
  it.each<[string, Partial<FakePull>, string]>([
    ["a fork's", { headRepo: "x/k" }, "not-followed"],
    ["another author's", { author: "stranger" }, "not-followed"],
    ["one into another branch", { baseRefName: "dev" }, "not-followed"],
    ["a worker's branch", { headRefName: "klyro/9" }, "not-followed"],
    ["a draft", { isDraft: true }, "draft"],
    ["one with conflicts", CONFLICT, "conflict"],
    ["one with failed checks", FAILED, "checks-failed"],
    ["one with a change request", CHANGES, "changes"],
    ["one whose checks run", PENDING, "checks-running"],
    ["one with no checks and no approval", { ...UNREVIEWED, checks: null }, "waiting"],
    ["one without its gate results", { gate: "none" }, "waiting"],
    ["one GitHub blocks", { mergeStateStatus: "BLOCKED" }, "waiting"],
    ["one whose merge state is not known yet", UNKNOWN, "waiting"],
    ["one that is ready and not settled", {}, "ready"],
    // An earlier row wins over a later one.
    ["a draft with failed checks", { isDraft: true, ...FAILED }, "draft"],
    ["a conflict with failed checks", { ...CONFLICT, ...FAILED }, "conflict"],
    ["failed checks with a change request", { ...FAILED, ...CHANGES }, "checks-failed"],
    ["a change request with running checks", { ...CHANGES, ...PENDING }, "changes"],
    ["a draft that is not followed", { isDraft: true, headRepo: "x/k" }, "not-followed"],
  ])("puts down where %s stands", async (_, pull, standing) => {
    const w = await world({ pull });
    await w.run();
    expect(await w.entries()).toEqual([{ change: PR, head: A, ...(standing === "not-followed" ? {} : { title: TITLE }), standing }]);
  });

  it("does not follow one that closes a track's ticket", async () => {
    const w = await world({ track: true, pull: { closes: ["o/k#2"] } });
    await w.run();
    expect(await w.entries()).toEqual([{ change: PR, head: A, standing: "not-followed" }]);
  });

  it("has a held head as held, also with a conflict, until the next push", async () => {
    const w = await world();
    await w.ask();
    await w.answer("hold");
    await w.run();
    expect(await w.standing()).toBe("held");
    Object.assign(w.pull, CONFLICT);
    await w.run();
    expect(await w.standing()).toBe("held");
    Object.assign(w.pull, { headRefOid: B });
    await w.run();
    expect(await w.entry()).toEqual({ change: PR, head: B, title: TITLE, standing: "conflict" });
  });

  it("has a head whose question the owner took back as held, and judges the next head afresh", async () => {
    const w = await world();
    await w.ask();
    await w.store.withdraw((await w.last()).posted.id, "not now");
    await w.run();
    expect(await w.standing()).toBe("held");
    Object.assign(w.pull, { headRefOid: B, reviews: [{ state: "APPROVED", oid: B }] });
    await w.run();
    expect(await w.entry()).toMatchObject({ head: B, standing: "ready" });
  });

  it("does not take a question the clerk withdrew for the owner's", async () => {
    const w = await world();
    await w.ask();
    Object.assign(w.pull, CONFLICT);
    await w.run();
    expect((await w.last()).withdrawn?.by).toBe("clerk");
    Object.assign(w.pull, CLEAN);
    await w.run();
    expect(await w.standing()).toBe("ready");
  });

  it.each<[string, Partial<FakePull>]>([["ready", {}], ["conflict", CONFLICT]])("keeps %s while GitHub works the merge state out again", async (standing, pull) => {
    const w = await world({ pull });
    for (const next of [{}, UNKNOWN, pull === CONFLICT ? CONFLICT : CLEAN]) {
      Object.assign(w.pull, next);
      await w.run();
      expect(await w.standing()).toBe(standing);
    }
    Object.assign(w.pull, UNKNOWN, FAILED);
    await w.run();
    expect(await w.standing()).toBe("checks-failed");
  });

  it("does not keep ready with an unknown merge state once something else is unmet, or on another head", async () => {
    const w = await world();
    await w.run();
    Object.assign(w.pull, UNKNOWN, UNREVIEWED);
    await w.run();
    expect(await w.standing()).toBe("waiting");
    Object.assign(w.pull, CLEAN, { reviewDecision: "APPROVED", reviews: [{ state: "APPROVED", oid: A }] });
    await w.run();
    expect(await w.standing()).toBe("ready");
    Object.assign(w.pull, UNKNOWN, { headRefOid: B, reviews: [{ state: "APPROVED", oid: B }] });
    await w.run();
    expect(await w.standing()).toBe("waiting");
  });
});

describe("a run that cannot tell", () => {
  it.each<[string, (w: World) => void]>([
    ["GitHub cannot be reached", (w) => void (w.hook.before = fails)],
    ["the first read fails", (w) => void (w.hook.before = (op) => (op === "GET /repos/o/k/pulls/7" ? fails() : undefined))],
    ["the full read fails", fullReadFails],
    ["GitHub shows no such pull request", (w) => void (w.hook.before = (op) => (op === "GET /repos/o/k/pulls/7" ? new Response("{}", { status: 404 }) : undefined))],
    ["GitHub did not name every issue it closes", (w) => void Object.assign(w.pull, { closedIssues: { totalCount: 2, nodes: [] } })],
  ])("leaves the entry as it was when %s", async (_, breaks) => {
    const w = await world({ pull: FAILED });
    await w.run();
    const before = await readFile(w.file, "utf8");
    // What it would say, could it be read.
    Object.assign(w.pull, { checks: "SUCCESS", title: "Another title" });
    breaks(w);
    await w.run();
    expect(await readFile(w.file, "utf8")).toBe(before);
  });

  it("keeps a new head's title without a standing when only the first read worked", async () => {
    const w = await world({ pull: FAILED });
    await w.run();
    Object.assign(w.pull, { headRefOid: B, title: "Another title" });
    fullReadFails(w);
    await w.run();
    expect(await w.entries()).toEqual([{ change: PR, head: B, title: "Another title" }]);
  });
});

describe("the entry goes", () => {
  it.each(["MERGED", "CLOSED"] as const)("once GitHub shows it as %s", async (state) => {
    const w = await world();
    await w.run();
    Object.assign(w.pull, { state });
    await w.run();
    expect(await w.entries()).toEqual([]);
  });

  it("once it is off the triage's record", async () => {
    const w = await world();
    await w.run();
    await w.record();
    await w.run();
    expect(await w.entries()).toEqual([]);
  });

  it("on the run after the one that merged it, where it is still ready", async () => {
    const w = await world();
    await w.ask();
    await w.answer("merge");
    expect((await w.run()).actions).toContain("squash-merge");
    expect(await w.standing()).toBe("ready");
    await w.run();
    expect(await w.entries()).toEqual([]);
  });

  const CHANGED: ReadonlyArray<[string, Partial<FakePull>, Record<string, unknown>]> = [
    ["a draft", { isDraft: true }, { head: A, title: TITLE, standing: "draft" }],
    ["one that is not followed", { baseRefName: "dev" }, { head: A, standing: "not-followed" }],
    ["one with another head", { headRefOid: B }, { head: B, title: TITLE }],
  ];

  it.each(CHANGED)("not when the read right before a merge without asking shows %s, which decides", async (_, change, facts) => {
    const w = await world({ autoMerge: true });
    await w.run();
    w.clock.advance(SETTLE_MS);
    let reads = 0;
    w.hook.before = (op) => {
      if (op === "GET /repos/o/k/pulls/7" && ++reads === 2) Object.assign(w.pull, change);
    };
    expect((await w.run()).actions).not.toContain("squash-merge");
    expect(reads).toBe(2);
    expect(await w.entries()).toEqual([{ change: PR, ...facts }]);
  });

  it.each(CHANGED)("not when the read right before the merge shows %s, which decides", async (_, change, facts) => {
    const w = await world();
    await w.ask();
    await w.answer("merge");
    let reads = 0;
    w.hook.before = (op) => {
      if (op === "GET /repos/o/k/pulls/7" && ++reads === 2) Object.assign(w.pull, change);
    };
    expect((await w.run()).actions).not.toContain("squash-merge");
    expect(reads).toBe(2);
    expect(await w.entries()).toEqual([{ change: PR, ...facts }]);
  });
});

it("one taken back by the owner right before the merge is held", async () => {
  const w = await world();
  await w.ask();
  await w.answer("merge");
  const { id } = (await w.last()).posted;
  let reads = 0;
  w.hook.before = async (op) => {
    if (op === "GET /repos/o/k/pulls/7" && ++reads === 2) await w.store.withdraw(id, "not now");
  };
  expect((await w.run()).actions).not.toContain("squash-merge");
  expect(reads).toBe(2);
  expect(await w.standing()).toBe("held");
});

describe("the file", () => {
  it("is written only when something changed, and never in a dry run", async () => {
    const w = await world();
    await w.run(true);
    await expect(stat(w.file)).rejects.toThrow("ENOENT");
    await w.run();
    const { ino, mode } = await stat(w.file);
    expect(mode & 0o777).toBe(0o600);
    // An atomic write gives another inode.
    await w.run();
    expect((await stat(w.file)).ino).toBe(ino);
    Object.assign(w.pull, FAILED);
    await w.run(true);
    expect((await stat(w.file)).ino).toBe(ino);
    await w.run();
    expect(await w.standing()).toBe("checks-failed");
  });

  it.each(["{", "[]", `{"version":2,"changes":[]}`, `{"version":1,"changes":[{"change":"o/k#7","head":"${A}","standing":"lost"}]}`])("that does not parse is written afresh: %s", async (text) => {
    const w = await world();
    await writeFile(w.file, text);
    await w.run();
    expect(await w.standing()).toBe("ready");
    await w.record();
    await writeFile(w.file, text);
    await w.run();
    expect(await w.entries()).toEqual([]);
  });

  it("that cannot be written is a note, and the merge goes on", async () => {
    const w = await world();
    await w.ask();
    await w.answer("merge");
    await rm(w.file);
    await mkdir(w.file);
    const { notes, actions } = await w.run();
    expect(actions).toContain("squash-merge");
    expect(notes).toContain("could not be written for the Board");
    expect(notes).toContain("tried again next run");
  });

  it("costs no request: the reads are the same with and without it", async () => {
    const w = await world({ pull: FAILED });
    const ofPull = (ops: readonly string[]) => ops.filter((op) => op.includes("/pulls/") || op === "KlyroClosedIssues");
    const first = (await w.run()).ops;
    const second = (await w.run()).ops;
    await rm(w.file);
    const third = (await w.run()).ops;
    expect(third).toEqual(second);
    expect(ofPull(first)).toEqual(["GET /repos/o/k/pulls/7", "KlyroClosedIssues"]);
    // One full read besides, as before there was a file.
    expect(second.slice(second.indexOf("KlyroClosedIssues") + 1).filter((op) => op.startsWith("Klyro"))).toHaveLength(1);
  });

  it("holds a title cut and with its control characters escaped", async () => {
    const w = await world({ pull: { title: `a\u001b[2J\u202e${"x".repeat(500)}` } });
    await w.run();
    const title = String((await w.entry())?.title);
    expect(title).toMatch(/^a\\u001b\[2J\\u202ex+…$/);
    expect(title.length).toBeLessThanOrEqual(200);
    expect((await w.now()).triage?.pulls).toEqual([{ ref: PR, url: "https://github.com/o/k/pull/7", title, standing: "ready" }]);
  });
});

describe("GET /now", () => {
  const url = (n: number) => `https://github.com/o/k/pull/${n}`;

  it("has no triage without a pull request on record", async () => {
    const w = await world();
    await w.record();
    expect(await w.now()).not.toHaveProperty("triage");
    await rm(w.at("triage-changes.json"));
    expect(await w.now()).not.toHaveProperty("triage");
  });

  it("gives a stranger's pull request without its title", async () => {
    const w = await world({ pull: { headRepo: "x/k", title: "Secret words" } });
    await w.run();
    expect(await readFile(w.file, "utf8")).not.toContain("Secret");
    const now = await w.now();
    expect(now.triage).toEqual({ pulls: [{ ref: PR, url: url(7), standing: "not-followed" }] });
    expect(JSON.stringify(now)).not.toContain("Secret");
  });

  it.each<[string, (w: World) => Promise<unknown>, boolean]>([
    ["is missing", async () => {}, false],
    ["does not parse", (w) => writeFile(w.file, "{"), true],
    ["cannot be read", (w) => mkdir(w.file), true],
  ])("names every recorded one without title and standing, those that need the owner first, when triage-standing.json %s", async (_, breaks, broken) => {
    const w = await world();
    await w.record(PR, "o/k#8", "o/k#9");
    await breaks(w);
    await w.store.post(sampleTriageDecision({ id: "merge-triage-9-x", track: "o/k#9", pr: "o/k#9" }) as never);
    expect((await w.now()).triage).toEqual({
      pulls: [{ ref: "o/k#9", url: url(9), needsYou: true }, { ref: PR, url: url(7) }, { ref: "o/k#8", url: url(8) }],
      ...(broken ? { standingError: STANDING_ERROR } : {}),
    });
  });

  it("says no more that it cannot read where they stand once a clerk run wrote the file afresh", async () => {
    const w = await world();
    await writeFile(w.file, "{");
    expect((await w.now()).triage?.standingError).toBe(STANDING_ERROR);
    await w.run();
    expect((await w.now()).triage).toEqual({ pulls: [{ ref: PR, url: url(7), title: TITLE, standing: "ready" }] });
  });

  it("says that the triage's record cannot be read, and answers everything else", async () => {
    const w = await world({ track: true });
    await writeFile(w.at("triage-changes.json"), "{");
    // Alone, also with both files broken.
    await writeFile(w.file, "{");
    const now = await w.now();
    expect(now.triage).toEqual({ pulls: [], error: READ_ERROR });
    expect(now.tracks.map((t) => t.ref)).toEqual(["o/k#1"]);
  });

  const needs = async (w: World) => (await w.now()).triage?.pulls[0]?.needsYou;

  it("needs the owner while the merge question waits, also on an answer without its signature, and not once an answer counts", async () => {
    const w = await world();
    await w.ask();
    expect(await needs(w)).toBe(true);
    Object.assign(w.pull, FAILED);
    await w.run();
    expect((await w.now()).triage?.pulls).toEqual([{ ref: PR, url: url(7), title: TITLE, standing: "checks-failed", needsYou: true }]);
    await w.store.answer((await w.last()).posted.id, { chosen: "merge", by: "cli" });
    expect((await w.last()).status).toBe("answered");
    expect(await needs(w)).toBe(true);
    await w.answer("merge");
    expect(await needs(w)).toBeUndefined();
  });

  it("needs the owner for no question that was withdrawn, and for no ticket's", async () => {
    const w = await world();
    await w.ask();
    await w.store.withdraw((await w.last()).posted.id, "not now");
    await w.store.post(sampleDecision({ id: "merge-7-x", track: "o/k#1", ticket: "o/k#2", pr: PR, session: "clerk", kind: "approval" }) as never);
    const now = await w.now();
    expect(now.needsYou.map((n) => n.id)).toContain("merge-7-x");
    expect(now.triage?.pulls[0]?.needsYou).toBeUndefined();
  });

  it("needs the owner while the Inbox says that it stands still", async () => {
    const w = await world({ pull: FAILED });
    await w.run();
    expect(await needs(w)).toBeUndefined();
    w.clock.advance(25 * 60 * 60_000);
    await w.run();
    expect((await w.now()).needsYou.map((n) => n.id)).toContain(`triage-stuck:${PR}`);
    expect(await needs(w)).toBe(true);
  });
});
