import { lstat, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runner, RunOptions, RunResult } from "../src/exec.js";
import { resolvePaths } from "../src/paths.js";
import type { RunFolderName } from "../src/run-folder.js";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { runOnLocalModel } from "../src/runtimes/codex/local-model.js";
import { HELPER_ISOLATED, helperProfile, helperProfileHolds, probeSandbox } from "../src/runtimes/codex/sandbox.js";
import { CHECK_NOT_SET_UP, NO_PLACE_TO_CHECK, SESSIONS_HELD, sessionSandboxReadiness } from "../src/runtimes/codex/session-readiness.js";
import { expectOnlyEmptyRun, tempDir } from "./helpers.js";

/** The short-lived folders of the Codex runtime (klyro-sh/klyro#1045): each is in `<state>/run`, and gone afterwards. */

// The one folder outside `run`: the helper check's, in the temp folder, which a worker's sandbox refuses.
const helperTemp = vi.hoisted(() => ({ root: "" }));
vi.mock("../src/runtimes/codex/temp-root.js", () => ({ get HELPER_TEMP_ROOT() { return helperTemp.root; } }));

const LOCAL = { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3.6:35b", contextTokens: 65_536 };
const request = (async () => Response.json({ data: [{ id: LOCAL.model }] })) as typeof fetch;
const REPLY = [{ type: "thread.started" }, { type: "turn.started" }, { type: "item.completed", item: { type: "agent_message", text: "the reply" } }, { type: "turn.completed" }]
  .map((event) => `${JSON.stringify(event)}\n`)
  .join("");
const NOT_MADE = "codex was not started: Klyro could not make a folder of its own in its state folder";

let state: string;
/** The state folder the environment of an ask or a helper run names. */
let elsewhere: string;
let env: { PATH: string; HOME: string; KLYRO_STATE_DIR: string };

beforeEach(async () => {
  state = await tempDir();
  elsewhere = await tempDir();
  helperTemp.root = await tempDir();
  env = { PATH: "/bin", HOME: await tempDir(), KLYRO_STATE_DIR: elsewhere };
});

/** What Codex answers when all is well; for the check of a session it also writes what a session may write. */
async function passes(args: readonly string[], options: RunOptions): Promise<RunResult> {
  if (args[0] === "exec") return { code: 0, stdout: REPLY, stderr: "" };
  if (args.includes("/bin/sh")) return { code: 0, stdout: HELPER_ISOLATED, stderr: "" };
  if (!args.includes("--profile")) return { code: 0, stdout: "KLYRO_READ_ONLY_OK", stderr: "" };
  const worktree = options.cwd!;
  const git = join(worktree, "../../../../repos/klyro/check/.git");
  for (const folder of [worktree, git, join(git, "worktrees/1"), join(options.env!.HOME!, "cache")]) await writeFile(join(folder, "new"), "written by the check\n");
  return { code: 0, stdout: "KLYRO_SESSION_OK", stderr: "" };
}

function listener() {
  let seen = 0;
  return { port: 45_678, reach: async () => void (seen += 1), connections: () => seen, close: async () => undefined };
}

const runtime = (local: boolean) => codexRuntime("cx", { command: "codex", ...(local ? { localModel: LOCAL } : {}) }, { stateDir: state, request });
const ask = (local: boolean) => (run: Runner) => runtime(local).ask(run, { prompt: "p", model: null, env, timeoutMs: 2000 });
const helper = (local: boolean) => (run: Runner, signal = new AbortController().signal) =>
  runtime(local).runHelper!(run, { command: "codex", system: "s", prompt: "p", model: null, tools: [], settingsFile: "", pluginDir: "", cwd: "/w", env, timeoutMs: 2000, signal });
const askCheck = (run: Runner) => probeSandbox("codex", run, env, { ...resolvePaths(env), stateDir: state });
const helperCheck = (run: Runner) => helperProfileHolds("codex", run, helperProfile(env), { path: "/bin", stateDir: state });
const sessionCheck = (run: Runner) => sessionSandboxReadiness("codex", "linux", run, { stateDir: state, tempFolders: [], listen: async () => listener() });
const localRun = (run: Runner) => runOnLocalModel(LOCAL, { request, stateDir: state }, { command: "codex", model: null, env, timeoutMs: 2000 }, (given, timeoutMs) => run("codex", ["exec"], { env: given, timeoutMs }));

type Start = (run: Runner, signal?: AbortSignal) => Promise<unknown>;
/** What makes folders, those there at each start of Codex, and what a pass gives. */
const PLACES: ReadonlyArray<readonly [what: string, start: Start, folders: readonly (readonly RunFolderName[])[], passed: unknown]> = [
  ["an ask", ask(false), [["codex-ask"]], { ok: true, reply: "the reply" }],
  ["an ask on a local model", ask(true), [["codex-ask", "codex-local"]], { ok: true, reply: "the reply" }],
  ["the check for an ask", askCheck, [["codex-probe"]], expect.objectContaining({ ok: true })],
  ["the check for a helper", helperCheck, [["codex-check"]], true],
  ["a helper run", helper(false), [["codex-check"], []], { ok: true, reply: "the reply" }],
  ["a helper run on a local model", helper(true), [["codex-check"], ["codex-local"]], { ok: true, reply: "the reply" }],
  ["a run on a local model", localRun, [["codex-local"]], expect.objectContaining({ code: 0 })],
  ["the check for a session", sessionCheck, [["codex-session"]], { ok: true, detail: SESSIONS_HELD }],
];

/** The folders in `run` now, by the name they start with; each must be the owner's alone and used by this start of Codex. */
async function foldersInRun(args: readonly string[], options: RunOptions): Promise<string[]> {
  const run = join(state, "run");
  const names = (await readdir(run)).sort();
  for (const name of names) {
    expect((await stat(join(run, name))).mode & 0o777, name).toBe(0o700);
    expect([options.cwd, options.env?.CODEX_HOME, ...args].some((path) => path?.includes(`/run/${name}`)), `${name} is used`).toBe(true);
  }
  return names.map((name) => name.replace(/-.{6}$/, ""));
}

async function expectNothingLeft(): Promise<void> {
  await expectOnlyEmptyRun(state);
  expect(await readdir(elsewhere)).toEqual([]);
  expect(await readdir(helperTemp.root)).toEqual([]);
}

describe.each(PLACES)("%s", (_what, start, folders, passed) => {
  /** A Codex that notes the folders at each start and then does what `last` says at the last one. */
  function codex(last: (args: readonly string[], options: RunOptions) => Promise<RunResult>) {
    const seen: string[][] = [];
    const run: Runner = async (_program, args, options = {}) => {
      seen.push(await foldersInRun(args, options));
      return seen.length === folders.length ? last(args, options) : passes(args, options);
    };
    return { seen, run };
  }

  it("has its folders in `run` of the runtime's own state folder, and none after a success", async () => {
    const { seen, run } = codex(passes);
    expect(await start(run)).toEqual(passed);
    expect(seen).toEqual(folders);
    await expectNothingLeft();
  });

  it("leaves none after a failure, or after a runner that throws", async () => {
    for (const last of [async () => ({ code: 1, stdout: "", stderr: "no" }), async () => { throw new Error("no"); }]) {
      const { seen, run } = codex(last);
      expect(await start(run).catch(() => "threw")).not.toEqual(passed);
      expect(seen).toEqual(folders);
      await expectNothingLeft();
    }
  });
});

it.each([["sandbox", false], ["exec", false], ["sandbox", true], ["exec", true]] as const)("leaves none after an abort of a helper run during its %s (on a local model: %s)", async (during, local) => {
  const stop = new AbortController();
  const run: Runner = async (_program, args, options = {}) => {
    if (args[0] === during) stop.abort();
    return passes(args, options);
  };
  expect(await helper(local)(run, stop.signal)).toEqual({ ok: false, error: "codex was stopped" });
  await expectNothingLeft();
});

it("leaves no home of a run on a local model that is stopped", async () => {
  const stop = new AbortController();
  const start = vi.fn(async (given: NodeJS.ProcessEnv) => {
    expect(await foldersInRun([], { env: given })).toEqual(["codex-local"]);
    stop.abort();
    return { code: 143, stdout: "", stderr: "" };
  });
  expect(await runOnLocalModel(LOCAL, { request, stateDir: state }, { command: "codex", model: null, env, timeoutMs: 2000, signal: stop.signal }, start)).toHaveProperty("error");
  expect(start).toHaveBeenCalledTimes(1);
  await expectNothingLeft();
});

describe("with a file in place of `run`", () => {
  const run = vi.fn<Runner>(async (_program, args, options = {}) => passes(args, options));

  beforeEach(async () => {
    run.mockClear();
    await writeFile(join(state, "run"), "");
  });

  it.each([false, true])("an ask says why it did not start (on a local model: %s)", async (local) => {
    expect(await ask(local)(run)).toEqual({ ok: false, error: expect.stringMatching(new RegExp(`^${NOT_MADE}`)) });
  });

  it("a run on a local model says the same", async () => {
    expect(await localRun(run)).toEqual({ error: expect.stringMatching(new RegExp(`^${NOT_MADE}`)) });
  });

  it("each check fails", async () => {
    expect(await askCheck(run)).toMatchObject({ ok: false });
    expect(await helperCheck(run)).toBe(false);
    expect(await sessionCheck(run)).toEqual({ ok: false, detail: CHECK_NOT_SET_UP });
  });

  // Codex never started, and the file is all there is.
  afterEach(async () => {
    expect(run).not.toHaveBeenCalled();
    expect(await readdir(state)).toEqual(["run"]);
    expect(await readdir(helperTemp.root)).toEqual([]);
  });
});

it("does not make a missing state folder for the check of a helper or of a session", async () => {
  state = join(state, "missing");
  const run = vi.fn<Runner>();
  expect(await helperCheck(run)).toBe(false);
  expect(await sessionCheck(run)).toEqual({ ok: false, detail: NO_PLACE_TO_CHECK });
  expect(run).not.toHaveBeenCalled();
  await expect(lstat(state)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(helperTemp.root)).toEqual([]);
});
