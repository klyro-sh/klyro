import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { sessionParams, SESSION_ROLES as TUNED } from "../src/roles.js";
import { type CatalogInput, configRuntimeOf, helperAgentModels, RUNTIME_CATALOGS, type RuntimeOf, sessionRuntimeIds } from "../src/runtimes/catalog.js";
import { SESSION_ROLES, STARTED_ROLES } from "../src/runtimes/choices.js";
import { resolveRuntime, type RuntimeCapability, runtimesInUse, transcriptSources } from "../src/runtimes/index.js";
import { sessionNeeds } from "../src/runtimes/session-needs.js";
import { roleRefusals } from "../src/runtimes/status.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { configChangeSigned, configStaysOnMac } from "../src/web/shared-admin.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const AUTHOR = "sessions.track-author";
const LOCAL = { kind: "local-pi", local: { server: "rec", model: "flint" } };
const refusal = (raw: Record<string, unknown>): string => {
  try {
    parseConfig(raw);
  } catch (error) {
    return (error as Error).message;
  }
  return "accepted";
};

/** `klyro` against a temporary config, with what it prints and every program it runs. */
async function cli() {
  const paths = await tempPaths();
  const out: string[] = [];
  const { run, calls } = fakeRunner(() => undefined);
  const klyro = (...args: string[]) =>
    buildProgram({ env: {}, paths, run, out: (text) => out.push(text), fail: () => {}, interactive: async () => 0, clock: new FakeClock() })
      .exitOverride()
      .parseAsync(["node", "klyro", ...args]);
  const printed = async (...args: string[]) => {
    out.length = 0;
    await klyro(...args);
    return out.join("");
  };
  return { paths, klyro, printed, calls };
}

/** Whether a source holds an array or a union type with the three roles Klyro starts. */
function spellsRoles(source: string): boolean {
  const lists = [...source.matchAll(/\[[^[\]]*\]/g), ...source.matchAll(/(?:"[^"\n]*"\s*\|\s*)+"[^"\n]*"/g)];
  return lists.some(([list]) => STARTED_ROLES.every((role) => list.includes(`"${role}"`)));
}

/** The files in Klyro's own source folders that `matches` says yes to; the tests too, when `tests` is set. */
async function sourcesWhere(matches: (source: string) => boolean, { tests = false } = {}): Promise<string[]> {
  const found: string[] = [];
  for (const folder of ["src", "web/src", ...(tests ? ["test"] : [])]) {
    for (const entry of await readdir(join(ROOT, folder), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || (!tests && /\.test\.tsx?$/.test(entry.name))) continue;
      const file = join(entry.parentPath, entry.name);
      if (matches(await readFile(file, "utf8"))) found.push(relative(ROOT, file));
    }
  }
  return found.sort();
}

/** Whether a source takes `ROLES` or `Role`, the names the session registry once had for the started roles, from it. */
const takesOlderNames = (source: string): boolean => /\{[^{}]*\b(?:ROLES|Role)\b[^{}]*\}\s*from\s*"[^"]*\/registry\.js"/.test(source);

describe("the two lists of session roles", () => {
  it("are one array each, whatever file gives them", () => {
    expect(TUNED).toBe(SESSION_ROLES);
    expect(SESSION_ROLES).toEqual([...STARTED_ROLES, "track-author"]);
  });

  it("are spelt out nowhere else in the sources", async () => {
    expect(['x = ["manager", "worker", "triage"]', '[\n  "worker",\n  "manager",\n  "triage",\n]', 'role: "manager" | "worker" | "triage"'].map(spellsRoles)).toEqual([true, true, true]);
    expect(await sourcesWhere(spellsRoles)).toEqual(["src/runtimes/choices.ts", "src/runtimes/codex/session-settings.ts"]);
  });

  it("have no second name in the session registry, and no file takes one from there", async () => {
    const taking = (name: string) => `import type { ${name} } from "./registry.js";`;
    expect(["Role", "ROLES", "SessionRecord, Role", "SessionRecord"].map((name) => takesOlderNames(taking(name)))).toEqual([true, true, true, false]);
    expect(await sourcesWhere(takesOlderNames, { tests: true })).toEqual([]);
    expect(await readFile(join(ROOT, "src/sessions/registry.ts"), "utf8")).not.toMatch(/\b(?:ROLES|Role)\b/);
  });
});

