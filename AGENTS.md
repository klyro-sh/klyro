# Klyro: context for agents and reviewers

Klyro is the autonomous engineering orchestration layer.
It coordinates AI coding agents, engineering workflows and development infrastructure to take work from an engineering objective to a verified, merged change.
The AI, the tracker and the code host are pluggable providers.
Today it runs Claude Code sessions and takes GitHub or Linear issues from a brief to a merged pull request.
[README.md](README.md) says how to install and use it.
[SPEC.md](SPEC.md) is the source of truth for scope: a change that goes beyond it updates SPEC.md first.

- Never work in the clone Klyro is installed from (`readlink -f "$(which klyro)"` names its `dist/bin.js`): the `klyro` command, the scheduled jobs and every session's plugin run from it, and `klyro update` stops on another branch or on local changes.
  Do not switch its branch, edit its files, move `main` or build there.
  If that is where you are, make a worktree beside it before the first edit: `git fetch`, then `git worktree add -b <branch> ../klyro-<name> origin/main`, with no slash in `<name>`.
  A Klyro worker already has its own worktree and makes none.
- Build and test only through Zuke, with one exception: single test suites run with Vitest directly, `./node_modules/.bin/vitest run <files>`.
  `./zuke` without a target is the full check, and CI runs it (see "Pull requests").
  There are no npm scripts.
