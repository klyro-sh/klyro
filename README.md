<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png">
    <img src="docs/assets/logo.png" alt="Klyro" width="360">
  </picture>
</p>

<p align="center">
  <strong>The autonomous engineering orchestration layer.</strong>
</p>

<p align="center">
  Klyro coordinates AI coding agents, engineering workflows and development infrastructure to take work from an engineering objective to a verified, merged change.
</p>

<p align="center">
  Your repositories. Your AI providers. Your infrastructure. Your decisions.
</p>

<p align="center">
  <a href="https://github.com/klyro-sh/klyro/actions/workflows/ci.yml"><img src="https://github.com/klyro-sh/klyro/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/klyro-sh/klyro"><img src="https://api.scorecard.dev/projects/github.com/klyro-sh/klyro/badge" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A526-339933.svg" alt="Node 26 or newer">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey.svg" alt="macOS and Linux">
  <a href="https://github.com/zuke-build/zuke"><img src="https://img.shields.io/badge/built%20with-Zuke-orange.svg" alt="Built with Zuke"></a>
</p>

---

You set the objective and split it into tickets.
For each ticket, one AI agent writes a brief, others check it, and another delivers the change in its own sandboxed worktree.
Every change goes through a security and code review and your CI before it merges.
Plain code runs the routine steps between them, with no model calls: claiming tickets, following checks, merging what is green and approved.

When an agent needs you, it posts a decision to a local inbox instead of waiting in a chat, and keeps working on what it can.

