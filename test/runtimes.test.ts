import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { ConfigError, loadConfig, parseConfig, runtimeEntries, setConfigValue } from "../src/config.js";
import { CLAUDE_CODE_DEFAULTS } from "../src/runtimes/claude-code/index.js";
import { blindPickRuntime, type ProbeRun, runtimeVerdict, resolveRuntime, RUNTIME_CAPABILITIES, RUNTIMES, roleRuntime, runtimesInUse } from "../src/runtimes/index.js";
import { configFields } from "../src/web/admin.js";
import { configChangeSigned } from "../src/web/shared-admin.js";
import { FakeClock, tempPaths } from "./helpers.js";

const load = (raw: Record<string, unknown>) => parseConfig({ timeZone: "UTC", ...raw });
const fails = (raw: Record<string, unknown>) => {
  try {
    load(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error("the config loaded");
};

describe("runtime registry", () => {
  it("has the claude-code kind, which declares every capability but helper-confinement", () => {
    expect(Object.keys(RUNTIMES).sort()).toEqual(["claude-code", "codex", "local-pi", "opencode"]);
    expect(RUNTIME_CAPABILITIES).toHaveLength(10);
    const runtime = resolveRuntime(load({}), "claude-code");
    expect(runtime).toMatchObject({ id: "claude-code", kind: "claude-code", command: "claude", permissionMode: null, plugin: true });
    expect([...runtime.capabilities].sort()).toEqual(RUNTIME_CAPABILITIES.filter((c) => c !== "helper-confinement").sort());
    expect(CLAUDE_CODE_DEFAULTS).toEqual({ command: "claude", permissionMode: null, plugin: true });
  });

  it("resolves claude-code without a runtimes entry, and a second entry by its own id", () => {
    const config = load({ runtimes: { cc2: { kind: "claude-code", command: "/opt/cc2" } } });
    expect(Object.keys(runtimeEntries(config)).sort()).toEqual(["cc2", "claude-code"]);
    expect(resolveRuntime(config, "cc2")).toMatchObject({ id: "cc2", command: "/opt/cc2", permissionMode: null, plugin: true });
    expect(() => resolveRuntime(config, "nope")).toThrow(/unknown runtime "nope"/);
  });

  it("does not let an old key reach a runtime under another id", () => {
    const config = load({ sessions: { claude: "/old" }, runtimes: { cc2: { kind: "claude-code" } } });
    expect(resolveRuntime(config, "claude-code").command).toBe("/old");
    expect(resolveRuntime(config, "cc2").command).toBe("claude");
  });
});

describe("runtime config", () => {
  it("gives a codex runtime its command only, and names the key it refuses", () => {
    expect(runtimeEntries(load({ runtimes: { cx: { kind: "codex" } } })).cx).toEqual({ kind: "codex", command: "codex" });
    expect(runtimeEntries(load({ runtimes: { cx: { kind: "codex", command: "/opt/codex" } } })).cx).toEqual({ kind: "codex", command: "/opt/codex" });
    expect(() => load({ runtimes: { cx: { kind: "codex", plugin: true } } })).toThrow(/a codex runtime has no plugin setting; remove it\n.*at runtimes\.cx\.plugin/);
    expect(() => load({ runtimes: { cx: { kind: "codex", permissionMode: null } } })).toThrow(/a codex runtime has no permissionMode setting; remove it\n.*at runtimes\.cx\.permissionMode/);
    expect(() => load({ runtimes: { "claude-code": { kind: "codex" } } })).toThrow(/the id claude-code is Claude Code's; give a codex runtime another id/);
  });

  it("takes the new key, else the old key, else the built-in default, per setting", () => {
    const only = resolveRuntime(load({ runtimes: { "claude-code": { kind: "claude-code", command: "/opt/claude" } } }), "claude-code");
    expect(only).toMatchObject({ command: "/opt/claude", permissionMode: null, plugin: true });
    const old = resolveRuntime(load({ sessions: { claude: "/old", permissionMode: "auto", plugin: false } }), "claude-code");
    expect(old).toMatchObject({ command: "/old", permissionMode: "auto", plugin: false });
    const mixed = resolveRuntime(load({ sessions: { permissionMode: "plan" }, runtimes: { "claude-code": { kind: "claude-code", command: "/new" } } }), "claude-code");
    expect(mixed).toMatchObject({ command: "/new", permissionMode: "plan", plugin: true });
    // A null new value is a value: it is not the old key's.
    expect(resolveRuntime(load({ runtimes: { "claude-code": { kind: "claude-code", permissionMode: null } } }), "claude-code")).toMatchObject({ permissionMode: null });
  });

  it("refuses an old key and its new key set to different values, naming both, and loads them equal", () => {
    const message = fails({ sessions: { claude: "/a" }, runtimes: { "claude-code": { kind: "claude-code", command: "/b" } } });
    expect(message).toContain("sessions.claude");
    expect(message).toContain("runtimes.claude-code.command");
    expect(fails({ sessions: { permissionMode: "auto" }, runtimes: { "claude-code": { kind: "claude-code", permissionMode: null } } })).toMatch(/sessions\.permissionMode.*runtimes\.claude-code\.permissionMode/);
    expect(fails({ sessions: { plugin: false }, runtimes: { "claude-code": { kind: "claude-code", plugin: true } } })).toMatch(/sessions\.plugin.*runtimes\.claude-code\.plugin/);
    const same = load({ sessions: { claude: "/a" }, runtimes: { "claude-code": { kind: "claude-code", command: "/a" } } });
    expect(resolveRuntime(same, "claude-code").command).toBe("/a");
  });

  it.each(["defaultRuntime", "sessions.manager.runtime", "sessions.worker.runtime", "sessions.triage.runtime", "sessions.track-author.runtime", "inbox.blindPickRuntime"])(
    "refuses %s naming a runtime that does not resolve",
    (key) => {
      const [first, second, third] = key.split(".") as [string, string?, string?];
      const raw = second === undefined ? { [first]: "codex" } : third === undefined ? { [first]: { [second]: "codex" } } : { [first]: { [second]: { [third]: "codex" } } };
      const message = fails(raw);
      expect(message).toContain(`${key}: unknown runtime "codex"; configured runtimes: claude-code`);
    },
  );

  it("refuses a runtime kind Klyro does not have, naming runtimes.<id>.kind, and a bad id", () => {
    expect(fails({ runtimes: { x: { kind: "nope" } } })).toContain("runtimes.x.kind");
    expect(fails({ runtimes: { X: { kind: "claude-code" } } })).toContain("must be a runtime id");
    expect(fails({ runtimes: { x: { kind: "claude-code", extra: 1 } } })).toContain("extra");
  });

  it("gives each role its runtime: its own, the triage the manager's, a small worker the worker's, else defaultRuntime", () => {
    const runtimes = { cc2: { kind: "claude-code" }, cc3: { kind: "claude-code" } };
    const config = load({ runtimes, sessions: { manager: { runtime: "cc2" }, worker: { runtime: "cc3" } } });
    expect(roleRuntime(config, "triage")).toBe("cc2");
    expect(roleRuntime(config, "manager")).toBe("cc2");
    expect(roleRuntime(config, "worker")).toBe("cc3");
    expect(roleRuntime(config, "worker", "small")).toBe("cc3");
    const fallback = load({ runtimes, defaultRuntime: "cc3", sessions: { triage: { runtime: "cc2" } } });
    expect(roleRuntime(fallback, "manager")).toBe("cc3");
    expect(roleRuntime(fallback, "triage")).toBe("cc2");
    expect(roleRuntime(load({}), "worker", "small")).toBe("claude-code");
    expect(blindPickRuntime(fallback)).toBe("cc3");
    expect(blindPickRuntime(load({ runtimes, inbox: { blindPickRuntime: "cc2" } }))).toBe("cc2");
    // A small worker has no runtime of its own.
    expect(fails({ sessions: { worker: { small: { runtime: "cc2" } } } })).toContain("runtime");
  });

  it("refuses the old keys in setConfigValue, naming the new key", () => {
    for (const [old, replacement] of [
      ["sessions.claude", "runtimes.claude-code.command"],
      ["sessions.permissionMode", "runtimes.claude-code.permissionMode"],
      ["sessions.plugin", "runtimes.claude-code.plugin"],
    ] as const) {
      expect(() => setConfigValue({}, old, "x")).toThrow(ConfigError);
      expect(() => setConfigValue({}, old, "x")).toThrow(replacement);
    }
  });

  it("sets a runtime's settings and the runtime keys through setConfigValue", () => {
    let raw = setConfigValue({}, "runtimes.claude-code.command", "/opt/claude");
    expect(raw).toEqual({ runtimes: { "claude-code": { kind: "claude-code", command: "/opt/claude" } } });
    raw = setConfigValue(raw, "runtimes.claude-code.plugin", "false");
    raw = setConfigValue(raw, "runtimes.cc2", JSON.stringify({ kind: "claude-code" }));
    raw = setConfigValue(raw, "sessions.worker.runtime", "cc2");
    raw = setConfigValue(raw, "defaultRuntime", "cc2");
    raw = setConfigValue(raw, "inbox.blindPickRuntime", "claude-code");
    const config = load(raw);
    expect(resolveRuntime(config, "claude-code")).toMatchObject({ command: "/opt/claude", plugin: false });
    expect(roleRuntime(config, "worker")).toBe("cc2");
    expect(() => setConfigValue(raw, "sessions.worker.runtime", "codex")).toThrow('unknown runtime "codex"');
    expect(() => setConfigValue(raw, "runtimes.claude-code.nope", "1")).toThrow("is not a setting");
    expect(() => setConfigValue(raw, "runtimes.claude-code.command.x", "1")).toThrow("is not a setting");
    // Another id has no kind until one is given.
    expect(() => setConfigValue({}, "runtimes.cc9.command", "/x")).toThrow(ConfigError);
  });

  it("drops an old key when a write sets its runtimes.claude-code setting, so a file with old keys can still change them", () => {
    const raw = { sessions: { claude: "/old", permissionMode: "auto", plugin: false, worker: { model: "opus" } } };
    const changed = setConfigValue(raw, "runtimes.claude-code.permissionMode", "plan");
    expect(changed).toEqual({
      sessions: { claude: "/old", plugin: false, worker: { model: "opus" } },
      runtimes: { "claude-code": { kind: "claude-code", permissionMode: "plan" } },
    });
    expect(resolveRuntime(load(changed), "claude-code")).toMatchObject({ command: "/old", permissionMode: "plan", plugin: false });
    // The page sets the runtimes field whole.
    const whole = setConfigValue(raw, "runtimes", JSON.stringify({ "claude-code": { kind: "claude-code", command: "/new", plugin: true } }));
    expect(whole.sessions).toEqual({ permissionMode: "auto", worker: { model: "opus" } });
    expect(resolveRuntime(load(whole), "claude-code")).toMatchObject({ command: "/new", permissionMode: "auto", plugin: true });
    // Another id leaves the old keys, which only the id claude-code reads.
    expect(setConfigValue(raw, "runtimes.cc2", JSON.stringify({ kind: "claude-code", command: "/x" })).sessions).toEqual(raw.sessions);
    // The input is not changed.
    expect(raw.sessions.permissionMode).toBe("auto");
  });

  it("refuses klyro config set on an old key and leaves the file unchanged", async () => {
    const paths = await tempPaths();
    const text = `${JSON.stringify({ sessions: { claude: "/opt/claude" } }, null, 2)}\n`;
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, text);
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
    for (const command of program.commands) command.exitOverride();
    const run = program.parseAsync(["node", "klyro", "config", "set", "sessions.claude", "/x"]);
    await expect(run).rejects.toThrow("runtimes.claude-code.command");
    expect(await readFile(paths.configFile, "utf8")).toBe(text);
    expect((await loadConfig(paths.configFile)).config.sessions.claude).toBe("/opt/claude");
  });

  it("lists no old key on the Settings page, and lists the runtime keys", () => {
    const raw = { sessions: { claude: "/opt/claude" } };
    const keys = configFields(load(raw), raw).map((f) => f.key);
    for (const old of ["sessions.claude", "sessions.permissionMode", "sessions.plugin"]) expect(keys).not.toContain(old);
    for (const key of ["defaultRuntime", "runtimes", "runtimes.claude-code.command", "runtimes.claude-code.permissionMode", "runtimes.claude-code.plugin", "sessions.manager.runtime", "sessions.worker.runtime", "sessions.triage.runtime", "sessions.track-author.runtime", "inbox.blindPickRuntime"]) {
      expect(keys).toContain(key);
    }
    expect(keys).not.toContain("sessions.worker.small.runtime");
  });

  it("signs a change to every runtime key", () => {
    for (const key of [
      "runtimes", "runtimes.claude-code.command", "runtimes.cc2", "defaultRuntime",
      "sessions.manager.runtime", "sessions.worker.runtime", "sessions.triage.runtime", "inbox.blindPickRuntime",
      "sessions.claude", "sessions.permissionMode", "sessions.plugin", "sessions.agentRuntimes.klyro-code-reviewer", "sessions.agentRuntimes",
    ]) {
      expect(configChangeSigned(key), key).toBe(true);
    }
    expect(configChangeSigned("sessions.worker.model")).toBe(false);
    expect(configChangeSigned("inbox.blindPickModel")).toBe(false);
    expect(configChangeSigned("sessions.agents")).toBe(false);
  });
});

describe("the claude-code runtime's probe", () => {
  type Answer = { code?: number; stdout?: string; stderr?: string };
  /** A fake run: `version` answers `--version`, `auth` answers `auth status --json`; it records every call. */
  const fake = (version: Answer, auth: Answer = { stdout: '{"loggedIn":true}' }) => {
    const calls: string[][] = [];
    const run: ProbeRun = async (program, args, options) => {
      calls.push([program, ...args]);
      expect(options?.timeoutMs).toBe(15_000);
      const answer = args[0] === "--version" ? version : auth;
      return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
    };
    return { run, calls };
  };
  const runtime = resolveRuntime(load({}), "claude-code");
  const probe = (version: Answer, auth?: Answer) => {
    const f = fake(version, auth);
    return runtime.probe(f.run).then((result) => ({ result, calls: f.calls, text: JSON.stringify(result) }));
  };

  it("names Claude Code, its install hint, its sign-in and its MCP hookup", () => {
    expect(runtime.displayName).toBe("Claude Code");
    expect(runtime.installHint).toBe("install Claude Code: https://docs.claude.com/en/docs/claude-code/setup");
    expect(runtime.signInArgs).toEqual(["auth", "login"]);
    expect(runtime.mcpAddArgv?.(["/n", "/b", "mcp"])).toEqual(["claude", "mcp", "add", "--transport", "stdio", "--scope", "user", "klyro", "--", "/n", "/b", "mcp"]);
    expect(runtime.mcpAddHttpArgv?.("https://x/mcp")).toEqual(["claude", "mcp", "add", "--transport", "http", "--scope", "user", "klyro", "https://x/mcp"]);
  });

  it("is not installed on code 127 or another failure, and then runs nothing else", async () => {
    for (const code of [127, 1]) {
      const { result, calls } = await probe({ code, stderr: "nope" });
      expect(result.installed).toBe(false);
      expect(calls).toEqual([["claude", "--version"]]);
    }
  });

  it("reads the version and loggedIn, and keeps nothing else of the output", async () => {
    const { result, calls, text } = await probe({ stdout: "2.1.350 (Claude Code)" }, { stdout: '{"loggedIn":true,"email":"a@b.c"}' });
    expect(result).toEqual({ installed: true, version: "2.1.350", requirement: "2.1.314 or newer", versionOk: true, signedIn: true });
    expect(calls).toEqual([["claude", "--version"], ["claude", "auth", "status", "--json"]]);
    expect(text).not.toContain("a@b.c");
    expect((await probe({ stdout: "2.1.350" }, { stdout: '{"loggedIn":false}' })).result.signedIn).toBe(false);
  });

  it("cannot tell the sign-in from an older CLI, a non-boolean field or the exit code alone", async () => {
    expect((await probe({ stdout: "2.1.350" }, { code: 1, stderr: "error: unknown command 'auth'" })).result.signedIn).toBeNull();
    expect((await probe({ stdout: "2.1.350" }, { code: 1, stdout: "error: unknown command 'auth'" })).result.signedIn).toBeNull();
    expect((await probe({ stdout: "2.1.350" }, { stdout: '{"loggedIn":"yes"}' })).result.signedIn).toBeNull();
    expect((await probe({ stdout: "2.1.350" }, { stdout: "[true]" })).result.signedIn).toBeNull();
    expect((await probe({ stdout: "2.1.350" }, { code: 0, stdout: "" })).result.signedIn).toBeNull();
  });

  it("flags a version older than 2.1.314, and gives null for one it cannot read", async () => {
    const old = (await probe({ stdout: "2.1.200 (Claude Code)" })).result;
    expect(old).toMatchObject({ versionOk: false, version: "2.1.200" });
    expect(old.requirement).toContain("2.1.314");
    expect((await probe({ stdout: "Claude Code" })).result).toMatchObject({ installed: true, version: null, versionOk: null });
  });

  it("keeps only the parsed version of crafted output", async () => {
    const { result, text } = await probe({ stdout: "2.1.350 \u001b[31m<script>" });
    expect(result.version).toBe("2.1.350");
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("\\u001b");
    expect(text).not.toContain("<script>");
  });

  it("does not throw on truncated JSON, with code 0 or 1, and drops its text", async () => {
    for (const code of [0, 1]) {
      const { result, text } = await probe({ stdout: "2.1.350" }, { code, stdout: '{"loggedIn":true,"email":"a@b.c"', stderr: '{"loggedIn":true,"email":"a@b.c"' });
      expect(result.signedIn).toBeNull();
      expect(text).not.toContain("a@b.c");
    }
  });

  it("runs the runtime's configured command for both calls", async () => {
    const custom = resolveRuntime(load({ runtimes: { "claude-code": { kind: "claude-code", command: "/opt/cc/bin/claude" } } }), "claude-code");
    const f = fake({ stdout: "2.1.350" });
    await custom.probe(f.run);
    expect(f.calls.map((c) => c[0])).toEqual(["/opt/cc/bin/claude", "/opt/cc/bin/claude"]);
    expect(custom.mcpAddArgv?.([])[0]).toBe("/opt/cc/bin/claude");
    // For another device, where this machine's path means nothing.
    expect(custom.mcpAddHttpArgv?.("https://x/mcp")[0]).toBe("claude");
  });
});

describe("runtimesInUse", () => {
  it("is the default runtime alone with the default config, and each distinct id a role or the blind pick uses, sorted", () => {
    expect(runtimesInUse(load({}))).toEqual(["claude-code"]);
    expect(runtimesInUse(load({ runtimes: { cc2: { kind: "claude-code" } }, sessions: { worker: { runtime: "cc2" } } }))).toEqual(["cc2", "claude-code"]);
    expect(runtimesInUse(load({ runtimes: { cc2: { kind: "claude-code" }, cc3: { kind: "claude-code" } } }))).toEqual(["claude-code"]);
    expect(runtimesInUse(load({ runtimes: { cc2: { kind: "claude-code" } }, inbox: { blindPickRuntime: "cc2" } }))).toEqual(["cc2", "claude-code"]);
    expect(runtimesInUse(load({ runtimes: { cc2: { kind: "claude-code" } }, sessions: { agentRuntimes: { "klyro-code-reviewer": "cc2" } } }))).toEqual(["cc2", "claude-code"]);
  });
});

describe("runtimeVerdict", () => {
  const runtime = { command: "/opt/my cc/claude", signInArgs: ["auth", "login"] as const };
  const probe = (over: Record<string, unknown>) => ({ installed: true, version: "2.1.350", requirement: "2.1.314 or newer", versionOk: true, signedIn: true, ...over });
  it("takes the first row that applies: missing, signed out, too old, version unknown, cannot say, ok", () => {
    expect(runtimeVerdict(runtime, probe({ installed: false, signedIn: false }))).toEqual({ kind: "missing" });
    expect(runtimeVerdict(runtime, probe({ signedIn: false, versionOk: false }))).toEqual({ kind: "signed-out", signIn: ["/opt/my cc/claude", "auth", "login"] });
    expect(runtimeVerdict(runtime, probe({ versionOk: false, signedIn: null }))).toEqual({ kind: "too-old" });
    expect(runtimeVerdict(runtime, probe({ versionOk: null, signedIn: null }))).toEqual({ kind: "version-unknown", signInUnknown: true });
    expect(runtimeVerdict(runtime, probe({ versionOk: null }))).toEqual({ kind: "version-unknown", signInUnknown: false });
    expect(runtimeVerdict(runtime, probe({ signedIn: null }))).toEqual({ kind: "cannot-say" });
    expect(runtimeVerdict(runtime, probe({}))).toEqual({ kind: "ok" });
    expect(runtimeVerdict(runtime, probe({ problem: "the server is off", versionOk: null, signedIn: null }))).toEqual({ kind: "not-ready", problem: "the server is off" });
  });

  it("is ok without a sign-in, and never asks for one, on a runtime that has none", () => {
    const local = { command: "pi", signInArgs: null };
    expect(runtimeVerdict(local, probe({ requirement: null, signedIn: null }))).toEqual({ kind: "ok" });
    expect(runtimeVerdict(local, probe({ requirement: null, version: null, signedIn: null }))).toEqual({ kind: "ok" });
    expect(runtimeVerdict(local, probe({ requirement: null, signedIn: null, problem: "the server is off" }))).toEqual({ kind: "not-ready", problem: "the server is off" });
  });
});
