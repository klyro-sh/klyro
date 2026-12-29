/**
 * The clerk and the triage's pull requests (klyro-sh/klyro#841), through the
 * clerk the CLI builds, over a fake GitHub, real files and a real passkey
 * check. The tests hold when it asks, that only a signed answer about this very
 * head and base branch merges, and that an answer once taken back stays so.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { triageMergeRulesReader } from "../src/config.js";
import { type ContextDeps, createClerk, trackRegistry } from "../src/context.js";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { MAX_PULL_FILES, TRIAGE_ALWAYS_ASK } from "../src/pipeline/sensitive-paths.js";
import { SETTLE_MS } from "../src/pipeline/merge-rules.js";
import { ClerkStateStore, emptyState } from "../src/pipeline/state.js";
import { followTriageChanges, type TriageChangesDeps } from "../src/pipeline/triage-changes.js";
import { appendBudget } from "../src/github/budget.js";
import { createGitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { parseTicketRef } from "../src/refs.js";
import { TriageTrouble } from "../src/triage-trouble.js";
import { sampleTriageDecision } from "./decision-fixtures.js";
import { isDependencyFact, packageJsonPatch } from "./dependency-fixtures.js";
import { FakeGitHub, type FakePull } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const PR = "o/k#7";
const A = "a".repeat(40);
const B = "b".repeat(40);

interface Options {
  readonly pull?: Partial<FakePull>;
  readonly config?: Record<string, unknown>;
  /** Register o/k#1 with the ticket o/k#2 in this status; `closed` for a closed one. */
  readonly ticket?: string;
  readonly recorded?: boolean;
  /** Another repo than o/k for the pull request, number 7 too. */
  readonly repo?: string;
}

async function world(options: Options = {}) {
  const gh = new FakeGitHub();
  const paths = await tempPaths();
  const clock = new FakeClock();
  await mkdir(dirname(paths.configFile), { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ selfImprovement: { repo: "o/k" }, ...options.config }));
  const pr = options.repo === undefined ? PR : `${options.repo}#7`;
  const pull = gh.addPull(pr, { headRefName: "fix/cause", ...options.pull });
  const registry = trackRegistry(paths);
  if (options.ticket !== undefined) {
    gh.repoLabels.set("o/k", new Set(["new", "ready", "working", "review", "held", "done", "track"].map((n) => `klyro:${n}`)));
    gh.addIssue("o/k#1", { labels: ["klyro:track"], subIssues: ["o/k#2"] });
    gh.addIssue("o/k#2", { labels: [`klyro:${options.ticket}`] });
    await registry.add(parseTicketRef("o/k#1"), new Date(clock.now()));
  }
  const file = join(paths.stateDir, "triage-changes.json");
  const record = (...refs: string[]) =>
    writeFile(file, JSON.stringify({ version: 1, changes: refs.map((change) => ({ change, at: "2026-12-10T11:00:00.000Z", by: "triage" })) }));
  if (options.recorded !== false) await record(pr);

  /** Runs before a request is answered: `op` is the GraphQL operation, or `GET /path`. A Response replaces GitHub's. */
  const hook: { before?: ((op: string) => Promise<Response | void> | Response | void) | undefined; after?: ((op: string) => Promise<void>) | undefined } = {};
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const op = path === "/graphql" ? (/(?:query|mutation)\s+(\w+)/.exec(JSON.parse(String(init?.body)).query)?.[1] ?? "") : `${init?.method ?? "GET"} ${path}`;
    const instead = await hook.before?.(op);
    if (instead !== undefined) return instead as Response;
    const answer = await gh.fetch(input, init);
    await hook.after?.(op);
    return answer;
  }) as typeof globalThis.fetch;
  const deps: ContextDeps = { env: { GITHUB_TOKEN: "t" }, paths, clock, run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run, github: { fetch, throttle: false } } as ContextDeps;

  const store = new DecisionStore({ dir: join(paths.stateDir, "decisions"), clock });
  const passkeys = new PasskeyStore(join(paths.stateDir, "passkey.json"));
  const events = new EventBus({ dir: join(paths.stateDir, "events"), clock });
  const inbox = new Inbox({ store, passkeys, registry, triageMergeRules: triageMergeRulesReader(paths.configFile), events, blindPick: async () => ({ state: "failed", error: "off" }), url: "http://localhost/inbox", now: () => clock.now() });
  const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
  const key = new SoftAuthenticator();
  await signer.register(key.register(await signer.registrationOptions()) as never);

  /** Each question, oldest first, as `<status>[ <answer>][ acted][ by clerk]`. */
  const questions = async () =>
    (await store.list()).map((d) => [d.status, d.answer?.chosen, d.acted && "acted", d.withdrawn?.by && "by clerk"].filter((x) => x !== undefined).join(" "));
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
    const { notes, actions } = await (await createClerk(deps, { dryRun })).run();
    return { notes: notes.join("\n"), actions: actions.join("\n") };
  };
  /** Runs until a ready pull request has settled. */
  const settle = async () => {
    await run();
    clock.advance(SETTLE_MS);
    return run();
  };
  const push = (sha: string) => Object.assign(pull, { headRefOid: sha, reviews: [{ state: "APPROVED", oid: sha }] });
  return {
    gh, pull, paths, clock, file, record, hook, fetch, store, inbox, registry, questions, last, answer, run, settle, push,
    recorded: async () => (JSON.parse(await readFile(file, "utf8")) as { changes: Array<{ change: string }> }).changes.map((c) => c.change),
    writes: () => gh.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql").map((r) => `${r.method} ${r.path}`),
  };
}

type World = Awaited<ReturnType<typeof world>>;

/** A world whose question is posted, and answered when `chosen` is given. */
async function asked(chosen?: string, options: Options = {}): Promise<World> {
  const w = await world(options);
  await w.settle();
  expect(await w.questions()).toEqual(["open"]);
  if (chosen !== undefined) await w.answer(chosen);
  return w;
}

