import type * as fsp from "node:fs/promises";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

/** What the compile target did, in order, with tsc, the stamp and chmod recorded instead of run. */
const record = vi.hoisted(() => ({ steps: [] as string[], fake: false, build: undefined as unknown }));

// build.ts runs the build when imported (`await run(KlyroBuild)`); the mock makes run do nothing but keep the class.
vi.mock("@zuke/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@zuke/core")>();
  const FileTasks = Object.assign(Object.create(Object.getPrototypeOf(real.FileTasks) as object) as typeof real.FileTasks, real.FileTasks, {
    writeText: async (path: string) => {
      record.steps.push(`writeText ${path}`);
    },
  });
  return {
    ...real,
    FileTasks,
    run: async (build: unknown) => {
      record.build = build;
    },
  };
});

vi.mock("@zuke/tsc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@zuke/tsc")>();
  // A settings stand-in that notes each call, so the test sees which project tsc compiled.
  const settings = (calls: string[]): unknown =>
    new Proxy({}, { get: (_, key) => (...args: unknown[]) => (calls.push(`${String(key)}(${args.map((a) => JSON.stringify(a)).join(",")})`), settings(calls)) });
  return {
    ...real,
    TscTasks: {
      ...real.TscTasks,
      tsc: async (configure?: (s: never) => unknown) => {
        const calls: string[] = [];
        configure?.(settings(calls) as never);
        record.steps.push(`tsc ${calls.join(".")}`);
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  };
});

vi.mock("@zuke/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/git")>()),
  gitInfo: async () => ({ commit: "a".repeat(40), dirty: false }),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsp>();
  const recorded = (async (...args: Parameters<typeof real.chmod>) => {
    if (record.fake) {
      record.steps.push(`chmod ${String(args[0])} ${(args[1] as number).toString(8)}`);
      return;
    }
    return real.chmod(...args);
  }) as typeof real.chmod;
  return { ...real, default: { ...real, chmod: recorded }, chmod: recorded };
});

const { markExecutable } = await import("../build.js");

describe("compile", () => {
  it("markExecutable gives tsc's 0644 entry the mode 0755", async () => {
    const dir = await mkdtemp(join(tmpdir(), "klyro-compile-"));
    try {
      const file = join(dir, "bin.js");
      await writeFile(file, "");
      await chmod(file, 0o644);
      await markExecutable(file);
      expect((await stat(file)).mode & 0o777).toBe(0o755);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("marks dist/bin.js executable after tsc and before it stamps dist/build.json", async () => {
    // Runs the compile target's own body, with tsc, the stamp and chmod recorded instead of run.
    const Build = record.build as new () => { compile: { fn_?: (ctx: never) => Promise<void> | void } };
    const body = new Build().compile.fn_;
    expect(body).toBeDefined();
    record.steps = [];
    record.fake = true;
    try {
      await body?.({} as never);
    } finally {
      record.fake = false;
    }
    expect(record.steps).toEqual(['tsc project("tsconfig.build.json")', "chmod dist/bin.js 755", "writeText dist/build.json"]);
  });
});
