import { describe, expect, it } from "vitest";
import { configSchema, GATE_NAMES, gateLooser, GLOBAL_GATE_NAMES, type KlyroConfig, LEGACY_RUNTIME_KEYS } from "../src/config.js";
import { settingHelp } from "../src/web/shared-settings-help.js";
import { LOOSENS, loosens, NO_DIRECTION, ruleKey } from "../web/src/views/settings/history-words.js";

/**
 * Settings > History marks a change that loosened a safety check by its own
 * table, LOOSENS. The table is checked here against the server: its rule for
 * gates, and the values and defaults of the config schema, so a change there
 * fails this file until the table follows.
 */

type Json = Record<string, unknown>;
const DEFAULTS: KlyroConfig = configSchema.parse({});
const gates = [...GATE_NAMES, ...GLOBAL_GATE_NAMES];
const read = (config: unknown, key: string): unknown => key.split(".").reduce<unknown>((at, name) => (at as Json | undefined)?.[name], config);
/** A config file that sets one key. */
const setting = (key: string, value: unknown): Json => key.split(".").reduceRight<unknown>((inner, name) => ({ [name]: inner }), value) as Json;
/** A runtime has no default entry to read, so its keys and the old ones that stand for them have a test of their own. */
const isRuntime = (key: string) => key.startsWith("runtimes.") || Object.hasOwn(LEGACY_RUNTIME_KEYS, key);
const valued = Object.entries(LOOSENS).flatMap(([key, rule]) => (typeof rule === "object" && !isRuntime(key) ? [[key, rule.to] as const] : []));
const listed = Object.entries(LOOSENS).flatMap(([key, rule]) => (typeof rule === "string" ? [[key, rule] as const] : []));

describe("what History marks as loosening", () => {
  it("has a rule for every gate", () => {
    expect(gates.map((name) => `gates.${name}`).filter((key) => !Object.hasOwn(LOOSENS, key) && key !== "gates.upheldFindings")).toEqual([]);
  });

  it("marks neither value of gates.upheldFindings, as the server calls neither looser", () => {
    expect([NO_DIRECTION.has("gates.upheldFindings"), Object.hasOwn(LOOSENS, "gates.upheldFindings")]).toEqual([true, false]);
    for (const value of ["fix", "ask"] as const) {
      expect(gateLooser("upheldFindings", value)).toBe(false);
      expect(loosens({ setting: "gates.upheldFindings", before: "another", after: value })).toBe(false);
    }
  });

  it.each(GATE_NAMES.map((name) => [name] as const))("marks the gate %s exactly when the server calls its value looser", (name) => {
    for (const value of [true, false]) expect(loosens({ setting: `gates.${name}`, before: !value, after: value }), String(value)).toBe(gateLooser(name, value));
  });

  it.each(["acceptResults", "messagePeople", "breakingChanges"] as const)("marks the gate %s exactly when the server calls its value looser", (name) => {
    for (const value of configSchema.shape.gates.unwrap().shape[name].unwrap().options) {
      expect(loosens({ setting: `gates.${name}`, before: "another", after: value }), value).toBe(gateLooser(name, value));
    }
  });

  it.each(["sensitiveExcept", "folderTrust"] as const)("marks an entry added to the gate %s, which the server calls looser than none", (name) => {
    expect(gateLooser(name, [])).toBe(false);
    expect(gateLooser(name, ["a"])).toBe(true);
    expect(loosens({ setting: `gates.${name}`, before: [], after: ["a"] })).toBe(true);
  });

  it.each(valued)("names a value of %s that the config takes and that is not its default: %j", (key, to) => {
    expect(read(configSchema.parse(setting(key, to)), key)).toEqual(to);
    expect(read(DEFAULTS, key)).not.toBeUndefined();
    expect(read(DEFAULTS, key)).not.toEqual(to);
  });

  it.each(listed)("has a list of the config under %s, where an entry %s loosens", (key) => {
    expect(Array.isArray(read(DEFAULTS, key))).toBe(true);
  });

  it("names a permission mode the config takes, and gives the old keys of a runtime the rule of the new ones", () => {
    const mode = LOOSENS["runtimes.<id>.permissionMode"];
    const to = typeof mode === "object" ? mode.to : undefined;
    expect(read(configSchema.parse(setting("sessions.permissionMode", to)), "sessions.permissionMode")).toBe(to);
    expect(LOOSENS["sessions.permissionMode"]).toEqual(mode);
    expect(LOOSENS["sessions.plugin"]).toEqual({ to: settingHelp("runtimes.claude-code.plugin")?.confirm?.value });
    const unruled = Object.entries(LEGACY_RUNTIME_KEYS).filter(([old]) => !Object.hasOwn(LOOSENS, old));
    expect(unruled.map(([, now]) => ruleKey(now))).toEqual(["runtimes.<id>.command"]);
  });
});
