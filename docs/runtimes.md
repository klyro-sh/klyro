# Adding an AI runtime

Klyro runs every session, helper agent and one-shot model call through one interface, and adding a runtime means implementing it, registering its kind and passing the contract suite. [Claude Code](runtimes/claude-code.md) is the default and runs every session role; [Codex CLI](runtimes/codex.md) answers the blind pick, runs read-only helpers and, as a preview no real Codex has run, workers, [Local Pi](runtimes/local-pi.md) answers one-shot asks only, and [OpenCode](runtimes/opencode.md), which no real OpenCode has run, answers the blind pick and runs read-only helpers. [SPEC.md "AI runtime"](../SPEC.md#ai-runtime) is the reference for what each operation does; trackers and code hosts have [a guide of their own](providers.md).

## The interface

`AgentRuntime` in `src/runtimes/types.ts` is the interface. Claude Code's implementation is wired together in `src/runtimes/claude-code/index.ts`, which also holds its id, kind, command, display name and capabilities.

| Members | What they do | Claude Code's file | Optional |
| --- | --- | --- | --- |
| Command lines | `launchArgs`, `promptArgs`, `parseLaunchArgs`, `launchOptions`, `ask`, `resumeArgs`, `runHelper`: a session's start and resume, the one-shot ask, and a helper agent as its own process. With `confined`, which only a track author's session has, `launchArgs` gives the session only the tools the runtime names for it and nothing of the owner's or a repository's own setup, and `parseLaunchArgs` reads it back; a runtime that cannot do that throws, with `track-author` in the message | `src/runtimes/claude-code/argv.ts`; `launchOptions` is in `src/runtimes/claude-code/index.ts` | Only `resumeArgs` (present exactly when `resume` is declared) and `runHelper` |
| Hooks | `hooks`: reads the runtime's hook calls as Klyro's events and writes Klyro's replies; a kind with hooks is also listed in `src/runtimes/hook-adapters.ts` | `src/runtimes/claude-code/hooks.ts` | No |
| Screen | `screen`: reads a session's state, input box, menus and folder-trust prompt off its terminal | `src/runtimes/claude-code/screen.ts` and `src/runtimes/claude-code/trust-prompt.ts` | No |
| Transcripts | `transcripts`: finds the session records and reads their token use; a source may also report compactions (`reportsCompactions`) and what a model's tokens weigh against each other (`tokenWeights`), and without them the token cost report shows both as unknown | `src/runtimes/claude-code/transcripts.ts`, `src/runtimes/claude-code/token-weights.ts`, `src/runtimes/codex/transcripts.ts` | Yes; required with `transcripts-with-usage` |
| Weekly usage | `weeklyUsage`: how much of the account's weekly usage is spent, when it resets and when a session last said so, or `undefined` when that is not known | `src/runtimes/claude-code/status-line.ts`, `src/runtimes/codex/weekly-usage.ts` | Yes |
| Security | `security`: names the credential files, renders the security policy and says whether the sandbox can run | `src/runtimes/claude-code/settings.ts`, `src/runtimes/claude-code/sandbox.ts` and `src/runtimes/claude-code/credentials.ts` | No |
| Delivery | `delivery`: gives a session the rules, skills, owner's additions and helper agents, without the agents its input's `leaveOut` names (they run on another runtime, through `klyro helper`) | `src/runtimes/claude-code/plugin.ts` and `src/runtimes/claude-code/rules.ts` | No |
| Session setup | `sessionEnv`: the variables its sessions need beside Klyro's own; `prepareSession`: writes what a session reads at its start (see [Prepare a session](#prepare-a-session)) | None; Codex's are in `src/runtimes/codex/session-file.ts` | Yes, both |
| Catalog | `catalog`: the models and effort levels | `src/runtimes/claude-code/index.ts` | No |
| Probe | `probe`, `installHint`, `signInArgs`, `mcpAddArgv`, `mcpAddHttpArgv`, `askIsolation`: whether the CLI is installed, new enough and signed in, how to connect it to an MCP server that a command starts or that is at an address, and whether its one-shot isolation holds | `src/runtimes/claude-code/probe.ts`; `mcpAddArgv` and `mcpAddHttpArgv` are in `src/runtimes/claude-code/index.ts`; it has no `askIsolation` | Only `mcpAddArgv`, `mcpAddHttpArgv` and `askIsolation` |

### Prepare a session

Klyro gives a session its command line and one settings file. A runtime whose CLI needs more has two optional members:

- `sessionEnv(stateDir)` gives the variables its sessions need. Klyro sets them for tmux and stores them in the launch record, so they may hold no secret. A restore compares them with the record, so the value must be the same for a first start and a later check, whatever a start created in the state folder. A name that starts with `KLYRO_`, or is `PATH`, `HOME` or `COMPOSE_PROJECT_NAME`, makes the start fail, and so does one that is not letters, digits and `_`, or that starts with a digit.
- `prepareSession(input)` writes what the session reads at its start, such as a config file. Klyro calls it right before each first start, resume and restart, with the launch command line (never a resumed one), the role, the folder, the parsed settings file, the state and home folders, the `PATH` the session gets, and Klyro's Node and `dist/bin.js`. It may run again for a session that has run before, so it writes the same files over. It returns `{ warnings }`, which Klyro shows the owner, and throws with a text for the owner when the session may not start. Then nothing starts, and a restart does not stop the running session.

On a resume and a restart the settings come only from bytes whose hash matches the launch record, so a changed settings file never reaches `prepareSession`.

## Capabilities

A runtime declares what it can do, from `RUNTIME_CAPABILITIES` in `src/runtimes/types.ts`. [SPEC.md "AI runtime"](../SPEC.md#ai-runtime) says what each one means and what Klyro does when it is missing.

- `file-deny-rules`
- `pre-tool-hook`
- `os-sandbox`
- `resume`
- `transcripts-with-usage`
- `helper-agents`
- `auto-compact`
- `remote-control`
- `tool-limits`
- `helper-confinement`

A session role does not start on a runtime that lacks a capability the role needs. `missingCapabilities` in `src/runtimes/capabilities.ts` computes the need:

| Capability | Needed by | When |
| --- | --- | --- |
| `pre-tool-hook` | every session role | always |
| `file-deny-rules` | every session role | while `sessions.sandbox.enabled` is on; for the track author, always |
| `os-sandbox` | the worker | while `sessions.sandbox.enabled` is on and `sessions.sandbox.whenUnavailable` is `refuse` |
| `os-sandbox` | the track author | always |

A runtime also names the session roles it can run, in the optional `sessionRoles`; without it, every role in `SESSION_ROLES` (`src/runtimes/choices.ts`): manager, worker, triage and `track-author`, which Klyro cannot start yet. Name fewer when Klyro can hold its rules on the runtime only for some roles. `codex` names the worker alone, since the rules there rest on a worker's sandbox, which a manager and the triage do not have. `roleRefusal` in the same file is the gate before every start and restore. It gives the first reason that applies: a missing capability, a role that is not in `sessionRoles`, a track author with `sessions.sandbox.enabled` off, a worker with `sessions.sandbox.enabled` off on a runtime whose `security.sandboxRequired` is true, a worker on a runtime with `runsLocalModel` whose context is below `MIN_WORKER_CONTEXT_TOKENS` or while a model is set for the worker, or a worker with `sessions.worker.allowPreviewRuntime` off on a runtime that has `workerPreview`. Set that optional member, a few words that say why, while something that holds a worker there was never tried on the real program; only the owner's switch then lets one run. Only `codex` has it. Put the roles in `RUNTIME_SESSION_ROLES` in `src/runtimes/catalog.ts` too, which the Roles page reads; `test/runtime-catalog.test.ts` fails when the two differ.

A track author's policy also has two `reach` rules, `web` and `connectors`: they take away the runtime's own tools that reach the web, and every MCP server and connector, since the OS sandbox holds shell commands only. `security.render` either renders both or throws with `reach` in the message, so a runtime that cannot hold them refuses the role; the contract suite checks it. `codex` refuses them, and the role too.

A read-only helper that runs as its own process needs `tool-limits` and one of two ways to keep it in its folder (`missingHelperCapabilities` in `src/runtimes/catalog.ts`). With `helper-confinement` the runtime's OS sandbox does it: implement `runHelper`, which checks the confinement before every run, and `helperIsolation`, the same check for doctor. Such a runtime runs only a helper bound to it, or an unbound one of a session whose role runs on it. Without it the runtime needs `file-deny-rules` and `pre-tool-hook`, and `os-sandbox` for a worker's helper.

## What a first version needs

SPEC.md's hard requirements are that a runtime can probe, launch a session, run a one-shot ask, read a session's state from its screen, deliver the role's rules and list its models. Without all six it cannot run a session. A one-shot-only kind needs the probe, the one-shot ask and the models.

Beyond those, a kind declares only the capabilities it has. It still implements every member that is not optional, and it passes the whole contract suite: a case about a capability the kind does not declare checks nothing, or checks that the member is absent.

A kind that loads no skills sets `delivery.playbookInText`: a worker's first prompt then names the playbook in its instructions, and the `session-start` hook must print the whole playbook (`sessionStartContext` in `src/plugin/hooks.ts`), as it does for `codex`. A kind without `helper-agents` needs nothing for its helpers: its sessions are told to run the four read-only ones with `klyro helper`.

A kind without `pre-tool-hook` can be bound to the decision inbox's blind pick, which is a one-shot ask, and with `helper-confinement` to a read-only helper, but to no session role. That is a sound first version, and `src/runtimes/codex/` began as one. It now declares `pre-tool-hook` too, beside `tool-limits`, `helper-confinement`, `transcripts-with-usage` (it reads Codex's session files), `file-deny-rules` (it renders every file rule), `os-sandbox` (`sandboxReadiness` tries a session's permission profile) and `resume`, so a worker can run on it; a manager and the triage are not in its `sessionRoles`. The Settings page offers a runtime without `pre-tool-hook` for no session role (`runsSessions` in `src/runtimes/catalog.ts`), and one without `os-sandbox` not for the track author (`sessionRuntimeIds` there).

`src/runtimes/local-pi/` goes one step further: it can never run a session, so its session members throw, and `src/config.ts` refuses it as the default runtime and for a session role. It has no sign-in, so its `signInArgs` is null and its probe's `signedIn` stays null, which doctor and the setup wizard then take as ready. Its probe's `problem` says why it cannot answer now. It runs only the cases in `ONE_SHOT_CASES` of the contract suite. `src/runtimes/local-server.ts` holds the read of a local server's model list, which `codex` with a `localModel` uses too: such a runtime also has a null `signInArgs`, none of the members about a sessions' sign-in, and `runsLocalModel`, the model and context the gate checks for a worker. Its `sandboxReadiness` then also tries whether the model calls Klyro's tool, and answers with the `cause` `model-server` when it does not, so that the refusals speak of the server and not of the sandbox.

`src/runtimes/opencode/` is of the same sort, and runs its program in the sandbox Klyro supplies with the owner's API key outside it. Its settings, catalog and capabilities are in a file of their own, `src/runtimes/opencode/settings.ts`, the only one `src/config.ts` and `src/runtimes/catalog.ts` import: loading a config must not load the key relay and the sandbox. Its probe lists the names in the secret store and never reads a value, and its `askIsolation` tries that sandbox. Its `runHelper` makes the same check before every run, then looks for an `rg` that starts in the sandbox; `helperIsolation` does both for doctor.

A runtime whose sessions do not use the sign-in its probe reads implements `sessionSignIn(stateDir)`: whether they are signed in, or null with a code when it cannot tell, and the command that signs them in. It only looks: it opens no file, runs no program, changes nothing and never throws. Where sessions need a newer version than the probe asks for, set `minSessionVersion`. `sessionNeeds` in `src/runtimes/session-needs.ts` decides when `klyro doctor` and the setup wizard ask: only while a session role is bound to the runtime and `roleRefusal` lets it run there, and, by `checksSessions`, only once the runtime is installed. The clerk applies the same rule to each role. `codex` has both: its sessions sign in from `codex-home` in Klyro's state folder and need 0.180.0. Without these members, the probe's answer counts for sessions too, as for `claude-code`. `sessionSignInPlace(stateDir)` gives the variables and the folder that sign-in is made with, for `klyro runtime sign-in <id> --sessions`. Where a variable moves the runtime's own sign-in, `refuseOrNoteOwnSignIn(env, stateDir)` throws a `Refusal` where none may be made, and otherwise returns what the owner should know first.

## Register it

The compiler reports a kind missing from these maps:

- `RUNTIMES` and `INHERITED_ENV_BY_KIND` in `src/runtimes/index.ts`: the kind's constructor, and the variable-name prefixes a session must not inherit.
- `RUNTIME_CATALOGS` and `RUNTIME_CAPABILITY_SETS` in `src/runtimes/catalog.ts`: its models and effort levels, and its capabilities.
- `RUNTIME_PROGRAMS` in `web/src/views/settings/validate.ts`: the program it runs when its entry names none, which the Settings page says before it adds one.
- `CREDENTIALS_BY_KIND` and `ENV_CREDENTIALS_BY_KIND` in `src/runtimes/credentials.ts`: its credential files under the home folder, and those in a folder that a variable names, such as `$CODEX_HOME/auth.json`.

Change these by hand too:

- `RUNTIME_KINDS` in `src/runtimes/choices.ts`: the kind itself, in a file the web app can import too. Start here; the maps above then stop compiling until they have it.
- `KnownRuntime` in `src/runtimes/index.ts`: add the kind's runtime type to the union.
- `SESSION_KINDS` in `src/runtimes/choices.ts`: only for a kind that runs sessions, with its name in `SESSION_KIND_NAMES` beside it. `SESSION_SCREENS` and `SESSION_TRANSCRIPTS` in `src/runtimes/index.ts` then stop compiling until they have its screen reader and its transcripts. A session's record keeps its kind, and Klyro reads a running session by that, not by its role.
- `runtimeEntry`, `RuntimeEntry` and `runtimeEntries` in `src/config.ts`: the kind's settings in the config file, their resolved type and their defaults.
- `CREDENTIAL_SEGMENT` in `src/plugin/hooks.ts`: the guard's own credential pattern. Add the kind's credential files.
- `PASSED_ENV` in `src/platform/index.ts`: only for a CLI whose config folder a variable names, as `CLAUDE_CONFIG_DIR` does for Claude Code and `CODEX_HOME` for Codex. Add the variable to `PASSED_ON` in `src/install.ts` too, so the scheduled jobs get it, and name the credential files in that folder in `ENV_CREDENTIALS_BY_KIND`.
- The `runtimes` help in `src/web/shared-settings-help.ts`: it names the kinds and their settings.

No compile error catches a missing entry in `CREDENTIAL_SEGMENT`. Check it yourself and name it in the PR.

Every file under `src/runtimes/` is already on the `KLYRO_EXTRAS` list in `src/pipeline/sensitive-paths.ts`, so the clerk asks the owner before it merges a new runtime.

Each constructor in `RUNTIMES` takes its own kind's settings, as `RuntimeEntry` types them. The entry in the config file holds every kind's settings as optional keys, so `parseConfig` refuses a key another kind owns.

Once it is registered, a configured runtime of the new kind shows its status in three places, all from `src/runtimes/status.ts`: `klyro runtime list`, `klyro doctor` (once something uses it) and its card in Settings > Safety > Runtimes, which reads `GET /admin/runtimes`. The badge's words are in `src/web/shared-runtime-status.ts`.

## Not behind the interface yet

These files outside `src/runtimes/` still import from `src/runtimes/claude-code/`:

- `src/config.ts`: the config entry's settings, permission modes and defaults, and the exported effort levels and helper models, are Claude Code's.
- `src/helper.ts`: `klyro helper` builds the helper plugin in Claude Code's plugin format.
- `src/commands/briefs.ts`: `klyro hook session-start` prepares the shell of Claude Code's Bash tool, unless the call is Codex's, and `klyro hook status-line` is Claude Code's status line command, which does nothing for another kind.
- `src/plugin/fast-hooks.ts`: runs that same status line command without loading the whole CLI.
- `src/plugin/hooks.ts`: the start context uses Claude Code's rules appendix and size limit, or Codex's appendix with the whole playbook and no limit.
- `src/sessions/activity.ts`: older activity records hold Claude Code's notification types.
- `src/sessions/restore.ts`: older activity records hold Claude Code's reasons for a session the owner ended.

Two more files are Claude-only without such an import, or inside `src/runtimes/`:

- `src/runtimes/default-screen.ts`: the screen reader used when a caller passes none is Claude Code's.
- `src/pipeline/trust.ts`: project settings files that keep Klyro from answering the folder-trust prompt still give a question on Claude Code, and only a note on any other kind (`blockingConfig`). The owner's approvals for a whole repository cover the kinds of `FOLDER_TRUST_KINDS` in `src/pipeline/repo-trust.ts`; a new kind needs the owner's decision first. Under such an approval, every kind but Claude Code gets the rules made for Codex (`codexTrustRules`), which saves the trust for the clone's root: the clone must be Klyro's own (`cloneProblem`, called by `standingProblem`), the settings files are looked for in the worktree and the clone (`standingConfig`), and a file found there gives a note and no question (`notCovered`). Check that all three fit a new kind before you add it to `FOLDER_TRUST_KINDS`.

A hook command names the runtime kind that sends the call: `klyro hook <name> --runtime <kind>`. Without `--runtime` it is Claude Code's. `src/runtimes/hook-adapters.ts` maps the kind to its adapter, and `claude-code` and `codex` have one. It may import only the adapters' own files, since the guard loads it on every tool call and a config that fails to load must not crash the guard. `src/plugin/hook-arguments.ts` lists the same kinds (`HOOK_KINDS`), for the check `src/bin.ts` makes before it loads anything else.

On Claude Code, `guard-bash` and `guard-file` allow a call they cannot read. On every other kind they, `guard-tool` and `ask` refuse it, and refuse also when the check itself fails or the kind has no adapter. A hook whose process never starts, or is stopped, cannot refuse: what happens then is the runtime's own setting.

A runtime whose settings need more than the policy, such as the session's worktree, makes them in a second step. Codex's `render` gives the whole policy as one plain object (`src/runtimes/codex/session-settings.ts`), whose hash the launch record can hold, and `sessionProfile` (`src/runtimes/codex/session-profile.ts`) makes the permission profile from it and the place. `prepareSession` (`src/runtimes/codex/session-file.ts`) writes it into the session's own settings file.

`sandboxReadiness` says whether the sandbox works on this machine, and must not rest on the CLI's word. Codex's (`src/runtimes/codex/session-readiness.ts`) runs a small program under a session's profile on disposable files, then looks at the files and at who connected to its listener; on macOS it also tries the owner's GitHub sign-in in the Keychain (`src/runtimes/codex/session-keychain.ts`). Set `sandboxRequired` on a runtime whose deny rules are part of its sandbox, as Codex's are: no worker then starts without it, whatever `sessions.sandbox.whenUnavailable` says, and `klyro doctor` says so. When the sandbox cannot open every writable folder of the policy, implement `closedFolders(writable, home)`: it returns the ones that stay closed, and doctor warns with their names. Codex's leaves out a folder that is a link or below one. Set `egressProxy` on a runtime that can send its sandbox's network to a proxy on a local port, as Claude Code can: its `render` then takes a policy whose sandbox names an `egressPort`. Without it, as on Codex, `render` must throw on such a policy, since the session's network would pass Klyro's egress proxy by. No policy names a port yet.

A runtime that sends every tool call to one hook uses `guard-tool`: the adapter names the tool, the guard makes that tool's checks, and a tool it does not know is refused. It exists only for a kind that fails closed.

Codex has an adapter, `src/runtimes/codex/hooks.ts`, and `src/runtimes/codex/session-hooks.ts` registers its hooks in each session's settings file, with the hash by which Codex trusts each one. It declares `pre-tool-hook` by the rule below, though no real Codex has run the hooks, so a worker on it is a preview (`workerPreview`). A worker on any kind that fails closed (`failsClosed`) gets its task only after the check at the start in `src/sessions/canary.ts`: the pre-tool hook must refuse one shell call and the stop hook must then answer, so such a kind needs both hooks, and a stop hook that can make the turn go on. It has its own screen reader too, `src/runtimes/codex/screen.ts`, which checks the folder-trust prompt too, so that Klyro can answer it once the owner signed.

**The rule:** a new kind may declare `pre-tool-hook` only once it has an adapter in `src/runtimes/hook-adapters.ts`, Klyro registers its hooks with `--runtime <kind>` in every session it starts, and a test shows a refused command, a refused file path and a refused unreadable call in that runtime's own format.

## Pass the contract suite

`runtimeContract` in `test/runtime-contract.ts` runs every case against a runtime, each on a fresh `RuntimeWorld`. The world holds the runtime and what only its test file knows: how to read its argv, hook output and settings back, and samples of its hook calls, screens, probe output and transcripts.

Each case runs isolated: one that starts a process, calls the network or leaves a file in the home or temp folder fails. Only a test file can mock a module, so each one needs its own `vi.mock` of `node:child_process` with functions that throw. Without it every case fails.

Copy one of the existing runs:

- `test/runtime-contract.test.ts`: Claude Code. It also shows that broken runtimes fail.
- `test/fake-runtime.test.ts`: a made-up runtime with its own formats, in `test/fake-runtime.ts`, also run with only its guard and deny rules.
- `test/codex-contract.test.ts`: Codex, a kind that runs only workers. Its samples are written by hand from Codex's source.
- `test/local-pi-contract.test.ts`: Local Pi, a runtime for one-shot asks only.
- `test/opencode-contract.test.ts`: OpenCode, which also runs helpers, with a scripted program search, run, sandbox check and search for `rg`. Its world has `sandboxedHelper`, for a runtime whose helper runs in Klyro's sandbox: it gives the case `confined helper` what the run received.

Keep recorded screens in a folder of the kind's own beside `test/fixtures/claude-code/`, with the CLI's version in the file name. Codex's, in `test/fixtures/codex/`, are built from the snapshots in its source, not recorded, and say so. A fixture holds no real account name, email, token or home folder: replace them before you commit.

| Case | What it checks |
| --- | --- |
| `identity` | The id, a known kind and capabilities, names that are not empty, and models and effort levels without repeats. |
| `capabilities match members` | `resumeArgs`, `transcripts` and the guard hooks are there when their capability is declared; `resumeArgs` and the guard hooks are absent when it is not. |
| `launch argv round trip` | `parseLaunchArgs` reads back everything `launchArgs` was given, for every model and effort level. |
| `confined launch` | A confined session's command line is read back as one, or `launchArgs` throws with `track-author` in the message. |
| `foreign argv` | `parseLaunchArgs` refuses an argv `launchArgs` would not build. |
| `prompt stays a prompt` | A prompt that looks like an option still reaches the CLI as the prompt. |
| `resume argv` | The resume argv keeps the launch argv in order and names the conversation once. |
| `ask` | One run with the prompt, environment and timeout given; a failure names the command and exit code and no environment value. |
| `hook events` | Each sample gives its event; unreadable input never throws, and stays a tool call on a guard hook. |
| `hook replies` | A refusal carries its reason unchanged; no reply prints nothing. |
| `screen` | Typed text, an empty box, menus, a running session and the trust prompt are told apart; suggested text stays out of a peek; an empty screen never throws. |
| `trust prompt` | The reader accepts the prompt for the right folder and cursor only, and names keys Klyro can press, the option the cursor starts on, and the project settings the runtime would load. |
| `security policy` | The settings hold each deny rule and the sandbox exactly, the same every time, and keep a session from loading an MCP server at any of Klyro's own addresses (`ownMcpAddresses`), with deny rules and without; a sandbox without deny rules throws. |
| `credential files` | Every session's deny list holds each file in `credentialPaths`. |
| `probe` | Ready, signed out, not installed and unreadable output are told apart, and none of the CLI's own text comes back. |
| `ask isolation` | `askIsolation`, where the runtime has it, fails when its CLI fails or does not start. |
| `confined helper` | A runtime with `helper-confinement` has `runHelper` and `helperIsolation`; the prompt is in no argument, a failing CLI gives an error and a failed check, and nothing but an empty `run/` stays in the state folder. |
| `delivery` | `plan` writes nothing and names the folder `prepare` builds, the owner's additions are in it, and the rules appendix exists. |
| `session environment` | `sessionEnv`, where the runtime has it, gives the same variables again, also before anything exists in the state folder, names each with letters, digits and `_`, and takes over none of Klyro's. |
| `transcripts` | A session's transcript is found, its token use read, and its conversation resumed only from its own folder. |

The suite does not check:

- that the real CLI enforces the settings `render` returns. Try it on a real install and say in the PR what you saw refused.
- that `credentialPaths` names every file the CLI keeps a credential in. Name those files in the PR, with how you found them.

## Security expectations

[SPEC.md "Session sandbox"](../SPEC.md#session-sandbox) is the policy a runtime enforces. The contributor's part:

- **Credential files are listed by kind.** Every session denies every kind's files, whichever runtime it runs on, so list them in `CREDENTIALS_BY_KIND` and not only in `credentialPaths`.
- **The renderer refuses a sandbox without deny rules.** `render` throws when `policy.sandbox` is set and `policy.rules` is null.
- **Errors never hold an environment value.** An error from `ask` or `runHelper` names the command, the exit code and the last line of what the program said. Build it with `exitError` in `src/runtimes/ask-error.ts`, which replaces every environment value of 8 or more characters, escapes control characters and cuts the text.
- **An ask says what it spent, or nothing.** `ask` gives `spent` in tokens (`newInput` with the tokens written to the cache, `cachedInput`, `output`), also on a failure whose output says it. Leave it out when the CLI does not report it or a count makes no sense; never fill in zeros. `runHelper` does not give it.
- **The probe returns only parsed values.** The version, and whether the CLI is signed in: never the CLI's own text, which may hold an email or an organisation.
- **The input box counts as in use when in doubt.** `typedText` returns a non-empty string when it cannot tell, so Klyro never types over the owner's text. `boxFound` says whether the box was found at all, and returns false when it cannot tell: a message from the page is typed only into a box that was found and holds nothing.
- **Two optional members for what a runtime does not tell Klyro.** `messageProblem` returns why a message may not be typed, for a CLI that takes some texts as commands; with it, every message needs an empty input box. `endedTurn` reads from the screen that a turn ended at the usage limit or on a lost sign-in, for a CLI that runs no hook then. Match only a row the CLI itself draws, never words a session could write. Claude Code's reader has neither.
- **Unknown spend is unknown.** A runtime without `transcripts` has its spend reported as unknown and never as zero.

## Keep the boundaries

`test/runtime-seam.test.ts` keeps Claude Code's command, flags, screen text, hook fields, transcript folders and settings keys inside `src/runtimes/claude-code/`; Codex's hook adapter may name the hook fields too, and its screen reader three texts both CLIs show. Codex's own screen text stays inside `src/runtimes/codex/`. A new kind adds the same checks for its own command, flags and screen text.

## Before you open the PR

1. Implement every member of `AgentRuntime` that is not optional, in a folder of the kind's own under `src/runtimes/`.
2. Declare only the capabilities the runtime has, and `pre-tool-hook` only by the rule in [Not behind the interface yet](#not-behind-the-interface-yet).
3. Register the kind in every place [Register it](#register-it) names.
4. Run `runtimeContract` against it from its own test file, with screens recorded from the real CLI.
5. Add its command, flags and screen text to `test/runtime-seam.test.ts`.
6. Write the kind's own page, `docs/runtimes/<kind>.md`: what the owner installs, its settings and the roles it supports. `test/runtime-docs.test.ts` fails without it.
7. Update `SPEC.md`: the kind, its settings and what it does for each operation.
8. Add the changelog entry, as [changes/README.md](../changes/README.md) says.
9. Name in the PR the kind's credential files, and what you saw its real CLI refuse.
10. Run `./zuke`.
