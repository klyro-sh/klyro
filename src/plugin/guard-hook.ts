import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { systemClock } from "../clock.js";
import { appendBudget } from "../github/budget.js";
import { configFileIn, credentialFilesFile, type Env } from "../paths.js";
import { insideRoot, proveInWorktree, type ProveInWorktree } from "../quality/journal.js";
import { DEFAULT_HOOK_KIND, failsClosed, hookAdapter } from "../runtimes/hook-adapters.js";
import type { HookAdapter } from "../runtimes/types.js";
import { questionReason } from "./chat-question.js";
import { EVERY_TOOL_HOOK, NO_HOOK_KIND } from "./hook-arguments.js";
import type { Realpath } from "./helper-guard.js";
import { authorText, GIT_LONG_VALUE_OPTIONS, type GuardContext, ghCallCounts, ghReadCount, guardBash, guardFile } from "./hooks.js";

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
export const loadBudgetGuard: BudgetLoader = async () => {
  const [{ readBudget }, guard] = await Promise.all([import("../github/budget.js"), import("../github/budget-guard.js")]);
  return { readBudget, budgetLow: guard.budgetLow, guardPercent: guard.guardPercent, noteOnce: guard.noteOnce, guardLogLine: guard.guardLogLine, resetTime: guard.resetTime };
};

/** What a caller of runGuardHook may set; only `kind` and `away` are for more than tests. */
export interface GuardHookOptions {
  /** The runtime kind that sent the call; Claude Code's when unset. */
  readonly kind?: string;
  /** Reads and answers the call in place of the kind's own adapter. */
  readonly adapter?: HookAdapter;
  readonly now?: () => number;
  readonly loadBudget?: BudgetLoader;
  readonly realpath?: Realpath;
  /** Whether the owner is away, for the words that refuse a question. The caller reads it: the guard loads no config. Not away when unset. */
  readonly away?: () => Promise<{ readonly away: boolean }>;
}

/** Why a call is refused when its check failed, on a kind that fails closed. Never the error's message, which can quote the call. */
export const CHECK_FAILED_REASON = "this call could not be checked, so it is refused. If it happens again, run `klyro doctor` or tell your manager.";

/** Why a call outside the sandbox is refused, for every role but a track author. */
const OUTSIDE_SANDBOX_REASON = "Klyro sessions never run a command outside the sandbox; run it inside, or ask your manager if it cannot work there.";
/** The same for a track author, which has no manager to ask: it talks to the owner. */
const AUTHOR_OUTSIDE_SANDBOX_REASON = "Klyro sessions never run a command outside the sandbox; run it inside, or tell the owner in this conversation what cannot work there.";

/** Why `guard-tool` refuses a tool it does not know. */
export const UNKNOWN_TOOL_REASON = "this tool is not part of a Klyro session, so it is refused. Work with the shell, the patch tool and the tool `run` of the server `klyro`.";

/** Why `guard-tool` refuses a worker's shell call that `klyro outside-commands` takes. */
export const RUN_TOOL_REASON = "this command has no sign-in in the shell. Give the same text to the tool `run` of the server `klyro`, which runs it outside the sandbox.";

/**
 * The hook's stdout: a deny decision as JSON, or "" when the call may run.
 * `kind` is the runtime kind that sent the call. On Claude Code unreadable
 * input counts as empty and an error is thrown, so the call runs; on any other
 * kind the call is refused. A kind without an adapter throws: bin.ts then ends
 * with exit code 2, which refuses the call too.
 * An allowed Bash call's own gh calls are counted in the GitHub budget record (src/github/budget.ts).
 * A Klyro session's gh read is refused while the owner's budget is below the
 * budget guard's share (src/github/budget-guard.ts); that step runs only after
 * guardBash allowed the call, and any error in it allows the call.
 * `guard-helper` fails closed on every kind (helperReply). `guard-tool` is the
 * one hook for every tool of a kind that fails closed: it makes the checks of
 * `guard-bash`, `guard-file` or `ask`, by the tool the adapter read, and
 * refuses a tool it does not know. Before all of them it refuses every call of
 * a session whose canary has not passed (src/sessions/canary.ts), and every
 * call without a `KLYRO_SESSION`. Claude Code has no such hook, so it throws.
 */
export async function runGuardHook(
  hook: string,
  env: Env,
  stdin: string,
  stateDir: string,
  configDir: string,
  options: GuardHookOptions = {},
): Promise<string> {
  const { now = Date.now, loadBudget = loadBudgetGuard, realpath, kind = DEFAULT_HOOK_KIND, away = async () => ({ away: false }) } = options;
  const adapter = options.adapter ?? hookAdapter(kind);
  const closed = failsClosed(kind);
  if (adapter === undefined || (hook === EVERY_TOOL_HOOK && !closed)) throw new Error(NO_HOOK_KIND);
  if (hook === "guard-helper") return helperReply(adapter, closed, env, stdin, stateDir, configDir, realpath);
  let reason: string | undefined;
  try {
    reason = await callReason(adapter, closed, hook, env, stdin, stateDir, configDir, now, loadBudget, away);
  } catch (error) {
    if (!closed) throw error;
    reason = CHECK_FAILED_REASON;
  }
  if (reason !== undefined && env.KLYRO_ROLE === "track-author") reason = authorText(reason);
  return adapter.reply(hook, reason === undefined ? { kind: "none" } : { kind: "deny", reason });
}

