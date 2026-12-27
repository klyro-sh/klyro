import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoggedChange, SettingsHistoryEntry } from "../../../../src/web/shared-admin";
import { foldChanges, foldSaid, matching, NO_FILTERS, readLine, readRow } from "./history-find";

const KEY = "maxWorkingSessions";
const LIST = "sessions.network.allow";
const GATE = "gates.autoMerge";
const NOON = Date.parse("2026-12-10T17:00:00.000Z");
const MINUTE = 60_000;
const nameOf = (ref: string) => (ref.toLowerCase() === "o/r#1" ? "Portal" : ref);

beforeEach(() => vi.stubEnv("TZ", "America/New_York"));
afterEach(() => vi.unstubAllEnvs());

/** A line `ago` milliseconds before noon in New York. */
const line = (ago: number, more: Partial<SettingsHistoryEntry> = {}): SettingsHistoryEntry => ({ at: new Date(NOON - ago).toISOString(), by: "page", command: "klyro x", ...more });
const change = (ago: number, more: Partial<LoggedChange> = {}, by: SettingsHistoryEntry["by"] = "page") => line(ago, { by, change: { setting: KEY, before: 3, after: 8, ...more } });

describe("folding", () => {
  /** Each row as the places of its lines in the log. */
  const folds = (entries: readonly SettingsHistoryEntry[]) => foldChanges(entries).map((row) => row.map((entry) => entries.indexOf(entry)));

  it.each<[string, number[][], SettingsHistoryEntry[]]>([
    ["folds two changes of one setting", [[0, 1]], [change(0), change(MINUTE)]],
    ["folds three", [[0, 1, 2]], [change(0), change(MINUTE), change(2 * MINUTE)]],
    ["folds two that are 10 minutes apart", [[0, 1]], [change(0), change(10 * MINUTE)]],
    ["keeps two that are 10 minutes and a second apart", [[0], [1]], [change(0), change(10 * MINUTE + 1000)]],
    ["folds a chain whose ends are 25 minutes apart", [[0, 1, 2, 3]], [change(0), change(9 * MINUTE), change(17 * MINUTE), change(25 * MINUTE)]],
    ["keeps two settings apart", [[0], [1]], [change(0), change(0, { setting: "runner.intervalMinutes" })]],
    ["keeps two tracks apart", [[0], [1]], [change(0, { track: "o/r#1" }), change(0, { track: "o/r#2" })]],
    ["keeps a track and none apart", [[0], [1]], [change(0, { track: "o/r#1" }), change(0)]],
    ["folds a track written in another case", [[0, 1]], [change(0, { track: "o/r#1" }), change(0, { track: "O/R#1" })]],
    ["does not fold lines with no change", [[0], [1]], [line(0, { command: `klyro config set ${KEY} 8` }), line(0, { command: `klyro config set ${KEY} 8` })]],
    ["keeps a line of another setting between two that fold, where the newest stood", [[0, 2], [1]], [change(0), change(MINUTE, { setting: "timeZone" }), change(2 * MINUTE)]],
    ["ends at a change made from another place", [[0], [1], [2]], [change(0), change(MINUTE, {}, "cli"), change(2 * MINUTE)]],
    ["ends at a line of the setting with no change", [[0], [1], [2]], [change(0), line(MINUTE, { command: `klyro config set ${KEY} 5` }), change(2 * MINUTE)]],
    [
      "ends at a line of the track's setting with no change, in any case",
      [[0], [1], [2]],
      [change(0, { setting: "track.readyFloor", track: "o/r#1" }), line(MINUTE, { command: "klyro track set O/R#1 readyFloor 5" }), change(2 * MINUTE, { setting: "track.readyFloor", track: "o/r#1" })],
    ],
  ])("%s", (_what, rows, entries) => {
    expect(folds(entries)).toEqual(rows);
  });

  it("keeps two sides of midnight in the browser's time zone apart, and not those of midnight in UTC", () => {
    const at = (time: string) => ({ ...change(0), at: time });
    expect(folds([at("2026-12-10T05:01:00.000Z"), at("2026-12-10T04:59:00.000Z")])).toEqual([[0], [1]]);
    expect(folds([at("2026-12-10T00:01:00.000Z"), at("2026-12-09T23:59:00.000Z")])).toEqual([[0, 1]]);
  });
});

