import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { askRunsFile, recordAskRun } from "../src/ask-runs.js";
import { parseConfig, runtimeEntries } from "../src/config.js";
import { createInbox } from "../src/context.js";
import { runBlindPick } from "../src/decisions/blind.js";
import { DecisionStore } from "../src/decisions/store.js";
import type { RunOptions, Runner, RunResult } from "../src/exec.js";
import type { KlyroPaths } from "../src/paths.js";
import { Refusal } from "../src/refusal.js";
import { resolveRuntime, type RuntimeDeps } from "../src/runtimes/index.js";
import { OPENCODE_CREDENTIAL_PATHS } from "../src/runtimes/opencode/credentials.js";
import { findOpenCode, type OpenCodeParts } from "../src/runtimes/opencode/index.js";
import { probeRuntimes } from "../src/runtimes/probes.js";
import { runtimeStatuses, statusLine } from "../src/runtimes/status.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { expectOnlyEmptyRun, FakeClock, tempDir, tempPaths } from "./helpers.js";

/** The `opencode` runtime (klyro-sh/klyro#982). Nothing here starts OpenCode, a sandbox or a listener: the program search, the run and the store are scripted. */

const STORED = "a made-up value for this test";
const PROGRAM = "/opt/oc/opencode";
const PROVIDER = { api: "anthropic", model: "m-1", secret: "opencode-key" } as const;
const CONFIG = parseConfig({ runtimes: { oc: { kind: "opencode", provider: PROVIDER } }, sessions: { sandbox: { writable: ["/srv/builds"] } } });

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly options: RunOptions | undefined;
}

let paths: KlyroPaths;
let clock: FakeClock;
let store: FakeSecretStore;
let calls: Call[];
beforeEach(async () => {
  paths = await tempPaths();
  await mkdir(paths.stateDir, { recursive: true });
  clock = new FakeClock();
  store = new FakeSecretStore();
  store.data.values.set("opencode-key", STORED);
  calls = [];
});

/** Answers the version call with `result`, and notes each call. */
const runner =
  (result: Partial<RunResult> = { stdout: "opencode v2.6.7\n" }, during: () => void = () => undefined): Runner =>
  async (program, args, options) => {
    calls.push({ program, args, options });
    during();
    return { code: 0, stdout: "", stderr: "", ...result };
  };

type OpenCodeRun = NonNullable<OpenCodeParts["runOpenCode"]>;
const answered = () => vi.fn<OpenCodeRun>(async () => ({ ok: true, reply: "B" }));

function runtime({ openCode = {}, ...deps }: Partial<RuntimeDeps> = {}) {
  return resolveRuntime(CONFIG, "oc", { clock, stateDir: paths.stateDir, secrets: store, ...deps, openCode: { findProgram: async () => ({ file: PROGRAM }), ...openCode } });
}
const INPUT = { prompt: "Which one?", model: null, env: { PATH: "/opt/oc", SECRET_THING: "ask-env-value" }, timeoutMs: 300_000 };

