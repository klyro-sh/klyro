import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { guardBash } from "../src/plugin/hooks.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { changeSize, checkAdditions, MAX_ADDITIONS, readAgents, RoleError, rolesView, sessionParams } from "../src/roles.js";
import { buildRolePlugin, rolePluginRoot } from "./role-plugin.js";
import { MAX_ISSUED, PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { renderClaudeSettings } from "../src/runtimes/claude-code/settings.js";
import { buildSecurityPolicy, WORKER_DENY } from "../src/sessions/sandbox.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionService, TRIAGE_SESSION, type TmuxHost } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { ACCESS_TEXT, ROLE_HELP } from "../src/web/shared-role-help.js";
import { SettingsService } from "../src/settings.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const PLUGIN = pluginDir();
const BIN = "/opt/klyro clone/dist/bin.js";

describe("role config", () => {
  it("keeps today's behaviour by default: the triage uses the manager's model and effort, and no agent is overridden", () => {
    const config = parseConfig({});
    expect(config.sessions.triage).toMatchObject({ model: null, effort: null });
    expect(config.sessions.agents).toEqual({});
    const managed = parseConfig({ sessions: { manager: { model: "opus", effort: "high" } } });
    expect(sessionParams(managed, "triage")).toEqual({ model: "opus", effort: "high" });
    const own = parseConfig({ sessions: { manager: { model: "opus" }, triage: { model: "sonnet" } } });
    expect(sessionParams(own, "triage")).toEqual({ model: "sonnet", effort: null });
    expect(() => parseConfig({ sessions: { agents: { "klyro-lookup": "gpt-5" } } })).toThrow();
    expect(() => parseConfig({ sessions: { agents: { "../x": "opus" } } })).toThrow();
  });

  it("gives each session role its own auto-compact and Remote Control defaults, which the triage never takes from the manager", () => {
    const defaults = parseConfig({}).sessions;
    expect(defaults.manager).toMatchObject({ autoCompactPercent: 50, remoteControl: "owner" });
    expect(defaults.worker).toMatchObject({ autoCompactPercent: null, remoteControl: "off" });
    expect(defaults.triage).toMatchObject({ autoCompactPercent: null, remoteControl: "off" });
    const managed = parseConfig({ sessions: { manager: { autoCompactPercent: 70, remoteControl: "owner" } } });
    expect(managed.sessions.triage).toMatchObject({ autoCompactPercent: null, remoteControl: "off" });
    expect(sessionParams(managed, "manager")).toEqual({ model: null, effort: null });
  });

  it("starts a small worker on sessions.worker.small, each of its model and effort falling back on the worker's", () => {
    const roles = { manager: { model: "sonnet", effort: "medium" }, triage: { model: "fable", effort: "max" } };
    const config = (small: Record<string, unknown>) => parseConfig({ sessions: { ...roles, worker: { model: "opus", effort: "high", small } } });
    const both = config({ model: "haiku", effort: "low" });
    expect(sessionParams(both, "worker", "small")).toEqual({ model: "haiku", effort: "low" });
    expect(sessionParams(config({ model: null, effort: "low" }), "worker", "small")).toEqual({ model: "opus", effort: "low" });
    expect(sessionParams(config({ model: "haiku", effort: null }), "worker", "small")).toEqual({ model: "haiku", effort: "high" });
    expect(sessionParams(both, "worker")).toEqual({ model: "opus", effort: "high" });
    // The manager and the triage never take the small pair, with or without a size.
    for (const size of [undefined, "small" as const]) {
      expect(sessionParams(both, "manager", size)).toEqual({ model: "sonnet", effort: "medium" });
      expect(sessionParams(both, "triage", size)).toEqual({ model: "fable", effort: "max" });
    }
  });

  it("gives only the worker a small variant, holding only a model and an effort", () => {
    expect(parseConfig({}).sessions.worker.small).toEqual({ model: null, effort: null });
    expect(() => parseConfig({ sessions: { manager: { small: { model: "haiku" } } } })).toThrow("small");
    expect(() => parseConfig({ sessions: { triage: { small: { model: "haiku" } } } })).toThrow("small");
    expect(() => parseConfig({ sessions: { worker: { small: { autoCompactPercent: 40 } } } })).toThrow("autoCompactPercent");
    expect(() => parseConfig({ sessions: { worker: { small: { effort: "bogus" } } } })).toThrow("effort");
  });

  it("refuses an auto-compact percentage that is not a whole number from 1 to 100, and an unknown Remote Control value", () => {
    for (const autoCompactPercent of [0, 101, 50.5, "50"]) {
      expect(() => parseConfig({ sessions: { manager: { autoCompactPercent } } }), String(autoCompactPercent)).toThrow("autoCompactPercent");
    }
    expect(() => parseConfig({ sessions: { worker: { remoteControl: "on" } } })).toThrow("remoteControl");
  });
});

describe("checkAdditions", () => {
  it("trims and normalises line endings, and refuses too much text, control characters and hidden direction marks", () => {
    expect(checkAdditions("  a\r\nb\rc\t\n ")).toBe("a\nb\nc");
    expect(checkAdditions("x".repeat(MAX_ADDITIONS))).toHaveLength(MAX_ADDITIONS);
    expect(() => checkAdditions("x".repeat(MAX_ADDITIONS + 1))).toThrow("at most 4000");
    expect(() => checkAdditions("a\u061cb")).toThrow("U+061C");
    expect(() => checkAdditions("ok\u0000")).toThrow("U+0000");
    expect(() => checkAdditions("ok\u001b[31m")).toThrow("U+001B");
    expect(() => checkAdditions("evil\u202Etxt")).toThrow("U+202E");
    expect(() => checkAdditions("zero\u200Bwidth")).toThrow("U+200B");
  });

  it("measures a change by what it added and removed", () => {
    expect(changeSize("", "hello")).toEqual({ added: 5, removed: 0 });
    expect(changeSize("hello world", "hello there world")).toEqual({ added: 6, removed: 0 });
    expect(changeSize("abcdef", "abXYef")).toEqual({ added: 2, removed: 2 });
    expect(changeSize("abc", "")).toEqual({ added: 0, removed: 3 });
  });
});

async function roleDirs() {
  const root = await tempDir();
  return { stateDir: join(root, "state"), configDir: join(root, "config") };
}

describe("buildRolePlugin", () => {
  it("uses the shipped plugin and writes nothing when no agent is overridden", async () => {
    const { stateDir, configDir } = await roleDirs();
    // Session additions alone need no copy: they go in by --append-system-prompt.
    await mkdir(join(configDir, "prompts"), { recursive: true });
    await writeFile(join(configDir, "prompts", "worker.md"), "Be brief.");
    expect(await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config: parseConfig({}), bin: BIN })).toBe(PLUGIN);
    await expect(stat(rolePluginRoot(stateDir))).rejects.toThrow();
  });

  it("copies the plugin with the agent's model replaced, the additions appended and the CLI named by its absolute path, and reuses the copy", async () => {
    const { stateDir, configDir } = await roleDirs();
    await mkdir(join(configDir, "prompts"), { recursive: true });
    await writeFile(join(configDir, "prompts", "klyro-code-reviewer.md"), "Check SQL migrations twice.\n");
    const config = parseConfig({ sessions: { agents: { "klyro-lookup": "sonnet" } } });
    const dir = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN });
    expect(dir.startsWith(rolePluginRoot(stateDir))).toBe(true);

    const agents = await readAgents(dir);
    const shipped = await readAgents(PLUGIN);
    expect(agents.find((a) => a.name === "klyro-lookup")?.model).toBe("sonnet");
    expect(shipped.find((a) => a.name === "klyro-lookup")?.model).toBe("haiku");
    const reviewer = agents.find((a) => a.name === "klyro-code-reviewer");
    // The tools line is the shipped one: tools are never the owner's to change here.
    expect(reviewer?.tools).toBe(shipped.find((a) => a.name === "klyro-code-reviewer")?.tools);
    expect(reviewer?.text).toContain("## Owner's additions for klyro-code-reviewer");
    expect(reviewer?.text.trimEnd().endsWith("Check SQL migrations twice.")).toBe(true);
    expect(reviewer?.model).toBe(shipped.find((a) => a.name === "klyro-code-reviewer")?.model);

    const hooks = await readFile(join(dir, "hooks", "hooks.json"), "utf8");
    expect(hooks).not.toContain("${CLAUDE_PLUGIN_ROOT}/..");
    const commands = Object.values(JSON.parse(hooks).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
    expect(commands.every((c) => c.includes(`"${BIN}" hook `))).toBe(true);
    expect(await readFile(join(dir, "bin", "klyro"), "utf8")).toContain(`'${BIN}' "$@"`);
    expect((await stat(join(dir, "bin", "klyro"))).mode & 0o111).not.toBe(0);
    // The shipped plugin is never changed.
    expect(await readFile(join(PLUGIN, "hooks", "hooks.json"), "utf8")).toContain("${CLAUDE_PLUGIN_ROOT}/../dist/bin.js");

    const again = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN });
    expect(again).toBe(dir);
    expect(await readdir(rolePluginRoot(stateDir))).toEqual([dir.split("/").at(-1)]);

    // A change makes a new copy; the old one goes unless a running session uses it.
    const changed = parseConfig({ sessions: { agents: { "klyro-lookup": "opus" } } });
    const next = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config: changed, bin: BIN, inUse: [dir] });
    expect(next).not.toBe(dir);
    expect((await readdir(rolePluginRoot(stateDir))).sort()).toEqual([dir, next].map((d) => d.split("/").at(-1)).sort());
    await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config: changed, bin: BIN });
    expect(await readdir(rolePluginRoot(stateDir))).toEqual([next.split("/").at(-1)]);
  });
});

