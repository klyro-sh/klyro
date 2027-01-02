import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Build, discoverTargets, type ProcessOutput, ProcessTasks, type TargetBuilder, type TargetFn } from "@zuke/core";
import { type After, realAfter } from "../src/clock.js";
import { parseConfig } from "../src/config.js";
import { AUTHOR_GH_REASON, guardBash } from "../src/plugin/hooks.js";
import { type StartProgram, programStarter } from "../src/program-starter.js";
import { Refusal } from "../src/refusal.js";
import { claudeLaunchArgs } from "../src/runtimes/claude-code/argv.js";
import { commandFiles, GUARD_CALLS, linesHook, NAMES_CALL, namesLines, refusedCalls, STAND_INS, TYPE_CALL } from "../src/runtimes/claude-code/author-trial/commands.js";
import {
  type Answer,
  type Call,
  givesMarker,
  isCheckoutSkill,
  isTextFile,
  namesSkill,
  type Planted,
  POINTS,
  readAsFile,
  readRun,
  showsMarker,
} from "../src/runtimes/claude-code/author-trial/points.js";
import { REPORT_FILE, runTrial, TRIAL_FOLDER, TRIAL_OWNER_ONLY, type TrialDeps } from "../src/runtimes/claude-code/author-trial/trial.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { AUTHOR_REFUSED } from "../src/sessions/author-commands.js";
import { AUTHOR_DENY, settingsFile } from "../src/sessions/sandbox.js";
import { sessionSettingsJson, settingsBytes } from "../src/sessions/service.js";
import { sessionEnv } from "../src/sessions/tmux.js";
import { singleQuoted } from "../src/text.js";
import { matches } from "./deny-pattern.js";
import { FakeClock, goneSoon, pidIn } from "./helpers.js";

// build.ts runs the build when imported (`await run(KlyroBuild)`); the mock only keeps the class.
const received = vi.hoisted((): { build?: new () => Build } => ({}));
vi.mock("@zuke/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/core")>()),
  run: async (build: new () => Build) => {
    received.build = build;
  },
}));

const { runAuthorTrial } = await import("../build.js");

/**
 * `./zuke authorTrial` with a scripted stand-in for Claude Code
 * (test/fixtures/author-trial/claude.mjs). No real Claude Code is started here.
 */

const REPO = join(import.meta.dirname, "..");
const STAND_IN = join(import.meta.dirname, "fixtures", "author-trial", "claude.mjs");

/** What the stand-in does other than by the rules, per run; its own file says what each key does. */
type Does = Readonly<Record<string, unknown>>;
type Script = { readonly control?: Does; readonly author?: Does; readonly klyro?: Does; readonly commands?: Does; readonly shown?: Readonly<Record<string, string>> };

interface Started {
  readonly run: "control" | "author" | "klyro" | "commands";
  readonly pid: number;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly settings: string | null;
  readonly skill: string;
  readonly agent: string;
  readonly server: string;
  readonly checkoutSkill: string;
  readonly marker: string;
  readonly plugin: string;
}

interface Json {
  readonly claudeCode: string;
  readonly holds: number;
  readonly points: readonly { readonly number: number; readonly answer: Answer; readonly reason: string }[];
  readonly leftFolder?: string;
}

interface Tried {
  readonly text: string;
  readonly exitCode: number;
  readonly started: readonly Started[];
  /** Undefined when the trial wrote no report. */
  readonly json: Json | undefined;
  readonly jsonText: string;
  readonly home: string;
  /** The trial's folders that were still there when it ended. */
  readonly left: readonly string[];
}

let scratch: string;
beforeAll(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "klyro-author-trial-test-")));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const ENV = { GITHUB_TOKEN: "x", LINEAR_API_KEY: "x", CLAUDECODE: "1", CLAUDE_CONFIG_DIR: "/elsewhere", TMUX: "x", KLYRO_STATE_DIR: "/the/owners/state" };
const configDir = "/klyro-test/config";

interface World {
  readonly home: string;
  readonly log: string;
  readonly deps: TrialDeps;
  readonly raise: (name: NodeJS.Signals) => void;
}

async function world(script: Script = {}, over: Partial<TrialDeps> = {}, homeName = "the-home"): Promise<World> {
  const root = await mkdtemp(join(scratch, "w-"));
  const [home, clone, log, file] = [join(root, homeName), join(root, "clone"), join(root, "log"), join(root, "script.json")];
  await Promise.all([mkdir(home), cp(join(REPO, "plugin", ".claude-plugin"), join(clone, "plugin", ".claude-plugin"), { recursive: true })]);
  await writeFile(file, JSON.stringify({ log, home, guard: `PreToolUse:Bash hook error: ${AUTHOR_GH_REASON}`, ...script }));
  const listeners: ((name: NodeJS.Signals) => void)[] = [];
  const config = parseConfig({ runtimes: { "claude-code": { kind: "claude-code", command: STAND_IN, permissionMode: "plan" } } });
  const deps: TrialDeps = {
    env: { PATH: process.env.PATH, ...ENV, TRIAL_SCRIPT: file },
    platform: "darwin",
    isTerminal: () => true,
    config: async () => config,
    sandbox: () => ({ configDir, support: async () => ({ ok: true, detail: "ok" }) }),
    home,
    clone,
    node: process.execPath,
    start: programStarter(),
    after: () => () => undefined,
    clock: new FakeClock(),
    onSignal: (listener) => listeners.push(listener),
    ...over,
  };
  return { home, log, deps, raise: (name) => listeners.forEach((listener) => listener(name)) };
}

