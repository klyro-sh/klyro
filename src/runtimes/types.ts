import type { ApiErrorWord } from "../sessions/api-errors.js";

/**
 * The AI runtime seam (SPEC "AI runtime"): what runs every session, helper
 * agent and one-shot model call. Claude Code is the default kind; each later
 * piece of Claude Code coupling moves behind `AgentRuntime` one operation at
 * a time, so this file names only what every runtime is today.
 */

import type { Runner } from "../exec.js";
import type { Env, KlyroPaths } from "../paths.js";
import type { SandboxSupport } from "../sessions/os-sandbox.js";
import type { RuntimeKind, SessionRole, StartedRole } from "./choices.js";
import type { RemoteControl } from "../web/shared.js";

export { DEFAULT_RUNTIME_ID, RUNTIME_KINDS, type RuntimeKind } from "./choices.js";

/**
 * What a runtime can do, as SPEC "AI runtime" lists it; a missing one changes
 * what Klyro lets a role do on it. `helper-confinement` is the one Claude Code
 * lacks: its helpers are held by deny rules and a hook instead.
 */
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
  "helper-confinement",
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
export interface AgentRuntime extends RuntimeCommandLines, RuntimeReadiness {
  /** The id config names it by, such as `claude-code`. */
  readonly id: string;
  readonly kind: RuntimeKind;
  readonly capabilities: ReadonlySet<RuntimeCapability>;
  /** The session roles Klyro can confine on it, whatever its capabilities; without this member, every one in `SESSION_ROLES`. */
  readonly sessionRoles?: readonly SessionRole[];
  /** The model on this machine that this configured runtime asks in place of its provider, and the context its server gives it. It runs no other model. A null `signInArgs` does not say so. */
  readonly runsLocalModel?: { readonly model: string; readonly contextTokens: number };
  /** Why a worker here is only a preview, as words that follow "it is a preview"; one then starts only with `sessions.worker.allowPreviewRuntime` on. */
  readonly workerPreview?: string;
  /** The CLI it runs: a name on PATH or an absolute path. */
  readonly command: string;
  /** Reads its hook calls as Klyro's events and writes Klyro's replies in its own shape. */
  readonly hooks: HookAdapter;
  /** Its models and effort levels (src/runtimes/catalog.ts). */
  readonly catalog: RuntimeCatalog;
  // klyro-sh/klyro#257: the screen reader and the name owner texts use.
  /** The name owner texts call it by, such as `Claude Code`. */
  readonly displayName: string;
  /** Reads a session's state off its terminal screen, and the folder-trust prompt. */
  readonly screen: ScreenReader;
  /** How a session gets the role's rules, skill, the owner's additions and the helper agents (klyro-sh/klyro#261). */
  readonly delivery: RuntimeDelivery;
  // klyro-sh/klyro#259: where its transcripts are and what Klyro reads from them.
  /** Its transcripts, read from `env` and `home`; a runtime without one reports its spend as unknown, never as zero. */
  transcripts?(env: Env, home: string): TranscriptSource;
  /** How much of the account's weekly usage is spent, as its sessions last reported it to `stateDir`; undefined when that is not known at `now`. */
  weeklyUsage?(stateDir: string, now: number): Promise<WeeklyUsage | undefined>;
  /** Renders Klyro's session security policy in its own settings, and says whether it can sandbox here. */
  readonly security: RuntimeSecurity;
  // klyro-sh/klyro#640: what a session needs beside its command line and settings file.
  /**
   * The variables its sessions need, beside Klyro's own. They are stored in
   * the launch record, so they may hold no secret. A later check compares them
   * with that record, so the value is the same for the same `stateDir`,
   * whatever a start created there. A name that starts with `KLYRO_`, or is
   * `PATH`, `HOME` or `COMPOSE_PROJECT_NAME`, makes the start throw, and so
   * does one that is not letters, digits and `_`, or that starts with a digit.
   */
  sessionEnv?(stateDir: string): Readonly<Record<string, string>>;
  /**
   * Writes what a session reads at its start, right before each start, resume
   * and restart. It throws with a text for the owner when the session may not
   * start; each warning is shown to the owner and stops nothing.
   */
  prepareSession?(input: SessionPrepareInput): Promise<{ readonly warnings: readonly string[] }>;
}