describe("buildRolePlugin after a crash", () => {
  const config = parseConfig({ sessions: { agents: { "klyro-lookup": "sonnet" } } });

  it("never reuses a copy cut short while it was removed: the marker is there but the hooks are gone", async () => {
    const { stateDir, configDir } = await roleDirs();
    const dir = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN });
    await rm(join(dir, "hooks"), { recursive: true });
    expect(await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN })).toBe(dir);
    expect(await readFile(join(dir, "hooks", "hooks.json"), "utf8")).toContain(`${BIN}\\" hook guard-bash`);
  });

  it("rebuilds over a copy that has files but no marker, or a marker for another hash", async () => {
    const { stateDir, configDir } = await roleDirs();
    const dir = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN });
    await rm(join(dir, ".klyro-generated"));
    expect(await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN })).toBe(dir);
    expect((await readFile(join(dir, ".klyro-generated"), "utf8")).length).toBe(64);
    await writeFile(join(dir, ".klyro-generated"), "");
    await writeFile(join(dir, "hooks", "hooks.json"), "{}");
    await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN });
    expect(await readFile(join(dir, "hooks", "hooks.json"), "utf8")).toContain("guard-bash");
  });

  it("removes temporary folders a dead run left once they are an hour old", async () => {
    const { stateDir, configDir } = await roleDirs();
    const root = rolePluginRoot(stateDir);
    await mkdir(join(root, ".tmp-old"), { recursive: true });
    await mkdir(join(root, ".tmp-new"), { recursive: true });
    const now = Date.now();
    await utimes(join(root, ".tmp-old"), new Date(now - 2 * 3_600_000), new Date(now - 2 * 3_600_000));
    const dir = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN, now });
    expect((await readdir(root)).sort()).toEqual([".tmp-new", dir.split("/").at(-1)].sort());
  });

  it("quotes a CLI path with a quote, a dollar, a space and an apostrophe so the hooks and shim run that exact file", async () => {
    const { stateDir, configDir } = await roleDirs();
    const bin = `/opt/a "b" $HOME it's/dist/bin.js`;
    const dir = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin });
    const hooks = JSON.parse(await readFile(join(dir, "hooks", "hooks.json"), "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    const command = hooks.hooks.SessionStart?.[0]?.hooks[0]?.command ?? "";
    // The shell sees the path as one word, exactly as given.
    const words = execFileSync("/bin/sh", ["-c", command.replace(/^.*?; /, "printf '%s\\n' ").replace(/ hook session-start$/, "")], { env: { KLYRO_NODE: "node" } }).toString().trim().split("\n");
    expect(words).toEqual(["node", bin]);
    const shim = (await readFile(join(dir, "bin", "klyro"), "utf8")).replace('exec "${KLYRO_NODE:-node}"', "printf '%s\\n'");
    expect(execFileSync("/bin/sh", ["-c", shim, "sh"]).toString().trim()).toBe(bin);
  });
});

