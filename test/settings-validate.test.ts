import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getConfigValue, parseConfig, setConfigValue } from "../src/config.js";
import { configFields } from "../src/web/admin.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import { settingsChange } from "../src/web/schemas.js";
import { WEB_CONFIG_KEYS } from "../src/web/shared.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { LOCAL_PI_SETTINGS } from "../src/runtimes/local-pi/settings.js";
import { ACCESS_GROUPS, areaOf, GENERAL_GROUPS, HOUSEKEEPING_GROUPS, namesRuntime, WITHOUT_ROW } from "../web/src/views/settings/areas.js";
import { invalid, invalidItem, invalidList, invalidLocal, invalidMapping, invalidProvider, invalidRuntimeId, LOCAL_SERVERS, localValue, mappingValue, PROVIDER_APIS, type ProviderDraft, RUNTIME_PROGRAMS } from "../web/src/views/settings/validate.js";
import { MINIMAL_ENTRIES } from "./runtime-names.js";

const FIELDS = new Map(configFields(parseConfig({ timeZone: "UTC" }), {}).map((field) => [field.key, field]));

/** The page's check of a value, told what the server's own field list says of the setting, as a row tells it. */
function check(key: string, value: string): string | undefined {
  const field = FIELDS.get(key);
  if (field === undefined) throw new Error(`no config field ${key}`);
  return invalid(key, value, { nullable: field.nullable, fraction: field.type === "number" });
}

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
  if (SETTINGS_HELP[key]?.range !== undefined) return [...NUMBERS, "null"];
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
    const disagree = samples(key).filter((value) => (check(key, value) === undefined) !== serverAccepts(key, value));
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
    "gates.folderTrust": { good: ["o/r", "my-org/my.repo_1"], bad: ["", "O/r", "o/R", "o", "o/r/s", "o/.", "o/..", "o_x/r", "o/r#1", "/r", "o/"] },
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
    expect(samples.filter((id) => (check("github.checksApp.id", id) === undefined) !== stores("github.checksApp.id", id))).toEqual([]);
    expect(check("github.checksApp.id", "null")).toBeUndefined();
    expect(check("github.checksApp.id", "123456")).toBeUndefined();
    expect(() => setConfigValue({}, "github.checksApp.id", "15368")).toThrow(check("github.checksApp.id", "15368"));
  });

  it("accepts only a ruleset the server stores as that same text", () => {
    const key = "qualityGate.semgrepConfig";
    const samples = ["p/default", "p/a b", "auto", "/rules/my.yml", "r/x,y", "", "123", "true", "null", '"x"', "[1]", "{}", "x".repeat(200), "x".repeat(201)];
    const accepted = samples.filter((value) => check(key, value) === undefined);
    expect(accepted).toEqual(["p/default", "p/a b", "auto", "/rules/my.yml", "r/x,y", "x".repeat(200)]);
    for (const value of accepted) expect(getConfigValue(parseConfig(setConfigValue({}, key, value)), key)).toBe(value);
  });

  it("accepts only a command that is a name or an absolute path, which the server stores as that same text", () => {
    const key = "runtimes.claude-code.command";
    const long = `/${"x".repeat(199)}`;
    for (const value of ["claude", "claude-next", "/opt/claude", "/opt/my tools/claude", long]) {
      expect(check(key, value), value).toBeUndefined();
      expect(setConfigValue({}, key, value).runtimes, value).toEqual({ "claude-code": { kind: "claude-code", command: value } });
    }
    const refused = "Must be a name on PATH, such as claude, or an absolute path, such as /opt/claude.";
    for (const value of ["", "123", "true", "null", '"x"', "bin/claude", "./claude", "~/claude", "claude --x", "-x"]) expect(check(key, value), value).toBe(refused);
    expect(check(key, `${long}x`)).toBe("At most 200 characters.");
  });

  it("limits a whole list as the server does", () => {
    const json = (length: number) => JSON.stringify(["x".repeat(length - 4)]);
    expect(invalidList("sessions.network.allow", json(4000))).toBeUndefined();
    expect(invalidList("sessions.network.allow", json(4001))).toBe("At most 4000 characters in all.");
    const entries = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => `d${i}`));
    for (const n of [200, 201]) expect(invalidList("sensitivePaths", entries(n)) === undefined, String(n)).toBe(stores("sensitivePaths", entries(n)));
    expect(invalidList("sensitivePaths", entries(201))).toBe("At most 200 entries.");
    const repos = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => `o/r${i}`));
    for (const value of [repos(0), repos(100), repos(101), '["o/r","o/r"]', '["o/r","o/s"]']) expect(invalidList("gates.folderTrust", value) === undefined, value).toBe(stores("gates.folderTrust", value));
    expect(invalidList("gates.folderTrust", repos(101))).toBe("At most 100 repositories.");
    expect(invalidList("gates.folderTrust", '["o/r","o/r"]')).toBe("Lists a repository twice.");
  });
});

