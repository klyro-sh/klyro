import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gatesReader } from "../src/config.js";
import { createWebViews } from "../src/context.js";
import type { Inbox } from "../src/decisions/inbox.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { parseTicketRef } from "../src/refs.js";
import { type SettingsLogLine, SettingsService } from "../src/settings.js";
import { TrackRegistry, tracksFile } from "../src/tracks/registry.js";
import { settingsSchema } from "../src/web/schemas.js";
import { settingsHistorySchema } from "../src/web/schemas-admin.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const REF = "o/r#1";
const AT = "2026-12-10T12:00:00.000Z";

/** Settings over a config file as given (none when left out), with the track o/r#1, and its log. */
async function world(config?: unknown) {
  const paths = await tempPaths();
  const { configDir, configFile, stateDir } = paths;
  await mkdir(configDir, { recursive: true });
  if (config !== undefined) await writeFile(configFile, JSON.stringify(config));
  const clock = new FakeClock(Date.parse(AT));
  const registry = new TrackRegistry(tracksFile(configDir), clock, gatesReader(configFile));
  await registry.add(parseTicketRef(REF), new Date(0));
  const logFile = join(stateDir, "settings.log");
  const settings = new SettingsService({ configFile, registry, logFile, clock, configDir, pluginDir: pluginDir() });
  const text = () => readFile(logFile, "utf8").catch(() => "");
  const lines = async () => (await text()).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as SettingsLogLine);
  const changes = async () => (await lines()).map((line) => line.change);
  return { paths, clock, settings, logFile, text, lines, changes };
}
type World = Awaited<ReturnType<typeof world>>;

/** The one line `change` writes, exactly as it is in the file. */
const line = (command: string, change: string) => `{"at":"${AT}","by":"cli","command":${JSON.stringify(command)},"change":${change}}\n`;