describe("prompt challenges", () => {
  it("keeps at most 32 challenges, dropping the oldest", async () => {
    const root = await tempDir();
    const passkeys = new PasskeyStore(join(root, "passkey.json"));
    await passkeys.save({ id: "a2V5", publicKey: "x", counter: 0, registeredAt: new Date(0).toISOString() });
    const signer = new Signer({ passkeys, clock: new FakeClock(), origin: "http://localhost:6767" });
    for (let i = 0; i < MAX_ISSUED + 8; i += 1) await signer.promptOptions("worker", `t${i}`);
    expect((signer as unknown as { issued: Map<string, unknown> }).issued.size).toBe(MAX_ISSUED);
  });
});

class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession & { options: NewSessionOptions }>();
  async newSession(options: NewSessionOptions): Promise<void> {
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "", options });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  async send(): Promise<void> {}
  async capture(): Promise<string> {
    return "";
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return [name];
  }
}

describe("sessions with role settings", () => {
  async function start(config: Record<string, unknown>, additions: Record<string, string> = {}) {
    const { stateDir, configDir } = await roleDirs();
    await mkdir(join(configDir, "prompts"), { recursive: true });
    for (const [role, text] of Object.entries(additions)) await writeFile(join(configDir, "prompts", `${role}.md`), text);
    const tmux = new FakeTmux();
    const registry = new SessionRegistry(join(stateDir, "sessions.json"));
    const svc = new SessionService({
      tmux,
      workspaces: { ensureWorktree: async () => ({ repoDir: "/r", path: "/wt", branch: "klyro/1" }), removeWorktree: async () => {} },
      registry,
      config: parseConfig(config),
      stateDir,
      clock: new FakeClock(),
      pluginDir: PLUGIN,
      roles: { configDir, bin: BIN },
    });
    return { svc, tmux, registry, stateDir };
  }

  it("starts the triage with its own model and effort, and the owner's additions after the shipped prompt", async () => {
    const { svc, tmux } = await start({ sessions: { manager: { model: "opus" }, triage: { model: "sonnet", effort: "low" } } }, { triage: "Group by repo first." });
    await svc.startTriage("go");
    const command = tmux.sessions.get(TRIAGE_SESSION)?.options.command ?? [];
    expect(command.slice(0, 7)).toEqual(["claude", "--name", TRIAGE_SESSION, "--model", "sonnet", "--effort", "low"]);
    expect(command[command.indexOf("--plugin-dir") + 1]).toBe(PLUGIN);
    const append = command[command.indexOf("--append-system-prompt") + 1] ?? "";
    expect(append).toContain("## Owner's additions for triage");
    expect(append).toContain("never override the Klyro rules");
    expect(append.endsWith("Group by repo first.")).toBe(true);
    expect(command.slice(-2)).toEqual(["--", "go"]);
  });

  it("adds nothing for a role without additions, and loads the generated plugin it records while the session runs", async () => {
    const { svc, tmux, registry, stateDir } = await start({ sessions: { agents: { "klyro-gatherer": "haiku" } } });
    const view = await svc.startManager(parseTicketRef("o/r#1"), { prompt: "go" });
    const command = tmux.sessions.get(view.record.name)?.options.command ?? [];
    expect(command).not.toContain("--append-system-prompt");
    const plugin = command[command.indexOf("--plugin-dir") + 1] ?? "";
    expect(plugin.startsWith(rolePluginRoot(stateDir))).toBe(true);
    expect((await registry.list())[0]?.plugin).toBe(plugin);
  });

  it("refuses to start a session whose additions file was edited by hand into something invalid", async () => {
    const { svc } = await start({}, { worker: "bad\u0007bell" });
    await expect(svc.startWorker(parseTicketRef("o/r#2"), { prompt: "go" })).rejects.toThrow("additions for worker are not valid");
  });

  it("reads no helper agent on a runtime that loads no plugin, so an invalid agent additions file refuses nothing", async () => {
    const { svc, tmux } = await start({ runtimes: { "claude-code": { kind: "claude-code", plugin: false } } }, { "klyro-lookup": "bad\u0007bell" });
    const view = await svc.startWorker(parseTicketRef("o/r#2"), { prompt: "go" });
    expect(tmux.sessions.get(view.record.name)?.options.command ?? []).not.toContain("--plugin-dir");
    expect((await svc.launchCurrent(view.record)).pluginDir).toBeNull();
  });

  it("refuses to start a session when a helper agent's additions are invalid, with the delivery's RoleError text", async () => {
    const { svc } = await start({}, { "klyro-lookup": "bad\u0007bell" });
    await expect(svc.startWorker(parseTicketRef("o/r#2"), { prompt: "go" })).rejects.toThrow("the owner's additions for klyro-lookup are not valid (additions may not hold control or hidden characters (U+0007)); fix them with `klyro role prompt klyro-lookup`");
  });
});

