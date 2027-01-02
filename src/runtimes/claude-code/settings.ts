import { join } from "node:path";
import { CLONE_ROOT } from "../../root.js";
import { singleQuoted } from "../../text.js";
import { confinedRole } from "../capabilities.js";
import type { DenyRule, McpAddress, SecurityPolicy } from "../types.js";

/**
 * Claude Code's rendering of Klyro's session security policy
 * (src/sessions/sandbox.ts builds it): deny rules for credentials and
 * Klyro's own secrets, and for a worker and a track author the Bash sandbox
 * with a network allowlist.
 *
 * What these keys do was checked against Claude Code's documentation
 * (December 2026, Claude Code 2.1.336):
 *
 * - `claude --settings <file-or-json>` loads one extra settings source for one
 *   session, above user, project and local settings and below managed ones;
 *   list keys such as `permissions.deny` merge across sources.
 *   https://code.claude.com/docs/en/settings#change-a-setting-for-one-session
 * - `Read(path)` and `Edit(path)` rules use gitignore patterns: `//path` is
 *   absolute, `~/path` is under the home directory, and `/path` is relative
 *   to the folder of the `--settings` file, so this builder writes only `//`
 *   and `~/` forms. `Edit` rules cover Write and NotebookEdit; `Write(path)`
 *   rules are accepted but match nothing. A `Read` deny also blocks Edit and
 *   Write on that path. Subagents inherit the session's permission rules.
 *   https://code.claude.com/docs/en/permissions#read-and-edit
 *   https://code.claude.com/docs/en/sub-agents
 * - A deny rule that is a bare tool name, such as `WebFetch`, takes the tool
 *   out of the model's context, and `mcp__*` matches every tool of every MCP
 *   server. The documentation does not say whether `mcp__*` covers the
 *   built-in tools that reach a server: `ListMcpResourcesTool`,
 *   `ReadMcpResourceTool` and `McpEvents`, which subscribes to a server's
 *   events. So REACH_TOOLS names them, and `Monitor`, which can open a
 *   WebSocket. `ReadMcpResourceDirTool` is not in the documentation: it was
 *   only seen in a running Claude Code. The file tools, the web tools and
 *   local MCP servers run outside the sandbox, so only these rules hold them.
 *   https://code.claude.com/docs/en/permissions
 *   https://code.claude.com/docs/en/tools-reference
 *   https://code.claude.com/docs/en/sandbox-reference
 * - `Read` and `Edit` deny rules are added to the sandbox's `denyRead` and
 *   `denyWrite`, so they also bind every sandboxed command and its children.
 *   https://code.claude.com/docs/en/sandboxing#permission-rules
 * - `sandbox.enabled` sandboxes Bash (Seatbelt on macOS; bubblewrap and
 *   socat on Linux). Sandboxed commands write only to the working directory
 *   (plus a linked worktree's shared `.git`), the session temp directory and
 *   `filesystem.allowWrite`. `allowUnsandboxedCommands: false` ignores the
 *   `dangerouslyDisableSandbox` retry, and set through `--settings` it makes
 *   the sandbox admin-required, so a repository's settings cannot loosen it.
 *   `failIfUnavailable: true` makes Claude Code exit at startup when the
 *   sandbox cannot run. `network.allowedDomains` takes hosts and `*.` wildcards;
 *   `network.strictAllowlist: true` (honoured from `--settings`) refuses every
 *   other host instead of prompting, in every permission mode. What an empty
 *   `allowedDomains` does with it, which a track author gets, the
 *   documentation does not say; `./zuke authorTrial` tries it once
 *   klyro-sh/klyro#1281 added that point.
 *   `network.allowLocalBinding` stays unset: on macOS it lets a command listen
 *   on a local port, but also connect to every port on localhost, Klyro's own
 *   page among them.
 *   `network.httpProxyPort` (checked on 2.1.358 and in the source of its
 *   sandbox runtime) gives a sandboxed command `SANDBOX_RUNTIME=1` and the
 *   proxy's address without credentials, such as
 *   `HTTP_PROXY=http://localhost:<port>`; shell.ts adds them. On macOS the
 *   port is the one set here; on Linux the command has a network of its own,
 *   and the port is that of a bridge inside it. With this one alone, Claude
 *   Code starts a SOCKS proxy of its own, another way out; with
 *   `network.socksProxyPort` set too, it starts none.
 *   `excludedCommands` run outside the sandbox, only when every command of the
 *   call matches, and go through the normal permission flow. Subagents use
 *   the same sandbox. Hooks run outside it.
 *   https://code.claude.com/docs/en/sandboxing
 *   https://code.claude.com/docs/en/settings-reference#sandbox-settings
 * - `permissions.blockWritesOutsideWorkingDirectories` (v2.1.314+) makes
 *   Write, Edit and NotebookEdit refuse paths outside the working directory
 *   in every permission mode.
 *   https://code.claude.com/docs/en/permissions#block-file-tool-reads-and-writes-outside-the-working-directories
 *
 * - `excludedCommands` entries use `Bash(...)` rule syntax: everything
 *   before the first `*` is matched as written, a `*` matches any text
 *   (spaces included), and a trailing ` *` also matches the bare command, so
 *   `klyro change view *` takes `klyro change view o/r#12 --body` out of the
 *   sandbox but not `klyro change close …`. A redirect, `cd`, `$()`,
 *   subshell, `sudo`/`eval`/`xargs` start, or a command name from a variable
 *   keeps the call sandboxed.
 *   https://code.claude.com/docs/en/permissions#wildcard-patterns
 *   https://code.claude.com/docs/en/settings-reference#sandbox-excludedcommands
 *
 * - `env` sets environment variables for the session, over the same variable
 *   exported in the shell. `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` is the percentage
 *   (1-100) of the auto-compact window at which compaction triggers; on a
 *   native 1M model it makes the window 1M. It applies to subagents too.
 *   https://code.claude.com/docs/en/settings-reference#env
 *   https://code.claude.com/docs/en/env-vars
 *   https://code.claude.com/docs/en/model-config#default-auto-compact-thresholds
 * - `remoteControlAtStartup: false` makes Claude Code wait for
 *   `/remote-control` instead of connecting Remote Control at start, whatever
 *   the user settings say; the owner can still turn it on in one session.
 *   https://code.claude.com/docs/en/settings-reference#remotecontrolatstartup
 * - `disableAgentView: true` turns off `/background` and the `←` shortcut,
 *   which move a running session into Claude Code's own daemon and end the
 *   process in its terminal.
 *   https://code.claude.com/docs/en/agent-view
 * - `promptSuggestionEnabled: false` and the `env` variable
 *   `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false` turn off Claude Code's
 *   prompt suggestions: the guess at the next message drawn dim in the input
 *   box, which a reader of the screen can take for typed text. The variable
 *   (Claude Code v2.1.238 or later) overrides the setting, so both are set.
 *   https://code.claude.com/docs/en/settings-reference#promptsuggestionenabled
 *   https://code.claude.com/docs/en/env-vars
 *   https://code.claude.com/docs/en/interactive-mode.md#prompt-suggestions
 * - `statusLine` runs a command for the line at the bottom of the terminal,
 *   and gives it JSON about the session on stdin. That JSON is the only place
 *   where Claude Code tells how much of the weekly usage is spent, so Klyro's
 *   command (status-line.ts) records it and then runs the owner's own status
 *   line. It replaces the one of any other settings source. A track author
 *   gets none: nothing of the owner's own setup runs in that session.
 *   https://code.claude.com/docs/en/statusline
 * - `deniedMcpServers` blocks every MCP server that matches an entry, in
 *   managed settings, user settings or `--settings`, whatever scope the
 *   server was added in. A `serverUrl` entry matches by address, `*` for any
 *   text, and one with a `*` in its host matches every port. That `*.ts.net`
 *   covers a name of several labels and that a path without `*` matches is
 *   not documented: the owner checked both, with the two entries Klyro
 *   writes, on Claude Code 2.1.357. A stdio server is not matched.
 *   https://code.claude.com/docs/en/managed-mcp
 *
 * A track author also gets three flags (CONFINED_TOOLS in argv.ts) and four
 * keys here. The documentation says of them, and leaves open what
 * `./zuke authorTrial` (author-trial/trial.ts, klyro-sh/klyro#1162) tries on a
 * real Claude Code when the owner runs it:
 *
 * - `--tools` names the built-in tools the session gets. It does not affect MCP
 *   tools, which `mcp__*` denies, and a list without `EndConversation` does not
 *   remove that one. The default set leaves out `Glob` and `Grep` on macOS and
 *   Linux.
 * - `--setting-sources` lists the sources to load of `user`, `project` and
 *   `local`. Open: what an empty value does.
 * - `--strict-mcp-config` skips the servers of `.mcp.json`, `~/.claude.json` and
 *   plugins, and loads those of `--mcp-config`, of which Klyro passes none. The
 *   built-in `claude-artifacts` server can still load. Open: whether it keeps the
 *   claude.ai connectors out.
 *   https://code.claude.com/docs/en/cli-reference
 * - `disableClaudeAiConnectors: true` keeps Claude Code from fetching the
 *   claude.ai connectors, and `disableBundledSkills: true` turns off the skills
 *   and workflows that come with it.
 *   https://code.claude.com/docs/en/settings-reference
 * - `claudeMdExcludes` skips the user, project and local memory files whose
 *   absolute path matches a glob; managed ones cannot be excluded. Open: whether
 *   `**` covers every `CLAUDE.md`, also one in a subfolder.
 *   https://code.claude.com/docs/en/memory
 * - `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` takes the credentials that Claude Code
 *   recognizes, by a variable's name or the shape of its value, out of the
 *   environment of the commands, hooks and stdio MCP servers it starts. GitHub
 *   tokens stay; `sessionEnv` in src/sessions/tmux.ts keeps those from every
 *   session. It also turns `sandbox.autoAllowBashIfSandboxed` off, so Claude
 *   Code may ask before a sandboxed command, and on Linux the sandbox's own list
 *   of hidden credential files, which Klyro's deny rules do not need.
 *   https://code.claude.com/docs/en/env-vars
 *
 * The sandbox leaves `gh`'s and git-over-HTTPS credentials readable by
 * default, and the macOS Keychain is not covered at all. Klyro denies
 * `~/.config/gh` to the model, so the few commands that need GitHub's
 * credentials run outside the sandbox as excluded commands, each named by
 * its subcommand: the `klyro` commands that read or write through the code
 * host, write Klyro's state or push. No `gh` call is among them. A whole
 * `gh *`, `git push *` or `klyro *` is never excluded: `gh alias set --shell`,
 * `gh extension install`, a repo's pre-push hook or `--receive-pack=` would
 * then run code outside the sandbox. Git reaches GitHub only through
 * `klyro worker push` and `klyro worker fetch`, which pin the URL, the
 * protocol and the hooks. Worker deny rules (WORKER_DENY) and the plugin's
 * guard close the rest of those excluded commands' options. Worker `Edit`
 * denies on Klyro's clones (CLONE_PROTECTED) keep the shared `.git`'s
 * config, attributes and hooks out of a sandboxed command's reach, since
 * Klyro runs git on that clone outside the sandbox.
 *
 * The guard hooks fail open: a hook that crashes or cannot start lets the
 * tool call run (Claude Code treats any exit other than 2 as a non-blocking
 * error). The sandbox and the deny rules here do not depend on them.
 */

