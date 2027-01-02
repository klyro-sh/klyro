import { describe, expect, it } from "vitest";
import { SWITCHES, WEB_CONFIG_KEYS } from "../../../../src/web/shared";
import { configChangeSigned } from "../../../../src/web/shared-admin";
import { type SettingHelp, SETTINGS_HELP, type SettingsHelp } from "../../../../src/web/shared-settings-help";
import { ACCESS_GROUPS, areaOf, AREAS, GENERAL_GROUPS, searchSettings, type SettingGroup, settingHref, SHOWN_ONLY, withRuntimes } from "./areas";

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

  it("puts the runtime of each read-only helper in Roles", () => {
    expect(keys.filter((key) => key.startsWith("sessions.agentRuntimes."))).toEqual(["brief-reviewer", "code-reviewer", "premise-checker", "security-reviewer"].map((name) => `sessions.agentRuntimes.klyro-${name}`));
    expect(areaOf("sessions.agentRuntimes.klyro-code-reviewer")).toBe("roles");
  });

  it("holds exactly the twenty-two signed keys of Safety", () => {
    const safety: readonly string[] = AREAS.find((area) => area.id === "safety")?.keys ?? [];
    expect(safety).toEqual([
      "sessions.sandbox.enabled",
      "sessions.sandbox.whenUnavailable",
      "sessions.sandbox.writable",
      "sessions.network.allow",
      "sessions.network.egressProxy",
      "runtimes.claude-code.plugin",
      "runtimes.claude-code.permissionMode",
      "runtimes.claude-code.command",
      "gates.autoMerge",
      "gates.holdNewDependencies",
      "gates.requireSignature",
      "gates.acceptResults",
      "gates.upheldFindings",
      "gates.messagePeople",
      "gates.breakingChanges",
      "gates.folderTrust",
      "qualityGate.requiredScanners",
      "qualityGate.semgrepConfig",
      "github.checksApp.id",
      "sensitivePaths",
      "gates.sensitiveExcept",
      "github.acceptedBypass",
    ]);
    expect(safety.filter((key) => !configChangeSigned(key))).toEqual([]);
    for (const key of safety) expect(settingHref(key)).toBe(`/settings?setting=${key}`);
  });

  it("holds exactly the keys of Housekeeping, the daily triage's last, and which of them are signed", () => {
    const keysOf = (id: string): readonly string[] => AREAS.find((area) => area.id === id)?.keys ?? [];
    expect(keysOf("housekeeping")).toEqual([
      "janitor.enabled",
      "janitor.intervalMinutes",
      "janitor.docker",
      "janitor.disposableIgnored",
      "janitor.reportKeptAfterDays",
      "janitor.warnGb",
      "janitor.findingDays",
      "memoryDigest.enabled",
      "memoryDigest.at",
      "memoryDigest.minActivity",
      "snapshots.dir",
      "snapshots.keepDays",
      "updates.channel",
      "updates.auto",
      "updates.intervalMinutes",
      "releaseReminder.repo",
      "releaseReminder.afterDays",
      "releaseReminder.versionPullRequest",
      "lookout.enabled",
      "watchdog.autoFix",
      "watchdog.thresholdMinutes",
      "watchdog.capPerHour",
      "watchdog.stopAfter",
      "github.budgetGuardPercent",
      "github.searchSpacingMs",
      "selfImprovement.enabled",
      "selfImprovement.triageStopAfter",
      "selfImprovement.fixes",
      "selfImprovement.autoMerge",
      "selfImprovement.requireSignature",
      "selfImprovement.qualityGate",
      "selfImprovement.repo",
    ]);
    expect(keysOf("housekeeping").filter(configChangeSigned)).toEqual([
      "janitor.disposableIgnored",
      "updates.channel",
      "updates.auto",
      "releaseReminder.versionPullRequest",
      "selfImprovement.fixes",
      "selfImprovement.autoMerge",
      "selfImprovement.requireSignature",
      "selfImprovement.qualityGate",
      "selfImprovement.repo",
    ]);
  });

  it("holds the seven keys of Access, and the ten of General's config groups after its own three", () => {
    const keysOf = (id: string): readonly string[] => AREAS.find((area) => area.id === id)?.keys ?? [];
    expect(keysOf("access")).toEqual(["remote.enabled", "remote.login", "remote.full", "remote.port", "remote.httpsPort", "inbox.port", "identity.signIn"]);
    expect(keysOf("general")).toEqual(["maxWorkingSessions", "timeZone", "awayHours", "runner.intervalMinutes", "providers.tracker", "providers.linear", "providers.codeHost", "providers.repoCodeHosts", "push.decisions", "push.merges", "push.questions", "push.failedChecks", "push.quietHours"]);
    for (const key of [...keysOf("access"), ...keysOf("general")]) expect(settingHref(key)).toBe(`/settings?setting=${key}`);
  });

  it("only shows these three, each in the group that names it", () => {
    expect([...SHOWN_ONLY.keys()]).toEqual(["providers.codeHost", "remote.enabled", "remote.login"]);
    for (const group of [...ACCESS_GROUPS, ...GENERAL_GROUPS] as readonly SettingGroup[]) for (const key of Object.keys(group.shown ?? {})) expect(group.keys).toContain(key);
  });

  it("puts no key in two areas", () => {
    expect(keys.filter((key, i) => keys.indexOf(key) !== i)).toEqual([]);
  });

  it("names the area of a key, and none for a key no area shows", () => {
    expect(areaOf("track.autoMerge")).toBe("tracks");
    expect(areaOf("maxWorkingSessions")).toBe("general");
    expect(areaOf("sessions.agents")).toBe("roles");
    expect(areaOf("janitor.enabled")).toBe("housekeeping");
    expect(areaOf("selfImprovement.track")).toBeUndefined();
    expect(areaOf("inbox.port")).toBe("access");
    for (const key of ["runtimes", "runtimes.second", "runtimes.second.kind", "runtimes.Bad.plugin", "runtimes.second.plugin.x"]) expect(areaOf(key), key).toBeUndefined();
    for (const setting of ["plugin", "permissionMode", "command", "local"]) {
      expect(areaOf(`runtimes.second.${setting}`), setting).toBe("safety");
      expect(settingHref(`runtimes.second.${setting}`)).toBe(`/settings?setting=runtimes.second.${setting}`);
    }
    expect(areaOf("defaultRuntime")).toBe("roles");
    expect(areaOf("inbox.blindPickModel")).toBe("roles");
  });
});