describe("SettingsService role changes", () => {
  async function settings() {
    const root = await tempDir();
    const configDir = join(root, "config");
    const logFile = join(root, "settings.log");
    const svc = new SettingsService({
      configFile: join(configDir, "config.json"),
      registry: new TrackRegistry(join(configDir, "tracks.json")),
      logFile,
      clock: new FakeClock(),
      configDir,
      pluginDir: PLUGIN,
    });
    return { svc, configDir, logFile };
  }

  it("sets a session's model and effort and an agent's model through the config, logging each command", async () => {
    const { svc, configDir, logFile } = await settings();
    expect((await svc.setRole("triage", "effort", "low", "cli")).command).toBe("klyro role set triage effort low");
    await svc.setRole("klyro-editor", "model", "opus", "page");
    const raw = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
    expect(raw).toEqual({ sessions: { triage: { effort: "low" }, agents: { "klyro-editor": "opus" } } });
    await svc.setRole("klyro-editor", "model", "default", "cli");
    expect(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).sessions.agents).toEqual({});
    await expect(svc.setRole("klyro-editor", "effort", "high", "cli")).rejects.toThrow("only its model");
    await expect(svc.setRole("triage", "effort", "huge", "cli")).rejects.toThrow();
    await expect(svc.setRole("janitor", "model", "opus", "cli")).rejects.toThrow("is not a role");
    await expect(svc.setRole("klyro-lookup", "model", "gpt", "cli")).rejects.toThrow("a helper agent's model is one of haiku, sonnet, opus, fable or default");
    expect((await svc.recent()).map((e) => e.command)).toEqual([
      "klyro role set klyro-editor model default",
      "klyro role set klyro-editor model opus",
      "klyro role set triage effort low",
    ]);
    expect((await readFile(logFile, "utf8")).trim().split("\n")).toHaveLength(3);
  });

  it("sets auto-compact and Remote Control, where `default` removes the key and `claude` stores Claude Code's own threshold", async () => {
    const { svc, configDir, logFile } = await settings();
    const file = join(configDir, "config.json");
    const raw = async () => JSON.parse(await readFile(file, "utf8"));
    const steps = [
      ["manager", "autoCompactPercent", "70", "70", { manager: { autoCompactPercent: 70 } }],
      ["manager", "autoCompactPercent", "claude", "claude", { manager: { autoCompactPercent: null } }],
      ["manager", "autoCompactPercent", "null", "claude", { manager: { autoCompactPercent: null } }],
      ["manager", "autoCompactPercent", "default", "default", { manager: {} }],
      ["worker", "remoteControl", "owner", "owner", { manager: {}, worker: { remoteControl: "owner" } }],
    ] as const;
    for (const [i, [role, key, value, logged, sessions]] of steps.entries()) {
      const command = `klyro role set ${role} ${key} ${logged}`;
      expect((await svc.setRole(role, key, value, "cli")).command).toBe(command);
      expect(await raw()).toEqual({ sessions });
      expect((await readFile(logFile, "utf8")).trim().split("\n")).toHaveLength(i + 1);
      expect((await svc.recent())[0]?.command).toBe(command);
    }
    expect(parseConfig(await raw()).sessions.manager.autoCompactPercent).toBe(50);

    const before = await readFile(file, "utf8");
    for (const [role, key, value, message] of [
      ["worker", "autoCompactPercent", "0", "1 to 100"],
      ["worker", "autoCompactPercent", "101", "1 to 100"],
      ["worker", "autoCompactPercent", "50.5", "1 to 100"],
      ["worker", "remoteControl", "on", "off, owner or default"],
      ["worker", "remoteControl", "null", "off, owner or default"],
      ["klyro-lookup", "remoteControl", "off", "a helper agent has only a model"],
      ["klyro-lookup", "autoCompactPercent", "50", "a helper agent has only a model"],
      ["worker", "tools", "all", "model, effort, autoCompactPercent, remoteControl"],
    ] as const) {
      const error = await svc.setRole(role, key, value, "cli").catch((e: unknown) => e);
      expect(error, `${role} ${key} ${value}`).toBeInstanceOf(RoleError);
      expect((error as Error).message).toContain(message);
    }
    expect(await readFile(file, "utf8")).toBe(before);
    expect((await readFile(logFile, "utf8")).trim().split("\n")).toHaveLength(steps.length);

    await svc.setRole("worker", "remoteControl", "", "cli");
    expect(await raw()).toEqual({ sessions: { manager: {}, worker: {} } });
  });

  it("writes additions owner-only and logs only their size", async () => {
    const { svc, configDir } = await settings();
    const result = await svc.setPrompt("manager", "Answer in Bulgarian.\r\n", "cli");
    expect(result).toEqual({ command: "klyro role prompt manager --file <file>", added: 20, removed: 0 });
    const file = join(configDir, "prompts", "manager.md");
    expect(await readFile(file, "utf8")).toBe("Answer in Bulgarian.\n");
    expect((await stat(file)).mode & 0o077).toBe(0);
    const [entry] = await svc.recent();
    expect(entry?.note).toContain("+20/-0 characters");
    expect(JSON.stringify(await svc.recent())).not.toContain("Bulgarian");
    await svc.setPrompt("manager", "", "cli");
    await expect(stat(file)).rejects.toThrow();
  });
});

