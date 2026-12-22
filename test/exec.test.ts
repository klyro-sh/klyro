import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { runProcess } from "../src/exec.js";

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
});