describe("what a fold says", () => {
  /** A setting's values from the oldest to the newest, as the changes between them, newest first. */
  const said = (setting: string, ...values: unknown[]) => {
    const [newest, ...older] = values.slice(1).map((after, i): LoggedChange => ({ setting, before: values[i], after })).reverse();
    return foldSaid([newest!, ...older]);
  };

  it.each<[string, string, unknown[]]>([
    ["3 to 8", KEY, [3, 5, 8]],
    ["Back to 3 after 2 changes", KEY, [3, 8, 3]],
    ["Back to 3 after 3 changes", KEY, [3, 8, 5, 3]],
    ["Set to 3 again", KEY, [3, 3, 3]],
    ["Back to the same value after 2 changes", LIST, [["a"], ["a", "b"], ["a"]]],
    ["Set to the same value again", LIST, [["a"], ["a"], ["a"]]],
    ["Added a, b.", LIST, [[], ["a"], ["a", "b"]]],
    ["Back to the same value after 2 changes", "sessions.worker.model", [null, "opus", null]],
    ["Set to the same value again", "sessions.worker.model", [null, null, null]],
    ["Back to the same value after 2 changes", "sessions.agents.klyro-editor", [undefined, "opus", undefined]],
    ["Back to Off after 2 changes", "awayHours", [null, { start: "22:00", end: "07:00" }, null]],
  ])("is %s for %s", (what, setting, values) => {
    expect(said(setting, ...values).what).toBe(what);
  });

  it("sees a value in between where the log misses a change", () => {
    expect(foldSaid([{ setting: KEY, before: 5, after: 3 }, { setting: KEY, before: 3, after: 3 }]).what).toBe("Back to 3 after 2 changes");
  });

  it.each<[string, "now" | "between" | undefined, unknown[]]>([
    ["the whole loosens", "now", [false, true, true]],
    ["it was loosened, restored and loosened again", "now", [false, true, false, true]],
    ["only the newest loosens", "now", [true, false, true]],
    ["it was loose in between", "between", [false, true, false]],
    ["nothing loosened", undefined, [true, false, false]],
  ])("marks a fold when %s", (_what, loosened, values) => {
    expect(said(GATE, ...values).loosened).toBe(loosened);
  });
});

describe("the area of a line", () => {
  it.each([
    ["general", KEY],
    ["roles", "sessions.worker.model"],
    ["roles", "sessions.agents.klyro-editor"],
    ["tracks", "track.autoMerge"],
    ["tracks", "track.name"],
    ["safety", GATE],
    ["safety", "runtimes.second.command"],
    ["housekeeping", "snapshots.dir"],
    ["access", "remote.full"],
    ["other", "sessions"],
    ["other", "nobody.knows"],
    ["other", "constructor"],
  ])("is %s for %s", (area, setting) => {
    expect(readLine(change(0, { setting }), nameOf).area).toBe(area);
  });

  it.each([
    ["roles", "klyro role prompt worker --clear"],
    ["roles", "klyro role set klyro-editor model opus"],
    ["other", "klyro uninstall"],
    ["other", "The page: revoking device 1"],
  ])("is %s for the command %s", (area, command) => {
    expect(readLine(line(0, { command }), nameOf).area).toBe(area);
  });

  it("and the track come from the command where the line has no change", () => {
    const row = readRow([line(0, { command: "klyro track set o/r#1 readyFloor 5" })], nameOf);
    expect(row.lines[0]).toMatchObject({ area: "tracks", track: "o/r#1", said: { setting: { name: "Portal: Ready floor" }, what: "Set to 5" } });
    expect(matching([row], { ...NO_FILTERS, track: "O/R#1" })).toEqual([row]);
    expect(matching([row], { ...NO_FILTERS, track: "o/r#2" })).toEqual([]);
  });
});

describe("the search", () => {
  const entry = line(0, { command: "klyro track set o/r#1 autoMerge false", note: "from a test", change: { setting: "track.autoMerge", track: "o/r#1", before: true, after: false } });
  const finds = (search: string, one = entry) => matching([readRow([one], nameOf)], { ...NO_FILTERS, search }).length === 1;

  it.each(["Portal: Auto merge", "TRACK.automerge", "o/r#1", "klyro track set", "from a test", "true", "off", "merge portal", "  ", ""])("finds a line by %j", (search) => {
    expect(finds(search)).toBe(true);
  });

  it("needs every word", () => {
    expect(finds("portal nowhere")).toBe(false);
  });

  it.each([".*", "o.r", "[a-z]", "(", "\\", "track|x"])("treats %s as text", (search) => {
    expect(finds(search)).toBe(false);
    expect(finds(search, line(0, { command: `a ${search} b` }))).toBe(true);
  });

  it("finds a folded row by what it says of all its changes", () => {
    const back = readRow([change(0, { before: 8, after: 3 }), change(MINUTE)], nameOf);
    const up = readRow([change(0, { before: 5, after: 9 }), change(MINUTE, { before: 3, after: 5 })], nameOf);
    const search = (words: string) => matching([back, up], { ...NO_FILTERS, search: words });
    expect(search("workers back to 3")).toEqual([back]);
    expect(search("3 to 9")).toEqual([up]);
    expect(search("back to 7")).toEqual([]);
  });

  it("finds a value of any shape, and nothing breaks on one", () => {
    expect(finds('"team":"x"', change(0, { setting: "providers.linear", before: null, after: { team: "x" } }))).toBe(true);
    expect(finds("nowhere", change(0, { setting: "", before: undefined, after: [null, { a: [] }] }))).toBe(false);
  });
});