/** The weekly usage of a runtime's account; both times are epoch milliseconds. */
export interface WeeklyUsage {
  /** 0 or more, as the runtime reports it: one above 100 is not cut. */
  readonly usedPercent: number;
  /** When the week ends and the count starts again. */
  readonly resetsAt: number;
  /** When a session last reported this percentage or a higher one. */
  readonly at: number;
}

/** What `prepareSession` gets. On a resume and a restart it comes only from checked bytes. */
export interface SessionPrepareInput {
  /** The launch command line without the prompt, never a resumed one. */
  readonly argv: readonly string[];
  readonly role: StartedRole;
  readonly cwd: string;
  /** The parsed settings file (`RuntimeSecurity.render`). */
  readonly settings: Record<string, unknown>;
  readonly stateDir: string;
  /** The owner's home folder. */
  readonly home: string;
  /** The `PATH` tmux gives the session; undefined when Klyro's own environment has none. */
  readonly path: string | undefined;
  /** Klyro's Node binary, undefined where the service has none. */
  readonly node: string | undefined;
  /** Klyro's `dist/bin.js`, undefined where the service has none. */
  readonly bin: string | undefined;
}

// Transcripts (klyro-sh/klyro#259): a runtime's own session records, as Klyro reads them.

/** One transcript file in a project folder. */
export interface TranscriptFile {
  readonly file: string;
  /** The id of the session that wrote it, or that started the helper that did. */
  readonly session: string;
  /** Written by a helper agent the session started. */
  readonly helper: boolean;
}

/** What one parsed transcript line gives a consumer, and nothing more. */
export interface UsageLine {
  /** The line's timestamp, when it parses. */
  readonly at?: number;
  readonly cwd?: string;
  readonly requestId?: string;
  readonly messageId?: string;
  /** The raw line's length. */
  readonly length: number;
  /** Only on a model reply with a usage record; each field a safe non-negative integer, else 0. */
  readonly usage?: {
    readonly input: number;
    readonly cacheCreation: number;
    /** The part of `cacheCreation` kept for 1 hour, never more than it; absent when there is none. */
    readonly cacheCreation1h?: number;
    readonly cacheRead: number;
    readonly output: number;
  };
  /** The model that wrote the reply, only with `usage`; at most 60 characters of `A-Z a-z 0-9 . _ : / @ - ?`, so a report prints it as is. */
  readonly model?: string;
  /** Only on the record of a compaction, which then also has `at`: its own id, for comparing and never printed, and the context in tokens when it began, when the record says so. */
  readonly compaction?: { readonly id: string; readonly before?: number };
}

/** What a model's tokens weigh in units of its own uncached input token. */
export interface TokenWeights {
  /** A token written to the cache for 5 minutes. */
  readonly cacheWrite5m: number;
  /** A token written to the cache for 1 hour. */
  readonly cacheWrite1h: number;
  readonly cacheRead: number;
  readonly output: number;
}

/** The weights a runtime's transcripts are read with. */
export interface TokenWeightList {
  /** Whose price list the ratios are from, and its date, as a report names it. */
  readonly priceList: string;
  /** The weights of a model as `UsageLine` names it, or undefined when they are not known. */
  of(model: string): TokenWeights | undefined;
}