describe("the CLI", () => {
  it("shows Codex's appendix, and not Claude Code's, for a role on Codex, as the Roles page does", async () => {
    const paths = await tempPaths();
    const raw = { runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx" } } };
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, JSON.stringify(raw));
    let out = "";
    await buildProgram({ env: {}, paths, run: fakeRunner(() => undefined).run, out: (t) => void (out += t), fail: () => {}, interactive: async () => 0, clock: new FakeClock() }).parseAsync(["node", "klyro", "role", "show", "worker"]);
    const rules = async (name: string) => (await readFile(join(pluginDir(), "rules", name), "utf8")).trim();
    const view = await rolesView({ pluginDir: pluginDir(), configDir: paths.configDir, config: parseConfig(raw), passkey: false });
    const shipped = (role: string) => view.roles.find((r) => r.name === role)?.shipped ?? "";
    for (const text of [out, shipped("worker")]) {
      expect(text).toContain(await rules("codex.md"));
      expect(text).not.toContain(await rules("claude-code.md"));
    }
    expect(shipped("manager")).toContain(await rules("claude-code.md"));
  });

  it("prints a role's effective prompt and changes it from a file", async () => {
    const paths = await tempPaths();
    const out: string[] = [];
    const program = (args: string[]) =>
      buildProgram({ env: {}, paths, run: fakeRunner(() => undefined).run, out: (t) => out.push(t), fail: () => {}, interactive: async () => 0, clock: new FakeClock() }).parseAsync(
        ["node", "klyro", ...args],
      );
    const file = join(await tempDir(), "add.md");
    await writeFile(file, "Keep PRs under 300 lines.");
    await program(["role", "prompt", "worker", "--file", file]);
    expect(out.join("")).toContain("klyro role prompt worker --file <file> (+25/-0 characters)");
    out.length = 0;
    await program(["role", "show", "worker"]);
    const shown = out.join("");
    expect(shown).toContain("# Klyro rules");
    expect(shown.trimEnd().endsWith("Keep PRs under 300 lines.")).toBe(true);
    // A config that does not load still shows the prompt, with the default runtime's appendix.
    await writeFile(paths.configFile, "{ not json");
    out.length = 0;
    await program(["role", "show", "worker"]);
    expect(out.join("")).toContain("## Claude Code");
    expect(out.join("").startsWith(`${ROLE_HELP.worker?.does}\nWho starts it: `)).toBe(true);
    expect(out.join("").trimEnd().endsWith("Keep PRs under 300 lines.")).toBe(true);
    out.length = 0;
    await program(["role", "show", "blind-pick"]);
    expect(out.join("").startsWith(`${ROLE_HELP["blind-pick"]?.does}\n`)).toBe(true);
    await writeFile(paths.configFile, "{}");
    out.length = 0;
    await program(["role", "list"]);
    const listed = out.join("");
    expect(listed).toContain("klyro-lookup  agent  model haiku (shipped)");
    const line = (role: string) => listed.split("\n").find((l) => l.startsWith(`${role}  `)) ?? "";
    expect(line("manager")).toContain("effort default  auto-compact 50%  remote-control owner  no additions");
    expect(line("worker")).toContain("auto-compact claude-default  remote-control off");
    expect(line("triage")).toContain("auto-compact claude-default  remote-control off");
    expect(line("klyro-lookup")).not.toMatch(/auto-compact|remote-control/);
  });
});

