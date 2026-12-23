import { vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import type { ProbeRun } from "../src/runtimes/types.js";
import { ONE_SHOT_CASES, RUNTIME_CASES, runtimeContract } from "./runtime-contract.js";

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

/** `codex` answers one-shot asks only, so its world has no hooks, screens or settings to read back. */
runtimeContract(
  "the codex runtime",
  () => ({
    runtime: resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx"),
    id: "cx",
    promptOf: () => undefined,
    hooks: { samples: [], guardHooks: [], denied: () => undefined },
    screens: { typed: "", empty: "", menu: { screen: "", options: [] }, boxMenu: "", running: "", hidden: null, trust: null },
    answer: (reply) => ({
      code: 0,
      stdout: [{ type: "thread.started" }, { type: "turn.started" }, { type: "item.completed", item: { type: "agent_message", text: reply } }, { type: "turn.completed" }]
        .map((event) => `${JSON.stringify(event)}\n`)
        .join(""),
      stderr: "",
    }),
    probe: {
      ready: codexCli("Logged in using ChatGPT"),
      signedOut: codexCli("Not logged in"),
      garbage: { run: async () => ({ code: 0, stdout: `${MARKER} out`, stderr: `${MARKER} err` }), marker: MARKER },
    },
    security: { denies: () => false, sandbox: () => null },
  }),
  [...ONE_SHOT_CASES, ...RUNTIME_CASES.filter((c) => c.name === "ask")],
);
