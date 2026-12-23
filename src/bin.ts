#!/usr/bin/env node
import { systemClock } from "./clock.js";
import { runFastHook } from "./plugin/fast-hooks.js";
import { HOOK_FAILED, hookCall, NO_HOOK_KIND, rerunExit } from "./plugin/hook-arguments.js";
import { importOrRerun, processReloadDeps } from "./reload.js";
import { safeText } from "./text.js";

/** The PreToolUse guards (GUARD_HOOKS in plugin/guard-hook.ts): they run before every Bash and file tool call. */
const GUARD_HOOKS = ["guard-bash", "guard-file", "guard-helper"];
/** Undefined for every command that is not one of Klyro's hooks. */
const call = hookCall(process.argv.slice(2));

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  if (!process.stdin.isTTY) for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Takes over the exit code of the same command run again. */
function endAsRerun(code: number): void {
  process.exitCode = rerunExit(call, code);
  if (process.exitCode !== code) process.stderr.write(`klyro: ${HOOK_FAILED}\n`);
}

/** Runs one of Klyro's hooks without the whole CLI; false, with nothing read, for a hook that needs it. */
async function runHook(hook: string, kind: string): Promise<boolean> {
  // A hook of every turn end and notification.
  if (await runFastHook(hook, { env: process.env, stdin: readStdin, clock: systemClock, kind, print: (output) => process.stdout.write(`${output}\n`) })) return true;
  if (!GUARD_HOOKS.includes(hook)) return false;
  // Nothing reads stdin before the import, so a rerun after `klyro update` swapped the build mid-load gets it whole.
  const loaded = await importOrRerun(() => Promise.all([import("./plugin/guard-hook.js"), import("./paths.js")]), processReloadDeps());
  if ("exitCode" in loaded) {
    endAsRerun(loaded.exitCode);
    return true;
  }
  const [{ runGuardHook }, { resolvePaths }] = loaded.module;
  const paths = resolvePaths();
  const output = await runGuardHook(hook, process.env, await readStdin(), paths.stateDir, paths.configDir, Date.now, undefined, undefined, kind);
  if (output !== "") process.stdout.write(`${output}\n`);
  return true;
}

try {
  if (call !== undefined && call.kind === undefined) {
    // Checked before anything loads: commander would end the process with exit code 1, which lets a tool call run.
    process.stderr.write(`klyro: ${NO_HOOK_KIND}\n`);
    process.exitCode = call.failure;
  } else if (call?.kind === undefined || !(await runHook(call.hook, call.kind))) {
    const loaded = await importOrRerun(() => import("./cli.js"), processReloadDeps());
    if ("exitCode" in loaded) endAsRerun(loaded.exitCode);
    else await loaded.module.buildProgram().parseAsync(process.argv);
  }
} catch (error) {
  if (call !== undefined && call.kind !== "claude-code") {
    process.stderr.write(`klyro: ${HOOK_FAILED}\n`);
  } else {
    // Messages are written for the owner; a stack trace only with KLYRO_DEBUG=1.
    const message = error instanceof Error ? error.message : String(error);
    const detail = process.env.KLYRO_DEBUG && error instanceof Error ? (error.stack ?? message) : message;
    process.stderr.write(`klyro: ${safeText(detail)}\n`);
  }
  // Exit 2 blocks the tool call; with 1 it runs.
  process.exitCode = call?.failure ?? 1;
}