/** The tools a `reach` rule takes away, each by its bare name. */
const REACH_TOOLS: Readonly<Record<Extract<DenyRule, { kind: "reach" }>["what"], readonly string[]>> = {
  web: ["WebFetch", "WebSearch", "Monitor"],
  connectors: ["mcp__*", "ListMcpResourcesTool", "ReadMcpResourceTool", "McpEvents", "ReadMcpResourceDirTool"],
};

/** The entries of one deny rule in Claude Code's syntax: `//` marks an absolute path, `~/` a home-relative one. */
function denyRule(rule: DenyRule): readonly string[] {
  if (rule.kind === "reach") return REACH_TOOLS[rule.what];
  if (rule.kind === "command") return [`Bash(${rule.pattern})`];
  const path = rule.path.startsWith("/") ? `/${rule.path}` : rule.path;
  return [`${rule.kind === "read" ? "Read" : "Edit"}(${path})`];
}

/** A `serverUrl` pattern that matches the address, in any scheme. */
function mcpServerUrl(address: McpAddress): string {
  return address.kind === "localhost" ? `*://localhost:${address.port}/*` : `*://*.${address.domain}${address.path}`;
}

/** What keeps the owner's own setup, and a repository's, out of a confined session, beside its command line. */
const CONFINED_SETTINGS = { disableClaudeAiConnectors: true, disableBundledSkills: true, claudeMdExcludes: ["**"] } as const;

