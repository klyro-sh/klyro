import { chmod, lstat, mkdir, readdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyRelay, KeyRelayOptions } from "../src/key-relay/relay.js";
import { type SandboxedCall, type SandboxedRun, type SandboxedServer, type SandboxPolicy, SERVER_RUN_FAILURES } from "../src/platform/process-sandbox.js";
import { openCodeManagedPaths, type OpenCodeRunDeps, type OpenCodeRunInput, runOpenCode } from "../src/runtimes/opencode/run.js";
import { expectOnlyEmptyRun, tempDir } from "./helpers.js";

/** One run with the relay, the sandbox and the system replaced. The real ones are in test/process-sandbox-live.test.ts. */

const KEY = "sk-made-up-for-this-test-0123456789";
const TOKEN = "made-up_Token1";
const PROMPT = "Which option, the made-up prompt asks?";
const SYSTEM = "You are the made-up system prompt.";
const LIMIT = 90_000;
const RELAY_PORT = 4_801;
const FREE_PORT = 4_802;
const PLATFORMS = ["darwin", "linux"] as const;

const sample = (name: string) => readFile(join(import.meta.dirname, "fixtures/opencode", `${name}-2.6.7.jsonl`), "utf8");
const ended = (run: Partial<SandboxedRun>): SandboxedRun => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...run });

interface Given {
  readonly policy: SandboxPolicy;
  readonly call: SandboxedCall;
  readonly server: SandboxedServer;
  /** The run's own folder, by its real path. */
  readonly folder: string;
}

let root: string;
let state: string;
let command: string;
let read: { folder: string; ripgrep: string; libraries: string[] };
/** What the last run did. */
let relayOptions: KeyRelayOptions[];
let given: Given[];
/** For each close of the relay, whether the run folder was still there. */
let closes: boolean[];
let now: number;
/** Steps of the parts a test replaces. */
let onRelay: () => void;
let onSandbox: (given: Given) => SandboxedRun | Promise<SandboxedRun>;

beforeEach(async () => {
  root = await realpath(await tempDir());
  state = join(root, "state");
  command = join(root, "opencode");
  read = { folder: join(root, "code"), ripgrep: join(root, "rg"), libraries: [] };
  await Promise.all([mkdir(state), mkdir(read.folder), writeFile(command, ""), writeFile(read.ripgrep, "")]);
  [relayOptions, given, closes, now] = [[], [], [], 1_000];
  onRelay = () => undefined;
  const answer = await sample("run");
  onSandbox = () => ended({ stdout: answer });
});

const runFolders = () => readdir(join(state, "run")).catch(() => []);

/** Runs it, and checks what holds for every run: a relay that started is closed once, no folder is left and no error holds a secret or a prompt. */
async function go(input: Partial<OpenCodeRunInput> = {}, deps: OpenCodeRunDeps = {}) {
  let started = 0;
  const closed = closes.length;
  const result = await runOpenCode(
    { command, api: "anthropic", key: KEY, model: "model-5.1", system: SYSTEM, prompt: PROMPT, read: null, path: "/usr/bin", stateDir: state, timeoutMs: LIMIT, ...input },
    {
      platform: "darwin",
      clock: { now: () => now },
      managedPaths: () => [],
      freePort: () => Promise.resolve(FREE_PORT),
      startRelay: (options) => {
        relayOptions.push(options);
        onRelay();
        started += 1;
        const relay: KeyRelay = {
          basePath: `/${TOKEN}/v1`,
          ...("port" in options.listen ? { port: RELAY_PORT } : {}),
          counts: () => ({ requests: 0, refused: 0, failed: 0 }),
          close: async () => void closes.push((await runFolders()).length === 1),
        };
        return Promise.resolve(relay);
      },
      runSandbox: async (policy, call, server) => {
        const [name] = await runFolders();
        const all = { policy, call, server, folder: join(state, "run", name!) };
        given.push(all);
        return onSandbox(all);
      },
      ...deps,
    },
  );
  expect(closes.slice(closed)).toEqual(started === 0 ? [] : [true]);
  await expectOnlyEmptyRun(state);
  if (!result.ok) {
    for (const secret of [KEY, TOKEN, PROMPT, SYSTEM, ...given.map(({ call }) => call.env.OPENCODE_PASSWORD!)]) expect(result.error).not.toContain(secret);
  }
  return result;
}