describe("the checks of the sections built on the config view", () => {
  const texts: Record<string, { good: string[]; bad: string[] }> = {
    "selfImprovement.repo": { good: ["klyro-sh/klyro", "o/my.repo_1"], bad: ["", "o", "o/r/s", "o_x/r", "o/r#1", "/r", "o/", "null", "123"] },
    "memoryDigest.at": { good: ["00:00", "09:00", "23:59"], bad: ["", "24:00", "9:00", "07:60", "null", "0900"] },
    "releaseReminder.repo": { good: ["klyro-sh/klyro", "o/my.repo_1", "null"], bad: ["", "o", "o/r/s", "o_x/r", "o/r#1", "/r", "o/", "123"] },
    "snapshots.dir": { good: ["/backups", "/a b/c", `/${"x".repeat(299)}`, "null"], bad: ["", "backups", "~/backups", "./x", "123"] },
    "janitor.warnGb": { good: ["1", "2.5", "10000"], bad: ["0.5", "10001", "", "abc", "null", "-1"] },
    "github.checksApp.id": { good: ["null"], bad: [] },
    ...Object.fromEntries(["manager", "worker", "triage"].map((role) => [`sessions.${role}.autoCompactPercent`, { good: ["null"], bad: ["1.5"] }])),
  };
  const numbers = [...HOUSEKEEPING_GROUPS, ...ACCESS_GROUPS, ...GENERAL_GROUPS]
    .flatMap((group): readonly string[] => group.keys)
    .filter((key) => SETTINGS_HELP[key]?.range !== undefined && FIELDS.get(key)?.type === "integer");

  it.each(Object.entries(texts))("refuse exactly what the server refuses for %s", (key, { good, bad }) => {
    for (const value of [...good, ...bad]) {
      expect(check(key, value) === undefined, value).toBe(good.includes(value));
      expect(stores(key, value), value).toBe(good.includes(value));
    }
  });

  it("covers each whole-number key", () => {
    expect(numbers).toHaveLength(17);
    expect(numbers).toEqual(expect.arrayContaining(["remote.port", "remote.httpsPort", "inbox.port", "runner.intervalMinutes"]));
  });

  it("leave the providers to the server, which refuses an unknown id and Linear with no mapping", () => {
    for (const key of ["providers.tracker", "providers.codeHost"]) {
      expect(stores(key, "github"), key).toBe(true);
      expect(stores(key, "nonsense"), key).toBe(false);
    }
    expect(stores("providers.repoCodeHosts", '{"o/r":"github"}')).toBe(true);
    expect(stores("providers.repoCodeHosts", '{"o/r":"nonsense"}')).toBe(false);
    expect(() => setConfigValue({}, "providers.tracker", "linear")).toThrow("providers.linear with workspace, prefix, team");
    // The page offers exactly the choices the server lists.
    expect(FIELDS.get("providers.tracker")?.choices).toEqual(["github", "linear"]);
    expect(FIELDS.get("providers.codeHost")?.choices).toEqual(["github"]);
  });

  it("refuse exactly the repos the server refuses for providers.repoCodeHosts", () => {
    const good = ["o/r", "my-org/my.repo_1", "o_x/r", "o/.."];
    for (const repo of [...good, "", "o", "O/r", "o/R", "o/r/s", "/r", "o/", "o/r#1", "o r/x", "o/r\u0007", "o/r\n", "<img src=x>"]) {
      expect(invalidItem("providers.repoCodeHosts", repo) === undefined, repo).toBe(good.includes(repo));
      expect(stores("providers.repoCodeHosts", JSON.stringify({ [repo]: "github" })), repo).toBe(good.includes(repo));
    }
  });

  it("are told that snapshots.dir is a text that can be unset", () => {
    expect(FIELDS.get("snapshots.dir")).toMatchObject({ type: "string", nullable: true });
  });

  it("have a control for every key: the server lists none of them as an object", () => {
    const keys = HOUSEKEEPING_GROUPS.flatMap((group): readonly string[] => group.keys);
    expect(keys).toHaveLength(32);
    expect(keys.filter((key) => (FIELDS.get(key)?.type ?? "object") === "object")).toEqual([]);
  });

  it("refuses null and a fraction for a range when the row says nothing of its type", () => {
    for (const key of ["janitor.warnGb", "sessions.worker.autoCompactPercent"]) {
      for (const value of ["null", "50.5"]) expect(invalid(key, value), `${key} ${value}`).toMatch(/^Must be a whole number from /);
      expect(invalid(key, "50"), key).toBeUndefined();
    }
  });

  it.each(numbers)("refuse exactly the numbers the server refuses for %s", (key) => {
    const { min = 0, max = 0 } = SETTINGS_HELP[key]?.range ?? {};
    const samples = [min - 1, min, min + 0.5, max, max + 1].map(String).concat("null", "", "abc", "05");
    expect(samples.filter((value) => (check(key, value) === undefined) !== stores(key, value))).toEqual([]);
    expect(samples.filter((value) => check(key, value) === undefined)).toEqual([String(min), String(max)]);
  });
});