Klyro reaches your AI, your tracker and your code host through provider interfaces.
[Providers](#providers) lists what ships today and what is planned.

**Klyro is built with Klyro.**
Its own features run as a track in this repository: a Klyro manager writes the briefs, and Klyro workers deliver the changes.
[The track](https://github.com/klyro-sh/klyro/issues/147) shows what it is working on.

<p align="center">
  <img src="docs/assets/mascot.png" alt="The Klyro bee, arms crossed, wearing a tool pack" width="180">
</p>

## Contents

- [Why Klyro](#why-klyro)
- [Providers](#providers)
  - [Linear tracker adapter](#linear-tracker-adapter)
- [How it works](#how-it-works)
- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [The web app](#the-web-app)
- [Your phone, over Tailscale](#your-phone-over-tailscale)
- [Safety](#safety)
- [Configuration](#configuration)
- [Update](#update)
- [Build and contribute](#build-and-contribute)
- [Documentation](#documentation)
- [Acknowledgements](#acknowledgements)
- [License](#license)

## Why Klyro

- **Your repositories.**
  Agents work in clones and worktrees on your machine, and deliver each ticket as one change on your code host.
  Your tracker is the board: a ticket's status lives there, with no second board to keep in sync.
- **Your AI providers.**
  Klyro uses your AI's sign-in, on your own account.
  The AI runtime, the model and the effort are set per role, so each job can get the model that suits it.
- **Your infrastructure.**
  Klyro runs on your own Mac or Linux box.
  Nothing is hosted, and no other service calls it.
  It is cheap to leave running: waiting and checking happen in plain code, not in model calls.
  One exception is off until you turn it on: the lookout (`lookout.enabled`), which asks a model why a ticket is slow, at most 4 times in 24 hours.
- **Your decisions.**
  No agent merges, approves its own work or answers for you.
  Risky answers, such as a merge, are signed with your passkey (Touch ID on a Mac).

## Providers

Klyro reaches the outside world through three kinds of provider, each behind its own interface.
The pipeline, the decision inbox and the safety rules are Klyro's own; a provider plugs in underneath them.

The interfaces are in place, and the list of implementations is still short.
GitHub Issues is the default tracker, and Linear an optional one.
GitHub is the only code host today.
Claude Code runs the sessions by default; Codex CLI can answer the decision inbox's blind pick, run a read-only helper agent, such as the code reviewer, and, as a preview no real Codex has run, run workers.
A local model can answer one-shot prompts.
OpenCode can answer the blind pick and run a read-only helper agent with your own API key; no real OpenCode has run either.

| Provider | What it does | Ships today | Add one |
| --- | --- | --- | --- |
| AI runtime | Runs the sessions, their helper agents and one-shot model calls. | [Claude Code](docs/runtimes/claude-code.md), [Codex CLI](docs/runtimes/codex.md) for the blind pick, read-only helpers and, as a preview, workers (all three also on a local model), [Local Pi](docs/runtimes/local-pi.md) for one-shot prompts, and [OpenCode](docs/runtimes/opencode.md) for the blind pick and read-only helpers with your own API key | [docs/runtimes.md](docs/runtimes.md) |
| Tracker | Holds the tracks and their tickets. | GitHub Issues (default), [Linear](#linear-tracker-adapter) (optional) | [docs/providers.md](docs/providers.md) |
| Code host | Holds the branches, changes, checks and reviews. | GitHub | [docs/providers.md](docs/providers.md) |

GitHub tracks always work, and `providers.tracker` set to `linear` turns on Linear tracks beside them.
The code host is chosen per repo with `providers.codeHost` and `providers.repoCodeHosts`.
A role can run on its own runtime: set `sessions.<role>.runtime`.
The manager and the triage need Claude Code.
A worker can also run on Codex CLI (`sessions.worker.runtime`, with `sessions.worker.allowPreviewRuntime` on), as a preview written from Codex's source that no real Codex has run, and so can a read-only helper (`sessions.agentRuntimes.<name>`), which is no preview.
What either reads goes to your Codex provider, or to a [model server on your own machine](docs/runtimes/codex.md#use-a-model-on-your-own-machine) once you set one.
[A worker on such a server](docs/runtimes/codex.md#let-a-worker-run-on-your-own-model) is a preview too, which nobody has tried with a real server.
[Mix AI runtimes](docs/runtimes/mixing.md) shows one combination of them from start to end.
Manager and triage sessions on local models are planned in [klyro-sh/klyro#272](https://github.com/klyro-sh/klyro/issues/272) and not supported yet.

[SPEC.md "Providers"](SPEC.md#providers) describes what each provider does and where it is chosen.

### Linear tracker adapter

Set the Linear API key, then connect one team and the GitHub repo its tickets are worked on in:

```sh
klyro linear key set
klyro linear connect APP owner/app
```

`klyro linear teams` lists the teams the key can read.
`connect` takes a team's prefix or id, tests it, and saves the mapping and the tracker together.
It asks first when that replaces another mapping or stops a registered track.
`klyro linear disconnect` turns the tracker back to `github`; the mapping and the key stay.

On Klyro's Mac, the web app does the same under Settings > General > Providers, signed with your passkey: set the key in the row "Linear API key", then pick a team and a repo in the row "Linear connection", test them and save.
In the terminal, `klyro linear key set` asks for it without showing it, or reads it from standard input.
`klyro linear key status` says whether a usable key is set, and `klyro linear key remove` removes it.

To write the mapping by hand instead, put one like the following in `config.json` in the Klyro config directory:

```json
{"providers":{"tracker":"linear","linear":{"workspace":"example","prefix":"APP","team":"11111111-1111-4111-8111-111111111111","repo":"owner/app"}}}
```

Try `klyro track show linear:example:owner/app:APP-123` to read a parent without enrolling it.
Use Backlog, Todo, In Progress, In Review and Done workflow states.
Holds and merge approval use Klyro labels.
Review receipts cover the last body written through this adapter and its document revision.
An unknown editor requires review.

Connect the mapped repository through Linear’s GitHub integration and run `klyro doctor`.
Register the parent with `klyro track add linear:example:owner/app:APP-123`.
Include `Fixes APP-124` for its child in the GitHub PR description and verify that the PR appears on the Linear issue.
Klyro takes the PRs Linear attached to the issue and reads their reviews, CI and merge status from GitHub.
Only your own PR whose title or body closes the issue counts: a closing word and the id, such as `Fixes APP-124`.
"Part of APP-124" does not, but "does not fix APP-124" does: like GitHub, Klyro reads no negation.
Klyro ignores PRs by others and from forks.
It refuses an open PR that is linked to another Linear issue or also closes a GitHub issue, and tells the track's manager why.

## How it works

An objective is a **track** in your tracker, and the steps towards it are its **tickets**.
One ticket becomes one **change** on your code host.
With GitHub, a track is a parent issue, its tickets are the sub-issues, a ticket's status is one `klyro:*` label, and a change is a pull request.

```mermaid
flowchart LR
  I["Track: your objective<br/>split into tickets"] --> M["Manager session<br/>writes and reviews briefs"]
  M -->|ready tickets| R["Runner<br/>every 15 min by default"]
  R -->|claims, starts| W["Worker session<br/>one ticket, one change"]
  W -->|change + quality gate| C["Clerk<br/>every 10 min"]
  C -->|green, approved, settled| G["Merged"]
  C -->|events| M
  M -.->|questions| D["Decision inbox"]
  D -.->|signed answers| M
  C -->|at most hourly| J["Janitor"]
```

| Piece | Runs as | Job |
| --- | --- | --- |
| `klyro` CLI | on demand | One binary for every command: tracks, tickets, sessions, the inbox, settings, install, update, doctor. |
| Runner | scheduled, every 15 minutes (`runner.intervalMinutes`) | Claims the top startable ticket of each active track and starts its worker. With nothing startable it exits, no model call made. |
| Clerk | scheduled, every 10 minutes | Follows each change and its CI, merges what is green, approved and settled, writes events for managers, keeps the ready floor, and runs the janitor at most hourly. |
| Manager | An AI session under tmux, one per track | Writes each ticket's brief, has it fact-checked and reviewed, answers its workers, asks you through the inbox. |
| Worker | An AI session under tmux, one per ticket | Delivers the ticket as one change in its own git worktree, inside a sandbox, and works through review findings. |
| Decision inbox and web app | kept running (`klyro inbox serve`) | The local web app, on `http://localhost:6767`: the Inbox, where decisions wait, and the Board, Sessions, Shipped, Memory, Environments, System and Settings. |
| Janitor | after a clerk run, at most hourly | Removes what workers leave behind: worktrees, finished branches, session files and Klyro's own Docker resources. Closes old findings that only one session saw. |
| Session plugin | inside every session | Klyro's rules, skills, helper agents and the guard hooks. |

## Features

- **Briefs that are checked before work starts.**
  A ticket moves to ready only after a read-only helper checks the brief's claims about the code and a second one reviews it.
  A worker refuses a brief that changed after that review.
- **A quality gate before merge.**
  Each change gets a secret scan and an independent security and code review, recorded as commit statuses the clerk requires.
- **Per-track switches.**
  Merge on green or ask first, require a passkey signature, require brief review, pause a track, set its ready floor: `klyro track set`, or the Settings page.
- **Decisions, not chat.**
  Each decision brings its evidence, two or three concrete options and a recommendation.
  For important ones, a fresh model that never saw the recommendation picks too, and you see both picks.
- **Away mode.**
  Sessions never ask in chat: every question waits in the inbox.
  While you are away, they are also told so and keep working on what does not need you.
- **Per-role tuning.**
  Set the AI runtime, model, effort, auto-compact threshold and, on Claude Code, Remote Control of the manager, the worker and the triage session, and the model of each helper agent, and add your own prompt text, from the Settings page or, for all but the runtime, `klyro role`.
- **A janitor.**
  No more hundreds of gigabytes of abandoned worktrees and `node_modules`.
  Anything with unpushed work is kept and listed instead.
- **Self-improvement.**
  Sessions log what slowed them down.
  Once a day, a triage session groups the entries by cause and opens fixes against Klyro itself.
  Type `/klyro:gripe <what went wrong>` in any session to report a problem yourself; the triage then starts within the hour.
- **Snapshots and a weekly scorecard.**
  Throughput, time per stage, decisions, and fixes that did not hold.
- **Remote control.**
  Read every view and answer decisions from your phone over Tailscale, with its own passkey.

## Requirements

- macOS (launchd) or Linux (systemd user units)
- Node 26 or newer
- `git` and `tmux`
- `gitleaks`, for the quality gate's secret scan
- Optional: Tailscale, to reach Klyro from your phone

And what today's [providers](#providers) need:

- AI runtime: [Claude Code](docs/runtimes/claude-code.md) (`claude`) 2.1.314 or newer
- Tracker and code host: the GitHub CLI (`gh`), signed in with `gh auth login`

## Install

Clone the repo to where it will stay, then run the setup wizard.
The scheduled jobs run from this folder, so don't move or delete it.

```bash
git clone https://github.com/klyro-sh/klyro.git ~/klyro
cd ~/klyro
./zuke setup
```

The wizard builds Klyro, then goes through each step and asks before it changes anything:

1. **Tools:** `git`, the GitHub CLI (`gh`, signed in), `tmux`, Claude Code (`claude`) and `gitleaks`, which the quality gate runs.
   On macOS it offers to install the missing ones with Homebrew.
   A linked `klyro` needs Node 26 or newer on `PATH`.
2. **`klyro` on your `PATH`,** with `npm link`.
3. **Settings:** your time zone, how many workers may run at once, and a free port for the inbox page.
4. **Scheduled jobs** with `klyro install`, then a `klyro doctor` check.
5. **Your passkey,** registered on the inbox page with Touch ID.
   The page asks for a one-time code first; the wizard offers to print it with `klyro identity code`.
6. **A first track** (with GitHub, an issue whose sub-issues are its tickets) and its manager session.
7. **Your phone,** over Tailscale (optional).

Run `./zuke setup` again at any time: it skips what is already done.
On Linux, if `klyro install` warns that the jobs would stop when you log out, run `loginctl enable-linger $USER`.

### Without the wizard

With the [requirements](#requirements) in place, from the clone:

1. Build it.
   The first run installs the dependencies.

   ```bash
   ./zuke smoke
   ```

2. Put `klyro` on your `PATH`.

   ```bash
   npm link
   ```

3. Schedule the jobs, then check the setup.

   ```bash
   klyro install
   klyro doctor
   ```

Run `klyro install` from the same shell setup you normally use.
The jobs keep that shell's `PATH` and the Node that ran the command.

## Quick start

The wizard can do the first three steps for you; these are the same steps by hand, with GitHub as the tracker and code host.

1. Print a one-time code, then open the inbox and register your passkey with it.
   On a Mac this is Touch ID.
   The code works once, within 10 minutes.

   ```bash
   klyro identity code
   klyro inbox url
   ```

2. Pick a parent issue in a repo you can write to, give it one or two small sub-issues, and run it as a track.

   ```bash
   klyro track add owner/repo#123
   klyro track show owner/repo#123
   ```

3. Start the track's manager.
   It writes and reviews each ticket's brief and moves it to ready.

   ```bash
   klyro session start manager owner/repo#123
   klyro session list
   ```

   `klyro session attach <name>` opens a session in your terminal; detach with Ctrl-b d.
   The web app's Sessions page (`http://localhost:6767/sessions`) shows the same terminal in the browser, and you can type into it there.

4. The runner claims ready tickets every 15 minutes; `klyro config set runner.intervalMinutes 5` makes it 5.
   To skip the wait:

   ```bash
   klyro runner
   ```

Then watch the Board.
What needs you waits in the Inbox, and each change merges once the clerk finds it green, approved and settled.

## The web app

`klyro inbox serve` runs as a kept-alive job and serves a React app on `http://localhost:6767` (`inbox.port`).
It answers only on the loopback address, and asks you to sign in with your passkey.
The first sign-in of a passkey it does not know yet needs a code from `klyro identity code`, run in a terminal outside Klyro sessions.
`klyro config set identity.signIn false` turns sign-in off, which lets any local program act as you.

The app has these places:

- **Inbox**: Everything that needs you, beside the open one: questions, merges to approve, stuck sessions, sign-ins and failed setup checks.
  Answer or act there, and sign with your passkey when a decision needs it.
- **Board**: A row per track with what is up next, building, in review and shipped, its manager and its options; on a phone, a track picker and the stages under each other.
  Each ticket opens beside the board with where it stands, its actions and its links.
- **Sessions**: Every manager, worker and triage session by track, with what it does now.
  Open one to see its terminal, type into it, send it a message or stop it.
- **Shipped**: Tickets merged in the last 7 days, by day.
  Open one to see what changed, its review, checks and size, and what comes next.
- **Memory**: What sessions learned about each repository, and your own rulings.
  Search the facts, retire one that no longer holds, or add a ruling.
- **Environments**: Which secrets workers may use, and where: named sets of secrets, each with its hosts, bound to a track or a repo, and the broker commands that use them: programs Klyro runs outside the sandbox with a secret.
  You sign what gives workers more with your passkey.
  Only on the localhost page.
  A worker on Claude Code with a track gets the secrets of its environment while `sessions.network.egressProxy` is on: it sees each secret's name, hosts and header, and a placeholder for its value.
  `klyro worker secrets` lists a worker's secrets and broker commands for it, and it runs a command with `klyro worker run`.
- **System**: Five tabs.
  - **Health**: the setup checks with their fixes, and what slows work down across your tracks.
  - **Updates**: what an update would bring, and the button that installs it.
  - **Improve**: what slowed sessions down, and the open findings.
  - **Activity**: who made each change.
  - **SBOMs**: the newest package list of each repo's default branch, to download.
- **Settings**: Track switches, away hours, time zone, session limits, safety, access, and each role's model, effort and prompt additions.
  A change waits until you press Save, and shows the CLI command it runs.

On a phone the same app has a bar with Inbox, Board, Sessions and More, and More leads to the other places.

The same server exposes a versioned JSON API (`/api/v1`) with an OpenAPI document in [`api/openapi.json`](api/openapi.json) and a live event stream, for clients such as a mobile app.

### Connect an MCP client

An MCP client you start, such as your own Claude Code, can use Klyro through an MCP server over stdio.
Run `klyro mcp --install`: it prints one `mcp add` command to run per configured AI runtime that is an MCP client (with the default config, one `claude mcp add` line), and changes nothing itself.
Five tools read your tracks and their switches, a track's tickets, one ticket with its brief, the decision inbox, and one decision.
Two write only local records, as you: a finding and a friction entry.
One takes back an open decision: your client shows you a dialog with a code, and only typing it withdraws the decision.
A client that cannot show such a dialog does not get this tool.
Decisions that need your signature, and the clerk's own questions, stay in the Inbox.
Klyro's own sessions cannot start it; they use the CLI.

A client on another device connects over HTTP, through Tailscale.
It needs passkey sign-in (`klyro config set identity.signIn true`) and remote access (`klyro remote setup`).
Run `klyro mcp --install --http` here and the line it prints there; the client then opens Klyro's page, where you approve it with your passkey.
It gets the same tools but the one that withdraws a decision, within the scopes you approved, and its writes carry its own id.
**Settings > Access** lists the clients you approved, and Revoke there ends one, from a phone too while `remote.full` is on.
In a terminal, `klyro identity clients` lists them with the ones that wait, and `klyro identity clients revoke <id>` removes one.

## Your phone, over Tailscale

Remote access is off by default.
To reach Klyro from your phone:

```bash
klyro remote setup
klyro remote status
```

`klyro remote setup` reads your existing `tailscale serve` setup first and takes a free HTTPS port (443, else 8443).
Run it again to move the route to a port you name (`--https-port <port>`), or after you change `remote.port`: the address then stays the same.
It never removes or replaces a route it did not add, and never turns on funnel.
Open the address it shows on your phone, then run `klyro remote enroll` on the Mac and enter the one-time code on the phone to register its passkey, which signs it in too.
A phone whose passkey was registered before Klyro kept a record of sign-in devices signs in once with a code from `klyro identity code` instead.
Requests are accepted only from your own Tailscale login, on an untagged device.
Settings changes and updates from the phone need that passkey's signature; role prompts change only on the Mac.

`klyro remote off` turns it off and removes only the route Klyro added.

### Push notifications

Klyro sends a push notification to the phones the mobile app registered for each new decision, each merge that asks for your approval, each question of a worker and each failed CI run on a ticket.
What comes within a minute is one push.
It goes straight through Apple and Google, with keys of your own.

- **Choose what sends one** in Settings > General, or with `klyro config set`: `push.decisions`, `push.merges`, `push.questions` and `push.failedChecks`, all on by default.
  With `push.quietHours` on, nothing is sent inside `awayHours`, and one push follows for what still waits.
- **What Apple and Google can read:** the title, which is a decision's question, or the ticket or pull request of a question or failed check, and an id that says nothing by itself.
  A question that holds a stored secret, or looks like it, is replaced with a fixed title.
  A worker's own text is never sent.

Get the keys first:

- **Apple:** in your Apple Developer account, under Certificates, Identifiers & Profiles > Keys, make a key with the Apple Push Notifications service (APNs) turned on, and download its `.p8` file.
  Apple offers that download only once.
  The key's id is on the same page, and your team id is under Membership details.
  A key for one environment only is set with `--environment production` or `--environment sandbox`.
- **Google:** in the Firebase console, under Project settings > Service accounts, generate a new private key.
  The download is a JSON file.

```bash
klyro push setup apple AuthKey.p8 --key-id ABCDE12345 --team-id TEAM123456 --environment both
klyro push setup google service-account.json
klyro push status
klyro push test
```

Klyro keeps the keys in its secret store, which needs SOPS and age, and never shows them again.
The files still hold the keys in the clear: move them to a safe place, such as a password manager, or delete them.
Setting a key again replaces it, and `klyro push remove apple` or `klyro push remove google` removes it.

`klyro push test` sends a test push to each phone the mobile app registered, and says whether Apple or Google accepted it.
That does not say that the push arrived: look at the phone.
`klyro doctor` says whether a key is set for each registered phone.

## Safety

Klyro assumes your machine and every session on it are yours.
What it guards against is a session that follows instructions injected through content from your tracker or code host, such as a ticket, a review comment or a dependency's code.

- **Workers run in a sandbox.**
  The AI runtime's sandbox (in Claude Code, Seatbelt on macOS and bubblewrap on Linux) lets a worker's commands write only its worktree, the temp folder and the package managers' caches, and reach only the code host and the package registries.
- **Credentials stay out of reach.**
  Deny rules cover SSH, cloud and code host credentials, Klyro's config, decisions and passkeys.
  A few named commands, such as `klyro worker push`, run outside the sandbox with their own sign-in, so the model never sees a token.
  On macOS a worker on Codex, a preview, starts only when a check finds the GitHub sign-in in the Keychain out of its reach; the check has limits, and has passed on a real Codex once, on one Mac ([Let a worker run on Codex](docs/runtimes/codex.md#let-a-worker-run-on-it)).
- **A guard on every session.**
  Hooks refuse merges, approvals, force-pushes, pushes to the default branch, hand-set commit statuses, downloads piped into a shell, and printing the code host's token.
- **Only the clerk merges,** and only what is green, approved by someone other than its author, and settled.
  With `requireSignature` on, a merge needs your passkey-signed answer.
- **`klyro doctor` checks your branch protection.**
  It names each repo whose default branch does not require a pull request, an approval and a status check, or lets admins bypass them.
  To keep a bypass on purpose, press Keep the bypass in System > Health, or run `klyro config set github.acceptedBypass '["owner/repo"]'`.

The full threat model is in [SPEC.md](SPEC.md#threat-model).
[docs/security/threat-model.md](docs/security/threat-model.md) lists each attack path with its defence and the gaps still open, [docs/security/evidence.md](docs/security/evidence.md) links each defence to the test or setting that proves it, and [SECURITY.md](SECURITY.md) says how to report a vulnerability.

## Configuration

Settings live in `~/.config/klyro/config.json`, validated on every read.
State, events and logs live in `~/.local/state/klyro/`.
Both follow the XDG variables, and `KLYRO_CONFIG_DIR` and `KLYRO_STATE_DIR` override them.

```bash
klyro config show                                # every setting, defaults included
klyro config explain maxWorkingSessions           # what a setting does, its default, range and risk
klyro config set maxWorkingSessions 2
klyro track set owner/repo#123 autoMerge false
klyro track name owner/repo#123 "Portal"           # a short name; "" goes back to the one from the issue title
klyro role set worker model opus
```

The Settings page changes the same files through the same service, under a lock, and logs every change to `settings.log`.

`providers.tracker` set to `linear` turns on Linear tracks beside GitHub ones, and `providers.codeHost` chooses the default code host.
Both default to `github`.
`providers.repoCodeHosts` gives a repo its own code host, keyed by lowercase owner/repo.
`klyro doctor` lists the providers in use.

### A local model for one-shot prompts

Klyro can send one-shot prompts through [Pi](https://pi.dev) to a model on your own machine: Rec with Flint, or an OpenAI-compatible server such as Ollama or LM Studio.
Add one or both of these to your configuration, with a model id your server lists:

```json
{
  "runtimes": {
    "flint": { "kind": "local-pi", "local": { "server": "rec", "model": "flint" } },
    "desk": { "kind": "local-pi", "local": { "server": "openai-compatible", "baseUrl": "http://127.0.0.1:11434/v1", "model": "qwen2.5-coder:7b" } }
  }
}
```

Start the server, run `klyro doctor`, then ask:

```bash
printf '%s\n' 'Summarize this test failure ...' | klyro local-ask flint
```

`inbox.blindPickRuntime` can name such a runtime too.
Sessions and helper agents cannot run on one; Codex CLI can run a read-only helper and, as a preview, a worker on a [model on your own machine](docs/runtimes/codex.md#use-a-model-on-your-own-machine).
[docs/runtimes/local-pi.md](docs/runtimes/local-pi.md) has the setup, the limits and what each error means.

## Update

```bash
klyro update
```

`klyro update` brings the clone up to date with the newest signed release, or with the branch it tracks if you chose that (see "Follow signed releases"):

- It refuses to run if the clone has local changes or commits the remote does not have.
- It checks the new version out into a separate folder (`.klyro-update/`) and builds it there.
  If the build fails, nothing changes.
- If the build passes, it swaps the new `dist/` and `node_modules/` in.
  If the new version does not start, it puts the old one back.
- A `klyro` command that happens to start while the folders are being swapped waits for the swap to finish and runs again on the new version, instead of failing with `Cannot find module` or `Cannot find package`.
- Before the swap it makes the new `dist/bin.js` executable, so the `klyro` command keeps working; if it cannot, nothing changes.
- It waits until no runner or clerk run is in progress, and keeps new ones from starting while it swaps and re-installs.
- It runs `klyro install` again, which restarts the inbox and records the Node that ran the update.
  It then runs `klyro doctor`.

`klyro doctor` fetches too, and warns when the clone is behind what it follows, or when `dist/` was built from a different commit.
`klyro update --force` rebuilds even when everything is current.

The re-install restarts the inbox.
A `daily` job that is running at that moment is stopped; it does its work on its next hourly run.

If an update is interrupted in the middle of the swap (the Mac sleeps, or you press Ctrl-C), the old `dist/` or `node_modules/` may be left in `.klyro-previous/`, and `klyro` may not start.
To recover:

1. Move each folder in `.klyro-previous/` back into the clone, replacing the one there.
2. Or delete `.klyro-previous/` and run `./zuke smoke` in the clone to build the checked-out commit.

`klyro update` refuses to run while `.klyro-previous/` holds anything, and says the same.

### Follow signed releases

Klyro updates to signed releases by default.
`updates.channel` says what every update follows: `klyro update`, System > Updates, auto update, the hourly check and `klyro doctor`.

- `release`, the default: only the newest release, a tag `vX.Y.Z` that its owner signed.
  Klyro checks the tag against `.github/allowed_signers` of the version you run, and builds exactly that commit.
  It never installs an older release, and never moves back.
- `branch`: each commit of the branch the clone tracks, as soon as it is merged.
  **Klyro checks no signatures there.**
  Choose it if you work on Klyro.

An install can be past the newest release: a fresh clone of `main`, or one that followed the branch until the update that made releases the default.
It stays where it is until the next release, and `klyro doctor` says `no signed release newer than` its commit.
To follow the branch instead:

```bash
klyro config set updates.channel branch
```

If your version already has the setting, you can run this before the update that changes the default, and nothing changes for you.
`klyro config set updates.channel release` goes back to releases.

On the Settings page the change needs your passkey.
If the config cannot be read, updates follow `release`, and `klyro update` tells you to repair the config.

What a check finds on `release`:

| Result | What it means | What to do |
| --- | --- | --- |
| A release is ready | A newer release has a good signature. | Install it with `klyro update` or in System > Updates. |
| No signed release newer than yours | Nothing to install, also when the branch has newer commits. | Wait for the next release, or set `updates.channel` to `branch`. |
| The release is refused | The newest tag fails a check. No lower one is taken instead. | Follow the message. A higher good release takes its place. |
| A tag differs from the remote's | The tag was changed on GitHub after your clone fetched it, or in your clone. | Compare it with the releases on GitHub, then follow the message. |
| The installed version lists no key to trust | Your version is older than the list of signers. | Run `klyro update` in a terminal. It prints the fingerprints and asks: answer yes only if they match ones you got from the owner another way. |
| The releases cannot be checked | A tool is missing or too old (git 2.34 and OpenSSH 8.2 or newer), or git cannot read the clone. | Follow the message. |

### Be reminded to release

If you sign Klyro's releases yourself, set `releaseReminder.repo` to the repository.
The Inbox then says when a release is due: `releaseReminder.afterDays` days (14) after the last one, or as soon as a security fix has merged.
With `releaseReminder.versionPullRequest` on, Klyro also opens the pull request that sets the new version, which you merge.
Both are off by default.
[docs/releasing.md](docs/releasing.md#let-klyro-remind-you) has the details.

### Update by hand

When `klyro update` itself cannot run, move the clone yourself.
**This path checks no signature**, so check the release's tag first:

```bash
git fetch origin main
git fetch origin refs/tags/v1.2.3:refs/tags/v1.2.3
signers="$(mktemp)"
git show HEAD:.github/allowed_signers > "$signers"    # the list of the version you run
git -c gpg.ssh.allowedSignersFile="$signers" verify-tag v1.2.3
git cat-file tag v1.2.3 | head -4                       # what the signature is about
git rev-parse 'v1.2.3^{commit}'                       # the commit to move to
rm "$signers"
```

`verify-tag` must say `Good "git" signature`, and the four lines must be `object`, `type commit`, `tag v1.2.3` and `tagger`.
The signature does not cover the name you fetched the tag under, so another name there means another signed tag, such as an older release.
If anything differs, stop.
Then:

```bash
git merge --ff-only <commit>
./zuke smoke
klyro install    # only if your jobs are scheduled
```

### Verify your install

```bash
klyro verify
```

`klyro verify` checks the clone Klyro runs from.
It prints one line per check and exits with 1 if any check fails:

- `dependencies`: every package in `node_modules/` holds the files of the tarball that `package-lock.json` names by its hash, and nothing else is there.
- `signatures`: npm verifies the registry signatures of the installed packages.
- `release`: the clone is at a release tag signed by a key that `main` on the remote lists, no file of it is changed or missing, none is added but what git's ignore rules match (yours too), and `dist/` says it was built from that commit.
- `build`: every file in `dist/` is the one that release published.
  It downloads the release's list of file hashes from GitHub, and `gh` verifies that Klyro's release workflow made that list from the tag's commit.

When `release` passes, its line shows the signer's name and the fingerprint of their key.
**Compare that fingerprint with one you got another way**, not from this clone or its remote: a clone of another repository passes with that repository's key.

`release` fails when the clone is past the newest release, as a fresh clone of `main` is; the line says so, and the next signed release brings it back to one.
If you follow the branch (`updates.channel` is `branch`), the line is `skip release:`, and it does not change the exit code.
Without a release that passed, there is nothing to compare the build with, and the next line is `skip build:`.

`warn build:` means that files in `dist/` differ from the published ones; it names the first five and does not change the exit code.
Your install builds `dist/` itself, and the same commit does not have to give the same bytes on another platform or Node version, so a difference is a reason to look and not proof of a change.
[docs/releasing.md](docs/releasing.md#check-a-release) says how to compare a build by hand.
`fail build:` means that the comparison could not be made, and says why.

It contacts the npm registry, and downloads the tarballs npm's cache does not hold (about 250 with an empty cache).
It also fetches the release tag and `main` from the clone's remote, so git may ask for your credentials.
The `build` check downloads from GitHub with `gh` and its sign-in.
It changes no file, branch, tag or index of the clone; in `.git` it leaves the objects it fetched, `FETCH_HEAD` and two refs under `refs/klyro-release/`.
`--json` prints the result as JSON.

`klyro doctor` and System > Health (Installed packages) show the last result: whether it passed, when it ran, and whether the dependencies or Klyro's build changed since, and whether the build differs from the published one.
A clone that is only past the newest release shows as a warning there, not as a failure.
They never start a check, so run `klyro verify` again when you want a new one.

## Build and contribute

The build is a [Zuke](https://github.com/zuke-build/zuke) build in `build.ts`.
The `./zuke` launcher needs nothing installed first: it uses Node 26 from `PATH` or downloads a pinned, checksum-verified one.

```bash
./zuke             # full check: audit, typecheck, test, compile, build the web app, smoke-test
./zuke test        # one target and what it depends on
./zuke --list      # every target
```

CI (`.github/workflows/ci.yml`) is generated from `build.ts`; running any target regenerates it, and CI fails when the committed file is stale.
It runs the full check on Ubuntu, and on macOS on `main` only, once Ubuntu passes; a failure on `main` files an issue.

There are no npm scripts.
To try the CLI from a checkout, run `./zuke compile` first, then `node dist/bin.js doctor`.
The compile step writes `dist/build.json` with the commit it built, which `klyro doctor` and `klyro update` read.

Before you open a pull request:

- Read [AGENTS.md](AGENTS.md) for the architecture, the code map and the rules every change follows, and [SPEC.md](SPEC.md) for what v1 is.
  A change beyond the spec updates it first.
- Add a changelog entry under [`changes/`](changes/README.md).
  CI fails a pull request without one, except Dependabot's.
- Keep `./zuke` green.
  Tests never call the real GitHub API, and never sleep for real.

## Documentation

| Document | What it covers |
| --- | --- |
| [SPEC.md](SPEC.md) | What v1 is and why: the pipeline, components, data, threat model and build plan. The source of truth for scope. |
| [AGENTS.md](AGENTS.md) | The architecture, the code map, and the conventions for people and agents working on Klyro. |
| [docs/releasing.md](docs/releasing.md) | How the owner cuts and signs a release, and changes who may sign. |
| [docs/runtimes.md](docs/runtimes.md) | How to add an AI runtime. |
| [docs/runtimes/claude-code.md](docs/runtimes/claude-code.md) | The Claude Code runtime: what it needs, its settings, and how to run a second install. |
| [docs/runtimes/mixing.md](docs/runtimes/mixing.md) | How to run roles and helpers on different AI runtimes: one example from start to end, and the way back. |
| [docs/runtimes/codex.md](docs/runtimes/codex.md) | The Codex CLI preview: how to let it answer the blind pick, run a reviewer or run a worker, what it can see, and how to go back. |
| [docs/runtimes/local-pi.md](docs/runtimes/local-pi.md) | The local model runtime for one-shot prompts: its settings, checks, limits and errors. |
| [docs/runtimes/opencode.md](docs/runtimes/opencode.md) | The OpenCode runtime for the blind pick and read-only helpers: its API key, settings, cost and errors. |
| [`plugin/rules/KLYRO-RULES.md`](plugin/rules/KLYRO-RULES.md) | The rules every Klyro session starts with. |
| [`api/openapi.json`](api/openapi.json) | The HTTP API, generated from the server's routes and schemas. |
| [`changes/`](changes/README.md) | One changelog entry per pull request, shown in System > Updates. |

## Acknowledgements

Klyro is heavily influenced by Devflow, an internal project at Payhawk created by Atanas ([@atkeranov](https://github.com/atkeranov)).
Atanas is the mind behind Devflow, and many of the ideas Klyro builds on began there.
Thank you, Atanas.

## License

Klyro is released under the [MIT License](LICENSE).
