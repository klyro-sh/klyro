import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type DecidableAskFirst, parseConfig } from "../src/config.js";
import { decisionStore, eventBus, trackRegistry } from "../src/context.js";
import { decidesWithoutAsking, Inbox, type InboxDeps, RecordFailedError } from "../src/decisions/inbox.js";
import { digestOf } from "../src/decisions/model.js";
import type { KlyroEvent } from "../src/events/bus.js";
import { RECORD_FAILED_LINE } from "../src/gates.js";
import { parseTicketRef } from "../src/refs.js";
import { launchRecordFile } from "../src/sessions/service.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const TRACK = parseTicketRef("o/r#1");
const BOTH = { messagePeople: "decide", breakingChanges: "decide" } as const;
const GATE = { "message-people": "messagePeople", "breaking-changes": "breakingChanges" } as const;
const ITEMS = ["message-people", "breaking-changes"] as const;
const QUESTION = "Which cache should the CLI use?";

const input = (overrides: Record<string, unknown> = {}) => sampleDecision({ id: "d1", session: "m1", askFirst: "message-people", ...overrides });
const notAsked = (item: DecidableAskFirst) =>
  `Not asked: \`gates.${GATE[item]}\` is decide, so you decide this. Go ahead with your recommended option "disk". Klyro recorded it as a gate-skipped event for the track's manager. There is no decision id: do not run \`klyro decision wait\` or \`klyro decision verify\` for it; this output is your go-ahead.\n`;
const keyOf = (item: DecidableAskFirst, posted: Record<string, unknown>) => `gate-skipped:${item}:${digestOf(posted)}`;
const detailOf = (item: DecidableAskFirst, posted: Record<string, unknown>) =>
  `"m1" decided without asking before "${item}": \`gates.${GATE[item]}\` is decide. Question: "${QUESTION}". Going ahead with "disk". [${keyOf(item, posted)}]`;

describe("decidesWithoutAsking", () => {
  const gates = (set: Record<string, string>) => parseConfig({ gates: set }).gates;

  it("names an item only when its own gate is decide", () => {
    for (const item of ITEMS) {
      const other = item === "message-people" ? "breaking-changes" : "message-people";
      expect(decidesWithoutAsking({ askFirst: item }, gates({ [GATE[item]]: "decide" }))).toBe(item);
      expect(decidesWithoutAsking({ askFirst: item }, gates({ [GATE[other]]: "decide" }))).toBeUndefined();
      expect(decidesWithoutAsking({ askFirst: item }, gates({}))).toBeUndefined();
    }
  });

  it("asks about everything else with both gates at decide", () => {
    for (const askFirst of ["production", "delete-data", "loosen-access", "merge", "trust-folder", "constructor", "__proto__"]) {
      expect(decidesWithoutAsking({ askFirst }, gates(BOTH)), askFirst).toBeUndefined();
    }
    for (const other of [{}, { askFirst: ["message-people"] }, null, undefined, "message-people", 1]) expect(decidesWithoutAsking(other, gates(BOTH))).toBeUndefined();
  });
});

/** Both gates at `decide`, and a manager m1 of the registered track o/r#1 that Klyro started on these folders. */
async function world(gates: Record<string, string> = BOTH) {
  const paths = await tempPaths();
  const clock = new FakeClock();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ gates }));
  await trackRegistry(paths).add(TRACK, new Date(clock.now()));
  const env: Record<string, string | undefined> = { KLYRO_ROLE: "manager", KLYRO_SESSION: "m1", KLYRO_REF: "o/r#1" };
  const launched: Record<string, string> = { KLYRO_SESSION: "m1", KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1", KLYRO_CONFIG_DIR: paths.configDir, KLYRO_STATE_DIR: paths.stateDir };
  const launchFile = launchRecordFile(paths.stateDir, "m1");
  const launch = async (vars: Record<string, string>) => {
    await mkdir(dirname(launchFile), { recursive: true });
    await writeFile(launchFile, JSON.stringify({ version: 1, argv: ["claude"], env: vars, cwd: "/m", sandbox: false, settingsSha256: "a".repeat(64) }));
  };
  await launch(launched);
  const { run, calls } = fakeRunner(() => undefined);
  const deps = { env, paths, run, clock };
  /** `klyro decision post` of `posted`: what it printed, and its error. */
  const post = async (posted: unknown) => {
    let out = "";
    let err = "";
    let failed = false;
    const program = buildProgram({
      ...deps,
      out: (text) => { out += text; },
      err: (text) => { err += text; },
      fail: () => { failed = true; },
      interactive: async () => 0,
      stdin: async () => JSON.stringify(posted),
    });
    program.exitOverride();
    const error = await program.parseAsync(["node", "klyro", "decision", "post", "--file", "-"]).then(() => undefined, (e: Error) => e.message);
    return { out, err, error, failed };
  };
  const files = async () => (await readdir(join(paths.stateDir, "decisions")).catch(() => [] as string[])).filter((name) => name.endsWith(".json")).sort();
  const skipped = async () => (await eventBus(deps).read(TRACK)).filter((e) => e.type === "gate-skipped");
  return { paths, clock, env, launched, launchFile, launch, calls, post, files, skipped, store: decisionStore(deps), bus: eventBus(deps) };
}
type World = Awaited<ReturnType<typeof world>>;

