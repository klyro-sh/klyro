import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getConfigValue, parseConfig, setConfigValue } from "../src/config.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import { settingsChange } from "../src/web/schemas.js";
import { WEB_CONFIG_KEYS } from "../src/web/shared.js";
import { invalid, invalidItem, invalidList } from "../web/src/views/settings/validate.js";

/** Whether the server stores the value: POST /api/settings checks the request, then the settings service runs setConfigValue. */
function serverAccepts(key: string, value: string): boolean {
  if (!settingsChange.safeParse({ kind: "config", key, value }).success) return false;
  try {
    setConfigValue({}, key, value);
    return true;
  } catch {
    return false;
  }
}

const NUMBERS = ["0", "1", "2", "05", "20", "21", "50", "100", "101", "-1", "1.5", "1e1", "", "abc"];
const ZONES = ["UTC", "Europe/Sofia", "America/New_York", "Mars/Base", "", "utc+2"];
// Each time is tried as the start and as the end of the away hours.
const TIMES = ["00:00", "23:59", "24:00", "7:30", "07:60"];
const HOURS = [
  ...TIMES.flatMap((t) => [
    { start: t, end: "07:00" },
    { start: "23:00", end: t },
  ]),
].map((h) => JSON.stringify(h));
const MODELS = ["opus", "claude-opus-5-5", "x".repeat(200), "x".repeat(201), "123", "true", "[1]", '"opus"', '""', "null"];

function samples(key: string): string[] {
  if (SETTINGS_HELP[key]?.range !== undefined) return SETTINGS_HELP[key].default === "none" || key.endsWith(".autoCompactPercent") ? [...NUMBERS, "null"] : NUMBERS;
  if (key === "timeZone") return ZONES;
  if (key === "awayHours") return [...HOURS, "null"];
  if (key.endsWith(".model")) return MODELS;
  return [];
}

describe("the Settings page's checks", () => {
  const checked = WEB_CONFIG_KEYS.filter((key) => samples(key).length > 0);

  it("covers every page key the page validates", () => {
    expect(checked).toEqual(expect.arrayContaining(["maxWorkingSessions", "timeZone", "awayHours", "sessions.worker.model", "sessions.manager.autoCompactPercent"]));
  });

  it.each(checked)("refuse exactly what the server refuses for %s", (key) => {
    const disagree = samples(key).filter((value) => (invalid(key, value) === undefined) !== serverAccepts(key, value));
    expect(disagree).toEqual([]);
  });
});

/** Whether the server's own check stores the value; the admin routes limit it only to 4000 characters. */
function stores(key: string, value: string): boolean {
  try {
    setConfigValue({}, key, value);
    return true;
  } catch {
    return false;
  }
}