describe("an ask", () => {
  it("runs OpenCode once with the found program, the entry's provider, the stored key and the time left, and returns its answer unchanged", async () => {
    const runOpenCode = answered();
    const secrets = {
      list: () => store.list(),
      read: async (name: string) => {
        clock.advance(7_000);
        return store.read(name);
      },
    };
    const result = await runtime({ secrets, openCode: { runOpenCode } }).ask(runner(undefined, () => clock.advance(3_000)), INPUT);
    expect(result).toBe(await runOpenCode.mock.results[0]?.value);
    expect(runOpenCode).toHaveBeenCalledExactlyOnceWith({
      command: PROGRAM,
      api: "anthropic",
      model: "m-1",
      key: STORED,
      system: expect.stringContaining("text alone"),
      prompt: "Which one?",
      read: null,
      // /opt/oc is no folder here.
      path: "",
      stateDir: paths.stateDir,
      timeoutMs: 290_000,
    });
    expect(store.data.reads).toBe(1);
  });

  it("returns the run's error unchanged, and takes the entry's own model by name", async () => {
    const error = { ok: false, error: "the provider refused the key" } as const;
    expect(await runtime({ openCode: { runOpenCode: async () => error } }).ask(runner(), { ...INPUT, model: "m-1" })).toBe(error);
  });

  it.each(["opencode v2.6.7", "opencode 2.6.7", "opencode v2.99.0", "opencode 2.99.0"])("takes the version printed as %s", async (stdout) => {
    const runOpenCode = answered();
    expect(await runtime({ openCode: { runOpenCode } }).ask(runner({ stdout }), INPUT)).toMatchObject({ ok: true });
    expect(runOpenCode).toHaveBeenCalledOnce();
  });

  const badVersion = (version: string) => `OpenCode ${version} is not a version Klyro can use: it needs 2.6.7 or newer, below 3.0.0`;
  it.each<[string, { readonly deps?: Partial<RuntimeDeps>; readonly version?: Partial<RunResult>; readonly model?: string }, string]>([
    ["another model", { model: "m-2" }, "it runs only its configured model, m-1"],
    ["no program", { deps: { openCode: { findProgram: async () => ({ reason: "opencode is not on PATH" }) } } }, "opencode is not on PATH"],
    ...["2.6.6", "2.6.7-beta.1", "3.0.0", "3.0.0-beta.1"].map((v): [string, { version: Partial<RunResult> }, string] => [v, { version: { stdout: `opencode v${v}` } }, badVersion(v)]),
    ["an unreadable version", { version: { stdout: "hello" } }, "Klyro could not read its version"],
    ["a version call that fails", { version: { code: 1, stdout: "opencode v2.6.7" } }, "Klyro could not read its version"],
  ])("with %s says so, and neither reads a secret nor runs OpenCode", async (_what, { deps = {}, version, model = null }, text) => {
    const runOpenCode = answered();
    const result = await runtime({ ...deps, openCode: { runOpenCode, ...deps.openCode } }).ask(runner(version), { ...INPUT, model });
    expect(result).toEqual({ ok: false, error: `OpenCode was not started: ${text}` });
    expect(runOpenCode).not.toHaveBeenCalled();
    expect(store.data.reads).toBe(0);
  });

  it("refuses a program in a folder a session can write, by the real search", async () => {
    const bin = join(paths.stateDir, "worktrees", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "opencode"), "");
    await chmod(join(bin, "opencode"), 0o755);
    const oc = resolveRuntime(CONFIG, "oc", { clock, stateDir: paths.stateDir, home: await tempDir(), secrets: store, openCode: { runOpenCode: answered() } });
    const result = await oc.ask(runner(), { ...INPUT, env: { PATH: bin } });
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/^OpenCode was not started: opencode is not on PATH outside the folders a session can write/) });
    expect(calls).toEqual([]);
    expect(store.data.reads).toBe(0);
  });

  const refusing = (error: Error) => ({
    list: async () => [],
    read: async (): Promise<string | undefined> => {
      throw error;
    },
  });
  it.each<[string, () => Partial<RuntimeDeps>, string]>([
    ["no such secret", () => ({ secrets: new FakeSecretStore() }), "no secret is named opencode-key; store the key with klyro secret set opencode-key"],
    ["a store that refuses", () => ({ secrets: refusing(new Refusal("the store is locked")) }), "the store is locked"],
    ["a store whose error quotes the key", () => ({ secrets: refusing(new Error(`bad ${STORED}`)) }), "Klyro could not read its secret store"],
    ["no store", () => ({ secrets: undefined }), "Klyro could not read its secret store"],
  ])("with %s says so and does not run OpenCode", async (_what, deps, text) => {
    const runOpenCode = answered();
    const result = await runtime({ ...deps(), openCode: { runOpenCode } }).ask(runner(), INPUT);
    expect(result).toEqual({ ok: false, error: `OpenCode was not started: ${text}` });
    expect(JSON.stringify(result)).not.toContain(STORED);
    expect(runOpenCode).not.toHaveBeenCalled();
  });

  it("ends at its time limit after a slow read, and before the read when the version call used it up", async () => {
    const limit = { ok: false, error: "OpenCode was not started: the time limit of 300 s passed" };
    const runOpenCode = answered();
    expect(await runtime({ openCode: { runOpenCode } }).ask(runner(undefined, () => clock.advance(300_000)), INPUT)).toEqual(limit);
    expect(store.data.reads).toBe(0);
    const secrets = {
      list: () => store.list(),
      read: async (name: string) => {
        clock.advance(300_000);
        return store.read(name);
      },
    };
    expect(await runtime({ secrets, openCode: { runOpenCode } }).ask(runner(), INPUT)).toEqual(limit);
    expect(store.data.reads).toBe(1);
    expect(runOpenCode).not.toHaveBeenCalled();
  });

  it("names the folder when Klyro cannot make its own there", async () => {
    await writeFile(join(paths.stateDir, "run"), "");
    const runOpenCode = answered();
    expect(await runtime({ openCode: { runOpenCode } }).ask(runner(), INPUT)).toEqual({ ok: false, error: `OpenCode was not started: Klyro could not make a folder of its own in ${join(paths.stateDir, "run")}` });
    expect(runOpenCode).not.toHaveBeenCalled();
  });

  it("says that the version could not be read when the call throws, without the error's text", async () => {
    const throwing: Runner = async () => {
      throw new Error("spawn failed for ask-env-value");
    };
    expect(await runtime().ask(throwing, INPUT)).toEqual({ ok: false, error: "OpenCode was not started: Klyro could not read its version" });
    expect(await runtime().probe(throwing)).toMatchObject({ installed: false });
    expect(store.data.reads).toBe(0);
  });

  it("gives the version call 15 s, or what is left when that is less", async () => {
    await runtime({ openCode: { runOpenCode: answered() } }).ask(runner(), INPUT);
    await runtime({ openCode: { runOpenCode: answered() } }).ask(runner(), { ...INPUT, timeoutMs: 4_000 });
    expect(calls.map((call) => call.options?.timeoutMs)).toEqual([15_000, 4_000]);
  });

  it("gives the version call a folder of its own and exactly its own environment, and leaves the key nowhere", async () => {
    let there = false;
    await runtime({ openCode: { runOpenCode: answered() } }).ask(
      runner(undefined, () => {
        there = existsSync(calls[0]?.options?.cwd ?? "");
      }),
      INPUT,
    );
    expect(calls).toHaveLength(1);
    const [{ program, args, options } = expect.fail("no call")] = calls;
    const folder = options?.cwd ?? expect.fail("no folder");
    expect([program, args]).toEqual([PROGRAM, ["--version"]]);
    expect(dirname(folder)).toMatch(/\/run$/);
    expect(there).toBe(true);
    expect(existsSync(folder)).toBe(false);
    expect(options?.env).toEqual({
      HOME: folder,
      XDG_DATA_HOME: folder,
      XDG_CACHE_HOME: folder,
      XDG_CONFIG_HOME: folder,
      XDG_STATE_HOME: folder,
      TMPDIR: folder,
      PATH: "/usr/bin:/bin",
      NO_COLOR: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
    });
    const text = JSON.stringify(calls);
    for (const value of [STORED, "ask-env-value"]) expect(text).not.toContain(value);
    await expectOnlyEmptyRun(paths.stateDir);
  });
});

