import { access } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEGACY_RUNTIME_KEYS, PERMISSION_MODES, parseConfig } from "../src/config.js";
import { DEFAULT_SWITCHES, SWITCH_NAMES } from "../src/tracks/registry.js";
import { configFields } from "../src/web/admin.js";
import type { ConfigField } from "../src/web/shared-admin.js";
import { configChangeSigned, SIGNED_SWITCHES } from "../src/web/shared-admin.js";
import { RUNTIME_SETTINGS, type SettingHelp, settingHelp, SETTINGS_HELP, type SettingsHelp } from "../src/web/shared-settings-help.js";
import { MINIMAL_ENTRIES } from "./runtime-names.js";

/**
 * The catalogue checked against the schema, the switches and the signed lists.
 * Each check returns its problems, so a test proves it passes on the real
 * catalogue and fails on a broken one.
 */

const ROOT = join(import.meta.dirname, "..");
/**
 * Keys configFields() does not list one by one: sessions.agents, shown
 * read-only through ELSEWHERE, and the old keys that the claude-code runtime's
 * settings replaced, still read but never set (LEGACY_RUNTIME_KEYS).
 */
const EXTRA_CONFIG_KEYS = ["sessions.agents", ...Object.keys(LEGACY_RUNTIME_KEYS)];

const fields: readonly ConfigField[] = configFields(parseConfig({ timeZone: "UTC" }), {});
const fieldOf = new Map(fields.map((f) => [f.key, f]));
const configKeys = (help: SettingsHelp) => Object.keys(help).filter((k) => !k.startsWith("track."));
const switchKeys = (help: SettingsHelp) => Object.keys(help).filter((k) => k.startsWith("track."));

function missingOrExtraConfig(help: SettingsHelp): string[] {
  const wanted = new Set([...fields.map((f) => f.key), ...EXTRA_CONFIG_KEYS]);
  const have = new Set(configKeys(help));
  return [...[...wanted].filter((k) => !have.has(k)).map((k) => `missing ${k}`), ...[...have].filter((k) => !wanted.has(k)).map((k) => `not in the schema: ${k}`)];
}

