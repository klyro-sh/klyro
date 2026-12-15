import { mkdtemp, readFile, rm, stat, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// build.ts runs the build when imported (`await run(KlyroBuild)`); the mock makes run do nothing.
vi.mock("@zuke/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/core")>()),
  run: async () => {},
}));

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
    const source = await readFile(new URL("../build.ts", import.meta.url), "utf8");
    // The compile target's text runs from its own `target()` to the next target's.
    const start = source.indexOf("compile = target()");
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("= target()", start + "compile = target()".length);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);
    const tsc = body.indexOf('TscTasks.tsc((s) => s.project("tsconfig.build.json"))');
    const mark = body.indexOf('await markExecutable("dist/bin.js")');
    const stamp = body.indexOf('"dist/build.json"');
    expect(tsc).toBeGreaterThan(-1);
    expect(mark).toBeGreaterThan(tsc);
    expect(stamp).toBeGreaterThan(mark);
  });
});
