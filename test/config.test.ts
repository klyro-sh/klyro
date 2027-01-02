import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ASK_FIRST_GATES,
  ConfigError,
  GATE_NAMES,
  gateLooser,
  GLOBAL_GATE_NAMES,
  getConfigValue,
  loadConfig,
  parseConfig, runtimeEntries,
  providersInUse,
  readUpdateChannel,
  saveConfig,
  setConfigValue,
  triageMergeRulesReader,
} from "../src/config.js";
import { buildProgram } from "../src/cli.js";
import { configFields } from "../src/web/admin.js";
import { READ_ONLY_HELPERS } from "../src/runtimes/catalog.js";
import { configChangeSigned, configStaysOnMac } from "../src/web/shared-admin.js";
import { DEFAULT_SWITCHES } from "../src/tracks/registry.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import { DEFAULT_GUARD_PERCENT, MAX_GUARD_PERCENT } from "../src/github/budget-guard.js";
import { explainSetting, levenshtein, suggestSettings } from "../src/settings-explain.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { runtimeDisplayNames } from "./runtime-names.js";

describe("config", () => {
  it("has identity.signIn on unless the config says false, with no config file too", async () => {
    expect((await loadConfig((await tempPaths()).configFile)).config.identity.signIn).toBe(true);
    for (const [raw, on] of [[{}, true], [{ identity: {} }, true], [{ identity: { signIn: true } }, true], [{ identity: { signIn: false } }, false]] as const) {
      expect(parseConfig(raw).identity.signIn, JSON.stringify(raw)).toBe(on);
    }
  });

  it("defaults github.budgetGuardPercent to 20, takes 0 to 50, and refuses -1, 51 and 20.5", () => {
    expect(parseConfig({}).github.budgetGuardPercent).toBe(20);
    for (const value of [0, 50]) expect(parseConfig({ github: { budgetGuardPercent: value } }).github.budgetGuardPercent).toBe(value);
    for (const value of [-1, 51, 20.5]) expect(() => parseConfig({ github: { budgetGuardPercent: value } }), String(value)).toThrow(ConfigError);
  });

  it("shows the budget guard's default and range in its help as the schema and the hook's fallback hold them", () => {
    const help = SETTINGS_HELP["github.budgetGuardPercent"];
    expect(help?.range).toEqual({ min: 0, max: MAX_GUARD_PERCENT });
    expect(help?.default).toBe(`${DEFAULT_GUARD_PERCENT} percent.`);
    expect(parseConfig({}).github.budgetGuardPercent).toBe(DEFAULT_GUARD_PERCENT);
    expect(() => parseConfig({ github: { budgetGuardPercent: MAX_GUARD_PERCENT + 1 } })).toThrow(ConfigError);
  });

  it("uses defaults when no file exists", async () => {
    const paths = await tempPaths();
    const loaded = await loadConfig(paths.configFile);
    expect(loaded.exists).toBe(false);
    expect(loaded.raw).toEqual({});
    expect(loaded.config.version).toBe(1);
    expect(loaded.config.maxWorkingSessions).toBe(3);
    expect(loaded.config.awayHours).toBeNull();
    expect(loaded.config.github.searchSpacingMs).toBe(2000);
    expect(loaded.config.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("saves only what was set, so defaults such as the time zone stay live", async () => {
    const paths = await tempPaths();
    await saveConfig(paths.configFile, setConfigValue({}, "maxWorkingSessions", "5"));
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({ maxWorkingSessions: 5 });
    const loaded = await loadConfig(paths.configFile);
    expect(loaded.exists).toBe(true);
    expect(loaded.config.maxWorkingSessions).toBe(5);
    expect(loaded.config.github.searchSpacingMs).toBe(2000);
  });

  it("writes owner-only files and tightens an existing config directory", async () => {
    const paths = await tempPaths();
    await mkdir(dirname(paths.configFile), { recursive: true, mode: 0o755 });
    await chmod(dirname(paths.configFile), 0o755);
    await saveConfig(paths.configFile, {});
    expect((await stat(paths.configFile)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(paths.configFile))).mode & 0o777).toBe(0o700);
  });

  it("reports invalid JSON and a non-object file with the file name", async () => {
    const paths = await tempPaths();
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, "{ nope");
    await expect(loadConfig(paths.configFile)).rejects.toThrow(/config\.json: not valid JSON/);
    await writeFile(paths.configFile, "[1]");
    await expect(loadConfig(paths.configFile)).rejects.toThrow(/must hold a JSON object/);
  });

  it("keeps the release reminder off by default, and takes only an owner/repo and 1 to 365 days", () => {
    expect(parseConfig({}).releaseReminder).toEqual({ repo: null, afterDays: 14, versionPullRequest: false });
    for (const good of [{ repo: "o/r" }, { repo: null }, { afterDays: 1 }, { afterDays: 365 }, { versionPullRequest: true }, { versionPullRequest: false }]) expect(parseConfig({ releaseReminder: good }).releaseReminder, JSON.stringify(good)).toMatchObject(good);
    for (const bad of [{ repo: "klyro" }, { repo: "" }, { repo: "o/r/x" }, { repo: "https://github.com/o/r" }, { afterDays: 0 }, { afterDays: 366 }, { afterDays: 1.5 }, { days: 3 }, { versionPullRequest: null }, { versionPullRequest: "true" }, { versionPullRequest: 1 }]) expect(() => parseConfig({ releaseReminder: bad }), JSON.stringify(bad)).toThrow(ConfigError);
  });

  it("takes a positive whole App id or null for github.checksApp.id, and defaults it to null", () => {
    expect(parseConfig({}).github.checksApp.id).toBeNull();
    expect(parseConfig({ github: {} }).github.checksApp.id).toBeNull();
    expect(parseConfig({ github: { checksApp: { id: 123 } } }).github.checksApp.id).toBe(123);
    expect(parseConfig({ github: { checksApp: { id: null } } }).github.checksApp.id).toBeNull();
    expect(() => parseConfig({ github: { checksApp: { id: 15368 } } })).toThrow(/not GitHub Actions' \(15368\)/);
    for (const id of [0, -1, 1.5, "abc"]) expect(() => parseConfig({ github: { checksApp: { id } } }), String(id)).toThrow(ConfigError);
  });

  it("defaults every provider to github, with no repo on its own code host", () => {
    const defaults = { tracker: "github", linear: null, codeHost: "github", repoCodeHosts: {} };
    expect(parseConfig({}).providers).toEqual(defaults);
    expect(parseConfig({ maxWorkingSessions: 2 }).providers).toEqual(defaults);
    expect(providersInUse(parseConfig({}))).toEqual(["github"]);
    expect(providersInUse(parseConfig({ providers: { repoCodeHosts: { "o/a": "github" } } }))).toEqual(["github"]);
  });

  it("requires a team mapping for Linear and keeps GitHub as its code host", () => {
    expect(() => parseConfig({ providers: { tracker: "linear" } })).toThrow("providers.linear with workspace, prefix, team (its UUID) and repo (owner/repo)");
    const linear = { workspace: "example", team: "11111111-1111-4111-8111-111111111111", prefix: "APP", repo: "owner/app" };
    expect(providersInUse(parseConfig({ providers: { tracker: "linear", linear } }))).toEqual(["github", "linear"]);
    expect(() => parseConfig({ providers: { tracker: "linear", linear: { ...linear, workspace: "42" } } })).toThrow("not only digits");
    for (const [field, value] of Object.entries({ workspace: "My Space", prefix: "app", team: "APP", repo: "../other" })) {
      expect(() => parseConfig({ providers: { tracker: "linear", linear: { ...linear, [field]: value } } }, "c.json"), field).toThrow(new RegExp(`^c\\.json: [^]*providers\\.linear\\.${field}`));
    }
  });

  it("refuses a provider Klyro does not have, naming the key", () => {
    const cases: Array<[unknown, string]> = [
      [{ providers: { tracker: "jira" } }, "providers.tracker"],
      [{ providers: { codeHost: "__proto__" } }, "providers.codeHost"],
      [{ providers: { repoCodeHosts: { "o/r": "constructor" } } }, "providers.repoCodeHosts"],
    ];
    for (const [raw, path] of cases) {
      const error = configError(() => parseConfig(raw));
      expect(error.message, path).toContain("must be a provider Klyro has: github");
      expect(error.message, path).toContain(path);
    }
  });

  it("takes only a lowercase owner/repo as a repo's code host key", () => {
    for (const key of ["../x", "O/R", "o", "constructor"]) {
      expect(configError(() => parseConfig({ providers: { repoCodeHosts: { [key]: "github" } } })).message, key).toContain(
        "must be owner/repo in lowercase, such as klyro-sh/klyro",
      );
    }
    for (const key of ["o/r", "klyro-sh/klyro.sh", "a_b/r"]) {
      expect(parseConfig({ providers: { repoCodeHosts: { [key]: "github" } } }).providers.repoCodeHosts).toEqual({ [key]: "github" });
    }
  });

  it("refuses an own __proto__ key anywhere in the config, naming the object that holds it", async () => {
    const cases: Array<[string, string]> = [
      ['{"providers":{"repoCodeHosts":{"__proto__":"github"}}}', 'providers.repoCodeHosts holds a "__proto__" key, which no setting may use'],
      ['{"sessions":{"agents":{"__proto__":"opus"}}}', 'sessions.agents holds a "__proto__" key'],
      ['{"__proto__":{}}', 'config holds a "__proto__" key'],
      ['{"qualityGate":{"requiredScanners":[{"__proto__":1}]}}', 'qualityGate.requiredScanners.0 holds a "__proto__" key'],
    ];
    for (const [text, message] of cases) expect(configError(() => parseConfig(JSON.parse(text))).message, text).toContain(message);
    const paths = await tempPaths();
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, cases[0]?.[0] ?? "");
    const error = await loadConfig(paths.configFile).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message.startsWith(paths.configFile)).toBe(true);
  });

  it("sets the providers with klyro config set, and refuses an unknown provider or a __proto__ repo", () => {
    expect(setConfigValue({}, "providers.repoCodeHosts", '{"o/r":"github"}')).toEqual({ providers: { repoCodeHosts: { "o/r": "github" } } });
    expect(configError(() => setConfigValue({}, "providers.codeHost", "gitlab")).message).toContain("must be a provider Klyro has: github");
    expect(configError(() => setConfigValue({}, "providers.repoCodeHosts", '{"__proto__":"github"}')).message).toContain(
      'providers.repoCodeHosts holds a "__proto__" key',
    );
  });

  it("rejects unknown keys, so a typo is not silently ignored", () => {
    expect(() => parseConfig({ maxWorkingSesions: 4 })).toThrow(ConfigError);
  });

  it("rejects an unknown time zone and a bad away-hours time", () => {
    expect(() => parseConfig({ timeZone: "Mars/Olympus" })).toThrow(/IANA time zone/);
    expect(() => parseConfig({ awayHours: { start: "25:00", end: "07:00" } })).toThrow(/24-hour time/);
  });

  it("sets nested values, creating parents, and parses JSON or text", () => {
    let raw = setConfigValue({}, "github.searchSpacingMs", "500");
    raw = setConfigValue(raw, "timeZone", "Europe/Sofia");
    raw = setConfigValue(raw, "awayHours", '{"start":"23:00","end":"07:00"}');
    expect(raw).toEqual({
      github: { searchSpacingMs: 500 },
      timeZone: "Europe/Sofia",
      awayHours: { start: "23:00", end: "07:00" },
    });
    expect(getConfigValue(parseConfig(raw), "github.searchSpacingMs")).toBe(500);
  });

  it("sets the small worker's model with klyro config set and keeps the worker's other keys", async () => {
    const paths = await tempPaths();
    await saveConfig(paths.configFile, { sessions: { worker: { model: "opus", effort: "high", autoCompactPercent: 80 } } });
    const program = buildProgram({
      env: {},
      paths,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      out: () => {},
      fail: () => {},
      interactive: async () => 0,
      clock: new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "config", "set", "sessions.worker.small.model", "haiku"]);
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({
      sessions: { worker: { model: "opus", effort: "high", autoCompactPercent: 80, small: { model: "haiku" } } },
    });
    expect((await loadConfig(paths.configFile)).config.sessions.worker).toEqual({
      runtime: null, model: "opus", effort: "high", autoCompactPercent: 80, remoteControl: "off", small: { model: "haiku", effort: null }, allowPreviewRuntime: false,
    });
  });

  it("keeps a preview runtime off for the worker until the switch is on, and has it for no other role", () => {
    const KEY = "sessions.worker.allowPreviewRuntime";
    expect(parseConfig({}).sessions.worker.allowPreviewRuntime).toBe(false);
    for (const value of ["true", 1, null]) expect(() => parseConfig({ sessions: { worker: { allowPreviewRuntime: value } } })).toThrow(KEY);
    for (const role of ["manager", "triage"]) expect(() => parseConfig({ sessions: { [role]: { allowPreviewRuntime: true } } })).toThrow("allowPreviewRuntime");
    expect(configChangeSigned(KEY)).toBe(true);
    expect(configStaysOnMac(KEY)).toBe(true);
    // The config loads with the switch off: the start is refused, not the file.
    expect(parseConfig({ runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx" } } }).sessions.worker).toMatchObject({ runtime: "cx", allowPreviewRuntime: false });
  });

  it("sets the preview switch with klyro config set for the owner alone, also through a parent", async () => {
    const paths = await tempPaths();
    const set = async (key: string, value: string, env: Record<string, string>) => {
      const program = buildProgram({ env, paths, run: async () => ({ code: 0, stdout: "", stderr: "" }), out: () => {}, fail: () => {}, interactive: async () => 0, clock: new FakeClock() });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "config", "set", key, value]);
    };
    const calls = [["sessions.worker.allowPreviewRuntime", "true"], ["sessions.worker", '{"allowPreviewRuntime":true}'], ["sessions", '{"worker":{"allowPreviewRuntime":true}}']] as const;
    for (const env of [{ KLYRO_ROLE: "manager" }, { KLYRO_SESSION: "s1" }, { KLYRO_ROLE: "" }]) {
      for (const [key, value] of calls) await expect(set(key, value, env), key).rejects.toThrow("Only the owner lets workers run on a preview runtime");
      await expect(readFile(paths.configFile, "utf8")).rejects.toThrow(/ENOENT/);
    }
    await set(calls[0][0], calls[0][1], {});
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({ sessions: { worker: { allowPreviewRuntime: true } } });
  });

  it("closes old findings after 30 days unless janitor.findingDays says otherwise, from 0 to 365 whole days", () => {
    expect(parseConfig({}).janitor.findingDays).toBe(30);
    for (const days of [0, 365]) expect(parseConfig({ janitor: { findingDays: days } }).janitor.findingDays).toBe(days);
    for (const days of [-1, 366, 1.5]) expect(() => parseConfig({ janitor: { findingDays: days } }), String(days)).toThrow("findingDays");
    expect(parseConfig(setConfigValue({}, "janitor.findingDays", "0")).janitor.findingDays).toBe(0);
  });

  it("sets remote.full with klyro config set, unsigned, and reads false without the key", async () => {
    const paths = await tempPaths();
    expect((await loadConfig(paths.configFile)).config.remote.full).toBe(false);
    let out = "";
    const program = buildProgram({
      env: {},
      paths,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      out: (t) => {
        out += t;
      },
      fail: () => {},
      interactive: async () => 0,
      clock: new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "config", "set", "remote.full", "true"]);
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({ remote: { full: true } });
    out = "";
    await program.parseAsync(["node", "klyro", "config", "get", "remote.full"]);
    expect(out.trim()).toBe("true");
    expect(configChangeSigned("remote.full")).toBe(false);
    expect(configChangeSigned("remote.enabled")).toBe(true);
    expect(configChangeSigned("remote")).toBe(true);
  });

  it("keeps on the Mac exactly the keys that open access, change sign-in, confine a session or choose a runtime", () => {
    const listed = configFields(parseConfig({}), {}).map((f) => f.key);
    expect(listed.filter(configStaysOnMac).sort()).toEqual(
      [
        "remote.enabled",
        "remote.port",
        "remote.login",
        "remote.httpsPort",
        "remote.full",
        "identity.signIn",
        "sessions.sandbox.enabled",
        "sessions.sandbox.whenUnavailable",
        "sessions.sandbox.writable",
        "sessions.network.allow",
        "sessions.network.egressProxy",
        "runtimes",
        "runtimes.claude-code.plugin",
        "runtimes.claude-code.permissionMode",
        "runtimes.claude-code.command",
        "defaultRuntime",
        "sessions.manager.runtime",
        "sessions.worker.runtime",
        "sessions.worker.allowPreviewRuntime",
        "sessions.triage.runtime",
        "sessions.track-author.runtime",
        ...READ_ONLY_HELPERS.map((name) => `sessions.agentRuntimes.${name}`),
        "inbox.blindPickRuntime",
      ].sort(),
    );
    // A parent that holds one, and a key the list does not know yet.
    for (const key of ["sessions", "sessions.agentRuntimes", "sessions.worker", "sessions.sandbox", "sessions.network", "inbox", "remote", "identity", "runtimes.claude-code", "runtimes.second.plugin", "remote.new", "identity.new"]) {
      expect(configStaysOnMac(key), key).toBe(true);
    }
    for (const key of ["gates", ...listed.filter((k) => k.startsWith("gates.")), "gates.madeUp", "sessions.worker.model", "sessions.agents", "sessions.sandboxX", "inbox.port", "remoteX"]) {
      expect(configStaysOnMac(key), key).toBe(false);
    }
  });

  it("explains a setting or a switch with klyro config explain, and suggests keys for an unknown one", async () => {
    const paths = await tempPaths();
    let out = "";
    let failed = 0;
    const program = buildProgram({
      env: {},
      paths,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      out: (t) => {
        out += t;
      },
      fail: () => {
        failed++;
      },
      interactive: async () => 0,
      clock: new FakeClock(),
    });
    program.exitOverride();
    const explain = async (key: string) => {
      out = "";
      failed = 0;
      await program.parseAsync(["node", "klyro", "config", "explain", key]);
      return out;
    };

    const most = await explain("maxWorkingSessions");
    expect(failed).toBe(0);
    expect(most).toContain("maxWorkingSessions: Most workers at once");
    expect(most).toContain("Default: 3 workers.");
    expect(most).toContain("Range: 1 to 20");
    expect(most).toContain("Takes effect: now");

    const guard = await explain("github.budgetGuardPercent");
    expect(failed).toBe(0);
    expect(guard).toContain("github.budgetGuardPercent: Budget guard");
    expect(guard).toContain("Default: 20 percent.");
    expect(guard).toContain("Range: 0 to 50");

    const merge = await explain("track.autoMerge");
    expect(failed).toBe(0);
    expect(merge).toContain("Confirmation (asked when set to true): The clerk will merge this track's approved PRs without asking you. Turn it on?");
    expect(merge).toContain("Risk: high");

    const codeHost = explainSetting("providers.codeHost").text;
    expect(codeHost).toContain("Risk: high");
    expect(codeHost).toContain("Confirmation: Klyro will open, check and merge the changes of every repo not listed per repo on this code host. Change it?");

    const provider = await explain("runtimes.oc.provider");
    expect(failed).toBe(0);
    expect(provider).toContain("runtimes.oc.provider: oc: Provider");
    expect(provider).toContain("will go to this provider and is billed to this key");

    const port = await explain("remote.port");
    expect(failed).toBe(0);
    expect(port).toMatch(/Takes effect: .*remote access is set up.*\(src\/remote\/admin\.ts\)/);
    expect(port).toContain("set up remote access again");

    const nope = await explain("nope");
    expect(failed).toBe(1);
    expect(nope).toBe("Unknown setting: nope\n");

    const typo = await explain("maxWorkingSession");
    expect(failed).toBe(1);
    expect(typo).toBe("Unknown setting: maxWorkingSession\nDid you mean:\n  maxWorkingSessions\n");

    // No key contains it, so the nearest within three edits are offered.
    const near = await explain("timezon");
    expect(near).toContain("Did you mean:\n  timeZone\n");
    // The key is looked up, never read as a path or a prototype key.
    expect(await explain("__proto__")).toBe("Unknown setting: __proto__\n");
    expect(failed).toBe(1);
  });

  it("explains a setting with the whole of its help, and the janitor's switch with what still works while it is off", () => {
    const { what } = SETTINGS_HELP["watchdog.autoFix"]!;
    expect(what.startsWith("Lets the clerk fix a stalled worker itself. ")).toBe(true);
    expect(explainSetting("watchdog.autoFix").text).toContain(what);

    const janitor = explainSetting("janitor.enabled").text;
    expect(janitor).toContain("Nothing is swept; only klyro janitor run --dry-run still works, and shows what it would remove.");
    expect(janitor).not.toContain("klyro janitor run still works");
  });

  it("suggests at most three keys, those containing the text first, else within three edits", () => {
    const keys = ["janitor.enabled", "janitor.docker", "janitor.warnGb", "janitor.intervalMinutes", "timeZone"];
    expect(suggestSettings("JANITOR", keys)).toHaveLength(3);
    expect(suggestSettings("Janitor.Docker", keys)).toEqual(["janitor.docker"]);
    expect(suggestSettings("tmeZon", keys)).toEqual(["timeZone"]);
    expect(suggestSettings("somethingelse", keys)).toEqual([]);
    expect(suggestSettings("", keys)).toEqual([]);
    expect(levenshtein("kitten", "sitting")).toBe(3);
    expect(explainSetting("x", {}).text).toBe("Unknown setting: x\n");
  });

  it("sends a push for each of the four kinds by default, at any hour, and refuses a value that is not true or false", () => {
    expect(parseConfig({}).push).toEqual({ decisions: true, merges: true, questions: true, failedChecks: true, quietHours: false });
    expect(setConfigValue({}, "push.quietHours", "true")).toEqual({ push: { quietHours: true } });
    expect(() => setConfigValue({}, "push.merges", "sometimes")).toThrow(ConfigError);
    expect(() => parseConfig({ push: { sound: true } })).toThrow(ConfigError);
    expect(configChangeSigned("push.decisions")).toBe(false);
  });

  it("defaults the memory digest and validates its settings", () => {
    expect(parseConfig({}).memoryDigest).toEqual({ enabled: true, at: "09:00", minActivity: 3 });
    expect(setConfigValue({}, "memoryDigest.at", "18:30")).toEqual({ memoryDigest: { at: "18:30" } });
    expect(setConfigValue({}, "memoryDigest.minActivity", "5")).toEqual({ memoryDigest: { minActivity: 5 } });
    expect(() => setConfigValue({}, "memoryDigest.at", "25:00")).toThrow("must be a 24-hour time such as 23:00");
    expect(() => setConfigValue({}, "memoryDigest.minActivity", "0")).toThrow(ConfigError);
    expect(() => setConfigValue({}, "memoryDigest.minActivity", "1001")).toThrow(ConfigError);
    expect(configChangeSigned("memoryDigest.minActivity")).toBe(false);
  });

  it("has auto update off, checking every 30 minutes, at least every 10 and at most once a day", async () => {
    const paths = await tempPaths();
    let out = "";
    const program = buildProgram({
      env: {},
      paths,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      out: (t) => {
        out += t;
      },
      fail: () => {},
      interactive: async () => 0,
      clock: new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "config", "get", "updates.intervalMinutes"]);
    expect(out.trim()).toBe("30");
    out = "";
    await program.parseAsync(["node", "klyro", "config", "get", "updates.auto"]);
    expect(out.trim()).toBe("false");
    for (const value of ["9", "1441", "12.5"]) {
      await expect(program.parseAsync(["node", "klyro", "config", "set", "updates.intervalMinutes", value]), value).rejects.toThrow();
    }
    for (const [key, value] of [["releaseReminder.afterDays", "0"], ["releaseReminder.afterDays", "366"], ["releaseReminder.repo", "klyro"]] as const) {
      await expect(program.parseAsync(["node", "klyro", "config", "set", key, value]), `${key} ${value}`).rejects.toThrow();
    }
    await program.parseAsync(["node", "klyro", "config", "set", "releaseReminder.repo", "o/r"]);
    await program.parseAsync(["node", "klyro", "config", "set", "releaseReminder.afterDays", "3"]);
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({ releaseReminder: { repo: "o/r", afterDays: 3 } });
    await program.parseAsync(["node", "klyro", "config", "set", "releaseReminder.repo", "null"]);
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({ releaseReminder: { repo: null, afterDays: 3 } });
    await writeFile(paths.configFile, "{}");
    await program.parseAsync(["node", "klyro", "config", "set", "updates.intervalMinutes", "10"]);
    await program.parseAsync(["node", "klyro", "config", "set", "updates.auto", "true"]);
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({ updates: { intervalMinutes: 10, auto: true } });
    expect(configChangeSigned("updates.auto")).toBe(true);
    expect(configChangeSigned("updates")).toBe(true);
    expect(configChangeSigned("updates.intervalMinutes")).toBe(false);
  });

  it("follows signed releases by default, takes only the two channels, and signs the key", () => {
    expect(parseConfig({}).updates.channel).toBe("release");
    expect(parseConfig({ updates: { auto: true, intervalMinutes: 60 } }).updates.channel).toBe("release");
    for (const channel of ["branch", "release"]) expect(parseConfig({ updates: { channel } }).updates.channel).toBe(channel);
    for (const channel of ["", "releases", "Release", null, true]) expect(() => parseConfig({ updates: { channel } }), String(channel)).toThrow(ConfigError);
    expect(configChangeSigned("updates.channel")).toBe(true);
  });

  it("reads the channel of a config that cannot be read as release, with the reason", async () => {
    const { configDir, configFile } = await tempPaths();
    expect(await readUpdateChannel(configFile)).toEqual({ channel: "release" });
    await mkdir(configDir, { recursive: true });
    for (const [text, channel] of [["{}", "release"], ['{"updates":{"auto":true}}', "release"], ['{"updates":{"channel":"branch"}}', "branch"]] as const) {
      await writeFile(configFile, text);
      expect(await readUpdateChannel(configFile), text).toEqual({ channel });
    }
    await writeFile(configFile, '{"updates":{"channel":"release"}}');
    expect(await readUpdateChannel(configFile)).toEqual({ channel: "release" });
    for (const text of ["{ not json", '{"unknown":1}', '{"updates":{"channel":"branches"}}']) {
      await writeFile(configFile, text);
      expect(await readUpdateChannel(configFile), text).toEqual({ channel: "release", problem: expect.stringContaining(configFile) as string });
    }
  });

  it("refuses keys that are not settings and does not mutate the input", () => {
    const raw = { maxWorkingSessions: 3 };
    expect(() => setConfigValue(raw, "nope", "1")).toThrow(/not a setting/);
    expect(() => setConfigValue(raw, "github.nope", "1")).toThrow(/not a setting/);
    expect(() => setConfigValue(raw, "__proto__.polluted", "1")).toThrow(/not a valid key/);
    expect(() => setConfigValue(raw, "maxWorkingSessions", "0")).toThrow(ConfigError);
    expect(raw).toEqual({ maxWorkingSessions: 3 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("keeps a failed save from replacing the file", async () => {
    const paths = await tempPaths();
    await saveConfig(paths.configFile, { maxWorkingSessions: 4 });
    const before = await readFile(paths.configFile, "utf8");
    await expect(saveConfig(paths.configFile, { maxWorkingSessions: 99 })).rejects.toThrow(ConfigError);
    expect(await readFile(paths.configFile, "utf8")).toBe(before);
  });
});

describe("gates", () => {
  it("default to what the track switches default to", () => {
    const { gates } = parseConfig({});
    expect(gates).toEqual({ autoMerge: false, holdNewDependencies: true, requireSignature: true, acceptResults: "ask", upheldFindings: "fix", sensitiveExcept: [], messagePeople: "ask", breakingChanges: "ask", folderTrust: [] });
    expect(Object.keys(gates).sort()).toEqual([...GATE_NAMES, ...GLOBAL_GATE_NAMES].sort());
    for (const name of GATE_NAMES) {
      expect(gates[name], name).toBe(DEFAULT_SWITCHES[name]);
      expect(gateLooser(name, gates[name]), name).toBe(false);
      expect(gateLooser(name, !gates[name]), name).toBe(true);
    }
  });

  it("are set one by one, to true or false only", () => {
    expect(setConfigValue({}, "gates.autoMerge", "true")).toEqual({ gates: { autoMerge: true } });
    expect(() => setConfigValue({}, "gates.autoMerge", "yes")).toThrow(ConfigError);
    expect(() => setConfigValue({}, "gates.other", "true")).toThrow(ConfigError);
  });

  it("accept results only as ask or auto, and only auto is looser", () => {
    expect(setConfigValue({}, "gates.acceptResults", "auto")).toEqual({ gates: { acceptResults: "auto" } });
    expect(() => setConfigValue({}, "gates.acceptResults", "yes")).toThrow(ConfigError);
    expect(gateLooser("acceptResults", "auto")).toBe(true);
    expect(gateLooser("acceptResults", "ask")).toBe(false);
  });

  it("take what happens to an upheld finding only as fix or ask, and neither is looser", () => {
    for (const value of ["fix", "ask"] as const) {
      expect(setConfigValue({}, "gates.upheldFindings", value)).toEqual({ gates: { upheldFindings: value } });
      expect(gateLooser("upheldFindings", value)).toBe(false);
    }
    expect(() => setConfigValue({}, "gates.upheldFindings", "accept")).toThrow(ConfigError);
  });

  it("take relative globs as sensitive files that need no question, with a repo or without, and any entry is looser", () => {
    expect(setConfigValue({}, "gates.sensitiveExcept", '["src/plugin/**","o/r:build.ts"]')).toEqual({ gates: { sensitiveExcept: ["src/plugin/**", "o/r:build.ts"] } });
    for (const bad of ["/etc", "../x", "o/r:/etc", "o/r:"]) expect(() => setConfigValue({}, "gates.sensitiveExcept", JSON.stringify([bad])), bad).toThrow(ConfigError);
    expect(gateLooser("sensitiveExcept", [])).toBe(false);
    expect(gateLooser("sensitiveExcept", ["build.ts"])).toBe(true);
  });

  it("take repositories in lower case as folderTrust, each once and at most 100, and any entry is looser", () => {
    expect(setConfigValue({}, "gates.folderTrust", '["klyro-sh/klyro"]')).toEqual({ gates: { folderTrust: ["klyro-sh/klyro"] } });
    const names = (n: number) => Array.from({ length: n }, (_, i) => `o/r${i}`);
    expect(parseConfig({ gates: { folderTrust: names(100) } }).gates.folderTrust).toHaveLength(100);
    for (const bad of [["Klyro-sh/klyro"], ["klyro"], ["a/.."], ["a/b", "a/b"], names(101)]) {
      expect(() => setConfigValue({}, "gates.folderTrust", JSON.stringify(bad)), JSON.stringify(bad).slice(0, 40)).toThrow(ConfigError);
    }
    expect(() => parseConfig({ gates: { folderTrust: ["Klyro-sh/klyro"] } })).toThrow("must be owner/repo in lower case");
    expect(() => parseConfig({ gates: { folderTrust: ["a/b", "a/b"] } })).toThrow("lists a repository twice");
    expect(gateLooser("folderTrust", ["a/b"])).toBe(true);
    expect(gateLooser("folderTrust", [])).toBe(false);
  });

  it("let a manager decide only messaging people and breaking changes, each as ask or decide", () => {
    expect(ASK_FIRST_GATES).toEqual({ "message-people": "messagePeople", "breaking-changes": "breakingChanges" });
    for (const name of ["messagePeople", "breakingChanges"] as const) {
      expect(setConfigValue({}, `gates.${name}`, "decide")).toEqual({ gates: { [name]: "decide" } });
      expect(() => setConfigValue({}, `gates.${name}`, "yes"), name).toThrow(ConfigError);
      expect(gateLooser(name, "decide"), name).toBe(true);
      expect(gateLooser(name, "ask"), name).toBe(false);
    }
    for (const name of ["production", "deleteData", "loosenAccess", "merge", "trustFolder"]) {
      expect(() => setConfigValue({}, `gates.${name}`, "decide"), name).toThrow(ConfigError);
    }
  });
});

describe("config against the runtime catalog", () => {
  const load = (sessions: Record<string, unknown>) => parseConfig({ timeZone: "UTC", sessions });

  it("refuses an effort or a helper agent's model claude-code does not list", () => {
    expect(configError(() => load({ worker: { effort: "turbo" } })).message).toContain('sessions.worker.effort: "turbo" is not an effort level of runtime claude-code (low, medium, high, xhigh, max)');
    expect(configError(() => load({ agents: { "klyro-lookup": "gpt" } })).message).toContain('sessions.agents.klyro-lookup: "gpt" is not a model of runtime claude-code (haiku, sonnet, opus, fable)');
  });

  it("takes Codex's effort levels for a worker bound to it, and refuses max, naming them", () => {
    const onCodex = (effort: string) => parseConfig({ runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx", effort } } });
    expect(onCodex("xhigh").sessions.worker.effort).toBe("xhigh");
    expect(() => onCodex("max")).toThrow('sessions.worker.effort: "max" is not an effort level of runtime cx (low, medium, high, xhigh)');
  });

  it("loads what it loaded before: a full model id, and a triage on the manager's effort", () => {
    expect(load({ manager: { model: "claude-opus-5-5" } }).sessions.manager.model).toBe("claude-opus-5-5");
    expect(load({ triage: { effort: null }, manager: { effort: "max" } }).sessions.manager.effort).toBe("max");
    expect(load({ worker: { effort: "xhigh", small: { effort: "low" } }, agents: { "klyro-lookup": "fable" } }).sessions.agents).toEqual({ "klyro-lookup": "fable" });
  });

  it("binds a read-only helper to a configured runtime, clears it with null, and refuses an unknown runtime or another helper", () => {
    const raw = { runtimes: { cc2: { kind: "claude-code" } } };
    const key = "sessions.agentRuntimes.klyro-code-reviewer";
    expect(parseConfig({}).sessions.agentRuntimes).toEqual({ "klyro-brief-reviewer": null, "klyro-code-reviewer": null, "klyro-premise-checker": null, "klyro-security-reviewer": null });
    const bound = setConfigValue(raw, key, "cc2");
    expect(bound).toEqual({ ...raw, sessions: { agentRuntimes: { "klyro-code-reviewer": "cc2" } } });
    expect(parseConfig(setConfigValue(bound, key, "null")).sessions.agentRuntimes["klyro-code-reviewer"]).toBeNull();
    for (const name of READ_ONLY_HELPERS) {
      expect(() => setConfigValue(raw, `sessions.agentRuntimes.${name}`, "cc9")).toThrow(`sessions.agentRuntimes.${name}: unknown runtime "cc9"; configured runtimes: claude-code, cc2`);
    }
    // A runtime that answers one-shot prompts only cannot hold a helper to its tools.
    const oneShot = { runtimes: { pi: { kind: "local-pi", local: { server: "rec", model: "flint" } }, cx: { kind: "codex" } } };
    for (const id of ["pi"]) {
      const refusal = `${key}: runtime ${id} cannot run a helper agent: it lacks tool-limits, file-deny-rules, pre-tool-hook`;
      expect(() => setConfigValue(oneShot, key, id)).toThrow(refusal);
      expect(() => parseConfig({ ...oneShot, sessions: { agentRuntimes: { "klyro-code-reviewer": id } } })).toThrow(refusal);
    }
    // Codex confines a helper itself.
    expect(parseConfig(setConfigValue(oneShot, key, "cx")).sessions.agentRuntimes["klyro-code-reviewer"]).toBe("cx");
    const model = { "klyro-code-reviewer": "gpt-5.5" };
    expect(parseConfig({ ...oneShot, sessions: { agentRuntimes: { "klyro-code-reviewer": "cx" }, agents: model } }).sessions.agents).toEqual(model);
    expect(() => parseConfig({ ...oneShot, sessions: { agents: model } })).toThrow('"gpt-5.5" is not a model of runtime claude-code');
    expect(() => setConfigValue(raw, "sessions.agentRuntimes.klyro-editor", "cc2")).toThrow('"sessions.agentRuntimes.klyro-editor" is not a setting');
    expect(() => parseConfig({ ...raw, sessions: { agentRuntimes: { "klyro-editor": "cc2" } } })).toThrow("klyro-editor");
  });

  it("refuses in the schema a model or effort that could add frontmatter keys", () => {
    for (const sessions of [{ agents: { "klyro-lookup": "opus\ntools: Bash" } }, { worker: { effort: "high\nx" } }, { worker: { small: { effort: "high x" } } }]) {
      expect(configError(() => load(sessions)).message).toContain("must be letters, digits, ., _ or - only");
    }
  });

  it("names no single runtime in klyro --help", () => {
    // test/descriptions.test.ts holds the description's exact words.
    const program = buildProgram();
    expect(program.description()).not.toBe("");
    expect(program.helpInformation().replace(/\s+/g, " ")).toContain(program.description());
    for (const name of runtimeDisplayNames()) expect(program.description()).not.toContain(name);
  });

  it("clears a role's runtime to null with the value the Roles page sends for its empty option", async () => {
    const paths = await tempPaths();
    const raw = { runtimes: { second: { kind: "claude-code" } }, sessions: { worker: { runtime: "second" } } };
    await saveConfig(paths.configFile, setConfigValue(raw, "sessions.worker.runtime", "null"));
    const loaded = await loadConfig(paths.configFile);
    expect(loaded.config.sessions.worker.runtime).toBeNull();
    expect(JSON.parse(await readFile(paths.configFile, "utf8")).sessions.worker.runtime).toBeNull();
  });

  describe("removing a runtime", () => {
    const second = { kind: "claude-code", permissionMode: "plan" };
    const raw = { timeZone: "UTC", runtimes: { first: { kind: "codex" }, second, last: { kind: "claude-code" } } };

    it("deletes that entry and no other", () => {
      expect(setConfigValue(raw, "runtimes.second", "null")).toEqual({ timeZone: "UTC", runtimes: { first: { kind: "codex" }, last: { kind: "claude-code" } } });
      expect(raw.runtimes.second).toBe(second);
    });

    it.each(["other", "toString"])("refuses %s, which is not configured", (id) => {
      for (const config of [raw, {}]) expect(configError(() => setConfigValue(config, `runtimes.${id}`, "null")).message).toContain(`runtimes.${id}: no runtime has this id`);
    });

    it("refuses claude-code, with an entry or without", () => {
      for (const config of [{}, { runtimes: { "claude-code": { kind: "claude-code" } } }]) {
        expect(configError(() => setConfigValue(config, "runtimes.claude-code", "null")).message).toContain("always exists");
      }
    });

    it.each(["defaultRuntime", "sessions.manager.runtime", "sessions.worker.runtime", "sessions.triage.runtime", "sessions.track-author.runtime", "inbox.blindPickRuntime", ...READ_ONLY_HELPERS.map((name) => `sessions.agentRuntimes.${name}`)])(
      "refuses one that %s names",
      (key) => {
        const named = setConfigValue(raw, key, "second");
        expect(configError(() => setConfigValue(named, "runtimes.second", "null")).message).toContain(`runtimes.second: still in use, so it was not removed; first pick another runtime in ${key}`);
      },
    );

    it("names every setting that still uses it", () => {
      const named = setConfigValue(setConfigValue(raw, "defaultRuntime", "second"), "sessions.worker.runtime", "second");
      expect(configError(() => setConfigValue(named, "runtimes.second", "null")).message).toContain("first pick another runtime in defaultRuntime, sessions.worker.runtime");
    });

    it("still stores null for a setting under a runtime", () => {
      expect(setConfigValue(raw, "runtimes.second.permissionMode", "null").runtimes).toEqual({ ...raw.runtimes, second: { kind: "claude-code", permissionMode: null } });
    });

    it("says so in a terminal, where setting an entry still replaces it", async () => {
      const paths = await tempPaths();
      await saveConfig(paths.configFile, raw);
      const run = async (...args: string[]) => {
        const out: string[] = [];
        const program = buildProgram({
          paths,
          env: {},
          out: (text) => void out.push(text),
          fail: () => undefined,
          run: async () => ({ code: 0, stdout: "", stderr: "" }),
          interactive: async () => 0,
          clock: new FakeClock(),
        });
        await program.parseAsync(["node", "klyro", "config", ...args]);
        return out.join("");
      };
      expect(await run("set", "runtimes.second", '{"kind":"codex","command":"/opt/codex"}')).toBe('runtimes.second = {"kind":"codex","command":"/opt/codex"}\n');
      expect(await run("set", "runtimes.second", "null")).toBe("runtimes.second is removed\n");
      expect(JSON.parse(await run("get", "runtimes"))).toEqual({ first: { kind: "codex" }, last: { kind: "claude-code" } });
      expect(await run("set", "runtimes", '{"whole":{"kind":"codex"},"claude-code":{"kind":"claude-code","plugin":false}}')).toMatch(/^runtimes = /);
      expect(JSON.parse(await run("get", "runtimes"))).toEqual({ whole: { kind: "codex" }, "claude-code": { kind: "claude-code", plugin: false } });
      expect(await run("explain", "runtimes.any.plugin")).toContain("runtimes.any.plugin: any: Klyro plugin");
    });
  });

  it("keeps the file byte for byte when a save names a value the catalog refuses", async () => {
    const paths = await tempPaths();
    await saveConfig(paths.configFile, { sessions: { worker: { effort: "high" } } });
    const before = await readFile(paths.configFile);
    await expect(saveConfig(paths.configFile, { sessions: { worker: { effort: "turbo" } } })).rejects.toThrow("is not an effort level of runtime claude-code");
    expect(await readFile(paths.configFile)).toEqual(before);
  });
});

/** The ConfigError `fn` throws; fails the test when it throws nothing or something else. */
function configError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("expected a ConfigError, but nothing was thrown");
}

describe("what decides whether a triage pull request merges without asking, and which answer counts", () => {
  it.each([
    ['{"selfImprovement":{"autoMerge":true},"updates":{"auto":true,"channel":"branch"}}', true, true, true, true, true],
    ['{"selfImprovement":{"autoMerge":true},"updates":{"auto":true}}', true, false, true, true, true],
    ['{"selfImprovement":{"autoMerge":true},"updates":{"auto":true,"channel":"release"}}', true, false, true, true, true],
    ['{"selfImprovement":{"autoMerge":true},"updates":{"auto":false}}', true, false, true, true, true],
    ['{"selfImprovement":{"requireSignature":false}}', false, false, false, true, true],
    ['{"selfImprovement":{"qualityGate":false}}', false, false, true, false, true],
    ["{}", false, false, true, true, true],
    ["{", false, true, true, true, false],
  ])("is read afresh from %s, and strict when it cannot be read", async (text, autoMerge, updatesFromBranch, requireSignature, qualityGate, configRead) => {
    const file = join(await mkdtemp(join(tmpdir(), "klyro-rules-")), "config.json");
    const read = triageMergeRulesReader(file);
    await writeFile(file, "{");
    expect(await read()).toEqual({ autoMerge: false, updatesFromBranch: true, requireSignature: true, qualityGate: true, configRead: false });
    await writeFile(file, text);
    expect(await read()).toEqual({ autoMerge, updatesFromBranch, requireSignature, qualityGate, configRead });
  });

  it("is off and not from the branch with no config file, whose defaults hold", async () => {
    const read = triageMergeRulesReader(join(await mkdtemp(join(tmpdir(), "klyro-rules-")), "config.json"));
    expect(await read()).toEqual({ autoMerge: false, updatesFromBranch: false, requireSignature: true, qualityGate: true, configRead: true });
  });
});

describe("an opencode runtime", () => {
  const PROVIDER = { api: "anthropic", model: "claude-x.1", secret: "opencode-key" };
  const oc = (entry: object = {}, rest: object = {}) => ({ runtimes: { oc: { kind: "opencode", provider: PROVIDER, ...entry } }, ...rest });

  it.each(["anthropic", "openai"])("loads with the api %s, and gives the command its default", (api) => {
    const provider = { ...PROVIDER, api };
    expect(runtimeEntries(parseConfig(oc({ provider }, { inbox: { blindPickRuntime: "oc", blindPickModel: PROVIDER.model } }))).oc).toEqual({ kind: "opencode", command: "opencode", provider });
  });

  it.each(READ_ONLY_HELPERS)("takes %s, with no model of its own or the entry's", (name) => {
    for (const agents of [{}, { [name]: PROVIDER.model }]) {
      expect(parseConfig(oc({}, { sessions: { agentRuntimes: { [name]: "oc" }, agents } })).sessions.agentRuntimes[name]).toBe("oc");
    }
  });

  it("is set with klyro config set, then serves the blind pick, and is not removed while the pick names it", async () => {
    const paths = await tempPaths();
    const set = async (key: string, value: string) => {
      const program = buildProgram({ env: {}, paths, run: async () => ({ code: 0, stdout: "", stderr: "" }), out: () => {}, fail: () => {}, interactive: async () => 0, clock: new FakeClock() });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "config", "set", key, value]);
    };
    await set("runtimes.oc", JSON.stringify({ kind: "opencode", provider: PROVIDER }));
    await set("inbox.blindPickRuntime", "oc");
    expect((await loadConfig(paths.configFile)).config).toMatchObject({ runtimes: { oc: { kind: "opencode", provider: PROVIDER } }, inbox: { blindPickRuntime: "oc" } });
    await expect(set("runtimes.oc", "null")).rejects.toThrow("inbox.blindPickRuntime");
    expect((await loadConfig(paths.configFile)).config.runtimes.oc).toBeDefined();
    await set("inbox.blindPickRuntime", "null");
    await set("runtimes.oc", "null");
    expect((await loadConfig(paths.configFile)).config.runtimes.oc).toBeUndefined();
  });

  it.each<[string, unknown, string]>([
    ["provider on claude-code", { runtimes: { x: { kind: "claude-code", provider: PROVIDER } } }, "runtimes.x.provider: only an opencode runtime takes it"],
    ["provider on codex", { runtimes: { x: { kind: "codex", provider: PROVIDER } } }, "runtimes.x.provider: only an opencode runtime takes it"],
    ["provider on local-pi", { runtimes: { x: { kind: "local-pi", local: { server: "rec", model: "flint" }, provider: PROVIDER } } }, "runtimes.x.provider: only an opencode runtime takes it"],
    ["no provider", { runtimes: { oc: { kind: "opencode" } } }, "runtimes.oc.provider: an opencode runtime needs its api, model and secret"],
    ["permissionMode", oc({ permissionMode: null }), "runtimes.oc.permissionMode: an opencode runtime takes only command and provider"],
    ["plugin", oc({ plugin: false }), "runtimes.oc.plugin: an opencode runtime takes only command and provider"],
    ["local", oc({ local: { server: "rec", model: "flint" } }), "runtimes.oc.local: only a local-pi runtime takes it"],
    ["localModel", oc({ localModel: { baseUrl: "http://127.0.0.1:1/v1", model: "m", contextTokens: 65_536 } }), "runtimes.oc.localModel: only a codex runtime takes it"],
    ["the id claude-code", { runtimes: { "claude-code": { kind: "opencode", provider: PROVIDER } } }, "runtimes.claude-code: this id is Claude Code's; give the opencode runtime another"],
    ["the default runtime", oc({}, { defaultRuntime: "oc" }), "defaultRuntime: oc cannot run sessions"],
    ...["manager", "worker", "triage", "track-author"].map((role): [string, unknown, string] => [`the ${role}`, oc({}, { sessions: { [role]: { runtime: "oc" } } }), `sessions.${role}.runtime: oc cannot run sessions`]),
    ["another blind pick model", oc({}, { inbox: { blindPickRuntime: "oc", blindPickModel: "other" } }), "inbox.blindPickModel: it must match oc's model, claude-x.1, or be null"],
    ["another model for a bound helper", oc({}, { sessions: { agentRuntimes: { "klyro-code-reviewer": "oc" }, agents: { "klyro-code-reviewer": "other" } } }), "sessions.agents.klyro-code-reviewer: it must be unset, since oc runs only its configured model, claude-x.1; run `klyro role set klyro-code-reviewer model default`"],
    ["another api", oc({ provider: { ...PROVIDER, api: "google" } }), "runtimes.oc.provider.api"],
    ["a model with /", oc({ provider: { ...PROVIDER, model: "a/b" } }), "runtimes.oc.provider.model"],
    ["a model with #", oc({ provider: { ...PROVIDER, model: "a#b" } }), "runtimes.oc.provider.model"],
    ["a model with a leading -", oc({ provider: { ...PROVIDER, model: "-a" } }), "runtimes.oc.provider.model"],
    ["a secret with a capital letter", oc({ provider: { ...PROVIDER, secret: "Key" } }), "runtimes.oc.provider.secret"],
    ["a secret of Klyro's own", oc({ provider: { ...PROVIDER, secret: "klyro-push-google" } }), "Names that start with klyro- are Klyro's own secrets"],
    ["an unknown key in provider", oc({ provider: { ...PROVIDER, apiKey: "x" } }), "apiKey"],
  ])("refuses %s, and names the key", (_what, raw, message) => {
    expect(() => parseConfig(raw)).toThrow(message);
  });
});

describe("a codex runtime's localModel", () => {
  const LOCAL = { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3.6:35b", contextTokens: 65_536 };
  const desk = (localModel: unknown = LOCAL, rest: object = {}) => ({ runtimes: { desk: { kind: "codex", localModel } }, ...rest });

  it("loads, and reaches the runtime", () => {
    expect(runtimeEntries(parseConfig(desk())).desk).toEqual({ kind: "codex", command: "codex", localModel: LOCAL });
    expect(runtimeEntries(parseConfig({ runtimes: { desk: { kind: "codex" } } })).desk).toEqual({ kind: "codex", command: "codex" });
    expect(() => parseConfig(desk(LOCAL, { inbox: { blindPickRuntime: "desk" }, sessions: { agentRuntimes: { "klyro-code-reviewer": "desk" } } }))).not.toThrow();
    const plain = { ...LOCAL, model: "tiny" };
    expect(() => parseConfig(desk(plain, { inbox: { blindPickRuntime: "desk", blindPickModel: "tiny" }, sessions: { agentRuntimes: { "klyro-code-reviewer": "desk" }, agents: { "klyro-code-reviewer": "tiny" } } }))).not.toThrow();
  });

  it("still loads as the default runtime with a worker's model set, which only the start refuses", () => {
    expect(parseConfig(desk(LOCAL, { defaultRuntime: "desk", sessions: { worker: { model: "other", small: { model: "other" } } } })).sessions.worker.model).toBe("other");
  });

  const { contextTokens: _left, ...noContext } = LOCAL;
  it.each<[string, unknown, string | RegExp]>([
    ["a claude-code runtime", { runtimes: { x: { kind: "claude-code", localModel: LOCAL } } }, "runtimes.x.localModel: only a codex runtime takes it"],
    ["a local-pi runtime", { runtimes: { x: { kind: "local-pi", local: { server: "rec", model: "flint" }, localModel: LOCAL } } }, "runtimes.x.localModel: only a codex runtime takes it"],
    ["another host", desk({ ...LOCAL, baseUrl: "http://models.example:11434/v1" }), "runtimes.desk.localModel.baseUrl"],
    ["no port", desk({ ...LOCAL, baseUrl: "http://127.0.0.1/v1" }), "runtimes.desk.localModel.baseUrl"],
    ["an unknown key", desk({ ...LOCAL, apiKey: "k" }), "apiKey"],
    ["no contextTokens", desk(noContext), "runtimes.desk.localModel.contextTokens"],
    ["too few tokens", desk({ ...LOCAL, contextTokens: 16_383 }), "runtimes.desk.localModel.contextTokens"],
    ["too many tokens", desk({ ...LOCAL, contextTokens: 272_001 }), "runtimes.desk.localModel.contextTokens"],
    ["a -cloud model", desk({ ...LOCAL, model: "x-cloud" }), /a -cloud model does not run on this machine[^]*runtimes\.desk\.localModel\.model/],
    ["a :cloud model", desk({ ...LOCAL, model: "x:cloud" }), /a -cloud model does not run on this machine[^]*runtimes\.desk\.localModel\.model/],
    ["a model with a quote", desk({ ...LOCAL, model: 'x"y' }), "runtimes.desk.localModel.model"],
    ["another blind pick model", desk(LOCAL, { inbox: { blindPickRuntime: "desk", blindPickModel: "gpt-x" } }), "inbox.blindPickModel: it must match desk's model, qwen3.6:35b"],
    ["another blind pick model on the default runtime", desk(LOCAL, { defaultRuntime: "desk", inbox: { blindPickModel: "gpt-x" } }), "inbox.blindPickModel: it must match desk's model, qwen3.6:35b"],
    ["another model for a bound helper", desk(LOCAL, { sessions: { agentRuntimes: { "klyro-code-reviewer": "desk" }, agents: { "klyro-code-reviewer": "gpt-x" } } }), "sessions.agents.klyro-code-reviewer: it must be unset, since desk runs only its configured model, qwen3.6:35b; run `klyro role set klyro-code-reviewer model default`"],
  ])("refuses %s, and names the key", (_what, raw, message) => {
    expect(() => parseConfig(raw)).toThrow(message);
  });
});