describe("a line of settings.log", () => {
  const set = (key: string, value: string) => (w: World) => w.settings.setConfig(key, value, "cli");
  const role = (name: string, key: string, value: string) => (w: World) => w.settings.setRole(name, key, value, "cli");
  const flip = (name: string, value: string) => (w: World) => w.settings.setSwitch(REF, name, value, "cli");

  it.each<[string, unknown, (w: World) => Promise<unknown>, string, string]>([
    ["a config key, a number, from its default", undefined, set("janitor.intervalMinutes", "120"), "klyro config set janitor.intervalMinutes 120", '{"setting":"janitor.intervalMinutes","before":60,"after":120}'],
    ["a config key, a number, that was set", { janitor: { intervalMinutes: 30 } }, set("janitor.intervalMinutes", "120"), "klyro config set janitor.intervalMinutes 120", '{"setting":"janitor.intervalMinutes","before":30,"after":120}'],
    ["a config key, a list", undefined, set("qualityGate.requiredScanners", '["gitleaks","semgrep"]'), `klyro config set qualityGate.requiredScanners '["gitleaks","semgrep"]'`, '{"setting":"qualityGate.requiredScanners","before":["gitleaks"],"after":["gitleaks","semgrep"]}'],
    ["a config key, null to an object", undefined, set("awayHours", '{"start":"23:00","end":"07:00"}'), `klyro config set awayHours '{"start":"23:00","end":"07:00"}'`, '{"setting":"awayHours","before":null,"after":{"start":"23:00","end":"07:00"}}'],
    ["a config key, an object to null", { awayHours: { start: "23:00", end: "07:00" } }, set("awayHours", "null"), "klyro config set awayHours null", '{"setting":"awayHours","before":{"start":"23:00","end":"07:00"},"after":null}'],
    ["a session role's model from its default", undefined, role("worker", "model", "opus"), "klyro role set worker model opus", '{"setting":"sessions.worker.model","before":null,"after":"opus"}'],
    ["a session role's model that was set", { sessions: { worker: { model: "opus" } } }, role("worker", "model", "sonnet"), "klyro role set worker model sonnet", '{"setting":"sessions.worker.model","before":"opus","after":"sonnet"}'],
    ["a session role's Remote Control", undefined, role("worker", "remoteControl", "owner"), "klyro role set worker remoteControl owner", '{"setting":"sessions.worker.remoteControl","before":"off","after":"owner"}'],
    ["the small worker's effort from its default", undefined, role("worker.small", "effort", "low"), "klyro role set worker.small effort low", '{"setting":"sessions.worker.small.effort","before":null,"after":"low"}'],
    ["the small worker's effort that was set", { sessions: { worker: { small: { effort: "low" } } } }, role("worker.small", "effort", "default"), "klyro role set worker.small effort default", '{"setting":"sessions.worker.small.effort","before":"low","after":null}'],
    ["a helper agent's first model", undefined, role("klyro-editor", "model", "opus"), "klyro role set klyro-editor model opus", '{"setting":"sessions.agents.klyro-editor","after":"opus"}'],
    ["a helper agent's model that was set", { sessions: { agents: { "klyro-editor": "opus" } } }, role("klyro-editor", "model", "haiku"), "klyro role set klyro-editor model haiku", '{"setting":"sessions.agents.klyro-editor","before":"opus","after":"haiku"}'],
    ["a helper agent's model taken away", { sessions: { agents: { "klyro-editor": "opus" } } }, role("klyro-editor", "model", "default"), "klyro role set klyro-editor model default", '{"setting":"sessions.agents.klyro-editor","before":"opus"}'],
    ["a track's switch from its default", undefined, flip("autoMerge", "true"), "klyro track set o/r#1 autoMerge true", '{"setting":"track.autoMerge","track":"o/r#1","before":false,"after":true}'],
    ["a track's switch, a number", undefined, flip("readyFloor", "5"), "klyro track set o/r#1 readyFloor 5", '{"setting":"track.readyFloor","track":"o/r#1","before":2,"after":5}'],
  ])("holds the value before and after: %s", async (_what, config, change, command, logged) => {
    const w = await world(config);
    await change(w);
    expect(await w.text()).toBe(line(command, logged));
  });

  it("holds the value a track's switch and name had when they were set, and no side for a derived name", async () => {
    const w = await world();
    await w.settings.setSwitch(REF, "readyFloor", "5", "cli");
    await w.settings.setSwitch(REF, "readyFloor", "7", "cli");
    await w.settings.setTrackName(REF, " My  portal ", "cli");
    await w.settings.setTrackName(REF, "Shop", "cli");
    await w.settings.setTrackName(REF, "", "cli");
    const [, floor, named, renamed, derived] = (await w.text()).split("\n").map((text) => `${text}\n`);
    expect(floor).toBe(line("klyro track set o/r#1 readyFloor 7", '{"setting":"track.readyFloor","track":"o/r#1","before":5,"after":7}'));
    const names = (await w.lines()).slice(2).map((entry) => entry.command);
    expect(named).toBe(line(names[0] ?? "", '{"setting":"track.name","track":"o/r#1","after":"My portal"}'));
    expect(renamed).toBe(line(names[1] ?? "", '{"setting":"track.name","track":"o/r#1","before":"My portal","after":"Shop"}'));
    expect(derived).toBe(line(names[2] ?? "", '{"setting":"track.name","track":"o/r#1","before":"Shop"}'));
  });

  it("has no before for a runtime that was added, and no after for one that was removed", async () => {
    const w = await world();
    await w.settings.setConfig("runtimes.codex", '{"kind":"codex"}', "page");
    await w.settings.setConfig("runtimes.codex", "null", "page");
    expect(await w.changes()).toEqual([
      { setting: "runtimes.codex", after: { kind: "codex" } },
      { setting: "runtimes.codex", before: { kind: "codex" } },
    ]);
  });

  it("holds the percentage in use for auto-compact: the role's default, or null for Claude Code's own", async () => {
    const w = await world({ sessions: { manager: { autoCompactPercent: 70 }, worker: { autoCompactPercent: 80 } } });
    await w.settings.setRole("manager", "autoCompactPercent", "default", "cli");
    await w.settings.setRole("manager", "autoCompactPercent", "claude", "cli");
    await w.settings.setRole("worker", "autoCompactPercent", "default", "cli");
    expect(await w.changes()).toEqual([
      { setting: "sessions.manager.autoCompactPercent", before: 70, after: 50 },
      { setting: "sessions.manager.autoCompactPercent", before: 50, after: null },
      { setting: "sessions.worker.autoCompactPercent", before: 80, after: null },
    ]);
  });

  it.each([
    ["its kind's default", undefined, "claude"],
    ["the old key that stands in for it", { sessions: { claude: "/opt/claude" } }, "/opt/claude"],
  ])("holds the value in use for a runtime's unset setting: %s", async (_what, config, before) => {
    const w = await world(config);
    expect((await w.settings.setConfig("runtimes.claude-code.command", "/usr/local/bin/claude", "cli")).value).toBe("/usr/local/bin/claude");
    expect(await w.changes()).toEqual([{ setting: "runtimes.claude-code.command", before, after: "/usr/local/bin/claude" }]);
  });

  it("holds a track's switch over the config's gates on both sides", async () => {
    const w = await world({ gates: { autoMerge: true } });
    await w.settings.setSwitch(REF, "autoMerge", "false", "cli");
    await w.settings.setSwitch(REF, "autoMerge", "default", "cli");
    expect(await w.changes()).toEqual([
      { setting: "track.autoMerge", track: REF, before: true, after: false },
      { setting: "track.autoMerge", track: REF, before: false, after: true },
    ]);
  });

  it("is written with equal sides when the same value is set again", async () => {
    const w = await world({ janitor: { intervalMinutes: 30 } });
    await w.settings.setConfig("janitor.intervalMinutes", "30", "cli");
    await w.settings.setSwitch(REF, "paused", "false", "cli");
    expect(await w.changes()).toEqual([
      { setting: "janitor.intervalMinutes", before: 30, after: 30 },
      { setting: "track.paused", track: REF, before: false, after: false },
    ]);
  });

  it.each<[string, number, (w: World, value: string) => Promise<unknown>]>([
    ["config key", 60, (w, value) => w.settings.setConfig("janitor.intervalMinutes", value, "cli")],
    ["switch", 2, (w, value) => w.settings.setSwitch(REF, "readyFloor", value, "cli")],
  ])("follows on from the other when two changes of one %s start at once", async (_what, start, change) => {
    const w = await world();
    w.clock.standStill();
    await Promise.all([change(w, "20"), change(w, "40")]);
    const changes = await w.changes();
    expect(changes).toHaveLength(2);
    const first = changes.find((c) => c?.before === start);
    const second = changes.find((c) => c !== first);
    expect(second?.before).toBe(first?.after);
    expect([first?.after, second?.after].sort()).toEqual([20, 40]);
  });

  it("holds no change and no text for a prompt, and no change for a recorded command", async () => {
    const w = await world();
    await w.settings.setPrompt("worker", "private words", "page");
    await w.settings.setPrompt("worker", "", "page");
    await w.settings.record("remote", "klyro uninstall");
    const lines = await w.lines();
    expect(lines.map((entry) => Object.keys(entry))).toEqual([["at", "by", "command", "note"], ["at", "by", "command", "note"], ["at", "by", "command"]]);
    expect(lines[0]?.note).toMatch(/^\+13\/-0 characters/);
    expect(await w.text()).not.toContain("private words");
  });

  it("is not written for a refused value or an unknown track", async () => {
    const w = await world();
    await expect(w.settings.setConfig("janitor.intervalMinutes", "1", "cli")).rejects.toThrow();
    await expect(w.settings.setConfig("no.such.key", "1", "cli")).rejects.toThrow("is not a setting");
    await expect(w.settings.setRole("worker.small", "effort", "huge", "cli")).rejects.toThrow();
    await expect(w.settings.setSwitch(REF, "readyFloor", "-1", "cli")).rejects.toThrow();
    await expect(w.settings.setSwitch("o/r#2", "paused", "true", "cli")).rejects.toThrow("is not a track here");
    await expect(w.settings.setTrackName("o/r#2", "Shop", "cli")).rejects.toThrow("is not a track here");
    expect(await w.text()).toBe("");
  });
});

