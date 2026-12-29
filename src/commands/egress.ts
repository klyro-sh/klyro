import { lstatSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { type Clock, systemClock } from "../clock.js";
import { type ContextDeps, environmentStore, secretStore } from "../context.js";
import { EgressServer, type EgressServerDeps } from "../egress/serve.js";
import { processAlive, withLock } from "../lock.js";
import { EGRESS_KLYRO_ONLY, refuseInSession } from "../owner-only.js";
import type { Env } from "../paths.js";

export interface EgressCommandDeps extends Pick<EgressServerDeps, "stateDir" | "clock" | "sources" | "start" | "after"> {
  readonly env: Env;
  /** Where the log goes. */
  readonly output: Pick<NodeJS.WritableStream, "write" | "on">;
  /** Calls `handler` on each signal that ends the process. */
  readonly onSignal: (handler: () => void) => void;
  readonly exit: (code: number) => void;
  /** Seconds since the machine started. */
  readonly uptime?: () => number;
  /** Whether a process with this pid runs. */
  readonly isAlive?: (pid: number) => boolean;
}

/** `klyro egress serve`'s deps from this process. */
export function egressCommandDeps(deps: ContextDeps): EgressCommandDeps {
  let sources: EgressCommandDeps["sources"] | undefined;
  return {
    env: deps.env,
    stateDir: deps.paths.stateDir,
    clock: deps.clock ?? systemClock,
    // Made only when the proxy starts, and once: every klyro command builds these deps.
    get sources() {
      return (sources ??= { environments: environmentStore(deps), store: secretStore(deps) });
    },
    get output() {
      return process.stdout;
    },
    onSignal: (handler) => {
      for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, handler);
    },
    exit: (code) => process.exit(code),
  };
}

/** Whether a lock file was last written before the machine started; its pid can then be another program's. False when that cannot be told. */
function fromBeforeStart(file: string, clock: Clock, up: () => number): boolean {
  try {
    return lstatSync(file).mtimeMs < clock.now() - up() * 1_000;
  } catch {
    return false;
  }
}

/**
 * `klyro egress serve`: runs the egress proxy of every session (SPEC.md "The
 * egress proxy"). Klyro starts it, never a person or a session, so the help
 * does not list it.
 */
export function registerEgressCommands(program: Command, deps: EgressCommandDeps): void {
  program
    .command("egress", { hidden: true })
    .description("Klyro's egress proxy")
    .command("serve")
    .description("Run the egress proxy of every session, from the sessions' files, until stopped")
    .action(async () => {
      refuseInSession(deps.env, EGRESS_KLYRO_ONLY);
      const { stateDir, clock, output, isAlive = processAlive } = deps;
      const stop = new Promise<void>((resolve) => deps.onSignal(resolve));
      // A reader that went away must not end the process.
      output.on("error", () => {});
      const server = new EgressServer({
        stateDir,
        clock,
        write: (text) => void output.write(text),
        sources: deps.sources,
        ...(deps.start !== undefined ? { start: deps.start } : {}),
        ...(deps.after !== undefined ? { after: deps.after } : {}),
      });
      const lock = join(stateDir, "egress.lock");
      await withLock(
        lock,
        { clock, waitMs: 0, isAlive: (pid) => !fromBeforeStart(lock, clock, deps.uptime ?? uptime) && isAlive(pid) },
        () => server.run(stop),
      );
      // A close that never settled would keep the process alive.
      deps.exit(0);
    });
}
