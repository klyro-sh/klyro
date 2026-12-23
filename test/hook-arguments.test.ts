import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GUARD_HOOKS, HOOK_FAILED, HOOK_KINDS, hookCall, NO_HOOK_KIND, OTHER_HOOKS, rerunExit, TOOL_HOOKS } from "../src/plugin/hook-arguments.js";
import { buildProgram } from "../src/cli.js";
import { failsClosed, hookAdapter } from "../src/runtimes/hook-adapters.js";
import { RUNTIME_KINDS } from "../src/runtimes/types.js";
import { tempDir } from "./helpers.js";

/** What src/bin.ts decides from a hook command's arguments, before it loads any hook code (klyro-sh/klyro#628). */

/** Each list of extra arguments, the kind it names, and the tool hooks' exit code when they cannot answer. */
const ARGUMENTS: ReadonlyArray<readonly [readonly string[], string | undefined, 1 | 2]> = [
  [[], "claude-code", 1],
  [["--runtime", "claude-code"], "claude-code", 1],
  [["--runtime", "codex"], "codex", 2],
  [["--runtime", "local-pi"], undefined, 2],
  [["--runtime", "nope"], undefined, 2],
  [["--runtime", "constructor"], undefined, 2],
  [["--runtime", ""], undefined, 2],
  [["--runtime"], undefined, 2],
  [["--runtime=codex"], undefined, 2],
  [["extra"], undefined, 2],
  [["--runtime", "codex", "extra"], undefined, 2],
  [["--runtime", "claude-code", "extra"], undefined, 2],
];

describe("a hook command's arguments", () => {
  it.each(ARGUMENTS)("%j name the kind %s; the tool hooks then fail with %i", (args, kind, failure) => {
    for (const hook of TOOL_HOOKS) expect(hookCall(["hook", hook, ...args]), hook).toEqual({ hook, kind, failure });
    expect(hookCall(["hook", "guard-helper", ...args])).toEqual({ hook: "guard-helper", kind, failure: 2 });
    for (const hook of OTHER_HOOKS) expect(hookCall(["hook", hook, ...args]), hook).toEqual({ hook, kind, failure: 1 });
  });

  it("are no hook call for another command, an unknown hook or none", () => {
    for (const args of [[], ["hook"], ["hook", "nope"], ["hook", "--help"], ["doctor"], ["track", "guard-bash"]]) expect(hookCall(args), args.join(" ")).toBeUndefined();
  });

  it("turn any failure of a rerun into a refusal only where the hook must refuse", () => {
    for (const hook of TOOL_HOOKS) {
      const exits = (...args: string[]) => [0, 1, 2, 143].map((code) => rerunExit(hookCall(["hook", hook, ...args]), code));
      expect(exits("--runtime", "codex"), hook).toEqual([0, 2, 2, 2]);
      expect(exits(), hook).toEqual([0, 1, 2, 143]);
      expect(exits("--runtime", "claude-code"), hook).toEqual([0, 1, 2, 143]);
    }
    for (const hook of OTHER_HOOKS) expect(rerunExit(hookCall(["hook", hook, "--runtime", "codex"]), 143), hook).toBe(143);
    expect(rerunExit(undefined, 143)).toBe(143);
  });

  it("know the kinds that have an adapter, and only those", () => {
    expect(RUNTIME_KINDS.filter((kind) => hookAdapter(kind) !== undefined)).toEqual(HOOK_KINDS);
    expect(hookAdapter("nope")).toBeUndefined();
    expect(RUNTIME_KINDS.map((kind) => [kind, failsClosed(kind)])).toEqual([["claude-code", false], ["codex", true], ["local-pi", true]]);
  });

  it("know every command registered under `klyro hook`, so a new one cannot fail open unseen", () => {
    const registered = buildProgram().commands.find((command) => command.name() === "hook")?.commands.map((command) => command.name()) ?? [];
    expect([...TOOL_HOOKS, ...OTHER_HOOKS, "guard-helper"].sort()).toEqual(registered.sort());
    expect([...TOOL_HOOKS]).toEqual(["guard-bash", "guard-file", "ask"]);
    // A tool hook that needs no CLI is a guard; a guard is a tool hook or guard-helper.
    expect([...GUARD_HOOKS]).toEqual(["guard-bash", "guard-file", "guard-helper"]);
  });

  it("are read by a module that imports nothing", async () => {
    expect(await readFile(join(import.meta.dirname, "..", "src", "plugin", "hook-arguments.ts"), "utf8")).not.toMatch(/^import |import\(/m);
  });
});

/**
 * A real process on purpose: the exit code and stderr of a hook that fails
 * outside its own code are what refuse the call, and only src/bin.ts's top
 * level sets them. A fault there would let every call run with the unit tests green.
 */
describe("the hook process", () => {
  const ROOT = join(import.meta.dirname, "..");
  /** Runs `klyro hook …` from src/ with a stdin that cannot be read, so the hook fails before it can reply. */
  const run = async (...args: string[]) => {
    const dir = await tempDir();
    const stdin = openSync(join(dir, "write-only"), "w");
    try {
      const child = spawn(process.execPath, ["--import", join(ROOT, "test", "ts-loader.mjs"), join(ROOT, "src", "bin.ts"), "hook", ...args], {
        stdio: [stdin, "pipe", "pipe"],
        env: { PATH: process.env.PATH, HOME: dir, KLYRO_STATE_DIR: join(dir, "s"), KLYRO_CONFIG_DIR: join(dir, "c") },
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const code = await new Promise((done) => child.on("close", done));
      return { code, stdout, stderr };
    } finally {
      closeSync(stdin);
    }
  };

  it("refuses with a fixed line when it fails on Codex, and says no more about arguments it cannot read", async () => {
    const [failed, unknown, prompt] = await Promise.all([run("guard-bash", "--runtime", "codex"), run("guard-bash", "--runtime", "nope"), run("prompt", "--runtime")]);
    expect(failed).toEqual({ code: 2, stdout: "", stderr: `klyro: ${HOOK_FAILED}\n` });
    expect(unknown).toEqual({ code: 2, stdout: "", stderr: `klyro: ${NO_HOOK_KIND}\n` });
    expect(prompt).toEqual({ code: 1, stdout: "", stderr: `klyro: ${NO_HOOK_KIND}\n` });
  });
});
