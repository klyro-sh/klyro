import { describe, expect, it } from "vitest";
import { setConfigValue } from "../src/config.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import { WEB_CONFIG_KEYS } from "../src/web/shared.js";
import { invalid } from "../web/src/views/settings/validate.js";

/** Whether the server stores the value: setConfigValue is what the settings service runs. */
function serverAccepts(key: string, value: string): boolean {
  try {
    setConfigValue({}, key, value);
    return true;
  } catch {
    return false;
  }
}

const NUMBERS = ["0", "1", "2", "05", "20", "21", "50", "100", "101", "-1", "1.5", "1e1", "", "abc"];
const ZONES = ["UTC", "Europe/Sofia", "America/New_York", "Mars/Base", "", "utc+2"];
const HOURS = [
  { start: "23:00", end: "07:00" },
  { start: "00:00", end: "23:59" },
  { start: "24:00", end: "07:00" },
  { start: "7:00", end: "08:00" },
  { start: "23:60", end: "07:00" },
].map((h) => JSON.stringify(h));
const MODELS = ["opus", "claude-opus-5-5", "x".repeat(200), "x".repeat(201), "123", "true", "[1]", '"opus"', "null"];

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