const askedLine = (id: string) => `${id}\nPosted. The owner answers at http://localhost:6767/inbox\nWait for the answer in the background with \`klyro decision wait ${id}\`.\n`;

describe("klyro decision post under a gate at decide", () => {
  it.each(ITEMS)("records a %s decision instead of asking, once, with no decision file and no blind pick", async (item) => {
    const w = await world();
    const posted = input({ askFirst: item, important: true, pr: "o/r#5" });
    const first = await w.post(posted);
    expect(first).toEqual({ out: notAsked(item), err: "", error: undefined, failed: false });
    const event = { type: "gate-skipped", ticket: "o/r#2", pr: "o/r#5", session: "m1", detail: detailOf(item, posted) };
    expect(await w.skipped()).toEqual([expect.objectContaining(event)]);
    expect(await w.post(posted)).toEqual(first);
    expect(await w.skipped()).toHaveLength(1);
    expect(await w.files()).toEqual([]);
    expect(w.calls).toEqual([]);
  });

  it("does not take another event that ends in the same key for the record", async () => {
    const w = await world();
    const detail = `Is this fine? [${keyOf("message-people", input())}]`;
    await w.bus.append(TRACK, [{ type: "worker-question", session: "m1", detail }, { type: "gate-skipped", session: "m2", detail }]);
    expect((await w.post(input())).out).toBe(notAsked("message-people"));
    expect((await w.skipped()).map((e) => e.session)).toEqual(["m2", "m1"]);
  });

  it.each(["production", "delete-data", "loosen-access"])("still asks about %s", async (askFirst) => {
    const w = await world();
    expect((await w.post(input({ askFirst }))).out).toBe(askedLine("d1"));
    expect(await w.files()).toEqual(["d1.json"]);
    expect(await w.skipped()).toEqual([]);
  });

  describe("with something already posted under the id", () => {
    const already = "d1\nAlready posted with this content; nothing changed.\nWait for the answer in the background with `klyro decision wait d1`.\n";

    it("keeps an open question and an answered one", async () => {
      const w = await world();
      await w.store.post(input());
      expect((await w.post(input())).out).toBe(already);
      await w.store.answer("d1", { chosen: "none", by: "cli" });
      expect((await w.post(input())).out).toBe(already);
      expect((await w.store.get("d1")).answer?.chosen).toBe("none");
      expect((await w.post(input({ question: "Another?" }))).error).toMatch(/d1 is already posted with other content/);
      expect(await w.skipped()).toEqual([]);
    });

    it("continues a withdrawn one as d1-2, and fails on a file that does not parse", async () => {
      const w = await world();
      await w.store.post(input());
      await w.store.withdraw("d1", "not now");
      expect((await w.post(input())).out).toBe(askedLine("d1-2"));
      await writeFile(join(w.paths.stateDir, "decisions", "d1.json"), "not json");
      expect((await w.post(input())).error).toMatch(/d1\.json cannot be read/);
      expect(await w.skipped()).toEqual([]);
    });
  });

  const without = (w: World, ...names: string[]) => Object.fromEntries(Object.entries(w.launched).filter(([name]) => !names.includes(name)));
  it.each<[string, (w: World) => Promise<unknown> | void, Record<string, unknown>?]>([
    ["the default gates", (w) => writeFile(w.paths.configFile, "{}")],
    ["another session in the decision", () => {}, { session: "m2" }],
    ["another track than its own", (w) => trackRegistry(w.paths).add(parseTicketRef("o/r#7"), new Date(0)), { track: "o/r#7" }],
    ["a track that is not registered", (w) => writeFile(join(w.paths.configDir, "tracks.json"), JSON.stringify({ version: 1, tracks: [] }))],
    ["a tracks file that cannot be read", (w) => writeFile(join(w.paths.configDir, "tracks.json"), "not json")],
    ["the worker role", (w) => { w.env.KLYRO_ROLE = "worker"; }],
    ["the triage role", (w) => { w.env.KLYRO_ROLE = "triage"; }],
    ["no role", (w) => { delete w.env.KLYRO_ROLE; }],
    ["no session variables", (w) => { delete w.env.KLYRO_ROLE; delete w.env.KLYRO_SESSION; }],
    ["no ref", (w) => { delete w.env.KLYRO_REF; }],
    ["no launch record", (w) => rm(w.launchFile)],
    ["a launch record that is not JSON", (w) => writeFile(w.launchFile, "not json")],
    ["a launch record without the folders", (w) => w.launch(without(w, "KLYRO_CONFIG_DIR", "KLYRO_STATE_DIR"))],
    ["a launch record with another config folder", (w) => w.launch({ ...w.launched, KLYRO_CONFIG_DIR: "/other" })],
    ["a launch record with another state folder", (w) => w.launch({ ...w.launched, KLYRO_STATE_DIR: "/other" })],
    ["a launch record of another role", (w) => w.launch({ ...w.launched, KLYRO_ROLE: "worker" })],
    ["a decision without an id", () => {}, { id: undefined }],
  ])("asks with %s", async (_, change, overrides = {}) => {
    const w = await world();
    await change(w);
    const result = await w.post(input(overrides));
    expect(result).toMatchObject({ err: "", error: undefined });
    expect(result.out).toMatch(/^\S+\nPosted\. /);
    expect(await w.files()).toHaveLength(1);
    expect(await w.skipped()).toEqual([]);
  });

  it("refuses what it refuses today, and records nothing", async () => {
    const w = await world();
    expect((await w.post(input({ evidence: [] }))).error).toMatch(/^the decision is not complete:\n- evidence: /);
    expect((await w.post(input({ track: "nope" }))).error).toBe("the decision is not complete:\n- track: must be owner/repo#number");
    for (const prefix of ["accept-", "finding-", "stall-ready-"]) {
      expect((await w.post(input({ id: `${prefix}1` }))).error, prefix).toContain(`a session cannot post a decision whose id starts with "${prefix}"`);
    }
    expect(await w.files()).toEqual([]);
    expect(await w.skipped()).toEqual([]);
  });

  it("asks the owner when the event log cannot be read", async () => {
    const w = await world();
    await mkdir(join(w.paths.stateDir, "events", "o__r__1.jsonl"), { recursive: true });
    expect(await w.post(input())).toEqual({ out: askedLine("d1"), err: `${RECORD_FAILED_LINE}\n`, error: undefined, failed: false });
    expect(RECORD_FAILED_LINE).toBe("Klyro could not record a decision made without asking, so it asks the owner instead.");
    expect(await w.files()).toEqual(["d1.json"]);
  });
});

