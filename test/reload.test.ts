import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { importOrRerun, isMissingModule, RELOADED_ENV, SWAP_POLL_MS, SWAP_WAIT_MS, type ReloadDeps } from "../src/reload.js";
import { PREVIOUS_DIR } from "../src/update.js";

function missing(): Error {
  return Object.assign(new Error("Cannot find package 'zod' imported from dist/sessions/activity.js"), { code: "ERR_MODULE_NOT_FOUND" });
}

function fakeDeps(options: { env?: NodeJS.ProcessEnv; swapsFor?: number; exitCode?: number } = {}) {
  let polls = 0;
  const slept: number[] = [];
  const reruns: NodeJS.ProcessEnv[] = [];
  const deps: ReloadDeps = {
    env: options.env ?? { PATH: "/bin" },
    swapping: async () => polls++ < (options.swapsFor ?? 0),
    sleep: async (ms) => {
      slept.push(ms);
    },
    rerun: async (env) => {
      reruns.push(env);
      return options.exitCode ?? 0;
    },
  };
  return { deps, slept, reruns };
}

describe("importOrRerun", () => {
  it("returns the module when it loads, and never reruns", async () => {
    const { deps, reruns } = fakeDeps();
    expect(await importOrRerun(async () => ({ ok: 1 }), deps)).toEqual({ module: { ok: 1 } });
    expect(reruns).toEqual([]);
  });

  it("waits while an update swaps the build in, then reruns the command once with the marker set", async () => {
    const { deps, slept, reruns } = fakeDeps({ swapsFor: 3, exitCode: 7 });
    const loaded = await importOrRerun(() => Promise.reject(missing()), deps);
    expect(loaded).toEqual({ exitCode: 7 });
    expect(slept).toEqual([SWAP_POLL_MS, SWAP_POLL_MS, SWAP_POLL_MS]);
    expect(reruns).toEqual([{ PATH: "/bin", [RELOADED_ENV]: "1" }]);
  });

  it("reruns at once when no swap is in progress (it ended between the failure and the check)", async () => {
    const { deps, slept, reruns } = fakeDeps();
    expect(await importOrRerun(() => Promise.reject(missing()), deps)).toEqual({ exitCode: 0 });
    expect(slept).toEqual([]);
    expect(reruns).toHaveLength(1);
  });

  it("stops waiting on a swap that never ends (an interrupted update) and reruns anyway", async () => {
    const { deps, slept, reruns } = fakeDeps({ swapsFor: Number.POSITIVE_INFINITY });
    await importOrRerun(() => Promise.reject(missing()), deps);
    expect(slept.reduce((a, b) => a + b, 0)).toBe(SWAP_WAIT_MS);
    expect(reruns).toHaveLength(1);
  });

  it("refuses to rerun a second time: a rerun that still misses a module fails as before", async () => {
    const { deps, reruns } = fakeDeps({ env: { [RELOADED_ENV]: "1" } });
    await expect(importOrRerun(() => Promise.reject(missing()), deps)).rejects.toThrow("Cannot find package 'zod'");
    expect(reruns).toEqual([]);
  });

  it("refuses to rerun on any other error, which may come from code that already ran", async () => {
    const { deps, reruns } = fakeDeps();
    await expect(importOrRerun(() => Promise.reject(new Error("boom")), deps)).rejects.toThrow("boom");
    await expect(importOrRerun(() => Promise.reject(Object.assign(new Error("x"), { code: "ENOENT" })), deps)).rejects.toThrow("x");
    expect(reruns).toEqual([]);
  });
});

describe("isMissingModule", () => {
  it("matches what node throws for a module and for a package an import cannot find", async () => {
    const dir = mkdtempSync(join(tmpdir(), "klyro-reload-"));
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "a.mjs"), 'import "./gone.mjs";\n');
    writeFileSync(join(dir, "sub", "b.mjs"), 'import "klyro-no-such-package";\n');
    for (const file of ["a.mjs", "b.mjs"]) {
      const error = await import(/* @vite-ignore */ pathToFileURL(join(dir, "sub", file)).href).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(isMissingModule(error)).toBe(true);
    }
    expect(isMissingModule(new Error("other"))).toBe(false);
    expect(isMissingModule(undefined)).toBe(false);
  });

  it("watches the folder klyro update swaps through", () => {
    expect(PREVIOUS_DIR).toBe(".klyro-previous");
  });
});
