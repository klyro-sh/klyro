import { homedir } from "node:os";
import { realAfter, systemClock } from "../../../clock.js";
import { loadConfig } from "../../../config.js";
import { runProcess } from "../../../exec.js";
import { resolvePaths } from "../../../paths.js";
import { programStarter } from "../../../program-starter.js";
import { CLONE_ROOT } from "../../../root.js";
import { ownerPath } from "../../../setup/terminal.js";
import { runTrial } from "./trial.js";

/**
 * Entry point of `./zuke authorTrial`, outside the `klyro` CLI on purpose, as
 * the setup wizard is: only the owner runs it, in a terminal. It gathers what
 * is real and hands it to `runTrial`.
 */
const paths = resolvePaths();

// A closed window takes the terminal away: the report is lost then, but the trial still cleans up.
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);

try {
  const { text, exitCode } = await runTrial({
    // Without the Node that Zuke's launcher puts first.
    env: { ...process.env, PATH: ownerPath(process.env.PATH ?? "", process.execPath, homedir(), process.env.ZUKE_NODE_HOME) },
    platform: process.platform,
    isTerminal: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
    config: async () => (await loadConfig(paths.configFile)).config,
    sandbox: (runtime) => ({ configDir: paths.configDir, support: () => runtime.security.sandboxReadiness(process.platform, runProcess) }),
    home: homedir(),
    clone: CLONE_ROOT,
    node: process.execPath,
    start: programStarter(),
    after: realAfter,
    clock: systemClock,
    onSignal: (listener) => {
      for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(name, listener);
    },
  });
  process.stdout.write(`${text}\n`);
  process.exitCode = exitCode;
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exitCode = 1;
}