describe("a track-author session", () => {
  it("is refused by `klyro session start`, which starts nothing", async () => {
    const { klyro, calls, paths } = await cli();
    await expect(klyro("session", "start", "track-author", "o/r#1")).rejects.toThrow('role must be manager or worker, not "track-author"');
    expect(calls).toEqual([]);
    expect(await new SessionRegistry(join(paths.stateDir, "sessions.json")).list()).toEqual([]);
  });

  it("is refused in sessions.json as any unknown role is", async () => {
    const read = async (role: string) => {
      const file = join(await tempDir(), "sessions.json");
      await writeFile(file, JSON.stringify({ version: 1, sessions: [{ name: "s", role, ref: "o/r#1", cwd: "/w", startedAt: "2026-12-27T00:00:00.000Z" }] }));
      return new SessionRegistry(file).list().then(
        (records) => records.length,
        (error: Error) => error.message.replace(file, "FILE"),
      );
    };
    expect(await read("manager")).toBe(1);
    expect(await read("boss")).toContain("role");
    expect(await read("track-author")).toBe(await read("boss"));
  });
});

describe("the track author's settings", () => {
  it("are set with `klyro config set` and `klyro role set`, and listed", async () => {
    const { printed, paths } = await cli();
    await printed("config", "set", `${AUTHOR}.model`, "opus");
    expect(await printed("role", "list")).toMatch(/^track-author {2}session {2}model opus {2}effort default {2}auto-compact claude-default {2}remote-control off {2}no additions$/m);
    await printed("role", "set", "track-author", "model", "sonnet");
    expect(await printed("role", "list")).toMatch(/^track-author {2}session {2}model sonnet /m);
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({ sessions: { "track-author": { model: "sonnet" } } });
  });

  it("take prompt additions, shown after the shared rules and the runtime's appendix, with no skill in the plugin", async () => {
    const { printed, paths } = await cli();
    await expect(readdir(join(pluginDir(), "skills", "track-author"))).rejects.toThrow("ENOENT");
    const rules = async (name: string) => (await readFile(join(pluginDir(), "rules", name), "utf8")).trim();
    const shipped = `Effective prompt:\n${await rules("KLYRO-RULES.md")}\n\n${await rules("claude-code.md")}`;
    expect((await printed("role", "show", "track-author")).trimEnd().endsWith(shipped)).toBe(true);
    const file = join(await tempDir(), "add.md");
    await writeFile(file, "Plan small issues.");
    await printed("role", "prompt", "track-author", "--file", file);
    expect(await readFile(join(paths.configDir, "prompts", "track-author.md"), "utf8")).toBe("Plan small issues.\n");
    const shown = await printed("role", "show", "track-author");
    expect(shown).toContain(shipped);
    expect(shown.trimEnd().endsWith("Plan small issues.")).toBe(true);
  });

  it("default to the runtime's own model and effort, never the manager's", () => {
    const config = parseConfig({ sessions: { manager: { model: "opus", effort: "high" } } });
    expect(sessionParams(config, "track-author")).toEqual({ model: null, effort: null });
    expect(config.sessions["track-author"]).toEqual({ runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off" });
  });

  it("are refused, with the key named, where its runtime cannot honour them or is none", () => {
    const runtimes = { cx: { kind: "codex" }, desk: LOCAL };
    const own = (values: object) => refusal({ runtimes, sessions: { "track-author": values } });
    expect(own({})).toBe("accepted");
    // The config takes a runtime that cannot run an author, as for the other roles.
    expect(own({ runtime: "cx" })).toBe("accepted");
    expect(own({ runtime: "nope" })).toContain(`${AUTHOR}.runtime: unknown runtime "nope"`);
    expect(own({ runtime: "desk" })).toContain(`${AUTHOR}.runtime: desk answers one-shot prompts only`);
    expect(own({ effort: "turbo" })).toContain(`${AUTHOR}.effort: "turbo" is not an effort level of runtime claude-code`);
    expect(own({ runtime: "cx", autoCompactPercent: 40 })).toContain(`${AUTHOR}.autoCompactPercent: runtime cx`);
    expect(own({ runtime: "cx", remoteControl: "owner" })).toContain(`${AUTHOR}.remoteControl: runtime cx`);
  });

  it("change the runtime only signed and on the Mac, and the rest from the pages", () => {
    expect([configChangeSigned(`${AUTHOR}.runtime`), configStaysOnMac(`${AUTHOR}.runtime`)]).toEqual([true, true]);
    for (const key of ["model", "effort", "autoCompactPercent", "remoteControl"]) expect([configChangeSigned(`${AUTHOR}.${key}`), configStaysOnMac(`${AUTHOR}.${key}`)], key).toEqual([false, false]);
  });
});

describe("a default runtime that no started role uses", () => {
  const raw = {
    defaultRuntime: "cx",
    runtimes: { cx: { kind: "codex" }, second: { kind: "claude-code" } },
    sessions: { manager: { runtime: "claude-code" }, worker: { runtime: "second" }, triage: { runtime: "claude-code" }, agents: { "klyro-lookup": "opus" } },
    inbox: { blindPickRuntime: "claude-code" },
  };

  it("stays unused though the track author would fall back on it", () => {
    const config = parseConfig(raw);
    expect(runtimesInUse(config)).toEqual(["claude-code", "second"]);
    const cx = resolveRuntime(config, "cx");
    expect(roleRefusals(config, cx)).toEqual([]);
    expect(sessionNeeds(config, cx).sessionCheck).toBe(false);
    expect(transcriptSources(config, {}, "/h").roleIds).toEqual({ manager: "claude-code", worker: "second", triage: "claude-code" });
  });

  it("is listed by `klyro runtime list` as one that nothing uses and no session runs on", async () => {
    const { printed, paths } = await cli();
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, JSON.stringify(raw));
    const lines = (await printed("runtime", "list")).trimEnd().split("\n");
    expect(lines.map((line) => [line.split(" ")[0], /  (used|not used)  /.exec(line)?.[1]])).toEqual([["claude-code", "used"], ["cx", "not used"], ["second", "used"]]);
    expect(lines[1]).toContain("not needed: no Klyro session runs on it  nothing uses it");
    expect(lines.join("\n")).not.toContain("track-author");
  });

  it("leaves the helper agents' models as they are, also when it runs helpers and lists other models", () => {
    const config = parseConfig({ ...raw, defaultRuntime: "claude-code", sessions: { ...raw.sessions, manager: { runtime: "second" }, triage: { runtime: "second" } } });
    const known = configRuntimeOf(config);
    const runtimeOf: RuntimeOf = (id) => (id === "claude-code" ? { ...known(id), catalog: { models: ["m1"], acceptsOtherModels: false, effortLevels: [] } } : known(id));
    const input: Omit<CatalogInput, "inbox"> = { defaultRuntime: config.defaultRuntime, sessions: config.sessions, runtimeOf };
    expect(helperAgentModels(input, "klyro-lookup")).toEqual(RUNTIME_CATALOGS["claude-code"].models);
  });
});

describe("the runtimes offered to a track author", () => {
  it("are Claude Code's, and no codex or local-pi one", () => {
    const config = parseConfig({ runtimes: { cx: { kind: "codex" }, desk: LOCAL } });
    expect(sessionRuntimeIds(["claude-code", "cx", "desk"], configRuntimeOf(config))).toEqual({
      sessionIds: ["claude-code"],
      roleIds: { manager: ["claude-code"], worker: ["claude-code", "cx"], triage: ["claude-code"], "track-author": ["claude-code"] },
    });
  });

  it("leave out one without an OS sandbox, which the other roles are still offered", () => {
    const made = (...capabilities: RuntimeCapability[]) => ({ catalog: RUNTIME_CATALOGS["claude-code"], capabilities: new Set(capabilities), sessionRoles: SESSION_ROLES });
    const runtimeOf: RuntimeOf = (id) => (id === "boxed" ? made("pre-tool-hook", "os-sandbox") : made("pre-tool-hook"));
    const both = ["open", "boxed"];
    expect(sessionRuntimeIds(both, runtimeOf)).toEqual({ sessionIds: both, roleIds: { manager: both, worker: both, triage: both, "track-author": ["boxed"] } });
  });
});
