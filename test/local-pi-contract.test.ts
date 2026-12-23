import { vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { ONE_SHOT_CASES, runtimeContract } from "./runtime-contract.js";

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

const output = (stdout: string, stderr = "") => ({ code: 0, stdout, stderr });

/** `local-pi` answers one-shot asks only, so its world has no hooks, screens or settings to read back. Its ask is in test/local-pi.test.ts. */
runtimeContract("local-pi", () => {
  const config = parseConfig({ runtimes: { flint: { kind: "local-pi", local: { server: "rec", model: "flint" } } } });
  const marker = "klyromarker7f3a";
  return {
    runtime: resolveRuntime(config, "flint"),
    id: "flint",
    promptOf: () => undefined,
    hooks: { samples: [], guardHooks: [], denied: () => undefined },
    screens: { typed: "", empty: "", menu: { screen: "", options: [] }, boxMenu: "", running: "", hidden: null, trust: null },
    answer: () => output(""),
    probe: {
      ready: async () => output(JSON.stringify({ ready: true, model: "flint", endpoint: "http://127.0.0.1:11500/v1", context: 4096 })),
      signedOut: null,
      garbage: { run: async () => output(marker, marker), marker },
    },
    security: { denies: () => false, sandbox: () => null },
  };
}, ONE_SHOT_CASES);