const changesAsked = (w: World) => Object.assign(w.pull, { reviewDecision: "CHANGES_REQUESTED", reviews: [{ state: "CHANGES_REQUESTED", oid: w.pull.headRefOid }] });
const approve = (w: World) => Object.assign(w.pull, { reviewDecision: "APPROVED", reviews: [{ state: "APPROVED", oid: w.pull.headRefOid }] });
const conflict = (w: World) => Object.assign(w.pull, { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" });
const clean = (w: World) => Object.assign(w.pull, { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" });

describe("a recorded pull request that is ready", () => {
  it.each<[string, Options]>([["with no track", {}], ["with a track", { ticket: "new" }]])("is asked about once, merged on the signed answer and then taken off the record, %s", async (_, options) => {
    const w = await world(options);
    expect((await w.run()).notes).toContain(`${PR}: ready; merges after it settles`);
    expect(await w.questions()).toEqual([]);
    await w.settle();
    await w.run();
    expect(await w.questions()).toEqual(["open"]);
    expect(w.gh.merges).toEqual([]);
    const { posted } = await w.last();
    expect(posted).toMatchObject({ triage: true, pr: PR, track: PR, askFirst: "merge", question: `Merge ${PR} from the triage into main?` });
    expect(posted.id).toMatch(/^merge-triage-7-[0-9a-f]{10}-a{12}$/);
    expect(posted.evidence[0]?.fact).toBe(`The head commit is ${A}, and the base branch is main`);
    expect(JSON.stringify(posted)).not.toContain("fix/cause");

    await w.answer("merge");
    await w.run();
    expect(w.gh.merges).toEqual([expect.objectContaining({ pull: PR, merge_method: "squash", sha: A })]);
    expect(await w.questions()).toEqual(["answered merge acted"]);
    expect(await w.recorded()).toEqual([PR]);
    await w.run();
    expect(await w.recorded()).toEqual([]);
    expect(w.gh.merges).toHaveLength(1);
    const events = await readdir(join(w.paths.stateDir, "events")).catch(() => []);
    const lines = await Promise.all(events.filter((n) => n.endsWith(".jsonl")).map((n) => readFile(join(w.paths.stateDir, "events", n), "utf8")));
    expect(lines.join("")).not.toContain(PR);
  });

  it("needs no klyro/proof, and may close issues of no track", async () => {
    const w = await world({ pull: { gate: "none", closes: ["o/k#50", "o/k#51"] } });
    for (const context of ["klyro/security", "klyro/review"]) w.gh.statuses.push({ repo: "o/k", sha: A, context, state: "success", creator: "owner" });
    await w.settle();
    expect(await w.questions()).toEqual(["open"]);
  });

  it("is never read without a record, whatever its label", async () => {
    const w = await world({ recorded: false, pull: { labels: ["klyro:triage"] } });
    await w.settle();
    expect(await w.questions()).toEqual([]);
    expect(w.gh.requests.filter((r) => r.path.includes("/pulls"))).toEqual([]);
  });

  it("still merges under the budget guard", async () => {
    const w = await asked("merge", { ticket: "new" });
    w.clock.advance(60_000);
    appendBudget(w.paths.stateDir, { src: "client", cmd: "klyro", resource: "graphql", used: 4900, remaining: 100, limit: 5000, reset: Math.floor(w.clock.now() / 1000) + 1800 }, w.clock.now());
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
  });
});

describe("no question, no merge, and a note that says why", () => {
  const without = (missing: string, set: Record<string, string> = {}) => (w: World) => {
    w.pull.gate = "none";
    for (const context of ["klyro/security", "klyro/review"]) if (context !== missing) w.gh.statuses.push({ repo: "o/k", sha: A, context, state: "success", creator: set[context] ?? "owner" });
  };
  it.each<[string, (w: World) => unknown, string]>([
    ["not approved", (w) => Object.assign(w.pull, { reviews: [], reviewDecision: "REVIEW_REQUIRED" }), "not approved"],
    ["checks pending", (w) => (w.pull.checks = "PENDING"), "checks pending"],
    ["checks failed", (w) => (w.pull.checks = "FAILURE"), "checks failure"],
    ["a conflict", conflict, "conflicts"],
    ["a change request", changesAsked, "changes requested"],
    ["a change request in a repo that requires no review", (w) => Object.assign(w.pull, { reviewDecision: null, reviews: [{ state: "CHANGES_REQUESTED", oid: A, id: "PRR_1", at: "2026-12-10T11:30:00Z" }] }), "changes requested"],
    ["no klyro/security", without("klyro/security"), "klyro/security not reported"],
    ["no klyro/review", without("klyro/review"), "klyro/review not reported"],
    ["a status another login set", without("", { "klyro/review": "mallory" }), "klyro/review was set by mallory"],
    ["a draft", (w) => (w.pull.isDraft = true), "a draft"],
    ["another author", (w) => (w.pull.author = "mallory"), "opened by mallory"],
    ["a fork", (w) => (w.pull.headRepo = "mallory/k"), "comes from a fork"],
    ["a head repo that is gone", (w) => (w.pull.headRepo = null), "repository that is gone"],
    ["another base branch", (w) => (w.pull.baseRefName = "next"), "goes into next"],
    ["a worker's branch", (w) => (w.pull.headRefName = "klyro/12"), "branch klyro/12"],
    ["no list of closed issues", (w) => (w.pull.closedIssues = null), "did not name every issue"],
    ["a list shorter than its count", (w) => (w.pull.closedIssues = { totalCount: 1, nodes: [null] }), "did not name every issue"],
    ["files that cannot be read", (w) => (w.hook.before = (op) => (op.endsWith("/files") ? Response.json({ message: "no" }, { status: 403 }) : undefined)), "could not read its files"],
  ])("%s", async (_, change, why) => {
    const w = await world();
    change(w);
    expect((await w.settle()).notes).toContain(why);
    expect(await w.questions()).toEqual([]);
    expect(w.gh.merges).toEqual([]);
    expect(await w.recorded()).toEqual([PR]);
  });

  it("one that has not settled", async () => {
    const w = await world();
    expect((await w.run()).notes).toContain(`${PR}: ready; merges after it settles`);
    expect(await w.questions()).toEqual([]);
    expect(w.gh.merges).toEqual([]);
  });

  it("another repo than selfImprovement.repo", async () => {
    const w = await world({ config: { selfImprovement: { repo: "o/other" } } });
    expect((await w.settle()).notes).toContain("is not in o/other (selfImprovement.repo)");
    expect(await w.questions()).toEqual([]);
  });
});

describe("one that closes a track's ticket", () => {
  it.each(["review", "new", "held"])("is left to the track, with the ticket %s", async (ticket) => {
    const w = await world({ ticket, pull: { closes: ["o/k#2"] } });
    expect((await w.settle()).notes).toContain(`${PR} closes o/k#2, which belongs to the track o/k#1`);
    expect(await w.questions()).toEqual([]);
  });

  it("is left to the track when the ticket's pull requests cannot be read", async () => {
    const w = await world({ ticket: "review", pull: { closes: ["o/k#2"] } });
    w.hook.before = (op) => (op === "KlyroLinkedChanges" ? Response.json({ message: "no" }, { status: 403 }) : undefined);
    expect((await w.settle()).notes).toContain(`${PR} closes o/k#2, which belongs to the track o/k#1`);
    expect(await w.questions()).toEqual([]);
  });

  it("is left to the track when it closes the track's own issue", async () => {
    const w = await world({ ticket: "new", pull: { closes: ["o/k#1"] } });
    expect((await w.settle()).notes).toContain(`${PR} closes o/k#1, which belongs to the track o/k#1`);
    expect(await w.questions()).toEqual([]);
  });

  it("but not a leftover ticket of a removed track", async () => {
    const w = await world({ pull: { closes: ["o/k#2"] } });
    await writeFile(join(w.paths.stateDir, "clerk.json"), JSON.stringify({ ...emptyState(), tickets: { "o/k#2": { track: "o/k#1", status: "review", closed: false, ciPending: false } } }));
    await w.settle();
    expect(await w.questions()).toEqual(["open"]);
  });

  it.each([["no ticket known", false], ["a last read that lacks it", true]])("waits while the track cannot be read, with %s", async (_, known) => {
    const w = await asked("merge", { ticket: "new", pull: { closes: ["o/k#50"] } });
    const file = join(w.paths.stateDir, "clerk.json");
    const state = JSON.parse(await readFile(file, "utf8"));
    if (known) expect(Object.keys(state.tickets)).toEqual(["o/k#2"]);
    else await writeFile(file, JSON.stringify({ ...state, tickets: {} }));
    w.gh.issues.delete("o/k#1");
    expect((await w.run()).notes).toContain("the track o/k#1 was not read this run");
    expect(await w.questions()).toEqual(["answered merge"]);
    expect(w.gh.merges).toEqual([]);
  });

  it("but one that closes no issue is asked about while the track cannot be read", async () => {
    const w = await world({ ticket: "new" });
    w.gh.issues.delete("o/k#1");
    await w.settle();
    expect(await w.questions()).toEqual(["open"]);
  });

  it.each<[string, FakePull["closedIssues"]]>([["missing", null], ["shorter than its count", { totalCount: 1, nodes: [null] }]])("a list of closed issues that is %s merges and withdraws nothing", async (_, closedIssues) => {
    const w = await asked("merge");
    Object.assign(w.pull, { closedIssues });
    expect((await w.run()).notes).toContain("did not name every issue");
    expect(await w.questions()).toEqual(["answered merge"]);
    expect(w.gh.merges).toEqual([]);
  });
});

/** Each takes the pull request out of what the clerk merges and gives the way back to the same head. */
const AWAY: Array<[string, (w: World) => unknown, (w: World) => unknown]> = [
  ["retargeted and back", (w) => (w.pull.baseRefName = "next"), (w) => (w.pull.baseRefName = "main")],
  ["a track ticket's closing line added and taken out", (w) => (w.pull.closes = ["o/k#2"]), (w) => (w.pull.closes = [])],
  ["closed, reopened and recorded again", (w) => (w.pull.state = "CLOSED"), async (w) => { w.pull.state = "OPEN"; await w.record(PR); }],
  ["off the record and recorded again", (w) => w.record(), (w) => w.record(PR)],
  ["a draft on another head and back", (w) => Object.assign(w.push(B), { isDraft: true }), (w) => Object.assign(w.push(A), { isDraft: false })],
  ["a push and back", (w) => w.push(B), (w) => w.push(A)],
  ["a conflict", conflict, clean],
  ["a change request", changesAsked, approve],
];

describe("an answer about a head that went away and came back", () => {
  it.each(AWAY)("a signed merge is dead after: %s", async (_, away, back) => {
    const w = await asked("merge", { ticket: "new" });
    await away(w);
    await w.run();
    expect((await w.questions())[0]).toBe("withdrawn merge by clerk");
    await back(w);
    await w.settle();
    await w.run();
    expect(w.gh.merges).toEqual([]);
    expect((await w.questions()).filter((q) => q === "open")).toHaveLength(1);
    expect((await w.last()).posted.evidence[0]?.fact).toContain(A);
  });

  const DRAFT: (typeof AWAY)[number] = ["a draft on the same head and back", (w) => (w.pull.isDraft = true), (w) => (w.pull.isDraft = false)];
  const STAYS: (typeof AWAY)[number] = ["nothing else", () => {}, () => {}];
  it.each([...AWAY, DRAFT, STAYS])("a hold stands after: %s", async (_, away, back) => {
    const w = await asked("hold", { ticket: "new" });
    await away(w);
    await w.run();
    expect((await w.questions())[0]).toBe("answered hold acted");
    await back(w);
    expect((await w.settle()).notes).toContain("you answered hold");
    expect((await w.questions()).filter((q) => q === "open")).toEqual([]);
    w.push("c".repeat(40));
    await w.settle();
    expect((await w.questions()).filter((q) => q === "open")).toHaveLength(1);
    expect(w.gh.merges).toEqual([]);
  });

  it("a signed merge outlasts a draft on the same head", async () => {
    const w = await asked("merge");
    w.pull.isDraft = true;
    await w.run();
    expect(await w.questions()).toEqual(["answered merge"]);
    expect(w.gh.merges).toEqual([]);
    w.pull.isDraft = false;
    await w.settle();
    expect(w.gh.merges).toHaveLength(1);
  });

  it.each([["open", undefined], ["answered merge", "merge"], ["answered hold", "hold"]])("one the owner withdrew, %s, is not asked again on that head", async (_, chosen) => {
    const w = await asked(chosen);
    await w.store.withdraw((await w.last()).posted.id, "mine");
    const { notes } = await w.run();
    expect(notes).toContain("you withdrew its question");
    expect(notes).not.toContain("could not be followed");
    expect(await w.questions()).toHaveLength(1);
    expect(w.gh.merges).toEqual([]);
  });

  it.each<[string, (w: World) => unknown, (w: World) => unknown]>([["a conflict", conflict, clean], ["a change request", changesAsked, approve]])("one the owner withdrew is not asked again after %s", async (_, away, back) => {
    const w = await asked();
    await w.store.withdraw((await w.last()).posted.id, "mine");
    away(w);
    await w.run();
    back(w);
    await w.settle();
    expect(await w.questions()).toEqual(["withdrawn"]);
  });
});

describe("what takes a question back, and what does not", () => {
  it.each<[string, (w: World) => unknown]>([["a new head", (w) => w.push(B)], ["a close", (w) => (w.pull.state = "CLOSED")], ["a merge by hand", (w) => (w.pull.state = "MERGED")], ["a conflict", conflict], ["a change request", changesAsked], ["leaving the record", (w) => w.record()]])("%s withdraws an open one", async (_, change) => {
    const w = await asked();
    change(w);
    await w.run();
    expect((await w.questions())[0]).toBe("withdrawn by clerk");
  });

  it("a merge by hand of the head a signed merge is about marks it acted on", async () => {
    const w = await asked("merge");
    w.pull.state = "MERGED";
    await w.run();
    expect(await w.questions()).toEqual(["answered merge acted"]);
    expect(await w.recorded()).toEqual([]);
    expect(w.gh.merges).toEqual([]);
  });

  it("a failed read withdraws and removes nothing, and stops no other", async () => {
    const w = await asked("merge");
    w.gh.addPull("o/k#8", { headRefName: "fix/other" });
    await w.record(PR, "o/k#8");
    w.hook.before = (op) => (op === "GET /repos/o/k/pulls/7" ? Response.json({ message: "no" }, { status: 403 }) : undefined);
    expect((await w.settle()).notes).toContain(`${PR}: could not be followed`);
    expect(await w.questions()).toEqual(["answered merge", "open"]);
    expect(await w.recorded()).toEqual([PR, "o/k#8"]);
  });

  it.each<[string, (w: World) => unknown, (w: World) => unknown]>([
    ["approval", (w) => Object.assign(w.pull, { reviews: [], reviewDecision: "REVIEW_REQUIRED" }), approve],
    ["green checks", (w) => (w.pull.checks = "PENDING"), (w) => (w.pull.checks = "SUCCESS")],
  ])("a lost %s keeps the signed answer, which merges once it is ready again", async (_, lose, regain) => {
    const w = await asked("merge");
    lose(w);
    await w.run();
    expect(await w.questions()).toEqual(["answered merge"]);
    expect(w.gh.merges).toEqual([]);
    regain(w);
    await w.settle();
    expect(w.gh.merges).toHaveLength(1);
  });

  it("a record that does not parse withdraws nothing, and the tracks are followed", async () => {
    const w = await asked("merge", { ticket: "review" });
    await writeFile(w.file, "{");
    w.gh.addPull("o/k#9", { closes: ["o/k#2"] });
    const { notes } = await w.run();
    expect(notes.split("\n").filter((n) => n.includes("triage-changes.json"))).toHaveLength(1);
    expect(notes).toContain("o/k#9: ready");
    expect(await w.questions()).toEqual(["answered merge"]);
    expect(w.gh.merges).toEqual([]);
  });
});

it("one question that names no pull request keeps no other from being withdrawn", async () => {
  const w = await world({ recorded: false });
  await w.record();
  await w.store.post(sampleTriageDecision({ id: "merge-triage-1-x", pr: PR, track: PR }));
  // `post` refuses such a ref; a file changed on disk can still hold one.
  const file = join(w.paths.stateDir, "decisions", "merge-triage-1-x.json");
  await writeFile(file, (await readFile(file, "utf8")).replaceAll(`"${PR}"`, '"linear:acme:o/k:APP-1"'));
  w.clock.advance(1000);
  await w.store.post(sampleTriageDecision({ id: "merge-triage-8-x", pr: "o/k#8", track: "o/k#8" }));
  expect((await w.run()).notes).toContain("merge-triage-1-x: could not be handled");
  expect(await w.questions()).toEqual(["open", "withdrawn by clerk"]);
});

describe("only this signed answer merges", () => {
  it.each([["the track's and the gate's requireSignature off", { requireSignature: false }], ["autoMerge on", { autoMerge: true }]])("an unsigned merge never counts, with %s", async (_, gates) => {
    const w = await asked(undefined, { ticket: "new", config: { selfImprovement: { repo: "o/k" }, gates } });
    await w.registry.setSwitch(parseTicketRef("o/k#1"), "requireSignature", "false");
    await w.store.answer((await w.last()).posted.id, { chosen: "merge", by: "cli" });
    expect((await w.run()).notes).toContain("is not signed; answer it again");
    expect(await w.questions()).toEqual(["answered merge"]);
    expect(w.gh.merges).toEqual([]);
  });

  it("not one for an earlier head, and the new head is asked about", async () => {
    const w = await asked("merge");
    w.push(B);
    await w.settle();
    expect(await w.questions()).toEqual(["withdrawn merge by clerk", "open"]);
    expect((await w.last()).posted.evidence[0]?.fact).toContain(B);
    expect(w.gh.merges).toEqual([]);
  });

  it("not one for another base branch, when the default branch changed too", async () => {
    const w = await asked("merge");
    Object.assign(w.pull, { baseRefName: "next", defaultBranch: "next" });
    await w.settle();
    expect(await w.questions()).toEqual(["withdrawn merge by clerk", "open"]);
    expect((await w.last()).posted.evidence[0]?.fact).toContain("the base branch is next");
    expect(w.gh.merges).toEqual([]);
  });

  it("not one for another head with the same first twelve characters", async () => {
    const w = await asked("merge");
    w.push(`${"a".repeat(12)}${"c".repeat(28)}`);
    await w.settle();
    expect(await w.questions()).toEqual(["withdrawn merge by clerk", "open"]);
    expect(w.gh.merges).toEqual([]);
  });

  it("not a decision without the mark, which stays as it is", async () => {
    const w = await world();
    const { triage: _mark, ...plain }: Record<string, unknown> = sampleTriageDecision({ id: `merge-7-x-${A.slice(0, 12)}`, pr: PR, track: PR });
    await w.store.post(plain);
    await w.answer("merge");
    await w.settle();
    expect(await w.questions()).toEqual(["answered merge", "open"]);
    expect(w.gh.merges).toEqual([]);
  });

  it.each<[string, (w: World) => unknown, string, number, string]>([
    ["the withdrawal", conflict, "KlyroPullDetails", 1, "answered hold"],
    ["the merge", () => {}, "GET /repos/o/k/pulls/7", 2, "answered hold acted"],
  ])("not one the owner changes to hold before %s", async (_, change, at, nth, left) => {
    const w = await asked("merge");
    change(w);
    let seen = 0;
    w.hook.before = async (op) => {
      if (op === at && ++seen === nth) await w.answer("hold");
    };
    await w.run();
    expect(await w.questions()).toEqual([left]);
    expect(w.gh.merges).toEqual([]);
  });

  it.each<[string, (w: World) => unknown, (w: World) => unknown, string]>([
    ["a track ticket's closing line", (w) => (w.pull.closes = ["o/k#2"]), (w) => (w.pull.closes = []), "withdraw"],
    ["a close", (w) => (w.pull.state = "CLOSED"), async (w) => { w.pull.state = "OPEN"; await w.record(PR); }, "off the triage's record"],
    ["a draft that closes a track's ticket", (w) => Object.assign(w.pull, { isDraft: true, closes: ["o/k#2"] }), (w) => Object.assign(w.pull, { isDraft: false, closes: [] }), "withdraw"],
    ["another base branch", (w) => (w.pull.baseRefName = "next"), (w) => (w.pull.baseRefName = "main"), "withdraw"],
    ["another head", (w) => w.push(B), (w) => w.push(A), "withdraw"],
    ["a draft on another head", (w) => Object.assign(w.push(B), { isDraft: true }), (w) => Object.assign(w.push(A), { isDraft: false }), "withdraw"],
  ])("not when the read right before the merge shows %s, nor once that is undone", async (_, away, back, why) => {
    const w = await asked("merge", { ticket: "new" });
    let seen = 0;
    w.hook.before = (op) => {
      if (op === "GET /repos/o/k/pulls/7" && ++seen === 2) away(w);
    };
    expect((await w.run()).actions).toContain(why);
    expect(await w.questions()).toEqual(["withdrawn merge by clerk"]);
    await back(w);
    await w.settle();
    expect(await w.questions()).toEqual(["withdrawn merge by clerk", "open"]);
    expect(w.gh.merges).toEqual([]);
  });

  it("not when GitHub does not name every issue it closes right before the merge, and the answer stands", async () => {
    const w = await asked("merge");
    let seen = 0;
    w.hook.before = (op) => {
      if (op === "KlyroClosedIssues" && ++seen === 2) w.pull.closedIssues = null;
    };
    expect((await w.run()).notes).toContain("did not name every issue it closes; not asked about or merged this run");
    expect(await w.questions()).toEqual(["answered merge"]);
    expect(w.gh.merges).toEqual([]);
  });

  it.each([["the two reads", "KlyroPullDetails", 1, "changed while it was read"], ["them and the merge", "GET /repos/o/k/pulls/7", 2, "goes into next"]])("not when it is retargeted between %s", async (_, at, nth, why) => {
    const w = await asked("merge");
    let seen = 0;
    w.hook.before = (op) => {
      if (op === at && ++seen === nth) w.pull.baseRefName = "next";
    };
    expect((await w.run()).notes).toContain(why);
    expect(w.gh.merges).toEqual([]);
  });
});

describe("a merge that does not end well", () => {
  const refuse = (w: World) => (w.hook.before = (op) => (op.endsWith("/merge") ? Response.json({ message: "not now" }, { status: 403 }) : undefined));

  it("is tried again on the next run when GitHub refuses", async () => {
    const w = await asked("merge");
    refuse(w);
    expect((await w.run()).notes).toContain("not now");
    expect(await w.questions()).toEqual(["answered merge"]);
    w.hook.before = undefined;
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
  });

  it("is not tried on the old answer after a change request and a new approval", async () => {
    const w = await asked("merge");
    refuse(w);
    await w.run();
    w.hook.before = undefined;
    changesAsked(w);
    await w.run();
    approve(w);
    await w.settle();
    expect(await w.questions()).toEqual(["withdrawn merge by clerk", "open"]);
    expect(w.gh.merges).toEqual([]);
  });

  it("is not tried, and not asked again, once the owner withdrew the answer", async () => {
    const w = await asked("merge");
    refuse(w);
    await w.run();
    w.hook.before = undefined;
    await w.store.withdraw((await w.last()).posted.id, "mine");
    await w.settle();
    expect(await w.questions()).toEqual(["withdrawn merge"]);
    expect(w.gh.merges).toEqual([]);
  });

  it("ends with a note when the answer cannot be marked, and leaves the record on the next run", async () => {
    const w = await asked("merge");
    const { id } = (await w.last()).posted;
    const file = join(w.paths.stateDir, "decisions", `${id}.json`);
    const text = await readFile(file, "utf8");
    w.hook.after = async (op) => {
      if (op.endsWith("/merge")) await rm(file);
    };
    const { notes } = await w.run();
    expect(notes).toContain(`merged, but ${id} could not be marked acted on`);
    expect(notes).not.toContain("did not confirm the merge");
    await writeFile(file, text);
    await w.run();
    expect(await w.questions()).toEqual(["answered merge acted"]);
    expect(await w.recorded()).toEqual([]);
  });
});

describe("what the question names", () => {
  const sensitive = (n: number) => Array.from({ length: n }, (_, i) => ({ filename: `.github/f${i}.yml`, status: "modified", patch: "" }));

  it("the sensitive files and the dependencies, with holdNewDependencies off", async () => {
    const files = [{ filename: "build.ts", status: "modified", patch: "" }, { filename: "package.json", status: "modified", patch: packageJsonPatch(1) }];
    const w = await asked(undefined, { pull: { files }, config: { selfImprovement: { repo: "o/k" }, gates: { holdNewDependencies: false } } });
    const facts = (await w.last()).posted.evidence.map((e) => e.fact);
    expect(facts).toContain("Sensitive file: build.ts");
    expect(facts.some((f) => isDependencyFact(f) && f.includes("dep-01"))).toBe(true);
  });

  it("at most twelve facts, and how many more there are", async () => {
    const w = await asked(undefined, { pull: { files: sensitive(500) } });
    const { evidence } = (await w.last()).posted;
    expect(evidence).toHaveLength(12);
    expect(evidence.at(-1)?.fact).toMatch(/\d+ more/);
  });

  it("that a list at GitHub's limit may be cut off", async () => {
    const files = Array.from({ length: MAX_PULL_FILES }, (_, i) => ({ filename: `src/f${i}.ts`, status: "modified" }));
    const w = await asked(undefined, { pull: { files } });
    expect((await w.last()).posted.evidence.some((e) => e.fact.includes("may be cut off"))).toBe(true);
  });
});

it.each<[string, string | undefined, (w: World) => unknown, string]>([
  ["ask", undefined, () => {}, "would ask in the inbox"],
  ["merge", "merge", () => {}, "would squash-merge"],
  ["withdraw", "merge", conflict, "would withdraw"],
  ["take one off the record", "merge", (w) => (w.pull.state = "MERGED"), "off the triage's record"],
])("a dry run that would %s writes nothing", async (_, chosen, change, line) => {
  const w = await world();
  await w.run();
  w.clock.advance(SETTLE_MS);
  if (chosen !== undefined) {
    await w.run();
    await w.answer(chosen);
  }
  change(w);
  const dir = join(w.paths.stateDir, "decisions");
  const files = async () => {
    const names = (await readdir(dir).catch(() => [])).filter((n) => n.endsWith(".json"));
    return Promise.all([w.file, join(w.paths.stateDir, "clerk.json"), ...names.map((n) => join(dir, n))].map((f) => readFile(f, "utf8")));
  };
  const before = await files();
  expect((await w.run(true)).actions).toContain(line);
  expect(await files()).toEqual(before);
  expect(w.writes()).toEqual([]);
});

/** The config with `selfImprovement.autoMerge` on. */
const ON = { selfImprovement: { repo: "o/k", autoMerge: true } };
const RECORD = "Klyro: merged without owner approval: `selfImprovement.autoMerge` is on.";
const changed = (...names: string[]) => names.map((filename) => ({ filename, status: "modified", patch: "" }));
const DEPENDENCY = [{ filename: "package.json", status: "modified", patch: packageJsonPatch(1) }];

/** A world with the setting on, where the comments on the pull request and the merges are kept in the order GitHub got them. */
async function open(options: Options = {}) {
  const w = await world({ config: ON, ...options });
  const pr = options.repo === undefined ? PR : `${options.repo}#7`;
  w.gh.addIssue(pr);
  const comments = () => w.gh.issue(pr).comments.map((c) => c.body);
  const configure = (config: Record<string, unknown>) => writeFile(w.paths.configFile, JSON.stringify(config));
  const label = (name: string) => (w.pull.labels = [name]);
  /** Runs `change` when the clerk reads the pull request the second time, right before the merge. */
  const beforeLastRead = (change: () => unknown) => {
    let seen = 0;
    w.hook.before = async (op) => {
      if (op === "GET /repos/o/k/pulls/7" && ++seen === 2) await change();
    };
  };
  return { ...w, comments, configure, label, beforeLastRead };
}

/** One that is ready and settles on the next run. */
async function due(options: Options = {}) {
  const w = await open(options);
  await w.run();
  w.clock.advance(SETTLE_MS);
  return w;
}

/** No merge, and no word on the pull request that there was one. */
const untouched = (w: Awaited<ReturnType<typeof open>>) => {
  expect(w.gh.merges).toEqual([]);
  expect(w.comments()).toEqual([]);
};

describe("with selfImprovement.autoMerge on", () => {
  afterEach(() => void vi.restoreAllMocks());

  it("merges at the head in one run, the comment first and no question, and then takes it off the record", async () => {
    const w = await due();
    await w.run();
    expect(w.gh.merges).toEqual([expect.objectContaining({ pull: PR, merge_method: "squash", sha: A })]);
    expect(w.comments()).toEqual([RECORD]);
    expect(w.writes()).toEqual(["POST /repos/o/k/issues/7/comments", "PUT /repos/o/k/pulls/7/merge"]);
    expect(await w.questions()).toEqual([]);
    const { sent } = JSON.parse(await readFile(join(w.paths.stateDir, "clerk.json"), "utf8"));
    expect(Object.keys(sent)).toContain(`triage-record:${PR}:${A}:automerge:0`);
    await w.run();
    expect(await w.recorded()).toEqual([]);
    expect(w.gh.merges).toHaveLength(1);
  });

  const ALWAYS = "src/pipeline/triage-changes.ts";
  const ALWAYS_REASON = "it changes files that always ask, which no `gates.sensitiveExcept` lifts";
  it.each<[string, Options, string, string | undefined]>([
    ["a sensitive file", { pull: { files: changed("build.ts") } }, "it changes sensitive files", "Sensitive file: build.ts"],
    ["a capped file list", { pull: { files: changed(...Array.from({ length: MAX_PULL_FILES }, (_, i) => `docs/f${i}.md`)) } }, "its file list may be cut off", undefined],
    ["the label in another case", { pull: { labels: ["Klyro:Ask-Before-Merge"] } }, "it has the label `klyro:ask-before-merge`", undefined],
    ["the code that decides these merges, with an exception for it", { config: { ...ON, gates: { sensitiveExcept: [ALWAYS, `o/k:${ALWAYS}`, `klyro-sh/klyro:${ALWAYS}`] } }, pull: { files: changed(ALWAYS) } }, ALWAYS_REASON, `Sensitive file: ${ALWAYS} (always asks)`],
    ["that code under its old name", { pull: { files: [{ filename: "docs/x.md", previous_filename: ALWAYS, status: "renamed" }] } }, ALWAYS_REASON, `Sensitive file: ${ALWAYS} (always asks)`],
    ["the quality gate's report", { pull: { files: changed("src/quality/report.ts") } }, ALWAYS_REASON, "Sensitive file: src/quality/report.ts (always asks)"],
    ["code that guards the machine", { pull: { files: changed("src/egress/proxy.ts") } }, ALWAYS_REASON, "Sensitive file: src/egress/proxy.ts (always asks)"],
    ["Klyro's own sensitive file in a fork", { pull: { files: changed("src/update.ts") } }, "it changes sensitive files", "Sensitive file: src/update.ts"],
    ["an exception for the fork alone", { config: { ...ON, gates: { sensitiveExcept: ["o/k:src/update.ts"] } }, pull: { files: changed("src/update.ts") } }, "it changes sensitive files", "Sensitive file: src/update.ts"],
    ["a dependency that is excepted, with holdNewDependencies on", { config: { ...ON, gates: { sensitiveExcept: ["package.json"] } }, pull: { files: DEPENDENCY } }, "it adds or changes dependencies", undefined],
  ])("asks once and names the reason for %s", async (_, options, reason, fact) => {
    const w = await due(options);
    await w.run();
    await w.run();
    expect(await w.questions()).toEqual(["open"]);
    const { posted } = await w.last();
    expect(posted.why).toBe(`The daily triage opened this pull request. \`selfImprovement.autoMerge\` is on, but Klyro asks about this one: ${reason}.`);
    if (fact !== undefined) expect(posted.evidence.map((e) => e.fact)).toContain(fact);
    untouched(w);
  });

  describe("in Klyro's own public repo", () => {
    const own = (files: FakePull["files"], repo = "klyro-sh/klyro", config: Record<string, unknown> = {}) =>
      due({ repo, config: { selfImprovement: { repo, autoMerge: true }, ...config }, pull: { files } });
    const REACHES =
      "in Klyro's own repository only `SPEC.md` and files in `changes/` merge without a question, since what merges there reaches the installs that update themselves from this branch and, for tests, the machines and sessions that run them";
    const MAY = "src/web/shared-role-help.ts";
    const WEB = "web/src/places.ts";
    const moved = (from: string, to: string) => [{ filename: to, previous_filename: from, status: "renamed", patch: "" }];

    it.each<[string, FakePull["files"], string?]>([
      ["a changelog entry alone", changed("changes/x.md")],
      ["a changelog entry and the spec", changed("changes/x.md", "SPEC.md")],
      ["the spec, with the repo's name in another case", changed("SPEC.md"), "Klyro-SH/Klyro"],
    ])("merges %s without asking", async (_, files, repo) => {
      const w = await own(files, repo);
      await w.run();
      expect(w.gh.merges).toHaveLength(1);
      expect(w.comments()).toEqual([RECORD]);
      expect(await w.questions()).toEqual([]);
    });

    it.each<[string, FakePull["files"], string, string?]>([
      ["a test file alone", changed("test/lock.test.ts"), REACHES],
      ["a test helper", changed("test/helpers.ts"), REACHES],
      ["a test of the web app", changed("web/src/App.test.tsx"), REACHES],
      ["a browser check, with the repo's name in another case", changed("web/e2e/check.ts"), REACHES, "Klyro-SH/Klyro"],
      ["the spec with a test", changed("SPEC.md", "test/lock.test.ts"), REACHES],
      ["a changelog entry with a source file", changed("changes/x.md", MAY), REACHES],
      ["a test file with src/lock.ts", changed("test/lock.test.ts", "src/lock.ts"), `${REACHES}; ${ALWAYS_REASON}`],
      ["src/lock.ts alone", changed("src/lock.ts"), `${REACHES}; ${ALWAYS_REASON}`],
      ["a source file on no list", changed(MAY), REACHES],
      ["a file of the web app on no list", changed(WEB), REACHES],
      ["a source file on no list, with the repo's name in another case", changed(MAY), REACHES, "Klyro-SH/Klyro"],
      ["that file moved into test/", moved(MAY, "test/role-help.ts"), REACHES],
      ["that file moved into changes/", moved(MAY, "changes/role-help.md"), REACHES],
      ["an image the web app bundles", changed("docs/assets/logo.png"), REACHES],
      ["a page that is published", changed("docs/a.md"), REACHES],
      ["the README, the licence and the API document", changed("README.md", "SECURITY.md", "LICENSE", "api/openapi.json"), REACHES],
      ["the spec in another case", changed("spec.md"), REACHES],
      ["a dot name in changes/", changed("changes/.x"), REACHES],
      ["the test that pins the lists", changed("test/always-ask.test.ts"), `${REACHES}; ${ALWAYS_REASON}`],
    ])("asks about %s, and says why", async (_, files, reason, repo) => {
      const w = await own(files, repo);
      await w.run();
      expect(await w.questions()).toEqual(["open"]);
      expect((await w.last()).posted.why).toBe(`The daily triage opened this pull request. \`selfImprovement.autoMerge\` is on, but Klyro asks about this one: ${reason}.`);
      untouched(w);
    });

    it.each([["a source file", MAY], ["a test", "test/lock.test.ts"], ["package.json", "package.json"]])("still asks about %s, excepted and with the hold on dependencies off", async (_, file) => {
      const w = await own(changed(file), undefined, { gates: { sensitiveExcept: ["**", "klyro-sh/klyro:**"], holdNewDependencies: false } });
      await w.run();
      expect((await w.last()).posted.why).toContain(`about this one: ${REACHES}.`);
      untouched(w);
    });

    it("leaves a fork to the rules every other repo has", async () => {
      const w = await own(changed(MAY, WEB, "docs/a.md", "test/lock.test.ts", "web/e2e/check.ts", "web/src/App.test.tsx"), "me/klyro");
      await w.run();
      expect(w.gh.merges).toHaveLength(1);
      const asks = await own(changed("src/lock.ts"), "me/klyro");
      await asks.run();
      expect((await asks.last()).posted.why).toContain(`about this one: ${ALWAYS_REASON}.`);
      untouched(asks);
    });
  });

  it("asks about each one while auto update follows the branch, says why, and merges on the signed answer", async () => {
    const w = await due({ config: { ...ON, updates: { auto: true, channel: "branch" } }, pull: { files: changed("docs/a.md") } });
    await w.run();
    await w.run();
    expect(await w.questions()).toEqual(["open"]);
    expect((await w.last()).posted.why).toBe("The daily triage opened this pull request. `selfImprovement.autoMerge` is on, but Klyro asks about this one: this machine installs what is merged by itself (`updates.auto` is on and `updates.channel` is `branch`).");
    untouched(w);
    await w.answer("merge");
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([]);
  });

  it.each([["build.ts", "it changes sensitive files"], ["src/config.ts", ALWAYS_REASON]])("names auto update and a change to %s in one question", async (file, reason) => {
    const w = await due({ config: { ...ON, updates: { auto: true, channel: "branch" } }, pull: { files: changed(file) } });
    await w.run();
    expect(await w.questions()).toEqual(["open"]);
    const { posted } = await w.last();
    expect(posted.why).toContain(`(\`updates.auto\` is on and \`updates.channel\` is \`branch\`); ${reason}.`);
    expect(posted.evidence.some((e) => e.fact.includes(file))).toBe(true);
    untouched(w);
  });

  it("asks nothing while auto update follows the branch and the files cannot be read", async () => {
    const w = await open({ config: { ...ON, updates: { auto: true, channel: "branch" } } });
    w.hook.before = (op) => (op.endsWith("/files") ? Response.json({ message: "no" }, { status: 403 }) : undefined);
    expect((await w.settle()).notes).toContain("could not read its files");
    expect(await w.questions()).toEqual([]);
    untouched(w);
  });

  it.each([{ auto: true, channel: "release" }, { auto: false, channel: "branch" }])("merges without a question with updates %o", async (updates) => {
    const w = await due({ config: { ...ON, updates } });
    await w.run();
    expect(await w.questions()).toEqual([]);
    expect(w.gh.merges).toHaveLength(1);
  });

  it.each(TRIAGE_ALWAYS_ASK)("asks once in klyro-sh/klyro about a change to %s, with no exception set, and names the file", async (entry) => {
    const file = entry.endsWith("/**") ? `${entry.slice(0, -2)}some/file.ts` : entry.endsWith("/*") ? `${entry.slice(0, -1)}file.ts` : entry;
    const w = await world({ recorded: false, config: { selfImprovement: { autoMerge: true } } });
    w.gh.addPull("klyro-sh/klyro#9", { headRefName: "fix/cause", files: changed(file) });
    await w.record("klyro-sh/klyro#9");
    await w.settle();
    await w.run();
    expect(await w.questions()).toEqual(["open"]);
    const { posted } = await w.last();
    expect(posted.why).toContain(`${ALWAYS_REASON}.`);
    expect(posted.evidence.map((e) => e.fact)).toContain(`Sensitive file: ${file} (always asks)`);
    expect(w.gh.merges).toEqual([]);
  });

  it("asks about a test of the web app in a folder that always asks", async () => {
    const w = await world({ recorded: false, config: { selfImprovement: { autoMerge: true } } });
    w.gh.addPull("klyro-sh/klyro#9", { headRefName: "fix/cause", files: changed("web/src/views/terminal/terminal.test.tsx") });
    await w.record("klyro-sh/klyro#9");
    await w.settle();
    await w.run();
    expect((await w.last()).posted.why).toContain(`; ${ALWAYS_REASON}.`);
    expect(w.gh.merges).toEqual([]);
  });

  it("asks in klyro-sh/klyro about the code that decides these merges, whatever the exceptions say", async () => {
    const w = await world({ recorded: false, config: { selfImprovement: { autoMerge: true }, gates: { sensitiveExcept: ["klyro-sh/klyro:src/**"] } } });
    w.gh.addPull("klyro-sh/klyro#9", { headRefName: "fix/cause", files: changed(ALWAYS) });
    await w.record("klyro-sh/klyro#9");
    await w.settle();
    expect(await w.questions()).toEqual(["open"]);
    expect((await w.last()).posted.evidence.map((e) => e.fact)).toContain(`Sensitive file: ${ALWAYS} (always asks)`);
    expect(w.gh.merges).toEqual([]);
  });

  it("tells the files that always ask from the sensitive ones an exception could lift", async () => {
    const w = await due({ pull: { files: changed("build.ts", ALWAYS) } });
    await w.run();
    const { why, evidence } = (await w.last()).posted;
    expect(why).toContain(`about this one: ${ALWAYS_REASON}; it changes sensitive files.`);
    expect(evidence.map((e) => e.fact).filter((f) => f.startsWith("Sensitive file"))).toEqual([`Sensitive file: ${ALWAYS} (always asks)`, "Sensitive file: build.ts"]);
    untouched(w);
  });

  it("names a file on both lists once, as one that always asks", async () => {
    const w = await world({ recorded: false, config: { selfImprovement: { autoMerge: true } } });
    w.gh.addPull("klyro-sh/klyro#9", { headRefName: "fix/cause", files: changed("src/plugin/hooks.ts") });
    await w.record("klyro-sh/klyro#9");
    await w.settle();
    const { why, evidence } = (await w.last()).posted;
    expect(why).toContain(`; ${ALWAYS_REASON}.`);
    expect(evidence.map((e) => e.fact).filter((f) => f.includes("src/plugin/hooks.ts"))).toEqual(["Sensitive file: src/plugin/hooks.ts (always asks)"]);
  });

  it("merges a dependency that is excepted with holdNewDependencies off, and says how many files were", async () => {
    const w = await due({ config: { ...ON, gates: { sensitiveExcept: ["package.json"], holdNewDependencies: false } }, pull: { files: DEPENDENCY } });
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([`${RECORD} It changes 1 sensitive file that \`gates.sensitiveExcept\` lets merge without asking.`]);
    expect(await w.questions()).toEqual([]);
  });

  it("names a dependency in a question that another reason asks, with holdNewDependencies off", async () => {
    const w = await due({ config: { ...ON, gates: { holdNewDependencies: false } }, pull: { files: DEPENDENCY } });
    await w.run();
    const { why, evidence } = (await w.last()).posted;
    expect(why).toContain("about this one: it changes sensitive files.");
    expect(evidence.some((e) => isDependencyFact(e.fact) && e.fact.includes("dep-01"))).toBe(true);
  });

  it("asks again after a hold that did not count, in a question a conflict took back", async () => {
    const w = await due({ pull: { labels: ["klyro:ask-before-merge"] } });
    await w.run();
    await w.store.answer((await w.last()).posted.id, { chosen: "hold", by: "cli" });
    conflict(w);
    await w.run();
    expect(await w.questions()).toEqual(["withdrawn hold by clerk"]);
    clean(w);
    w.pull.labels = [];
    await w.settle();
    await w.run();
    expect(await w.questions()).toEqual(["withdrawn hold by clerk", "open"]);
    expect((await w.last()).posted.why).toContain('was answered "hold", and that answer did not count');
    untouched(w);
  });

  it.each<[string, (w: World) => unknown, string]>([
    ["a missing approval", (w) => Object.assign(w.pull, { reviews: [], reviewDecision: "REVIEW_REQUIRED" }), "not approved"],
    ["failed checks", (w) => (w.pull.checks = "FAILURE"), "checks failure"],
    ["a missing gate result", (w) => (w.pull.gate = "none"), "klyro/security not reported"],
    ["a draft", (w) => (w.pull.isDraft = true), "a draft"],
    ["a fork", (w) => (w.pull.headRepo = "mallory/k"), "comes from a fork"],
    ["a worker's branch", (w) => (w.pull.headRefName = "klyro/12"), "branch klyro/12"],
    ["a track ticket's closing line", (w) => (w.pull.closes = ["o/k#2"]), "belongs to the track o/k#1"],
    ["files that cannot be read", (w) => (w.hook.before = (op) => (op.endsWith("/files") ? Response.json({ message: "no" }, { status: 403 }) : undefined)), "could not read its files"],
  ])("neither merges nor asks with %s", async (_, change, why) => {
    const w = await open({ ticket: "new" });
    change(w);
    expect((await w.settle()).notes).toContain(why);
    expect(await w.questions()).toEqual([]);
    untouched(w);
  });

  /** A question about this head, asked while the setting was off. */
  async function askedFirst() {
    const w = await due({ config: { selfImprovement: { repo: "o/k" } } });
    await w.run();
    expect(await w.questions()).toEqual(["open"]);
    return w;
  }

  it.each<[string, (w: World) => Promise<unknown>, string]>([
    ["a signed hold", (w) => w.answer("hold"), "answered hold acted"],
    ["a question the owner took back", async (w) => w.store.withdraw((await w.last()).posted.id, "mine"), "withdrawn"],
    ["an open question", async () => {}, "open"],
    ["an unsigned merge", async (w) => w.store.answer((await w.last()).posted.id, { chosen: "merge", by: "cli" }), "answered merge"],
    ["an unsigned hold", async (w) => w.store.answer((await w.last()).posted.id, { chosen: "hold", by: "cli" }), "answered hold"],
  ])("%s keeps this head from merging and asks nothing new, and a new head merges", async (_, act, left) => {
    const w = await askedFirst();
    await act(w);
    await w.configure(ON);
    await w.run();
    await w.run();
    expect(await w.questions()).toEqual([left]);
    untouched(w);
    w.push(B);
    await w.settle();
    expect(w.gh.merges).toEqual([expect.objectContaining({ sha: B })]);
    expect(w.comments()).toEqual([RECORD]);
    expect(await w.questions()).toHaveLength(1);
  });

  it.each([["on", true, false], ["off", false, false], ["on, and the label after the answer", true, true]])("a labelled one merges on a signed merge with no comment, with the setting %s", async (_, autoMerge, later) => {
    const w = await due({ config: { selfImprovement: { repo: "o/k", autoMerge: later ? false : autoMerge } }, pull: { labels: later ? [] : ["klyro:ask-before-merge"] } });
    await w.run();
    expect(await w.questions()).toEqual(["open"]);
    await w.answer("merge");
    if (later) {
      await w.configure(ON);
      w.label("klyro:ask-before-merge");
    }
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([]);
    expect(await w.questions()).toEqual(["answered merge acted"]);
  });

  it.each([
    ["updates.channel", { auto: true, channel: "release" }],
    ["updates.auto", { auto: false, channel: "branch" }],
  ])("the last read stops the merge before the comment when only %s changed so that auto update follows the branch", async (_, updates) => {
    const w = await due({ config: { ...ON, updates } });
    w.beforeLastRead(() => w.configure({ ...ON, updates: { auto: true, channel: "branch" } }));
    expect((await w.run()).notes).toContain("this machine installs what is merged by itself by now");
    untouched(w);
  });

  type Open = Awaited<ReturnType<typeof open>>;
  it.each<[string, (w: Open) => unknown]>([
    ["the setting off", (w) => w.configure({ selfImprovement: { repo: "o/k" } })],
    ["auto update on the branch", (w) => w.configure({ ...ON, updates: { auto: true, channel: "branch" } })],
    ["a config that cannot be read", (w) => writeFile(w.paths.configFile, "{")],
    ["the label", (w) => w.label("KLYRO:ask-before-merge")],
    ["a new head", (w) => w.push(B)],
    ["another base branch", (w) => (w.pull.baseRefName = "next")],
    ["another base branch that is the default one", (w) => Object.assign(w.pull, { baseRefName: "next", defaultBranch: "next" })],
    ["a draft", (w) => (w.pull.isDraft = true)],
    ["a track ticket's closing line", (w) => (w.pull.closes = ["o/k#2"])],
    ["an open question", (w) => w.store.post(sampleTriageDecision({ id: "merge-triage-7-x", pr: PR, track: PR, evidence: [{ fact: `The head commit is ${A}, and the base branch is main`, source: "x" }] }))],
    ["a hold", async (w) => {
      await w.store.post(sampleTriageDecision({ id: "merge-triage-7-x", pr: PR, track: PR, evidence: [{ fact: `The head commit is ${A}, and the base branch is main`, source: "x" }] }));
      await w.answer("hold");
    }],
  ])("the last read stops the merge before the comment when it shows %s", async (_, change) => {
    const w = await due({ ticket: "new" });
    w.beforeLastRead(() => change(w));
    await w.run();
    untouched(w);
  });

  it.each<[string, (w: Open) => unknown]>([
    ["an approval that is gone", (w) => Object.assign(w.pull, { reviews: [], reviewDecision: "REVIEW_REQUIRED" })],
    ["a check that failed", (w) => (w.pull.checks = "FAILURE")],
    ["a conflict", (w) => Object.assign(w.pull, { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" })],
    ["a gate result that is gone", (w) => (w.pull.gate = "none")],
  ])("%s, once its files were read, stops the merge before the comment", async (_, change) => {
    const w = await due();
    let files = 0;
    w.hook.before = async (op) => {
      if (op.endsWith("/files") && ++files === 1) await change(w);
    };
    expect((await w.run()).notes).toContain("its approval, checks, merge state or gate results changed right before the merge");
    expect(files).toBe(1);
    untouched(w);
  });

  it("a comment that fails stops the merge in that run, and the next one merges", async () => {
    const w = await due();
    w.hook.before = (op) => (op.endsWith("/comments") ? Response.json({ message: "no" }, { status: 403 }) : undefined);
    expect((await w.run()).notes).toContain("the record of this merge could not be posted");
    untouched(w);
    w.hook.before = undefined;
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([RECORD]);
  });

  // The clerk the CLI builds always has a way to comment, so this one gets its host by hand.
  it.each([[false, 0], [true, 1]])("a code host that can comment (%s) gives %i merges", async (comments, merges) => {
    const w = await open();
    const host = new GitHubCodeHost(createGitHubClient({ outgoing: undefined, token: "t", fetch: w.fetch, throttle: false, onWarn: () => {} }));
    const pulls: TriageChangesDeps["pulls"] = {
      linked: (ticket) => host.changesClosing(ticket),
      body: async () => "",
      merge: (pull, sha) => host.merge(pull, sha),
      closeIssue: async () => {},
      files: (pull) => host.changeFiles(pull),
      origin: (pull, read) => host.changeOrigin(pull, read),
      inFull: (pull) => host.changeInFull(pull),
      viewer: () => host.owner(),
      ...(comments ? { comment: (pull, body) => host.commentOnChange(pull, body) } : {}),
    };
    const deps: TriageChangesDeps = { pulls, registry: w.registry, inbox: w.inbox, stateDir: w.paths.stateDir, clock: w.clock, triageRepo: "o/k", triageMergeRules: async () => ({ autoMerge: true, updatesFromBranch: false, requireSignature: true, qualityGate: true, configRead: true }) };
    const state = emptyState();
    const notes: string[] = [];
    for (const wait of [0, SETTLE_MS]) {
      w.clock.advance(wait);
      await followTriageChanges(deps, { state, trouble: await TriageTrouble.open(deps), viewer: await host.owner(), fresh: new Set(), act: () => {}, note: (line) => notes.push(line), save: async () => {} });
    }
    expect(w.gh.merges).toHaveLength(merges);
    expect(w.comments()).toHaveLength(merges);
    expect(notes.join("\n").includes("this code host cannot post comments")).toBe(!comments);
  });

  it("a clerk.json that cannot be saved stops the merge in that run", async () => {
    const w = await due();
    vi.spyOn(ClerkStateStore.prototype, "write").mockRejectedValueOnce(new Error("disk full"));
    expect((await w.run()).notes).toContain("the record of this merge could not be saved (disk full)");
    expect(w.gh.merges).toEqual([]);
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    // The end of that run saved the mark.
    expect(w.comments()).toEqual([RECORD]);
  });

  it.each([["without a second comment", {}, 0], ["with one more that names the excepted file", { gates: { sensitiveExcept: ["build.ts"], holdNewDependencies: false } }, 1]])("a merge GitHub refuses is tried again %s", async (_, gates, excepted) => {
    const w = await due({ config: { ...ON, sensitivePaths: [] }, pull: { files: changed("docs/a.md") } });
    w.hook.before = (op) => (op.endsWith("/merge") ? Response.json({ message: "not now" }, { status: 403 }) : undefined);
    expect((await w.run()).notes).toContain("not now");
    expect(w.comments()).toEqual([RECORD]);
    w.hook.before = undefined;
    if (excepted > 0) {
      // The names are kept per head, so the file counts from the next run on.
      const file = join(w.paths.stateDir, "clerk.json");
      const state = JSON.parse(await readFile(file, "utf8"));
      state.pullFiles[PR].names = ["build.ts"];
      await writeFile(file, JSON.stringify(state));
      await w.configure({ ...ON, ...gates });
    }
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toHaveLength(1 + excepted);
    if (excepted > 0) expect(w.comments().at(-1)).toContain("It changes 1 sensitive file that");
  });

  it("a dry run posts, saves and merges nothing, and says what it would do", async () => {
    const w = await due();
    const file = join(w.paths.stateDir, "clerk.json");
    const before = await readFile(file, "utf8");
    const { actions } = await w.run(true);
    expect(actions).toContain(`would post the record of a merge without asking on ${PR}`);
    expect(actions).toContain(`would squash-merge ${PR}`);
    expect(await readFile(file, "utf8")).toBe(before);
    expect(w.writes()).toEqual([]);
    untouched(w);
  });
});

describe("with selfImprovement.requireSignature off", () => {
  afterEach(() => void vi.restoreAllMocks());
  const OFF = { selfImprovement: { repo: "o/k", requireSignature: false } };
  const STRICT = { selfImprovement: { repo: "o/k" } };
  const UNSIGNED = "Klyro: merged on an owner answer without a passkey signature: `selfImprovement.requireSignature` is off.";
  const MARK = `triage-record:${PR}:${A}:requiresignature:0`;
  const sent = async (w: World) => Object.keys(JSON.parse(await readFile(join(w.paths.stateDir, "clerk.json"), "utf8")).sent);

  /** One whose question is posted, and answered from the terminal when `chosen` is given. */
  async function answered(chosen?: string, options: Options = {}) {
    const w = await due({ config: OFF, ...options });
    await w.run();
    expect(await w.questions()).toEqual(["open"]);
    const unsigned = async (answer: string) => {
      w.clock.advance(1000);
      await w.inbox.answer((await w.last()).posted.id, { chosen: answer, by: "cli" });
    };
    if (chosen !== undefined) await unsigned(chosen);
    return { ...w, unsigned };
  }

  it("merges on an unsigned merge, the comment first and once", async () => {
    const w = await answered("merge");
    const { actions } = await w.run();
    expect(actions).toContain(`post the record of a merge on an unsigned answer on ${PR}`);
    expect(w.writes()).toEqual(["POST /repos/o/k/issues/7/comments", "PUT /repos/o/k/pulls/7/merge"]);
    expect(w.comments()).toEqual([UNSIGNED]);
    expect(await sent(w)).toContain(MARK);
    expect(await w.questions()).toEqual(["answered merge acted"]);
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([UNSIGNED]);
  });

  it("holds on an unsigned hold", async () => {
    const w = await answered("hold");
    await w.run();
    expect(await w.questions()).toEqual(["answered hold acted"]);
    expect((await w.run()).notes).toContain("you answered hold");
    untouched(w);
  });

  it.each([["off", OFF], ["on", STRICT]])("merges on a signed merge with no comment, with the setting %s", async (_, config) => {
    const w = await answered(undefined, { config });
    await w.answer("merge");
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([]);
  });

  it.each([["off", OFF], ["on", STRICT]])("does nothing on an answer whose signature does not verify, and says so, with the setting %s", async (_, config) => {
    const w = await answered(undefined, { config });
    await w.answer("hold");
    const { id } = (await w.last()).posted;
    const file = join(w.paths.stateDir, "decisions", `${id}.json`);
    const decision = JSON.parse(await readFile(file, "utf8"));
    decision.answer.chosen = "merge";
    await writeFile(file, JSON.stringify(decision));
    const { notes } = await w.run();
    expect(notes).toContain(`the signature of the answer to ${id} does not verify`);
    expect(notes).not.toContain("is not signed");
    expect(await w.questions()).toEqual(["answered merge"]);
    untouched(w);
  });

  it("does nothing on an unsigned answer once it is on again, and merges once it is off", async () => {
    const w = await answered("merge");
    await w.configure(STRICT);
    expect((await w.run()).notes).toContain("is not signed");
    untouched(w);
    await w.configure(OFF);
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([UNSIGNED]);
  });

  it.each<[string, (w: Awaited<ReturnType<typeof open>>) => Promise<unknown>]>([
    ["turned on", (w) => w.configure(STRICT)],
    ["in a config that cannot be read", (w) => writeFile(w.paths.configFile, "{")],
  ])("%s between the reads, it stops a merge on an unsigned answer before the comment, and not one on a signed answer", async (_, change) => {
    for (const signed of [false, true]) {
      const w = await answered();
      await (signed ? w.answer("merge") : w.unsigned("merge"));
      let reads = 0;
      w.hook.before = async (op) => {
        if (op === "GET /repos/o/k/pulls/7" && ++reads === 2) await change(w);
      };
      const { notes } = await w.run();
      expect(reads).toBeGreaterThanOrEqual(2);
      if (!signed) expect(notes).toContain("changed right before the merge");
      expect(w.gh.merges).toHaveLength(signed ? 1 : 0);
      expect(w.comments()).toEqual([]);
    }
  });

  it("a track's requireSignature and the gate's let no unsigned answer merge while it is on", async () => {
    const w = await answered(undefined, { ticket: "new", config: { ...STRICT, gates: { requireSignature: false } } });
    await w.registry.setSwitch(parseTicketRef("o/k#1"), "requireSignature", "false");
    await w.store.answer((await w.last()).posted.id, { chosen: "merge", by: "cli" });
    expect((await w.run()).notes).toContain("is not signed");
    untouched(w);
  });

  it("a comment that fails stops the merge in that run, and the next one merges", async () => {
    const w = await answered("merge");
    w.hook.before = (op) => (op.endsWith("/comments") ? Response.json({ message: "no" }, { status: 403 }) : undefined);
    expect((await w.run()).notes).toContain("the record of this merge could not be posted");
    untouched(w);
    w.hook.before = undefined;
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([UNSIGNED]);
  });

  it("a clerk.json that cannot be saved stops the merge in that run", async () => {
    const w = await answered("merge");
    vi.spyOn(ClerkStateStore.prototype, "write").mockRejectedValueOnce(new Error("disk full"));
    expect((await w.run()).notes).toContain("the record of this merge could not be saved (disk full)");
    expect(w.gh.merges).toEqual([]);
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([UNSIGNED]);
  });

  it("a merge GitHub refuses is tried again without a second comment", async () => {
    const w = await answered("merge");
    w.hook.before = (op) => (op.endsWith("/merge") ? Response.json({ message: "not now" }, { status: 403 }) : undefined);
    expect((await w.run()).notes).toContain("not now");
    w.hook.before = undefined;
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([UNSIGNED]);
  });
});

describe("with selfImprovement.qualityGate off", () => {
  const PASSED = "Klyro's security gate and code review passed on this head (klyro/security, klyro/review)";
  const NOT_PASSED = "Klyro's security gate and code review have not both passed on this head, and `selfImprovement.qualityGate` is off";
  const SECURITY = "klyro/security";
  const REVIEW = "klyro/review";
  const self = (rest: Record<string, unknown> = {}) => ({ selfImprovement: { repo: "o/k", qualityGate: false, ...rest } });
  const OFF = self();
  const GATED = self({ qualityGate: true });
  const AUTO = self({ autoMerge: true });
  const without = (...names: string[]) => `ithout a passed ${names.map((n) => `\`${n}\``).join(" and ")}: \`selfImprovement.qualityGate\` is off.`;
  type Open = Awaited<ReturnType<typeof open>>;

  /** Sets which gate results have passed on the head; the others are not there. */
  const pass = (w: World, ...contexts: string[]) => {
    w.pull.gate = "none";
    w.gh.statuses.splice(0, w.gh.statuses.length, ...contexts.map((context) => ({ repo: "o/k", sha: w.pull.headRefOid, context, state: "success" as const, creator: "owner" })));
  };
  /** One that settles on the next run, with these results passed. */
  async function ready(passed: readonly string[], config: Record<string, unknown> = OFF, options: Options = {}): Promise<Open> {
    const w = await open({ config, ...options });
    pass(w, ...passed);
    await w.run();
    w.clock.advance(SETTLE_MS);
    return w;
  }
  /** One whose question is posted, and answered with a signed "merge" unless `chosen` is null. */
  async function question(passed: readonly string[], config: Record<string, unknown> = OFF, chosen: "merge" | null = "merge") {
    const w = await ready(passed, config);
    await w.run();
    expect(await w.questions()).toEqual(["open"]);
    if (chosen !== null) await w.answer(chosen);
    return w;
  }
  const facts = async (w: World) => (await w.last()).posted.evidence.map((e) => e.fact);
  /** Runs `change` right before the clerk's nth full read of the pull request in a run. */
  const beforeFullRead = (w: World, nth: number, change: () => unknown) => {
    let seen = 0;
    w.hook.before = async (op) => {
      if (op === "KlyroPullDetails" && ++seen === nth) await change();
    };
  };
  const refuse = (w: World) => (w.hook.before = (op) => (op.endsWith("/merge") ? Response.json({ message: "not now" }, { status: 403 }) : undefined));
  const marks = async (w: World) => Object.keys(JSON.parse(await readFile(join(w.paths.stateDir, "clerk.json"), "utf8")).sent).filter((k) => k.startsWith("triage-record:")).map((k) => k.slice(`triage-record:${PR}:${A}:`.length));

  it("asks without gate results, says so, and names no gate in its recommendation", async () => {
    const w = await question([], OFF, null);
    expect(await facts(w)).toContain(NOT_PASSED);
    expect(await facts(w)).not.toContain(PASSED);
    expect((await w.last()).posted.recommendedBecause).toBe("It is green, approved on its head, and has settled.");
  });

  it("asks today's question with both passed", async () => {
    const [off, on] = [await question([SECURITY, REVIEW], OFF, null), await question([SECURITY, REVIEW], GATED, null)];
    const today = (await on.last()).posted;
    expect((await off.last()).posted).toEqual(today);
    expect(today.recommendedBecause).toContain("past the security gate and the code review");
    expect(await facts(off)).toContain(PASSED);
  });

  it.each([["failure", "FAILURE"], ["pending", "PENDING"]])("waits while klyro/security is %s, through GitHub's checks", async (state, checks) => {
    const w = await open({ config: OFF });
    pass(w, REVIEW);
    w.gh.statuses.push({ repo: "o/k", sha: A, context: SECURITY, state, creator: "owner" } as never);
    // GitHub's own rollup counts the status, whoever set it.
    w.pull.checks = checks as FakePull["checks"];
    expect((await w.settle()).notes).toContain(`checks ${state}`);
    expect(await w.questions()).toEqual([]);
    untouched(w);
  });

  it("waits for a missing result while the config cannot be read, and withdraws nothing", async () => {
    for (const passed of [[], [SECURITY, REVIEW]]) {
      const w = await question(passed);
      pass(w);
      // The clerk itself needs a config to start, so the file breaks once it runs.
      let broken = false;
      w.hook.before = async () => {
        if (!broken) await writeFile(w.paths.configFile, "{");
        broken = true;
      };
      expect((await w.run()).notes).toContain("klyro/security not reported");
      expect(broken).toBe(true);
      expect(await w.questions()).toEqual(["answered merge"]);
      untouched(w);
    }
  });

  it.each<[string, readonly string[], readonly string[], string, string]>([
    ["both passed, once one no longer counts", [SECURITY, REVIEW], [SECURITY], PASSED, NOT_PASSED],
    ["they have not both passed, once both do", [SECURITY], [SECURITY, REVIEW], NOT_PASSED, PASSED],
  ])("replaces in one run a question answered merge that says %s", async (_, first, then, before, after) => {
    const w = await question(first);
    expect(await facts(w)).toContain(before);
    pass(w, ...then);
    await w.run();
    expect(await w.questions()).toEqual(["withdrawn merge by clerk", "open"]);
    expect(await facts(w)).toContain(after);
    untouched(w);
  });

  it("withdraws one that says they have not both passed once the setting is on, and asks nothing", async () => {
    const w = await question([]);
    await w.configure(GATED);
    await w.run();
    expect(await w.questions()).toEqual(["withdrawn merge by clerk"]);
    untouched(w);
  });

  it("with autoMerge on and nothing that asks, merges in the run that withdraws the question, which a dry run says too", async () => {
    const w = await question([SECURITY, REVIEW]);
    pass(w, SECURITY);
    await w.configure(AUTO);
    const { actions } = await w.run(true);
    for (const line of ["would withdraw", "would post the record of a merge without asking", `would squash-merge ${PR}`]) expect(actions).toContain(line);
    expect(await w.questions()).toEqual(["answered merge"]);
    untouched(w);
    await w.run();
    expect(await w.questions()).toEqual(["withdrawn merge by clerk"]);
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([`${RECORD} Merged w${without(REVIEW)}`]);
  });

  it("with the setting on, a signed question that says both passed waits for a result and merges once it passed", async () => {
    const w = await question([SECURITY, REVIEW], GATED);
    pass(w, SECURITY);
    await w.run();
    expect(await w.questions()).toEqual(["answered merge"]);
    untouched(w);
    pass(w, SECURITY, REVIEW);
    await w.settle();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([]);
  });

  it.each<[readonly string[], readonly string[], string]>([
    [[], [SECURITY, REVIEW], "gate+security+review:0"],
    [[SECURITY], [REVIEW], "gate+review:0"],
    [[REVIEW], [SECURITY], "gate+security:0"],
  ])("merges on a signed answer with %j passed, the comment that names the others first", async (passed, named, mark) => {
    const w = await question(passed);
    expect((await w.run()).actions).toContain(`post the record of a merge without a passed gate on ${PR}`);
    expect(w.comments()).toEqual([`Klyro: merged w${without(...named)}`]);
    expect(w.writes()).toEqual(["POST /repos/o/k/issues/7/comments", "PUT /repos/o/k/pulls/7/merge"]);
    expect(await marks(w)).toEqual([mark]);
    expect(await w.questions()).toEqual(["answered merge acted"]);
  });

  it("leaves no comment on a signed answer with both passed, and names no gate in the others", async () => {
    const signed = await question([SECURITY, REVIEW]);
    await signed.run();
    expect(signed.gh.merges).toHaveLength(1);
    expect(signed.comments()).toEqual([]);
    const asksNobody = await ready([SECURITY, REVIEW], AUTO);
    await asksNobody.run();
    expect(asksNobody.comments()).toEqual([RECORD]);
    expect(await marks(asksNobody)).toEqual(["automerge:0"]);
  });

  it("says both in one comment, for a merge without asking and for one on an unsigned answer", async () => {
    const files = { pull: { files: DEPENDENCY } };
    const auto = await ready([SECURITY], { ...AUTO, gates: { sensitiveExcept: ["package.json"], holdNewDependencies: false } }, files);
    await auto.run();
    expect(auto.gh.merges).toHaveLength(1);
    expect(auto.comments()).toEqual([`${RECORD} It changes 1 sensitive file that \`gates.sensitiveExcept\` lets merge without asking. Merged w${without(REVIEW)}`]);
    expect(await marks(auto)).toEqual(["automerge+review:1"]);

    const w = await question([], self({ requireSignature: false }), null);
    w.clock.advance(1000);
    await w.inbox.answer((await w.last()).posted.id, { chosen: "merge", by: "cli" });
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([`Klyro: merged on an owner answer without a passkey signature: \`selfImprovement.requireSignature\` is off. Merged w${without(SECURITY, REVIEW)}`]);
    expect(await marks(w)).toEqual(["requiresignature+security+review:0"]);
  });

  it("names a result that stops counting before the last read in a merge without asking, and stops one on an answer that rests on both", async () => {
    const auto = await ready([SECURITY, REVIEW], AUTO);
    beforeFullRead(auto, 2, () => pass(auto, REVIEW));
    await auto.run();
    expect(auto.gh.merges).toHaveLength(1);
    expect(auto.comments()).toEqual([`${RECORD} Merged w${without(SECURITY)}`]);

    const w = await question([SECURITY, REVIEW]);
    beforeFullRead(w, 2, () => pass(w, REVIEW));
    expect((await w.run()).notes).toContain("klyro/security has not passed any more right before the merge");
    untouched(w);
  });

  it("merges with no word of the gate when both pass only at the last read", async () => {
    const w = await question([]);
    beforeFullRead(w, 2, () => pass(w, SECURITY, REVIEW));
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([]);
  });

  it.each([["turned on", JSON.stringify], ["in a config that cannot be read", () => "{"]] as const)("%s between the reads, stops a merge on an answer that lacks a result before the comment, and not one with both", async (_, text) => {
    for (const passed of [[SECURITY], [SECURITY, REVIEW]]) {
      const w = await question(passed);
      beforeFullRead(w, 2, () => writeFile(w.paths.configFile, text(GATED)));
      const { notes } = await w.run();
      expect(w.gh.merges).toHaveLength(passed.length - 1);
      expect(w.comments()).toEqual([]);
      if (passed.length === 1) expect(notes).toContain("klyro/review has not passed, and selfImprovement.qualityGate is on by now");
    }
  });

  it("turned on between the reads, stops a merge without asking that lacks a result, and not one with both", async () => {
    for (const passed of [[SECURITY], [SECURITY, REVIEW]]) {
      const w = await ready(passed, AUTO);
      beforeFullRead(w, 2, () => w.configure(ON));
      await w.run();
      expect(w.gh.merges).toHaveLength(passed.length - 1);
      expect(w.comments()).toEqual(passed.length === 1 ? [] : [RECORD]);
    }
  });

  it("leaves a second comment for a merge tried again with another gap, and none with the same", async () => {
    const w = await question([SECURITY]);
    refuse(w);
    await w.run();
    await w.run();
    expect(w.comments()).toEqual([`Klyro: merged w${without(REVIEW)}`]);
    w.hook.before = undefined;
    pass(w, REVIEW);
    await w.run();
    expect(w.gh.merges).toHaveLength(1);
    expect(w.comments()).toEqual([`Klyro: merged w${without(REVIEW)}`, `Klyro: merged w${without(SECURITY)}`]);
  });

  it("makes one more full read before a merge on an answer, and none with the setting on", async () => {
    for (const [config, reads] of [[GATED, 1], [OFF, 2]] as const) {
      const w = await question([SECURITY, REVIEW], config);
      let seen = 0;
      w.hook.before = (op) => void (op === "KlyroPullDetails" && (seen += 1));
      await w.run();
      expect(w.gh.merges).toHaveLength(1);
      expect(seen).toBe(reads);
    }
  });
});

it("neither a track's autoMerge nor the gate's lets one merge without asking", async () => {
  const w = await world({ ticket: "new", config: { selfImprovement: { repo: "o/k" }, gates: { autoMerge: true } } });
  await w.registry.setSwitch(parseTicketRef("o/k#1"), "autoMerge", "true");
  await w.settle();
  expect(await w.questions()).toEqual(["open"]);
  expect((await w.last()).posted.why).toBe("The daily triage opened this pull request and it is on no track, so Klyro merges it only with your go-ahead.");
  expect(w.gh.merges).toEqual([]);
});

describe.each([["off", false], ["on", true]])("a ticket's pull request with selfImprovement.autoMerge %s", (_, autoMerge) => {
  /** The ticket o/k#2 in review with its pull request, on no record of the triage's; its file always asks in one of the triage's. */
  async function ticketed(trackMerges: boolean) {
    const w = await open({ ticket: "review", recorded: false, config: { selfImprovement: { repo: "o/k", autoMerge } }, pull: { headRefName: "klyro/2", closes: ["o/k#2"], files: changed("src/quality/report.ts") } });
    if (trackMerges) await w.registry.setSwitch(parseTicketRef("o/k#1"), "autoMerge", "true");
    await w.settle();
    await w.run();
    return w;
  }

  it("asks while its track's autoMerge is off", async () => {
    const w = await ticketed(false);
    expect(await w.questions()).toEqual(["open"]);
    expect((await w.last()).posted.why).not.toContain("selfImprovement");
    untouched(w);
  });

  it("merges by its track's autoMerge, whatever always asks in one of the triage's", async () => {
    const w = await ticketed(true);
    expect(w.gh.merges).toEqual([expect.objectContaining({ pull: PR, sha: A })]);
    // The only question is whether to close the track, whose one ticket is done.
    expect((await w.store.list()).map((d) => d.posted.question)).toEqual(["Its one ticket is closed. Close the track o/k#1?"]);
    expect(w.comments().join()).not.toContain("selfImprovement");
  });
});
