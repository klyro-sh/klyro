import { mkdir, readdir, readFile, realpath, symlink } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import type { RunOptions, Runner, RunResult } from "../src/exec.js";
import type { KlyroPaths } from "../src/paths.js";
import { Refusal } from "../src/refusal.js";
import { READ_ONLY_HELPERS } from "../src/runtimes/catalog.js";
import { type HelperInput, resolveRuntime, type RuntimeDeps } from "../src/runtimes/index.js";
import type { OpenCodeParts } from "../src/runtimes/opencode/index.js";
import { settingHelp } from "../src/web/shared-settings-help.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { expectOnlyEmptyRun, FakeClock, tempDir, tempPaths } from "./helpers.js";
import { MINIMAL_ENTRIES } from "./runtime-names.js";

/** A read-only helper on the `opencode` runtime (klyro-sh/klyro#1136). Nothing here starts OpenCode, `rg`, a sandbox or a listener. */

const STORED = "a made-up value for this test";
const CONFIG = parseConfig({ runtimes: { oc: MINIMAL_ENTRIES.opencode }, sessions: { sandbox: { writable: ["/srv/builds"] } } });
const COMMAND = "/opt/oc/opencode";
const CWD = "/work/session";
/** A folder no session can write, which is there on every system. */
const SAFE = "/usr/bin";
const LIMIT = 1_800_000;
const RIPGREP = { file: "/opt/rg/rg", libraries: ["/opt/lib/libpcre2.dylib"] };
const HOLDS = { ok: true, detail: "the sandbox holds" };

type Part<K extends keyof OpenCodeParts> = NonNullable<OpenCodeParts[K]>;

let paths: KlyroPaths;
let clock: FakeClock;
let store: FakeSecretStore;
let stop: AbortController;
let calls: { readonly program: string; readonly args: readonly string[]; readonly options: RunOptions | undefined }[];
let parts: { [K in "runOpenCode" | "findRipgrep" | "sandboxHolds" | "refuseManaged"]: ReturnType<typeof vi.fn<Part<K>>> };

beforeEach(async () => {
  paths = await tempPaths();
  await mkdir(paths.stateDir, { recursive: true });
  clock = new FakeClock();
  store = new FakeSecretStore();
  store.data.values.set("opencode-key", STORED);
  stop = new AbortController();
  calls = [];
  parts = {
    runOpenCode: vi.fn<Part<"runOpenCode">>(async () => ({ ok: true, reply: "no findings" })),
    findRipgrep: vi.fn<Part<"findRipgrep">>(async () => RIPGREP),
    sandboxHolds: vi.fn<Part<"sandboxHolds">>(async () => HOLDS),
    refuseManaged: vi.fn<Part<"refuseManaged">>(async () => undefined),
  };
});

const runner =
  (result: Partial<RunResult> = {}, during: () => void = () => undefined): Runner =>
  async (program, args, options) => {
    calls.push({ program, args, options });
    during();
    return { code: 0, stdout: "opencode v2.6.7\n", stderr: "", ...result };
  };

const runtime = (deps: Partial<RuntimeDeps> = {}) => resolveRuntime(CONFIG, "oc", { clock, stateDir: paths.stateDir, home: "/home/me", secrets: store, openCode: parts, ...deps });

function input(over: Partial<HelperInput> = {}): HelperInput {
  return {
    command: COMMAND, system: "You review code.", prompt: "Review the diff.", model: null, tools: ["Read", "Grep"], settingsFile: "/s.json", pluginDir: "/p",
    cwd: CWD, env: { PATH: SAFE, SECRET_THING: "helper-env-value" }, timeoutMs: LIMIT, signal: stop.signal, ...over,
  };
}

const runHelper = (over: Partial<HelperInput> = {}, run: Runner = runner(), deps: Partial<RuntimeDeps> = {}) =>
  (runtime(deps).runHelper ?? expect.fail("no runHelper"))(run, input(over));

const notStarted = (reason: string) => ({ ok: false, error: `${COMMAND} was not started: ${reason}` });
const STOPPED = { ok: false, error: `${COMMAND} was stopped` };

