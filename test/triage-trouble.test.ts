/**
 * A pull request of the triage that stands still reaches the Inbox
 * (klyro-sh/klyro#967), through the clerk the CLI builds, over a fake GitHub
 * and real files. The tests hold when a cause begins and ends, when the one
 * item comes and goes, and what a read that fails leaves as it was.
 */
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ContextDeps, createClerk, trackRegistry } from "../src/context.js";
import { DecisionStore } from "../src/decisions/store.js";
import { ClerkStateStore, escalationsOf } from "../src/pipeline/state.js";
import { parseTicketRef } from "../src/refs.js";
import { sampleTriageDecision } from "./decision-fixtures.js";
import { FakeGitHub, type FakePull } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const PR = "o/K#7";
const KEY = "triage-stuck:o/k#7";
const RECORD = "triage-stuck:record";
const A = "a".repeat(40);
const B = "b".repeat(40);
const HOUR = 60 * 60_000;
const MARK = "MARKER";

async function world(pullOptions: Partial<FakePull> = {}) {
  const gh = new FakeGitHub();
  const paths = await tempPaths();
  const clock = new FakeClock();
  const start = clock.now();
  await mkdir(dirname(paths.configFile), { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ selfImprovement: { repo: "o/K" } }));
  // Never approved, so no merge question comes in between.
  const pull = gh.addPull(PR, { headRefName: `fix/${MARK}`, title: MARK, body: MARK, reviews: [], reviewDecision: "REVIEW_REQUIRED", ...pullOptions });
  const registry = trackRegistry(paths);
  gh.repoLabels.set("o/K", new Set(["new", "ready", "working", "review", "held", "done", "track"].map((n) => `klyro:${n}`)));
  gh.addIssue("o/K#1", { labels: ["klyro:track"], subIssues: ["o/K#2"] });
  gh.addIssue("o/K#2", { labels: ["klyro:review"] });
  await registry.add(parseTicketRef("o/K#1"), new Date(start));

  const at = (name: string) => join(paths.stateDir, name);
  const file = at("triage-trouble.json");
  const record = (...refs: string[]) => writeFile(at("triage-changes.json"), JSON.stringify({ version: 1, changes: refs.map((change) => ({ change, at: "2026-12-10T11:00:00.000Z", by: "triage" })) }));
  await record(PR);

  /** Runs before a request is answered: `op` is the GraphQL operation, or `GET /path`. A Response replaces GitHub's. */
  const hook: { before?: ((op: string) => Promise<Response | void> | Response | void) | undefined } = {};
  const ops: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const op = path === "/graphql" ? (/(?:query|mutation)\s+(\w+)/.exec(JSON.parse(String(init?.body)).query)?.[1] ?? "") : `${init?.method ?? "GET"} ${path}`;
    ops.push(op);
    return ((await hook.before?.(op)) as Response | undefined) ?? gh.fetch(input, init);
  }) as typeof globalThis.fetch;
  const runner = fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined));
  const deps = { env: { GITHUB_TOKEN: "t" }, paths, clock, run: runner.run, github: { fetch, throttle: false } } as ContextDeps;
  const state = new ClerkStateStore(at("clerk.json"));
  const store = new DecisionStore({ dir: at("decisions"), clock });

  /** One clerk run this many hours after the start. */
  const run = async (hours: number, dryRun = false) => {
    clock.time = start + hours * HOUR;
    ops.length = 0;
    const { notes, actions } = await (await createClerk(deps, { dryRun })).run();
    return { notes: notes.join("\n"), actions: actions.join("\n"), ops: [...ops] };
  };
  const items = async () => Object.fromEntries(Object.entries((await state.read()).escalated).filter(([key]) => key.startsWith("triage-stuck:")));
  return {
    gh, pull, paths, clock, start, at, file, record, hook, state, store, registry, run, items,
    hours: (n: number) => start + n * HOUR,
    item: async () => (await items())[KEY],
    entries: async () => (JSON.parse(await readFile(file, "utf8")) as { changes: Array<Record<string, unknown>> }).changes,
  };
}
type World = Awaited<ReturnType<typeof world>>;