describe("workers cannot change roles", () => {
  it("denies every `klyro role` command to a worker, and `role set` and `role prompt` to every session's guard", () => {
    expect(WORKER_DENY).toContain("klyro role *");
    const policy = buildSecurityPolicy({ role: "worker", stateDir: "/s", configDir: "/c", sandbox: false, failIfUnavailable: false, allowDomains: [], writable: [], autoCompactPercent: null, remoteControl: "off", ownMcpAddresses: [] });
    const deny = (renderClaudeSettings(policy).permissions as { deny: string[] }).deny;
    expect(deny).toContain("Bash(klyro role *)");
    // Nobody's file tools may change the generated plugin copies or the additions in the config folder.
    expect(deny).toContain("Edit(//s/role-plugin/**)");
    expect(deny).toContain("Edit(//c/**)");
    expect(guardBash("klyro role prompt worker --file x.md", "worker")).toBeDefined();
    expect(guardBash("klyro role show worker", "worker")).toBeDefined();
    expect(guardBash("klyro role set klyro-lookup model opus", "manager")).toBeDefined();
    expect(guardBash("klyro role prompt manager --clear", "manager")).toBeDefined();
    expect(guardBash("klyro role show worker", "manager")).toBeUndefined();
    for (const command of [
      "node /Users/me/klyro/dist/bin.js role set klyro-lookup model opus",
      '"${KLYRO_NODE:-node}" ~/klyro/dist/bin.js role prompt worker --clear',
      "/Users/me/klyro/dist/bin.js role prompt worker --file x.md",
      "npx klyro role prompt worker --file x.md",
      "cd /tmp && npx klyro role set triage model opus",
    ]) expect(guardBash(command, "manager"), command).toBeDefined();
    expect(guardBash("node dist/bin.js role show worker", "manager")).toBeUndefined();
  });
});

/** Runs `klyro` against a temporary config and state, collecting what it prints. */
function cli(paths: Awaited<ReturnType<typeof tempPaths>>) {
  const out: string[] = [];
  const run = (args: string[]) =>
    buildProgram({ env: {}, paths, run: fakeRunner(() => undefined).run, out: (t) => out.push(t), fail: () => {}, interactive: async () => 0, clock: new FakeClock() }).parseAsync(["node", "klyro", ...args]);
  return { out, run };
}

describe("what each role does, in the CLI", () => {
  const help = (role: string) => ROLE_HELP[role] ?? expect.fail(`no help for ${role}`);

  it("lists each role with what it does under it, the small worker's sentence and the blind pick", async () => {
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ runtimes: { second: { kind: "claude-code" } }, inbox: { blindPickRuntime: "second", blindPickModel: "opus" } }));
    const { out, run } = cli(paths);
    await run(["role", "list"]);
    const lines = out.join("").trimEnd().split("\n");
    const under = (name: string) => lines[lines.findIndex((l) => l.startsWith(`${name}  `)) + 1];
    for (const role of Object.keys(ROLE_HELP)) expect(under(role), role).toBe(`  ${help(role).does}`);
    expect(under("worker.small")).toBe(`  ${help("worker").small}`);
    expect(lines.at(-2)).toBe("blind-pick  one-shot  runtime second  model opus");
  });

  it("shows a role's help, then its prompt with the owner's additions last", async () => {
    const paths = await tempPaths();
    await mkdir(join(paths.configDir, "prompts"), { recursive: true });
    await writeFile(join(paths.configDir, "prompts", "klyro-gatherer.md"), "Name each source.");
    const { out, run } = cli(paths);
    await run(["role", "show", "klyro-gatherer"]);
    const { does, starts, model, prompt } = help("klyro-gatherer");
    const text = out.join("");
    const before = [does, `Who starts it: ${starts}`, `What it may do: ${ACCESS_TEXT["runs-commands"]}`, `Model: ${model}`, `Prompt additions: ${prompt}`, "", "Effective prompt:", "---\nname: klyro-gatherer"];
    expect(text.startsWith(before.join("\n"))).toBe(true);
    expect(text.trimEnd().endsWith("Name each source.")).toBe(true);
    out.length = 0;
    await run(["role", "show", "worker"]);
    expect(out.join("")).toContain(` Example: "${help("worker").example}"\nSmall tickets: ${help("worker").small}\n\nEffective prompt:\n# Klyro rules`);
  });

  it("prints a helper with no entry as before", async () => {
    const plugin = await tempDir();
    await mkdir(join(plugin, "agents"));
    const file = "---\nname: constructor\nmodel: opus\n---\n\nTry things.";
    await writeFile(join(plugin, "agents", "constructor.md"), file);
    const out: string[] = [];
    const paths = await tempPaths();
    const run = (args: string[]) =>
      buildProgram({ env: {}, paths, pluginDir: plugin, run: fakeRunner(() => undefined).run, out: (t) => out.push(t), fail: () => {}, interactive: async () => 0, clock: new FakeClock() }).parseAsync(["node", "klyro", ...args]);
    await run(["role", "show", "constructor"]);
    expect(out.join("")).toBe(`${file}\n`);
  });

  it("prints only the blind pick's help, and refuses to set it or add to its prompt, writing nothing", async () => {
    const paths = await tempPaths();
    const prompts = join(paths.configDir, "prompts");
    await mkdir(prompts, { recursive: true });
    await writeFile(paths.configFile, "{}");
    // A file by that name is never read or removed.
    await writeFile(join(prompts, "blind-pick.md"), "Stay.");
    const { out, run } = cli(paths);
    await run(["role", "show", "blind-pick"]);
    const { does, starts, model, prompt } = help("blind-pick");
    const entry = ROLE_HELP["blind-pick"];
    const may = entry !== undefined && "may" in entry ? entry.may : "";
    expect(out.join("")).toBe(`${[does, `Who starts it: ${starts}`, `What it may do: ${may}`, `Model: ${model}`, `Prompt additions: ${prompt}`].join("\n")}\n`);
    for (const args of [["set", "blind-pick", "model", "opus"], ["prompt", "blind-pick", "--clear"]]) {
      await expect(run(["role", ...args])).rejects.toThrow(/klyro config set inbox\.blindPickModel .*klyro config set inbox\.blindPickRuntime /);
    }
    expect(await readFile(paths.configFile, "utf8")).toBe("{}");
    expect(await readdir(prompts)).toEqual(["blind-pick.md"]);
    expect(await readFile(join(prompts, "blind-pick.md"), "utf8")).toBe("Stay.");
    await expect(stat(join(paths.stateDir, "settings.log"))).rejects.toThrow("ENOENT");
  });

  it("says in the help of `role list` and `role show` that they print what each role does", async () => {
    const program = buildProgram({ env: {}, paths: await tempPaths(), run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0, clock: new FakeClock() });
    const role = program.commands.find((c) => c.name() === "role");
    expect(role?.commands.find((c) => c.name() === "list")?.description()).toContain("what each one does");
    expect(role?.commands.find((c) => c.name() === "show")?.description()).toContain("what a role does");
  });
});

