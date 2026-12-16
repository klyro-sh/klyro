import { appendBudget } from "../github/budget.js";
import { configFileIn, type Env } from "../paths.js";
import { type GuardContext, type GuardInput, ghCallCounts, ghReadCount, guardBash, guardFile } from "./hooks.js";

/** What the budget step needs, loaded only for a command with a gh read. */
export interface BudgetGuardModule {
  readonly readBudget: typeof import("../github/budget.js").readBudget;
  readonly budgetLow: typeof import("../github/budget-guard.js").budgetLow;
  readonly guardPercent: typeof import("../github/budget-guard.js").guardPercent;
  readonly noteOnce: typeof import("../github/budget-guard.js").noteOnce;
  readonly guardLogLine: typeof import("../github/budget-guard.js").guardLogLine;
  readonly resetTime: typeof import("../github/budget-guard.js").resetTime;
}

export type BudgetLoader = () => Promise<BudgetGuardModule>;

/** The budget step's code, imported lazily so a hook call with no gh read loads none of it. */
const loadBudgetGuard: BudgetLoader = async () => {
  const [{ readBudget }, guard] = await Promise.all([import("../github/budget.js"), import("../github/budget-guard.js")]);
  return { readBudget, budgetLow: guard.budgetLow, guardPercent: guard.guardPercent, noteOnce: guard.noteOnce, guardLogLine: guard.guardLogLine, resetTime: guard.resetTime };
};

/**
 * The PreToolUse guards. They run before every Bash and file tool call, so
 * `bin.ts` runs them without loading the whole CLI; `klyro hook guard-*`
 * runs the same code.
 */
export const GUARD_HOOKS: ReadonlySet<string> = new Set(["guard-bash", "guard-file"]);

/**
 * The hook's stdout: a deny decision as JSON, or "" when the call may run. Unreadable input counts as empty.
 * An allowed Bash call's own gh calls are counted in the GitHub budget record (src/github/budget.ts).
 * A Klyro session's gh read is refused while the owner's budget is below the
 * budget guard's share (src/github/budget-guard.ts); that step runs only after
 * guardBash allowed the call, and any error in it allows the call.
 */
export async function runGuardHook(
  hook: string,
  env: Env,
  stdin: string,
  stateDir: string,
  configDir: string,
  now: () => number = Date.now,
  loadBudget: BudgetLoader = loadBudgetGuard,
): Promise<string> {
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
    if (reason === undefined) reason = await budgetReason(command, env, stateDir, configDir, now, loadBudget);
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

/**
 * Why a Klyro session's gh read waits for the budget's reset, or undefined.
 * Only a call with a `KLYRO_ROLE` and a gh read loads anything. Never throws:
 * an error allows the call.
 */
async function budgetReason(command: string, env: Env, stateDir: string, configDir: string, now: () => number, loadBudget: BudgetLoader): Promise<string | undefined> {
  try {
    if (env.KLYRO_ROLE === undefined || env.KLYRO_ROLE === "") return undefined;
    if (ghReadCount(command) === 0) return undefined;
    const guard = await loadBudget();
    const percent = guard.guardPercent(configFileIn(configDir));
    if (percent === 0) return undefined;
    const at = now();
    const low = guard.budgetLow(await guard.readBudget(stateDir, at), at, percent);
    if (low === undefined) return undefined;
    guard.noteOnce(stateDir, "hook", low.resource, low.reset, guard.guardLogLine(at, "hook", low, percent, "sessions' gh reads are refused"));
    const until = guard.resetTime(low.reset);
    return `GitHub's ${low.resource} budget for the owner's token is below ${percent}% until ${until} UTC. Klyro refuses session gh reads until then; writes such as pushing or updating your PR still run, but every gh api graphql call, mutations included, counts as a read and waits too. Work on what needs no GitHub read, then try again after the reset.`;
  } catch {
    return undefined;
  }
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
