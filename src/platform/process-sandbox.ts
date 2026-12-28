import type { SandboxDeps, SandboxedCall, SandboxedRun, SandboxPolicy } from "./sandbox-policy.js";
import { run } from "./sandbox-run.js";

/**
 * A sandbox Klyro supplies: runs one program inside the system's own, with
 * Seatbelt on macOS and bubblewrap on Linux (SPEC.md "A sandbox Klyro
 * supplies"). Nothing uses it yet. This is its one entry point; the
 * `sandbox-*.ts` files beside it are its parts.
 */

export type { SandboxDeps, SandboxedCall, SandboxedRun, SandboxListener, SandboxPolicy } from "./sandbox-policy.js";
export { listenForCheck, sandboxHolds } from "./sandbox-holds.js";

/**
 * Runs one program in the sandbox. Throws, and starts nothing, when the
 * policy or the call is not one it can hold, or on another system than macOS
 * and Linux. There is no run without a sandbox.
 */
export async function runSandboxed(policy: SandboxPolicy, call: SandboxedCall, deps: SandboxDeps = {}): Promise<SandboxedRun> {
  return run(policy, call, deps, undefined);
}
