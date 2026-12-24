# Klyro: context for agents and reviewers

Klyro is the autonomous engineering orchestration layer. It coordinates AI coding agents, engineering workflows and development infrastructure to take work from an engineering objective to a verified, merged change. The AI, the tracker and the code host are pluggable providers. Today it runs Claude Code sessions and takes GitHub or Linear issues from a brief to a merged pull request. [README.md](README.md) says how to install and use it. [SPEC.md](SPEC.md) is the source of truth for scope: a change that goes beyond it updates SPEC.md first.

- Never work in the clone Klyro is installed from (`readlink -f "$(which klyro)"` names its `dist/bin.js`): the `klyro` command, the scheduled jobs and every session's plugin run from it, and `klyro update` stops on another branch or on local changes. Do not switch its branch, edit its files, move `main` or build there. If that is where you are, make a worktree beside it before the first edit: `git fetch`, then `git worktree add -b <branch> ../klyro-<name> origin/main`, with no slash in `<name>`. A Klyro worker already has its own worktree and makes none.
- Build and test only through Zuke: `./zuke` runs the full check CI runs. There are no npm scripts.
- Every dependency is pinned to an exact version; pin a new one to a version published more than about 7 days ago. On CI, the build checks registry signatures (`npm audit signatures` in the `audit` target; a local run skips it, since a worker's sandbox cannot reach sigstore), and `test/dependency-policy.test.ts` checks exact pins, licences, that the lockfile resolves only from the npm registry, and that the launchers install with `--ignore-scripts`. Dependabot (`.github/dependabot.yml`) proposes updates weekly after a 7-day cooldown.
- Every pull request adds a changelog entry, `changes/<branch-name>.md`, written for the owner: [changes/README.md](changes/README.md) has the format. The `changelog` target fails a pull request without one, except one Dependabot opened (by the author GitHub reports), and the owner reads the entries on the Updates page before updating.

## What Klyro is

- One person, their repos on GitHub, and their own Mac or Linux box. Nothing is hosted and no other service calls Klyro, except the owner's own devices over Tailscale when remote access is on.
- GitHub Issues is the default tracker and Linear an optional one, behind the tracker provider SPEC.md's "Providers" describes, and GitHub the only code host. Claude Code is the only AI runtime that runs sessions, behind the interface SPEC.md's "AI runtime" describes; behind it too, `codex` answers the decision inbox's blind pick and runs the read-only helpers bound to it, and `local-pi` answers one-shot prompts on a local model. On GitHub a **track** is a parent issue labelled `klyro:track`; its sub-issues are **tickets**, keyed `owner/repo#number`, and a ticket's status is one `klyro:*` label. On Linear a ticket is keyed `linear:workspace:owner/repo:APP-123`, its status is a team workflow state, and its PR closes it with `Fixes APP-123`. A ticket's **brief** is the `<!-- klyro:brief -->` section of its issue body. One ticket becomes one PR.
- One fixed pipeline with per-track switches, not a flow engine. SPEC.md's "Non-goals for v1" lists what is left out on purpose: deploys, release and QA sessions, a tracker other than GitHub Issues and Linear, a code host other than GitHub, sessions on an AI runtime other than Claude Code (and helpers on one, except read-only helpers on Codex), Projects v2, several Claude organizations.
- Written in TypeScript only. No Python, anywhere.

## Architecture

```mermaid
flowchart LR
  subgraph GitHub
    T["Track issue + ticket sub-issues<br/>labels = status"]
    PR["Pull requests, CI, reviews"]
  end
  subgraph Jobs["Scheduled jobs (launchd / systemd)"]
    R["runner · 15 min"]
    C["clerk · 10 min<br/>+ janitor, at most hourly"]
    D["daily · hourly<br/>snapshot, triage, scorecard"]
    S["inbox serve · kept alive<br/>web app + API"]
  end
  subgraph Sessions["Sessions on an AI runtime, today Claude Code,<br/>under tmux -L klyro"]
    M["manager · one per track"]
    W["worker · one per ticket<br/>own worktree, sandboxed"]
  end
  State[("~/.local/state/klyro<br/>events, decisions, sessions, clerk.json")]
  R -->|claims ready ticket, starts| W
  W -->|klyro worker push, gh pr create| PR
  C -->|reads, merges| PR
  C -->|appends events| State
  M -->|klyro events wait| State
  M -->|writes briefs, labels| T
  M & W -->|klyro decision post| State
  S -->|serves decisions, owner answers| State
```

- **Code decides, models judge.** The runner, the clerk, the janitor and the daily job make no model calls. Managers, workers, daily triage and their helpers run inside sessions. The decision inbox blind pick and explicit `local-ask` command are the only exceptions. Both use a tool-free one-shot ask.
- **Sessions never wait on chat.** A manager blocks on its track's event file (`klyro events wait`) without model calls. A question for the owner becomes a decision in the inbox; the session keeps working on what does not depend on it.
- **Only the clerk merges.** No session merges, enables auto-merge, approves its own work or sets a commit status by hand; the plugin's guard refuses each. The clerk merges a PR once its checks pass, someone other than its author approved the head, it settled, and the track's switches allow it.
- **One CLI.** `src/bin.ts` is the `klyro` binary. The hook commands the plugin runs on every tool call (`klyro hook guard-*` and the activity hooks) load only what they need; everything else loads the commander program in `src/cli.ts`.
- **One context.** `src/context.ts` builds every service from `ContextDeps` (paths, clock, process runner, environment), and commands and the web server get their services from it. Tests build the same services from fakes.

### The ticket pipeline

1. The owner runs a parent issue as a track (`klyro track add`) and starts its manager.
2. The manager writes each ticket's brief. Before a ticket moves from `klyro:new` to `klyro:ready`, the `klyro-premise-checker` helper checks the brief's claims about the code and the `klyro-brief-reviewer` helper reviews it. `klyro brief write --reviewed` stores the review's hash in the brief, and a ready brief counts only while the owner was its last editor.
3. The runner claims the top startable ticket of each active track (`klyro:working`) and starts a worker in `worktrees/<owner>/<repo>/<n>` (owner and repo lowercased) on branch `klyro/<n>`.
4. The worker delivers one PR with `Closes owner/repo#n`, pushes with `klyro worker push`, runs the quality gate (`klyro check scan`, the `klyro-security-reviewer` and `klyro-code-reviewer` helpers, `klyro check report`), and moves the ticket to `klyro:review`.
5. The clerk follows the PR, writes events (`pr-opened`, `ci-failed`, `changes-requested`, `merged` and the rest in SPEC.md "Pipeline") for the manager, asks the owner where a switch says so, and merges. After a run, at most once an hour (`janitor.intervalMinutes`), it runs the janitor.

## Repository map

| Path | What lives there |
| --- | --- |
| `src/bin.ts`, `src/cli.ts`, `src/version.ts` | The `klyro` entry point, the commander program, and Klyro's version for `klyro --version` and `GET /meta`. |
| `src/commands/` | One file per command group: `tracks` (and `ticket`), `briefs` (and `hook`), `sessions` (and `worker`), `pipeline` (runner, clerk, events), `decisions` (decision, inbox, passkey), `checks` (quality gate), `changes` (`klyro change` view, checks, list, threads, reviews, comments, open, edit, ready, rerun, comment, reply and resolve), `roles`, `helper` (a helper agent as its own process), `outside-commands` (a worker's listed commands, for its runtime), `local-ask` (one prompt to a local model), `remote`, `janitor`, `findings`, `memory` (remember, recall, forget), `mcp` (the MCP server and its write services), `overlaps` (the overlap check and accepting a pair), `extras` (away, snapshot, friction, triage, scorecard, stats, daily). Two exceptions: `admin.ts` registers no command; it builds the admin pages' service for `klyro inbox serve`. `comment-lines.ts` registers none either: it prints other people's comments, marked and escaped, for `changes` and `klyro worker issue`. |
| `src/mcp/` | The MCP server for the owner's own client (`server.ts`), over stdio by `klyro mcp` and over HTTP by `src/web/mcp.ts`, where the token's scopes pick the tools: five read tools over the track and inbox services, with untrusted text escaped, two write tools (a finding, a friction entry), and, over stdio only, `decision_withdraw`, which the owner confirms with a code typed in the client's dialog. |
| `src/refusal.ts` | `Refusal` and `InvalidRequest`: errors the CLI prints and the server answers with 409 and 400. |
| `src/activity-log.ts` | The activity log, `activity-log.jsonl`: who made each change in the web app or with a command in a terminal (client, device, signed or not). It has two writers: `dispatch` in `src/web/server.ts`, where `src/web/activity.ts` says which `POST` routes it records and what each line names, and `src/terminal-activity.ts`. Its one reader is the System page's Activity tab, through `src/web/activity-view.ts`; the words for its clients and actions are in `src/web/shared-activity.ts`, where a new recorded route needs a phrase. |
| `src/terminal-activity.ts` | The activity log's lines of the owner's terminal commands: the lists of commands that leave a line and that leave none, what each line names, the terminal check, and the one place that writes them, which only `buildProgram` in `src/cli.ts` calls. A new command goes in one of the two lists, except under `worker` and `hook`; `test/terminal-activity.test.ts` checks it. |
| `src/gates.ts` | The texts of the record Klyro leaves when a gate the owner loosened (`autoMerge` on, `requireSignature` off, on the track or in the config's `gates`; `gates.acceptResults`, `gates.messagePeople`, `gates.breakingChanges`, `gates.folderTrust`) lets a merge, an answer, a result, a manager's own decision or a worker's folder-trust prompt go ahead, and what `klyro decision post` prints for the last. |
| `src/owner-only.ts` | `refuseInSession`, the check that keeps a command the owner's, and the texts the owner-only commands and the guard share. |
| `src/context.ts` | Builds services from `ContextDeps`; the one place commands and the server get them. |
| `src/config.ts`, `src/settings.ts`, `src/paths.ts` | The zod config schema, the settings service the CLI and the page share (lock and `settings.log`), and the XDG paths. |
| `src/github/` | Octokit client: issues and sub-issues (GraphQL), pulls, and the request modules behind the code host and tracker; `labels.ts` holds the label names (`klyro:new` … `klyro:done`, `klyro:track`, `klyro:ask-before-merge`, `klyro:urgent`), the only place they are spelt; `comment-pages.ts` holds the comment fields, their checks and the page loop that `pulls.ts` and `issues.ts` share. |
| `src/codehost/`, `src/github/codehost.ts` | The `CodeHost` interface every pull request read and write goes through, its types (`LinkedPull`, `CommitStatus`, `ReviewSnapshot` and the rest), the ids it lets through (`SAFE_ID`) and the registry keyed by provider id (`codeHostFor`); its `reviewThreads`, `replyToThreadOnce` and `resolveThreadOnce` are behind `klyro change threads`, `reply` and `resolve`, its `changeVerdicts` behind `klyro change reviews`, and its `changeComments` behind `klyro change comments`; `src/codehost/verdicts.ts` holds the one rule for which reviews count and approve a head, which the GitHub code host, the clerk and that command share; `src/github/codehost.ts` is the GitHub code host, the only module that imports `src/github/pulls.ts` and `src/github/actions.ts`, the CI runs and jobs reads and the re-run behind the clerk's macOS re-run (`src/pipeline/macos-rerun.ts`) and `klyro change rerun` (`src/sessions/own-change.ts`), and the artifact download behind `klyro worker artifact` (`src/sessions/own-artifact.ts`) (test/codehost-boundary.test.ts checks both). It also obtains credentials (`obtainCredentials`) and reads branch protection, and is the only importer of `src/github/token.ts` and `src/github/protection.ts` (test/provider-boundary.test.ts checks it). `src/codehost/access.ts` holds `RepoAccess` (clone, git credentials and URLs, push access, CLI sign-in, origin's repo, change links, sandbox hosts), keyed by provider; `src/github/repo-access.ts` is the only place outside `src/github/token.ts` that starts `gh`, and no file outside `src/github` starts it (test/gh-boundary.test.ts checks the latter), but for the listed calls of a worker that `src/outside-commands.ts` runs. Outside `src/github`, no `.ts` or `.tsx` file in `src/` or `web/src` names github.com except the texts that test lists (test/github-host-boundary.test.ts checks it). One display-only read for the web app is outside both interfaces: `src/github/shipped-details.ts` (SPEC.md "Providers"). |
| `src/tracker/`, `src/github/tracker.ts` | The `Tracker` interface every ticket read and write goes through, its errors (`TicketNotFoundError`, `StatusConflictError`, `TicketWriteUnconfirmedError`), the registry keyed by provider id (`trackerFor`), and in `marks.ts` how a tracker marks Klyro's state on a ticket (`marksFor`, `TrackerMarks`), in `traits.ts` where trackers differ in how Klyro works with them (`traitsFor`), and in `closings.ts` which tickets a PR closes, per tracker (`trackerClosings`); its `readConversation` (a ticket with all its comments) is behind `klyro worker issue`, and its `createFollowUp` behind `klyro worker follow-up`; `src/github/tracker.ts` is the GitHub Issues tracker, the only module that imports `src/github/issues.ts`. The read cache of tracker answers is `ReadCache` (built by `createReadCache`), whose pause rejects with `RateLimitedError`; `src/github/tracker.ts` is the only importer of `src/github/search-cache.ts`. |
| `src/tracks/`, `src/tickets/` | The track registry (`tracks.json`) and service; the order tickets are claimed in (`claim-order.ts`); ticket refs, statuses, briefs and their review hash. |
| `src/paths-inside.ts` | Whether a path is inside a folder, with links resolved or not. |
| `src/shown.ts` | `shown`: text from GitHub, escaped and cut for the page. |
| `src/comments.ts` | The shape of a comment (`ThreadComment`, `ConversationComment`) that the code host and the tracker interfaces share. |
| `src/refs.ts` | `TicketRef` and `ChangeRef` and the provider-neutral helpers: refs are parsed, formatted, compared and turned into folder names and links only through these. It imports nothing from node, so the web app uses it too. |
| `src/linear/` | The optional Linear tracker: `config.ts` (the mapping and `linear.key`), `tracker.ts` (issues, and the receipts of reviewed briefs), `operations.ts` (the GraphQL it sends and the shapes of the answers), `client.ts` (the only place that calls Linear), `attachments.ts` (the PRs it attached to an issue, and which of them close it), `closing.ts` (the issues a PR's title or body closes), `visible-lines.ts` (the lines of a body Markdown shows as text), `refs.ts` (its ref codec), `doctor.ts` (doctor's Linear check). |
| `src/github/refs.ts` | GitHub's ref codec: the only place that reads `owner/repo#n` or an issue link, with `TicketRefError` and the repo name rules. |
| `src/github/ref-json.ts` | Refs in JSON as `{ owner, repo, number }`: the track cache's shape (`trackToJson`, `trackFromJson`) and the `refsAsJson` replacer the CLI prints refs with. |
| `src/pipeline/` | The runner, the clerk, `clerk.json` state, dependency checks on PR heads, and the sensitive-path gate's list (`sensitive-paths.ts`: files whose change the clerk asks the owner about, but for those `gates.sensitiveExcept` names), the overlap check (`overlaps.ts`: tickets of one repo whose briefs or PRs name the same files, and `overlaps.json`), and `waits.ts` (`runner-waits.json`: ready tickets held behind a stalled worker, for the Now page), `ci-runs.ts` (`ci-runs.json`: each ticket's failed CI run URL, recorded by the clerk with its `ci-failed`, for the Now page's Related links); `acceptance.ts` holds the clerk's acceptance of a `ships: none` ticket's result; `merge-hold.ts` holds the clerk's own hold for a merge answer: when it ends, and the "Hold it" that keeps it; `closed-tickets.ts` holds how the clerk follows a closed ticket whose tracker does not show its last status; `blocker-events.ts` holds the clerk's two events about waits no one works on (a `new` ticket that blocks others, a held ticket whose blockers all closed); `finished-track.ts` holds the clerk's question whether to close a track whose tickets are all closed, and what it does with the answer; `repo-trust.ts` holds the owner's standing folder-trust approval per repository (`klyro repo-trust`, `src/commands/repo-trust.ts`), which the clerk does not read yet; `actions.ts` holds the runner and clerk runs, merge approval and status moves that the CLI and the page share. |
| `src/sessions/` | Starting, messaging and stopping sessions under tmux; worktrees; the session registry and activity watch; the per-session settings file and sandbox (`sandbox.ts`); git that runs outside the sandbox safely (`safe-git.ts`); the read-protected path list the deny rules and `klyro check report` share (`protected-paths.ts`), the record of credential files in a folder a variable names (`credential-files.ts`), the one-time read of a file a worker named (`safe-read.ts`), and the issue a worker opens for work it leaves out (`follow-up.ts`). |
| `src/runtimes/` | The AI runtimes behind the `AgentRuntime` interface (`types.ts`): the registry and which runtime a role uses (`index.ts`), models, effort levels and capabilities per kind (`catalog.ts`), the check that a role's runtime has what the role needs (`capabilities.ts`), credential files per kind (`credentials.ts`), and the hook adapter per kind (`hook-adapters.ts`), which the hook commands use without loading the config. `claude-code/` is the only one that runs sessions; `codex/` answers the blind pick and runs read-only helpers, and has a hook adapter, a screen reader, a reader of Codex's session files (`transcripts.ts`), the home folder those sessions get (`home.ts`) and their permission profile (`session-settings.ts`, `session-profile.ts`), with the check that Codex holds a command to it (`session-readiness.ts`, and `session-check.ts`, the program it runs), for the sessions to come; `last-entry.ts` reads a transcript back to its last work line and `transcript-fields.ts` cleans the fields reports print, for both; `local-pi/` sends one-shot prompts through Pi to a local model. [docs/runtimes.md](docs/runtimes.md) says how to add one. |
| `src/plugin/` | The code behind the plugin's hooks: what `src/bin.ts` decides from a hook command's arguments (`hook-arguments.ts`), the guard (`hooks.ts`, `guard-hook.ts`, `heredocs.ts`, which finds the heredoc bodies the shell reads, and `substitutions.ts`, which finds the command substitutions the guard checks as their own commands) and activity records. |
| `src/helper.ts` | `klyro helper`'s checks and run: which helper, session, folders, runtime and environment (SPEC.md "Helper agents on another runtime"). Its read guard is `src/plugin/helper-guard.ts`, which fails closed. `src/outside-commands.ts` uses its session and folder checks, program folders and session environment too, so a change to those changes that server. |
| `src/outside-commands.ts` | `klyro outside-commands`: the MCP server over stdio that runs the commands of `EXCLUDED_COMMANDS` for one worker session, for a runtime that cannot run them outside its own sandbox (SPEC.md "Session sandbox"). Nothing starts it yet. Its command is `src/commands/outside-commands.ts`. |
| `src/runtime-command.ts` | Which file a runtime's command starts for `klyro helper` and `klyro outside-commands`, and the `PATH` it gets: never a program or folder a session can write. |
| `src/decisions/` | The decision store and inbox, the blind pick, local and remote passkeys (WebAuthn). |
| `src/events/` | The per-track event bus (`events/*.jsonl`) with counted ids, wait and ack. |
| `src/quality/` | The quality gate's scanners (gitleaks, osv-scanner, semgrep) and the report that sets `klyro/security` and `klyro/review`, and also `klyro/proof` from a `klyro prove` result; the scenario result that sets `klyro/scenario` (`scenario.ts`); the revert check behind `klyro prove` (`proof.ts`), the machine-wide turn and the load wait before its runs (`prove-queue.ts`), and its journal, which the guard also reads (`journal.ts`). |
| `src/janitor/` | Cleanup of worktrees, finished branches, session files and Klyro's Docker resources. |
| `src/remote/` | Tailscale: `tailscale serve` routes Klyro added, request checks, `whois`; `admin.ts` holds remote setup, off and enroll, shared by the CLI and the page. |
| `src/web/` | The HTTP server, the API route table and zod schemas (`api.ts`, `schemas.ts`, `schemas-admin.ts`), the views' data (`views.ts`), the ids, labels and titles of the Needs-you items (`needs.ts`), the admin pages' service (`admin.ts`), the owner's actions on the page (`actions.ts`), the types and texts the server and the React app share (`shared-actions.ts`, `shared-admin.ts`), the event stream (`feed.ts`), the remote listener (`remote.ts`), the old page addresses and where each leads (`pages.ts`). |
| `src/platform/` | Everything OS-specific: launchd, systemd, keep-awake, detached starts, and the path an open file names (`open-path.ts`). Nothing outside it calls an OS tool directly. |
| `src/setup/` | The `./zuke setup` wizard: its steps (`wizard.ts`), the terminal hand-over to the programs it runs (`terminal.ts`), and its entry point (`main.ts`). It is a build target, not a `klyro` command. |
| `src/install.ts`, `src/update.ts`, `src/reload.ts`, `src/updates.ts`, `src/autoupdate.ts`, `src/doctor.ts` | Scheduled jobs, the self-update, the rerun of a command that loaded while the update swapped its modules, the Updates page data, auto update's scheduled tick and its `auto.json`, and the health checks. |
| `src/away.ts`, `src/friction.ts`, `src/findings.ts`, `src/memory.ts`, `src/memory-digest.ts`, `src/scorecard.ts`, `src/snapshot.ts`, `src/triage-cost.ts`, `src/token-cost.ts`, `src/session-runtimes.ts`, `src/helper-runs.ts`, `src/local-time.ts`, `src/roles.ts` | Away mode, the friction log, the findings store, the repo memory (`klyro remember`, `klyro recall` and `klyro forget`), its daily digest (`klyro memory-digest`, a `daily` step registered in `extras`), the weekly scorecard, daily snapshots, triage cost, token cost per role and helper (both read transcripts through the role's runtime's `TranscriptSource`; Claude Code's is `src/runtimes/claude-code/transcripts.ts`, Codex's `src/runtimes/codex/transcripts.ts`), the runtime each session started on (`session-runtimes.jsonl`), the runs of `klyro helper` and their report (`helper-runs.jsonl`), dates and times in the owner's time zone for these reports, and per-role settings and prompt additions. |
| `web/` | The React and Vite app (the places Inbox, Board, whose view is still Now, Sessions, Shipped, Settings with its General, Roles, Tracks, Safety, Housekeeping, Access, Config file and History tabs, one shown at a time (`?section=`), System with its Health, Updates, Improve and Activity tabs, Memory, More (`/more`, in the phone's bar), Design (`/design`, not in the navigation) and the page that approves an OAuth client (`/oauth/authorize`, not in the navigation, in `web/src/views/Authorize.tsx`); Inbox, Sessions, More and that page over Tailscale), built into `dist/ui`. The owner's actions are in `web/src/`: the route each one calls in `run-action.ts`, the dialog in `action-dialog.tsx`, what it asks per action in `action-specs.tsx` and the button in `action-button.tsx`, and the passkey-signed config change in `signed-config.ts`; the track and ticket controls on Now are in `web/src/views/now/`. The sidebar and the phone's bar are in `web/src/Navigation.tsx`, its places in `web/src/places.ts` and its counts in `web/src/counts.tsx`. The live event stream is in `web/src/live.ts`. Sign-in on the localhost page and the Tailscale page: the token in `web/src/session.ts` (the only file that touches it), the reads of `/api/identity` in `web/src/identity.tsx`, and the sign-in screen in `web/src/views/SignIn.tsx`. The design tokens are in `web/src/tokens.css`, the Archivo font and its licence in `web/src/fonts/` (declared in `web/src/fonts.css`), the theme logic in `web/src/theme.ts`, and Klyro's own components (buttons, fields, badges, cards, tables, states, dialog, menu, tabs, toasts) in `web/src/components/`; [docs/design.md](docs/design.md) says how to use them. |
| `plugin/` | The Claude Code plugin every session loads: `rules/KLYRO-RULES.md`, the skills (`manager`, `worker`, `brief`, `decision-brief`, `gripe`, `triage`, `klyro`), the helper agents in `agents/`, `hooks/hooks.json` and the `bin/klyro` shim. |
| `api/openapi.json` | The API's OpenAPI 3.1 document, generated by `./zuke openapi`; a test fails while it is stale. |
| `test/` | Vitest suites, with `fake-github.ts`, a soft WebAuthn authenticator and shared helpers; the runtime contract suite every AI runtime passes (`runtime-contract.ts`) and the fake runtime (`fake-runtime.ts`). |
| `changes/` | One changelog entry per PR. |
| `docs/assets/` | The logo (light and dark) and the mascot, used by the README and the web app. |
| `.klyro/proof.json` | The test command `klyro prove` runs on Klyro's own PRs: `./zuke proof`, every suite but those in `test/local-port-suites.json`, which bind a local port the worker sandbox refuses. CI still runs them. |
| `build.ts`, `zuke`, `zuke.json` | The Zuke build and its launcher. The build generates every workflow in `.github/workflows/` (`ci.yml`, `ai-review.yml`, `scorecard.yml`), and CI fails while a committed one is stale. |

## State on disk

None of it lives in the repo. SPEC.md "Data and state" lists every file; the ones a change most often touches:

- `~/.config/klyro/config.json` (schema in `src/config.ts`), `tracks.json`, and `prompts/<role>.md`.
- `~/.local/state/klyro/`: `events/`, `decisions/`, `sessions.json` and `sessions/<name>/`, `clerk.json`, `passkey.json`, `remote-*.json`, `repos/` (one clone per repo) and `worktrees/`, `friction.log`, `activity-log.jsonl`, `findings.json`, `memory/` (one file per repo), `janitor.json`, `logs/`.
- Config and `tracks.json` change under a lock, and decisions under one lock with atomic writes. A new state file gets the same care, and an owner-only mode where it holds anything sensitive.

## Security model

SPEC.md "Threat model" and "Session sandbox" are the reference. In short:

- The owner's machine and every session on it are trusted. A finding that needs a hostile local process or a hand-forged state file is out of scope.
- In scope: secrets in the repo or logs, file and network permissions, anything reachable from outside the machine (the Tailscale listener, input from GitHub), and a session that follows instructions injected through GitHub text.
- Workers run in Claude Code's Bash sandbox, writing only their worktree, the temp folder and named package caches, and reaching only GitHub and the package registries. Deny rules keep credentials and Klyro's own state out of every session's reach.
- A command that runs outside a worker's sandbox is named by its subcommand in `EXCLUDED_COMMANDS` (`src/sessions/sandbox.ts`), never as a whole program. Git never runs unsandboxed on the model's command line: Klyro's own git calls name the git folder and work tree, turn off hooks, fsmonitor and filters, and check the clone before every call (`src/sessions/safe-git.ts`).
- On Claude Code, the only runtime that runs sessions, the guard hooks fail open, so the sandbox and deny rules are the boundary and the guard is a seatbelt. A hook command with `--runtime <kind>` for another kind refuses what it cannot check, except when its process never starts. A change that widens what a session can reach updates SPEC.md and the guard's tests in the same PR.
- The local web server answers only for `localhost` on the loopback; the Tailscale listener answers only requests that arrive through `tailscale serve` from the owner's own login. Every API call needs `X-Klyro: 1`, and every POST a JSON body and, if it sends an Origin, its own. Risky answers, remote settings changes, and changes on the local page that weaken a safety check need a passkey signature over the exact question or action.

## Design

- The web app uses Klyro's own small stylesheet, `web/src/styles.css`, on the design tokens in `web/src/tokens.css`: colour, spacing, type, radius, control size, elevation and z-index, with a light and a dark set. The owner picks System, Light or Dark in Settings > General > Theme (`web/src/theme.ts`, applied before first paint by `web/public/theme.js`); both themes meet WCAG AA. No third-party component library and no CSS framework: Klyro's own components are in `web/src/components/`. No colour or size literal outside `tokens.css`: add a token first. [docs/design.md](docs/design.md) has the tokens, the theme rules and the literal rule, which tests enforce.
- Each settings change on the page shows the CLI command it runs, before and after saving. The page and the CLI change settings through one service, so they never drift.
- Off the Mac, the React app shows only Inbox, Sessions, More and the page that approves an OAuth client while `remote.full` is off, and every view while it is on; the planned Flutter app is a separate client of `/api/v1`, built on its OpenAPI document. A new API route declares its remote rule (served, read-only, signed, or local-only) in the route table, and `appScope` when the mobile app's access token may open it; without one it may not, and a list in `test/remote-full.test.ts` fails until the route is on one side.
- Brand assets live in `docs/assets/`: `logo.png` (dark mark, for light backgrounds), `logo-dark.png` (light mark, for dark backgrounds) and `mascot.png`, the Klyro bee. The README picks the logo by colour scheme with a `<picture>` element.

## Writing code here

- TypeScript strict mode (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), Node 26 or newer, ES modules with `.js` import suffixes.
- Run programs through the injected `Runner` (`src/exec.ts`), without a shell. Take the clock from `Clock` (`src/clock.ts`), never `Date.now()` in logic a test covers.
- Validate everything read from disk or the network with zod, and fail with a message that says what to fix.
- Text Klyro writes for the owner is plain and short: what happened and what to do next.
- Keep the code OS-neutral outside `src/platform/`.

## Tests

- Vitest, run by `./zuke test` (happy-dom for the web app's tests). The full check runs on Ubuntu in CI, and on macOS on `main` only, once Ubuntu passes: GitHub is short of macOS runners, so a PR's macOS check is skipped. A failure on `main` files an issue on klyro-sh/klyro#576 (`reportMainFailure` in build.ts); a macOS job there that got no runner is re-run by the clerk. `./zuke webcheck` runs the browser checks of every view (layout, overlap, axe), and on Linux in CI compares screenshots with web/e2e/screenshots/ (`./zuke webshots` copies a failed run's new ones), in their own Linux CI job ([docs/design.md](docs/design.md) "Checks in CI").
- No test calls the real GitHub API or the owner's account: `test/fake-github.ts` stands in for it.
- No real sleeps: use a fake clock or an event. No real servers or subprocesses only to check how arguments are wired.
- Build a git repo once per suite where the tests can share it, not once per test.
- A security rule (a deny rule, a guard pattern, a sandbox path) gets a test that proves it refuses, not only one that it allows.

## Pull requests

- One change per PR, with its changelog entry. The PR body says what changed and why, what was reviewed, the findings declined or deferred with their reason, and what was not verified on a real machine (real Claude Code, Docker, Tailscale, a phone).
- A change of scope, behaviour or a security boundary updates SPEC.md in the same PR.
- Keep `./zuke` green before pushing; CI runs the same check.
- Every finding of an AI review keeps the PR at "changes requested", whatever its severity: a "Passed with findings" verdict and a low finding block the merge as much as a high one. The review's summary comment lists every open finding with its id, and that table is the list to settle, not the open threads: a finding can stand with its thread resolved. Settle each one by fixing it, or by contesting it in its thread or in a comment that quotes its id, until a review comes back with no findings.
- Every push to a PR starts an AI review that approves the PR or requests changes, so batch the fixes for a review's findings into one push. **Never comment `@klyro-worker-bee review` in a round where you push a commit**, before or after the push. The push already starts the review, and the comment would run it a second time: it cancels the review already running and pays for another.
- When you answer a review's open findings without pushing a commit (replying in a finding's thread, contesting it, or resolving its thread) while the PR still has "changes requested" or open findings, comment `@klyro-worker-bee review` on the PR as your last step, in a comment of its own that starts with the command: the review starts only on a comment whose text begins with it, so the command at the end of a longer comment starts nothing. Do the same when the review failed to run. A reply or a resolved thread starts no review, so without that comment the PR keeps "changes requested" and waits with nobody acting. Any other comment, such as a status note or a reply on an approved PR, needs no review, so do not ask for one (see "Token cost").

## Token cost

Klyro should be lean, efficient and fast: every model token it spends must bring value. All sessions count against the owner's usage limit: managers, workers, the daily triage, and any model step a job starts. A token spent while nothing happens, or on work code could do, is lost to real work.

- Code decides when a model runs: an event, a new input or a threshold, never a clock alone. Anything code can compute, count, match or group, code does.
- A model step that runs on a schedule or repeats (a scheduled job that starts a model, a polling loop) states:
  - its threshold: the new input it needs before it calls a model;
  - its cost report: what it spent against what it found;
  - its stop rule: when its model part turns off because it brought no merged fix or acted-on finding.
  An empty run spends no model tokens.
- Scope narrows the cost; the model does not. Give a model step only the input it needs, never whole files or histories "for context". Pick a smaller model or a lower effort only where it shows no loss in quality.

A reviewer flags a change that:
- calls a model on a timer, or polls through a model;
- calls a model with no new input to act on, or where code would give the same answer;
- adds or changes a scheduled or repeating model step without a threshold, a cost report or a stop rule;
- loads a large always-read file (rules, skills, playbook) with text that only some runs need, where a file read on demand would do.
