# The Codex CLI runtime (preview)

Codex CLI can give the second opinion on an important inbox decision, the blind pick. It can also run a read-only helper agent, such as the code reviewer, so a second vendor reviews what Claude Code wrote. And it can run workers once you set it so. That part is a preview: it is written from Codex's source at version 0.180.0, and no real Codex has run a worker. Klyro refuses to start a manager or the triage on it. Claude Code stays the default for everything. [Mix AI runtimes](mixing.md) shows one setup that uses both.

## What it needs

- Codex CLI `0.147.0` or newer, on the `PATH` of the account that runs Klyro: [install Codex CLI](https://developers.openai.com/codex/cli/).
- A sign-in: run `klyro runtime sign-in <id>` with the id you gave the runtime, which runs `codex login` and checks again, or press Sign in on its card in Settings > Safety, on Klyro's Mac. Without an entry for it yet, run `codex login`, then `codex login status`, which must say `Logged in`.

A worker needs a newer version and a sign-in of its own: see [Let a worker run on it](#let-a-worker-run-on-it).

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

`klyro config set sessions.agentRuntimes.klyro-code-reviewer cx` binds the code reviewer to the runtime `cx`, and the value `null` puts it back in its session. The helper's card in Settings > Roles sets the same. The other three are `klyro-brief-reviewer`, `klyro-premise-checker` and `klyro-security-reviewer`. Sessions started after the change run the helper with `klyro helper`. A helper that is not bound to `cx` does not run there, with one exception: a worker that itself runs on `cx` runs its unbound helpers there too. Codex uses its own default model.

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

## Use a model on your own machine

The blind pick and the read-only helpers can use a model server on your own machine instead of your Codex provider, with no OpenAI sign-in. A worker can too, as a preview: see [Let a worker run on your own model](#let-a-worker-run-on-your-own-model). **Nobody has tried this with a real Codex or a real server**: it is written from Codex's source at version 0.180.0. It needs Codex CLI `0.180.0` or newer.

1. Start a server that speaks the Responses API (`/v1/responses`), such as Ollama. For the blind pick and the helpers Klyro does not check that: with a server that lacks it, `klyro doctor` is ok and each of their runs fails.
2. Set the server's own context to at least the `contextTokens` you give below, for Ollama with `OLLAMA_CONTEXT_LENGTH`. A server may cut a longer prompt without an error, and the answer then rests on part of it. Give the blind pick at least 32,000 tokens and a helper at least 64,000.
3. Add a runtime for it:

   ```json
   { "runtimes": { "desk": { "kind": "codex", "localModel": { "baseUrl": "http://127.0.0.1:11434/v1", "model": "qwen3.6:35b", "contextTokens": 65536 } } } }
   ```

   In a terminal: `klyro config set runtimes.desk '{"kind":"codex","localModel":{"baseUrl":"http://127.0.0.1:11434/v1","model":"qwen3.6:35b","contextTokens":65536}}'`. The address must be on this machine, with its port and `/v1`. `contextTokens` takes 16384 to 272000. A model whose name ends in `-cloud` or `:cloud` is refused, since Ollama runs it on its own servers.
4. Bind a helper to it with `klyro config set sessions.agentRuntimes.klyro-code-reviewer desk`, or the blind pick with `klyro config set inbox.blindPickRuntime desk`. Leave their own model unset: the runtime runs only its configured model. `klyro role set klyro-code-reviewer model default` clears one you set.
5. Run `klyro doctor`. The `runtime desk` row says whether the server answers and lists the model. It cannot see how much context the server really gives.

A small model's review is a second opinion, not the only review. Klyro sends the prompts, with the code and briefs in them, only to the address you set. The server may still forward, redirect or log them, and Klyro cannot see that.

Klyro reads the server's model list before each run of the blind pick or a helper, and starts no Codex when the model is not there. Each of these runs gets an empty Codex home of its own, so your `~/.codex`, its `AGENTS.md` and its sign-in are not used, and proxy variables are dropped. A worker uses the home folder of Klyro's Codex sessions instead.

To go back, unbind it with `klyro config set sessions.agentRuntimes.klyro-code-reviewer null` and `klyro config set inbox.blindPickRuntime null`, then remove it with `klyro config set runtimes.desk null`. An older Klyro refuses a config that holds `localModel`: remove it before you go back to one.

## Let a worker run on it

**This is a preview: no real Codex has run a worker.** Klyro's code for it is written from Codex's source at version 0.180.0 and tested on made-up samples. Try it on a repository where a mistake costs little, and watch the first tickets.

1. Turn the sandbox on, if you turned it off: `klyro config set sessions.sandbox.enabled true`. It is what holds a worker on Codex, so none starts without it.
2. Add the runtime, if you have not: `klyro config set runtimes.cx '{"kind":"codex"}'`.
3. Clear a Claude model you set for the worker, since Codex does not know it: `klyro config set sessions.worker.model null`.
4. Put the worker on it: `klyro config set sessions.worker.runtime cx`. Workers started after that run on Codex. `defaultRuntime` at `cx` does the same for a worker without a runtime of its own, but the manager and the triage then do not start until you give them another runtime.
5. Allow the preview: `klyro config set sessions.worker.allowPreviewRuntime true`, or the switch below the worker's runtime in Settings > Roles. It is off by default, and only you can turn it on. Until then no worker starts on Codex, and `klyro doctor` says so. Klyro's hooks were never tried on a real Codex. When a hook does not run, the permission profile holds the commands. The hooks read only the text of a command, so a script the worker writes may get past them also while they run. On a Mac, before each start, Klyro checks whether a command in such a session finds a way to the GitHub sign-in that `gh` or git's `osxkeychain` helper keeps in your Keychain. A worker starts only when the check finds none. The check passed once on a real Codex: version 0.180.0, on one Mac, on 2026-12-30. That is no proof for another Mac or version. The Keychain part is for macOS only, and the other parts of the sandbox check were never run with a real Codex on Linux. It does not look up your other Keychain items, a sign-in for another GitHub host, or one that another program such as Git Credential Manager or GitHub Desktop keeps, and it does not see one you add after the check. If it is wrong, a script the worker writes may merge, approve or make other GitHub calls as you, also while the hooks run.
6. Sign in for these sessions, in a terminal: `klyro runtime sign-in cx --sessions`. Or press Sign in beside "Sessions' sign-in" on the runtime's card in Settings > Safety, on Klyro's Mac. Either makes the folder when it is missing and runs `CODEX_HOME=<folder> codex login`, where the folder is `codex-home` in Klyro's state folder (`~/.local/state/klyro/codex-home`). `klyro doctor` names `klyro runtime sign-in cx --sessions`; the setup wizard and a refused start print the second command in full, which also makes the folder. Your own `codex login` does not count for them.
7. Run `klyro doctor`. The checks `runtime cx` and `sandbox` must be ok.

**What a worker needs**

- Codex CLI `0.180.0` or newer, not a prerelease of it. The blind pick and helpers still need only `0.147.0`.
- `sessions.worker.allowPreviewRuntime` on.
- `sessions.sandbox.enabled` on, and a sandbox that passes doctor's check. When it fails, no worker starts, also with `sessions.sandbox.whenUnavailable` at `guard-only`.
- The second sign-in. Klyro looks only whether its file is there, so one that has expired still counts, and Codex says so in the session. When the folder or the file is a link, doctor warns that it cannot tell: remove the link and sign in there.

**What the worker reads goes to your Codex provider** (or to [your own model server](#let-a-worker-run-on-your-own-model)): the ticket, the code of the repository, the reviews and the output of its commands. Use it only for repositories you can share with that provider.

**What holds it, and what nobody tried**

- A permission profile holds the worker's commands. It denies your credential files and Klyro's secrets, on a Mac also the files of your Keychain (`~/Library/Keychains`; the check before a start then tries your GitHub sign-in there; it passed once on a real Codex, on one Mac), opens the worktree, the temp folders, the package caches and the git folder of the worker's own clone, and allows only the hosts on Klyro's list.
- Klyro's hooks check every tool call Codex has a hook for, as on Claude Code, and refuse every tool Klyro does not know, such as Codex's own tools for threads and worktrees. When a check fails or takes over 30 seconds, Codex is told to refuse the call.
- The hooks were never tried on a real Codex. The list of allowed hosts was tried once: on one Mac, Codex 0.180.0 refused one host off the list because of the list. It is tried on yours too: doctor's check, which also runs before a worker starts, tries the profile's file rules and a local connection, and asks Codex's proxy for a host that is off the list. When the proxy does not refuse that host because of the list, no worker starts.
- The hooks are tried on your Codex once at each start, restore and restart. Before a worker on Codex gets its task, Klyro asks it for one harmless command that Klyro's hook must refuse. The task follows only once the hook refused that command and the command did not run; else Klyro ends the session and tells the ticket's manager. This shows one refused shell call at that start, not that the hooks check any other tool or a later call. It was built from Codex's source and tried on no real Codex. A session whose check brings no answer in 20 minutes is ended too, also when the cause was a lost connection; `klyro session list` shows the reason. When a hook does not run later, the permission profile is what holds the commands, and some things only the hooks refuse. On a Mac, what holds your GitHub sign-in, and so a merge or an approval with it, is the check before each start, with the limits step 5 names. The [threat model](../security/threat-model.md#ai-authored-pull-requests-and-prompt-injection) lists both.
- Codex calls no hook for text the model types into a running command, for the wrapper of its code mode (the tools called inside it do get one), for its tool search, and for a tool that is not there. The profile still holds the commands, with the limits for your GitHub sign-in on a Mac that step 5 names.

**What a worker cannot do there**

- Work in a repository with `.codex/config.toml`, `.codex/hooks.json`, `.codex/rules` or `.codex/agents`. Codex would merge them into Klyro's settings and run their hooks and servers outside the sandbox. Klyro names the files it found, in the worktree or in its own clone.
- Change `.codex`, `.agents` or `.aws` at the top of the repository: they are read-only.
- Write to a folder in `sessions.sandbox.writable`, or a package cache, that is a link or below one. The `sandbox` check of `klyro doctor` names each. A folder that would open a protected path or Klyro's state stops the start.
- Reach a host in `sessions.network.allow` that is not a name such as `example.com` or `*.example.com`. `localhost`, a `.local` name, an IP address and a port stop the start.
- Use Klyro's skills and the helper agents that are not read-only: it does that work itself. It runs the four read-only helpers with `klyro helper`, on the runtime you bound each to, else on `cx`. A scenario needs a fresh helper, so the worker asks its manager instead of running it.

**What you will notice**

- Codex asks whether you trust the folder of a new worktree, and asks again after a restore. Klyro puts that question in your inbox, and after your signed answer its clerk presses `Enter` on "Trust and continue". For a worktree Codex trusts the whole clone. It keeps that in the session's own settings, which no other session reads, until the session starts again.
- Your approvals for a whole repository (`klyro repo-trust`, `gates.folderTrust`) cover workers on Codex too, so the clerk then presses without a question. An approval you signed before Codex was covered holds for Claude Code only. The clone must also be Klyro's own for that repository.
- You answer in the session's own window when Klyro cannot: when Codex settings of the repository appeared after the start, when the window is so small that Codex cuts or wraps a path in a way Klyro cannot read, or after Codex failed to save the trust. A note of the clerk's run says why.
- If a later Codex trusts hooks in another way, it asks about Klyro's hooks at the start, and the session waits and runs nothing.
- The effort levels are `low`, `medium`, `high` and `xhigh`. `autoCompactPercent` has no effect: Codex uses its own limit.
- Codex reads the repository's `AGENTS.md`, or `CLAUDE.md` where there is none. `klyro role show worker` and Settings > Roles show the rules and playbook Klyro adds.
- Codex takes a message that starts with `!` or `/` as a command. Klyro refuses to send one, also one that starts with a path such as `/Users/x`: start the message with a word. It refuses control characters too, and types only into an empty input box.
- Codex tells Klyro nothing when a turn fails. The stall watchdog reads the screen instead: when a worker stopped at the usage limit or lost its sign-in, you get an Inbox item. Until then the session shows as working for up to 10 minutes. Klyro does not restart it and sends it nothing: open its terminal and tell it to carry on. Any other error, such as a lost network, shows as a quiet session.
- When Klyro cannot prepare a session to start again, for example because its runtime is gone from the config, the restore and the watchdog give that reason, and nothing was stopped.

**What doctor's `sandbox` check says**

- `Codex's sandbox for sessions was verified`: the profile held on disposable files, and Codex's proxy refused a host off the list. On a Mac the row also says one of two things about your Keychain: a command in a session could not get at your GitHub sign-in, or there was none of `gh` or git to try.
- `A command in a Codex session can get at your GitHub sign-in …`: no worker starts on Codex on this Mac, also with the preview switch on.
- `Klyro could not check whether a Codex session keeps your GitHub sign-in … closed`: a step of that check took too long or ended in a way that proves nothing. No worker starts until it is clear.
- `… did not pass Klyro's check`: update Codex CLI. No worker starts.
- `Klyro could not set up the check …`: Codex was not started, so this says nothing about its sandbox. Free disk space, run `klyro doctor` outside a sandbox, which may refuse a local port, and check that the Codex command is there. Doctor keeps an answer for an hour; delete `cache/sandbox.json` in Klyro's state folder to try again at once.
- `… state folder is missing or in a temporary folder`: set `KLYRO_STATE_DIR` to a folder outside `/tmp`, `/var/tmp` and `$TMPDIR`, where other sessions cannot write.

**To go back,** run `klyro config set sessions.worker.runtime null` and `klyro config set sessions.worker.allowPreviewRuntime false`, and set `defaultRuntime` back to `claude-code` if you changed it. New workers then run on Claude Code. One that already runs on Codex keeps running there.

## Let a worker run on your own model

**This is a preview that nobody has tried**, with a real Codex or a real model server. It is written from Codex's source at version 0.180.0, and it is off until you do step 5. A worker then needs no OpenAI sign-in. All of [Let a worker run on it](#let-a-worker-run-on-it) holds here too, but for the sign-in in its step 6.

It needs a server that speaks the Responses API and passes Klyro's check below, and a model made for tool calls. Ollama's source passes the kind of tool Codex offers on to the model. No server and no model was tried, so this page recommends none.

1. Add the runtime, with `contextTokens` at 65536 or more, and set the server's own context to the same number, for Ollama with `OLLAMA_CONTEXT_LENGTH=65536`. Klyro's rules and playbook fill a good part of it. Put your model's name in place of `my-model`:

   `klyro config set runtimes.desk '{"kind":"codex","localModel":{"baseUrl":"http://127.0.0.1:11434/v1","model":"my-model","contextTokens":65536}}'`
2. Clear the worker's own models, since the runtime runs only its configured one: `klyro config set sessions.worker.model null` and `klyro config set sessions.worker.small.model null`.
3. Turn the sandbox on, if you turned it off: `klyro config set sessions.sandbox.enabled true`.
4. Put the worker on it: `klyro config set sessions.worker.runtime desk`.
5. Allow the preview: `klyro config set sessions.worker.allowPreviewRuntime true`. Read what it means in step 5 of [Let a worker run on it](#let-a-worker-run-on-it) first.
6. Load the model in the server, then run `klyro doctor`. The checks `runtime desk` and `sandbox` must be ok, and `sandbox` must say `The model server called Klyro's tool`.

**To go back,** run `klyro config set sessions.worker.runtime null` and `klyro config set sessions.worker.allowPreviewRuntime false`, and set again the models you cleared. A worker that already runs there keeps running there.

**Before you try it**

- The setting holds for every new worker of every track. To try one ticket, let only that one be ready, or pause the other tracks.
- Start with a ticket whose brief names every file and edit, in a repository where a mistake costs little. A weak model fails Klyro's check, the check of the hooks or the ticket.
- The manager and the triage cannot run on it: they have no sandbox. Keep them on Claude Code.
- The worker's reviewers run on the same model, unless each has a runtime of its own (`sessions.agentRuntimes`). A small model that reviews its own work is no second opinion. Bind the reviewers to a stronger runtime, such as `klyro config set sessions.agentRuntimes.klyro-code-reviewer claude-code` and the same for `klyro-security-reviewer`, or read the pull request yourself.

**What leaves your machine**

- The worker's own model requests, with the ticket, the code and the output of its commands, go to the address you configured. The server may forward, log or redirect them. Klyro cannot see that, and Codex may follow a redirect.
- The manager still sends the ticket and its messages to its provider, and each reviewer on another runtime the diff. The branch goes to GitHub.
- A configuration an administrator set for Codex on this machine can outrank Klyro's settings, the server's address included.

**Klyro's check of the server.** A worker reaches GitHub and its manager only through Klyro's tool, and some servers drop that kind of tool without an error. So before a worker starts or is restored, and in `klyro doctor`, Klyro asks the server for one harmless call of it. It asks at most twice, within a minute, sends nothing of your code, and runs nothing the model answers. When the model does not call the tool, no worker starts, and the `sandbox` row of doctor says why. Doctor keeps such a no for 5 minutes. One call shows little: the model may still fail to use the tool later, and the worker then goes quiet.

**What you will notice**

- Several workers share one server, so each gets slower. `maxWorkingSessions` limits how many run.
- When the server stops during a turn, Codex tells Klyro nothing and the session goes quiet. After a restart of the machine a worker is restored only once the server answers.
- After a change of `localModel` a running worker keeps its server and is not restored: start it again.
- When the worker fails at its first turn, run `klyro config set sessions.worker.effort null`: the server or the model may refuse an effort, and Klyro's check sends none.
- Klyro counts the tokens and shows no cost.

## When it does not work

- **Not installed or signed out:** check `command` and the sign-in under the account that runs Klyro.
- **Too old:** update Codex CLI. Version `0.147.0` is the oldest whose source has every option Klyro passes. An older one cannot turn off `view_image`, a tool that can send any picture on your disk to the provider.
- **Doctor does not know the folder `CODEX_HOME` names, or refuses its value:** set it to a plain absolute path or unset it, then run `klyro install` in that shell.
- **Isolation failed:** update Codex CLI. Until the check passes, go back to the earlier runtime for the blind pick, and unbind each helper as "Go back" says.
- **Doctor warns about `CODEX_HOME`:** helpers use `~/.codex`. Run `klyro runtime sign-in <id>`, or `codex login`, without `CODEX_HOME` if there is no sign-in there.
- **No pick on a decision:** Klyro drops an unfinished answer, one that used a tool, and one that names no offered option. Check that your account can use the model.

## Go back

Restore the two `inbox` values you noted, or remove the keys if they were not there. For each helper bound to `cx`, run `klyro role set <name> model default` if you gave it a Codex model, then `klyro config set sessions.agentRuntimes.<name> null`. Take the worker off it as [Let a worker run on it](#let-a-worker-run-on-it) says. Then remove the `cx` entry and run `klyro doctor`.

## How it is built

The implementation is in `src/runtimes/codex/`: the one-shot ask, the helper run, the probe, the isolation checks, the rendering of the security policy, the hook adapter, the screen reader, the reader of Codex's session files, and a session's sign-in check, command line, settings file, hooks and server. Everything about a session is written from Codex's source at 0.180.0. The only session role it names is the worker (`CODEX_SESSION_ROLES`): a manager and the triage have no sandbox, which is what holds Klyro's rules on Codex. [SPEC.md "AI runtime"](../../SPEC.md#ai-runtime) has the details, and [Adding an AI runtime](../runtimes.md) how the interface works.

**A home folder of their own.** Codex reads its settings, sign-in, hooks, MCP servers and rules from one folder. Yours would run your hooks, MCP servers and `notify` program outside a session's sandbox, and Codex has no option to leave them out. So Klyro's Codex sessions use `codex-home` in Klyro's state folder. `src/runtimes/codex/home.ts` makes it ready before each start:

- It makes the folder readable only by you, and writes a fresh `config.toml` that keeps the sign-in in a file and saves no prompt history. A folder you trusted in one session is not trusted in the next.
- It removes what every later session would load: hooks, rules, `AGENTS.md`, agents, plugins, memories, `.env`, `environments.toml`, and all skills but Codex's own.
- It leaves the session files, the sign-in and everything else. It refuses to start when the folder, its `config.toml` or its `auth.json` is not what it should be, such as a link.

The sign-in there, `codex-home/auth.json`, is no copy of yours: two folders that renew one sign-in can sign you out. No session, ask or helper may read it, and no session may change anything in the folder.

**What a start does.** Klyro prepares that folder and writes one settings file for the session in it, `klyro-<random>.config.toml`, with the permission profile (`src/runtimes/codex/session-profile.ts`), the hooks and one server. The command line names that file and sets again what must hold: no approval is ever asked, and web search, agents, plugins, memories and similar features are off.

**What a session reads.** Codex loads no Klyro plugin, skill or helper agent. So Klyro's start hook gives a session all its instructions as text, again after a resume and a compaction: the shared rules, [`plugin/rules/codex.md`](../../plugin/rules/codex.md) with what differs from Claude Code, and the role's whole playbook. Nothing wakes a Codex session when a background command ends, so a worker that waits for CI or a review ends its turn, and Klyro sends it a message when to go on.

**The hooks and the server.** Codex runs a hook only when it is trusted. The settings file gives that trust to Klyro's five hooks, by a hash of each, and to no other. The commands a worker runs with your sign-in, such as `klyro change view` and `klyro worker push`, go through the server `klyro` and its one tool, `run`. In the shell they are refused, with a text that names the tool.

**The check of the profile.** While the worker role is bound to a Codex runtime, the `sandbox` check of `klyro doctor` tries such a profile with `codex sandbox`, on files made for it in Klyro's state folder and removed afterwards. A program must be able to write where a worker may, and must be refused a denied file, the protected files of the clone, the other worktree, the profile itself and a direct connection to a local port. It also asks the proxy Codex starts for the command to reach `klyro-check.invalid`, a name that does not exist and is not on the profile's list, and only the proxy's refusal because of the list passes. Without a proxy, an answer or that reason the check fails. Klyro then looks at the files and the connections itself.

**The try at your Keychain.** On a Mac a second part follows, also before every start of a worker. Outside the profile, Klyro asks `security` for your keychain files, opens each without reading it, and looks in it for the item `gh` keeps for github.com and the one git's `osxkeychain` helper keeps. It never asks for the password, and uses only the exit code of `security`, not what it prints about an item. When there is one, a program under a profile for your real home folder, with your real `HOME`, tries to open the keychain file that holds it, without reading it, and looks for the item again. The check passes only when every file is refused and nothing is found. A sign-in in another keychain, such as the System one, counts the same. A file outside that is there but does not open proves nothing, so then no worker starts either. The answer is of that moment: each `klyro` command and each run of the runner that starts workers tries again, while doctor keeps an answer for up to an hour, so its row may not show a sign-in you added since.

**The session files.** `src/runtimes/codex/transcripts.ts` opens only files under `sessions` in the folder above, never in `$CODEX_HOME` or `~/.codex`, and follows no link there, so it opens no sign-in and none of your own Codex sessions. It takes token counts, times, ids, the model's name and a helper's type. Compressed (`.jsonl.zst`) and archived sessions are not read. The one-shot ask and the helpers save no session, so these files do not hold their token use. Klyro records what the blind pick's ask spent itself, and `klyro stats --cost` shows it under "One-shot calls"; the tokens of the helpers stay unknown.

**The screen.** `src/runtimes/codex/screen.ts` takes an input box for empty only when it shows Codex's dim placeholder, and otherwise holds back, so Klyro types nothing. It accepts Codex's folder-trust prompt only when every part of it is what Klyro expects, both paths included.