const error = (text: string) => ({ ok: false, error: text });
const notStarted = (reason: string) => error(`OpenCode was not started: ${reason}`);
const noAnswer = (reason: string) => error(`OpenCode gave no answer: ${reason}`);

/** Nothing was made: no relay and no run folder, not even the folder that holds them. */
async function expectNothingMade() {
  expect(relayOptions).toEqual([]);
  expect(given).toEqual([]);
  expect(await readdir(state)).toEqual([]);
}

describe("runOpenCode", () => {
  it("gives the answer, and closes the relay once while the run folder is there", async () => {
    expect(await go()).toEqual({ ok: true, reply: "Pick option B." });
    expect(closes).toEqual([true]);
    expect(await readdir(state)).toEqual(["run"]);
  });

  it.each(PLATFORMS.flatMap((platform) => [[platform, false], [platform, true]] as const))("gives the relay and the sandbox exactly what they need on %s, with a folder to read: %s", async (platform, reads) => {
    let config = "";
    onSandbox = async ({ policy }) => {
      config = await readFile(policy.read[0]!, "utf8");
      return ended({});
    };
    const { signal } = new AbortController();
    await go({ read: reads ? read : null, signal }, { platform });

    const [{ policy, call, server, folder }] = given as [Given];
    const socket = join(folder, "relay.sock");
    const [relayPort, ownPort] = platform === "darwin" ? [RELAY_PORT, FREE_PORT] : [4_101, 4_102];
    expect(relayOptions).toEqual([{ provider: "anthropic", key: KEY, model: "model-5.1", listen: platform === "darwin" ? { port: 0 } : { socket } }]);
    const folders = ["home", "data", "cache", "config", "state", "tmp", "start"].map((name) => join(folder, name));
    expect(policy).toEqual({
      read: [join(folder, "opencode.json"), ...(reads ? [read.folder] : [])],
      write: folders,
      execute: [command, process.execPath, ...(reads ? [read.ripgrep] : [])],
      services: [{ port: relayPort, socket }],
      ownPort,
    });
    expect(config).toContain(`"http://127.0.0.1:${relayPort}/${TOKEN}/v1"`);
    const variables = ["HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "TMPDIR"];
    expect(call).toEqual({
      program: command,
      args: ["run", "--server", `http://127.0.0.1:${ownPort}`, "--format", "json", "--agent", "klyro", "--model", "klyro/model-5.1", "--title", "klyro"],
      cwd: join(folder, "start"),
      env: {
        ...Object.fromEntries(variables.map((name, at) => [name, folders[at]])),
        PATH: "/usr/bin:/bin",
        OPENCODE_CONFIG: join(folder, "opencode.json"),
        // 32 bytes in base64url.
        OPENCODE_PASSWORD: expect.stringMatching(/^[\w-]{43}$/),
        ...(reads ? { OPENCODE_RIPGREP_PATH: read.ripgrep } : {}),
        ...Object.fromEntries(["CONFIG_PROJECT_DISABLE", "DISABLE_CLAUDE_CODE", "DISABLE_MODELS_FETCH", "DISABLE_AUTOUPDATE", "DISABLE_FREE_MODELS", "FILEWATCHER_DISABLE", "DISABLE_FFF"].map((name) => [`OPENCODE_${name}`, "1"])),
      },
      input: PROMPT,
      timeoutMs: LIMIT,
      maxOutputBytes: 64 * 1024 * 1024,
      signal,
    });
    expect(server).toEqual({
      program: command,
      args: ["serve", "--hostname", "127.0.0.1", "--port", String(ownPort)],
      readyLine: `server listening on http://127.0.0.1:${ownPort}`,
      readyMs: 60_000,
    });
  });

  it.each(["/usr/bin", ""])("gives the sandbox the path it got, here '%s'", async (path) => {
    const paths: unknown[] = [];
    await go({ path }, {
      runSandbox: async (_policy, _call, _server, deps) => {
        paths.push(deps?.path);
        return ended({ stdout: await sample("run") });
      },
    });
    expect(paths).toEqual([path]);
  });

  it("makes a new password for each run", async () => {
    await go();
    await go();
    const [first, second] = given.map(({ call }) => call.env.OPENCODE_PASSWORD);
    expect(first).not.toBe(second);
  });

  it("makes the folders and the config file for the owner alone", async () => {
    const mode = async (path: string) => (await stat(path)).mode & 0o777;
    onSandbox = async ({ policy, call }) => {
      expect(await Promise.all(policy.write.map(mode))).toEqual(policy.write.map(() => 0o700));
      expect(await mode(policy.read[0]!)).toBe(0o600);
      expect(await readdir(call.cwd)).toEqual([]);
      return ended({ stdout: await sample("run") });
    };
    expect(await go()).toMatchObject({ ok: true });
  });

  it("passes real paths on for links", async () => {
    const link = async (target: string) => {
      const path = `${target}-link`;
      await symlink(target, path);
      return path;
    };
    let config = "";
    onSandbox = async ({ policy }) => {
      config = await readFile(policy.read[0]!, "utf8");
      return ended({});
    };
    await go({ command: await link(command), read: { folder: await link(read.folder), ripgrep: await link(read.ripgrep), libraries: [] } });
    const [{ policy, call, server }] = given as [Given];
    expect(policy.read[1]).toBe(read.folder);
    expect(policy.execute).toEqual([command, process.execPath, read.ripgrep]);
    expect([call.program, server.program, call.env.OPENCODE_RIPGREP_PATH]).toEqual([command, command, read.ripgrep]);
    expect(config).toContain(`"${read.folder}/*"`);
    expect(config).not.toContain("-link");
  });

  it.each(PLATFORMS)("opens the libraries of rg by their real paths in the sandbox, and names them nowhere else, on %s", async (platform) => {
    const names = ["libone", "libtwo"];
    const real = names.map((name) => join(root, "cellar", name));
    const linked = names.map((name) => join(root, `${name}-link`));
    await mkdir(join(root, "cellar"));
    for (const [at, path] of real.entries()) {
      await writeFile(path, "");
      await symlink(path, linked[at]!);
    }
    let config = "";
    onSandbox = async ({ policy }) => {
      config = await readFile(policy.read[0]!, "utf8");
      return ended({});
    };
    await go({ read: { ...read, libraries: linked } }, { platform });
    const [{ policy, call, server }] = given as [Given];
    const { execute, ...rest } = policy;
    expect(execute).toEqual([command, process.execPath, read.ripgrep, ...real]);
    expect(JSON.stringify([rest, call, server]) + config).not.toMatch(/libone|libtwo/);
  });

  it.each(PLATFORMS)("keeps the key from the sandbox and every secret from the arguments on %s", async (platform) => {
    let files = "";
    onSandbox = async ({ folder }) => {
      for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) files += await readFile(join(entry.parentPath, entry.name), "utf8");
      }
      return ended({});
    };
    await go({ read }, { platform });
    const [{ policy, call, server }] = given as [Given];
    expect(JSON.stringify([policy, call, server]) + files).not.toContain(KEY);
    // They are where they belong, so the search below would find them.
    expect(files).toContain(TOKEN);
    const password = call.env.OPENCODE_PASSWORD!;
    const shown = JSON.stringify([call.args, server.args, server.readyLine]);
    for (const secret of [KEY, TOKEN, password, PROMPT]) expect(shown).not.toContain(secret);
    expect(files).not.toContain(password);
  });
});

