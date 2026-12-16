import { appendBudget } from "../github/budget.js";
import type { Env } from "../paths.js";
import { type GuardContext, type GuardInput, ghCallCounts, guardBash, guardFile } from "./hooks.js";

/**
 * The PreToolUse guards. They run before every Bash and file tool call, so
 * `bin.ts` runs them without loading the whole CLI; `klyro hook guard-*`
 * runs the same code.
 */
export const GUARD_HOOKS: ReadonlySet<string> = new Set(["guard-bash", "guard-file"]);

/**
 * The hook's stdout: a deny decision as JSON, or "" when the call may run. Unreadable input counts as empty.
 * An allowed Bash call's own gh calls are counted in the GitHub budget record (src/github/budget.ts).
 */
export function runGuardHook(hook: string, env: Env, stdin: string, stateDir: string, configDir: string, now: () => number = Date.now): string {
  const input = parseJson(stdin);
  const context = guardContext(env, input, stateDir, configDir);
  let reason: string | undefined;
  if (hook === "guard-bash") {
    const command = typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
    // The sandbox ignores this retry already (allowUnsandboxedCommands: false); refused here too, with the reason.
    reason =
      input.tool_input?.dangerouslyDisableSandbox === true
        ? "Klyro sessions never run a command outside the sandbox; run it inside, or ask your manager if it cannot work there."
        : guardBash(command, env.KLYRO_ROLE, context);
    if (reason === undefined) recordGhCalls(command, env, stateDir, now);
  } else if (hook === "guard-file") {
    const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
    reason = typeof target === "string" ? guardFile(target, context) : undefined;
  }
  if (reason === undefined) return "";
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Klyro: ${reason}` },
  });
}

/** Counts the command's gh calls in the GitHub budget record, one line per subcommand. Never throws. */
function recordGhCalls(command: string, env: Env, stateDir: string, now: () => number): void {
  try {
    const counts = ghCallCounts(command);
    const entries = Object.entries(counts) as [keyof typeof counts, number][];
    if (entries.length === 0) return;
    const at = now();
    for (const [cmd, calls] of entries) appendBudget(stateDir, { src: "hook", cmd, calls, session: env.KLYRO_SESSION }, at);
  } catch {
    // A measure: it never changes the hook's answer.
  }
}

/** Paths the guard resolves against: the session's folder (KLYRO_ROOT), its current folder, home, state and config. */
function guardContext(env: Env, input: Partial<GuardInput>, stateDir: string, configDir: string): GuardContext {
  const root = env.KLYRO_ROOT;
  return {
    ...(env.HOME !== undefined ? { home: env.HOME } : {}),
    stateDir,
    configDir,
    ...(root !== undefined && root !== "" ? { root } : {}),
    ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
  };
}

function parseJson(text: string): Partial<GuardInput> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Partial<GuardInput>) : {};
  } catch {
    return {};
  }
}