describe("the program search", () => {
  it("gets the caller's PATH, the state folder and the folders the config lets sessions write", async () => {
    const findProgram = vi.fn<typeof findOpenCode>(async () => ({ reason: "none" }));
    const oc = runtime({ home: "/home/me", env: { PATH: "/probe/bin" }, openCode: { findProgram } });
    await oc.ask(runner(), INPUT);
    await oc.probe(runner());
    const same = { command: "opencode", home: "/home/me", stateDir: paths.stateDir, writable: ["/srv/builds"], id: "oc" };
    expect(findProgram.mock.calls).toEqual([[{ ...same, path: "/opt/oc" }], [{ ...same, path: "/probe/bin" }]]);
  });

  it("refuses an absolute command in a folder of sessions.sandbox.writable", async () => {
    const folder = await tempDir();
    const command = join(folder, "opencode");
    expect(await findOpenCode({ command, path: "", home: "/home/me", stateDir: paths.stateDir, writable: [folder], id: "oc" })).toEqual({ reason: expect.stringContaining("is in a folder a session can write") });
  });
});

describe("the record of a blind pick", () => {
  const line = { purpose: "blind-pick", runtime: "oc", model: null };
  const recorded = async (): Promise<unknown> => JSON.parse(await readFile(askRunsFile(paths.stateDir), "utf8"));

  it("leaves the spend out, since OpenCode's is not known, and never holds zeros for it", async () => {
    const at = clock.now();
    const { decision } = await new DecisionStore({ dir: await tempDir(), clock }).post(sampleDecision({ important: true }));
    await runBlindPick(decision, {
      run: runner(),
      env: INPUT.env,
      runtime: runtime({ openCode: { runOpenCode: answered() } }),
      model: null,
      record: (outcome) => recordAskRun(paths.stateDir, { at, ms: 5, purpose: "blind-pick", runtime: "oc", model: null, ...outcome }),
    });
    expect(await recorded()).toEqual({ ...line, at, ms: 5, result: "ok" });
  });

  it("names the runtime for a pick from the inbox that could not start", async () => {
    await mkdir(paths.configDir, { recursive: true });
    const command = join(paths.stateDir, "no-such-program");
    await writeFile(paths.configFile, JSON.stringify({ runtimes: { oc: { kind: "opencode", command, provider: PROVIDER } }, inbox: { blindPickRuntime: "oc" } }));
    const { inbox } = await createInbox({ env: {}, paths, clock, run: runner(), secretStore: store });
    const { decision } = await inbox.post(sampleDecision({ important: true }));
    expect(decision.blindPick).toMatchObject({ state: "failed", error: expect.stringContaining("OpenCode was not started") });
    expect(await recorded()).toEqual({ ...line, at: clock.now(), ms: 0, result: "failed" });
    expect(calls).toEqual([]);
    expect(store.data.reads).toBe(0);
  });
});

