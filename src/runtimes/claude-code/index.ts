import { resolvePaths } from "../../paths.js";
import { type AgentRuntime, RUNTIME_CAPABILITIES, type RuntimeCatalog } from "../types.js";
import { CLAUDE_INSTALL_HINT, CLAUDE_SIGN_IN_ARGS, claudeProbe } from "./probe.js";
import { claudeAsk, claudeLaunchArgs, claudeParseLaunchArgs, claudePromptArgs, claudeResumeArgs, claudeRunHelper } from "./argv.js";
import { CLAUDE_CODE_CREDENTIAL_PATHS } from "./credentials.js";
import { CLAUDE_CODE_HOOKS } from "./hooks.js";
import { CLAUDE_CODE_NAME, CLAUDE_CODE_SCREEN } from "./screen.js";
import { CLAUDE_CODE_DELIVERY, CLAUDE_CODE_NO_PLUGIN_DELIVERY } from "./plugin.js";
import { claudeTranscripts } from "./transcripts.js";
import { claudeSandboxReadiness } from "./sandbox.js";
import { renderClaudeSettings } from "./settings.js";
import { claudeWeeklyUsage } from "./status-line.js";

export { CLAUDE_CODE_INHERITED_ENV_PREFIXES } from "./argv.js";

/** Claude Code's `--permission-mode` choices. */
export const PERMISSION_MODES = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** What a `claude-code` runtime uses for a setting its config entry, and the old `sessions.*` key, leave unset. */
export const CLAUDE_CODE_DEFAULTS: { readonly command: string; readonly permissionMode: PermissionMode | null; readonly plugin: boolean } = {
  /** Claude Code's CLI, found on PATH. */
  command: "claude",
  /** Unset leaves Claude Code's own default mode. */
  permissionMode: null,
  /** Load Klyro's Claude Code plugin (rules, playbooks, guards) into every session. */
  plugin: true,
};

/** A `claude-code` runtime's settings, each resolved from its config entry (src/config.ts `runtimeEntries`). */
export interface ClaudeCodeSettings {
  readonly command: string;
  /** Passed as `--permission-mode`; null passes none. */
  readonly permissionMode: PermissionMode | null;
  /** Whether sessions load Klyro's plugin with `--plugin-dir`. */
  readonly plugin: boolean;
}

export interface ClaudeCodeRuntime extends AgentRuntime, ClaudeCodeSettings {
  readonly kind: "claude-code";
}

/** Claude Code's models and effort levels; any other model id also passes to `--model`. */
export const CLAUDE_CODE_CATALOG = {
  models: ["haiku", "sonnet", "opus", "fable"],
  acceptsOtherModels: true,
  effortLevels: ["low", "medium", "high", "xhigh", "max"],
} as const satisfies RuntimeCatalog;

/** Claude Code declares every capability but `helper-confinement`: its deny rules and the `guard-helper` hook hold a helper. */
export const CLAUDE_CODE_CAPABILITIES: ReadonlySet<(typeof RUNTIME_CAPABILITIES)[number]> = new Set(
  RUNTIME_CAPABILITIES.filter((capability) => capability !== "helper-confinement"),
);

/** What a runtime takes from its caller. */
export interface ClaudeCodeDeps {
  /** Where an ask's folder is made: the caller's state folder, else this process's, never one the environment of the ask names. */
  readonly stateDir?: string | undefined;
}

/** The `claude-code` runtime under `id`, with its resolved settings. */
export function claudeCodeRuntime(id: string, settings: ClaudeCodeSettings, { stateDir }: ClaudeCodeDeps = {}): ClaudeCodeRuntime {
  const { command, permissionMode } = settings;
  return {
    id,
    kind: "claude-code",
    capabilities: CLAUDE_CODE_CAPABILITIES,
    catalog: CLAUDE_CODE_CATALOG,
    command,
    permissionMode,
    plugin: settings.plugin,
    // Command lines (klyro-sh/klyro#256), in src/runtimes/claude-code/argv.ts.
    launchArgs: (input) => claudeLaunchArgs(command, permissionMode, input),
    promptArgs: claudePromptArgs,
    parseLaunchArgs: claudeParseLaunchArgs,
    resumeArgs: claudeResumeArgs,
    ask: (run, input) => claudeAsk(command, run, input, stateDir ?? resolvePaths().stateDir),
    runHelper: claudeRunHelper,
    launchOptions: () => ({ permissionMode }),
    // Hook events (klyro-sh/klyro#258), in src/runtimes/claude-code/hooks.ts.
    hooks: CLAUDE_CODE_HOOKS,
    // klyro-sh/klyro#257: the screen reader and the name owner texts use.
    displayName: CLAUDE_CODE_NAME,
    screen: CLAUDE_CODE_SCREEN,
    // Delivery (klyro-sh/klyro#261), in src/runtimes/claude-code/plugin.ts: with `plugin: false` a session loads no plugin.
    delivery: settings.plugin ? CLAUDE_CODE_DELIVERY : CLAUDE_CODE_NO_PLUGIN_DELIVERY,
    // klyro-sh/klyro#259: its transcripts, in src/runtimes/claude-code/transcripts.ts.
    transcripts: claudeTranscripts,
    // klyro-sh/klyro#1241: the weekly usage its sessions report, in src/runtimes/claude-code/status-line.ts.
    weeklyUsage: claudeWeeklyUsage,
    // Session security (klyro-sh/klyro#260), in src/runtimes/claude-code/settings.ts and sandbox.ts.
    security: {
      credentialPaths: CLAUDE_CODE_CREDENTIAL_PATHS,
      render: renderClaudeSettings,
      egressProxy: true,
      sandboxReadiness: (platform, run) => claudeSandboxReadiness(platform, run, command),
    },
    // Probe (klyro-sh/klyro#263), in src/runtimes/claude-code/probe.ts.
    installHint: CLAUDE_INSTALL_HINT,
    signInArgs: CLAUDE_SIGN_IN_ARGS,
    probe: (run) => claudeProbe(command, run),
    mcpAddArgv: (server) => [command, "mcp", "add", "--transport", "stdio", "--scope", "user", "klyro", "--", ...server],
    mcpAddHttpArgv: (url) => [CLAUDE_CODE_DEFAULTS.command, "mcp", "add", "--transport", "http", "--scope", "user", "klyro", url],
  };
}