describe("Inbox.recordDecided", () => {
  /** Only the event log is used: anything else it reached for would throw. */
  const inbox = (events: InboxDeps["events"]) => new Inbox({ events } as InboxDeps);
  const down = () => Promise.reject(new Error("disk full"));

  it("fails with RecordFailedError when the log cannot be read or written", async () => {
    await expect(inbox({ read: down, append: async () => [] }).recordDecided(input(), "message-people", "m1")).rejects.toBeInstanceOf(RecordFailedError);
    await expect(inbox({ read: async () => [], append: down }).recordDecided(input(), "message-people", "m1")).rejects.toBeInstanceOf(RecordFailedError);
  });

  it("says whether it recorded the decision now or before, and quotes and escapes the question", async () => {
    const log: KlyroEvent[] = [];
    const box = inbox({
      read: async () => log,
      append: async (_track, events) => {
        const added = events.map((event) => ({ ...event, id: 1, at: "2026-12-10T12:00:00.000Z", track: "o/r#1" }));
        log.push(...added);
        return added;
      },
    });
    const posted = input({ question: 'Say "hi"\u202e?' });
    expect(await box.recordDecided(posted, "message-people", "m1")).toEqual({ recommended: "disk", recorded: "new" });
    expect(await box.recordDecided(posted, "message-people", "m1")).toEqual({ recommended: "disk", recorded: "already" });
    expect(log).toHaveLength(1);
    expect(log[0]?.detail).toContain('Question: "Say \\"hi\\"\\u202e?". Going ahead');
  });
});
