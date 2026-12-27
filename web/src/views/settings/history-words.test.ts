import { describe, expect, it } from "vitest";
import { actionCommand } from "../../../../src/web/shared-actions";
import { changeCommand, roleCommand } from "../../../../src/web/shared";
import type { LoggedChange } from "../../../../src/web/shared-admin";
import { RUNTIME_SETTINGS, settingHelp, SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { changeWords, LOOSENS, loosens, NO_DIRECTION, readCommand, ruleKey, settingName, setWords, STRUCTURED, valueText } from "./history-words";
import { configView } from "./test-defaults";

const KEY = "maxWorkingSessions";
const LIST = "sessions.network.allow";
const OBJECT = "providers.linear";
const TRACK = "o/r#1";
const words = (setting: string, sides: Omit<LoggedChange, "setting">) => changeWords({ setting, ...sides });

describe("the words of a change", () => {
  it.each<[string, string, Omit<LoggedChange, "setting">]>([
    ["Set to 8 again", KEY, { before: 8, after: 8 }],
    ["Set to the same value again", LIST, { before: ["a"], after: ["a"] }],
    ["Set to the same value again", OBJECT, { before: { a: 1, b: 2 }, after: { b: 2, a: 1 } }],
    ["Set to the same value again", "sessions.worker.model", { before: null, after: null }],
    ["Set to the same value again", "track.name", { track: TRACK }],
    ["Set to Off again", "awayHours", { before: null, after: null }],
    ["Added: 8", KEY, { after: 8 }],
    ["Added", "runtimes.codex", { after: { kind: "codex" } }],
    ["Removed, was 8", KEY, { before: 8 }],
    ["Removed", "runtimes.codex", { before: { kind: "codex" } }],
    ["Set to 8, was not set", KEY, { before: null, after: 8 }],
    ["Set, was not set", OBJECT, { before: null, after: { team: "x" } }],
    ["Now not set, was 8", KEY, { before: 8, after: null }],
    ["Now not set", OBJECT, { before: { team: "x" }, after: null }],
    ["Added a, b. Removed c.", LIST, { before: ["c", "d"], after: ["d", "a", "b"] }],
    ["Added a.", LIST, { before: [], after: ["a"] }],
    ["Removed a.", LIST, { before: ["a", "a"], after: ["a"] }],
    ["Same entries, another order", LIST, { before: ["a", "b"], after: ["b", "a"] }],
    ["Changed", OBJECT, { before: { a: 1 }, after: { a: 2 } }],
    ["Changed", LIST, { before: ["a"], after: [1] }],
    ["Changed", "sessions", { before: { a: 1 }, after: { a: 2 } }],
    ["3 to 8", KEY, { before: 3, after: 8 }],
    ["Off to On", "track.autoMerge", { track: TRACK, before: false, after: true }],
    ["Off to 22:00–07:00", "awayHours", { before: null, after: { start: "22:00", end: "07:00" } }],
    ["22:00–07:00 to Off", "awayHours", { before: { start: "22:00", end: "07:00" }, after: null }],
  ])("are %s for %s", (said, setting, sides) => {
    expect(words(setting, sides)).toBe(said);
  });

  it.each<[string, string, unknown]>([
    ["On", "track.paused", true],
    ["Off", "track.paused", false],
    ["empty", "timeZone", ""],
    ["8", KEY, 8],
    ["Europe/Sofia", "timeZone", "Europe/Sofia"],
    ["22:00–07:00", "awayHours", { start: "22:00", end: "07:00" }],
    ["Off", "awayHours", null],
    ['{"start":22}', "awayHours", { start: 22 }],
    ['{"a":1}', KEY, { a: 1 }],
    ["[1,2]", KEY, [1, 2]],
    ["x".repeat(60), "timeZone", "x".repeat(60)],
    [`${"x".repeat(60)}…`, "timeZone", "x".repeat(61)],
  ])("read a value as %s for %s", (said, setting, value) => {
    expect(valueText(setting, value)).toBe(said);
  });

  it("show an object as JSON where a number is expected", () => {
    expect(words(KEY, { before: 3, after: { a: 1 } })).toBe('3 to {"a":1}');
  });

  it("are the same as before for the triage's track, a setting that is gone", () => {
    const GONE = "selfImprovement.track";
    expect(words(GONE, { before: null, after: "o/r#1" })).toBe("Set to o/r#1, was not set");
    expect(words(GONE, { before: "o/r#1", after: "o/r#2" })).toBe("o/r#1 to o/r#2");
    expect(words(GONE, { before: "o/r#1", after: null })).toBe("Now not set, was o/r#1");
    // It took one plain value, so one of another shape is its JSON.
    expect(words(GONE, { before: "o/r#1", after: ["a"] })).toBe('o/r#1 to ["a"]');
    expect(loosens({ setting: GONE, before: null, after: "o/r#1" })).toBe(false);
  });

  it("expect a list or an object of exactly the keys that hold one", () => {
    const fields = configView().fields.filter((f) => f.key !== "awayHours");
    const structured = fields.filter((f) => f.type === "list" || f.type === "object").map((f) => f.key);
    // The helper agents' models are a row each of Roles, not a field.
    expect([...STRUCTURED].sort()).toEqual([...structured, "sessions.agents"].sort());
  });
});

describe("the name of a setting", () => {
  const nameOf = (ref: string) => (ref === TRACK ? "Portal" : ref);
  it.each<[string, string | undefined, ReturnType<typeof settingName>]>([
    [KEY, undefined, { name: "Most workers at once", row: { key: KEY } }],
    ["track.autoMerge", TRACK, { name: "Portal: Auto merge", row: { key: "track.autoMerge", scope: TRACK } }],
    ["track.name", TRACK, { name: "Portal: Name" }],
    ["sessions.agents.klyro-editor", undefined, { name: "klyro-editor Model", row: { key: "sessions.agents", scope: "klyro-editor" } }],
    ["runtimes.second.plugin", undefined, { name: "second: Klyro plugin", row: { key: "runtimes.second.plugin" } }],
    ["runtimes.second", undefined, { name: "runtimes.second" }],
    ["sessions", undefined, { name: "sessions" }],
    // A setting that is gone keeps its name and leads to no row.
    ["selfImprovement.track", undefined, { name: "Triage track" }],
    ["constructor", undefined, { name: "constructor" }],
  ])("of %s", (key, track, name) => {
    expect(settingName(key, track, nameOf)).toEqual(name);
  });
});

describe("a line with only its command", () => {
  const AWKWARD = "it's a \"value\"  here";
  const JSON_VALUE = JSON.stringify([AWKWARD, "b"]);
  it.each<[string, ReturnType<typeof readCommand>]>([
    [changeCommand({ kind: "config", key: "timeZone", value: AWKWARD }), { kind: "set", setting: "timeZone", value: AWKWARD }],
    [changeCommand({ kind: "config", key: LIST as never, value: JSON_VALUE }), { kind: "set", setting: LIST, value: [AWKWARD, "b"] }],
    [changeCommand({ kind: "config", key: KEY, value: "8" }), { kind: "set", setting: KEY, value: 8 }],
    [changeCommand({ kind: "config", key: "awayHours", value: "null" }), { kind: "set", setting: "awayHours", value: null }],
    [changeCommand({ kind: "config", key: "sessions.worker.model", value: "default" }), { kind: "set", setting: "sessions.worker.model", value: "default" }],
    [changeCommand({ kind: "switch", track: TRACK, name: "autoMerge", value: "true" }), { kind: "set", setting: "track.autoMerge", track: TRACK, value: true }],
    [changeCommand({ kind: "switch", track: TRACK, name: "autoMerge", value: AWKWARD }), { kind: "set", setting: "track.autoMerge", track: TRACK, value: AWKWARD }],
    [changeCommand({ kind: "switch", track: TRACK, name: "autoMerge", value: "default" }), { kind: "set", setting: "track.autoMerge", track: TRACK }],
    [actionCommand({ kind: "track-name", issue: TRACK, name: AWKWARD }), { kind: "set", setting: "track.name", track: TRACK, value: AWKWARD }],
    [actionCommand({ kind: "track-name", issue: TRACK, name: JSON_VALUE }), { kind: "set", setting: "track.name", track: TRACK, value: JSON_VALUE }],
    [actionCommand({ kind: "track-name", issue: TRACK, name: "true" }), { kind: "set", setting: "track.name", track: TRACK, value: "true" }],
    [actionCommand({ kind: "track-name", issue: TRACK, name: "" }), { kind: "set", setting: "track.name", track: TRACK, value: "" }],
    [roleCommand({ kind: "set", role: "worker", key: "model", value: AWKWARD }), { kind: "set", setting: "sessions.worker.model", value: AWKWARD }],
    [roleCommand({ kind: "set", role: "worker", key: "model", value: JSON_VALUE }), { kind: "set", setting: "sessions.worker.model", value: [AWKWARD, "b"] }],
    [roleCommand({ kind: "set", role: "worker.small", key: "effort", value: "default" }), { kind: "set", setting: "sessions.worker.small.effort" }],
    [roleCommand({ kind: "set", role: "klyro-editor", key: "model", value: "opus" }), { kind: "set", setting: "sessions.agents.klyro-editor", value: "opus" }],
    [roleCommand({ kind: "prompt", role: "worker", clear: false }), { kind: "prompt", role: "worker", cleared: false }],
    [roleCommand({ kind: "prompt", role: "worker", clear: true }), { kind: "prompt", role: "worker", cleared: true }],
    ["klyro uninstall", { kind: "done", text: "Uninstalled the scheduled jobs" }],
    ["klyro remote keys remove abcdef", { kind: "done", text: "Removed a device's passkey" }],
    ["klyro some-new command", { kind: "unknown" }],
    ["klyro config set timeZone 'open", { kind: "unknown" }],
    ["klyro config set timeZone a b", { kind: "unknown" }],
    ["The page: revoking device 1 (x)", { kind: "text" }],
  ])("reads %s", (command, read) => {
    expect(readCommand(command)).toEqual(read);
  });

  it.each<[string, string]>([
    ["Set to 8", "klyro config set maxWorkingSessions 8"],
    ["Set to Off", "klyro config set awayHours null"],
    ["Set to no value", "klyro config set sessions.worker.model null"],
    ["Set to a, b", `klyro config set ${LIST} '["a","b"]'`],
    ["Set to an empty list", `klyro config set ${LIST} '[]'`],
    ["Set to the value under More", `klyro config set ${OBJECT} '{"a":1}'`],
    ["Set to its default", "klyro track set o/r#1 readyFloor default"],
    ["Set to true", "klyro track name o/r#1 true"],
    ["Back to the name from its issue", "klyro track name o/r#1 ''"],
  ])("says %s for %s", (said, command) => {
    const read = readCommand(command);
    expect(read.kind === "set" && setWords(read)).toBe(said);
  });
});

describe("a change that loosens a safety check", () => {
  const keys = [...Object.keys(SETTINGS_HELP), ...RUNTIME_SETTINGS.map((name) => `runtimes.second.${name}`)];

  it("is decided for every high-risk key, in exactly one place", () => {
    const high = keys.filter((key) => settingHelp(key)?.risk === "high");
    for (const key of high) {
      const places = [Object.hasOwn(LOOSENS, ruleKey(key)), NO_DIRECTION.has(ruleKey(key)), settingHelp(key)?.confirm?.value !== undefined];
      expect(places.filter(Boolean), key).toHaveLength(1);
    }
    const named = new Set(high.map(ruleKey));
    expect([...Object.keys(LOOSENS), ...NO_DIRECTION].filter((key) => !named.has(key))).toEqual([]);
  });

  /** A looser and a stricter value of each entry of LOOSENS. */
  const sides = Object.entries(LOOSENS).flatMap(([name, rule]): Array<[string, unknown, unknown]> => {
    const [looser, stricter] = rule === "added" ? [["a", "b"], ["a"]] : rule === "removed" ? [["a"], ["a", "b"]] : [rule.to, typeof rule.to === "boolean" ? !rule.to : "other"];
    return (name.includes("<id>") ? ["claude-code", "second"].map((id) => name.replace("<id>", id)) : [name]).map((key) => [key, looser, stricter]);
  });
  it.each(sides)("is marked for %s, and its opposite and an equal one are not", (setting, looser, stricter) => {
    expect(loosens({ setting, before: stricter, after: looser })).toBe(true);
    expect(loosens({ setting, before: looser, after: stricter })).toBe(false);
    expect(loosens({ setting, before: looser, after: looser })).toBe(false);
  });

  it.each<[boolean, LoggedChange]>([
    [true, { setting: "track.autoMerge", track: TRACK, before: false, after: true }],
    [false, { setting: "track.autoMerge", track: TRACK, before: true, after: false }],
    [true, { setting: "runtimes.second.plugin", before: true, after: false }],
    [true, { setting: "runtimes.second", after: { kind: "claude-code", plugin: false } }],
    [true, { setting: "runtimes.second", after: { kind: "claude-code", permissionMode: "bypassPermissions" } }],
    [false, { setting: "runtimes.second", after: { kind: "claude-code" } }],
    [false, { setting: "runtimes.second", before: { kind: "claude-code", plugin: false } }],
    [true, { setting: "runtimes", before: {}, after: { second: { kind: "claude-code", plugin: false } } }],
    [false, { setting: "runtimes", before: { second: { plugin: false } }, after: { second: { plugin: false }, third: { kind: "codex" } } }],
    [true, { setting: "sessions", before: { sandbox: { enabled: true } }, after: { sandbox: { enabled: false } } }],
    [false, { setting: "sessions", before: { sandbox: { enabled: false } }, after: { sandbox: { enabled: true } } }],
    [true, { setting: "sessions.sandbox", before: { enabled: true, writable: [] }, after: { enabled: true, writable: ["/x"] } }],
    [true, { setting: "gates", before: { acceptResults: "ask" }, after: { acceptResults: "auto" } }],
    [false, { setting: KEY, before: 3, after: 8 }],
    [false, { setting: "constructor", before: 3, after: 8 }],
  ])("is %s for %j", (marked, change) => {
    expect(loosens(change)).toBe(marked);
  });
});