describe("the Safety section's checks", () => {
  const items: Record<string, { good: string[]; bad: string[] }> = {
    "sessions.network.allow": { good: ["example.com", "*.example.com", "a.b:8080", "localhost"], bad: ["", "https://example.com", "a b", "*.*.com", "a.com/x", "a.com:", "*"] },
    "github.acceptedBypass": { good: ["o/r", "my-org/my.repo_1"], bad: ["", "o", "o/r/s", "o_x/r", "o/r#1", "/r", "o/"] },
    sensitivePaths: { good: ["deploy/**", "**/*.pem", ".github/x", "..x/y", "x".repeat(200)], bad: ["", "/etc", "./a", "../a", "x".repeat(201)] },
    "gates.sensitiveExcept": {
      good: ["src/plugin/**", ".github/**", "o/r:build.ts", "my-org/my.repo_1:.github/**", "o/r", "x".repeat(200)],
      bad: ["", "/etc", "./a", "../a", "o/r:", "o/r:/etc", "o/r:./a", "o/r:../a", "x".repeat(201)],
    },
  };

  it.each(Object.entries(items))("refuse exactly the items the server refuses for %s", (key, { good, bad }) => {
    for (const item of [...good, ...bad]) {
      expect(invalidItem(key, item) === undefined, item).toBe(good.includes(item));
      expect(stores(key, JSON.stringify([item])), item).toBe(good.includes(item));
    }
  });

  it("refuses a folder that is not absolute or goes up, and has no length limit", () => {
    const refused = "Must be an absolute folder path such as /Users/me/.cache/tool, with no .. in it.";
    for (const item of ["", "cache", "~/cache", "/a/../b", "/a/..", "/.."]) expect(invalidItem("sessions.sandbox.writable", item), item).toBe(refused);
    for (const item of ["/a/..b", "/a b", `/${"x".repeat(300)}`]) {
      expect(invalidItem("sessions.sandbox.writable", item), item).toBeUndefined();
      expect(stores("sessions.sandbox.writable", JSON.stringify([item])), item).toBe(true);
    }
  });

  it("refuses exactly the App ids the server refuses", () => {
    const samples = ["0", "-1", "1.5", "15368", "abc", "null", "123456", "1", "", "true", '"5"', "1e3", "9007199254740991", "9007199254740992"];
    expect(samples.filter((id) => (invalid("github.checksApp.id", id) === undefined) !== stores("github.checksApp.id", id))).toEqual([]);
    expect(invalid("github.checksApp.id", "null")).toBeUndefined();
    expect(invalid("github.checksApp.id", "123456")).toBeUndefined();
    expect(() => setConfigValue({}, "github.checksApp.id", "15368")).toThrow(invalid("github.checksApp.id", "15368"));
  });

  it("accepts only a ruleset the server stores as that same text", () => {
    const key = "qualityGate.semgrepConfig";
    const samples = ["p/default", "p/a b", "auto", "/rules/my.yml", "r/x,y", "", "123", "true", "null", '"x"', "[1]", "{}", "x".repeat(200), "x".repeat(201)];
    const accepted = samples.filter((value) => invalid(key, value) === undefined);
    expect(accepted).toEqual(["p/default", "p/a b", "auto", "/rules/my.yml", "r/x,y", "x".repeat(200)]);
    for (const value of accepted) expect(getConfigValue(parseConfig(setConfigValue({}, key, value)), key)).toBe(value);
  });

  it("accepts only a command that is a name or an absolute path, which the server stores as that same text", () => {
    const key = "runtimes.claude-code.command";
    const long = `/${"x".repeat(199)}`;
    for (const value of ["claude", "claude-next", "/opt/claude", "/opt/my tools/claude", long]) {
      expect(invalid(key, value), value).toBeUndefined();
      expect(setConfigValue({}, key, value).runtimes, value).toEqual({ "claude-code": { kind: "claude-code", command: value } });
    }
    const refused = "Must be a name on PATH, such as claude, or an absolute path, such as /opt/claude.";
    for (const value of ["", "123", "true", "null", '"x"', "bin/claude", "./claude", "~/claude", "claude --x", "-x"]) expect(invalid(key, value), value).toBe(refused);
    expect(invalid(key, `${long}x`)).toBe("At most 200 characters.");
  });

  it("limits a whole list as the server does", () => {
    const json = (length: number) => JSON.stringify(["x".repeat(length - 4)]);
    expect(invalidList("sessions.network.allow", json(4000))).toBeUndefined();
    expect(invalidList("sessions.network.allow", json(4001))).toBe("At most 4000 characters in all.");
    const entries = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => `d${i}`));
    for (const n of [200, 201]) expect(invalidList("sensitivePaths", entries(n)) === undefined, String(n)).toBe(stores("sensitivePaths", entries(n)));
    expect(invalidList("sensitivePaths", entries(201))).toBe("At most 200 entries.");
  });
});

describe("a settings row's styles", () => {
  const css = readFileSync(join(import.meta.dirname, "../web/src/views/settings/settings.css"), "utf8");
  const rules = new Map([...css.matchAll(/^([^{}/]+?) \{([^}]*)\}/gm)].map(([, selector = "", body = ""]) => [selector, body]));

  it.each([".setting-row .pending code", ".setting-row .status"])("breaks long words in %s", (selector) => {
    expect(rules.get(selector)).toContain("overflow-wrap: anywhere;");
  });
});