describe("worker.small", () => {
  async function settings(config?: unknown) {
    const root = await tempDir();
    const configDir = join(root, "config");
    const configFile = join(configDir, "config.json");
    const logFile = join(root, "settings.log");
    if (config !== undefined) {
      await mkdir(configDir, { recursive: true });
      await writeFile(configFile, JSON.stringify(config));
    }
    const svc = new SettingsService({ configFile, registry: new TrackRegistry(join(configDir, "tracks.json")), logFile, clock: new FakeClock(), configDir, pluginDir: PLUGIN });
    const stored = async () => JSON.parse(await readFile(configFile, "utf8")) as { sessions: { worker: Record<string, unknown> & { small?: Record<string, unknown> } } };
    return { svc, configFile, logFile, configDir, stored };
  }

  it("sets the small model through `klyro role set`, keeping the worker's other keys, and logs the command", async () => {
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ sessions: { worker: { model: "opus", effort: "high" } } }));
    const { out, run } = cli(paths);
    await run(["role", "set", "worker.small", "model", "haiku"]);
    expect(out.join("")).toBe("Ran: klyro role set worker.small model haiku. It applies to sessions started from now on.\n");
    const config = JSON.parse(await readFile(paths.configFile, "utf8")) as { sessions: { worker: unknown } };
    expect(config.sessions.worker).toEqual({ model: "opus", effort: "high", small: { model: "haiku" } });
    const lines = (await readFile(join(paths.stateDir, "settings.log"), "utf8")).trim().split("\n");
    expect((JSON.parse(lines.at(-1) ?? "{}") as { command: string }).command).toBe("klyro role set worker.small model haiku");
  });

  it("stores null for default or an empty value, and a valid effort", async () => {
    for (const value of ["default", ""]) {
      const { svc, stored } = await settings({ sessions: { worker: { small: { model: "haiku" } } } });
      expect((await svc.setRole("worker.small", "model", value, "cli")).command).toBe("klyro role set worker.small model default");
      expect((await stored()).sessions.worker.small?.model).toBeNull();
    }
    const { svc, stored } = await settings();
    await svc.setRole("worker.small", "effort", "low", "page");
    expect((await stored()).sessions.worker.small?.effort).toBe("low");
    // Blank text unsets the model, and a padded name is stored trimmed, as the page sends it.
    expect((await svc.setRole("worker.small", "model", "  ", "cli")).command).toBe("klyro role set worker.small model default");
    expect((await stored()).sessions.worker.small?.model).toBeNull();
    expect((await svc.setRole("worker.small", "model", " haiku ", "cli")).command).toBe("klyro role set worker.small model haiku");
    expect((await stored()).sessions.worker.small?.model).toBe("haiku");
  });

  it("refuses another key or an unknown effort without touching the config or the log", async () => {
    const { svc, configFile, logFile } = await settings({ sessions: { worker: { model: "opus" } } });
    await writeFile(logFile, '{"at":"2026-01-01T00:00:00.000Z","by":"cli","command":"x"}\n');
    const before = [await readFile(configFile), await readFile(logFile)];
    await expect(svc.setRole("worker.small", "autoCompactPercent", "40", "cli")).rejects.toThrow("worker.small has only a model and an effort; its other settings are the worker's");
    await expect(svc.setRole("worker.small", "effort", "bogus", "cli")).rejects.toThrow("worker.small's effort is one of low, medium, high, xhigh, max or default");
    expect([await readFile(configFile), await readFile(logFile)]).toEqual(before);
  });

  it("refuses `role show` and `role prompt`, which would reach a prompt file, and creates none", async () => {
    const paths = await tempPaths();
    const prompts = join(paths.configDir, "prompts");
    await mkdir(prompts, { recursive: true });
    await writeFile(join(prompts, "worker.md"), "Keep it short.");
    const { out, run } = cli(paths);
    await expect(run(["role", "show", "worker.small"])).rejects.toThrow("worker.small uses the worker's prompt; use worker");
    await expect(run(["role", "prompt", "worker.small", "--clear"])).rejects.toThrow("worker.small uses the worker's prompt; use worker");
    expect(out).toEqual([]);
    expect(await readdir(prompts)).toEqual(["worker.md"]);
    expect(await readFile(join(prompts, "worker.md"), "utf8")).toBe("Keep it short.");
  });

  it("lists worker.small right after the worker and what the worker does", async () => {
    const paths = await tempPaths();
    const { out, run } = cli(paths);
    const after = () => {
      const lines = out.join("").split("\n");
      return lines[lines.findIndex((l) => l.startsWith("worker  ")) + 2];
    };
    await run(["role", "list"]);
    expect(after()).toBe("worker.small  variant  model worker's  effort worker's");
    await run(["role", "set", "worker.small", "model", "haiku"]);
    await run(["role", "set", "worker.small", "effort", "low"]);
    out.length = 0;
    await run(["role", "list"]);
    expect(after()).toBe("worker.small  variant  model haiku  effort low");
  });

  it("says in `role set`'s help that it sets worker.small", async () => {
    const program = buildProgram({ env: {}, paths: await tempPaths(), run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0, clock: new FakeClock() });
    const set = program.commands.find((c) => c.name() === "role")?.commands.find((c) => c.name() === "set");
    expect(set?.description()).toContain("or worker.small's model or effort (null uses the worker's)");
  });

  it("is refused to every session's guard, as `role set` is", () => {
    expect(guardBash("klyro role set worker.small model haiku", "manager")).toBeDefined();
    expect(guardBash("npx klyro role set worker.small effort low", "triage")).toBeDefined();
  });

  it("refuses a session's curl to the roles routes", () => {
    const reason =
      "Only the owner answers decisions, changes settings and roles, runs maintenance and takes the page's actions on tracks, sessions, tickets, findings, jobs and away mode, reads, approves and sends back drafts and settles the edits of their sections, retires repo memory facts, and reads or changes environments there, on the inbox page; owner rulings are signed only on the Memory page, with the owner's passkey.";
    const body = `-H 'X-Klyro: 1' -d '{"kind":"set","role":"worker.small","key":"model","value":"haiku"}'`;
    for (const role of ["worker", "manager"] as const) {
      for (const command of [
        `curl -X POST http://127.0.0.1:7777/api/roles ${body}`,
        `curl -X POST http://127.0.0.1:7777/api/v1/roles ${body}`,
        "curl 'http://127.0.0.1:7777/api/roles?x=1'",
        "curl http://127.0.0.1:7777/api/v1/roles/",
        `curl -X POST http://127.0.0.1:7777/api/roles/prompt -H 'X-Klyro: 1' -d '{"role":"worker","text":"x"}'`,
      ]) expect(guardBash(command, role), command).toBe(reason);
    }
    expect(guardBash("curl http://127.0.0.1:7777/api/rolesx", "manager")).toBeUndefined();
  });
});