describe("the probe", () => {
  /** Only `list` works: a probe that reads a value fails the test. */
  const listing = (list: () => Promise<string[]> = async () => ["opencode-key"]) => ({
    list,
    read: async (): Promise<string | undefined> => {
      throw new Error("the probe read a secret");
    },
  });
  const STATE = { installed: true, version: "2.6.7", requirement: "2.6.7 or newer, below 3.0.0", versionOk: true, signedIn: null };
  const probe = (stdout: string, deps: Partial<RuntimeDeps> = {}) => runtime({ secrets: listing(), ...deps }).probe(runner({ stdout }));

  it("is ready with a good version and a stored name", async () => {
    expect(await probe("opencode v2.6.7")).toEqual(STATE);
  });

  it("is not installed without a program or when the version call fails, and the hint says what to install", async () => {
    const missing = { ...STATE, installed: false, version: null, versionOk: null };
    expect(await probe("", { openCode: { findProgram: async () => ({ reason: "none" }) } })).toEqual(missing);
    expect(await runtime({ secrets: listing() }).probe(runner({ code: 127 }))).toEqual(missing);
    expect(runtime().installHint).toBe("install OpenCode 2.6.7 or newer, below 3.0.0, in a folder no session can write, or set `command` to its full path");
  });

  it.each<[string, string, object]>([
    ["2.6.6", "opencode v2.6.6", { version: "2.6.6", versionOk: false }],
    ["2.6.7-beta.1", "opencode v2.6.7-beta.1", { version: "2.6.7-beta.1", versionOk: false }],
    ["3.0.0", "opencode v3.0.0", { version: "3.0.0", versionOk: null, problem: "Klyro knows OpenCode 2 only" }],
    ["3.0.0-beta.1", "opencode v3.0.0-beta.1", { version: "3.0.0-beta.1", versionOk: null, problem: "Klyro knows OpenCode 2 only" }],
    ["unreadable output", "hello", { version: null, versionOk: null }],
  ])("says what it found for %s", async (_what, stdout, differs) => {
    expect(await probe(stdout)).toEqual({ ...STATE, ...differs });
  });

  it("names the command that stores a missing key, and gives the version's problem first", async () => {
    const secrets = listing(async () => ["other"]);
    expect(await probe("opencode v2.6.7", { secrets })).toEqual({ ...STATE, problem: "no secret is named opencode-key; store the key with klyro secret set opencode-key" });
    expect(await probe("opencode v3.0.0", { secrets })).toMatchObject({ problem: "Klyro knows OpenCode 2 only" });
  });

  it("has a problem when the store cannot be listed, without the store's own text, and a note without a store", async () => {
    const failing = listing(async () => {
      throw new Error(`bad ${STORED}`);
    });
    const { problem } = await probe("opencode v2.6.7", { secrets: failing });
    expect(problem).toContain("could not list its secret store");
    expect(problem).not.toContain(STORED);
    const without = await probe("opencode v2.6.7", { secrets: undefined });
    expect(without.problem).toBeUndefined();
    expect(without.note).toContain("did not look for the key opencode-key");
  });

  it("shows its row in klyro runtime list with no sign-in", async () => {
    const [row = expect.fail("no row")] = await runtimeStatuses(
      { paths, run: runner(), now: clock.now(), env: {}, secrets: listing(), openCode: { findProgram: async () => ({ file: PROGRAM }) } },
      CONFIG,
      { ids: ["oc"] },
    );
    const line = statusLine(row);
    for (const part of ["oc (OpenCode, opencode)  ok", "version 2.6.7", "not used", "sign-in: none"]) expect(line).toContain(part);
  });

  it("is never kept, so a key that is gone shows on the next run", async () => {
    const probed = async () => (await probeRuntimes({ paths, run: runner(), now: clock.now(), secrets: store, openCode: { findProgram: async () => ({ file: PROGRAM }) } }, CONFIG, ["oc"])).get("oc");
    expect(await probed()).toEqual({ status: "fulfilled", value: STATE });
    store.data.values.clear();
    expect(await probed()).toMatchObject({ value: { problem: expect.stringContaining("no secret is named opencode-key") } });
  });
});

