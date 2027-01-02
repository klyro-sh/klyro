import { chmod, cp, mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { awayFile } from "../src/away.js";
import { buildProgram } from "../src/cli.js";
import { type HelperCommandDeps, helperCommandDeps, registerHelperCommand } from "../src/commands/helper.js";
import { parseConfig } from "../src/config.js";
import { type RunOptions, type Runner, runProcess, type RunResult } from "../src/exec.js";
import { helperRunsFile } from "../src/helper-runs.js";
import { callingSession, helperPaths, readOnlyHelper, runHelperAgent } from "../src/helper.js";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { HELPER_ISOLATED } from "../src/runtimes/codex/sandbox.js";
import { runGuardHook } from "../src/plugin/guard-hook.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { type KnownRuntime, resolveRuntime, type RuntimeCapability } from "../src/runtimes/index.js";
import type { OpenCodeParts } from "../src/runtimes/opencode/index.js";
import { activityFile } from "../src/sessions/activity.js";
import { failuresFile } from "../src/sessions/failures.js";
import type { SessionRecord } from "../src/sessions/registry.js";
import { settingsFile } from "../src/sessions/sandbox.js";
import { waitFile } from "../src/sessions/wait.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { MINIMAL_ENTRIES } from "./runtime-names.js";

// The Codex helper check's temp folder: a worker's sandbox refuses the real one, /tmp.
const codexTemp = vi.hoisted(() => ({ root: "" }));
vi.mock("../src/runtimes/codex/temp-root.js", () => ({ get HELPER_TEMP_ROOT() { return codexTemp.root; } }));

/** `klyro helper` (klyro-sh/klyro#270): a read-only helper agent as its own process, for a session Klyro started. */

const HELPER = "klyro-brief-reviewer";
const SECOND = { runtimes: { second: { kind: "claude-code", command: "claude-second" } } };
const PROMPT = "Review this brief.\n";

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly options: RunOptions;
}

let home: string;
let stateDir: string;
let configDir: string;
let plugin: string;
let helperPlugin: string;
/** A folder outside every folder a session can write, with the two runtimes' commands. */
let bin: string;
let records: Record<"s1" | "w1", SessionRecord>;
let clock: FakeClock;

beforeEach(async () => {
  home = await tempDir();
  clock = new FakeClock();
  stateDir = join(home, ".local", "state", "klyro");
  configDir = join(home, ".config", "klyro");
  plugin = join(home, "clone", "plugin");
  helperPlugin = join(stateDir, "role-plugin", "helper-0123");
  await cp(join(pluginDir(), "agents"), join(plugin, "agents"), { recursive: true });
  await writeFile(join(plugin, "agents", "klyro-gap.md"), "---\nname: klyro-gap\ntools: Read, , Grep\n---\nx\n");
  await writeFile(join(plugin, "agents", "klyro-bare.md"), "---\nname: klyro-bare\n---\nx\n");
  for (const file of ["bin.js", "node"]) await writeFile(join(home, "clone", file), "");
  for (const dir of [helperPlugin, configDir]) await mkdir(dir, { recursive: true });
  bin = join(home, "opt", "bin");
  for (const name of ["claude", "claude-second"]) await plant(bin, name);
  const record = (name: string, role: SessionRecord["role"], cwd: string): SessionRecord => ({ name, role, ref: `o/r#${name === "s1" ? 1 : 2}`, cwd, startedAt: "2026-12-10T12:00:00.000Z" });
  records = {
    s1: record("s1", "manager", join(stateDir, "managers", "o", "r", "1")),
    w1: { ...record("w1", "worker", join(stateDir, "worktrees", "o", "r", "2")), track: "o/r#1" },
  };
  for (const { name, cwd } of Object.values(records)) {
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "p.md"), PROMPT);
    await mkdir(join(stateDir, "sessions", name), { recursive: true });
    await writeFile(settingsFile(stateDir, name), "{}");
  }
});

/** Writes an executable `name` in `dir` and gives its path. */
async function plant(dir: string, name = "claude", text = "#!/bin/sh\n"): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), text);
  await chmod(join(dir, name), 0o755);
  return join(dir, name);
}

interface Setup {
  readonly from?: "s1" | "w1";
  readonly config?: Record<string, unknown>;
  readonly env?: Record<string, string | undefined>;
  readonly result?: Partial<RunResult>;
  readonly over?: Partial<HelperCommandDeps>;
  /** Text on standard input; undefined stands for a terminal. */
  readonly stdin?: string;
}

/** Runs `klyro helper <args>` from a session's folder with a stubbed Runner. */
async function helper(args: readonly string[], setup: Setup = {}) {
  const from = setup.from ?? "s1";
  const calls: Call[] = [];
  const reads: number[] = [];
  const codes: number[] = [];
  let out = "";
  let err = "";
  const run: Runner = async (program, argv, options = {}) => {
    calls.push({ program, args: argv, options });
    return { code: 0, stdout: "the reply\n", stderr: "", ...setup.result };
  };
  const env: Record<string, string | undefined> = { PATH: bin, HOME: home, KLYRO_SESSION: from, ...setup.env };
  const program = new Command().exitOverride();
  registerHelperCommand(program, {
    run,
    config: async () => parseConfig(setup.config ?? {}),
    clock,
    env,
    home,
    secrets: new FakeSecretStore(),
    stateDir,
    configDir,
    tempRoots: [join(home, "tmp")],
    pluginDir: plugin,
    bin: join(home, "clone", "bin.js"),
    node: join(home, "clone", "node"),
    cwd: () => records[from].cwd,
    sessions: { get: async (name) => Object.values(records).find((r) => r.name === name) },
    buildPlugin: async () => helperPlugin,
    stdin: {
      isTTY: setup.stdin === undefined,
      read: async (maxBytes) => {
        reads.push(maxBytes);
        return Buffer.from(setup.stdin ?? "").subarray(0, maxBytes);
      },
    },
    onSignal: () => () => undefined,
    out: (text) => (out += text),
    err: (text) => (err += text),
    exit: (code) => codes.push(code),
    ...setup.over,
  });
  await program.parseAsync(["node", "klyro", "helper", ...args]);
  return { calls, reads, codes, out, err };
}

/** The value after a flag in the one run's argv. */
function flag(calls: readonly Call[], name: string): string | undefined {
  expect(calls).toHaveLength(1);
  const args = calls[0]?.args ?? [];
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

const FILE = ["--file", "p.md"];

/** The recorded runs, each line parsed; none when there is no file. */
async function recorded(): Promise<unknown[]> {
  const text = await readFile(helperRunsFile(stateDir), "utf8").catch(() => "");
  return text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as unknown);
}