/** Where a runtime keeps its transcripts, and how Klyro reads them. */
interface TranscriptReads {
  /** The folder, for messages. */
  readonly location: string;
  /** The project folders, or why they cannot be listed. */
  folders(): Promise<{ readonly names: readonly string[] } | { readonly unavailable: string }>;
  /** The folder name a session working in `path` writes to. */
  folderOf(path: string): string;
  /** A folder's transcripts, the session's own and its helpers'. A folder that cannot be listed counts as empty; `onError` hears why. */
  list(folder: string, onError?: (error: unknown) => void): Promise<TranscriptFile[]>;
  /** Every line of a transcript's text that parses as a JSON object, in order. */
  usageLines(text: string): UsageLine[];
  /** Set when `usageLines` gives compactions; without it a report shows them as unknown, never 0. */
  readonly reportsCompactions?: true;
  /** What a reader of the compactions must know about their spend, as a sentence for a report. */
  readonly compactionNote?: string;
  /** What its models' tokens weigh; without it a report shows their weighted spend as unknown. */
  readonly tokenWeights?: TokenWeightList;
  /** A helper transcript's agent type, cut and escaped for a Markdown table. */
  helperType(file: string): Promise<string | undefined>;
  /** When the session last did work, in its own transcript or its helpers'. */
  lastWorkAt(transcriptPath: string): Promise<number | undefined>;
  /** Whether any transcript in the folders of `paths` changed after `since`. */
  writtenAfter(paths: readonly string[], since: number): Promise<boolean>;
  /** The id of the conversation in `path` that a session working in `cwd` may resume, or why not. */
  conversation(path: string, cwd: string): Promise<{ readonly fail: string } | { readonly id: string }>;
}

/** The counts of a session's background shells. */
interface ShellCounts {
  /**
   * How many background shells the session started at or after `since` that
   * have not ended yet: the runtime resumes the turn when each ends. 0 when
   * that cannot be read.
   */
  backgroundShells(transcriptPath: string, since: number): Promise<number>;
  /** The same count, or undefined when it cannot be read, for a caller that must not take that for none. */
  openBackgroundShells(transcriptPath: string, since: number): Promise<number | undefined>;
}

/** A runtime's transcripts. One without background shells leaves out both counts; the type refuses one without the other. */
export type TranscriptSource = TranscriptReads & (ShellCounts | { readonly [K in keyof ShellCounts]?: undefined });

// Session security (klyro-sh/klyro#260): what a session may read, write, run and reach, in Klyro's own words.

/**
 * One deny rule. A `path` is home-relative (`~/a`, `~/a/**`) or absolute
 * with exactly one leading `/` and no trailing `/` (`/a/b`, `/a/b/**`). A
 * command `pattern` uses `*` for any text, as `EXCLUDED_COMMANDS` does. A
 * `reach` rule takes away the runtime's own tools that leave the machine and
 * that no sandbox holds: those that read the `web`, or every MCP server and
 * connector. Only a track author gets one, and `render` throws on one the
 * runtime cannot hold, naming `reach`.
 */
export type DenyRule =
  | { readonly kind: "read" | "edit"; readonly path: string }
  | { readonly kind: "command"; readonly pattern: string }
  | { readonly kind: "reach"; readonly what: "web" | "connectors" };

/** What a session's OS sandbox lets its shell commands do: a worker gets one, and a track author always. */
export interface SandboxPolicy {
  /** Folders sandboxed commands may write beyond the working directory and temp. */
  readonly writable: readonly string[];
  /** The only hosts sandboxed commands may reach. */
  readonly allowedHosts: readonly string[];
  /** Commands that run outside the sandbox, only as their own command. */
  readonly outsideCommands: readonly string[];
  /** The session refuses to start when the sandbox cannot run. */
  readonly failIfUnavailable: boolean;
  /** The port of the session's egress proxy on 127.0.0.1; set only for a worker on a runtime with `egressProxy`, while `sessions.network.egressProxy` is on. */
  readonly egressPort?: number;
}

/**
 * An address Klyro's own MCP endpoint may have: every path on `localhost` at
 * `port`, or `path` on any host under `domain`, at any port.
 */
export type McpAddress = { readonly kind: "localhost"; readonly port: number } | { readonly kind: "domain"; readonly domain: string; readonly path: string };

