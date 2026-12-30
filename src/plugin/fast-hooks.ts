import type { Clock } from "../clock.js";
import type { Env, KlyroPaths } from "../paths.js";
import type { LauncherDeps } from "./stop-failure-hook.js";

/**
 * The hooks that run on every turn end and notification: the activity-only
 * ones (ACTIVITY_HOOKS in activity-hook.ts) and stop-failure; and the status
 * line command, which runs after every answer. `bin.ts` loads
 * this file for every command, so it imports what a hook needs only to run it.
 */
export const FAST_HOOKS: ReadonlySet<string> = new Set(["notification", "stop", "stop-failure", "session-end", "status-line"]);

export interface FastHookDeps {
  readonly env: Env;
  readonly stdin: () => Promise<string>;
  /** Defaults to the paths `env` names. */
  readonly paths?: KlyroPaths;
  /** The hook's one time source. */
  readonly clock: Clock;
  /** The runtime kind that sent the call; Claude Code's when unset. */
  readonly kind?: string;
  /** Prints the hook's answer. */
  readonly print: (output: string) => void;
  /** Starts the carry-on process; tests pass a fake. Defaults to the platform's. */
  readonly detach?: NonNullable<LauncherDeps["detach"]>;
}

/** Runs `klyro hook <hook>` without loading the whole CLI; false, with nothing read, when it is not a fast hook. */
export async function runFastHook(hook: string, deps: FastHookDeps): Promise<boolean> {
  if (!FAST_HOOKS.has(hook)) return false;
  const paths = deps.paths ?? (await import("../paths.js")).resolvePaths(deps.env);
  if (hook === "status-line") {
    // It reads the raw bytes of stdin itself, and what it prints is the owner's own, with no line break added.
    const { runStatusLine } = await import("../runtimes/claude-code/status-line.js");
    await runStatusLine({ env: deps.env, paths, clock: deps.clock, kind: deps.kind });
    return true;
  }
  const input = await deps.stdin();
  if (hook === "stop-failure") {
    const [{ carryOnLauncher, runStopFailureHook }, { runProcess }] = await Promise.all([import("./stop-failure-hook.js"), import("../exec.js")]);
    const launch = carryOnLauncher({ run: runProcess, paths, env: deps.env, ...(deps.detach !== undefined ? { detach: deps.detach } : {}) });
    await runStopFailureHook(deps.env, input, paths.stateDir, deps.clock.now(), launch, { kind: deps.kind });
  } else {
    const { runActivityHook } = await import("./activity-hook.js");
    const output = await runActivityHook(hook, deps.env, input, paths.stateDir, deps.clock, { kind: deps.kind });
    if (output !== "") deps.print(output);
  }
  return true;
}