describe("a run that fails", () => {
  it.each<[string, Partial<OpenCodeRunInput>, OpenCodeRunDeps, string]>([
    ["a system without a sandbox", {}, { platform: "win32" }, "Klyro has no sandbox for win32"],
    ["a blank prompt", { prompt: " \n" }, {}, "the prompt is empty"],
    ["a user the system does not know", {}, { managedPaths: (platform) => openCodeManagedPaths(platform, () => { throw new Error("ENOENT"); }) }, "Klyro cannot tell whether a managed configuration of OpenCode exists"],
    ["a missing command", { command: "/missing/opencode" }, {}, "/missing/opencode does not exist or cannot be opened"],
  ])("refuses %s before anything is made", async (_name, input, deps, reason) => {
    expect(await go(input, deps)).toEqual(notStarted(reason));
    await expectNothingMade();
  });

  it.each(["folder", "ripgrep"] as const)("refuses a missing read.%s before anything is made", async (field) => {
    expect(await go({ read: { ...read, [field]: "/missing/one" } })).toEqual(notStarted("/missing/one does not exist or cannot be opened"));
    await expectNothingMade();
  });

  it("refuses a missing library of rg before anything is made", async () => {
    expect(await go({ read: { ...read, libraries: [read.ripgrep, "/missing/library"] } })).toEqual(notStarted("/missing/library does not exist or cannot be opened"));
    await expectNothingMade();
  });

  it("says why its folder could not be made", async () => {
    await writeFile(join(root, "file"), "");
    const result = await go({ stateDir: join(root, "file") });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/^OpenCode was not started: Klyro could not make a folder of its own in its state folder: /) });
    expect(relayOptions).toEqual([]);
  });

  it("says why the relay cannot listen", async () => {
    onRelay = () => { throw new Error("listen EPERM: operation not permitted 127.0.0.1"); };
    expect(await go()).toEqual(notStarted("listen EPERM: operation not permitted 127.0.0.1"));
    expect([given, closes]).toEqual([[], []]);
  });

  it.each<[string, Partial<OpenCodeRunInput>, OpenCodeRunDeps, string]>([
    ["the launch refuses", { model: "a/b" }, {}, "OpenCode: model must start with a letter or digit and hold only letters, digits, dots, underscores and hyphens"],
    ["no port is free", {}, { freePort: () => Promise.reject(new Error("listen EADDRNOTAVAIL")) }, "listen EADDRNOTAVAIL"],
  ])("closes the relay when %s", async (_name, input, deps, reason) => {
    expect(await go(input, deps)).toEqual(notStarted(reason));
    expect([given, closes]).toEqual([[], [true]]);
  });

  it("closes the relay when the sandbox throws", async () => {
    onSandbox = () => { throw new Error("The sandbox's read /x is neither a file nor a folder"); };
    expect(await go()).toEqual(notStarted("The sandbox's read /x is neither a file nor a folder"));
    expect(closes).toEqual([true]);
  });

  it("gives the sandbox the time that is left, and starts nothing when none is", async () => {
    onRelay = () => (now += 30_000);
    await go();
    expect(given[0]!.call.timeoutMs).toBe(LIMIT - 30_000);

    [given, closes] = [[], []];
    onRelay = () => (now += LIMIT);
    expect(await go()).toEqual(notStarted("the time limit of 90 s passed before it could start"));
    expect([given, closes]).toEqual([[], [true]]);
  });

  const { serverNotStarted, serverNotReady, serverEnded, programNotStarted } = SERVER_RUN_FAILURES;
  const missing = "the sandbox's own program was not found";
  const unusable = (code: number) => error(`OpenCode gave no reply Klyro can use: it ended with code ${code}`);
  it.each<[string, Partial<SandboxedRun>, ReturnType<typeof error>]>([
    ["at the time limit", { code: 124, timedOut: true }, error("OpenCode took longer than 90 s")],
    ["without its server", { code: 126, stderr: `Klyro: ${serverNotStarted}\n` }, noAnswer("the server did not start")],
    ["with a slow server", { code: 126, stderr: `Klyro: ${serverNotReady}\n` }, noAnswer("the server was not ready in time")],
    ["with its server", { code: 126, stderr: `the provider said no\nKlyro: ${serverEnded}\n` }, noAnswer("the server ended before the program")],
    ["before its program started", { code: 127, stderr: `Klyro: ${programNotStarted}\n` }, noAnswer("the program did not start")],
    ["without bwrap", { code: 127, stderr: "bwrap: not found" }, noAnswer(missing)],
    ["without the bwrap it had found", { code: 127, stderr: "/opt/tools/bwrap: not found" }, noAnswer(missing)],
    ["without sandbox-exec", { code: 127, stderr: "/usr/bin/sandbox-exec: not found" }, noAnswer(missing)],
    ["with another program missing", { code: 127, stderr: "/opt/tools/other: not found" }, unusable(127)],
    ["with bwrap missing in a second line", { code: 127, stderr: "one\n/bwrap: not found" }, unusable(127)],
    ["with bwrap missing and another code", { code: 126, stderr: "bwrap: not found" }, unusable(126)],
    ["with another last line", { code: 126, stderr: `Klyro: ${serverEnded}\nthe provider said no\n` }, unusable(126)],
    ["with a fixed text inside its last line", { code: 126, stderr: `it said Klyro: ${serverEnded}\n` }, unusable(126)],
    ["with a fixed line and another code", { code: 1, stderr: `Klyro: ${serverEnded}\n` }, unusable(1)],
  ])("says how it ended %s", async (_name, run, result) => {
    onSandbox = () => ended(run);
    expect(await go()).toEqual(result);
    expect(closes).toEqual([true]);
  });

  it("allows the tools only with a folder to read", async () => {
    const stdout = await sample("tools");
    onSandbox = () => ended({ stdout });
    expect(await go({ read })).toMatchObject({ ok: true });
    expect(await go()).toMatchObject({ ok: false, error: expect.stringMatching(/^OpenCode gave no reply Klyro can use: it used \w+, which it may not$/) });
  });
});

