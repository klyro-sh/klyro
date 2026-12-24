import { createHash } from "node:crypto";
import { singleQuoted } from "../../text.js";
import { tomlString } from "./toml.js";

/**
 * What makes a session on Codex a Klyro session: Klyro's hooks, the trust
 * without which Codex stops the start with a question, and the server for the
 * commands outside the sandbox. All of it is run by Codex outside the sandbox,
 * so it names only Klyro's own Node and `dist/bin.js`. Written from Codex's
 * source at tag `rust-v0.180.0` (`codex-rs/protocol/src/hooks.rs`,
 * `codex-rs/hooks/src/engine/discovery.rs`, `codex-rs/config/src/fingerprint.rs`
 * and `codex-rs/config/src/mcp_types.rs`).
 */

/** One command hook, with Codex's names for its settings. */
export interface CommandHook {
  readonly command: string;
  /** Seconds. */
  readonly timeout: number;
  /** `block`: a hook that fails refuses what it was asked about. Codex's default goes on. */
  readonly onFailure?: "block";
  /** Tokens of context after which Codex cuts the text; 0 never cuts it. */
  readonly additionalContextLimit?: number;
}

/** Codex leaves this limit, its default, out of what it hashes. */
const DEFAULT_CONTEXT_LIMIT = 2500;

/** The text Codex hashes to know a hook again: compact JSON with sorted keys, so the order here matters. `event` is in snake case. */
export function hookIdentity(event: string, { command, timeout, onFailure, additionalContextLimit: limit }: CommandHook, matcher?: string): string {
  return JSON.stringify({
    event_name: event,
    hooks: [{
      ...(limit !== undefined && limit !== DEFAULT_CONTEXT_LIMIT ? { additionalContextLimit: limit } : {}),
      async: false,
      command,
      ...(onFailure !== undefined ? { onFailure } : {}),
      timeout,
      type: "command",
    }],
    ...(matcher !== undefined ? { matcher } : {}),
  });
}

/** The hash by which Codex trusts the hook of `hookIdentity`'s text. */
export const trustedHash = (identity: string): string => `sha256:${createHash("sha256").update(identity).digest("hex")}`;

interface SessionHook extends Omit<CommandHook, "command"> {
  readonly event: string;
  /** The event's name in a trust key and in the hashed text. */
  readonly label: string;
  /** `klyro hook <name>`. */
  readonly name: string;
}

/** Every hook of a session. `PreToolUse` has no matcher, so it runs for every tool; 3 seconds is the most Codex gives `SessionEnd`. */
const SESSION_HOOKS: readonly SessionHook[] = [
  { event: "PreToolUse", label: "pre_tool_use", name: "guard-tool", timeout: 30, onFailure: "block" },
  { event: "SessionStart", label: "session_start", name: "session-start", timeout: 30, onFailure: "block", additionalContextLimit: 0 },
  { event: "UserPromptSubmit", label: "user_prompt_submit", name: "prompt", timeout: 30 },
  { event: "Stop", label: "stop", name: "stop", timeout: 30 },
  { event: "SessionEnd", label: "session_end", name: "session-end", timeout: 3 },
];

/** The `KLYRO_*` variables the service sets for a worker (src/sessions/service.ts). Codex gives a server no variable it is not told to. */
const SERVER_VARIABLES = ["KLYRO_SESSION", "KLYRO_ROLE", "KLYRO_REF", "KLYRO_ROOT", "KLYRO_TRACK", "KLYRO_NODE"];

/** `klyro events wait` may wait 12 hours. */
const SERVER_CALL_SECONDS = 12 * 60 * 60;

const tomlList = (items: readonly string[]) => `[${items.map(tomlString).join(", ")}]`;

/**
 * The last three tables of a session's settings file. `file` is that file's
 * real path, which Codex puts in each trust key; `node` and `bin` are Klyro's
 * own. The trust is for exactly these hooks, by their hash.
 */
export function sessionHooksText({ file, node, bin }: { readonly file: string; readonly node: string; readonly bin: string }): string {
  const hooks = SESSION_HOOKS.map(({ event, label, name, ...settings }) => {
    const hook: CommandHook = { ...settings, command: `${singleQuoted(node)} ${singleQuoted(bin)} hook ${name} --runtime codex` };
    const fields = [
      `type = "command"`,
      `command = ${tomlString(hook.command)}`,
      `timeout = ${hook.timeout}`,
      ...(hook.onFailure !== undefined ? [`onFailure = ${tomlString(hook.onFailure)}`] : []),
      ...(hook.additionalContextLimit !== undefined ? [`additionalContextLimit = ${hook.additionalContextLimit}`] : []),
    ];
    return {
      group: `${event} = [{ hooks = [{ ${fields.join(", ")} }] }]`,
      // The first group of its event, and its first hook.
      trust: `${tomlString(`${file}:${label}:0:0`)}.trusted_hash = ${tomlString(trustedHash(hookIdentity(label, hook)))}`,
    };
  });
  return `[hooks]
${hooks.map(({ group }) => group).join("\n")}

[hooks.state]
${hooks.map(({ trust }) => trust).join("\n")}

[mcp_servers.klyro]
command = ${tomlString(node)}
args = ${tomlList([bin, "outside-commands"])}
env_vars = ${tomlList(SERVER_VARIABLES)}
required = true
startup_timeout_sec = 30
enabled_tools = ["run"]
default_tools_approval_mode = "approve"
tool_timeout_sec = ${SERVER_CALL_SECONDS}
`;
}
