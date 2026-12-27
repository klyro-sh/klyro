# The Codex CLI runtime (preview)

Codex CLI can give the second opinion on an important inbox decision, the blind pick. It can also run a read-only helper agent, such as the code reviewer, so a second vendor reviews what Claude Code wrote. It does nothing else: Klyro refuses to start a manager, a worker or the triage on it. Claude Code stays the default for everything.

## What it needs

- Codex CLI `0.147.0` or newer, on the `PATH` of the account that runs Klyro: [install Codex CLI](https://developers.openai.com/codex/cli/).
- A sign-in: run `klyro runtime sign-in <id>` with the id you gave the runtime, which runs `codex login` and checks again. Without an entry for it yet, run `codex login`, then `codex login status`, which must say `Logged in`.

## What the blind pick receives

Codex receives the question, why it matters, the evidence and the options. Klyro withholds the asker's recommendation and its reasons. Use it only for material you can share with your Codex provider.

It runs once per pick, in an empty temporary folder, with your `config.toml` ignored. Klyro turns off its shell, image, web search, app, plugin, hook, goal, memory, skill and subagent features. It also starts Codex without an execution environment, so no tool can open a file or start a program. A read-only profile that denies your credential files stands behind that.

**Some tools stay on offer.** Codex has no setting that removes them. Which ones depends on the model; this is what version 0.180.0-alpha.5 offers:

| Tool | Why it reads nothing of yours |
| --- | --- |
| `apply_patch` | It fails: there is no execution environment. |
| `exec` and `wait` | They run JavaScript in an isolate without files, programs or network, which can only call the tools in this table. |
| `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource` | No MCP server is configured, because your `config.toml` is ignored. |
| The current time, `sleep` and a message to the user | They hold nothing of yours. |

Klyro drops a pick when Codex reports that it used any tool.

**Your personal `AGENTS.md` still reaches it.** Codex adds `AGENTS.override.md`, or else `AGENTS.md`, from its home folder (`$CODEX_HOME`, or `~/.codex`) to every prompt. Version 0.180.0 has no setting that stops it. Text there can sway the pick. If you want a pick without it, keep that file free of advice about decisions.

## Set it up

1. Note the current values of `inbox.blindPickRuntime` and `inbox.blindPickModel` in `~/.config/klyro/config.json`, so you can go back.
2. Merge these keys into the file. `cx` is an id you choose; it cannot be `claude-code`.

```json
{
  "runtimes": { "cx": { "kind": "codex", "command": "codex" } },
  "inbox": { "blindPickRuntime": "cx", "blindPickModel": null }
}
```

3. Run `klyro doctor`. The `runtime cx` check must be ok and say `Codex's read-only isolation verified`. Doctor tries the profile on disposable files, and checks Codex only while something uses it.

| Setting | Default | What it does |
| --- | --- | --- |
| `command` | `codex` | The CLI to run: a name on PATH or an absolute path. |

`permissionMode` and `plugin` are Claude Code's, and the config does not load with them on a Codex runtime. With `blindPickModel` at `null`, Codex uses its own default model.

**If you set `CODEX_HOME`, run `klyro install` in the same shell, and again each time you change it.** Klyro's scheduled jobs then use the same folder, and Klyro records the path of its sign-in file. Every session started after that is denied `$CODEX_HOME/auth.json` as it is `~/.codex/auth.json`: its file tools, a worker's sandbox, the guard and `klyro check report` refuse it, by the path you gave and by its real path. Restart the sessions that were already running: until then only the guard and `klyro check report` refuse the file there. Klyro keeps earlier folders on the record, since a sign-in may still be in them.

`CODEX_HOME` must be an absolute path without `*`, `?`, `[`, `]` or a backslash. With any other value no deny rule can name the file, so `klyro doctor` fails the check and Klyro does not ask Codex.

## Let it run a helper

`klyro config set sessions.agentRuntimes.klyro-code-reviewer cx` binds the code reviewer to the runtime `cx`, and the value `null` puts it back in its session. The helper's card in Settings > Roles sets the same. The other three are `klyro-brief-reviewer`, `klyro-premise-checker` and `klyro-security-reviewer`. Sessions started after the change run the helper with `klyro helper`. A helper that is not bound to `cx` does not run there. The one exception is for later: a session whose own role runs on `cx` may run its unbound helpers there too, but Klyro starts no such session yet. Codex uses its own default model.

To pick another one, type its id on the helper's card in Settings > Roles, or run `klyro role set klyro-code-reviewer model <id>`; any id your account can use works. Clear it with `klyro role set klyro-code-reviewer model default` before you unbind the helper: Claude Code does not know the model, so the change is refused while it is set.

**What it reads goes to your Codex provider:** the prompt, and every file in the session's folder it opens, a `.env` file there included. Bind a helper only for code you can share with that provider.

Codex has no Read, Grep or Glob tool, so the helper reads with shell commands. Codex's own sandbox holds them, with a permission profile Klyro writes for each run:

- They read the session's folder and the system's own files, such as `/usr/bin`, `/etc` and, on macOS, `/Applications`. Your credential files, Klyro's state and the shared temp folders are denied. A program elsewhere, such as Homebrew's `rg`, does not start; the system's `grep` and `find` do.
- They write nothing and have no network.
- They get only basic environment variables, so no API key from your shell.

Before each run Klyro tries that profile on disposable files, and starts no helper when a read or write that must fail succeeds. The check does not try the network or Codex's `apply_patch` tool, which has no setting that removes it: those limits rest on Codex keeping to its profile. A run that reports a file change fails.

Good to know:

- Helpers use only the sign-in in `~/.codex`. Klyro drops `CODEX_HOME`, `CODEX_API_KEY` and `OPENAI_API_KEY`, since a session could point them elsewhere. Proxy and certificate variables stay.
- Your own `AGENTS.override.md` or `AGENTS.md` in `~/.codex` is added to the helper's prompt too. The repository's `AGENTS.md`, `.codex/` folder, rules and skills are not loaded.
- A run fails when Codex uses any tool but commands and its to-do list, also a harmless one. The error names the tool.
- Text the model types into a running command is not reported on its own. The command stays in the same sandbox.
- On Linux, older versions keep a writable copy of the root folder in memory, which the check refuses. Version `0.176.0` and newer do not.

## When it does not work

- **Not installed or signed out:** check `command` and the sign-in under the account that runs Klyro.
- **Too old:** update Codex CLI. Version `0.147.0` is the oldest whose source has every option Klyro passes. An older one cannot turn off `view_image`, a tool that can send any picture on your disk to the provider.
- **Doctor does not know the folder `CODEX_HOME` names, or refuses its value:** set it to a plain absolute path or unset it, then run `klyro install` in that shell.
- **Isolation failed:** update Codex CLI. Until the check passes, go back to the earlier runtime for the blind pick, and unbind each helper as "Go back" says.
- **Doctor warns about `CODEX_HOME`:** helpers use `~/.codex`. Run `klyro runtime sign-in <id>`, or `codex login`, without `CODEX_HOME` if there is no sign-in there.
- **No pick on a decision:** Klyro drops an unfinished answer, one that used a tool, and one that names no offered option. Check that your account can use the model.

## Go back

Restore the two `inbox` values you noted, or remove the keys if they were not there. For each helper bound to `cx`, run `klyro role set <name> model default` if you gave it a Codex model, then `klyro config set sessions.agentRuntimes.<name> null`. Then remove the `cx` entry and run `klyro doctor`.

## How it is built

The implementation is in `src/runtimes/codex/`: the one-shot ask, the helper run, the probe, the isolation checks, the rendering of the security policy, the hook adapter, the screen reader, the reader of Codex's session files, and a session's sign-in check, command line, settings file, hooks and server. Codex still runs no sessions: no real Codex has run Klyro's hooks yet, so a session role bound to it is refused with `it lacks pre-tool-hook`. The only session role it names is the worker (`CODEX_SESSION_ROLES`): a manager and the triage have no sandbox, which is what holds Klyro's rules on Codex, so they stay refused once workers run there, and a worker will need `sessions.sandbox.enabled`. [SPEC.md "AI runtime"](../../SPEC.md#ai-runtime) says what must come first, and [Adding an AI runtime](../runtimes.md) how the interface works.

The reader of session files, `src/runtimes/codex/transcripts.ts`, is written from Codex's source at 0.180.0 too, and has not been tried on files of a running Codex. It is there for sessions to come: today Klyro starts none on Codex, so no report changes. It opens only files under `sessions` in the folder below, never in `$CODEX_HOME` or `~/.codex`, and follows no link there, so it opens no sign-in and none of your own Codex sessions. It takes token counts, times, ids, the model's name and a helper's type. Compressed (`.jsonl.zst`) and archived sessions are not read. The one-shot ask and the helpers save no session, so their token use stays unknown.

**A home folder of their own.** Codex reads its settings, sign-in, hooks, MCP servers and rules from one folder. Yours would run your hooks, MCP servers and `notify` program outside a session's sandbox, and Codex has no option to leave them out. So Klyro's Codex sessions will use `codex-home` in Klyro's state folder (`~/.local/state/klyro/codex-home`). No session runs on Codex yet, so nothing makes that folder today. `src/runtimes/codex/home.ts` makes it ready before each start:

- It makes the folder readable only by you, and writes a fresh `config.toml` that keeps the sign-in in a file and saves no prompt history. A folder you trusted in one session is not trusted in the next.
- It removes what every later session would load: hooks, rules, `AGENTS.md`, agents, plugins, memories, `.env`, `environments.toml`, and all skills but Codex's own.
- It leaves the session files, the sign-in and everything else. It refuses to start when the folder, its `config.toml` or its `auth.json` is not what it should be, such as a link.

The sign-in there, `codex-home/auth.json`, will be its own, made once with `klyro runtime sign-in <id> --sessions`, which runs `codex login` for that folder. It is no copy of yours: two folders that renew one sign-in can sign you out. No session, ask or helper may read it, and no session may change anything in the folder. The blind pick and helpers keep using your own sign-in, as above.

**What a start does.** The code that starts, resumes and restores a worker on Codex is there, written from Codex's source at 0.180.0 and not tried on a real one. Before each start Klyro prepares the folder above and writes one settings file for the session in it, `klyro-<random>.config.toml`, with the permission profile below. The command line names that file and sets again what must hold: no approval is ever asked, and web search, agents, plugins, memories and similar features are off. When sessions run on Codex, you will notice:

- You sign in once for them, in a terminal: `klyro runtime sign-in <id> --sessions`. It makes the folder when it is missing and runs `CODEX_HOME=<folder> codex login`, where the folder is `codex-home` in Klyro's state folder. `klyro doctor`, the setup wizard and a refused start print the whole command, which also makes the folder when it is missing. Your own `codex login` does not count for them, and is needed only for the blind pick and helpers.
- They need Codex CLI `0.180.0` or newer, not a prerelease of it. The blind pick and helpers still need only `0.147.0`.
- Klyro looks only whether the sign-in file is there, so one that has expired still counts as signed in, and Codex says so in the session. When the folder or the file is a link, doctor warns that it cannot tell: remove the link and sign in there.
- A repository with `.codex/config.toml`, `.codex/hooks.json`, `.codex/rules` or `.codex/agents` cannot run on Codex. Codex would merge them into Klyro's settings and run their hooks and servers outside the sandbox. Klyro names the files it found, in the worktree or in its own clone.
- Codex reads the repository's `AGENTS.md`, or `CLAUDE.md` where there is none.
- The effort levels are `low`, `medium`, `high` and `xhigh`. `autoCompactPercent` has no effect: Codex uses its own limit.
- Codex asks whether you trust the folder of a new worktree, and asks again after a restore. Klyro puts that question in your inbox, and after your signed answer its clerk presses `Enter` on "Trust and continue". For a worktree Codex trusts the whole clone. It keeps that in the session's own settings, which no other session reads, until the session starts again. Your approvals for a whole repository (`klyro repo-trust`, `gates.folderTrust`) cover workers on Codex too, so the clerk then presses without a question. An approval you signed before Codex was covered holds for Claude Code only. Two more checks hold for Codex: the clone must be Klyro's own for that repository, and neither the worktree nor the clone may hold Codex settings (`.codex/config.toml`, `hooks.json`, `rules` or `agents`). With such settings Klyro asks no question, and you answer in the session's window. No session runs on Codex yet.
- You answer in the session's own window when Klyro cannot: when the worktree or the clone holds `.codex/config.toml`, `.codex/hooks.json`, `.codex/rules` or `.codex/agents`, when the window is so small that Codex cuts or wraps a path in a way Klyro cannot read, or after Codex failed to save the trust. A note of the clerk's run says why.

**What a session reads.** Codex loads no Klyro plugin, skill or helper agent. So Klyro's start hook gives a session all its instructions as text, again after a resume and a compaction: the shared rules, [`plugin/rules/codex.md`](../../plugin/rules/codex.md) with what differs from Claude Code, and the role's whole playbook. No session runs on Codex yet, and no real Codex has read them.

- `klyro role show worker` and Settings > Roles show the same rules and playbook for a role set to `cx`.
- A worker runs the four read-only helpers with `klyro helper`: on the runtime you bound each to, else on `cx`, where its own role runs.
- The other helper agents do not exist there, so the worker does that work itself. A scenario needs a fresh helper, so the worker asks its manager instead of running it.
- Nothing wakes a Codex session when a background command ends. A worker that waits for CI or a review ends its turn, and Klyro sends it a message when to go on.

**What checks each step.** The settings file also registers Klyro's hooks and one server. No session runs on Codex yet, and no real Codex has run either.

- Codex asks Klyro before every tool call it has a hook for. Klyro checks shell commands and patches as on Claude Code, sends a question to the manager or the inbox, and refuses every tool it does not know, such as Codex's own tools for threads and worktrees. When the check fails or takes over 30 seconds, the call is refused.
- The commands a worker runs with your sign-in, such as `klyro change view` and `klyro worker push`, go through the server `klyro` and its one tool, `run`. In the shell they are refused, with a text that names the tool.
- Codex runs a hook only when you trust it. The file gives that trust to Klyro's five hooks, by a hash of each, and to no other. If a later Codex computes the hash in another way, it asks about the hooks at the start, and the session waits and runs nothing.
- Codex calls no hook for text the model types into a running command, for the wrapper of its code mode (the tools called inside it do get one), for its tool search, and for a tool that is not there. The sandbox still holds the commands.

**What a worker's commands may touch.** Klyro can turn its security policy into a Codex permission profile for one worker (`src/runtimes/codex/session-profile.ts`), but no session runs on Codex yet. It denies your credential files and Klyro's secrets, opens the worktree, the temp folders, the package caches and the git folder of the worker's own clone, and allows only the hosts on the list. Compared with a worker on Claude Code:

- A host in `sessions.network.allow` must be a name such as `example.com` or `*.example.com`. `localhost`, a `.local` name, an IP address and a port are refused.
- A folder in `sessions.sandbox.writable`, or a package cache, that is a link or below one stays closed. A folder that would open a protected path or Klyro's state is refused.
- `.codex`, `.agents` and `.aws` at the top of the repository are read-only, so a ticket that changes them cannot be done on Codex.
- A manager or the triage cannot run there: they have no sandbox.

**The check of that profile.** While the worker role is bound to a Codex runtime, the `sandbox` check of `klyro doctor` tries such a profile with `codex sandbox`, on files made for it in Klyro's state folder and removed afterwards. A program must be able to write where a worker may, and must be refused a denied file, the protected files of the clone, the other worktree, the profile itself and a direct connection to a local port. Klyro then looks at the files and the connections itself. No real Codex has run this check yet.

- `Codex's sandbox for sessions was verified`: the profile held. A worker still cannot run on Codex, and the `runtime` check says so.
- `… did not pass Klyro's check`: update Codex CLI. No worker would start, also with `sessions.sandbox.whenUnavailable` at `guard-only`.
- `Klyro could not set up the check …`: Codex was not started, so this says nothing about its sandbox. Free disk space, run `klyro doctor` outside a sandbox, which may refuse a local port, and check that the Codex command is there. Doctor keeps an answer for an hour; delete `cache/sandbox.json` in Klyro's state folder to try again at once.
- `… state folder is missing or in a temporary folder`: set `KLYRO_STATE_DIR` to a folder outside `/tmp`, `/var/tmp` and `$TMPDIR`, where other sessions cannot write.

It does not try whether Codex refuses a host that is not on the list.

The screen reader, `src/runtimes/codex/screen.ts`, is written from Codex's source at 0.180.0 and has not been tried on a running Codex. It takes an input box for empty only when it shows Codex's dim placeholder, and otherwise holds back, so Klyro types nothing. It accepts Codex's folder-trust prompt only when every part of it is what Klyro expects, both paths included.

**Messages, failed turns and failed starts.** Written from Codex's source at 0.180.0 too, for the sessions to come:

- Codex takes a message that starts with `!` or `/` as a command. Klyro refuses to send one, also one that starts with a path such as `/Users/x`: start the message with a word. It refuses control characters too, and types only into an empty input box.
- Codex tells Klyro nothing when a turn fails. The stall watchdog reads the screen instead: when a worker stopped at the usage limit or lost its sign-in, you get an Inbox item. Until then the session shows as working for up to 10 minutes. Klyro does not restart it and sends it nothing: open its terminal and tell it to carry on. Any other error, such as a lost network, shows as a quiet session.
- When Klyro cannot prepare a session to start again, for example because its runtime is gone from the config, the restore and the watchdog give that reason, and nothing was stopped.
