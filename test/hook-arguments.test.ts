import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EVERY_TOOL_HOOK, GUARD_HOOKS, HOOK_FAILED, HOOK_KINDS, hookCall, NO_HOOK_KIND, OTHER_HOOKS, refusedArguments, rerunExit, TOOL_HOOKS } from "../src/plugin/hook-arguments.js";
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
  [["--runtime", "opencode"], undefined, 2],
  [["--runtime", "nope"], undefined, 2],
  [["--runtime", "constructor"], undefined, 2],
  [["--runtime", ""], undefined, 2],
  [["--runtime"], undefined, 2],
  [["--runtime=codex"], undefined, 2],
  [["extra"], undefined, 2],
  [["--runtime", "codex", "extra"], undefined, 2],
  [["--runtime", "claude-code", "extra"], undefined, 2],
];

const PER_TOOL = [...TOOL_HOOKS].filter((hook) => hook !== EVERY_TOOL_HOOK);

describe("a hook command's arguments", () => {
  it.each(ARGUMENTS)("%j name the kind %s; the tool hooks then fail with %i", (args, kind, failure) => {
    for (const hook of PER_TOOL) expect(hookCall(["hook", hook, ...args]), hook).toEqual({ hook, kind, failure });
    // Claude Code has no such hook, so there it is a kind without hooks.
    expect(hookCall(["hook", EVERY_TOOL_HOOK, ...args])).toEqual({ hook: EVERY_TOOL_HOOK, kind: kind === "claude-code" ? undefined : kind, failure: 2 });
    expect(hookCall(["hook", "guard-helper", ...args])).toEqual({ hook: "guard-helper", kind, failure: 2 });
    for (const hook of OTHER_HOOKS) expect(hookCall(["hook", hook, ...args]), hook).toEqual({ hook, kind, failure: 1 });
  });

  it("are answered with one fixed line and the hook's failure code when they name no kind with hooks", () => {
    for (const [args, kind, failure] of ARGUMENTS) {
      expect(refusedArguments(hookCall(["hook", "guard-bash", ...args])), args.join(" ")).toEqual(kind === undefined ? { message: NO_HOOK_KIND, exitCode: failure } : undefined);
      expect(refusedArguments(hookCall(["hook", "prompt", ...args])), args.join(" ")).toEqual(kind === undefined ? { message: NO_HOOK_KIND, exitCode: 1 } : undefined);
    }
    for (const args of [[], ["--runtime", "claude-code"]]) expect(refusedArguments(hookCall(["hook", EVERY_TOOL_HOOK, ...args]))).toEqual({ message: NO_HOOK_KIND, exitCode: 2 });
    expect(refusedArguments(hookCall(["hook", EVERY_TOOL_HOOK, "--runtime", "codex"]))).toBeUndefined();
    expect(NO_HOOK_KIND).toMatch(/\S/);
    expect(refusedArguments(undefined)).toBeUndefined();
  });

  it("are no hook call for another command, an unknown hook or none", () => {
    for (const args of [[], ["hook"], ["hook", "nope"], ["hook", "--help"], ["doctor"], ["track", "guard-bash"]]) expect(hookCall(args), args.join(" ")).toBeUndefined();
  });

  it("turn any failure of a rerun into a refusal only where the hook must refuse", () => {
    expect([0, 1, 2, 143].map((code) => rerunExit(hookCall(["hook", EVERY_TOOL_HOOK, "--runtime", "codex"]), code))).toEqual([0, 2, 2, 2]);
    for (const hook of PER_TOOL) {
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
    expect(RUNTIME_KINDS.map((kind) => [kind, failsClosed(kind)])).toEqual([["claude-code", false], ["codex", true], ["local-pi", true], ["opencode", true]]);
  });

  it("know every command registered under `klyro hook`, so a new one cannot fail open unseen", () => {
    const registered = buildProgram().commands.find((command) => command.name() === "hook")?.commands.map((command) => command.name()) ?? [];
    expect([...TOOL_HOOKS, ...OTHER_HOOKS, "guard-helper"].sort()).toEqual(registered.sort());
    expect([...TOOL_HOOKS]).toEqual(["guard-bash", "guard-file", "guard-tool", "ask"]);
    // A tool hook that needs no CLI is a guard; a guard is a tool hook or guard-helper.
    expect([...GUARD_HOOKS]).toEqual(["guard-bash", "guard-file", "guard-tool", "guard-helper"]);
  });

  it("are refused by src/bin.ts before it runs a hook or loads commander, which would exit 1 and let the call run", async () => {
    const bin = await readFile(join(import.meta.dirname, "..", "src", "bin.ts"), "utf8");
    const main = bin.slice(bin.indexOf("\ntry {"));
    const steps = ["refusedArguments(call)", "if (refused !== undefined) {", "process.stderr.write(`klyro: ${refused.message}\\n`);", "process.exitCode = refused.exitCode;", "} else if (", "runHook(call.hook, call.kind)", 'import("./cli.js")'].map((step) => main.indexOf(step));
    expect(steps).not.toContain(-1);
    expect(steps).toEqual(steps.toSorted((a, b) => a - b));
  });

  it("are read by a module that imports nothing", async () => {
    expect(await readFile(join(import.meta.dirname, "..", "src", "plugin", "hook-arguments.ts"), "utf8")).not.toMatch(/^import |import\(/m);
  });
});

/**
 * A real process on purpose, for this one case: when a hook fails outside its
 * own code, only src/bin.ts's top level sets the exit code and stderr line
 * that refuse the call. A fault there would let every call run with the unit tests green.
 */
describe("the hook process", () => {
  it("refuses with a fixed line when the hook fails on Codex before it can reply", async () => {
    const root = join(import.meta.dirname, "..");
    const dir = await tempDir();
    // Standard input opened only for writing: reading it fails outside runGuardHook.
    const stdin = openSync(join(dir, "write-only"), "w");
    try {
      const child = spawn(process.execPath, ["--import", join(root, "test", "ts-loader.mjs"), join(root, "src", "bin.ts"), "hook", "guard-tool", "--runtime", "codex"], {
        stdio: [stdin, "pipe", "pipe"],
        env: { PATH: process.env.PATH, HOME: dir, KLYRO_STATE_DIR: join(dir, "s"), KLYRO_CONFIG_DIR: join(dir, "c") },
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const code = await new Promise((done) => child.on("close", done));
      expect({ code, stdout, stderr }).toEqual({ code: 2, stdout: "", stderr: `klyro: ${HOOK_FAILED}\n` });
    } finally {
      closeSync(stdin);
    }
  });
});