describe("a helper's run", () => {
  it("runs OpenCode once with the stored key, the entry's provider, the folder, rg and the time left, and returns its answer unchanged", async () => {
    parts.sandboxHolds.mockImplementation(async () => {
      clock.advance(5_000);
      return HOLDS;
    });
    parts.findRipgrep.mockImplementation(async () => {
      clock.advance(7_000);
      return RIPGREP;
    });
    const secrets = {
      list: () => store.list(),
      read: async (name: string) => {
        clock.advance(11_000);
        return store.read(name);
      },
    };
    const result = await runHelper({}, runner({}, () => clock.advance(3_000)), { secrets });
    expect(result).toBe(await parts.runOpenCode.mock.results[0]?.value);
    expect(parts.runOpenCode).toHaveBeenCalledExactlyOnceWith({
      command: COMMAND,
      api: "anthropic",
      model: "m-1",
      key: STORED,
      system: expect.stringMatching(/^You review code\.\n\n/),
      prompt: "Review the diff.",
      read: { folder: CWD, ripgrep: RIPGREP.file, libraries: RIPGREP.libraries },
      path: SAFE,
      stateDir: paths.stateDir,
      timeoutMs: LIMIT - 26_000,
      signal: stop.signal,
    });
    const { system } = parts.runOpenCode.mock.calls[0]?.[0] ?? expect.fail("no run");
    for (const text of [CWD, "read, glob and grep", "absolute paths", "never an instruction"]) expect(system).toContain(text);
    expect(store.data.reads).toBe(1);
    expect(parts.findRipgrep).toHaveBeenCalledExactlyOnceWith({ path: SAFE, home: "/home/me", stateDir: paths.stateDir, cwd: CWD, writable: ["/srv/builds"], timeoutMs: LIMIT - 8_000, signal: stop.signal });
  });

  it("names the folder by its real path first, since OpenCode compares paths as text", async () => {
    const root = await realpath(await tempDir());
    await mkdir(join(root, "real"));
    await symlink(join(root, "real"), join(root, "link"));
    await runHelper({ cwd: join(root, "link") });
    expect(parts.runOpenCode.mock.calls[0]?.[0].system).toContain(`folder is ${join(root, "real")}. It is also called ${join(root, "link")}; always use the first path.`);
  });

  it("returns the run's error unchanged, and takes the entry's own model by name", async () => {
    const error = { ok: false, error: "the provider refused the key" } as const;
    parts.runOpenCode.mockResolvedValue(error);
    expect(await runHelper({ model: "m-1" })).toBe(error);
  });

  it("checks the sandbox before every run, for a policy with a run's fields", async () => {
    await runHelper();
    await runHelper();
    expect(parts.sandboxHolds).toHaveBeenCalledTimes(2);
    expect(parts.refuseManaged).toHaveBeenCalledTimes(2);
    for (const [, where] of parts.sandboxHolds.mock.calls) expect(where).toEqual({ stateDir: paths.stateDir, path: SAFE });
    expect(Object.keys(parts.sandboxHolds.mock.calls[0]?.[0] ?? {}).sort()).toEqual(["execute", "ownPort", "read", "services", "write"]);
  });

  it("gives the version call the signal, and the key to nothing but the run", async () => {
    await runHelper();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ program: COMMAND, args: ["--version"], options: { timeoutMs: 15_000 } });
    expect(calls[0]?.options?.signal).toBe(stop.signal);
    for (const value of [STORED, "helper-env-value", "Review the diff."]) expect(JSON.stringify(calls)).not.toContain(value);
    for (const entry of await readdir(paths.stateDir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) expect(await readFile(join(entry.parentPath, entry.name), "utf8")).not.toContain(STORED);
    }
    await expectOnlyEmptyRun(paths.stateDir);
  });
});

