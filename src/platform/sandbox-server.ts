import { type ChildProcess, spawn } from "node:child_process";
import { constants } from "node:os";

/**
 * The program Klyro starts inside its sandbox for `runSandboxedWithServer`
 * (./process-sandbox.ts): it starts a server, waits for its ready line, runs
 * the caller's program beside it and ends both. Node runs this file alone, so
 * it imports only `node:` modules, and its TypeScript is what Node can strip.
 */

export interface Command {
  readonly program: string;
  readonly args: readonly string[];
}

/** Its one argument, as JSON. The process list shows it, so nothing in it may be a secret. */
export interface ServerTask {
  readonly server: Command;
  readonly program: Command;
  /** A whole line of the server's standard output, without its end. */
  readonly readyLine: string;
  readonly readyMs: number;
}

/** Its exit code when the server did not start, was not ready in time or ended first. */
export const SERVER_FAILED = 126;
/** Its exit code when the program did not start. */
export const PROGRAM_NOT_STARTED = 127;
/** Why the run ended when the code is this program's own: `Klyro: `, one of these and a line break is the last of its standard error. */
export const SERVER_RUN_FAILURES = {
  serverNotStarted: "the server did not start",
  serverNotReady: "the server was not ready in time",
  serverEnded: "the server ended before the program",
  programNotStarted: "the program did not start",
} as const;
/** Most of a line that is kept. A longer one cannot be the ready line. */
const LINE_BYTES = 64 * 1024;
const NEWLINE = 10;

/** How the run ends. `why`: the text for standard error when the code is this program's own. */
interface Ending {
  readonly code: number;
  readonly why?: string;
}

/** Calls `seen` when a whole line of the output is `wanted`. Compares bytes, so that no decoding makes two lines the same. */
function watchLines(wanted: Buffer, seen: () => void): (part: Buffer) => void {
  let line = Buffer.alloc(0);
  let cut = false;
  return (part) => {
    for (let from = 0; from <= part.length; ) {
      const newline = part.indexOf(NEWLINE, from);
      const end = newline === -1 ? part.length : newline;
      const room = LINE_BYTES - line.length;
      cut ||= end - from > room;
      line = Buffer.concat([line, part.subarray(from, Math.min(end, from + room))]);
      if (newline === -1) return;
      if (!cut && line.equals(wanted)) seen();
      line = Buffer.alloc(0);
      cut = false;
      from = newline + 1;
    }
  };
}

/** Resolves once neither child runs any more. The first event decides how the run ends; later ones change nothing. */
function runBesideServer({ server, program, readyLine, readyMs }: ServerTask): Promise<Ending> {
  return new Promise((resolve) => {
    const running = new Set<ChildProcess>();
    let ending: Ending | undefined;
    const resolveWhenGone = () => {
      if (ending !== undefined && running.size === 0) resolve(ending);
    };
    const decide = (first: Ending) => {
      if (ending !== undefined) return;
      ending = first;
      clearTimeout(limit);
      for (const child of running) child.kill("SIGKILL");
      resolveWhenGone();
    };
    /** Never `detached`: on macOS both children must stay in the process group that Klyro ends. */
    const start = (command: Command, stdio: "inherit" | ["ignore", "pipe", "ignore"], notStarted: Ending, ended: (code: number) => Ending): ChildProcess | undefined => {
      let child: ChildProcess;
      try {
        child = spawn(command.program, command.args, { stdio });
      } catch {
        decide(notStarted);
        return undefined;
      }
      if (child.pid !== undefined) running.add(child);
      // A signal that could not be sent is an `error` too, of a child that has started.
      child.on("error", () => {
        if (child.pid === undefined) decide(notStarted);
      });
      child.once("exit", (code, signal) => {
        running.delete(child);
        decide(ended(code ?? 128 + (signal === null ? 0 : constants.signals[signal])));
        resolveWhenGone();
      });
      return child;
    };

    const limit = setTimeout(() => decide({ code: SERVER_FAILED, why: SERVER_RUN_FAILURES.serverNotReady }), readyMs);
    let ready = false;
    const startProgram = () => {
      if (ready || ending !== undefined) return;
      ready = true;
      clearTimeout(limit);
      start(program, "inherit", { code: PROGRAM_NOT_STARTED, why: SERVER_RUN_FAILURES.programNotStarted }, (code) => ({ code }));
    };
    const started = start(
      server,
      ["ignore", "pipe", "ignore"],
      { code: SERVER_FAILED, why: SERVER_RUN_FAILURES.serverNotStarted },
      () => ({ code: SERVER_FAILED, why: SERVER_RUN_FAILURES.serverEnded }),
    );
    const watch = watchLines(Buffer.from(readyLine), startProgram);
    // Read to the end, also after the ready line: a server whose pipe is full would wait for ever.
    started?.stdout?.on("data", (part: Buffer) => {
      if (!ready) watch(part);
    });
  });
}

if (import.meta.main) {
  const { code, why } = await runBesideServer(JSON.parse(process.argv[2] ?? "") as ServerTask);
  if (why === undefined) process.exit(code);
  // The exit code counts even when nobody reads the text.
  process.stderr.on("error", () => process.exit(code));
  process.stderr.write(`Klyro: ${why}\n`, () => process.exit(code));
}
