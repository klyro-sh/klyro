import { readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import type { Runner, RunOptions, RunResult } from "../src/exec.js";
import { INHERITED_ENV_PREFIXES, type LaunchInput, resolveRuntime } from "../src/runtimes/index.js";
import { expectOnlyEmptyRun, tempDir } from "./helpers.js";

/** Claude Code's command lines behind the runtime seam (src/runtimes/claude-code/argv.ts). */
const runtime = (raw: Record<string, unknown> = {}) => resolveRuntime(parseConfig({ timeZone: "UTC", ...raw }), "claude-code");

const full: LaunchInput = {
  name: "klyro-worker-o-r-1",
  model: "opus",
  effort: "high",
  settingsFile: "/s/settings.json",
  pluginDir: "/opt/klyro/plugin",
  appendSystemPrompt: "-- the owner's additions",
  confined: false,
};
const bare: LaunchInput = { name: "klyro-manager-o-r-1", model: null, effort: null, settingsFile: "/s/m.json", pluginDir: null, appendSystemPrompt: null, confined: false };

describe("claude-code launchArgs and parseLaunchArgs", () => {
  it("builds today's claude array, in its order, with the runtime's own command and permission mode", () => {
    const cc = runtime({ runtimes: { "claude-code": { kind: "claude-code", command: "/opt/claude", permissionMode: "acceptEdits" } } });
    expect(cc.launchArgs(full)).toEqual([
      "/opt/claude", "--name", full.name, "--model", "opus", "--effort", "high", "--permission-mode", "acceptEdits",
      "--plugin-dir", "/opt/klyro/plugin", "--settings", "/s/settings.json", "--append-system-prompt", "-- the owner's additions",
    ]);
    expect(runtime().launchArgs(bare)).toEqual(["claude", "--name", bare.name, "--settings", "/s/m.json"]);
    expect(cc.launchOptions()).toEqual({ permissionMode: "acceptEdits" });
    expect(runtime().launchOptions()).toEqual({ permissionMode: null });
  });

  const CONFINED = ["--tools", "Bash,Read,Edit,Write,Grep,Glob,Skill", "--setting-sources", "", "--strict-mcp-config"];
  it("puts a confined session's three flags right after its name, and changes nothing else", () => {
    for (const input of [full, bare]) {
      const open = runtime().launchArgs(input);
      expect(runtime().launchArgs({ ...input, confined: true })).toEqual([...open.slice(0, 3), ...CONFINED, ...open.slice(3)]);
      for (const flag of ["--tools", "--setting-sources", "--strict-mcp-config"]) expect(open).not.toContain(flag);
    }
  });

  const optional = ["model", "effort", "pluginDir", "appendSystemPrompt"] as const;
  const inputs: LaunchInput[] = [full, bare, ...optional.map((key) => ({ ...full, [key]: null })), ...optional.map((key) => ({ ...bare, [key]: full[key] }))];
  it.each([null, "plan"])("reads back every input it builds, with permission mode %s", (permissionMode) => {
    const cc = runtime({ sessions: { permissionMode } });
    for (const input of inputs.flatMap((one) => [one, { ...one, confined: true }])) {
      expect(cc.parseLaunchArgs(cc.launchArgs(input)), JSON.stringify(input)).toEqual({ ...input, program: "claude", options: { permissionMode } });
    }
  });

  const base = () => runtime({ sessions: { permissionMode: "acceptEdits" } }).launchArgs(full);
  const refused: Array<[string, () => string[]]> = [
    ["an extra flag", () => [...base(), "--dangerously-skip-permissions", "true"]],
    ["a lone extra flag", () => [...base(), "--dangerously-skip-permissions"]],
    ["two flags out of order", () => ["claude", "--model", "opus", "--name", full.name, ...base().slice(5)]],
    ["a flag given twice", () => { const argv = base(); argv.splice(5, 0, "--model", "opus"); return argv; }],
    ["a value that starts with -", () => base().map((arg, i, all) => (all[i - 1] === "--model" ? "-x" : arg))],
    ["no --name", () => base().filter((_, i, all) => all[i] !== "--name" && all[i - 1] !== "--name")],
    ["a missing value", () => base().slice(0, -1)],
    ["no program", () => []],
  ];
  it.each(refused)("refuses %s", (_name, argv) => {
    expect(runtime().parseLaunchArgs(argv())).toBeUndefined();
  });

  const confined = () => runtime().launchArgs({ ...full, confined: true });
  const without = (flag: string, count: number) => () => confined().toSpliced(confined().indexOf(flag), count);
  const valued = (flag: string, value: string) => () => confined().with(confined().indexOf(flag) + 1, value);
  const notConfined: Array<[string, () => string[]]> = [
    ["no --tools", without("--tools", 2)],
    ["no --setting-sources", without("--setting-sources", 2)],
    ["no --strict-mcp-config", without("--strict-mcp-config", 1)],
    ["--tools alone", () => runtime().launchArgs(full).toSpliced(3, 0, ...CONFINED.slice(0, 2))],
    ["--tools twice", () => confined().toSpliced(3, 0, ...CONFINED.slice(0, 2))],
    ["--setting-sources twice", () => confined().toSpliced(5, 0, ...CONFINED.slice(2, 4))],
    ["--strict-mcp-config twice", () => confined().toSpliced(7, 0, "--strict-mcp-config")],
    ["all three twice", () => confined().toSpliced(3, 0, ...CONFINED)],
    ["all three before the name", () => runtime().launchArgs(full).toSpliced(1, 0, ...CONFINED)],
    ["all three after the model", () => runtime().launchArgs(full).toSpliced(5, 0, ...CONFINED)],
    ["all three at the end", () => [...runtime().launchArgs(full), ...CONFINED]],
    ["the three in another order", () => runtime().launchArgs(full).toSpliced(3, 0, "--strict-mcp-config", ...CONFINED.slice(0, 4))],
    ["a tool added to the list", valued("--tools", "Bash,Read,Edit,Write,Grep,Glob,Skill,WebFetch")],
    ["a tool taken from the list", valued("--tools", "Bash,Read")],
    ["the default tools", valued("--tools", "default")],
    ["user as a source", valued("--setting-sources", "user")],
  ];
  it.each(notConfined)("refuses a confined command line with %s", (_name, argv) => {
    expect(runtime().parseLaunchArgs(confined())?.confined).toBe(true);
    expect(runtime().parseLaunchArgs(argv())).toBeUndefined();
  });

  it("keeps --append-system-prompt's value even when it starts with -", () => {
    expect(runtime().parseLaunchArgs(base())?.appendSystemPrompt).toBe("-- the owner's additions");
  });
});

describe("claude-code promptArgs and resumeArgs", () => {
  it("ends the options before the prompt, so a prompt that starts with - stays a prompt", () => {
    expect(runtime().promptArgs("--help me")).toEqual(["--", "--help me"]);
  });

  it("appends --resume and the conversation id, and nothing else", () => {
    for (const confined of [false, true]) {
      const argv = runtime().launchArgs({ ...full, confined });
      expect(argv.includes("--strict-mcp-config")).toBe(confined);
      expect(runtime().resumeArgs?.(argv, "1111")).toEqual([...argv, "--resume", "1111"]);
    }
  });
});

describe("claude-code ask", () => {
  let stateDir: string;
  beforeEach(async () => void (stateDir = await tempDir()));
  const claude = () => resolveRuntime(parseConfig({ sessions: { claude: "/opt/claude" } }), "claude-code", { stateDir });
  const input = { prompt: "-pick one", model: null, env: { PATH: "/bin" }, timeoutMs: 1234 };
  const FLAGS = ["-p", "--safe-mode", "--output-format", "json", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"];
  const usage = (inputTokens: unknown, cacheCreationInputTokens: number, cacheReadInputTokens: number, outputTokens: number) => ({ inputTokens, cacheCreationInputTokens, cacheReadInputTokens, outputTokens, costUSD: 0.1 });
  const done = { type: "result", subtype: "success", is_error: false, result: "PICK: a\n" };
  const models = { opus: usage(10, 5, 100, 7), haiku: usage(1, 2, 3, 4) };
  const SPENT = { newInput: 18, cachedInput: 103, output: 11 };
  /** The ask's answer when Claude prints `printed`: a text as it is, anything else as JSON. */
  const answer = (printed: unknown, result: Partial<RunResult> = {}) =>
    claude().ask(async () => ({ code: 0, stderr: "", stdout: typeof printed === "string" ? printed : JSON.stringify(printed), ...result }), input);

  it.each([[null, []], ["sonnet", ["--model", "sonnet"]]])("starts the exact argv with the prompt on standard input only (model %s)", async (model, flags) => {
    const seen: Array<{ program: string; args: readonly string[]; options: RunOptions | undefined }> = [];
    const result = await claude().ask(async (program, args, options) => {
      seen.push({ program, args, options });
      return { code: 0, stdout: JSON.stringify(done), stderr: "" };
    }, { ...input, model });
    expect(result).toEqual({ ok: true, reply: "PICK: a\n" });
    expect(seen).toEqual([{ program: "/opt/claude", args: [...FLAGS, ...flags], options: { cwd: expect.any(String), timeoutMs: 1234, env: { PATH: "/bin" }, input: "-pick one" } }]);
  });

  it("runs in an empty folder of its own, which only the owner can open and which is gone afterwards", async () => {
    let cwd = "";
    await claude().ask(async (_program, _args, options) => {
      cwd = options!.cwd!;
      expect(dirname(cwd)).toBe(join(await realpath(stateDir), "run"));
      expect(await readdir(cwd)).toEqual([]);
      expect((await stat(cwd)).mode & 0o777).toBe(0o700);
      return { code: 0, stdout: JSON.stringify(done), stderr: "" };
    }, input);
    expect(cwd).toMatch(/\/claude-ask-[^/]+$/);
    await expectOnlyEmptyRun(stateDir);
  });

  it("does not start Claude without that folder, and says why without an environment value", async () => {
    await writeFile(join(stateDir, "run"), "");
    const run = vi.fn<Runner>();
    const result = await claude().ask(run, { ...input, env: { KLYRO_STATE_DIR: stateDir } });
    expect(result).toEqual({ ok: false, error: "/opt/claude was not started: Klyro could not make a folder of its own in its state folder: [value of KLYRO_STATE_DIR]/run is not a folder" });
    expect(run).not.toHaveBeenCalled();
  });

  it("sums what the models used, from an object and from an array that ends in it", async () => {
    const printed = { ...done, modelUsage: models };
    expect(await answer(printed)).toEqual({ ok: true, reply: "PICK: a\n", spent: SPENT });
    expect(await answer([{ type: "system", subtype: "init" }, { ...done, result: "earlier" }, printed])).toEqual({ ok: true, reply: "PICK: a\n", spent: SPENT });
  });

  it.each([
    ["no modelUsage", undefined],
    ["no model in it", {}],
    ["a negative count", { ...models, haiku: usage(-1, 2, 3, 4) }],
    ["a count that is a text", { ...models, haiku: usage("1", 2, 3, 4) }],
    ["a count that is no whole number", { ...models, haiku: usage(1.5, 2, 3, 4) }],
  ])("gives the reply without what it spent for %s", async (_what, modelUsage) => {
    expect(await answer({ ...done, modelUsage })).toEqual({ ok: true, reply: "PICK: a\n" });
  });

  it("fails on a result that is an error, with what it spent and its own last line before stderr's", async () => {
    const failed = await answer({ ...done, is_error: true, result: "first\nnot signed in\n", modelUsage: models }, { stderr: "a warning\n" });
    expect(failed).toEqual({ ok: false, error: "/opt/claude exited 0: not signed in", spent: SPENT });
  });

  it.each<[string, unknown, Partial<RunResult>, string]>([
    ["another subtype", { type: "result", subtype: "error_max_turns", is_error: false }, {}, "exited 0: Claude printed no result"],
    ["another subtype and a warning", { type: "result", subtype: "error_max_turns" }, { stderr: "a warning\n" }, "exited 0: a warning"],
    ["a result that is no text", { ...done, result: 1 }, {}, "exited 0: Claude printed no result"],
    ["output that is no JSON", "PICK: a\n", {}, "exited 0: Claude printed no result"],
    ["an array without a result", [{ type: "system" }], {}, "exited 0: Claude printed no result"],
    ["exit code 1 and a blank stderr", { ...done, is_error: true, result: "first\nno credit\n" }, { code: 1, stderr: " \n" }, "exited 1: no credit"],
    ["exit code 1 and only the runner's text in stderr", { ...done, is_error: true, result: "first\nno credit\n" }, { code: 1, stderr: "Command failed: claude", silentFailure: true }, "exited 1: no credit"],
    ["exit code 1 and no output", "", { code: 1, stderr: "Command failed: claude", silentFailure: true }, "exited 1: Claude printed no result"],
    ["exit code 1 and a stderr", done, { code: 1, stderr: "first\nit broke\n" }, "exited 1: it broke"],
  ])("fails on %s", async (_what, printed, result, error) => {
    expect(await answer(printed, result)).toEqual({ ok: false, error: `/opt/claude ${error}` });
  });
});

describe("INHERITED_ENV_PREFIXES", () => {
  it("collects every runtime kind's prefixes", () => {
    expect(INHERITED_ENV_PREFIXES).toEqual(["CLAUDE", "CODEX_"]);
  });
});