/** Klyro's security policy for one session (src/sessions/sandbox.ts builds it); each runtime renders it in its own settings. */
export interface SecurityPolicy {
  readonly role: SessionRole;
  /** `sessions.<role>.autoCompactPercent`; null leaves the runtime's own threshold. */
  readonly autoCompactPercent: number | null;
  /** `sessions.<role>.remoteControl`; "owner" leaves the owner's own setting. */
  readonly remoteControl: RemoteControl;
  /**
   * Klyro's own MCP addresses. No session loads an MCP server at one, with or
   * without `rules`: a session uses the `klyro` command, so what it writes
   * carries its own name. The endpoint is in src/web/mcp.ts.
   */
  readonly ownMcpAddresses: readonly McpAddress[];
  /** Null when `sessions.sandbox.enabled` is off or there is no sandbox host; otherwise every deny rule, in order. */
  readonly rules: readonly DenyRule[] | null;
  /** Null unless the worker's OS sandbox is on, and never null for a track author; never set while `rules` is null (a renderer refuses that). */
  readonly sandbox: SandboxPolicy | null;
}

/** How a runtime enforces a SecurityPolicy. */
export interface RuntimeSecurity {
  /**
   * The runtime's own credential files, home-relative (`~/x`). It mirrors the
   * kind's entry in `CREDENTIALS_BY_KIND` (src/runtimes/credentials.ts), which
   * is what the deny rules and `klyro check report` read, through
   * `CREDENTIAL_PATHS`, for every session whatever its runtime; nothing
   * enforces from this field. test/security-policy.test.ts fails when an entry
   * here is missing from `CREDENTIAL_PATHS`.
   */
  readonly credentialPaths: readonly string[];
  /** The settings the runtime is started with. */
  render(policy: SecurityPolicy): Record<string, unknown>;
  /** Set where the sandbox holds the deny rules too: no worker starts without it, whatever `sessions.sandbox.whenUnavailable` says. */
  readonly sandboxRequired?: boolean;
  /**
   * The folders of `writable`, as written, that a session here cannot write to
   * although the policy opens them; `home` is what `~/` means. Left out where
   * the sandbox opens every one.
   */
  closedFolders?(writable: readonly string[], home: string): readonly string[];
  /** Set where the runtime can send its sandbox's network to a proxy on a local port. Without it, `render` throws on a policy with `egressPort`. */
  readonly egressProxy?: true;
  /**
   * Whether this runtime can get the OS sandbox here. One that runs a model on
   * this machine then also tries, only once the sandbox passed, whether that
   * server can do a worker's work, and names it as the `cause` when it cannot:
   * a start, a restore and doctor all ask here, and a no stops the start.
   */
  sandboxReadiness(platform: NodeJS.Platform, run: Runner): Promise<SandboxSupport>;
}

// Hook events (klyro-sh/klyro#258): what a runtime's hooks tell Klyro, and what Klyro answers, in Klyro's own words.

/** What a session needs from the person at the screen when it shows a notification. */
export type NotificationNeed = "permission" | "input" | "idle" | "other";

/** One hook call, in Klyro's words: what the session did or is about to do. */
export type HookEvent =
  | { kind: "start"; source?: "startup" | "resume" | "clear" | "compact"; transcriptPath?: string }
  | { kind: "prompt"; text: string; transcriptPath?: string }
  | { kind: "notification"; need: NotificationNeed; message?: string; transcriptPath?: string }
  | {
      kind: "stop";
      /** The message the turn ended on. */
      lastMessage?: string;
      /** The turn already went on once because a stop hook asked for it. */
      continued?: boolean;
      transcriptPath?: string;
    }
  | { kind: "stop-failure"; error: ApiErrorWord; fromHelper: boolean; transcriptPath?: string }
  | { kind: "session-end"; byOwner: boolean; reason?: string; transcriptPath?: string }
  | ToolCall;

