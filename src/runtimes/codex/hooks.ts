import { isAbsolute, resolve } from "node:path";
import type { HookAdapter, HookEvent, HookReply, ToolCall } from "../types.js";

/**
 * Codex CLI's hooks, read and written in one place, as its source at tag
 * `rust-v0.180.0` has them (`codex-rs/hooks/src/schema.rs`,
 * `codex-rs/apply-patch/src/parser.rs` and `streaming_parser.rs`). A hook
 * registered with Codex runs `klyro hook <name> --runtime codex`;
 * src/runtimes/codex/session-hooks.ts registers them.
 *
 * The guard loads this file before a tool call, so like Claude Code's adapter
 * it imports only the runtime's types. It parses what the model wrote and
 * nothing more: it opens no file a call names, and each pass over the input is
 * linear. A call it cannot read is marked `unreadable`, in words that quote
 * nothing from the input, since a command can hold a secret.
 */

/** The SessionStart sources Klyro knows; Codex also sends `fork`, which is dropped. */
const START_SOURCES = ["startup", "resume", "clear", "compact"] as const;

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const asObject = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

type Input = Readonly<Record<string, unknown>>;

/** The hook's stdin as an object; undefined when it is not a JSON object. */
function parseInput(stdin: string): Input | undefined {
  try {
    return asObject(JSON.parse(stdin));
  } catch {
    return undefined;
  }
}

/** White space as Rust's `trim` sees it: JavaScript's `\s` and U+0085. It also holds U+FEFF, which Rust does not trim; that can only refuse more. */
const SPACE = /[\s\u0085]/;

/** Without the characters at its end that `drop` matches. A loop: a regex with `+$` takes quadratic time on a long run inside the text. */
function dropEnd(value: string, drop: RegExp): string {
  let end = value.length;
  while (end > 0 && drop.test(value.charAt(end - 1))) end -= 1;
  return value.slice(0, end);
}

const trimStart = (value: string): string => value.replace(/^[\s\u0085]+/, "");
const trim = (value: string): string => dropEnd(trimStart(value), SPACE);

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const END_OF_FILE = "*** End of File";
const ENVIRONMENT = "*** Environment ID:";
/** Each names a file in the rest of its line. */
const FILE_HEADERS = ["*** Add File: ", "*** Delete File: ", "*** Update File: ", "*** Move to: "];

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Every file a patch names, as written and in order, or why the patch cannot be read. */
function patchPaths(patch: string): readonly string[] | { readonly why: string } {
  // On line feeds only, as Codex splits it: any other line end stays in its line.
  const lines = trim(patch).split("\n");
  if (trim(lines[0] ?? "") !== BEGIN) return { why: "the patch does not start with its first line" };
  if (trim(lines.at(-1) ?? "") !== END) return { why: "the patch does not end with its last line" };
  const paths: string[] = [];
  for (const line of lines) {
    // Codex accepts white space before most headers, so an indented one counts as well.
    const start = trimStart(line);
    if (!start.startsWith("***")) continue;
    if (start.startsWith(ENVIRONMENT)) return { why: "the patch names an environment" };
    const header = FILE_HEADERS.find((marker) => start.startsWith(marker));
    if (header === undefined) {
      // An indented line that is no header is a line of the file.
      if (start === line && ![BEGIN, END, END_OF_FILE].includes(trim(line))) return { why: "the patch holds a header Klyro does not know" };
      continue;
    }
    const path = dropEnd(start.slice(header.length), /\r/);
    if (path === "") return { why: "the patch has a file header without a path" };
    if (CONTROL.test(path)) return { why: "a path in the patch holds a control character" };
    if (trim(path) !== path) return { why: "a path in the patch starts or ends with white space" };
    paths.push(path);
  }
  return paths.length === 0 ? { why: "the patch names no file" } : paths;
}

type GuardHook = "guard-bash" | "guard-file";
const GUARDED_TOOL: Readonly<Record<GuardHook, string>> = { "guard-bash": "Bash", "guard-file": "apply_patch" };

/**
 * A PreToolUse call for `guard-bash` (Codex's `Bash`) or `guard-file` (its
 * `apply_patch`). Codex's input does not say whether a command asks to leave
 * the sandbox, so `outsideSandbox` is always false: every session starts
 * with the approval policy `never` (src/runtimes/codex/argv.ts), under which
 * none can.
 */
function guardedCall(hook: GuardHook, input: Input | undefined): ToolCall {
  const unreadable = (why: string): ToolCall =>
    hook === "guard-bash"
      ? { kind: "tool-call", tool: "shell", command: "", outsideSandbox: false, unreadable: why }
      : { kind: "tool-call", tool: "write", unreadable: why };
  if (input === undefined) return unreadable("its input is not a JSON object");
  if (input.hook_event_name !== "PreToolUse") return unreadable("it is not a PreToolUse call");
  if (input.tool_name !== GUARDED_TOOL[hook]) return unreadable("this hook does not check that tool");
  const remote = input.tool_target_is_remote;
  if (remote !== undefined && remote !== false) return unreadable("its target may be on another machine");
  // The folder the call runs in, with the tool's own working folder already applied.
  const cwd = text(input.cwd);
  if (cwd === undefined || !isAbsolute(cwd)) return unreadable("it names no absolute working folder");
  const command = text(asObject(input.tool_input)?.command);
  if (command === undefined || command === "") return unreadable("it holds no command text");
  const transcript = text(input.transcript_path);
  const common = { kind: "tool-call", cwd, ...(transcript !== undefined ? { transcriptPath: transcript } : {}) } as const;
  if (hook === "guard-bash") return { ...common, tool: "shell", command, outsideSandbox: false };
  const paths = patchPaths(command);
  if ("why" in paths) return unreadable(paths.why);
  // Absolute, so the guard's rules for absolute paths apply; Codex resolves a path the same way, by its text alone.
  const [path = cwd, ...morePaths] = paths.map((each) => resolve(cwd, each));
  return { ...common, tool: "write", path, ...(morePaths.length > 0 ? { morePaths } : {}) };
}

