import { spawn as nodeSpawn } from "node:child_process";
import { constants } from "node:os";
import { realAfter } from "../clock.js";
import { tooMuchOutput } from "../exec.js";
import { safeText } from "../text.js";
import { bubblewrapArgs, findBubblewrap } from "./sandbox-bubblewrap.js";
import { nodeCommand, ownProgram, type OwnProgram } from "./sandbox-own-programs.js";
import { type Checked, checked, checkedServer, type SandboxDeps, type SandboxedCall, type SandboxedRun, type SandboxedServer, type SandboxPolicy } from "./sandbox-policy.js";
import { seatbeltArgs } from "./sandbox-seatbelt.js";
import type { ServerTask } from "./sandbox-server.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** How long after the program's end its output may stay open: a process that left the group can hold it. */
const CLOSE_MS = 1_000;
export const NOT_FOUND = 127;

/** `runSandboxed` of ./process-sandbox.ts. `check`: Klyro's own program that the call starts. */
export async function run(policy: SandboxPolicy, call: SandboxedCall, deps: SandboxDeps, check: OwnProgram | undefined): Promise<SandboxedRun> {
  const real = await checked(policy, call, deps);
  return startIn(real, [real.program, ...call.args], check, call, deps);
}

/** `runSandboxedWithServer` of ./process-sandbox.ts. */
export async function runWithServer(policy: SandboxPolicy, call: SandboxedCall, server: SandboxedServer, deps: SandboxDeps): Promise<SandboxedRun> {
  const real = await checked(policy, call, deps);
  const { readyLine, readyMs, program } = await checkedServer(server, call, real);
  const own = await ownProgram("sandbox-server");
  // The two programs may start it too. On macOS `execute` is what allows that, so the caller names it and Klyro never adds it; Linux has the same rule, so that one policy works on both.
  if (!real.execute.includes(own.node)) throw new Error("The sandbox's execute does not name Klyro's Node, which a run with a server needs. Add process.execPath to it");
  const task: ServerTask = { server: { program, args: server.args }, program: { program: real.program, args: call.args }, readyLine, readyMs };
  return startIn(real, nodeCommand(own, [JSON.stringify(task)]), own, call, deps);
}

/** Starts a command in the system's sandbox. `own`: Klyro's own program that the command starts. */
async function startIn(real: Checked, command: readonly string[], own: OwnProgram | undefined, call: SandboxedCall, deps: SandboxDeps): Promise<SandboxedRun> {
  if (real.platform === "darwin") return start("/usr/bin/sandbox-exec", seatbeltArgs(real, command, own), real.cwd, call, deps);

  const bwrap = await findBubblewrap(deps.path ?? process.env.PATH ?? "", real.write);
  if (bwrap === undefined) return { code: NOT_FOUND, stdout: "", stderr: "bwrap: not found", timedOut: false };
  const { service } = real;
  if (service === undefined) return start(bwrap, bubblewrapArgs(real, command, own), real.cwd, call, deps);
  const inner = await ownProgram("sandbox-inner");
  const args = bubblewrapArgs(
    // The file of the check or of the server's start is one more to read.
    own === undefined ? real : { ...real, read: [...real.read, { path: own.file, folder: false }] },
    nodeCommand(inner, [String(service.port), service.socket, ...command]),
    inner,
  );
  return start(bwrap, args, real.cwd, call, deps);
}

/** Starts the sandbox in a process group of its own, which gets SIGKILL when the program ends and when Klyro ends it. */
function start(sandbox: string, args: readonly string[], cwd: string, call: SandboxedCall, deps: SandboxDeps): Promise<SandboxedRun> {
  const { spawn = nodeSpawn, after = realAfter, kill = (pid, signal) => void process.kill(pid, signal) } = deps;
  const { input, signal, timeoutMs = DEFAULT_TIMEOUT_MS, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES } = call;
  const program = safeText(call.program);
  if (signal?.aborted === true) return Promise.resolve({ code: 1, stdout: "", stderr: `${program}: stopped before it started`, timedOut: false });

  return new Promise((resolve) => {
    const child = spawn(sandbox, args, { cwd, env: { ...call.env }, detached: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    /** Why Klyro ended the program, and the code that says so. */
    let ended: { readonly code: number; readonly why: string } | undefined;
    let code = 1;
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        kill(-child.pid, "SIGKILL");
      } catch (error) {
        // Nothing is left of the group. macOS answers EPERM while all that is left waits to be reaped.
        if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    };
    const end = (why: { readonly code: number; readonly why: string }) => {
      if (ended !== undefined) return;
      ended = why;
      killGroup();
    };
    const collect = (stream: NodeJS.ReadableStream | null) => {
      const parts: Buffer[] = [];
      let size = 0;
      stream?.on("data", (part: Buffer) => {
        const fits = part.subarray(0, maxOutputBytes - size);
        parts.push(fits);
        size += fits.length;
        if (fits.length < part.length) end({ code: 1, why: tooMuchOutput(program, maxOutputBytes) });
      });
      return () => Buffer.concat(parts).toString("utf8");
    };
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    const cancelTimeout = after(timeoutMs, () => end({ code: 124, why: `${program}: timed out after ${timeoutMs} ms` }));
    const onAbort = () => end({ code: 1, why: `${program}: stopped` });
    signal?.addEventListener("abort", onAbort, { once: true });
    let cancelClose: (() => void) | undefined;
    const finish = (result: { readonly code: number; readonly why?: string }) => {
      cancelTimeout();
      cancelClose?.();
      signal?.removeEventListener("abort", onAbort);
      resolve({ code: result.code, stdout: stdout(), stderr: result.why ?? stderr(), timedOut: result.code === 124 && ended !== undefined });
    };

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined) finish(error.code === "ENOENT" ? { code: NOT_FOUND, why: `${sandbox}: not found` } : { code: 1, why: error.message });
    });
    child.on("exit", (exitCode, by) => {
      code = exitCode ?? 128 + (by === null ? 0 : constants.signals[by]);
      cancelTimeout();
      killGroup();
      cancelClose = after(CLOSE_MS, () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(ended ?? { code });
      });
    });
    child.on("close", () => {
      if (child.pid !== undefined) finish(ended ?? { code });
    });
    // A program that exits before it read all its input closes the pipe; its exit code says what happened.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}
