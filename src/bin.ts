#!/usr/bin/env node
import { runFastHook } from "./plugin/fast-hooks.js";
import { safeText } from "./text.js";

/** The PreToolUse guards (GUARD_HOOKS in plugin/guard-hook.ts): they run before every Bash and file tool call. */
const GUARD_HOOKS = ["guard-bash", "guard-file"];
const [, , command, hook] = process.argv;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  if (!process.stdin.isTTY) for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

try {
  if (command === "hook" && hook !== undefined && (await runFastHook(hook, { env: process.env, stdin: readStdin, now: Date.now }))) {
    // A hook of every turn end and notification: recorded without the whole CLI.
  } else if (command === "hook" && hook !== undefined && GUARD_HOOKS.includes(hook)) {
    const [{ runGuardHook }, { resolvePaths }] = await Promise.all([import("./plugin/guard-hook.js"), import("./paths.js")]);
    const paths = resolvePaths();
    const output = runGuardHook(hook, process.env, await readStdin(), paths.stateDir, paths.configDir);
    if (output !== "") process.stdout.write(`${output}\n`);
  } else {
    const { loadLinear } = await import("./linear/config.js");
    loadLinear((await import("./paths.js")).resolvePaths().configDir);
    const { buildProgram } = await import("./cli.js");
    await buildProgram().parseAsync(process.argv);
  }
} catch (error) {
  // Messages are written for the owner; a stack trace only with KLYRO_DEBUG=1.
  const message = error instanceof Error ? error.message : String(error);
  const detail = process.env.KLYRO_DEBUG && error instanceof Error ? (error.stack ?? message) : message;
  process.stderr.write(`klyro: ${safeText(detail)}\n`);
  process.exitCode = 1;
}
