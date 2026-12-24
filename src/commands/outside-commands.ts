import { userInfo } from "node:os";
import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { type ContextDeps, sessionRegistry } from "../context.js";
import type { InstallDeps } from "../install.js";
import { type OutsideCommandsDeps, type OutsideStdio, serveOutsideCommands } from "../outside-commands.js";

/** The server's deps, and the process's own ends. */
export interface OutsideCommandDeps extends OutsideCommandsDeps, OutsideStdio {
  readonly exit: (code: number) => void;
}

/** `klyro outside-commands`'s deps from this process. The home folder is the account's, never `$HOME`; it and the streams are read only when the command runs. */
export function outsideCommandDeps(deps: ContextDeps, { bin, node }: Pick<InstallDeps, "bin" | "node">): OutsideCommandDeps {
  const { stateDir, configDir, configFile } = deps.paths;
  const clock = deps.clock ?? systemClock;
  return {
    run: deps.run,
    config: async () => (await loadConfig(configFile)).config,
    env: deps.env,
    get home() {
      return userInfo().homedir;
    },
    stateDir,
    configDir,
    bin,
    node,
    cwd: () => deps.cwd ?? process.cwd(),
    sessions: sessionRegistry(deps.paths),
    now: () => clock.now(),
    get input() {
      return process.stdin;
    },
    get output() {
      return process.stdout;
    },
    onSignal: (handler) => {
      for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(signal, handler);
    },
    exit: (code) => process.exit(code),
  };
}

/**
 * `klyro outside-commands`: the MCP server that runs a worker's listed
 * commands outside its sandbox (SPEC "Session sandbox"). A session's runtime
 * starts it, never a person or the session, so the help does not list it.
 */
export function registerOutsideCommands(program: Command, deps: OutsideCommandDeps): void {
  program
    .command("outside-commands", { hidden: true })
    .description("Serve the commands a worker may run outside its sandbox to its AI runtime, over stdio")
    .action(async () => {
      await serveOutsideCommands(deps, deps);
      deps.exit(0);
    });
}
