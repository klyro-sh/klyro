import type { Runner } from "../../exec.js";
import { RunFolderError, withRunFolder } from "../../run-folder.js";
import { exitError, startError } from "../ask-error.js";
import type { AskInput, AskResult, HelperInput, LaunchInput, ParsedLaunch } from "../types.js";
import { readClaudeResult } from "./result.js";

/**
 * Claude Code's command lines: a session's start and resume, and the one-shot
 * ask. The only place outside this folder's index that knows Claude Code's
 * flags; the session service, restore, the launch-record check and the blind
 * pick ask the runtime for them.
 */

/** The flags `launchArgs` passes, in its order. */
const LAUNCH_FLAGS = ["--name", "--model", "--effort", "--permission-mode", "--plugin-dir", "--settings", "--append-system-prompt"] as const;
type LaunchFlag = (typeof LAUNCH_FLAGS)[number];

/** The built-in tools a confined session gets. A tool that a later Claude Code adds is not among them. */
export const CONFINED_TOOLS: readonly string[] = ["Bash", "Read", "Edit", "Write", "Grep", "Glob", "Skill"];

/** What a confined session's command line has right after its name: those tools, no settings source but `--settings`, and no MCP server. */
const CONFINED_ARGS: readonly string[] = ["--tools", CONFINED_TOOLS.join(","), "--setting-sources", "", "--strict-mcp-config"];
/** Where they stand: after the program, `--name` and the name. */
const CONFINED_AT = 3;

/** Variable-name prefixes a session must not inherit from Klyro's own environment: Claude Code's own markers. */
export const CLAUDE_CODE_INHERITED_ENV_PREFIXES: readonly string[] = ["CLAUDE"];

/** A session's command and options, without the prompt: what the launch record stores as `argv`. */
export function claudeLaunchArgs(command: string, permissionMode: string | null, input: LaunchInput): string[] {
  return [
    command,
    "--name",
    input.name,
    ...(input.confined ? CONFINED_ARGS : []),
    ...(input.model !== null ? ["--model", input.model] : []),
    ...(input.effort !== null ? ["--effort", input.effort] : []),
    ...(permissionMode !== null ? ["--permission-mode", permissionMode] : []),
    ...(input.pluginDir !== null ? ["--plugin-dir", input.pluginDir] : []),
    "--settings",
    input.settingsFile,
    ...(input.appendSystemPrompt !== null ? ["--append-system-prompt", input.appendSystemPrompt] : []),
  ];
}

/** `--` ends the options, so a prompt that starts with `-` stays a prompt. */
export function claudePromptArgs(prompt: string): string[] {
  return ["--", prompt];
}

/**
 * The inverse of `claudeLaunchArgs`: undefined for an argv it would not
 * build. Known flags as pairs, each once, in its order, with `--name`; no
 * value but `--append-system-prompt`'s may start with `-`. CONFINED_ARGS count
 * only whole and in their place: any other use of those flags is unknown here.
 */
export function claudeParseLaunchArgs(argv: readonly string[]): ParsedLaunch | undefined {
  const confined = CONFINED_ARGS.every((arg, i) => argv[CONFINED_AT + i] === arg);
  const [program, ...rest] = confined ? argv.toSpliced(CONFINED_AT, CONFINED_ARGS.length) : argv;
  if (program === undefined || rest.length % 2 !== 0) return undefined;
  const flags = new Map<LaunchFlag, string>();
  let last = -1;
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i] as LaunchFlag;
    const value = rest[i + 1];
    const at = LAUNCH_FLAGS.indexOf(flag);
    if (at <= last || value === undefined) return undefined;
    if (value.startsWith("-") && flag !== "--append-system-prompt") return undefined;
    flags.set(flag, value);
    last = at;
  }
  const name = flags.get("--name");
  const settingsFile = flags.get("--settings");
  if (name === undefined) return undefined;
  const value = (flag: LaunchFlag) => flags.get(flag) ?? null;
  return {
    program,
    name,
    model: value("--model"),
    effort: value("--effort"),
    // A record without --settings parses; the check refuses it, as the settings file it names is Klyro's.
    settingsFile: settingsFile ?? null,
    pluginDir: value("--plugin-dir"),
    appendSystemPrompt: value("--append-system-prompt"),
    confined,
    options: { permissionMode: value("--permission-mode") },
  };
}

/** A session's argv with its own conversation resumed. */
export function claudeResumeArgs(argv: readonly string[], conversationId: string): string[] {
  return [...argv, "--resume", conversationId];
}

/**
 * A fresh Claude Code run with no tools, no MCP servers, no skills and no
 * saved session, answering one prompt in an empty folder. `--safe-mode` leaves
 * out the owner's CLAUDE.md, hooks and plugins and keeps their settings, which
 * may hold the sign-in and the model. The prompt goes on standard input, so
 * `ps` does not show it.
 */
export async function claudeAsk(command: string, run: Runner, input: AskInput, stateDir: string): Promise<AskResult> {
  const args = [
    "-p",
    "--safe-mode",
    "--output-format",
    "json",
    "--tools",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(input.model !== null ? ["--model", input.model] : []),
  ];
  const ask = async (cwd: string): Promise<AskResult> => {
    const { code, stdout, stderr, silentFailure } = await run(command, args, { cwd, timeoutMs: input.timeoutMs, env: { ...input.env }, input: input.prompt });
    const { reply, text, spent } = readClaudeResult(stdout);
    const spend = spent === undefined ? {} : { spent };
    if (code === 0 && reply !== undefined) return { ok: true, reply, ...spend };
    // On a silent failure stderr holds the runner's own text, not Claude's.
    const said = silentFailure === true ? "" : stderr;
    const texts = code === 0 ? [text, said] : [said, text];
    const why = texts.find((candidate) => candidate.trim() !== "") ?? "Claude printed no result";
    return { ok: false, error: exitError(command, code, why, input.env), ...spend };
  };
  try {
    return await withRunFolder(stateDir, "claude-ask", ask);
  } catch (error) {
    if (error instanceof RunFolderError) return { ok: false, error: startError(command, error, input.env) };
    throw error;
  }
}

/**
 * A helper agent as its own Claude Code run (SPEC "Helper agents on another
 * runtime"): the helper's tools only, no prompt for permission, and no
 * settings source but `settingsFile`, so no plugin, hook or allow rule of the
 * owner's or the worktree's loads. The prompt goes on standard input, so `ps`
 * does not show it.
 */
export async function claudeRunHelper(run: Runner, input: HelperInput): Promise<AskResult> {
  const args = [
    "-p",
    "--permission-mode",
    "dontAsk",
    "--tools",
    input.tools.join(","),
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--setting-sources",
    "",
    "--settings",
    input.settingsFile,
    "--plugin-dir",
    input.pluginDir,
    ...(input.model !== null ? ["--model", input.model] : []),
    "--append-system-prompt",
    input.system,
  ];
  const result = await run(input.command, args, { cwd: input.cwd, env: { ...input.env }, timeoutMs: input.timeoutMs, signal: input.signal, input: input.prompt });
  if (result.code === 0) return { ok: true, reply: result.stdout };
  return { ok: false, error: exitError(input.command, result.code, result.stderr, input.env) };
}
