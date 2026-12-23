import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { HELPER_ISOLATED } from "../src/runtimes/codex/sandbox.js";
import type { ProbeRun } from "../src/runtimes/types.js";
import { isolateEach, ONE_SHOT_CASES, RUNTIME_CASES, runtimeContract, type RuntimeWorld } from "./runtime-contract.js";

// The helper check's temp folder is the one each case watches: a worker's sandbox refuses /tmp.
vi.mock("../src/runtimes/codex/temp-root.js", () => ({ get HELPER_TEMP_ROOT() { return tmpdir(); } }));

// The contract watches these functions and refuses to run without them (`isolate`).
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const refuse = (name: string) =>
    vi.fn(() => {
      throw new Error(`a runtime contract case called ${name}`);
    });
  const mocked = Object.fromEntries(Object.entries(real).map(([name, value]) => [name, typeof value === "function" ? refuse(name) : value]));
  return { ...mocked, default: mocked };
});

const codexCli =
  (login: string): ProbeRun =>
  async (_program, args) => (args[0] === "--version" ? { code: 0, stdout: "codex-cli 0.177.4\n", stderr: "" } : { code: 0, stdout: "", stderr: `${login}\n` });

const MARKER = "codexgarbagemarker";

/** `codex` runs no sessions, so its world has no hooks, screens or settings to read back. */
function world(): RuntimeWorld {
  const answer = (reply: string) => ({
    code: 0,
    stdout: [{ type: "thread.started" }, { type: "turn.started" }, { type: "item.completed", item: { type: "agent_message", text: reply } }, { type: "turn.completed" }]
      .map((event) => `${JSON.stringify(event)}\n`)
      .join(""),
    stderr: "",
  });
  return {
    runtime: codexRuntime("cx", { command: "codex" }),
    id: "cx",
    promptOf: () => undefined,
    hooks: { samples: [], guardHooks: [], denied: () => undefined },
    screens: { typed: "", empty: "", menu: { screen: "", options: [] }, boxMenu: "", running: "", hidden: null, trust: null },
    answer,
    helperAnswer: (args, reply) => (args[0] === "sandbox" ? { code: 0, stdout: HELPER_ISOLATED, stderr: "" } : answer(reply)),
    probe: {
      ready: codexCli("Logged in using ChatGPT"),
      signedOut: codexCli("Not logged in"),
      garbage: { run: async () => ({ code: 0, stdout: `${MARKER} out`, stderr: `${MARKER} err` }), marker: MARKER },
    },
    security: { denies: () => false, sandbox: () => null },
  };
}

runtimeContract("the codex runtime", world, [...ONE_SHOT_CASES, ...RUNTIME_CASES.filter((c) => c.name === "ask")]);

describe("a runtime that declares helper-confinement", () => {
  isolateEach();
  it.each(["runHelper", "helperIsolation"] as const)("fails the contract without %s", async (member) => {
    const made = world();
    const { [member]: _left, ...runtime } = made.runtime;
    for (const name of ["capabilities match members", "confined helper"]) {
      const found = RUNTIME_CASES.find((c) => c.name === name) ?? expect.fail(name);
      await expect(found.run({ ...made, runtime }), name).rejects.toThrow(member);
    }
  });
});