describe("settingHref", () => {
  it("names the setting and its scope, encoded, and General's part Config file for a key with no area", () => {
    expect(settingHref("track.autoMerge", "o/r#1")).toBe("/settings?setting=track.autoMerge&in=o%2Fr%231");
    expect(settingHref("sessions.network.allow")).toBe("/settings?setting=sessions.network.allow");
    expect(settingHref("runtimes.claude-code.plugin")).toBe("/settings?setting=runtimes.claude-code.plugin");
    expect(settingHref("sessions.agentRuntimes.klyro-code-reviewer")).toBe("/settings?setting=sessions.agentRuntimes.klyro-code-reviewer");
    expect(settingHref("maxWorkingSessions")).toBe("/settings?setting=maxWorkingSessions");
    expect(settingHref("janitor.enabled")).toBe("/settings?setting=janitor.enabled");
    expect(settingHref("providers.linear")).toBe("/settings?setting=providers.linear");
    expect(settingHref("runtimes")).toBe("/settings?section=advanced");
  });
});

describe("searchSettings", () => {
  const entry = (title: string, what: string, when: string): SettingHelp => ({ title, what, when, default: "Off.", risk: "low", takesEffect: "now", source: "src/x.ts", related: [] });
  // Not in alphabetical order, so a sorted answer would show.
  const help: SettingsHelp = {
    "kitchen.oven": entry("Oven heat", "How hot the bread bakes.", "Raise it for a darker crust."),
    "garden.hose": entry("Hose", "Waters the plants.", "Turn it off in the rain."),
    "attic.fan": entry("Fan", "Cools the bread store.", "Raise it in summer."),
  };

  it("matches every word in any case, spacing and order", () => {
    for (const query of ["oven heat", "heat oven", "  HEAT\t Oven "]) expect(searchSettings(query, help), query).toEqual(["kitchen.oven"]);
  });

  it("looks in the key, the title, what and when, each word in any of them", () => {
    for (const query of ["kitchen", "heat", "bakes", "crust", "kitchen heat bakes crust"]) expect(searchSettings(query, help), query).toEqual(["kitchen.oven"]);
  });

  it("needs every word, all in the same entry", () => {
    expect(searchSettings("oven heat zzzz", help)).toEqual([]);
    expect(searchSettings("oven hose", help)).toEqual([]);
  });

  it("finds nothing for no words", () => {
    for (const query of ["", "   "]) expect(searchSettings(query, help), JSON.stringify(query)).toEqual([]);
  });

  it("answers in the catalogue's order", () => {
    expect(searchSettings("bread", help)).toEqual(["kitchen.oven", "attic.fan"]);
  });

  it("finds the settings of the runtimes that are configured, and no other's", () => {
    const fields = ["runtimes", "runtimes.claude-code.command", "runtimes.second.command", "runtimes.cx.command"].map((key) => ({ key }));
    const found = searchSettings("command", withRuntimes(fields)).filter((key) => /^runtimes\..*command$/.test(key));
    expect(found).toEqual(["runtimes.claude-code.command", "runtimes.second.command", "runtimes.cx.command"]);
    expect(searchSettings("second command", withRuntimes(fields))).toContain("runtimes.second.command");
    expect(withRuntimes([])).toEqual(SETTINGS_HELP);
  });

  it("searches the settings catalogue when given none", () => {
    const [word = ""] = SETTINGS_HELP["track.autoMerge"]!.title.split(" ");
    expect(searchSettings(word)).toContain("track.autoMerge");
  });
});