const refuse = () => Response.json({ message: "no" }, { status: 403 });
const fails = (w: World) => Object.assign(w.pull, { checks: "FAILURE" });
const passes = (w: World) => Object.assign(w.pull, { checks: "SUCCESS" });
const asks = (w: World) => Object.assign(w.pull, { reviewDecision: "CHANGES_REQUESTED", reviews: [{ state: "CHANGES_REQUESTED", oid: w.pull.headRefOid }] });
const lifts = (w: World) => Object.assign(w.pull, { reviewDecision: "REVIEW_REQUIRED", reviews: [] });
const conflicts = (w: World) => Object.assign(w.pull, { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" });
const solves = (w: World) => Object.assign(w.pull, { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" });
const unknown = (w: World) => Object.assign(w.pull, { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" });

const textOf = (causes: string, sha = A) => `${PR} of the triage has stood still on ${sha.slice(0, 7)} for over a day: ${causes}. Fix it, close it, or tell the triage what to do.`;

/** A world with one cause, and the item it gave at 24 hours. */
async function stuck(cause: (w: World) => unknown = fails): Promise<World> {
  const w = await world();
  cause(w);
  await w.run(0);
  await w.run(24);
  expect(await w.item()).toMatchObject({ since: w.hours(0), at: w.hours(24) });
  return w;
}

const CAUSES: Array<[string, (w: World) => unknown, (w: World) => unknown, string]> = [
  ["checks", fails, passes, "its checks failed"],
  ["changes", asks, lifts, "changes are asked for"],
  ["conflict", conflicts, solves, "it conflicts with its base branch"],
];

describe("when the item comes", () => {
  it.each(CAUSES)("%s: after 24 hours, once, with the same times over later runs", async (_, begin, _end, words) => {
    const w = await world();
    begin(w);
    await w.run(0);
    await w.run(23.999);
    expect(await w.items()).toEqual({});
    expect((await w.run(24)).actions).toContain(`raise in the inbox that ${PR} of the triage stands still`);
    const item = { track: PR, session: "clerk", state: "triage-stuck", since: w.hours(0), at: w.hours(24), text: textOf(words) };
    expect(await w.items()).toEqual({ [KEY]: item });
    for (const hours of [25, 60]) {
      expect((await w.run(hours)).actions).not.toContain("raise in the inbox");
      expect(await w.items()).toEqual({ [KEY]: item });
    }
    // The owner's, not a manager's.
    expect(escalationsOf(await w.state.read()).map((e) => e.forManager)).toEqual([false]);
  });

  it("two causes: 24 hours after the first, and it names both", async () => {
    const w = await world();
    fails(w);
    await w.run(0);
    asks(w);
    await w.run(23);
    expect(await w.items()).toEqual({});
    await w.run(24);
    expect(await w.item()).toMatchObject({ since: w.hours(0), text: textOf("its checks failed; changes are asked for") });
    // The older one ends, and the other has not stood long enough.
    passes(w);
    await w.run(25);
    expect(await w.items()).toEqual({});
    await w.run(47);
    expect(await w.item()).toMatchObject({ since: w.hours(23), at: w.hours(47), text: textOf("changes are asked for") });
  });

  it.each<[string, (w: World) => unknown, (w: World) => unknown]>([
    ["pending checks", fails, (w) => (w.pull.checks = "PENDING")],
    ["an unknown merge state", conflicts, unknown],
  ])("%s end nothing and begin nothing", async (_, begin, between) => {
    const w = await world();
    begin(w);
    await w.run(0);
    between(w);
    await w.run(12);
    begin(w);
    await w.run(24);
    expect(await w.item()).toMatchObject({ since: w.hours(0), at: w.hours(24) });
    between(w);
    await w.run(25);
    expect(await w.item()).toMatchObject({ since: w.hours(0), at: w.hours(24) });

    const other = await world();
    between(other);
    await other.run(0);
    await other.run(30);
    expect(await other.items()).toEqual({});
    await expect(readFile(other.file)).rejects.toThrow("ENOENT");
  });

  it("no checks at all end a failure", async () => {
    const w = await stuck();
    w.pull.checks = null;
    await w.run(25);
    expect(await w.items()).toEqual({});
  });

  it("a second time on the same head is a new item", async () => {
    const w = await stuck();
    passes(w);
    await w.run(25);
    expect(await w.items()).toEqual({});
    fails(w);
    await w.run(26);
    await w.run(49);
    expect(await w.items()).toEqual({});
    await w.run(50);
    expect(await w.item()).toMatchObject({ since: w.hours(26), at: w.hours(50) });
  });
});

describe("when the item goes", () => {
  const hold = async (w: World) => {
    await w.store.post(sampleTriageDecision({ id: "merge-triage-7-x", pr: PR, track: PR, evidence: [{ fact: `The head commit is ${A}, and the base branch is main`, source: "x" }] }));
    await w.store.answer("merge-triage-7-x", { chosen: "hold", by: "cli" });
    await w.store.acted("merge-triage-7-x", "hold");
  };
  it.each<[string, (w: World) => unknown, ((w: World) => unknown)?]>([
    ...CAUSES.map(([name, begin, end]): [string, (w: World) => unknown, (w: World) => unknown] => [`${name} end`, end, begin]),
    ["a new head", (w) => (w.pull.headRefOid = B)],
    ["a draft", (w) => (w.pull.isDraft = true)],
    ["a hold on this head", hold],
    ["a merge", (w) => (w.pull.state = "MERGED")],
    ["a close", (w) => (w.pull.state = "CLOSED")],
    ["leaving the record", (w) => w.record()],
    ["a closing line for a track's ticket", (w) => (w.pull.closes = ["o/K#2"])],
    ["another base branch", (w) => (w.pull.baseRefName = "next")],
  ])("%s", async (_, change, cause) => {
    const w = await stuck(cause);
    await change(w);
    await w.run(25);
    expect(await w.items()).toEqual({});
    expect((await w.entries()).every((e) => e.raisedAt === undefined)).toBe(true);
  });

  it("a new head starts the 24 hours afresh", async () => {
    const w = await stuck();
    w.pull.headRefOid = B;
    await w.run(25);
    await w.run(48);
    expect(await w.items()).toEqual({});
    await w.run(49);
    expect(await w.item()).toMatchObject({ since: w.hours(25), text: textOf("its checks failed", B) });
  });

  it("a merged one leaves this record before the triage's", async () => {
    const w = await stuck();
    w.pull.state = "MERGED";
    // The triage's record cannot be changed: its lock is held by a process that runs.
    await writeFile(w.at("triage-changes.lock"), String(process.pid));
    expect((await w.run(25)).notes).toContain("could not be followed");
    expect(await w.entries()).toEqual([]);
    expect(await readFile(w.at("triage-changes.json"), "utf8")).toContain(PR);
  });

  it("a new head whose full read fails ends the old head's", async () => {
    const w = await stuck();
    w.pull.headRefOid = B;
    w.hook.before = (op) => (op === "KlyroPullDetails" ? refuse() : undefined);
    await w.run(25);
    expect(await w.items()).toEqual({});
  });
});

describe("what leaves the item and its times", () => {
  const READ = "GET /repos/o/K/pulls/7";
  it.each<[string, (w: World) => unknown]>([
    ["GitHub that cannot be reached", (w) => (w.hook.before = refuse)],
    ["a first read that fails", (w) => (w.hook.before = (op) => (op === READ ? refuse() : undefined))],
    ["a full read that fails", (w) => (w.hook.before = (op) => (op === "KlyroPullDetails" ? refuse() : undefined))],
    ["a pull request that is not found", (w) => (w.hook.before = (op) => (op === READ ? Response.json({ message: "Not Found" }, { status: 404 }) : undefined))],
    ["the triage's record that cannot be read", (w) => writeFile(w.at("triage-changes.json"), "{")],
    ["a change between the two reads on the same head", (w) => (w.hook.before = (op) => void (op === "KlyroPullDetails" && (w.pull.isDraft = true)))],
    ["no list of the issues it closes", (w) => (w.pull.closedIssues = null)],
  ])("%s", async (_, change) => {
    const w = await stuck();
    const [items, entries] = [await w.items(), await w.entries()];
    await change(w);
    // What a full read would see now ends the cause.
    passes(w);
    await w.run(25);
    expect(await w.items()).toEqual(items);
    expect(await w.entries()).toEqual(entries);
  });

  it("a cause that gets due while GitHub cannot be reached raises nothing until the next read", async () => {
    const w = await world();
    fails(w);
    await w.run(0);
    w.hook.before = refuse;
    await w.run(30);
    expect(await w.items()).toEqual({});
    w.hook.before = undefined;
    await w.run(31);
    expect(await w.item()).toMatchObject({ since: w.hours(0), at: w.hours(31) });
  });

  it("a clerk.json saved in the middle of a run holds it", async () => {
    const w = await stuck();
    await w.registry.setSwitch(parseTicketRef("o/K#1"), "autoMerge", "true");
    w.gh.addPull("o/K#9", { closes: ["o/K#2"] });
    await w.run(25);
    let seen: string | undefined;
    w.hook.before = async (op) => {
      if (op.endsWith("/pulls/9/merge")) seen = await readFile(w.at("clerk.json"), "utf8");
    };
    await w.run(26);
    // The gate record shows that this very run saved it.
    expect(Object.keys(JSON.parse(seen ?? "{}").gateRecords ?? {})).toEqual(["o/k#9"]);
    expect(JSON.parse(seen ?? "{}").escalated[KEY]).toEqual(await w.item());
  });
});

describe("beside an item for the owner's own merge", () => {
  const MERGE = `owner-merge:o/k#9:${B}`;
  const merge = { track: "o/K#1", ticket: "o/K#2", session: "clerk", state: "owner-merge", since: 1, at: 1, text: "Klyro's own words" };
  /** A world with both items; `o/K#2` has no pull request, so a run that reads the track drops the owner's merge. */
  const both = async () => {
    const w = await stuck();
    const state = await w.state.read();
    state.escalated[MERGE] = merge;
    await w.state.write(state, w.clock.now());
    return { w, item: await w.item(), escalated: async () => (await w.state.read()).escalated };
  };

  it("a run that cannot reach GitHub keeps both", async () => {
    const { w, item, escalated } = await both();
    w.hook.before = refuse;
    await w.run(25);
    expect(await escalated()).toEqual({ [KEY]: item, [MERGE]: merge });
  });

  it("the end of the owner's merge leaves this item", async () => {
    const { w, item, escalated } = await both();
    await w.run(25);
    expect(await escalated()).toEqual({ [KEY]: item });
  });

  it("the end of this item leaves the owner's merge", async () => {
    const { w, escalated } = await both();
    passes(w);
    w.hook.before = (op) => (op === "KlyroTrack" ? refuse() : undefined);
    await w.run(25);
    expect(await escalated()).toEqual({ [MERGE]: merge });
  });
});

describe("a record that cannot be read or written", () => {
  const broken = (what: string, fix: string) => `Klyro cannot tell which pull requests of the triage stand still: triage-trouble.json in its state folder cannot be ${what}. ${fix}`;
  const unread = broken("read", "Remove that file, and Klyro starts it afresh.");

  it.each<[string, (w: World) => unknown]>([
    ["does not parse", (w) => writeFile(w.file, "{")],
    ["fails the schema", async (w) => writeFile(w.file, (await readFile(w.file, "utf8")).replaceAll(A, "main"))],
    ["may not be read", (w) => chmod(w.file, 0o200)],
  ])("one that %s gives one item in place of the others, and stays as it is", async (_, change) => {
    const w = await stuck();
    await change(w);
    const bytes = async () => {
      await chmod(w.file, 0o600);
      return readFile(w.file, "utf8");
    };
    await w.run(25);
    const item = { [RECORD]: { track: "triage", session: "clerk", state: "triage-stuck", since: w.hours(25), at: w.hours(25), text: unread } };
    expect(await w.items()).toEqual(item);
    w.hook.before = refuse;
    await w.run(26);
    expect(await w.items()).toEqual(item);
    const left = await bytes();
    await change(w);
    expect(await bytes()).toBe(left);

    w.hook.before = undefined;
    await rm(w.file);
    await w.run(27);
    expect(await w.items()).toEqual({});
    await w.run(51);
    expect(await w.item()).toMatchObject({ since: w.hours(27) });
  });

  it("one that cannot be written gives its item beside those that are due, and the run ends as always", async () => {
    const w = await world();
    fails(w);
    await w.run(0);
    const before = await readFile(w.file, "utf8");
    await writeFile(w.at("triage-trouble.lock"), String(process.pid));
    await w.run(24);
    const items = await w.items();
    expect(Object.keys(items).sort()).toEqual([KEY, RECORD]);
    expect(items[KEY]).toMatchObject({ since: w.hours(0), at: w.hours(24) });
    expect(items[RECORD]?.text).toBe(broken("written", "Check the disk and the file's permissions."));
    await w.run(25);
    expect((await w.items())[RECORD]).toEqual(items[RECORD]);
    expect(await readFile(w.file, "utf8")).toBe(before);
    await rm(w.at("triage-trouble.lock"));
    await w.run(26);
    expect(Object.keys(await w.items())).toEqual([KEY]);
  });

  it("the item about a failed write goes when there is nothing to write", async () => {
    const w = await world();
    fails(w);
    await writeFile(w.at("triage-trouble.lock"), String(process.pid));
    await w.run(0);
    expect(Object.keys(await w.items())).toEqual([RECORD]);
    passes(w);
    await w.run(1);
    expect(await w.items()).toEqual({});
  });
});

it("keeps a field it does not know when it changes the entry", async () => {
  const w = await world();
  fails(w);
  await w.run(0);
  const [entry] = await w.entries();
  const told = { told: [{ session: "x" }], "2": null };
  await writeFile(w.file, JSON.stringify({ version: 1, changes: [{ ...entry, ...told }] }));
  asks(w);
  await w.run(1);
  expect(await w.entries()).toEqual([expect.objectContaining({ ...told, causes: { checks: expect.any(String), changes: expect.any(String) } })]);
  w.pull.headRefOid = B;
  await w.run(2);
  expect(await w.entries()).toEqual([expect.objectContaining({ ...told, head: B })]);
});

it("a run that changes nothing leaves the file as it is", async () => {
  const w = await stuck();
  const text = JSON.stringify(JSON.parse(await readFile(w.file, "utf8")));
  await writeFile(w.file, text);
  await w.run(25);
  expect(await readFile(w.file, "utf8")).toBe(text);
});

it("a dry run writes no file and says what it would raise", async () => {
  const w = await world();
  fails(w);
  await w.run(0, true);
  await expect(readFile(w.file)).rejects.toThrow("ENOENT");
  await w.run(0);
  const files = () => Promise.all([w.file, w.at("clerk.json")].map((f) => readFile(f, "utf8")));
  const before = await files();
  const names = await readdir(w.paths.stateDir);
  expect((await w.run(24, true)).actions).toContain(`would raise in the inbox that ${PR} of the triage stands still`);
  expect(await files()).toEqual(before);
  expect(await readdir(w.paths.stateDir)).toEqual(names);
});

it("no text of the pull request reaches the item or the record", async () => {
  const w = await world({
    reviews: [{ state: "CHANGES_REQUESTED", oid: A, by: MARK, id: MARK, at: "2026-12-10T11:30:00Z" }],
    reviewDecision: "CHANGES_REQUESTED",
    checks: "FAILURE",
    rollupContexts: [{ __typename: "StatusContext", context: MARK, state: "FAILURE", description: MARK }],
  });
  conflicts(w);
  await w.run(0);
  await w.run(24);
  expect(await w.item()).toMatchObject({ text: textOf("its checks failed; changes are asked for; it conflicts with its base branch") });
  expect(JSON.stringify(await w.items())).not.toContain(MARK);
  expect(await readFile(w.file, "utf8")).not.toContain(MARK);
});

it("asks GitHub nothing more, posts no decision and writes no event", async () => {
  const calm = await world();
  const w = await world();
  fails(w);
  for (const hours of [0, 24]) expect((await w.run(hours)).ops.sort()).toEqual((await calm.run(hours)).ops.sort());
  expect(await w.item()).toBeDefined();
  expect(await w.store.list()).toEqual([]);
  const events = await readdir(w.at("events")).catch(() => []);
  const lines = await Promise.all(events.filter((n) => n.endsWith(".jsonl")).map((n) => readFile(join(w.at("events"), n), "utf8")));
  expect(lines.join("")).not.toContain(PR);
});