/**
 * A tool the session is about to run, one shape per tool so each carries its
 * own input: a shell command (and whether it asks to leave the sandbox), a
 * file path (missing when the call names none) and a search's pattern, or a
 * question. `allowed` is a tool that needs no check here, and `unknown` one
 * that is no part of a Klyro session; only `guard-tool` gets these two.
 */
export type ToolCall = {
  kind: "tool-call";
  cwd?: string;
  transcriptPath?: string;
  /** Why the adapter could not read the call; the guard then refuses it. Claude Code's adapter sets it only for `guard-helper`. */
  unreadable?: string;
} & (
  | { tool: "shell"; command: string; outsideSandbox: boolean }
  | {
      tool: "read" | "write";
      path?: string;
      /** Further files the same call changes, as one Codex patch can. */
      morePaths?: readonly string[];
      /** A file search's name pattern. */
      pattern?: string;
    }
  | { tool: "ask-user"; question: string }
  | { tool: "allowed" }
  | { tool: "unknown" }
);

/** What a hook answers: nothing, a refusal of the tool call, context for the model, or, at a turn's end, why the turn goes on. */
export type HookReply = { kind: "none" } | { kind: "deny"; reason: string } | { kind: "context"; text: string } | { kind: "go-on"; reason: string };

/** Turns a runtime's hook input into a HookEvent and a HookReply into its hook output. */
export interface HookAdapter {
  /** The event a `klyro hook <hook>` call's stdin describes; never throws. Unreadable stdin gives the event with every optional field missing, as today. */
  event(hook: string, stdin: string): HookEvent | undefined;
  /** What the hook prints for a reply; "" for `none`. */
  reply(hook: string, reply: HookReply): string;
}

/** What a running session's screen shows at its bottom: the folder-trust prompt, another menu, or neither. */
export type ScreenState = "needs-trust" | "menu" | "running";

/** A failed turn that only the owner can help: the runtime's usage limit, or its sign-in is lost. */
export type EndedTurn = "usage-limit" | "signed-out";

/** One failed check of `trustProblems`; `text` names its letter. */
export interface TrustProblem {
  readonly check: "a" | "b" | "c" | "d" | "e" | "f" | "g";
  readonly text: string;
  /** Only on (g) when the cursor was expected on the trust option and is on `No, exit` alone. */
  readonly cursorStillOnNo?: true;
}

/** The only key names tmux's `sendNamedKey` presses, and so the only keys a runtime's trust prompt may name. */
export const NAMED_KEYS = ["Down", "Enter"] as const;
export type NamedKey = (typeof NAMED_KEYS)[number];

/** Reads a runtime's folder-trust prompt and names the keys that answer it. */
export interface TrustPromptReader {
  /**
   * Checks (d), (f) and (g) on one screen. `clone` is the clone of the
   * session's worktree, undefined for a session without one: a runtime whose
   * prompt names the repository's root compares it. A problem's text names
   * what Klyro expected, never what the screen shows.
   */
  read(screen: string, folder: string, home: string, cursorOn: "no" | "trust", clone?: string): TrustProblem[];
  /** The option that trusts the folder, as the screen shows it. */
  readonly option: string;
  /** The option that does not trust the folder, as the screen shows it. */
  readonly noOption: string;
  /** The option the cursor starts on: `noOption` or `option`. */
  readonly startsOn: "no" | "trust";
  /** The project settings the runtime may load from a trusted folder, as paths below it, in the order the owner's question names them. */
  readonly projectConfig: readonly string[];
  /** The keys answerTrust presses: one to move the cursor to `option`, not pressed when the cursor starts there, and one to confirm. */
  readonly keys: { readonly toTrust: NamedKey; readonly confirm: NamedKey };
}

/** A runtime's screen reader with the name owner texts give it, as one pair so both come from one runtime. */
export interface RuntimeScreen {
  readonly reader: ScreenReader;
  /** Such as `Claude Code`: the runtime's `displayName`. */
  readonly runtimeName: string;
  readonly kind: RuntimeKind;
}

