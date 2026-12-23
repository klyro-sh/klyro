import { API_ERROR_WORDS, type ApiErrorWord } from "../../sessions/api-errors.js";
import type { HookAdapter, HookEvent, HookReply, NotificationNeed, ToolCall } from "../types.js";

/**
 * Claude Code's hooks, read and written in one place (SPEC "AI runtime": "Turn
 * its events into activity events" and "Apply a guard decision before a tool
 * runs"). Klyro's plugin runs `klyro hook <name>` for each of Claude Code's
 * hook events, with the event's JSON on stdin.
 *
 * The guard loads this file on every tool call, so it imports only the
 * runtime's types and Klyro's API error words: no config, no CLI. A config
 * that fails to load must not crash the guard, which would let the call run.
 */

/** Claude Code's Notification `notification_type` values, and what each needs. Also reads records written before #258. */
export const CLAUDE_NOTIFICATION_NEEDS: Readonly<Record<string, NotificationNeed>> = {
  permission_prompt: "permission",
  elicitation_dialog: "input",
  elicitation_url_dialog: "input",
  agent_needs_input: "input",
  idle_prompt: "idle",
};

/** Claude Code's SessionEnd reasons that mean the owner ended the session on purpose. */
export const CLAUDE_OWNER_END_REASONS: ReadonlySet<string> = new Set(["prompt_input_exit", "logout"]);

/** The SessionStart sources Claude Code sends; any other value is dropped. */
const START_SOURCES = ["startup", "resume", "clear", "compact"] as const;

/** Claude Code's StopFailure `error` as one of Klyro's words: `unknown` when it is missing, `other` when Klyro does not know it. */
export function claudeApiError(error: unknown): ApiErrorWord {
  if (typeof error !== "string") return "unknown";
  return API_ERROR_WORDS.find((word) => word === error) ?? "other";
}

/** The hook's stdin as an object; anything unreadable counts as empty, so a hook never breaks a session. */
function parseInput(stdin: string): Readonly<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(stdin);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** The first question's text of an AskUserQuestion call. */
function firstQuestion(questions: unknown): string {
  if (!Array.isArray(questions)) return "";
  const text: unknown = asRecord(questions[0]).question;
  return typeof text === "string" ? text : "";
}

/**
 * A helper's Read, Grep or Glob call. Unlike the other hooks, input that does
 * not say what the call reads is marked `unreadable`, so the guard refuses it.
 */
function helperCall(stdin: string): Extract<ToolCall, { tool: "read" | "write" }> {
  const unreadable = (why: string) => ({ kind: "tool-call", tool: "read", unreadable: why }) as const;
  let input: unknown;
  try {
    input = JSON.parse(stdin);
  } catch {
    return unreadable("its input is not JSON");
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return unreadable("its input is not a JSON object");
  const { tool_name: name, tool_input } = input as Record<string, unknown>;
  const given = asRecord(tool_input);
  if (name === "Read") {
    const path = text(given.file_path);
    return path === undefined ? unreadable("a Read needs a file_path") : { kind: "tool-call", tool: "read", path };
  }
  if (name !== "Grep" && name !== "Glob") return unreadable("a helper has only Read, Grep and Glob");
  const path = text(given.path);
  if (path === undefined && Object.hasOwn(given, "path")) return unreadable("its path is not text");
  const pattern = text(given.pattern);
  if (name === "Glob" && pattern === undefined) return unreadable("a Glob needs a pattern");
  // Grep's pattern is a search text, not a path.
  return { kind: "tool-call", tool: "read", ...(path !== undefined ? { path } : {}), ...(name === "Glob" && pattern !== undefined ? { pattern } : {}) };
}

function event(hook: string, stdin: string): HookEvent | undefined {
  const input = parseInput(stdin);
  const transcript = text(input.transcript_path);
  const path = transcript !== undefined ? { transcriptPath: transcript } : {};
  const toolInput = asRecord(input.tool_input);
  const cwd = text(input.cwd);
  const tool = { ...(cwd !== undefined ? { cwd } : {}), ...path };
  switch (hook) {
    case "session-start": {
      const source = START_SOURCES.find((s) => s === input.source);
      return { kind: "start", ...(source !== undefined ? { source } : {}), ...path };
    }
    case "prompt":
      return { kind: "prompt", text: text(input.prompt) ?? "", ...path };
    case "notification": {
      const type = text(input.notification_type);
      const need = (type !== undefined && Object.hasOwn(CLAUDE_NOTIFICATION_NEEDS, type) ? CLAUDE_NOTIFICATION_NEEDS[type] : undefined) ?? "other";
      const message = text(input.message);
      return { kind: "notification", need, ...(message !== undefined ? { message } : {}), ...path };
    }
    case "stop": {
      const lastMessage = text(input.last_assistant_message);
      return { kind: "stop", ...(lastMessage !== undefined ? { lastMessage } : {}), ...(input.stop_hook_active === true ? { continued: true } : {}), ...path };
    }
    case "stop-failure":
      return { kind: "stop-failure", error: claudeApiError(input.error), fromHelper: input.agent_id !== undefined, ...path };
    case "session-end": {
      const reason = text(input.reason);
      return { kind: "session-end", byOwner: reason !== undefined && CLAUDE_OWNER_END_REASONS.has(reason), ...(reason !== undefined ? { reason } : {}), ...path };
    }
    case "guard-bash":
      return {
        kind: "tool-call",
        tool: "shell",
        command: text(toolInput.command) ?? "",
        outsideSandbox: toolInput.dangerouslyDisableSandbox === true,
        ...tool,
      };
    case "guard-file": {
      // A non-string file_path hides notebook_path, as the guard always read it.
      const target = text(toolInput.file_path ?? toolInput.notebook_path);
      return { kind: "tool-call", tool: input.tool_name === "Read" ? "read" : "write", ...(target !== undefined ? { path: target } : {}), ...tool };
    }
    case "guard-helper":
      return { ...helperCall(stdin), ...tool };
    case "ask":
      return { kind: "tool-call", tool: "ask-user", question: firstQuestion(toolInput.questions), ...tool };
    default:
      return undefined;
  }
}

/** The hook event whose additionalContext Claude Code reads, per Klyro hook. */
const CONTEXT_EVENTS: Readonly<Record<string, string>> = { "session-start": "SessionStart", prompt: "UserPromptSubmit" };

function reply(hook: string, answer: HookReply): string {
  switch (answer.kind) {
    case "none":
      return "";
    case "deny":
      return JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Klyro: ${answer.reason}` },
      });
    case "go-on":
      return hook === "stop" ? JSON.stringify({ decision: "block", reason: answer.reason }) : "";
    case "context": {
      const hookEventName = Object.hasOwn(CONTEXT_EVENTS, hook) ? CONTEXT_EVENTS[hook] : undefined;
      return hookEventName === undefined ? "" : JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: answer.text } });
    }
  }
}

/** Claude Code's hook adapter. Hook entry points import it from this file, never from runtimes/index.js, which loads the config. */
export const CLAUDE_CODE_HOOKS: HookAdapter = { event, reply };
