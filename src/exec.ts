import { execFile } from "node:child_process";

export interface RunResult {
  /** Exit code; 127 when the program was not found, 124 when it timed out. */
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Written to the program's standard input, which is then closed; without it stdin stays open. */
  readonly input?: string;
  /** Working directory; the caller's when omitted. */
  readonly cwd?: string;
  /** Kills the program when it aborts; the run then resolves with code 1, never the timeout's 124. */
  readonly signal?: AbortSignal;
}

/** Runs a program without a shell. Never throws for a non-zero exit. */
export type Runner = (program: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>;

export const runProcess: Runner = (program, args, options = {}) =>
  new Promise((resolve) => {
    const child = execFile(
      program,
      [...args],
      { timeout: options.timeoutMs ?? 30_000, env: options.env ?? process.env, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}), ...(options.signal !== undefined ? { signal: options.signal } : {}), maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        // Checked first: Node may also mark an aborted child as killed, which means a timeout below.
        if (options.signal?.aborted === true) {
          resolve({ code: 1, stdout, stderr: stderr || error.message });
          return;
        }
        const errno = (error as NodeJS.ErrnoException).code;
        if (errno === "ENOENT") {
          resolve({ code: 127, stdout: "", stderr: `${program}: not found` });
          return;
        }
        if (error.killed) {
          resolve({ code: 124, stdout, stderr: `${program}: timed out after ${options.timeoutMs ?? 30_000} ms` });
          return;
        }
        const code = typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr: stderr || error.message });
      },
    );
    if (options.input !== undefined) {
      // A program that exits before it read all its input closes the pipe; its exit code says what happened.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
  });