/** Reads a runtime's terminal screen: pure text checks, no tmux and no files. */
export interface ScreenReader {
  /** What the bottom of a plain or styled screen shows. */
  state(screen: string): ScreenState;
  /** The option numbers of the menu at the bottom of the screen, or none. */
  menuOptions(screen: string): number[];
  /**
   * The text typed and not sent in the input box (styled screen); never stored, shown or sent.
   * Returns undefined when the input box holds nothing typed, and when the reader is sure
   * no input box can hold typed text on this screen. A reader that cannot tell returns a
   * non-empty string, so every guarded path holds back. The claude-code reader returns
   * undefined when it finds no box: Claude Code always draws the box on a running session
   * (see `typedPromptText` in src/runtimes/claude-code/screen.ts).
   */
  typedText(screen: string): string | undefined;
  /**
   * Whether the input box was found on this screen (styled or plain), whatever it holds.
   * `typedText` cannot say: it may return undefined with no box. A reader that cannot tell returns false.
   */
  boxFound(screen: string): boolean;
  /** Whether the input box shows a menu, not typed text. */
  boxShowsMenu(screen: string): boolean;
  /** The screen for `klyro session peek`, with hidden text in the input box left out. */
  peek(screen: string): string;
  /** Whether the bottom of the screen shows the runtime's permission dialog. */
  permissionPrompt(bottom: string): boolean;
  /** Whether the screen's last lines show the runtime's usage limit. */
  usageLimit(tail: string): boolean;
  /** Whether the screen's last lines show the runtime asking for a compaction. */
  compactAsk(tail: string): boolean;
  /** Whether one line is the runtime's busy status line, which changes while nothing happens. */
  statusLine(line: string): boolean;
  /**
   * Why Klyro may not type this message, for a runtime that takes some texts as
   * commands of its own; undefined when it may. The text never quotes the message.
   * For a reader with this member `send` also types only into an empty input box.
   */
  messageProblem?(text: string): string | undefined;
  /**
   * How the last turn ended, read from the screen's last lines, for a runtime that
   * runs no hook when a turn fails; undefined when they show neither. A reader
   * with this member answers for `usageLimit` in the stall watchdog.
   */
  endedTurn?(tail: string): EndedTurn | undefined;
  readonly trust: TrustPromptReader;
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
  /**
   * The session gets only the tools its runtime names for a confined one, and
   * nothing of the owner's or of a repository's own setup. `confinedRole`
   * (capabilities.ts) says for which role; a runtime that cannot do it throws,
   * with the role in the message.
   */
  readonly confined: boolean;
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
  readonly confined: boolean;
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

/** The tokens one call used, with the meaning `Spend` has in src/token-cost.ts. */
export interface AskSpend {
  /** Input tokens read for the first time, those written to the cache included. */
  readonly newInput: number;
  readonly cachedInput: number;
  readonly output: number;
}

/** `spent` is absent when the runtime did not say what the call used; it is never zeros in place of that. `runHelper` leaves it out. */
export type AskResult =
  | { readonly ok: true; readonly reply: string; readonly spent?: AskSpend }
  | { readonly ok: false; readonly error: string; readonly spent?: AskSpend };

/** One helper agent run as its own process (`klyro helper`, src/helper.ts): one prompt to one reply, with the helper's own tools. */
export interface HelperInput {
  /** The file to start: the runtime's command as src/runtime-command.ts found it, outside every folder a session can write. */
  readonly command: string;
  /** The helper's prompt: its file without the frontmatter, then the owner's additions. */
  readonly system: string;
  /** Passed on standard input, never on the command line. */
  readonly prompt: string;
  readonly model: string | null;
  /** The only tools the helper gets. A runtime with `helper-confinement` may give it its own way to read instead, and ignores this, `settingsFile` and `pluginDir`. */
  readonly tools: readonly string[];
  /** The calling session's settings file: its deny rules. */
  readonly settingsFile: string;
  /** The helper plugin, which holds the `guard-helper` hook and nothing else. */
  readonly pluginDir: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** Kills the run when it aborts. */
  readonly signal: AbortSignal;
}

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
  /**
   * Runs one prompt to a reply. Its error names the command, the exit code and
   * the last line of what the program said, never an env value of 8 or more
   * characters (src/runtimes/ask-error.ts).
   */
  ask(run: Runner, input: AskInput): Promise<AskResult>;
  /** Only on a runtime that can run a helper agent as its own process, and always with `helper-confinement`. Its error names what `ask`'s does, never an env value. */
  runHelper?(run: Runner, input: HelperInput): Promise<AskResult>;
  /** The runtime's own settings its argv carries, as `parseLaunchArgs` returns them in `options`. */
  launchOptions(): Readonly<Record<string, string | null>>;
}

