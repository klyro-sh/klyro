/**
 * A real `klyro outside-commands` process for test/outside-commands.test.ts,
 * with the test's home folder in place of the account's, which the command
 * takes from the system. Every module loaded after the server's start is a
 * line on standard error.
 */
import { registerHooks } from "node:module";
import { join } from "node:path";
import { parseConfig } from "../src/config.js";
import { runProcess } from "../src/exec.js";
import { type OutsideCommandsDeps, serveOutsideCommands } from "../src/outside-commands.js";
import { SessionRegistry } from "../src/sessions/registry.js";

const home = process.env.HOME ?? "";
const stateDir = join(home, ".local", "state", "klyro");
let started = false;
const deps: OutsideCommandsDeps = {
  run: runProcess,
  config: async () => parseConfig({}),
  env: process.env,
  home,
  stateDir,
  configDir: join(home, ".config", "klyro"),
  // The first call asks for this first: from here on, no module may load.
  cwd: () => {
    started = true;
    return process.cwd();
  },
  sessions: new SessionRegistry(join(stateDir, "sessions.json")),
  bin: join(home, "bin.js"),
  node: process.execPath,
  now: () => Date.now(),
  tempRoots: [],
};
registerHooks({
  load(url, context, next) {
    if (started) process.stderr.write(`loaded ${url}\n`);
    return next(url, context);
  },
});
await serveOutsideCommands(deps, {
  input: process.stdin,
  output: process.stdout,
  onSignal: (handler) => {
    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(signal, handler);
  },
});
// Shows that a module loaded late is seen.
await import("./strip-comments.js");
process.exit(0);