describe("the check of an opencode runtime's provider", () => {
  const PROVIDER: ProviderDraft = { api: "anthropic", model: "m-1", secret: "opencode-key" };
  const accepts = (provider: object) => stores("runtimes.oc", JSON.stringify({ kind: "opencode", provider }));

  it("offers exactly the providers the server takes", () => {
    for (const api of PROVIDER_APIS) expect(accepts({ ...PROVIDER, api }), api).toBe(true);
    expect(accepts({ ...PROVIDER, api: "google" })).toBe(false);
  });

  it.each([
    ["model", ["m-1", "a.b_c"], ["a/b", "a#b", "-a", ""]],
    ["secret", ["opencode-key", "x".repeat(63)], ["Key", "1key", "klyro-x", "x".repeat(64), ""]],
  ] as const)("refuses exactly what the server refuses for the %s", (part, good, bad) => {
    for (const value of [...good, ...bad]) {
      const draft = { ...PROVIDER, [part]: value };
      expect(Object.keys(invalidProvider(draft)), value).toEqual(good.some((g) => g === value) ? [] : [part]);
      expect(accepts(draft), value).toBe(good.some((g) => g === value));
    }
  });

  it("refuses a model and a name that start as an API key does, which the server would take as a model", () => {
    const text = "This looks like an API key. Store it with klyro secret set <name>.";
    const pasted = "sk-made-up";
    expect(accepts({ ...PROVIDER, model: pasted })).toBe(true);
    expect(invalidProvider({ ...PROVIDER, model: ` ${pasted}`, secret: `${pasted} ` })).toEqual({ model: text, secret: text });
    expect(invalidProvider({ ...PROVIDER, model: "ask-1", secret: "task-x" })).toEqual({});
  });
});

