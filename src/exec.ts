import { execFile } from "node:child_process";

/** The exit code of a run that was stopped at its time limit. */
export const TIMED_OUT = 124;

export interface RunResult {
  /** Exit code; 127 when the program was not found, `TIMED_OUT` (124) when it timed out. */
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The program failed and printed nothing to stderr: the text there is the runner's own. */
  readonly silentFailure?: true;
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
  /** Most output the program may print to stdout, and to stderr, counted after decoding as UTF-8; 16 MB when omitted. A whole number of MB, since the error text names it in MB. */
  readonly maxOutputBytes?: number;
}

const MB = 1024 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * MB;

/** The `stderr` of a run, with code 1, whose program printed more than its cap; its `stdout` is then cut short. */
export function tooMuchOutput(program: string, maxOutputBytes: number): string {
  return `${program}: printed more than ${maxOutputBytes / MB} MB`;
}

/** Runs a program without a shell. Never throws for a non-zero exit. */
export type Runner = (program: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>;

export const runProcess: Runner = (program, args, options = {}) =>
  new Promise((resolve) => {
    const maxBuffer = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const child = execFile(
      program,
      [...args],
      { timeout: options.timeoutMs ?? 30_000, env: options.env ?? process.env, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}), ...(options.signal !== undefined ? { signal: options.signal } : {}), maxBuffer },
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
        // Before `killed`: Node stops the program at the cap, which is not a timeout.
        if (errno === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({ code: 1, stdout, stderr: tooMuchOutput(program, maxBuffer) });
          return;
        }
        if (error.killed) {
          resolve({ code: TIMED_OUT, stdout, stderr: `${program}: timed out after ${options.timeoutMs ?? 30_000} ms` });
          return;
        }
        // Without an exit code, the program did not start or a signal ended it.
        const exited = typeof error.code === "number";
        resolve({ code: exited ? Number(error.code) : 1, stdout, stderr: stderr || error.message, ...(exited && stderr === "" ? { silentFailure: true } : {}) });
      },
    );
    if (options.input !== undefined) {
      // A program that exits before it read all its input closes the pipe; its exit code says what happened.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
  });