/** The shell command of a session's status line, for the clone Klyro runs from. */
export function statusLineCommand(clone: string = CLONE_ROOT): string {
  return `"\${KLYRO_NODE:-node}" ${singleQuoted(join(clone, "dist", "bin.js"))} hook status-line`;
}

/**
 * The Claude Code settings every session gets, sandbox or not: what its role
 * sets, prompt suggestions off, Klyro's status line command but for a track
 * author, Klyro's own MCP addresses blocked, and
 * `disableAgentView`, which keeps it in its tmux window. A session moved to
 * Claude Code's background daemon works on while Klyro sees it exited, and a
 * second one then starts for the same track or ticket.
 */
function baseSettings({ role, autoCompactPercent, remoteControl, ownMcpAddresses }: SecurityPolicy): Record<string, unknown> {
  const confined = confinedRole(role);
  return {
    disableAgentView: true,
    promptSuggestionEnabled: false,
    ...(confined ? {} : { statusLine: { type: "command", command: statusLineCommand() } }),
    deniedMcpServers: ownMcpAddresses.map((address) => ({ serverUrl: mcpServerUrl(address) })),
    env: {
      CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false",
      ...(autoCompactPercent !== null ? { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(autoCompactPercent) } : {}),
      ...(confined ? { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } : {}),
    },
    ...(confined ? CONFINED_SETTINGS : {}),
    ...(remoteControl === "off" ? { remoteControlAtStartup: false } : {}),
  };
}