describe("the check of the Linear mapping", () => {
  const MAPPING = { workspace: "acme", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "o/r" };
  const samples = {
    workspace: { good: ["acme", "acme-2", "4you"], bad: ["", "42", "Acme", "a b", "a_b", "<img src=x>"] },
    prefix: { good: ["APP", "A2"], bad: ["", "app", "2A", "A-B"] },
    team: {
      good: ["22222222-2222-7222-a222-222222222222", "ABCDEF01-1111-4111-8111-111111111111", "00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff"],
      bad: ["", "APP", "11111111-1111-0111-8111-111111111111", "11111111-1111-4111-7111-111111111111", "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF", "11111111111141118111111111111111"],
    },
    repo: { good: ["my-org/my.repo_1", "O/R", "o_x/r"], bad: ["", "o", "o/r/s", "o/..", "o/.", "../o", "o/r#1", "o r/x"] },
  };

  it.each(Object.entries(samples))("refuses exactly what the server refuses for %s", (name, { good, bad }) => {
    for (const text of [...good, ...bad]) {
      const draft = { ...MAPPING, [name]: text };
      expect(Object.keys(invalidMapping(draft)), text).toEqual(good.includes(text) ? [] : [name]);
      // As typed, and as the page sends it.
      for (const value of [draft, mappingValue(draft)]) expect(stores("providers.linear", JSON.stringify(value)), text).toBe(good.includes(text));
    }
  });

  it("sends the four values as the server stores them", () => {
    const sent = JSON.stringify(mappingValue({ ...MAPPING, workspace: " acme ", repo: "O/R" }));
    expect(sent).toBe(JSON.stringify(MAPPING));
    expect(JSON.stringify(getConfigValue(parseConfig(setConfigValue({}, "providers.linear", sent)), "providers.linear"))).toBe(sent);
  });
});

