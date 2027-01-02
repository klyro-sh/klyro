import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { casesNamed, ONE_SHOT_CASES, type RuntimeWorld, runtimeContract } from "./runtime-contract.js";
import { BUSY, DIALOG, EMPTY, PERMISSION, TYPED } from "./fixtures/opencode/screens-2.6.7.js";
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

/** `opencode` answers asks and runs read-only helpers, and no sessions; its screen reader is there for the sessions to come. Its ask is in test/opencode-runtime.test.ts, its helper in test/opencode-helper.test.ts. */
runtimeContract("opencode", () => {
  const config = parseConfig({ runtimes: { oc: MINIMAL_ENTRIES.opencode } });
  const marker = "klyromarker7f3a";
  const secrets = new FakeSecretStore();
  secrets.data.values.set("opencode-key", "synthetic");
  // At first nothing holds, so "ask isolation" sees `fail`; test/opencode-runtime.test.ts shows the real rule.
  let scene = { reply: "", holds: false, ripgrep: false };
  const runs: NonNullable<RuntimeWorld["sandboxedHelper"]>["runs"][number][] = [];
  return {
    runtime: resolveRuntime(config, "oc", {
      secrets,
      stateDir,
      openCode: {
        findProgram: async () => ({ file: "/opt/oc/opencode" }),
        refuseManaged: async () => undefined,
        sandboxHolds: async () => ({ ok: scene.holds, detail: `the scripted sandbox ${scene.holds ? "holds" : "does not hold"}` }),
        findRipgrep: async () => (scene.ripgrep ? { file: "/opt/rg", libraries: [] } : { reason: "no scripted rg" }),
        runOpenCode: async ({ command, read, prompt, signal, timeoutMs }) => {
          runs.push({ command, folder: read?.folder, prompt, signal, timeoutMs });
          return { ok: true, reply: scene.reply };
        },
      },
    }),
    id: "oc",
    promptOf: () => undefined,
    hooks: { samples: [], guardHooks: [], denied: () => undefined },
    screens: { typed: TYPED, empty: EMPTY, menu: { screen: PERMISSION, options: [] }, boxMenu: DIALOG, running: BUSY, hidden: null, trust: null },
    answer: () => output(""),
    helperAnswer: () => output("opencode v2.6.7\n"),
    sandboxedHelper: { set: (next) => void (scene = next), runs },
    probe: { ready: async () => output("opencode v2.6.7\n"), signedOut: null, garbage: { run: async () => output(marker, marker), marker } },
    security: { denies: () => false, sandbox: () => null },
  };
}, [...ONE_SHOT_CASES, ...casesNamed(["screen"])]);
