import type { ApiErrorWord } from "../sessions/api-errors.js";

/**
 * The AI runtime seam (SPEC "AI runtime"): what runs every session, helper
 * agent and one-shot model call. Claude Code is the only kind; each later
 * piece of Claude Code coupling moves behind `AgentRuntime` one operation at
 * a time, so this file names only what every runtime is today.
 */

import type { Runner } from "../exec.js";

/** The runtime kinds Klyro has, as a `runtimes.<id>.kind` names them. */
export const RUNTIME_KINDS = ["claude-code"] as const;
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

/** The id that always resolves, with or without a `runtimes` entry of its own, and the default runtime. */
export const DEFAULT_RUNTIME_ID = "claude-code";

/** What a runtime can do, as SPEC "AI runtime" lists it; a missing one changes what Klyro lets a role do on it. */
export const RUNTIME_CAPABILITIES = [
  "file-deny-rules",
  "pre-tool-hook",
  "os-sandbox",
  "resume",
  "transcripts-with-usage",
  "helper-agents",
  "auto-compact",
  "remote-control",
  "tool-limits",
] as const;
export type RuntimeCapability = (typeof RUNTIME_CAPABILITIES)[number];

/** The models and effort levels a runtime offers (SPEC "AI runtime": list its models and effort levels). */
export interface RuntimeCatalog {
  /** The model names a helper agent may use, and the ones the pages offer. */
  readonly models: readonly string[];
  /** True when a session role or one-shot call may also name a model outside `models`, such as a full model id. */
  readonly acceptsOtherModels: boolean;
  /** The effort levels it takes; empty when it has no effort setting. */
  readonly effortLevels: readonly string[];
}

/** One configured runtime: a kind under an id, with its settings resolved. */
export interface AgentRuntime extends RuntimeCommandLines {
  /** The id config names it by, such as `claude-code`. */
  readonly id: string;
  readonly kind: RuntimeKind;
  readonly capabilities: ReadonlySet<RuntimeCapability>;
  /** The CLI it runs: a name on PATH or an absolute path. */
  readonly command: string;
  /** Reads its hook calls as Klyro's events and writes Klyro's replies in its own shape. */
  readonly hooks: HookAdapter;
  /** Its models and effort levels (src/runtimes/catalog.ts). */
  readonly catalog: RuntimeCatalog;
}

// Hook events (klyro-sh/klyro#258): what a runtime's hooks tell Klyro, and what Klyro answers, in Klyro's own words.

/** What a session needs from the person at the screen when it shows a notification. */
export type NotificationNeed = "permission" | "input" | "idle" | "other";

/** One hook call, in Klyro's words: what the session did or is about to do. */
export type HookEvent =
  | { kind: "start"; source?: "startup" | "resume" | "clear" | "compact"; transcriptPath?: string }
  | { kind: "prompt"; text: string; transcriptPath?: string }
  | { kind: "notification"; need: NotificationNeed; message?: string; transcriptPath?: string }
  | { kind: "stop"; transcriptPath?: string }
  | { kind: "stop-failure"; error: ApiErrorWord; fromHelper: boolean; transcriptPath?: string }
  | { kind: "session-end"; byOwner: boolean; reason?: string; transcriptPath?: string }
  | ToolCall;

/**
 * A tool the session is about to run, one shape per tool so each carries its
 * own input: a shell command (and whether it asks to leave the sandbox), a
 * file path (missing when the call names none), or a question.
 */
export type ToolCall = { kind: "tool-call"; cwd?: string; transcriptPath?: string } & (
  | { tool: "shell"; command: string; outsideSandbox: boolean }
  | { tool: "read" | "write"; path?: string }
  | { tool: "ask-user"; question: string }
);

/** What a hook answers: nothing, a refusal of the tool call, or context for the model. */
export type HookReply = { kind: "none" } | { kind: "deny"; reason: string } | { kind: "context"; text: string };

/** Turns a runtime's hook input into a HookEvent and a HookReply into its hook output. */
export interface HookAdapter {
  /** The event a `klyro hook <hook>` call's stdin describes; never throws. Unreadable stdin gives the event with every optional field missing, as today. */
  event(hook: string, stdin: string): HookEvent | undefined;
  /** What the hook prints for a reply; "" for `none`. */
  reply(hook: string, reply: HookReply): string;
}

// Command lines (klyro-sh/klyro#256): a session's start and resume, and the one-shot ask.

/** What a session start passes its runtime; the runtime adds its own settings (its command, and its own options). */
export interface LaunchInput {
  readonly name: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly settingsFile: string;
  readonly pluginDir: string | null;
  readonly appendSystemPrompt: string | null;
}

/** A session's argv read back (`parseLaunchArgs`): `LaunchInput`'s fields, its program and the runtime's own options. */
export interface ParsedLaunch {
  readonly program: string;
  readonly name: string;
  readonly model: string | null;
  readonly effort: string | null;
  /** Null when the argv names none; a launch record check refuses that. */
  readonly settingsFile: string | null;
  readonly pluginDir: string | null;
  readonly appendSystemPrompt: string | null;
  /** Every key of the runtime's `launchOptions()`, null when the argv leaves it out. */
  readonly options: Readonly<Record<string, string | null>>;
}

/** A one-shot ask: one prompt, no tools, no saved session. */
export interface AskInput {
  readonly prompt: string;
  readonly model: string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export type AskResult = { readonly ok: true; readonly reply: string } | { readonly ok: false; readonly error: string };

/** The command-line members every runtime has (klyro-sh/klyro#256). */
export interface RuntimeCommandLines {
  /** The command and its options, without the prompt: what the launch record stores as `argv`. */
  launchArgs(input: LaunchInput): string[];
  /** What follows the argv to pass the first prompt. */
  promptArgs(prompt: string): string[];
  /** The inverse of `launchArgs`; undefined for any argv it would not build. */
  parseLaunchArgs(argv: readonly string[]): ParsedLaunch | undefined;
  /** Only on a runtime with the `resume` capability: the argv that resumes a conversation. */
  resumeArgs?(argv: readonly string[], conversationId: string): string[];
  /** Runs one prompt to a reply. Its error names the command, the exit code and stderr's last line, never an env value. */
  ask(run: Runner, input: AskInput): Promise<AskResult>;
  /** The runtime's own settings its argv carries, as `parseLaunchArgs` returns them in `options`. */
  launchOptions(): Readonly<Record<string, string | null>>;
}
