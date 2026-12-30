import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { ONE_SHOT_CASES, runtimeContract } from "./runtime-contract.js";
import { MINIMAL_ENTRIES } from "./runtime-names.js";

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

// Made before the contract isolates a case, which fails on anything a case leaves in its own temp folder.
const stateDir = mkdtempSync(join(tmpdir(), "klyro-test-"));
afterAll(() => rmSync(stateDir, { recursive: true, force: true }));

const output = (stdout: string, stderr = "") => ({ code: 0, stdout, stderr });

/** `opencode` answers one-shot asks only, as `local-pi` does. Its ask is in test/opencode-runtime.test.ts. */
runtimeContract("opencode", () => {
  const config = parseConfig({ runtimes: { oc: MINIMAL_ENTRIES.opencode } });
  const marker = "klyromarker7f3a";
  const secrets = new FakeSecretStore();
  secrets.data.values.set("opencode-key", "synthetic");
  return {
    runtime: resolveRuntime(config, "oc", {
      secrets,
      stateDir,
      openCode: {
        findProgram: async () => ({ file: "/opt/oc/opencode" }),
        refuseManaged: async () => undefined,
        // So "ask isolation" sees `fail`; test/opencode-runtime.test.ts shows the real rule.
        sandboxHolds: async () => ({ ok: false, detail: "the scripted sandbox does not hold" }),
        runOpenCode: async () => ({ ok: false, error: "scripted" }),
      },
    }),
    id: "oc",
    promptOf: () => undefined,
    hooks: { samples: [], guardHooks: [], denied: () => undefined },
    screens: { typed: "", empty: "", menu: { screen: "", options: [] }, boxMenu: "", running: "", hidden: null, trust: null },
    answer: () => output(""),
    probe: { ready: async () => output("opencode v2.6.7\n"), signedOut: null, garbage: { run: async () => output(marker, marker), marker } },
    security: { denies: () => false, sandbox: () => null },
  };
}, ONE_SHOT_CASES);