- Every dependency is pinned to an exact version; pin a new one to a version published more than about 7 days ago.
  On CI, the build checks registry signatures (`npm audit signatures` in the `audit` target; a local run skips it, since a worker's sandbox cannot reach sigstore), and `test/dependency-policy.test.ts` checks exact pins, licences, that the lockfile resolves only from the npm registry, and that the launchers install with `--ignore-scripts`.
  Dependabot (`.github/dependabot.yml`) proposes updates weekly after a 7-day cooldown.
  `overrides` in `package.json` puts `@simplewebauthn/server` on the same `@peculiar/*` major as Klyro, because two copies break the passkey checks; remove it once that package asks for the major itself.
- Every pull request adds a changelog entry, `changes/<branch-name>.md`, written for the owner: [changes/README.md](changes/README.md) has the format, and says when an entry gets `security: true`.
  The `changelog` target fails a pull request without one, except one Dependabot opened (by the author GitHub reports), and the owner reads the entries in System > Updates before updating.

## What Klyro is

- One person, their repos on GitHub, and their own Mac or Linux box.
  Nothing is hosted and no other service calls Klyro, except the owner's own devices over Tailscale when remote access is on.
- GitHub Issues is the default tracker and Linear an optional one, behind the tracker provider SPEC.md's "Providers" describes, and GitHub the only code host.
  Claude Code is the default AI runtime and runs every session role; a worker can also run on Codex CLI, as a preview no real Codex has run.
  Both are behind the interface SPEC.md's "AI runtime" describes; behind it too, `codex` answers the decision inbox's blind pick and runs the read-only helpers bound to it, `local-pi` answers one-shot prompts on a local model, and `opencode` answers the blind pick and runs the read-only helpers bound to it with the owner's API key.
  On GitHub a **track** is a parent issue labelled `klyro:track`; its sub-issues are **tickets**, keyed `owner/repo#number`, and a ticket's status is one `klyro:*` label.
  On Linear a ticket is keyed `linear:workspace:owner/repo:APP-123`, its status is a team workflow state, and its PR closes it with `Fixes APP-123`.
  A ticket's **brief** is the `<!-- klyro:brief -->` section of its issue body.
  One ticket becomes one PR.
- One fixed pipeline with per-track switches, not a flow engine.
  SPEC.md's "Non-goals for v1" lists what is left out on purpose: deploys, release and QA sessions, a tracker other than GitHub Issues and Linear, a code host other than GitHub, sessions on an AI runtime other than Claude Code, except a worker on Codex as a preview (and helpers on one, except read-only helpers on Codex and OpenCode), Projects v2, several Claude organizations.
- Written in TypeScript only.
  No Python, anywhere.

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
    D["daily · hourly<br/>snapshot, triage, scorecard,<br/>lookout (off by default)"]
    S["inbox serve · kept alive<br/>web app + API"]
  end
  subgraph Sessions["Sessions on an AI runtime: Claude Code,<br/>or for a worker Codex CLI (preview),<br/>under tmux -L klyro"]
    M["manager · one per track"]
    W["worker · one per ticket<br/>own worktree, sandboxed"]
  end
  State[("~/.local/state/klyro<br/>events, decisions, sessions, clerk.json")]
  R -->|claims ready ticket, starts| W
  W -->|klyro worker push, klyro change open| PR
  C -->|reads, merges| PR
  C -->|appends events| State
  M -->|klyro events wait| State
  M -->|writes briefs, labels| T
  M & W -->|klyro decision post| State
  S -->|serves decisions, owner answers| State
```

- **Code decides, models judge.**
  The runner, the clerk, the janitor and the daily job make no model calls, except the daily job's last step, the lookout, which is off by default.
  Managers, workers, daily triage and their helpers run inside sessions.
  The decision inbox blind pick, the lookout and explicit `local-ask` command are the only exceptions.
  All three use a tool-free one-shot ask.
- **Sessions never wait on chat.**
  A manager blocks on its track's event file (`klyro events wait`) without model calls.
  A question for the owner becomes a decision in the inbox; the session keeps working on what does not depend on it.
- **Only the clerk merges.**
  No session merges, enables auto-merge, approves its own work or sets a commit status by hand; the plugin's guard refuses each.
  The clerk merges a PR once its checks pass, someone other than its author approved the head, it settled, and the track's switches allow it; one of the triage's, on no track, also needs the owner's answer, signed while `selfImprovement.requireSignature` is on, unless `selfImprovement.autoMerge` is on, auto update does not follow the branch and nothing in it asks; it needs a passed `klyro/security` and `klyro/review` unless `selfImprovement.qualityGate` is off.
- **One CLI.**
  `src/bin.ts` is the `klyro` binary.
  The hook commands the plugin runs on every tool call (`klyro hook guard-*` and the activity hooks) load only what they need; everything else loads the commander program in `src/cli.ts`.
- **One context.**
  `src/context.ts` builds every service from `ContextDeps` (paths, clock, process runner, environment), and commands and the web server get their services from it.
  Tests build the same services from fakes.

### The ticket pipeline

1. The owner runs a parent issue as a track (`klyro track add`) and starts its manager.
2. The manager writes each ticket's brief.
   Before a ticket moves from `klyro:new` to `klyro:ready`, the `klyro-premise-checker` helper checks the brief's claims about the code and the `klyro-brief-reviewer` helper reviews it.
   `klyro brief write --reviewed` stores the review's hash in the brief, and a ready brief counts only while the owner was its last editor.
3. The runner claims the top startable ticket of each active track (`klyro:working`) and starts a worker in `worktrees/<owner>/<repo>/<n>` (owner and repo lowercased) on branch `klyro/<n>`.
4. The worker delivers one PR with `Closes owner/repo#n`, pushes with `klyro worker push`, runs the quality gate (`klyro check scan`, the `klyro-security-reviewer` and `klyro-code-reviewer` helpers, `klyro check report`), and moves the ticket to `klyro:review`.
5. The clerk follows the PR, writes events (`pr-opened`, `ci-failed`, `changes-requested`, `merged` and the rest in SPEC.md "Pipeline") for the manager, asks the owner where a switch says so, and merges.
   After a run, at most once an hour (`janitor.intervalMinutes`), it runs the janitor.

## Repository map

- `.klyro/proof.json`: The test command `klyro prove` runs on Klyro's own PRs: `./zuke proof`, every suite but those in `test/local-port-suites.json`, which bind a local port the worker sandbox refuses.
  CI still runs them.
  Its `notTests` names the same suites as `test/local-port-suites.json`, sorted, each on a line of its own in both files, so that pull requests seldom conflict there: a new suite that binds a local port goes into both.
  Its `changedTests` is the Vitest command that runs the changed test files by themselves first.
  Both stop at the first failure (`--bail=1`).
  Its `ci` names the artifact in which CI's job `proof` keeps the result: `klyro prove` then runs no test on the machine and exits with 69.
- `api/openapi.json`: The API's OpenAPI 3.1 document, generated by `./zuke openapi`; a test fails while it is stale.
- `build.ts`: The Zuke build.
  The build generates every workflow in `.github/workflows/` (`ci.yml`, `ai-review.yml`, `scorecard.yml`, `website.yml`, `release.yml`), and CI fails while a committed one is stale.
  It also checks a pushed release tag (`./zuke releaseCheck`) and writes a release's files into `dist/release/` (`./zuke releaseAssets`); `release.yml` runs both when the owner pushes a `v*` tag, and publishes the release.
  `./zuke sandboxLive` runs only the tests that start the sandbox of `src/platform/process-sandbox.ts` for real; CI's job `sandboxLinux` runs it on Linux, where a refused sandbox fails it.
  `./zuke authorTrial` tries a track author's launch on the real Claude Code; only the owner runs it, in a terminal on macOS, never a session and no CI job.
- `changes/`: One changelog entry per PR.
- `docs/assets/`: The logo (light and dark) and the mascot, used by the README and the web app.
- `plugin/`: The Claude Code plugin every session loads.
  - `agents/`: the helper agents.
  - `bin/klyro`: the shim.
  - `hooks/hooks.json`: the hooks.
  - `rules/KLYRO-RULES.md`: the rules.
  - `rules/claude-code.md`: Claude Code's appendix to the rules; each runtime has one.
  - `rules/codex.md`: the appendix for workers on Codex.
  - `skills/`: the skills (`manager`, `worker`, `brief`, `decision-brief`, `gripe`, `triage`, `track-author`, `klyro`).
- `src/activity-log.ts`: The activity log, `activity-log.jsonl`: who made each change in the web app or with a command in a terminal (client, device, signed or not).
  It has two writers: `dispatch` in `src/web/server.ts`, where `src/web/activity.ts` says which `POST` routes it records and what each line names, and `src/terminal-activity.ts`.
  Its one reader is the System page's Activity tab, through `src/web/activity-view.ts`; the words for its clients and actions are in `src/web/shared-activity.ts`, where a new recorded route needs a phrase.
- `src/ask-runs.ts`: The record of the one-shot model calls Klyro makes for itself, the blind pick and the lookout (`ask-runs.jsonl`), with what each spent, for the token cost report.
- `src/autoupdate.ts`: Auto update's scheduled tick and its `auto.json`.
- `src/away.ts`: Away mode.
- `src/bin.ts`: The `klyro` entry point.
- `src/broker.ts`: `klyro worker run` (SPEC.md "Broker commands"): which broker commands a session has, the checks of one, its run outside the worker's sandbox with secrets in its environment, and the cleaning of its output.
- `src/cli.ts`: The commander program.
- `src/codehost/`: The `CodeHost` interface every pull request read and write goes through, and what stands behind it.
  Outside `src/github`, no `.ts` or `.tsx` file in `src/` or `web/src` names github.com except the texts that test lists (test/github-host-boundary.test.ts checks it).
  - `access.ts`: `RepoAccess` (clone, the checkout behind `klyro brief checkout`, git credentials and URLs, push and read access, CLI sign-in, origin's repo, change links, sandbox hosts), keyed by provider.
  - `codehost.ts`: the interface, its types (`LinkedPull`, `CommitStatus`, `ReviewSnapshot` and the rest) and the ids it lets through (`SAFE_ID`).
    Its `reviewThreads`, `replyToThreadOnce` and `resolveThreadOnce` are behind `klyro change threads`, `reply` and `resolve`, its `openChanges` behind `klyro change repo`, its `changeVerdicts` behind `klyro change reviews`, and its `changeComments` behind `klyro change comments`.
  - `download.ts`: the rules of a download the host answers with a redirect (no token to the second host, `https` only, the limits), for `src/github/actions.ts` and for `reportMainFailure`; it imports nothing, because build.ts loads its source.
  - `registry.ts`: the registry keyed by provider id (`codeHostFor` picks the host of a ref, `codeHostForRepo` the one the config gives a repo, `repoAccessFor` the `RepoAccess` of a ref).
  - `sign-in-row.ts`: the type and words of the answer about the sign-in, which the browser can load.
  - `verdicts.ts`: the one rule for which reviews count and approve a head, which the GitHub code host, the clerk and `klyro change reviews` share.
- `src/commands/`: One file per command group.
  Six exceptions register no command: `admin.ts`, `comment-lines.ts`, `io.ts`, `issue-text.ts`, `job-log.ts` and `session-texts.ts`.
  - `admin.ts`: registers no command; it builds the admin pages' service for `klyro inbox serve`.
  - `briefs.ts`: `brief` and `hook`.
  - `changes.ts`: `klyro change` view, checks, list, repo, threads, reviews, comments, open, edit, ready, rerun, comment, reply and resolve.
  - `checks.ts`: the quality gate.
  - `comment-lines.ts`: prints other people's comments, marked and escaped, for `changes` and `klyro worker issue`.
  - `decisions.ts`: decision, inbox, passkey.
  - `drafts.ts`: `klyro draft approve`, `return`, `publish`, `changes` and `settle`.
  - `egress.ts`: the egress proxy of every session.
  - `extras.ts`: away, snapshot, friction, triage, scorecard, stats, daily.
  - `findings.ts`: `klyro finding`.
  - `helper.ts`: a helper agent as its own process.
  - `io.ts`: the types of the terminal the commands get.
  - `issue-text.ts`: what `klyro worker issue` and `klyro ticket text` print of an issue.
  - `janitor.ts`: `klyro janitor`.
  - `job-log.ts`: picks and cleans the lines `klyro change checks --log` prints.
  - `linear.ts`: the owner's Linear API key, and `teams`, `connect` and `disconnect`.
  - `local-ask.ts`: one prompt to a local model.
  - `mcp.ts`: the MCP server and its write services.
  - `memory.ts`: remember, recall, forget.
  - `now.ts`: `klyro now`, the summary of how work is going.
  - `outside-commands.ts`: a worker's listed commands, for its runtime.
  - `overlaps.ts`: the overlap check and accepting a pair.
  - `pipeline.ts`: runner, clerk, events.
  - `push.ts`: the owner's Apple and Google push keys: `setup`, `status` and `remove`, and `test`, which sends a test push.
  - `remote.ts`: `klyro remote`.
  - `roles.ts`: `klyro role`.
  - `runtimes.ts`: `klyro runtime list` and `sign-in`.
  - `session-texts.ts`: refuses a session's text that holds a stored secret and lists the commands it checks and those it does not (a new recorded or `worker` command goes in one of the two lists).
  - `sessions.ts`: `session` and `worker`.
  - `tracks.ts`: `track` and `ticket`.
  - `verify.ts`: the check of the install.
- `src/comments.ts`: The shape of a comment (`ThreadComment`, `ConversationComment`) that the code host and the tracker interfaces share.
- `src/config.ts`: The zod config schema.
- `src/confirm.ts`: A yes or no question at the terminal; `klyro linear key remove`, `connect` and `disconnect` and `klyro draft publish` ask with it.
- `src/context.ts`: Builds services from `ContextDeps`; the one place commands and the server get them.
- `src/crypto/device-signature.ts`: The mobile app's signing key: its formats, signed bytes and signature check.
  A key is removed with its client, or with `klyro remote keys remove`; the only thing it signs is a decision answer, which `src/decisions/passkey.ts` checks with the forms and challenges in `src/decisions/device-answers.ts`, and the five decision routes of the Tailscale page take one with the app's access token and the scope `answer`, which the owner grants with a passkey on the approval page (SPEC.md "Native app keys").
  Its test vectors, `test/fixtures/device-key/vectors.json`, are shared with the app's repo.
- `src/decisions/`: The decision store and inbox, the blind pick, and local and remote passkeys (WebAuthn).
  - `decision-text.ts`: the one place that reads the formatting of a decision's text (paragraphs, lists, commands, inline code and links to GitHub); it imports nothing from node, so the web app uses it too.
  - `device-answers.ts`: the answers the mobile app's key signs.
  - `quoted-fact.ts`: other people's text as an evidence fact, escaped, quoted and cut to fit.
  - `section-question-id.ts`: the id prefix of the question about a changed approved section and the check for such a question; it imports nothing from node, so the web app uses it too.
- `src/dist-files.ts`: The one walk over the files of a build in `dist/`, with the list of what is no part of one, for the release's manifest (`distManifest` in build.ts) and `klyro verify`; it imports nothing of `src/`, because build.ts loads its source.
- `src/doctor-secrets.ts`: Doctor's `environments` check: which workers get no secrets and why, and what is wrong with a bound environment.
  It reads names alone, and no host, header or variable is in its texts.
- `src/doctor-store.ts`: Doctor's `secret store` and `egress proxy` checks: whether the store opens, and whether the proxy answers for each session that uses it, with a certificate limited to that session's hosts.
  No value, token, host, port or name of a secret is in its texts.
- `src/doctor.ts`: The health checks.
- `src/drafts/`: Drafts of tracks that do not exist yet (SPEC.md "The draft"); nothing makes one yet.
  - `added-ticket.ts`: the mark on a ticket that `klyro ticket add` opens on a published track, and when that command refuses.
  - `approval.ts`: the owner's passkey approval of one revision, whether it still counts and what changed since.
  - `approved-sections.ts`: whether the approved section of a published ticket changed, and who changed it; the runner asks it through `src/pipeline/section-gate.ts`, and `plan.ts` calls it.
  - `check.ts`: the plain-code check of a revision.
  - `issue-text.ts`: the titles and bodies of the issues a published draft becomes, with every text of the draft as data, their length limits, and the approved section of a ticket, found and hashed.
  - `model.ts`: the schemas, limits, revision hash and table of state moves.
  - `plan.ts`: the approved plan of a published ticket, as `klyro brief show --plan` prints it, or why there is none.
  - `problems.ts`: the shape of what `check.ts` and `secret-check.ts` report.
  - `publish-steps.ts`: the ordered steps of publishing a draft.
  - `publish-text.ts`: what `klyro draft publish` prints of a draft: who can read its issues, and the dry run.
  - `publish.ts`: the run that publishes an approved draft and goes on where it stopped, with the plan of it and who can read its issues; `klyro draft publish` starts it.
  - `review.ts`: the move to `in-review` that depends on the check.
  - `secret-check.ts`: the check's secret check through gitleaks.
  - `section-edits.ts`: the words for a recorded edit of an approved section, for the Inbox item and `klyro draft changes`.
  - `service.ts`: what the owner does with a draft: `DraftsService`, the one class the `/drafts` routes and `klyro draft` call.
  - `shared-rules.ts`: the rules the web app keeps too, for an id and the length of a reason, and the form and range of an edit's number.
  - `store.ts`: the store under `<state>/drafts/`, which also keeps the record of publishing and the sections approved after it (`sections.json`) with which of them the owner settled (`section-notices.json`), and names the tickets and the parent issues Klyro published.
  - `summary.ts`: what `klyro draft approve` prints of a draft, with every text of it behind a mark.
  - `text.ts`: the Markdown export and the diff for a person to read.
  - `unread-drafts.ts`: whether a draft that cannot be read published a track, by the track's event log; `src/pipeline/section-gate.ts` and `added-ticket.ts` ask it.
  - `visible-line.ts`: one line of other people's text with its hidden characters as escapes, also so that no two lines look alike.
- `src/egress/`: Klyro's egress proxy (SPEC.md "The egress proxy"), which the job `egress` runs while `sessions.network.egressProxy` is on.
  A worker's start, restore and stop make, renew and remove the session's file in `src/sessions/service.ts`, and the lines that give a session's commands the token and the placeholders of its secrets, and its tools the certificate file, are in `src/runtimes/claude-code/shell.ts`.
  Its command is `src/commands/egress.ts`, its job in `src/install.ts`.
  - `addresses.ts`: the addresses a name may not resolve to.
  - `allowlist.ts`: whether a list allows a host and port.
  - `audit.ts`: the log of used secrets, `secrets-audit.jsonl`: its lines, its one read, its cut to a size, and the lines of a broker run, which `src/broker.ts` writes and `klyro secret audit` prints.
  - `authority-files.ts`: the files with the certificate of a session's authority, in `egress-ca/` of the state folder, and doctor's read of one.
  - `authority.ts`: the certificate authority limited to a list of hosts, made for each session whose file names an environment, and what doctor finds wrong with its certificate; the only importer of `@peculiar/x509` and the packages it needs.
  - `bounded-read.ts`: what the reads of a session's egress file and of its certificate share: what a failed open means, and a read up to a limit.
  - `injection.ts`: the rules on a request that holds a secret's placeholder, with the scanner of its body, and the one rule for which placeholders a text holds, which `src/secret-store/outgoing.ts` uses too.
  - `misuse.ts`: the record of misused placeholders, `misuse.json`: its shape, its read, the recorder that `serve.ts` hands each misuse to, and how the owner settles an entry, on the page or with `klyro secret misuse settle`; the Inbox item is in `src/web/needs.ts`.
  - `proxy.ts`: one instance per session on proxy-chain, with its token, limits and answers; the only importer of `proxy-chain`.
  - `ready.ts`: the wait until a session's port answers.
  - `serve-log.ts`: the log of `serve.ts` with the limits on it.
  - `serve-secrets.ts`: the secrets of a session whose file names an environment, from the owner's environments, and the one place where the process reads the secret store.
    Its `countingSecrets` says which of them count now, for the proxy, the session's shell and `klyro worker secrets`.
  - `serve.ts`: the process that opens and closes instances as the sessions' files come and go.
  - `session-file.ts`: the file per session that holds its port, token and hosts, and may name its environment, with the choice of the port.
  - `tls-end.ts`: the connections of a secret's host, whose TLS the instance ends and opens again to put the value in; `serve.ts` gives an instance its secrets.
- `src/environments/`: The owner's environments (SPEC.md "Environments"), behind `klyro env` (`src/commands/env.ts`); `src/sessions/session-secrets.ts` gives a worker the one of its track or repo.
  - `model.ts`: the shape of `environments.json` and the rules on hosts, headers, prefixes and variables, and on a broker command's program, arguments and places; `src/broker.ts` runs one.
  - `service.ts`: the service behind the localhost page's `/environments` routes: the reads, the challenge and the store of each signed change, and the changes that need no signature.
  - `store.ts`: the store, which checks each entry's, broker command's and binding's passkey signature at every read and says what a ticket's worker gets (`forTicket`).
- `src/events/`: The per-track event bus (`events/*.jsonl`) with counted ids, wait and ack.
- `src/findings.ts`: The findings store.
- `src/friction.ts`: The friction log.
- `src/gates.ts`: The texts of the record Klyro leaves when a gate the owner loosened (`autoMerge` on, `requireSignature` off, on the track or in the config's `gates`; `gates.acceptResults`, `gates.messagePeople`, `gates.breakingChanges`, `gates.folderTrust`; `selfImprovement.autoMerge` on, `selfImprovement.requireSignature` or `selfImprovement.qualityGate` off) lets a merge, an answer, a result, a manager's own decision or a worker's folder-trust prompt go ahead, and what `klyro decision post` prints for the last.
- `src/github/`: Octokit client: issues and sub-issues (GraphQL), pulls, and the request modules behind the code host and tracker.
  - `actions.ts`: the CI runs and jobs reads and the re-run behind the clerk's macOS re-run (`src/pipeline/macos-rerun.ts`) and `klyro change rerun` (`src/sessions/own-change.ts`), the runs of pushes to a branch behind the release reminder (`src/release-steps.ts`), and the artifact download behind `klyro worker artifact` (`src/sessions/own-artifact.ts`).
  - `codehost.ts`: the GitHub code host, the only module that imports `src/github/pulls.ts` and `src/github/actions.ts` (test/codehost-boundary.test.ts checks both).
    It also obtains credentials (`obtainCredentials`) and reads branch protection, and is the only importer of `src/github/token.ts` and `src/github/protection.ts` (test/provider-boundary.test.ts checks it).
  - `comment-pages.ts`: the comment fields, their checks and the page loop that `pulls.ts` and `issues.ts` share.
  - `keychain-items.ts`: names the github.com items in the macOS Keychain.
  - `labels.ts`: the label names (`klyro:new` … `klyro:done`, `klyro:track`, `klyro:ask-before-merge`, `klyro:urgent`, `klyro:triage`), the only place they are spelt.
  - `ref-json.ts`: refs in JSON as `{ owner, repo, number }`: the track cache's shape (`trackToJson`, `trackFromJson`) and the `refsAsJson` replacer the CLI prints refs with.
  - `refs.ts`: GitHub's ref codec: the only place that reads `owner/repo#n` or an issue link, with `TicketRefError` and the repo name rules.
  - `release-manifest.ts`: the manifest of `dist/` that a release of Klyro published, downloaded with `gh` and read only once `gh` verified its provenance, for `klyro verify`.
  - `repo-access.ts`: with `release-manifest.ts`, the only place outside `src/github/token.ts` that starts `gh` itself (`sign-in.ts` names it for the sign-in terminal), and no file outside `src/github` starts it (test/gh-boundary.test.ts checks the latter).
  - `repo-labels.ts`: finds and creates a label in a repo.
  - `shipped-details.ts`: one display-only read for the web app, outside both interfaces, the code host's and the tracker's (SPEC.md "Providers").
  - `sign-in.ts`: judges the sign-in to GitHub for `GET /admin/code-host` (where Klyro's token comes from, whether GitHub takes it, whether sessions have one), holds the two sign-in commands doctor names too, and says what the localhost page's sign-in starts (`githubSignInPlan`).
  - `tracker.ts`: the GitHub Issues tracker, the only module that imports `src/github/issues.ts`, and the only importer of `src/github/search-cache.ts`.
  - `workflow-bot.ts`: the names GitHub gives the bot of a workflow's own token.
- `src/helper-runs.ts`: The runs of `klyro helper` and their report (`helper-runs.jsonl`).
- `src/helper.ts`: `klyro helper`'s checks and run: which helper, session, folders, runtime and environment (SPEC.md "Helper agents on another runtime").
  Its read guard is `src/plugin/helper-guard.ts`, which fails closed.
  `src/outside-commands.ts` uses its session and folder checks, program folders and session environment too, so a change to those changes that server.
- `src/identity/device-keys.ts`: The store of the mobile app's signing key, in `identity/device-keys.json`; `src/crypto/device-signature.ts` has the rest.
- `src/identity/removal.ts`: What a removal in the sign-in stores leaves when a step fails (`IdentityRemovalError`), and the texts, without a path, that say what remains and which command ends it, for the commands and both pages.
- `src/install.ts`: Scheduled jobs.
- `src/janitor/`: Cleanup of worktrees, finished branches, session files and Klyro's Docker resources, and the closing of old findings (`FindingStore.expire`).
- `src/job-failures.ts`: The count of scheduled job steps that keep failing and the friction entry each files (`job-failures.json`).
- `src/key-relay/`: The key relay (SPEC.md "The key relay"), which an OpenCode run uses: it adds the owner's API key, outside a sandbox, to the requests of a program inside.
  - `answers.ts`: what of an answer goes back.
  - `body.ts`: the read and parse of a body.
  - `exchange.ts`: the state and count of one request, and in a session the read of its answer to the end.
  - `listen.ts`: the port or Unix socket.
  - `providers.ts`: each provider's address, headers and form of an error.
  - `relay.ts`: the server with its token, limits and end.
  - `requests.ts`: the list of what a request to each provider may hold.
  - `usage.ts`: the token counts in a provider's answer, for the limit of a session.
- `src/linear/`: The optional Linear tracker.
  - `attachments.ts`: the PRs it attached to an issue, and which of them close it.
  - `client.ts`: the only place that calls Linear.
  - `closing.ts`: the issues a PR's title or body closes.
  - `config.ts`: the mapping and reading `linear.key`.
  - `connect.ts`: lists the teams, tests a mapping, and saves it with the tracker, for `klyro linear teams`, `connect` and `disconnect` and the localhost page's routes `/admin/linear-teams`, `/admin/linear-plan` and `/admin/linear-connection`; which registered tracks a save stops, and the words for it that the terminal and the page share, are in `src/web/shared-linear-connect.ts`, the row in `web/src/views/settings/LinearConnection.tsx`.
  - `doctor.ts`: doctor's Linear check.
  - `key.ts`: the key's status, setting and removing it, for the `klyro linear key` command and the Settings page; the key's rule and the question before a removal are in `src/web/shared-linear-key.ts`, the row in `web/src/views/settings/LinearKey.tsx`.
  - `operations.ts`: the GraphQL it sends and the shapes of the answers.
  - `refs.ts`: its ref codec.
  - `tracker.ts`: issues, and the receipts of reviewed briefs.
  - `visible-lines.ts`: the lines of a body Markdown shows as text.
- `src/local-time.ts`: Dates and times in the owner's time zone for the reports, such as the scorecard and triage cost.
- `src/markdown-lines.ts`: One sentence per line in Markdown: `SENTENCE_PER_LINE`, the files that hold it, `reflow`, behind `./zuke reflow`, and `unwrap`, through which the tests read those documents.
- `src/mcp/`: The MCP server for the owner's own client.
  - `server.ts`: the server, over stdio by `klyro mcp` and over HTTP by `src/web/mcp.ts`, where the token's scopes pick the tools: five read tools over the track and inbox services, with untrusted text escaped, two write tools (a finding, a friction entry), and, over stdio only, `decision_withdraw`, which the owner confirms with a code typed in the client's dialog.
- `src/memory-digest.ts`: The repo memory's daily digest (`klyro memory-digest`, a `daily` step registered in `extras`).
- `src/memory.ts`: The repo memory (`klyro remember`, `klyro recall` and `klyro forget`).
- `src/no-echo.ts`: A question at the terminal that shows nothing typed, for any secret the owner types.
- `src/one-shot-ask.ts`: One prompt of Klyro's own to a fresh agent without tools, with its time limit, its environment and its record: the blind pick's and the lookout's.
- `src/outside-commands.ts`: `klyro outside-commands`: the MCP server over stdio that runs the commands of `EXCLUDED_COMMANDS` for one worker session, for a runtime that cannot run them outside its own sandbox (SPEC.md "Session sandbox").
  The settings file of a worker's session on Codex registers it, and Codex starts it.
  Which text it takes is in `src/plugin/listed-commands.ts`, which the guard asks too.
  Its command is `src/commands/outside-commands.ts`.
- `src/owner-only.ts`: `refuseInSession`, the check that keeps a command the owner's, and the texts the owner-only commands and the guard share.
- `src/paths-inside.ts`: Whether a path is inside a folder, with links resolved or not.
- `src/paths.ts`: The XDG paths.
- `src/pipeline/`: The runner, the clerk, `clerk.json` state, and dependency checks on PR heads.
  - `acceptance.ts`: the clerk's acceptance of a `ships: none` ticket's result.
  - `actions.ts`: the runner and clerk runs, merge approval and status moves that the CLI and the page share.
  - `ask-again.ts`: what `klyro decision ask-again` and `ask-finding` do.
  - `blocker-events.ts`: the clerk's two events about waits no one works on (a `new` ticket that blocks others, a held ticket whose blockers all closed).
  - `canary-watch.ts`: when the clerk ends a worker whose check of the hooks did not pass.
  - `ci-runs.ts`: `ci-runs.json`: each ticket's failed CI run URL, recorded by the clerk with its `ci-failed`, for the Related links in the Inbox and on the Board.
  - `closed-tickets.ts`: how the clerk follows a closed ticket whose tracker does not show its last status.
  - `finding-answers.ts`: which answer about a held review finding counts and whether a "fix" still stands.
  - `finding-reply.ts`: the mark with which a worker's reply says that it fixed a review finding, written by `--fixed` of `klyro change reply` and `comment`; nothing else spells it; and the check of a finding id.
  - `finished-track.ts`: the clerk's question whether to close a track whose tickets are all closed, and what it does with the answer.
  - `holds.ts`: `holds.json`: why a manager put a ticket on hold and until when, for the Board alone.
  - `kept-findings.ts`: what the clerk does with a finding the AI review keeps when nobody asks the owner: the messages to the worker, the `finding-kept` events and their keys in `sent`.
  - `lookout-steps.ts`: the steps the lookout may name, who acts on each and their words; it imports nothing, so the web app can load it.
  - `lookout.ts`: the lookout (SPEC.md "Lookout"): which signals are due, the facts, the prompt, the check of the reply, the store of `lookout.json`, and one run, the last step of `klyro daily`.
  - `main-failure.ts`: how the clerk gives a failure of CI on `main` to a triage session, which `src/triage-start.ts` starts for it as for pull requests, or to the owner when it cannot (`main-failures.json`).
  - `merge-hold.ts`: the clerk's own hold for a merge answer: when it ends, and the "Hold it" that keeps it.
  - `merge-rules.ts`: the clerk's merge rules that need only the pull request (the settle time, what its files hold, whether it is ready, the quality gate and the evidence of a merge question).
  - `overlaps.ts`: the overlap check: tickets of one repo whose briefs or PRs name the same files, and `overlaps.json`.
  - `owner-merge.ts`: when a pull request waits only for the owner's own merge on GitHub, because the AI reviewer approves none with an accepted finding, and the texts of its Inbox item.
  - `reminders.ts`: the words with which the clerk repeats an event that still stands, and what tells a worker's question from its reminder.
  - `repo-trust.ts`: the owner's standing folder-trust approval per repository (`klyro repo-trust`, `src/commands/repo-trust.ts`), which the clerk does not read yet.
  - `secret-answers.ts`: what the clerk does once the owner added a secret that a worker asked for: it restarts the idle worker with its conversation, and tells the manager when it cannot.
  - `secret-misuse.ts`: the clerk's `secret-misuse` events, from the record the egress proxy keeps (`src/egress/misuse.ts`).
  - `section-gate.ts`: the runner's check that a ticket published from a draft still has the approved section, before it claims it: it holds a changed one, records the owner's own edit or signed yes as approved, and writes the `section-changed` events.
  - `section-lines.ts`: the changed lines of a section as the question to the owner shows them, escaped and packed into its evidence.
  - `section-question.ts`: the question to the owner about a changed section: its id, its evidence, which answer counts, and when Klyro takes it back.
  - `sensitive-paths.ts`: the sensitive-path gate's list: files whose change the clerk asks the owner about, but for those `gates.sensitiveExcept` names; and `TRIAGE_ALWAYS_ASK`, the files that always ask in a pull request of the triage, which `test/always-ask.test.ts` pins: a new file goes there or on that test's own list of what may merge.
  - `signal-kinds.ts`: the kinds of signals, which the web app loads too.
  - `signals.ts`: the signals (SPEC.md "Signals"): the kinds with their thresholds, the pass the clerk makes over every track and its reading of the computer at the end of a run, their texts, and the store of `signals.json`, which System > Health reads.
  - `taken-findings.ts`: when the clerk closes or releases a finding that a ticket took in.
  - `triage-changes.ts`: how the clerk follows the pull requests on the triage's record, asks about them and merges them.
  - `waits.ts`: `runner-waits.json`: ready tickets held behind a stalled worker, for the Inbox.
- `src/platform/`: Everything OS-specific: launchd, systemd, keep-awake, detached starts, Keychain lookups, the reading of the computer for the signals, and the sandbox Klyro supplies (SPEC.md "A sandbox Klyro supplies"), which an OpenCode run uses.
  Nothing outside it calls an OS tool directly, except `src/secret-store/`, which keeps the calls to the OS keychain, and what they need on each system, with the store that alone may use them.
  - `computer.ts`: whether the computer is short of memory or disk, or overloaded, and the name of the process that uses the most, for the clerk's signals.
  - `keychain-lookup.ts`: the lookups in the macOS Keychain that ask for no password.
  - `open-path.ts`: the path an open file names.
  - `process-sandbox.ts`: starting one program, or a server and the program that asks it, in Seatbelt or bubblewrap and the check of its hold, the one file callers import; its parts are the `sandbox-*.ts` files here.
  - `sandbox-bubblewrap.ts`: bubblewrap's arguments.
  - `sandbox-check.ts`: runs inside the sandbox, alone in Node, and makes the check's attempts.
  - `sandbox-holds.ts`: the check.
  - `sandbox-inner.ts`: runs inside the sandbox, alone in Node, and passes the port of each service to its Unix socket on Linux.
  - `sandbox-own-programs.ts`: what the programs inside need.
  - `sandbox-policy.ts`: the policy and its checks.
  - `sandbox-run.ts`: the run.
  - `sandbox-seatbelt.ts`: Seatbelt's arguments.
  - `sandbox-server.ts`: runs inside the sandbox, alone in Node, starts the server, waits until it is ready and runs the program beside it.
- `src/plugin/`: The code behind the plugin's hooks: the guard and activity records.
  - `cleared-environment.ts`: whether a command clears the environment, for the guard.
  - `guard-hook.ts`: the guard, with `hooks.ts`.
  - `heredocs.ts`: finds the heredoc bodies the shell reads, for the guard.
  - `hook-arguments.ts`: what `src/bin.ts` decides from a hook command's arguments.
  - `hooks.ts`: the guard, with `guard-hook.ts`.
  - `substitutions.ts`: finds the command substitutions the guard checks as their own commands.
- `src/program-starter.ts`: The start of a program outside a worker's sandbox, in a process group of its own, and the cleaning of terminal sequences from its output, for `src/outside-commands.ts` and `src/broker.ts`.
- `src/push/apple.ts`: One push to one iPhone through Apple (APNs), with its JWTs and what each answer means.
- `src/push/credentials.ts`: The owner's own Apple and Google push keys (SPEC.md "Push notifications"), behind `klyro push` (`src/commands/push.ts`): the checks of the file each comes in, the value the secret store keeps of it with its three names (`PUSH_SECRETS`), and `readPushCredentials`, the one reader of those values.
- `src/push/google.ts`: One push to one Android phone through Google (FCM), with its access tokens and what each answer means.
- `src/push/notify.ts`: `PushNotifier`, which `klyro inbox serve` alone runs: what is new in the decisions and event logs, whether it still stands, the grouping, the quiet hours and the tries of each push.
- `src/push/phones.ts`: Where the mobile app's phones take push notifications (SPEC.md "Push notifications"), in `identity/push-phones.json`: the rules of a push token (`PUSH_TOKENS`), the store, and `counting`, the one reader that says which records count, for all that sends or shows.
  The platforms and what the page shows of a phone are in `src/web/shared-push.ts`.
  The two routes are in `src/web/remote.ts` (`phoneHandlers`), and the removals of `src/identity/store.ts` drop the records of a client that went.
- `src/push/queue.ts`: What waits for a push and which pushes were made (`identity/push-queue.json`): its schema, limits and store, and what `GET /push/items/{id}` answers.
- `src/push/send.ts`: `PushSender`, whose `send` is the one way to send a push: its checks, tries and waits, and the removal of a dead address; `src/push/notify.ts` and `klyro push test` call it.
- `src/push/sources.ts`: What the notifier reads, the open decisions and the tracks' event logs, each again only once it changed, and whether an item still stands by them.
- `src/push/title.ts`: The title of a push: the fixed words, the group's, and the check and cleaning of a decision's question.
- `src/push/transport.ts`: The requests to Apple and Google: the four fixed hosts, TLS, the time limit, and how much of an answer is read.
- `src/quality/`: The quality gate's scanners (gitleaks, osv-scanner, semgrep, cve-lite) and the report that sets `klyro/security` and `klyro/review`, and also `klyro/proof` from a `klyro prove` result.
  - `ci-proof.ts`: the proof this repo's CI makes of a pull request, behind `./zuke proveInCi`.
  - `cve-lite-fix.ts`: which fix commands of `cve-lite` Klyro shows.
  - `cve-lite-folder.ts`: the folder, copied files and environment `cve-lite` gets.
  - `cve-lite-run.ts`: the name of `cve-lite` and the texts of a run that went wrong, which `cve-lite.ts` and `sbom.ts` share.
  - `cve-lite.ts`: the scanner `cve-lite`: its runs, its output, and the findings it shares with osv-scanner.
  - `failed-tests.ts`: the names of the failed test files in a CI job's log, for `reportMainFailure`; it imports nothing, because build.ts loads its source.
  - `journal.ts`: the journal of `klyro prove`, which the guard also reads.
  - `proof.ts`: the revert check behind `klyro prove`.
  - `prove-queue.ts`: the machine-wide turn, the line of proofs that wait for it and the load wait before its runs.
  - `sbom-changes.ts`: the packages a pull request adds, removes and changes, from its two SBOMs, and the Markdown list of them in the security report's block; it reads no file and no network.
  - `sbom-default.ts`: the step of `klyro daily` before the lookout: the SBOM of each repo's default branch, its `default.json`, the readers `defaultSbomList` and `loadDefaultSbom` behind the SBOMs tab, and the removal of old SBOMs.
  - `sbom-rows.ts`: the shape of a row in the list of the default branches' SBOMs, which the browser can load.
  - `sbom.ts`: the making of one commit's SBOM (`makeSbom`), and those `klyro check scan` makes last, of the merge-base and the head of a pull request that changes a lockfile `cve-lite` reads, with their store and its reader `loadSbom`.
  - `scenario.ts`: the scenario result that sets `klyro/scenario`.
  - `severity.ts`: the severities of findings and their order.
  - `stored-secrets.ts`: the scan's own check for values of the secret store, and the search of a repository's whole history for them, behind `klyro secret search`.
- `src/recorded-text.ts`: What Klyro keeps or prints of an error's text, one redacted line, for `src/job-failures.ts` and `src/pipeline/lookout.ts`.
- `src/refs.ts`: `TicketRef` and `ChangeRef` and the provider-neutral helpers: refs are parsed, formatted, compared and turned into folder names and links only through these.
  It also holds the neutral shape of a repo's name (`REPO_KEY`, `parseRepoText`), which the keys of `providers.repoCodeHosts` share; a host's own rules for names stay with the host.
  It imports nothing from node, so the web app uses it too.
- `src/refusal.ts`: `Refusal` and `InvalidRequest`: errors the CLI prints and the server answers with 409 and 400.
- `src/release-git.ts`: `commandsFor`, the one way the release check and the survey run git, and the reads of many objects in one git process for the release reminder.
- `src/release-pull.ts`: the pull request that sets the version of a release that is due, which the reminder's step opens while `releaseReminder.versionPullRequest` is on: when, from which files, and which open one counts as Klyro's.
- `src/release-reminder.ts`: the reminder that a release is due (the daily step, `release-reminder.json`, the Inbox item and its "Not now").
- `src/release-steps.ts`: what a release that is due would bring, which version to use, which commit to tag (it reads CI on `main`) and the commands for the tag, for that record and item.
- `src/release-text.ts`: `releaseSentence`, the one text of the update's readers on `release`.
- `src/release.ts`: `resolveUpdateTarget`, the one place that gives the commit an update moves to on either `updates.channel` (the tracked branch, or the newest signed release; [docs/releasing.md](docs/releasing.md) says how the owner signs one).
- `src/reload.ts`: The rerun of a command that loaded while the update swapped its modules.
- `src/remote/`: Tailscale: `tailscale serve` routes Klyro added, request checks, `whois`.
  - `admin.ts`: remote setup, off and enroll, shared by the CLI and the page.
  - `keys.ts`: `klyro remote keys` and its `remove`, over the devices' passkeys and the app's signing keys.
- `src/roles.ts`: Per-role settings and prompt additions.
- `src/run-folder.ts`: `withRunFolder`: a short-lived folder of Klyro's own in `<state>/run`, owner-only and removed afterwards, for Local Pi, an ask of Claude Code, the Codex runtime, the secret check of a draft, the release check, `klyro verify`, an OpenCode run and the version check before an SBOM.
- `src/run-lines.ts`: The one reader of a run record, for `src/ask-runs.ts` and `src/helper-runs.ts`: the valid lines of a period from the file's last 4 MB.
- `src/runtime-command.ts`: Which file a runtime's command starts for `klyro helper`, and the `PATH` that it and the CLI of `klyro outside-commands` get: never a program or folder a session can write.
  It also holds `PROGRAM_FOLDERS`, the fixed list of folders where the secret store looks for its programs first and which a broker command gets as its `PATH`.
- `src/runtimes/`: The AI runtimes behind the `AgentRuntime` interface.
  [docs/runtimes.md](docs/runtimes.md) says how to add one.
  - `ask-error.ts`: the error of a failed ask or helper run, without environment values.
  - `capabilities.ts`: the check that a role's runtime has what the role needs.
  - `catalog.ts`: models, effort levels and capabilities per kind.
  - `claude-code/`: runs every session role.
    - `author-trial/`: `./zuke authorTrial`, which starts the real Claude Code with a track author's command line and settings on disposable files; only the owner runs it, and the tests use a stand-in.
      `points.ts` has the points, each one entry of `POINTS`, `trial.ts` the files, runs and report, and `main.ts` what is real.
    - `status-line.ts`: the status line command of its sessions, which records the weekly usage they report and runs the owner's own status line, and the reader of that record.
  - `codex/`: answers the blind pick, runs read-only helpers and, as a preview no real Codex has run, workers (all three also on a model server of this machine).
    It has a hook adapter and a screen reader too.
    - `argv.ts`: a session's command line.
    - `home.ts`: the home folder those sessions get.
    - `keychain-check.ts`: the program `session-keychain.ts` runs.
    - `local-model.ts`: the model server of this machine, for the blind pick, the helpers and a worker.
    - `local-tool-check.ts`: the check that the model there calls Klyro's tool, before a worker starts.
    - `preview.ts`: the text that says why a worker on it is a preview.
    - `session-check.ts`: the program `session-readiness.ts` runs.
    - `session-file.ts`: a session's settings file.
    - `session-hooks.ts`: the hooks in the settings file, their trust and the server in it.
    - `session-keychain.ts`: the try at the owner's GitHub sign-in in the macOS Keychain.
    - `session-profile.ts`: the sessions' permission profile, with `session-settings.ts`.
    - `session-readiness.ts`: the check that Codex holds a command to the permission profile.
    - `session-settings.ts`: the sessions' permission profile, with `session-profile.ts`.
    - `session-sign-in.ts`: the check of the sessions' sign-in.
    - `transcripts.ts`: a reader of Codex's session files.
    - `weekly-usage.ts`: the weekly usage, from the `token_count` events in those files.
  - `credentials.ts`: credential files per kind.
  - `hook-adapters.ts`: the hook adapter per kind, which the hook commands use without loading the config.
  - `index.ts`: the registry and which runtime a role uses.
  - `last-entry.ts`: reads a transcript back to its last work line, for `claude-code/` and `codex/`; `codex/weekly-usage.ts` reads back with it too.
  - `local-pi/`: sends one-shot prompts through Pi to a local model.
  - `local-server.ts`: reads a local server's model list, for `codex/` and `local-pi/`.
  - `opencode/`: answers the blind pick and runs read-only helpers with the owner's API key; no real OpenCode has run it.
    - `credentials.ts`: the folders of OpenCode's sign-ins, which every session is denied.
    - `events.ts`: what OpenCode's output means, used by `run.ts` and run by no real OpenCode.
    - `index.ts`: the runtime: the search for the program, its version, the key from the secret store, the probe and the check of the isolation.
    - `launch.ts`: what OpenCode is started with, used by `run.ts` and run by no real OpenCode.
    - `preview.ts`: the version whose source it is written from, and the text that no real OpenCode has run it.
    - `ripgrep.ts`: finds an `rg` that starts in Klyro's sandbox, with the libraries it needs, for a helper's run.
    - `run.ts`: one OpenCode run, from the prompt to the answer, with the key relay outside the sandbox and OpenCode inside it, which no real OpenCode has run.
    - `sandbox-missing.ts`: the text of a run whose sandbox program is missing, for `run.ts` and `ripgrep.ts`; it imports nothing.
    - `screen.ts`: reads the screen of an OpenCode session, and takes an input box for empty only when the screen shows its whole layout; no real OpenCode has drawn one for it.
    - `session-client.ts`: the calls to OpenCode's server for a worker's session, which nothing uses yet and no real OpenCode has answered.
    - `settings.ts`: the settings' schema, the default command, the catalog and the capabilities, the one file here that the config and the catalog import.
  - `probes.ts`: the probes and their cache.
  - `session-needs.ts`: what a runtime's sessions need beside its probe, for doctor and the setup wizard.
  - `sign-in.ts`: the one place that builds a runtime's sign-in; GitHub's is in `src/github/sign-in.ts`.
  - `status-row.ts`: the status row's type and words, which the browser can load.
  - `status.ts`: the status of every configured runtime and the texts doctor shares.
  - `transcript-fields.ts`: cleans the fields reports print, for `claude-code/` and `codex/`.
  - `types.ts`: the `AgentRuntime` interface.
- `src/scorecard.ts`: The weekly scorecard.
- `src/secret-store/`: The secret store (SPEC.md "The secret store"), behind `klyro secret` (`src/commands/secret.ts`).
  `src/push/credentials.ts` keeps the owner's push keys in it.
  Of the rest, only the readers named here read values from it.
  `klyro egress serve` reads them to put them into requests (`src/egress/serve-secrets.ts`).
  `klyro worker run` reads them to give them to a program and to clean its output (`src/broker.ts`).
  A blind pick or the lookout on an `opencode` runtime, and `klyro helper` for a helper bound to one, read one to call the provider with the owner's key (`src/runtimes/opencode/index.ts` for both).
  A worker's start and restore read it to see that it opens, and keep only the names (`src/sessions/session-secrets.ts`).
  `klyro doctor` and System > Health read it to see that it opens, and keep only the number of values (`src/doctor-store.ts`).
  `klyro check scan` looks for the values in a pull request's commits and its SBOMs, `klyro daily` in the SBOMs of the default branches, and `klyro secret search` in a repository's whole history (`src/quality/stored-secrets.ts` for all three).
  The check of every request that writes to GitHub or Linear looks for them through `outgoing.ts` (`src/github/client.ts` and `src/linear/tracker.ts` call it).
  The check of the texts sessions hand to commands does so too (`src/commands/session-texts.ts`).
  So does the check of a push's title (`src/push/title.ts`).
  So does the cleaning of a session's screen for a peek (`src/commands/sessions.ts`, `src/web/actions.ts`).
  `src/secrets.ts` is something else: text patterns of secrets.
  - `forms.ts`: whether a text holds a stored value, in which form.
  - `keychain.ts`: the store's age key in the macOS Keychain or the Linux Secret Service.
  - `outgoing.ts`: the checks that look for stored values, and in what a worker's session sends to GitHub or Linear for the placeholders of its secrets, which `outgoingCheck` in `src/context.ts` builds.
  - `registry.ts`: the registry keyed by store id.
  - `sops-age.ts`: the SOPS and age store, which also rotates its key (`klyro secret rotate-key`).
  - `store.ts`: the `SecretStore` interface with the rules for names and values.
- `src/session-runtimes.ts`: The runtime each session started on (`session-runtimes.jsonl`).
- `src/sessions/`: Starting, messaging and stopping sessions under tmux; worktrees; the session registry and activity watch.
  - `author-commands.ts`: the commands a track author may and may not run; a new top-level command goes in one of its two lists.
  - `brief-checkout.ts`: the fresh checkout a manager checks a brief against.
  - `canary.ts`: the check of Klyro's hooks before a worker on Codex gets its task, with its record `canary.json`.
  - `credential-files.ts`: the record of credential files in a folder a variable names.
  - `follow-up.ts`: the issue a worker opens for work it leaves out.
  - `launch-file.ts`: the shape and place of a session's launch record, and `SessionError`; it imports nothing of Klyro.
  - `launched-with.ts`: the runtime, model and effort a session started with, read from its launch record for display only.
  - `need-secret-text.ts`: the texts of the decision that `need-secret.ts` posts: its question, its evidence and what each answer does.
  - `need-secret.ts`: a worker's request to the owner for a secret (`klyro worker need-secret`): what it checks, the decision it posts (its texts are in `need-secret-text.ts`), and what the owner's answer is checked with.
  - `new-file.ts`: the write of a new file into a worktree, never over a file or through a symlink.
  - `protected-paths.ts`: the read-protected path list the deny rules and `klyro check report` share.
  - `safe-git.ts`: git that runs outside the sandbox safely.
  - `safe-read.ts`: the one-time read of a file a worker named.
  - `sandbox.ts`: the per-session settings file and sandbox.
  - `secret-readiness.ts`: when a secret is ready for the workers of a ticket, and what is missing, for that command and for the owner's answer.
  - `session-secrets.ts`: which secrets a worker's egress file names, with the notes for the owner, and the rule that no worker outside the proxy runs beside a session with secrets.
  - `sign-in-terminal.ts`: an AI runtime's own sign-in, or GitHub's, on a tmux server of its own, for the localhost page.
  - `triage-change.ts`: the record of the pull requests the triage opened and `klyro triage follow` (`triage-changes.json`), which `klyro check --change` reads too.
  - `triage-hold-reasons.ts`: the fixed reasons a triage session holds the next one back.
  - `triage-issue.ts`: the issue the triage opens, with the same steps as `follow-up.ts`.
  - `within-time.ts`: the total time limit of a download.
  - `worker-secrets.ts`: what `klyro worker secrets` tells a worker of its secrets and its broker commands.
- `src/settings.ts`: The settings service the CLI and the page share (lock and `settings.log`).
- `src/setup/`: The `./zuke setup` wizard.
  It is a build target, not a `klyro` command.
  - `main.ts`: its entry point.
  - `terminal.ts`: the terminal hand-over to the programs it runs.
  - `wizard.ts`: its steps.
- `src/shown.ts`: `shown`: text from GitHub, escaped and cut for the page.
- `src/snapshot.ts`: Daily snapshots.
- `src/stdin.ts`: Reads an input up to a limit and no further: `klyro helper`'s prompt, and standard input for the other commands.
- `src/terminal-activity.ts`: The activity log's lines of the owner's terminal commands: the lists of commands that leave a line and that leave none, what each line names, the terminal check, and the one place that writes them, which only `buildProgram` in `src/cli.ts` calls.
  A new command goes in one of the two lists, except under `worker` and `hook`; `test/terminal-activity.test.ts` checks it.
- `src/tickets/`: Ticket refs, statuses, briefs and their review hash.
  - `brief-secrets.ts`: whether a worker would get the secrets its brief's `secrets:` line names, for `src/tracks/service.ts`; its texts name no other secret.
- `src/token-cost.ts`: Token cost per role and helper.
  It and the triage cost read transcripts through the role's runtime's `TranscriptSource`; Claude Code's is `src/runtimes/claude-code/transcripts.ts`, with the ratios of its models' tokens in `src/runtimes/claude-code/token-weights.ts`, Codex's `src/runtimes/codex/transcripts.ts`.
- `src/tracker/`: The `Tracker` interface every ticket read and write goes through.
  - `blockers.ts`: what every tracker refuses in `addBlocker`.
  - `closings.ts`: which tickets a PR closes, per tracker (`trackerClosings`).
  - `marks.ts`: how a tracker marks Klyro's state on a ticket (`marksFor`, `TrackerMarks`).
  - `registry.ts`: the registry keyed by provider id (`trackerFor`), and `createReadCache`, which builds the `ReadCache`.
  - `tracker.ts`: the interface and its errors (`TicketNotFoundError`, `StatusConflictError`, `TicketWriteUnconfirmedError`).
    Its `readConversation` (a ticket with all its comments) is behind `klyro worker issue` and `klyro ticket text`, its `createFollowUp` behind `klyro worker follow-up` and `klyro ticket issue`, and its `addBlocker` behind `klyro ticket block`.
    The read cache of tracker answers is `ReadCache`, whose pause rejects with `RateLimitedError`.
  - `traits.ts`: where trackers differ in how Klyro works with them (`traitsFor`).
- `src/tracks/`: The track registry (`tracks.json`) and service.
  - `claim-order.ts`: the order tickets are claimed in.
  - `failure-report.ts`: whether a comment is CI's report of a failed `main`, for `klyro ticket text --trusted`, and which test files and jobs a report names, for the clerk.
  - `manager-caller.ts`: whether a command that a session runs is a manager's, in its own folder, for `klyro ticket close` and `klyro session start worker`.
- `src/triage-cost.ts`: Triage cost.
- `src/triage-held.ts`: The record of a triage that an earlier one's session holds back (`triage-held.json`).
- `src/triage-standing.ts`: Where each pull request of the triage stands for the Board (`triage-standing.json`).
- `src/triage-start.ts`: The stop rule's state, the clerk's start of a triage session for pull requests, and the text every triage prompt holds while `selfImprovement.qualityGate` is off.
- `src/triage-trouble.ts`: What stands against each pull request of the triage and since when, with the Inbox items about it (`triage-trouble.json`; `src/pipeline/triage-changes.ts` finds the causes, `src/pipeline/triage-tell.ts` tells the triage of them).
- `src/update-survey.ts`: `surveyClone`, the one order of the reasons that stop an update, which every reader but doctor on `branch` takes, and the record of a rejected tag.
- `src/update.ts`: The self-update.
- `src/updates.ts`: The data of System > Updates.
- `src/verify.ts`: The checks of `klyro verify`: the installed dependencies, their registry signatures, that the clone is a signed release with unchanged files whose commit `dist/build.json` names, and whether `dist/` holds what that release published.
  It writes in the clone only the objects it fetches, `FETCH_HEAD` and two refs under `refs/klyro-release/`.
- `src/version.ts`: Klyro's version for `klyro --version` and `GET /meta`.
- `src/web/`: The HTTP server, and what the server and the React app share.
  - `actions.ts`: the owner's actions on the page.
  - `admin.ts`: the admin pages' service.
  - `api.ts`: the API route table.
  - `feed.ts`: the event stream.
  - `needs.ts`: the ids, labels and titles of the Inbox items.
  - `pages.ts`: the old page addresses and where each leads.
  - `remote.ts`: the remote listener.
  - `runtime-checks.ts`: how reads of the runtimes' status share a check.
  - `runtime-sign-ins.ts`: the sign-ins to AI runtimes and to GitHub the localhost page started, from the signed route to their terminal.
  - `sboms-view.ts`: the two answers of the SBOMs tab, with the checks of the download's query.
  - `schemas-admin.ts`: the zod schemas of the admin pages.
  - `schemas.ts`: the zod schemas.
  - `server.ts`: the localhost page's server, and the app's pages.
  - `shared-actions.ts`: the types and texts of the owner's actions that the server and the React app share.
  - `shared-admin.ts`: the types and texts of the admin pages that the server and the React app share.
  - `shared-environments.ts`: the types of the environment routes, and the few values and rules of an entry and a broker command, that the server and the React app share.
  - `shared-local-pages.ts`: the pages only the localhost page has, which the Tailscale listener does not serve and the React app does not show there.
  - `shared-role-help.ts`: what each role and helper agent does, for the owner; a new role or a new file in `plugin/agents/` needs an entry.
  - `shared-runtime-status.ts`: the words and tones of a runtime's status badge.
  - `shared-terminal-pages.ts`: the pages that show a terminal, which the server gives the looser style policy and the React app loads as pages.
  - `signing-keys.ts`: the checks of a registration of the mobile app's signing key on the localhost page (its label's are in `src/web/shared-key-label.ts`, its form in `web/src/views/settings/SigningKey.tsx`); `src/crypto/device-signature.ts` has the rest.
  - `summary.ts`: the summary of how work is going, made from the Now view and the signals, for `GET /now/summary` and `klyro now`.
  - `views.ts`: the views' data.
- `test/`: Vitest suites, with a soft WebAuthn authenticator and shared helpers.
  - `fake-github.ts`: the fake GitHub.
  - `fake-linear.ts`: the fake Linear workspace.
  - `fake-runtime.ts`: the fake runtime.
  - `fake-secret-store.ts`: the in-memory secret store, and one that no code may open.
  - `push-world.ts`: the fake Apple and Google push services, in memory, with signed-in phones.
  - `runtime-contract.ts`: the contract suite every AI runtime passes.
  - `secret-store-contract.ts`: the contract suite every secret store passes.
  - `signed-environments.ts`: a real environments file, signed with a passkey in software.
- `web/`: The React and Vite app (the places Inbox, Board, Sessions, Shipped, Settings with its General, Roles, Tracks, Safety, Housekeeping, Access and History tabs, one shown at a time (`?section=`), System with its Health, Updates, Improve, Activity and SBOMs tabs, Memory, Environments (on the localhost page only), More (`/more`, in the phone's bar), Design (`/design`, not in the navigation), the page that approves or returns a draft of a track (`/studio?draft=<id>&step=approve`, not in the navigation), the page that signs in to an AI runtime (`/runtime-sign-in?runtime=<id>`, not in the navigation and not served over Tailscale), the page that signs in to GitHub (`/code-host-sign-in`, the same) and the page that approves an OAuth client (`/oauth/authorize`, not in the navigation); Inbox, Sessions, More and that page over Tailscale), built into `dist/ui`.
  The owner's actions are in `web/src/`.
  [docs/design.md](docs/design.md) says how to use the design tokens, the theme and the components.
  - `src/Navigation.tsx`: the sidebar and the phone's bar.
  - `src/action-button.tsx`: the button of an owner's action.
  - `src/action-dialog.tsx`: the dialog of an owner's action.
  - `src/action-specs.tsx`: what the dialog asks per action.
  - `src/components/`: Klyro's own components (buttons, fields, badges, cards, tables, states, dialog, menu, tabs, toasts).
    - `select.tsx`: the dropdown, with a list of its own.
  - `src/copy-button.tsx`: the Copy button with its line for a refused copy, and the group in which only the one pressed last says "Copied".
  - `src/counts.tsx`: the navigation's counts.
  - `src/fonts.css`: declares the font.
  - `src/fonts/`: the Archivo font and its licence.
  - `src/identity.tsx`: the reads of `/api/identity`.
  - `src/live.ts`: the live event stream.
  - `src/places.ts`: the navigation's places, with those only the localhost page has.
  - `src/run-action.ts`: the route each of the owner's actions calls.
  - `src/session.ts`: the sign-in token on the localhost page and the Tailscale page (the only file that touches it).
  - `src/signed-config.ts`: the passkey-signed config change.
  - `src/theme.ts`: the theme logic.
  - `src/tokens.css`: the design tokens.
  - `src/unsaved.ts`: the number of unsaved changes in Settings, and the question before a move that would lose them.
  - `src/views/Authorize.tsx`: the page that approves an OAuth client.
  - `src/views/CodeHostSignIn.tsx`: the page that signs in to GitHub in a terminal.
  - `src/views/Environments.tsx`: the Environments page.
  - `src/views/Now.tsx`: the Board's view.
  - `src/views/RuntimeSignIn.tsx`: the page that signs in to an AI runtime in a terminal.
  - `src/views/SignIn.tsx`: the sign-in screen.
  - `src/views/SignInRun.tsx`: one sign-in in a terminal, from the press on "Sign in" to what came of it, which the two sign-in pages share.
  - `src/views/environments/`: the Environments page's forms, dialogs and words.
  - `src/views/inbox/DecisionText.tsx`: shows a decision's formatted text, and numbers its commands.
  - `src/views/now/`: the Board's track and ticket controls.
    - `SearchField.tsx`: the Board's search field, its keys and the line that says how much it found.
    - `search.ts`: decides what the Board's search finds and in what order, without React.
    - `stages.ts`: decides the Board's stages.
  - `src/views/settings/CodeHostSignIn.tsx`: the row of the sign-in to GitHub in General, and the read of its status.
  - `src/views/settings/SettingBlock.tsx`: the block of a group in Settings, and the count of the changed rows in a block, a role or a track.
  - `src/views/studio/`: the page that approves or returns a draft of a track.
  - `src/visible-text.ts`: `visibleText`, for other people's text that must hide nothing; it shows control and invisible characters as escapes.
- `website/`: What klyro.sh shows of this repository.
  `./zuke websiteDocs` writes the same files to `dist/website/`.
  - `docs.ts`: renders the README's sections, `docs/`, the commands, the settings, the API and the changelog, and says which page each becomes: a renamed README heading or a new file in `docs/` needs its place there, and `test/website-docs.test.ts` fails without it.
  - `sync.ts`: opens the pull request in klyro-sh/klyro-sh.github.io that publishes them, on every push to `main`.
- `zuke`: The launcher of the Zuke build.
- `zuke.json`: The Zuke build's settings.

## State on disk

None of it lives in the repo.
SPEC.md "Data and state" lists every file; the ones a change most often touches:

- `~/.config/klyro/config.json` (schema in `src/config.ts`), `tracks.json`, and `prompts/<role>.md`.
- `~/.local/state/klyro/`: `events/`, `decisions/`, `sessions.json` and `sessions/<name>/`, `clerk.json`, `passkey.json`, `remote-*.json`, `repos/` (one clone per repo) and `worktrees/`, `friction.log`, `activity-log.jsonl`, `findings.json`, `memory/` (one file per repo), `janitor.json`, `logs/`, `run/` (Klyro's own short-lived folders).
- Config and `tracks.json` change under a lock, and decisions under one lock with atomic writes.
  A new state file gets the same care, and an owner-only mode where it holds anything sensitive.

## Security model

SPEC.md "Threat model" and "Session sandbox" are the reference.
In short:

- The owner's machine and every session on it are trusted.
  A finding that needs a hostile local process or a hand-forged state file is out of scope.
- In scope: secrets in the repo or logs, file and network permissions, anything reachable from outside the machine (the Tailscale listener, input from GitHub), and a session that follows instructions injected through GitHub text.
- Workers and the track author, which nothing starts yet, run in their runtime's OS sandbox; the author's opens no folder, no host and no command outside it, and it gets no web tool and no connector.
  A worker's (on Claude Code the Bash sandbox; on Codex, a preview, a permission profile, with Klyro's hooks and `klyro outside-commands`) writes only its worktree, the temp folder and named package caches, and reaches only GitHub and the package registries.
  Deny rules keep credentials and Klyro's own state out of every session's reach.
- A command that runs outside a worker's sandbox is named by its subcommand in `EXCLUDED_COMMANDS` (`src/sessions/sandbox.ts`), never as a whole program.
  Git never runs unsandboxed on the model's command line: Klyro's own git calls name the git folder and work tree, turn off hooks, fsmonitor and filters, and check the clone before every call (`src/sessions/safe-git.ts`).
- On Claude Code, the default runtime, the guard hooks fail open, so the sandbox and deny rules are the boundary and the guard is a seatbelt.
  A hook command with `--runtime <kind>` for another kind refuses what it cannot check, except when its process never starts.
  A change that widens what a session can reach updates SPEC.md and the guard's tests in the same PR.
- The local web server answers only for `localhost` on the loopback; the Tailscale listener answers only requests that arrive through `tailscale serve` from the owner's own login.
  Every API call needs `X-Klyro: 1`, and every POST a JSON body and, if it sends an Origin, its own.
  Risky answers, remote settings changes, and changes on the local page that weaken a safety check need a passkey signature over the exact question or action.

## Design

- The web app uses Klyro's own small stylesheet, `web/src/styles.css`, on the design tokens in `web/src/tokens.css`: colour, spacing, type, radius, control size, elevation and z-index, with a light and a dark set.
  The owner picks System, Light or Dark in Settings > General > Theme (`web/src/theme.ts`, applied before first paint by `web/public/theme.js`); both themes meet WCAG AA.
  No third-party component library and no CSS framework: Klyro's own components are in `web/src/components/`.
  No colour or size literal outside `tokens.css`: add a token first.
  [docs/design.md](docs/design.md) has the tokens, the theme rules and the literal rule, which tests enforce.
- Each settings change on the page shows the CLI command it runs, before and after saving.
  The page and the CLI change settings through one service, so they never drift.
- Off the Mac, the React app shows only Inbox, Sessions, More and the page that approves an OAuth client while `remote.full` is off, and every view but Environments while it is on; the planned Flutter app is a separate client of `/api/v1`, built on its OpenAPI document.
  A new API route declares its remote rule (served, read-only, signed, or local-only) in the route table, and `appScope` when the mobile app's access token may open it; without one it may not, and a list in `test/remote-full.test.ts` fails until the route is on one side.
- Brand assets live in `docs/assets/`: `logo.png` (dark mark, for light backgrounds), `logo-dark.png` (light mark, for dark backgrounds) and `mascot.png`, the Klyro bee.
  The README picks the logo by colour scheme with a `<picture>` element.

## Writing code here

- TypeScript strict mode (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), Node 26 or newer, ES modules with `.js` import suffixes.
- Run programs through the injected `Runner` (`src/exec.ts`), without a shell.
  Take the clock from `Clock` (`src/clock.ts`), never `Date.now()` in logic a test covers.
- Validate everything read from disk or the network with zod, and fail with a message that says what to fix.
- Text Klyro writes for the owner is plain and short: what happened and what to do next.
- Keep the code OS-neutral outside `src/platform/`, except in `src/secret-store/` (see the "Repository map").

## Tests

- Vitest (happy-dom for the web app's tests).
  Run one suite, or a few, with `./node_modules/.bin/vitest run <files>`.
  A full run, `./zuke test`, belongs in CI.
  The full check runs on Ubuntu in CI, and on macOS on `main` only, once Ubuntu passes: GitHub is short of macOS runners, so a PR's macOS check is skipped.
  A failure on `main` files an issue (`reportMainFailure` in build.ts), which the clerk gives to the triage (`src/pipeline/main-failure.ts`); a macOS job there that got no runner is re-run by the clerk.
  `./zuke webcheck` runs the browser checks of every view (layout, overlap, axe), and on Linux in CI compares screenshots with web/e2e/screenshots/ (`./zuke webshots` copies a failed run's new ones), in their own Linux CI job ([docs/design.md](docs/design.md) "Checks in CI").
  On a pull request, CI's job `proof` runs `klyro prove` on the head and keeps the result as the artifact `klyro-proof`; it sets no status, so a worker takes the result from there and reports it (the `klyro:worker` skill, "Prove").
- No test calls the real GitHub API or the owner's account: `test/fake-github.ts` stands in for it.
- No real sleeps: use a fake clock or an event.
  No real servers or subprocesses only to check how arguments are wired.
- Build a git repo once per suite where the tests can share it, not once per test.
- A security rule (a deny rule, a guard pattern, a sandbox path) gets a test that proves it refuses, not only one that it allows.

## Pull requests

- One change per PR, with its changelog entry.
  The PR body says what changed and why, what was reviewed, the findings declined or deferred with their reason, and what was not verified on a real machine (real Claude Code, Docker, Tailscale, a phone).
- A change of scope, behaviour or a security boundary updates SPEC.md in the same PR.
- This file, `README.md` and `SPEC.md` hold one sentence per line, and this file's repository map one line per file, in the order of their paths, so that pull requests seldom conflict in them.
  `./zuke reflow` puts the sentences right.
- Before a push, run the type check and the suites the change touches; the full check runs in CI, on every pull request:
  - Run `./zuke typecheck`, and after it `./node_modules/.bin/vitest run <files>` with every test file the change adds or edits, and the test files that import or name a source file it changes.
    Run one after the other, never both at once: `./zuke` can install `node_modules` again under a running test.
  - Do not run `./zuke` without a target, `./zuke test` or `./zuke proof` by hand on the owner's machine.
    CI's "Full check" runs every suite; fix a red one like any other failure.
    The proof runs in CI too: `klyro prove` starts no test here, and its `--here` is only for when the manager says so.
  - A change under `src/platform/`, or to a test that runs only on macOS, runs those suites on the Mac before the push: a pull request gets no macOS check in CI.
  - When a change touches so much that the list has no end (`vitest.config.ts`, a shared test helper, a dependency), run a few suites that use it and leave the rest to CI.
  - A pull request is ready only when the full check is green in CI.
- Every finding of an AI review keeps the PR at "changes requested", whatever its severity: a "Passed with findings" verdict and a low finding block the merge as much as a high one.
  The review's summary comment lists every open finding with its id, and that table is the list to settle, not the open threads: a finding can stand with its thread resolved.
  Settle each one by fixing it, or by contesting it in its thread or in a comment that quotes its id, until a review comes back with no findings.
  A fix needs no reply when you never answered that finding; when you did, or want to write one, reply with `--fixed` right before the push (`klyro change reply <thread> --body-file <file> --fixed`, or `klyro change comment --body-file <file> --fixed <id>` for a finding with no thread), since a reply without it counts as a contest.
  That a finding is outside the ticket's scope is no reason alone to contest it when the fix is small.
  When the next review keeps a contested finding, fix it, also when the fix is large, unless it would break something or go against the brief or an owner decision: then tell the manager with `klyro worker ask`.
- Every push to a PR starts an AI review that approves the PR or requests changes, so batch the fixes for a review's findings into one push.
  **Never comment `@klyro-worker-bee review` in a round where you push a commit**, before or after the push.
  The push already starts the review, and the comment would run it a second time: it cancels the review already running and pays for another.
- When you answer a review's open findings without pushing a commit (replying in a finding's thread, contesting it, or resolving its thread) while the PR still has "changes requested" or open findings, comment `@klyro-worker-bee review` on the PR as your last step, in a comment of its own that starts with the command: the review starts only on a comment whose text begins with it, so the command at the end of a longer comment starts nothing.
  Do the same when the review failed to run.
  A reply or a resolved thread starts no review, so without that comment the PR keeps "changes requested" and waits with nobody acting.
  Any other comment, such as a status note or a reply on an approved PR, needs no review, so do not ask for one (see "Token cost").

## Token cost

Klyro should be lean, efficient and fast: every model token it spends must bring value.
All sessions count against the owner's usage limit: managers, workers, the daily triage, and any model step a job starts.
A token spent while nothing happens, or on work code could do, is lost to real work.

- Code decides when a model runs: an event, a new input or a threshold, never a clock alone.
  Anything code can compute, count, match or group, code does.
- A model step that runs on a schedule or repeats (a scheduled job that starts a model, a polling loop) states:
  - its threshold: the new input it needs before it calls a model;
  - its cost report: what it spent against what it found;
  - its stop rule: when its model part turns off because it brought no merged fix or acted-on finding.
    An empty run spends no model tokens.
- Scope narrows the cost; the model does not.
  Give a model step only the input it needs, never whole files or histories "for context".
  Pick a smaller model or a lower effort only where it shows no loss in quality.

A reviewer flags a change that:
- calls a model on a timer, or polls through a model;
- calls a model with no new input to act on, or where code would give the same answer;
- adds or changes a scheduled or repeating model step without a threshold, a cost report or a stop rule;
- loads a large always-read file (rules, skills, playbook) with text that only some runs need, where a file read on demand would do.