// Delivery (klyro-sh/klyro#261): the role's rules, skill, additions and helper agents.

/**
 * One shipped helper agent as a delivery reads it; `AgentFile` in src/roles.ts
 * is this type. Declared here so no runtime module imports roles.ts, which
 * loads the config: the guard path reaches this file through
 * src/runtimes/claude-code/hooks.ts.
 */
export interface DeliveryAgent {
  readonly name: string;
  /** Its file name in `agents/`. */
  readonly file: string;
  readonly model?: string;
  readonly tools?: string;
  readonly text: string;
}

/** What the owner changes for one helper agent; `AgentOverride` in src/roles.ts is this type. */
export interface DeliveryOverride {
  readonly model?: string;
  readonly additions?: string;
}

/** What a delivery reads: the shipped plugin, where generated copies go, the CLI they run, each helper agent's change, and the ones left out. */
export interface DeliveryInput {
  /** The shipped plugin in the clone. */
  readonly pluginDir: string;
  readonly stateDir: string;
  /** The CLI the plugin's hooks and `klyro` shim run: the clone's dist/bin.js. */
  readonly bin: string;
  /** The shipped helper agents (`readAgents`). */
  readonly agents: readonly DeliveryAgent[];
  /** Each helper agent's model and additions (`agentOverrides`), by name. */
  readonly overrides: ReadonlyMap<string, DeliveryOverride>;
  /** The helper agents, by name, the session does not get: they run on another runtime, through `klyro helper` (`routedHelpers`). */
  readonly leaveOut: readonly string[];
}

/** How a runtime delivers a role's rules and helpers to a session (SPEC "AI runtime": deliver the role's rules). */
export interface RuntimeDelivery {
  /** The file under `plugin/rules/` appended to the shared rules for this runtime, or null. */
  readonly rulesAppendix: string | null;
  /** True for a runtime that loads no skills: its start context holds the role's whole playbook, and a worker's first prompt points there. */
  readonly playbookInText?: true;
  /**
   * What a session would load, writing nothing; `generated` when that is a copy Klyro builds.
   * `input` is called only when the delivery needs it: a runtime that loads no
   * plugin returns `{ pluginDir: null }` without reading helper agents or additions.
   */
  plan(input: () => Promise<DeliveryInput>): Promise<{ pluginDir: string | null; generated: boolean }>;
  /** Builds what a new session loads, calling `input` as `plan` does. `inUse` lists generated folders a running session still uses; `now` is in ms. */
  prepare(
    input: () => Promise<DeliveryInput>,
    options: { readonly inUse: readonly string[]; readonly now: number },
  ): Promise<{ pluginDir: string | null }>;
}

// Probe (klyro-sh/klyro#263): whether the CLI is installed, new enough and signed in, and the MCP client hookup.

/** Runs a program with its output captured, without a shell; code 127 means it was not found. Doctor's `Runner` and the wizard's `run` both fit it. */
export type ProbeRun = (program: string, args: readonly string[], options?: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string }) => Promise<{ code: number; stdout: string; stderr: string }>;