describe("askIsolation", () => {
  type Holds = NonNullable<OpenCodeParts["sandboxHolds"]>;
  const isolation = (ok: boolean, refuseManaged: () => Promise<void> = async () => undefined) => {
    const sandboxHolds = vi.fn<Holds>(async () => ({ ok, detail: ok ? "it holds" : "it does not hold" }));
    const run = vi.fn<Runner>();
    const { askIsolation = expect.fail("no askIsolation") } = runtime({ openCode: { refuseManaged, sandboxHolds } });
    return { result: askIsolation(run, {}, paths), sandboxHolds, run };
  };

  it("is ok when no managed configuration exists and the sandbox holds, for a policy with an ask's fields", async () => {
    const { result, sandboxHolds, run } = isolation(true);
    expect(await result).toEqual({ status: "ok", detail: "it holds" });
    const [policy = expect.fail("no policy"), where] = sandboxHolds.mock.calls[0] ?? [];
    expect(Object.keys(policy).sort()).toEqual(["execute", "ownPort", "read", "services", "write"]);
    expect(policy.services).toHaveLength(1);
    expect(policy.execute).toEqual([process.execPath]);
    expect(where).toMatchObject({ stateDir: paths.stateDir, configDir: paths.configDir });
    expect(run).not.toHaveBeenCalled();
  });

  it("fails when the sandbox does not hold", async () => {
    expect(await isolation(false).result).toEqual({ status: "fail", detail: "it does not hold" });
  });

  it.each(["/etc/opencode holds a managed configuration of OpenCode", "Klyro cannot tell whether a managed configuration of OpenCode exists"])("fails with: %s", async (text) => {
    const { result, sandboxHolds } = isolation(true, async () => {
      throw new Error(text);
    });
    expect(await result).toEqual({ status: "fail", detail: text });
    expect(sandboxHolds).not.toHaveBeenCalled();
  });
});