describe("the checks of the runtimes", () => {
  const adds = (id: string, entry: object) => stores(`runtimes.${id}`, JSON.stringify(entry));

  it("refuse exactly the ids the server refuses", () => {
    const good = ["second", "a", "cc-2", "true", "x".repeat(32)];
    for (const id of [...good, "", "Second", "2nd", "-a", "a_b", "a.b", "a b", "x".repeat(33), "123", "constructor", "prototype", "__proto__"]) {
      expect(invalidRuntimeId(id) === undefined, id).toBe(good.includes(id));
      expect(adds(id, { kind: "codex" }), id).toBe(good.includes(id));
    }
    expect(invalidRuntimeId("second", ["claude-code", "second"])).toContain("already");
  });

  it("refuse exactly the local servers the server refuses", () => {
    const address = "http://127.0.0.1:8080/v1";
    const models = { good: ["m", "org/model:7b", "x".repeat(160), "123", "true"], bad: ["", "x".repeat(161), "-m", "a b", '""', "<img src=x>"] };
    const addresses = { good: [address, "http://[::1]:1/v1"], bad: ["", "123", "true", '""', "http://localhost:80/v1", "http://127.0.0.1/v1", "http://127.0.0.1:70000/v1", "https://127.0.0.1:8080/v1", `${address}/`, "http://10.0.0.1:80/v1"] };
    const drafts = [
      ...[...models.good, ...models.bad].map((model) => ({ draft: { server: "openai-compatible", model, baseUrl: address } as const, ok: models.good.includes(model) })),
      ...[...addresses.good, ...addresses.bad].map((baseUrl) => ({ draft: { server: "openai-compatible", model: "m", baseUrl } as const, ok: addresses.good.includes(baseUrl) })),
      { draft: { server: "rec", model: "typed before", baseUrl: "x" } as const, ok: true },
    ];
    for (const { draft, ok } of drafts) {
      expect(Object.keys(invalidLocal(draft)).length === 0, JSON.stringify(draft)).toBe(ok);
      expect(adds("desk", { kind: "local-pi", local: localValue(draft) }), JSON.stringify(draft)).toBe(ok);
    }
  });

  it("take a command of any runtime as they take claude-code's", () => {
    for (const value of ["codex", "/opt/codex"]) {
      expect(invalid("runtimes.cx.command", value), value).toBeUndefined();
      expect(getConfigValue(parseConfig(setConfigValue({ runtimes: { cx: { kind: "codex" } } }, "runtimes.cx.command", value)), "runtimes.cx.command")).toBe(value);
    }
    for (const value of ["", "123", "true", '""', "a b", "bin/x"]) expect(invalid("runtimes.cx.command", value), value).toMatch(/^Must be a name on PATH/);
  });

  it("refuse exactly the blind pick models the server refuses", () => {
    const key = "inbox.blindPickModel";
    const good = ["opus", "claude-opus-5-5", '"opus"', "null"];
    for (const value of [...good, "123", "true", '""', "[1]", "{}"]) {
      expect(check(key, value) === undefined, value).toBe(good.includes(value));
      expect(stores(key, value), value).toBe(good.includes(value));
    }
  });

  it("find what names a runtime under exactly the keys the server checks", () => {
    const raw = { runtimes: { second: { kind: "claude-code" } } };
    const refused = [...FIELDS.keys()].filter((key) => {
      try {
        setConfigValue(raw, key, "no-such-runtime");
        return false;
      } catch (error) {
        return (error as Error).message.includes("unknown runtime");
      }
    });
    expect(refused).toHaveLength(10);
    expect([...FIELDS.keys()].filter(namesRuntime)).toEqual(refused);
  });

  it("name the program Klyro really runs", () => {
    const local = { rec: { server: "rec", model: "flint" }, "openai-compatible": { server: "openai-compatible", model: "m", baseUrl: "http://127.0.0.1:1/v1" } };
    const config = parseConfig({ runtimes: { cc: { kind: "claude-code" }, cx: { kind: "codex" }, rec: { kind: "local-pi", local: local.rec }, pi: { kind: "local-pi", local: local["openai-compatible"] }, oc: MINIMAL_ENTRIES.opencode } });
    const command = (id: string) => resolveRuntime(config, id).command;
    expect([...LOCAL_SERVERS].sort()).toEqual(LOCAL_PI_SETTINGS.options.map((o) => o.shape.server.value).sort());
    expect(RUNTIME_PROGRAMS).toEqual({ "claude-code": command("cc"), codex: command("cx"), opencode: command("oc"), rec: command("rec"), "openai-compatible": command("pi") });
  });
});

describe("the Settings page's areas", () => {
  // Here and not in areas.test.tsx: the server's field list needs node, which the web app's tests are typed without.
  it("hold every key the server lists but those listed without a row, so a new setting needs a place", () => {
    expect([...FIELDS.keys()].filter((key) => areaOf(key) === undefined).sort()).toEqual(Object.keys(WITHOUT_ROW).sort());
    expect(Object.keys(WITHOUT_ROW)).toEqual(["runtimes"]);
  });
});

describe("the styles of a settings row and the bar that saves", () => {
  // The bar's command is in SaveBar, whose rules are the components'.
  const css = ["views/settings/settings.css", "components/components.css"].map((file) => readFileSync(join(import.meta.dirname, "../web/src", file), "utf8")).join("\n");
  const rules = new Map([...css.matchAll(/^([^{}/]+?) \{([^}]*)\}/gm)].map(([, selector = "", body = ""]) => [selector, body]));

  it.each([".k-save-text", ".setting-bar > .setting-bar-ran", ".setting-bar-list .k-button", ".setting-row .status"])("breaks long words in %s", (selector) => {
    expect(rules.get(selector)).toContain("overflow-wrap: anywhere;");
  });
});