describe("the recent changes", () => {
  it("are read in order from old and new lines, without the values", async () => {
    const w = await world();
    const old = [
      { at: "2026-12-01T00:00:00.000Z", by: "page", command: "klyro config set maxWorkingSessions 4" },
      { at: "2026-12-02T00:00:00.000Z", by: "cli", command: "klyro role prompt worker", note: "+3/-0 characters" },
    ];
    await mkdir(w.paths.stateDir, { recursive: true });
    await appendFile(w.logFile, old.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    await w.settings.setConfig("maxWorkingSessions", "8", "remote");
    expect((await w.lines()).at(-1)?.change).toEqual({ setting: "maxWorkingSessions", before: 3, after: 8 });
    expect(await w.settings.recent()).toEqual([{ at: AT, by: "remote", command: "klyro config set maxWorkingSessions 8" }, old[1], old[0]]);
  });

  it("reach GET /settings with no value from before", async () => {
    const w = await world({ timeZone: "UTC" });
    await w.settings.setConfig("timeZone", "Europe/Sofia", "page");
    expect(await w.changes()).toEqual([{ setting: "timeZone", before: "UTC", after: "Europe/Sofia" }]);
    // What the route answers with (src/web/server.ts).
    const views = createWebViews({ env: {}, paths: w.paths, run: fakeRunner(() => undefined).run, clock: w.clock }, {} as Inbox);
    const answer = settingsSchema.parse(JSON.parse(JSON.stringify(await views.settings())));
    expect(answer.log).toEqual([{ at: AT, by: "page", command: "klyro config set timeZone Europe/Sofia" }]);
  });
});

describe("the history", () => {
  /** A world whose log has these lines, the oldest first: text as it is, anything else as JSON. */
  async function logged(lines: readonly unknown[]) {
    const w = await world();
    await mkdir(w.paths.stateDir, { recursive: true });
    await writeFile(w.logFile, lines.map((entry) => `${typeof entry === "string" ? entry : JSON.stringify(entry)}\n`).join(""));
    return w;
  }
  const entry = (more: Record<string, unknown> = {}) => ({ at: AT, by: "cli", command: "klyro config set maxWorkingSessions 8", ...more });

  it("gives each change as the log holds it: a missing side stays missing, and null stays null", async () => {
    const changes = [
      { setting: "sessions.agents.klyro-editor", after: "opus" },
      { setting: "track.name", track: REF, before: "Shop" },
      { setting: "awayHours", before: null, after: { start: "23:00", end: "07:00" } },
      { setting: "sessions.worker.model", before: "opus", after: null },
    ];
    const w = await logged(changes.map((change) => entry({ change })));
    const { entries, more } = await w.settings.history(200);
    expect(more).toBe(false);
    expect(entries.map((e) => JSON.stringify(e.change))).toEqual(changes.map((change) => JSON.stringify(change)).reverse());
    expect(settingsHistorySchema.parse(JSON.parse(JSON.stringify({ entries, more })))).toEqual({ entries, more });
    for (const recent of await w.settings.recent()) expect(recent).toEqual(entry());
  });

  it.each([["none", undefined], ["text", "x"], ["null", null], ["a list", [{ setting: "timeZone" }]], ["no setting", { before: 1 }], ["a setting that is no text", { setting: 3 }], ["a track that is no text", { setting: "track.paused", track: 1 }]])(
    "gives a line without its change when that is %s",
    async (_what, change) => {
      const w = await logged([entry({ note: "a note", ...(change === undefined ? {} : { change }) })]);
      expect(await w.settings.history(200)).toEqual({ entries: [entry({ note: "a note" })], more: false });
    },
  );

  it("skips a line whose time is no date, which recent still gives, and one that does not parse", async () => {
    const w = await logged([entry(), entry({ at: "yesterday" }), '{"at":', "null", entry({ by: "robot" })]);
    expect((await w.settings.history(200)).entries).toEqual([entry()]);
    expect((await w.settings.recent()).map((e) => e.at)).toEqual(["yesterday", AT]);
  });

  it.each([[200, false], [201, true]])("of %i lines gives the newest 200, and says whether there are more: %s", async (count, more) => {
    const w = await logged(Array.from({ length: count }, (_, i) => entry({ command: `klyro config set maxWorkingSessions ${i}` })));
    const history = await w.settings.history(200);
    expect([history.entries.length, history.more]).toEqual([200, more]);
    expect(history.entries[0]?.command).toBe(`klyro config set maxWorkingSessions ${count - 1}`);
  });

  it("is empty before the first change", async () => {
    expect(await (await world()).settings.history(200)).toEqual({ entries: [], more: false });
  });
});
