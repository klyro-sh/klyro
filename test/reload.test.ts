import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { exitOf, importOrRerun, isMissingModule, RELOADED_ENV, SWAP_POLL_MS, SWAP_WAIT_MS, type ReloadDeps } from "../src/reload.js";
import { tempDir } from "./helpers.js";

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

describe("exitOf", () => {
  function fakeChild() {
    const killed: unknown[] = [];
    const child = Object.assign(new EventEmitter(), { kill: (signal?: NodeJS.Signals | number) => killed.push(signal) > 0 });
    return { child, killed };
  }

  it("passes a stop signal sent to this process on to the rerun, and stops listening once it ends", async () => {
    const { child, killed } = fakeChild();
    const self = new EventEmitter();
    const exit = exitOf(child, self);
    self.emit("SIGTERM", "SIGTERM");
    self.emit("SIGHUP", "SIGHUP");
    // Ctrl-C reaches the rerun from the terminal itself: this process only waits for it.
    expect(self.listenerCount("SIGINT")).toBe(1);
    self.emit("SIGINT", "SIGINT");
    expect(killed).toEqual(["SIGTERM", "SIGHUP"]);
    child.emit("exit", null, "SIGTERM");
    expect(await exit).toBe(143);
    expect(self.eventNames()).toEqual([]);
  });

  it("gives the rerun's exit code, and 1 when it cannot start", async () => {
    const ended = fakeChild();
    const exit = exitOf(ended.child, new EventEmitter());
    ended.child.emit("exit", 7, null);
    expect(await exit).toBe(7);
    const broken = fakeChild();
    const failed = exitOf(broken.child, new EventEmitter());
    broken.child.emit("error", new Error("spawn"));
    expect(await failed).toBe(1);
  });
});

describe("isMissingModule", () => {
  it("matches what node throws for a module and for a package an import cannot find", async () => {
    const dir = await tempDir();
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
});