/** What a probe read from the runtime's CLI: only parsed values, never the CLI's own text. */
export interface RuntimeProbe {
  readonly installed: boolean;
  /** The parsed `x.y.z`, such as `2.1.350`; null when it cannot be parsed. */
  readonly version: string | null;
  /** The version Klyro needs, such as `2.1.314 or newer`; null when it needs none. */
  readonly requirement: string | null;
  /** Null when the version cannot be read; true for a runtime that needs none. */
  readonly versionOk: boolean | null;
  /** Null when the CLI cannot say, and for a runtime with no sign-in (`signInArgs` null). */
  readonly signedIn: boolean | null;
  /** Why an installed runtime cannot answer now, such as a local model server that is not running; Klyro's own words. */
  readonly problem?: string;
  /** What the owner may want to know of one that can; Klyro's own words. */
  readonly note?: string;
}

/** What `klyro doctor` shows for the isolation of a runtime's one-shot asks or helpers: `warn` when it holds but the setup leaves something open. */
export interface AskIsolation {
  readonly status: "ok" | "warn" | "fail";
  readonly detail: string;
}

/**
 * Whether the sign-in of a runtime's sessions is there: null when Klyro cannot
 * tell, with the code of the error or what is wrong. `command` signs them in,
 * ready to paste into a shell and safe to print.
 */
export type SessionSignIn = { readonly command: string } & ({ readonly signedIn: boolean } | { readonly signedIn: null; readonly code: string });

/** The probe members every runtime has (klyro-sh/klyro#263). */
export interface RuntimeReadiness {
  /** Where to get it, for a runtime that is not installed. */
  readonly installHint: string;
  /** What follows `command` to sign in, run on the owner's terminal; null for a runtime with no sign-in. */
  readonly signInArgs: readonly string[] | null;
  /** Reads whether the CLI is installed, new enough and signed in. Never throws on what the CLI prints. */
  probe(run: ProbeRun): Promise<RuntimeProbe>;
  /**
   * Only on a runtime whose sessions sign in elsewhere than `probe` looks.
   * Without it, they are signed in as the probe says. It reads no file, runs
   * no program and changes nothing. Never throws.
   */
  sessionSignIn?(stateDir: string): Promise<SessionSignIn>;
  /**
   * Only with `sessionSignIn`: where that sign-in is made with `signInArgs`,
   * the variables that lead the program there and the folder it needs. It
   * looks at nothing below the state folder and makes nothing.
   */
  sessionSignInPlace?(stateDir: string): { readonly env: Readonly<Record<string, string>>; readonly folder: string };
  /**
   * Only on a runtime whose own sign-in a variable moves: throws a `Refusal`
   * when none may be made from `env`, and otherwise returns what the owner
   * should know before they sign in, or undefined for nothing.
   */
  refuseOrNoteOwnSignIn?(env: Env, stateDir: string): string | undefined;
  /** The oldest version its sessions run on, as `x.y.z`, where they need a newer one than the probe asks for. */
  readonly minSessionVersion?: string;
  /**
   * Only on a runtime whose one-shot asks rely on an isolation of its own:
   * whether it holds here, for `klyro doctor` while the runtime is in use.
   * `env` is the environment doctor runs in. Never throws.
   */
  askIsolation?(run: Runner, env: Env, paths: KlyroPaths): Promise<AskIsolation>;
  /**
   * Only on a runtime with `helper-confinement`: whether the check `runHelper`
   * makes before each run passes here, for `klyro doctor` while a helper is
   * bound to the runtime. `env` is the environment doctor runs in. Never throws.
   */
  helperIsolation?(run: Runner, env: Env, paths: KlyroPaths): Promise<AskIsolation>;
  /** Only on a runtime that is an MCP client: the argv that connects it to the MCP server `server` starts. */
  mcpAddArgv?(server: readonly string[]): readonly string[];
  /** On the same runtimes: the argv that connects it, on another device, to the MCP server at `url`. It starts the kind's default command, since a configured path is this machine's. */
  mcpAddHttpArgv?(url: string): readonly string[];
}
