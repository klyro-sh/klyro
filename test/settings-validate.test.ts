import { describe, expect, it } from "vitest";
import { setConfigValue } from "../src/config.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import { settingsChange } from "../src/web/schemas.js";
import { WEB_CONFIG_KEYS } from "../src/web/shared.js";
import { invalid } from "../web/src/views/settings/validate.js";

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
