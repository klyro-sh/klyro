/**
 * What `src/bin.ts` decides about a `klyro hook` call from its arguments
 * alone, before it loads any hook code. It imports nothing, so it works while
 * `klyro update` has the rest of the build half swapped.
 */

/**
 * The PreToolUse guards. They run before every Bash and file tool call, so
 * `bin.ts` runs them without loading the whole CLI; `klyro hook guard-*`
 * runs the same code.
 */
export const GUARD_HOOKS: ReadonlySet<string> = new Set(["guard-bash", "guard-file", "guard-tool", "guard-helper"]);
/** The hooks that can refuse a tool call of a session. Exit code 2 refuses the call, on Claude Code and on Codex. */
export const TOOL_HOOKS: ReadonlySet<string> = new Set(["guard-bash", "guard-file", "guard-tool", "ask"]);
/** The one guard for every tool, only for a kind that fails closed: Claude Code has a hook per tool. */
export const EVERY_TOOL_HOOK = "guard-tool";
/**
 * Every other command under `klyro hook` but `guard-helper`: those that answer an event which is no tool call, and
 * `status-line`, which Claude Code runs for its status line. None can refuse a tool call, so when one cannot answer
 * it never ends with exit code 2: after a stop Codex reads that as "go on", and on a prompt as a refusal.
 */
export const OTHER_HOOKS: ReadonlySet<string> = new Set(["session-start", "prompt", "notification", "stop", "stop-failure", "session-end", "status-line"]);

/** The kinds with an adapter in src/runtimes/hook-adapters.ts; test/hook-arguments.test.ts keeps the two the same. */
export const HOOK_KINDS: readonly string[] = ["claude-code", "codex"];

export interface HookCall {
  readonly hook: string;
  /** The runtime kind that sent the call; undefined when the arguments name none Klyro has hooks for. */
  readonly kind: string | undefined;
  /** The process's exit code when the hook cannot answer. */
  readonly failure: 1 | 2;
}

/** The hook call in the arguments after `klyro`, or undefined when they are not one of Klyro's hooks. */
export function hookCall(args: readonly string[]): HookCall | undefined {
  const [command, hook, ...rest] = args;
  if (command !== "hook" || hook === undefined) return undefined;
  if (!TOOL_HOOKS.has(hook) && !OTHER_HOOKS.has(hook) && hook !== "guard-helper") return undefined;
  const named = runtimeKind(rest);
  const kind = hook === EVERY_TOOL_HOOK && named === "claude-code" ? undefined : named;
  const closed = hook === "guard-helper" || (TOOL_HOOKS.has(hook) && kind !== "claude-code");
  return { hook, kind, failure: closed ? 2 : 1 };
}

/** The kind of `--runtime <kind>`, or Claude Code's without arguments. Anything else names no kind. */
function runtimeKind(args: readonly string[]): string | undefined {
  if (args.length === 0) return "claude-code";
  const [option, kind] = args;
  return args.length === 2 && option === "--runtime" && kind !== undefined && HOOK_KINDS.includes(kind) ? kind : undefined;
}

/** The exit code after the command ran again in a new process that ended with `code`: a hook that must refuse turns any failure into a refusal. */
export function rerunExit(call: HookCall | undefined, code: number): number {
  return code !== 0 && call?.failure === 2 ? 2 : code;
}

/** The stderr line of a call whose arguments name no kind with hooks. It quotes nothing. */
export const NO_HOOK_KIND = "this hook command names no runtime Klyro has hooks for; it takes `--runtime <kind>` and nothing else.";
/** The stderr line of a hook that failed on a kind other than Claude Code: never the error's own message, which can quote the hook's input. */
export const HOOK_FAILED = "this hook failed, so Klyro could not check or record the call.";

/** The stderr line and exit code of a hook call whose arguments name no kind with hooks; undefined for every other command. */
export function refusedArguments(call: HookCall | undefined): { readonly message: string; readonly exitCode: 1 | 2 } | undefined {
  return call !== undefined && call.kind === undefined ? { message: NO_HOOK_KIND, exitCode: call.failure } : undefined;
}
