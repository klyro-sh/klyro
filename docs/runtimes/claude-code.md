# The Claude Code runtime

Claude Code is the AI runtime Klyro uses unless you configure another, and the only kind that runs a manager or the triage ([Codex CLI](codex.md) runs read-only helpers and, as a preview no real Codex has run, workers; it and [Local Pi](local-pi.md) answer one-shot prompts). It supports every role, the manager, the worker, the triage, the helper agents and the decision inbox's blind pick, and has every capability [SPEC.md "AI runtime"](../../SPEC.md#ai-runtime) lists but `helper-confinement`: deny rules and a hook hold its helpers instead.

## What it needs

- Claude Code `2.1.314` or newer: [install Claude Code](https://docs.claude.com/en/docs/claude-code/setup).
- A sign-in: run `klyro runtime sign-in claude-code` in your terminal. It runs `claude auth login` and checks again. Or press Sign in on the runtime's card in Settings > Safety, on Klyro's Mac: that page runs the same in a terminal of its own.

`klyro doctor` shows one `runtime <id>` check for each runtime in use, such as `runtime claude-code`. It says whether the CLI is installed, new enough and signed in. `klyro runtime list` says it for every configured runtime, also one nothing uses.

## Settings

A runtime is an entry of `runtimes` in `~/.config/klyro/config.json`, under an id you choose. The id `claude-code` is reserved: it always exists, with the defaults below, even without an entry.

| Setting | Default | What it does |
| --- | --- | --- |
| `command` | `claude` | The CLI to run: a name on PATH or an absolute path. |
| `permissionMode` | `null` | Passed to Claude Code as `--permission-mode`. `null` leaves Claude Code's own default. |
| `plugin` | `true` | Loads Klyro's plugin into every session: the rules, playbooks, helper agents and guard hooks. |

`permissionMode` takes `acceptEdits`, `auto`, `bypassPermissions`, `manual`, `dontAsk` or `plan`.

Two values weaken Klyro's safety:

- `"plugin": false` starts sessions without Klyro's plugin, so without the `guard-bash` and `guard-file` hooks that refuse merges, approvals and credential reads.
- `bypassPermissions` runs every action without asking.

## A second Claude Code

You can configure Claude Code more than once, for example to try another version on one role. This config runs workers and the blind pick on a second install, and leaves every other role on `claude-code`:

```json
{
  "runtimes": {
    "claude-second": {
      "kind": "claude-code",
      "command": "/path/to/second/claude"
    }
  },
  "sessions": {
    "worker": { "runtime": "claude-second" }
  },
  "inbox": { "blindPickRuntime": "claude-second" }
}
```

Replace the path with your second install's. Then run `klyro doctor`: it shows a check for each of the two runtimes.

**Keep the second install on the same config folder.** Klyro's deny rules cover two things in a config folder of Claude Code: the credentials file `.credentials.json`, and `session-env/`, which holds the proxy tokens of sessions. They cover them in `~/.claude` and in the folder that `CLAUDE_CONFIG_DIR` names in Klyro's own environment, at `klyro install` or at the start of a session; Klyro remembers that folder for later starts without the variable. They do not cover the folder when the variable is relative or holds a character that deny rules read as a pattern (`*`, `?`, `[`, `]`, a backslash or a control character), nor one that only a `command` sets, such as a script with `CLAUDE_CONFIG_DIR` in it: sessions can read both there.

A read-only helper agent can run on another runtime than the sessions that call it, for a second opinion: `klyro config set sessions.agentRuntimes.klyro-code-reviewer claude-second` binds the code reviewer to the second install, and the value `null` puts it back in its session. The helper's card in Settings > Roles sets the same. A Codex runtime works too ([Codex CLI](codex.md)), and so does an OpenCode one, with your own API key ([OpenCode](opencode.md)), and [Mix AI runtimes](mixing.md) shows a whole example. The other three are `klyro-brief-reviewer`, `klyro-premise-checker` and `klyro-security-reviewer`. The code and briefs the helper reads then go to that runtime. Sessions started after the change run the helper as its own process with `klyro helper`, which never falls back to another runtime. `sessions.agents.<name>` still sets its model, now one that runtime takes.

## A track author's rules

A `track-author` session, which Klyro cannot start yet, reads repositories nobody at Klyro vouches for, so its settings are the narrowest of any role:

- The Bash sandbox is always on, with no extra folder, no host and no command outside it. `sessions.sandbox.writable` and `sessions.network.allow` add nothing.
- `WebFetch`, `WebSearch` and `Monitor`, which can open a WebSocket, are denied.
- So are `mcp__*`, which is every tool of every MCP server, and the built-in tools that reach one: `ListMcpResourcesTool`, `ReadMcpResourceTool`, `McpEvents` and `ReadMcpResourceDirTool`.
- `gh`, the programs that print a stored sign-in, and every `klyro` command but `klyro recall` are denied, by patterns that another spelling, such as a path or `sh -c`, gets past; the sandbox still holds such a call. On macOS these patterns are all that keeps the Keychain from a command, since the sandbox does not cover it.
- `~/.claude/session-env/**`, which holds the proxy tokens of workers, cannot be read. This rule is not the author's alone: every session with deny rules has it, also for the other config folders Klyro knows.
- Its command line has `--tools Bash,Read,Edit,Write,Grep,Glob,Skill`, `--setting-sources ""` and `--strict-mcp-config`: seven built-in tools and none that a later version adds, and no settings, hooks or MCP servers of yours or of a repository. Settings that your machine's administrator manages still load.
- `disableClaudeAiConnectors`, `disableBundledSkills` and `claudeMdExcludes` with `**` leave out the claude.ai connectors, Claude Code's own skills and every CLAUDE.md. `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` takes the credentials Claude Code recognizes out of the environment of the commands it starts. By Claude Code's documentation it also turns off `sandbox.autoAllowBashIfSandboxed`, so an author may be asked before a command.
- What Klyro keeps in its state folder cannot be read, other sessions' clones, worktrees and events among it, except the repo memory, the plugin copies and the folder for authors. That holds for an entry Klyro does not know too, when it is there as the author starts: it gets a rule of its own, and no author starts when such an entry is a link or has an unusual character in its name. Nor can `~/.claude/projects/**`, `~/.claude/file-history/**` and `~/.claude/history.jsonl`. These rules name `~/.claude` only: with `CLAUDE_CONFIG_DIR` set by a `command`, or a `~/.claude` that is a link, transcripts stay readable. klyro-sh/klyro#811 refuses a start in these two cases.

[SPEC.md "The author role"](../../SPEC.md#the-author-role) has the whole policy. Not tried on a real Claude Code yet: what an empty `--setting-sources` loads, that `claudeMdExcludes` covers every CLAUDE.md, that `--strict-mcp-config` and `disableClaudeAiConnectors` keep the connectors out, that an empty `allowedDomains` reaches no host, that `mcp__*` takes the connectors away, and that the command patterns refuse the calls they name, bare and with arguments: the tests match them by the documented syntax. `./zuke authorTrial` tries it, and only you run it, in a terminal on macOS; it was not run yet. klyro-sh/klyro#1162 built it with the points on what loads: the tools, MCP servers, connectors, settings, hooks, skills and CLAUDE.md files. klyro-sh/klyro#1297 built those on the commands an author may not run: the command patterns, and Klyro's guard for spellings that they miss. klyro-sh/klyro#1281 adds those on what an author's calls reach: hosts, files, writes, a credential and the macOS Keychain, and you run the trial once it is merged. klyro-sh/klyro#811 records the result before it starts the first author. The [threat model](../security/threat-model.md) has the whole list.

## How it is built

The implementation is in `src/runtimes/claude-code/`. [Adding an AI runtime](../runtimes.md) says what each file does and how to add another kind.