/** A question tool's call; any input reads as one, so an unreadable call is refused as a question too. */
function questionCall(input: Input): ToolCall {
  const questions = asObject(input.tool_input)?.questions;
  const question = text(asObject(Array.isArray(questions) ? questions[0] : undefined)?.question) ?? "";
  const cwd = text(input.cwd);
  const transcript = text(input.transcript_path);
  return { kind: "tool-call", tool: "ask-user", question, ...(cwd !== undefined ? { cwd } : {}), ...(transcript !== undefined ? { transcriptPath: transcript } : {}) };
}

/** Tools that need no check here. `klyro outside-commands` checks each call of its `run` itself; the other two change only Codex's own plan and read the time. */
const ALLOWED_TOOLS: ReadonlySet<unknown> = new Set(["mcp__klyro__run", "update_plan", "clockcurr_time"]);

/**
 * A PreToolUse call of any tool, for `guard-tool`. Codex adds tools no setting
 * removes, such as the thread and worktree tools of its server `codex_tui`,
 * and a later one brings more, so each name not listed here is `unknown`.
 */
function anyCall(input: Input | undefined): ToolCall {
  const name = input?.tool_name;
  if (input === undefined || input.hook_event_name !== "PreToolUse" || name === GUARDED_TOOL["guard-bash"]) return guardedCall("guard-bash", input);
  if (name === GUARDED_TOOL["guard-file"]) return guardedCall("guard-file", input);
  if (name === "request_user_input" || name === "request_user_input_async") return questionCall(input);
  return { kind: "tool-call", tool: ALLOWED_TOOLS.has(name) ? "allowed" : "unknown" };
}

function event(hook: string, stdin: string): HookEvent | undefined {
  if (hook === "guard-bash" || hook === "guard-file") return guardedCall(hook, parseInput(stdin));
  if (hook === "guard-tool") return anyCall(parseInput(stdin));
  // No helper on Codex uses this hook: its OS sandbox holds them.
  if (hook === "guard-helper") return { kind: "tool-call", tool: "read", unreadable: "Codex has no such hook" };
  const input = parseInput(stdin) ?? {};
  // Codex sends null for a session it does not save.
  const transcript = text(input.transcript_path);
  const path = transcript !== undefined ? { transcriptPath: transcript } : {};
  switch (hook) {
    case "ask":
      return questionCall(input);
    case "session-start": {
      const source = START_SOURCES.find((known) => known === input.source);
      return { kind: "start", ...(source !== undefined ? { source } : {}), ...path };
    }
    case "prompt":
      return { kind: "prompt", text: text(input.prompt) ?? "", ...path };
    case "stop": {
      const lastMessage = text(input.last_assistant_message);
      return { kind: "stop", ...(lastMessage !== undefined ? { lastMessage } : {}), ...(input.stop_hook_active === true ? { continued: true } : {}), ...path };
    }
    case "session-end": {
      // Codex always gives `other`, so an end the owner chose cannot be told apart.
      const reason = text(input.reason);
      return { kind: "session-end", byOwner: false, ...(reason !== undefined ? { reason } : {}), ...path };
    }
    default:
      // `notification` and `stop-failure` too: Codex has no such hook.
      return undefined;
  }
}

/** The hook event whose additionalContext Codex reads, per Klyro hook. */
const CONTEXT_EVENTS: ReadonlyMap<string, string> = new Map([
  ["session-start", "SessionStart"],
  ["prompt", "UserPromptSubmit"],
]);

/**
 * Only keys Codex knows: with any other it marks the hook as failed and lets
 * the call run. It drops a refusal whose reason is blank in the same way.
 */
function reply(hook: string, answer: HookReply): string {
  switch (answer.kind) {
    case "none":
      return "";
    case "deny": {
      const reason = answer.reason.trim() === "" ? "this call is refused." : answer.reason;
      return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Klyro: ${reason}` } });
    }
    case "go-on":
      return hook === "stop" ? JSON.stringify({ decision: "block", reason: answer.reason }) : "";
    case "context": {
      const hookEventName = CONTEXT_EVENTS.get(hook);
      return hookEventName === undefined ? "" : JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: answer.text } });
    }
  }
}

/** Codex CLI's hook adapter. Hook entry points get it from src/runtimes/hook-adapters.ts, never from runtimes/index.js, which loads the config. */
export const CODEX_HOOKS: HookAdapter = { event, reply };