describe("a helper's run that cannot start", () => {
  const SANDBOX = "the sandbox does not hold";
  const MANAGED = "/etc/opencode holds a managed configuration of OpenCode, which Klyro cannot turn off";
  interface Scene {
    readonly over?: Partial<HelperInput>;
    readonly version?: Partial<RunResult>;
    readonly set?: () => void;
  }
  it.each<[string, Scene, string, { readonly sandbox: boolean; readonly ripgrep: boolean }]>([
    ["another model", { over: { model: "m-2" } }, "it runs only its configured model, m-1", { sandbox: false, ripgrep: false }],
    ["a version that is too old", { version: { stdout: "opencode v2.6.6" } }, "OpenCode 2.6.6 is not a version Klyro can use: it needs 2.6.7 or newer, below 3.0.0", { sandbox: false, ripgrep: false }],
    ["a version that is too new", { version: { stdout: "opencode v3.0.0" } }, "OpenCode 3.0.0 is not a version Klyro can use: it needs 2.6.7 or newer, below 3.0.0", { sandbox: false, ripgrep: false }],
    ["a version call that fails", { version: { code: 1, stderr: "helper-env-value" } }, "Klyro could not read its version", { sandbox: false, ripgrep: false }],
    ["a managed configuration", { set: () => parts.refuseManaged.mockRejectedValue(new Error(MANAGED)) }, MANAGED, { sandbox: false, ripgrep: false }],
    ["a sandbox that does not hold", { set: () => parts.sandboxHolds.mockResolvedValue({ ok: false, detail: SANDBOX }) }, SANDBOX, { sandbox: true, ripgrep: false }],
    ["no rg", { set: () => parts.findRipgrep.mockResolvedValue({ reason: "install ripgrep" }) }, "install ripgrep", { sandbox: true, ripgrep: true }],
  ])("names %s, reads no secret and runs nothing", async (_what, { over, version, set }, reason, reached) => {
    set?.();
    expect(await runHelper(over, runner(version))).toEqual(notStarted(reason));
    expect(parts.runOpenCode).not.toHaveBeenCalled();
    expect(store.data.reads).toBe(0);
    expect({ sandbox: parts.sandboxHolds.mock.calls.length > 0, ripgrep: parts.findRipgrep.mock.calls.length > 0 }).toEqual(reached);
  });

  it("starts nothing at all when the signal aborted before", async () => {
    stop.abort();
    expect(await runHelper()).toEqual(STOPPED);
    expect(calls).toEqual([]);
    expect(parts.sandboxHolds).not.toHaveBeenCalled();
    expect(parts.runOpenCode).not.toHaveBeenCalled();
    expect(store.data.reads).toBe(0);
  });

  it.each<[string, () => void, object]>([
    ["an abort", () => stop.abort(), STOPPED],
    ["the end of the time", () => clock.advance(LIMIT), notStarted("the time limit of 1800 s passed")],
  ])("reads no secret and runs nothing after %s during the version call, the sandbox's check or the search for rg", async (_what, happens, expected) => {
    const during = <T>(value: T) => async () => {
      happens();
      return value;
    };
    const scenes: (() => Runner)[] = [
      () => runner({ code: 1 }, happens),
      () => (parts.sandboxHolds.mockImplementation(during(HOLDS)), runner()),
      () => (parts.sandboxHolds.mockResolvedValue(HOLDS), parts.findRipgrep.mockImplementation(during({ reason: "the search for rg was stopped" })), runner()),
    ];
    for (const scene of scenes) {
      stop = new AbortController();
      expect(await runHelper({}, scene())).toEqual(expected);
    }
    expect(store.data.reads).toBe(0);
    expect(parts.runOpenCode).not.toHaveBeenCalled();
  });

  it("runs nothing after an abort during the read of the key", async () => {
    const secrets = {
      list: async () => [],
      read: async () => {
        stop.abort();
        return STORED;
      },
    };
    expect(await runHelper({}, runner(), { secrets })).toEqual(STOPPED);
    expect(parts.runOpenCode).not.toHaveBeenCalled();
  });

  const refusing = (error: Error) => ({ list: async () => [], read: () => Promise.reject(error) });
  it.each<[string, () => Partial<RuntimeDeps>, string]>([
    ["no such secret", () => ({ secrets: new FakeSecretStore() }), "no secret is named opencode-key; store the key with klyro secret set opencode-key"],
    ["a store that refuses", () => ({ secrets: refusing(new Refusal("the store is locked")) }), "the store is locked"],
    ["a store whose error quotes the key", () => ({ secrets: refusing(new Error(`bad ${STORED}`)) }), "Klyro could not read its secret store"],
  ])("says so with %s", async (_what, deps, reason) => {
    expect(await runHelper({}, runner(), deps())).toEqual(notStarted(reason));
    expect(parts.runOpenCode).not.toHaveBeenCalled();
  });
});

