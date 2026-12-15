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
    expect(compileStepsInOrder(source)).toBe(true);
  });

  it("finds a markExecutable call that is commented out, missing or after the stamp", async () => {
    const source = await readFile(new URL("../build.ts", import.meta.url), "utf8");
    const call = 'await markExecutable("dist/bin.js");';
    expect(source).toContain(call);
    expect(compileStepsInOrder(source.replace(call, `// ${call}`))).toBe(false);
    expect(compileStepsInOrder(source.replace(call, `/* ${call} */`))).toBe(false);
    expect(compileStepsInOrder(source.replace(call, ""))).toBe(false);
    const stamp = source.indexOf("await FileTasks.writeText(\"dist/build.json\"");
    expect(stamp).toBeGreaterThan(-1);
    const moved = source.replace(call, "");
    const at = moved.indexOf("\n", moved.indexOf("await FileTasks.writeText(\"dist/build.json\""));
    expect(compileStepsInOrder(`${moved.slice(0, at)}\n${call}${moved.slice(at)}`)).toBe(false);
  });

  it("does not depend on how the compile target is formatted", async () => {
    const source = await readFile(new URL("../build.ts", import.meta.url), "utf8");
    expect(compileStepsInOrder(source.replaceAll("\n      ", "\n\t\t").replaceAll("(s) => s.project", "(s)=>s.project"))).toBe(true);
  });
});

/**
 * Whether the compile target in build.ts's text runs tsc, then
 * markExecutable("dist/bin.js"), then writes dist/build.json. Comments are left
 * out and whitespace is ignored, so a commented-out call does not count and a
 * reformat does not matter.
 */
function compileStepsInOrder(source: string): boolean {
  const start = source.indexOf("compile = target()");
  if (start === -1) return false;
  const next = source.indexOf("= target()", start + "compile = target()".length);
  const body = source
    .slice(start, next === -1 ? undefined : next)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .replace(/\s+/g, "");
  const at = (text: string) => body.indexOf(text.replace(/\s+/g, ""));
  const tsc = at('TscTasks.tsc((s) => s.project("tsconfig.build.json"))');
  const mark = at('await markExecutable("dist/bin.js")');
  const stamp = at('FileTasks.writeText("dist/build.json"');
  return tsc !== -1 && mark > tsc && stamp > mark;
}
