import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Runner, RunResult } from "../src/exec.js";
import { exitError } from "../src/runtimes/ask-error.js";
import { claudeCodeRuntime } from "../src/runtimes/claude-code/index.js";
import { HELPER_ISOLATED } from "../src/runtimes/codex/sandbox.js";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { runOnLocalModel } from "../src/runtimes/codex/local-model.js";
import { tempDir } from "./helpers.js";

// A worker's sandbox refuses /tmp, so a helper's check uses another temp folder here.
vi.mock("../src/runtimes/codex/temp-root.js", () => ({ get HELPER_TEMP_ROOT() { return tmpdir(); } }));

const VALUE = "klyro-fixture-value";

describe("exitError", () => {
  const error = (text: string, env: Record<string, string>) => exitError("cli", 2, text, env);

  it("names the command, the exit code and the last line", () => {
    expect(error("first\nlast\n", {})).toBe("cli exited 2: last");
    expect(error("", {})).toBe("cli exited 2: ");
  });

  it("replaces an environment value and escapes a control character", () => {
    expect(error(`first\nbad key ${VALUE}\u001b[31m!\n`, { API_KEY: VALUE })).toBe("cli exited 2: bad key [value of API_KEY]\\u001b[31m!");
  });

  it("replaces a value that stands across the cut, and cuts the whole error to 500 characters", () => {
    const cutInside = error(`${"x".repeat(470)}${VALUE}${"y".repeat(600)}`, { K: VALUE });
    expect(cutInside).toHaveLength(500);
    expect(cutInside).toContain("[value of K]");
    expect(cutInside).not.toContain("klyro");
  });

  it("replaces a value with two lines, whole or when only its second line is there", () => {
    const env = { KEY: `begin-fixture\nsecond-fixture` };
    expect(error("bad key begin-fixture\nsecond-fixture\n", env)).toBe("cli exited 2: bad key [value of KEY]");
    expect(error("bad key:\nsecond-fixture\n", env)).toBe("cli exited 2: [value of KEY]");
  });

  it("leaves nothing of values that hold or overlap each other", () => {
    expect(error("a fixture-long-one b", { SHORT: "fixture-", LONG: "fixture-long-one" })).toBe("cli exited 2: a [value of LONG] b");
    expect(error("a 12345678abcdefgh b", { SHORT: "12345678", LONG: "5678abcdefgh" })).toBe("cli exited 2: a [value of LONG] b");
  });

  it("does not look for a value in the text it put in", () => {
    expect(error(VALUE, { API_KEY: VALUE, OTHER: "value of" })).toBe("cli exited 2: [value of API_KEY]");
  });

  it("keeps a value of fewer than 8 characters", () => {
    expect(error("a session failed", { WORD: "session" })).toBe("cli exited 2: a session failed");
  });
});

describe("no environment value in the error of", () => {
  const env = { PATH: "/bin", HOME: "/klyro-test/home", API_KEY: VALUE };
  const SAID = `first\nbad key ${VALUE}\u0007\n`;
  const EXPECTED = "exited 1: bad key [value of API_KEY]\\u0007";
  /** A CLI that passes the helper's isolation check and then gives `result`. */
  const cli = (result: Partial<RunResult>): Runner => async (_program, args) =>
    args[0] === "sandbox" ? { code: 0, stdout: HELPER_ISOLATED, stderr: "" } : { code: 1, stdout: "", stderr: "", ...result };
  const claude = async () => claudeCodeRuntime("c", { command: "claude", permissionMode: null, plugin: true }, { stateDir: await tempDir() });
  const codex = async () => codexRuntime("cx", { command: "codex" }, { stateDir: await tempDir() });
  const input = { prompt: "p", model: null, env, timeoutMs: 5 };
  const helperInput = async (command: string) => ({
    ...input, env: { ...env, HOME: await tempDir() }, command, system: "s", tools: [], settingsFile: "/s", pluginDir: "/p", cwd: "/w", signal: new AbortController().signal,
  });

  it("a Claude ask, from stderr", async () => {
    expect(await (await claude()).ask(cli({ stderr: SAID }), input)).toEqual({ ok: false, error: `claude ${EXPECTED}` });
  });

  it("a Claude ask, from the result", async () => {
    const stdout = JSON.stringify({ type: "result", subtype: "success", is_error: true, result: SAID });
    expect(await (await claude()).ask(cli({ stdout }), input)).toEqual({ ok: false, error: `claude ${EXPECTED}` });
  });

  it("a Claude helper run", async () => {
    expect(await (await claude()).runHelper!(cli({ stderr: SAID }), await helperInput("claude"))).toEqual({ ok: false, error: `claude ${EXPECTED}` });
  });

  it("a Codex ask", async () => {
    expect(await (await codex()).ask(cli({ stderr: SAID }), input)).toEqual({ ok: false, error: `codex ${EXPECTED}` });
  });

  it("a Codex ask, or a run on a local model, that cannot make its folder", async () => {
    const stateDir = await tempDir();
    await writeFile(join(stateDir, "run"), "");
    const own = { ...env, KLYRO_STATE_DIR: stateDir };
    const never: Runner = async () => expect.fail("Codex must not start");
    const error = "codex was not started: Klyro could not make a folder of its own in its state folder: [value of KLYRO_STATE_DIR]/run is not a folder";
    expect(await codexRuntime("cx", { command: "codex" }, { stateDir }).ask(never, { ...input, env: own })).toEqual({ ok: false, error });

    const request = (async () => Response.json({ data: [{ id: "m" }] })) as typeof fetch;
    const local = { baseUrl: "http://127.0.0.1:11434/v1", model: "m", contextTokens: 65_536 };
    expect(await runOnLocalModel(local, { request, stateDir }, { command: "codex", model: null, env: own, timeoutMs: 2000 }, () => never("codex", []))).toEqual({ error });
  });

  it("a Codex helper run", async () => {
    expect(await (await codex()).runHelper!(cli({ stderr: SAID }), await helperInput("codex"))).toEqual({ ok: false, error: `codex ${EXPECTED}` });
  });
});