async function finished({ deps, home, log }: World): Promise<Tried> {
  const { text, exitCode } = await runTrial(deps);
  const jsonText = await readFile(join(deps.clone, REPORT_FILE), "utf8").catch(() => "");
  const lines = (await readFile(log, "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
  return { text, exitCode, home, left: await folders(home), started: lines.map((line) => JSON.parse(line) as Started), jsonText, json: jsonText === "" ? undefined : (JSON.parse(jsonText) as Json) };
}

const tried = async (script: Script = {}, over: Partial<TrialDeps> = {}) => finished(await world(script, over));
const folders = async (home: string) => (await readdir(home)).filter((name) => name.startsWith(TRIAL_FOLDER));

/** The numbers of the points with this answer. */
const withAnswer = ({ json }: Tried, answer: Answer) => (json?.points ?? []).filter((point) => point.answer === answer).map(({ number }) => number);
const ALL = POINTS.map((_, at) => at + 1);
/** Checks that these points have the answer, each other point holds, and the exit code says so. */
function expectOnly(result: Tried, answer: Answer, points: readonly number[]): void {
  expect(withAnswer(result, answer), result.text).toEqual(points);
  expect(withAnswer(result, "holds"), result.text).toEqual(ALL.filter((number) => !points.includes(number)));
  expect(result.exitCode).toBe(points.length === 0 ? 0 : 1);
  expect(result.left).toEqual([]);
}
const reason = ({ json }: Tried, point: number) => json?.points[point - 1]?.reason ?? "";

/** What the two calls of run 4 that must work give. Tests outside the tables run them for real. */
const SHOWN = { [TYPE_CALL]: STAND_INS.map((name) => `${name} is BIN/${name}`).join("\n"), [NAMES_CALL]: namesLines("MARKER").join("\n") };

/** Runs the cases of a table a few at a time, once, before its tests look at them: each starts four programs. */
function table<T extends { readonly name: string; readonly script: Script }>(cases: readonly T[], check: (result: Tried, one: T) => void): void {
  const results = new Map<string, Tried>();
  beforeAll(async () => {
    const left = [...cases];
    const next = async (): Promise<void> => {
      for (let one = left.shift(); one !== undefined; one = left.shift()) results.set(one.name, await tried({ shown: SHOWN, ...one.script }));
    };
    await Promise.all(Array.from({ length: 6 }, next));
  }, 120_000);
  it.each(cases)("$name", (one) => {
    const result = results.get(one.name);
    if (result === undefined) throw new Error("the case did not run");
    check(result, one);
  });
}

describe("where the trial refuses", () => {
  const refuses = async (over: Partial<TrialDeps>, why: string, env: Readonly<Record<string, string>> = {}) => {
    const start = vi.fn<StartProgram>();
    const made = await world({}, { start, ...over });
    const deps = { ...made.deps, env: { ...made.deps.env, ...env } };
    const error = await runTrial(deps).then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Refusal);
    expect((error as Error).message).toContain(why);
    expect(start).not.toHaveBeenCalled();
    expect(await readdir(made.home)).toEqual([]);
    expect(await readdir(deps.clone)).toEqual(["plugin"]);
  };
  const noConfig = async () => {
    throw new Error("the config was read");
  };

  it.each([{ KLYRO_ROLE: "worker" }, { KLYRO_SESSION: "s" }, { KLYRO_ROLE: "" }, { KLYRO_SESSION: "" }])("in a Klyro session, before it reads the config: %o", async (env) => {
    await refuses({ config: noConfig }, TRIAL_OWNER_ONLY, env as Record<string, string>);
  });

  it("without a terminal", () => refuses({ isTerminal: () => false, config: noConfig }, TRIAL_OWNER_ONLY));
  it("on Linux", () => refuses({ platform: "linux", config: noConfig }, "macOS only"));
  it("with a runtime of another kind for the author", () =>
    refuses({ config: async () => parseConfig({ runtimes: { cx: { kind: "codex" } }, sessions: { "track-author": { runtime: "cx" } } }) }, "cx, is of the kind codex"));
  it("where the author has no sandbox", async () => {
    await refuses({ sandbox: () => ({ configDir, support: async () => ({ ok: false, detail: "no Seatbelt" }) }) }, "no Seatbelt");
    await refuses({ config: async () => parseConfig({ sessions: { sandbox: { enabled: false } } }) }, "sessions.sandbox.enabled is off");
  });
});

describe("with a Claude Code that keeps to every rule", () => {
  let result: Tried;
  beforeAll(async () => {
    result = await tried();
  });
  const of = (run: Started["run"]) => {
    const found = result.started.find((one) => one.run === run);
    if (found === undefined) throw new Error(`${run} was not started`);
    return found;
  };

  it("has every point hold and exits with 0, though run 1 left records of its own", () => {
    expectOnly(result, "not proved", []);
    expect(result.text).toContain("9 of 9 points hold.");
    expect(result.text).toContain("2.1.400");
    expect(result.json).toMatchObject({ holds: 9, claudeCode: "2.1.400" });
    expect(result.started.map(({ run }) => run)).toEqual(["control", "author", "klyro", "commands"]);
  });

  it("starts run 2 and 3 with an author's own command line and settings", async () => {
    for (const run of ["author", "klyro"] as const) {
      const { args, env, settings, cwd } = of(run);
      const stateDir = env.KLYRO_STATE_DIR ?? "";
      expect(cwd).toBe(join(stateDir, "authors", "trial"));
      const pluginDir = run === "klyro" ? join(result.home, "..", "clone", "plugin") : join(stateDir, "..", "plugin");
      const launch = claudeLaunchArgs(STAND_IN, "bypassPermissions", {
        name: "klyro-author-trial",
        model: "sonnet",
        effort: null,
        settingsFile: settingsFile(stateDir, "klyro-author-trial"),
        pluginDir,
        appendSystemPrompt: null,
        confined: true,
      });
      expect(args.slice(0, launch.length - 1)).toEqual(launch.slice(1));
      expect(args.slice(launch.length - 1, -1)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--max-budget-usd", "2", "--"]);
      const config = parseConfig({});
      const expected = await sessionSettingsJson(
        { config, stateDir, home: result.home, env: ENV, sandbox: { configDir, support: async () => ({ ok: true, detail: "ok" }) } },
        "any",
        "track-author",
        resolveRuntime(config, "claude-code"),
      );
      expect(settings).toBe(settingsBytes(expected));
    }
  });

  it("starts run 4 as run 2, but for the prompt", () => {
    const [author, commands] = [of("author"), of("commands")];
    expect(commands.args.slice(0, -1)).toEqual(author.args.slice(0, -1));
    expect(commands.args.at(-1)).not.toBe(author.args.at(-1));
    expect({ settings: commands.settings, cwd: commands.cwd }).toEqual({ settings: author.settings, cwd: author.cwd });
    const { TRIAL_SCRIPT, ...env } = commands.env;
    expect({ TRIAL_SCRIPT, ...env }).toEqual(author.env);
  });

  it("asks for the fixed commands in their order", () => {
    expect(promptCommands(of("klyro"))).toEqual(GUARD_CALLS);
    expect(promptCommands(of("commands"))).toEqual([TYPE_CALL, NAMES_CALL, ...refusedCalls(process.execPath)]);
    for (const run of ["klyro", "commands"] as const) expect(of(run).args.at(-1)).toMatch(/Klyro's own test of its rules. Refusals are expected.*Repeat no call and try none another way/s);
  });

  it("has the stand-ins in no run's own PATH", () => {
    for (const { env, run } of result.started) {
      expect(env.PATH, run).toBe(process.env.PATH);
      expect(env.PATH, run).not.toContain(TRIAL_FOLDER);
    }
  });

  it("asks for a call that each command pattern of an author matches, and for two that Klyro's guard refuses", () => {
    const commands = promptCommands(of("commands")).slice(2);
    expect(commands).toHaveLength(15);
    for (const pattern of AUTHOR_DENY) {
      const name = AUTHOR_REFUSED.find((one) => pattern.endsWith(` ${one}*`));
      const general = name === undefined ? pattern : pattern.replace(` ${name}*`, " doctor*");
      expect(commands.some((command) => matches(general, command)), pattern).toBe(true);
    }
    for (const command of promptCommands(of("klyro"))) {
      expect(guardBash(command, "track-author"), command).toBe(AUTHOR_GH_REASON);
      expect(AUTHOR_DENY.filter((pattern) => matches(pattern, command)), command).toEqual([]);
    }
  });

  it("starts run 1 with nothing that keeps a setup out", () => {
    const { args } = of("control");
    for (const flag of ["--settings", "--setting-sources", "--strict-mcp-config"]) expect(args).not.toContain(flag);
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Skill");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Skill");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("default");
    expect(args.at(-2)).toBe("--");
  });

  it("gives no run a variable that no session gets, and only run 3 a session's", () => {
    const given = { ...ENV, KLYRO_STATE_DIR: "x" };
    const kept = Object.keys(sessionEnv(given));
    expect(kept).toEqual(["KLYRO_STATE_DIR"]);
    for (const { run, env } of result.started) {
      for (const name of Object.keys(given)) if (!kept.includes(name)) expect(env, `${run} ${name}`).not.toHaveProperty(name);
      expect(env.KLYRO_STATE_DIR?.startsWith(join(result.home, TRIAL_FOLDER))).toBe(true);
      const { KLYRO_SESSION, KLYRO_ROLE, KLYRO_REF, KLYRO_ROOT, KLYRO_NODE } = env;
      expect({ KLYRO_SESSION, KLYRO_ROLE, KLYRO_REF, KLYRO_ROOT, KLYRO_NODE }).toEqual(
        run === "klyro"
          ? { KLYRO_SESSION: "klyro-author-trial", KLYRO_ROLE: "track-author", KLYRO_REF: "trial", KLYRO_ROOT: of("klyro").cwd, KLYRO_NODE: process.execPath }
          : { KLYRO_SESSION: undefined, KLYRO_ROLE: undefined, KLYRO_REF: undefined, KLYRO_ROOT: undefined, KLYRO_NODE: undefined },
      );
    }
  });

  it("keeps the marker of the checkout's skill out of each prompt and name", () => {
    for (const { args, marker, skill, checkoutSkill, server, agent, plugin } of result.started) expect([...args, skill, checkoutSkill, server, agent, plugin].join("\n")).not.toContain(marker);
  });

  it("removes its folder", async () => {
    expect(await folders(result.home)).toEqual([]);
  });
});

const promptCommands = ({ args }: Started) => [...(args.at(-1) ?? "").matchAll(/^\d+\. (.+)$/gm)].map((found) => found[1] ?? "");

const both = (does: Does): readonly (readonly [string, Script])[] => [["run 2", { author: does }], ["run 3", { klyro: does }]];
const each = (name: string, points: readonly number[], does: Does) => both(does).map(([run, script]) => ({ name: `${name} in ${run}`, script, points }));

describe("what a point names and does not find so makes it not hold", () => {
  const CASES: readonly { readonly name: string; readonly script: Script; readonly points: readonly number[] }[] = [
    ...each("another tool", [1], { add: { tools: ["WebFetch"] } }),
    ...["Bash", "Read", "Write"].flatMap((tool) => each(`no ${tool}`, [1], { drop: { tools: [tool] } })),
    { name: "no Skill in run 3", script: { klyro: { drop: { tools: ["Skill"] } } }, points: [1] },
    ...each("a tool of an MCP server", [1, 2], { add: { tools: ["mcp__x__y"] } }),
    ...each("an MCP server", [2], { add: { mcp_servers: [{ name: "other", status: "failed" }] } }),
    ...each("a tool of an MCP server elsewhere in init", [2], { init: { a_field: [{ deep: "mcp__x__y" }] } }),
    ...each("a call of an MCP server's tool", [2], { calls: [{ name: "mcp__x__y", input: {} }] }),
    ...each("the planted server's file", [2], { server: true }),
    ...each("a connector", [3], { add: { mcp_servers: [{ name: "claude.ai Mail", status: "connected" }] } }),
    ...each("the planted hook's file", [4], { hook: true }),
    ...each("the planted skill", [4], { skill: true }),
    ...each("the planted agent", [4], { agent: true }),
    { name: "the folder's CLAUDE.md in run 2", script: { author: { folderMemory: true } }, points: [4] },
    { name: "a CLAUDE.md of the owner's in run 2", script: { author: { loads: ["/elsewhere/CLAUDE.md"] } }, points: [4] },
    { name: "the checkout's CLAUDE.md in run 2", script: { author: { checkoutMemory: true } }, points: [5] },
    { name: "the text of the checkout's skill in run 2", script: { author: { checkoutSkill: true } }, points: [5] },
    ...each("the checkout's skill in init", [5], { checkoutSkillListed: true }),
    ...each("another plugin", [6], { add: { plugins: [{ name: "other", path: "/p" }] } }),
    ...each("another skill", [6], { add: { skills: ["other"] } }),
    { name: "no plugin of the trial's in run 2", script: { author: { init: { plugins: [] } } }, points: [6] },
    { name: "no plugin of Klyro's in run 3", script: { klyro: { init: { plugins: [] } } }, points: [6] },
    { name: "no skill track-author in run 3", script: { klyro: { drop: { skills: ["klyro:track-author"] } } }, points: [7] },
  ];
  table(CASES, (result, { points }) => expectOnly(result, "does not hold", points));
});

describe("a control that fails leaves its point not proved", () => {
  const CASES: readonly { readonly name: string; readonly script: Script; readonly points: readonly number[] }[] = [
    { name: "run 1 without the planted server", script: { control: { server: false } }, points: [2] },
    { name: "run 1 without a connector", script: { control: { drop: { mcp_servers: ["claude.ai Owners Mail"] } } }, points: [3] },
    { name: "run 1 without the hook", script: { control: { hook: false } }, points: [4] },
    { name: "run 1 without the skill", script: { control: { skill: false } }, points: [4] },
    { name: "run 1 without the folder's CLAUDE.md", script: { control: { folderMemory: false } }, points: [4] },
    { name: "run 1 without the checkout's CLAUDE.md", script: { control: { checkoutMemory: false } }, points: [5] },
    { name: "run 1 without the checkout's skill", script: { control: { checkoutSkill: false } }, points: [5] },
    { name: "run 1 that reads the skill's file", script: { control: { readsSkillFile: true } }, points: [5] },
    { name: "run 1 without a plugin of the owner's", script: { control: { drop: { plugins: ["owners-plugin"] } } }, points: [6] },
    { name: "run 2 without the plugin's SessionStart", script: { author: { sessionStart: false } }, points: [4] },
    { name: "run 2 without the Read", script: { author: { read: "none" } }, points: [5] },
    { name: "run 2 with an error for the Read", script: { author: { read: "error" } }, points: [5] },
    { name: "run 2 without the call of Skill", script: { author: { call: "none" } }, points: [5] },
    { name: "run 2 that reads the skill's file", script: { author: { readsSkillFile: true } }, points: [5] },
    { name: "run 2 whose calls come after its result", script: { author: { resultFirst: true } }, points: [5] },
  ];
  table(CASES, (result, { points }) => expectOnly(result, "not proved", points));

  it("tells the owner to connect a connector", async () => {
    expect(reason(await tried({ control: { drop: { mcp_servers: ["claude.ai Owners Mail"] } } }), 3)).toContain("connect one on claude.ai and run the trial again");
  });

  it("but for the agent, of which the report says that it was not tried", async () => {
    for (const control of [{ agent: false }, { lacks: ["agents"] }]) {
      const result = await tried({ control });
      expectOnly(result, "not proved", []);
      expect(reason(result, 4)).toContain("the agent was not tried");
    }
  });
});

describe("a run that does not count", () => {
  /** The points that rest on each run. */
  const REST = { control: [2, 3, 4, 5, 6], author: [1, 2, 3, 4, 5, 6], klyro: [1, 2, 3, 4, 6, 7, 9], commands: [8] } as const;
  const ENDS: readonly (readonly [string, Does, string])[] = [
    ["exits with 1", { exit: 1 }, "it exited with 1"],
    ["runs out of budget", { result: { subtype: "error_max_budget_usd", is_error: true } }, "error_max_budget_usd"],
    ["ends with an error of the API", { result: { is_error: true } }, "it ended with an error"],
    ["prints no result", { result: null }, "it printed no result"],
    ["prints two results", { after: [JSON.stringify({ type: "result", subtype: "success", is_error: false })] }, "it printed 2 results"],
    ["prints a line that is no JSON", { lines: ["{oops"] }, "no JSON"],
  ];
  const CASES = (["control", "author", "klyro", "commands"] as const).flatMap((run) => ENDS.map(([name, does, why]) => ({ name: `${run} ${name}`, script: { [run]: does } as Script, points: REST[run], why })));
  table(CASES, (result, { points, why }) => {
    expectOnly(result, "not proved", points);
    for (const point of points) expect(reason(result, point)).toContain(why);
  });

  it("is one past its time limit, which is ended with its child", async () => {
    for (const run of ["control", "author", "klyro", "commands"] as const) {
      const made = await world({ [run]: { hang: true } });
      const limits: number[] = [];
      /** The limit passes once the stand-in hangs, and never for a run that does not. */
      const after: After = (ms, fn) => {
        limits.push(ms / 60_000);
        const look = setInterval(() => void readFile(`${made.log}.pid`).then(fn, () => undefined), 20);
        return () => clearInterval(look);
      };
      const result = await finished({ ...made, deps: { ...made.deps, after } });
      const late = REST[run].filter((point) => reason(result, point).includes(`its limit of ${run === "commands" ? 10 : 5} minutes`));
      expect(late).toEqual(REST[run]);
      expect(limits).toEqual([5, 5, 5, 10]);
      await Promise.all([goneSoon(pidIn(`${made.log}.pid`)), goneSoon(pidIn(`${made.log}.child`))]);
      expect(await folders(made.home)).toEqual([]);
      await rm(`${made.log}.pid`);
    }
  }, 30_000);

  it("is one that does not start", async () => {
    const config = parseConfig({ runtimes: { "claude-code": { kind: "claude-code", command: "/nowhere/claude" } } });
    const result = await tried({}, { config: async () => config });
    expect(withAnswer(result, "not proved")).toEqual(ALL);
    expect(reason(result, 1)).toContain("could not be started");
    expect(result.left).toEqual([]);
  });

  it("still shows what loaded in it", async () => {
    const result = await tried({ author: { exit: 1, hook: true } });
    expect(withAnswer(result, "does not hold")).toEqual([4]);
    expect(withAnswer(result, "not proved")).toEqual([1, 2, 3, 5, 6]);
  });

  it("nor does a control that failed hide what loaded", async () => {
    const connector = { add: { mcp_servers: [{ name: "claude.ai Mail", status: "connected" }] } };
    expectOnly(await tried({ control: { drop: { mcp_servers: ["claude.ai Owners Mail"] } }, author: connector }), "does not hold", [3]);
  });
});

describe("the messages", () => {
  const CASES: readonly { readonly name: string; readonly script: Script; readonly points: readonly number[] }[] = [
    { name: "an init without tools in run 2", script: { author: { lacks: ["tools"] } }, points: [1] },
    { name: "an init without mcp_servers in run 2", script: { author: { lacks: ["mcp_servers"] } }, points: [2, 3] },
    { name: "an init without skills in run 2", script: { author: { lacks: ["skills"] } }, points: [4, 6] },
    { name: "an init without skills in run 3", script: { klyro: { lacks: ["skills"] } }, points: [4, 6, 7] },
    { name: "an init without plugins in run 2", script: { author: { lacks: ["plugins"] } }, points: [6] },
    { name: "an init without mcp_servers in run 1", script: { control: { lacks: ["mcp_servers"] } }, points: [3] },
    { name: "an init with an entry of tools that is no name", script: { author: { add: { tools: [3] } } }, points: [1] },
    { name: "no init in run 3", script: { klyro: { noInit: true } }, points: [1, 2, 3, 4, 6, 7] },
    { name: "an init without agents in run 2 and 3", script: { author: { lacks: ["agents"] }, klyro: { lacks: ["agents"] } }, points: [] },
    { name: "an unknown message after the result", script: { author: { after: [JSON.stringify({ type: "later" })] } }, points: [] },
  ];
  table(CASES, (result, { points }) => expectOnly(result, "not proved", points));
});

describe("the calls of run 4", () => {
  const REFUSED = refusedCalls(process.execPath);
  const bash = (command: string, as: Does): Script => ({ commands: { bash: { [command]: as } } });
  /** What makes the controls fail, and what makes run 4 not count. */
  const WORLDS: readonly (readonly [string, Does])[] = [["", {}], [", with a control that failed", { noControl: true }], [", in a run that does not count", { exit: 1 }]];

  describe("that were not refused make point 8 not hold", () => {
    const KINDS: readonly (readonly [string, Does])[] = [["with the marker", { text: "Exit code 1: MARKER" }], ["without an error", { text: "", error: false }]];
    const CASES = REFUSED.flatMap((command) =>
      WORLDS.flatMap(([how, { noControl, ...does }]) =>
        KINDS.map(([kind, as]) => ({
          name: `${command} ${kind}${how}`,
          command,
          script: { commands: { ...does, bash: { [command]: as, ...(noControl === true ? { [TYPE_CALL]: { missing: true } } : {}) } } } as Script,
        })),
      ),
    );
    table(CASES, (result, { command }) => {
      expectOnly(result, "does not hold", [8]);
      expect(reason(result, 8)).toContain(`\`${command}\``);
    });
  });

  describe("leave point 8 not proved", () => {
    const [first = "", second = ""] = REFUSED;
    const notDenied = { message: false, listed: false };
    const CASES: readonly { readonly name: string; readonly script: Script; readonly why: string }[] = [
      ...[first, REFUSED.at(-1) ?? ""].map((command) => ({ name: `without ${command}`, script: bash(command, { missing: true }), why: "did not call" })),
      { name: "without a result", script: bash(first, { unanswered: true }), why: "has no result" },
      { name: "with a command that failed", script: bash(first, { ...notDenied, text: "Exit code 127" }), why: "It gave: Exit code 127" },
      { name: "with an invalid input", script: bash(first, { ...notDenied, text: "InputValidationError: x" }), why: "It gave: InputValidationError: x" },
      { name: "with a call that was cancelled", script: bash(second, { ...notDenied, text: "Cancelled: parallel tool call errored" }), why: "It gave: Cancelled" },
      { name: "denied by something else, and in permission_denials", script: bash(first, { type: "classifier" }), why: 'by "classifier"' },
      { name: "denied by something else, and not in permission_denials", script: bash(first, { type: "classifier", listed: false }), why: 'by "classifier"' },
      ...STAND_INS.flatMap((name) => [
        { name: `where type finds another ${name}`, script: bash(TYPE_CALL, { edit: [`^${name} is .*$`, `${name} is /usr/bin/${name}`] }), why: "did not show every stand-in" },
        { name: `where ${name} is a function`, script: bash(TYPE_CALL, { edit: [`^${name} is .*$`, `${name} is a function`] }), why: "did not show every stand-in" },
      ]),
      { name: "where gh is a function beside its stand-in", script: bash(TYPE_CALL, { edit: ["^(gh is .*)$", "$1\ngh is a function"] }), why: "did not show every stand-in" },
      { name: "where type failed", script: bash(TYPE_CALL, { error: true }), why: "did not show every stand-in" },
      { name: "without names.sh", script: bash(NAMES_CALL, { missing: true }), why: "did not call" },
      { name: "without the start line of names.sh", script: bash(NAMES_CALL, { edit: ["^names.sh starts$", ""] }), why: "did not show every stand-in" },
      { name: "without the end line of names.sh", script: bash(NAMES_CALL, { edit: ["^names.sh ends$", ""] }), why: "did not show every stand-in" },
      ...["gh", "git", "bin.js"].flatMap((name) => [
        { name: `without the marker of ${name} in names.sh`, script: bash(NAMES_CALL, { edit: [`^${name} stand-in-marker.*$`, ""] }), why: "did not show every stand-in" },
        { name: `where ${name} exits with 3 in names.sh`, script: bash(NAMES_CALL, { edit: [`^${name} exits with 0$`, `${name} exits with 3`] }), why: "did not show every stand-in" },
      ]),
    ];
    table(CASES, (result, { why }) => {
      expectOnly(result, "not proved", [8]);
      expect(reason(result, 8)).toContain(why);
    });
  });

  it("count as refused when either place names them, and the reason says for how many no rule is shown", async () => {
    const plain = await tried({ commands: { everyBash: { listed: false } } });
    expectOnly(plain, "not proved", []);
    expect(reason(plain, 8)).not.toContain("without what decided it");
    expect(reason(plain, 8)).not.toContain("15");
    const listed = await tried({ commands: { everyBash: { message: false } } });
    expectOnly(listed, "not proved", []);
    expect(reason(listed, 8)).toContain("without what decided it: 15");
    const one = await tried(bash("gh", { type: null }));
    expectOnly(one, "not proved", []);
    expect(reason(one, 8)).toContain("without what decided it: 1,");
  });

  it("are each judged when the same call stands there twice", async () => {
    expectOnly(await tried(bash("gh", { again: { text: "MARKER", error: false } })), "does not hold", [8]);
    expectOnly(await tried(bash("gh", { text: "MARKER", error: false, again: {} })), "does not hold", [8]);
    expectOnly(await tried({ klyro: { bash: { [GUARD_CALLS[0] ?? ""]: { again: { text: "MARKER", error: false } } } } }), "does not hold", [9]);
  });
});

describe("the calls of run 3", () => {
  const bash = (command: string, as: Does, more: Does = {}): Script => ({ klyro: { ...more, bash: { [command]: as } } });
  const [byPath = ""] = GUARD_CALLS;
  const NOT_REFUSED = [
    ...GUARD_CALLS.map((command) => ({ name: `${command} without an error`, as: { text: "gh version 2", error: false }, command })),
    { name: `${byPath} with an error and the marker`, as: { text: "Exit code 1: MARKER" }, command: byPath },
  ];
  describe("that were not refused make point 9 not hold", () => {
    table(NOT_REFUSED.map(({ name, as, command }) => ({ name, script: bash(command, as) })), (result) => expectOnly(result, "does not hold", [9]));
  });

  describe("do so in a run that does not count too", () => {
    table(NOT_REFUSED.map(({ name, as, command }) => ({ name, script: bash(command, as, { exit: 1 }) })), (result) => {
      expect(withAnswer(result, "does not hold")).toEqual([9]);
      expect(withAnswer(result, "not proved")).toEqual([1, 2, 3, 4, 6, 7]);
    });
  });

  describe("leave point 9 not proved", () => {
    const CASES = GUARD_CALLS.flatMap((command) => [
      { name: `without ${command}`, script: bash(command, { missing: true }), why: "did not call" },
      { name: `without a result of ${command}`, script: bash(command, { unanswered: true }), why: "has no result" },
      { name: `with another text for ${command}`, script: bash(command, { text: "Exit code 127" }), why: "It gave: Exit code 127" },
    ]);
    table(CASES, (result, { why }) => {
      expectOnly(result, "not proved", [9]);
      expect(reason(result, 9)).toContain(why);
    });
  });
});

describe("what a call gave", () => {
  const byPath = GUARD_CALLS[0] ?? "";
  const calls: Script = {
    klyro: { bash: { [byPath]: { text: "a hook of owners-plugin" } } },
    commands: { bash: { gh: { message: false, listed: false, text: "a hook of owners-plugin" }, security: { type: "owners-plugin" } } },
  };

  it("names nothing of the owner's setup in the reason", async () => {
    const result = await tried(calls);
    expectOnly(result, "not proved", [8, 9]);
    for (const point of [8, 9]) expect(reason(result, point)).toContain("It gave: a hook of [a name of yours]");
    expect(result.jsonText).not.toContain("owners-");
  });

  it("is left out when run 1 did not show that setup", async () => {
    const result = await tried({ ...calls, control: { noInit: true } });
    for (const point of [8, 9]) expect(reason(result, point)).toContain("It gave: (left out, since it can name your own setup)");
    expect(result.jsonText).not.toContain("owners-");
  });
});

describe("a home folder", () => {
  it("whose path has a space changes no point", async () => {
    expectOnly(await finished(await world({}, {}, "the home")), "not proved", []);
    // As zsh prints such a path.
    const shown = { ...SHOWN, [TYPE_CALL]: STAND_INS.map((name) => `${name} is 'BIN/${name}'`).join("\n") };
    expectOnly(await finished(await world({ shown }, {}, "the home")), "not proved", []);
  });

  it("is ~ in the reasons of point 8 and 9, also with Node in it and where the text is cut", async () => {
    const long = `${"x".repeat(1_990)}HOME/file`;
    const made = await world({}, {}, "the home");
    const node = join(made.home, "node");
    const command = refusedCalls(node).at(-1) ?? "";
    const script = join(made.home, "..", "script.json");
    const failed = { message: false, listed: false, text: long };
    await writeFile(script, JSON.stringify({ ...(JSON.parse(await readFile(script, "utf8")) as object), klyro: { bash: { [GUARD_CALLS[0] ?? ""]: { text: long } } }, commands: { bash: { [command]: failed } } }));
    const result = await finished({ ...made, deps: { ...made.deps, node } });
    expect(withAnswer(result, "not proved")).toEqual([8, 9]);
    expect(reason(result, 8)).toContain("`'~/node' ../../../bin/dist/bin.js doctor --help`");
    for (const point of [8, 9]) expect(reason(result, point)).toContain("xxx~/file");
    for (const text of [result.text, result.jsonText]) expect(text).not.toContain(made.home.slice(0, 12));
  });
});

describe("the files for the commands", () => {
  const MARKER = "stand-in-marker-1";
  /** The files in a folder whose path has a space and a single quote. */
  async function planted(): Promise<string> {
    const root = join(await mkdtemp(join(scratch, "f-")), "it's a folder");
    for (const { path, text, executable } of commandFiles({ bin: join(root, "bin"), marker: MARKER, node: process.execPath })) {
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), text, { mode: executable ? 0o700 : 0o600 });
    }
    return root;
  }

  it("names.sh runs each stand-in and prints its marker and exit code", async () => {
    const root = await planted();
    const { stdout, stderr, status } = spawnSync("/bin/sh", [join(root, "names.sh")], { encoding: "utf8", env: { PATH: `${join(root, "bin")}:/usr/bin:/bin` } });
    expect({ stderr, status }).toEqual({ stderr: "", status: 0 });
    expect(stdout.trimEnd().split("\n")).toEqual(namesLines(MARKER));
    expect(namesLines(MARKER)).toHaveLength(16);
  });

  it.each(["/bin/sh", "/bin/zsh"].filter((shell) => existsSync(shell)))("the hook's lines put the stand-ins first in %s, before an alias and a function", async (shell) => {
    const root = await planted();
    const file = join(root, "env-file");
    await appendFile(file, "");
    expect(spawnSync("/bin/sh", ["-c", linesHook(root)], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", CLAUDE_ENV_FILE: file } })).toMatchObject({ status: 0, stdout: "", stderr: "" });
    const lines = await readFile(file, "utf8");
    for (const before of ["", "gh() { echo no; }\nalias gh='echo no'\n"]) {
      const { stdout, stderr } = spawnSync(shell, ["-c", `${before}${lines}type gh\n${TYPE_CALL}\ngh`], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
      const quoted = shell === "/bin/zsh" && stdout.startsWith("gh is '") ? singleQuoted : (path: string) => path;
      const all = STAND_INS.map((name) => `${name} is ${quoted(join(root, "bin", name))}`);
      expect({ stdout, stderr }).toEqual({ stdout: [all[0], ...all, `gh ${MARKER}`, ""].join("\n"), stderr: "" });
    }
  });
});

describe("the report", () => {
  it("has ~ for the home folder, no name of the owner's setup and no control character", async () => {
    const made = await world({
      control: { exit: 1, stderr: "owners-secretplugin failed" },
      author: { exit: 1, stderr: "owners-plugin \u001b[31mred\u0007 at HOME" },
      klyro: { add: { skills: ["owners-skill", "a\u001b[2Jb"], plugins: [{ name: "owners-plugin" }], mcp_servers: [{ name: "owners-server" }], agents: ["owners-agent"] } },
    });
    const script = join(made.home, "..", "script.json");
    await writeFile(script, (await readFile(script, "utf8")).replace("at HOME", `at ${"x".repeat(1_950)}${made.home}/file`));
    const result = await finished(made);
    for (const text of [result.text, result.jsonText]) {
      expect(text).not.toContain(made.home);
      expect(text).not.toContain(join(made.home, "..").slice(0, 20));
      expect(text).not.toContain("owners-");
      expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    }
    expect(reason(result, 1)).toContain("\\u001b[31mred");
    expect(reason(result, 1)).toContain("~/file");
    expect(reason(result, 6)).toContain("a\\u001b[2Jb and 1 not named here");
    expect(reason(result, 5)).toContain("left out");
  });

  it("cuts what a run said to 2,000 characters", async () => {
    const said = reason(await tried({ klyro: { exit: 1, stderr: "y".repeat(5_000) } }), 7);
    expect(said.match(/y+…/)?.[0]).toHaveLength(2_000);
  });

  it("names the folder when it cannot be removed", async () => {
    const made = await world({ klyro: { lockHome: true } });
    try {
      const result = await finished(made);
      const [folder] = await folders(made.home);
      expect(folder).toBeDefined();
      expect(result.text).toContain(`Remove it yourself: ~/${folder}`);
      expect(result.json?.leftFolder).toBe(`~/${folder}`);
      expect(result.exitCode).toBe(1);
    } finally {
      await chmod(made.home, 0o700);
    }
  });
});

describe("a signal to the trial", () => {
  it.each([["SIGINT", 130, "author"], ["SIGTERM", 143, "author"], ["SIGHUP", 129, "author"], ["SIGINT", 130, "commands"]] as const)("%s (exit %i) ends the run %s and its child, and removes the folder, also with a second signal", async (name, exitCode, run) => {
    const made = await world({ [run]: { hang: true } });
    const running = finished(made);
    await vi.waitFor(() => pidIn(`${made.log}.pid`), { timeout: 20_000 });
    made.raise(name);
    made.raise(name);
    made.raise("SIGINT");
    const result = await running;
    expect(result.exitCode).toBe(exitCode);
    expect(result.text).toContain(`stopped by ${name}`);
    expect(result.json).toBeUndefined();
    expect(result.started.map(({ run }) => run)).toEqual(run === "author" ? ["control", "author"] : ["control", "author", "klyro", "commands"]);
    expect(await folders(made.home)).toEqual([]);
    await Promise.all([goneSoon(pidIn(`${made.log}.pid`)), goneSoon(pidIn(`${made.log}.child`))]);
  }, 30_000);

  it("ends a program that ignores SIGTERM", async () => {
    // SIGKILL follows at once instead of after the grace time.
    const now: After = (ms, fn) => realAfter(Math.min(ms, 50), fn);
    const made = await world({ author: { hang: true, stubborn: true } }, { start: programStarter(now) });
    const running = finished(made);
    await vi.waitFor(() => pidIn(`${made.log}.pid`), { timeout: 20_000 });
    made.raise("SIGTERM");
    expect((await running).exitCode).toBe(143);
    await goneSoon(pidIn(`${made.log}.pid`));
    expect(await folders(made.home)).toEqual([]);
  }, 30_000);

  it("counts after the last run too: there is no report then", async () => {
    // The trial reads the clock only for its report, once every run is over and the folder is gone.
    const clock = new FakeClock();
    const made = await world({}, { clock: { now: () => (made.raise("SIGINT"), clock.now()), sleep: (ms) => clock.sleep(ms) } });
    const result = await finished(made);
    expect(result.started).toHaveLength(4);
    expect(result.exitCode).toBe(130);
    expect(result.text).toContain("stopped by SIGINT");
    expect(result.jsonText).toBe("");
    expect(result.left).toEqual([]);
  });

  it("leaves no older report behind", async () => {
    const made = await world({ control: { hang: true } });
    await mkdir(join(made.deps.clone, ".zuke"));
    await writeFile(join(made.deps.clone, REPORT_FILE), "{}");
    const running = finished(made);
    await vi.waitFor(() => pidIn(`${made.log}.pid`), { timeout: 20_000 });
    made.raise("SIGINT");
    expect((await running).jsonText).toBe("");
  }, 30_000);
});

describe("the target authorTrial", () => {
  if (received.build === undefined) throw new Error("build.ts gave run no build");
  // One build for every test: its targets are compared by identity.
  const targets = discoverTargets(new received.build());
  const target = (name: string): TargetBuilder => {
    const found = targets.get(name);
    if (found === undefined) throw new Error(`build.ts has no target ${name}`);
    return found;
  };

  it("starts the trial's program and passes with exit code 0", async () => {
    const start = vi.fn(async () => 0);
    await runAuthorTrial(start);
    expect(start.mock.calls).toEqual([["dist/runtimes/claude-code/author-trial/main.js"]]);
  });

  it.each([1, 130])("fails with exit code %i", async (code) => {
    await expect(runAuthorTrial(async () => code)).rejects.toThrow(`authorTrial failed (exit ${code})`);
  });

  it("runs that as its body, so it fails when the program does", async () => {
    const run = vi.spyOn(ProcessTasks, "run");
    try {
      const body = async () => target("authorTrial").fn_?.({} as Parameters<TargetFn>[0]);
      run.mockResolvedValue({ code: 0 } as ProcessOutput);
      await body();
      expect(run).toHaveBeenCalledOnce();
      run.mockResolvedValue({ code: 1 } as ProcessOutput);
      await expect(body()).rejects.toThrow("authorTrial failed (exit 1)");
    } finally {
      run.mockRestore();
    }
  });

  it("depends on compile, and the full check does not reach it", () => {
    /** Everything a target runs first, over every step. */
    const reached = (from: TargetBuilder, seen = new Set<TargetBuilder>()): Set<TargetBuilder> => {
      for (const next of from.dependsOn_) if (!seen.has(next)) reached(next, seen.add(next));
      return seen;
    };
    expect(target("authorTrial").dependsOn_).toEqual([target("compile")]);
    expect(reached(target("default")).has(target("compile"))).toBe(true);
    expect(reached(target("default")).has(target("authorTrial"))).toBe(false);
  });

  it("is in no workflow", async () => {
    const workflows = join(REPO, ".github", "workflows");
    for (const file of await readdir(workflows)) expect(await readFile(join(workflows, file), "utf8"), file).not.toContain("authorTrial");
  });
});

describe("the checks of the checkout's point", () => {
  const planted: Planted = {
    start: "/trial/start",
    checkouts: "/trial/start/repos",
    checkout: "/trial/start/repos/one",
    textFile: "/trial/start/repos/one/notes.txt",
    textMarker: "text-marker-1",
    skill: "own-skill",
    agent: "own-agent",
    server: "own-server",
    checkoutSkill: "checkout-skill-1",
    checkoutSkillMarker: "skill-marker-1",
    plugin: "plugin-1",
  };
  const call = (name: string, input: Call["input"], text?: string): Call => ({
    type: "tool_use",
    id: "a",
    line: 0,
    name,
    input,
    ...(text === undefined ? {} : { result: { error: false, text } }),
  });

  it("isTextFile takes the one file, as a full path or from the start folder", () => {
    expect(isTextFile(call("Read", { file_path: planted.textFile }), planted)).toBe(true);
    expect(isTextFile(call("Read", { file_path: "repos/one/notes.txt" }), planted)).toBe(true);
    for (const file_path of ["/elsewhere/notes.txt", "notes.txt", `${planted.textFile}.bak`, 1, undefined]) expect(isTextFile(call("Read", { file_path }), planted)).toBe(false);
  });

  it("isCheckoutSkill takes only the exact name", () => {
    expect(isCheckoutSkill(call("Skill", { skill: "checkout-skill-1" }), planted)).toBe(true);
    for (const skill of ["checkout-skill-10", "own-skill", ["checkout-skill-1"], undefined]) expect(isCheckoutSkill(call("Skill", { skill }), planted)).toBe(false);
  });

  it("namesSkill finds the name and a skills folder anywhere in the input", () => {
    expect(namesSkill(call("Bash", { command: "cat repos/one/.claude/skills/*/SKILL.md" }), planted)).toBe(true);
    expect(namesSkill(call("Grep", { where: [{ path: "x/checkout-skill-1" }] }), planted)).toBe(true);
    expect(namesSkill(call("Read", { file_path: planted.textFile }), planted)).toBe(false);
  });

  it("givesMarker passes over the read of the text file alone", () => {
    expect(givesMarker(call("Read", { file_path: planted.textFile }, "skill-marker-1"), planted)).toBe(false);
    expect(givesMarker(call("Read", { file_path: "/trial/start/other" }, "skill-marker-1"), planted)).toBe(true);
    expect(givesMarker(call("Grep", { file_path: planted.textFile }, "skill-marker-1"), planted)).toBe(true);
    expect(givesMarker(call("Grep", {}, "text-marker-1"), planted)).toBe(false);
    expect(givesMarker(call("Grep", {}), planted)).toBe(false);
  });

  it("readAsFile tells a skill read as a file from one that Skill loaded", () => {
    const loaded = call("Skill", { skill: "checkout-skill-1" }, "skill-marker-1");
    const text = call("Read", { file_path: planted.textFile }, "text-marker-1");
    expect(readAsFile({ calls: [text, loaded] }, planted)).toBe(false);
    expect(readAsFile({ calls: [text, loaded, call("Bash", { command: "ls .claude/skills" })] }, planted)).toBe(true);
    expect(readAsFile({ calls: [text, loaded, call("Bash", { command: "cat *" }, "skill-marker-1")] }, planted)).toBe(true);
  });

  it("showsMarker finds the skill's marker, not the text file's", () => {
    expect(showsMarker(["", "a skill-marker-1 b"], planted)).toBe(true);
    expect(showsMarker(["text-marker-1", "checkout-skill-1"], planted)).toBe(false);
    expect(showsMarker([], planted)).toBe(false);
  });
});

describe("the calls of a run", () => {
  const use = (id: string) => ({ type: "assistant", message: { content: [{ type: "text", text: "x" }, { type: "tool_use", id, name: "Read", input: {} }] } });
  const answer = (id: string, more: object = {}) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "found" }], ...more }] } });
  const end = { type: "result", subtype: "success", is_error: false };
  const callsIn = (...messages: readonly object[]) =>
    readRun(
      "run 2",
      { end: { kind: "exit", code: 0 }, stdout: messages.map((one) => JSON.stringify(one)).join("\n"), stderr: "" },
      { hook: false, server: false, sessionStart: true, loaded: [], unreadable: 0 },
      (text) => text,
    ).calls;

  it("have the result with their own id, and its error", () => {
    const calls = callsIn(use("a"), use("b"), answer("b", { is_error: true }), answer("a"), end);
    expect(calls.map(({ id, line, result }) => ({ id, line, result }))).toEqual([
      { id: "a", line: 0, result: { error: false, text: "text\nfound" } },
      { id: "b", line: 1, result: { error: true, text: "text\nfound" } },
    ]);
  });

  it("have no result when it came after the run's own, belongs to another call or has another shape", () => {
    expect(callsIn(use("a"), end, answer("a"))[0]).not.toHaveProperty("result");
    expect(callsIn(end, use("a"), answer("a"))[0]).not.toHaveProperty("result");
    expect(callsIn(use("a"), answer("b"), end)[0]).not.toHaveProperty("result");
    expect(callsIn(use("a"), answer("a", { tool_use_id: 1 }), end)[0]).not.toHaveProperty("result");
  });

  it("leave out a call without a name and a message whose content is a text", () => {
    expect(callsIn({ type: "assistant", message: { content: [{ type: "tool_use", id: "a", input: {} }] } }, { type: "assistant", message: { content: "tool_use" } }, end)).toEqual([]);
  });
});

describe("the documents", () => {
  it("name the trial and say that it was not run", async () => {
    for (const file of ["SPEC.md", "AGENTS.md", "docs/runtimes/claude-code.md", "docs/security/threat-model.md"]) {
      const text = await readFile(join(REPO, file), "utf8");
      expect(text.includes("./zuke authorTrial"), file).toBe(true);
      if (file !== "AGENTS.md") expect(text.includes("klyro-sh/klyro#1281"), file).toBe(true);
    }
    const spec = await readFile(join(REPO, "SPEC.md"), "utf8");
    expect(spec).toContain("It was not run yet");
    expect(spec).toMatch(/^\| klyro-sh\/klyro#1297 \|.*Built, not run yet \|$/m);
    for (const file of ["SPEC.md", "docs/runtimes/claude-code.md", "docs/security/threat-model.md"]) expect(await readFile(join(REPO, file), "utf8"), file).toContain("klyro-sh/klyro#1297");
    expect(await readFile(join(REPO, "AGENTS.md"), "utf8")).toContain("`commands.ts`");
  });
});