/** Why `guard-bash`, `guard-file` or `guard-tool` refuses the call on stdin, or undefined when it may run. `closed` refuses what cannot be read. */
async function callReason(
  adapter: HookAdapter,
  closed: boolean,
  hook: string,
  env: Env,
  stdin: string,
  stateDir: string,
  configDir: string,
  now: () => number,
  loadBudget: BudgetLoader,
  away: NonNullable<GuardHookOptions["away"]>,
): Promise<string | undefined> {
  const event = adapter.event(hook, stdin);
  // First, and for every tool: until the session's canary passed, nothing it asks for runs. Loaded only here, for a kind that fails closed.
  if (hook === EVERY_TOOL_HOOK) {
    const { canaryRefusal } = await import("../sessions/canary.js");
    const command = event?.kind === "tool-call" && event.tool === "shell" && event.unreadable === undefined ? event.command : undefined;
    const refusal = await canaryRefusal({ stateDir, session: env.KLYRO_SESSION, worktree: env.KLYRO_ROOT, clock: { ...systemClock, now } }, command);
    if (refusal !== undefined) return refusal;
  }
  if (event?.kind !== "tool-call") return closed ? CHECK_FAILED_REASON : undefined;
  if (event.unreadable !== undefined) return `this call cannot be checked: ${event.unreadable}.`;
  if (event.tool === "allowed") return undefined;
  if (event.tool === "unknown") return UNKNOWN_TOOL_REASON;
  if (event.tool === "ask-user") return questionReason(env.KLYRO_ROLE, away);
  // On a kind that fails open, a record that cannot be read refuses nothing, so the guard's other rules still run.
  const files = await recordedFiles(stateDir).catch((error: unknown) => {
    if (closed) throw error;
    return [];
  });
  const context = guardContext(env, event.cwd, stateDir, configDir, files);
  let reason: string | undefined;
  if (event.tool === "shell") {
    const { command } = event;
    // The sandbox ignores this retry already (allowUnsandboxedCommands: false); refused here too, with the reason.
    reason =
      event.outsideSandbox
        ? env.KLYRO_ROLE === "track-author" ? AUTHOR_OUTSIDE_SANDBOX_REASON : OUTSIDE_SANDBOX_REASON
        : await shellCallReason(command, env, context, { stateDir, configDir, now, loadBudget });
    // Last, so every other reason wins. Loaded only here: a hook of Claude Code never needs it.
    if (reason === undefined && hook === EVERY_TOOL_HOOK && env.KLYRO_ROLE === "worker" && (await import("./listed-commands.js")).isListedCommand(command)) reason = RUN_TOOL_REASON;
    if (reason === undefined) recordGhCalls(command, env, stateDir, now);
  } else {
    const paths = [event.path, ...(event.morePaths ?? [])].filter((path): path is string => path !== undefined && path !== "");
    for (const path of paths) {
      reason = guardFile(path, context);
      if (reason !== undefined) return reason;
    }
    if (event.tool === "write") reason = proveLockReason(env, context, (root) => paths.some((path) => insideRoot(root, resolve(context.cwd ?? root, path))));
  }
  return reason;
}

/** Where a shell call's check reads Klyro's state and settings, its clock, and the budget step's code. */
export interface ShellCallDeps {
  readonly stateDir: string;
  readonly configDir: string;
  readonly now: () => number;
  readonly loadBudget: BudgetLoader;
}

/**
 * Why a session's shell call is refused, or undefined when it may run: the
 * guard's rules, the `klyro prove` lock and the GitHub budget step. The hook
 * and `klyro outside-commands` (src/outside-commands.ts) both ask here. `env`
 * names the session: `KLYRO_ROLE`, as Klyro set it. An error of the rules is
 * thrown; the other two steps allow the call on their own errors.
 */
export async function shellCallReason(command: string, env: Env, context: GuardContext, { stateDir, configDir, now, loadBudget }: ShellCallDeps): Promise<string | undefined> {
  return (
    guardBash(command, env.KLYRO_ROLE, context) ??
    proveLockReason(env, context, () => changesWorktree(command)) ??
    (await budgetReason(command, env, stateDir, configDir, now, loadBudget))
  );
}

/**
 * `guard-helper`'s answer for one Read, Grep or Glob of a helper run as its
 * own process (src/helper.ts). It refuses what it cannot judge and on any
 * error: such a run may have no deny rules, so this check may be all that
 * keeps the helper inside its session's folder.
 */
