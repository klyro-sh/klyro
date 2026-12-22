import { describe, expect, it } from "vitest";
import { SWITCHES, WEB_CONFIG_KEYS } from "../../../../src/web/shared";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { AREAS, areaOf } from "./areas";

describe("settings areas", () => {
  const keys = AREAS.flatMap((area) => [...area.keys] as string[]);

  it("lists only catalogue keys", () => {
    for (const key of keys) expect(SETTINGS_HELP[key], key).toBeDefined();
  });

  it("puts every page key, sessions.agents and each track switch in exactly one area", () => {
    for (const key of [...WEB_CONFIG_KEYS, "sessions.agents", ...SWITCHES.map((name) => `track.${name}`)]) {
      expect(keys.filter((k) => k === key), key).toHaveLength(1);
    }
  });

  it("names the area of a key, and none for a key no area shows", () => {
    expect(areaOf("track.autoMerge")).toBe("tracks");
    expect(areaOf("maxWorkingSessions")).toBe("general");
    expect(areaOf("sessions.agents")).toBe("roles");
    expect(areaOf("janitor.enabled")).toBeUndefined();
  });
});
