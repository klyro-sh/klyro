import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// build.ts runs the build when imported (`await run(KlyroBuild)`); the mock makes run do nothing.
vi.mock("@zuke/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/core")>()),
  run: async () => {},
}));

const { markExecutable } = await import("../build.js");

const buildSource = () => readFile(new URL("../build.ts", import.meta.url), "utf8");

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
    expect(compileStepsInOrder(await buildSource())).toBe(true);
  });

  it("finds a markExecutable call that is commented out, missing or after the stamp", async () => {
    const source = await buildSource();
    const call = 'await markExecutable("dist/bin.js");';
    expect(source).toContain(call);
    expect(compileStepsInOrder(source.replace(call, `// ${call}`))).toBe(false);
    expect(compileStepsInOrder(source.replace(call, `/* ${call} */`))).toBe(false);
    expect(compileStepsInOrder(source.replace(call, ""))).toBe(false);
    const moved = source.replace(call, "");
    const at = moved.indexOf("\n", moved.indexOf('FileTasks.writeText("dist/build.json"'));
    expect(at).toBeGreaterThan(-1);
    expect(compileStepsInOrder(`${moved.slice(0, at)}\n${call}${moved.slice(at)}`)).toBe(false);
  });

  it("does not depend on formatting, quote style, the callback's name or a // inside a string", async () => {
    const source = await buildSource();
    const restyled = source
      .replace('await markExecutable("dist/bin.js");', "const url = \"https://example.com/a//b\";\n\t\tawait markExecutable( 'dist/bin.js' ) ;")
      .replace('TscTasks.tsc((s) => s.project("tsconfig.build.json"))', "TscTasks.tsc( (settings) =>\n settings.project('tsconfig.build.json') )");
    expect(restyled).not.toBe(source);
    expect(compileStepsInOrder(restyled)).toBe(true);
  });
});

/**
 * TypeScript text with comments and whitespace dropped and every '…' string
 * written as "…", so only code is compared. Strings and template literals are
 * copied as they are, so a // inside one is not taken for a comment.
 */
function code(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== c) j += source[j] === "\\" ? 2 : 1;
      const text = source.slice(i + 1, j);
      out += c === "`" ? `\`${text}\`` : `"${text}"`;
      i = j + 1;
    } else {
      if (!/\s/.test(c)) out += c;
      i += 1;
    }
  }
  return out;
}

/** Whether build.ts's compile target runs tsc on tsconfig.build.json, then markExecutable("dist/bin.js"), then writes dist/build.json. */
function compileStepsInOrder(source: string): boolean {
  const text = code(source);
  const start = text.indexOf("compile=target()");
  if (start === -1) return false;
  const next = text.indexOf("=target()", start + "compile=target()".length);
  const body = text.slice(start, next === -1 ? undefined : next);
  const tsc = body.indexOf("TscTasks.tsc(");
  const project = tsc === -1 ? -1 : body.indexOf('.project("tsconfig.build.json")', tsc);
  const mark = body.indexOf('awaitmarkExecutable("dist/bin.js")');
  const stamp = body.indexOf('FileTasks.writeText("dist/build.json"');
  return tsc !== -1 && project > tsc && mark > project && stamp > mark;
}