/**
 * The settings JSON passed to `claude --settings` for one session. Key and
 * list order are part of its hash. Throws on a policy with an OS sandbox and
 * no deny rules: the sandbox block would be left out while the launch record,
 * which reads `policy.sandbox`, says the sandbox is on. Throws on a track
 * author's policy without either. `buildSecurityPolicy` never builds one of
 * these.
 */
export function renderClaudeSettings(policy: SecurityPolicy): Record<string, unknown> {
  const author = policy.role === "track-author";
  if (author && (policy.rules === null || policy.sandbox === null)) {
    throw new Error("A track-author session's policy needs its deny rules and its OS sandbox; Klyro built an inconsistent policy.");
  }
  const base = baseSettings(policy);
  if (policy.rules === null) {
    if (policy.sandbox !== null) throw new Error("A session security policy with an OS sandbox needs its deny rules; Klyro built an inconsistent policy.");
    return base;
  }
  const deny = policy.rules.flatMap(denyRule);
  const sandbox = policy.sandbox;
  if (sandbox === null) return { permissions: { deny }, ...base };
  const { egressPort } = sandbox;
  return {
    ...base,
    permissions: { deny, blockWritesOutsideWorkingDirectories: true },
    sandbox: {
      enabled: true,
      failIfUnavailable: sandbox.failIfUnavailable,
      allowUnsandboxedCommands: false,
      excludedCommands: [...sandbox.outsideCommands],
      filesystem: { allowWrite: [...sandbox.writable] },
      network: {
        allowedDomains: [...sandbox.allowedHosts],
        strictAllowlist: true,
        ...(egressPort !== undefined ? { httpProxyPort: egressPort, socksProxyPort: egressPort } : {}),
      },
    },
  };
}
