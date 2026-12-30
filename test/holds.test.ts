/** Why a ticket is on hold and until when: `klyro ticket status <issue> held --reason --until`, the page's status change and the clerk's cleanup. */
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { appendBudget } from "../src/github/budget.js";
import { holdsFile } from "../src/pipeline/holds.js";
import { ClerkStateStore, emptyState } from "../src/pipeline/state.js";
import { Refusal } from "../src/refusal.js";
import { portalActions } from "../src/web/actions.js";
import { errorAnswer } from "../src/web/server.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const TRACK = "o/r#1";
const T = "o/r#2";
const NOW = "2026-12-28T12:00:00.000Z";
const REASON = "waits for o/r#978";
const BROKEN = '{ "version": 1, "holds": [';

/** Track o/r#1 with the tickets, by their labels, and `klyro` as the owner runs it. */
async function world(tickets: Record<string, string[]> = { [T]: ["klyro:review"] }) {
  const gh = new FakeGitHub();
  gh.repoLabels.set("o/r", new Set(["new", "ready", "working", "review", "held", "done", "track"].map((name) => `klyro:${name}`)));
  gh.addIssue(TRACK, { labels: ["klyro:track"], subIssues: Object.keys(tickets) });
  for (const [ref, labels] of Object.entries(tickets)) gh.addIssue(ref, { labels });
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ janitor: { enabled: false } }));
  const clock = new FakeClock(Date.parse(NOW));
  const run = fakeRunner((name) => (name === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run;
  const deps = { env: { GITHUB_TOKEN: "t" }, paths, clock, run, github: { fetch: gh.fetch, throttle: false } };
  const klyro = async (...argv: string[]): Promise<{ out: string; error?: string }> => {
    let out = "";
    const program = buildProgram({ ...deps, out: (text) => void (out += text), err: () => {}, fail: () => {}, interactive: async () => 0, atTerminal: () => true });
    program.exitOverride();
    try {
      await program.parseAsync(["node", "klyro", ...argv]);
      return { out };
    } catch (error) {
      return { out, error: (error as Error).message };
    }
  };
  const file = holdsFile(paths.stateDir);
  const text = () => readFile(file, "utf8");
  const holds = async () => (existsSync(file) ? (JSON.parse(await text()) as { holds: unknown[] }).holds : []);
  const write = (refs: readonly string[]) => writeFile(file, JSON.stringify({ version: 1, holds: refs.map((ticket) => ({ ticket, at: NOW, reason: REASON })) }));
  return { gh, paths, clock, deps, klyro, file, text, holds, write };
}

describe("klyro ticket status held", () => {
  it("sets the label, writes the entry with the ref in lower case, and prints what was given", async () => {
    const w = await world();
    expect(await w.klyro("ticket", "status", "O/R#2", "held", "--reason", "  waits \n for   o/r#978. ", "--until", "2026-12-29T13:24Z")).toEqual({
      out: "O/R#2 is now held.\nReason: waits for o/r#978\nUntil: 2026-12-29 13:24 UTC\n",
    });
    expect(w.gh.issue(T).labels).toEqual(["klyro:held"]);
    expect(JSON.parse(await w.text())).toEqual({ version: 1, holds: [{ ticket: T, at: NOW, reason: REASON, until: "2026-12-29T13:24:00.000Z" }] });
    expect((await stat(w.file)).mode & 0o777).toBe(0o600);
  });

  it("records and prints one of the two alone, in place of what the last hold said", async () => {
    const w = await world();
    expect((await w.klyro("ticket", "status", T, "held", "--reason", REASON)).out).toBe(`${T} is now held.\nReason: ${REASON}\n`);
    expect(await w.holds()).toEqual([{ ticket: T, at: NOW, reason: REASON }]);
    expect((await w.klyro("ticket", "status", T, "held", "--until", "2026-12-29T15:24:30+02:00")).out).toBe(`${T} is now held.\nUntil: 2026-12-29 13:24 UTC\n`);
    expect(await w.holds()).toEqual([{ ticket: T, at: NOW, until: "2026-12-29T13:24:30.000Z" }]);
  });

  it("takes a reason of 200 characters and a time 30 days ahead", async () => {
    const w = await world();
    expect((await w.klyro("ticket", "status", T, "held", "--reason", "é".repeat(200), "--until", "2027-01-27T12:00Z")).error).toBeUndefined();
    expect(await w.holds()).toHaveLength(1);
  });

  it("keeps nothing of an earlier hold when held again without options, or after another status", async () => {
    const w = await world();
    const held = () => w.klyro("ticket", "status", T, "held", "--reason", REASON);
    await held();
    expect(await w.klyro("ticket", "status", T, "held")).toEqual({ out: `${T} is now held.\n` });
    expect(await w.holds()).toEqual([]);
    await held();
    await w.klyro("ticket", "status", T, "review");
    expect(await w.holds()).toEqual([]);
    await w.klyro("ticket", "status", T, "held");
    expect(await w.holds()).toEqual([]);
  });

  it("writes no file for a status without a note", async () => {
    const w = await world();
    await w.klyro("ticket", "status", T, "held");
    await w.klyro("ticket", "status", T, "review");
    expect(existsSync(w.file)).toBe(false);
    expect(existsSync(join(w.paths.stateDir, "holds.lock"))).toBe(false);
  });

  const refused: ReadonlyArray<readonly [string, readonly string[], RegExp]> = [
    ["a reason with another status", ["ready", "--reason", "x"], /only with the status held/],
    ["a time with another status", ["ready", "--until", "2026-12-29T13:24Z"], /only with the status held/],
    ["an empty reason", ["held", "--reason", "  "], /--reason is empty/],
    ["a reason that is only a full stop", ["held", "--reason", "."], /--reason is empty/],
    ["a reason of 201 characters", ["held", "--reason", "x".repeat(201)], /has 201 characters; keep it to 200/],
    ["a reason with an escape character", ["held", "--reason", "a\u001b[2Jb"], /control or direction character/],
    ["a reason with a direction character", ["held", "--reason", "a\u202eb"], /control or direction character/],
    ["a time without an offset", ["held", "--until", "2026-12-29T13:24"], /with Z or an offset/],
    ["a time of day", ["held", "--until", "19:14"], /with Z or an offset/],
    ["a day that does not exist", ["held", "--until", "2026-02-30T13:24Z"], /with Z or an offset/],
    ["a time that is now", ["held", "--until", "2026-12-28T12:00Z"], /has passed/],
    ["a time in the past", ["held", "--until", "2026-12-27T13:24Z"], /has passed/],
    ["a time 31 days ahead", ["held", "--until", "2027-01-28T12:00Z"], /more than 30 days ahead/],
    ["a good reason with a bad time", ["held", "--reason", "x", "--until", "19:14"], /with Z or an offset/],
  ];
  it.each(refused)("refuses %s and changes nothing", async (_name, argv, message) => {
    const w = await world();
    const { out, error } = await w.klyro("ticket", "status", T, ...argv);
    expect(error).toMatch(message);
    expect(out).toBe("");
    expect(w.gh.issue(T).labels).toEqual(["klyro:review"]);
    expect(w.gh.requests).toEqual([]);
    expect(existsSync(w.file)).toBe(false);
  });

  it("leaves the record as it is when the label cannot be set", async () => {
    const w = await world();
    await w.write([T]);
    const before = await w.text();
    expect((await w.klyro("ticket", "status", "o/r#99", "held", "--reason", "x")).error).toBeDefined();
    w.gh.issue(T).state = "CLOSED";
    expect((await w.klyro("ticket", "status", T, "held", "--reason", "another")).error).toMatch(/closed/);
    expect(await w.text()).toBe(before);
  });
});

describe("a holds.json that does not parse", () => {
  it("leaves the ticket held, by the caller and not the clerk, says so and is never overwritten", async () => {
    const w = await world();
    const state = new ClerkStateStore(join(w.paths.stateDir, "clerk.json"));
    await state.write({ ...emptyState(), heldForMerge: { [T]: { at: 1 } } }, w.clock.now());
    await writeFile(w.file, BROKEN);
    const { out, error } = await w.klyro("ticket", "status", T, "held", "--reason", REASON);
    expect(out).toBe("");
    expect(error).toMatch(/^o\/r#2 is now held, but its reason was not recorded in holds\.json: <path> cannot be read as Klyro's record of holds/);
    expect(w.gh.issue(T).labels).toEqual(["klyro:held"]);
    expect(await w.text()).toBe(BROKEN);
    expect((await state.read()).heldForMerge).toEqual({});
  });

  it("is said after every other status too, and by the page", async () => {
    const w = await world({ [T]: ["klyro:held"] });
    await writeFile(w.file, BROKEN);
    expect((await w.klyro("ticket", "status", T, "review")).error).toMatch(/^o\/r#2 is now review, but the reason of an earlier hold could not be removed from holds\.json: /);
    expect(w.gh.issue(T).labels).toEqual(["klyro:review"]);
    const error: unknown = await portalActions(w.deps).setTicketStatus(T, "held").then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(Refusal);
    expect((error as Error).message).toMatch(/^o\/r#2 is now held, but the reason of an earlier hold could not be removed from holds\.json: <path> cannot be read as Klyro's record of holds/);
    // No path of this machine on any page, the localhost one included.
    expect((error as Error).message).not.toContain(w.paths.stateDir);
    expect(w.gh.issue(T).labels).toEqual(["klyro:held"]);
    expect(await w.text()).toBe(BROKEN);
  });

  it("leaves the change in the activity log, and is no refusal to the page", async () => {
    const w = await world();
    const lines = async () => (await readFile(join(w.paths.stateDir, "activity-log.jsonl"), "utf8").catch(() => "")).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as unknown);
    await w.klyro("ticket", "status", T, "ready", "--reason", REASON);
    expect(await lines()).toEqual([]);
    await writeFile(w.file, BROKEN);
    await w.klyro("ticket", "status", T, "held", "--reason", REASON);
    expect(await lines()).toMatchObject([{ actor: { client: "cli" }, action: "ticket status", subject: T, ok: false }]);
    const error: unknown = await portalActions(w.deps).setTicketStatus(T, "held").then(() => undefined, (e: unknown) => e);
    expect(errorAnswer(error)).toEqual({ status: 500, message: (error as Error).message });
  });

  it("is one note of the clerk's run, which goes on", async () => {
    const w = await world({ [T]: ["klyro:held"], "o/r#3": ["klyro:working"] });
    await w.klyro("track", "add", TRACK);
    await writeFile(w.file, BROKEN);
    const { out, error } = await w.klyro("clerk");
    expect(error).toBeUndefined();
    expect(out.split("\n").filter((line) => line.includes("the reasons of holds could not be read"))).toHaveLength(1);
    expect(out).toMatch(/events? written/);
    expect((await new ClerkStateStore(join(w.paths.stateDir, "clerk.json")).read()).tickets["o/r#3"]?.status).toBe("working");
    expect(await w.text()).toBe(BROKEN);
  });
});

describe("the clerk's run", () => {
  const TICKETS = {
    "o/r#2": ["klyro:held"],
    "o/r#3": ["klyro:new"],
    "o/r#4": ["klyro:ready"],
    "o/r#5": ["klyro:working"],
    "o/r#6": ["klyro:review"],
    "o/r#7": ["klyro:done"],
    "o/r#8": ["klyro:held"],
    "o/r#9": [],
    "o/r#10": ["klyro:held", "klyro:review"],
    "o/r#11": ["klyro:working", "klyro:review"],
    "o/r#12": [],
  };
  const KEPT = ["o/r#2", "o/r#10", "o/r#11"];
  async function noted() {
    const w = await world(TICKETS);
    for (const closed of ["o/r#8", "o/r#12"]) w.gh.issue(closed).state = "CLOSED";
    await w.klyro("track", "add", TRACK);
    await w.write([...Object.keys(TICKETS), "x/y#1"]);
    const left = async () => (await w.holds()).map((h) => (h as { ticket: string }).ticket);
    return { ...w, left };
  }

  it("removes the entry of each ticket that is closed, not on hold or on no registered track, and keeps one whose labels are unclear", async () => {
    const w = await noted();
    expect((await w.klyro("clerk")).error).toBeUndefined();
    expect(await w.left()).toEqual(KEPT);
  });

  it("does so under the budget guard too", async () => {
    const w = await noted();
    appendBudget(w.paths.stateDir, { src: "client", cmd: "klyro", resource: "graphql", used: 4001, remaining: 999, limit: 5000, reset: Math.floor(w.clock.now() / 1000) + 1800 }, w.clock.now());
    expect((await w.klyro("clerk")).out).toContain("budget is below 20%");
    expect(await w.left()).toEqual(KEPT);
  });

  it("writes nothing on a dry run, or when every entry stands", async () => {
    const w = await noted();
    const before = await w.text();
    expect((await w.klyro("clerk", "--dry-run")).error).toBeUndefined();
    expect(await w.text()).toBe(before);
    await w.write(KEPT);
    const { mtimeNs, ino } = await stat(w.file, { bigint: true });
    await w.klyro("clerk");
    expect(await stat(w.file, { bigint: true })).toMatchObject({ mtimeNs, ino });
  });

  /** Two tracks with a held ticket each, both noted. */
  async function twoTracks() {
    const w = await world({ [T]: ["klyro:held"] });
    w.gh.addIssue("o/r#20", { labels: ["klyro:track"], subIssues: ["o/r#21"] });
    w.gh.addIssue("o/r#21", { labels: ["klyro:held"] });
    for (const track of [TRACK, "o/r#20"]) await w.klyro("track", "add", track);
    await w.write([T, "o/r#21"]);
    const left = async () => (await w.holds()).map((h) => (h as { ticket: string }).ticket);
    return { ...w, left };
  }

  it("removes the entry of a held ticket once its track is removed, but not on a dry run", async () => {
    const w = await twoTracks();
    await w.klyro("clerk");
    expect(await w.left()).toEqual([T, "o/r#21"]);
    expect((await w.klyro("track", "remove", "o/r#20")).error).toBeUndefined();
    await w.klyro("clerk", "--dry-run");
    expect(await w.left()).toEqual([T, "o/r#21"]);
    await w.klyro("clerk");
    expect(await w.left()).toEqual([T]);
  });

  it("tries once and notes it once when the record cannot be changed, and removes the entries on its next run", async () => {
    const w = await twoTracks();
    await w.write([T, "o/r#21", "x/y#1"]);
    for (const ref of [T, "o/r#21"]) w.gh.issue(ref).labels = ["klyro:new"];
    const lock = join(w.paths.stateDir, "holds.lock");
    await writeFile(lock, `${process.pid}\n`);
    const { out, error } = await w.klyro("clerk");
    expect(error).toBeUndefined();
    expect(out.split("\n").filter((line) => line.includes("the reasons of ended holds could not be removed"))).toHaveLength(1);
    expect(await w.left()).toEqual([T, "o/r#21", "x/y#1"]);
    await rm(lock);
    await w.klyro("clerk");
    expect(await w.left()).toEqual([]);
  });

  it("keeps every entry of a ticket on no track it read while one track cannot be read", async () => {
    const w = await twoTracks();
    await w.write([T, "o/r#21", "x/y#1"]);
    const track = w.gh.issue("o/r#20");
    w.gh.issues.delete("o/r#20");
    expect((await w.klyro("clerk")).out).toContain("o/r#20: could not be read");
    expect(await w.left()).toEqual([T, "o/r#21", "x/y#1"]);
    w.gh.issues.set("o/r#20", track);
    await w.klyro("clerk");
    expect(await w.left()).toEqual([T, "o/r#21"]);
  });

  it("removes it too when that was the only track", async () => {
    const w = await world({ [T]: ["klyro:held"] });
    await w.klyro("track", "add", TRACK);
    await w.write([T]);
    await w.klyro("clerk");
    expect(await w.holds()).toHaveLength(1);
    await w.klyro("track", "remove", TRACK);
    expect((await w.klyro("clerk")).error).toBeUndefined();
    expect(await w.holds()).toEqual([]);
  });

  it("keeps it while a track comes from the cache", async () => {
    const w = await twoTracks();
    await w.klyro("clerk");
    await w.write([T, "o/r#21", "x/y#1"]);
    const { fetch } = w.gh;
    w.deps.github.fetch = async (input, init) => {
      if (typeof init?.body === "string" && /"number":20\b/.test(init.body)) w.gh.rateLimitedUntilEpochSeconds = Math.floor(w.clock.now() / 1000) + 600;
      return fetch(input, init);
    };
    expect((await w.klyro("clerk")).out).toContain("o/r#20: GitHub is rate limited");
    expect(await w.left()).toEqual([T, "o/r#21", "x/y#1"]);
  });

  it("keeps it while a track has more tickets than Klyro reads", async () => {
    const w = await twoTracks();
    await w.write([T, "o/r#21", "x/y#1"]);
    const subIssues = Array.from({ length: 101 }, (_, i) => `o/r#${200 + i}`);
    for (const ref of subIssues) w.gh.addIssue(ref, { labels: ["klyro:new"] });
    w.gh.issue("o/r#20").subIssues = ["o/r#21", ...subIssues];
    expect((await w.klyro("clerk")).error).toBeUndefined();
    expect(await w.left()).toEqual([T, "o/r#21", "x/y#1"]);
  });
});