function missingOrExtraSwitches(help: SettingsHelp): string[] {
  const wanted = new Set(SWITCH_NAMES.map((n) => `track.${n}`));
  const have = new Set(switchKeys(help));
  return [...[...wanted].filter((k) => !have.has(k)).map((k) => `missing ${k}`), ...[...have].filter((k) => !wanted.has(k)).map((k) => `not a switch: ${k}`)];
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && new Set(a).size === a.length && a.every((v) => b.includes(v));

function badOptions(help: SettingsHelp): string[] {
  const problems: string[] = [];
  const check = (key: string, want: readonly string[] | undefined, entry: SettingHelp) => {
    const got = entry.options?.map((o) => o.value);
    if (want === undefined) return;
    if (got === undefined || !sameSet(got, want)) problems.push(`${key}: options ${JSON.stringify(got)} are not ${JSON.stringify(want)}`);
  };
  for (const [key, entry] of Object.entries(help)) {
    if (key.startsWith("track.")) {
      const name = key.slice("track.".length) as keyof typeof DEFAULT_SWITCHES;
      check(key, typeof DEFAULT_SWITCHES[name] === "boolean" ? ["true", "false"] : undefined, entry);
      continue;
    }
    const field = fieldOf.get(key);
    if (field === undefined) continue;
    check(key, field.choices ?? (field.type === "boolean" ? ["true", "false"] : undefined), entry);
  }
  return problems;
}

function badRisk(help: SettingsHelp): string[] {
  const problems: string[] = [];
  const mustBeHigh = [
    ...fields.filter((f) => configChangeSigned(f.key)).map((f) => f.key),
    ...Object.keys(SIGNED_SWITCHES).map((n) => `track.${n}`),
    "remote.full",
  ];
  for (const key of mustBeHigh) if (help[key]?.risk !== "high") problems.push(`${key} must be high risk`);
  for (const [key, entry] of Object.entries(help)) {
    if (entry.risk === "high" && (entry.confirm?.text ?? "").trim() === "") problems.push(`${key} is high risk without a confirmation`);
  }
  return problems;
}

function badSwitchConfirms(help: SettingsHelp): string[] {
  return Object.entries(SIGNED_SWITCHES)
    .filter(([name, value]) => help[`track.${name}`]?.confirm?.value !== value)
    .map(([name, value]) => `track.${name}: confirm.value must be ${String(value)}`);
}

/** A default as the field holds it (JSON) shown in the sentence: each item of a list, else the value as text. */
function defaultShown(sentence: string, json: string): boolean {
  const value: unknown = JSON.parse(json);
  if (Array.isArray(value)) return value.every((item) => sentence.includes(String(item)));
  return sentence.includes(typeof value === "object" && value !== null ? json : String(value));
}

function badRangesAndDefaults(help: SettingsHelp): string[] {
  const problems: string[] = [];
  for (const key of configKeys(help)) {
    const entry = help[key] as SettingHelp;
    const field = fieldOf.get(key);
    if (field === undefined) continue;
    if (entry.range?.min !== field.min || entry.range?.max !== field.max) problems.push(`${key}: range ${JSON.stringify(entry.range)} is not ${field.min} to ${field.max}`);
    if (key !== "timeZone") {
      if (field.default === undefined) problems.push(`${key}: the field has no default`);
      else if (!defaultShown(entry.default, field.default)) problems.push(`${key}: default "${entry.default}" does not say ${field.default}`);
    }
  }
  for (const name of SWITCH_NAMES) {
    const entry = help[`track.${name}`];
    if (entry === undefined) continue;
    if (!entry.default.includes(String(DEFAULT_SWITCHES[name]))) problems.push(`track.${name}: default "${entry.default}" does not say ${String(DEFAULT_SWITCHES[name])}`);
    const want = name === "readyFloor" ? { min: 0, max: 50 } : undefined;
    if (entry.range?.min !== want?.min || entry.range?.max !== want?.max) problems.push(`track.${name}: range ${JSON.stringify(entry.range)} is not ${JSON.stringify(want)}`);
  }
  return problems;
}

function badRelated(help: SettingsHelp): string[] {
  return Object.entries(help).flatMap(([key, entry]) => entry.related.filter((r) => !Object.hasOwn(help, r)).map((r) => `${key}: related ${r} is not in the catalogue`));
}

async function badSources(help: SettingsHelp): Promise<string[]> {
  const problems: string[] = [];
  for (const [key, entry] of Object.entries(help)) {
    if (!/^src\/[\w./-]+\.ts$/.test(entry.source) || entry.source.includes("..")) {
      problems.push(`${key}: source ${entry.source} is not a file under src/`);
      continue;
    }
    await access(join(ROOT, entry.source)).catch(() => problems.push(`${key}: source ${entry.source} does not exist`));
  }
  return problems;
}

/** A copy of the catalogue with one entry replaced, or removed when `entry` is undefined. */
function withEntry(key: string, entry: SettingHelp | undefined): SettingsHelp {
  const copy: Record<string, SettingHelp> = { ...SETTINGS_HELP };
  if (entry === undefined) delete copy[key];
  else copy[key] = entry;
  return copy;
}
const entry = (key: string): SettingHelp => SETTINGS_HELP[key] as SettingHelp;

describe("settingHelp", () => {
  const raw = { runtimes: { second: { kind: "claude-code" }, cx: { kind: "codex" }, desk: { kind: "local-pi", local: { server: "rec", model: "flint" } }, own: { kind: "codex", localModel: { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3.6:35b", contextTokens: 65_536 } }, oc: MINIMAL_ENTRIES.opencode } };

  it("has a high-risk entry with a question for each setting of any runtime, which names it", async () => {
    const listed = configFields(parseConfig(raw), raw).filter((f) => f.key.startsWith("runtimes.") && !f.key.startsWith("runtimes.claude-code."));
    expect(listed).toHaveLength(9);
    for (const { key, choices, type } of listed) {
      const help = settingHelp(key);
      const id = key.split(".")[1] ?? "";
      expect(help, key).toMatchObject({ risk: "high" });
      for (const text of [help?.title, help?.what, help?.confirm?.text]) expect(text, key).toContain(id);
      expect(help?.options?.map((o) => o.value), key).toEqual(choices === undefined ? (type === "boolean" ? ["true", "false"] : undefined) : [...choices]);
      expect(await badSources({ [key]: help as SettingHelp }), key).toEqual([]);
      expect(help?.related.filter((related) => settingHelp(related) === undefined), key).toEqual([]);
    }
    expect(settingHelp("runtimes.any.plugin")?.confirm?.value).toBe(false);
  });

  it("says of a local model, in its help and before a change, that prompts and code go to its address", () => {
    const help = settingHelp("runtimes.own.localModel");
    expect(help?.what).toContain("The blind pick and helpers on this runtime then send prompts and code to that address");
    expect(help?.what).toContain("A worker can run on it too, as a preview");
    expect(help?.confirm?.text).toContain("The blind pick and helpers on the runtime own will send prompts and code to this address");
    expect(help?.confirm?.text).toContain("A worker on it sends the ticket and the code there too");
  });

  it("says of a provider, in its help and before a change, that the blind pick's text goes there and is billed to the key", () => {
    const help = settingHelp("runtimes.oc.provider");
    for (const text of ["the question goes to that provider", "never the key", "no real OpenCode has run it"]) expect(help?.what).toContain(text);
    expect(help?.confirm?.text).toContain("will go to this provider and is billed to this key");
  });

  it("says for each setting which kinds have it, as the config view lists them", () => {
    const fields = configFields(parseConfig(raw), raw).map((f) => f.key);
    for (const setting of RUNTIME_SETTINGS) {
      const having = Object.entries(raw.runtimes).flatMap(([id, { kind }]) => (fields.includes(`runtimes.${id}.${setting}`) ? [kind] : []));
      const kinds = [...new Set(having)];
      expect(kinds.length, setting).toBeGreaterThan(0);
      const named = [kinds.slice(0, -1).join(", "), ...kinds.slice(-1)].filter((part) => part !== "").join(" or ");
      expect(settingHelp(`runtimes.any.${setting}`)?.what, setting).toContain(`Only a runtime of the kind ${named} has this setting.`);
    }
  });

  it("gives the catalogue's own entry for its keys, and none for what is no setting", () => {
    for (const key of ["runtimes.claude-code.plugin", "maxWorkingSessions", "track.paused"]) expect(settingHelp(key), key).toBe(SETTINGS_HELP[key]);
    for (const key of ["runtimes.second.kind", "runtimes.Second.plugin", "runtimes..plugin", `runtimes.${"x".repeat(33)}.plugin`, "runtimes.second.x.y", "runtimes.second.plugin.x", "runtimes.second", "other.second.plugin", "toString", ""]) {
      expect(settingHelp(key), key).toBeUndefined();
    }
  });
});

describe("settings help catalogue", () => {
  it("has an entry for every config field and sessions.agents, and none the schema lacks", () => {
    expect(missingOrExtraConfig(SETTINGS_HELP)).toEqual([]);
    expect(missingOrExtraConfig(withEntry("maxWorkingSessions", undefined))).toEqual(["missing maxWorkingSessions"]);
    expect(missingOrExtraConfig(withEntry("sessions.agents", undefined))).toEqual(["missing sessions.agents"]);
    expect(missingOrExtraConfig(withEntry("sessions.nope", entry("sessions.claude")))).toEqual(["not in the schema: sessions.nope"]);
  });

  it("has a track.<name> entry for every switch, and no other track. entry", () => {
    expect(missingOrExtraSwitches(SETTINGS_HELP)).toEqual([]);
    expect(missingOrExtraSwitches(withEntry("track.autoMerge", undefined))).toEqual(["missing track.autoMerge"]);
    expect(missingOrExtraSwitches(withEntry("track.nope", entry("track.paused")))).toEqual(["not a switch: track.nope"]);
  });

  it("explains exactly the choices of every enum and list, and true and false for every boolean", () => {
    expect(badOptions(SETTINGS_HELP)).toEqual([]);
    const unavailable = entry("sessions.sandbox.whenUnavailable");
    expect(badOptions(withEntry("sessions.sandbox.whenUnavailable", { ...unavailable, options: unavailable.options?.slice(1) ?? [] }))).toHaveLength(1);
    const scanners = entry("qualityGate.requiredScanners");
    expect(badOptions(withEntry("qualityGate.requiredScanners", { ...scanners, options: [...(scanners.options ?? []), { value: "trivy", text: "x" }] }))).toHaveLength(1);
    const { options: _sandbox, ...sandbox } = entry("sessions.sandbox.enabled");
    expect(badOptions(withEntry("sessions.sandbox.enabled", sandbox))).toHaveLength(1);
    // configFields() lists the claude-code runtime's settings, so badOptions checks their choices too.
    const mode = entry("runtimes.claude-code.permissionMode");
    expect(badOptions(withEntry("runtimes.claude-code.permissionMode", { ...mode, options: mode.options?.slice(1) ?? [] }))).toHaveLength(1);
    expect(entry("runtimes.claude-code.permissionMode").options?.map((o) => o.value)).toEqual([...PERMISSION_MODES]);
    expect(entry("runtimes.claude-code.plugin").options?.map((o) => o.value)).toEqual(["true", "false"]);
    const { options: _merge, ...merge } = entry("track.autoMerge");
    expect(badOptions(withEntry("track.autoMerge", merge))).toHaveLength(1);
  });

  it("marks every signed key, every signed switch and remote.full high risk, each with a confirmation", () => {
    expect(badRisk(SETTINGS_HELP)).toEqual([]);
    expect(badRisk(withEntry("sessions.sandbox.enabled", { ...entry("sessions.sandbox.enabled"), risk: "low" }))).toEqual(["sessions.sandbox.enabled must be high risk"]);
    expect(badRisk(withEntry("remote.full", { ...entry("remote.full"), risk: "low" }))).toEqual(["remote.full must be high risk"]);
    expect(badRisk(withEntry("track.qualityGate", { ...entry("track.qualityGate"), risk: "low" }))).toEqual(["track.qualityGate must be high risk"]);
    const { confirm: _confirm, ...noConfirm } = entry("updates.auto");
    expect(badRisk(withEntry("updates.auto", noConfirm))).toEqual(["updates.auto is high risk without a confirmation"]);
    expect(badRisk(withEntry("updates.auto", { ...entry("updates.auto"), confirm: { text: " " } }))).toEqual(["updates.auto is high risk without a confirmation"]);
  });

  it("asks on each signed switch at exactly the value SIGNED_SWITCHES holds", () => {
    expect(badSwitchConfirms(SETTINGS_HELP)).toEqual([]);
    expect(Object.keys(SIGNED_SWITCHES).sort()).toEqual(["autoMerge", "holdNewDependencies", "qualityGate", "requireBriefReview", "requireSignature", "scenarioBeforeMerge"]);
    const merge = entry("track.autoMerge");
    expect(badSwitchConfirms(withEntry("track.autoMerge", { ...merge, confirm: { value: false, text: merge.confirm?.text ?? "" } }))).toEqual(["track.autoMerge: confirm.value must be true"]);
    // Strict: the text "true" is not the boolean.
    const loose = { ...merge, confirm: { value: "true", text: "x" } } as unknown as SettingHelp;
    expect(badSwitchConfirms(withEntry("track.autoMerge", loose))).toEqual(["track.autoMerge: confirm.value must be true"]);
  });

  it("asks about the sandbox only when it is turned off, and says what each value does where it cannot run", () => {
    expect(entry("sessions.sandbox.enabled").confirm?.value).toBe(false);
    const { value, text } = entry("sessions.sandbox.whenUnavailable").confirm ?? { text: "" };
    expect(value).toBeUndefined();
    expect(text).toContain("guard-only");
    expect(text).toContain("refuse");
  });

  it("asks about the guard only when it is turned off, and about remote access, the full portal and auto update only when turned on", () => {
    expect(entry("runtimes.claude-code.plugin").confirm?.value).toBe(false);
    for (const key of ["remote.enabled", "remote.full", "updates.auto", "selfImprovement.autoMerge", "releaseReminder.versionPullRequest"]) expect(entry(key).confirm?.value, key).toBe(true);
    for (const key of ["runtimes", "runtimes.claude-code.command", "runtimes.claude-code.permissionMode", "selfImprovement.fixes"]) expect(entry(key).confirm?.value, key).toBeUndefined();
  });

  it("asks a question that is true for every value of the command, the runtimes and the triage's fixes", () => {
    const command = entry("runtimes.claude-code.command").confirm?.text;
    expect(command).toContain("Every new session will run the program named here, with your sign-in");
    expect(command).not.toContain("instead of Claude Code");
    expect(entry("runtimes").confirm?.text).toContain("guard");
    expect(entry("selfImprovement.fixes").confirm?.text).toMatch(/\bprs\b.*\bissues\b/);
  });

  it("says, also before the triage's own merges are turned on, that they do nothing while auto update follows the branch", () => {
    for (const text of [entry("selfImprovement.autoMerge").confirm?.text, entry("selfImprovement.autoMerge").what]) {
      expect(text).toContain("It does nothing while updates.auto is on and updates.channel is branch: this machine then installs what is merged by itself");
      expect(text).toContain("Once one of them changes, merges nobody was asked about reach this machine with the next update.");
      expect(text).toContain("only pull requests that change nothing but changelog entries and SPEC.md merge without a question");
    }
  });

  it("says, also before an unsigned answer is let merge, what such an answer rests on and that this machine may install it", () => {
    const { what, confirm, risk } = entry("selfImprovement.requireSignature");
    expect([risk, confirm?.value]).toEqual(["high", false]);
    for (const text of [what, confirm?.text]) {
      expect(text).toMatch(/guard .*the command's own refusal/);
      expect(text).toContain("the triage session that wrote the pull request, which has no OS sandbox");
      expect(text).toContain("A script that writes such an answer straight into Klyro's files passes both");
      expect(text).toContain("While updates.auto is on and updates.channel is branch, this machine installs what such an answer merges.");
    }
    expect(what).toContain("klyro decision answer in a terminal, or on the localhost page while no passkey is registered");
    expect(entry("selfImprovement.autoMerge").default).toContain("needs the passkey while selfImprovement.requireSignature is on");
  });

  it("says, also before the gate of the triage's pull requests is turned off, what then stands between the triage and the branch", () => {
    const { what, confirm, risk } = entry("selfImprovement.qualityGate");
    expect([risk, confirm?.value]).toEqual(["high", false]);
    for (const text of [what, confirm?.text]) {
      expect(text).toMatch(/othing of Klyro (scans|will scan) .*for a secret or reviews? /);
      expect(text).toMatch(/With selfImprovement\.autoMerge on.* in which nothing asks (then )?merges on GitHub's approval and checks alone\./);
      expect(text).toContain("With selfImprovement.requireSignature off as well, only GitHub's approval and checks are left between the triage session, which has no OS sandbox, and the branch.");
    }
  });

  it("asks about the disposable files with a text that is true for every value", () => {
    const files = entry("janitor.disposableIgnored").confirm?.text;
    for (const word of [/whole list/, /on GitHub/]) expect(files).toMatch(word);
  });

  it("says what cve-lite sends out, and what it blocks as a required scanner", () => {
    const { what } = entry("qualityGate.requiredScanners");
    expect(what).toContain("cve-lite sends the names and versions of all packages in a changed lockfile, private ones included, to OSV and npm.");
    expect(what).toContain("As a required scanner it blocks a pull request whose requirements.txt has no exact versions, because it cannot check them.");
  });

  it("names everything the watchdog does, not only its messages", () => {
    for (const key of ["watchdog.autoFix", "watchdog.capPerHour", "watchdog.stopAfter"]) {
      expect(entry(key).what, key).toMatch(/message/);
      expect(entry(key).what, key).toMatch(/restart/);
    }
    for (const key of ["watchdog.autoFix", "watchdog.capPerHour"]) expect(entry(key).what, key).toMatch(/compaction/);
    for (const key of ["watchdog.capPerHour", "watchdog.stopAfter"]) expect(entry(key).units, key).not.toBe("messages");
  });

  it("matches each field's range and default, and each switch's default, with readyFloor from 0 to 50", () => {
    expect(badRangesAndDefaults(SETTINGS_HELP)).toEqual([]);
    expect(entry("track.readyFloor").range).toEqual({ min: 0, max: 50 });
    const most = entry("maxWorkingSessions");
    expect(badRangesAndDefaults(withEntry("maxWorkingSessions", { ...most, range: { min: 1, max: 10 } }))).toHaveLength(1);
    expect(badRangesAndDefaults(withEntry("maxWorkingSessions", { ...most, default: "Four workers." }))).toHaveLength(1);
    const { range: _range, ...noRange } = entry("inbox.port");
    expect(badRangesAndDefaults(withEntry("inbox.port", noRange))).toHaveLength(1);
    expect(badRangesAndDefaults(withEntry("sessions.sandbox.enabled", { ...entry("sessions.sandbox.enabled"), range: { min: 0 } }))).toHaveLength(1);
    expect(badRangesAndDefaults(withEntry("janitor.disposableIgnored", { ...entry("janitor.disposableIgnored"), default: "node_modules and dist." }))).toHaveLength(1);
    expect(badRangesAndDefaults(withEntry("track.autoMerge", { ...entry("track.autoMerge"), default: "On." }))).toHaveLength(1);
    expect(badRangesAndDefaults(withEntry("track.readyFloor", { ...entry("track.readyFloor"), range: { min: 0, max: 20 } }))).toHaveLength(1);
  });

  it("says the runtime's default, not Claude Code's, where a role's runtime decides it", () => {
    expect(SETTINGS_HELP["sessions.worker.model"]?.default).toBe("null: the runtime's own default model.");
    expect(SETTINGS_HELP["sessions.triage.effort"]?.default).toBe("null: the manager's effort is used, or the runtime's default when that is unset too.");
    expect(SETTINGS_HELP["inbox.blindPickModel"]?.default).toBe("null: the blind pick runtime's default model.");
    expect(SETTINGS_HELP["sessions.manager.remoteControl"]?.default).toContain("Claude Code");
  });

  it("names only catalogue keys as related", () => {
    expect(badRelated(SETTINGS_HELP)).toEqual([]);
    expect(badRelated(withEntry("timeZone", { ...entry("timeZone"), related: ["awayHours", "track.nope"] }))).toEqual(["timeZone: related track.nope is not in the catalogue"]);
  });

  it("names a source file that exists under src/ for every entry", async () => {
    expect(await badSources(SETTINGS_HELP)).toEqual([]);
    expect(await badSources(withEntry("timeZone", { ...entry("timeZone"), source: "src/nope.ts" }))).toEqual(["timeZone: source src/nope.ts does not exist"]);
    expect(await badSources(withEntry("timeZone", { ...entry("timeZone"), source: "test/helpers.ts" }))).toEqual(["timeZone: source test/helpers.ts is not a file under src/"]);
  });

  it("gives identity.signIn as on by default, and asks before a change either way", () => {
    const help = entry("identity.signIn");
    expect(help.default).toMatch(/^true\b/);
    expect(help.confirm).toBeDefined();
    expect(help.confirm).not.toHaveProperty("value");
    for (const part of ["any local program", "over Tailscale", "without a sign-in", "klyro identity code"]) expect(help.confirm?.text).toContain(part);
  });

  it("asks about the full portal with what opens, to whom, and what sign-in adds", () => {
    const text = entry("remote.full").confirm?.text ?? "";
    for (const part of [/owner action/, /web terminal/, /Tailscale login/, /While identity\.signIn is on, the device also needs a passkey sign-in; while it is off, it needs none/]) expect(text).toMatch(part);
    expect(text).not.toMatch(/only (the )?Tailscale|no passkey is asked/i);
  });

  it.each<[string, RegExp[]]>([
    ["remote.port", [/set up remote access again/, /keeps its Tailscale address, so no device registers again/, /did not add, or one that was changed, is left as it is/]],
    ["remote.httpsPort", [/klyro remote setup --https-port <port>/, /each device registers its passkey again with a new code/, /removes the old route only when it is still exactly the one Klyro added/]],
  ])("says of %s that a save moves nothing, and how the port comes into use", (key, steps) => {
    const help = entry(key);
    expect(help).toMatchObject({ takesEffect: "remote-setup", source: "src/remote/admin.ts" });
    const text = `${help.what} ${help.when}`;
    for (const part of [/moves nothing by itself/, ...steps]) expect(text).toMatch(part);
    expect(`${text} ${help.confirm?.text}`).not.toMatch(/turn(ing)? off (always )?removes|route is gone/i);
    expect(help.confirm?.text).toMatch(/next set up/);
    expect(help.confirm?.text).toMatch(/changes no route/);
    expect(help.confirm?.text).not.toMatch(/will (listen|be served)/);
  });

  it("says of the web app's port what a change needs, and the way back when the port is taken", () => {
    const { what, when, confirm } = entry("inbox.port");
    for (const part of [/klyro inbox serve restarts/, /new address/, /signs in there again/, /klyro config set inbox\.port/, /terminal/]) expect(`${what} ${when}`).toMatch(part);
    expect(confirm).toBeUndefined();
  });

  it("says where the mapping that Linear needs is set", () => {
    expect(entry("providers.tracker").when).toMatch(/providers\.linear, under Providers in General/);
  });

  it("names no section the Settings page does not have", () => {
    expect(JSON.stringify(SETTINGS_HELP)).not.toMatch(/all settings/i);
    expect(entry("runtimes").when).toMatch(/Safety.*klyro config set runtimes in a terminal/);
  });

  it("says what gates.acceptResults gives up before it is changed", () => {
    expect(SETTINGS_HELP["gates.acceptResults"]).toMatchObject({ risk: "high", takesEffect: "now", related: ["gates.autoMerge", "gates.requireSignature"] });
    expect(SETTINGS_HELP["gates.acceptResults"]?.confirm).toEqual({
      text: "With auto, Klyro closes a ships: none ticket when its result marks every acceptance item PASS, without asking you. The result is posted under your login (a worker's report posts there too), and Klyro does not read it against the brief. Change it?",
    });
  });

  it("says what gates.folderTrust gives up before it is changed", () => {
    const help = SETTINGS_HELP["gates.folderTrust"];
    expect(help).toMatchObject({ risk: "high", takesEffect: "now", source: "src/pipeline/trust.ts", related: ["gates.requireSignature"] });
    for (const part of ["project settings and hooks", "checks each folder and records each use", "Only removing a repository from the list stops it"]) expect(help?.confirm?.text).toContain(part);
    for (const part of ["ask-each-time", "revoked its standing approval", "ran out unanswered"]) expect(help?.what).toContain(part);
    expect(help?.when).toContain("klyro repo-trust revoke does not stop the list");
    for (const text of [help?.what, help?.confirm?.text]) for (const runtime of ["Claude Code", "Codex"]) expect(text).toContain(runtime);
  });

  it("says of a worker on Codex that it is a preview no real Codex has run, where it is offered and before it is set", () => {
    const worker = SETTINGS_HELP["sessions.worker.runtime"];
    const fallback = SETTINGS_HELP.defaultRuntime;
    for (const text of [worker?.when, worker?.confirm?.text, fallback?.what, fallback?.confirm?.text, SETTINGS_HELP.runtimes?.what]) {
      expect(text).toContain("no real Codex has run a worker");
      expect(text).toContain("preview");
    }
    for (const text of [worker?.confirm?.text, fallback?.confirm?.text]) expect(text).toContain("goes to your Codex provider, or to the server of the runtime's localModel.");
    for (const text of [fallback?.what, fallback?.confirm?.text]) expect(text).toContain("runs only the worker's sessions");
    const sandbox = SETTINGS_HELP["sessions.sandbox.whenUnavailable"];
    expect(sandbox?.what).toContain("A worker on Codex CLI never starts without its sandbox");
    expect(sandbox?.options?.find(({ value }) => value === "guard-only")?.text).toContain("A worker on Codex CLI still does not start");
    for (const role of ["manager", "triage"]) expect(JSON.stringify(SETTINGS_HELP[`sessions.${role}.runtime`])).not.toContain("Codex");
  });

  it("says what the preview switch lets happen, before it is turned on, and is named where Codex is set for a worker", () => {
    const KEY = "sessions.worker.allowPreviewRuntime";
    const help = SETTINGS_HELP[KEY];
    expect(help).toMatchObject({ risk: "high", confirm: { value: true }, takesEffect: "next-session" });
    for (const text of [help?.what, help?.confirm?.text]) {
      for (const part of ["Klyro's hooks were never tried on a real Codex", "At each start Klyro checks one call that its hook must refuse", "This shows nothing about another tool or a later call, and this check too was tried on no real Codex", "When a hook does not run, Codex's permission profile holds the worker's commands", "The hooks read only the text of a command, so a script the worker writes may get past them also while they run", "A worker starts only when the check finds none", "passed once on a real Codex", "0.180.0", "one Mac", "no proof for another Mac or version", "never run with a real Codex on Linux", "It does not look up your other Keychain items, a sign-in for another GitHub host, or one that another program such as Git Credential Manager or GitHub Desktop keeps", "If it is wrong, a script the worker writes may merge, approve or make other GitHub calls as you, also while the hooks run"]) {
        expect(text).toContain(part);
      }
    }
    const worker = SETTINGS_HELP["sessions.worker.runtime"];
    const fallback = SETTINGS_HELP.defaultRuntime;
    for (const text of [worker?.when, worker?.confirm?.text, fallback?.what, fallback?.confirm?.text]) expect(text).toContain(KEY);
    for (const from of [worker, fallback]) expect(from?.related).toContain(KEY);
  });

  it("says that a worker on Codex does not use Klyro's egress proxy", () => {
    const help = SETTINGS_HELP["sessions.network.egressProxy"];
    expect(help?.what).toContain("A worker on Codex CLI never uses it");
    expect(help?.options?.find(({ value }) => value === "true")?.text).toContain("A worker on Codex CLI keeps Codex's own");
    expect(help?.confirm?.text).toContain("except on Codex CLI");
  });

  it.each(["sessions.sandbox.enabled", "sessions.sandbox.whenUnavailable"])("names no single runtime's sandbox in the texts of %s", (key) => {
    const help = JSON.stringify(SETTINGS_HELP[key]);
    expect(help).toContain("OS sandbox");
    expect(help).not.toContain("Bash sandbox");
  });

  it("says before the sandbox goes off, or may be missing, that a worker on Codex does not start then", () => {
    const enabled = SETTINGS_HELP["sessions.sandbox.enabled"];
    expect(enabled?.confirm?.text).toContain("A worker on Codex CLI does not start at all while it is off");
    expect(enabled?.options?.find(({ value }) => value === "false")?.text).toContain("A worker on Codex CLI does not start");
    expect(SETTINGS_HELP["sessions.sandbox.whenUnavailable"]?.confirm?.text).toContain("A worker on Codex CLI never starts without its sandbox");
  });

  it.each([
    ["gates.messagePeople", "gates.breakingChanges"],
    ["gates.breakingChanges", "gates.messagePeople"],
  ])("says what %s gives up before it is changed", (key, other) => {
    expect(SETTINGS_HELP[key]).toMatchObject({ risk: "high", takesEffect: "now", related: [other, "gates.requireSignature"] });
    const text = SETTINGS_HELP[key]?.confirm?.text ?? "";
    for (const part of ["a manager goes ahead", "without asking you and without your passkey", "Klyro records the decision, but does not check what the manager then does"]) expect(text).toContain(part);
  });
});
