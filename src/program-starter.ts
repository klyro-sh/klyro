import { spawn } from "node:child_process";
import { constants } from "node:os";
import { type After, realAfter } from "./clock.js";

/**
 * Starts one program outside a worker's sandbox, in a process group of its
 * own, and cleans what it prints, for `klyro outside-commands`
 * (src/outside-commands.ts) and `klyro worker run` (src/broker.ts).
 */

/** From SIGTERM to SIGKILL when a program is stopped or leaves something running. */
export const GRACE_MS = 5_000;

/** Terminal escape sequences: CSI, the ones that carry a text (ended on its own line at the latest), and the short ones. */
const ESCAPES = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?|\x1b[ -/]*[0-~]?/g;
/** Control characters other than tab and newline. */
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Bytes as text. A byte that is no UTF-8 becomes `?`, so the text is never longer than the bytes. */
export function bytesAsText(bytes: Buffer): string {
  return bytes.toString("utf8").replaceAll("\ufffd", "?");
}

/** A text without terminal sequences and control characters. It has the same lines: nothing that is taken out holds a line feed. */
export function withoutTerminalSequences(text: string): string {
  return text.replace(ESCAPES, "").replace(CONTROLS, "");
}

export interface StartOptions {
  readonly cwd: string;
  /** Exactly what the program gets. A name with `undefined` is one it does not get, also where Node would add it. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Gets both output streams as they come, and which of them a chunk is from; `programStarter` always says so. */
  readonly output: (chunk: Buffer, stream?: "stdout" | "stderr") => void;
}

/** A started program and the process group it leads. */
export interface StartedProgram {
  /** The exit code once the program ended and what it had written was read; undefined when it did not start. */
  readonly done: Promise<number | undefined>;
  /** Resolves once nothing of its group is left. */
  readonly gone: Promise<void>;
  /** Ends the group: SIGTERM now, SIGKILL after `graceMs`. A later call can only shorten the wait. */
  end(graceMs: number): void;
}

export type StartProgram = (file: string, args: readonly string[], options: StartOptions) => StartedProgram;

/** How often a group whose program ended is looked at, until it is empty. */
const GROUP_POLL_MS = 50;
/** After the program ended, its output is read until none came for this long, or at most for DRAIN_MAX_MS: a child it left can hold the pipes open. */
const DRAIN_QUIET_MS = 100;
const DRAIN_MAX_MS = 1_000;

/**
 * Starts programs in a process group of their own, with an empty standard
 * input and no time limit. `graceMs` is what a child that a program left
 * behind gets before SIGKILL.
 */
export function programStarter(after: After = realAfter, graceMs = GRACE_MS): StartProgram {
  return (file, args, { cwd, env, output }) => {
    const child = spawn(file, [...args], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const group = child.pid;
    if (group === undefined) {
      return { done: new Promise((resolve) => child.once("error", () => resolve(undefined))), gone: Promise.resolve(), end: () => undefined };
    }
    // Such as a signal that could not be sent: the exit event still tells how the program ended.
    child.on("error", () => undefined);
    let empty = false;
    /** False once the group holds no process that can get a signal. */
    const signal = (name: NodeJS.Signals | 0): boolean => {
      try {
        if (!empty) process.kill(-group, name);
        return !empty;
      } catch {
        return false;
      }
    };
    let ending = false;
    const end = (ms: number): void => {
      if (empty) return;
      if (!ending) signal("SIGTERM");
      ending = true;
      after(ms, () => signal("SIGKILL"));
    };
    let resolveGone = (): void => undefined;
    const gone = new Promise<void>((resolve) => (resolveGone = resolve));
    const watch = (): void => {
      if (signal(0)) {
        after(GROUP_POLL_MS, watch);
        return;
      }
      // Its id may now go to another group, so no signal is sent to it again.
      empty = true;
      resolveGone();
    };
    let came = false;
    for (const name of ["stdout", "stderr"] as const) {
      const stream = child[name];
      stream.on("error", () => undefined);
      stream.on("data", (chunk: Buffer) => {
        came = true;
        output(chunk, name);
      });
    }
    const done = new Promise<number>((resolve) => {
      child.once("exit", (code, name) => {
        end(graceMs);
        watch();
        const finish = (): void => {
          child.stdout.destroy();
          child.stderr.destroy();
          resolve(code ?? 128 + (name !== null ? constants.signals[name] : 0));
        };
        child.once("close", finish);
        const quiet = (): void => {
          came = false;
          after(DRAIN_QUIET_MS, () => {
            // Timers come before the pipes in a turn of the event loop, so on a busy machine the pipes get one more turn.
            setImmediate(() => (came ? quiet() : finish()));
          });
        };
        quiet();
        after(DRAIN_MAX_MS, finish);
      });
    });
    return { done, gone, end };
  };
}
