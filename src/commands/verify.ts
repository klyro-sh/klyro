import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { readUpdateChannel } from "../config.js";
import type { ContextDeps } from "../context.js";
import { CLONE_ROOT } from "../root.js";
import { safeText } from "../text.js";
import { messageOf, packTarballs, recordVerify, runVerify, type VerifyDeps } from "../verify.js";
import type { CommandIo } from "./io.js";

/** `klyro verify`. Tests replace any of its dependencies with `verify`. */
export function registerVerifyCommands(program: Command, deps: ContextDeps, io: CommandIo, verify: Partial<VerifyDeps> = {}): void {
  const checked: VerifyDeps = {
    run: deps.run,
    root: deps.root ?? CLONE_ROOT,
    stateDir: deps.paths.stateDir,
    clock: deps.clock ?? systemClock,
    env: deps.env,
    channel: async () => (await readUpdateChannel(deps.paths.configFile)).channel,
    fetchTarballs: packTarballs(verify.run ?? deps.run),
    ...verify,
  };
  const print = (text: string) => io.out(`${text}\n`);
  program
    .command("verify")
    .description("Check this install: the dependencies match package-lock.json, their registry signatures verify, the clone is a signed release, and dist/ is the build it published; uses the network")
    .option("--json", "print as JSON")
    .action(async (options: { json?: boolean }) => {
      const result = await runVerify(checked);
      if (options.json) print(JSON.stringify(result));
      else for (const { name, status, detail } of result.checks) print(`${status} ${name}: ${detail}`);
      await recordVerify(checked.stateDir, result).catch((error: unknown) => {
        print(`warning: could not record the result: ${safeText(messageOf(error))}`);
      });
      if (result.checks.some((check) => check.status === "fail")) io.fail();
    });
}
