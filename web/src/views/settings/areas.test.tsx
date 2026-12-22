import { describe, expect, it } from "vitest";
import { SWITCHES, WEB_CONFIG_KEYS } from "../../../../src/web/shared";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { AREAS, areaOf, searchSettings, settingHref } from "./areas";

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

describe("settingHref", () => {
  it("names the setting and its scope, encoded, and All settings for a key with no area", () => {
    expect(settingHref("track.autoMerge", "o/r#1")).toBe("/settings?setting=track.autoMerge&in=o%2Fr%231");
    expect(settingHref("maxWorkingSessions")).toBe("/settings?setting=maxWorkingSessions");
    expect(settingHref("janitor.enabled")).toBe("/settings?section=advanced");
  });
});

describe("searchSettings", () => {
  it("matches every word in any case, spacing and order", () => {
    expect(searchSettings("merge asking")).toContain("track.autoMerge");
    expect(searchSettings("  ASKING Merge ")).toContain("track.autoMerge");
  });

  it("lets each word match in another field, and needs all of them", () => {
    const { title, what, when } = SETTINGS_HELP["track.autoMerge"]!;
    expect([title, what, when].map((text) => ["auto", "clerk", "trust"].filter((word) => text.toLowerCase().includes(word)))).toEqual([["auto"], ["clerk"], ["trust"]]);
    expect(searchSettings("auto clerk trust")).toContain("track.autoMerge");
    expect(searchSettings("auto clerk zzzz")).toEqual([]);
  });

  it("finds nothing for no words or an unknown one", () => {
    for (const query of ["", "   ", "zzzz"]) expect(searchSettings(query), JSON.stringify(query)).toEqual([]);
  });

  it("answers in the catalogue's order", () => {
    const hits = searchSettings("merge");
    expect(hits.length).toBeGreaterThan(1);
    expect(hits).toEqual(Object.keys(SETTINGS_HELP).filter((key) => hits.includes(key)));
  });
});