describe("the kind", () => {
  const root = join(import.meta.dirname, "..");
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  /** The files `path` imports by a relative path, types included. */
  const imports = (path: string) =>
    [...read(path).matchAll(/\bfrom "(\.[^"]+)\.js"/g)].map(([, to = ""]) => {
      const file = relative(root, join(root, dirname(path), to)).split(sep).join("/");
      return existsSync(join(root, `${file}.ts`)) ? `${file}.ts` : `${file}.tsx`;
    });

  it("denies sessions OpenCode's sign-ins, and has no sign-in of its own", () => {
    expect(runtime().security.credentialPaths).toEqual(OPENCODE_CREDENTIAL_PATHS);
    expect(runtime().signInArgs).toBeNull();
    expect(() => runtime().promptArgs("x")).toThrow("cannot run sessions");
  });

  it("loads neither the key relay nor the sandbox with the config", () => {
    const seen = new Set<string>();
    const walk = (path: string): void => {
      if (seen.has(path)) return;
      seen.add(path);
      for (const next of imports(path)) walk(next);
    };
    walk("src/runtimes/opencode/settings.ts");
    expect(seen.size).toBeGreaterThan(3);
    expect([...seen].filter((path) => path.startsWith("src/key-relay/") || path === "src/platform/process-sandbox.ts")).toEqual([]);
    for (const path of ["src/config.ts", "src/runtimes/catalog.ts"]) {
      expect(imports(path).filter((to) => to.startsWith("src/runtimes/opencode/")), path).toEqual(["src/runtimes/opencode/settings.ts"]);
    }
  });

  it("has a page whose JSON example loads, which says that no real OpenCode has run it, as SPEC.md does", () => {
    const page = read("docs/runtimes/opencode.md");
    const json = /^```json\n([\s\S]*?)^```$/m.exec(page)?.[1] ?? expect.fail("no JSON example");
    expect(runtimeEntries(parseConfig(JSON.parse(json))).oc).toMatchObject({ kind: "opencode", provider: { api: "anthropic", secret: "opencode-key" } });
    for (const path of ["docs/runtimes/opencode.md", "SPEC.md"]) expect(read(path).replace(/\s+/g, " "), path).toMatch(/no real OpenCode has run it/i);
  });

  it("is no longer called planned or unused in any text", async () => {
    const files = async (folder: string, ending: string) => (await readdir(join(root, folder), { recursive: true })).filter((name) => name.endsWith(ending)).map((name) => `${folder}/${name}`);
    const all = ["SPEC.md", "AGENTS.md", "src/platform/process-sandbox.ts", ...(await files("docs", ".md")), ...(await files("src/runtimes", ".ts"))];
    const stale = ["nothing starts such a run yet", "nothing in Klyro starts such a run yet", "OpenCode (planned)", "OpenCode itself is planned", "OpenCode is not a runtime kind yet"];
    const hits = all.flatMap((path) => {
      const text = read(path).replace(/\n\s*(?:\*|\/\/)?\s*/g, " ");
      return stale.filter((phrase) => text.includes(phrase)).map((phrase) => `${path}: ${phrase}`);
    });
    // Other parts of Klyro are still waiting for their start, so this one counts only where the line names OpenCode.
    const unstarted = all.flatMap((path) => read(path).split("\n").filter((line) => /opencode/i.test(line) && /nothing starts (?:it )?yet/.test(line)).map((line) => `${path}: ${line}`));
    expect([...hits, ...unstarted]).toEqual([]);
  });
});