describe("a stopped run", () => {
  const STOPPED = error("OpenCode was stopped");
  let stop: AbortController;
  beforeEach(() => {
    stop = new AbortController();
  });

  it("makes nothing when the signal had aborted before", async () => {
    stop.abort();
    expect(await go({ signal: stop.signal, prompt: "" }, { platform: "win32" })).toEqual(STOPPED);
    await expectNothingMade();
  });

  it.each<[string, () => void]>([
    ["starts", () => undefined],
    ["takes all the time", () => (now += LIMIT)],
    ["fails to start", () => { throw new Error("listen EPERM"); }],
  ])("starts no sandbox when the signal aborts while the relay %s", async (_name, then) => {
    onRelay = () => {
      stop.abort();
      then();
    };
    expect(await go({ signal: stop.signal })).toEqual(STOPPED);
    expect(given).toEqual([]);
  });

  it.each<[string, () => SandboxedRun | Promise<SandboxedRun>]>([
    ["a thrown error", () => { throw new Error("spawn EAGAIN"); }],
    ["the time limit", () => ended({ code: 124, timedOut: true })],
    ["a whole answer", async () => ended({ stdout: await sample("run") })],
  ])("counts an abort before %s", async (_name, end) => {
    onSandbox = () => {
      stop.abort();
      return end();
    };
    expect(await go({ signal: stop.signal })).toEqual(STOPPED);
    expect(closes).toEqual([true]);
  });

  it("changes nothing once the run has ended", async () => {
    const close = vi.fn(() => Promise.resolve(stop.abort()));
    const startRelay = () => Promise.resolve({ basePath: `/${TOKEN}/v1`, port: RELAY_PORT, counts: () => ({ requests: 0, refused: 0, failed: 0 }), close });
    expect(await go({ signal: stop.signal }, { startRelay })).toEqual({ ok: true, reply: "Pick option B." });
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("a managed configuration of OpenCode", () => {
  const TEXT = "holds a managed configuration of OpenCode, which Klyro cannot turn off";
  it.each<[string, (path: string) => Promise<unknown>]>([
    ["a file", (path) => writeFile(path, "")],
    ["a folder", (path) => mkdir(path)],
    ["a link that leads nowhere", (path) => symlink("/missing/target", path)],
  ])("refuses the run when a path is %s", async (_name, make) => {
    const path = join(root, "managed");
    await make(path);
    expect(await go({}, { managedPaths: () => [join(root, "none"), path] })).toEqual(notStarted(`${path} ${TEXT}`));
    await expectNothingMade();
  });

  it("refuses the run when a path cannot be looked up", async () => {
    const closed = join(root, "closed");
    await mkdir(closed, { mode: 0o000 });
    try {
      await expect(lstat(join(closed, "managed"))).rejects.toMatchObject({ code: "EACCES" });
      expect(await go({}, { managedPaths: () => [join(closed, "managed")] })).toEqual(notStarted("Klyro cannot tell whether a managed configuration of OpenCode exists"));
    } finally {
      await chmod(closed, 0o700);
    }
    await expectNothingMade();
  });

  it("does not mind a path below a file or a missing folder", async () => {
    expect(await go({}, { managedPaths: () => [join(command, "managed"), join(root, "none/managed")] })).toMatchObject({ ok: true });
  });

  it("is looked for where OpenCode looks", () => {
    const machine = ["/Library/Application Support/opencode", "/Library/Managed Preferences/ai.opencode.managed.plist"];
    expect(openCodeManagedPaths("darwin", () => "sam")).toEqual([...machine, "/Library/Managed Preferences/sam/ai.opencode.managed.plist"]);
    for (const name of ["", ".", "..", "a/b"]) expect(openCodeManagedPaths("darwin", () => name)).toEqual(machine);
    // Linux never asks for the name.
    expect(openCodeManagedPaths("linux", () => { throw new Error("no such user"); })).toEqual(["/etc/opencode"]);
  });
});
