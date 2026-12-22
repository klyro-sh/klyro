import { MIN_CLAUDE_VERSION, parseClaudeVersion, versionAtLeast } from "../../sessions/sandbox.js";
import type { ProbeRun, RuntimeProbe } from "../types.js";

/** Each probe call's limit: a CLI that hangs must not hold doctor or the wizard. */
const PROBE_TIMEOUT_MS = 15_000;

/** What Claude Code's `install Claude Code` hint says, in doctor and the wizard. */
export const CLAUDE_INSTALL_HINT = "install Claude Code: https://docs.claude.com/en/docs/claude-code/setup";

/** Claude Code's sign-in, on the owner's terminal: it opens a browser. */
export const CLAUDE_SIGN_IN_ARGS: readonly string[] = ["auth", "login"];

/**
 * Probes the Claude Code CLI at `command`: `--version`, then `auth status
 * --json`. Only the parsed `x.y.z` and the boolean `loggedIn` are read; any
 * other text the CLI prints (an email, an organisation, a parse error's
 * message) is dropped here and never returned.
 */
export async function claudeProbe(command: string, run: ProbeRun): Promise<RuntimeProbe> {
  const requirement = `${MIN_CLAUDE_VERSION.join(".")} or newer`;
  const version = await run(command, ["--version"], { timeoutMs: PROBE_TIMEOUT_MS });
  if (version.code !== 0) return { installed: false, version: null, requirement, versionOk: null, signedIn: null };
  const parsed = parseClaudeVersion(version.stdout);
  const status = await run(command, ["auth", "status", "--json"], { timeoutMs: PROBE_TIMEOUT_MS });
  return {
    installed: true,
    version: parsed === undefined ? null : parsed.join("."),
    requirement,
    versionOk: parsed === undefined ? null : versionAtLeast(parsed, MIN_CLAUDE_VERSION),
    signedIn: loggedIn(status.stdout),
  };
}

/** The boolean `loggedIn` field of `auth status --json` output; null for anything else. The exit code never decides it. */
function loggedIn(stdout: string): boolean | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    // The error's message may quote the output: it is dropped.
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const field = (value as Record<string, unknown>).loggedIn;
  return typeof field === "boolean" ? field : null;
}
