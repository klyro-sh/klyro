import type { SandboxDeps, SandboxedCall, SandboxedRun, SandboxedServer, SandboxPolicy } from "./sandbox-policy.js";
import { run, runWithServer } from "./sandbox-run.js";

/**
 * A sandbox Klyro supplies: runs one program, or a server and the program
 * that asks it, inside the system's own, with Seatbelt on macOS and bubblewrap
 * on Linux (SPEC.md "A sandbox Klyro supplies"). One OpenCode run
 * (src/runtimes/opencode/run.ts) uses it, and nothing starts such a run yet
 * (klyro-sh/klyro#982). This is the one file callers import; the
 * `sandbox-*.ts` files beside it are its parts.
 */

export type { SandboxDeps, SandboxedCall, SandboxedRun, SandboxedServer, SandboxListener, SandboxPolicy } from "./sandbox-policy.js";
export { listenForCheck, sandboxHolds } from "./sandbox-holds.js";
export { NOT_FOUND as SANDBOX_NOT_FOUND } from "./sandbox-run.js";
export { PROGRAM_NOT_STARTED, SERVER_FAILED, SERVER_RUN_FAILURES } from "./sandbox-server.js";

/**
 * Runs one program in the sandbox. Throws, and starts nothing, when the
 * policy or the call is not one it can hold, or on another system than macOS
 * and Linux. There is no run without a sandbox.
 */
export async function runSandboxed(policy: SandboxPolicy, call: SandboxedCall, deps: SandboxDeps = {}): Promise<SandboxedRun> {
  return run(policy, call, deps, undefined);
}

/**
 * Starts a server in the sandbox, waits for its ready line and runs the
 * program beside it, both in that one sandbox. Ends both when either ends, at
 * the time limit, which counts from the start of the server, and on an abort.
 * Throws as `runSandboxed` does, and for a server it cannot hold.
 *
 * Klyro's Node (`process.execPath`) starts the two inside, so it throws on
 * both systems unless `execute` names that Node too, and never adds it. The
 * two programs may then start it as well, in the same sandbox for files and
 * network.
 *
 * The code is 126 when the server did not start, was not ready in time or
 * ended before the program, and 127 when the program did not start; one fixed
 * line at the end of `stderr` says which (`SERVER_RUN_FAILURES`). A program can end with 126 or 127 by itself,
 * so the code alone does not tell the two apart.
 */
export async function runSandboxedWithServer(policy: SandboxPolicy, call: SandboxedCall, server: SandboxedServer, deps: SandboxDeps = {}): Promise<SandboxedRun> {
  return runWithServer(policy, call, server, deps);
}
