#!/usr/bin/env node
import { systemClock } from "./clock.js";
import { runFastHook } from "./plugin/fast-hooks.js";
import { importOrRerun, processReloadDeps } from "./reload.js";
import { safeText } from "./text.js";

/** The PreToolUse guards (GUARD_HOOKS in plugin/guard-hook.ts): they run before every Bash and file tool call. */
const GUARD_HOOKS = ["guard-bash", "guard-file", "guard-helper"];
const [, , command, hook] = process.argv;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  if (!process.stdin.isTTY) for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

try {
  if (command === "hook" && hook !== undefined && (await runFastHook(hook, { env: process.env, stdin: readStdin, clock: systemClock, print: (output) => process.stdout.write(`${output}\n`) }))) {
    // A hook of every turn end and notification: recorded without the whole CLI.
  } else if (command === "hook" && hook !== undefined && GUARD_HOOKS.includes(hook)) {
    // Nothing reads stdin before the import, so a rerun after `klyro update` swapped the build mid-load gets it whole.
    const loaded = await importOrRerun(() => Promise.all([import("./plugin/guard-hook.js"), import("./paths.js")]), processReloadDeps());
    if ("exitCode" in loaded) {
      process.exitCode = loaded.exitCode;
    } else {
      const [{ runGuardHook }, { resolvePaths }] = loaded.module;
      const paths = resolvePaths();
      const output = await runGuardHook(hook, process.env, await readStdin(), paths.stateDir, paths.configDir);
      if (output !== "") process.stdout.write(`${output}\n`);
    }
  } else {
    const loaded = await importOrRerun(() => import("./cli.js"), processReloadDeps());
    if ("exitCode" in loaded) process.exitCode = loaded.exitCode;
    else await loaded.module.buildProgram().parseAsync(process.argv);
  }
} catch (error) {
  // Messages are written for the owner; a stack trace only with KLYRO_DEBUG=1.
  const message = error instanceof Error ? error.message : String(error);
  const detail = process.env.KLYRO_DEBUG && error instanceof Error ? (error.stack ?? message) : message;
  process.stderr.write(`klyro: ${safeText(detail)}\n`);
  // Claude Code blocks the tool call on exit 2 only: guard-helper fails closed, the other hooks let the call run.
  process.exitCode = command === "hook" && hook === "guard-helper" ? 2 : 1;
}