describe("roles against the runtime catalog", () => {
  it("gives each role on the Roles page the choices of its runtime, and a helper agent only the models saving accepts", async () => {
    const view = await rolesView({ pluginDir: PLUGIN, configDir: (await tempPaths()).configDir, config: parseConfig({ timeZone: "UTC" }), passkey: false });
    const claude = { runtime: "claude-code", models: ["haiku", "sonnet", "opus", "fable"], acceptsOtherModels: true, effortLevels: ["low", "medium", "high", "xhigh", "max"] };
    expect(view.roles.find((r) => r.name === "worker")?.choices).toEqual({ ...claude, autoCompact: true, remoteControl: true });
    // A helper's model must be one of the listed models, so its choices take no other.
    expect(view.roles.find((r) => r.name === "klyro-lookup")?.choices).toEqual({ runtime: "claude-code", models: claude.models, acceptsOtherModels: false, effortLevels: [], autoCompact: false, remoteControl: false });
  });

  it("refuses `klyro role set worker effort turbo` with the catalog's message, leaving the config as it was", async () => {
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ sessions: { worker: { effort: "high" } } }));
    const before = await readFile(paths.configFile);
    const { run } = cli(paths);
    await expect(run(["role", "set", "worker", "effort", "turbo"])).rejects.toThrow('sessions.worker.effort: "turbo" is not an effort level of runtime claude-code (low, medium, high, xhigh, max)');
    expect(await readFile(paths.configFile)).toEqual(before);
  });
});