async function helperReply(adapter: HookAdapter, closed: boolean, env: Env, stdin: string, stateDir: string, configDir: string, realpath: Realpath | undefined): Promise<string> {
  const hook = "guard-helper";
  let reason: string | undefined;
  try {
    const event = adapter.event(hook, stdin);
    const { helperReadReason } = await import("./helper-guard.js");
    reason = await helperReadReason(event, guardContext(env, env.KLYRO_ROOT, stateDir, configDir, await recordedFiles(stateDir)), realpath);
  } catch (error) {
    reason = closed ? CHECK_FAILED_REASON : `this read could not be checked (${error instanceof Error ? error.message : String(error)}), so it is refused.`;
  }
  return adapter.reply(hook, reason === undefined ? { kind: "none" } : { kind: "deny", reason });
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
    return `GitHub's ${low.resource} budget for the owner's token is below ${percent}% until ${until} UTC. Klyro refuses session gh reads until then; writes such as pushing or updating your PR still run, but every GraphQL call, mutations included, counts as a read and waits too. Work on what needs no GitHub read, then try again after the reset.`;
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

const LONG_VALUE_OPTIONS = GIT_LONG_VALUE_OPTIONS.join("|");
/**
 * `git`, its global options (`-C dir`, `-c k=v`, `--git-dir dir` and the other
 * long options that take the next word, `--flag`) and the first word after them. Each option matches one alternative only, and everything after
 * `git` is optional, so a match never backtracks through the options.
 */
const GIT_SUBCOMMAND = new RegExp(
  String.raw`(?:^|[\s;&|(\x60])git(?:\s+-[Cc]\s+\S+|\s+-[ABD-Zabd-z][\w-]*(?:=\S+)?|\s+--(?:${LONG_VALUE_OPTIONS})\s+\S+|\s+--(?!(?:${LONG_VALUE_OPTIONS})\s)[A-Za-z][\w-]*(?:=\S+)?)*(?:\s+(?!git\s)([^\s;&|)\x60]+))?`,
  "g",
);

const WORKTREE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "add", "am", "apply", "checkout", "cherry-pick", "clean", "commit", "merge", "mv", "pull",
  "rebase", "reset", "restore", "revert", "rm", "stash", "switch",
]);

/** Whether a command runs a git command that changes the worktree, the index or HEAD. */
export function changesWorktree(command: string): boolean {
  for (const [, subcommand] of command.matchAll(GIT_SUBCOMMAND)) {
    if (subcommand !== undefined && WORKTREE_SUBCOMMANDS.has(subcommand)) return true;
  }
  return false;
}

/**
 * Why a worker's edit or git command waits for `klyro prove`, or undefined.
 * While prove runs, the worktree may hold the merge base's non-test files and
 * prove puts the head's back when it ends: an edit there is overwritten, and
 * a commit records the reverted files. While prove still waits to start, an
 * edit makes it stop. A journal left by a stopped run means the files may
 * still be reverted. `affects` is asked first, so most calls read
 * nothing. A seatbelt like the rest of the guard: a shell redirect or `sed -i`
 * is not caught. Never throws.
 */
export function proveLockReason(
  env: Env,
  context: GuardContext,
  affects: (root: string) => boolean,
  find: (root: string) => ProveInWorktree | undefined = proveInWorktree,
): string | undefined {
  const root = context.root;
  if (env.KLYRO_ROLE !== "worker" || root === undefined) return undefined;
  try {
    if (!affects(root)) return undefined;
    const journal = find(root);
    if (journal === undefined) return undefined;
    return journal.running
      ? `klyro prove is running in this worktree (pid ${journal.pid}): it may have put your non-test files back to the merge base, and restores them when it ends. Wait for its completion notice before you edit, commit or check out anything. If no notice comes, run \`klyro prove --restore\`: it changes nothing while that process runs, and says what to do if prove is gone.`
      : "A stopped klyro prove may have left your non-test files put back to the merge base. Run `klyro prove --restore` before you edit, commit or check out anything.";
  } catch {
    return undefined;
  }
}

/** The recorded credential files. Their reader loads only when there is a record, which most installs never have. */
async function recordedFiles(stateDir: string): Promise<readonly string[]> {
  if (!existsSync(credentialFilesFile(stateDir))) return [];
  return (await import("../sessions/credential-files.js")).credentialFiles(stateDir);
}

/** Paths the guard resolves against: the session's folder (KLYRO_ROOT), its current folder, home, state and config. */
export function guardContext(env: Env, cwd: string | undefined, stateDir: string, configDir: string, files: readonly string[]): GuardContext {
  const root = env.KLYRO_ROOT;
  return {
    ...(env.HOME !== undefined ? { home: env.HOME } : {}),
    stateDir,
    configDir,
    credentialFiles: files,
    ...(root !== undefined && root !== "" ? { root } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}
