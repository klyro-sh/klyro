import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { runProcess, tooMuchOutput } from "../src/exec.js";

const children: ChildProcess[] = [];

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const execFile = (...args: Parameters<typeof real.execFile>) => {
    const child = real.execFile(...args);
    children.push(child);
    return child;
  };
  return { ...real, execFile };
});

describe("runProcess", () => {
  it("gives its own text, marked as such, for a program that fails and prints nothing", async () => {
    const silent = await runProcess("sh", ["-c", "exit 3"]);
    expect(silent).toEqual({ code: 3, stdout: "", stderr: expect.stringMatching(/./), silentFailure: true });
    expect(await runProcess("sh", ["-c", "echo no >&2; exit 3"])).toEqual({ code: 3, stdout: "", stderr: "no\n" });
    // A signal is no answer of the program.
    expect(await runProcess("sh", ["-c", "kill -9 $$"])).not.toHaveProperty("silentFailure");
  });

  it("kills the program when its signal aborts, with code 1 and not the timeout's 124", async () => {
    const stop = new AbortController();
    const run = runProcess("sleep", ["30"], { signal: stop.signal });
    const child = children.at(-1);
    if (child === undefined) throw new Error("no child was started");
    const exited = new Promise((done) => child.on("exit", (code, signal) => done({ code, signal })));
    stop.abort();
    const result = await run;
    expect(result.code).toBe(1);
    expect(result.stderr).not.toBe("");
    expect(await exited).toEqual({ code: null, signal: "SIGTERM" });
  });

  it("gives the program's own exit code when it exits without reading its input", async () => {
    // More than a pipe holds, so the write fails once the program is gone.
    expect(await runProcess("sh", ["-c", "echo no >&2; exit 3"], { input: "x".repeat(4 * 1024 * 1024) })).toEqual({ code: 3, stdout: "", stderr: "no\n" });
  });

  it("caps a program's output at 16 MB, and at maxOutputBytes when given", async () => {
    const size = 17 * 1024 * 1024;
    const print = ["-e", `process.stderr.write("own words"); process.stdout.write("x".repeat(${size}))`];
    const capped = await runProcess(process.execPath, print);
    expect([capped.code, capped.stderr]).toEqual([1, `${process.execPath}: printed more than 16 MB`]);
    const whole = await runProcess(process.execPath, print, { maxOutputBytes: 32 * 1024 * 1024 });
    expect([whole.code, whole.stdout.length, whole.stderr]).toEqual([0, size, "own words"]);
  });

  it("stops a program that prints without end at its cap", async () => {
    const result = await runProcess("yes", [], { maxOutputBytes: 1024 * 1024 });
    expect([result.code, result.stderr]).toEqual([1, "yes: printed more than 1 MB"]);
    expect(result.stderr).toBe(tooMuchOutput("yes", 1024 * 1024));
    expect(children.at(-1)?.killed).toBe(true);
  });
});