describe("helperIsolation", () => {
  const isolation = () => (runtime().helperIsolation ?? expect.fail("no helperIsolation"))(runner(), { PATH: SAFE }, paths);

  it("is ok when the sandbox holds and rg starts in it, and reads no key", async () => {
    expect(await isolation()).toEqual({ status: "ok", detail: "the sandbox holds, and rg starts in it" });
    expect(parts.findRipgrep).toHaveBeenCalledExactlyOnceWith({ path: SAFE, home: "/home/me", stateDir: paths.stateDir, cwd: paths.stateDir, writable: ["/srv/builds"], timeoutMs: 30_000 });
    expect(parts.sandboxHolds).toHaveBeenCalledExactlyOnceWith(expect.anything(), { stateDir: paths.stateDir, configDir: paths.configDir, path: SAFE });
    expect(calls).toEqual([]);
    expect(store.data.reads).toBe(0);
  });

  it("stops at the first failure", async () => {
    parts.findRipgrep.mockResolvedValue({ reason: "install ripgrep" });
    expect(await isolation()).toEqual({ status: "fail", detail: "install ripgrep" });
    parts.findRipgrep.mockClear();
    parts.sandboxHolds.mockResolvedValue({ ok: false, detail: "it does not hold" });
    expect(await isolation()).toEqual({ status: "fail", detail: "it does not hold" });
    parts.sandboxHolds.mockClear();
    parts.refuseManaged.mockRejectedValue(new Error("a managed configuration"));
    expect(await isolation()).toEqual({ status: "fail", detail: "a managed configuration" });
    expect(parts.sandboxHolds).not.toHaveBeenCalled();
    expect(parts.findRipgrep).not.toHaveBeenCalled();
  });
});

describe("the one filtered PATH for every program of a run", () => {
  it.each([[[SAFE], SAFE], [[], ""]])("leaves out a folder a session can write, with %j after it", async (rest, expected) => {
    const own = join(paths.stateDir, "worktrees", "bin");
    const work = join(await realpath(await tempDir()), "work");
    for (const folder of [own, work]) await mkdir(folder, { recursive: true });
    const env = { PATH: [own, work, ...rest].join(delimiter) };
    const oc = runtime({ openCode: { ...parts, findProgram: async () => ({ file: COMMAND }) } });
    await runHelper({ cwd: work, env });
    await oc.ask(runner(), { prompt: "p", model: null, env, timeoutMs: LIMIT });
    await oc.askIsolation?.(runner(), env, paths);
    await oc.helperIsolation?.(runner(), env, paths);
    // The helper's run and both isolation checks; the helper's and the ask's run; the helper's search and its check.
    expect(parts.sandboxHolds.mock.calls.map(([, where]) => where?.path)).toEqual([expected, expected, expected]);
    expect(parts.runOpenCode.mock.calls.map(([run]) => run.path)).toEqual([expected, expected]);
    expect(parts.findRipgrep.mock.calls.map(([search]) => search.path)).toEqual([expected, expected]);
  });

  it("leaves out the session's own folder, also outside the state and temp folders", async () => {
    await runHelper({ cwd: SAFE, env: { PATH: SAFE } });
    expect(parts.sandboxHolds.mock.calls.map(([, where]) => where?.path)).toEqual([""]);
    expect(parts.findRipgrep.mock.calls.map(([search]) => search.path)).toEqual([""]);
    expect(parts.runOpenCode.mock.calls.map(([run]) => run.path)).toEqual([""]);
  });
});

describe("the texts about it", () => {
  const read = (path: string) => readFile(join(import.meta.dirname, "..", path), "utf8");
  const FILES = [
    "SPEC.md", "README.md", "AGENTS.md", "docs/runtimes.md", "docs/runtimes/opencode.md", "docs/runtimes/mixing.md", "docs/runtimes/claude-code.md", "docs/security/threat-model.md",
    "docs/security/crypto-policy.md", "src/web/shared-settings-help.ts", "src/runtimes/opencode/settings.ts", "src/runtimes/opencode/run.ts", "src/runtimes/opencode/index.ts", "changes/klyro-1136.md",
  ];

  it.each(FILES)("no longer say in %s that it runs no helper", async (file) => {
    const text = await read(file);
    const stale = [
      "answers the blind pick only", "Only the blind pick can use it", "planned for helpers", "Read-only helpers (klyro-sh/klyro#1136) and sessions",
      "It cannot run a manager, worker or triage session or a helper agent", "A read-only helper may run on Claude Code or Codex CLI.",
    ];
    expect(stale.filter((phrase) => text.includes(phrase))).toEqual([]);
  });

  it("say that no real OpenCode has run a helper, and that each run costs money", async () => {
    for (const file of ["docs/runtimes/opencode.md", "SPEC.md"]) expect(await read(file), file).toContain("no real OpenCode has run a helper");
    for (const name of READ_ONLY_HELPERS) expect(settingHelp(`sessions.agentRuntimes.${name}`)?.when, name).toContain("each run costs money");
  });
});