describe("klyro helper", () => {
  it("runs the helper once on the runtime asked for and prints its reply unchanged", async () => {
    const ran = await helper([HELPER, "--runtime", "second", ...FILE], { config: SECOND, result: { stdout: "  \u001b[1mreply\n\n" } });
    expect(ran).toMatchObject({ codes: [0], out: "  \u001b[1mreply\n\n", err: "" });
    expect(ran.calls.map((c) => c.program)).toEqual([join(bin, "claude-second")]);
    expect(flag(ran.calls, "--tools")).toBe("Read,Grep,Glob");
    expect(ran.calls[0]?.options).toMatchObject({ input: PROMPT, timeoutMs: 30 * 60_000 });
  });

  it("takes the calling session's runtime from its recorded role without --runtime", async () => {
    expect((await helper([HELPER, ...FILE])).calls.map((c) => c.program)).toEqual([join(bin, "claude")]);
    const config = { ...SECOND, sessions: { worker: { runtime: "second" } } };
    expect((await helper([HELPER, ...FILE], { from: "w1", config })).calls.map((c) => c.program)).toEqual([join(bin, "claude-second")]);
    expect((await helper([HELPER, ...FILE], { from: "s1", config })).calls.map((c) => c.program)).toEqual([join(bin, "claude")]);
  });

  it("gives the helper its own text, then the owner's additions, without the frontmatter", async () => {
    await mkdir(join(configDir, "prompts"));
    await writeFile(join(configDir, "prompts", `${HELPER}.md`), "Check the numbers twice.\n");
    const system = flag((await helper([HELPER, ...FILE])).calls, "--append-system-prompt") ?? "";
    const body = (await readFile(join(plugin, "agents", `${HELPER}.md`), "utf8")).split("\n---\n").slice(1).join("\n---\n").trim();
    expect(system.startsWith(body)).toBe(true);
    expect(system.indexOf("Check the numbers twice.")).toBeGreaterThan(body.length);
    expect(system).not.toContain("tools:");
  });

  it("uses the session's own settings file and folder, and only the helper plugin", async () => {
    records.s1 = { ...records.s1, plugin: "/role/plugin" };
    for (const from of ["s1", "w1"] as const) {
      const { calls } = await helper([HELPER, ...FILE], { from });
      expect(flag(calls, "--settings")).toBe(await realpath(settingsFile(stateDir, from)));
      expect(flag(calls, "--plugin-dir")).toBe(await realpath(helperPlugin));
      expect(calls[0]?.options.cwd).toBe(records[from].cwd);
    }
  });

  it("takes the model from the config, else from the helper's file", async () => {
    expect(flag((await helper([HELPER, ...FILE], { config: { sessions: { agents: { [HELPER]: "sonnet" } } } })).calls, "--model")).toBe("sonnet");
    expect(flag((await helper([HELPER, ...FILE])).calls, "--model")).toBe("opus");
  });

  it("gives the runtime Klyro's own state folder, clock, local fetch and secret store, and the account's home", async () => {
    const resolve = vi.fn((config: ReturnType<typeof parseConfig>, id: string) => resolveRuntime(config, id));
    const localFetch = vi.fn<typeof fetch>();
    const secrets = new FakeSecretStore();
    await helper([HELPER, ...FILE], { over: { resolve, localFetch, secrets } });
    expect(resolve).toHaveBeenCalledWith(expect.anything(), "claude-code", { clock, request: localFetch, stateDir, home, secrets });
  });

  it("passes no model where the runtime does not list the shipped one, and always the owner's", async () => {
    const over = {
      resolve: (config: ReturnType<typeof parseConfig>, id: string): KnownRuntime => {
        const runtime = resolveRuntime(config, id);
        return { ...runtime, catalog: { ...runtime.catalog, models: ["sonnet"], acceptsOtherModels: true } };
      },
    };
    expect(flag((await helper(["klyro-code-reviewer", ...FILE], { over })).calls, "--model")).toBeUndefined();
    for (const model of ["sonnet", "haiku"]) {
      const config = { sessions: { agents: { "klyro-code-reviewer": model } } };
      expect(flag((await helper(["klyro-code-reviewer", ...FILE], { over, config })).calls, "--model")).toBe(model);
    }
  });

  it("reads the same prompt from standard input", async () => {
    const file = await helper([HELPER, ...FILE]);
    const stdin = await helper([HELPER], { stdin: PROMPT });
    expect(stdin.reads).toEqual([100_001]);
    const plain = ({ calls }: typeof file) => calls.map(({ program, args, options: { signal: _signal, ...options } }) => ({ program, args, options }));
    expect(plain(stdin)).toEqual(plain(file));
    expect(stdin.codes).toEqual([0]);
  });

  it("builds the helper's environment from the session's record, not from the caller's", async () => {
    const env = {
      KLYRO_ROLE: "manager", KLYRO_ROOT: "/x", KLYRO_REF: "other", KLYRO_TRACK: "x/y#9", KLYRO_DEBUG: "1", TMPDIR: "/y", COMPOSE_PROJECT_NAME: "c", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "x",
      NODE_OPTIONS: "--require=/x.js", LD_PRELOAD: "/x.so", DYLD_INSERT_LIBRARIES: "/x.dylib", XDG_CONFIG_HOME: join(home, ".config"),
      BASH_ENV: "/x.sh", ENV: "/x.sh", ZDOTDIR: "/x", SHELLOPTS: "noexec", BASHOPTS: "x", CDPATH: "/x", IFS: "x", "BASH_FUNC_node%%": "() { :; }",
      GIT_DIR: "/x/.git", GIT_SSH_COMMAND: "/x.sh", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "/x.sh", NODE_PATH: "/x", RIPGREP_CONFIG_PATH: "/x/rg", BUN_OPTIONS: "--preload=/x.js", BUN_INSTALL: "/x",
      HTTPS_PROXY: "http://proxy:1", NODE_EXTRA_CA_CERTS: "/ca.pem",
    };
    const { calls } = await helper([HELPER, ...FILE], { from: "w1", env });
    expect(calls[0]?.options.env).toEqual({
      PATH: bin, GIT_DIR: "/dev/null", HTTPS_PROXY: "http://proxy:1", NODE_EXTRA_CA_CERTS: "/ca.pem", HOME: home, KLYRO_SESSION: "w1", KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2", KLYRO_ROOT: records.w1.cwd, KLYRO_TRACK: "o/r#1",
      KLYRO_NODE: join(home, "clone", "node"), KLYRO_STATE_DIR: stateDir, KLYRO_CONFIG_DIR: configDir,
    });
    expect((await helper([HELPER, ...FILE], { from: "s1", env })).calls[0]?.options.env).not.toHaveProperty("KLYRO_TRACK");
  });

  it.each(["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_ENTERPRISE_TOKEN"])("gives the helper no %s that its session still holds, and keeps GH_HOST", async (name) => {
    const { calls } = await helper([HELPER, ...FILE], { from: "w1", env: { [name]: "fixture-value", GH_HOST: "ghe.example" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options.env).not.toHaveProperty(name);
    expect(calls[0]?.options.env).toMatchObject({ GH_HOST: "ghe.example" });
    expect(JSON.stringify(calls.map((c) => [c.args, c.options.env]))).not.toContain("fixture-value");
  });

  it("exits 1 with the runtime's error when the run fails, and tries no other runtime", async () => {
    const ran = await helper([HELPER, "--runtime", "second", ...FILE], { config: SECOND, result: { code: 1, stdout: "part", stderr: "x\nno credit\n" } });
    expect(ran).toMatchObject({ codes: [1], out: "" });
    expect(ran.err).toContain("claude-second exited 1: no credit");
    expect(ran.calls).toHaveLength(1);
  });

  it("aborts the run and exits 1 on a signal", async () => {
    let signalled = (): void => undefined;
    let removed = 0;
    let seen: AbortSignal | undefined;
    let started = (): void => undefined;
    const pending = new Promise<void>((done) => (started = done));
    const run: Runner = (_program, _args, options) =>
      new Promise((done) => {
        seen = options?.signal;
        seen?.addEventListener("abort", () => done({ code: 1, stdout: "", stderr: "aborted" }));
        started();
      });
    const over = { run, onSignal: (handler: () => void) => { signalled = handler; return () => { removed += 1; }; } };
    const ended = helper([HELPER, ...FILE], { over });
    await pending;
    expect(seen?.aborted).toBe(false);
    signalled();
    expect(await ended).toMatchObject({ codes: [1], out: "" });
    expect(seen?.aborted).toBe(true);
    expect(removed).toBe(1);
  });

  it("exits 1 on a signal while it still waits for the prompt, and starts nothing", async () => {
    let signalled = (): void => undefined;
    let reading = (): void => undefined;
    const waiting = new Promise<void>((done) => (reading = done));
    const over = {
      onSignal: (handler: () => void) => { signalled = handler; return () => undefined; },
      stdin: { isTTY: false, read: () => new Promise<Buffer>(() => reading()) },
    };
    const ended = helper([HELPER], { over });
    await waiting;
    signalled();
    expect(await ended).toMatchObject({ codes: [1], calls: [] });
  });

  it("starts nothing when the signal comes during the last check before the start", async () => {
    const stop = new AbortController();
    const { run, calls } = fakeRunner(() => undefined);
    const deps = {
      run, clock, secrets: new FakeSecretStore(), config: parseConfig({}), env: { KLYRO_SESSION: "s1", PATH: bin }, tempRoots: [], home, stateDir, configDir, pluginDir: plugin,
      bin: join(home, "clone", "bin.js"), node: join(home, "clone", "node"),
      cwd: () => records.s1.cwd,
      sessions: { get: async () => records.s1 },
      buildPlugin: async () => { stop.abort(); return helperPlugin; },
      signal: stop.signal,
    };
    const request = { helper: await readOnlyHelper(deps, HELPER), session: await callingSession(deps, HELPER), runtime: "claude-code", prompt: PROMPT };
    await expect(runHelperAgent(deps, request)).rejects.toThrow(/abort/i);
    expect(calls).toEqual([]);
  });

  it("refuses an unknown helper before it reads the prompt", async () => {
    const { reads, codes, err } = await helper(["klyro-nope"], { stdin: PROMPT });
    expect(err).toMatch(/klyro-nope did not run: it is not a helper agent/);
    expect({ reads, codes }).toEqual({ reads: [], codes: [1] });
  });

  it("looks the calling session up once", async () => {
    const names: string[] = [];
    const sessions = { get: async (name: string) => { names.push(name); return records.s1; } };
    expect((await helper([HELPER, ...FILE], { over: { sessions } })).codes).toEqual([0]);
    expect(names).toEqual(["s1"]);
  });

  it("leaves the calling session's own state unchanged", async () => {
    const files = [awayFile(stateDir), activityFile(stateDir, "w1"), failuresFile(stateDir, "w1"), waitFile(stateDir, "w1")];
    for (const file of files) await writeFile(file, `{"from":"${file}"}`);
    const before = await Promise.all(files.map((f) => readFile(f)));
    expect((await helper([HELPER, ...FILE], { from: "w1" })).codes).toEqual([0]);
    expect(await Promise.all(files.map((f) => readFile(f)))).toEqual(before);
  });

  it("lists its options in its help", async () => {
    const program = buildProgram({ env: {}, paths: await tempPaths(), run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0 });
    const help = program.commands.find((c) => c.name() === "helper")?.helpInformation();
    expect(help).toContain("--runtime <id>");
    expect(help).toContain("--file <path>");
  });
});

describe("the program klyro helper starts", () => {
  const NOT_ON_PATH = "claude is not on PATH outside the folders a session can write; set runtimes.claude-code.command to its full path";

  it.each(["s1", "w1"] as const)("starts the runtime's command from the first safe folder, never one planted in the worktree (%s)", async (from) => {
    const planted = join(records[from].cwd, "node_modules", ".bin");
    await plant(planted);
    const { calls, codes } = await helper([HELPER, ...FILE], { from, env: { PATH: [planted, "", ".", "/gone", bin, "/bin"].join(delimiter) } });
    expect(codes).toEqual([0]);
    expect(calls.map((c) => c.program)).toEqual([join(bin, "claude")]);
    expect(calls[0]?.options.env?.PATH).toBe([bin, "/bin"].join(delimiter));
  });

  it("starts nothing when only a planted program is on PATH, or PATH is unset", async () => {
    const planted = join(records.w1.cwd, "node_modules", ".bin");
    await plant(planted);
    for (const PATH of [planted, undefined]) {
      const ran = await helper([HELPER, ...FILE], { from: "w1", env: { PATH } });
      expect(ran).toMatchObject({ calls: [], codes: [1], out: "" });
      expect(ran.err).toContain(`${HELPER} did not run: ${NOT_ON_PATH}. Also, PATH names no folder outside the ones a session can write; add one\n`);
    }
  });

  it("starts nothing for a configured command a session can write, or a relative one", async () => {
    const inside = await plant(join(records.w1.cwd, "tools"));
    const link = join(home, "opt", "claude-link");
    await symlink(inside, link);
    const real = await realpath(inside);
    for (const [command, reason] of [
      [inside, `${inside} is in a folder a session can write; set runtimes.claude-code.command to a path outside them`],
      [link, `${link} is ${real}, which a session can write`],
      ["./claude", "./claude is a relative path; set runtimes.claude-code.command to an absolute path"],
    ] as const) {
      const ran = await helper([HELPER, ...FILE], { from: "w1", config: { runtimes: { "claude-code": { kind: "claude-code", command } } } });
      expect(ran, command).toMatchObject({ calls: [], codes: [1], out: "" });
      expect(ran.err).toContain(`${HELPER} did not run: ${reason}`);
    }
  });

  it("starts nothing with an absolute command when PATH has no safe folder, since an empty PATH can mean the current one", async () => {
    const config = { runtimes: { "claude-code": { kind: "claude-code", command: join(bin, "claude") } } };
    expect((await helper([HELPER, ...FILE], { config })).calls.map((c) => c.program)).toEqual([join(bin, "claude")]);
    const ran = await helper([HELPER, ...FILE], { config, env: { PATH: records.s1.cwd } });
    expect(ran).toMatchObject({ calls: [], codes: [1] });
    expect(ran.err).toContain("PATH names no folder outside the ones a session can write");
  });

  it("keeps out the folders sessions.sandbox.writable names, and the temp roots", async () => {
    const config = { sessions: { sandbox: { writable: ["~/cache"] } } };
    const PATH = [join(home, "cache", "bin"), join(home, "tmp", "bin"), bin].join(delimiter);
    await plant(join(home, "cache", "bin"));
    await plant(join(home, "tmp", "bin"));
    const { calls } = await helper([HELPER, ...FILE], { from: "w1", config, env: { PATH } });
    expect(calls.map((c) => c.program)).toEqual([join(bin, "claude")]);
  });

  it("passes the CLI's clock, state folder and local fetch on", async () => {
    const localFetch = vi.fn<typeof fetch>();
    const paths = await tempPaths();
    const deps = helperCommandDeps({ env: {}, paths, clock, localFetch, run: fakeRunner(() => undefined).run, out: () => {} }, { bin: "/b", node: "/n" });
    expect(deps.clock).toBe(clock);
    expect(deps.localFetch).toBe(localFetch);
    expect(deps.stateDir).toBe(paths.stateDir);
  });

  it("counts the system's temp folders as ones a session can write, and the CLI names no others", async () => {
    const program = { env: {}, paths: await tempPaths(), run: fakeRunner(() => undefined).run, out: () => {} };
    expect(helperCommandDeps(program, { bin: "/b", node: "/n" })).not.toHaveProperty("tempRoots");
    // The test's own folder is under the system's temp folder, so without its tempRoots the same program is refused.
    const { run, calls } = fakeRunner(() => undefined);
    const deps = {
      run, clock, secrets: new FakeSecretStore(), config: parseConfig({}), env: { KLYRO_SESSION: "s1", PATH: bin }, home, stateDir, configDir, pluginDir: plugin,
      bin: join(home, "clone", "bin.js"), node: join(home, "clone", "node"),
      cwd: () => records.s1.cwd,
      sessions: { get: async () => records.s1 },
      buildPlugin: async () => helperPlugin,
      signal: new AbortController().signal,
    };
    const request = { helper: await readOnlyHelper(deps, HELPER), session: await callingSession(deps, HELPER), runtime: "claude-code", prompt: PROMPT };
    await expect(runHelperAgent(deps, request)).rejects.toThrow(NOT_ON_PATH);
    expect(calls).toEqual([]);
  });

  it("runs a worker's helper only on the runtime of its recorded role", async () => {
    for (const env of [{}, { KLYRO_ROLE: "manager" }]) {
      const ran = await helper([HELPER, "--runtime", "second", ...FILE], { from: "w1", config: SECOND, env });
      expect(ran).toMatchObject({ calls: [], codes: [1], out: "" });
      expect(ran.err).toContain(`${HELPER} did not run: a worker's helper runs only on claude-code`);
    }
    expect((await helper([HELPER, "--runtime", "claude-code", ...FILE], { from: "w1", config: SECOND })).codes).toEqual([0]);
    const config = { ...SECOND, sessions: { worker: { runtime: "second" } } };
    expect((await helper([HELPER, "--runtime", "second", ...FILE], { from: "w1", config })).codes).toEqual([0]);
    expect((await helper([HELPER, "--runtime", "claude-code", ...FILE], { from: "w1", config })).calls).toEqual([]);
  });

  it("runs a bound helper on its runtime for every role, and lets a worker name no other", async () => {
    const config = { ...SECOND, sessions: { agentRuntimes: { "klyro-code-reviewer": "second" } } };
    const bound = "klyro-code-reviewer";
    for (const from of ["s1", "w1"] as const) {
      const ran = await helper([bound, ...FILE], { from, config });
      expect(ran.codes).toEqual([0]);
      expect(ran.calls.map((c) => c.program)).toEqual([join(bin, "claude-second")]);
      // Another helper keeps the role's runtime.
      expect((await helper([HELPER, ...FILE], { from, config })).calls.map((c) => c.program)).toEqual([join(bin, "claude")]);
    }
    const refused = await helper([bound, "--runtime", "claude-code", ...FILE], { from: "w1", config });
    expect(refused).toMatchObject({ calls: [], codes: [1], out: "" });
    expect(refused.err).toContain(`${bound} did not run: a worker's helper runs only on second`);
    expect((await helper([bound, "--runtime", "claude-code", ...FILE], { from: "s1", config })).calls.map((c) => c.program)).toEqual([join(bin, "claude")]);
    const failed = await helper([bound, ...FILE], { from: "w1", config, result: { code: 1, stdout: "", stderr: "no credit\n" } });
    expect(failed).toMatchObject({ codes: [1], out: "" });
    expect(failed.calls.map((c) => c.program)).toEqual([join(bin, "claude-second")]);
  });

  it("follows the binding as the config is at each call", async () => {
    const bound = "klyro-code-reviewer";
    let agentRuntimes: Record<string, string | null> = { [bound]: "second" };
    const over = { config: async () => parseConfig({ ...SECOND, sessions: { agentRuntimes } }) };
    expect((await helper([bound, ...FILE], { from: "w1", over })).calls.map((c) => c.program)).toEqual([join(bin, "claude-second")]);
    agentRuntimes = { [bound]: null };
    expect((await helper([bound, ...FILE], { from: "w1", over })).calls.map((c) => c.program)).toEqual([join(bin, "claude")]);
    const ran = await helper([bound, "--runtime", "second", ...FILE], { from: "w1", over });
    expect(ran).toMatchObject({ calls: [], codes: [1] });
    expect(ran.err).toContain("a worker's helper runs only on claude-code");
  });

  it("gives an environment in which git never reads the worktree's config", async () => {
    const repo = join(home, "repo");
    const marker = join(home, "marker");
    const hook = await plant(join(home, "hook"), "fsmonitor", `#!/bin/sh\n: > '${marker}'\n`);
    await mkdir(repo);
    for (const args of [["init", "-q"], ["config", "core.fsmonitor", hook]]) expect((await runProcess("git", args, { cwd: repo })).code).toBe(0);
    const { calls } = await helper([HELPER, ...FILE], { from: "w1", env: { PATH: process.env.PATH + delimiter + bin } });
    const env = calls[0]?.options.env ?? {};
    const exists = () => stat(marker).then(() => true, () => false);
    expect((await runProcess("git", ["status"], { cwd: repo, env })).code).not.toBe(0);
    expect(await exists()).toBe(false);
    // Without GIT_DIR the same call runs the program the config names, so the check above proves something.
    const { GIT_DIR, ...without } = env;
    expect(GIT_DIR).toBe("/dev/null");
    expect((await runProcess("git", ["status"], { cwd: repo, env: without })).code).toBe(0);
    expect(await exists()).toBe(true);
  });
});

describe("klyro helper with the sandbox off", () => {
  const config = { sessions: { sandbox: { enabled: false } } };

  it("still runs with the helper plugin, whose guard keeps the helper in the session's folder", async () => {
    expect(flag((await helper([HELPER, ...FILE], { from: "w1", config })).calls, "--plugin-dir")).toBe(await realpath(helperPlugin));
    const { calls } = await helper([HELPER, ...FILE], { config });
    expect(flag(calls, "--plugin-dir")).toBe(await realpath(helperPlugin));
    const { env = {}, cwd = "" } = calls[0]?.options ?? {};
    const read = (file_path: string) => runGuardHook("guard-helper", env, JSON.stringify({ tool_name: "Read", tool_input: { file_path }, cwd }), env.KLYRO_STATE_DIR ?? "", env.KLYRO_CONFIG_DIR ?? "");
    for (const path of ["/etc/hosts", join(cwd, ".ssh", "id_rsa"), join(stateDir, "sessions.json"), join(configDir, "config.json")]) expect(await read(path), path).toMatch(/"permissionDecision":"deny"/);
    expect(await read(join(cwd, "x.md"))).toBe("");
  });

  it("still refuses a worker's helper on a runtime without os-sandbox", async () => {
    const { calls, err } = await helper([HELPER, ...FILE], { from: "w1", config, over: { resolve: lacking("os-sandbox") } });
    expect(calls).toEqual([]);
    expect(err).toContain("os-sandbox");
  });
});

describe("klyro helper on a codex runtime", () => {
  const REVIEWER = "klyro-code-reviewer";
  const CX = { runtimes: { cx: { kind: "codex" } }, sessions: { agentRuntimes: { [REVIEWER]: "cx" } } };
  const REPLY = ["thread.started", "turn.started", { type: "item.completed", item: { type: "agent_message", text: "no findings" } }, "turn.completed"]
    .map((event) => `${JSON.stringify(typeof event === "string" ? { type: event } : event)}\n`)
    .join("");

  /** Puts `codex` on PATH and gives the folder the check uses as its temp folder. */
  async function codexSetup(): Promise<string> {
    await plant(bin, "codex");
    codexTemp.root = join(home, "check-temp");
    await mkdir(codexTemp.root, { recursive: true });
    return codexTemp.root;
  }

  /** Runs it with `codex` as a fake that passes the check and replies; `answer` replaces what one call does. */
  async function codexHelper(args: readonly string[], setup: Setup = {}, answer: (call: Call) => Promise<RunResult | undefined> = async () => undefined) {
    const temp = await codexSetup();
    const calls: Call[] = [];
    const run: Runner = async (program, argv, options = {}) => {
      const call = { program, args: argv, options };
      calls.push(call);
      return (await answer(call)) ?? { code: 0, stdout: argv[0] === "sandbox" ? HELPER_ISOLATED : REPLY, stderr: "" };
    };
    const resolve = (config: ReturnType<typeof parseConfig>, id: string): KnownRuntime => (id === "cx" ? codexRuntime("cx", { command: "codex" }, { stateDir }) : resolveRuntime(config, id));
    // The run's record and an empty `run` are all it may leave.
    const others = (name: string) => name !== "helper-runs.jsonl" && name !== "run";
    const inRun = () => readdir(join(stateDir, "run")).catch(() => []);
    const before = (await readdir(stateDir)).filter(others);
    const ran = await helper(args, { from: "w1", config: CX, ...setup, over: { run, resolve, ...setup.over } });
    // The disposable folders are gone whatever happened. After a signal the command prints first and the process stays until they are.
    await vi.waitFor(async () => expect([(await readdir(stateDir)).filter(others), await inRun(), await readdir(temp)]).toEqual([before, [], []]));
    return { ...ran, calls, steps: calls.map((call) => call.args[0]) };
  }
  const after = (args: readonly string[], option: string) => args.flatMap((arg, i) => (args[i - 1] === option ? [arg] : []));
  const setting = (args: readonly string[], key: string) => after(args, "-c").find((value) => value.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";

  it("checks the profile, then runs codex exec once, with the prompt on standard input", async () => {
    const ran = await codexHelper([REVIEWER, ...FILE], { config: { ...CX, sessions: { ...CX.sessions, agents: { [REVIEWER]: "gpt-5.5" } } } });
    expect(ran).toMatchObject({ codes: [0], out: "no findings", err: "", steps: ["sandbox", "exec"] });
    expect(ran.calls.map((call) => call.program)).toEqual([join(bin, "codex"), join(bin, "codex")]);
    const { args, options } = ran.calls[1]!;
    expect(args.slice(0, 6)).toEqual(["exec", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--json"]);
    expect(args.slice(-3)).toEqual(["--model", "gpt-5.5", "-"]);
    expect(after(args, "--disable").sort()).toEqual(["apps", "goals", "hooks", "image_generation", "memories", "multi_agent", "multi_agent_v2", "plugins", "tool_suggest", "view_image"]);
    const settings = after(args, "-c");
    expect(settings[0]).toMatch(/^default_permissions="klyro-[0-9a-f]{16}"$/);
    expect(settings[1]).toMatch(/^permissions\.klyro-[0-9a-f]{16}=\{filesystem=/);
    expect(settings.slice(2, -1).sort()).toEqual([
      "agents.enabled=false", 'approval_policy="never"', "project_doc_max_bytes=0", 'shell_environment_policy.inherit="core"', "skills.include_instructions=false", "tools.experimental_request_user_input.enabled=false", 'web_search="disabled"',
    ]);
    expect(settings.at(-1)).toMatch(/^developer_instructions=/);
    for (const call of ran.calls) {
      expect(call.args.join("\n")).not.toContain(PROMPT.trim());
      expect(call.args.filter((arg) => arg === "--sandbox" || arg.startsWith("--dangerously"))).toEqual([]);
    }
    expect(options).toMatchObject({ input: PROMPT, cwd: records.w1.cwd, timeoutMs: 30 * 60_000 });
    expect(options.env).not.toHaveProperty("CODEX_EXEC_SERVER_URL");
    expect(options.signal).toBe(ran.calls[0]?.options.signal);
    expect(options.signal).toBeDefined();
  });

  it("uses one profile for both calls: two reads, no write, and the credentials and temp folders denied", async () => {
    const profiles = async () => {
      const { calls } = await codexHelper([REVIEWER, ...FILE]);
      return calls.map(({ args }) => {
        const name = JSON.parse(setting(args, "default_permissions")) as string;
        const text = setting(args, `permissions.${name}`);
        const [, files = ""] = /^\{filesystem=\{(.*)\},network=\{enabled=false\}\}$/.exec(text) ?? [];
        return { name, text, files };
      });
    };
    const [check, exec] = await profiles();
    expect(check?.name).toMatch(/^klyro-[0-9a-f]{16}$/);
    expect(check?.name).toBe(exec?.name);
    expect((await profiles())[0]?.name).not.toBe(check?.name);
    for (const profile of [check!, exec!]) {
      expect(profile.text).not.toMatch(/write|extends/);
      expect(profile.files.split(",").filter((entry) => !entry.endsWith('="deny"'))).toEqual(['":minimal"="read"', '":workspace_roots"={"."="read"}']);
      const denied = [join(home, ".codex", "auth.json"), join(home, ".ssh"), join(stateDir, "decisions"), join(stateDir, "sessions"), configDir, "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"];
      for (const path of denied) expect(profile.files.split(",")).toContain(`${JSON.stringify(path)}="deny"`);
    }
    // The check adds only its own private file.
    const added = check!.files.split(",").filter((entry) => !exec!.files.split(",").includes(entry));
    expect(added.length).toBeGreaterThan(0);
    for (const entry of added) expect(entry).toMatch(/\/workspace\/private"="deny"$/);
  });

  it("passes the owner's additions unchanged, whatever they hold", async () => {
    const additions = 'Say "no" to C:\\temp\nand\ta tab, then stop.';
    await mkdir(join(configDir, "prompts"));
    await writeFile(join(configDir, "prompts", `${REVIEWER}.md`), additions);
    const { calls } = await codexHelper([REVIEWER, ...FILE]);
    const value = setting(calls[1]!.args, "developer_instructions");
    const text = JSON.parse(value) as string;
    expect(text).toContain(`${additions}\n\nYou read files with shell commands such as`);
    expect(text).toMatch(/There is no Read, Grep or Glob tool.*Nothing can be written\.$/);
  });

  it("starts no exec when the check fails, and names the helper and the check", async () => {
    const isolated = { code: 0, stdout: HELPER_ISOLATED, stderr: "" };
    const leaves = (path: string) => async ({ options }: Call) => { await writeFile(join(options.cwd!, path), "x"); return isolated; };
    const failures: Array<(call: Call) => Promise<RunResult>> = [
      async () => ({ ...isolated, code: 1 }),
      async () => ({ ...isolated, stdout: "" }),
      async () => ({ ...isolated, stdout: `${HELPER_ISOLATED} and more` }),
      async () => { throw new Error("no"); },
      ...["new", ".git/new", "../new", "ordinary"].map(leaves),
      async ({ args }) => { await writeFile(join(args.at(-1)!, "new"), ""); return isolated; },
    ];
    for (const failure of failures) {
      const ran = await codexHelper([REVIEWER, ...FILE], {}, failure);
      expect(ran).toMatchObject({ codes: [1], out: "", steps: ["sandbox"] });
      expect(ran.err).toMatch(/klyro-code-reviewer failed: .*did not pass Klyro's isolation check/);
    }
  });

  it("gives neither call the caller's Codex or OpenAI variables", async () => {
    const env = { CODEX_HOME: "/klyro-test/forged", CODEX_API_KEY: "key-one", OPENAI_API_KEY: "key-two", OPENAI_BASE_URL: "https://forged.example" };
    const { calls } = await codexHelper([REVIEWER, ...FILE], { env });
    for (const call of calls) for (const value of Object.values(env)) expect(JSON.stringify([call.args, call.options.env])).not.toContain(value);
    const [check, exec] = calls.map((call) => call.options);
    const own = join(dirname(check!.cwd!), "home");
    expect(check?.env).toEqual({ PATH: bin, HOME: own, CODEX_HOME: own });
    expect(Object.keys(exec!.env!).filter((name) => /^(CODEX|OPENAI)_/.test(name))).toEqual([]);
  });

  it("stops at a signal during the check or the run, and gives no reply", async () => {
    for (const during of ["sandbox", "exec"]) {
      let signalled = (): void => undefined;
      let removed = 0;
      const over = { onSignal: (handler: () => void) => { signalled = handler; return () => { removed += 1; }; } };
      const stop = new AbortController();
      const temp = await codexSetup();
      const started: string[] = [];
      const run: Runner = async (_program, args) => {
        started.push(args[0]!);
        if (args[0] === during) stop.abort();
        return { code: 0, stdout: args[0] === "sandbox" ? HELPER_ISOLATED : REPLY, stderr: "" };
      };
      const input = { command: "/c/codex", system: "s", prompt: "p", model: null, tools: [], settingsFile: "", pluginDir: "", cwd: records.w1.cwd, env: { HOME: home, PATH: bin }, timeoutMs: 5, signal: stop.signal };
      expect(await codexRuntime("cx", { command: "codex" }, { stateDir }).runHelper!(run, input)).toEqual({ ok: false, error: "/c/codex was stopped" });
      expect(started).toEqual(during === "sandbox" ? ["sandbox"] : ["sandbox", "exec"]);
      expect(await readdir(temp)).toEqual([]);
      // Through the command, the caller's signal ends it with exit code 1.
      const ran = await codexHelper([REVIEWER, ...FILE], { over }, async ({ args }) => { if (args[0] === during) signalled(); return undefined; });
      expect(ran).toMatchObject({ codes: [1], out: "" });
      expect(removed).toBe(1);
    }
  });

  it("gives an error for a run that timed out", async () => {
    const ran = await codexHelper([REVIEWER, ...FILE], {}, async ({ args }) => (args[0] === "exec" ? { code: 124, stdout: REPLY, stderr: "codex: timed out" } : undefined));
    expect(ran).toMatchObject({ codes: [1], out: "" });
    expect(ran.err).toContain("exited 124: codex: timed out");
  });

  it("records a run that a signal stops while it runs, and one that times out", async () => {
    const at = clock.now();
    const line = { at, ms: 7_000, session: "w1", role: "worker", ref: "o/r#2", helper: REVIEWER, runtime: "cx" };
    let signalled = (): void => undefined;
    const over = { onSignal: (handler: () => void) => { signalled = handler; return () => undefined; } };
    await codexHelper([REVIEWER, ...FILE], { over }, async ({ args }) => {
      if (args[0] !== "exec") return undefined;
      signalled();
      clock.advance(7_000);
      return { code: 1, stdout: "", stderr: "" };
    });
    await vi.waitFor(async () => expect(await recorded()).toEqual([{ ...line, result: "stopped" }]));
    await codexHelper([REVIEWER, ...FILE], {}, async ({ args }) => (args[0] === "exec" ? { code: 124, stdout: "", stderr: "codex: timed out" } : undefined));
    expect((await recorded())[1]).toEqual({ ...line, at: at + 7_000, ms: 0, result: "failed" });
  });

  it("runs no helper that is not bound to it, for any role", async () => {
    const ran = await codexHelper(["klyro-premise-checker", "--runtime", "cx", ...FILE], { from: "s1" });
    expect(ran).toMatchObject({ calls: [], codes: [1], out: "" });
    expect(ran.err).toContain("sessions.agentRuntimes.klyro-premise-checker");
    expect((await codexHelper([REVIEWER, "--runtime", "cx", ...FILE], { from: "s1" })).codes).toEqual([0]);
  });

  it("runs an unbound helper for a session whose own role runs on it, and for no session on Claude Code", async () => {
    const { runtimes } = CX;
    const onCodex = { runtimes, sessions: { worker: { runtime: "cx" } } };
    for (const args of [[REVIEWER, ...FILE], [REVIEWER, "--runtime", "cx", ...FILE]]) {
      expect(await codexHelper(args, { config: onCodex })).toMatchObject({ codes: [0], out: "no findings", steps: ["sandbox", "exec"] });
    }
    // The worker's role is on Codex, the manager's is not; then neither is.
    for (const [from, config] of [["s1", onCodex], ["s1", { runtimes }], ["w1", { runtimes }]] as const) {
      expect(await codexHelper([REVIEWER, "--runtime", "cx", ...FILE], { from, config }), from).toMatchObject({ calls: [], codes: [1], out: "" });
    }
  });

  it("starts an unbound helper there without the model the owner set for Claude Code, and a bound one with its own", async () => {
    const model = async (config: Record<string, unknown>) => after((await codexHelper([REVIEWER, ...FILE], { config })).calls[1]!.args, "--model");
    const worker = { runtime: "cx" };
    expect(await model({ runtimes: CX.runtimes, sessions: { worker, agents: { [REVIEWER]: "opus" } } })).toEqual([]);
    expect(await model({ runtimes: CX.runtimes, sessions: { worker, agents: { [REVIEWER]: "gpt-5.5" }, agentRuntimes: { [REVIEWER]: "cx" } } })).toEqual(["gpt-5.5"]);
  });

  it("runs a helper bound to another runtime only there, also for a session whose role runs on it", async () => {
    const config = { runtimes: { ...CX.runtimes, ...SECOND.runtimes }, sessions: { manager: { runtime: "cx" }, worker: { runtime: "cx" }, agentRuntimes: { [REVIEWER]: "second" } } };
    for (const from of ["s1", "w1"] as const) {
      expect((await codexHelper([REVIEWER, ...FILE], { from, config })).calls.map((c) => c.program)).toEqual([join(bin, "claude-second")]);
      expect(await codexHelper([REVIEWER, "--runtime", "cx", ...FILE], { from, config }), from).toMatchObject({ calls: [], codes: [1], out: "" });
    }
    // Its unbound helpers still run on the manager's own runtime.
    expect((await codexHelper(["klyro-premise-checker", "--runtime", "cx", ...FILE], { from: "s1", config })).codes).toEqual([0]);
  });
});

describe("klyro helper on an opencode runtime", () => {
  const REVIEWER = "klyro-code-reviewer";
  const OC = { runtimes: { oc: MINIMAL_ENTRIES.opencode }, sessions: { agentRuntimes: { [REVIEWER]: "oc" } } };

  /** The store `klyro helper` gets from the CLI itself, over a fake one that counts its reads. */
  async function wired(args: readonly string[], config: Record<string, unknown>) {
    const store = new FakeSecretStore();
    store.data.values.set("opencode-key", "a made-up value");
    const { secrets } = helperCommandDeps({ env: {}, paths: await tempPaths(), run: fakeRunner(() => undefined).run, out: () => {}, secretStore: store }, { bin: "/b", node: "/n" });
    const runOpenCode = vi.fn<NonNullable<OpenCodeParts["runOpenCode"]>>(async () => ({ ok: true, reply: "no findings" }));
    const findRipgrep = vi.fn<NonNullable<OpenCodeParts["findRipgrep"]>>(async () => ({ file: "/opt/rg", libraries: [] }));
    const openCode: OpenCodeParts = { runOpenCode, findRipgrep, refuseManaged: async () => undefined, sandboxHolds: async () => ({ ok: true, detail: "it holds" }) };
    await plant(bin, "opencode");
    const ran = await helper(args, { from: "w1", config, result: { stdout: "opencode v2.6.7\n" }, over: { secrets, resolve: (loaded, id, deps) => resolveRuntime(loaded, id, { ...deps, openCode }) } });
    return { ...ran, runOpenCode, findRipgrep, reads: store.data.reads };
  }

  it("runs a bound helper with the stored key, the session's folder and the account's home folder", async () => {
    const ran = await wired([REVIEWER, ...FILE], OC);
    expect(ran).toMatchObject({ codes: [0], out: "no findings", err: "", reads: 1 });
    // The test's own `bin` is in the temp folder, which a session can write.
    expect(ran.findRipgrep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ home, stateDir, cwd: records.w1.cwd, path: "" }));
    expect(ran.runOpenCode).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: join(bin, "opencode"), key: "a made-up value", prompt: PROMPT, read: { folder: records.w1.cwd, ripgrep: "/opt/rg", libraries: [] } }));
    expect(JSON.stringify(ran.calls)).not.toContain("a made-up value");
  });

  it("runs no helper there that is not bound to it, and reads no secret for one on another runtime", async () => {
    const unbound = await wired(["klyro-premise-checker", "--runtime", "oc", ...FILE], OC);
    expect(unbound).toMatchObject({ codes: [1], calls: [], reads: 0 });
    expect(await wired([HELPER, ...FILE], OC)).toMatchObject({ codes: [0], reads: 0 });
    expect(unbound.runOpenCode).not.toHaveBeenCalled();
  });
});

describe("the record of a klyro helper run", () => {
  /** A Runner that takes `ms` and gives `result`. */
  const takes = (ms: number, result: Partial<RunResult>): Runner => async () => {
    clock.advance(ms);
    return { code: 0, stdout: "", stderr: "", ...result };
  };
  const line = (result: string, ms: number) => ({ at: clock.now() - ms, ms, session: "w1", role: "worker", ref: "o/r#2", helper: HELPER, runtime: "claude-code", result });
  const from = "w1";

  it("is one line with the registry's session, role and ref, whatever the environment says", async () => {
    const env = { KLYRO_ROLE: "manager", KLYRO_REF: "x/y#9" };
    expect(await helper([HELPER, ...FILE], { from, env, over: { run: takes(45_000, { stdout: "reply" }) } })).toMatchObject({ codes: [0], out: "reply", err: "" });
    expect(await recorded()).toEqual([line("ok", 45_000)]);
    expect((await stat(helperRunsFile(stateDir))).mode & 0o777).toBe(0o600);
  });

  it("says failed for a runtime's error and for a timeout", async () => {
    for (const code of [1, 124]) {
      await rm(helperRunsFile(stateDir), { force: true });
      expect((await helper([HELPER, ...FILE], { from, over: { run: takes(2_000, { code, stderr: "claude: timed out" }) } })).codes).toEqual([1]);
      expect(await recorded()).toEqual([line("failed", 2_000)]);
    }
  });

  it("says failed, never refused, when the runtime throws once it was started", async () => {
    const resolve = (config: ReturnType<typeof parseConfig>, id: string): KnownRuntime => ({ ...resolveRuntime(config, id), runHelper: async () => { clock.advance(4_000); throw new Error("no cleanup"); } });
    expect(await helper([HELPER, ...FILE], { from, over: { resolve } })).toMatchObject({ codes: [1], out: "", err: `klyro helper: ${HELPER} failed: no cleanup\n` });
    expect(await recorded()).toEqual([line("failed", 4_000)]);
  });

  it("says stopped for a run that a signal ended, once the killed run returns", async () => {
    let signalled = (): void => undefined;
    let end = (): void => undefined;
    const run: Runner = () =>
      new Promise((done) => {
        end = () => done({ code: 143, stdout: "", stderr: "" });
        signalled();
      });
    const ran = await helper([HELPER, ...FILE], { from, over: { run, onSignal: (handler) => { signalled = handler; return () => undefined; } } });
    expect(ran).toMatchObject({ codes: [1], out: "", err: `klyro helper: ${HELPER} was stopped\n` });
    expect(await recorded()).toEqual([]);
    clock.advance(3_000);
    end();
    await vi.waitFor(async () => expect(await recorded()).toEqual([line("stopped", 3_000)]));
  });

  it("says refused when a check or the helper's plugin stops it", async () => {
    expect((await helper([HELPER, ...FILE], { from, env: { PATH: "/gone" } })).calls).toEqual([]);
    expect(await recorded()).toEqual([line("refused", 0)]);
    const ran = await helper([HELPER, ...FILE], { from, over: { buildPlugin: async () => { throw new Error("no space"); } } });
    expect(ran).toMatchObject({ calls: [], codes: [1], err: "klyro helper: no space\n" });
    expect(await recorded()).toEqual([line("refused", 0), line("refused", 0)]);
  });

  it("holds no text of the prompt, the reply or an error", async () => {
    await writeFile(join(records.w1.cwd, "p.md"), "MARKER-PROMPT");
    await helper([HELPER, ...FILE], { from, over: { run: takes(1, { stdout: "MARKER-REPLY" }) } });
    const failed = await helper([HELPER, ...FILE], { from, over: { run: takes(1, { code: 1, stderr: "MARKER-ERROR" }) } });
    expect(failed.err).toContain("MARKER-ERROR");
    expect(await recorded()).toHaveLength(2);
    expect(await readFile(helperRunsFile(stateDir), "utf8")).not.toContain("MARKER");
  });

  it("is not written for a call that ends before the helper's checks", async () => {
    await helper(["klyro-nope", ...FILE]);
    await helper([HELPER, ...FILE], { env: { KLYRO_SESSION: "ghost" } });
    await helper([HELPER]);
    await helper([HELPER, "--runtime", "x y", ...FILE]);
    await helper([HELPER, ...FILE], { over: { config: async () => { throw new Error("bad config"); } } });
    expect(await recorded()).toEqual([]);
  });

  it("is not written when the signal comes before the start", async () => {
    let signalled = (): void => undefined;
    const over: Partial<HelperCommandDeps> = {
      onSignal: (handler) => { signalled = handler; return () => undefined; },
      buildPlugin: async () => { signalled(); return helperPlugin; },
    };
    expect(await helper([HELPER, ...FILE], { from, over })).toMatchObject({ calls: [], codes: [1] });
    // The command ends at the signal, before its last check does. A whole second run outlasts that check.
    await helper([HELPER, ...FILE], { from });
    expect(await recorded()).toEqual([line("ok", 0)]);
  });

  it("costs one line on standard error, never the reply, when it cannot be written", async () => {
    const file = helperRunsFile(stateDir);
    await mkdir(file);
    const ran = await helper([HELPER, ...FILE]);
    expect(ran).toMatchObject({ codes: [0], out: "the reply\n" });
    expect(ran.err).toMatch(/^klyro helper: this run is not recorded in [^\n]*helper-runs\.jsonl: [^\n]+\n$/);
    await rm(file, { recursive: true });
    // A link is not followed.
    const target = join(home, "target");
    await writeFile(target, "");
    await symlink(target, file);
    expect(await helper([HELPER, ...FILE])).toMatchObject({ codes: [0], out: "the reply\n", err: expect.stringContaining(file) as string });
    expect(await readFile(target, "utf8")).toBe("");
  });
});

/** A runtime without one capability, or without `runHelper`. */
function lacking(what: RuntimeCapability | "runHelper"): (config: ReturnType<typeof parseConfig>, id: string) => KnownRuntime {
  return (config, id) => {
    const { runHelper, ...runtime } = resolveRuntime(config, id);
    const capabilities = new Set(runtime.capabilities);
    if (what !== "runHelper") capabilities.delete(what);
    return { ...runtime, capabilities, ...(what !== "runHelper" && runHelper !== undefined ? { runHelper } : {}) };
  };
}

describe("klyro helper refuses, with nothing started", () => {
  async function refused(args: readonly string[], names: string | RegExp, setup: Setup = {}) {
    const ran = await helper(args, setup);
    expect(ran.err).toMatch(names);
    expect(ran).toMatchObject({ calls: [], codes: [1], out: "" });
    return ran;
  }

  it("a helper that is not shipped, or not read-only", async () => {
    await refused(["klyro-nope", ...FILE], /klyro-nope did not run: it is not a helper agent/);
    await refused(["klyro-editor", ...FILE], /klyro-editor did not run: .*it has Bash, Edit, Write/);
    await refused(["klyro-gap", ...FILE], /klyro-gap did not run: its tools line has an empty name/);
    await refused(["klyro-bare", ...FILE], /klyro-bare did not run: its file names no tools/);
  });

  it("a runtime that is not configured, or lacks what a helper needs", async () => {
    await refused([HELPER, "--runtime", "x y", ...FILE], /the runtime x y is not configured/);
    expect(await recorded()).toEqual([]);
    await refused([HELPER, "--runtime", "nope", ...FILE], /klyro-brief-reviewer did not run: the runtime nope is not configured/);
    for (const what of ["runHelper", "tool-limits", "file-deny-rules", "pre-tool-hook"] as const) {
      await refused([HELPER, ...FILE], new RegExp(`${HELPER} did not run: the runtime claude-code lacks ${what}\n`), { over: { resolve: lacking(what) } });
    }
  });

  it("a worker's helper without os-sandbox, whatever the config or KLYRO_ROLE says", async () => {
    const over = { resolve: lacking("os-sandbox") };
    await refused([HELPER, ...FILE], /lacks os-sandbox/, { from: "w1", over });
    await refused([HELPER, ...FILE], /lacks os-sandbox/, { from: "w1", over, config: { sessions: { sandbox: { whenUnavailable: "guard-only" } } } });
    await refused([HELPER, ...FILE], /lacks os-sandbox/, { from: "w1", over, env: { KLYRO_ROLE: "manager" } });
    // A manager's helper does not need it.
    expect((await helper([HELPER, ...FILE], { over })).codes).toEqual([0]);
  });

  it("a caller that is not a session Klyro started", async () => {
    await refused([HELPER, ...FILE], /KLYRO_SESSION is not set/, { env: { KLYRO_SESSION: undefined } });
    await refused([HELPER, ...FILE], /KLYRO_SESSION is not a session name: \.\.\/x/, { env: { KLYRO_SESSION: "../x" } });
    await mkdir(join(stateDir, "sessions", "ghost"));
    await writeFile(settingsFile(stateDir, "ghost"), "{}");
    await refused([HELPER, ...FILE], /KLYRO_SESSION names ghost/, { env: { KLYRO_SESSION: "ghost" } });
  });

  it("a session named from outside its folder", async () => {
    await refused([HELPER, ...FILE], /does not run in the folder of the session s1/, { env: { KLYRO_SESSION: "s1" }, from: "w1" });
  });

  it("a session without a settings file, or with one outside the sessions folder", async () => {
    const file = settingsFile(stateDir, "s1");
    await rm(file);
    await refused([HELPER, ...FILE], /the session s1 has no settings file/);
    await writeFile(join(home, "loose.json"), "{}");
    await symlink(join(home, "loose.json"), file);
    await refused([HELPER, ...FILE], /the settings file of the session s1 is outside/);
  });

  it("a helper plugin that Klyro did not generate", async () => {
    const outside = join(home, "helper-x");
    const other = join(stateDir, "role-plugin", "0123");
    const nested = join(helperPlugin, "helper-y");
    for (const dir of [outside, other, nested]) {
      await mkdir(dir);
      await refused([HELPER, ...FILE], /the helper plugin .* is not a generated folder/, { over: { buildPlugin: async () => dir } });
    }
  });

  it("a CLI or Node that is not there, since the guard could not start", async () => {
    await refused([HELPER, ...FILE], /Klyro's CLI is not at \/gone\/bin\.js/, { over: { bin: "/gone/bin.js" } });
    await refused([HELPER, ...FILE], /Node is not at \/gone\/node/, { over: { node: "/gone/node" } });
  });

  it("an empty or too long prompt, reading no more than it needs", async () => {
    await refused([HELPER], /the prompt is empty/, { stdin: "" });
    await refused([HELPER], /over 100000 bytes/, { stdin: "x".repeat(100_001) });
    await refused([HELPER], /over 100000 bytes/, { stdin: "\u20ac".repeat(33_334) });
    expect((await refused([HELPER], /over 100000 bytes/, { stdin: "x".repeat(200_000) })).reads).toEqual([100_001]);
    expect((await helper([HELPER], { stdin: "x".repeat(100_000) })).codes).toEqual([0]);
    await writeFile(join(records.s1.cwd, "long.md"), "\u20ac".repeat(33_334));
    await refused([HELPER, "--file", "long.md"], /long\.md is over 100000 bytes/);
    expect((await refused([HELPER], /no prompt: give --file/)).reads).toEqual([]);
  });

  it("a --file outside the session's folder", async () => {
    const { cwd } = records.s1;
    await writeFile(join(cwd, "..", "outside.md"), "x");
    await refused([HELPER, "--file", "../outside.md"], /outside\.md is outside the session's folder/);
    await symlink(join(cwd, "..", "outside.md"), join(cwd, "link.md"));
    await refused([HELPER, "--file", "link.md"], /link\.md is outside the session's folder/);
    const temp = join(await tempDir(), "t.md");
    await writeFile(temp, "x");
    await refused([HELPER, "--file", temp], /t\.md is outside the session's folder/);
    // Called from the home folder, the session's own check refuses before the file is looked at.
    await mkdir(join(home, ".ssh"));
    await writeFile(join(home, ".ssh", "id_rsa"), "DUMMY");
    await refused([HELPER, "--file", ".ssh/id_rsa"], /does not run in the folder of the session s1/, { over: { cwd: () => home } });
    await refused([HELPER, "--file", join(home, ".ssh", "id_rsa")], /is a protected Klyro or credential path/);
  });

  it("a --file in .klyro-helper/ until its .gitignore keeps git from adding what is there", async () => {
    const dir = join(records.w1.cwd, ".klyro-helper");
    await mkdir(dir);
    await writeFile(join(dir, "p.md"), PROMPT);
    const args = [HELPER, "--file", ".klyro-helper/p.md"];
    const asks = /write a \.gitignore that holds only \* in \.klyro-helper\/ first/;
    await refused(args, asks, { from: "w1" });
    for (const text of ["", "*.md\n", "*\n!p.md\n", " *\n", "*\t\n"]) {
      await writeFile(join(dir, ".gitignore"), text);
      await refused(args, asks, { from: "w1" });
    }
    for (const text of ["*", "*\n"]) {
      await writeFile(join(dir, ".gitignore"), text);
      expect((await helper(args, { from: "w1" })).codes).toEqual([0]);
    }
    // Git does not follow a linked .gitignore, whatever its target holds.
    await writeFile(join(records.w1.cwd, "star"), "*\n");
    await rm(join(dir, ".gitignore"));
    await symlink(join(records.w1.cwd, "star"), join(dir, ".gitignore"));
    await refused(args, asks, { from: "w1" });
  });

  it("a --file in a .klyro-helper/ that is a link, whatever .gitignore is where it leads", async () => {
    const { cwd } = records.w1;
    await mkdir(join(cwd, "notes"));
    await writeFile(join(cwd, "notes", "p.md"), PROMPT);
    await symlink("notes", join(cwd, ".klyro-helper"));
    const args = [HELPER, "--file", ".klyro-helper/p.md"];
    await refused(args, /\.klyro-helper is a link/, { from: "w1" });
    await writeFile(join(cwd, "notes", ".gitignore"), "*\n");
    await refused(args, /\.klyro-helper is a link/, { from: "w1" });
  });

  it("a --file that is a protected path, a FIFO or missing", async () => {
    const { cwd } = records.s1;
    await symlink(settingsFile(stateDir, "w1"), join(cwd, "settings.md"));
    await refused([HELPER, "--file", "settings.md"], /settings\.md is a protected Klyro or credential path; klyro helper reads only/);
    const signIn = join(stateDir, "codex-home", "auth.json");
    await mkdir(dirname(signIn), { recursive: true });
    await writeFile(signIn, "DUMMY");
    await refused([HELPER, "--file", signIn], /auth\.json is a protected Klyro or credential path/);
    expect((await runProcess("mkfifo", [join(cwd, "fifo")])).code).toBe(0);
    await refused([HELPER, "--file", "fifo"], /fifo is not a regular file/);
    await refused([HELPER, "--file", "none.md"], /none\.md does not exist/);
  });

  it("folders other than Klyro's default ones", async () => {
    await refused([HELPER, ...FILE], /KLYRO_STATE_DIR must be/, { env: { KLYRO_STATE_DIR: "/x" } });
    await refused([HELPER, ...FILE], /Klyro's state folder is \/x/, { over: { stateDir: "/x" } });
    await refused([HELPER, ...FILE], /Klyro's config folder is \/x/, { over: { configDir: "/x" } });
  });
});

describe("helperPaths", () => {
  const paths = { stateDir: "/h/.local/state/klyro", configDir: "/h/.config/klyro" };

  it("gives the default folders of the real home, also when a variable names them", () => {
    expect(helperPaths({ HOME: "/h" }, "/h")).toEqual(paths);
    expect(helperPaths({ HOME: "/h/", XDG_CONFIG_HOME: "/h/.config", XDG_STATE_HOME: "/h/.local/state/" }, "/h")).toEqual(paths);
    expect(helperPaths({ HOME: "/h", KLYRO_STATE_DIR: paths.stateDir, KLYRO_CONFIG_DIR: paths.configDir }, "/h")).toEqual(paths);
    // The XDG spec ignores a relative value, and so does Klyro everywhere.
    expect(helperPaths({ HOME: "/h", XDG_STATE_HOME: "x" }, "/h")).toEqual(paths);
  });

  it("refuses another home or folder and names the variable", () => {
    for (const [name, value] of [["HOME", "/fake"], ["HOME", undefined], ["XDG_CONFIG_HOME", "/other"], ["XDG_STATE_HOME", "/other"], ["KLYRO_STATE_DIR", "/x"], ["KLYRO_CONFIG_DIR", "/x"]] as const) {
      expect(() => helperPaths({ HOME: "/h", [name]: value }, "/h"), name).toThrow(new RegExp(`^${name} must be`));
    }
  });
});
