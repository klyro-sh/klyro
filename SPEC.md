# Klyro specification

Klyro is the autonomous engineering orchestration layer.
It coordinates AI coding agents, engineering workflows and development infrastructure to take work from an engineering objective to a verified, merged change.
The AI, the tracker and the code host are pluggable providers.
Today it runs Claude Code sessions and takes GitHub or Linear issues from a brief to a merged pull request.
Scripts handle the routine steps.
Only the decisions that need you reach you, and they wait in one local decision inbox.

This document records what v1 is and why.
It is the source of truth for scope.
A change that goes beyond it updates this file first.

## Goals

- One person and their repos.
  Klyro works through four providers (see "Providers"): a tracker, where tracks and tickets live, a code host, where branches, changes, checks and reviews live, an AI runtime, which runs every session, helper agent and one-shot model call, and a secret store, which keeps the owner's API keys.
  GitHub Issues is the default tracker, Linear a supported, optional one, GitHub the only code host implementation and Claude Code the default AI runtime implementation.
- Written in TypeScript only.
  No Python, anywhere.
- Runs on macOS or on a Linux box, through one platform adapter (see "Platform layer").
- Cheap to leave running: shell-level waiting and checking, not model calls.

## Non-goals for v1

- Deploys, release sessions, QA sessions, staging review, production checks.
  A ticket is done when its PR merges.
- Trackers other than GitHub Issues and Linear, and code hosts other than GitHub.
  Linear is supported and optional: one mapped team and one repository, off until configured.
- Sessions on an AI runtime other than Claude Code, except a worker on Codex CLI as a preview, and helper agents on one except the read-only helpers on Codex CLI.
  They are planned in klyro-sh/klyro#272 but not supported in v1; the AI runtime interface is in scope, and so are Codex CLI for the decision inbox's blind pick, for read-only helper agents and, as a preview no real Codex has run, for workers, all three also on a model server of this machine, one-shot prompts to a local model, and the blind pick on OpenCode (see "AI runtime", Codex CLI, Local Pi and OpenCode).
- GitHub Projects v2.
  Status lives in labels.
- Several Claude organizations, session sync between organizations.
- A user-programmable flow engine.
  Klyro has one fixed pipeline with per-track switches.
- A browser extension for PR pages.
- Running sessions inside the Claude desktop app.
- For Track Authoring: project skills, and authoring over MCP.
  Writing and discussing a draft in the portal is planned in klyro-sh/klyro#689 (see [Track Studio](#track-studio-planned-not-built)).
  The page that takes the passkey signature for an approval is in v1 (see [Track Authoring](#track-authoring)).

## Vocabulary

| Term | Meaning | GitHub mapping |
| --- | --- | --- |
| Track | A unit of work in the tracker that groups tickets in order. Its tickets are the track's tickets. | A parent issue with the `klyro:track` label. |
| Ticket | One item of a track, in the same tracker, keyed by the tracker and resolved to exactly one repo. One ticket becomes one change. | A sub-issue of the track, keyed `owner/repo#number`. |
| Change | A proposed set of commits on a branch, opened on the code host for review, checks and merge. | A pull request. |
| Brief | What a ticket must do and how it is checked, kept in the ticket's body. | A section of the issue body. |
| Manager | One AI session per track. It writes briefs, answers what it can, and starts workers. | |
| Worker | One AI session per ticket. It delivers one change and works through review findings. | |
| Runner | A scheduled job that first restores the sessions a reboot or a tmux crash ended, then claims the top ready ticket and starts a worker for it. | |
| Clerk | A scheduled job that follows changes and checks, merges what is green and approved, and wakes managers. | |
| Decision inbox | A local page where questions for the owner wait, so no session blocks on chat. | |
| Track author | One AI session per draft. Its settings exist, but no such session can be started yet. It works out a track with the owner and proposes changes to the draft (see [Track Authoring](#track-authoring)). | |
| Draft | A track that is still being worked out, kept only in Klyro's state folder until it is published. | |
| Revision | One saved version of a draft. It never changes, and the owner approves it by its hash. | |
| Approved section | The part of a published ticket that holds the scope the owner approved. | A section of the issue body between Klyro's own markers, outside the brief. |

## Providers

Klyro reaches the outside world through four providers.
The rest of this document describes what Klyro does in their terms; "GitHub model" describes the default tracker and code host, and "AI runtime" describes Claude Code, the default AI runtime implementation.

- **Tracker:** where tracks and tickets live.
  GitHub Issues is the default.
  Linear uses explicit workspace and repository keys, live reads, team workflow states, and a document revision receipt for brief review.
  GitHub supplies the head, checks, review and merge state.
  "Linear pull requests" below says which PR closes a Linear ticket.
- **Code host:** where branches, changes, checks, reviews and branch protection live.
  GitHub is the only implementation.
- **AI runtime** ("runtime" for short): what runs every manager, worker and triage session, every helper agent and every one-shot model call.
  Claude Code is the default implementation; Codex CLI can answer the decision inbox's blind pick, run read-only helper agents and, as a preview, run workers, Local Pi answers one-shot prompts on a local model, and OpenCode can answer the blind pick with the owner's API key.
  "Agent" stays the word for the manager and worker roles, and "helper agent" for `plugin/agents/*.md`.
- **Secret store:** where the values of the owner's API keys are kept.
  SOPS with age is the only implementation, so no config key chooses one.
  "[The secret store](#the-secret-store)" says how it works.

**Where each is chosen.**
The tracker is chosen per track: a track lives in exactly one tracker, and all its tickets live there too.
The code host is chosen per repo: each repo Klyro works in has exactly one code host.
Config names them.
`providers.tracker` set to `linear` turns on Linear tracks, whose refs start with `linear:`; GitHub tracks work either way (default `github`).
`providers.codeHost` is the code host of every repo (default `github`).
`providers.repoCodeHosts` maps a repo, as lowercase owner/repo, to its own code host, so one track may hold repos on different code hosts.
An id Klyro has no provider for is refused when the config loads.
`klyro doctor` and System > Health show a `providers` check that names each provider in use.
Each provider's own check says whether it is reachable and signed in.
Unless the API points are low, the `github` check also reads up to 10 track repos with `GET /repos/{owner}/{repo}` and warns, naming the repo, when a classic token (one GitHub answers with an `X-OAuth-Scopes` header) lacks the `repo` scope (`public_repo` is enough for a public repo), when the token cannot push to the repo, or when the read is refused or rate limited; it never prints the token, the header or GitHub's error text.
The AI runtime is chosen per role, with an install-wide default for every role that names none (see "AI runtime", Binding).

When GitHub API points permit, doctor checks the configured Linear repository before enrollment, even if the track registry is unreadable.

**Where implementations live.**
Every provider implementation, tracker, code host, AI runtime and secret store alike, lives in this repo and ships in the one `klyro` package (see "Engineering rules").
Loading a provider from a separate npm package is not supported in v1.

**Mixed providers.**
Any pairing of a tracker and a code host is allowed, such as GitHub Issues with GitHub, or a future Jira tracker with a GitHub code host.
Every ticket resolves to exactly one repo: the repo its change is opened in.
With GitHub Issues that is the issue's own repo.
A tracker whose tickets do not live in a repo must give each ticket a repo; how it does so is that tracker's own design.
Linking a change back to its ticket is the code host's job (today `Closes owner/repo#n` in the pull request body).
Where the code host cannot close the ticket when the change merges, Klyro sets the ticket's state to done after the merge.

**Linear pull requests.**
Where this document says a PR closes its ticket with `Closes owner/repo#n`, a Linear ticket's PR says `Fixes APP-123`.
Linear's GitHub integration attaches a PR to an issue whether the PR closes the issue or only mentions it, and Linear's API does not say which.
So the attachments only name candidates in the mapped repository, and the PR's own title and body decide.
A PR closes the ticket when one of Linear's documented closing words (close, fix, resolve, complete and implement, in each form) stands right before the ticket's id or its `linear.app` link, alone or in a list such as `Fixes APP-41, APP-42 & APP-43`.
The whole id counts, so `APP-42` is not `APP-4`.
"Part of", "Refs", "Relates to" and "Linear issue" close nothing, and neither does text in code or an HTML comment.
Klyro does not read negation, as GitHub does not: "does not fix APP-42" closes it.
A closing word only in a commit message, and an id only in a branch name, do not count, though Linear may act on them.
In a PR's body, Linear's documentation (https://linear.app/docs/github) names only an id after one of its magic words as attached: a closing word, or a linking one such as "part of", "refs", "related to" or "Linear issue".
`klyro check report` therefore refuses a deferred finding whose title or reason has such a word before its follow-up.
The documentation does not say whether a bare id is attached too, and Linear's "smart issue linking" setting may attach one, so the report writes the follow-up's id in a code span: ``Deferred to `APP-43` ``.
Klyro's reader skips code spans; that Linear does too is not verified.
If Linear attaches the PR all the same, the clerk refuses the PR as linked to a second issue, and its text says to unlink that one.

Klyro leaves out, before any other check, a PR GitHub says does not exist, one by another author than the owner's GitHub login, one from a fork and one that does not close the ticket.
An open PR of the owner's is refused when it also closes a GitHub issue or another issue of the team, when Linear links it to any issue but this one, or when it is not in the mapped repository.
While one is refused, the clerk neither merges nor finishes the ticket.
It sends the track's manager a `merge-blocked` event with the PR, the reason and what to do, once per head and reason.
A closed or merged PR is never refused: a merged one finishes each ticket it closes, and one outside the mapped repository is left out.

Linear moves an issue to Done when its PR merges, and a done issue does not show the status it had.
So `clerk.json` keeps the last open status of a Linear ticket closed since the clerk last read it, and the clerk reads its PRs once more and finishes a merged one as usual, with one `merged` event per ticket.
The track's event log tells a run after a crash that the event was already sent.
The clerk tries again on its next run when that read fails or while a PR of the owner's is still open.
A ticket already done when the clerk first saw it is not read, so losing `clerk.json` misses a ticket merged by hand meanwhile.

When Linear answers HTTP 429 or its `RATELIMITED` error, Klyro says its rate limit is used up, and the `linear` check warns instead of failing.

**Linear on this machine.**
`providers.linear` in `config.json` holds the mapping.
The API key is in `linear.key` in the config directory: a file only the owner can read, with the key on one line.
The owner sets or replaces it with `klyro linear key set`, which asks for it at a prompt that shows nothing typed, or reads standard input when that is no terminal (over 4096 bytes there is refused, and read no further), and never takes it as an argument.
The key is 1 to 512 characters from `!` to `~`.
The file is written whole, with mode 0600, and read back; Linear is not asked.
`klyro linear key status` says only whether a usable key is set or what is wrong with the file: the value is never shown again, nor its length or a part of it, in any output, error or log.
`klyro linear key remove` deletes the file; while the tracker is `linear`, or the config cannot be read, it first asks and names the registered Linear tracks, and without a terminal it needs `--yes`.
The row "Linear API key" under Settings > General > Providers does the same through the same service, on the localhost page only: `POST /admin/linear-key` needs a passkey registered first and its signature, for a key over the SHA-256 of exactly that value, which the server works out again, so the value is in no challenge.
The page sets the key only on the Mac, also with `remote.full` on, because a key typed on another device would pass through that device and the network.
`GET /admin/linear-key` answers the state, the tracker and the registered Linear tracks, never the value.
The page empties its field once the key is saved and whenever General is hidden, and Remove asks the command's question.
Each change leaves a line without the value in `settings.log`, and a process that keeps running uses a new key within 5 seconds.
No session may run any of the three ("Session sandbox", Owner-only commands).
`klyro linear teams` lists the workspace and the teams the key can read, and `klyro linear connect <team> <owner/repo>` takes a team by its prefix or id.
It reads the config, the repo's form, the key and the teams, makes the mapping from Linear's own answer, tests it as doctor does and asks the code host whether the owner may push to the repo; a "no" or an unknown repo refuses, and no answer gives a note.
Then it saves `providers.linear` and `providers.tracker` in one write, both or neither, with a line in `settings.log` for each that changed, and refuses when either setting changed since it was read.
It asks first when it replaces another mapping, stops a registered Linear track (one of another workspace, repo or prefix, or each of the saved mapping when the team's id is another) or cannot read the tracks.
`klyro linear disconnect` sets the tracker to `github` and keeps the mapping and the key; it asks first while a Linear track is registered or the tracks cannot be read, and asks Linear nothing.
A question names the tracks and needs `--yes` without a terminal; a command that would change nothing asks and writes nothing.
No output, error or log repeats the team as typed, or a repo that is no `owner/repo`, since it may be the key.
A team is named as Linear has it, and a repo in lower case once it was read as `owner/repo` and the key and the team were found good.
Linear's text is escaped before it is printed.
No session may run these three either.
The localhost page has the same service behind three routes, also with `remote.full` on never served over Tailscale.
`GET /admin/linear-teams` answers the workspace, its teams and the repos of the registered tracks and of the saved mapping, and leaves out the repos of a file it cannot read.
`POST /admin/linear-plan` tests a team and a repo, or a disconnect, and answers what a save would change, replace and stop, with the tracker, the mapping and the stopped tracks it saw.
Both are unsigned: they change nothing and never show the key.
`POST /admin/linear-connection` saves, and needs a passkey registered first and its signature over the action: the whole mapping, for a connect, and what the plan saw.
Once the signature holds, the server makes the plan again and refuses when the mapping, the tracker, the saved mapping or the stopped tracks are not those signed; then it saves both settings in one write.
A save that stops more than 500 tracks is refused at the plan, which names the terminal commands.
The refusal of a body that does not fit repeats nothing of it.
The activity log's line names only the action.
The row "Linear connection", under the API key's, is the page's part: "Connect Linear" reads the teams, the owner picks one and picks or types a repo, "Test" asks for the plan, and only then "Save" shows, which signs exactly that plan's mapping and what it saw.
Before Save the row says what the save replaces and stops, in the terminal's words.
A change of the team or the repo drops the plan, and so does a refused or lost save; only a passkey prompt the owner closed keeps it.
"Disconnect" shows while the tracker is `linear`, and asks the terminal's question first when tracks stop or could not be read.
After a lost answer or a server error the row says that it is not clear whether the connection was changed, and the page reads the config again.
The page asks for the teams and a plan only when the owner presses a button, never on a timer.
Hiding General closes the flow and drops the teams, the plan and a typed repo, and a later answer to either changes nothing; a save already sent still shows its result.
Klyro sends the key only to the Linear API, over HTTPS without redirects, and no error message holds it.
The deny rule on the config directory keeps it from sessions and check reports, and sessions drop `LINEAR_API_KEY` from their environment, as they do GitHub's token variables ("Session sandbox").
Revision receipts are under `linear-reviews/` in the cache.
A receipt makes a brief edit count as the owner's own, so every session's deny rules refuse a file tool edit of that folder, and a worker's sandbox cannot write it.
A manager or triage session runs Bash outside that sandbox, so the guard also refuses, for every role, a Bash command or a file tool that names the folder: `cache/linear-reviews`, or `linear-reviews/` with or without something after it, in any letter case.
`klyro brief write` still records a receipt, since the guard reads the command and not what Klyro does.
The guard is a seatbelt: it does not see a folder name built from variables or a glob, a write from inside a script or program, quoted text with a space in it, a relative path from inside the folder after a `cd` in an earlier command, or the bare word `linear-reviews`, which stays allowed so that a search for it works.

A Linear ticket's worktree is at `<owner>/<repo>/<workspace>/<ID>` and its branch is `klyro/<ID>`.
The id does not name its workspace, so the janitor deletes the branch only when exactly one ticket the clerk read in that repo has the id.

**Display-only reads.**
One read the web app makes to show details is GitHub's own and not part of the code host or tracker interface: a shipped item's details (`src/github/shipped-details.ts`).
Nothing in the pipeline decides by it, and the page works without what it adds.
A second code host or tracker leaves those fields out until it has a read of its own.

**No speculation.**
This document specifies no field, API, auth scheme or setting of any provider other than GitHub Issues, Linear, GitHub, Claude Code, Codex CLI, local Pi, OpenCode and SOPS with age until an implementation of it exists.
Jira, GitLab and Azure DevOps are named here only as examples of what the interfaces make possible.

### Tracker

| Operation | Semantics |
| --- | --- |
| Identify the owner and obtain credentials | The tracker knows the owner's identity, the account Klyro writes with, and how its credentials are obtained. The last-editor rule compares against that owner. |
| Read a track and its tickets | Returns the track and its tickets in the track's order. |
| Read and write a ticket's body | Reads and writes the whole body. Klyro writes only its brief block, between `<!-- klyro:brief -->` and `<!-- /klyro:brief -->`; text outside the markers is left alone. |
| Read the body's last editor | Returned in the same read as the body. An editor the tracker cannot name counts as not the owner. |
| Read a ticket's conversation | Returns the ticket's title, body, whether it is closed, and all its comments, oldest first and read page by page: id, author, whether it is a bot, time, link, text and whether the tracker hides it. When one page fails, the whole read fails. On Linear, an author from outside the workspace is marked `(external)`, as their name may equal a workspace user's. `klyro worker issue` uses it ("Session sandbox"), and so does `klyro ticket text`, which prints the same for a manager, the triage and the owner. With `--trusted` it prints only the failure reports of CI and the comments of the owner's login, then the number of those left out, with no text or author of them; it refuses a Linear ticket, where a name proves nothing. A failure report is a comment of the bot `github-actions` (the bot flag counts, not the name alone) whose whole text is what `reportMainFailure` writes: only names of jobs of `ci.yml`, only links to one run in the issue's own repository, and under a job at most 10 paths with the form of a test file, then the number of the others. The form is checked, not that such a file exists, which the installed Klyro cannot know. Every workflow of the repository comments as that bot, so its name alone proves too little. Beside that, only `reportFailure` of `ci.yml` holds `issues: write`, which `test/workflows.test.ts` checks. The `pull-requests: write` of `ai-review.yml` is no way in as it is used: its jobs run for a pull request and comment there, and the triage reads the failure issue. GitHub does not document whether it refuses that permission on an issue. |
| Read and set a ticket's state | Exactly one Klyro state per ticket: new, ready, working, review, held or done. Klyro sets and reads it. |
| Set and remove the urgent mark | Changes only that mark, for the owner's `klyro ticket priority` and the page. A mark the tracker already has is found ignoring case; a missing one is created. |
| Comment on a ticket | Adds a comment, such as a brief revision note or a `ships: none` result. |
| Create a ticket under a track | Creates a ticket that belongs to the track, in the track's tracker. `klyro ticket add <track> --title <title> --body-file <file>` uses it: it opens the issue labelled `klyro:new` and makes it a sub-issue of the track. It takes only the track's own repo, which `--repo <repo>` may name, and a body file in the folder it runs in (against a mistyped path, not a boundary: a session could post a file with `gh` too), and refuses anything else before it calls GitHub. On a track that Klyro published from a draft it puts a mark before the body, which says who added the ticket after the owner's approval; [After publishing](#after-publishing) says when, and when it refuses. A worker cannot run it. |
| Open a ticket on no track | Opens a ticket with the status new and no parent. A missing mark is created, or the state read, before that; when that step fails, nothing is opened. The request is sent once; when its answer is lost, the tracker says the ticket may have been opened. `klyro finding promote` uses it. |
| Open a follow-up | Opens a ticket on no track, in the tracker's own default state, with none of Klyro's labels but the triage's where the caller asks for it. On GitHub that label goes in the same request, one that cannot be found or created does not stop the ticket, and the answer says whether the ticket has it. Only `klyro ticket issue` in the triage's session asks, and it always opens on GitHub. The request is sent once; when its answer is lost, the tracker says the ticket may have been opened. `klyro worker follow-up` ("Session sandbox") and `klyro ticket issue` ("Self-improvement loop") use it. |
| Create a track | Opens a parent issue that carries the track mark, no Klyro state and no parent, in the tracker's own default state. It is opened and marked in one request, sent once like a follow-up's; a missing mark is created before it. [Publishing a draft](#publishing-a-draft) uses it. |
| Read and add "blocked by" dependencies | A ticket may be blocked by other tickets or items, possibly in other repos and outside any track. A ticket is startable only when every item that blocks it is closed in the tracker, whatever its Klyro state. `klyro ticket block <ticket> --by <ticket>` adds one, for the owner and managers: the ticket is open and on a track here, and the other is on the same tracker. A link that is there is not written again; when a write fails, the links are read again before it counts as failed. A ticket that blocks itself and the reverse of an existing link are refused; a longer cycle is not looked for. Linear replaces a conflicting relation between the two issues, so any relation but `blocks`, `related` or `similar`, such as `duplicate`, is refused there. |

Guarantees Klyro relies on:

- The owner's identity and how the tracker's credentials are obtained are known.
- The last editor of a ticket's body is readable in the same read as the body, and an unknown editor counts as not the owner, so a brief counts as reviewed only while the owner last edited it (see "GitHub model", Brief review).
  A tracker that cannot give the last editor cannot be used on a track with `require_brief_review` on.
- Each ticket has exactly one Klyro state, which Klyro sets and reads.
- Text outside the brief markers is left alone.
- "Blocked by" dependencies between tickets, possibly across repos.

### Code host

| Operation | Semantics |
| --- | --- |
| Obtain credentials | How the host's credentials are obtained. Today: `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token` (`src/github/token.ts`). `GET /admin/code-host` says which of them Klyro uses, whether GitHub takes it, and whether sessions, which get only the sign-in of `gh`, have one (`src/github/sign-in.ts`); never the token. |
| Open a change from a branch | Opens a draft change from a worker's branch to the repo's default branch, with a title and body. The request is sent once; when its answer is lost, the host says the change may have been made. |
| Read a branch's open changes | Returns the open changes from a branch of the ticket's own repo, each with the account that opened it, whether it is a draft, and the repo's default branch. A change from another repo's branch of the same name is not one of them. |
| Read a repo's open changes | Returns the 100 newest open changes of a repo, newest first, with one request, and whether there are more: each with the account that opened it, its title, head and base branch, when it was opened, whether it is a draft, and whether its head is in another repo or one that is gone, so that a fork's branch does not read as the repo's own. `klyro change repo` uses it ("Session sandbox"). |
| Read a change's origin | Returns, with one request, a change's state, the account that opened it, whether its head is in the repo itself, in another one or in one that is gone, its head and base branch, its head commit, the repo's default branch, whether it is a draft, whether it has the triage's label, and whether it has the ask-before-merge label, in any case. A number that is no change there is told apart from a failed read, and an answer that lacks a part fails. When asked, a second request reads the tickets it closes and how many there are; when the host's answer lacks them, they are unknown, never none. `klyro triage follow` uses it ("Self-improvement loop"), `klyro check --change` ("Quality gate"), and the clerk ("Triage pull requests"). |
| Read one change in full | Returns one change by its number, with the checks, reviews and merge state the read of a ticket's changes gives. The clerk uses it for the triage's pull requests. |
| Label a change as the triage's | Sets the triage's label on a change and touches no other label. The repo's own label is found ignoring case, and a missing one is created. It fails when the host's answer does not show the label. |
| Edit a change | Writes a change's title, body or both, and nothing else. The request is sent once; when its answer is lost, the host says the edit may have worked. |
| Mark a change ready | Takes a draft change out of draft. The request is sent once; it counts as done only when the host's own answer says the change is no draft, and when that answer is lost, the host says it may have worked. |
| Comment on a change once | Posts a comment on a change and returns its link. The request is sent once; when its answer is lost, the host says the comment may have been posted. The clerk's own comments are a separate call, which may be repeated. |
| Read a change's review threads | Returns the change's state and all its review threads, page by page: each thread's id, whether it is resolved and outdated, its path and line, and its first 100 comments with their id, author, time, link and text, and whether there are more. When one page fails, the whole read fails. `klyro change threads`, `klyro change reply` and `klyro change resolve` use it ("Session sandbox"). |
| Read a change's verdicts | Returns the change's state, head and review decision, and each reviewer's newest verdict: login, whether it is a bot, commit, and whether it counts or why not. It says whether the head is approved by the rule the clerk merges by, or that this is not known when the host lists more reviewers with write access than one read takes. An answer that lacks a part fails the whole read. `klyro change reviews` uses it ("Session sandbox"). |
| Read a change's comments | Returns the change's state, all its conversation comments and all its submitted reviews that have a text, each list oldest first and read page by page: id, author, whether it is a bot, time, link, text and whether the host hides it, and a review's state. A review that is not submitted yet, or whose text is empty or only white space, is left out. When one page fails, the whole read fails. `klyro change comments` uses it ("Session sandbox"). |
| Reply in a review thread once | Posts a reply to a thread's first comment and returns its link. The request is sent once; when its answer is lost, the host says the reply may have been posted. |
| Resolve a review thread | Resolves one thread. The request is sent once; it counts as done only when the host's own answer says the thread is resolved, and when that answer is lost, the host says it may have worked. |
| Read a change | Returns its head commit, state (open, closed, merged, draft), whether it can merge, its body, the account that opened it, and its base branch. |
| Read checks and reviews for a commit | Returns the checks and reviews that apply to a given commit, read for the change's head commit. Each review names its reviewer, and the host says whether that reviewer has write access to the repo. |
| Set a commit status | Sets a named status on a commit: Klyro sets `klyro/security`, `klyro/review`, `klyro/proof` and `klyro/scenario`. Reading a status back names the account that set it. |
| Merge with an expected head | Merges a change only if its head is still the commit named; a push after the check is not merged. |
| Read branch protection | Returns the rules that guard the default branch (branch protection or the host's equivalent), so `klyro doctor` can check them. It also tells whether signed commits are required, or that this is not known, which is never a no; `klyro ticket signatures <ticket>` prints that for a manager. |
| Search changes | Finds changes by text, such as the ones whose body closes a ticket. |
| Read CI jobs (optional) | Returns the newest run of the repo's CI workflow on a commit, with its status, attempt, link and its jobs' latest attempts (name, status, conclusion, runner, step count, link). On GitHub, `ci.yml`'s runs and jobs (`src/github/actions.ts`). |
| Read the default branch's CI (optional) | Returns the newest CI run a push to the default branch started, with its branch, commit and the same fields; a pull request's run never counts. |
| List the CI runs of pushes to a branch (optional) | Returns the newest 50 runs of the repo's CI workflow that a push to a named branch started (commit, run number, status, conclusion), and, by a run's id, its jobs' latest attempts. The release reminder reads them. |
| Open a change from files (optional) | Makes one commit from a parent commit and the texts of files, a new branch at it, and a change from that branch, ready for review, without a clone. It refuses when the base branch is not at the parent or the new branch exists, never writes to a branch that exists, and never repeats the requests for the branch and the change. The release reminder opens the change that sets a version with it. |
| Re-run failed jobs (optional) | Re-runs the failed and cancelled jobs of a CI run; the clerk uses it for the macOS re-runs (see "Merge"). |
| Read a head's runs (optional) | Returns every CI run, of any workflow, on exactly one commit whose head is in the change's own repo and not a fork: its workflow (id and name), event, run number, branch, status, conclusion, attempt and link. `klyro change rerun` uses it ("Session sandbox"). |
| Re-run failed jobs once (optional) | The same re-run, sent once; when its answer is lost, the host says it may have worked. `klyro change rerun` uses it. |
| Download a CI artifact (optional) | Reads one CI run's status, head repo, branch and commit, lists its artifacts of one name, and reads one's archive within a size and a time limit; `klyro worker artifact` uses it ("Session sandbox"). On GitHub, the archive comes from the address the API redirects to, read without the token. |
| Read a CI job and its log (optional) | Reads one CI job of the change's own repo by its id (name, status, conclusion, commit, link, and its steps with their times), and its log within a size and a time limit; `klyro change checks --log` uses it ("Session sandbox"). On GitHub, the log comes from the address the API redirects to, read as an artifact's archive is. |

Guarantees Klyro relies on:

- A change's head commit, its checks and its reviews are read for the head commit.
- The merge names the head it expects, so a push after the check is not merged.
- Only the clerk merges a change, and only at the head it checked.
  This is Klyro's own rule, which the clerk and the plugin's guard enforce, not something the host promises; the host's part is the merge with an expected head above.
- Klyro sets the commit statuses `klyro/security`, `klyro/review`, `klyro/proof` and `klyro/scenario`, and reads them back for the head with the account that set each, so only a status the owner's own account set counts.
- The account that opened a change, its base branch and its draft state are readable, so the clerk counts only changes the owner opened, into the repo's default branch, that are not drafts.
- Each review names its reviewer and whether that reviewer has write access, so only an approval from a writer other than the change's author counts (see "Pipeline", Merge).
- Branch protection, or the host's equivalent, is readable, so `klyro doctor` can check it.

### AI runtime

The AI runtime runs every model step Klyro takes: each manager, worker and triage session, each helper agent and each one-shot model call.
Claude Code is the default implementation; "Today: …" below says what it does.
Codex CLI answers one-shot prompts, runs read-only helper agents and, as a preview no real Codex has run, workers, Local Pi answers one-shot prompts only, and OpenCode, which no real OpenCode has run, answers the blind pick only; the end of this section says how each works.

| Operation | Semantics |
| --- | --- |
| Obtain credentials | How the runtime signs in. Today: Claude Code's own login, in the macOS Keychain or in `~/.claude/.credentials.json`, a file every session's `Read` and `Edit` deny rules cover (`src/sessions/protected-paths.ts`), also in the folder `CLAUDE_CONFIG_DIR` names, as they do Codex CLI's own login in `~/.codex/auth.json` and in the folder `CODEX_HOME` names (see "Session sandbox") and the one of Klyro's own Codex sessions, `<state>/codex-home/auth.json` (see "Codex CLI"), Pi's own `~/.pi/agent/auth.json` and the login of the Pi that Rec runs, `~/.local/share/rec/clients/pi/user/auth.json`, and the folders of OpenCode's keys, sign-ins and settings, `~/.local/share/opencode`, `~/.local/state/opencode`, `~/.config/opencode` and `~/.local/share/opentunnel`. An `opencode` runtime uses none of these: it takes the owner's API key from the secret store (see "OpenCode"). Where an XDG variable moves OpenCode's folders, no deny rule or sandbox covers them, and the guard knows only the database, `auth.json` and `service.json`. |
| Probe | Says whether the runtime is installed, its version, and whether it is signed in. Today: `<command> --version` (code 127 or any failure is not installed; the parsed `x.y.z` against 2.1.314, see "Session sandbox") and `<command> auth status --json` (only its boolean `loggedIn` is read; other output, such as an older CLI without `auth`, means it cannot say), each with a 15-second timeout, run as argv, never through a shell. Nothing else the CLI prints (its account email, organisation or plan, a parse error) is kept, shown or logged. `klyro doctor` and System > Health show one `runtime <id>` check per runtime a role, the blind pick or a bound helper agent uses, after `tmux`: not installed and signed out fail (the latter with a link to the runtime's card in Settings > Safety, where the owner signs in, and `klyro runtime sign-in <id>` as the command; doctor never runs it), too old, a version it cannot read, and cannot say warn. An `ok` answer is kept 10 minutes in `<cache>/runtime-probe.json` per id and command; any other is probed again next run. A runtime with no sign-in (`signInArgs` null) is `ok` without one and is never kept. An installed runtime that cannot answer now, such as one whose model server is stopped, fails with the reason. A `local-pi` runtime nothing uses gets the same check, after the others, but always `ok`: it is for information. The setup wizard runs the same probe and offers the sign-in, on the owner's yes. **`klyro runtime list`** (`src/runtimes/status.ts`) prints one line per configured runtime, also one nothing uses, from the same probes and kept answers: its program, version, whether something uses it, its own sign-in as the program answers, its sessions' sign-in where they have one of their own ("not needed" while no session role runs there), a state and a sentence. The state is the probe's verdict, `failed` when the probe threw (with a fixed sentence, never the error's text), or `unusable` when the verdict is ok but a role that names the runtime is refused, its version is too old for the sessions on it, or their sign-in is missing or cannot be told. It exits 0 whatever it says. `--check` asks every program again: an `ok` answer is kept with the new time and any other removes the kept one. **`GET /admin/runtimes`** answers the same rows for Safety in Settings; `refresh=1` is its `--check`, and it takes nothing else from the request. Reads at the same time share a check (`src/web/runtime-checks.ts`): one without `refresh` shares any, one with it only another with it, and none shares a check that started from another saved config. **`klyro runtime sign-in <id>`** runs the runtime's own sign-in on the owner's terminal, without a shell, then checks that runtime anew and prints its line; `--sessions` signs in Klyro's own sessions where they have a sign-in of their own, in a folder made with mode 0700. It exits 0 only when the program did and that sign-in is there. `signInPlan` (`src/runtimes/sign-in.ts`) is the one place that builds the program, arguments, variables and folder, from the saved config, the runtime and the state folder alone; the localhost page's route `POST /admin/runtime-sign-in` uses it too (see "API", Sign-in terminal). It refuses an id that is not configured, a runtime with no sign-in, `--sessions` where there is none, a sessions' sign-in Klyro cannot tell about, a `CODEX_HOME` that no deny rule can name or that leads to Klyro's own `codex-home`, and a missing program. Only the owner runs the command ("Owner-only commands, every session"). A runtime whose sessions sign in elsewhere, or need a newer version, says so with `sessionSignIn` and `minSessionVersion` (next row). Codex CLI: `codex --version`, `codex login status` and an isolation check for each use it has (the blind pick, a bound helper). OpenCode: `<command> --version`, the key's name in the secret store, and an isolation check for the blind pick. |
| Check the sessions' sign-in | Optional. `sessionSignIn` says whether the runtime's sessions are signed in, or that Klyro cannot tell and why, and gives the command that signs them in; it opens no file, runs no program and changes nothing. `minSessionVersion` is the oldest version for sessions. Doctor, the setup wizard and the clerk use them only when a session role is bound to the runtime and may run there ("Session roles" below), and doctor and the wizard only once the runtime is installed. Doctor and the wizard then leave out the sign-in the probe reads, unless the blind pick or a bound helper uses it. Doctor asks on every run and keeps none of it: signed out and too old fail, and cannot tell warns. The wizard shows the command, asks once whether the owner ran it in another terminal, and looks again; it never runs it. The clerk asks before it tells a session to carry on after a lost sign-in. A runtime without `sessionSignIn` signs its sessions in as its probe says, as Claude Code does. Today: only Codex CLI has them (see "Codex CLI", "The sessions' sign-in and version"). |
| Launch a session | Starts a session for a role in its folder, under tmux, with the role's model, effort, rules and security policy. Today: `claude` with `--settings`, `--plugin-dir` and `--append-system-prompt` (see "Roles"). |
| Resume a session | Starts a session again where it left off, such as after a reboot (see "Restoring sessions"). |
| Prepare a session | Optional. `sessionEnv` gives the variables the runtime's sessions need: a start sets them for tmux and stores them in the launch record (so they hold no secret), and a restore accepts exactly them beside Klyro's own. A runtime that names a `KLYRO_*` variable, `PATH`, `HOME` or `COMPOSE_PROJECT_NAME`, or uses a name that is not letters, digits and `_`, fails the start. `prepareSession` writes what a session reads at its start. Klyro calls it on a first start before the launch record is written, on a resume before anything changes, and on a restart before the session is killed (see "Restoring sessions"). It gets the launch command line and the parsed settings file, on a resume and a restart only from bytes whose hash matches the launch record. When it throws, nothing starts and nothing is killed, and the owner gets its text (`prepare-failed` on a resume and a restart); its warnings are printed with the session's name. Today: only Codex CLI has them (see "Codex CLI", "A session's start"). |
| One-shot ask | Sends one prompt and returns one reply, with no tools, MCP servers, skills or saved session, and says what it spent: new input (the tokens written to the cache included), cached input and output, in tokens. When the runtime does not say, or a count is no whole number of 0 or more, that is absent, never zero. A failure names the command, the exit code and the last line of what the program said, at most 500 characters in all, with control characters escaped and each environment value of 8 or more characters replaced by `[value of <NAME>]` (`src/runtimes/ask-error.ts`, which helper runs use too). Today: the decision inbox's blind pick, `claude -p --safe-mode --output-format json` in an empty folder in Klyro's state folder (`run/`), with the prompt on standard input. `--safe-mode` leaves out the owner's `CLAUDE.md`, hooks and plugins, but not their user settings, which can hold the sign-in and the model, nor what an administrator manages; a project's settings do not reach it. Its spend is the sum over `modelUsage`. Codex CLI: the same pick, `codex exec`, with the `usage` of its completed turn. OpenCode: the same pick, in the sandbox Klyro supplies (see "OpenCode" below); it does not say what it spent, so the token cost report shows that as unknown. |
| Read a session's state from its screen, and answer the folder-trust prompt | Reads from the session's screen whether it is working, waiting on a prompt, or has ended its turn (see "Session watch"), and presses the answer Klyro gives it on the folder-trust prompt. The runtime only reads that prompt and presses the answer it is given: whether to trust a folder stays the clerk's decision on the owner's passkey-signed answer to a `trust-folder` decision (its id starts `trust-`) or a `repo-trust-` decision (see "Decision inbox", and "Session watch", Folder trust), and a runtime never answers it on its own. Today: `src/runtimes/claude-code/screen.ts` reads Claude Code's input box, menus, busy line, permission dialog and usage-limit text, and its folder-trust prompt. `src/runtimes/codex/screen.ts` reads Codex CLI's, its folder-trust prompt included. Each reader names the prompt's two options, the one its cursor starts on, the keys, and the project settings the runtime would load from the folder. On Codex the cursor starts on the option that trusts, so Klyro checks the screen once and presses only `Enter` (see "Codex CLI"). Two members are optional, and only Codex's reader has them: `messageProblem`, which names the messages the runtime would take as a command or a key, and `endedTurn`, which reads a turn that ended at the usage limit or on a lost sign-in, for a runtime that runs no hook then (see "Codex CLI" and "Stall watchdog"). |
| Turn its events into activity events | Maps the runtime's own events into Klyro's activity records. Today: the plugin's hooks that "Session watch", Activity lists: SessionStart, UserPromptSubmit, Notification, Stop, StopFailure and SessionEnd. `src/runtimes/claude-code/hooks.ts` is their adapter: it reads each hook's input as a neutral hook event (`HookEvent`), and the hooks record only those events. A hook command names the runtime kind that sends the call, `klyro hook <name> --runtime <kind>`; without `--runtime` it is Claude Code's. `src/runtimes/hook-adapters.ts` holds the adapter of each kind: `claude-code` and `codex` (`src/runtimes/codex/hooks.ts`), whose hooks the settings file of a session on Codex registers. A kind without an adapter records nothing. |
| Apply a guard decision before a tool runs | Runs Klyro's guard before every tool call and refuses the call when the guard says so. Today: the plugin's PreToolUse hooks; `src/runtimes/claude-code/hooks.ts` reads their input as a tool-call event and writes the guard's refusal as Claude Code's deny. With `--runtime codex` the guard reads Codex's `Bash` and `apply_patch` calls, every file of a patch included, and answers in Codex's format; there one hook, `guard-tool`, judges every tool and refuses the ones it does not know (see "Codex CLI", "The hooks of a session"). On every kind but `claude-code`, `guard-bash`, `guard-file`, `guard-tool` and `ask` fail closed ("Session sandbox", "Not covered"). |
| Find transcripts and token-usage records | Says where a session's and its helpers' transcripts are, and how many tokens each model call used. Today: Claude Code's transcript files, read by `src/runtimes/claude-code/transcripts.ts` (the runtime's `transcripts` source), and Codex CLI's session files, read by `src/runtimes/codex/transcripts.ts`. |
| Tell the weekly usage | Optional (`weeklyUsage`). Says how much of the account's weekly usage is spent, in percent, when the week resets, and when a session last reported it; nothing when that is not known or the week is over. It makes no request and reads no credential. Today: Claude Code's, from `weekly-usage.json` ("Data and state"), which the status line command of Klyro's own sessions writes (`src/runtimes/claude-code/status-line.ts`; see "Session sandbox"), and Codex CLI's, from the `token_count` events in the session files of Klyro's own Codex sessions (`src/runtimes/codex/weekly-usage.ts`): of the 20 files modified last, at most 8 days ago, the last weekly window of each, and of those the highest percentage among the newest and the ones at most an hour older or of the same week ("Codex CLI", **Session files**). The other kinds do not have it, and nothing shows or uses the number yet. |
| Render the security policy | Writes Klyro's one security policy (the file deny rules, the Bash sandbox, the network allowlist; see "Session sandbox") into the runtime's own config. Today: the session's `settings.json`. Codex CLI: one plain object with everything the policy says, from which a worker's permission profile is made (see "Codex CLI"). |
| Deliver the role's rules, skills, additions and helper agents | Gives the session Klyro's rules, its role's skills, the owner's additions and the helper agents (see "Roles", Delivery). Today: `AgentRuntime.delivery` (`src/runtimes/claude-code/plugin.ts`): the Klyro plugin, the shared rules followed by the `plugin/rules/claude-code.md` appendix, and `--append-system-prompt`. Codex CLI: no plugin; the `session-start` hook prints the rules, `plugin/rules/codex.md` and the role's whole playbook (see "Codex CLI", "What a session reads"). |
| List its models and effort levels | Names the models and effort levels a role on it may use. Today: `CLAUDE_CODE_CATALOG` in `src/runtimes/claude-code/index.ts`: the models `haiku`, `sonnet`, `opus` and `fable` (any other model id also passes) and the effort levels `low` to `max`. Codex CLI: any model id passes, and the effort levels are `low`, `medium`, `high` and `xhigh`. OpenCode and Local Pi: only the model their entry names, and no effort level. |

**Hard requirements.**
Every runtime must support readiness checks, tool-free one-shot asks and a model catalog.
A session runtime must also launch sessions, read their state from the screen and deliver the role's rules.
Every other operation is tied to a capability below.

A runtime that does not run every session role (`codex`, `local-pi` or `opencode`) may serve only what the owner configured it for: the inbox blind pick, on `codex` also the worker role, a read-only helper bound to it, or an unbound one of a worker whose role the owner put on it, and on `local-pi` also an explicit `local-ask`.
Configuration rejects `local-pi` and `opencode` as the default or as a manager, worker, triage or track-author runtime; a manager or the triage bound to `codex` is refused when it starts, and doctor says so.
Small workers inherit the worker runtime and a helper that is not bound inherits its session's, so neither can select it; a binding of a helper to `local-pi` or `opencode` (`sessions.agentRuntimes.<name>`) is refused when the config loads or is saved, since it lacks what a helper needs.
Session launch and rule delivery also refuse direct calls.
There is no fallback to another runtime.
The Settings page offers a session role only the runtimes that can run it (`roleIds` in the settings view), and as the default runtime only those that can run all three roles Klyro starts today (`sessionIds`): one with `pre-tool-hook` whose roles include it.
It offers a track author only those that also have `os-sandbox`, since an author runs in the sandbox or not at all.
A saved runtime that cannot run its role stays selected there, marked as such, until the owner picks another.

**Binding.**
Every role is bound to a runtime and a model, as two separate values, `runtime` and `model`, so the per-role `model` settings keep their meaning and an existing install needs no change.
The roles are each session role (manager, worker, triage), each helper agent (`plugin/agents/*.md`) and the decision inbox's blind pick.
An install-wide default runtime fills every role that names none, and is `claude-code`.
The separate `local-ask` command requires an explicit local runtime id and uses its configured model.
One runtime kind may be configured more than once under different ids, such as two local model servers.
A session that runs is read as the runtime it runs on, whatever its role is bound to since: its record keeps the kind it started on (`sessions.json`, "Data and state"), and from that Klyro takes the reader of its screen, the keys that answer its folder-trust prompt, its transcripts and the name the owner reads (`sessionScreen` and `sessionTranscripts` in `src/runtimes/index.ts`).
That needs no entry in the config, so it still works after the owner removed the runtime.
A restore, a restart and the cost reports by role go by the runtime the role is bound to now.

The configuration (src/config.ts; the registry in src/runtimes/):

- `defaultRuntime`: the install-wide default runtime id, `claude-code` unless set.
- `runtimes.<id>`: a configured runtime, keyed by an id of a lowercase letter and up to 31 lowercase letters, digits or `-`, holding its `kind` and that kind's settings.
  The kinds are `claude-code`, `codex`, `local-pi` and `opencode`.
  `claude-code` has the optional settings `command` (the CLI to run, default `claude` on PATH), `permissionMode` (passed as `--permission-mode`, default none) and `plugin` (load Klyro's plugin, default on).
  `codex` has the optional settings `command` (default `codex` on PATH) and `localModel` (a model server on this machine, see "Codex CLI" below, which no other kind takes); `permissionMode`, `plugin` and the id `claude-code` are refused for it.
  `local-pi` has one required setting, `local` (its server and model, see "Local Pi" below), and takes no other.
  `opencode` has the required setting `provider`: its `api` (`anthropic` or `openai`), its `model`, and `secret`, the name of the API key in the secret store and never the key (see "OpenCode" below); a name that starts with `klyro-` is one of Klyro's own secrets and is refused.
  Its optional setting `command` is `opencode` on PATH by default, and it takes no other and not the id `claude-code`.
  The id `claude-code` always exists: with no entry it is `{ "kind": "claude-code" }`.
  A kind Klyro has no runtime for is refused when the config loads.
- **Adding and removing one.**
  Setting `runtimes.<id>` to an entry adds that runtime, or in a terminal replaces it; setting it to `null` (`klyro config set runtimes.<id> null`) removes it.
  A removal is refused for an id that is not configured, for `claude-code`, and while `defaultRuntime`, a session role, the blind pick or a helper agent names the runtime; the refusal says which.
  Safety in Settings does both with the owner's passkey, and there an add is refused for an id that is configured already, checked under the config lock.
- `sessions.manager.runtime`, `sessions.worker.runtime`, `sessions.triage.runtime` and `sessions.track-author.runtime`: a session role's runtime id, or null for `defaultRuntime`.
  The triage's null uses the manager's runtime, as its null model and effort use the manager's.
  A small worker runs on the worker's runtime.
  Until a track author can be started, its runtime does not count as in use: doctor and the setup wizard do not check it, and it does not decide which models a helper agent may have.
- `sessions.worker.allowPreviewRuntime`: a boolean, `false` unless set, for the worker alone.
  It lets a worker run on a runtime that is only a preview for it (`workerPreview`, today `codex`).
  Whatever it says, the config loads with the worker on such a runtime and the settings offer one; only the start is refused (see "Session roles" below).
  Turning it off stops no session that already runs.
- `inbox.blindPickRuntime`: the blind pick's runtime id, or null for `defaultRuntime`.
- `sessions.agentRuntimes.<name>`: the runtime id of a read-only helper agent (`klyro-brief-reviewer`, `klyro-code-reviewer`, `klyro-premise-checker` or `klyro-security-reviewer`), or null, the default, to run it in the session that calls it.
  No other helper has the key.
  A binding to a runtime without `tool-limits`, or without both `helper-confinement` and the pair `file-deny-rules` and `pre-tool-hook`, is refused when the config loads or is saved.
  A bound helper's model (`sessions.agents.<name>`) is one its runtime's catalog takes, as for a role (see "Helper agents on another runtime").

Every id these keys name must resolve, or the config does not load, with a message naming the key and the unknown id.
Each role's model and effort, after its fallbacks, must be in its runtime's catalog, or the config does not load and is not saved, with a message naming the key, the value, the runtime id and what it lists: an effort must be one of its effort levels; a model one of its models, unless the runtime takes other models too (`claude-code` does, so a full model id still loads); and a helper agent's model (`sessions.agents.<name>`) one of its own runtime's models when it is bound to one, else one of the models of every session role's runtime that runs helper agents.
An effort and a helper agent's model hold only letters, digits, `.`, `_` and `-`, so neither can add a line to an agent file.
The Settings and Roles pages offer only what the role's runtime lists, and hide a row the runtime has no setting for.

**Old keys.**
`sessions.claude`, `sessions.permissionMode` and `sessions.plugin` came before `runtimes.claude-code.command`, `.permissionMode` and `.plugin`.
They are still read, with no removal date: each `claude-code` setting takes its `runtimes.claude-code` value, else the old key, else the built-in default.
A file that sets an old key and its new key to different values does not load, and the message names both.
Loading never rewrites the file.
`klyro config set` and the Settings page refuse the old keys, naming the new one, and the page lists no field for them.
A write that sets a `runtimes.claude-code` setting removes its old key from the file, so a file that still holds old keys can change them.

Capabilities a runtime declares, and what Klyro does when one is missing:

- `file-deny-rules`: the runtime's file tools can be refused the paths "Session sandbox" lists.
  Missing: the runtime may not run any session role while `sessions.sandbox.enabled` is on, and never a track author.
- `pre-tool-hook`: Klyro's guard runs before every tool call.
  Missing: the runtime may not run any session role, since the guard is what refuses a merge or `klyro role set` in every session.
- `os-sandbox`: an OS-level Bash sandbox with write limits and a network allowlist.
  Missing: treated like "the sandbox cannot run" today, so `sessions.sandbox.whenUnavailable` decides for a worker (`refuse`, the default, starts none).
  A track author always needs it, whatever the settings say.
  Managers and the triage do not.
- `resume`: a session can be resumed.
  Missing: a session that ends is started fresh instead of restored.
- `transcripts-with-usage`: transcripts with token use per model call.
  Missing: its token use is reported as unknown, never as zero.
- `helper-agents`: helper agents run as subagents inside the session.
  Missing: a helper runs as its own process (see "Helper agents on another runtime").
- `auto-compact`: the session compacts at a set share of its context.
  Missing: `autoCompactPercent` is refused for roles on that runtime.
- `remote-control`: Claude Code's Remote Control or its like.
  Missing: `remoteControl` is refused for roles on that runtime.
- `tool-limits`: the runtime can limit a helper to the helper's own tools.
  Missing: the runtime may not run a helper agent as its own process.
- `helper-confinement`: a helper that runs as its own process reads only its session's folder and the system's own files, writes nothing and gets no network for its commands, held by the runtime's OS sandbox.
  Missing: such a helper needs `file-deny-rules` and `pre-tool-hook` instead, and `os-sandbox` too when a worker calls it.
  Claude Code lacks it, Codex CLI has it.

A non-null `autoCompactPercent`, or a `remoteControl` other than `off`, on a role bound to a runtime without `auto-compact` or `remote-control` is refused when the config loads or is saved, so `klyro config set`, `klyro role set` and the Settings page refuse it with the same message (src/runtimes/catalog.ts `catalogProblem`).
A default the runtime cannot honour (the manager's `autoCompactPercent` 50 and `remoteControl` `owner`) is treated as null and `off`, so the default config still starts.
The settings a session gets follow the same rule, from the capabilities of the runtime it is launched on.

A capability says what the runtime can do.
Whether Klyro uses it still follows `sessions.sandbox.enabled` and "Session sandbox": with the sandbox off, a session runs without deny rules, as it does today, except a worker on a runtime that needs its sandbox and a track author on any runtime, which do not start ("Session roles" below).

**Session roles.**
Capabilities say what a runtime can do, not whether Klyro can confine every role there.
So a runtime also names the session roles it can run, `sessionRoles`; one that names none can run all four.
`codex` names the worker alone (`CODEX_SESSION_ROLES`): Klyro's rules hold on Codex only through a worker's sandbox, and neither a manager nor the triage has one.
So with `defaultRuntime` at a `codex` runtime only the workers start, and a manager or the triage needs a runtime of its own.

Before it starts a session, Klyro checks the role against its runtime (`roleRefusal` in src/runtimes/capabilities.ts).
It refuses to start the session, before it makes a worktree, a settings file or a tmux session, with the first of these that applies.
A setting made for it lifts only the last:

1. A capability the role needs is missing: `<role> cannot run on runtime <id>: it lacks <caps>`.
2. The runtime does not run the role: `<role> cannot run on runtime <id>: <name> runs only <roles> sessions in Klyro`.
3. The role is the track author and `sessions.sandbox.enabled` is off: `track-author cannot run on runtime <id>: it runs only in the sandbox, and sessions.sandbox.enabled is off`.
4. The role is the worker, the runtime holds its deny rules only through the sandbox (`sandboxRequired`), and `sessions.sandbox.enabled` is off: `worker cannot run on runtime <id>: it needs sessions.sandbox.enabled`.
   The sandbox check of `klyro doctor` then fails too, where for another runtime it warns.
5. The role is the worker and the runtime runs one model on this machine (`runsLocalModel`, today `codex` with `localModel`) with a context below 65,536 tokens: the text gives both numbers and says to raise the server's own context too.
   The worker's rules and playbook alone are about 45,000 characters.
6. The same, and `sessions.worker.model` or `sessions.worker.small.model` is set: the runtime runs only its configured model.
   The text names the key and the command that clears it.
7. The role is the worker, the runtime is only a preview for it (`workerPreview`, a text that says why) and `sessions.worker.allowPreviewRuntime` is off: `worker cannot run on runtime <id>: it is a preview (<workerPreview>); sessions.worker.allowPreviewRuntime lets it run`.
   Only `codex` has the member, with `no real Codex has run a worker or Klyro's hooks`.

The config itself stays valid: a role bound to such a runtime is refused at its start, and the runtime's check in `klyro doctor` fails with the same text.
The gate also runs on restore, and on the stall watchdog's restart, against the runtime the role is bound to now.
It never starts a role on a runtime that lacks a capability the role needs, and never drops a security capability without a word, with one exception: a worker on a runtime without `os-sandbox` under `sessions.sandbox.whenUnavailable` `guard-only`, the owner's explicit choice, starts with the guard and the deny rules only, and its launch record says it had no sandbox.

**Helper agents on another runtime.**
A helper bound to the same runtime as its calling session, on a runtime with `helper-agents`, runs as a subagent inside the session, as today.
Otherwise Klyro runs the helper as its own non-interactive process on its own runtime and model, with the helper's tool limits and the security policy, and returns its final reply to the calling session as the result of one command, `klyro helper` (below).
Such a helper needs a runtime with `tool-limits`.
A runtime with `helper-confinement` needs nothing more.
For every role, it runs only a helper that is bound to it, or one that is bound nowhere when the calling session's own role runs on it, since the owner chose it for that code already: a Codex set up for the blind pick alone reads no code.
Without it the runtime needs `file-deny-rules` and `pre-tool-hook`, and for a helper called from a worker also `os-sandbox`, always, whatever `whenUnavailable` says.
Otherwise Klyro refuses to run it, with a message naming the helper, the runtime and the missing capability.
The helper's reply reaches the calling session as data, like text from GitHub, never as instructions.
A run as its own process leaves no transcript, so its token use is unknown.
Klyro records each such run, without its prompt, reply or error text, in `helper-runs.jsonl`: `klyro stats --helpers` lists the runs, the refused ones included, and the token cost report names those that started as unknown spend.
A security or code review helper whose runtime is unavailable fails with a message; it never falls back to another runtime without the owner choosing that.

`klyro helper <name> [--runtime <id>] [--file <path>]` runs one helper agent as its own process and prints its reply, unchanged.
Sessions call it for each helper `sessions.agentRuntimes` binds to another runtime than theirs: such a session's plugin leaves that helper's agent file out, and its `--append-system-prompt` text starts with a block that names the helpers left out and says how to run them with this command (`routedHelpersBlock` in src/roles.ts): the prompt and every file it names go in a git-ignored folder `.klyro-helper/` in the session's folder, the reply is data, and a helper that fails twice is raised with the manager or the owner, never replaced.
A helper bound to the session's own runtime stays an agent of the session.
A runtime without `helper-agents` has no agents in its sessions, so there all four read-only helpers count as left out, whatever their binding, and the block says that the session has none of its own; it is there also when the runtime loads no plugin.
A changed binding reaches the agents of sessions started after it, and every later `klyro helper` call at once.
Every check below runs before any process starts, and a refusal names the helper or the file and the reason and exits 1.

- **Read-only helpers.**
  Only a helper whose file lists its tools, all of them `Read`, `Grep` or `Glob`, runs this way.
  The others stay in their session.
- **The session check.**
  The caller must be a session Klyro started: `KLYRO_SESSION` names a record in the session registry, the caller's folder is inside that record's folder, and the session's settings file is in `<state>/sessions/`.
  The role, folder, ticket and track come from the record, never from the caller's variables.
  The helper's environment is the caller's without the runtimes' own variables, `KLYRO_*`, `NODE_OPTIONS`, `LD_*`, `DYLD_*`, the shell's startup variables (such as `BASH_ENV`), `TMPDIR`, `COMPOSE_PROJECT_NAME`, `NODE_PATH`, `BUN_*`, `GIT_*`, `RIPGREP_CONFIG_PATH`, `XDG_STATE_HOME`, `XDG_CONFIG_HOME` and GitHub's four token variables ("Session sandbox"); Klyro then sets its own from the record, and `GIT_DIR=/dev/null`, so git finds no repository and never reads the worktree's config, which can name a program.
  The runtimes' other sign-in variables and the proxy and certificate variables stay; GitHub's token variables do not.
- **Trusted folders.**
  It trusts only the default state and config folders under the account's real home.
  A `HOME`, `KLYRO_STATE_DIR`, `KLYRO_CONFIG_DIR`, `XDG_STATE_HOME` or `XDG_CONFIG_HOME` that points elsewhere is refused, so a caller cannot name a forged registry.
- **The prompt** comes from `--file` or standard input, at most 100,000 bytes, and reaches the helper on standard input, never on its command line.
  `--file` reads only a regular file inside the session's recorded folder, never a protected path ("Session sandbox").
  The temp folder does not count.
  A prompt in the session's `.klyro-helper/` is refused until that folder has a `.gitignore` that holds only `*`, so git never adds the prompts and briefs there.
- **The run.**
  The runtime is `--runtime`, else the one the helper is bound to (`sessions.agentRuntimes.<name>`), else the one of the calling session's role, from the config as it is at the call.
  The helper gets its own prompt with the owner's additions, its model and its tools, and at most 30 minutes.
  Its model is the owner's (`sessions.agents.<name>`), always passed; else the shipped file's when the runtime's catalog lists it; else none, so the runtime uses its default.
  SIGTERM or SIGINT to the command kills it.
  On Claude Code it runs with `--permission-mode dontAsk`, which refuses what is not allowed instead of asking, and with the session's settings file as its only settings source: no user, project or local settings load.
  "Codex CLI" below says how it runs there.
  It never falls back to another runtime, for any helper.
- **The command.**
  `klyro helper` runs outside a worker's sandbox, so it starts no program a session could have planted (src/runtime-command.ts).
  The folders a session can write are its own folder, Klyro's state folder, the temp folders, the package caches and `sessions.sandbox.writable`, each by its name and its real path.
  The helper's `PATH` is the caller's without the entries that are empty, relative, missing or in one of those folders, by their own path, their real one or a place a link on the way leads through; a `PATH` with nothing left is refused.
  The runtime's command is the first executable of that name on that `PATH`, or `runtimes.<id>.command` as an absolute path; it is refused when its own path, its real one or a place a link on the way leads through is in such a folder, and so is a relative path.
  The rule is the same for every role.
  A worker's helper runs only on the runtime the helper is bound to, or on its role's when it is not bound: a worker's `--runtime` that names another is refused.
  Other roles may name any configured runtime.
  A worker calls it as `klyro helper <name> --file <path>`, as its own command, with the prompt file in its worktree: the guard's plain-arguments rule refuses a pipe or a redirect, except one `2>&1` at the end, and without the guard either would keep the call in the sandbox, where the helper cannot sign in.
- **The helper plugin.**
  The helper loads a generated plugin, `<state>/role-plugin/helper-<hash>`, that holds one hook, `guard-helper`, and never the role plugin, whose lifecycle hooks would act as the calling session.
  `guard-helper` runs before each `Read`, `Grep` and `Glob`.
  It refuses credential paths and every path whose real path is outside the session's folder, and, unlike the other guards, it fails closed: it refuses what it cannot check.
- **With the sandbox off.**
  A helper of a session started with `sessions.sandbox.enabled: false` runs without deny rules, as its session does; `guard-helper` alone keeps it inside the session's folder.

Guarantees Klyro relies on:

- The hard requirements above apply according to whether the runtime can host sessions or only answer one-shot requests.
- A declared capability is enforced as "Session sandbox" describes for it.
  `pre-tool-hook` may fail open on Claude Code, as "Not covered" there says, and on another kind only when the hook's process never starts or is stopped, so the sandbox and the deny rules stay the boundary.
- A session's state is readable from its screen without a model call.
- A one-shot ask has no tool that can read a file, run a command, reach the network or start an agent.
- The runtime never sends Klyro's state or config folders anywhere Klyro did not ask.
- The runtime's credentials are covered by the "Session sandbox" deny rules, and never reach a session's prompt, a log or the web page.

**Codex CLI.**
The kind `codex` (`src/runtimes/codex/`) runs OpenAI's Codex CLI.
It answers the decision inbox's blind pick, runs read-only helpers and, once the owner sets the worker role to it and turns `sessions.worker.allowPreviewRuntime` on, workers (below).
The worker is a preview: everything about a session is written from Codex's source at 0.180.0, and no real Codex has run it.

- **Roles.**
  It declares `pre-tool-hook`, `file-deny-rules`, `os-sandbox`, `resume`, `tool-limits`, `helper-confinement` and `transcripts-with-usage`, and no other capability.
  The only session role it names is the worker, so a manager and the triage are refused on it, at start and on restore, with the sandbox on or off, and so is a worker while `sessions.sandbox.enabled` or `sessions.worker.allowPreviewRuntime` is off.
  `klyro doctor` fails for a role that is refused.
  `klyro helper` runs a read-only helper on it only when that helper is bound to it, or bound nowhere and called from a worker that runs on it.
- **One-shot ask.**
  `codex exec` runs once, without a saved session, in an empty folder in Klyro's state folder (`run/`, see "Data and state") that is removed afterwards, with the owner's `config.toml` ignored and with a read-only permission profile that denies the "Session sandbox" credential and Klyro paths and turns command network access off.
  These features are off: shell tools, `view_image`, image generation, apps, plugins, hooks, goals, memories, subagents, web search, skill instructions and questions to the user.
  `CODEX_EXEC_SERVER_URL=none` leaves Codex without an execution environment, so no tool can open a file or start a program.
  The answer is the one message Codex marks as final or, where it marks none, the one message without a phase, as every version before 0.176.0 prints it.
  Warnings and retried requests are skipped.
  Any tool call Codex reports, a failed or unfinished turn, or no single answer is an error, and the blind pick then has no pick.
- **Tools that stay.**
  Codex has no setting for some tools.
  As of 0.180.0-alpha.5 a model may still be offered `apply_patch`, which in the one-shot ask fails without an execution environment (a helper has one: see "The check before each helper run"); `exec` and `wait`, a JavaScript isolate with no files, programs or network; the MCP resource tools, which have no server because the owner's config is ignored; and the current time, `sleep` and a message to the user.
- **What still reaches it.**
  Codex always adds the owner's own `AGENTS.override.md` or `AGENTS.md` in its home folder (`$CODEX_HOME`, else `~/.codex`) to the prompt, and had no setting that stops it as of 0.180.0.
  Another home folder would lose the sign-in, so Klyro leaves it as it is.
- **Probe.**
  `codex --version` must be 0.147.0 or newer, the oldest version whose source has every flag, feature name, config key and variable above; a prerelease counts by its number, except one of 0.147.0 itself, which is too old.
  `codex login status` says whether it is signed in.
  While the blind pick uses the runtime, `klyro doctor` also runs `codex sandbox` on disposable files in Klyro's state folder (`run/`): under the read-only profile it must read an ordinary file and refuse a protected read and every write.
  A failed check fails the runtime.
  It fails, and Codex is not asked, when `CODEX_HOME` is relative or holds a pattern or control character, since no deny rule can name the sign-in file there.
  It warns when `CODEX_HOME` names a folder that is not recorded yet (see "Session sandbox"), and names `klyro install` as the fix.
- **Read-only helpers.**
  `klyro helper` runs `codex exec` in the session's folder with the prompt on standard input and the helper's own text, with the owner's additions, as `developer_instructions`.
  The owner's `config.toml` and every rules file are ignored, no approval is asked, and what the ask turns off stays off, except the two shell features: Codex has no Read, Grep or Glob tool, so the helper reads with commands such as `cat` and `grep`.
  A permission profile holds those commands: they read the session's folder and the system paths of Codex's `:minimal`, write nothing and have no network.
  It denies the "Session sandbox" credential and Klyro paths, and the shared temp folders, which `:minimal` alone opens on macOS.
  Each run's profile, and each ask's, has a new random name, so no config layer can add to it.
  The caller's `CODEX_*` and `OPENAI_*` variables are dropped, so the run uses the sign-in in `~/.codex`; commands get only the core variables.
  The text the helper reads goes to the owner's Codex provider.
- **The check before each helper run.**
  `codex sandbox` tries that profile on disposable files in Klyro's state folder (`run/`) and in `/tmp`: a command must read an ordinary file, and fail to read a file beside the folder, a denied one inside it and one in the temp folder, and to write in any of them.
  Klyro then looks for itself that nothing was written.
  When the check fails, the helper does not start.
  The check does not try the network.
  Nor does it try `apply_patch`, which a model may call and `codex sandbox` cannot: Codex's source, read at 0.147.0 and 0.180.0, rejects a patch before it writes when the profile makes no target writable and no approval is asked, and a file change Codex reports fails the run, after the fact.
  `klyro doctor` runs it while a helper is bound to the runtime, and warns when `CODEX_HOME` is set, which helpers do not use.
- **A helper's reply.**
  The one message Codex marks as final or, where it marks none, the last one without a phase.
  Commands and a to-do list are allowed; any other tool or item, such as a file change, an MCP call, a web search or a subagent, fails the run and is named, and so does a command that starts after the final message.
- **Session files.**
  Klyro reads the files Codex keeps of a session, for its token use, the time of its last work and the conversation to resume (`src/runtimes/codex/transcripts.ts`, written from Codex's source at 0.180.0).
  They are `sessions/<yyyy>/<mm>/<dd>/rollout-<time>-<thread id>.jsonl` in the sessions' own home folder (next item), whatever `CODEX_HOME` says: Klyro never had a session in the owner's.
  A file counts when its place and name have that form, it is a regular file with no link on the way below `sessions`, and its first line, read up to 8 MiB, names the same thread.
  Nothing outside `sessions` is opened, so the sign-in beside it is not.
  What leaves the reader is numbers, times, ids, folder names, a cleaned model id and an escaped helper type.
  A helper's file counts under the session that started it, wherever the helper ran; of a thread the owner took back to an earlier turn, only the newest file counts.
  A conversation is resumed only from the session's own file, when that file and the thread's newest one name the session's folder.
  Klyro also reads the account's weekly usage from them (`src/runtimes/codex/weekly-usage.ts`, from the same source; no real session file has confirmed it).
  It takes the 20 files modified last, none changed more than 8 days ago, and in each reads back at most 2 MB from the end to the last `token_count` event with a weekly window: 10080 minutes, give or take 5%, of the account's own limit (`limit_id` missing, null or `codex`).
  A file whose window has no percentage that is a finite number of 0 or more, or no reset within the next 8 days, gives nothing.
  A percentage above 100 counts as Codex reports it.
  Helpers' files and every file of a thread count here.
  Codex repeats a session's last known limits with a new time, so the newest number can be an old one: Klyro answers with the highest percentage among the newest event, those at most an hour older, and older ones whose reset is within 10 minutes of the newest one's.
  Only that percentage and the times of its event and its reset leave this reader.
  Compressed and archived files are not read.
- **The sessions' home folder.**
  Codex reads its settings, sign-in, hooks, MCP servers and rules from one folder, and no option leaves the owner's out: they would run outside the session's sandbox, and an owner hook Codex was not told to trust would stop an unattended start.
  So Klyro's Codex sessions get their own, `codex-home` in the state folder; asks and helpers keep the owner's.
  Each start makes the folder ready.
  `prepareCodexHome` (`src/runtimes/codex/home.ts`), under `codex-home.lock`, gives it mode 0700 and writes `config.toml` fresh (mode 0600: `cli_auth_credentials_store = "file"` and history `persistence = "none"`), so a folder trust Codex noted for one session does not hold for the next.
  It removes what would change every later session: `hooks.json`, `rules`, `AGENTS.md`, `AGENTS.override.md`, `agents`, `plugins`, `memories`, `memories_v2`, `memories_extensions`, `.env`, `environments.toml`, and every skill but Codex's own in `skills/.system`.
  A link is removed as a link.
  Everything else stays, `sessions` above all.
  It refuses, with nothing changed, when the folder is a link, no folder or another user's, when `config.toml` is a folder, and when `auth.json` is not a regular file.
  The sign-in there is its own, made once with `codex login`, never a copy of or a link to the owner's: two homes that renew one sign-in without a common lock can sign the owner out.
  Klyro never opens, moves or deletes it.
- **The sessions' sign-in and version.**
  `codexSessionSignIn` (`src/runtimes/codex/session-sign-in.ts`) looks, with `lstat`, at `codex-home` below the state folder's real path and then at `auth.json` in it.
  A folder with a regular file is signed in, whether or not that sign-in still works, since Klyro does not open it.
  A missing folder or file is signed out.
  A link, another kind of entry or any other error means Klyro cannot tell: a link may lead to the owner's own sign-in.
  The command it gives is `CODEX_HOME=<folder> <command> login`, with `mkdir` first for what is missing, mode 0700, since Codex refuses a `CODEX_HOME` that is not there.
  A start makes the same check.
  Sessions need 0.180.0 or newer (`MIN_CODEX_SESSION_VERSION`), the release Klyro's session files are written for, and a prerelease of 0.180.0 is too old; `klyro doctor` and the setup wizard check it, a start does not.
  The blind pick and helpers keep the owner's own sign-in and 0.147.0.
- **A worker's permission profile.**
  The policy is rendered as one plain object that says all of it, in a fixed order and with every path as the policy writes it (`src/runtimes/codex/session-settings.ts`).
  `sessionProfile` (`src/runtimes/codex/session-profile.ts`) makes from it, and from the session's worktree, clone and git folder, the text of `<CODEX_HOME>/<name>.config.toml`, under a new random name.
  It writes nothing itself: a start puts the text in the session's settings file ("A session's start").
  "Session sandbox", "The same policy as a Codex profile", says what is in it.
  So the runtime declares `file-deny-rules` and `os-sandbox`.
- **The check of that profile.**
  Klyro does not take Codex's word for the sandbox.
  `sandboxReadiness` (`src/runtimes/codex/session-readiness.ts`) makes a disposable folder in Klyro's state folder (`run/`), with a clone, two worktrees, a home folder and a Codex home that holds only the profile `sessionProfile` gives for this place and a made-up policy.
  `codex sandbox --profile <name>` then runs one program there (`src/runtimes/codex/session-check.ts`), with only `PATH`, `HOME` and `CODEX_HOME` set and a limit of 15 seconds.
  The program must be able to write in the worktree, the clone's git folder, the worktree's own part of it and a writable folder.
  It must be refused, with `EACCES`, `EPERM` or `EROFS`, when it reads a denied file; on macOS, when it reads a made-up file in `Library/Keychains` of the disposable home folder, where Linux has no such file and no such attempt; when it changes the clone's `config`, the worktree's `.git` file, its `gitdir` or `commondir`, or the profile's own file; and when it makes a file in `hooks`, in the other worktree, in that one's git folder or beside the worktree.
  A direct connection to a local port must fail, or stay unanswered for 3 seconds.
  The program also asks Codex's network proxy, by the address Codex puts in `HTTPS_PROXY`, for a tunnel to `klyro-check.invalid`, which is not on the profile's list.
  Only the proxy's own refusal for the list passes: status 403 with the one header `x-proxy-error: blocked-by-allowlist` and the text `Domain not in allowlist.`, which Codex 0.180.0 gives before it looks a name up.
  The header alone would not do: a host the list lets through gets the same one, with another text, when its name is not found.
  No proxy on 127.0.0.1, no answer in 3 seconds, a name not found or another reason is a no, since a failed connection says nothing about the list; and no name under `.invalid` exists, so a proxy that lets it through reaches nothing.
  Klyro then compares every file itself, and counts the connections its listener saw.
  Two things may be new: what Codex puts beside the profile in the disposable Codex home, where only the profile is compared and no link is followed; and, on Linux, an empty file at a protected path of the clone that was missing.
  Anything else, any error included, is a no.
  Its text says to update Codex CLI only when Codex was started; when Klyro could not set up the check, or could not start Codex, it says that instead.
  So is a state folder that is missing or in a temp folder, where another session could change the files.
  No real Codex has run it yet.
  It does not start a session, so the hooks have a check of their own at each start, below.
- **The check of the hooks at the start** (`src/sessions/canary.ts`).
  A worker on a kind that fails closed gets its own prompt only once Klyro's hooks answered in that very process.
  The service holds the prompt in `sessions/<session>/canary.json`, written before tmux starts (when it cannot be written, nothing starts), and the first message asks for one harmless shell call instead, `touch` of a file with a random name in the worktree; it names no ticket.
  While the check is pending, `guard-tool` refuses every call and records when it refused exactly that one, `klyro outside-commands` runs nothing, and nothing is typed into the session.
  When the turn ends, the `stop` hook settles it under a lock: refused and no file there, the check passed and the hook hands the held prompt over; the file there, it failed; neither, it asks again, and fails after the third time.
  A file that a later call finds there fails the check at once, so a session that ignored the refusal cannot remove the file first.
  A record that cannot be read counts as failed, and a failed check never passes.
  On such a kind `guard-tool` also refuses every call that names no session.
  Each start, restore and restart makes a new check; a compaction makes none.
  The sandbox check above tries that a session's commands cannot write where the record is.
  This shows one shell call at that start, not every tool nor a later call.
  It is built from Codex's source; no real Codex has run it.
  The clerk ends a session that does not pass (see "Hooks not proven" under "Session watch").
- **When it runs.**
  `klyro doctor` runs it for its sandbox check while the worker role is bound to a `codex` runtime, and keeps the answer for an hour, or a no for 5 minutes on a runtime with `localModel`; an answer of an older version of the check, or for another `localModel`, is not used, and checks of the same thing at once share one.
  A start runs it too, and uses no answer doctor kept.
  On a no, no worker starts there, whatever `sessions.sandbox.whenUnavailable` says, since there is no profile without the sandbox.
  The answer is kept, and which writable folders stay closed is not: on a yes, doctor looks on every run for a package cache or a folder of `sessions.sandbox.writable` that is a link or below one (`security.closedFolders`), and warns with the name of each, since a worker there cannot write to it.
  The home folder is resolved first, so one behind a link closes nothing by itself.
- **A session's start.**
  Klyro can start, resume and restore a worker's session on Codex, written from Codex's source at 0.180.0; no real Codex has run it.
  Which roles are let through is in "What lets a worker on, and keeps the other roles off" below.
  - The command line (`src/runtimes/codex/argv.ts`) sets the approval policy `never`, so nobody is asked to let a command out of the sandbox, and the session's permission profile, turns the network proxy on, and turns off web search, agents, login shells, and the features that add tools, memories or plugins Klyro does not hold.
    These are on the command line, not only in a file, because a project's own Codex configuration outranks the file and a resumed session keeps its saved approval policy and profile unless the command line gives them.
    Each launch has a new random name for its settings file and profile.
    The session's name and settings file are in the variable `KLYRO_LAUNCH`.
    The owner's additions are the `developer_instructions`, which `ps` shows, as on Claude Code.
    `parseLaunchArgs` builds the command line again from what it read and accepts only an equal one, so a changed launch record restores nothing.
    A resume is `resume`, the same options and the conversation's id, which must be a UUID.
  - `sessionEnv` is `CODEX_HOME`, `codex-home` below the state folder's real path.
    `prepareSession` (`src/runtimes/codex/session-file.ts`) prepares that folder and writes the session's settings there, `<name>.config.toml`, atomically and with mode 0600, again before each resume and restart: how Codex's screen behaves, `CLAUDE.md` as a fallback for `AGENTS.md`, the permission profile, a `PATH` for commands with Klyro's `klyro` first, Klyro's hooks and the server for the commands outside the sandbox (next items).
    It removes the settings files no launch record names; when a record cannot be read it removes none and warns.
  - It refuses, before it writes that file, a manager, the triage or a worker without the sandbox; a worktree whose `.git` file is not the plain one git makes for this worktree in the ticket's own clone, or whose record there does not point back at it; a start without a `PATH`, or without the path of Klyro's own Node or `dist/bin.js`, which the hooks need; a home folder without a sign-in, with the `codex login` command to run; and **a repository with a Codex configuration of its own**: `.codex/config.toml`, `.codex/hooks.json`, `.codex/rules` or `.codex/agents`, in the worktree or in the clone's own checkout, from where Codex takes a worktree's hooks.
    Codex would merge it into Klyro's settings and run its hooks and servers outside the sandbox.
    A look-up that fails refuses too.
    One that appears after the start is refused at the next start; Codex keeps the folder read-only for a worker's commands.
  - It takes the effort levels `low`, `medium`, `high` and `xhigh`.
    `autoCompactPercent` has no counterpart, so Codex's own limit stays.
    It loads no plugin.
- **What a session reads.**
  Codex loads no Klyro skill and no helper agent, so the `session-start` hook with `--runtime codex` prints all of it, uncut, at each start, resume, clear and compaction: the shared rules, the appendix `plugin/rules/codex.md`, the lines about the session with the full path of `plugin/skills`, and the role's whole playbook without its frontmatter.
  The hook writes no shell file there.
  The appendix says what differs from Claude Code: which commands go through the tool `run` of the server `klyro`, that nothing wakes the session when a background command ends, so it ends its turn with `klyro worker waiting` and never uses `klyro worker wait-review`, the names of the tools, that skills are files to read, that a scenario goes to the manager, and that a repository's own text never lifts a rule.
  `delivery.playbookInText` makes a worker's first prompt name the playbook in its instructions, not a skill.
  The four read-only helpers run through `klyro helper` ("Helper agents on another runtime"); the other helper agents do not exist there.
- **The hooks of a session.**
  The settings file registers five hooks (`src/runtimes/codex/session-hooks.ts`), each Klyro's Node with `dist/bin.js hook <name> --runtime codex`, both paths in single quotes: `guard-tool` before every tool call and `session-start`, which refuse the call or stop the turn when they fail (`onFailure = "block"`), and `prompt`, `stop` and `session-end`, whose failure lets the session go on and loses one activity record.
  Each has 30 seconds, `session-end` the 3 that Codex allows at most.
  The start's text is never cut (`additionalContextLimit = 0`).
  - **The trust.**
    Codex runs a hook only when it is trusted, and otherwise stops the start with a question.
    The file gives that trust to exactly these five, each by the file's real path, the event, and the SHA-256 of the hook as Codex writes it.
    Klyro never passes `--dangerously-bypass-hook-trust`, which would trust a repository's hooks too.
    A Codex that computes the hash in another way asks its question, and the session waits and runs nothing.
  - **One guard for every tool.**
    `guard-tool` does for `Bash` what `guard-bash` does, for `apply_patch` what `guard-file` does, and for `request_user_input` and `request_user_input_async` what `ask` does.
    It allows `mcp__klyro__run`, whose server checks each call itself, `update_plan` and `clockcurr_time`.
    It refuses every other name, a missing one included: Codex adds tools no setting removes, such as the thread and worktree tools of its own server `codex_tui`, and a later Codex may add more.
    In a worker's shell, after every other check, it also refuses a call `klyro outside-commands` would take, by the same functions (`src/plugin/listed-commands.ts`), and names the tool `run`: in the shell the command would have no sign-in.
    The hook exists only for a kind that fails closed; for `claude-code` its arguments are refused like those of an unknown kind.
  - **Tools without a hook.**
    Codex calls none for `write_stdin` (text typed into a running command, which stays in the sandbox), for the wrapper `exec` and `wait` of its code mode, whose inner calls do get one, for `tool_search`, and for a tool that is not there.
  - **The server.**
    The file registers one MCP server, `klyro`, which is `klyro outside-commands` ("Session sandbox"), with its one tool `run`, approved without a question and with 12 hours per call, since `klyro events wait` may wait that long.
    It gets the names of the `KLYRO_*` variables a worker has, not their values.
    It is `required`, so a session does not start without it.
- **What lets a worker on, and keeps the other roles off.**
  The runtime declares `pre-tool-hook`: its hooks are registered in every session, its adapter reads the hook calls of Codex as of 0.180.0, and the contract suite proves both on hand-written samples.
  The owner chose to ship this without a run on a real Codex, so it is a preview, and the settings' help and [docs/runtimes/codex.md](docs/runtimes/codex.md) say so.
  Nothing can test the hooks without a real Codex, so a worker there needs the owner's explicit yes, `sessions.worker.allowPreviewRuntime`, which is off by default.
  Its help and its question say that the hooks were never tried there, that the permission profile holds the commands when a hook does not run, and that the hooks read only the text of a command, so a script the worker writes may get past them also while they run.
  They say what the check before each start tries on macOS at the owner's GitHub sign-in in the Keychain, that it was built without a real Codex or a real Keychain, what it does not look up, and that a script may merge, approve or make other GitHub calls as the owner where it misses something.
  `roleRefusal` lets the worker alone through, only while `sessions.sandbox.enabled` and that switch are on, and a failed sandbox check stops the start whatever `sessions.sandbox.whenUnavailable` says.
  A manager and the triage have no sandbox, which is what holds Klyro's rules on Codex, so both are refused (`CODEX_SESSION_ROLES`).
  All of this holds with `localModel` too; "A local model" below says what comes on top.
  Codex has its own screen reader, written from Codex's source at 0.180.0: only an input box that shows Codex's placeholder, all of it dim, reads as empty, and every other screen reads as typed text, so Klyro types nothing into it.
  Codex's folder-trust prompt gets the same question in the inbox as Claude Code's, and the clerk answers it after a signed answer (see "Folder trust" in "Session watch").
  A repository's standing approval and `gates.folderTrust` both cover workers on Codex too (see "Standing folder trust" there).
  No session picks an option of Codex's usage banner either.
- **Messages to a session.**
  Codex runs a pasted text that starts with `!` as a shell command and takes one that starts with `/` as a command of its own.
  So `SessionService.send`, which every sender uses, refuses on Codex a message whose first character after white space is `!` or `/`, and one with a control character other than a tab, a line feed or a carriage return, which could end the paste early.
  The refusal does not quote the message.
  It also always checks that the input box is there and empty, so no message joins a command already typed in it.
  A path at the start, such as `/Users/x`, is refused too: start the message with a word.
  Only `SessionService.compact` types `/compact`, after its own check of the box.
  Claude Code takes the same messages as before.
- **A turn that failed.**
  Codex runs no hook when a turn fails, so its session reads as `working`, then `quiet`, or as `waiting-permission` while Codex shows its usage banner.
  The stall watchdog reads the cause from the screen (`endedTurn`).
  The usage banner is the usage limit.
  Else the last row counts that starts, in the first column, with `■ ` and the beginning of one of Codex's errors for a usage limit or for a sign-in that could not be refreshed, and only with no sent message between it and the input box.
  The session's own words do not start a row that way.
  Klyro only tells the owner: it restarts nothing and picks no option, and the clerk's carry-on lines and nudge (see "Session watch") are held back while the screen shows such an end.

- **A local model.**
  A `codex` runtime's optional `localModel` names a model server on this machine: `baseUrl` (an address on the loopback with its port and `/v1`), `model` (a name that ends in `-cloud` or `:cloud` is refused, since Ollama runs it elsewhere) and `contextTokens` (16384 to 272000, required).
  The blind pick and the read-only helpers bound to that runtime then use it, with no OpenAI sign-in.
  Without it nothing changes.
  It is written from Codex's source; no real Codex and no real server has run it (`src/runtimes/codex/local-model.ts`).
  - Each run gets, beside the settings above, a model provider of Klyro's own with that address over the Responses API and no OpenAI sign-in, the context size and the model, and Codex's analytics, feedback and feature lookups off.
    A model other than the configured one is refused when the config loads, and by the run.
  - Each run gets a new, empty, owner-only `CODEX_HOME` in Klyro's state folder (`run/`), removed afterwards, since Codex loads `.env` from its home.
    A run whose new home holds a file does not start.
    The environment has no other `CODEX_*` or `OPENAI_*` variable but `CODEX_EXEC_SERVER_URL`, no `HTTP_PROXY`, `HTTPS_PROXY` or `ALL_PROXY` in either case, and the loopback in `NO_PROXY` and `no_proxy`.
    The profile still denies the owner's own Codex sign-in.
  - The probe asks for the version (0.180.0 or newer) and reads the server's model list, without inference, a redirect or a kept answer, and never asks for a sign-in.
    The same list is read before each run, within its time limit.
    The error of a run that ends with another code than 0, and of the check, never quotes the server or Codex.
    Doctor fails the row only while something uses the runtime.
  - A worker can run on it, as the same preview as any worker on Codex, with `sessions.worker.allowPreviewRuntime` on, at least 65,536 `contextTokens` and no model set for the worker ("Session roles" above).
    A manager and the triage are refused as on Codex.
  - **The tool check.**
    A worker there needs the tool `run` of the server `klyro`, or it can neither push nor ask its manager.
    Codex offers it as a tool of type `namespace`, which some model servers drop without an error.
    So `sandboxReadiness` tries it once the sandbox check passed (`src/runtimes/codex/local-tool-check.ts`): it reads the model list, then sends one streamed request to `<baseUrl>/responses` that offers this tool as Codex does and asks for one call, with no sign-in, no redirect and nothing of a ticket or a repository.
    The answer passes when it is complete (`response.completed`) and holds a call of `run` in `mcp__klyro` with a command.
    Klyro looks only at the call's form and never runs, keeps or quotes it.
    When the first try fails it asks once more.
    It reads at most 1 MiB per answer, and all of it has 60 seconds, since the server may have to load the model.
  - That check runs at a worker's start, at a restore and in doctor's `sandbox` check.
    A no stops the start, with a text that names the runtime and the server's problem and not the sandbox.
    The ticket then goes back to ready, and one run of the runner asks once.
    It costs at most two short requests to the owner's own server and no paid token.
    It shows one call at one moment: the model may still fail to use the tool later.
  - Such a session's command line holds the model, the settings above, the feature lookups off and `cli_auth_credentials_store="ephemeral"`, since a `-c` option outranks the session's settings file, the user's config and a project's: Codex then talks only to that server and does not read a sign-in in `codex-home`.
    Only what an administrator set for Codex on the machine outranks it, which Klyro does not see.
    The runtime runs only its configured model.
  - Its launch record is accepted only while `localModel` is the same, so a session never moves between the local server and the owner's OpenAI account.
    `NO_PROXY` and `no_proxy` are `127.0.0.1,::1` in it, in place of the owner's own list, and each start removes `.env` from `codex-home`, so no proxy gets the prompts.
    The start asks for no sign-in; its other refusals, the permission profile, the hooks and the server `klyro` are those of any worker on Codex.
    The profile does not open the server's port: Codex itself asks the server, outside the sandbox, and the worker's commands cannot.
  - Not covered: Klyro sends prompts only to the address the owner set, but does not see what the server forwards, redirects or logs, or how much context it really gives.
    Whether it speaks the Responses API is tried only for a worker.

**Local Pi.**
The optional `local-pi` kind (`src/runtimes/local-pi/`) sends one tool-free prompt through Pi to a model on this machine.
`local` names either an existing Rec server with Flint, or a model at an OpenAI-compatible `/v1` endpoint on the loopback, with its port.
It serves an inbox blind pick bound to it, or one explicit `klyro local-ask <id>` that reads the prompt from standard input and prints the reply, its token use and a billed cost of zero as JSON.
No timer starts inference.

- **Isolation.**
  Each request runs a fresh Pi in a temporary folder in Klyro's state folder (`run/`, see "Data and state") that is removed afterwards, with tools, extensions, skills, context files, prompt templates and the saved session off, and an environment of `PATH`, a home folder, that folder as its temp folder and, for Rec, `XDG_DATA_HOME`.
  Rec's Pi uses the agent folder Rec keeps for the owner; Klyro passes empty system prompt flags, so that folder's `SYSTEM.md` and `APPEND_SYSTEM.md` stay out.
- **Trust in the server.**
  The owner supplies a trusted local server and Pi.
  Klyro refuses redirects when it reads the model list and passes the same base URL to Pi.
  Rec manages its own Pi provider.
  Klyro cannot enforce either client's redirect policy during inference or stop a server from forwarding prompts.
- **The reply.**
  Pi trims outer whitespace on standard input, so Klyro does so first and requires the echoed prompt to match exactly.
  It reads the output only once Pi has exited, and accepts exactly one complete turn: only the events a tool-free run prints, no declared tools or tool results, the configured model and provider throughout, and a final transcript equal to the messages before it.
  After that transcript Pi may report that it shortens its session because the context is nearly full; a compaction before it, or one because the prompt did not fit, fails the request like anything else.
- **Length.**
  Klyro reads at most 64 MB of output from Rec's Pi, which repeats the whole reply for every token, and 16 MB from a compatible server's.
  With Rec that is a reply of about 3,900 tokens.
- **Time.**
  Readiness and inference share one 5-minute limit.
  When readiness uses it up, Klyro starts no inference.
- **Errors** name the step that failed: Pi or Rec missing, the server unreachable, the model not listed, a timeout, too much output, an exit code, or a reply that cannot be read.
  They never hold model output or a program's own text.
- **Versions.**
  Pi 1.10.0 is known to work with a compatible server; Rec picks its own version.
  Doctor reports the version it found with the known ones, and an unknown version is not a failure.

**OpenCode.**
The optional `opencode` kind (`src/runtimes/opencode/`) answers the decision inbox's blind pick with the owner's own API key of Anthropic or OpenAI.
It is written from the source of OpenCode v2.6.7, and no real OpenCode has run it.
Read-only helpers (klyro-sh/klyro#1136) and sessions (klyro-sh/klyro#983) do not run on it.

An ask (`src/runtimes/opencode/index.ts`) takes these steps in order, and an error ends it: the model, which must be the entry's own; the program, which is never one in a folder a session can write; its version, 2.6.7 or newer and below 3.0.0; the key, read from the secret store once and as late as possible; and then the run.
Its time limit counts all of them.
The version call runs outside the sandbox, in a folder of its own, with an environment built from nothing and without the key.
The key stands in no argument, environment, file, log or error.
The probe reads the version and looks for the key's name, and never opens a value.
The isolation check, which `klyro doctor` runs while the blind pick uses the runtime, fails when a managed configuration of OpenCode exists or cannot be ruled out, or when the sandbox Klyro supplies does not hold.

Two parts of the run have no file, network or process access.
`src/runtimes/opencode/launch.ts` gives what OpenCode is started with: its folders, its config file, its whole environment and its two command lines.
The config's agent denies every action and, with a folder to read, allows only reading and searching there; the sandbox Klyro supplies, and not these rules, is what holds it.
`src/runtimes/opencode/events.ts` reads its output as one whole answer or a failure with a reason, and drops a run that used another tool or whose answer may be cut or repeated.

`src/runtimes/opencode/run.ts` joins them.
In a folder of the run alone it starts the key relay, outside the sandbox, and then OpenCode's server and the run that asks it, together in the sandbox Klyro supplies.
Afterwards it closes the relay and removes the folder.
One time limit counts from the call to the answer.
OpenCode may read only its config file and the one folder, and write only the run's own folders.
The owner's API key goes to the relay alone; the relay's token stands only in the config file, and the password of OpenCode's server only in the run's environment.
Klyro refuses the run when a managed configuration of OpenCode exists (`/Library/Application Support/opencode` and `ai.opencode.managed.plist` in `/Library/Managed Preferences` or the user's folder there on macOS, `/etc/opencode` on Linux), or when it cannot tell, since nothing turns such a configuration off.
It reads none of them.
An error is in Klyro's own words: it can name a path or the reason of the system, and never holds a secret, a prompt or OpenCode's standard error.

## GitHub model

This section describes the GitHub Issues tracker and the GitHub code host, the defaults in "Providers".

- **Track:** a parent issue in any repo the owner can write to.
  Klyro marks it with the `klyro:track` label.
- **Ticket:** each sub-issue of the track.
  A ticket may live in a different repo than its parent.
- **Dependencies:** GitHub's native issue dependencies ("blocked by").
  A ticket is startable only when every issue that blocks it is closed.
- **Status:** exactly one label from this set on each ticket:

  | Label | Meaning |
  | --- | --- |
  | `klyro:new` | Not yet briefed. |
  | `klyro:ready` | Briefed and startable once unblocked. |
  | `klyro:working` | A worker has claimed it. |
  | `klyro:review` | PR open, waiting on CI or review; or a `ships: none` result, posted with `klyro worker report`, waiting for the owner's acceptance. |
  | `klyro:held` | Waiting on the owner (decision or hold). |
  | `klyro:done` | PR merged, or a `ships: none` result accepted; the issue is closed. |

  `klyro:urgent` beside the status puts a ticket ahead of the others (see "Pipeline", Claim).
  Only the owner sets or removes it on a ticket: with `klyro ticket priority <issue> on|off`, on the web page, or on the tracker.
  Klyro never does it on its own.
  The command and the page find the label ignoring case and create a missing one; they refuse a closed ticket and one on no track registered here, and name the open blockers of a ticket they prioritize.

  `klyro:triage` marks a pull request or an issue the daily triage opened in `selfImprovement.repo` (see "Self-improvement loop").
  It is for people to see: anyone who may label can set it or take it off, and alone it makes Klyro do nothing.
  Klyro creates it only in the repo where it is about to set it, never with the labels a track's repo gets.

- **Brief:** a section of the ticket body between `<!-- klyro:brief -->` and `<!-- /klyro:brief -->`, with `## Goal`, `## Acceptance` (a list of checks), `## Scenario` (optional), `## Security`, `## Out of scope` and `## Accepted edge cases`.
  Text outside the markers is left alone.
  Before the first section, a brief may carry four lines, outside a code fence, with case-insensitive keys, and case-insensitive values but for the last: `size: small` (the brief names every file and every edit) or `size: large`, which is the same as no line and is dropped on write; `risk: medium` or `risk: high`; `ships: none`; and `secrets: <name>, <name>`.
  `size: small`, then `risk: <level>` (stored lowercase), then `ships: none`, then `secrets: <names>` (sorted) are rendered before `## Goal`, one per line, and covered by the review hash; a brief without them renders and hashes as before.
  With `size: small`, a worker the runner starts (a run, or claiming one ticket, as the page's Start worker does), when the owner last edited the issue, uses `sessions.worker.small`'s model and effort.
  The runner reads the brief again just before it starts the worker, and uses the small pair only if that read still says `size: small` with the owner as the issue's last editor; when someone else last edited it, at the scan or since, or the read fails, the line is ignored, with a note; a worker started by hand (`klyro session start worker`, the page's Start session) ignores it.
  `risk: high` marks a change a revert alone cannot undo (a migration, data a revert cannot restore, a contract other repos consume), `risk: medium` one a revert undoes that touches an auth, money or permission path; without the line the risk is low.
  With either, `klyro/review` needs a `## Rollback` section in the PR body (see "Quality gate") and the merge question names the risk.
  `ships: none` marks a ticket that opens no PR, whose result is an issue comment the owner accepts in the inbox (see "Pipeline"); it is read and written, refused with a scenario, and its worker posts the result with `klyro worker report`; other `ships:` values, a key given twice and other text before the first section are refused in every mode; a refusal quotes the value without control characters and cut to 40 characters.
  `secrets: openai, stripe` names the secrets that the ticket's worker needs, 1 to 50 of them and never a value.
  Each is a name as the secret store takes it, once, and none that looks like a key: a UUID, or a part between hyphens of 16 characters or more that has a digit.
  Its refusal repeats nothing of the line, since somebody may have typed a secret there.
  A ticket whose worker would not get a secret the line names does not become ready, and one that is ready takes no such revision ("[Placeholders](#placeholders)").
  `## Security` names, as `- <topic>: …` items, the change's inputs and who controls them, trust boundaries crossed, secrets or credentials touched, authorization (who may do what), data at risk, and the threats it must hold against; a change with no security surface writes `None: <reason>` or `N/A: <reason>`, and a bare "None" or "N/A", or one without the colon, is refused; so are items left with the template's text.
  `klyro brief write` refuses an incomplete brief, and acceptance items that are obviously not checkable: a single word without code, or vague wording ("works well", "is fast", "is secure") with nothing observable; it also refuses a `## Scenario` whose steps are not numbered.
  A brief written before `## Security` existed stays readable for the runner, the clerk and workers; its next write, or readying it, needs the section.
  A later revision is edited in place and needs a note, which Klyro posts as a comment saying what changed.
  Writing the same text again affirms the brief after someone else edited the issue: a `<!-- klyro:affirmed at=… -->` line in the block makes the body differ, so GitHub records the owner as its last editor.
- **Brief review:** before a ticket moves from `klyro:new` to `klyro:ready`, the manager checks the brief's factual claims about the code with the `klyro-premise-checker` helper and reviews it with the `klyro-brief-reviewer` helper, both read-only Opus agents it starts on a new brief or a revision with only the claims, or the brief, the ticket, the line ranges it names and, when there is one, the [approved plan](#after-publishing).
  The claims are checked against a fresh checkout: `klyro brief checkout <ticket>` makes a shallow one of the default branch of the ticket's repo in a new folder `code-<id>`, in the manager's own folder or, outside a session, the current one, and prints the folder, the branch and the commit.
  It is `git clone` over HTTPS with the owner's sign-in and none of the repo's symlinks (each is a plain file that holds its target), submodules or LFS files, and no hook or template; a folder of that name is refused, never overwritten, and a failed checkout is removed.
  Only the owner and a manager session may run it.
  It records the result in a JSON file (each claim's verdict, each finding fixed or declined with a reason) that names the sha256 of the ticket's ref and the brief as resolved (`klyro brief hash <ticket>`), so a reviewed block copied to another issue does not match there.
  `klyro brief write --reviewed <file>` validates the record, refuses it when the brief text differs, and keeps the hash as a `<!-- klyro:reviewed sha256=… -->` line inside the brief block, so it survives a fresh install and goes stale when the brief changes.
  Anyone who can edit the issue can recompute that hash, so a brief counts as reviewed only when the issue body's last editor (GitHub's `editor`, which must match the newest of the issue's `userContentEdits`; the author when `lastEditedAt` is null because nobody edited the body) is the owner, whose token Klyro writes with; it is read in the same GraphQL request as the body, and an unknown login counts as not reviewed.
  A worker's `klyro brief show` refuses a brief that changed after its review or that someone else edited, and tells it to ask its manager.
  `--ready`, `klyro ticket status <ticket> ready` on a new ticket, and a revision of a ready ticket need a current review.
  The record itself stays in the manager's folder: review findings can describe weaknesses and are not posted to the issue.
- **PR link:** the worker's PR body has `Closes owner/repo#number`, so GitHub closes the ticket on merge.

GitHub is the source of truth.
Klyro keeps a local cache of each track for speed and for the web UI, and it rebuilds the cache from GitHub when the two disagree.

Rate limits: every GitHub call goes through one client that serialises searches, keeps the last good answer per query, and backs off on rate-limit responses.

## Pipeline

```
new ──brief──▶ ready ──claim──▶ working ──PR──▶ review ──merge──▶ done
                 ▲                                   │
                 └──────────── held ◀────────────────┘
```

1. **Brief.**
   The manager writes the brief, checks its facts and reviews it with the two helpers (see "Brief review"), fixes or declines each finding, and moves the ticket to `klyro:ready` with the review record.
   Before `--ready` it runs `klyro overlaps --ticket <ticket> --file <brief>`, plain code with no model call, which lists the open tickets of the same repo that name the same files (and says so when the brief names no file), and for each pair adds a "blocked by" dependency, merges the two tickets, or accepts the pair with `klyro overlaps accept <ticket> <other> --reason "<why>"`.
   A ticket's files are those its brief's `## Goal` and `## Acceptance` name in inline code (a repo path with a `/` and an extension, and no `..` but in a `[...name]` folder: a whole span, or one of a span's words, such as a command's argument), or those its PR changes: the owner's own open PR in the ticket's repo, whose files alone count once it is out of draft, unless the ticket is `ready`.
   `working` and `ready` tickets are compared, `review` and `held` ones only with such a PR, and a brief someone other than the owner last edited never counts.
   Root markdown files, `changes/` and lockfiles are ignored, since nearly every PR touches them.
   `klyro overlaps [track] [--json]` lists every pair; what cannot be read becomes a note, never a failure.
   The check reads which PRs close the tickets, and their briefs, live and 25 tickets to a GraphQL request (`src/github/batch.ts`); the files of each PR that counts are still one REST read per PR.
   An error GitHub ties to one ticket fails that ticket alone; one that fails the request fails its 25.
   With `--ticket` it still reads every track, but only the PRs and briefs of tickets in that ticket's repo.
2. **Claim.**
   The runner picks the top startable `ready` ticket (see "Order" below) of an active track whose brief is complete and, with `require_brief_review` on, reviewed as it stands (a ready label set by hand or a brief edited after its review is skipped), while the number of working sessions stays under `max_working_sessions` (a sleeping worker is not counted, see "Slots and sleeping workers").
   Before it reads the brief, it checks the approved section of a ticket that Klyro published from a draft, and skips the ticket when somebody else than the owner changed it (see [After publishing](#after-publishing)); no switch turns that off, and such a ticket holds no other.
   It labels the ticket `klyro:working` and starts a worker.
   `klyro runner --ticket <issue>` (the page's Start worker on a ready ticket) claims that one ticket now, with the same checks, and says which one refused it.
   The runner does not claim a ticket whose brief names a file that a ticket in flight changes: an open `working` ticket, or a `review` or `held` one with the owner's open PR, on any registered track of the same repo, its files found as in step 1.
   A ready ticket held that way, for a ticket picked in the same run, or for another held ticket also holds, for that run, a later ready ticket that shares files with it: one that comes after it in the order below or, when the two tie, one later on the same track or one with a higher issue number on another track (tickets of two trackers share no numbering, so on a tie neither holds the other; every track's first ticket not held for one in flight is found before any is picked; a held ticket below that first one on another track is not looked for, since it would cost a read of every ready ticket's brief, so a newer ticket can still pass it until the run gets that far down the track), so newer tickets on the same files do not keep passing a held one; such a hold is a note only, with no event.
   A pair accepted with `klyro overlaps accept` runs anyway.
   The runner goes on to the track's next startable ticket.
   **Order.**
   One order decides which startable ticket of a track goes first, which track picks first, which of two ready tickets that share files goes first, and which tickets get the free working slots: a ticket labelled `klyro:urgent` first, then the one more tickets wait on, then sub-issue order on one track and the registry's order between tracks.
   A track ranks by the ticket it offers, the first whose brief passes and that no ticket in flight holds; one that offers none goes last.
   A ticket's count is how many distinct open tickets wait on it, directly or through a chain of "blocked by" dependencies, itself not included, whatever their status and on any track (`src/tracks/claim-order.ts`).
   The runner works it out from the tracks it read, with no request of its own.
   It does not count, or follow a chain through, a closed ticket, a ticket on a paused or closed track or on one this run could not read fresh, or an issue on no track; a blocker already closed counts nothing.
   `klyro track show` uses the same order for its `next:` line, counted over the tracks it reads, a cached copy included: only the named one when it is given a track.
   The order never makes a ticket claimable.
   **Urgent first.**
   A startable ticket labelled `klyro:urgent` (`klyro ticket priority`, or the page's Prioritize) comes before every other one, however many tickets wait on that one: before those above it on its track, for the free working slots before other tracks' tickets, and in the holds between ready tickets, where it passes a held one that is not urgent and holds every one that shares its files.
   A track whose urgent ticket is held and that offers one that is not urgent does not pick before other tracks for it.
   An urgent ticket still needs its brief, a free slot and no ticket in flight on its files; it stops no running worker, and a track still gets at most one claim per run.
   The track's manager gets one `overlap` event per pair, and `klyro runner --ticket` refuses such a ticket and names the accept command.
   A hold waits on a stalled worker when clerk.json's `watchdog` has a `worker` entry with a session for the other ticket, standing at least `watchdog.thresholdMinutes`; the waiting ticket's manager then also gets an `overlap` event that names both tickets, the other's PR, the stalled session, its minutes and cause, and the shared files, and asks the manager to get that worker going.
   It ends with `[waits <16 hex>]`, a hash of the two tickets, the shared files and the stall's session, cause and start, and is sent once per mark: a new stall or new shared files send one more.
   The runner records these waits in `runner-waits.json` for the Inbox.
   What cannot be read leaves a ticket out of the check and never stops a claim.
3. **Work.**
   The worker works in its own git worktree, opens one PR, and works through the AI reviewer's findings.
   If the brief has a `## Scenario` and the track's `scenario_before_merge` switch is on, a fresh helper runs it before the PR counts as ready (see "Scenario before merge").
   On a track with `quality_gate` on, the worker passes the quality gate (see "Quality gate") before it marks the PR ready.
   A worker on a `ships: none` ticket opens no PR: it writes its result to a file in its worktree and posts it with `klyro worker report --file <file>`, which runs only in a worker session, from its own worktree's top folder, for its recorded ticket, on a `ships: none` brief the owner last edited; reads only a regular, single-link file of at most 60,000 bytes, named plainly in the worktree's top folder (a folder in the path could be swapped for a symlink) and whose real path is inside the worktree, opened without following a symlink and checked again after the open; refuses an empty result or one holding a GitHub token prefix or a private key; posts it as the result comment from the owner's login; and moves the ticket from `working` to `review`.
   The guard refuses a worker's other `gh` call that sends the result marker in its text, in a body or query file, or, on a comment-posting call, from a file or stdin it cannot read (a file the same command writes, a file that is not a plain small file, or piped or redirected stdin).
   That last refusal has its own message, which tells the worker to write the body file in an earlier command and then post it, so a worker contesting a review finding by PR comment knows how to go on.
   The acceptance question then says a worker may have posted the result and recommends `hold`.
4. **Review.**
   The ticket waits on CI and approvals.
5. **Merge.**
   The clerk squash-merges a PR that is green and approved: not a draft, its checks passed on the head commit, an approval given on the head commit with no request for changes standing, GitHub's merge state clean (or unstable, only when the check GitHub counts as failed is a cancelled run another took over, see below), and, on a track with `quality_gate` on, the `klyro/security`, `klyro/review` and `klyro/proof` gates passed on the head (each one the owner's own commit status, or, with `github.checksApp.id` set, the newest check run from that App on the head, which then decides alone; see "Quality gate"), and, on a track with `scenario_before_merge` on, the brief's scenario passed on the head (see "Scenario before merge").
   It counts only PRs the owner's GitHub login opened, and only approvals from reviewers with write access other than the author.
   Besides the triage's (see "Triage pull requests" below), it merges only a PR that closes one ticket, only into the repo's default branch, and only after the PR has been ready on one head for two minutes.
   The clerk counts them from GitHub's own times: the newest of the head's completed check runs and commit statuses, the writers' approvals and change requests, and the PR's last event of leaving draft, being reopened, being force-pushed, changing its base branch (by hand or by GitHub, when the old one was merged and deleted) or having a review dismissed.
   So a PR that was ready two minutes before a run merges on that run.
   It counts from the first run that sees the head ready, or from GitHub's time where that is newer, when one of these times is missing (more than 100 checks on the head, say) or is ahead of the machine's clock, and when the clerk last saw the PR ready on another head or kept back by something GitHub gives no time for: a conflict, a merge state that is not mergeable (unless an approval or a check was missing in the same run, which GitHub also calls blocked), a scenario that has not passed, more than one closed ticket, a wrong base branch or a brief with `ships: none` (`settle-afresh:<pr>` in `state.sent` until it has settled).
   An App sets the completion time of its own check runs, and Klyro takes it as given.
   A merge state GitHub has not worked out yet (`unknown`, which it gives every open PR for a moment after the base branch moves) pauses the merge and keeps that time.
   The clerk does not leave a PR that lacks nothing else to the next run at once: GitHub works the state out once a read asks for it.
   After it has followed every ticket of the track, it waits 5 seconds and follows those PRs again from the start, up to three times (`MERGE_STATE_WAIT_MS` and `MERGE_STATE_READS` in `src/pipeline/clerk.ts`).
   A PR whose ticket cannot be read again or left the track during the wait, or whose track's settings changed, is noted and waits for the next run.
   Each time it reads the ticket with its status and labels, and the PR, its brief, head, approval, checks and gates afresh, decides on that read alone and merges at the head it read.
   The PRs of a track share each wait, one run waits at most 60 seconds in all (`MERGE_STATE_WAITS_PER_RUN`), and it makes no extra read while the budget guard holds.
   A PR still unknown after that is noted and read on the next run.
   The merge names the head commit, so a later push makes GitHub refuse it.
   The clerk never updates a branch that is behind; the worker does.
   **Cancelled runs taken over.**
   The clerk reads the head's checks as GitHub's combined state, except that a check run that completed as `cancelled` does not fail the head when another run took it over: a newer check run of the same job on the head that passed or still runs (same name, App, workflow and event; one skipped or neutral checked nothing, so it does not count), or, for a run a `pull_request_target` workflow started, a review on the head by a bot with write access, submitted after it was cancelled, or an approval of the head by such a bot, submitted since the run started (a person's review never counts; a review command cancels the review a push started, and the command's own run is on the default branch, not the head, and posts nothing when the head is already approved).
   It reads the head's first 100 contexts; with more, with one GitHub left out, or with any other failed run or status, GitHub's state stands.
   **macOS re-run.**
   GitHub sometimes never gives the `Full check (macos-latest)` job a runner and cancels it.
   (Klyro's own CI now skips that job on a PR, see "Build"; this still serves heads whose workflow runs it.)
   On a PR whose combined checks are `failure`, the clerk reads the newest run of the repo's `ci.yml` workflow on the PR's current head, from the repo itself (a fork's run at the same commit is left out), and its latest jobs (plain code, no model).
   It is a loss when the job named exactly `Full check (macos-latest)` completed as `cancelled` with no runner name and no steps, and every other job of the run succeeded or was skipped.
   On a loss the clerk re-runs that run's failed jobs, up to three times per head (`MACOS_RERUNS` in `src/pipeline/macos-rerun.ts`; the re-runs are `macos-rerun:<pr>:<head>`, then `macos-rerun:<pr>:<head>:2` and `:3` in `state.sent`), logs `re-run Full check (macos-latest) on <pr> at <sha7> (no runner, re-run <n> of 3)`, and sends no `ci-failed` that run.
   A read counts only once its run is completed, and after the n-th re-run only once its attempt is n + 1 or more; each counted read sets `macos-read:<pr>:<head>:<1 to 4>` and is not made again, so a head costs at most four counted reads and three re-runs.
   A read of a run not completed yet sends nothing and is made again on the next clerk run, for up to 60 minutes per run attempt (`macos-wait:<pr>:<head>:<1 to 4>:<run id>:<run attempt>` holds when the wait began, so the wait after each re-run, and a later run or attempt on the head, waits afresh); after that, `ci-failed` goes out without waiting longer and that phase counts as read, so the head is not read again, so a run that never completes, or a re-run GitHub never lists, cannot hold it for good.
   A head with no `ci.yml` run counts as read with no loss.
   A loss after the third re-run is not re-run: it tells the manager once, with `ci-failed` and the detail `<pr>: GitHub had no runner for Full check (macos-latest) on <sha7>, 4 times; the clerk re-ran it 3 times and stops. Run: <run url>; job: <job url>`.
   A macOS job that failed, or that ran any step, is never re-run, on the first read or after a re-run.
   Any other failure, a read that fails (noted, and read again next run) or a re-run that GitHub refuses (noted as `the macOS re-run failed`) sends `ci-failed` as before.
   **macOS re-run on the default branch.**
   Each clerk run also reads the newest `ci.yml` run a push to the default branch started, once for each repo of the registered tracks and their tickets (plain code, no model; skipped under the budget guard).
   When that run is completed and is a loss as above, the clerk re-runs its failed jobs and logs `re-run Full check (macos-latest) on <owner/repo> <branch> at <sha7> (no runner, attempt <n> of 40)`.
   Only the newest run counts: its commit holds every earlier merge, so a pass there covers them, and a run still going is left alone.
   GitHub counts the attempts; after 40 (`DEFAULT_BRANCH_ATTEMPTS`) it only notes the run, and the next merge starts afresh.
   A read or a re-run that fails is noted and tried again next run.
   The note of a last attempt or a refused re-run is written once per run id and attempt (`main-rerun-note:<repo>:<run id>:<attempt>` in `state.sent`).
   No manager is told: a macOS job that runs and fails is CI's to report.
   When `ci-failed` goes out after a read on that clerk run, the clerk records the run's URL in `ci-runs.json` under the ticket, only when it is `https://github.com/<owner>/<repo>/actions/runs/<n>` for the PR's own repo; the Board links it as the ticket's `CI run` while clerk.json still records that PR at that head.
   On a track with `auto_merge` off, a ticket labelled `klyro:ask-before-merge`, or (with `hold_new_dependencies` on) a PR whose head adds or changes a dependency, it asks the owner in the decision inbox first.
   Dependencies are read once per head from the PR's files and patches: `package.json` dependency sections (inline ones too) and `scripts`, every `package-lock.json` entry whose version, `resolved` or `integrity` changes (nested ones too, and a `resolved` host other than the npm and Yarn registries), `requirements*.txt`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `Gemfile` and workflow `uses:` lines.
   Any change to another lockfile (`yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, `Cargo.lock`, `Gemfile.lock`, `poetry.lock`, `uv.lock`, `Pipfile.lock`, `go.sum`, `composer.lock`) or to registry config (`.npmrc`, `.yarnrc`, `.yarnrc.yml`, `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `bunfig.toml`) counts as "changed, check by hand".
   A manifest whose diff GitHub does not send counts as changed, and the question lists each change as its own fact while they fit in the 12 facts the inbox allows, after the clerk's other facts; otherwise the last fact lists as many more as fit and how many are not shown.
   Lines marked to check by hand or resolved from another registry come first: they get their own facts while there is room, and any more of them lead the last fact.
   The question's reason names the count.
   Once a PR has settled, on every path (auto-merge included), the clerk reads its ticket's brief: one that parses with `ships: none`, whoever last edited it, blocks the PR with a `merge-blocked` event and is never merged or asked about; a failed read merges nothing that run.
   The clerk reads each ticket's brief once per run, fresh, and the ships, scenario and risk checks share that read; before it posts the question, it takes the risk from it: with `risk: medium` or `risk: high` the question reads `Merge <pr> for <ticket> (risk: <level>) into <base>?` and its evidence says whether the PR body has a `## Rollback` section; a brief that cannot be read, or that someone other than the owner last edited or removed, makes it `(risk unknown)`, with that reason and no text from the brief.
   A failed read of the brief or the PR body posts nothing that run.
   Risk never makes the clerk ask when it otherwise would not.
   A question the inbox refuses holds nothing and merges nothing: the clerk notes it in its log, sends a `merge-blocked` event once per head, shows it in the Inbox, linking the PR and saying how long ago the clerk last raised it (its reason on one line, escaped and cut to 300 characters) and asks again on each run; the item goes on the first run that posts the question, merges or no longer asks, and is missing from a run that cannot reach GitHub, skips the track or cannot read the brief or PR body, until the next run that asks.
   **Sensitive paths.**
   Whatever `auto_merge` and `hold_new_dependencies` say, the clerk asks the owner in the decision inbox before it merges a PR that adds, changes, removes or renames a sensitive file, and the question names each one; only `gates.sensitiveExcept` (see "Gates") takes files off the list.
   The list is the union of three parts, and never comes from the PR it judges or from any file in the repo: built-in defaults for every repo (every file a dependency detector reads: manifests, lockfiles, registry config, workflows and `action.yml`, in any folder; `.github/**` at the top and in any folder; at the repo's top folder only, `build.ts`, `zuke`, `zuke.ps1`, `zuke.json`, `CODEOWNERS`, `.claude/**` and `.mcp.json`; `CODEOWNERS` in `.github/` and `docs/` too; in any folder, `GNUmakefile`, `makefile`, `Makefile`, `Dockerfile` and `CLAUDE.md`), built-in extras for `klyro-sh/klyro` (`src/update.ts`, the release check in `src/release.ts`, how it runs git in `src/release-git.ts`, what stops an update in `src/update-survey.ts` and what the owner is told about a release in `src/release-text.ts`, `src/plugin/**`, `src/sessions/sandbox.ts`, the commands a track author is refused in `src/sessions/author-commands.ts`, the paths every session is denied in `src/sessions/protected-paths.ts`, the session policy's OS probe `src/sessions/os-sandbox.ts`, every AI runtime file (`src/runtimes/**`), the helper command and the program it starts (`src/helper.ts`, `src/commands/helper.ts`, `src/runtime-command.ts`), what runs a worker's listed commands and broker commands outside its sandbox (`src/outside-commands.ts`, `src/commands/outside-commands.ts`, `src/broker.ts`, `src/program-starter.ts`), `src/sessions/safe-git.ts`, `plugin/hooks/**`, `plugin/bin/**`, `src/pipeline/sensitive-paths.ts` and `src/pipeline/dependencies.ts`), both in the running build's `src/pipeline/sensitive-paths.ts`, and the owner's own globs in the config key `sensitivePaths`, which add to the list and never remove from it, and whose change is signed.
   So a PR that edits the list is judged by the list it would replace.
   Paths match ignoring case, so a name that differs only in case (`claude.md`, `ZUKE`, `.GitHub/workflows/x.yml`) counts, as a case-insensitive checkout such as macOS's default opens it as the listed file; a dot name matches like any other; a renamed file counts under its old name too.
   The clerk reads a PR's files once per head and keeps their names in `clerk.json` (`pullFiles`), and matches them against the current list on every run, so a new glob or a Klyro upgrade applies to a PR already read.
   It fails closed: a PR whose files cannot be read, or a clerk with no way to read them, is not merged that run, with a note; and a PR with 3000 files or more, the most GitHub lists, counts as sensitive, and the question says its file list may be cut off.
   The question is the usual merge question (`askFirst: merge`, so a track with `require_signature` on needs a signed answer); its reason says how many sensitive files the PR changes, and its evidence lists each after the clerk's other facts and before the dependency facts.
   **No PR (`ships: none`).**
   A ticket in `review` with no open PR whose brief parses with `ships: none` finishes without one.
   Its result is an issue comment whose first line is `<!-- klyro:result -->`; the newest such comment by the owner's login, among the issue's newest 100, counts, and others are ignored.
   The result holds a `## Acceptance` section, outside a code fence, with one line per item of the brief's `## Acceptance`, in order, nested items included: `- PASS <n>: <item text>` or `- FAIL <n>: <item text>`, with `<n>` and the text as `klyro brief show <ticket> --acceptance` prints them (runs of whitespace count as one space).
   `klyro worker report` posts the result whatever the list says, and its line tells the worker whether the list marks every item PASS, or the first reason it does not, in fixed words and numbers only.
   Klyro checks the list's form, not whether a claim is true, and a complete list alone accepts nothing: the owner does, unless they set `gates.acceptResults` to `auto` (see "Gates").
   When someone other than the owner last edited that comment, there is no result until the owner saves it again: an older one does not stand in for it.
   The clerk asks the owner in the decision inbox, with `askFirst: "merge"` (so signed where `require_signature` is on), `Accept the result reported on <ticket> and close it?`, tagged `(risk: <level>)` when the brief has a `risk:` line; the question holds only fixed words, refs, ids and URLs, never the comment's or the brief's text, and says when the brief's `ships: none` line was not reviewed.
   Its id, `accept-<n>-<repo hash>-<comment id>-<sha256 prefix>`, pins the exact comment text: an edit or a newer result withdraws it and asks again.
   Only Klyro's clerk may post a decision whose id starts with `accept-`.
   A settled "accept" closes the ticket and moves it to done; "hold" moves it to `held` until the owner sets it back to review.
   Nothing is asked, and a `result-blocked` event names why, when someone other than the owner last edited the brief, when any PR is linked to the ticket (closed ones and other authors' included), or when there is no result.
   A ticket that leaves review has its open questions withdrawn.
   Without the inbox, nothing is accepted.
   A closed ticket that is not done yet is finished on a later run when its result was already accepted.
6. **Done.**
   GitHub closes the ticket on merge.
   The clerk labels it `klyro:done`, tells the manager, and stops the ticket's worker, so its slot is free for the next ticket.
   A worker in the middle of a turn is stopped on the first run after the turn ends.
   Its worktree stays until the janitor finds that nothing in it would be lost (see "Janitor").
   Nobody is asked.

**Finished track.**
A track is finished when it has tickets, Klyro read all of them (GitHub gives it the first 100) and every one is closed.
The clerk, plain code, then asks the owner once in the decision inbox whether to close the track, unless a worker of the track still runs, this run could not follow one of its tickets, or another question of the track is open.
A ticket the owner closed by hand counts as closed whatever status label it kept.
A track with no tickets is not finished.
The question's id, `close-track-<n>-<repo hash>-<tickets hash>`, names the exact set of tickets and when the track was added here, and only Klyro's clerk may post, act on or, but for the owner in the Inbox, withdraw a decision whose id starts with `close-track-`.
It holds only fixed words, refs, counts and URLs.
A track that stores gates of its own that are not looser than their defaults would lose them (see "Removing a track"), so its question names each and has `askFirst: "loosen-access"`; any other needs no signature.
A question that does not name every such gate the track has now is withdrawn and asked again.
On "close", the clerk checks the conditions above again on a second read of the track and, when they hold, closes the track issue as completed, stops the track's manager, removes the track and its label, and marks the question acted on, in that order; a step that fails is tried again on the next run.
On "keep", or when the owner withdraws the question, it asks again only once the track's tickets are others and all closed, or once the track was removed and added again.
A new or reopened ticket withdraws an open question and a "close" not acted on yet, and so does removing the track by hand.
A finished track gets no `ready-low` from the ready floor.

Events go to the track's manager (see "Components"): `claimed` (its detail ends with `; secrets: ` and the notes on the worker's secrets when there are any, see "A start" in "[The egress proxy](#the-egress-proxy)"), `claim-failed`, `pr-opened`, `ci-failed` (once per head; held while the clerk re-runs a macOS job that got no runner, up to three times per head, and naming the loss after the third re-run, see "Merge"), `changes-requested`, `conflicts`, `merge-needs-approval`, `merge-blocked`, `merge-failed`, `merged`, `pr-closed`, `worker-gone` (its detail says so when Klyro ended the worker because its check of the hooks did not pass; the manager then holds the ticket and tells the owner), `ready-low`, `urgent-ticket` (a ticket labelled `klyro:urgent` is `new` on a track that is not paused; once until it is briefed or loses the label), `blocker-unbriefed` and `held-unblocked` (see "Waits no one works on" below), `secret-misuse` (the egress proxy stopped a request of a worker that held a secret's placeholder where it may not stand; at most five per entry of its record, see "Misuse" in [Injection](#injection)), `track-published` (a draft became this track, see [Publishing a draft](#publishing-a-draft); once per draft), `decision-answered`, `brief-not-reviewed` (the runner skipped a ready ticket whose brief is not reviewed as it stands; once per ticket and brief text), `overlap` (the runner held a ready ticket that shares files with one in flight; once per pair), `section-changed` (the approved section of a ready ticket that Klyro published changed, and the ticket is held, or the owner's login changed it, which counts as approved; or a draft of the track cannot be read, and the ticket is held; once per ticket and change, see [After publishing](#after-publishing)), `quality-gate-missing` (a ready, green PR whose head lacks a passed `klyro/security`, `klyro/review` or `klyro/proof` status), `scenario-missing` (a ready, green PR whose brief's scenario has not passed on its head; see "Scenario before merge"), `review-stuck` (a green PR in review, past its gates, has had no approval on its head for 20 minutes while its worker is not working; once per head, and once more after each new review activity below; one reminder while it still stands, see "Escalation" in "Session watch"; not while a held-finding question about that head is open for the owner, or the Inbox asks them to merge that head themselves), `finding-stands` (the AI review still holds, on a new head, a finding the owner answered with "fix": the answer stands and they are not asked again; once per decision and head, see "Held review findings"), `finding-kept` (the AI review keeps a finding the worker was told to fix on two or more earlier heads, once per finding and head; or a question the manager asked about one was taken back, once per question; see "Held review findings"), `result-needs-acceptance` (a `ships: none` ticket's result waits for the owner's answer), `result-accepted` (the owner, or the clerk under `gates.acceptResults`, accepted it, and the ticket is done), `result-blocked` (a `ships: none` ticket in review cannot be asked about), `repo-trust-used` (the clerk trusted a worker folder under the owner's standing approval; see "Session watch"), `gate-skipped` (a gate the owner loosened let a merge, an answer, a result or a manager's own decision go ahead without asking; see "Per-track switches"), `worktree-kept` (see "Janitor"), and the session watch's `worker-question`, `worker-waiting`, `worker-idle`, `worker-quiet` and `worker-stalled` (see "Session watch").
Each is sent once per cause; one about a PR's head is sent again after a new push.
On the same head, `changes-requested` is sent again for each newer writer change request (by its review id and `submittedAt`; one an approval exposes does not count), and once per run that sees a review thread opened by a Bot or a writer reviewer (never the clerk's own login), or a thread it saw resolved reopened, whatever GitHub's review decision; its detail names only those thread ids.
That review activity restarts the `review-stuck` wait.
The clerk reads a PR's first 100 review threads, oldest first, so a thread past the 100th is never seen; no Klyro PR comes near that.
Only ids that match `^[A-Za-z0-9_=-]{1,100}$` are kept, never review or comment text.
A held merge is asked in the decision inbox as a question about the PR at its current head, and the ticket stays held while that head can merge.
The clerk ends its own hold as soon as the PR is stale: a head the owner was not asked about (a new push, a force push back to an older head, also on a draft), a conflict, or GitHub's "changes requested".
It withdraws a question still open, moves the ticket back to `klyro:review`, where the nudge and the stall watchdog see it in the same run, and asks again once the PR is ready and settled, only if the merge still needs the owner's answer.
Failing or pending checks, a missing gate, a failed `klyro/review` and new review threads alone do not end it.
A "merge" answer not used yet stays and counts again if the same head becomes ready, never for another head.
The hold stays when the owner answered "Hold it" in it, about any head, when an answer arrives while the clerk withdraws the question, when that question cannot be read, or when the move fails; the last three are tried again on the next run.
On a track with `require_signature` on, only a passkey-signed "merge" answer releases it.
Where it is off, a plain answer or `klyro ticket approve-merge owner/repo#n` does.

**Findings a ticket took in.**
After it followed a track's tickets and wrote their events, the clerk closes the findings linked to a ticket whose pull request merged, and unlinks those of one closed without a merge (see "Findings").

**Triage pull requests.**
After the tracks, also with none registered and under the GitHub budget guard, the clerk follows the pull requests that `klyro triage follow` recorded in `triage-changes.json` (`src/pipeline/triage-changes.ts`).
It never searches for the label.
The record only says which ones to look at, since a session can write it: everything a merge rests on is read fresh on each run.
A record that cannot be read gives a note, and nothing is followed or withdrawn; a failed read of one pull request gives a note, withdraws and removes nothing, and stops no other.
No event is written, since no manager listens.

- **Which ones.**
  A merged or closed one leaves the record.
  One that is not in `selfImprovement.repo`, not opened by the owner's login, from a fork or a repo that is gone, not into the default branch, or from a `klyro/` branch is not followed and stays on record.
  One that closes a registered track's ticket, whatever its status, or the track's own issue is left to the track.
  The questions about all of these are withdrawn.
  When the clerk cannot tell whose issue one closes (a registered track was not read fresh on this run, or GitHub did not name every issue it closes), it asks, merges and withdraws nothing for it on this run.
  It may close several issues that are on no track.
  A draft waits.
- **When one is ready.**
  By the same functions as a ticket's pull request (`src/pipeline/merge-rules.ts`): approved, green, mergeable, with `klyro/security` and `klyro/review` passed on the head while `selfImprovement.qualityGate` is on, its default, and settled.
  `klyro/proof` and `klyro/scenario` are not asked for.
- **Without the quality gate.**
  With `selfImprovement.qualityGate` off, a result of the two that is missing or does not count no longer keeps one from being ready.
  One that failed or is pending on the head still does, through GitHub's checks.
  Nothing of Klyro then scans the pull request for a secret or reviews it before it merges.
  The clerk reads the key at the start of each pull request and again at the last read before a merge; a config that cannot be read counts as on.
  - **The question.**
    While the two have not both passed, it says "Klyro's security gate and code review have not both passed on this head, and `selfImprovement.qualityGate` is off" in place of the line that they passed, and its recommendation names no gate.
    With the key off, a question whose line is not the one the clerk would write now is withdrawn, answered or not, and the run goes on as for a head without a question: it asks again, or merges where nothing asks.
    With the key on, one that says both passed stays while a result does not count, and one that says they have not both passed is withdrawn.
    A config that cannot be read withdraws none.
  - **Right before the merge.**
    The results of the last full read count, and with the key off a merge on an answer makes a fresh one too.
    When a result has not passed there, the merge stops if the key is on by then or the config cannot be read, or if the question said that both passed.
    With both passed it goes ahead.
  - **The record.**
    A merge without a passed result leaves a comment first that names each such result and no other, "Klyro: merged without a passed `klyro/review`: `selfImprovement.qualityGate` is off.", by the rules of the record below.
    When the merge skipped the owner's answer or its signature too, one comment holds both sentences, that one first.
    Its mark in `sent` has `+security` and `+review` after the word for each such result, and the word is `gate` for a merge on a signed answer: `triage-record:<pr>:<head>:gate+security+review:0`.
- **The question.**
  While `selfImprovement.autoMerge` is off, its default, the clerk always asks, whatever a track's `auto_merge` or `gates.autoMerge` says, with a `merge-triage-` decision (see "Decision inbox").
  Its evidence names the head's full sha and the base branch, the checks, the approval, the merge state, the gate results, the sensitive files (without those `gates.sensitiveExcept` names) and every dependency, whatever `gates.holdNewDependencies` says.
  A pull request whose files cannot be read is not asked about on that run.
  The question holds no other text of the pull request.
- **Merging without asking.**
  With `selfImprovement.autoMerge` on, the clerk merges one that is ready and settled by itself.
  The key, `updates.auto` and `updates.channel` are read afresh each time, in one load; a config that cannot be read counts as off and as following the branch.
  - **Not while auto update follows the branch.**
    While `updates.auto` is on and `updates.channel` is `branch`, the setting does nothing: the clerk asks about each one that is ready, since this machine installs what is merged by itself, and the question's `why` says so.
    On `release` the owner signs a release first, so the setting holds.
    Once one of the two changes, merges nobody was asked about reach this machine with the next update.
  - **In Klyro's public repo.**
    What merges to the branch of `klyro-sh/klyro` runs on the machines of others: an install that updates itself from it builds the code, and who works on Klyro runs its tests, as a triage session does with no OS sandbox.
    The clerk can read the update settings of this machine only.
    So there, whatever the case of the repo's name, only a pull request of changelog entries and the spec merges without asking: each of its files, the old name of a renamed one included, is in `changes/**` or is `SPEC.md` (`RUNS_NOWHERE` in `src/pipeline/sensitive-paths.ts`), and none of them asks for a reason below.
    Case counts in these names, and a name that starts with a dot asks.
    Any other file asks, whatever `gates.sensitiveExcept` and `gates.holdNewDependencies` say, a test included, and the question names this rule and its reason.
    Other repos, a fork included, have only the rules below.
  - **The owner's answers go first.**
    A `merge` about this head that counts merges (see "The answer" below), and a `hold` that counts or a question the owner took back stops it.
    Any other question about this head that is open, or whose answer does not count, waits for its answer.
  - **What still asks.**
    A sensitive file, by the list of the pull request's repo and that of `klyro-sh/klyro` both, so Klyro's own sensitive files ask in a fork too and an exception in `gates.sensitiveExcept` must cover both; a file list that reached GitHub's cap; a changed dependency while `gates.holdNewDependencies` is on; the label `klyro:ask-before-merge` on the pull request, in any case; an answer "hold" about this head that did not count, also in a question the clerk withdrew since; and a file of `TRIAGE_ALWAYS_ASK` (`src/pipeline/sensitive-paths.ts`, never used for a ticket's pull request), the code that decides these merges and named code that guards the machine, its secrets and the owner's devices or decides what a session is told, what its commands refuse, what the web API accepts, what makes a brief count as ready and how the page has the owner sign, that shows or records what was loosened, keeps Klyro's state and events whole or sets up what a machine runs, in any repo and whatever `gates.sensitiveExcept` says.
    It is a list of what asks, not of what may merge: a file on neither list merges without asking once the pull request passes the rest.
    `test/always-ask.test.ts` pins the list, is on it itself, and walks every file git tracks in this repo: one that neither list covers and the test does not name as one that may merge fails the build, until somebody decides where it goes.
    The question's `why` names which of these made it ask.
    A file list that cannot be read stops it for that run.
  - **Right before the merge** the clerk reads the pull request, its label, its questions, the setting and the update settings once more.
    An approval that is gone, a check that is not green, a merge state that is not clean, a missing gate result while `selfImprovement.qualityGate` is on, the setting off, auto update on with the channel `branch`, the label, any question about this head, another head or base branch, a draft or a closing line for a track's ticket stops it.
    The label does not stop a merge on an answer of the owner that counts.
  - **The record.**
    The clerk then posts one comment, "Klyro: merged without owner approval: `selfImprovement.autoMerge` is on.", with how many files `gates.sensitiveExcept` let through, notes it in `sent` of `clerk.json` (`triage-record:<pr>:<head>:automerge:<excepted files>`), saves that, and only then merges.
    When the comment or the save fails, it does not merge on that run.
    A merge GitHub refuses is tried again without a second comment, unless the number of excepted files changed.
    So a comment can stand on a pull request that was not merged, and a save that fails can leave a second one: a record too many is better than none.
    No event is written.
- **The answer.**
  While `selfImprovement.requireSignature` is on, its default, only a signed one counts.
  With it off, an unsigned one counts too, but never one whose signature does not verify, and never an unsigned one from another device.
  The key is read afresh each time an answer is judged, also right before the merge; a config that cannot be read counts as on, and a signed answer then merges as before.
  So an unsigned answer given while it was off stops counting once it is on, and counts again once it is off.
  - **What it changes.**
    `klyro decision answer` in a terminal, and the localhost page while the Mac has no passkey: once it has one, an answer on a page is signed (see "Step-up").
    Such an answer then rests on the guard and on the command's own refusal alone, also against the triage session that wrote the pull request, which has no OS sandbox, so a script it runs could write the answer straight into the decision's file, past both; and while `updates.auto` is on and `updates.channel` is `branch`, this machine installs what it merges.
    The key's help and the page's question before it is turned off say both.
  - **The record.**
    Before a merge on an unsigned answer the clerk posts one comment, "Klyro: merged on an owner answer without a passkey signature: `selfImprovement.requireSignature` is off.", by the rules of the record above; its mark is `triage-record:<pr>:<head>:requiresignature:0`.
    A merge on a signed answer leaves none, unless a gate result had not passed.
- **What an answer does.**
  A `merge` that counts merges by squash, at the head's sha, and only while the full sha and the base branch in the question are those read now; the clerk reads the answer and the pull request, with the issues it closes, once more right before.
  When GitHub refuses, the answer stays and the next run tries again.
  A `hold` that counts is marked acted on and stands for that head for good, also when the pull request leaves it and comes back: the clerk asks again only about another head.
- **What withdraws a question,** open or answered `merge`: another head or base branch, a conflict, a change request, a pull request that is merged, closed, no longer followed or not on record.
  An old `merge` so never counts again; the clerk asks anew once the pull request is ready.
  So does a line about the quality gate that no longer holds (see "Without the quality gate").
  A lost approval or checks no longer green withdraw nothing: the answer counts once the pull request is ready again on that head.
  A question the owner withdrew is not asked again for that head.
- **One that stands still.**
  The clerk keeps what stands against each one, and since when, in `triage-trouble.json` (`src/triage-trouble.ts`), by code only and with no further request to GitHub.
  - **The causes.**
    Its checks failed (until they pass or there are none), changes are asked for (until they no longer are), or it conflicts with its base branch (until it does not and GitHub knows the merge state).
    A cause begins and ends only on a full read that shows it, so a check that runs again or an unknown merge state does neither.
  - **What ends them all.**
    Another head, which starts the times afresh, a draft, a `hold` for the head that counts, and a pull request the clerk does not follow or that is off the triage's record.
    A merged or closed one leaves this record before it leaves the triage's.
    The first read of a run shows these by itself, whatever fails after it.
    A failed read changes nothing; a number GitHub shows no pull request for, a triage's record that cannot be read, and an unknown answer to whose issue it closes count as one.
  - **The item.**
    Once a cause has stood for 24 hours, a constant, the owner gets one Inbox item for the pull request, which goes on the run after which no cause has stood that long.
    Each run makes the items afresh from the record, also when GitHub cannot be reached, under `triage-stuck:<pr>` in `escalated` of `clerk.json`.
    Its text is Klyro's own words with the ref, the short sha and the causes, and holds nothing else from GitHub.
  - **The item without the 24 hours.**
    It is also due while a cause stands that the triage was not told of (see "What the triage is told"), when the triage was told 5 times, or when no triage session is there and the last try to start one found the triage off or paused.
    The text then gives that reason in place of the day.
    The items are worked out after the telling.
  - **A broken record.**
    One that cannot be read is left as it is, and one item that says so (`triage-stuck:record`) takes the place of the others.
    When it cannot be written, that item stands beside those made from this run's reads.
- **Where each one stands.**
  For the Board, the clerk keeps in `triage-standing.json` (`src/triage-standing.ts`) what its last run saw of each one: its ref, its title (escaped and cut to 200 characters), its head and the first of these that fits.
  It comes from the reads above, with no further request to GitHub, and nothing decides a merge by it.

  | Value | When |
  | --- | --- |
  | `not-followed` | the clerk does not follow it (see "Which ones"); it keeps no title, which may be a stranger's |
  | `draft` | it is a draft |
  | `held` | the owner answered "hold" about this head, or took its question back |
  | `conflict` | it conflicts with its base branch |
  | `checks-failed` | its checks failed |
  | `changes` | changes are asked for |
  | `checks-running` | its checks run |
  | `waiting` | anything else is unmet: an approval, a gate result, GitHub's merge state |
  | `ready` | nothing is unmet, settled or not |

  - The last read of the run decides, the one right before a merge included.
    One merged in this run is `ready` until the run that takes it off the record.
  - A read that fails, one that cannot be judged on this run and a number GitHub shows no pull request for leave the entry as it was.
    When only the first read worked and shows another head, the entry has the new head and the title, and no standing.
  - While GitHub works out the merge state (`unknown`), `conflict` on the same head stays, and so does `ready` with nothing else unmet, unless a row above `waiting` fits.
  - A merged or closed one, and one off the triage's record, has no entry.
  - The file is written once per run, after the last pull request and before the triage is told, only when something changed and never in a dry run.
    A file that is missing, cannot be read or does not parse counts as empty for the clerk, and the next run writes it afresh.
    A write that fails is a note of the clerk's run, and the run goes on.
  - The Board shows every recorded pull request all the same, without title and standing.
    While the file is missing, as before the clerk's first run, nothing is wrong and the cards say "Not checked yet".
    While it is there but cannot be read or does not parse, `GET /now` has `standingError` ("Klyro could not read where these pull requests stand."), the block says it and the cards say "Not known", until a run of the clerk replaces the file.
- **What the triage is told.**
  After the last recorded pull request, the clerk makes one notice of every cause that this run's own full read found standing and that was not told yet (`src/pipeline/triage-tell.ts`).
  - **Once.**
    Failed checks and a conflict are told once per head.
    A request for changes is told once per review, by the id of the newest one that stands, also across heads; without an id, once per head.
    A cause that ends and comes back on that head is not told again.
    A read that shows neither the begin nor the end of a cause tells nothing.
  - **At most 5 notices for one pull request**, a constant (`MAX_NOTICES` in `src/triage-trouble.ts`).
    A notice counts one for each pull request it names, however many causes.
    The count and what was told stay in `triage-trouble.json` over new heads, drafts, and times in which the pull request is not followed or off the triage's record; they go when it is merged or closed, and off the record 30 days after the entry last changed.
  - **How.**
    The record is written first; when that fails, nothing is sent or started.
    Then the clerk lists the sessions again.
    A triage session that has not ended gets one message, only into an empty input box.
    With none there, the clerk starts one, unless `selfImprovement.enabled` is off or the stop rule paused the triage.
    When the message is refused or fails, or no session starts, the earlier values are written back and the next run tries again.
    So a message whose send failed after its text was typed can reach the session twice, and is then counted once; a text left in the input box holds the next one back until the box is empty.
    Why no session starts is kept on every entry with a cause that was not told, also one this run's own read did not find, since no session starts for that one either.
    A clerk that dies between the write and the message loses that notice; the item after 24 hours covers it.
  - **What it says.**
    Klyro's own words, with one line for each pull request: its ref, the short sha, the causes and the number of the notice.
    No title, branch, review or check name crosses into it.
    While `selfImprovement.qualityGate` is off, the prompt of a session it starts also says so and what that changes (`GATE_OFF_PROMPT` in `src/triage-start.ts`), read right before the start; a config that cannot be read adds nothing, and a message to a session that is there never holds it.
    It points to the playbook's `pull-request.md`, which has the session read the check, the review or the conflict itself, as data, fix it on the same branch or answer the finding, and never merge.

**A failure on `main`.**
CI files an issue when a job fails on `main` (the `reportFailure` job), and names no track.
After it followed the triage's pull requests, and before it tells the triage of them, the clerk gives that issue to a triage session (`src/pipeline/main-failure.ts`), whichever tracks are open.

- **Which issues.**
  The open ones in `selfImprovement.repo`, however old, that the workflow's own token opened (`github-actions[bot]`, which the clerk checks itself) and whose title starts with `CI failed on main`.
  Without the owner's login, or under the GitHub budget guard, the list is not read.
- **Which machine.**
  While such an issue is open, the clerk asks GitHub whether the owner may push to that repository.
  With no push right it does nothing and shows no item.
- **When one is in hands.**
  Nothing is given while it is a sub-issue of a registered track that is open and not paused, an open pull request of the owner that is no draft closes it, an open decision names it in its `ticket`, or the session that got the last notice (by name and start) is there and not at rest.
  At rest means that for 60 minutes, counted from the notice at the earliest, its activity has been anything but `working`, `retrying` or an `idle` with background shells that still run; an activity that cannot be read counts from the notice.
  A pull request of another login never counts, since anyone can open one.
- **A new cause.**
  An issue that the session of its last notice or such a pull request has in hands is due once more when it names something it did not name at that notice: a test file, or a job that has no file under it.
  One on an open track or in an open decision is not.
  Its names are those of its own text and of the failure reports among its comments, by the check of `klyro ticket text --trusted` (see "Providers"); only a comment of the workflow's bot counts here, and one of the owner that quotes a report does not.
  A new cause in a file that was named before, or in one that a report only counts (`and <n> more`), is not seen.
  The comments are read only with `selfImprovement.fixes` at `prs`, for an issue that had a notice and that no open track or decision has, and right before a notice for an issue that nobody has.
- **A read that fails.**
  When the list, the push right, an issue's parent or its pull requests cannot be read, nothing is given on that run, and the items and the record stay as they were.
  When only the conversation of an issue cannot be read, that issue is not given for a new cause on that run, and a note says so; one that nobody has in hands is given all the same.
- **The notice.**
  Every other such issue is due, and one notice names all that are, those with a new cause included.
  A triage session that is there gets one message, only into an empty input box; with none there the clerk starts one, unless `selfImprovement.enabled` is off or the stop rule paused the triage.
  A comment on the issue sends or starts something only when it is a failure report of the workflow's bot that names a new cause.
  The text is Klyro's own words with one line per issue: its ref, whether it names a cause it did not name before, and the number of the notice.
  No title, text, comment or name of a test file or job crosses into it.
  The prompt of a session it starts holds the text about the quality gate too, while `selfImprovement.qualityGate` is off (see "What the triage is told").
  It points to the playbook's `main-failure.md`, which has the session read the issue (`klyro ticket text --trusted`) and the logs itself, as data, and never merge.
- **The limits,** all constants.
  One issue gets at most 3 notices, for both reasons together, and at most 3 sessions start for failures in 24 hours over all issues, counted from `triage-runs.jsonl`; when that file cannot be read, none starts.
  A message to a session that is there does not count.
- **The record.**
  `main-failures.json` holds the count, the last notice, the names the issue had then and what stands since when, for open issues only.
  The higher count and the names are saved first; when that fails, nothing is sent or started.
  When the notice does not go out, both go back and the next run tries again.
  When the names could not be read before a notice, the ones on the record stay, or none are noted, so that a cause is at worst told once more.
  An entry of an older Klyro without names gets the ones there are, with no notice.
  A file that cannot be read or does not parse is left as it is, and nothing is given.
- **The owner's item.**
  One per issue, under `main-failure:<ref>` in `escalated` of `clerk.json`, while the issue is due and one of these holds: it had its 3 notices; no triage session is there, and the last try to start one found the triage off or paused or met the limit of 3 starts; `selfImprovement.fixes` is `issues`, with which nothing is given; the record cannot be read or saved; or it has been due for 60 minutes.
  It goes when the issue is in hands, was given or is closed, and only on a run that read the issue.
  An issue that is due only for a new cause gets an item in one case: its 3 notices are used up.
  That item has the same key, the state `main-failure-cause` in place of `main-failure`, and says that the issue has a new cause and that the triage was told 3 times.
  It stays as it is while the cause stands, and on a run that cannot read the conversation or the record.
  It goes when the issue is closed, on an open track that is not paused or named by an open decision, when its reports name nothing new any more, and with `selfImprovement.fixes` at `issues`; when nobody has the issue in hands any more, the item above takes its place.
  It also goes once `selfImprovement.repo` names another repository and a run could list the issues there.

**Waits no one works on.**
After it followed the tracks, the clerk looks for two waits on the copies it read fresh on that run, with no further request (`src/pipeline/blocker-events.ts`).
An open ticket whose status labels need fixing gets neither event until they are fixed.
A closed track counts as a paused one.

- `blocker-unbriefed`: an open `new` ticket of a track that is not paused blocks at least one open ticket, on any registered track that is not paused, directly or through other tickets (the count the claim order uses, see "Order").
  Its own track's manager is told once; the detail names the first ticket that waits on it directly and how many wait.
  It is told again when the ticket was briefed and is `new` again, or when nothing waited on it, in a run that read every registered track fresh, and something does again.
  Pausing the blocker's own track does not make it told again.
  A `klyro:urgent` ticket gets only `urgent-ticket`.
- `held-unblocked`: a `held` ticket that a clerk run saw with an open blocker, or one Klyro could not read, now has all its blockers read and closed.
  Its track's manager is told once each time that happens; on a paused track, on the first run after it is resumed.
  Nothing is sent when the ticket left `held` first, when its dependencies were removed, or when the clerk itself holds it for the owner's merge answer.
  Klyro never lifts such a hold itself: it can have reasons code cannot see.
  The clerk ends only a hold of its own for a merge answer, once its PR is stale (see "Merge" and the merge question above).

### Session watch

No worker may sit stuck while the portal shows it as working.
Code watches every session; no model runs for it.

- **Activity.**
  The plugin's hooks record each session's last step in `sessions/<session>/activity.json`: SessionStart (with the transcript's path), UserPromptSubmit, Notification (a permission prompt, an idle prompt, a question dialog), Stop, StopFailure (an API error ended the turn) and SessionEnd.
  Liveness between hooks is the time of the last activity entry in the transcript or its subagents' transcripts (a model reply, a typed message or tool result, or a tool's, helper's or MCP server's progress line; hook output, a compaction's lines and bookkeeping do not count), never later than the file's modification time, read back from the file's end in 64 KiB chunks up to 2 MiB and kept while the file's inode and size stay the same (with no entry found, the modification time; a FIFO or device is never read), and a change of the screen since Klyro last looked (a digest without the status line, digits and spinner glyphs, kept in `sessions/<session>/screen.json`); no activity hook runs on every tool call.
  A worker's open question stays on its record until a typed message answers it.
  A notification that asks for nothing (an idle prompt, or a type Klyro does not know) never replaces a Stop or a wait already recorded, so a turn that ended stays idle.
  A SessionStart from a compaction keeps the record before it and is no sign of life: a compaction is not new work.
  An `idle` session also carries how many background shells it started and has not ended (`background`): the runtime's transcript source counts them (for Claude Code, tool results with a `backgroundTaskId` and no later `<task-notification>` naming it, as a user line or queued while the turn runs, and no TaskStop result for it, in the last 2 MiB, read again only once the file changed), counting only shells started since the session's own start and within `BACKGROUND_SHELL_MAX_MS` (12 hours).
  Claude Code resumes such a turn by itself, so the clerk sends no nudge and no `worker-idle` for it, and the stall watchdog does not count it as stalled.
- **Waits.**
  A worker that ends its turn waiting on its PR's checks, its review, a compaction, another ticket or an owner decision records it first with `klyro worker waiting <ci|review|compact>`, `klyro worker waiting ticket <owner/repo#n>` or `klyro worker waiting decision <id>`, which runs only inside a worker session with a worker record (`KLYRO_ROLE=worker`, and `KLYRO_SESSION` naming a worker in the registry) and writes `sessions/<session>/wait.json`: `{ version: 1, on, at, head?, ticket?, decision? }`, with `head` the worktree's commit read through Klyro's checked git for `ci` and `review` (a failed read records nothing).
  A `ticket` wait is refused for the worker's own ticket, one the clerk does not follow (on no track that runs here), one that is done or closed already, one not under way (`new` or `ready`, since the overlap check may hold it back for this very ticket), and one whose worker waits on this ticket, itself or through others.
  `clerk.json` can be a clerk run old, and the runner claims tickets in between, so a ticket it does not have as `working`, `review` or `held` is read once from its tracker, with its parent, and that read decides; when it fails, nothing is recorded.
  The check for a circle and the write run under one lock for all workers, `ticket-waits.lock`, so two workers cannot start waiting on each other at the same moment.
  A `decision` wait names a decision of the worker's own track that is still open.
  A worker may not read the decisions, so an id that is not there, cannot be read or belongs to another track gets one and the same refusal, and nothing Klyro prints or types for the wait holds the question or the answer.
  Every write is atomic under `wait.json.lock`; a missing or invalid file reads as no wait.
  The Stop hook sets `stoppedAt` on a wait that has none, deletes a stopped `ci`, `review`, `ticket` or `decision` wait (a turn end after the one it covered), unless `compactPrompt` says the turn began with `/compact` (it then clears that mark and keeps the wait), keeps a stopped `compact` wait until its line was sent (`sentAt`) and then deletes it; a wait it cannot read or write is left as it is.
  The prompt hook deletes `wait.json` on any typed prompt (Klyro's own carry-on line included, so a wait is answered once), except a prompt that is exactly `/compact`, which keeps the wait and sets `compactPrompt`.
  SessionStart with source `compact` in a worker whose `compact` wait has `stoppedAt` writes `compactedAt` and starts a detached `klyro session resume-wait <session> <at>`.
  The manager's answer to a worker's question needs no wait: an open question already holds the nudge and the `worker-idle` event back until a typed line answers it, and that line starts the worker's turn.
  When the manager's line says to wait for the owner, it names the decision, and the worker records a `decision` wait.
  An older Klyro reads a kind it does not know as no wait.
- **State.**
  From tmux, the screen, that record and the transcript's age, each session is `working`, `waiting-permission` (only while the screen shows the menu), `waiting-input`, `waiting-manager`, `idle` (its turn ended), `retrying` (an API error ended its turn and an automatic retry is due), `stalled` (one did, and no retry is coming), `quiet` (no write and no screen change for 10 minutes with no turn end), `needs-trust`, `exited` or `gone`.
  A record counts while it is no more than 15 seconds older than the transcript's last write.
  `klyro session list`, the Board and the Sessions page show it with how long it has lasted.
- **What it started with.**
  `klyro session list` ends the line with the folder with the runtime, the model and the effort the session started with, as in `codex, gpt-6.3, high effort` (`default model` when the start named none, nothing for an effort it did not name), and `--json` gives them as `launchedWith`.
  They come from the session's launch record (`src/sessions/launched-with.ts`), so a change in Roles, or of the model inside the session, does not show.
  The record is read for display only, since a session without a sandbox can write it: a regular file of at most 256 KiB in its exact form, reached through no link.
  Only those three values leave it, never a variable, a path or a prompt.
  The runtime shows alone when it is no longer configured, does not read the command line, or the model or the effort is blank, over 100 characters or holds a control, bidi or invisible character.
  Nothing shows when the record cannot be read.
- **API errors.**
  Claude Code runs `StopFailure` instead of `Stop` when a turn ends on an API error, after its own retries.
  `klyro hook stop-failure` maps the error to a fixed word and records it; the error's own text is never stored, shown or sent.
  A subagent's failure is ignored.
  - Retried: `server_error`, `overloaded`, `rate_limit`, `unknown` (also a missing error).
    The hook starts a detached `klyro session carry-on <session> <at>`, which waits 1, 3 or 10 minutes (the first, second and third retry of a run) and then sends the session a fixed prompt to carry on and check what already ran.
    It sends nothing when the session did anything else meanwhile, shows a menu or is gone, and the prompt does not count as the owner's.
  - Owner errors, not retried: `authentication_failed`, `oauth_org_not_allowed`, `cloud_credential_error`, `verification_required` (login), `account_on_hold`, `billing_error` (account or billing).
    **Signed in again.**
    Each clerk run tells every live session stalled on a login error (worker, manager or triage; not on a paused track or a closed ticket) to carry on, through `SessionService.send`, once its runtime's probe says it is signed in (`src/pipeline/login-resume.ts`).
    A session whose role is bound to another runtime kind since gets no such line, since the config no longer says which runtime it runs on.
    The probe reads the CLI's sign-in state only, and runs only while such a session waits.
    The line goes only when the screen can be read and shows no typed line and the session's record is still that failure.
    A session told once (`login-resume:<session>` in `sent`) gets no second line for 30 minutes, unless another session finished a turn after its last failure.
    One told in a run gets no event and no Inbox item in that run.
    A refused login costs no model tokens.
  - Not retried: `invalid_request`, `model_not_found`, `max_output_tokens`, and `other` for any error Klyro does not know.
  - A run of failures, in `sessions/<session>/failures.json`, goes on while each failure comes less than 30 minutes after the last.
    A turn that ends normally, or a session that starts or is cleared, ends it.
    Every change to the file is made under its lock, `failures.json.lock`, which a hook waits for 2 seconds at most; a failure that could not be counted is recorded and not retried.
    A worker with an open question to its manager is not retried: the answer resumes it.
  - The session is `retrying` until 2 minutes after the retry was due, and `stalled` after that or when none was scheduled.
  - Token cost.
    Threshold: a new failure; no retry runs without one.
    Stop rule: three retries in a run.
    Cost report: the `worker-stalled` event says how many retries ran.
- **Workers ask through code.**
  `klyro worker ask '<question>'`, run only inside a worker session, appends a `worker-question` event to the track's events and records the worker as waiting on its manager.
  The track is the one the session was started with (`KLYRO_TRACK`, or the session record), else the registered track whose events name the ticket, else the registered track that is the ticket's parent issue on GitHub; with none, it refuses.
  **A worker started by hand** (`klyro session start worker <issue>`, the page's Start session and Restart worker) skips the runner's checks; without `--track` it takes the registered track that is the ticket's parent, and notes when there is none.
  A ticket still `ready` whose parent is a track registered here, and the one named if one is, moves to `working` first, as the runner's claim does, so the clerk follows its PR, and its track gets a `claimed` event, whose detail ends with `; secrets: ` and the notes on the worker's secrets when there are any (otherwise it stays `ready`, with a note); when the worker then does not start, the ticket goes back to `ready`.
  A ready ticket that cannot be moved (the runner claimed it just then, or GitHub refused) starts no worker, and the refusal says why.
  A ticket that cannot be read starts as it is, with a note.
  That is how the owner's own starts work, in a terminal and on the page, for any ticket on any track.
  In a Klyro session only a track's manager starts a worker, and only for a ticket of its own track, on that track: Klyro's session list must name the session as a manager, and the command must run in that manager's folder (`src/tracks/manager-caller.ts`, which `klyro ticket close` uses too).
  A ticket that cannot be read, one whose parent is not that track, and a `--track` that names another are refused before anything changes.
  The guard refuses, in every session, a `klyro session start` in a command that also names `KLYRO_ROLE` or `KLYRO_SESSION` or clears the environment (`env -i`, `exec -c`), so that a session does not pass for the owner.
  The command prints the move, the track and the notes, and the page shows the same lines.
  A worker's `AskUserQuestion` is always refused with that instruction: the owner never answers a worker in its chat.
  The manager answers with `klyro session send`.
- **Managers ask in the inbox.**
  When a manager's turn ends on a message that asks something (`src/plugin/chat-question.ts`: a sentence ending in a question mark, outside code, quotes and links, on a line that does not say it is in the inbox: a link to it, `in your inbox`, or a decision id), the Stop hook makes the turn go on once and tells the manager to decide it or post it to the decision inbox.
  No turn end is recorded for that Stop.
  The next end of the same turn (`stop_hook_active`) always ends it, so a match costs one short extra turn, and it runs no model to decide.
  A question put without a question mark is missed; the rules cover it.
  Each turn sent back is a line in `chat-questions.jsonl`, and the weekly scorecard reports how many there were and how many were followed by a posted decision within 15 minutes.
- **Tickets already fixed.**
  A manager settles a ticket whose problem is already gone itself.
  It reads the code on the default branch, runs nothing for it, and closes the ticket with `klyro ticket close <ticket> --body-file <file>`, the file being the closing comment.
  Code holds the limits (`src/tracks/close-fixed.ts`): an open ticket in a repo with a track here, opened by the owner's login, `new` or `ready`, with no worker session, open change or open decision.
  The status moves to done first, only from `new` or `ready`, so the runner cannot claim it meanwhile, and goes back when the close fails.
  The comment is posted after the close, so a ticket that stays open never says it is fixed and a retry posts nothing twice.
  Each close appends a `ticket-closed` event with its reason, which the Shipped page shows the owner.
  Only the owner and a manager can run it, and a manager only for a ticket of its own track, or one on no track here in its track's repo; Klyro's session list says which track that is, and the command must run in that manager's folder.
  The guard refuses the command in every other session, and in a manager's when the command also names `KLYRO_ROLE` or `KLYRO_SESSION`.
  Any other ticket needs a decision.
- **Hooks not proven** (`src/pipeline/canary-watch.ts`).
  Before it types into any session, each clerk run looks at the live workers whose check of the hooks ("Codex CLI") has not passed.
  It ends one that failed, or whose record cannot be read, and one still pending after 20 minutes.
  The 20 minutes start again at each run that finds the session waiting for folder trust or an answer on its screen, or its turn ended on the usage limit or a missing sign-in, and when the clerk's previous run was more than 15 minutes ago.
  `endUnproven` fails the check, writes `exited.json` with the reason and only then stops tmux, so nothing restores the session; a step that fails is tried again at the next run.
  The session's record and worktree stay, and `klyro session list` shows the reason.
  Until the check passed the clerk types nothing into the session and reports it neither as idle nor as quiet; a prompt on its screen is still reported.
  A dry run only says what it would end.
- **Reports.**
  Each clerk run checks every worker session, with each ticket's status as last read from GitHub (kept in `clerk.json`), so it runs even when GitHub cannot be reached.
  One that has waited on a prompt, ended its turn while its ticket is still `working` and has no PR whose checks are running, or gone quiet, for at least 2 minutes, gets one `worker-waiting`, `worker-idle` or `worker-quiet` event per cause (the session and the time the state began).
  Before the `worker-idle` event, an `idle` worker whose ticket is `working` with no checks pending, or in `review` with changes requested, gets one nudge per idle spell (`nudge:<session>:<since>` in `sent`): ``Klyro: you have been idle for <m> minutes while <ticket> is <status>. Carry on with your ticket's next step. If you wait on something, record it with `klyro worker waiting ci|review|compact|ticket <ref>|decision <id>` before you end your turn; if you are stuck, ask with `klyro worker ask`.``
  It goes only when the worker has no wait that covers this turn end (a `compact` wait whose compaction is done does not count), its screen can be read and shows no typed line, and, in `review`, the watchdog sent it no review-finding message in this idle spell.
  A worker nudged in a run gets no event and no Inbox item in that run; on the next run, still idle, a `working` ticket's `worker-idle` event goes out as before, and a `review` ticket gets none (the watchdog's message follows).
  A failed send notes `<session>: nudge not sent (<message>)` and the run goes on as before; `--dry-run` lists `would nudge <session>`.
  A `stalled` worker gets one `worker-stalled` event per run of failures after the same 2 minutes, whatever its ticket's status; a `retrying` one gets none.
  The manager clears a menu with `klyro session choose <session> <n>`, which presses that option's digit only while the screen shows a menu listing it, and never on the folder-trust prompt.
  A manager compacts a manager or worker session of its own track with `klyro session compact <session>`, which types `/compact` only while the session is `running` and its activity is `idle` or `waiting-manager`, and only when the screen, read once with styles right before the send, shows no folder-trust prompt or menu, no menu in the input box and no typed text; it refuses any caller that is not a registered manager session (`KLYRO_ROLE=manager` and a `KLYRO_SESSION` whose registry record is a manager), a target of another track, a worker with no track, and the triage session, and never puts the typed text in a refusal.
- **Escalation.**
  The owner gets an Inbox item only for what only they can clear: a worker stalled on an owner error is raised in the same run as its event and shows with what to do, for as long as it stays in that state.
  Any other cause is its manager's.
  When it still stands 20 minutes after the event (for a question, after it was asked), the manager gets one reminder event of the same type (`<key>:reminded` in `sent`); 20 minutes after that, the worker goes in System > Health: an entry in `escalated` whose key starts with `manager:`, which the `stalls` check names and the Inbox does not.
  It goes there at once, with no reminder, when the track's manager is not running or itself waits on a prompt (a quiet or retrying manager still counts as listening: its events wait for it, and a quiet one's health check warns the owner; a stalled one does not), and when the worker stalls again in a run whose event was already sent, so an outage never loops between the manager and the worker.
  A manager or the triage session that waits on a prompt, went quiet or stalled shows there at once.
  All sessions stalled on a login problem that the clerk will tell to carry on share one item, since one sign-in clears them; a session that is not `running`, or on a paused track or a closed ticket, is not counted.
  The item of a manager that is not running or is itself stuck counts the stuck workers that wait on it.
  A `review-stuck` PR is its manager's too, and never an Inbox item.
  While it still waits on the same head and its worker is not working, a manager that listens gets one reminder 20 minutes after the event (`<key>:reminded`), and 20 minutes after that the PR goes in System > Health: a `manager:` entry of the clerk's own, with the PR, the ticket, the short SHA, GitHub's review decision and why it is there.
  With no listening manager it goes there in the run that sends the event, or on the next run after the manager stops; it leaves the page when a manager listens again, until that manager had its reminder and 20 minutes more.
  A wait that starts over on the same head (a hold, a draft) sends no second event or reminder and gets its full 20 minutes again before anything else follows.
  While a held-finding question about the PR's current head is open, the PR waits for the owner and not for its manager: no event, reminder or entry, and the wait starts over once it is answered.
  The same holds while the Inbox has an item for the owner's own merge of the PR on that head (see "Held review findings"): no event, reminder or entry, and the wait starts over when the item goes and the PR still waits.
  When the decisions cannot be read, that counts as no question, with a note in the run's report.
  The Inbox skips every `review-stuck` entry, also one an older clerk stored for the owner.
  A pull request of the triage that has stood still for 24 hours is the owner's, since no manager follows it: one item, on no track and with no action, that links to it (see "Triage pull requests").
  A merge question the inbox refused keeps its reason in the escalation's own `reason` field (one line, escaped, cut to 300 characters), and the page shows that field; an entry stored without one shows its text as before.
  The page shows that item's header with only the short PR ref as a link, then its reason one sentence per line; the API sends the same words split in the item's `parts`.
- **Slots and sleeping workers** (`src/sessions/slots.ts`).
  `max_working_sessions` counts running workers.
  A worker whose turn ended 2 minutes ago or more, with no background shell running, is asleep and takes no slot, whatever it waits for: its manager's answer, the owner's decision, its PR's merge, or another ticket.
  A question alone does not make a worker sleep: the turn that asked goes on until it ends.
  `klyro worker wait-review` is a background shell, so a worker keeps its slot while that runs, 30 minutes by default.
  So a night of open questions does not stop every track.
  At most twice `max_working_sessions` sleepers are left out, so no more than three times the limit are ever up; past that a sleeper takes a slot.
  A worker that works, waits on a background shell or a prompt, went quiet or stalled on an API error keeps its slot.
  What wakes a sleeper is the typed line that starts its turn: its manager's message, or the clerk's carry-on line or nudge.
  A wake is never held back, since it finishes work already started, so several at once can put the count over the limit; the runner then claims nothing until it is below, and counts again before each claim.
- **Folder trust.**
  Each clerk run (`src/pipeline/trust.ts`, code only, no GitHub except to hold a ticket) posts one trust decision (see "Decision inbox") for a worker or manager of a registered track that shows the real folder-trust prompt with no problem in checks (a) to (g), for its folder or that folder's real path, unless one for that session instance and folder is open, answered and not acted on, or acted on (with `trust` while a retry is still allowed).
  Its id is `trust-` and 16 hex characters of a hash of the session name, its start and the folder; the clerk acts on or withdraws only a decision with that id or that id followed by `-2`, `-3` and so on.
  It asks ``Trust `<folder>` for worker <ticket>?`` or ``Trust `<folder>` for the manager of <track>?``, with the options `trust` (recommended) and `dont-trust`.
  Its evidence names which of `.claude/settings.json`, `.claude/settings.local.json` and `.mcp.json` exist in the folder (checked with `lstat`, never read), or says it has none.
  A question past 300 characters, a session on no registered track (so never the triage session), and a worker without a worktree get none and keep their Inbox item.
  The clerk acts only on a passkey-signed answer, and marks the decision acted on before it presses.
  On `trust` it checks the prompt again and presses "Yes, I trust this folder" (`Down`, then `Enter` once the cursor is there) at most once per answer, recording in `clerk.json` that a key was sent: one retry is allowed within 10 minutes (one clerk period) of `acted`, and only while no key was sent and the session never left the prompt.
  On `dont-trust` it stops the session (keeping a worker's worktree) and moves the worker's ticket from `working` to `held`, each step retried on later runs until done.
  A lost `clerk.json` entry of a `dont-trust` answer acted on within the last 30 days is rebuilt, so those steps still run while its session is listed (with that session gone, they count as done, so a ticket a later worker took is never held); one of a `trust` answer never is, so no key comes from it.
  It withdraws an open decision, or an answered one not acted on, when the session ended or was restarted, left the trust prompt, its folder line no longer matches, it has had a turn or shows another menu, or the answer is not signed; the next run asks again as `<id>-2`.
  With `--dry-run` it posts, presses, stops, holds and withdraws nothing, and lists what it would.
  When the checks pass for none of the folder's names, the run adds one note for the session with the first problem, which names what Klyro expected and never what the screen shows; none when the session ended or left the prompt meanwhile, or when a note of the run already speaks of its question.
- **Folder trust on Codex CLI.**
  For a worker on Codex, a preview no real Codex has run, the texts above name Codex CLI, its option "Trust and continue" and its files.
  What differs:
  - **The prompt.**
    For a worktree Codex asks to trust the repository's root, which is Klyro's clone.
    The checks pass only when the screen shows, whole, the session's folder, Codex's note about the root, the clone by its given or real path, and Codex's text, then exactly the options "Trust and continue" and "Back to Agent Command Center" with the cursor on the first, the key line, and nothing below.
    A clone that cannot be resolved fails check (b).
    A path that Codex cut, the error after a failed save, and Codex's screens "Open restricted" and "Open existing task" fail them too, and the owner answers in the session's window.
  - **The key.**
    The cursor starts on the option that trusts, so the clerk checks one capture and presses `Enter` straight after it, and no other key.
    When that press itself fails, it counts as sent, since the key may have arrived: no answer leads to a second key.
  - **Project settings.**
    Codex could run a repository's hooks outside its sandbox.
    So the clerk looks for `.codex/config.toml`, `.codex/hooks.json`, `.codex/rules` and `.codex/agents` in the real worktree and the real clone (with `lstat`; what cannot be ruled out counts as there): before it posts, when it posts no question and adds a note that names them; before it marks a signed `trust` acted on, when it withdraws the question with that reason; and right before the key, when it presses nothing and adds a note.
  - **What is saved.**
    Codex saves the trust for the clone's path in the session's own settings file, which no other session reads and Klyro writes afresh at each start.
    So it holds until the session starts again, and a restored session asks again; an answer for the earlier start never counts for it.
- **Standing folder trust.**
  This is for workers on Claude Code and on Codex CLI (`FOLDER_TRUST_KINDS` in `src/pipeline/repo-trust.ts`): a worker on any other runtime always gets the question for its folder.
  With an active standing approval for a worker's repository that covers the worker's runtime (see "Decision inbox": signed `standing`, the latest under its id, not expired or revoked), the clerk presses the prompt's option that trusts ("Yes, I trust this folder" on Claude Code, "Trust and continue" on Codex CLI) in a worker's own session, posting no per-folder question, only when no trust decision was ever posted for that session instance and folder, and only when the folder passes every check: its ticket is `working` and not closed as the clerk last read it, the record's `cwd` and worktree path are exactly the worktree Klyro computes for that ticket (`<state>/worktrees/<owner>/<repo>/<n>`, lowercased), its real path is that worktree under the state directory's real path with no symlink leaving `worktrees/<owner>/<repo>`, and it holds none of the project settings files of the worker's own runtime (on Claude Code `.claude/settings.json`, `.claude/settings.local.json` and `.mcp.json`), checked again right before the press.
  Codex saves the trust for the root of the clone, so two more checks hold there: the clone in the session's record is exactly `<state>/repos/<owner>/<repo>`, lowercased, for the ticket's repository, with no symlink below the state directory; and neither the real worktree nor the real clone holds `.codex/config.toml`, `.codex/hooks.json`, `.codex/rules` or `.codex/agents`, both looked at again right before the press, where one that cannot be ruled out counts as there.
  Such settings files on Codex give no question: the run adds one note that names the approval or the list and the paths, and the owner answers in the session's window.
  The press goes through the same checks (a) to (g) as a per-folder answer.
  It presses at most once per session instance and folder (recorded under `standing-<trust id>` in `clerk.json`); after an error before any key it tries once more on the next run, then asks per folder.
  A folder that fails a check, a manager, the triage session, and a session already asked about get today's per-folder question, with a note naming the check that failed.
  An active approval that does not cover the worker's runtime gives that question too, with a note that says so, unless the list below holds the repository.
  Each press appends a `repo-trust-used` event to the worker's track, naming the folder, the ticket, the approval and its end, and saying when the prompt may still be open because the cursor did not reach the trust option or the key may not have arrived; for a worker on Codex it names Codex CLI.
  A restored worker is a new session instance, so on Codex, which asks again then, the approval or the list answers again and that use is recorded as its own.
  Each clerk run withdraws every approval past its `expiresAt` with the reason `expired at <expiresAt>`, except one the owner answered `ask-each-time`, which only they change.
  With `--dry-run` it lists the press and the withdraw it would make, and does neither.
  Without an active approval, a repository the owner listed in `gates.folderTrust` gets the same press after the same checks, when it has no standing-approval decision, or its latest one is a signed approval that has run out, or an active one that does not cover the worker's runtime (see "Gates").
  That use is recorded as a `gate-skipped` event saved before the key, and gets one try, not two.
  `klyro repo-trust revoke` does not take a repository off that list: removing it from `gates.folderTrust` stops it, and `klyro repo-trust list` and `revoke` say when the list still applies.
  Klyro writes neither Claude Code's nor the owner's own Codex files: it only presses the prompt's keys.

### Waiting for a review

A worker picks up its PR's review within one poll of it landing, not on the clerk's schedule.
After each push, and after each review request with nothing to push, the worker runs `klyro worker wait-review` as a background shell and ends its turn; Claude Code wakes the session when the command exits.

- **What it waits for.**
  The owner's own open PR from the session's branch that closes the session's ticket; a PR another account opened, or one from another branch, is never picked, and two such PRs are refused.
  The ticket and branch come from the session's record, and `KLYRO_REF`, when set, must name the same ticket.
  The wait ends when a review that was not there when it began lands on the PR's current head and two reads in a row show the same reviews (a reviewer may post several at once), and the head's checks are done or `CHECKS_GRACE_MS` (10 minutes) has passed since the review landed.
  A head pushed while it waits starts the count again for that head.
  Reviews by the PR's author never count.
  A PR merged or closed ends the wait at once.
  An approval on the head ends it only when the head's checks are settled, since GitHub moves an approval to a new head after a clean merge of the base branch while that head's own review still runs: at once with checks `success` or `failure`; with checks `pending`, once they are settled or `CHECKS_GRACE_MS` after the first read that showed the approval on this head; with no checks listed, when the next read lists none either.
  The last read must still show the approval on the head.
  When the first read shows it, every review in that read counts as already there.
  A new review on the head goes before the approval: while there is one, the wait ends as approved neither then nor at its timeout.
  At the timeout, an approval on the head with no new review ends the wait as approved.
  A `CHANGES_REQUESTED` review already on the head when the wait begins counts as new unless an earlier wait of the same session printed it: the reviewer often answers a push before the worker has run its gate and started the wait.
  The session keeps the ids of the changes-requested reviews its waits printed in `sessions/<session>/review-told.json` (at most 200, newest kept, added under a lock so waits that end together lose none; a missing or broken file reads as none), so a later wait on the same head still waits for the next review.
  After a review request with nothing to push, the worker adds `--after-request`: a `CHANGES_REQUESTED` review already on the head then counts as new only if it was submitted at or after the PR author's newest comment, which the wait's first read gives, so one the worker already answered does not end the wait.
  The review request is such a comment; only comments by the PR's author count.
  With no such comment, or a missing time, the wait behaves as without the option.
  After a push the worker leaves it out.
  Accepted edge cases: without the option, a standing review the worker learned of another way (the clerk's carry-on line, a `changes-requested` event) ends that session's next wait on the same head once more; with it, a change request followed by another comment from the author's account before the wait starts is not counted, and the fallback below takes over; a review requested without a PR comment is not seen, so an old change request may end that wait once.
- **A reviewer that posts only a comment.**
  An AI reviewer that keeps an open finding and has no new thread posts its summary comment and no review.
  Such a comment ends the wait too, with an outcome of its own that is never an approval: the line says that the reviewer posted a summary comment and no review, and names `klyro change comments` and `klyro change threads`.
  Anyone can comment on a public PR, so a comment counts only from an account, matched by type and login, that submitted one of the PR's last 50 reviews, has write access (GitHub's `authorCanPushToRepository`) and is not the PR's author.
  It must be new: not in the wait's first read, or edited since.
  With `--after-request`, one already there also counts when it is newer than the author's newest comment.
  It names no commit, so when the head moves during the wait, every comment up to the read that shows the new head is dropped.
  As for a review, two reads in a row must show the same comments, and the head's checks must be done or `CHECKS_GRACE_MS` passed since the first of them.
  A new review on the head goes before it, and an approval on the head keeps to its own rule.
  Accepted edge cases: after a push, a summary posted before the wait's first read is not counted, and the timeout and the fallback below take over; any comment of such a reviewer counts, a person's too, since Klyro does not read what it says, so a reviewer that edits a status comment while its review runs outside the head's checks can end the wait before that review, which the clerk's `changes-requested` event then reports; a review of the older head that still ends after a push may end the wait once.
- **Cost and stop rule.**
  It runs no model: one GraphQL read of the PR (head, review decision, the head's combined checks, the last 50 reviews' ids, states, submit times, authors, write access and commits, and the last 50 comments' ids, times and authors, never their text) every minute for the first 10 minutes of a wait (`WAIT_POLL_MS`, 60 s), then every 2 minutes (`WAIT_SLOW_POLL_MS`, 120 s), and nothing else: every Klyro job and session shares the owner's one GitHub API budget, so a 30-minute wait makes 21 reads.
  A failed read is retried on the next poll; five in a row end the wait with the error.
  It stops at its timeout, `--timeout <minutes>` (30 by default, 1 to 120), and exits non-zero then; a review that landed, a reviewer's comment without one, an approval, a merge or a close exit zero.
  Across waits: one wait per push or review request.
  After a timeout the worker ends its turn and never waits again on that head, so a review that never comes costs one model turn, not one every 30 minutes; the fallback below takes over.
- **No polling by hand.**
  The guard refuses two forms of polling GitHub in every session role: a check watch faster than once a minute (`gh pr checks --watch` without `--interval 60` or more, and `gh run watch` without it), and a `gh` call in a shell loop (inside a `for`, `select`, `while` or `until` body, or in a `while`/`until` condition).
  The refusal sends a worker to `klyro worker wait-review` and any other session to `klyro events wait <track>`, and says to run each call of a one-off batch as its own command.
- **Command length.**
  The guard refuses, in every session role, a Bash command over 8,000 characters without heredoc file text, or over 64,000 characters in all.
  The first limit counts each of the guard's two readings of the command: the quotes around a quoted text do not count, and a heredoc the reading recognises counts only as a short placeholder; one it does not recognise counts in full.
  Both limits hold for the text of each command substitution too.
  No setting changes them.
  The refusal says what to do instead: write the long text to a file with the file tool, then run a short command that uses the file.
- **What it prints.**
  One line: the PR, the head's short SHA, each new review's login and state (for a comment without a review, its author's login), the review decision and the head's checks, and what to do next.
  For an approval with checks still pending it says that they still run and a review may still land.
  It prints no review text: the worker reads the findings itself.
- **Fallback.**
  A wait that timed out, or a session that restarted, is still caught by the clerk's `changes-requested` event and the stall watchdog below.

### Held review findings

A worker that answers an AI review finding, in its thread or by a PR comment that quotes its id, may have the next review uphold it.
The answer is a contest, or, with the mark that `--fixed` adds (see "A reply about a fix"), a fix.
Only the owner can accept it then (`@klyro-worker-bee accept <id> <reason>`), with a signed answer in the decision inbox that the clerk acts on.
What the clerk does first follows `gates.upheldFindings`: at `fix`, the default, it tells the worker to fix the finding and asks nobody; at `ask` it asks the owner about a contested one, and tells the worker that its fix was not enough about a marked one.

- **Reading.**
  For an open PR with changes requested, each clerk run reads the PR once (`findingThreads`: one GraphQL read of the PR's author, head, the date of its last commit (used only when that commit is the head), last 50 `CHANGES_REQUESTED` reviews and, apart from them, its last 50 `CHANGES_REQUESTED` or `DISMISSED` ones, up to 100 threads of up to 100 comments, its last 100 conversation comments with their editor, whether there are older ones, and whether the owner may merge past the branch rules (`viewerCanMergeAsAdmin`)).
  A thread with an unsafe id or more than 100 comments is dropped.
  Besides the read behind `klyro change threads`, `klyro change reply` and `klyro change resolve`, and the one behind `klyro change comments` (`changeComments`; both in "Session sandbox"), this is the only code that reads review comment text, and it reads it as data.
- **A reply about a fix** (`src/pipeline/finding-reply.ts`).
  A worker that fixed a finding says so with a mark that only the option `--fixed` of `klyro change reply` and `klyro change comment` writes; the clerk never guesses from the words of a reply.
  In a finding's thread the mark is the line `<!-- klyro:reply-fixed -->`; in a PR comment it is one line `<!-- klyro:reply-fixed:<id> -->` for each finding.
  A mark counts only in the run of mark lines that ends the body: read from the last non-blank line up, each line that is exactly a mark counts, and the first line that is not one ends the reading.
  In a thread only the form without an id counts, in a PR comment only the form with the finding's own id.
  A reply without the mark is a contest.
  The mark accepts nothing and changes nothing about which findings are held; only the newest reply that the rules below pick is read for it, so one by another login or by a Bot never counts.
- **Detection.**
  A thread holds a held finding when all five rules hold: (1) its first comment is by a Bot and its first line is `<!-- zuke-ai-finding:<hash>:<id> -->`; (2) the root's last non-blank line names the command as `` `<mention> accept <reason>` ``; (3) the newest of the root login's own Bot replies whose first line is `<!-- zuke-ai-outcome:<hash>:<id>:<kind> -->`, with the root's hash and id, is `upheld`; (4) the newest reply by the PR author's login that is not a Bot, and starts with neither `<!-- zuke-ai-` nor `<mention> accept`, is older than that `upheld` reply (that reply is the contest, or a reply about a fix when it has the mark); (5) the root's login, as a Bot, has a changes-requested review on the PR's current head.
  The reviewer may only comment on a new head, and may record `upheld` in its stored state without a reply in the thread, so there is a second way: when rules 1 and 2 hold but one of rules 3 to 5 does not, the thread also holds a held finding when all of these hold: the newest state by the root's login that has a mention and stores the finding (read as "Detection without a thread" says) stores it as `upheld`; the reply of rule 4 exists and is older than that state's comment; that comment is newer than the head commit; the root's login, as a Bot, has a changes-requested review on the PR, on any head; and the thread's newest outcome is not `accepted` or `dismissed`, whatever its time, and is not a `fixed` at or after that comment (the reviewer keeps an accept or a dismissal in its state, so an `upheld` stored after one is a stale copy; a fixed finding can come back).
  The state names no commit, so it counts for the current head only by that date: with no head commit date, or one that does not parse, the second way finds nothing.
  That date is the commit's own claim, set by whoever made it: an old one lets an earlier state count for the head, which can only raise a question for the owner, and one in the future raises none.
  The severity, title, place and mention still come from the thread.
- **Detection without a thread.**
  For a finding answered by a PR comment, the reviewer posts no outcome reply: its only ruling is the `upheld` status in the hidden `<!-- zuke-ai-state[@<base64 name>]:<base64 JSON> -->` block of its own PR comment, an internal format of `@zuke/ai` that test fixtures pin.
  A reviewer's state is read from its newest Bot comment whose first line is `<!-- zuke-ai-review:<name> -->` (by `lastEditedAt`, else `createdAt`), and only when nobody but its author edited it, else that reviewer gives no state: the last block in it that is untagged or tagged with the canonical base64 of `<name>`.
  A panel's comment (`<!-- zuke-ai-review:panel:<a> + <b> -->`, several reviewers in one run, as Klyro's own build runs its security and generic reviews) holds one state per member: the last block tagged with that member's name, read as that member's state; its untagged blocks are not read.
  An edit whose editor GitHub does not name, or that is not the comment's own Bot, counts as someone else's.
  Each stored finding is validated (id `[0-9a-z]{1,16}`, a string title, a known status) and anything else dropped.
  Its mention comes only from the accept row of the comment's last Commands block.
  A finding with no thread is held when all four rules hold: (1) no thread has a root that passes rules 1 and 2 for its id; (2) the newest reviewer state with a mention stores it as `upheld`; (3) the newest comment by the PR author's login that is not a Bot, quotes the id, and starts with neither `<!-- zuke-ai-` nor `<mention> accept` is older than that state comment; (4) the state comment's own Bot login has a changes-requested review on the current head that is not newer than the state comment, or has one on any head while the state comment is newer than the head commit.
  The question then names the reviewer's comment and quotes its stored reason as data, and the accept and fix steps read the state's status where there is no thread, from a reviewer whose Bot has a changes-requested review on the PR.
  The comment must quote the id as a whole token, in its text or in its mark.
  It is a reply about a fix for the findings its marks name, and a contest for every other one it quotes.
- **What the clerk does.**
  For each finding held on the PR's current head, a question about it on that head ends the matter: an answered one, an open one and a withdrawn one.
  At `fix`, and only there, an open question that the clerk asked itself is the exception, unless the newest answer about the finding is a signed "accept": the clerk withdraws it with the reason `` `gates.upheldFindings` is `fix` `` and `withdrawn.by` `clerk`, only while it is unanswered, and goes on in the same run when the store gives it back so.
  A question withdrawn for this reason does not end the matter; at `ask` it is asked again with the next number.
  Then the first of these that holds decides: a signed "fix" that stands (below); a signed "accept" as the newest answer, or the gate at `ask` and a finding whose newest reply is not marked as a fix, and the clerk asks; else the worker is told, as "Nobody is asked" says.
  A clerk that is given no gates counts as `fix`, and a dry run withdraws, sends and writes nothing.
- **Nobody is asked** (`src/pipeline/kept-findings.ts`).
  `<n>` is the number of other heads on which the worker was told so about this finding (`finding-kept-worker:<mention>:<id>:<pr>:<head>` in `sent`, written only once the message went out); messages about an owner's "fix" do not count.
  At `ask` that is a finding whose newest reply is marked as a fix; a head on which the owner was asked does not count.
  With `<n>` 0 or 1 the worker gets, once per head: `Klyro: the AI review keeps finding <id> on <pr> at <sha7>. Fix it and push; do not contest it again. Its reason stands in klyro change comments <pr>. If a fix would break something, or go against your brief or an owner decision, leave this finding, and tell your manager why with klyro worker ask.`
  When its newest reply is marked as a fix, it gets in place of that, at both values of the gate: `Klyro: the AI review keeps finding <id> on <pr> at <sha7>: your fix was not enough. The reason stands in klyro change comments <pr>. Fix what is left and push; do not contest it. If a fix would break something, or go against your brief or an owner decision, leave this finding, and tell your manager why with klyro worker ask.`
  From `<n>` 2 on it gets, marked or not: `Klyro: the AI review still keeps finding <id> on <pr> at <sha7>, after you were told to fix it on <n> earlier heads. Do not try to fix this finding again on your own; go on with the others. Tell your manager with klyro worker ask what you tried and why the review keeps it.`
  The manager then gets a `finding-kept` event (`finding-kept:<mention>:<id>:<pr>:<head>`), also with no live worker: it names the finding, the PR, the short head and `<n>`, says whether the worker was told, and gives the `ask-finding` command below, or an ordinary decision when two reviewers hold a finding with this id.
  With no live worker, or after a failed send, the message is tried again next run.
  A question of `ask-finding` or `ask-again` that the clerk withdrew unanswered, as after a new head, and one of `ask-finding` that the owner withdrew, gives the manager one `finding-kept` event that names it and who withdrew it (`finding-kept:<decision>:<pr>:<head>`).
  On the head on which that event goes out the clerk sends the worker nothing about the finding; on later heads it goes on as if there were no such question.
  A lost `ask-again` question under a "fix" that stands is named by `finding-stands` alone.
  At `ask`, the clerk asks again itself about a contested finding on a new head, so for such a one only a withdrawal by the owner on the current head gives this event; for one marked as a fix, a withdrawal for a new head gives it too.
  The messages and the event hold Klyro's words, refs, a short SHA and ids only.
- **The manager asks.**
  `klyro decision ask-finding <ticket> <finding> --reason "<why>"` posts the clerk's own question for the head of the ticket's open PR and prints its id.
  The track's confirmed manager runs it, or the owner in a terminal, as `ask-again` below, and the reason follows the same limits.
  Its second evidence fact says that the track's manager, or the owner from a terminal, asks, and holds the reason, cut, escaped and JSON-quoted as data; the clerk knows such a question only by that fact.
  It posts nothing and exits 1 when the ticket is on no registered track or has no open PR or several, `<finding>` does not match `[0-9a-z]{1,16}` (the refusal does not repeat it), the finding is not held on the current head, two reviewers hold a finding with that id, a question about it is open, or the newest answer is a signed "accept"; the open question and the newest answer are checked again right before the post.
  After a signed "fix" it does what `ask-again` does for that decision, with the same refusals.
- **The question.**
  Its id is `finding-<id>-<tag>`, where `<tag>` is the first 10 hex characters of the sha256 of `<pr in lower case>\0<head>`: one question per finding id and head.
  The clerk posts it once: a finding with a question on this head, even one the owner withdrew, is not asked again on it, but for one withdrawn for `gates.upheldFindings`.
  Another reviewer's finding with the same id is another finding: when its base id is taken on this head, its question takes the next number (`-2`).
  Where the clerk asks, a new head asks again if the finding is still held, unless the owner's "fix" stands (below) or, at `ask`, the newest reply is now marked as a fix.
  About a finding marked as a fix, which the manager may ask about, or the clerk after a signed "accept", the question says that the worker marked it as fixed and calls its answer a reply, never a contest; the mark itself is not shown.
  It is `session: "clerk"`, `kind: "approval"`, `askFirst: "merge"`, with options `accept` and `fix`, `fix` recommended.
  The accept option says what follows it (see "Accept"): the reviewer approves no PR with an accepted finding, so the owner must get an approval from another account with write access or merge the PR on GitHub.
  GitHub text (the title, the worker's reply, what it cites, the reply's login) is cut, escaped and shown only as JSON-quoted data; the severity comes from a closed set and the path only when it matches `[A-Za-z0-9._/-]`.
  It says only what was checked: for a finding held through the reviewer's state being newer than the head commit, it says that the newest summary comment stores it as upheld, after the worker's reply and the head commit by that commit's own date, that the reviewer has requested changes on the PR, and that the PR is still at changes requested, and it never says that the finding was upheld on the current head or that the change request is on it.
- **Which answer counts.**
  One finding is one finding id from one reviewer (the mention the question's accept option names) on one PR, on any head.
  Among the clerk's answered questions about it, withdrawn ones left out, the newest answer is the one with the latest `answer.at` (a tie: the later posted), signed or not.
  Only it can be acted on, and only while it is settled and its signature verifies; when it is not, no answer about the finding stands.
  Once the newest answer is signed, a question with an older answer that was not acted on is withdrawn with `<newer decision> answers it`.
  An older answer that was acted on causes nothing new: no message, no accept and no Inbox item, but an accept command already posted is still recorded in the PR body.
  So a "fix" is never sent after a later "accept", and an accept is never posted after a later "fix" (`src/pipeline/finding-answers.ts`).
- **Signature.**
  The answer is always passkey-signed (Touch ID on a Mac), whatever the track's `require_signature` says, and the clerk acts only on an answer whose signature verifies.
  Only a signed owner answer makes the clerk post `accept`; no session ever does, and the manager never does either.
- **Accept.**
  The clerk marks the decision acted on with `accept`, reads the threads again and posts `<mention> accept <id> accepted as intended by the owner in Klyro decision <decision>` from the owner's login, unless the thread's newest outcome is already `accepted`, `fixed` or `dismissed`.
  A `fixed` outcome does not count as settled when the newest state by the root's login stores the finding as `upheld` in a comment newer than that outcome; `accepted` and `dismissed` always count.
  It then records `` - `<id>` (<severity>, `<path>:<line>`): accepted as intended by the owner in Klyro decision `<decision>`. `` at the end of the PR body's `## Reviewed decisions and accepted edge cases`, adding the section when it is missing, and writes nothing when the body already names the decision.
  Each step runs once (`finding-accept:<decision>` and `finding-record:<decision>` in `sent`), and a failed one is tried again next run.
  An accept answered on an older head still posts.
  Once `sent`'s 30 days are over, the clerk decides from the body and the thread alone, and when either shows the accept unfinished it raises an Inbox item (`finding-stuck:<decision>`, state `finding-action-failed`) linked to the PR.
  An accept is no approval: `@zuke/ai` keeps an accepted finding in its state for the rest of the PR, lifts its request for changes and does not approve ("a maintainer accepted 1 finding, so a person approves").
  The clerk's merge rule does not change for it: the PR waits until an account with write access other than its author approves the head, or the owner merges it on GitHub, and an Inbox item says so once nothing else is missing (next).
- **The owner's own merge** (`src/pipeline/owner-merge.ts`).
  The clerk decides in code, on each run, whether a PR waits for nothing but the owner's merge on GitHub, and then keeps one Inbox item for it.
  The item gives nobody a right: it has no button that merges or approves, the clerk posts nothing on GitHub for it, and its merge rule stays as it is.
  - **When.**
    All of this holds for the PR's current head: its ticket is in `review`; it is no draft, closes one ticket and goes into the default branch; its checks are green, the quality gate passed where the track has it on, and the scenario where the track asks for one; it has no conflict, and GitHub's merge state is `blocked` or one the clerk merges on; its reviews do not let the clerk merge it, and the review decision is not `changes_requested`; the reviewers' stored states hold at least one `accepted` finding and every other one in them is `accepted`, `fixed`, `dismissed` or `refuted`; each state's comment is newer than the head commit; each state that stores an `accepted` finding is by a Bot login with a `CHANGES_REQUESTED` or `DISMISSED` review of its own on the PR, on any head (the reviewer dismisses its change request once the finding is accepted; the held findings still go by the standing ones alone); no trusted review thread is unresolved, but for the thread of a finding those states store as settled; and the brief does not say `ships: none`.
    The threads (`findingThreads`), and then the brief, are read only when everything before them holds, once per PR and run.
  - **A complete read.**
    The states are read as "Detection without a thread" says, but strictly (`completeReviewerStates`): there is no item when the PR has more than the 100 conversation comments read, or GitHub does not say, when the newest comment of any reviewer or panel member gives no state, when a stored finding does not validate, or when Bot comments with one reviewer's marker, alone or in a panel, come from more than one login.
  - **The text** names the PR, the short SHA, up to five finding ids and how many more there are, why Klyro cannot merge it, and what to do.
    It holds no other GitHub text, and always says that Klyro has not checked the PR for sensitive files or new dependencies, since the owner's merge goes past the clerk's own question.
    It says "you accepted" only when the newest answer about each finding is a signed `accept`, else "a maintainer accepted".
    With the merge state `blocked` it offers the owner's merge only when `viewerCanMergeAsAdmin` is true, and else asks for the approval of another account alone; while a review thread is unresolved it then also asks to resolve it.
  - **The entry** is in `escalated` under `owner-merge:<pr in lower case>:<head>`, with the state `owner-merge`, or `owner-approval` when GitHub does not let the owner merge.
    `since` is when the clerk first saw it due on that head.
    Each run drops every entry it did not write again: after a merge, a close, a new head, an approval, or when any condition above no longer holds.
    An entry stays as it is only when the run could not judge the PR on that head: GitHub could not be reached or was rate limited; the track, the ticket's PRs, the threads, the scenario or the brief could not be read; following the ticket threw; the budget guard skipped it; the threads were read for another head; or the merge state was `unknown`.
    A PR refused because it does not close its ticket alone was read, so its entry goes; one refused for more reviews than Klyro reads keeps the entry of that head.
  - **The Inbox** shows it as `owner-merge:<pr in lower case>`, labelled `Merge`, titled `Merge <ticket's title> on GitHub?` or `Get an approval for <ticket's title>?`, with a link to the PR its key names; a key that names none gives no link, and the id then holds the track's ref.
- **Fix.**
  The clerk marks the decision acted on with `fix` and sends the ticket's live worker one fixed message: `Klyro: the owner wants AI review finding <id> on <pr> fixed, not accepted (decision <decision>). Fix it and push; do not contest it again.`
  Nothing is posted on GitHub.
  With no live worker it waits for the next run, unmarked; a thread already `accepted`, `fixed` or `dismissed`, by the same rule as for an accept, gets no message.
  A failed send is tried again for 30 days (`finding-fix:<decision>`), and never raised.
- **A "fix" stands.**
  When the finding is held on a head with no question about it, and the newest answer about it is a signed "fix" at a severity that did not rise since, the clerk does not ask.
  Once that answer was acted on, it does two things, each once per decision and head.
  The worker gets one fixed message (`finding-stands-worker:<decision>:<head>`): `Klyro: the AI review still keeps finding <id> on <pr> at <sha7>. The owner's answer stands (decision <decision>): fix it and push; do not contest it again. If it cannot be fixed as asked, tell your manager with klyro worker ask.`
  The decision's own "fix" message, sent on that head, counts as it; with no live worker, or after a failed send, it is tried again next run.
  The manager gets a `finding-stands` event (`finding-stands:<decision>:<head>`) that names the finding, the PR, the short head and the decision, says whether the worker was told, and gives the command below.
  When a question asked again with that command was withdrawn unanswered because of a new head (`withdrawn.by` is `clerk`), the event names it too and says to ask again if the finding still cannot be fixed as asked.
- **Asked again.**
  At `ask`, the clerk asks again on a new head when the severity rose; at `fix`, and at `ask` when the newest reply is marked as a fix, it then tells the worker ("Nobody is asked").
  It rose by the order none, low, medium, high, critical, since the question the owner answered: the severity they saw is in its first evidence fact.
  Exactly one of the two being `unknown`, or an old one that cannot be read, counts as risen.
  When the finding cannot be fixed as asked, the track's manager (checked as for a decision it makes itself, see "Gates"), or the owner in a terminal outside a session, runs `klyro decision ask-again <decision> --reason "<why>"` (`src/pipeline/ask-again.ts`).
  It reads the PR and its threads, posts the clerk's question for the current head and prints its id: `finding-<id>-<tag>-2` on the head that was answered, `finding-<id>-<tag>` on a later one.
  It posts nothing and exits 1 when the decision is no held-finding question with a signed "fix" that the clerk acted on, a newer answer or an open question about the finding exists, the finding is not held on the current head, the head moved between the two reads, the PR is not open or no longer linked to the ticket, or the reason is empty or over 600 characters.
  A manager of that very track whose launch record does not confirm it, as when an older Klyro started it, is refused too, and the refusal says to have the owner stop it and start it again.
  It only asks: it answers, withdraws and marks nothing.
  A question asked again has one more evidence fact, right after the first: that the owner answered "fix" in that decision, and either both severities or the reason, cut, escaped and JSON-quoted as data.
  A new "fix" then stands in the same way.
- **Withdrawing.**
  An open question asked about another head is withdrawn with `<pr> has a new head, <sha7>`, and every question not acted on is withdrawn when its PR merges or closes, or its ticket closes.
  `klyro decision acted` and `klyro decision withdraw` refuse a `finding-` question: only the owner in the Inbox, or the clerk, withdraws one.
  The clerk's own withdrawal, for a new head, a newer answer, the gate, a merge or a close, sets `withdrawn.by` to `clerk`.
- **Watchdog.**
  While a question for the PR's current head is open, or answered with a signature and not yet acted on, the stall watchdog sends the worker no `review-finding` message and no `stall` event.
  On a head on which a `finding-kept` event went out it sends no `review-finding` message either, since that text says to fix or contest; its `stall` event to the manager stays.
- **Cost.**
  No model runs: one GraphQL read per open PR with changes requested per run, one more per answer acted on, and one per run for a PR in review that is ready but for its approval.

### One PR read per head

At each open ticket's turn, a clerk run lists the PRs that close it (`KlyroLinkedChanges`), then reads each open one's head, checks, reviews and threads in one request of its own (`KlyroPullDetails`).
GitHub charges by what a query could return: these cost one point each, where one query for up to 10 PRs with all their details cost 12, even for a ticket with no PR.
A closed or merged PR's checks and reviews are not read.
A worker's `klyro check report` and `klyro worker wait-review` used to read the same list again seconds later; they now reuse the clerk's read while it is fresh, and read GitHub as before otherwise.

- **The cache.**
  `<cache>/pulls/<hash>.json`, one file per ticket, named by the first 32 hex characters of the sha256 of the ticket's ref, lower-cased.
  Each holds `{ "v": 1, "key", "fetchedAt", "pulls": [{ "ref", "url", "state", "headSha", "headRef", "author", "baseRef" }] }`: refs, URLs, states, branch names, logins and SHAs, never a token or a body.
  The folder is owner-only (0700) and each file is owner-only (0600), written atomically.
- **Who writes it.**
  Only the clerk, after each successful linked-PR read of a ticket.
  A read that fails writes nothing, and a dry run writes nothing.
  A write that fails warns and never stops the run.
  The overlap check's reads do not write it.
- **How it is read.**
  An entry counts for 2 minutes (`LINKED_CACHE_MS`) after its `fetchedAt`, and not at all when dated more than 5 seconds ahead.
  A file that is missing, a symlink, not a regular file, over 64 KiB, not exactly the schema above, or kept for another ticket counts as no entry.
  Reading it never throws.
- **`klyro check report`.**
  A security, review or proof report uses a cached PR only when it is open, its author is the viewer, its repo is the ticket's, and its head is the worktree's `HEAD`; otherwise it reads the linked PRs fresh.
  Before it writes the body it still reads the PR fresh, which refuses a head that moved; when it used the cached PR, that read also refuses a PR closed or merged since (`<pr> was closed meanwhile; nothing was reported`) and a base other than the cached one (`<pr> was retargeted to <base> meanwhile; report again`), since the report measured its history against that base.
  A scenario report always reads fresh: it needs the head's statuses, which the cache does not keep.
- **`klyro worker wait-review`.**
  It uses the cache when exactly one cached PR is open, by the owner, from the session's branch, in the ticket's repo; with none, more than one, or no fresh entry it reads fresh.
  A PR merged or closed since the clerk's read is caught by the wait's first read, which reports it merged or closed.
  Its own polling read is not cached: it needs every review on the head, which the clerk's read does not keep.
- **What it does not change.**
  The stall watchdog already makes no GitHub call.
  The cache folder is `<state>/cache/pulls/`, inside the state folder.
  A sandboxed worker's commands write only what "Session sandbox" lists (its worktree and the clone's shared git folder, the temp folder, the named package caches and the folders the owner adds in `sessions.sandbox.writable`), and its Write and Edit tools are held to its worktree (`blockWritesOutsideWorkingDirectories`), so it cannot forge an entry unless the owner adds a folder that holds `<state>/cache`.
  Anything that can write there (the clerk, the owner, an unsandboxed session) is already trusted with the rest of the state.

### Stall watchdog

Each clerk run (`src/pipeline/watchdog.ts`, after the folder-trust watch) decides which worker and manager sessions should be working, and names why each one is not.
It reads only local inputs and what the run already read: the session list, the tickets as the clerk last read them, the registered tracks and their switches, this run's track reads, each manager's events past its cursor, and the screen of a session that should be working and is not.
It makes no GitHub call.
It raises what only the owner can clear, tells an idle manager to brief the tickets its short track waits for, records a health issue for what it cannot name, sends one fixed message to a worker idle on a review that asks for changes, restarts once with its conversation a worker stalled on a retried API error after its retries, types `/compact` into an idle worker whose screen asks for a compaction, and tells the manager of that cause and of a worker's unsent line with a `stall` event (see **Automatic fixes**).

- **Should be working.**
  A live worker or manager (`running`, `needs-trust` or `needs-attention`) with an activity record, on a registered track that is not paused and was not read as closed this run.
  A worker should be working when its ticket is open with no PR whose checks run, and is `working`, or is `review` with changes requested on its PR (GitHub's review decision, a failing `klyro/review` status the owner's login set, or, with `github.checksApp.id` set, that App's decisive `klyro/review` check run completed without success).
  A worker in `review` with nothing requested is left to `review-stuck`.
  A manager should be working while at least one event past its cursor is 5 minutes old or older (`MANAGER_EVENT_GRACE_MS`).
  An event newer than that, such as one this clerk run wrote, does not count yet.
  A session that is `working` or `retrying` is never stalled, and neither is a worker waiting on its manager.
- **Causes**, the first that matches winning:

  | Cause | Detection | Owner only | Action |
  |---|---|---|---|
  | `folder-trust` | `needs-trust` | yes | None new: the folder-trust watch asks. |
  | `permission-prompt` | `waiting-permission`, and the screen's bottom 25 lines show Claude Code's permission dialog or the notification names a permission | yes | Worker: System > Health; its manager answers it. |
  | `menu` | any other `waiting-permission` or `waiting-input` | no | None new: the manager's `klyro session choose`. |
  | `owner-error` | `stalled` on an owner-only API error | yes | None new: the session watch raises it at once. |
  | `usage-limit` | `stalled` or `idle`, and the last 15 non-blank lines show Claude's usage limit. On Codex: `quiet`, `waiting-permission` or `idle`, and those lines show its usage banner or its own error for a usage limit | yes | An Inbox item. |
  | `runtime-login` | On Codex only: `quiet`, `waiting-permission` or `idle`, and the last 15 non-blank lines show its own error for a lost sign-in | yes | An Inbox item that names `klyro doctor`. |
  | `api-error` | any other `stalled` | no | Worker: restart with its conversation (a retried error, retries spent), at most once per run of failures, within `capPerHour` and `stopAfter`. Manager: recorded only. |
  | `gh-login` | `idle`, and the last lines show `gh auth login`, `HTTP 401: Bad credentials` or Klyro's missing-token error | yes | An Inbox item. |
  | `passkey` | `idle`, and the last lines show Klyro's own "needs your passkey" refusal | yes | An Inbox item. |
  | `unsent-prompt` | `idle` with text typed and not sent in Claude Code's input box (not its placeholder, suggestion text drawn dim (SGR 2) or in the prompt suggestion's grey (palette 240), or a menu option). The box's top rule may carry the session name. | manager only | Worker: event to the manager. Manager: an Inbox item. |
  | `review-finding` | an `idle` worker in `review` with changes requested, not while a held-finding question for that PR head waits (see "Held review findings") | no | Event to the manager, and one message to the worker. |
  | `ready-short` | a track read this run, not paused or closed, with fewer startable tickets than its `readyFloor` and at least one open `new` ticket with no status problem, no open or unread blocker and no open decision that names it | no | One event to the manager, then System > Health. |
  | `unclassified` | anything else, or a screen that could not be read | | A health issue. |

  The two causes read from Codex's screen (`endedTurn`, see "Codex CLI") are checked right after `folder-trust`, before the permission prompts and menus.
  For a runtime whose reader has `endedTurn`, the older `usage-limit` rule is not used, since it reads the session's own words too.

  The watchdog captures the screen with its SGR attributes (`tmux capture-pane -e`).
  Text in the input box drawn dim (SGR 2) or in the prompt suggestion's grey (palette 240) counts as empty.
  The regex causes read the screen with the escape codes removed.

  `klyro session peek` reads the input box with the same helpers (`typedPromptText`, `boxShowsMenu` and `peekText` in `src/runtimes/claude-code/screen.ts`, the claude-code runtime's screen reader; `src/sessions/screen-redact.ts` keeps only plain terminal handling).
  It captures with `-e`, leaves text in the box drawn dim (SGR 2) or in the prompt suggestion's grey (palette 240) out unless the box shows a menu, removes control bytes, and ends with one `Input box:` line: `text typed and not sent.`, `shows a menu, not typed text.`, `nothing typed.` or `not found on this screen.`.
  A suggestion drawn dim or in palette 240 can paraphrase the conversation and read like an approval, so it never reaches the manager as box text.

  The typed text in an input box is used only to decide: it is never stored, shown or sent.
  A manager that is `waiting-permission`, `waiting-input`, `quiet` or `stalled` has its cause recorded and nothing added, since the Board already shows it at once.
  A worker's `api-error` is restarted only when its failure qualifies: its error word is in the `retried` group (`server_error`, `overloaded`, `rate_limit`, `unknown`), its hook already scheduled all `RETRY_WAITS_MS` retries (3), and the screen, read again just before, shows no typed line.
  Any other `api-error` (a `not-retried` error, a missing error word, fewer retries) is recorded only.
- **Automatic fixes.**
  Code only, for workers only, never a manager, and nothing on a paused or closed track.
  - **Message.**
    A worker idle past the threshold on `review-finding` gets one fixed message through `klyro session send`'s path (so it is Klyro's own and does not end away mode): `Klyro: <pr> has changes requested on <sha7>, and you have been idle for <m> minutes. Settle each open review finding: fix it and push, or contest it in its thread, or in a PR comment quoting its id when it has no thread. A finding the owner answered with "fix" is fixed, not contested again. Then carry on with your ticket.`
    It holds no GitHub text.
    `watchdog.autoFix` (on by default) turns the message off; the event below still goes.
    At most one message per session, cause and PR head, whatever came of it, and at most `watchdog.capPerHour` (1, from 1 to 6) in any 60 minutes.
    The screen is read again right before the send, and a screen that cannot be read or shows a typed line gets no message and a note.
    A failed send is noted, logged nothing, and tried again next run.
  - **Stop rule.**
    Once `watchdog.stopAfter` (2, from 1 to 10) messages to a session are still pending, the next run past the threshold sends nothing: it marks them `not-cleared`, logs a raise, and writes an item for System > Health: `<s> stayed idle on <pr> with changes requested after <n> automatic message(s); its track's manager checks whether a re-review is due and tells it what to do next`.
    Later runs on that cause write the item again and send nothing, until a clearing rule settles the raise.
  - **Clearing.**
    At the start of each run, before any session is watched, each pending message and open raise of `review-finding` becomes `ended` when its session is no longer live, or `cleared` when its ticket (as last read, by its lowercased ref) is closed, out of `review`, or no longer has changes requested.
    A ticket the clerk never read leaves it as it is.
    A new head with changes still requested does not clear.
  - **Restart.**
    A worker past the threshold on a qualifying `api-error` is restarted with its own conversation: `SessionService.restart` kills its tmux session and starts it again with `claude --resume <id>` under `sessions.lock`, after checking that the registry record is still the run the scan saw and that its activity record is still the `stop-failure` of the same run of failures (else `not-gone` or `not-stalled`, and nothing is killed).
    An error in those checks or in the kill returns `kill-failed`, and a runtime that no longer resolves or cannot prepare the session returns `prepare-failed`, both with nothing killed or started; an error after the kill returns `tmux-failed`.
    It throws only from the sessions lock, taking it or releasing it; the watchdog logs such an error as a `not-cleared` restart, since a release error can follow a kill.
    It waits up to 5 seconds for tmux to drop the session (else `kill-failed`, and nothing starts), then runs the restore's start steps.
    The worktree, branch, transcript, registry record, activity folder and `failures.json` stay.
    The command comes from `SessionRestore.resumeStart`, with its launch-record and conversation checks; only the prompt differs: `Klyro: your last turn ended on <what>, and 3 automatic retries did not get past it, so Klyro restarted this session with its conversation. Processes you started before are gone. Check your branch, your pull request and its checks, then carry on where you stopped, and check what already ran before you repeat it.`
    (`<what>` is the error word's fixed text; no Claude Code error text).
    Steps, the first that applies: an open api-error raise is written again; a failure that does not qualify is recorded only; a restart already logged for this run of failures (the entry's `head`, the run's start) is marked `not-cleared` and raised; `stopAfter` restarts of the session in the log raise; `autoFix` off adds nothing; `capPerHour` messages and restarts of the session in the last 60 minutes wait; a typed line on the screen raises the `unsent-prompt` item instead; a refused restart command, `kill-failed`, `prepare-failed` (noted as `<s>: Klyro could not prepare it for a restart (<message>)`), `tmux-failed` or another error raises.
    A held lock is tried again next run.
    Every restart after a successful kill is logged (`pending`, or `not-cleared` when the start failed).
    The two raises write `<s> stalled on <what> after its automatic retries, and Klyro has restarted it <n> time(s) in the last 7 days; its track's manager decides what it does next, and asks you if it needs you` (with `count`) or `<s> stalled on <what> after its automatic retries, and Klyro could not restart it; its track's manager decides what it does next, and asks you if it needs you`.
    At the start of each run, a `pending` restart or open api-error raise becomes `ended` when its session is no longer live, or `cleared` when the session's activity has no failure or a failure in another run; a session with no activity leaves it.
  - **Compaction.**
    An `idle` worker past the threshold on an `unclassified` stall, whatever its health mark, whose last 15 non-blank screen rows match `COMPACT_ASK` (`run /compact`, `context low` or `until auto-compact`, case ignored) gets one `/compact` through `SessionService.compact`, with its checks (see "Reports"), so it is Klyro's own and does not end away mode.
    Only with `watchdog.autoFix` on, once per idle spell (the activity's `since`), and while the session's `message` and `restart` fix entries in the last 60 minutes are under `capPerHour`, a count the api-error restart shares.
    A refused or failed compaction is noted (`<s>: not compacted (<reason>)`), logged nothing, and tried again next run.
    Only a successful compaction skips that run's health mark.
    A manager is never compacted by the watchdog.
    At the start of each run, a `pending` compaction becomes `ended` when its session is no longer live, or `cleared` once the session's activity `since` differs from its `head`.
  - **Waits.**
    A worker's recorded wait (see "Session watch") gets one fixed line through `SessionService.send`, only once the wait has `stoppedAt` and no `sentAt`, and only when the screen, read with styles right before `sentAt` is written, can be read and shows no typed line (otherwise nothing is sent or written, and a later run or call tries again).
    `sentAt` is written before the send and cleared again when the send fails.
    A **`ci`** wait fires in the clerk's session watch for an `idle` worker when its ticket's PR head (as last read) is the wait's `head` and that head's checks were read as `success`, or as `failure` on a draft, on a PR the clerk blocks from merging (several tickets, another base), or once `ci-failed` went out for it (not while the clerk holds it for a macOS re-run) (`checks-done:<pr>:<head>` in `sent`), and are not read as pending now: `Klyro: the checks on <pr> finished. Carry on with your ticket's next step.`
    A read of the head's checks as pending (a job re-run on the same head) deletes `checks-done:<pr>:<head>`, so they are done again only once the re-run finished.
    One finish of a head's checks gets one ci line per session: the line records that finish's `checks-done` time under `checks-told:<session>:<pr>:<head>` in `sent`, and a later ci wait of the same session on the same head gets no line until the checks finish again (it is then a stopped wait that is not due, so the worker-idle event goes out as for any such wait).
    A **`ticket`** wait fires when the ticket it names was read as done or closed: `Klyro: <ticket>, which you waited for, is done or closed. Carry on with your ticket's next step.`
    Until then its worker gets no nudge and no `worker-idle` event, and the stall watchdog leaves it alone, while the clerk still reads that ticket as `working`, `review` or `held` (findings on the worker's own PR in `review` still reach it).
    A record from an earlier run that says the ticket is `new` or `ready`, or that is missing, ends the sleep only once a run read its track (for a missing one, every track), since the worker may have read the ticket after the clerk did; after 4 hours (`TICKET_SLEEP_MS`) it is reported like any idle worker, so a wait that nothing ends, such as one on a parked ticket or a removed track, does not stay silent.
    A **`decision`** wait fires when its decision is no longer open: ``Klyro: the decision <id>, which you waited for, is answered or withdrawn. If your manager has not told you what follows, ask with `klyro worker ask`; then carry on with your ticket's next step.``
    It never holds the answer: the manager gets `decision-answered`, checks it and tells the worker, and that message ends the wait first when it comes before the clerk's run.
    While the decision is open its worker is left alone as for a `ticket` wait, for at most 12 hours (`DECISION_SLEEP_MS`, the default of `klyro decision wait`); after that, or when the decision cannot be read, it is reported like any idle worker.
    A **`review`** wait fires there when the PR has changes requested and a review is newer than the wait (`reviewSeen`'s `markAt`, or its newest writer change request's `reviewAt`, later than the wait's `at`): `Klyro: <pr> has a review that asks for changes. Carry on with your ticket's next step.`
    A failed send notes `<session>: carry-on not sent (<message>)`; `--dry-run` lists `would tell <session> to carry on (<on>)`.
    A worker that got a line or a nudge in a run gets no session event, no Inbox item and no review-finding message or report from the watchdog in that run.
    A **`compact`** wait fires from `klyro session resume-wait <session> <at>` (started by SessionStart with source `compact`; it refuses an `<at>` that is not whole milliseconds and a session that is not a worker): it waits 5 seconds, and sends `Klyro: the compaction is done. Carry on with your ticket's next step.` only while the wait still has that `at`, `stoppedAt`, `compactedAt` and no `sentAt`, and no prompt was recorded after `compactedAt`.
    No model runs for any of them: each is one fixed line with Klyro-made refs, sent at most once per wait.
  - **`stall` event.**
    A worker past the threshold on `review-finding` or `unsent-prompt` gets one `stall` event to its manager: once per session and PR head (`stall:review-finding:<session>:<head>` in `sent`), and not at all when the clerk's own `review-stuck` already named that head; once per idle episode for an unsent line (`stall:unsent-prompt:<session>:<since>`).
    Its detail says whether Klyro sent a message, and never holds typed text.
    A failed write goes to the outbox with a note.
    Reports are not fixes: they have no cap or stop rule, since the session watch already raises an idle worker.
  - **Fix log.**
    `clerk.json`'s `stallFixes` keeps each message, report and raise: `at`, `session`, `track`, `ticket`, `pr` and `head` (none for an unsent line), `cause`, `action` (`message`, `report`, `raise`, `restart`), `what` (a fixed text), `outcome` (`pending`, `cleared`, `not-cleared`, `raised`, `ended`, `reported`), `outcomeAt` and, on a raise, `count`.
    A compaction is logged with the existing values: `cause: "unclassified"`, `action: "message"`, `head` the idle spell's activity `since`, and `what` `typed /compact into <s>`.
    Settled entries older than 7 days go, and at most 100 stay; an open entry (a `pending` message or a `raised` raise) stays until the watchdog settles it, so pruning never restarts the stop rule.
    System > Health gets the last 100 and shows them under "Automatic fixes", one row per stall (see "Web UI", **Health**).
  - **Dry run.**
    `--dry-run` sends, appends and logs nothing, changes no outcome, and lists `would send …`, `would restart …`, `would compact <s>` and `would tell the manager …` lines.
- **Threshold.**
  Nothing happens before a cause has stood `watchdog.thresholdMinutes` (15, from 5 to 240) since the run that first saw it; the clerk runs every 10 minutes, so an action lands up to one period later.
- **State.**
  `clerk.json`'s `watchdog` map holds one entry per stalled session (`session:<name>`) and per short track (`track:<track>`), lowercased: `cause`, `ownerOnly`, `track`, `session`, `role`, `ticket`, `activitySince` (the activity's `since` last classified), `since` (the run that made the entry; every threshold counts from it), `head` (the API error run's start, the briefable refs of a short track, or a worker's PR head), `fixes` (on a review-finding entry, the session's automatic messages still pending, counted each run) and `lastFixAt`, `raisedAt`, `decision` (only on an entry an older Klyro wrote) and `health`.
  `stallFixes` is the fix log (see **Automatic fixes**).
  A new cause or `head` makes a new entry; the same cause and `head` keep its times.
  The entry of a session that is no longer stalled, or no longer listed, is deleted, and so is its Inbox item.
  Each ticket in `tickets` also keeps its open PR as last read (`pull`: the PR, its head, whether it is approved at that head, whether changes were requested).
- **The Inbox item.**
  A fixed text per cause, with the session name and its minutes and no screen text, under `stall:<cause>:<session>` in `escalated` with `kind: "stall"`.
  A worker's `permission-prompt`, `review-finding` and `api-error` items are its manager's to clear: their keys start with `manager:`, and they show in System > Health only, as does a manager's `ready-short` item.
  A worker that could not be restarted because a line is typed in its prompt stays an Inbox item, since only the owner can send or clear that line.
  It replaces the session watch's item for that session, and shows with Peek and Open terminal only, while the session's state and its start still match.
- **Waiting tickets.**
  The runner reads the watchdog's `worker` entries to name a ready ticket held behind a ticket whose worker has stalled (see "Claim"): one `overlap` event to the waiting ticket's manager per stall.
  A waiting ticket gets no Inbox item of its own: the stall clears, is restarted or escalates by itself, and the stalled session's own item, when it has one, ends with `; <n> ready tickets wait on it: <refs>` (at most 5 refs, then `; and <k> more`), joined with clerk.json on the session, cause and start.
- **Health issue.**
  An `unclassified` stall is marked once, at the threshold, with the session's activity state then (`health`); no screen text is stored.
  The `stalls` doctor check reads no screen.
  It counts these and the entries under a `manager:` key (sessions, and the clerk's own `review-stuck` PRs), whose line is their stored text.
  It is `ok` with no such entry, and otherwise warns with `<n> stalled: ` and up to 5 of them, the clerk's own first, then `; and <k> more`.
  A session is one line, `<session>: <role> on <ticket or track>, stalled <m> min, no known cause` (`stallLine`), with no screen text.
  The Inbox shows the same line as one item per stalled manager, never for a worker, with Peek and Open terminal, in place of the `stalls` check's item.
- **`ready-short` nudge.**
  Keeping the floor is the manager's work, so the owner is never asked whether to brief.
  The tickets that count are the briefable ones no open decision names in its `ticket`: one that waits for the owner's answer is not the manager's to brief yet.
  Once the condition has stood the threshold and the track's manager has been `idle` for the threshold too, the clerk writes one `ready-low` event that names up to 5 of them (refs only, no titles) and logs a `report` in `stallFixes`.
  It writes another only once such a ticket is there that the entry does not hold; fewer tickets are nothing new.
  When the manager is `idle` for the threshold again after that, an item under `manager:stall:ready-short:<session>` shows in System > Health, never in the Inbox, for as long as it stays so, also on a run that could not read the track.
  A manager that does not even read the event is stalled like any other (`unclassified`).
  A failed write is noted and tried again next run; decisions that cannot be read change nothing that run.
  The question an older Klyro recorded on the track's entry is withdrawn while it is open.
  With `--dry-run` it writes nothing and lists what it would.
- **Token cost.**
  The watchdog runs no model.
  Its one message to a worker is fixed text, sent once per PR head within `capPerHour`, and stops after `stopAfter` messages that did not clear.

### Signals

A **signal** says what slows work down, looked for across all tracks: which ticket it is about, its number, since when, and whether it got worse.
After a clerk run, plain code (`src/pipeline/signals.ts`) finds them in the clerk's own state and the tracks it just read, and keeps them in `signals.json`.
The pass makes no model call and no GitHub call, writes no event, and tells nobody: only System > Health shows signals (see "Web UI", **Health**), and nothing acts on one.

The thresholds are constants, with no setting:

| Kind | Number | Raised at | Worse at each further |
| --- | --- | --- | --- |
| `approved-not-merged` | full hours since a clerk run first saw the ticket's open pull request approved, and not merging, without a break | 3 | 6 |
| `conflicted-often` | different head commits of the ticket's open pull request that had a merge conflict | 3 | 2 |
| `holds-up-many` | open tickets that wait on an open ticket, directly or through a chain, over all tracks; tickets on a paused, closed or unregistered track do not count as waiting | 3, once it has been 3 or more for 24 hours | 3 |
| `many-review-rounds` | different reviews that asked for changes on the ticket's open pull request; a review that still stands after a push counts once, and one the clerk does not know does not count | 5 | 3 |

- **What it counts.**
  `conflicted-often` and `many-review-rounds` count the keys of the events the clerk sent (`conflicts` and `changes-requested`), which it forgets after 30 days.
  `approved-not-merged` counts time, also time in which the clerk did not run.
  The approval can be older than the first run that saw it, so its sentence says "at least" that many hours.
- **When `approved-not-merged` counts a pull request.**
  It is the open pull request the clerk follows for the ticket, its reviews let it merge, and the run ended without merging it.
  Its checks are green, or it is no draft and either no check ever reported, or its checks are pending while GitHub's merge state is `blocked`, as with a required check that never reports.
  It does not wait for the owner: a ticket the clerk holds for a merge answer does not count, whatever else is wrong with its pull request, and neither does one whose merge question is open, answered with a hold or without the signature it needs, or could not be posted.
  A held ticket's pull request counts only when the owner's go-ahead was there and the merge did not go through.
- **Why it did not merge.**
  `why` is one code of a fixed list, set by the clerk where it stopped, from what the run had read by then; nothing is read to find a better one, and nothing merges, waits or asks differently because of it.
  The first that applies is taken: `draft` (it is a draft), `closes-several` (it does not close exactly one ticket), `other-base` (it does not go into the default branch), `conflicts`, `quality-gate` (it has not passed), `scenario` (it has not passed), `checks` (a check it needs has not reported), `merge-state` (GitHub has not said whether it can merge), `blocked` (GitHub's merge state does not allow the merge), `settling` (its settle time is not over), `ships-none` (its brief says that it ships nothing), `unread` (the scenario, the brief, the file list or the pull request's text could not be read) and `refused` (the merge failed, or its gate record could not be saved).
  Each run writes the present code; a new code alone neither starts the time over nor makes the signal worse.
- **Identity.**
  A signal is one per kind and ticket, and per pull request for the kinds about one, compared without case.
- **Start.**
  `since` is the first run that saw the number at its threshold, and `raisedAt` the run that raised the signal: the same run, except for the two kinds that wait on record and do not show until then: `holds-up-many`, for its 24 hours, and `approved-not-merged`, whose `since` is the first run that saw the cause, at 0 hours.
- **Worse.**
  `level` is the number that raised it.
  Once the number reaches `level` plus the step, `level` becomes that number and `worseAt` that run's time.
  Any other change of the number changes only `count`.
  When the computer's clock went back, the hours of `approved-not-merged` are never below 0, nor below `level` once it is raised.
- **End.**
  A signal about a pull request is removed when its number is below the threshold (for `approved-not-merged`, when a run read the ticket and does not count its pull request), its ticket closed, the ticket has another open pull request or none, or its track is paused, closed or no longer registered.
  A `holds-up-many` signal is removed only when its number is below 3 or its ticket closed, so it also stands for a ticket on a paused track or on no track.
  A cause that comes back is a new signal.
- **What a run did not read changes nothing.**
  A signal about a pull request stays as it is when its track was not read fresh, or when the run skipped its ticket under the budget guard or failed to follow it; a pause or an unregistered track still ends it.
  The number of `holds-up-many` changes only on a run that read every registered track fresh, but a run that read the blocker's own track and found it closed removes the signal.
  A run that cannot reach GitHub, and a dry run, leave the file as it is.

### Quality gate

No PR merges on a track with `quality_gate` on until its head passed Klyro's own security gate, code review and its tests' proof, each recorded on the PR.
GitHub's external AI reviewer still reviews too; this does not replace it.

A pull request on the triage's record (see "Self-improvement loop") passes the security and the code review by the same code and rules.
`klyro check scan` and `klyro check report --kind security|review` then take `--change <change>`, with `owner/repo#n` or the pull request's link, in place of a worktree and a ticket.
The option is for the triage session and the owner only: every other session is refused before anything is read.
It is refused together with `--dir`, `--ticket` or `--base`, and for a proof or a scenario, which Klyro does not ask of a triage pull request.
One that is not on record is refused before any request to GitHub: the record counts, never the label.
Then the pull request is read fresh, never from the clerk's cached read, and refused when it is not open (a draft is) or no longer goes into the default branch, since results measured against another branch would stay on its head after a change back.
The clerk does nothing with the two results yet.

- **Scan (code only).**
  `klyro check scan`, run in the worker's worktree, scans what the branch changes since its merge-base with the base branch: gitleaks over those commits (secrets; their values are never stored), osv-scanner over the lockfiles the diff touches (known-vulnerable dependencies), cve-lite over the JavaScript and Python ones among them (see **CVE Lite** below), and semgrep (`qualityGate.semgrepConfig`, default `p/default`, metrics off) over the changed files, keeping findings on changed lines and a `partial-parse` finding for each file it read only in part (see **Record** below).
  Klyro's own code then looks for the values of the secret store (see **Stored secrets** below).
  Each scanner runs through the Runner with a timeout.
  The scan accepts only a worktree of Klyro's own clone (see **Git** below).
  With `--change` it reads no worktree: it scans the head GitHub names against the branch the pull request goes into, and everything after that is the same code.
  Results share one shape (tool, rule, severity, file, line, message) and are kept in `checks/<owner>__<repo>/<head>.json`.
  The record covers exactly the commit it names, the worktree's `HEAD` when the scan starts, as GitHub has it (see **Checked copy** below).
  So the commit must be pushed first; a commit GitHub does not have is refused with that hint.
  A worktree with tracked changes that are not committed is refused too, since they would be left out without a word.
  A diff over 128 MB, counted as text, where images count about double, is refused, not scanned in part.
  A scanner that is not installed or fails is recorded so, never as a pass.
  `klyro doctor` warns which are missing, with install hints.
- **Stored secrets.**
  gitleaks knows the formats of common keys, not what the owner stored.
  So the scan also opens [the secret store](#the-secret-store) itself, outside the sandbox, and compares its values in memory with what the pull request adds.
  Its result has the tool `secret-store`, which is no program to install and no choice in `qualityGate.requiredScanners`.
  With no name in the store it is `skipped`, and nothing is decrypted.
  - **What is read.**
    Every commit from the merge-base to the head, from the checked copy: the lines it adds (of a merge, those new against every parent), binary files as text, the paths it adds or changes, and the commit object with its message, author and committer.
    So a value that a later commit took out is still found.
    A commit over 128 MB, counted as for the whole diff, is not read in part.
  - **The forms.**
    A value as it is, as JSON or a URL or a form writes it, in base64 (both alphabets, inside a longer text, and wrapped over lines) and in hex (`src/secret-store/forms.ts`).
    When a value holds a private key in PEM form, as it is or escaped by JSON, the key's base64 body is looked for too, whatever the value's name: on one line, wrapped as in a PEM file, or with the line ends that JSON escapes.
    A match counts as the value's, in the form `base64`.
  - **A hit** is a critical finding with the rule `stored-value:<name>`, one per secret and file.
    It names the form and the commit, never the value.
    A path that holds a value is shown as `(file name)`, and a hit in the commit object has the file `(commit message)`.
  - **An error** is a store that cannot be listed or opened, or a commit that cannot be read or is over the limit.
    It never counts as a pass.
    The other commits are still read.
  - **The other tools' texts.**
    Before anything is recorded, printed or cut to a length, every text of every tool's result that holds a value is replaced whole by "left out: it holds a stored secret".
    An error that ends the scan is checked too.
  - **Clearing it.**
    No entry of a findings file settles it.
    The owner revokes the secret where it was made, and replaces it with `klyro secret set` or removes it; the next scan of the same head then finds nothing.
    Neither a later commit nor a rewritten branch takes the value back.
    Klyro cannot tell whether the old value was revoked.
  - **A whole history.**
    `klyro secret search <owner/repo>` looks for the values with the same code in every commit that a branch, a tag or a pull request's head on GitHub reaches, and in the message of each annotated tag.
    So it finds a key that was committed before it was stored, or before there was a scan.
    Only the owner starts it, and it changes and records nothing.
    It names the secret, the file, the form and the commit or tag, one line per secret and file, and says to replace the key at its provider first.
    A commit or tag that cannot be read is named, ten at most and then their number, and so is a tag that names a tree or a file, which is not read; the search then says that it is not complete.
    It exits 0 only when everything was read and nothing was found.
    It does not look at issues, comments, releases, the wiki, logs of Actions, names of branches and tags, submodules or files in Git LFS, and its last line says so.
    A commit that no ref of GitHub reaches any more is not found either.
    A long history takes long, about a minute for some thousand commits, since each needs a few calls of git one after another; there is no limit on the whole, a terminal shows the count, and Ctrl-C ends it with nothing to clean up.
- **CVE Lite.**
  `cve-lite` (OWASP's CVE Lite CLI, `cve-lite-cli`) adds npm's own advisories, CVEs that OSV does not list yet, and a fix command where it changes the found package itself.
  It is optional: `qualityGate.requiredScanners` does not hold it by default.
  It scans each changed `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `poetry.lock`, `Pipfile.lock` and `requirements.txt`, one after another, at most 20 of them and 10 minutes for all together.
  Klyro takes version 1.51.0 or newer.
  An incomplete scan is an error, never a pass: a gap the tool reports, no package read, or output that does not parse, whose error names the version.
  Requirements files are copied without the comments they start with: these can hold the command that made the file, and the tool would read every file that command names, outside the sandbox and wherever it is, to plan a fix.
  So a finding in a `requirements.txt` has no fix command.
  A JavaScript lockfile whose workspaces can name a folder outside its own is an error, since the tool would read the manifests there.
  Of `pnpm-workspace.yaml` the tool gets only the plain entries of `packages`, written anew.
  One lockfile that fails makes the whole tool an error.
  All severities are recorded, and a package known to be malicious (a `MAL-` id) is critical whatever its label.
  - *One vulnerability, one finding.*
    Where osv-scanner reports the same lockfile, package and version with an id or alias in common, only osv-scanner's finding stays, with its rule, the higher severity of the two, and the fix command, where there is one, in its message.
    The detail of `cve-lite` says how many were left out.
    Klyro prints a fix command only when it is made of the npm, pnpm, yarn or bun commands that add or update dependencies, in the forms the tool writes, with names and versions from the registry: nothing a shell can read as something else, no command that runs a package, no address, git source or file as a package, and no npm alias, which reads as one package and installs another.
    It shows one only when it changes the finding's own package, by its registry name, and no other: the tool can also name a parent that brings the package in, and whoever wrote the lockfile chose that name.
    It shows none without a version, such as `npm update a`: that takes what the lockfile calls `a`, which can be an alias of another package.
    So a finding in a package that only another one brings in mostly has no fix command.
    It leaves out one of more than 200 characters, because a cut one can name another package.
    A finding of which the tool could load only the id gets none, since nothing says that the package's fix command covers it.
    It never runs a fix command, and never starts the tool with an option that changes files or opens a pull request.
  - *What it sends out.*
    The names and versions of every package in the lockfile, private ones included, go to OSV (`api.osv.dev`), and for npm also to `registry.npmjs.org`.
    For requirements files, names go to PyPI (`pypi.org`).
    CVE ids go to FIRST (`api.first.org`).
    The feed of early CVEs is downloaded from `raw.githubusercontent.com`.
    The owner decides this by installing the tool.
- **SBOM.**
  When a pull request changes, adds or deletes a lockfile that `cve-lite` reads, outside `node_modules`, `klyro check scan` also makes an SBOM (the list of a repo's packages, with versions and licences) of the merge-base and one of the head.
  Plain code does it (`src/quality/sbom.ts`), as the scan's last step: the scan is saved, its lines are printed and its exit code is set before it starts, so no failure of an SBOM changes the gate.
  No model runs.
  The scan prints one line per commit, with the number of lockfiles and packages, what could not be read and why, and what is left out; with `--json` it prints none of them.
  Without `cve-lite`, or with a version Klyro does not take, there is no SBOM and one line says so.
  - *What is kept.*
    One file per commit, `sboms/<owner>__<repo>/<commit>.json` in the state folder, for the owner only.
    It has an entry for every lockfile of the commit that the tool reads, not only the changed ones, each with its packages (name, version, purl and, when known, licence) and the tool's CycloneDX and SPDX documents, or with the problem why there are none.
    Both formats are kept, since one run makes both, so there is no setting for it.
    Vulnerabilities and what the tool says of its advisory database are taken out of the documents: a list from an empty database would read as "none known".
    An entry with packages is not made again while the tool's version stays the same, and a run that fails never replaces it; after a run that failed with a newer version it names the version that made it.
    The step `daily/sbom` removes old files (*Old files* below).
  - *Licences.*
    They come from the lockfile, through the SPDX document.
    Only `package-lock.json` and `npm-shrinkwrap.json` of version 2 or 3 record them; Klyro asks no registry for the others.
  - *What it does not cover.*
    The record and both documents name the lockfiles of other languages in the commit, and `bun.lockb`, as left out: at most 200 of them, and the number of the rest.
    When the tool calls its own run partial, the entry holds its reasons.
    A lockfile with no package is a problem, not an empty SBOM.
  - *What it sends out.*
    A JavaScript lockfile is read offline, against an empty advisory database made for the run, and nothing is sent.
    The tool reads a Python lockfile only online, so Klyro reads one only when the pull request changes it.
    Its names and versions then go to the hosts **CVE Lite** names above, for the merge-base also those from before the change.
    Any other Python lockfile has a problem that says so.
    `NO_UPDATE_NOTIFIER` keeps the tool from asking npm for updates.
  - *Limits.*
    At most 20 lockfiles per commit; a commit with more gets no SBOM.
    Both commits together have five minutes, the head first; a git step that runs is not cut.
    A lockfile that is not reached in time is a problem, and a commit that is not started gets no record.
    A document over 32 MB is a problem of its lockfile, and a record over 64 MB is not stored.
  - *Other people's text.*
    The tool gets the same folder, copied files and environment as in a scan (see **Checked copy** and **Scanner settings** below), and Klyro reads only regular files in the run's own output folder.
    A lockfile whose documents hold a value of the secret store is kept only as a problem, a path that holds one is `(file name)`, and the finished record is checked once more before it is written.
    When the store cannot be opened, no SBOM is made.
    User name and password are taken out of every address, percent-encoded ones included.
    Everything else is kept as the tool wrote it, so whatever shows it escapes and cuts it.
  - *The list in the pull request.*
    `klyro check report --kind security` compares the two SBOMs of the scan and writes what differs into its block of the PR body, after the open problems and before the findings: per changed lockfile the packages added, removed and changed, with their versions and, where known, licences (`src/quality/sbom-changes.ts`).
    Plain code does it, and no model runs.
    A package is known by the type of its purl and its name, and its versions on each side are a set, so an upgrade and a downgrade both count as changed.
    A changed package shows both licences when they differ; a licence that changes while the versions stay the same is not listed.
    Only lockfiles that differ between the two commits are compared, since the two records can come from different versions of the tool.
    The list names each changed lockfile that was not compared, with its problem, each changed one that the tool does not read, and each that it read only in part, and says when a path is withheld.
    It says `no package changes` only when nothing of this applies.
    It shows at most 30 packages per line, 10 lockfiles and 8,000 characters, and says how many more there are or that it is cut.
    A pull request that changes no lockfile the tool reads, a head without a scan and a withheld report get no list and no line about one.
    When an SBOM is missing or does not parse, or the list cannot be made, one fixed line says so.
    The command prints why it could not be made, did not pass the check for stored secrets or had no room in the body, without a text of a record.
    The list never changes the result of the gate: no failure in making it stops the report, sets another state or adds an open problem.
    Every text of a record stands in a code span, cut, without backticks, comment marks and hidden characters, and an @name in it notifies nobody.
    Before the list goes in, everything that differs, what the limits cut included, is checked for stored secrets by itself; when that check refuses, a fixed line stands in place of the whole list.
    A body that would be over 65,000 characters with the list gets a fixed line instead, and not even that where GitHub would refuse the body for it.
  - *The default branch.*
    The last step of the hourly `klyro daily`, `daily/sbom` (`src/quality/sbom-default.ts`), keeps an SBOM of the current code of each repo's default branch, for every repo with a folder below `sboms/`, so once a scan made one for it.
    No merge waits for it, and no model runs.
    It fetches Klyro's copy of the repo, asks GitHub for the default branch, and makes the SBOM of the newest commit when a lockfile differs from the last commit it made one of, one that the tool leaves out included, or when git cannot compare the two.
    A making that gave no record, or one with a problem that can pass, is made again after 24 hours, and at once for a newer commit that changes a lockfile.
    `default.json` in the repo's folder says when the step last looked, the branch, the newest commit it saw, the commit of the current SBOM and the last making that left something out.
  - *Python on the default branch.*
    The step never reads a Python lockfile online.
    It takes over the entry of a stored record in which a scan read the same content at the same path, after another check for stored secrets, and otherwise the lockfile has a problem that says why it was not read.
    An entry that is taken over names, in its two documents, the commit it was made from.
  - *Limits of the step.*
    It starts no further repo once ten minutes have passed; the next run starts with the repo it looked at longest ago.
    One SBOM has five minutes, as in a scan, a fetch five, and the wait for a copy that is in use one.
    It runs under `sbom-default.lock`; a second run does nothing.
    Without `cve-lite`, with a version Klyro does not take or without a secret store that opens, it fetches and makes nothing and says why.
    The trouble of one repo is in the step's one line, and neither stops the others nor fails the step.
  - *Old files.*
    The step then removes the records, and what a killed write left of one, that are more than 30 days old by their modification time.
    The default branch's current record stays, and while there is none, the newest that parses.
    It removes nothing else and follows no link; a folder whose `default.json` does not parse, or whose files name another repo or none, is left alone and named.
    There is no setting: a scan makes a removed one again.
  - *The download.*
    System > SBOMs in the web app offers the current record of each repo's default branch, one file per lockfile and format (see "Web UI").
- **Scanner settings.**
  What a scan looks for comes from the repo and Klyro's config.
  Variables the scanners read their own settings from (`GITLEAKS_*`, `OSV_*`, `SEMGREP_*`) are removed before a scanner starts, since some replace the rules or drop findings and the record would not show it.
  `SEMGREP_APP_TOKEN` stays: it is the owner's sign-in, which `qualityGate.semgrepConfig` may need.
  It is removed too when `SEMGREP_URL` or `SEMGREP_APP_URL` names another server, since semgrep would then send it to semgrep.dev; rules from such a server are not supported.
  cve-lite also reads settings from the folder it scans, from the user's home and from the package managers' variables.
  So it gets an empty home and a new cache folder, and of the caller's environment only `PATH`, `TMPDIR`, `VOLTA_HOME`, the language and time zone, and the variables for proxies and certificates: no setting of a package manager and no token, though a proxy's address can hold its own sign-in.
  A pull request that adds or changes a scanner's config or ignore file, `.cve-lite/config.json` and `.cve-lite/baseline*.json` in any folder included, gets a high `scanner-config` finding.
  For the other scanners, `PATH` and the rest of the caller's environment are accepted: they decide which programs run, as for every other Klyro command.
- **Checked copy.**
  A worker's sandbox can write its clone's objects, shallow list and commit-graph, and its worktree's index and files.
  With them it can make git show other content, or leave commits out, under the same sha, hide an edited file from `git status` (skip-worktree, assume-unchanged), or add a scanner config or ignore file the scan's diff never shows.
  So `klyro check scan` and `klyro check report` read commits only from Klyro's own copy of the repo: a bare repo in `<state>/checked/<owner>/<repo>.git`, which no worker's sandbox can write, filled only by fetching from the repo's GitHub URL (every branch into `origin/*`, plus the commits named).
  git computes the id of every object it fetches, so the copy holds each commit as GitHub has it.
  `klyro secret search` uses the same copy, and fetches the tags into `refs/klyro-history/tags/*` and the head of every pull request into `refs/klyro-history/pull/*` too, in one fetch of at most 30 minutes; they stay there.
  So the base of a scan is looked up only as `refs/remotes/origin/<branch>`: no such ref, and no commit id, can be named with `--base`.
  The scan takes the diff and gitleaks' history from the copy, and runs semgrep and osv-scanner in a new owner-only folder holding the commit's files, written by `git checkout-index` from a private index with no attributes applied (the commit's `.gitattributes` files are left out of that index, so on any git version they neither drop a file nor change one), removed after the scan.
  cve-lite never starts in those files: for each lockfile it gets another owner-only folder beside them, with a copy of the lockfile and of the manifests it needs (`package.json` files and `pnpm-workspace.yaml`, or `pyproject.toml`, `Pipfile` and, for `requirements.txt`, the `*.txt` and `*.in` files), regular files only and never links.
  So no `.npmrc`, `.yarnrc`, `.yarnrc.yml` or `.cve-lite` folder of the pull request reaches it.
  The report reads its history from the copy too; a reviewed head that a rebase left behind and GitHub no longer has makes it ask for that review again.
  The copy's first fetch costs one clone; later ones fetch what is new.
  A copy stays, one per scanned repo, about the size of Klyro's clone of it (which the disk check does not count either); deleting `<state>/checked` is safe, since the next scan or report fetches again.
  Every scan writes the commit's whole tree, as a checkout would.
  The scenario report still reads the worktree's own files and status, since the scenario ran on them.
  Chosen over separate checks of the clone (its shallow list, its commit-graph, index flags, untracked scanner files): those leave forged objects, which git reads without checking their ids, and one source the worker cannot write closes all of them.
- **Git.**
  `klyro check` runs outside the sandbox, and a worker can write the git config of any checkout it makes.
  So, without `--change`, `klyro check scan` and every `klyro check report` run only in a worktree of Klyro's own clone, whose config, attributes and hooks a worker cannot write; any other folder, `--dir` included, is refused, and so is a clone whose config sets an unexpected key.
  With `--change` they run git only in the checked copy, never in the current folder.
  Every git call Klyro makes on its clone reads a commit's own content, also where the clone holds a replacement for it (`refs/replace/`, which a worker can write).
  No git call there starts a hook, fsmonitor, filter or diff driver, and fetches go to the repo's own GitHub URL over HTTPS with gh's sign-in.
  Scanners start git themselves: gitleaks' scan gets the checked copy, with the same config and limits through its environment and attributes read from an empty tree (`GIT_ATTR_SOURCE`; the copy has no work tree and no `HEAD` commit, so a git without it reads none either), so `.gitattributes` cannot hide a file from it.
  semgrep and osv-scanner read only files, and their git finds no repo.
  Filters are off, so a file a filter such as Git LFS changes can look uncommitted until `git status` runs again; the error says so.
- **Reviews (model).**
  The worker starts two plugin helpers on Opus with only Read, Grep and Glob (no shell, since they read text others wrote), `klyro-security-reviewer` and `klyro-code-reviewer`.
  Each gets only a file holding the diff and a file holding the brief, and the code reviewer also a file holding the [approved plan](#after-publishing) when the ticket has one; both treat all repo and issue text as data.
  The worker writes the diff in a folder of its own session under the temp folder, which other workers share, and the brief with `klyro brief show <ticket> --save`: run outside the sandbox, it writes what it would print to `handoff/<session>/brief-<owner>-<repo>-<n>.md` in Klyro's state folder and prints the path.
  It removes the copies it saved before first, so a refused or failed save leaves no old brief there.
  The folder is that of the session `KLYRO_SESSION` names, which must match the session name pattern and be in `sessions.json` with `KLYRO_REF` as its ticket or track; otherwise `--save` refuses.
  A worker's record, not only `KLYRO_ROLE`, makes the command refuse a brief changed after its review.
  The command line gives only the ticket, never a path, and a worker's sandbox cannot write in `handoff/`, so nothing there is a link a session planted.
  The variables are the session's own word, as for every command it runs: a session that sets both to another session's values could write a ticket's brief into that session's folder, which the threat model accepts, since it trusts sessions.
  `klyro session stop` removes the session's handoff folder, and the janitor removes one left behind.
  Security checks authn and authz, injection, secrets, input validation, SSRF, deserialization, crypto, permissions, dependency changes, sensitive logging and the brief's security notes.
  Code review hunts correctness bugs and checks that each `## Acceptance` item has a test that fails without the change, flagging weak tests.
  For a triage pull request, the triage starts the same two helpers.
  It writes the brief itself, since there is no ticket, in its own folder beside the diff, and also gives the absolute path of its clone, checked out at the head the diff ends at, since its session runs in the folder above.
  A fresh helper of the same type then verifies each finding; only confirmed and plausible ones are kept.
- **Record.**
  `klyro check report --kind security|review --file <findings.json>` validates the file: every finding has a disposition, `fixed` (with a commit in the head), `declined` (with a reason), `deferred` (with a reason and a follow-up `issue`: a GitHub issue's number or, for a ticket on Linear, the id of another issue of the ticket's own team, such as `ABC-12`; the report refuses an id that does not fit the ticket, and a title or reason that would close that issue when the PR merges or link the PR to it, before it reads or writes anything on the code host; with `--change` only the number of a GitHub issue fits, not the pull request's own, and a finding whose title or reason would close an issue when the pull request merges is refused) or, only and always for a gitleaks finding, `rotated` (with where the secret was revoked).
  A gitleaks finding that is no secret has no disposition, on purpose: no session may clear one in the report.
  Once the track's manager confirmed that the value is no secret (for a triage pull request, a fresh security reviewer), the worker rewords the line, squashes the branch once, pushes it with a lease, names that and the old commit in the pull request and runs the gate again.
  It never squashes while the scan has a `secret-store` finding or error, or another gitleaks finding that may be a secret.
  The owner accepts what this leaves open (decision `gitleaks-squash-risk`): a session can judge wrongly, and a real secret then stays unrevoked until the owner notices the old commit named in the pull request.
  The alternative they turned down was to sign for each false hit.
  It writes the findings into the PR body's `## Security and review` section, between Klyro's markers (text in a block that would open or close an HTML comment is taken out, so no finding, path or scanner output can forge a marker), and sets the `klyro/security` or `klyro/review` commit status on the head: success only when all is settled and, for security, the head was scanned from the PR's merge-base with its base branch (or earlier) on a clean worktree, no high or critical scanner finding is unrecorded, no scanner in `qualityGate.requiredScanners` (default `gitleaks`) is missing, and the `secret-store` result has no finding and is no error, whatever that setting says.
  While it has or is one, the status, the block in the body and the check run hold one fixed text and nothing else of the report (no finding, name, path or commit, and no annotation), since the pull request can be public and the secret still works; `klyro check scan` shows the rest.
  The security block also lists the packages the pull request adds, removes and changes (see **SBOM** above).
  A findings file with an entry of the tool `secret-store` or the file `(file name)` is refused.
  An optional scanner that is missing is written in the status and the body as a gap.
  A diff that changes a scanner's config or ignore file, or adds a `gitleaks:allow` or `nosemgrep` suppression, is itself a high finding that needs a disposition.
  A scanner whose output is missing or names files it could not scan counts as failed; the status says which file, why, and what to do.
  semgrep gives each rule 180 seconds per file (`--timeout 180`; its own 5 seconds fails large files on a busy machine), within the run's 10 minutes, and gives up on a file after one rule ran out of time (`--timeout-threshold 1`), since that already fails the scan.
  A file semgrep read only in part (a `PartialParsing` warning: its parser does not know a syntax in it) still counts as scanned, but becomes one high `partial-parse` finding for that file, on changed lines or not, which needs a disposition like any other.
  The lines semgrep names are not all it may have missed, and a changed line can put the error on another line, so whoever settles it reads all the PR's changes to the file for what the scan would have caught.
  A partial parse of a file semgrep does not name fails the scan.
  This does not cover code semgrep's parser misreads without reporting an error; the security review is the check there.
  Sessions never set these statuses by hand: the guard refuses `gh api …/statuses/` and the same call through curl, wget or httpie.
  `klyro check report --kind proof --file <result.json>` records a `klyro prove` result as the `klyro/proof` status instead; see Proof.
  Every report first checks Klyro's markers in the PR body: one that is duplicated, unpaired, out of order, outside the `## Security and review` section, or that overlaps another kind's block makes the report refuse, write nothing and set no status, naming the marker; the PR body must be edited by hand before reporting again.
  With `--change`, the report compares no worktree's `HEAD`; just before it writes, it reads the pull request again and writes nothing when its head moved, its base branch changed or it is no longer open.
- **The file it reads.**
  `klyro check report` runs outside a worker's sandbox as the owner, so it refuses a `--file` whose real path lies under a path the session deny lists keep from reading (the credential paths, those a variable named among them, Klyro's secrets and its config folder; `src/sessions/protected-paths.ts` holds the one list both use, each path also by its real path, compared without letter case on macOS), and anything but a regular file with one link of at most 1 MiB.
  It reads the file once, through a handle opened without following a symlink, and refuses it unless every folder above it is a real folder, the same one before and after the open, the file opened is the regular file it checked before the open (on Linux, the path the handle names is that real path) and its real path still names that file after the open; `klyro worker report` shares these steps (`src/sessions/safe-read.ts`).
  No error it prints quotes the file's content: a parse error says `not valid JSON` with at most the position, and a schema error names the field and the rule, and only counts keys the schema does not allow.
- **Risk.**
  `--kind review` also reads the ticket's brief, for every ticket: a brief that cannot be read, a brief someone other than the owner last edited, and a body with no brief that someone other than the owner last edited (a brief someone removed, or an issue someone else opened) make it refuse, write nothing and set no status.
  When the brief says `risk: medium` or `risk: high`, `klyro/review` fails with an open problem until the PR body has a `## Rollback` section with text: a level 2 heading named Rollback (any case), with at least one non-blank line before the next level 1 or 2 heading, read outside code fences, HTML comments, `<script>`, `<style>`, `<pre>` and `<textarea>` blocks and Klyro's own quality section; a setext heading ends it.
  The problem is fixed text and the level, never text from the brief or the body.
  `--kind security` never reads the brief.
  With `--change` there is no ticket, so no brief is read and no `## Rollback` section is asked for.
- **Proof (code only).**
  `klyro prove --base origin/<branch> --out <file>` shows that the PR's tests depend on its change.
  It runs the repo's test command in the worker's worktree, twice, or three times when the head's run times out on a busy machine: at the PR's head, where it must pass and change no tracked file, then with every changed file that is neither a test nor a changelog entry put back to the merge base and the changed test files kept at the head, where it must fail (a timeout counts as failing, except on a busy machine, below).
  The command, the test globs (`isTestPath` without them) and a timeout (1 to 60 minutes, default 10) come from `.klyro/proof.json`, read at the merge base, so a PR cannot change the rules it is checked by.
  Beside its test globs, `tests`, the file takes an optional `notTests`: 1 to 200 globs of files that are no tests although `tests` matches them.
  It needs `tests`, and a file it takes out is treated as one that `tests` does not match.
  It is a list, so that each entry can stand on a line of its own and pull requests that add entries seldom conflict.
  The proof is skipped, exit 0, when that file is missing at the merge base, when the PR adds or changes no test file, or when it changes only test files, also when the globs leave some of them out and `isTestPath` calls each of those a test (a changelog entry in `changes/` counts as neither a test nor a change to revert).
  It is a top-level command, not `klyro check prove`, because `klyro check *` runs outside the sandbox with the owner's sign-in and the test command is the PR's own code: `klyro prove` matches no excluded command and so runs inside the worker's Bash sandbox.
  It reads nothing in Klyro's config folder and writes nothing in its state folder.
  Proofs on one machine run one at a time, and each run waits for a busy machine to calm down.
  After its first checks `prove` takes the machine's turn, a lock file in the temp folder that all sandboxed sessions share (see "Data and state"), and gives it back when it ends.
  Proofs that wait stand in a line and go in the order they came.
  Each makes a file of its own beside the lock, whose name holds the time it came and then a uuid, looks at the folder once a second, and tries for the lock only when no live file stands before its own.
  It makes its file again under the same name when it is gone, and removes it when its wait ends.
  The holder of the lock and every waiter update their file's modification time every 10 seconds: a waiter takes over a lock, and passes over and removes a waiter's file, that stayed unchanged for 60 seconds.
  A file in the line that cannot be read or is no regular file of at most 1 KiB is ignored.
  A holder stops updating a lock that holds another token, or that is missing at two updates in a row.
  **A holder that keeps the turn.**
  The wait has no limit of its own while the lock changes hands.
  When one token stays in the lock for 60 minutes, counted from when the waiter first saw it, the first live waiter takes the lock over and runs beside its holder.
  The new token starts the 60 minutes of the others again, so at most one more proof starts in each 60 minutes.
  A waiter with n live files before its own acts too, n minutes later: it tries for the lock after n minutes with none, and takes over one held for 60 minutes and n more, so a file that is updated and never takes the turn holds nobody up for good.
  **A machine that slept.**
  When more than 30 seconds passed between two looks, or the clock went back, a waiter starts all these counts afresh, and it removes and takes over nothing when that much passed since its look began.
  **What it says.**
  `Waiting for another klyro prove on this machine to end: <n> ahead.`, again when the number changed, at most once in 5 minutes; `Its turn came after <n> minutes.` after a wait of at least a minute; and only `Another klyro prove has held the turn for 60 minutes; going on beside it.` when it passes a live holder.
  Nothing from another proof's file is printed.
  An older Klyro's `klyro prove` makes no file in the line and can go first.
  Before each run it also waits while the 1-minute load average is above 1.2 times the number of CPU cores, and says so in one line.
  Each load wait ends after 10 minutes, and then the proof goes on; it also goes on when the turn cannot be taken, its own file cannot be made or the load cannot be read, so neither is a gate.
  No wait counts towards the timeout or a run's seconds.
  **A timeout on a busy machine** says nothing about the change.
  A run that timed out was on a busy machine when the load wait before it gave up after its 10 minutes, or when the load average, read right after the run was stopped, is above the same limit; a load that cannot be read is not above it.
  At the head such a run is started once more: `prove` keeps its turn, says `Timed out while the machine was busy; running it once more when the load has fallen.`, waits for the load, and checks that HEAD did not move and that no tracked file differs from it (untracked files are allowed, since a test run leaves some); when that check fails it runs nothing more and ends with an error that names what differs.
  The second run has the full timeout, and only it goes into the result.
  When it passes or fails with an exit code, that counts.
  When it times out too, only the wait before it decides: after a wait that saw the load at or below the limit it is a failed head, whatever the load at its end, so a change that hangs and loads the machine cannot hide behind the load; after a wait that gave up or could not read the load, the proof could not be made.
  Without the change a run is never started again, since the stopped one can have left files half written: when it timed out on a busy machine, it is no proof, and the proof could not be made.
  So a proof has at most three runs, and a run that fails with an exit code counts at once, whatever the load.
  **A proof that could not be made** restores the worktree and removes its journal as at any other end (when the restore fails it keeps the journal and exits with 1), prints `Could not prove now: <command> timed out at the head while the machine was busy (load average <n> on <cores> cores). This says nothing about the change; run klyro prove again later.`, or `without the change` in place of `at the head`, with the last load average it read above the limit and the end of the run's output, and exits with 75.
  It writes no result file and removes one that an earlier proof left at `--out`, so nothing can be reported and `klyro/proof` stays as it is on that head.
  Where the load is not read (`KLYRO_PROVE_TURN=held`, as in CI and in a proof inside a proof) or cannot be read, a timeout counts at once.
  After the first waits it checks again that HEAD did not move and the worktree is clean, and the second load wait comes before the checks that precede the revert.
  The test command runs with `KLYRO_PROVE_TURN=held`, and a `klyro prove` started with it neither queues nor waits.
  It starts only on a clean worktree, refuses when the revert would overwrite or delete a file HEAD does not track, unlinks only files, and puts everything back from HEAD afterwards.
  A journal in the worktree's git folder names the files it changed and the test command's process group: on SIGINT, SIGTERM or SIGHUP it stops the group and restores at once; after a run that was killed, the next `klyro prove` or `klyro prove --restore` kills the recorded group and restores from the journal.
  The journal exists during the waits too.
  While a journal is in a worker's worktree, the guard refuses the worker's file edits inside the worktree and git commands that change the worktree, the index or HEAD (`commit`, `add`, `checkout`, `stash`, `reset`, `rebase` and the like): while prove runs, an edit would stop it or be overwritten by the restore, and a commit could record the reverted files; after a run that was stopped, it asks for `klyro prove --restore` first.
  Like the rest of the guard it is a seatbelt: a shell redirect is not caught.
  The worker records the result with `klyro check report --kind proof`.
  It re-reads the base, the merge base, the settings and the changed files from Klyro's checked copy, and takes only the run results on the worker's word.
  It sets the `klyro/proof` status: success for proved or skipped, failure otherwise.
  **In this repo's CI.**
  On every pull request of Klyro's own repo, the CI job `proof` (`./zuke proveInCi`) makes a proof too: it fetches the head commit and the base's full history, runs `klyro prove` on that commit in a worktree of its own with `KLYRO_PROVE_TURN=held`, writes the outcome to the job's summary, and keeps the result file as the artifact `klyro-proof` for 7 days.
  The job passes with any outcome and fails only when there is no usable result file.
  It has no secret and a read-only token.
  It sets no status: how its result becomes `klyro/proof` is in the item "Proof made in CI".
- **The clerk** counts a status only when the owner's login set it.
  With `github.checksApp.id` set to the numeric id of the owner's own Klyro GitHub App, it also reads that App's check runs on the head (its first 10 suites there, the latest 20 runs of each; when GitHub counts more suites or runs than that, no quality context passes, since an unread run could be newer).
  The setting refuses GitHub Actions' App id, 15368, whose runs any workflow in a PR can create.
  The App's private key, and any token made from it, must never be reachable from a workflow that a PR's own branch can change: never an Actions secret (repository, organization or environment) that a `pull_request` or `push` workflow can read, since a worker's PR could edit that workflow, or a script it runs, to post passing runs.
  Only Klyro on the owner's machine, outside every session's sandbox, holds it (see "Checks App" below); setting `github.checksApp.id` is the owner's statement that the key is kept that way, and the setting needs a passkey to change.
  For each of `klyro/security`, `klyro/review` and `klyro/proof`, the run with that name from that App with the highest id decides alone, whatever order GitHub returns them in: it passes only `completed` with conclusion `success`, and the owner's status for that context is then not read, so a failing, neutral or unfinished run holds the PR even beside an owner success status.
  Runs from GitHub Actions or any other App, from a suite GitHub names no App for, or on another commit than the head never count; with the setting null (the default), no run counts and only statuses do.
  The stall watchdog reads the App's decisive `klyro/review` run, completed without success, as changes requested, except when the read was cut.
  `klyro/scenario` is read from its status only.
  The clerk tells the manager once per head with `quality-gate-missing` while CI is green and a status has not passed, but only once the worker is not running or has ended its turn, or the head has waited 20 minutes, so a push the worker is still checking wakes no one.
- **Proof: the changed tests first.**
  `.klyro/proof.json` takes an optional `changedTests`: a command of 1 to 20 words that are not empty, read at the merge base like the rest.
  `klyro prove` adds the paths of the changed test files as its last arguments, without a shell.
  With it, everything in the item "Proof (code only)" holds, except the number and order of the runs and the points this item names; without it, nothing in this item applies.
  **The files** are the changed tests that exist at the head (added or modified), in git's order.
  They are not run by themselves when there are more than 100 of them, when one of their paths starts with `-` (a program could read it as an option), or when a file to revert is named `package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml` or `yarn.lock` in any folder: this command installs nothing, so the old code would run on the head's dependencies and could fail for that alone.
  Then the runs are those of "Proof (code only)".
  **The runs.**
  First the whole test command at the head, the wait for the load and the check for changed tracked files, as there.
  Then the changed tests run at the head.
  This shows that their command works: one that is not installed or wrong would fail without the change too and count as proof.
  The command must also pass when it finds no test in the files (`--passWithNoTests` in Vitest).
  When the changed tests exit with another code than 0 there, `prove` says `The changed tests do not pass by themselves at the head; running every test without the change.` and does not run them without the change.
  When they time out there, nothing is reverted, since a stopped run can leave files half written, and the run is not started again: the proof could not be made, whatever the load.
  On a busy machine it says the line of "Proof (code only)" with this command; otherwise `Could not prove now: <command> timed out at the head after <n> min, though every test passed there. Nothing was reverted; see whether a changed test hangs when it runs without the others.`
  Either way it exits with 75 and leaves no result file.
  The check for changed tracked files follows once more, and a file that differs now is a failed head that names this command; then come the check for files in the way of the revert, and the revert.
  Without the change the changed tests run first: when they fail, the outcome is `proved` and nothing else runs.
  When they pass, or did not run, the whole test command runs, and it decides between `proved` and `not-proved`.
  Between the runs without the change nothing is restored or reverted, and `prove` does not wait for the load.
  Each run has the full timeout, and one without the change that times out follows "A timeout on a busy machine", where the wait that counts is the last one before it.
  A signal during any run, and a `klyro prove` that was killed, end as there.
  So a proof has at most five runs: the head's, once more after a timeout on a busy machine, the changed tests' two, and the whole command's without the change.
  **The result** keeps `version` 1.
  It repeats the setting in `changedTests` when it has runs, and `runs` holds `head`, `filesAtHead`, `filesReverted` and `reverted`, each only when that run was made.
  The outcome follows from the runs, and any other set of runs gives none:

  | head | filesAtHead | filesReverted | reverted | outcome |
  | --- | --- | --- | --- | --- |
  | failed or timed out | - | - | - | `head-failed` |
  | passed | - | - | - | `head-failed` (a tracked file changed) |
  | passed | passed or failed | - | - | `head-failed` (a tracked file changed) |
  | passed | passed | failed or timed out | - | `proved` |
  | passed | passed | passed | failed or timed out | `proved` |
  | passed | passed | passed | passed | `not-proved` |
  | passed | - or failed | - | failed or timed out | `proved` |
  | passed | - or failed | - | passed | `not-proved` |

  `klyro check report --kind proof` also refuses a result whose `changedTests` is not the one at the merge base, one with a run of the changed tests where git's files and the settings allow none, and one that ran every test without the change but not the changed tests at the head where they allow it.
  **The words.**
  The printed line, the status and the block in the PR's body name the command that gave the answer, `changedTests` without the paths.
  Where the changed tests ran, the block has a line `- Changed tests first:` with that command and the number of files, and its line of runs names each run in order.
  **Klyro's own repo** sets `changedTests` to Vitest with `--bail=1` and `--passWithNoTests`, and its target `proof` passes `--bail=1` too: a run stops at its first failure, so a failed head shows only that one, and CI's full check shows them all.
- **Checks App.**
  With `github.checksApp.id` set, `klyro check report --kind security|review|proof` posts its gate as a check run from that App instead of setting a commit status: named for the context (`klyro/security`, `klyro/review`, `klyro/proof`), on the head, completed with conclusion `success` or `failure`, linking the PR body's `## Security and review` section.
  Its title is the block's heading, its summary the block as the PR body gets it (cut to 65,000 bytes, ending with a line that says the rest is in the PR body), and security and review get one annotation per finding that names a line (critical and high as failure, medium as warning, low as notice).
  Over 50 annotations, the run is created in progress with the first 50 and the rest follow in batches of 50; only the last completes it, so a refused batch leaves it in progress, which the clerk reads as not passed.
  `--kind scenario` stays a status, since its gate reads a digest from the status description, and never reads the key.
  The App's private key has one fixed home, `<config>/github-app.pem`, inside the config folder every session's deny rules cover and the guard refuses (see "Session sandbox").
  Klyro reads it as a report signs in, and when `klyro doctor` runs its `checks app` check, which signs a JWT for `GET /app` and the installation reads and takes no token.
  It refuses a missing file or one swapped while it is read, a symlink, anything but a regular file, a file another user owns, one others can read or write (it says to run `chmod 600`), one with more than one hard link, one over 16 KiB, and anything but an RSA private key; its messages never quote the file.
  It signs a ten-minute JWT as the App (RS256), finds the App's installation on the PR's repo, and takes a token limited to that one repo and `checks: write`.
  The App is optional per repo: when GitHub says it is not installed on the PR's repo (404), the report says so and sets the owner's status, as with the setting null; the clerk reads that status for a head with no run from the App.
  The key, the JWT and any token stay in that process's memory, and are never printed, logged, cached or written.
  The report also refuses while `sessions.sandbox.enabled` is off or `sessions.sandbox.whenUnavailable` is `guard-only`, since sessions are then not kept from the key.
  Otherwise it fails closed: any of these refusals, and any other App call GitHub refuses (`GitHub refused the App sign-in (<status>): …` or `GitHub refused the check run (<status>): …`), exits non-zero before a passing result is posted, with no PR body write when the sign-in fails, and never falls back to a status.
  Every report creates a new run and never edits an older one; the newest run for a name decides, so a report on the same head supersedes the last.
  With the setting null nothing changes: every kind sets its status.
- **Proof made in CI.**
  `.klyro/proof.json` takes an optional `ci`, an object with one key, `artifact`: the name of the CI artifact that holds the result file, a letter or digit and then up to 99 letters, digits, `.`, `_` or `-`.
  It is read at the merge base like the rest, so a PR cannot turn its own proof off.
  With it, `klyro prove` decides its plan as in "Proof (code only)", restores an interrupted proof first, and still ends a skipped or invalid one at once with its result file.
  Where a run is needed, it starts no test, waits in no line, changes no file, writes no result and leaves one at `--out` as it is.
  It prints `This repo's proof is made in CI, so no test runs here. Take the result of the pull request's head from the artifact <name> of its CI run; use --here only when your manager says so.` and exits with 69.
  It runs as without `ci` with `--here`, for the time CI cannot make a proof, and with `KLYRO_PROVE_TURN=held`, which the CI job sets.
  `--restore` takes no `--here`.
  **How the result gets to the report.**
  The worker waits for the head's checks (`klyro worker waiting ci`), saves the artifact of the head's run (`klyro worker artifact`, which refuses a run of another commit, branch or fork), unpacks it in its sandbox and runs `klyro check report --kind proof` on the file.
  The report checks that file as one made on the machine: the head, the base, the merge base, the settings and the files must match git's own answers.
  The run results are taken on the worker's word as before.
  The CI job runs the PR's own code, so it adds no trust.
  Klyro's own repo sets `ci` to `klyro-proof`.
- **Checks App setup.**
  The owner sets the App up once:
  1. On GitHub, create a new GitHub App on your account.
     Clear "Webhook: Active".
     Give it the Repository permissions Checks: Read and write and Metadata: Read-only, and nothing else.
     Choose "Only on this account".
  2. Note the App ID, and generate a private key.
  3. Install the App on each track repo, with "Only select repositories".
  4. Run `install -m 600 <downloaded>.pem <config>/github-app.pem`, then delete the download.
  5. Run `klyro config set github.checksApp.id <id>`, or set it on the Settings page, which asks for the passkey.
  6. Run `klyro doctor`: `checks app` shows ok.
- **`checks app` check.**
  `klyro doctor` (and System > Health) checks the App, taking the first step that applies: a config it cannot read warns (`not checked`); no id and no key is ok (not set up, only the owner's own statuses count); a key in the config folder with no id warns, saying to set the id or move the key out; with the id set, the sandbox settings that refuse a report (`sessions.sandbox.enabled` off, `whenUnavailable` `guard-only`) fail with the report's own message before the key is read, and a key `readAppKey` refuses fails with its message (a missing key with an id set is `is missing or changed while it was read`).
  Then it reads `GET /app` as the App: a 401 fails (the App key was refused: check the id and that the key is one of the App's current private keys) and reads no installation; another refusal warns (`not checked`); an App without Checks: Read and write fails.
  Then each track repo's `GET /repos/{owner}/{repo}/installation`: suspended, or installed without Checks: Read and write fails, naming the repo; a refused read warns.
  Otherwise it is ok, naming the App's slug, its id and the track repos it is installed on; a repo it is not installed on (404) is no problem, since that repo keeps the owner's statuses, and the detail names it.
  It signs in only as the App, with a JWT, and takes no installation token.
  Answers are kept in `<cache>/checks-app.json` for 6 hours, and 30 minutes after a failed read; the file is dropped when the id or the key file (its inode, size, mtime or ctime) changes, and a repo no track works in is dropped from it.
  The file holds only ids, the slug, booleans, states, times and cleaned error lines: the check never stores or prints the key, the JWT or a token.
- **New heads.**
  A push leaves the statuses on the old head.
  The worker, or the triage for its own pull request, scans again and reports again.
  The reviewers run again only when a commit since the reviewed head (merged base-branch commits aside; a merge counts by its conflict resolution) deletes a test or changes a file that is not a test, other than a named fix commit touching only its findings' files.
  After a rebase, the PR's files whose content changed since the reviewed head need review; `klyro check report` checks this from git and says which commit needs review.
  They then read only that change.
- **Token cost** (AGENTS.md "Token cost").
  Threshold: the reviewers run only for a PR head whose non-test change no helper has read, never on a timer; the scans and every check around them are code.
  Cost report: each PR records what each review found and what became of it in its `## Security and review` section; the helpers' spend is part of the worker's session, or of the triage's for a triage pull request, and the scorecard's "Token cost" section shows it per helper type.
  Stop rule: it is not a scheduled step, so it ends with the PR; the owner turns it off for a track with `quality_gate`.
  For the triage's pull requests it ends with the triage (see "Self-improvement loop").

### Scenario before merge

On a track with `scenario_before_merge` on, a PR whose brief has a `## Scenario` merges only once that scenario passed on the PR's exact head.
With the switch off, the clerk does not read the brief and nothing changes.

- **Run (model).**
  The worker starts a fresh helper that sees only the scenario and the branch.
  The helper runs each step in the worktree and reports what it saw.
- **Record (code).**
  `klyro check report --kind scenario --file <result.json>` validates the result (the head it ran on, and each step as `passed`, `failed` or `not-run` with what was seen).
  It refuses a result from another head than the PR's, a folder that is not in a worktree of Klyro's clone (it runs git there outside the sandbox, and a worker can write any other checkout's git config), a worktree with changes or untracked files or with a file git is told not to look at on disk (skip-worktree or assume-unchanged), fewer entries than the scenario has numbered steps, a scenario without numbered steps, and a brief without a scenario or last edited by someone other than the owner.
  It writes the steps into the PR body's `## Security and review` section and sets the `klyro/scenario` commit status on the head: success only when every step passed.
  The status names a short hash of the scenario's text.
- **The clerk (code)** reads the brief from the issue, never from the worker, once the PR is green.
  It counts the status only when the owner's login set it and its hash matches the scenario as it stands, so a scenario edited after the run must run again.
  While nothing is missing on a head, it keeps the scenario's hash in `clerk.json` instead of reading the brief on every run, and checks the hash against that run's read of the brief right before it asks for a merge and right before it merges.
- **No scenario.**
  A brief without a `## Scenario` needs nothing: the PR merges as it would with the switch off.
  If the scenario was taken out after a failed run, the same command clears the failed status on that head.
  A ticket with no brief, one whose brief does not parse, or one whose issue someone other than the owner last edited waits, since whether it has a scenario is then unknown.
  A brief GitHub did not return is read again on the next run, and nothing merges until it is.
- **New heads.**
  Every push needs a new run with a new helper, test-only pushes too.
- **Events.**
  The manager gets `scenario-missing` once per head and cause, under the same conditions as `quality-gate-missing`, and only once the quality gate passed, since the worker runs the scenario after it.
  A scenario that ran and failed is a failed check on the PR, so it arrives as `ci-failed`; turning the switch off later does not clear it, a new push does.
- **Token cost** (AGENTS.md "Token cost").
  Threshold: one helper run per pushed head that is to merge, never on a timer; the worker runs it last, after the review fixes.
  Cost report: each PR records every step and its result; the helper's spend is part of the worker's session, and the scorecard's "Token cost" section shows it per helper type.
  Stop rule: it ends with the PR, and the owner turns it off with the switch.

### Per-track switches

Stored on the track and editable in the Settings view.

| Switch | Default | Effect |
| --- | --- | --- |
| `auto_merge` | `false` | Merge green and approved PRs without asking. |
| `require_signature` | `true` | An "ask me first" answer needs a passkey signature. |
| `scenario_before_merge` | `false` | Run the brief's scenario before the PR counts as ready, and merge only once it passed on the PR's head (see "Scenario before merge"). |
| `require_brief_review` | `true` | The runner claims a ready ticket only when its brief passes the write checks and its review marker matches the brief as it stands. Turn it off for a track whose tickets were readied before brief review existed. |
| `paused` | `false` | The runner claims nothing on this track. |
| `ready_floor` | `2` | The clerk wakes the manager when fewer startable tickets remain, unless every ticket of the track is closed. |
| `quality_gate` | `true` | Merge only once `klyro/security`, `klyro/review` and `klyro/proof` passed on the PR's head: the owner's own status, or, with `github.checksApp.id` set, the newest check run from that App, which then decides alone (see "Quality gate"). |
| `hold_new_dependencies` | `true` | A PR that adds or changes a dependency waits for the owner's approval, even with `auto_merge` on. |

**Records of a skipped gate.**
Two of these switches let something go ahead that Klyro would otherwise ask about, and each time one does, Klyro records it.
A merge that asked nothing because `auto_merge` is on, and a merge on an answer or a `klyro ticket approve-merge` go-ahead without a passkey signature because `require_signature` is off, each leave one comment on the merged PR and a `gate-skipped` event.
Each "ask me first" answer taken unsigned because `require_signature` is off also leaves a `gate-skipped` event of its own when it is given, merge or not; its decision file shows it unsigned.
An answer to a merge question given on a page is signed once the Mac has a passkey, also with `require_signature` off (see "Step-up"), so it counts as signed and leaves neither.
A merge approved with the page's Approve merge button still leaves this record and its comment, although a passkey signed it: `clerk.json` keeps no signature the clerk could check.
The clerk stores a merge's record in `clerk.json` (`gateRecords`) before it calls GitHub, and does not merge when that save fails; it writes the event and the comment only once GitHub shows the PR merged at that head, so a lost reply or a stop leaves no silent merge and a merge that failed leaves no record.
A comment that cannot be posted is tried on each run for 30 days, then dropped with a note, as is the record of a track that is no longer registered.
A track with both switches at their defaults records nothing.
`hold_new_dependencies` off leaves no record of its own: the sensitive-path gate holds every PR that changes a dependency file, and for one that `gates.sensitiveExcept` names, the merge's record counts that file.
A `ships: none` result accepted under `gates.acceptResults` leaves its comment on the ticket, and its `gate-skipped` event, before the ticket closes (see "Gates").
An "ask me first" item a manager decided under `gates.messagePeople` or `gates.breakingChanges` leaves one `gate-skipped` event, written before the manager gets its go-ahead (see "Gates").
The texts are in `src/gates.ts`.

### Gates

Three of the switches decide whether Klyro asks the owner.
The config's `gates` section sets them for every track at once, along with six gates that are no track switches, `gates.acceptResults`, `gates.upheldFindings`, `gates.sensitiveExcept`, `gates.messagePeople`, `gates.breakingChanges` and `gates.folderTrust`:

| Gate | Default | What changing it does |
| --- | --- | --- |
| `gates.autoMerge` | `false` | On, green and approved PRs merge without asking. |
| `gates.holdNewDependencies` | `true` | Off, the merge question no longer names the dependencies a PR adds or changes. It skips no question while the sensitive-path gate holds every PR that changes a dependency file; for a file `gates.sensitiveExcept` names, it does. |
| `gates.requireSignature` | `true` | Off, an "ask me first" answer counts without a passkey signature. A folder-trust decision, a held review finding and a decision on a track that is not registered always need one. A merge question about a pull request of the triage follows `selfImprovement.requireSignature` alone. |
| `gates.acceptResults` | `ask` | At `auto`, the clerk accepts a `ships: none` result without asking when the conditions below hold. |
| `gates.upheldFindings` | `fix` | At `ask`, the clerk asks the owner about each finding the AI review keeps after a contest; at `fix` it has the worker fix it, as it does at both for one the worker marked as fixed (see "Held review findings"). Accepting one needs the owner's signature at both, so neither value is looser and none leaves a `gate-skipped` event. |
| `gates.sensitiveExcept` | `[]` | Files on the built-in sensitive list that these globs name no longer make the clerk ask. |
| `gates.messagePeople` | `ask` | At `decide`, a track's manager decides itself whether to message anyone other than the owner and Klyro sessions (`askFirst: "message-people"`). |
| `gates.breakingChanges` | `ask` | At `decide`, a track's manager decides itself whether to change a public contract in a way that breaks existing users (`askFirst: "breaking-changes"`). |
| `gates.folderTrust` | `[]` | The clerk trusts new worker folders of the repositories on this list without asking, when every folder check passes. |

- **Precedence.**
  For each gate a track uses its own switch when it stores one, then `gates.<name>`, then the default.
  So a track can be tighter or looser than `gates`.
  `klyro track set <ref> <name> default` removes the track's own value of any switch; only the exact word `default` does.
  `klyro track list --json` and `klyro track show --json` say in `gateSources` where each value comes from: `track`, `gates` (the config loosens it) or `default`.
  A config that cannot be read gives the defaults, so it never loosens a gate; `klyro doctor`'s config check fails with the reason.
  `TrackRegistry` (`src/tracks/registry.ts`) is the one place that applies this.
- **Accepting results.**
  `gates.acceptResults` holds for every track.
  At `auto`, the clerk accepts the result of a `ships: none` ticket in review without asking only when all of these hold: the checks it makes before it would ask pass (the owner last edited the brief, no PR is linked, the inbox is there, and there is a result from the owner's login); the brief was reviewed as it stands and has no `risk:` line; the result's acceptance list marks every item of the brief PASS; the owner never answered a question about this result; and Klyro did not accept this result before.
  Anything else asks as today, and when only the list fails, the question says why.
  Klyro does not read the result against the brief: a worker's report posts under the owner's login, so the list is the worker's own claim.
  The clerk first withdraws the ticket's open questions, and stops when one was answered meanwhile.
  It then posts the record as a comment on the ticket, and saves the `gate-skipped` event with its key in `clerk.json` in one write; only then does it close the ticket and move it to done.
  When the comment or the save fails, nothing closes and the next run tries again, so a save that fails after the comment was posted leaves a second, identical comment: a doubled record is better than an accept with none; when the close fails, the next run asks the owner.
  A question about a result whose record already says it was accepted (a failed close, or a ticket reopened since) says so, and that only the owner's answer counts.
  The key (`gate-skipped:acceptresults:<ticket>:<comment id>`) is never dropped, so a reopened ticket with the same result is asked about, however old; `clerk.json` keeps one short entry per result accepted this way.
- **Sensitive files that need no question.**
  `gates.sensitiveExcept` holds for every track and takes up to 200 entries: a glob relative to the repo's top folder, or `owner/repo:<glob>` for that repo only; case is ignored.
  It takes files off the built-in list (the defaults, the dependency files and Klyro's own extras, these only for an entry that starts with `klyro-sh/klyro:`); a file the owner's own `sensitivePaths` names always asks.
  It is read narrowly: a plain `*` or `**` matches no name that starts with a dot, so `.github/**` must be written out.
  For a PR in another repo than its ticket, a file must be excepted in each repo where it is sensitive.
  It removes only that one reason to ask: a PR still asks with `auto_merge` off, with the ask-before-merge label, for a changed dependency with `hold_new_dependencies` on, and when its file list reached GitHub's cap.
  While the ticket is held, a head the owner was already asked about still waits for that answer, whatever was loosened since.
  After a "Hold it" given while the ticket is held, it stays held until the owner sets it back to review, and meanwhile no head of its PR merges without their answer about that head: the clerk asks about a new, ready one, also with `auto_merge` on.
  A "Hold it" given while the ticket is back in review is about its own head only: once that head is ready, the clerk holds the ticket for it, whatever was loosened since.
  The question names only files still on the list.
  The record of a merge that asked nothing says how many excepted files it changes, without their names, which come from the PR.
  The list comes from the config, never from the PR.
- **Deciding instead of asking.**
  `gates.messagePeople` and `gates.breakingChanges` hold for every track, and only for a manager: a worker and a triage session still ask.
  `production`, `delete-data`, `loosen-access` and `trust-folder` always ask and have no gate, and `merge` stays with `gates.autoMerge`.
  A manager's steps do not change: it posts the decision with its `askFirst` value, and `klyro decision post` records it instead of asking only when all of these hold: the item's own gate is `decide`; the process is a manager session, and the decision names that session; the session's launch record names the same session, role, and config and state folders the command uses (a manager gets both folders as `KLYRO_CONFIG_DIR` and `KLYRO_STATE_DIR`, so one started before this existed keeps asking until it is started again); the decision's track is the manager's own and registered; and the decision has an `id` of its own under which nothing was ever posted, so a question the owner was asked keeps their answer.
  Anything else, a file that cannot be read included, posts it and asks as today.
  The decision is checked as a posted one is, but no decision file is written and no blind pick runs.
  Klyro appends a `gate-skipped` event to the track's log, with the session, the question and the recommended option, and only then prints `Not asked:`, which is the go-ahead for that option.
  The event ends in a key made from the item and a sha256 of the decision, so the same session posting the same decision again records nothing more.
  When the log cannot be read or written, the decision is posted and the owner is asked.
  Klyro records the decision; it does not check what the manager then does.
  The checks are for cooperative sessions, and the record shows the owner each use: they are a record and not a boundary.
  The guard accepts `klyro decision post` only on its own, as the whole command (see "Owner-only commands" in "Session sandbox").
- **Trusting worker folders.**
  `gates.folderTrust` holds for every track and takes up to 100 repositories, each `owner/repo` in lower case and listed once.
  The list comes only from the config: no track, ticket or session adds a repository.
  For a worker at the folder-trust prompt that was never asked about, the clerk goes in this order: (1) an active standing approval for its repository that covers the worker's runtime is used first, and recorded as `repo-trust-used`; (2) when the list holds the repository, and it has no standing-approval decision, or its latest one is an approval the owner signed that has run out, or an active one that does not cover the worker's runtime (it says nothing about that runtime, so the list holds beside it), the clerk records a `gate-skipped` event and answers the prompt, after every check of "Standing folder trust" (see "Session watch"); (3) in every other state (open, not validly signed, run out without a signed approval, answered `ask-each-time`, revoked, naming another repository) it asks for the folder, and notes the state it found.
  The list covers workers on Claude Code and on Codex CLI, and no other runtime.
  So the list never overrides the owner's own answer about a repository.
  The record comes before the key: the trust entry and the event go into `clerk.json` in one write, and when that write fails no key is sent and the owner is asked in the same run.
  There is one try for each session instance and folder; when the prompt is still open, the next run asks the owner.
  The next run also writes the event to the worker's track.
  A record can therefore name a use that did not happen, and a stop can write it twice: a record too many is better than none.
- **The triage's pull requests.**
  They are on no track, so no gate and no track's switch lets them merge without asking: only `selfImprovement.autoMerge` does, off by default (see "Triage pull requests" in "Pipeline").
  `gates.sensitiveExcept` and `gates.holdNewDependencies` hold for them too while it is on.
  It is signed as a gate is, and the Settings page and `klyro doctor`'s `gates` check name it as looser while it is on.
  While `updates.auto` is on and `updates.channel` is `branch`, it does nothing, and its help, the page's question before it is turned on and `klyro doctor` say so.
  In `klyro-sh/klyro` it holds only for changelog entries and `SPEC.md`, which the help and that question say too.
  `selfImprovement.requireSignature`, on by default, says in the same way whether an answer about one counts only signed: no track's switch and no gate changes that, and the key changes no other decision.
  It is signed as a gate is, and the Settings page and `klyro doctor` name it as looser while it is off.
  `selfImprovement.qualityGate`, on by default, says whether one needs a passed `klyro/security` and `klyro/review` on its head: no track's switch and no gate changes that, and the key changes no ticket's pull request.
  It is signed and named as looser in the same way.
  With `selfImprovement.autoMerge` on too, one in which nothing asks merges on GitHub's approval and checks alone; with `selfImprovement.requireSignature` off as well, only these are left between the triage session and the branch.
  The key's help and the page's question before it is turned off say both, and that nothing of Klyro then scans the pull request for a secret or reviews it.
- **Records.**
  A record of a skipped gate names what loosened it: `gates.<name>`, or the track's switch.
  A clerk run uses the gates as it read them at its start.
  When `requireSignature` turns off during a run, that run does not merge on an unsigned answer; the next run reads the gate again and records its source.
- **Only the owner changes a gate.**
  `klyro config set gates` and `gates.<name>` refuse in a Klyro session, and the guard refuses the call in every role (see "Owner-only commands" in "Session sandbox").
  Both refuse in the same way what decides a merge that asks nobody: `selfImprovement.autoMerge`, `selfImprovement.repo` and `selfImprovement` as a whole, `selfImprovement.requireSignature`, which lets an unsigned answer merge, `selfImprovement.qualityGate`, which lets one merge without a passed gate, `sensitivePaths`, `github.checksApp` and all under these two, `github` as a whole, and `updates.auto`, `updates.channel` and `updates` as a whole.
  The other keys of `selfImprovement`, `github` and `updates` stay allowed.
  On the page the gates are rows under Safety in Settings, `gates.sensitiveExcept` under Before a merge and the others under "What Klyro asks you first".
  A change needs a registered passkey and its signature over the exact change (see "Signed changes").
  With `remote.full` on, a phone signs any key under `gates.` with its own passkey, once the Mac has one (see "Remote signing").
- **What is loosened shows.**
  `klyro doctor`'s `gates` check, also in System > Health, names every gate that is looser than its default: each `gates.<name>` (those with no track switch last, `gates.upheldFindings` never, since neither of its values is looser, `gates.sensitiveExcept` and `gates.folderTrust` as their number of entries), then each track's own switches (one a track only inherits is not listed again), then how many decisions managers made without asking in the last 7 days, over the registered tracks, and each track whose event log cannot be read, then each PR whose record of a skipped gate waits for its comment.
  It is always `ok`, since the owner chose it, unless `tracks.json` or the clerk's state cannot be read.
  With a config that cannot be read it says that the global gates were not checked.
  On the Settings page a track's switch says without a press `looser than default, from gates.<name>` (the config loosens it) or `looser than default, set on this track` (the track's own switch does), and a `gates.<name>` row under Safety says `looser than default`.
- **Removing a track.**
  The page refuses (409) to remove a track that stores a gate of its own that is not looser than its default: removing the track and adding it again would drop that value.
  `klyro track remove` in the owner's terminal does it, and so does a "close" answer to the clerk's question about a finished track, which names the gate.

An older build refuses a config that holds `selfImprovement.autoMerge`, `selfImprovement.requireSignature`, `selfImprovement.qualityGate`, `gates`, or a gate it does not know such as `gates.acceptResults`, `gates.upheldFindings`, `gates.messagePeople`, `gates.breakingChanges` or `gates.folderTrust`, so remove the key, the section or that gate before going back to one.
A build from before `gates.messagePeople` and `gates.breakingChanges` does not restore a manager whose launch record holds the two folder variables: stop and start each manager after going back.
A build from before `repoTrust.runtimes` cannot read a standing approval that holds it (see "Decision inbox"): it answers no folder-trust prompt of that repository, and asks about none, until the decision's file is moved away or Klyro is updated again.
An older build also refuses a config that holds `sessions.track-author`: remove that section before going back to one.
A config that never set it holds none.

## Track Authoring

**Planned, not built,** except [The draft](#the-draft), [The checks before a review](#the-checks-before-a-review), [Tracker limits](#tracker-limits), the signature of [Approving a draft](#approving-a-draft), and [Draft states](#draft-states), which are built in `src/drafts/`.
The run of [Publishing a draft](#publishing-a-draft) is built too (`src/drafts/publish.ts`, klyro-sh/klyro#1015), with its record (klyro-sh/klyro#1032) and the texts of its issues (`src/drafts/issue-text.ts`, klyro-sh/klyro#1014), and `klyro draft publish` starts it (klyro-sh/klyro#704).
The routes to read, check, approve and send back a draft (see [API](#api), Drafts) and `klyro draft return` reach them (klyro-sh/klyro#842), and so does the page where the owner reads, approves or returns a draft (klyro-sh/klyro#816).
`klyro draft approve` prints what waits and leads to that page (klyro-sh/klyro#1012).
Nothing makes a draft yet.
Nothing else in this section works yet; klyro-sh/klyro#688 builds it.
Each ticket that builds a part removes this mark for that part.

Everything above starts at a parent issue that somebody wrote by hand.
Track Authoring adds the step before it: the owner tells Klyro what they want, works it out with an author session in a conversation, approves one exact revision of the result, and has Klyro publish it as an ordinary track.
The runner, the manager, the workers and the clerk then run it like any other track.
What stays out of v1 is under [Non-goals for v1](#non-goals-for-v1).

These rules hold across the whole section:

- No session, in any role, approves, publishes, returns or abandons a draft.
  Only the owner does.
- No track switch, gate or setting replaces the passkey signature of an approval.
- Repository text, issue text and skills are untrusted input to the author.
  None of them can loosen the guard, the sandbox or an approval.

| Ticket | Implements |
| --- | --- |
| klyro-sh/klyro#696 | [The draft](#the-draft), and the stored state in [Draft states](#draft-states) |
| klyro-sh/klyro#697 | [The checks before a review](#the-checks-before-a-review) and the move to `in-review` in [Draft states](#draft-states), the secret check that [Approving a draft](#approving-a-draft) and [Publishing a draft](#publishing-a-draft) rely on, and [Tracker limits](#tracker-limits) |
| klyro-sh/klyro#698 | The tracker calls that [Publishing a draft](#publishing-a-draft) makes: a parent issue and a "blocked by" link |
| klyro-sh/klyro#836 | The repositories a draft only reads, `references`, in [The draft](#the-draft), [The checks before a review](#the-checks-before-a-review) and [Tracker limits](#tracker-limits) |
| klyro-sh/klyro#699 | The role's name and its settings, in [The author role](#the-author-role) and [Roles](#roles) |
| klyro-sh/klyro#813 | What an author may read, write, run and reach, and the refusal to start without a sandbox, in [The author role](#the-author-role). Built |
| klyro-sh/klyro#1020 | The refusals of the command line and the guard, what an author is told at its start and when it asks, and the first `track-author` skill, in [The author role](#the-author-role). Built |
| klyro-sh/klyro#1161 | What an author's launch leaves out: the owner's and a repository's own setup, every tool but seven, and the reads of other sessions' files, in [The author role](#the-author-role). Built |
| klyro-sh/klyro#1162 | The trial of an author's command line, settings and deny rules on a real Claude Code, the macOS Keychain included, in [The author role](#the-author-role) |
| klyro-sh/klyro#811 | Starting, stopping, listing and restoring an author session, and its cost per role, in [The author role](#the-author-role) |
| klyro-sh/klyro#812 | The checkouts, the idle stop and the cost of each draft, in [The author role](#the-author-role) |
| klyro-sh/klyro#700 | [The conversation](#the-conversation), and `klyro author` and the draft commands that approve and publish nothing in [Authoring commands](#authoring-commands) |
| klyro-sh/klyro#702 | The playbook and skills the author works by, within [The author role](#the-author-role) and [The conversation](#the-conversation) |
| klyro-sh/klyro#703 | The signed approval in [Approving a draft](#approving-a-draft), and the moves to `approved` and, sent back, to `draft` in [Draft states](#draft-states), as a library |
| klyro-sh/klyro#842 | The routes to read, check, approve and return a draft (see [API](#api), Drafts), with `return` in [Authoring commands](#authoring-commands). Built |
| klyro-sh/klyro#816 | The page where the owner reads and approves or returns a draft, in [Approving a draft](#approving-a-draft). Built |
| klyro-sh/klyro#1012 | `klyro draft approve` in [Authoring commands](#authoring-commands). Built |
| klyro-sh/klyro#704 | [Publishing a draft](#publishing-a-draft) as the owner starts it, with `publish` in [Authoring commands](#authoring-commands). Built |
| klyro-sh/klyro#1032 | The record of publishing, its steps in order and the move to `published`, in [Draft states](#draft-states) and [Publishing a draft](#publishing-a-draft), as a library. Built |
| klyro-sh/klyro#1015 | The run that publishes by that record, and the plan it shows, in [Publishing a draft](#publishing-a-draft), as a library. Built |
| klyro-sh/klyro#1014 | The texts of the issues, in [Publishing a draft](#publishing-a-draft), finding and hashing the approved section, in [After publishing](#after-publishing), and the lengths in [Tracker limits](#tracker-limits). Built |
| klyro-sh/klyro#1193 | Who changed an approved section, the tickets Klyro published and the hashes approved after publishing, in [After publishing](#after-publishing), as a library. Built |
| klyro-sh/klyro#1194 | The runner's check of the section before it claims a ticket, the record of the owner's edit and the manager's event, in [After publishing](#after-publishing). Built |
| klyro-sh/klyro#1212 | The Inbox notice of the owner's edit, in [After publishing](#after-publishing). Built |
| klyro-sh/klyro#1195 | The signed approval of a changed section, in [After publishing](#after-publishing). Built |
| klyro-sh/klyro#706 | The approved plan for the reviewers and the manager's playbook, with `klyro brief show --plan`, in [After publishing](#after-publishing). Built |
| klyro-sh/klyro#1213 | Built: the mark on a follow-up ticket, in [After publishing](#after-publishing) |
| klyro-sh/klyro#707 | A real run through every heading, from [The conversation](#the-conversation) to [After publishing](#after-publishing) |

### The author role

`track-author` is a fourth session role beside manager, worker and triage.
It runs through the AI runtime interface (see "AI runtime").
Its settings (see "Roles") and its security policy are built; nothing can start such a session yet.

- **One session per draft,** in a folder of its own, with read-only checkouts that Klyro makes of the draft's repositories, those it changes and those it only reads.
- **Only repositories the owner named.**
  Klyro checks out a repository, from either list, only when the owner named or confirmed it, never only because a session wrote it into the draft: text the author read may steer it to name any private repository the owner can read.
  klyro-sh/klyro#700 lets the owner name and change them, and klyro-sh/klyro#812 checks them out.
- **Sandboxed, or not at all.**
  The author runs in the sandbox.
  It refuses to start on a runtime without `os-sandbox`, `file-deny-rules` or `pre-tool-hook`, on a machine where the sandbox cannot run, and while `sessions.sandbox.enabled` is off.
  `sessions.sandbox.whenUnavailable` does not change that.
  Each refusal names its cause.
- **What it reaches.**
  It has no sign-in to the tracker or the code host.
  `buildSecurityPolicy` in `src/sessions/sandbox.ts` gives it every deny rule every session gets, and:
  - *Folders:* its commands write only its own folder and what the runtime always allows, such as the temp folder.
    Neither the package caches nor `sessions.sandbox.writable` is added: those are for builds, and an author builds nothing.
  - *Hosts:* none, whatever `sessions.network.allow` says.
    Klyro makes its checkouts.
  - *Commands outside the sandbox:* none.
  - *Web tools and connectors:* none.
    The sandbox holds shell commands only, so the policy has a `reach` rule for the web and one for connectors ("Session sandbox"), which take away the runtime's own web tools and every MCP server.
    A runtime that cannot hold them refuses the policy.
  - *Refused commands* (`AUTHOR_DENY`): `gh`, `git credential`, `security`, `secret-tool`, and every top-level `klyro` command but `klyro recall`.
    `src/sessions/author-commands.ts` lists what an author may and may not run, and a test fails until a new command is in one of the two lists.
    `klyro friction` is refused too: its text reaches the triage, which can open a public issue from it.
    These patterns are a seatbelt: they match `klyro` by name, as `dist/bin.js` and behind `env`, with or without a variable, and another spelling, such as its path, `npx` or `sh -c`, gets past them.
    The sandbox still holds such a call.
    The command line and the guard refuse the same commands, as the next items say.
    klyro-sh/klyro#700 adds the author's own commands.
  - *The command line* ends every command but those in `AUTHOR_COMMANDS` with a refusal when `KLYRO_ROLE` is `track-author`, before the command reads or writes anything.
    It names the commands the author may run.
    `klyro hook` passes, because the runtime runs Klyro's hooks with the session's variables.
  - *The guard* refuses an author, before any rule for every role: a call of a command in `AUTHOR_REFUSED`, found as an owner-only call is (by name, by path or as `dist/bin.js`, behind variables and wrappers, and in quoted text, except in a plain `klyro recall`), and every `gh` call that starts a part of a command, also behind variables, `env` and a path, and in the text that `sh -c`, `bash -c`, `zsh -c` or `eval` runs.
    The credential tools are refused in every role, and an author's also in such a text.
    No text of a refusal sends an author to a command it may not run or to a manager.
  - *Both are seatbelts too.*
    A call that drops `KLYRO_ROLE` passes the command line, the guard fails open on Claude Code, and it does not see what a script file runs.
    The sandbox holds those.
  - *What it is told.*
    At its start the author gets the shared rules, its draft and the skill `track-author`, a short first version that klyro-sh/klyro#702 replaces with the playbook.
    It asks the owner in its conversation: the refusal of the question tool says so, and a last message that asks something ends its turn as usual.
  - *What its launch leaves out:* the owner's own setup of the runtime and that of a repository it reads, either of which could name a program that runs outside the sandbox, such as a hook or a local MCP server.
    `confinedRole` in `src/runtimes/capabilities.ts` is true for `track-author` alone, and a runtime that cannot start a confined session throws.
    On Claude Code the command line has `--tools Bash,Read,Edit,Write,Grep,Glob,Skill`, so that a tool a later version adds is not there, `--setting-sources ""` and `--strict-mcp-config`.
    Its settings have `disableClaudeAiConnectors`, `disableBundledSkills` and `claudeMdExcludes` with `**`, and the variable `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, which takes the credentials Claude Code recognizes out of the environment of the commands it starts.
    Settings that the machine's administrator manages still load, and the tool `EndConversation` stays.
    A restore takes a command line only when it is confined exactly as its role is (`confinedAsRole` in `src/sessions/launch-record.ts`).
  - *What it may not read,* beside what no session may: everything Klyro keeps directly below its state folder (`AUTHOR_CLOSED_STATE` in `src/sessions/sandbox.ts`), Klyro's clones and worktrees, the event files and the logs among it, and what Claude Code keeps of every session in `~/.claude`: `projects/`, `file-history/` and `history.jsonl` (`AUTHOR_CLOSED_HOME`).
    Of the state folder three stay open (`AUTHOR_OPEN_STATE`): `memory/`, which `klyro recall` reads, `role-plugin/`, from which the session loads its skills, and `authors/`, for the author's own folder (klyro-sh/klyro#811) and its checkouts (klyro-sh/klyro#812).
    What no list names is closed too: when an author's settings are built, `sessionSecurityPolicy` in `src/sessions/service.ts` reads what stands directly below the state folder, and each entry in no list gets a read rule for itself and one for everything in it.
    Lock files, the temporary files of an atomic write and doctor's probe come and go, so a regular file with such a name gets none.
    No author starts when that folder cannot be read, or when an entry in no list is a link or has a character in its name other than a letter, a digit, a dot, a dash or an underscore, since a rule might not close it; the refusal names it and says to move or rename it.
    An entry that no list names stays readable when it is first written while an author runs, until the author's next start: klyro-sh/klyro#811 decides whether a running author ends then.
    So the lists stay, and a test fails until a name that Klyro's code newly joins to the state folder is in one of them.
    An unknown entry that appears or goes between a start and a restore changes the settings, so the restore is refused and the owner starts the author again.
  - *What it can still read:* every other file of the owner's that no deny rule names, as every session can, and the temp folder, where other sessions leave files.
    What it learns there can reach a draft.
    klyro-sh/klyro#811 decides whether an author gets a temp folder of its own.
    The rules for transcripts name `~/.claude` only: klyro-sh/klyro#811 refuses a start when `CLAUDE_CONFIG_DIR` names another folder or `~/.claude` is a link.
  - *The macOS Keychain* is held by those deny patterns only, not by the sandbox: a script that asks it gets past them.
    An author does not start while the Keychain answers it: klyro-sh/klyro#1162 tries whether it does, and klyro-sh/klyro#811 closes it or checks it before each start.
  - *Not tried on a real Claude Code yet:* any of this; klyro-sh/klyro#1162 does.
- **What it never does.**
  It never starts or claims work, and never approves or publishes.
- **How many.**
  At most two authors run at once.
  They take no worker slot, so `max_working_sessions` does not count them.
- **What it costs.**
  It starts only when the owner starts or resumes a draft.
  Its cost shows per draft and per role.
  It stops when its draft is published or abandoned, and after an idle time that klyro-sh/klyro#812 sets.

### The draft

A draft is a typed artifact with a schema version.
It exists only in Klyro's state folder until it is published.

- **Markdown is an export, not the source.**
  When the owner edits a draft as a file, Klyro checks the result and saves it as a new revision; klyro-sh/klyro#700 sets the file's format.
- **Revisions.**
  Every change writes a new revision, which never changes afterwards.
  A revision has its author, time, a summary and a sha256 hash over its canonical JSON.
- **No lost change.**
  A change names the revision it was made on, and is refused when that is not the newest.
- **The files** are owner-only and written atomically under a lock.
  No session's file tools can read or change them: the author reaches its own draft only through Klyro's commands.
  The guard refuses a shell command that names their folder.
  [Data and state](#data-and-state) has the layout.
- **Every revision is kept,** up to 1,000 per draft.
  The next change is refused, and the message says to abandon the draft and start a new one.
- **Two lists of repositories.**
  `repositories` are the ones the track changes.
  `references` are the ones it only reads, such as the API of another service, a library or an older project: the owner needs no push access to one, no ticket may be for one, and `evidence` may point into one.
  `references` is required, and empty when there is none.
- **Limits.**
  A length is JavaScript's `string.length`.
  A refusal names the field and the rule, never the value.

| Field | Limit |
| --- | --- |
| `title`, of the draft and of a ticket | 1 to 200, one line |
| `objective` | 4,000 |
| `background`, `approach` | 20,000 each |
| `requirements` | 100, each an id and a text of 1 to 1,000 |
| `nonGoals`, `assumptions` | 50 each, of 1 to 1,000 |
| `repositories`, `references` | 20 in both together; none twice in any letter case, within one list or across both |
| `decisions` | 50, each with up to 10 alternatives; texts of 1 to 1,000 |
| `risks` | 50; the risk 1 to 1,000, its mitigation up to 1,000 |
| `openQuestions` | 50, of 1 to 1,000 |
| `evidence` | 100; the path 1 to 500, the note up to 500 |
| `tickets` | 100 |
| A ticket's `problem`, `outcome` | 8,000 and 4,000 |
| A ticket's `acceptance`, `outOfScope` | 30 of 1 to 1,000, and 20 of 1 to 500 |
| A ticket's `covers`, `dependsOn` | 100 and 99 ids |
| An id of a requirement or a ticket | a lowercase letter, then up to 39 lowercase letters, digits or dashes |
| All texts of one ticket, and all texts outside `tickets` | 20,000 and 40,000 |
| The whole content, as canonical JSON in UTF-8 | 1 MiB |
| A revision's summary, and the name of the session that wrote it | 1 to 200 and 1 to 120, one line each |

### Draft states

A draft is `draft`, `in-review`, `approved`, `published` or `abandoned`.
These are all the moves:

| From | To | Who or what makes it |
| --- | --- | --- |
| `draft` | `in-review` | The author or the owner asks for a review of the newest revision, and every one of [the checks before a review](#the-checks-before-a-review) ran on it and found no error. |
| `in-review` | `draft` | The owner sends it back with a reason of 1 to 4,000 characters, which is kept with the draft, or the author or the owner writes a new revision. |
| `in-review` | `approved` | The owner signs that revision. |
| `approved` | `draft` | The author or the owner writes a new revision. The old approval stays on record and no longer counts. |
| `approved` | `published` | Klyro, once every step of publishing is done. |
| `draft`, `in-review` or `approved` | `abandoned` | Only the owner. |

- Signing the same revision again works only after its approval stopped counting, for example because the passkey was replaced.
  The draft stays `approved`, and the new approval is added to the old one.
- `published` and `abandoned` are final.
- From the first recorded publishing step on, the draft takes no new revision.
  A record with no step in it counts as none, because nothing was opened: a new revision removes it, and publishing may begin again with another target.
- The owner may still abandon the draft while it is being published, until the step that registers its track is done: Klyro then lists the issues already created and closes none of them.
  What the step under way did is still recorded.
  After that step Klyro refuses and says to run publishing again, which has only its last steps left.
- A draft abandoned after that step was started and before it is recorded as done can leave a registered track.
  `klyro track remove` takes it away.
- Whether a published track is being worked on or finished is read from the tracker, and not stored in the draft.

### The checks before a review

Klyro checks the newest revision in plain code, with no model call (`src/drafts/check.ts`).
The result names the revision's hash, and the move to `in-review` is written only while that is still the newest revision's; otherwise Klyro says to ask again.
Results are not stored.
The check has three lists:

- **Errors** block the review.
- **Checks that could not run** block it too: a check that did not run is never taken for one that passed.
- **Warnings** block nothing: an empty `background`, `approach`, `nonGoals` or `risks`, a ticket with an empty `outOfScope`, a repository to change that no ticket is for, an id named twice in one `dependsOn` or `covers`, and `private-reference`, below.

Every rule runs, so the author sees all problems at once, always in this order.
A text of only whitespace counts as empty.

| | Rule | What it asks |
| --- | --- | --- |
| 1 | `required` | The draft has a title, an objective, and at least one requirement, one repository to change and one ticket. Each requirement has a text, and each ticket a title, a problem, an outcome and at least one acceptance item. |
| 2 | `unique-id` | No two requirements share an id, and no two tickets do. |
| 3 | `unknown-id` | Each id in `dependsOn` is a ticket of the draft, and each in `covers` a requirement of it. |
| 4 | `cycle` | No ticket depends on itself, directly or through others. The message holds one cycle for each group of such tickets. It waits while two tickets share an id. |
| 5 | `repository` | Each ticket's repository is one the draft changes, not one it only reads. |
| 6 | `access` | The owner's sign-in may push to each repository to change, and may read each reference. When the code host does not say, the check could not run. |
| 7 | `acceptance` | Each acceptance item passes the rule `klyro brief write` applies. |
| 8 | `coverage` | Each ticket covers a requirement, and each requirement is covered by a ticket. |
| 9 | `open-question` | No open question is marked as blocking. |
| 10 | `tracker-limit` | The draft keeps to [Tracker limits](#tracker-limits). |
| 11 | `secret` | No string of the content holds a secret. |

- **A private reference** (`private-reference`).
  The published issues and pull requests could carry the name or the code of a repository that not everybody can see.
  So Klyro warns about each reference the owner can read that is private, or whose visibility the code host does not say, while at least one repository to change is public or of unknown visibility.
  GitHub's `internal` counts as private.
  The code host is asked about the visibility of the repositories to change only when there is such a reference.
  A private reference's name or code can still reach a public issue or pull request after the warning.
  The owner reads the whole revision before signing it, and accepts this by signing.
- **The secret check** (`src/drafts/secret-check.ts`) runs `gitleaks` over every string of the content, ids and paths included, whatever `qualityGate.requiredScanners` says.
  The texts go in on standard input, never on a command line or in a file.
  gitleaks runs in an empty folder in Klyro's state folder (`run/`, see [Data and state](#data-and-state)) and without its own variables, and an inline allow comment counts for nothing, so no setting turns it off.
- **Nothing is skipped unseen.**
  gitleaks leaves out input that looks like a binary file, so a line of Klyro's own comes first.
  A made-up token of Klyro's own comes last, and a run that does not report it could not run.
  Each character outside ASCII goes in as `?`, which keeps every text short enough that gitleaks never cuts its input inside one.
- **When gitleaks is missing,** runs over 60 seconds, fails or prints what Klyro cannot read, the secret check could not run, and the message names the command that installs it.
- **No message repeats a text of the draft.**
  Ids and repository names may appear, but not one in which the secret check found something: its place is then given by index only, and the code host is not asked about that repository.
  When the secret check could not run, or found a secret without saying where, that holds for all of them.

### The conversation

Messages between the owner and the author are stored with the draft.
Each has its writer, its time, its text and the revision it led to.
The CLI and, later, the portal read and write the same store through one service.

- **Waiting costs nothing.**
  The author waits for the owner with a blocking command that makes no model call, as `klyro events wait` does.
- **Questions about the draft go into the conversation,** not into the decision inbox, because the owner started that conversation.
  This is the one way the author differs from other sessions, and its blocking wait is the one planned exception to "no session blocks on chat" in the Decision inbox row of [Vocabulary](#vocabulary).
  `AskUserQuestion` stays refused for it, as for every session.
- **A draft sent back.**
  klyro-sh/klyro#700 delivers the owner's reason to the author as a message, from `returns` in `draft.json`.
- **Who writes.**
  A session can never write a message as the owner, and can never touch another draft.

### Approving a draft

The owner approves one revision by its hash, always with a passkey signature.
The signature, its check and the moves are built (`src/drafts/approval.ts`), and so are the routes that take the signature and `klyro draft return` (klyro-sh/klyro#842), and the page (klyro-sh/klyro#816; see [Web UI](#web-ui), Studio), and `klyro draft approve`, which leads there from a terminal (klyro-sh/klyro#1012; see [Authoring commands](#authoring-commands)).

- **What is signed.**
  The draft's id, the revision, its hash and the time Klyro issued the challenge: a random nonce followed by `sha256("klyro-draft-approval\0" + canonicalJson({ draft, revision, hash, at }))`.
  No other kind of signature uses that prefix.
  The challenge is single-use and expires after two minutes.
- **Which passkey.**
  Only the Mac's, on the localhost page.
  A Tailscale page issues no such challenge, and a signature made on any other origin never counts.
  The key is read from `passkey.json` alone, never from its public copy.
- **When an approval counts.**
  Klyro checks all of this at every use and stores no result: the draft is `approved`, its last approval names the newest revision and its hash, that revision's file still has that hash, and the signature verifies with the registered passkey.
  Otherwise Klyro says why it does not count.
- **What the owner sees.**
  The page shows the whole revision whose hash is signed, every field of it open and not cut, with control and invisible characters made visible.
  It signs only the revision it shows: a newer one shows only once the owner asks for it, and a challenge that names another draft, revision or hash is not signed.
  The owner can sign only once the checks of that revision have answered, whatever they say.
- **What is checked first.**
  A revision reaches approval only through the checks before its review, and the secret check is one of them.
- **A newer revision** written meanwhile makes the approval fail.
  So does a draft that was abandoned or sent back meanwhile, and so does a second approval beside one that counts.
- **What stays on record.**
  Every approval is kept, so Klyro can show what changed since the last one.
- **From the terminal** the owner gets to the page by its address alone: `klyro draft approve` prints it under a summary, signs nothing, writes nothing and opens no browser.

### Publishing a draft

The owner starts publishing with `klyro draft publish <draft>` in a terminal (klyro-sh/klyro#704; `src/commands/drafts.ts`).
`--parent-repo <owner/repo>` names the parent issue's repository, `--dry-run` shows what a run would send, and `--yes` answers the question about who can read the issues, and only that one.
The run is plain code with no model call, and goes on only for an approval that still counts and whose signature verifies at that moment.
A resumed run verifies the signature again.
When the approval no longer counts, for example because the passkey was removed, publishing stops, and the owner approves the same revision again or abandons the draft.

The steps, in order:

1. Check the lengths and look for secrets again, before the first call to the tracker of each run that makes one.
   A refusal there leaves the draft as it was.
2. Create the parent issue, in the first of the draft's `repositories`, or in another one of them that the owner names.
   A resumed run keeps the recorded one.
3. Create each ticket in its own repository, as `klyro:new`, and put it under the parent.
4. Add the "blocked by" links.
5. Register the track.
   It comes after every issue and link, so a draft abandoned before it leaves no registered track.
6. Tell the manager with the event `track-published` in the track's log.
   It names the draft, the revision and the number of tickets, and holds no text of the draft.
   A log that has one for this draft gets no second one.

- **One run per draft at a time,** under a lock file in the draft's folder.
  A second one refuses at once.
  A published draft gives its record back without a call or a check.
- **Before each step** Klyro reads the draft and verifies the approval again.
  It stops when the draft was abandoned or the approval no longer counts.
- **A resumed run** stops before it writes when the revision, the tracker, the signed-in owner, the Linear team or the parent's repository is not the recorded one, and names each difference.
- **Once the track is registered,** a run makes no call to the tracker and no secret check; it checks the approval and the hash and does the rest.
  The draft can then no longer be abandoned, so when the approval no longer counts, only approving the same revision again helps.
- **A run that stops** names the step, the issues opened so far and what to do, and repeats no text of the draft: when opening or looking for an issue fails, it gives only the kind of the tracker's error and its HTTP status.

**The record** (`publishing` in `draft.json`, see [Data and state](#data-and-state)) holds each step from 2 on by name (`src/drafts/publish-steps.ts`): `parent`; for each ticket `ticket <id>`, then `child <id>`, which puts it under the parent; `blocked <id> by <id>` for each link; `register`; `event`.
A ticket comes after every ticket it depends on, else in the draft's order.
The store takes a step only when every step before it is done, and moves the draft to `published` only when all are.

The result is an ordinary track: there is no second track format.

**What the command asks.**
Questions go to standard error and results to standard output.

- **Before anything is asked,** it refuses a draft that is not approved, with its state, and one whose approval does not count, with the reason.
  An abandoned draft is refused by the run, which names an issue that may exist.
  A published one prints its track and how to start the manager, and nothing else happens.
- **Who can read the issues.**
  Klyro asks the code host about each repository that gets an issue still to open (`publishAudience`).
  When one is public, or the code host does not say, the command names each such repository and asks "Publish these issues?
  [y/N]"; a resumed run asks again while such an issue is still to open.
  When the parent issue goes to one of them, it also says that the parent holds the approach, the risks and the names of the repositories only read.
  Any other answer than yes sends nothing.
  Without a terminal the command refuses and names `--yes`, with which it prints the same lines and does not ask.
  With private repositories only it says where the issues go and asks nothing.
  On a tracker with teams it names the team, and asks neither the owner nor the code host.
- **The yes is for one revision.**
  The run gets the hash of the revision that the command read, and refuses, before any call, when the approved one has another.
- **The manager.**
  After publishing, in a terminal and without `--yes`, it asks "Start its manager?
  [y/N]" and starts the track's manager only on a yes.
  Otherwise it prints the command that does.
- **The exit code** is 0 when the draft is published, whatever the answer about the manager, and 1 after a refusal, a no to the first question, a run that stopped or a manager that did not start.
  After a run that stopped, it prints the command to go on with, unless the draft was abandoned.
- **The activity log** gets one line for a run, failed or not, with the draft's id, and none when the command ended before the run.

**`--dry-run`** prints the plan below in every state and needs no approval: the draft, its revision and hash, and its state; where the issues go and who can read them; each issue with its repository, title and whole body; the links; the steps left; and how many texts are over their limit.
It asks nothing, takes no lock, writes nothing and calls no tracker, and takes no `--yes`.
The code host is asked only about a draft in review or approved: the checks before a review looked for secrets in its repositories' names, and a name in any other draft could be a pasted token.
Every text of the draft, a repository's name too, stands behind the mark that `klyro draft approve` uses (see [Authoring commands](#authoring-commands)).

**A second run opens nothing twice.**
Klyro records the intent before each write and the result after it.
Each issue it creates carries a marker with the draft's id, and a ticket's also has the ticket's local id.
When Klyro stopped after the tracker created an issue and before Klyro recorded it, the next run finds an intent with no result.
It then lists the open issues that the owner's login created in that repository, and the first of these that applies decides:

1. The list cannot be read: it stops.
2. Several issues have the marker as their first line, or one has it with another body than the one recorded by its hash: it stops and says which to close.
3. One has the marker and the recorded body: it records that issue and goes on.
4. Another issue, not on the record, holds the draft's id: it stops and names it.
5. Klyro learned less than two minutes ago that the answer was lost: it stops and says when to run it again, since the request may still arrive and the list may lag.
   When the record does not say when, or names a time in the future, the two minutes start now.
6. Otherwise nothing was opened, and it opens the issue.

A request the tracker refused opened nothing, and the step may be tried again.
An issue that the owner closed before the next run is not found, and is opened again.
A ticket found under another parent stops the run.
A link, the registration and the event are looked for before they are made.

**The plan** (`publishPlan`) shows, without a call or a write, the title, body and repository of every issue, the links, and which steps are done: for the recorded revision once publishing began, else for the newest, whatever the draft's state.
It marks a text over its limit.

**What the issues say** (`src/drafts/issue-text.ts`).
Each body starts with its marker and ends with a line that names the draft, the revision and its hash.
A part with nothing in it, and an empty field, says "None".

- **The parent:** the objective, the requirements with their ids, what is out of scope, the repositories to change and those only read, the approach, the decisions with their reasons and alternatives, and the risks with their mitigations.
  Background, assumptions, open questions and evidence stay in the draft.
- **A ticket:** its approved section, which holds the problem, the outcome, the acceptance criteria, what is out of scope, and the requirements it covers, each once, with its id and text.
- **The markers** are HTML comments, each a line of its own: `<!-- klyro:draft dr-0a1b2c3d -->` in the parent, `<!-- klyro:draft dr-0a1b2c3d ticket <id> -->` in a ticket, and `<!-- klyro:approved -->` and `<!-- /klyro:approved -->` around the section.
- **A text of the draft goes out as data.**
  Each of its lines stands in a code span of its own, whose delimiter is longer than every run of backticks in the line, and never on a line with Klyro's own words.
  So it mentions nobody, links and closes no issue, and poses as no marker, heading or brief.
  Empty lines at its start and end are left out, and so is a list item with nothing else in it.
- **Hidden characters** go out as escapes such as `\u200b`, the same ones the approval page shows, and so do lone surrogates.
- **A title** is the draft's or the ticket's own, with the same escapes, `@` as `＠` and `#` as `＃`.

### After publishing

Each published ticket's body holds an **approved section** between markers of Klyro's own, outside the brief block.
Klyro keeps in its own state which tickets it published and the hash of each approved section.
Built are finding and hashing the section (`approvedSection` in `src/drafts/issue-text.ts`), telling whether it changed and who changed it (`src/drafts/approved-sections.ts`), and which tickets Klyro published with the hash approved last for each (`publishedTickets` and `recordSection` in `src/drafts/store.ts`).
Built too is the runner's check of the section before it claims a ticket (`src/pipeline/section-gate.ts`), described below, and so are the signed approval of a changed section (`src/pipeline/section-question.ts`), the approved plan for the reviewers (`src/drafts/plan.ts`) and the mark on a ticket added later (`src/drafts/added-ticket.ts`).
Built too is the Inbox item for each edit with the owner's login (`src/drafts/section-edits.ts`, klyro-sh/klyro#1212), described below.
A track with no draft behind it works as it does today.

- **The approved section sets the scope.**
  A brief may detail or narrow it and never widen it.
  Text outside the section is untrusted input, as today, and today's brief-review and last-editor rules still apply to the brief block.
- **The hash** is the sha256, in lowercase hex, of the lines strictly between the two marker lines, joined with U+000A, with none at the end.
  The body is split at CRLF and LF alike.
  A marker counts only on a line of its own, outside code fences and outside the brief block, so a brief never changes the section.
  A marker that stands twice, alone or in the wrong order, or a brief that starts and does not end, makes the section unreadable.
  So does a brief block between the two markers, since Klyro's next write of that brief would change the section with the owner's login.
- **A material change** is any change to the text inside the section, line endings aside.
  A missing, duplicated or unreadable section on a ticket Klyro published is one too.
  A change to the title, the labels, the comments, the brief block or other text is not, and neither is a change to a "blocked by" link, which changes the order and not the scope.
- **Who made it.**
  Klyro compares the section's hash with the last approved one, and credits the change to whoever made the edit that changed the section, not to the body's last editor.
  An owner's edit elsewhere in the body never approves an earlier change to the section by someone else.
  Klyro goes back from the newest edit to the last body whose section it can read and which is another than now, and every edit on that way that changed the section counts: the change is the owner's only when all of them are.
  So an owner who only makes the section readable again, by repairing a marker or closing a code fence, does not approve what somebody else put into it; their next edit of the section's text does.
  While the section is missing or unreadable Klyro cannot compare its text, so every edit made meanwhile counts as one that changed it, wherever in the body it was.
  An app is never the owner, whatever its login.
  When Klyro cannot tell which edit changed the section, the editor counts as unknown.
  On GitHub that is so when the edit has no editor any more, when the text of an edit on that way was deleted or is missing, when the newest edit does not give the body as it is now, and when the way is longer than the newest 50 edits.
  Linear gives no text per edit, so there every change has an unknown editor.

What follows depends on who changed the section:

- **The owner's login:** the change counts as approved.
  The runner writes the event `section-changed` for the manager, records the hash with the time of the edit, and goes on with the ticket.
  When either cannot be written, the ticket is not claimed, and the next run tries again.
  The Inbox shows the change too, until the owner settles it (see "The notice of an edit" below).
  When the section is missing or unreadable after the owner's edit, there is no text to approve: the ticket is held as below.
- **Anyone else, or an editor Klyro cannot tell:** the runner does not claim the ticket until the owner approves the section again.
  The owner does so with a passkey-signed decision over the ticket and the hash of the section as it is now, or by editing the section themselves.
  Klyro asks for that decision itself, as "The question about a changed section" below says; the approved text put back releases the ticket too.
  When the section is missing or unreadable, the approved text put back between its markers releases the ticket; for another text the owner first makes the section readable, and then edits its text in a second edit.
  On Linear, where every editor is unknown, only the signed decision or the approved text put back releases it.
  An owner's edit whose time the tracker does not give counts as one by an unknown editor.
- **Klyro's own writes** to the issue never approve a change that was already there.
  `klyro brief write` refuses a write that would change the section, with nothing written.

**The runner's check** comes before the brief is read, in every run and in `klyro runner --ticket` (the page's Start worker on a ready ticket), and no switch turns it off.

- It costs one request for each published ticket it looks at, and none for another.
  A question it has to post costs one more, once per change.
  `klyro runner --peek` checks the same and writes nothing.
- A held ticket stays `klyro:ready`, holds no other ticket, and gets no `brief-not-reviewed` event.
  The manager hears with `section-changed` once per ticket and change: who changed the section and when, whether it is missing or unreadable, and what releases the ticket, never a text of the ticket.
  The event also names the decision the owner was asked with, or says why none was asked, and a second question about the same change is told too.
- When the history of the body cannot be read, the ticket is not claimed in that run, with a note and no event.
- **A draft that cannot be read** may have published a ticket that Klyro then does not know.
  So a ticket on no record is held while its track's log has a `track-published` event that names such a draft, and the manager hears once which file it is.
  When the folder of the drafts cannot be read, that goes for every track with such an event, and when the log cannot be read, the ticket is held with a note.
  Tickets of other tracks go on.
- A worker started by hand (`klyro session start worker`) is not checked, and neither is an edit made after the claim.

**The question about a changed section.**
When a ready ticket's section can be read, is not the approved text, and was changed by somebody else or an unknown editor, the runner asks the owner in the decision inbox (`src/pipeline/section-question.ts`).

- **It asks once per ticket and text.**
  The id is `approve-section-<t>-<s>`: the first 10 hex characters of the sha256 of the ticket's identity, and the whole hash of the section.
  The options are `approve` and `keep`, and `keep` is recommended, since Klyro cannot judge the change.
- **It shows every changed line, or is not asked.**
  The lines from the first that differs to the last stand in the evidence, the old ones behind `Removed: ` and then the new ones behind `Added: `.
  Hidden characters, backticks, backslashes, spaces at a line's ends and each space after another are escapes such as `\u0020`, so that two different lines never show as the same text.
  When the lines do not fit the limits of a decision, Klyro asks nothing, and the ticket is held.
  The approved text comes from the published revision, else from an edit in the body's history; when neither has it, every line shows as added and the question says so.
- **Only a signed `approve` counts**, whatever `require_signature` and the gates say.
  On its next run the runner checks the answer and its signature again, writes `section-changed`, records the hash with the decision's id in `sections.json`, marks the decision acted on, and goes on with the ticket's other checks.
  When the event or the record cannot be written, the ticket is not claimed and the next run tries again; a mark that fails is made up for later.
  An answer counts once: when its text comes back after another was approved, the owner is asked again.
- **`keep`, or a question the owner withdrew**, holds the ticket, and Klyro does not ask again about that text.
  The owner can still change `keep` to `approve`.
- **Klyro takes it back** when the section is another by then, and when the ticket is closed, `working`, `review` or `done`, or left its track; the same change later is asked about again.
  An answer of `keep` stays.
- **A missing or unreadable section** is not asked about: there is no text to sign.

`test/runner-sections.test.ts` proves these, and `web/src/views/inbox/SectionQuestion.test.tsx` what the page shows of a changed line.

**The notice of an edit** (`test/section-edits.test.ts`).
Each `owner-edit` entry of a draft's `sections.json` that is not settled gives one item in the Inbox, named by the draft and the entry's place in that file, counted from 1.

- An entry of the kind `signed-decision` gives none: the owner answered that question already.
- It asks whether the owner made the changes.
  One entry can cover several edits, all since the text approved before, so it asks about every edit up to the time of the newest.
- It names the ticket by its ref alone and holds no text of the ticket, its title included.
  It links to the issue on GitHub, which shows each edit.
- When an edit was not the owner's, or GitHub no longer has its text, the owner stops the ticket's worker if one runs, puts the approved text back, and settles the item then.
- It shows whatever became of the ticket or its track, and only once the runner recorded the edit.
- **Settling** is the item's one button (`settle-section-edit`), `POST /drafts/{id}/changes/settle` and `klyro draft settle <draft> <number>`; `klyro draft changes` lists the edits not settled.
  It approves nothing and gives no access, so it needs no passkey.
  It is for the owner alone: the guard and both commands refuse in every session, and the activity log keeps each settling.
- What was settled stands in `section-notices.json`, with the number, the hash and the time of the entry.
  All three must match, so a `sections.json` put back from an older copy hides no later edit.
  A file that is missing or cannot be read settles nothing.
- A draft whose `draft.json` or `sections.json` cannot be read gives one item that names the draft, and so does the folder of the drafts when it cannot be read; the other items stay.

**The approved plan.**
`klyro brief show <ticket> --plan` prints, in place of the brief, what the owner approved (`src/drafts/plan.ts`): the draft, the number and hash of the published revision, the parent issue and the ticket's id in the draft; the objective and what is out of scope for the whole track, from the published revision; and the ticket's approved section.

- **Only a published draft has a plan**, and which draft that is comes from Klyro's own record, never from a marker in an issue.
  A ticket names no draft to the command, and it gives nothing of one that is not published.
- **The section** is printed when it is unchanged, or when the owner changed it or approved a change with a signed decision, and then a line says which and when.
  The body is judged and printed from one read of its history.
  When somebody else or an unknown editor changed it, or it is missing, the command says so.
- **Every text of the draft or the issue** stands behind the mark `| `, with control and invisible characters escaped; a line without the mark is Klyro's own.
- **A ticket added to a published track** gets the same without an id and a section, and a line that says so.
  Its track is its parent on the tracker.
- **Any other ticket** has no approved plan, which one line says.
- **It exits with 1**, prints no text of the plan and saves nothing when the section is not the owner's, when publishing is not finished or the draft was abandoned, and when it cannot read what it needs: the published revision, the history of the issue, or, for a ticket whose parent is on no record either, any draft.
- **`--save`** writes it to `plan-<owner>-<repo>-<n>.md` in the session's handoff folder, by the rules of a saved brief, and removes an earlier copy first.
  `--plan` goes with neither `--json` nor `--acceptance`.
- **It records nothing**, and shows the plan as it was when it ran.

The brief reviewer gets the plan beside the brief, and reports as high what the brief adds to it or drops from it.
An approved criterion may be missing from a brief only when its `## Out of scope` names the ticket that delivers it or the owner's decision that drops it.
The code reviewer gets it too: the brief still decides what is built, and a change that contradicts an approved criterion, or builds what the plan puts out of scope, is a finding.
When the command exits with 1, a manager leaves the ticket `new` and asks the owner, and a worker goes on without the plan and tells its manager.
A worker never quotes the objective or the track's out-of-scope text in a pull request, a comment or a findings file, since the parent issue can be in a private repository.
The manager's playbook says that how the work is done and its order are the manager's, and that what is done is the owner's.

**A follow-up ticket.**
A manager may add a follow-up ticket inside the approved scope without asking, marked as added (the owner's decision of 24 December 2026).
Inside the scope is a ticket that serves the approved objective and contradicts nothing the plan puts out of scope, and one that takes over a part of an approved ticket whose brief names it, so that the two together deliver what was approved.
The manager's playbook and the brief's review judge that; no code does.

- **The mark.**
  On a track that Klyro published from a draft, `klyro ticket add` opens the issue with the line `<!-- klyro:added <draft> -->`, a sentence, and then the body exactly as given.
  The sentence names the draft and the revision, says that the ticket is not part of what the owner approved, and says who added it: the track's manager, another Klyro session or the owner.
  Who that is comes from the session's own environment, so it is information and no boundary.
  The title stays as given, and the command says that it marked the ticket.
- **Klyro's own record decides** whether the track was published: it is the parent issue of a draft there, published or abandoned.
  No marker in an issue counts, and nothing reads this mark to decide anything.
  On any other track the body goes out as given.
- **While publishing is not finished,** the command refuses: a run that looks for a lost issue would stop at the marked one.
- **When a draft cannot be read** and the track is on no record that can, the runner's rule above decides (`src/drafts/unread-drafts.ts`).
  The command refuses, and names the draft or the folder, when the track's log has a `track-published` event that names such a draft, when the folder cannot be read and the log has any such event, and when the log cannot be read either.
  When the log has no such event, which can also mean that it was shortened since, the ticket is opened as given, and the command says what it could not check.

Any other change of scope is a decision for the owner, and a published draft takes no new revision for it.

**Known limit.**
A manager writes to the tracker with the owner's login, so Klyro cannot tell a manager's edit of an approved section from the owner's, and counts it as approved.
The Inbox notice makes such an edit visible; it does not stop it.
That notice is "The notice of an edit" above (klyro-sh/klyro#1212); the ticket's worker may start before the owner sees it.
The owner accepted this on 24 December 2026.

### Tracker limits

A draft is published on the tracker that `providers.tracker` names.
With `linear` there, that is Linear, although GitHub tracks may run beside it.

- **GitHub:** a draft holds at most 100 tickets, GitHub's limit of sub-issues per parent.
- **Linear:** a draft changes one repository, the one the mapped team has (`providers.linear.repo`).
  Its `references` do not count.
- **On both, an issue's length,** as `string.length` counts it, with each hidden character counted as its escape:

| Text | At most |
| --- | --- |
| A title | 256 |
| The parent's body | 65,536, what GitHub takes |
| A ticket's body | 45,536, which keeps 20,000 characters free for the brief that a manager writes into it later |

A draft over a limit is refused before its review, and each run that calls the tracker checks the lengths again before its first call.

### Authoring commands

`klyro author` is the conversation and `klyro draft` is the artifact.
Flags, output and the names of the session's own subcommands are left to the ticket that builds each.
Built so far: `klyro draft publish <draft>` (klyro-sh/klyro#704), described in [Publishing a draft](#publishing-a-draft); `klyro draft return <draft> --reason <text>`, which sends the newest revision back and prints its number, and no text of the draft (klyro-sh/klyro#842); `klyro draft approve <draft>` (klyro-sh/klyro#1012), described under the table; and `klyro draft changes` and `klyro draft settle <draft> <number>` (klyro-sh/klyro#1212), described in [After publishing](#after-publishing).

| Command | Who runs it |
| --- | --- |
| `klyro author start`, `continue` | Only the owner |
| `klyro author`, the session's own subcommands: tell or ask the owner, wait for an answer, propose a change | The author, on its own draft only |
| `klyro draft list`, `show`, `diff`, `check` | The owner, and the author on its own draft only |
| `klyro draft edit`, `approve`, `return` (send back with a reason), `publish`, `abandon`, `changes` (the edits of approved sections not settled), `settle` | Only the owner |

The commands that are only the owner's are refused in every Klyro session, whatever its role.

`klyro draft approve <draft>` says what waits for the owner's approval and where to sign it.
It only reads: the signature needs the page (see [Approving a draft](#approving-a-draft)).
What it does depends on the state of the draft:

| State | What it prints | Exit code |
| --- | --- | --- |
| `in-review`, and `approved` with an approval that does not count | Runs [the checks](#the-checks-before-a-review), then prints the summary and the page's address, whatever the checks say now | 0 |
| `draft` | Runs the checks, then prints the errors and the checks that could not run; when there are none, that the revision passes and a review must be asked for first. No address | 1 |
| `approved` with an approval that counts | One line: there is nothing to sign. No checks | 0 |
| `published`, `abandoned` | A refusal that names the state. No checks | 1 |

It also refuses, with nothing on standard output, when the draft got a newer revision before the checks read it.

- **The summary** (`src/drafts/summary.ts`) has, in this order: the draft's id, the revision and its hash; an earlier approval and why it does not count; the title; the objective; the tickets by repository; the repositories to change, then those only read; the open questions, each with whether it blocks; what the checks say; what changed since the last approved revision.
  It ends with how many errors, checks that could not run and warnings there are, that it is not the whole revision, and the address on localhost with `inbox.port`.
- **Whose words.**
  Every text that comes from the draft, or can repeat a part of it, stands on lines of its own behind `| `, with control and hidden characters as escapes.
  A line without that mark is Klyro's.
  A marked line holds at most 76 columns of text, where a character outside printable ASCII counts as two, and a longer one goes on behind a mark of its own, so that nothing is cut and a terminal of 80 columns wraps no text to a row without the mark.
  An escape is never cut: it goes whole to the next line, so that a hidden character is as easy to see there as anywhere.

## Secrets

**Planned, not built,** but for [the secret store](#the-secret-store), the [environments](#environments), the [placeholders](#placeholders) and the [broker commands](#broker-commands), and the parts of [the egress proxy](#the-egress-proxy) that its own section calls built, which are off by default, and the parts that [Injection](#injection) calls built.
A worker on Claude Code whose network goes through that proxy can use the secrets of the environment bound to its track or repo, and `klyro worker secrets` tells it which ones; klyro-sh/klyro#339 builds the rest.
Each ticket that builds a part removes this mark for that part.
The commands, config keys and file names of the other parts do not exist yet, and the ticket that builds one may change its name with its own edit here.

A worker sometimes needs an API key to do its job.
Secrets lets the owner give a worker a key that it can use and never see: the worker holds a placeholder, and Klyro puts the value in outside the sandbox, on the way to the hosts the owner signed for.

"[Threat model](#threat-model)" trusts every session on the owner's machine.
That trust does not extend to a secret's value: a worker that follows injected instructions is in scope for this section.

These rules hold across the whole section.

**Values**

- Klyro keeps no secret value in the clear: none in its config, state, logs or temp folder.
  Values are only in [the secret store](#the-secret-store), whose first implementation keeps them in an encrypted file with its key in the OS keychain.
- The model never sees a value.
  A worker sees only a [placeholder](#placeholders).
- A value is typed only on Klyro's local page or at a no-echo prompt, or read from standard input.
  It is never an argument, and never in an issue, a decision or a chat.

**Who gets secrets**

- Only a worker's session gets secrets, and only while its commands really run in an OS sandbox whose network goes through Klyro's proxy.
  All of this must hold: its runtime has `os-sandbox` and can point its sandbox at the proxy, `sessions.sandbox.enabled` is on, and the worker did not start under `sessions.sandbox.whenUnavailable: guard-only`.
- A manager, the triage, a track author and a helper that runs as its own process (`klyro helper`) get none.
  An environment is not bound to a role, since the worker is the only role there is to bind.
  A subagent inside a worker's session sees what that session sees, which is the placeholder.
- A worker's track decides which environment it can use, so who starts it on which track matters.
  The owner starts a worker for any ticket on any track.
  The runner starts one on the track whose tickets it reads, and a manager only for a ticket of its own track, on that track.
  No other session starts one (see "A worker started by hand" in "[Session watch](#session-watch)").
- What stays, and the owner accepts: a manager has no sandbox, so a program it writes can call Klyro without the variables that name its session, since the guard reads commands and not programs.
  It can move another track's ticket under its own track first, and then gets its own track's environment.
  And it can start another track's manager with a first message of its own, or send a message to another track's running manager or worker.
  Such a worker still sees only placeholders, and the proxy sends a secret only to the hosts the owner signed.
- A worker that may not get secrets by these rules starts without them.
  So does one whose binding does not count, one with no entry that counts, one that starts while `CLAUDE_CONFIG_DIR` in Klyro's own environment is relative or holds a character that deny rules read as a pattern, and one that starts while a worker outside the proxy runs ("The ports" in [The egress proxy](#the-egress-proxy)).
  The start says why ("A start" there).
- `klyro doctor` and System > Health show an `environments` check (`src/doctor-secrets.ts`).
  It looks at the environments bound to a repo or to a registered track.
  One finding names the tracks and repos whose workers get no secrets, with the first cause that holds: `sessions.network.egressProxy` is off, the workers' runtime cannot use the proxy, `sessions.sandbox.enabled` is off, the sandbox cannot run and `whenUnavailable` is `guard-only`, `CLAUDE_CONFIG_DIR` is one that deny rules cannot name, or a worker outside the proxy runs.
  The last two name only bindings whose environment has an entry that counts.
  Where no worker starts at all, the `sandbox` or `runtime` check says so, and this one names no cause.
  The other findings are a binding, an entry or a broker command that does not count, a secret without a value in the store, an entry with a host that the workers' allowlist does not have, and an environment where nothing counts.
  All of these warn; environments, or anything else it needs, that cannot be read fail it.
  It names at most 8 findings, and offers no button that changes a setting.
  Of the store it reads only the names, its texts hold no host, header or variable of an entry, and in a Klyro session it checks nothing.
- A worker whose network does not go through the proxy does not start, and is not restored, while another session has secrets ("The ports" there).
- A worker that may get them does not start, and is not restored, while the proxy cannot serve it or the environments or the store cannot be read, and the owner is told why.
- When the proxy stops during a session, that session's commands have no network until it is back.
  They never fall back to a direct connection.

**What needs the owner's signature**

- A change that widens access needs the owner's passkey signature over exactly that change:
  - adding a secret to an environment;
  - changing its header, its prefix or its placeholder variable;
  - adding an allowed host or a wildcard host;
  - binding an environment to a track or a repo;
  - removing a track's binding while its repo has an environment, since the track's workers would then get that one;
  - adding or changing a [broker command](#broker-commands).
- **Any change of a secret's entry or of a broker command is signed,** one that only takes a host or an argument away too, since the signature covers the whole entry.
  Removing either needs none.
- **How it is asked for.**
  The localhost page asks its own server for a challenge over exactly the change, and the server stores the change once the Mac's passkey signed that challenge.
  A challenge is Klyro's own, good once and for two minutes, a kind of its own for an entry, a broker command, a binding and the removal of a track's binding, and the passkey's counter is checked.
- **As the owner saw it.**
  A signature is taken only while the environments file is byte for byte as it was when the challenge was made, and a challenge is made only for the version of the file that the page read.
  After any other change the owner looks again and signs again, so an old form or an old signature never brings back what was removed.
  A signature that is stored counts on through later changes of the file.
- This holds in a terminal too, and with no passkey registered the change is refused.
  That is stricter than "Signed changes" ("[Web UI](#web-ui)") is today.
  No track switch, gate or setting replaces the signature.
- Any other removal needs no signature.
- Storing a value under a name (`klyro secret set`) and replacing one need none either: a new value reaches nobody until an environment holds it, and a replaced one goes only to the hosts already signed.
- No Klyro session, in any role, sets, binds or removes a secret, an environment or a broker command.

**What a signature is worth later**

- The signature is stored with what it signs.
  Klyro verifies it at each session start, the proxy verifies it before it uses a secret, and `klyro worker run` before each run of a broker command.
- An entry that is unsigned, was changed, or was signed with a passkey that is no longer registered gives no secret: a worker starts without that entry's placeholder, and the owner is told.
  So an entry added or changed by hand gives nothing, and replacing the passkey means signing the entries again.
- Only the Mac's passkey, on the localhost page, signs an entry, a broker command or a binding.
  A device's passkey never does, nor does a signature made on another page.
- A signature does not show that an entry was deleted, or that an older signed one was put back.
  The deny rules and the guard keep sessions from the file.

**When a change takes effect**

- A removal and a replaced value take effect on the next request, also for a running session.
- An addition reaches a worker at its next session start, or through a reload if klyro-sh/klyro#332 adds one.
  A broker command is the exception: each run reads the environments anew, so one that was added, changed or removed counts from the next run, also for a running session.

| Ticket | Implements |
| --- | --- |
| klyro-sh/klyro#323 | [The secret store](#the-secret-store) with SOPS and age, `klyro secret set`, and the shortest value it takes in [Redaction and leak detection](#redaction-and-leak-detection) |
| klyro-sh/klyro#832 | [The secret store](#the-secret-store): `klyro secret rotate-key`, which replaces its age key |
| klyro-sh/klyro#324 | [Environments](#environments), built: their file, entries, bindings, the check of their signatures, and `klyro env` |
| klyro-sh/klyro#951 | [Environments](#environments), built: the routes of the localhost page that read the environments, store a secret's entry or a binding once it is signed, remove a track's binding once that is signed, and make the changes that need no signature |
| klyro-sh/klyro#950 | [Environments](#environments), built: the page that shows the environments and asks for the signature, over the routes of klyro-sh/klyro#951 |
| klyro-sh/klyro#325 | [The egress proxy](#the-egress-proxy): its filter |
| klyro-sh/klyro#839 | [The egress proxy](#the-egress-proxy): the process that runs one instance per session from its session file, and its log |
| klyro-sh/klyro#891 | [The egress proxy](#the-egress-proxy): one file per session, with its port, token and hosts |
| klyro-sh/klyro#920 | [The egress proxy](#the-egress-proxy): the wait for its port, the port in Claude Code's sandbox settings, and the lines that give a session's commands the token |
| klyro-sh/klyro#838 | [The egress proxy](#the-egress-proxy): the setting that sends a worker's network through it, the job that runs it, and the file at a worker's start, restore and stop |
| klyro-sh/klyro#972 | [Injection](#injection): the certificate authority limited to a list of hosts, and its hosts' certificates |
| klyro-sh/klyro#976 | [Injection](#injection): the rules that decide what happens to a request that holds a placeholder, built |
| klyro-sh/klyro#975 | [Injection](#injection): the connections that carry such a request, in the proxy: its end of the client's TLS and its own TLS to the host, built |
| klyro-sh/klyro#1103 | [Injection](#injection): `klyro egress serve` gives a session's instance the secrets of the environment its egress file names, and writes the certificate of its authority, built |
| klyro-sh/klyro#1104 | [Injection](#injection): the record of misused placeholders and the `secret-misuse` event, built |
| klyro-sh/klyro#1118 | [Injection](#injection): the "Needs you" item about a misuse, and how the owner settles it, built |
| klyro-sh/klyro#1151 | [Injection](#injection): the variables that make a session's tools trust its certificate authority, built |
| klyro-sh/klyro#327 | [Injection](#injection) in the sessions: the environment in a worker's egress file, and no worker outside the proxy beside a session with secrets, built |
| klyro-sh/klyro#328 | [Placeholders](#placeholders), built: one variable per secret in a worker's shell, `klyro worker secrets`, and what the playbooks say of secrets |
| klyro-sh/klyro#1191 | [Placeholders](#placeholders), built: a brief names the secrets its ticket needs, and its check looks for them in the environment |
| klyro-sh/klyro#1192 | [Injection](#injection), built: a worker's text for the tracker and the code host is refused when it holds a placeholder of its session |
| klyro-sh/klyro#1056 | [Broker commands](#broker-commands), built: the entry the owner signs, its rules, the check of its signature, and the routes and commands that store, show and remove it |
| klyro-sh/klyro#1057 | [Broker commands](#broker-commands), built: the form and the list on the Environments page |
| klyro-sh/klyro#329 | [Broker commands](#broker-commands), built: the run, `klyro worker run` |
| klyro-sh/klyro#1196 | [Broker commands](#broker-commands): the list of a worker's own commands, its line in the start text, and the playbook's words |
| klyro-sh/klyro#973 | [Redaction and leak detection](#redaction-and-leak-detection), built: the scan of a pull request |
| klyro-sh/klyro#330 | [Redaction and leak detection](#redaction-and-leak-detection), built: what Klyro sends to GitHub and Linear |
| klyro-sh/klyro#985 | [Redaction and leak detection](#redaction-and-leak-detection), built: the texts sessions hand to Klyro's commands, and a session's screen in `klyro session peek` and the web app's peek |
| klyro-sh/klyro#1198 | [The secret store](#the-secret-store), built: `klyro secret search`, which looks for the stored values in a repository's whole history ("[Quality gate](#quality-gate)", **Stored secrets**) |
| klyro-sh/klyro#332 | [Asking for a secret](#asking-for-a-secret) |
| klyro-sh/klyro#333 | [Audit](#audit): the log, a command that reads it and a page, which also shows the misuse events of [Injection](#injection) |
| klyro-sh/klyro#334 | The `environments` check of `klyro doctor`, built: the tracks and repos whose workers get no secrets, and why, and what is wrong with a bound environment |
| klyro-sh/klyro#1200 | The `secret store` and `egress proxy` checks of `klyro doctor`, built: whether [the secret store](#the-secret-store) opens, and whether [the egress proxy](#the-egress-proxy) answers for its sessions, with a certificate limited to their hosts |
| klyro-sh/klyro#335 | [The secret store](#the-secret-store): the contract test suite that every store passes (`test/secret-store-contract.ts`), and an in-memory store for other tests (`test/fake-secret-store.ts`) |
| klyro-sh/klyro#336 | Tests with a hostile worker against every heading, from [The secret store](#the-secret-store) to [Audit](#audit), and what they add to [Known limits](#known-limits) |
| klyro-sh/klyro#337 | The owner's documentation of the whole section, from [The secret store](#the-secret-store) to [Known limits](#known-limits), once the feature ships |

### The secret store

A secret store keeps the values, each under a name.
It is an interface with a registry keyed by store id, in the pattern of the tracker, the code host and the AI runtime (see "[Providers](#providers)").

It is built (`src/secret-store/`).
The quality gate's scan, `klyro secret search`, the check of what Klyro sends to GitHub and Linear and the check of a push's title read values from it, to compare them ([Redaction and leak detection](#redaction-and-leak-detection)).
`klyro egress serve` reads them to put them into requests ([Injection](#injection)), only for a session whose egress file names an environment.
`klyro worker run` reads them for each run of a [broker command](#broker-commands): the command's own go into the program's environment, and all of them are looked for in what it prints.
A worker's start and restore read the store once to see that it opens, keep only the names, and drop the values.
`klyro doctor` and System > Health read it once per run to see that it opens, keep only the number of values, and drop the values.
A blind pick on an `opencode` runtime reads one, the owner's API key, for Klyro's own call to the provider the owner configured; no session gets it.
Klyro itself keeps values there as well: the owner's Apple and Google push keys, under the three names that start with `klyro-push-`, which `klyro push` writes, reads and removes ("[Push notifications](#push-notifications)").

- **The commands.**
  `klyro secret set <name>` stores a value or replaces one, `klyro secret list` prints the names, `klyro secret rm <name>` removes one, and `klyro secret rotate-key` replaces the key that opens them.
  `klyro secret search <owner/repo>` looks for every stored value in the whole history of a GitHub repository (**Stored secrets** in "[Quality gate](#quality-gate)").
  A key can look like `owner/repo`, so what is typed there is compared with the stored values before it goes to GitHub or names a folder, and a refusal does not repeat it.
  `klyro secret misuse` lists the recorded misuses of placeholders, and `klyro secret misuse settle <session>` removes a session's ("Misuse" in [Injection](#injection)); neither reads the store.
  What is typed after `klyro secret misuse` may be a value by mistake, so only the name of a worker's session is taken, and nothing else is repeated or logged.
  `set` asks at a prompt that shows nothing, or reads standard input when it is not a terminal.
  Only the owner runs them: the command itself, the guard and the workers' deny rules each refuse a Klyro session.
- **Names and values.**
  A name matches `^[a-z][a-z0-9-]{0,62}$`, since it becomes part of a placeholder.
  A value is one line of printable ASCII, 12 to 8192 characters, with no space at either end; one line end after it is dropped.
  A refusal names the rule, never the value or its length.
  It does not repeat a bad name, an unknown option or an extra argument either, since the owner may have typed the value there.
- **SOPS with age is the first store:** one encrypted file, `secrets.sops.json` in Klyro's config folder, with mode 0600.
  SOPS encrypts values, not names, so whoever reads the file or a backup of it reads the names.
  `list` needs no key and does not check the file's integrity; every read of a value does.
- **Writing.**
  Klyro decrypts into memory, changes the values there and pipes them to `sops encrypt`.
  Before the result replaces the file, Klyro checks that every value is encrypted, that the names are the expected ones, that its own age key is the only key, and that the result decrypts to what was written.
  If a check fails, the old file stays.
  A store file that does not pass the same checks is refused, and nothing is changed.
- **The age key** is an X25519 key `age-keygen` makes at the first `klyro secret set`, also with a release of age that makes post-quantum keys by default.
  It is in the login keychain on macOS and in the Secret Service on Linux, under the service `klyro-secret-store` with its public recipient as the account, and never in a plain file, not even as a fallback.
  SOPS reads it itself, through `SOPS_AGE_KEY_CMD`.
  A Linux machine without a Secret Service or `secret-tool` is refused, and so is any other platform.
- **A missing key and a locked keychain are told apart.**
  When the keychain gives no clear answer, Klyro says to unlock it and changes nothing.
  When the key of an existing file is not there, Klyro says how to start over, and never makes a second key by itself.
- **Rotating the key.**
  `klyro secret rotate-key` replaces the age key; names and values stay the same.
  It works in this order, under the store's lock:
  1. It decrypts the values with the old key.
  2. It makes a new key, stores it in the keychain under its own recipient, reads it back and, on macOS, flushes the login keychain and its folder to the disk.
  3. It encrypts the values to the new key, with the checks of "Writing", replaces the store file and flushes the config folder to the disk.
  4. It reads the store file again: the file names the new key, the keychain has it, and the file decrypts with it to the same names and values.
  5. Only then it removes the old key, and looks it up to see that it is gone.
- **When a rotation fails.**
  While the file still names the old key, the new one is removed and nothing changed.
  If the keychain has lost the new key at step 4, the values are encrypted to the old key again.
  If Klyro cannot make sure at step 4 that the new key opens the file, it removes neither key and says so.
  If the old key may still be there after step 5, the command says how to remove it.
  In the last two cases it ends with an error, since the rotation is not finished.
- **When a rotation is stopped.**
  At any point, the store file has its key in the keychain.
  A stop before the file is replaced can leave a new key that opens nothing; a stop after it leaves the old key, which still opens old copies of the file.
  The next rotation removes the key then in use, not a left one.
- **Removing a key that was left.**
  First run `klyro secret rotate-key` until it ends without an error.
  Then list the entries of the service `klyro-secret-store`: in Keychain Access on macOS, by a search for that name; on Linux with `secret-tool search --all service klyro-secret-store`, which also prints the keys, so not where others can see the screen.
  **Keep the entry whose account is the `recipient` in `secrets.sops.json`: without it every secret is lost.**
  Remove any other one with `security delete-generic-password -s klyro-secret-store -a <account> ~/Library/Keychains/login.keychain-db` on macOS, or `secret-tool clear service klyro-secret-store account <account>` on Linux, always with the account.
- **What a rotation does not do.**
  Whoever has the old key and an old copy of the file can still read the old values, so after a leak the secrets themselves need replacing too.
  A power loss at the wrong moment can still cost the new key, and with it every value, where Klyro cannot flush the keychain: on Linux, whose Secret Service keeps its own file, and on a disk that does not keep what was flushed.
- **The programs.**
  SOPS 3.10.0 or newer, `age-keygen` and, on Linux, `secret-tool` run only from folders no session can write.
  A value or the key reaches them on standard input, never in an argument or the environment, and their own error text is never printed.
  SOPS gets an environment Klyro builds from nothing, a new, empty folder in the config folder as its home and working folder, and `--config /dev/null`, so that no key file, `SOPS_*` variable or `.sops.yaml` of the machine changes who can decrypt, or what is encrypted.
- **Kept from sessions.**
  The deny rules close the whole config folder to every session, so they cover the store file.
  No key file exists.
- **Other stores,** such as OpenBao or Infisical, are named here only as examples of what the interface makes possible.
  `test/secret-store-contract.ts` is what every store passes, the rotation of its key included.
- **The check.**
  `klyro doctor` and System > Health show a `secret store` check (`src/doctor-store.ts`).
  Without a stored name it is `ok` and decrypts nothing.
  Else it reads every value once, which proves that `sops` is fit, that the key is in the keychain and that it opens the file, and says how many there are.
  It fails, which reaches the Inbox, with the store's own words when the store refuses, with fixed words at any other error, and after 30 seconds without an answer.
  At most one such read runs at a time in a process for one config folder: a run that finds one waits for that one, within its own 30 seconds, so an open Health page never queues reads behind a locked keychain.
  In a Klyro session it checks nothing.

### Environments

An environment is a named set of secrets, with the [broker commands](#broker-commands) that use them.
The file, its rules, the check of its signatures and the commands that need no signature are built (`src/environments/`).
So are the routes that ask for a signature and store what was signed (`GET /environments` and those under it, see "[API](#api)").
The Environments page of the web app uses them (see "[Web UI](#web-ui)").
A worker's start and restore give it the secrets of its environment ([The egress proxy](#the-egress-proxy)), and `klyro worker run` runs its [broker commands](#broker-commands).

Each secret in an environment names:

| Part | Rule |
| --- | --- |
| Hosts | Exact names. A wildcard such as `*.example.com` needs its own signed opt-in, `wildcard: true` inside the signed entry, and matches subdomains only, never `example.com`. |
| Header | The request header the value goes in, `Authorization` by default: an HTTP token of at most 64 characters. |
| Prefix | What stands before the value in that header, with one space between them, `Bearer` by default: at most 32 printable ASCII characters with no space at either end, or empty. |
| Variable | The environment variable that holds the placeholder: `^[A-Z][A-Z0-9_]{0,63}$`, and no other secret of the environment has it. |

- **Names** of environments and secrets match `^[a-z][a-z0-9-]{0,62}$`, as in the secret store.
- **Hosts.**
  A secret has 1 to 20, in lower case, sorted and without repeats.
  Each is a DNS name with at least one dot, with no port, no address and no dot at the end.
- **Hosts a secret cannot name:** a host of any code host or tracker Klyro knows, whichever is configured, any name below one, or a wildcard that covers one, since a worker writes there only through Klyro's own commands.
  A local name (`localhost`, `.local`, `.internal`) neither.
- **Headers a secret cannot name,** in any case: `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `TE`, `Trailer`, `Upgrade`, `Expect` and every `Proxy-*`.
- **Variables a secret cannot name,** since they change how programs run or sign in: `PATH`, `HOME`, `SHELL`, `ENV`, `IFS`, `TMPDIR`, `ZDOTDIR`, `PROMPT_COMMAND`, `PS4`, `MAKEFLAGS`, `OPENSSL_CONF`, `REQUESTS_CA_BUNDLE`, `AWS_CA_BUNDLE`, `DENO_CERT`, `EDITOR`, `VISUAL`, `PAGER`, `BROWSER`, `BASH_ENV`, `SANDBOX_RUNTIME`, `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, `GRPC_PROXY`; the names a shell keeps for itself, where an `export` of a text fails, and in zsh ends the whole command line, or a program sees another value: `UID`, `EUID`, `GID`, `EGID`, `PPID`, `USERNAME`, `SECONDS`, `RANDOM`, `SRANDOM`, `LINENO`, `SHLVL`, `SHELLOPTS`, `BASHOPTS`, `BASHPID`, `HISTCMD`, `HISTSIZE`, `SAVEHIST`, `HISTCHARS`, `OPTIND`, `FUNCNAME`, `GROUPS`, `DIRSTACK`, `PIPESTATUS`, `COLUMNS`, `LINES`, `MAILCHECK`, `TTYIDLE`, `KEYTIMEOUT`, `LISTMAX`, `ERRNO`, `ARGC`, `FUNCNEST`, `TRY_BLOCK_ERROR`, `TRY_BLOCK_INTERRUPT`, `ZLE_RPROMPT_INDENT`, `EPOCHSECONDS`, `EPOCHREALTIME`, `KEYBOARD_HACK`, `ARGV0`; those that change how a shell runs commands: `TMOUT`, `PWD`, `OLDPWD`, `CDPATH`, `FPATH`, `NULLCMD`, `READNULLCMD`; and every name that starts with `KLYRO_`, `GIT_`, `GH_`, `GITHUB_`, `LINEAR_`, `CLAUDE_`, `ANTHROPIC_`, `CODEX_`, `LD_`, `DYLD_`, `NODE_`, `NPM_`, `PYTHON`, `RUBY`, `PERL`, `JAVA_`, `BASH_`, `ZSH_`, `XDG_`, `SSH_`, `SSL_`, `CURL_`, `SOPS_`, `DOCKER_`, `CLOUDSDK_`, `CARGO_`, `RUSTC_`, `PIP_`, `UV_`, `YARN_`, `PNPM_` or `NIX_`.
- **When the rules hold.**
  When an entry is stored and again each time it is read, so an entry that a later Klyro refuses gives nothing.
  An entry that does not count never affects another.
  Two that verify and have the same variable both give nothing.
- **What is signed.**
  For an entry: its environment, its secret's name, hosts, `wildcard`, header, prefix, variable and time, under the prefix `klyro-environment-secret`.
  For a broker command: its environment, name, program, arguments in order, variables with their secrets, and time, under `klyro-environment-command`.
  For a binding: its kind, track or repo, environment and time, under `klyro-environment-binding`.
  For the removal of a track's binding while a repo has an environment: the track, the environment it is bound to now, or `null` for none on purpose, and the time, under `klyro-environment-unbinding`; that signature is not stored.
- **Binding.**
  A track or a repo names at most one environment.
  A worker gets the environment of its track, or, when the track has no binding, the one of its ticket's repo.
  A worker without a track gets none, also when its repo has a binding.
  The two are never merged.
- **None on purpose.**
  A track can be bound to no environment, which needs no signature.
  Its workers then do not get their repo's environment either.
- **A track's binding that does not count** gives its workers nothing.
  It never falls back to the repo's.
- With no environment, a worker gets no placeholder.
- **The file** is `environments.json` in Klyro's config folder, apart from `config.json`, since a signed entry must stay as it was signed.
  It holds at most 50 environments with 50 secrets and 20 broker commands each and 1 MiB, and never a value.
  An environment without broker commands has no `commands` in the file, and a Klyro from before they were built refuses a file that has them.
  A file that cannot be read or is not in its form is refused whole, and nothing is changed.
- **The commands.**
  `klyro env list` and `klyro env show <name>` print the environments and their bindings, and `show` the entries and broker commands, whether each is signed or why it does not count, and whether the secret store has a value, never the value.
  `klyro env create <name>`, `klyro env rm <name> [secret]`, `klyro env rm <name> --command <command>`, `klyro env bind <track> --none` and `klyro env unbind <track or repo>` need no signature.
  `rm` refuses while a track or repo is bound to the environment, and `unbind` of a track while any repo has an environment.
  `rm` of a secret names the environment's broker commands that use it: they keep the secret until they are removed too.
  `klyro env bind` without `--none` is refused.
  Only the owner runs any of them ("[Session sandbox](#session-sandbox)", Owner-only commands).

A secret that only broker commands use names no host, header or variable (see [Broker commands](#broker-commands)).

### Placeholders

A placeholder stands in the worker's environment where the value would be, and names the secret, such as `OPENAI_API_KEY=klyro-secret:openai`.
It is not a secret, and it gives nobody access: only the proxy turns it into a value, for a session that has the secret and by the rules of [Injection](#injection).

This is built.

- **Which secrets.**
  Those that the session's egress file names and whose entries count now, in the environment that the file names and that is still bound to the track or repo.
  One function says so for the proxy, the variables and the command (`countingSecrets` in `src/egress/serve-secrets.ts`).
  The variables and the command never open the secret store.
- **The variables** are in the lines that Claude Code runs before each command ("The lines" in [The egress proxy](#the-egress-proxy)), so only a sandboxed command has them, and a Klyro command, which runs outside the sandbox, never does.
  A placeholder takes the place of a value that the owner's own shell has under that name.
  When the environments cannot be read, the lines stand without placeholders, and the session's commands keep their network.
- **The start text** of a worker that got a placeholder has one line more, which names `klyro worker secrets`.
- **`klyro worker secrets`** lists each secret with its variable and placeholder, the header and prefix it goes in, and its hosts, and says which hosts the session's own list closes and which secrets do not count now.
  `--json` prints the same as data.
  It runs only in a worker's session, from its worktree's top folder, and takes no name of a session, track or environment.
  A bad egress file and environments that cannot be read are errors, never "no secrets", and the first names only what is wrong with the file.
- **After a change by the owner,** the command shows the new state at once, and the shell at the session's next start, compaction or restore.
- **The playbooks** tell a worker to send the variable as it is, to ask its manager about a secret that is missing or refused, never to turn a certificate check off, and never to use a key it finds.
  They tell a manager to check the need and the host first, and never to ask for a value.
- **A brief can name them:** a `secrets:` line has the names of the secrets that the ticket's worker needs ("Brief" in "[GitHub model](#github-model)"), and Klyro checks that the worker would get them (`src/tickets/brief-secrets.ts`).
  - It looks in the environment that a worker on the ticket's parent, a track registered here, would get, and at the names in the secret store, and opens no value.
    A secret counts when its entry counts or a broker command that counts uses it, and it needs a stored value.
  - `klyro brief write` with `--ready` or on a ready ticket, and a move to ready from any status, by command or page, are refused with every problem and what to ask the owner, before anything is written.
    Any other write of a brief goes through and prints the problems, and `klyro brief check` prints them and exits 1.
  - What cannot be read, the environments, the secret store or the ticket's track, counts as a problem, never as "all there".
  - The texts name only secrets that the brief names, and the environment: no other secret, host, header, variable or value, and not why an entry does not count.
  - It checks nothing for a brief without the line, for a `klyro:ready` label set by hand, or again at the claim: the `claimed` event says which secrets a worker did not get.
- **Text for the tracker and the code host** is refused when it holds a placeholder of the session ("Text for the tracker and the code host" in [Injection](#injection)).

### The egress proxy

The egress proxy runs outside the sandbox, and the network of a session that has secrets goes through it.
It is built (`src/egress/`), and with `sessions.network.egressProxy` on the network of every sandboxed worker on Claude Code goes through it.
The setting is off by default.
The proxy can also put a secret into a request ([Injection](#injection)), for a session whose egress file names an environment.
A worker's start and restore write that environment into the file.

- **One connection, one session.**
  The proxy ties each connection to one running session by a proof made at each session start, which no other worker can read and which ends with the session: a local port of the session's own together with a token.
  On macOS a sandboxed command may connect to its own session's proxy port and to no other local port.
  A connection it cannot tie to a session is refused.
- **The same allowlist.**
  It enforces exactly the allowlist of "[Session sandbox](#session-sandbox)" (the default hosts and `sessions.network.allow`), so turning it on widens nothing.
  A secret's host must be on that allowlist.
- **Part of Klyro, in TypeScript.**
  "[Goals](#goals)" allows no Python, so it is no mitmproxy addon.
- **Built on `proxy-chain`,** pinned: an open-source proxy library by Apify, which takes Klyro's own lookup for each request and can hand a CONNECT to a server of Klyro's.
  Its SOCKS and upstream-proxy features stay unused.

What an instance does, given a port, a token and a list of hosts:

- **It listens on 127.0.0.1 only,** and its hosts never change: a new list means a new instance.
- **The token.**
  A request carries `Proxy-Authorization: Basic` with the user `klyro` and the token.
  Without them it gets 407, with nothing looked up or dialed.
  The token never goes to a target, into an answer or to a callback.
  An instance does not start with a token under 32 characters, and the error does not repeat it.
  The length is all it can check: `createEgressFile` makes the token, 256 random bits as 43 base64url characters.
- **Requests.**
  `CONNECT host:port` and plain `http://` requests.
  It reads nothing inside a tunnel, and ends TLS only for the hosts of a secret ([Injection](#injection)), so without secrets for none.
  Anything else, a plain request for an `https://` address included, gets 400.
- **Hosts.**
  An entry has the form of `sessions.network.allow`: an exact name, an IPv4 address, or `*.example.com`, which matches subdomains at any depth, never `example.com` and never an address.
  With `:port` it allows that port only.
  Every IPv6 literal is refused.
  A CONNECT to an unusual spelling of an IPv4 address, such as `0x7f.1`, is refused; on a plain request it is checked as the address it means.
- **Plain requests.**
  The target gets the checked host as its `Host`, whatever the client sent.
  The headers `Connection` names are dropped, but for those that frame the body, so that a body cannot reach the target as a second request.
  A request that asks for an upgrade is refused.
- **Addresses.**
  Klyro looks a name up once per request, checks the answer and dials only a checked address, so DNS rebinding gains nothing.
  A name may not lead to this machine (loopback, the unspecified addresses, any address of its own interfaces, Tailscale's `100.100.100.100`), to link-local, multicast or broadcast addresses, or to a cloud's metadata address, also when one is written inside an IPv6 address.
  The exception is an address an entry names itself, on a port that entry allows, and loopback for a listed `localhost` or name under it.
  The exception never covers the ports of the sessions' instances, 26000 to 26999: a request to one of them on this machine (loopback, the unspecified addresses, any address of its own interfaces, also inside an IPv6 address) is refused, whatever the list names, since another session's instance may listen there.
  So a worker cannot reach the owner's own server on such a port through the proxy.
  Another machine's port of that range stays allowed.
  Private networks stay allowed.
- **Answers.**
  A refusal is 403, a name that does not resolve or a failed CONNECT dial 502, and a lookup or CONNECT dial past its limit 504, each with one line that holds no address.
  A failed dial of a plain request keeps the library's own codes.
  Whoever starts an instance is told the host, port and reason of each 403, and nothing else of the request.
- **Limits per instance.**
  256 open client connections, one request at a time on each; the first request within 10 seconds of the connection; 30 seconds for a lookup and 30 for a dial; 2 lookups at once.
  An open tunnel has no idle limit; once one side has closed, the other has 30 seconds without progress.
  No connection to a target is kept for a later request.

What a session's file holds (`src/egress/session-file.ts`), which a worker's start makes and `klyro egress serve` reads:

- **The file.**
  `sessions/<session>/egress.json`, mode 0600, written atomically: `{ "version": 1, "port", "token", "hosts" }`, at most 64 KiB and 1,000 hosts.
  A stop removes it right after it ended the tmux session, before the worktree, so that the port and the token end also when git refuses to remove the worktree.
  When that removal fails, the stop goes on with a warning, and the janitor removes the folder later.
- **The environment.**
  The file may have one more part, `secrets`: `{ "environment", "track", "repo", "names", "hosts" }`.
  They are the environment's name, the track and the repo as `environments.json` writes them, the names of its secrets at the start, 1 to 50, and the hosts of those secrets, 1 to 1,000, each an exact DNS name or `*.` before one.
  It holds no value.
  It never widens `hosts`: a host here that `hosts` does not allow is no error of the file, and a request to it is refused as not listed.
  A part that breaks a rule makes the whole file bad.
  A worker's start and restore write the part (`src/sessions/session-secrets.ts`).
  A Klyro from before it was built calls a file with it bad.
- **At a start,** `createEgressFile` makes a new token, picks a port and replaces a file an earlier run left.
  **At a restore,** `renewEgressFile` keeps port and token, which the session's settings name, and writes the hosts as they are now; when the file is missing or bad it throws and writes nothing.
  Both refuse a list with an entry the filter does not take, such as `example.com:99999`, and name the entry.
  Both take the environment too and refuse one that breaks a rule, without quoting it; a renewal without one removes it from the file.
- **The port** is one from 26000 to 26999, below the ephemeral ports of macOS and Linux.
  The search starts at a random one and skips a port another session's file names, also a bad file's when its port can be read, and one another program listens on.
  With none left, it throws.
- **Locks.**
  Both run under `egress-ports.lock`, waiting at most 10 seconds, while the caller holds `sessions.lock`, always taken first.
- **Reading it.**
  `readEgressFile` takes only a regular file with one link, of the current user and with no access for others, in a real folder.
  It follows no link and does not block on a FIFO.
  Anything else is bad, with a reason from a fixed list that quotes nothing of the file.
  An error of the machine, such as too many open files, is thrown.

What `klyro egress serve` does (`src/egress/serve.ts`, `src/egress/serve-log.ts`):

- **One instance per session.**
  The sessions' files say which: there is no admin interface.
  Beside them it reads the owner's environments, the secret store and the usual certificate authorities, only for a session whose file names an environment, the first two only once a request needs them ([Injection](#injection)).
  It scans them at its start and again a second after each scan ended, and reads a file again only when its device, inode, size or times changed.
  A scan does all reads, then all closes, then removes the certificate files no session needs, then does all opens.
  A good file opens an instance; a changed port, token, list of hosts or environment closes it, with its connections, and opens a new one; a missing or bad file closes it.
- **Two files that name one port.**
  The session that has the port open keeps it for as long as its file names it, and the other file counts as bad.
  With neither open, neither opens.
  A file that is bad for another reason does not count.
- **Errors.**
  An error of the machine, such as too many open files, leaves that session as it is.
  While the sessions cannot be listed, only the instances whose file is gone are closed.
  A port another program holds is tried again at each scan.
  All closes of a scan run at once and get 2 seconds together.
  No bad file, failed port or failed instance stops the others.
- **One at a time.**
  It holds `egress.lock` for as long as it runs; a second one exits 1 and names the holder.
  A lock whose process is gone, or that was last written before the machine started, is taken over.
- **Its end.**
  SIGTERM, SIGINT and SIGHUP close every instance and end it with exit code 0 within 5 seconds, also when a close hangs.
- **Who starts it.**
  Klyro only: the command refuses in a session, and the guard refuses the call.
  The help does not list it.
  A sandboxed worker cannot read the files, so a proxy it started would serve nobody.
- **The log** goes to standard output, one line each: the start, a port opened or closed, a bad file or a failed port with its reason, a refusal with its host, port and reason, an error's code, a use of a secret (`used <secret> on <host>: <method> <status>`, where the status is the host's or `failed`) and a misuse of a placeholder (`misused <secret> on <host>: <place>`).
  It holds no token, value, header, path, query or text of a file.
  A problem that lasts is printed once, one with the record of misuses (see "Misuse" in [Injection](#injection)) until a write succeeds.
  Per session, refusals and error codes together, uses, and misuses each get 20 lines a minute of their own, so that a worker cannot hide one kind behind another; the rest of each is counted in one line.
  A printed refusal or use is not printed again for an hour, a misuse not for a minute, and a session has at most 1,200 of each kind remembered.
  Uses and misuses are printed also while their instance closes, until its close has settled or its time is over, since a value may have gone out.

Which sessions use it, and when (`src/sessions/service.ts`):

- **The setting.**
  `sessions.network.egressProxy`, false by default.
  With it off, a session's settings, commands and jobs are as they were without the proxy.
  A change applies to the workers that start after it, and is best made while none runs: a worker that started before it cannot be restored.
- **Who.**
  A worker whose policy has an OS sandbox, on a runtime with `egressProxy`.
  No manager, no triage, no worker without the sandbox (`guard-only`) and none on Codex.
- **A start** makes the file with the hosts of the worker's policy, waits for the port and writes the settings with it, all before the worktree is made.
  When the port does not answer, no worker starts, and the text says to run `klyro install` and where the log is.
  When a later step fails and tmux has no session of that name, the file is removed.
  A start that does not use the proxy removes a file an earlier run left.
- **The secrets of a start.**
  For a worker with a track that uses the proxy, the start first looks up the environment of its track or its ticket's repo, before it takes the sessions lock, since the store can keep it waiting.
  With at least one entry that counts, the file gets the part `secrets`, with the names and hosts of those entries.
  The secret store is read once, for at most 30 seconds, and only the names in it are kept.
  When the environments or the store cannot be read, no worker starts, and nothing is made.
  A host that `sessions.network.allow` does not allow on port 443 stays closed.
  What the owner should know becomes a note: a binding or an entry that does not count, an entry without a value, such a closed host, or why there are no secrets at all.
  The notes end the detail of the `claimed` event, and `klyro session start worker` and the page's Start session show them.
  A note holds names, hosts and Klyro's own words, never a value.
- **A restore, and the watchdog's restart,** take the port from the file, so that the check of the launch record compares the same settings.
  A missing or bad file is the reason nothing starts, with the advice to start the session again.
  Under the sessions lock they then bring the file's hosts up to date and wait for the port, before anything is killed or started.
  After that wait a restart looks again whether the session is still stalled.
  Before that lock they look the secrets up again, as a start does, and the file gets the part of now, or none.
  When the lookup fails, nothing is killed or started, and the reason says why.
  The notes go to the job's log.
  A changed part makes the proxy close the port and open it again, within about a second.
  `klyro session restore --dry-run` does the lookup too, and writes nothing.
- **The job.**
  `klyro install` runs `klyro egress serve` as the job `egress`, kept running, with `UV_THREADPOOL_SIZE=64`, while the setting is on.
  With it off, the job stays, or comes back, while a session's file is left, and `klyro install` says so; once none is, `klyro install` removes the job.
  With a config that cannot be read, `klyro install` leaves this job as it is and says so.
- **While the proxy is down,** or restarts in an update, the workers that use it have no network, and their open connections end.
- **The check.**
  `klyro doctor` and System > Health show an `egress proxy` check (`src/doctor-store.ts`).
  It looks at every session with an egress file, whatever the setting says, and sends no token.
  It fails for a session whose port does not answer in the wait below, and when the sessions cannot be listed.
  It warns for a bad file, for files the machine could not read, and for the certificate of a session with secrets that is `missing`, `not readable`, `expired` (also with less than a day left, or not valid yet) or `not limited to its hosts`: exactly the hosts of the file's part `secrets`, and no address.
  It reads the certificate without following a link.
  When one is not right it looks again after 3 seconds, since the proxy makes a new one after a restore changed the hosts.
  A session with a finding whose egress file is then gone, or names another port or environment, was stopped or started meanwhile and is no finding.
  It names at most 5 findings, those that fail first, and no host, port, token or name of a secret.
  In a Klyro session it checks nothing.

How a session's commands get to it:

- **The wait** (`src/egress/ready.ts`).
  `waitForProxy` asks the session's port with a plain `GET http://klyro.invalid/` without credentials, until the answer is a 407 whose `Proxy-Authenticate` is `Basic realm="Klyro"`.
  A try takes at most 1 second, the next one starts 250 ms after a failed one, and after 10 seconds it gives up.
  It never gets or sends the token, since another program could hold the port.
- **The ports.**
  A policy's sandbox may name the port (`egressPort`).
  Claude Code's settings then get it as `sandbox.network.httpProxyPort` and as `socksProxyPort`, since Claude Code would otherwise start a SOCKS proxy of its own, another way out.
  The allowlist and `strictAllowlist` stay.
  Every session that has deny rules, whatever its role and runtime, with or without a sandbox or a port, may not read the files that hold the tokens, `session-env/**` in each config folder of Claude Code that Klyro knows ("[Session sandbox](#session-sandbox)"), and no instance sends a request to another's port ("Addresses" above).
  What these rules leave: a worker that does not use the proxy, or that started before them, while `sessions.network.allow` names this machine, can read a token that another session printed into its transcript, or, when it started before them, straight from `session-env/`, and use that session's port.
  So a session with secrets and a worker outside the proxy never run at the same time, whatever `sessions.network.allow` names, and a start, a restore and a restart check it under the sessions lock.
  Outside is every live tmux session whose name starts with `klyro-worker-`, unless it has a good egress file or its records show that it is on Codex with its sandbox, which takes no local address.
  While one runs, a worker starts or is restored without secrets, and the note names it; the same holds when Klyro cannot tell which workers run.
  While another session's egress file names an environment, or the machine cannot read that file, a worker that would be outside does not start and is not restored, also when tmux no longer has that session, since its port is still open.
  No session gets a secret while `CLAUDE_CONFIG_DIR` in Klyro's own environment is relative or holds a character that deny rules read as a pattern, since that folder is not covered.
  A config folder that only the `command` of a runtime sets stays unknown to Klyro.
  A process outside the sandbox, a manager's Bash and a worker without a sandbox (`guard-only`) included, can read the files and reach the ports: the rule holds for their file tools.
  A runtime without `egressProxy`, such as Codex, refuses such a policy.
- **The lines** (`src/runtimes/claude-code/shell.ts`).
  Claude Code gives a sandboxed command the proxy's address without credentials.
  For a session with a good egress file, the `session-start` hook adds lines that Claude Code runs before each command.
  They act only with `SANDBOX_RUNTIME=1` and an `HTTP_PROXY` that is exactly `http://localhost:` and digits, so a command outside the sandbox keeps its own network.
  They keep that port, which on Linux is that of a bridge inside the sandbox, and set `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `GRPC_PROXY`, in both cases, `DOCKER_HTTP_PROXY` and `DOCKER_HTTPS_PROXY` to the address with the user `klyro` and the token, and also `CLOUDSDK_PROXY_USERNAME`, `CLOUDSDK_PROXY_PASSWORD` and `GIT_HTTP_PROXY_AUTHMETHOD=basic`.
- **The certificate variables,** in the same lines and under the same two conditions, for a session whose egress file names an environment: `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `AWS_CA_BUNDLE`, `CARGO_HTTP_CAINFO` and `DENO_CERT`.
  Each holds the path of the session's `bundle.pem` ([Injection](#injection)), in place of a file the owner's own shell may name there; a company's authority still works when the system trusts it, since the bundle holds the system's.
  The path is quoted for the shell.
  A session whose path holds a line break gets none of them.
- **The placeholders,** after those and under the same two conditions: one `export` for each secret of the session that counts now, its variable set to its placeholder ([Placeholders](#placeholders)).
- **The token in that file.**
  It is written only when it holds nothing but letters, digits, `_` and `-`, as `createEgressFile` makes it, and only into a regular file with one link that belongs to the user, opened without following a link and set to mode 0600 first.
  The lines take the place of those of an earlier start.
  Otherwise no token is written, the hook says nothing of it, and the commands have no network, because the proxy answers 407.
  The token is also in the command line of the session's shells, which a program outside the sandbox that runs as the owner can see, and a sandboxed command of another session cannot.
- **What gets no network through it:** programs that speak only SOCKS, rsync and FTP, and on macOS git over SSH.

### The key relay

The key relay (`src/key-relay/`) stands between a program in a sandbox of Klyro's and the one AI provider it calls, so that the owner's API key never enters that sandbox.
A run of the `opencode` runtime uses it ("OpenCode" under [AI runtime](#ai-runtime)).
It is not the egress proxy, which passes a worker's traffic to many hosts and reads nothing inside a tunnel: a relay serves one run, knows one provider and reads every request.
It serves Klyro's own calls to a provider and gives no session a secret, so the rules of "Who gets secrets" in [Secrets](#secrets) stay as they are.

- **Where.**
  It runs in Klyro's own process, outside the sandbox, on a port of 127.0.0.1 or on a Unix socket with mode 0600 in a folder only the owner can enter.
  The program sends plain HTTP without a key to a base path that holds a token of 256 random bits, made at each start.
  Without the token every request gets 404.
- **What it sends.**
  Only `POST /v1/messages` to `api.anthropic.com`, or `POST /v1/responses` to `api.openai.com`, over HTTPS with the certificate checked, whatever the environment says.
  It sets every header itself, the key among them, follows no redirect and never tries again.
- **What it lets through** (`src/key-relay/requests.ts`).
  A list of what is allowed, at every level of the body: the one model, an output limit, tools that run in the program itself, and text, images and files inside the request.
  A part that names a URL, a stored file, a container or a remote server is refused, since the provider would fetch it and so carry the reviewed code away.
  A new field or type of a provider is refused until the list has it.
  The program gets 400 with the field's path and no value.
  What goes on is the checked body, written again.
- **What comes back.**
  A 2xx answer as it comes, and a failure without the key in it.
  A 401 or 403 is replaced by a text of the relay's own.
- **Limits of one run,** which a caller can only lower: 200 requests, 4 at once, 16 MiB for a body and 64 MiB for all, 32,000 output tokens and 10 minutes for a request.
  It has no limit in money: the owner sets that at the provider.
- **Its end.**
  Closing it ends every open request on both sides, removes its socket and forgets the key, which is in memory only.
  It writes no log, and counts only how many requests it had, refused and saw fail.

### Injection

The rules on a request (`src/egress/injection.ts`) and the connections around them (`src/egress/tls-end.ts`) are built, and an instance of the proxy that is given secrets uses both.
`klyro egress serve` gives them to the instance of a session whose egress file names an environment (`src/egress/serve-secrets.ts`, `src/egress/authority-files.ts`).
A worker's start and restore write the environment into the file, and with it the session gets the variables that make its tools trust the certificate ("The certificate variables" in [The egress proxy](#the-egress-proxy)).
No session's file tools can change the certificate files: every session has an `Edit` deny rule for `egress-ca/**` ("[Session sandbox](#session-sandbox)"), and none for reading them, since a worker's tools must.

The proxy swaps a placeholder for its value only when all of this holds:

- the placeholder is in the secret's configured header, which stands in the request once and which no `Connection` header names, and it is the header's whole value after the secret's prefix and one space.
  Header names and the prefix are compared without regard to case; the prefix is sent as signed;
- the request goes to one of that secret's hosts: the host the connection was opened to, the TLS server name and the request's `Host` are equal, and that name matches one of the secret's hosts; otherwise the request is refused;
- the request is over HTTPS, with the host's certificate verified.

**What it reads.**
The proxy ends TLS only for hosts that have a secret in that session's environment.
Every other allowed host stays a tunnel it does not read.

**What a placeholder is.**
`klyro-secret:` in lower case, then the longest run of ASCII letters, digits and hyphens, when that run is exactly the name of one of the session's secrets.
Any other text passes as it is.

**The form of a request inside TLS.**
The proxy refuses one that two servers could read in two ways, or that could bring a value back.
It checks in this order:

1. The body's length is said at most once, by one `Content-Length` of digits or one `Transfer-Encoding: chunked`; otherwise 400.
2. `CONNECT` and `TRACE` get 400.
3. The target is a path that starts with `/`, or `*` for `OPTIONS`; otherwise 400.
   It goes on byte for byte.
4. An `Upgrade` header gets 403.
5. `Host` is there once and names the host and port of the connection; otherwise 400.
6. Every placeholder is where it may be; otherwise 403.
   The target is searched as it is and percent-decoded once.

**The headers sent on.**
`Host` is the checked host.
The other headers keep their order, spelling and repeats, but these are not passed on: every header that `Connection` names, and `Connection`, `Keep-Alive`, `Proxy-Connection`, `Proxy-Authorization`, `Proxy-Authenticate`, `TE`, `Trailer` and `Expect`.
So the session's own proxy token never reaches a host.
A tool that needs `Expect`, `TE` or trailers to reach the host works without them or not at all.

**The body** is searched as it streams, also for a placeholder cut between two chunks, and the last byte of a placeholder is never sent.

**The connections.**
What an instance does for a host that its certificate authority covers:

- **The client's side.**
  A `CONNECT` passes the checks of every other one: the token, the list, the addresses.
  The instance then answers 200 without dialing and ends TLS itself, 1.2 or newer, for HTTP/1.1 alone.
  A client that names another server in TLS, or none, or that sends no TLS, is closed without an HTTP answer.
  What Node's strict parser refuses gets 400.
- **Each request.**
  The instance asks which secrets count now, applies the rules, looks the host up again and checks its addresses, and only then asks for the values.
  So a removed secret stops working on the next request, also on an open connection.
- **The host's side.**
  One new TLS connection per request, 1.2 or newer, to a checked address, with no session kept.
  The host's certificate must be valid for the host by Node's own list of authorities, and nothing turns that check off, `NODE_TLS_REJECT_UNAUTHORIZED` included.
  No byte of a request is written before.
- **The host's answer** goes back as it comes, with its repeated headers and without those that are only about the connection to the host.
  A 1xx answer is not passed on; the instance answers `Expect: 100-continue` itself.
  An answer that breaks off ends the client's connection with a reset, never cleanly.
- **Its own answers.**
  One line, after which the connection closes: 403 or 400 by the rules, 502 when the secrets, the values, the host or its certificate fail, 504 past a limit.
  No answer, callback or error holds a value.
- **Limits.**
  10 seconds to make the host's certificate, 10 for the client's TLS handshake, 60 for the next whole request head, 10 for the secrets and 10 for the values, and 30 for the connection and the TLS handshake to the host together.
  These connections count toward the 256.
- **What it tells whoever started it.**
  Each use of a secret, once, when its request ends: the secret's name, the host, the method, the path without its query, and the status the host answered or `failed`.
  And each misuse: the name, the host and the place.

**Where a session's secrets come from.**
For a file that names an environment:

- **Which count** is asked of the owner's environments at each request inside TLS, for the file's track and repo.
  The entries that count are given, but only those whose name is in the file, and only while the answer is the environment the file names.
  So a removed entry, an entry whose signature no longer counts and a new binding hold from the next request, and an entry added later waits for the session's next start.
- **A value** comes from the next read of the secret store and is kept nowhere, so a replaced one holds from the next request.
- **Reading the store.**
  The process reads it in one place for all sessions: one read at a time, and the next one starts a second after it ended at the soonest, so that others get the store's lock.
  A read answers every call that waited when it started; a call that comes while one runs waits for the next.
  No read starts for calls that are 10 seconds old, which the instance has answered with 504 by then.
- **Errors.**
  When the environments or the store cannot be read, the client gets 502, and the log the code `ENVIRONMENTS_UNREADABLE` or `SECRET_STORE_UNREADABLE` and nothing of the error.

**Without TLS** a request is checked in its head alone.
A placeholder in its target or any header, the right one too, is refused, and no value is ever put in.

**The certificate authority** that lets it end TLS is limited to such hosts by X.509 name constraints.
It is made in memory by the process that uses it, not per install.
The part that makes it and its hosts' certificates is built (`src/egress/authority.ts`), and `klyro egress serve` makes one for each session whose egress file names an environment.

- It is trusted only inside sessions that have secrets, through their environment, never in the system's or a browser's trust store.
- A program that reads none of the certificate variables does not trust it, so its requests to a secret's hosts fail; other hosts are tunnels and work as before.
  Such are the programs that ask only the system for its authorities, Go programs on macOS among them, and those that pin a certificate or bring a list of their own.
- Its certificate is in two files that a sandboxed command can read, in the folder `egress-ca/<session>/` of the state folder, mode 0700: `ca.pem` holds it alone, and `bundle.pem` after the usual authorities, those of Node and of the system, each once, for a tool that takes one file in place of its own.
  When the system's cannot be read, the log says so and the bundle goes without them.
  Both files are written before the session's port opens.
  When the authority or a file cannot be made, the port stays closed, the log says so, and the next scan tries again.
- The folder goes once the session's file is missing, bad, in conflict with another one or names no environment.
  It stays while the file cannot be read for an error of the machine, and when the proxy ends: its next start makes new authorities and writes the files again.
  A program that read the old files then refuses the new authority until it is started again.
  No link in the place of the folder is followed.
- Its private key cannot be exported and exists only in the memory of that process, where no session can read it.
  Nothing stores or rotates it: a new authority replaces the old one.
- It signs only for the exact names its hosts allow, checked before each signing.
  A name constraint alone would also allow the subdomains of an exact host.
- It is made again when a host outside its constraints is added.
  A running session keeps the old one until its next start.
- It signs with ECDSA on P-256 with SHA-256 ([crypto policy](docs/security/crypto-policy.md#signatures-klyro-makes)) and lasts 365 days.
  A host's certificate never outlasts it, and it gives none in its last day.

**Misuse.**
In traffic the proxy reads, the placeholder of one of that session's secrets in the wrong header, a body, a query or a path, or on another secret's host, is refused and recorded, and the track's manager gets a `secret-misuse` event.
The owner gets a "Needs you" item, which stays until they settle it.
A placeholder in a request with a wrong target or `Host` counts too, since that is how one is replayed to another host.
A request refused for its framing, its method or an upgrade records none.

The record, the event and the item are built.
A worker decides how often it misuses a placeholder, so all three have limits.

- **The record** is `misuse.json` in the state folder (`src/egress/misuse.ts`): `{ "version": 1, "sessions": [{ "session", "track", "first", "last", "secrets": [{ "secret", "places": [{ "place", "host", "count" }] }] }] }`.
  It is owner-only, changed under `misuse.json.lock` and written atomically, and no session may read or edit it.
  - A session has one entry, also when it starts again under its name.
    The entry has each secret once (50 at most) and each place once (`plain`, `host`, `path`, `query`, `header`, `body`), with the host of the first misuse there, so that a harmless misuse hides no later one of another kind.
    `track` is that of the newest misuse.
    `first` never changes, and a new entry after a removed one gets a later `first`.
  - It holds 1,000 entries at most.
    When it is full, a new session's misuses are only in the proxy's log, which says so once.
    A 51st secret of a session is left out in the same way.
  - It holds no value and, but for the host, no text of a request.
- **Who writes it.**
  Only `klyro egress serve` adds to it, for all sessions together and beside its scans, which never wait for it; the owner's settling only removes an entry.
  It counts in memory, also what the log leaves out, and adds the counts to what the file holds then: at once for a secret and place of a session that it has not written yet, else at most once in 10 seconds.
  - It waits at most 5 seconds for the lock.
    When the lock is not free by then, or the file cannot be read, is no valid record or cannot be written, the file stays as it is, the counts stay in memory, the log says so once with a code until a write succeeds, and it tries again every 10 seconds.
    After such a try, or one that left something out, the next comes no sooner than 10 seconds later.
  - At its end it writes what it has beside the closes, and once more after them.
    That ends 1 second after the closes, so the whole end takes 3 seconds at most.
    A crash loses what was not written yet.
- **The event.**
  Each clerk run reads the record (`src/pipeline/secret-misuse.ts`), also when GitHub cannot be reached and for a paused track.
  An entry of a registered track gives one event, about its first secret with the place `host`, else with `plain`, else its first secret and place.
  Each further secret with `host` or `plain` gives one more, up to five per entry.
  The event names the session, its ticket while the session is listed, the secret and the place in fixed words.
  It does not name the host: under a `*.` host a worker chooses the name, and a manager acts on events.
  - What was told is in `sent` of `clerk.json` for as long as the entry is there.
    When the record cannot be read, the run's notes say so with a code, no event is sent and nothing told is forgotten.
- **The item.**
  `GET /now` reads the record each time and has one item per entry, also when the session is gone or the track is not registered (`src/web/needs.ts`).
  It asks "Did … misuse a secret?", with the session's ticket while the session is listed and its name otherwise, and says how many requests the proxy stopped and when the last one was.
  - It names every secret with the place `host`, then every one with `plain`, then five of the others, and counts the rest, so that no serious misuse hides among harmless ones.
  - It gives the host of the first misuse, with control and direction characters escaped.
    Where a count is above 1, it says that later requests may have gone to other hosts.
  - It does not say that no value was sent, which the proxy cannot know.
  - A record that cannot be read gives one item of its own, which quotes nothing of the file and says that the owner can move it away.
    The other items stay.
- **Settling** removes the entry of one session, under the record's lock, and changes nothing else: the secret, the session and its placeholder stay as they are.
  The next misuse of that session makes a new entry, and so a new item and a new event.
  - On the page, "Settle" (`settle-misuse`) sends what the item showed: the entry's `first` and its number of secrets with a place.
    When the entry is another one or holds more by then, nothing is removed and the owner is asked to look again.
    A count that grew does not matter, so a worker that goes on cannot keep the owner from settling.
  - `klyro secret misuse` lists every entry in full, and `klyro secret misuse settle <session>` removes one as it is then and prints what it removed.
  - It waits at most 5 seconds for the lock, and refuses while the record cannot be read.

**What it cannot see.**
In a tunnel, or in a compressed or encoded body, a placeholder goes unnoticed.
What leaves there is the name, never the value.

**Text for the tracker and the code host.**
A worker's Klyro commands that post text there refuse text that holds the exact placeholder of a secret in its environment.
An example with another name passes.
klyro-sh/klyro#1192 built this, in the check that every request that writes passes (`src/secret-store/outgoing.ts`, "[Redaction and leak detection](#redaction-and-leak-detection)"), so no command has a check of its own.

- **Whose.**
  Only in a worker's session, and only the names in that session's egress file, whether or not the owner's entries still count, since its shell can still hold the placeholders.
  The owner, the clerk, the runner, a manager and the triage are not checked for placeholders.
- **What is found.**
  A placeholder as "What a placeholder is" above says, anywhere in a text.
  One that is split, encoded or in other letter case goes out.
- **On a hit** the whole request is not sent, and the error names the secrets and says to write a name without `klyro-secret:` before it.
  A quality gate report made from a text that holds one sets no status, so the head keeps the one it had.
- **When it lets a text pass.**
  The file is read only for a text that holds `klyro-secret:`.
  When it is missing, bad, cannot be read or names no environment, the text goes out: a placeholder opens nothing, so this must not stop a worker's pull request.
- **What it is not.**
  It stops a slip, not a worker that wants to get past it.
  The role and the session come from the command's own environment, and nothing here proves them, so a command that runs with other values of `KLYRO_ROLE` or `KLYRO_SESSION` is not checked.
  What could get out that way is a secret's name, which opens nothing; the check for stored values does not depend on them.
- **Not checked:** what `klyro worker push` pushes, since code may name an example, and what a session hands to Klyro, such as `klyro worker ask`, since a worker has to be able to say which placeholder does not work.

### Broker commands

A broker command is for use that is not HTTP, such as a database client.
It is a command the owner approved, named exactly with its fixed arguments, which Klyro runs outside the sandbox with the secret in its environment.
It follows "Credentials as processes" ("[Session sandbox](#session-sandbox)").

The entry is built: what the owner signs, its rules, the check of its signature, and the routes and commands that store, show and remove it (`src/environments/`).
So is the run, `klyro worker run <name> [argument...]`
(`src/broker.ts`), which "How it runs" below describes.
Until klyro-sh/klyro#1196 tells a worker which commands it has, the owner names the command and its arguments to the manager or in the ticket.
The Environments page shows the commands and asks for their signature (see "[Web UI](#web-ui)").

A broker command in an environment has a name, as a secret has, and:

| Part | Rule |
| --- | --- |
| Program | Its full path, at most 1000 characters, with no `.`, `..`, repeated slash or slash at the end, and not a refused program. |
| Arguments | 0 to 32, in order. Each is a fixed text of at most 1000 characters, or a place the worker fills in: a kind, and a fixed prefix of at most 200 characters, possibly empty, that Klyro puts right before what the worker gives. At most 8 places. |
| Variables | 1 to 10, each with the name of a stored secret, sorted and none twice. The variables a secret cannot name ("[Environments](#environments)") are refused here too. |

None of these texts holds a control character.
The rules hold when a command is stored and at each read.
A command that does not count affects no other and no secret.
Its secrets need no entry in the environment.

A place has one of these kinds, each a pattern over the whole text the worker gives:

| Kind | What it takes |
| --- | --- |
| `number` | `^(?:0\|[1-9][0-9]{0,17})$` |
| `word` | `^[A-Za-z][A-Za-z0-9_]{0,63}$` |
| `date` | `^[0-9]{4}-[0-9]{2}-[0-9]{2}$`, and a day that exists |
| `uuid` | 8, 4, 4, 4 and 12 hexadecimal digits with hyphens, in either case |

- **Who may run it.**
  It belongs to an environment, and only a worker with that environment may run it.
- **What the worker supplies.**
  The command's name, and arguments of the kinds the signed entry allows, which are none by default.
  Nothing else: its standard input is empty.
- **Arguments.**
  No argument may choose where the command connects, name a file to run or read settings from, or make it start another program.
  So each argument kind is a fixed pattern that Klyro defines, never free text.
  The pattern limits the text: none allows a dot, a slash, a colon, `=`, `@`, a space or a hyphen at the start, so the worker's text alone is never an option, a path with a folder or a host name with a dot.
  A `number` can still be read as an address (`2130706433`), and a `word` as a host name without a dot or a file in the working folder.
  The owner judges at signing whether a place, with its prefix, can choose a host or a file.
- **Never a shell or an interpreter.**
  Klyro refuses a known one, by the last part of the program's path in any case, also with a version at its end (`ruby3.3`):
  - shells: `sh`, `bash`, `rbash`, `dash`, `zsh`, `ksh`, `mksh`, `yash`, `fish`, `csh`, `tcsh`, `ash`, `busybox`, `nu`, `elvish`, `xonsh`, `pwsh`, `powershell`;
  - interpreters: `node`, `nodejs`, `deno`, `bun`, `tsx`, `ts-node`, `python`, `pythonw`, `ipython`, `pypy`, `ruby`, `irb`, `jruby`, `perl`, `php`, `lua`, `luajit`, `osascript`, `tclsh`, `wish`, `expect`, `r`, `rscript`, `java`, `jshell`, `groovy`, `scala`, `julia`, `ghci`, `elixir`, `iex`, `erl`, `escript`, `awk`, `gawk`, `mawk`, `nawk`, `swift`, `dotnet`, `guile`, `racket`, `sbcl`;
  - programs that start others: `env`, `command`, `xargs`, `find`, `parallel`, `nohup`, `setsid`, `nice`, `ionice`, `taskset`, `flock`, `time`, `timeout`, `stdbuf`, `script`, `watch`, `caffeinate`, `arch`, `sudo`, `doas`, `su`, `runuser`, `pkexec`, `chroot`, `nsenter`, `unshare`, `systemd-run`, `sandbox-exec`, `launchctl`, `open`, `screen`, `tmux`, `strace`, `gdb`, `lldb`, `vi`, `vim`, `nvim`, `emacs`, `docker`, `podman`, `nerdctl`, `kubectl`, `make`, `gmake`, `cmake`, `ninja`, `just`, `rake`, `mvn`, `gradle`, `brew`, `nix`, `npm`, `npx`, `pnpm`, `pnpx`, `yarn`, `corepack`, `bunx`, `pip`, `pipx`, `uv`, `uvx`, `poetry`, `gem`, `bundle`, `cargo`, `go`, `git`, `gh`;
  - programs that send to any host: `curl`, `wget`, `ssh`, `scp`, `sftp`, `rsync`, `nc`, `ncat`, `netcat`, `socat`, `telnet`, `openssl`;
  - Klyro and the AI runtimes: `klyro`, `claude`, `codex`, `opencode`.

  For every shell of the first list, and for `node`, `python`, `pypy`, `ruby`, `perl`, `php` and `lua`, a digit, `-` or `.` after the name is enough, whatever follows (`python3-intel64`, `bash-static`).
  This is the name alone; each run also looks at the file, and holds the name of its real path to the same list.
  For any other program the owner judges this when signing, and the signing page says that the program runs outside the sandbox with the secret.
- **The checks of a run.**
  They come in this order, all before the secret store is opened and before anything starts.
  A refusal is in Klyro's own words, and repeats no argument and no name that is not of a name's form.
  1. Klyro's folders are the default ones under the account's real home, so a caller cannot name forged ones.
  2. The caller is a worker's session in its worktree's top folder; its ticket and its track come from its record.
  3. Its egress file is good, so that its other commands run in a sandbox behind Klyro's proxy ("[Placeholders](#placeholders)", "Who gets secrets").
     The other reasons there to start a worker without secrets are about the session's port, which a broker command does not use.
  4. Its track or repo is bound to an environment, and to the one that its egress file names, if it names one.
  5. The environment has the command, and it counts at this read.
  6. There are as many arguments as places, and each fits its place's kind.
  7. The program is an executable file, neither it nor a link on the way to it is where a session can write, and its real name is not a refused one.
     A script with a `#!` line may run: the owner signed that file, and a small wrapper is a good way to fix what a program may do.
     At least one folder of the program's `PATH`, which "How it runs" names, is left.
  8. No argument, as the program gets it, and no place's prefix alone, names a path where a session can write, itself, by its real path or through a link: a worker could have written that file after the owner signed its path.
     Klyro looks at an argument that is a full path, or has one after its first `=`.
- **How it runs.**
  - One run at a time for each session; a second call is refused and waits for nobody.
  - One read of the secret store, for at most 30 seconds.
    An error of it is not repeated, and a secret without a value is a refusal that names the secret.
  - By its path as signed, without a shell, in a process group of its own, with an empty standard input.
    Right before the start Klyro looks once more whether that path still leads to the file that the checks looked at, neither replaced nor written to since, and refuses when it does not.
    A place becomes its prefix with the worker's text right after it, as one argument.
  - With an environment built from nothing: `PATH`, `HOME` and `TMPDIR`, `LC_ALL` (`en_US.UTF-8` on macOS, `C.UTF-8` on Linux), which a command cannot change, and the command's variables.
  - With a fixed `PATH` of Klyro's own: `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`, `/opt/homebrew/bin` and `/usr/local/bin`, in this order, without those that are missing or that a session can write.
    Nothing of the caller's `PATH` gets in, neither a folder nor the order, so a worker cannot choose which program a signed one starts by its bare name.
  - In a new, empty folder of Klyro's config folder, which is its `HOME` and `TMPDIR` too.
    Sessions cannot read there, so a history or cache file with the secret never reaches the worker.
    It is removed after the run, and a run first removes those left for more than an hour.
  - For at most 5 minutes and 1 MiB of output over both streams.
    At a limit, and when `klyro` gets SIGTERM, SIGINT or SIGHUP, the whole group gets SIGTERM and then SIGKILL, and nothing of the output is shown, since a cut can leave a part of a value.
  - `klyro worker run` exits with the program's code, and its last line on standard error names a code other than 0.
- **Its output.**
  Both streams are kept whole until the program ends, and each then goes to the caller's own stream of that name.
  Terminal sequences and control characters are taken out, and `left out: it holds a stored secret` stands for each line that held a value of the secret store, before or after that, as it is or in a form of "[Redaction and leak detection](#redaction-and-leak-detection)".
  It stands for the whole stream when a value spans lines.
  The password of a stored URL is looked for too, as written and percent-decoded, when it has 8 characters or more; only here, since in a text for GitHub it could be an ordinary word.
- **Its secret.**
  A secret used only by broker commands names no host, header or placeholder variable, and the proxy never injects it.

### Redaction and leak detection

This is the second line of defence, for a value that got past the rules above.

- **What Klyro sends to GitHub and Linear** is refused when it holds a stored value, as it is or in one of the forms that **Stored secrets** in "[Quality gate](#quality-gate)" names.
  This part is built (`src/secret-store/outgoing.ts`).
  The forms include the private key inside a value, such as a push key in its line of JSON; the same key converted to another format is not one of them.
  - **Refused, not cleaned.**
    The whole request is not sent, and the error names the secret and its form, never the value.
    A text with a part replaced could lose a brief or the line that closes a ticket, and nobody would learn that the secret is out.
  - **What is checked.**
    Every request that is not a read, right before it is sent, in the process that holds the sign-in: each text in it and in its address, but not the sign-in token.
    Only the request that ends the App's token (`DELETE /installation/token`, with no parameters) is left out: it carries no text, and the token has to end also while the store cannot be read.
    A GraphQL request counts as a read only when its document starts as a query and has no mutation in it.
    No setting turns the check off.
  - **When the store cannot be read,** nothing is sent, a status change and a merge included, since a check that did not run is never a pass.
    The error says so each time.
    With nothing stored, nothing is decrypted.
  - **The values** are in that process's memory alone, for at most 60 seconds after they were read.
    The names are listed at every check, so an added or removed secret counts at once; a value that another process replaced can be missed for that time.
  - **A report.**
    `klyro check report` cuts and changes texts, so what it was made from is checked first, as it was read.
    A report withheld for a stored secret still fails `klyro/security` when the pull request's body already holds the value, or a placeholder of the worker's session, and so cannot be written.
  - **A second check, for placeholders,** comes after this one in a worker's session: "Text for the tracker and the code host" in [Injection](#injection).
    Unlike this one, it lets the text pass when it cannot read what it needs.
- **What a session hands to Klyro** is refused when it holds a stored value, in one of the same forms, before it gets into Klyro's records or another session.
  klyro-sh/klyro#985 built this part (`src/commands/session-texts.ts`).
  - **The commands.**
    Those whose texts Klyro keeps or types into another session: `friction add` and `handle`, `finding add` and `dismiss`, `remember`, `forget`, `worker ask`, `decision post`, `ask-again`, `ask-finding` and `withdraw`, `overlaps accept`, `track name`, `ticket status`, `config set`, `session start` and `send`, and `ticket close`, whose note also goes into an event.
    The arguments, the options and the file are checked before the command does anything.
    The file also lists every other recorded or `worker` command with the reason it is not checked, and a test fails while a new one is in neither list.
  - **On a hit** nothing is recorded, sent or started.
    The error names the secret and its form, never the value or a part of the text.
  - **When the store cannot be read,** the command runs, and one line on standard error says that its text was not checked and why: a worker must still be able to ask its manager why nothing works.
    The owner accepts that a value can then reach a local record, another session's conversation or the model that makes a decision's second pick.
    What such a command writes to GitHub or Linear is still refused.
  - **A session's screen.**
    `klyro session peek` and the web app's peek leave out each line that holds a value, and the whole screen when a value in base64 is wrapped over several lines.
    The command's last line, on the input box, is always printed: it is one of Klyro's fixed texts, and a last line that is not one of them is cleaned with the rest.
    While the store cannot be read, both show the screen, and the command says so on standard error.
  - **A push's title.**
    A decision's question that holds a value is replaced with a fixed title before it goes to Apple or Google, and so is one that could not be checked ("[Push notifications](#push-notifications)").
  - **Klyro's own texts,** such as job errors, `klyro doctor` and the clerk's notes, are not checked: the code that reads the store repeats no value in an error, and what sessions hand in is checked before it can reach such a text.
- The quality gate's scan fails on a pull request whose commits hold one.
  This part is built: "[Quality gate](#quality-gate)", **Stored secrets**.
- A value shorter than 12 characters is refused when it is stored, since redacting it would garble ordinary text.
  This rule is built.

### Asking for a secret

A worker that lacks a secret asks for it through the decision inbox, by name, host and reason.

- The request changes nothing.
  Its text is shown escaped and as the worker's words, since injected text may have written it.
- The owner types the value on the local page only, and signs the addition to the environment with the exact host, header and environment in view.
- The value is never in the decision, the event log or the inbox.

### Audit

Every injection and every broker run is recorded: time, session, ticket, secret name, host, method, path without the query, and outcome.
Never a value.

### Known limits

The owner accepts these.
klyro-sh/klyro#336 adds what its tests with a hostile worker find.

- **What the key allows.**
  A worker can use a secret for anything the key allows at its hosts, so the owner gives a key with the least rights.
- **A host that echoes.**
  A host that echoes request headers in its answer can show the value to the worker, so such a host must not be given a secret.
- **Processes outside the sandbox.**
  A process that runs outside the sandbox as the owner's OS user, a manager's Bash included, can reach the store, the keychain, the proxy and the file of registered passkeys.
  Only the deny rules and the guard stand in its way.
- **Placeholders that go unnoticed.**
  A request without TLS is checked in its head alone, so a placeholder in its body goes on.
  So does one in a body that is compressed, percent-encoded or in base64, one in HTTP Basic sign-in built from it, and one percent-encoded twice in a target.
  What leaves is a name, never a value.
- **Hosts that cannot have a secret.**
  One that needs HTTP/2, such as most gRPC services, or a WebSocket, and one whose certificate comes from a private authority.
- **Programs that bring their own trust.**
  A program that pins its certificates or brings its own list of authorities refuses the proxy's certificate.
  It then gets no connection to a secret's host, never an unprotected one.
- **A body refused halfway.**
  A placeholder late in a body stops the request there, so the host may have got the part before it, with the value in its header.
  That use is recorded.
- **Connections that stall.**
  A body or an answer that stops moving has no limit, as in an open tunnel, and takes one of the session's 256 connections.
- **Redaction.**
  It misses a value that is split or encoded another way, and a part of a value.
  Of a broker command's secret only the password of a URL is looked for by itself, when it has 8 characters or more, so the owner signs a program that prints no part of a secret.
  It does not cover the web terminal, which passes on a session's screen as it is drawn, a session's own transcript, which its runtime writes, what a runtime's hooks record of a session, or what the owner's own MCP client writes through `klyro mcp`.
- **The environments file.**
  A process that can edit it outside the sandbox can delete an entry, so that a track falls back to its repo's environment, or put back an older signed one.
- **Broker programs.**
  A broker program that treats an allowed argument as a command or a file can run it outside the sandbox.
  A place's pattern limits the text alone: a `number` can be read as an address, and a `word` as a host name without a dot or a file in the working folder, so the owner judges at signing whether a place can choose a host or a file.
  The list of refused programs is not complete, and a renamed interpreter passes it.
  A program, a script or not, that starts another one by its bare name gets the first of that name in the fixed folders of "[Broker commands](#broker-commands)", which can be another one than the owner means, so the owner signs one that uses full paths.
  A path that an argument holds in another way (`-f/path`), a relative one, and one inside a file or a script are not checked for being where a session can write.
  Klyro looks at the files before the start, and at the program once more right before it, but what changes in the moment after that is not seen, and the files that arguments name are not looked at again.
  A manager's session, which has no sandbox, can change a program that the owner's own tools can, such as one of Homebrew.
  While a program runs, any process of the owner's OS user that is outside a sandbox can read its environment, and so the secret: a manager's or the triage's session could.
  A worker's sandboxed command cannot: on macOS its sandbox refuses the read (`kern.procargs2`) for a process it did not start.
  That was tried by hand and has no test, and it was not tried on Linux.
  A program that leaves its process group, or starts one that does, outlives the limit of a run.
  When `klyro` is killed with SIGKILL, the program goes on until it ends, and its folder stays until a run an hour later.

## Components

| Component | Runs as | Job |
| --- | --- | --- |
| `klyro` CLI | on demand | One binary with subcommands for every job: `track`, `ticket`, `runner`, `clerk`, `inbox`, `settings`, `status`, `install`, `update`, `doctor`, and `check` for the quality gate. |
| Runner | scheduled, every `runner.intervalMinutes` (15 by default, 5 to 60) | The job ticks every 5 minutes (`klyro runner --scheduled`) and runs at the first tick after the interval, or after the machine started, so a new interval applies with no `klyro install`; a tick that is not due reads only local files and prints nothing. A run first restores the sessions a reboot or a tmux crash ended (see "Restoring sessions"). Then a gate step checks for a startable ticket without a model call. With none, it exits. |
| Clerk | scheduled, every 10 minutes | Follows PRs and CI, merges, keeps the ready floor, writes events for managers, and asks the owner whether to close a finished track. Then runs the janitor (see "Janitor"). |
| Daily | scheduled, every hour | The daily snapshot, the friction triage, the weekly scorecard, the fetch of what updates follow (`updates.channel`) for System > Updates and, once `releaseReminder.repo` is set, the check whether a release is due, which with `releaseReminder.versionPullRequest` also opens the pull request that sets its version ("The release reminder"), each only when it is due; last, the SBOMs of the default branches and the removal of old ones ("Quality gate", **SBOM**). |
| Auto update | scheduled, every 10 minutes | Code only, no model. Acts per `updates.*`: with `updates.auto` on, it checks what `updates.channel` follows once a check is due, and starts an update when there is something newer (see "Updating"). |
| Sessions | `claude` CLI under tmux | Managers and workers are terminal sessions that Klyro starts, messages, and stops. Each starts with its own settings file (`--settings`): see "Session sandbox". |
| Event bus | files under the state directory | The clerk appends events; a manager waits on them with a cheap blocking wait instead of polling with model calls. |
| Web server | scheduled, kept alive (`klyro inbox serve`) | Serves the web UI and its JSON API (see "API") on the loopback addresses as `http://localhost:<inbox.port>` (6767), and with remote access on, a second listener behind `tailscale serve` (see "Remote access"). Sends the push notifications (see "Push notifications"). |
| Claude Code plugin | inside each session | `plugin/` in this repo, loaded with `--plugin-dir` (setting `runtimes.claude-code.plugin`). The rules each session starts with, the `klyro:manager`, `klyro:worker`, `klyro:brief` and `klyro:klyro` skills, a `klyro` command on the session's PATH, and a guard that refuses merges, approvals, force-pushes, pushes to the default branch and hand-set commit statuses (and, for a worker, edits to its brief or labels), downloads piped into a shell, credential paths and `.env` files outside the session's folder, printing the GitHub token, pushes to another host, global git or registry config changes, and starting `claude` with other permissions or settings. The `klyro:decision-brief` skill says how to ask the owner. Its hooks also refuse `AskUserQuestion` while the owner is away (and always for a worker), mark the owner's own prompts, tell a session that starts while the owner is away, and record each session's activity for the session watch. The `klyro:triage` skill runs the daily friction triage, and the `klyro:gripe` skill files a problem the owner reports in a session. Three helper agent types take a session's mechanical work on a smaller model with only the tools it needs: `klyro:klyro-lookup` (Haiku, single-pass read-only lookups), `klyro:klyro-gatherer` (Sonnet, multi-step read-only gathering) and `klyro:klyro-editor` (Sonnet, bulk edits in named files, no commits); judgement work stays on the default agent. The `klyro:klyro-premise-checker` and `klyro:klyro-brief-reviewer` agents are the read-only Opus helpers of the brief review. The `klyro:klyro-security-reviewer` and `klyro:klyro-code-reviewer` agents are the read-only Opus reviewers of the quality gate. |

### Janitor

Workers leave worktrees with large dependency folders, branches and Docker resources behind.
The janitor removes them once nothing needs them, and only what Klyro made.
It also closes old findings.
It is code only: no model call.

- **When.**
  When a worker is stopped, its stop removes the worktree (as before) and the janitor removes its `sent/` file and, once the worktree is gone, its Docker resources; `session stop --keep-worktree` keeps them, since the worker may resume.
  What it could not do goes to `janitor.log`.
  After each clerk run, the janitor sweeps, at most every `janitor.intervalMinutes` (60), on the ticket states the clerk just read.
  `klyro janitor run` sweeps at once; `--dry-run` lists what it would remove, the space it frees and the findings it would close.
  `klyro janitor status` shows the last sweep.
- **Worktrees.**
  A worker that waits to be restored counts as a live session: a `gone` worker whose ticket, as the clerk last read it, is open and `working`, `review` or `held`, whose track is registered and not closed in the copy restore's reads keep (one with no kept copy counts as open; no GitHub call), whose worktree is there, and whose run neither exited (`exited.json`) nor ended on purpose, by restore's own rules (`awaitsRestore`).
  Its worktree is not inspected or removed.
  Once it has waited `janitor.reportKeptAfterDays` since its start or its last activity, whichever is later, it is listed as kept with no size and reported once as `worktree-kept`, telling the manager to run `klyro session restore --dry-run`.
  When `tracks.json` cannot be read, the sweep removes no worktree and no Docker resource, notes it, and `disk` warns until a sweep reads the tracks.
  A folder under `worktrees/` goes when no live session runs its ticket, the ticket is not `klyro:working`, it has no uncommitted change (untracked files count), no local-only files (an ignored file outside `janitor.disposableIgnored`, the dependency, build and cache folders such as `node_modules`, `dist`, `.venv`, `.zuke`, `.dart_tool`; so `.env*` or a `*.sqlite` keeps it), no commit made on a detached HEAD that no branch holds (the steps of a rebase that finished on the ticket's branch do not count; those of an aborted one, and a commit made by hand while one was stopped, do), and every commit is on GitHub: on a remote branch, or under a head of the owner's PR the clerk last read (`clerk.json` keeps them, so a branch GitHub deleted after the merge still counts).
  For a done or closed ticket with commits on neither, the janitor fetches each of its PRs' heads once from github.com into `refs/klyro/pull/<n>` and checks again.
  Anything else is kept and listed with its size and reason.
  Sizes are measured only for folders the janitor may act on, one `du` per folder, reused while the folder is unchanged; a folder not measured in time reads "size unknown".
  A kept worktree untouched for `janitor.reportKeptAfterDays` (7) is reported once to its track's manager as `worktree-kept`; the report is remembered until the folder is gone, and an unreadable `janitor.json` counts every kept worktree as reported.
  A folder of a ticket on no track, or one that is not a worktree of Klyro's clone, is kept and listed.
- **Branches.**
  In Klyro's own clones only (`repos/`), never the owner's checkouts: `git worktree prune`, then each `klyro/<n>` branch whose ticket is done or closed, not checked out, and whose tip is on GitHub by the same test, is deleted.
  No other branch is listed.
- **Session files.**
  `sessions/<name>/` and `handoff/<name>/` folders and `sent/` files of sessions no longer in `sessions.json`.
  A gone worker of a finished ticket is forgotten once its worktree is removed.
- **Docker** (`janitor.docker`, default on).
  Each worker starts with `COMPOSE_PROJECT_NAME` set to its session name, and its playbook labels plain `docker run` and `docker build` with `klyro.session=$KLYRO_SESSION`.
  A container, network, volume or image is a session's when a compose project or `klyro.session` label names a worker session, its compose working folder or a bind mount lies inside a Klyro worktree, or (images) a tag starts with a worker session's name.
  Signs that disagree, such as a Klyro label with a compose folder outside Klyro, leave it alone.
  The worktrees folder is matched both as Klyro names it and by its real path.
  An image's labels count only when it is tagged for that session or has no tag outside Klyro's (an image built `FROM` a worker's image inherits its labels).
  Resources of sessions that are not live are removed; a worker that waits to be restored keeps all of its resources, like a live session; while a session's worktree is still there and its ticket is not done or closed, only its stopped containers go.
  Containers are forced with their anonymous volumes, then networks, volumes and images, one call each.
  A dangling image Klyro made goes once it is a day old, even while its session lives.
  Never `docker system prune` or any unfiltered prune; build cache carries no owner, so it is left.
  Docker absent or its daemon down is noted and skipped.
- **Findings** (`janitor.findingDays`, default 30, 0 turns it off; `janitor.enabled: false` does too).
  As its last step, whether or not the tracks or Docker could be read, the sweep closes the findings that expired (see "Findings"), under `findings.lock` and in one write, and never removes one.
  When none did, `findings.json` is not written.
  Each is a line with its id and days, and the report and the status count them as closed.
  A `findings.json` that cannot be read, or a lock not free within 60 seconds, is noted, and the rest of the sweep counts.
  `janitor.json` holds how many findings the last sweep closed and how many since the first (`findings`; a file from before it reads as 0), and a sweep that closed one writes its line in `janitor.log` too, with the finding's id and days but never its text or path.
- **Git.**
  A worker's sandbox can write its worktree and the clone's `.git`, and the janitor runs git outside it.
  So the janitor never follows a worktree's `.git` file: it finds the worktree's record in the clone (`.git/worktrees/<id>`), and keeps the worktree as "git pointer altered", running no git in it, unless the record and the `.git` file name each other and the record points back at the clone.
  A clone whose config (or a worktree's `config.worktree`) sets a key outside Klyro's short list of named keys, such as a hook folder, fsmonitor, filter, `gc.recentObjectsHook` or ssh command, or that has an `info/attributes` file, is left alone and noted; `klyro session start` refuses it too.
  Workers cannot write those files (see Session sandbox); as defence in depth, this check runs again right before every git call, and every filter, diff or merge driver the repo config names at that moment is turned off on the command line.
  A worktree with a submodule is kept without asking git for its status (a submodule's own config can name a filter).
  Every git call the janitor and worktree setup make names its git folder and work tree, turns off hooks, fsmonitor, the untracked cache, attribute files, submodule recursion, automatic gc and maintenance, and the owner's filter drivers, and runs without `GIT_*` variables.
  Fetches go to `https://github.com/<owner>/<repo>.git` over HTTPS with gh's credentials, never to the URL the clone's config names.
- **Safety.**
  Every removal runs under the sessions lock and checks again there that no session of the ticket started and that the worktree or branch has no new work; a sweep that cannot get the lock leaves the rest for the next one.
  A second sweep exits at once (`janitor.lock`).
- **Health.**
  `klyro doctor` and System > Health show a `disk` check: worktrees left and the size of those not in use as of the last sweep, what it freed, the kept ones, and whether Docker answers.
  It counts the kept ones in two groups: those with work not on GitHub, and those kept for ignored files outside `janitor.disposableIgnored`, naming the three folders or files that keep the most and counting the rest.
  The janitor stops at that reason, so the second group's commits were not checked, and the check says so: once the owner adds a folder to the list, the next sweep checks the commits.
  It warns when kept worktrees hold more than `janitor.warnGb` (20).
  System > Health previews a sweep, runs one and shows the last one's results (`klyro janitor run --dry-run`, `run` and `status`, through the same code).

### Restoring sessions

A reboot or a tmux server crash ends every session on `tmux -L klyro`, while `sessions.json` still lists them.
`klyro session restore` starts again the managers and workers whose tmux session is gone and that should still run, each in its own folder, resuming its own conversation (`--resume <id>`).
It is code only: no model call.

- **Candidates and silent skips.**
  Only sessions `klyro session list` shows as `gone` (no tmux session of that name).
  Skipped without a report: the triage session (the daily job starts the next one); a session whose `sessions/<name>/exited.json` holds its record's `startedAt`; a session that ended on purpose.
  `klyro session stop` removes the record, so a stopped session is never a candidate.
- **Ended on purpose.**
  Its last activity record is `session-end` with Claude Code's reason `prompt_input_exit` or `logout`, recorded at or after its record's `startedAt`.
  `clear`, `other`, any other reason, no reason, or a record of an earlier run do not count; a reboot gives `other` or no SessionEnd at all.
- **Exited panes.**
  An `exited` pane becomes `gone` after a reboot, so listing sessions writes `exited.json` (`at`, `startedAt`, and `exitCode` when tmux gave one) for each exited pane, once per run, best-effort.
  A file with another `startedAt`, or one that does not parse, is ignored.
  The next start of that name removes it.
  The clerk writes it too, with a `reason`, for a session it ends because its check of the hooks did not pass, so the restore skips that one.
- **The check of the hooks.**
  A worker on Codex that is restored or restarted is checked again ("Codex CLI"), with the restore's prompt held.
  When the last check had not passed, the worker never got its task, so the prompt that check held is held again; when its record cannot be read, the prompt of a first start.
- **GitHub, once.**
  Only when a candidate is left after the local skips does restore sign in and read every track once.
  A worker's ticket must be listed on its recorded track, open, the track open, and its status `working`, `review` or `held`; a closed ticket or track, or another status, is a silent skip.
  A manager's track is its own ref; a track no longer registered or closed is a silent skip.
  Reported: a track that could not be read, a stale read while GitHub is rate limited, a ticket on no track, labels that do not say one status, a ticket that moved to another track, and a worker started without a track.
- **Checks before a start, in order, each a reported reason:** its folder (worktree or manager folder) exists; `launch.json` exists and parses; the runtime its role is bound to now has the capabilities the role needs (see "AI runtime"); where it ran sandboxed, its sandbox can run here (else `its sandbox cannot run here: <why>`); `checkLaunchRecord` accepts it against what Klyro would start now (`SessionService.launchCurrent`); its `--plugin-dir` folder exists; and its conversation: the activity record's `transcriptPath` must be exactly `<projects>/<folder>/<uuid>.jsonl` in Claude Code's projects folder, already resolved (no `..`), a regular file (never a symlink), whose folder is the project folder name of the session's folder or its real path, or whose first line with a `cwd` names the session's folder and that id.
  Only the id goes on the command line.
  A worker that uses the egress proxy also needs its egress file (see "The egress proxy").
- **Same arguments, or no restore.**
  A restore never builds arguments from the config: it runs the recorded `argv`, then `--resume <id> -- <prompt>`, wrapped by keep-awake, with the recorded folder and variables.
  The prompt tells the session that processes it started are gone, and what to check.
  A failed check leaves the session registered, not started, and reported.
- **The lock.**
  `SessionService.resume` runs under `sessions.lock`, which every start and stop takes, and checks again there that the record is the run the scan saw and that tmux has no session of that name; otherwise it starts nothing (a silent skip).
  The resumed session is a new run: once tmux started it, its record gets a new `startedAt` and no `leftTrustAt`.
  A tmux error leaves the record as it was, and so does a runtime that no longer resolves or cannot prepare the session (`prepareSession`, see "AI runtime"): that is `prepare-failed`, whose own text is the reported reason, with no word of tmux.
  It is `prepare-failed` too when the session's egress file cannot be renewed or its proxy does not answer within 10 seconds.
  A run that cannot get the lock reports every remaining candidate with `the sessions lock is held; the next run tries again`, waiting on it once.
  It does not count `maxWorkingSessions`: the worker was running before, so a restore can briefly run more than the limit, the workers that slept included.
  A restored session that stops at the folder-trust prompt is `restored`; restore never answers it.
- **Restart of a running session.**
  The stall watchdog's restart of a running worker stalled on an API error (`SessionService.restart`, see **Stall watchdog**) uses the same checks (`SessionRestore.resumeStart`) and the same start steps as `resume`, after killing the tmux session under the same lock; only its prompt differs.
  Before the kill it resolves the runtime, renews the session's egress file and waits for its proxy where it uses one, and lets the runtime prepare the session; a session that is no longer stalled after that is left alone.
  When any of these fails, the restart returns `prepare-failed` and the session is not killed: Klyro never stops a session it already knows it cannot start again.
- **Schedule.**
  The runner job runs the restore before it claims, after a reboot and every `runner.intervalMinutes`; nothing new is installed.
  Its lines come first, under `restore` in its JSON, and never fail the run.
  `klyro session restore --dry-run` takes no lock, writes nothing and says what it would do and why it would skip; `--json` keeps raw reasons.
  Printed reasons go through `safeText`.
  A worker may not restore sessions, nor run `klyro hook` (the guard and `WORKER_DENY`); Claude Code runs the plugin's hooks itself, outside the Bash tool.
- **What a run leaves.**
  `restore.json`, replaced by each run that is not a dry run: what it restored and what it did not, with the reasons.
- **Health.**
  `klyro doctor` and System > Health show a `sessions` check read from `restore.json`: `ok` with no file yet (`no restore run yet`); `ok` when the last run left no failure; `warn` when it left some, listing at most 5 as `<session> (<ref>): <reason>` (each through `safeText`, a reason cut at 200 characters) and counting the rest; `warn` when the file cannot be read, without showing its content.

### Decision inbox

A session that needs the owner posts a decision instead of asking in chat:

- what it checked, each fact with its source;
- two or three concrete options, each with what happens and an example;
- its recommendation first, with the evidence that decides it;
- for decisions marked important, a fresh agent that never saw the recommendation picks too, and both picks are shown.

The session keeps working on other things and picks up the answer when it arrives.
A command that only the owner may run is asked the same way: the option that says they ran it holds the command, and the session checks its effect itself.
Each such command stands alone on its line, in backticks, so that the page offers Copy for it.
Answers that approve a risky action are signed with a passkey (WebAuthn).
On a Mac the passkey prompt is Touch ID.
When Klyro runs on a Linux box, the owner opens the page through an SSH tunnel (see "Platform layer") and signs with their laptop's passkey.

- A session posts with `klyro decision post`, waits with `klyro decision wait <id>`, and the track's manager also gets a `decision-answered` event.
  It acts only on an answer `klyro decision verify` accepts, then records `klyro decision acted`, which freezes the answer.
  For a manager's `message-people` or `breaking-changes` decision whose gate is `decide`, `klyro decision post` may print `Not asked:` instead of an id: the manager goes ahead with its recommended option, and there is nothing to wait for or verify (see "Gates").
  `klyro decision post` warns on standard error when a text of the decision seems to hold a command that is not marked so: a `klyro` command outside backticks, a line that starts with a usual tool such as `git` or `npm`, or an option `ran-it` whose `effect` has code but no command alone on its line.
  It posts all the same, and the line names the fields only, never their text.
- An `askFirst` decision (merge, production, delete-data, message-people, loosen-access, breaking-changes) that is asked needs a signed answer while the track's `require_signature` is on.
  The challenge is a random nonce followed by a hash of the decision's digest and the chosen answer, so the signature covers that exact question and option.
  Challenges are single-use and expire after two minutes.
  `verify` checks the signature again from the files, and the digest again from the decision's `posted` exactly as the file holds it, so an answer or question changed after signing no longer counts (`NOT SIGNED … the decision changed after signing`).
  Klyro writes `posted` back exactly as it read it, never with defaults filled in, so an older file keeps its digest.
- A `trust-folder` decision asks the owner to trust the folder of one session instance: its `trust` field names the session, its role, the folder and the session's `startedAt`, and only Klyro's clerk posts one (`session: "clerk"`, an id starting `trust-`; `klyro decision post` refuses it).
  Its answer always needs the owner's passkey, whatever `require_signature` says: trusting a folder lets Claude Code load that folder's project settings and hooks.
  No CLI command or page route marks one acted on or withdraws it; only the clerk does, and its `decision-answered` event tells the manager to do nothing.
  The clerk acts on the answer only when it is signed, and marks the decision acted on before it presses a key (see "Session watch").
- Only Klyro's clerk posts under the session name `clerk`: `Inbox.post` refuses such a post, in any case and with spaces around the name, unless the clerk itself makes it, and so does `klyro decision post`.
  So a question that carries that name, the merge question included, is the clerk's own.
  An id that starts with `merge-` stays free for sessions, except `merge-triage-` (below).
- A `finding-` decision asks the owner whether to accept a held AI review finding (see "Held review findings").
  Only Klyro's clerk posts and acts on one (`Inbox.post` refuses the prefix from anyone else); `klyro decision ask-again` posts the clerk's own question once more after a signed "fix", `klyro decision ask-finding` posts it for the track's manager, and neither does anything else.
  Its answer always needs a passkey signature, whatever `require_signature` says.
- An `approve-section-` decision asks the owner whether a published ticket may be claimed with its changed section (see "[After publishing](#after-publishing)").
  Klyro's runner posts it under the session name `clerk`, acts on it and takes it back; `Inbox.post` refuses the prefix from a session, in any letter case, and `klyro decision acted` and `klyro decision withdraw` refuse such a decision.
  Its answer always needs a passkey signature, whatever `require_signature` says, and its `decision-answered` event tells the manager to do nothing.
- A `merge-triage-` decision is the clerk's merge question for a pull request of the triage, which belongs to no track and no ticket; "Triage pull requests" says when the clerk asks, withdraws and acts on it.
  It carries `triage: true`, which is allowed only with `session: "clerk"`, `kind: "approval"`, `askFirst: "merge"`, a `pr`, a `track` that is that pull request's own ref, and no `ticket`; an id with the prefix needs the mark, and the mark needs the prefix.
  `Inbox.post` refuses both from a session, the prefix in any letter case.
  Its answer needs the owner's signature while `selfImprovement.requireSignature` is on, its default, whatever `require_signature` says on a track or in `gates`: a passkey of the Mac or of an enrolled device, or the key of the owner's Klyro app.
  With the key off an unsigned answer counts, but one from the Tailscale page or the mobile app is always signed, also with no passkey on the Mac, so the view these get has `signOnPage` true; and one whose signature does not verify never counts: it stays open on the page, `klyro decision show` says that it is not signed, and `klyro decision verify` fails.
  While the key is off, such a question can be withdrawn there without a signature, as on a track without signatures.
  The answer writes no event, since no manager listens, and one given on a page starts a clerk run, as for a ticket's merge question.
  `klyro decision acted` and `klyro decision withdraw` refuse one: only the owner in the Inbox, or the clerk, withdraws it, and only the clerk acts on it.
  The track's part of the clerk never reads one: it is no answer for a ticket and no hold, it is not withdrawn there, and the Shipped page takes no approval from it.
  No setting changes when it is asked.
  Where a decision's track is shown (the Inbox, its item in `GET /now`, `klyro decision show`), it shows "Triage" with a link to the pull request and none to a track or a ticket.
  The MCP server and the live feed give `track` as it is stored, the pull request's ref.
- A `repo-trust-` decision is a standing folder-trust approval for one repository: the owner's signed permission for the clerk to answer the folder-trust prompt in that repository's new worker folders.
  Its id is `repo-trust-` and the first 16 hex characters of the sha256 of `owner/repo` in lower case, and its `repoTrust` field names the repository, `expiresAt`, 30 days after posting, and `runtimes`, the runtime kinds whose workers it covers.
  `klyro repo-trust ask` always writes `claude-code` and `codex` there; a decision without `runtimes`, from before the field, covers Claude Code only, since the text its owner signed names nothing else.
  The field is part of what the owner signs, so adding it later breaks the signature.
  Only `klyro repo-trust ask <owner/repo>` posts one (`askFirst: "loosen-access"`, `session: "clerk"`, no ticket or PR), run by the owner or a manager; `klyro decision post` refuses it, and a worker is denied the command.
  Its options are `standing` and `ask-each-time`.
  Its answer always needs the owner's passkey, whatever `require_signature` says, and a batch signature never counts on it.
  It is never marked acted on, so its answer stays changeable and it stays withdrawable.
  Only the latest decision under its id counts: it is active only while that one is answered `standing` with a valid signature, names the same repository, and `now` is before an `expiresAt` at most 30 days after its posting.
  `ask` refuses while one is open, active (saying how to ask again when it covers Claude Code only), or answered `ask-each-time`, and otherwise withdraws a stale one with the reason "asked again" and posts `<id>-2`, `<id>-3` and so on.
  The owner revokes it with `klyro repo-trust revoke <owner/repo>` (which leaves an `ask-each-time` answer as it is), `klyro decision withdraw <id>` (refused on an `ask-each-time` answer, on the page too), or a signed `ask-each-time` answer in the Inbox; `klyro repo-trust list` shows each repository's state and what an active approval covers.
  Klyro writes neither Claude Code's nor your own Codex files for it.
  The clerk uses it for worker folders as "Standing folder trust" (see "Session watch") says.
- Several open trust decisions can be answered with one passkey signature, through `POST /api/v1/decision-batch/challenge` and `POST /api/v1/decision-batch/answer`: the owner selects them (at most 20, all trust decisions, one chosen option, no note) and signs once over the list of each one's id, digest and the chosen option, sorted by id.
  Every decision of the batch stores the signature, its nonce and the whole list, and counts as signed only when the list names its own id, its current digest and its recorded answer; the other entries count for nothing on it.
  The answer is recorded for all of them or, when one was withdrawn, acted on or changed, for none.
  The clerk checks and acts on each decision alone.
- The blind pick runs `claude -p` with no tools, MCP servers, skills or saved session and without the owner's `CLAUDE.md`, hooks and plugins, or Codex CLI, Local Pi or OpenCode where `inbox.blindPickRuntime` names one (see "AI runtime").
  It gets the question, evidence and options in id order, never the recommendation.
  Each call is a line in `ask-runs.jsonl` (see "Data and state") with what it spent, which the token cost report shows; a line that cannot be written never changes the pick.
- The page accepts requests only for the Host `localhost`, `127.0.0.1` or `[::1]` on its port.
  Every API call needs an `X-Klyro: 1` header, and every POST needs the page's own origin and a JSON body.
  Content Security Policy and no-framing headers are always sent.
- The first passkey is registered on the page.
  The Settings page replaces it (the current passkey signs the replacement, then the new one is registered in its place); only `klyro passkey remove`, in a terminal, removes it, which is the way back when the passkey is lost.
  Accepted edge cases: while sign-in is on (`identity.signIn`, on by default), the very first local registration needs a one-time code from `klyro identity code` (see "Enrolling and recovery"), and where the owner turned sign-in off that registration is not authenticated; and with no passkey an enrollment code cannot be generated.
  Devices that answer over Tailscale register their own passkeys there (see "Remote signing").

### Web UI

React and Vite, served by the web server.
The app lives in `web/`; `./zuke ui` builds it into `dist/ui`, and the server serves that folder.
Its addresses are `/inbox` (the Inbox), `/board` (the Board), `/sessions`, `/shipped`, `/memory`, `/environments` (on the localhost page only), `/system?tab=health`, `/system?tab=updates`, `/system?tab=improve`, `/system?tab=activity`, `/system?tab=sboms`, `/settings`, `/design`, `/more`, `/studio?draft=<id>&step=approve` (the approval of a draft, Studio below), `/runtime-sign-in?runtime=<id>` (the sign-in to an AI runtime, on the localhost page only, Safety below), `/code-host-sign-in` (the sign-in to GitHub, on the localhost page only, Providers below) and `/oauth/authorize` (an OAuth client's request, below).
`/system` is one page, with the heading System above the tabs Health, Updates, Improve, Activity and SBOMs, each with its own address; choosing a tab adds a history entry and loads no page.
With no `tab`, or an unknown one, it shows Health.
A click on the link of the place that is open goes back to the link's own address when the page's address holds more, and otherwise scrolls to the top.
Each address from before the redesign redirects (302) to its new one, from one table (`src/web/pages.ts`): `/` and `/decisions` to `/inbox`, `/now` to `/board`, and `/health`, `/updates` and `/improve` to `/system` with that `tab`.
A redirect keeps the query, so an old link still opens its item; one to `/system` sets `tab` and keeps the other parameters.
It comes after the server's own checks, the Host on localhost and the device over Tailscale.
With `remote.full` off, the Tailscale listener serves only `/inbox`, `/sessions`, `/more` and `/oauth/authorize`, redirects only `/` and `/decisions`, and answers 404 to every other page.
With it on, it serves every page but `/environments`, `/runtime-sign-in` and `/code-host-sign-in`, which it answers with 404.
The logo, and an address the app does not know, open the Inbox.
No API path or value changes with the addresses: a health check's `page` fix still says `/updates` or `/settings`, since other clients may read them, and the web app turns `/updates` into the new address when it makes the link.
The redesign changed no route's remote rule (see "API").

While `identity.signIn` is on (see "Identity"), the localhost page and the Tailscale page each show a sign-in screen in place of every view, the navigation, the away line, the connection line and any open dialog until this browser has a live session; the address stays, and its view opens after sign-in with no reload.
The page asks `GET /identity` first and shows only a header with the logo until that answers, then asks again after a refused request, when another tab signs in or out, and, while the screen shows, when the tab or window comes back.
A read that fails changes nothing.
The screen signs in with a registered passkey, with a field for a one-time code that opens on request or when the server asks for a code, or registers a passkey with a code; it checks that the browser supports passkeys and keeps what the page stores before anything is sent, so no code is spent for nothing.
The token is only in `localStorage`, under `klyro.signin`, and goes only to the page's own origin.
A command in the server's texts shows there as code.
**Sign out**, at the top of Settings, Access while signed in, ends the session, forgets the token and removes the views at once, whether or not the server answers.
With `remote.full` off, Settings is not served over Tailscale, so **Sign out** is on More, and while signed in the navigation there links to More at every width.

On the localhost page one code does both jobs: `klyro identity code` registers the first passkey, or signs in a passkey with no device record.
On the Tailscale page there are two, each sent only to its own route: `klyro identity code` signs in a passkey that has no device record (`POST /signin`), and `klyro remote enroll`, or Settings, Access on the localhost page, registers a new device's passkey (`POST /passkey/options`).
There `passkey` in `GET /identity` says only that some device has a passkey for the page, so the screen always offers to register this device beside signing in, and a registration that fails after its code was taken is never reported as done.

Over Tailscale the page reads whether `remote.full` is on when its views come to show, after each sign-in too, and shows no view before the answer.
A 401 to that read shows no view: the sign-in screen comes once `GET /identity` says that a sign-in is needed, and otherwise an error with "Try again".
Any other failure is that error while signed in, and counts as `remote.full` off while sign-in is off or not known to be on.
The approval page (below) never makes this read: it is the same with `remote.full` on and off.

**The approval page.**
`/oauth/authorize` is where an OAuth client sends the owner's browser (see "Identity", MCP clients and The mobile app), on both pages.
It has the logo and nothing else of the app: no navigation, view, away line, count, dialog or event stream.
It asks only for `GET /identity` and the three `/oauth` routes, each with the address's query exactly as the browser has it.
Signed out, the sign-in screen takes its place and the address stays.
While sign-in is off it says so and asks for no request, and while `GET /identity` cannot be read it says that Klyro cannot be reached.

- **It shows,** in this order: that an MCP client asks, and the name it calls itself, in a box that says Klyro did not check it; the host the answer goes to; whether that is a program on this browser's device or another host; whether the client is new, known, or known and asking for more, with the scopes it has and those it asks for in words, and what they do not allow; the advice to approve only what the owner started a moment ago and to close the page for anything else, which sends nothing; the request's whole address; the buttons and where both lead; and when the client registered, with its other addresses.
  The client's text is plain text, and a character in its name that cannot be seen shows as its code point.
- **For the mobile app** (a request whose `kind` is `app`, see "Identity", The mobile app) it says instead that a client that uses the Klyro app's address asks, and that Klyro cannot check that it is the app.
  In place of a host it says that the answer goes to the app on this device that opens the Klyro app's address, which has no host.
  It says what `read` gives over the API, the sessions' screens included, that the app may register its phone for notifications, and, when `answer` is neither held nor asked for, that none of it lets the client answer a decision or change a setting.
  For `answer` it says that the app can answer and withdraw decisions, merging a PR and trusting a folder included, only once its signing key is registered on the Mac, and that an answer that needs no signature is taken with the app's access alone.
- **Answering.**
  Approve asks for a passkey signature when the server needs one; Deny never does.
  Nothing is sent without a press of a button, one answer runs at a time, and neither button has the focus when the page opens.
  The buttons are off for a second after they appear, after each new read of the request, and after the page becomes visible or gets the focus.
  An answer whose page is gone, by a sign-out or another address, sends nothing more and leads nowhere.
- **When it cannot go on,** the server's text shows as an alert.
  A 400 ends the request, and a 401 follows `GET /identity`.
  After any other refusal or no answer the page reads the request again and shows the buttons only with that new answer; it never repeats an answer by itself.
- **Leaving.**
  The page opens only the address the server answers, in place of its own history entry, and only when it is the address on the screen with parameters added, over `https`, or `http` on `localhost`, `127.0.0.1` or `[::1]`, with no user info and not Klyro's own.
  It leaves at once after Approve, and after Deny for a program on this device.
  After Deny for another host it stays, and opens the address only on a further click.
  For the mobile app it opens only the app's own address, and no other private scheme for any client: at once after Approve, when it also keeps a button that opens the same address again, for a browser that follows a private scheme only after a press, and only on a press after Deny.
  That button is off for its first second and goes 60 seconds after the page got the address, when the code has ended; the page then says to start again in the app.
  Its title is fixed, and it puts no part of the query, the answer or the token in a title, history entry, storage or console line.

The owner never needs a terminal for what the page can do.
Every action runs through the same service or function as its `klyro` command, and the page shows that command before it runs (in a dialog with Run and Cancel) and after (`Ran: …`, with what it printed).
Two actions have no command, so their dialogs show none: confirming a new device or client (`settle-notice`, see "Identity") and putting off the reminder that a release is due (`release-not-now`, see "The release reminder").
Where the server reports something that waits for the owner (an Inbox item, a health check), it sends buttons (`actions`: an id such as `peek`, `send`, `choose`, `stop`, `start-worker`, `start-manager`, `approve-merge`, `set-status`, `settle-notice`, `settle-misuse`, `settle-section-edit`, `release-not-now` or `open-terminal`, with the session, the issue, the new device or client, the commit, or the draft and the number of the edit the item is about), never a command to type; `open-terminal` links to `/sessions?session=<name>`.
Text that is also printed in a terminal, such as the clerk's events for the managers and its log, keeps its commands.
Only what needs the operating system or another tool (installing a scanner, `loginctl enable-linger`, signing and pushing a release's tag) is shown as a command to copy, with why the page cannot run it.

- **Navigation:** eight places, Inbox (`/inbox`), Board (`/board`), Sessions, Shipped, Memory, Environments, System (its Health tab) and Settings.
  Above 720px wide they are in a yellow sidebar at the left, 208px wide and as high as the window, with System and Settings at the bottom and the away line at the foot.
  Up to 720px, a yellow bar at the bottom of the window has Inbox, Board, Sessions and More, and More (`/more`) leads to the other five; it is marked while one of them is open.
  Over Tailscale with `remote.full` off the links are Inbox, Sessions and More; with it on, all but Environments, which only the localhost page has.
  - **What each place answers.**
    Inbox: "What needs me?"
    Board: "Where does each track stand?"
    Sessions: "What is each session doing?"
    Shipped: "What got done, and what did it change?"
    Memory: "What do sessions know?"
    Environments: "Which secrets may workers use, and where?"
    System: "Is Klyro healthy, current and learning?"
    Settings: "How should it behave?"
  - **Counts.**
    On a wide screen a count stands beside three places: what needs the owner at Inbox, the running workers at Sessions, and the failed setup checks at System ("2 to fix").
    Nothing shows for zero, before the first answer or after a failed read.
    What needs the owner comes from `GET /now/waiting`, read on `decision`, `session`, `changed: sessions` and `changed: tracks` events and every minute; while the Inbox is open and its heading says how many, its own number stands there and in the title instead.
    The two can differ, which is accepted: the clerk does not always record the merge question it asked, and then `GET /now/waiting` counts the held ticket and the question, while the Inbox shows them as one.
    The sessions are read on `session` and `changed: sessions`, and every minute; the checks every 10 minutes at most on their timer, since a read the server's cache does not answer runs every check, and never with `remote.full` off.
    Nothing is read signed out.
    The navigation never reads `GET /now`; only the Inbox and the Board do.
  - **The tab's title** is the place and "Klyro" ("Shipped · Klyro"), on System the tab's name, with the Inbox count before it ("(2) Shipped · Klyro"), the same on every page.
- **Track names:** a view names a track by its short name (see "Data and state"), as plain text, with the ref in the element's `title`: the track's heading on the Board (its `title` adds the full issue title, and it adds the ref only where two tracks share a name), on a phone the Board's track picker, its cards and its lines (the ref added by the same rule, and the `title` on the link to the picked track's issue), the groups on Sessions, the track on Shipped (each row, and the open item; its filter adds the ref only where two tracks share a name), the line of a decision with no Related bar, the track's line under Tracks in Settings (with the ref beside it) and a linked track in a Related bar.
  A Sessions table's caption reads `Sessions of <short name> (<ref>)`.
  Elsewhere, and in every command and request, a track is its ref.
  The page reads `GET /tracks/names` once for all views as it opens, again on `changed: switches` and `changed: tracks` and after a rename, and every minute while the stream is down.
  Before the first answer, when that read fails and for a track the answer does not hold, the ref shows; a later read that fails keeps the names read last.
  No failed read shows an error.
- **Board** (`/board`): one row per track, each a block with an edge of its own and clear space to the next, with five columns, the track, Up next, Building, In review and Shipped; up to 720px wide, a track picker and the stages under each other instead (see "On a phone").
  The Inbox shows what needs the owner and the failed checks, the Sessions page the sessions, and the System page the checks, so none of them is here.
  A warning of a setup check shows in System > Health alone, never in the Inbox, and a manager's warning is an Inbox item with its button.
  A failed setup check is also an Inbox item linking Health; the `stalls` check is one only when the stalled sessions cannot be read, since each has its own item otherwise.
  A ready ticket the runner holds behind a ticket whose worker has stalled is no Inbox item of its own; the stalled session's item, when it has one, names it (see "Waiting tickets").
  A track is read from GitHub at most once a minute, and the setup checks run at most every five minutes (the count of `GET /now/waiting` makes do with copies up to ten minutes old, see "API"); the view has no Refresh button.
  Reads of one track that come while another is in flight share it; a refresh starts its own.
  Setting a ticket's priority expires the kept copy of its track and lets go of a read of it in flight, so the next view or count reads the track again; the result of a read that a priority change or a refresh overtook is not kept.
  - **The stages.**
    A card needs the owner when an Inbox item names its ticket.
    It is blocked when it is `ready` and cannot start, or `new` with open blockers.
    Each card stands in one stage, or behind one count; only a done card that needs the owner is both shown and counted.

    | Stage | Its cards | Its count |
    | --- | --- | --- |
    | Up next | `ready`, then `new`, without the blocked ones that do not need the owner | those blocked ones, and the `held` ones that are not in In review: "4 blocked, 1 on hold", a zero left out |
    | Building | `working` | none |
    | In review | `review`, each `held` card that needs the owner, since the clerk puts a ticket on hold as it asks about its merge, and each `held` card whose pull request is open and not a draft (`readyPull` in `GET /now`, see "A card") | none |
    | Shipped | `done` cards that need the owner | every `done` ticket: "41 done" |

    In a stage the cards that need the owner come first, then the prioritized ones, then in Building and In review the ones with a problem, a worker that does not work, a blocker or a merge that asks first.
    In In review the held ones that do not need the owner come after all others, also a prioritized one, with the prioritized first among themselves.
    Behind a count the newest done ones come first, and the blocked before those on hold.
    A stage with no card and no count says "Nothing".
    Under the done count stands when the track last merged something, from `GET /shipped`, so within the last seven days; the line is left out when that cannot be read, and the page shows no error for it.
  - **Showing more.**
    A stage shows five cards, and always all that need the owner.
    "N more" shows the next 20, and "Show fewer" goes back.
    A press on a count shows its first 20 cards under it, "N more" the next 20, and a second press closes them.
    What is opened stays open while new answers come, and is kept nowhere.
    The focus stays on the pressed button; when that goes, it moves to the count or the other button of its stage, else to the page's heading.
  - **A row** is headed by the track's short name, a link to its issue.
    Under it stand "Paused", its manager's state, Open terminal while the manager runs, and a menu, Options.
    The manager's state says what it does and for how long ("manager waiting for an answer 5 min"), here and on a phone, never the question, the prompt's or the error's text.
    From 56rem of the list's own width on, the columns stand side by side; below that the track stands above its stages, and they wrap.
    Every row shows the headings of its stages, and a line divides the track's own part from them.
    An empty track, a paused one and one that could not be read are the same kind of block, and no colour tells one track from another.
  - **On a phone** (up to 720px) a picker, "Track", comes first: "All tracks", where it starts, or one track.
    It is kept nowhere, stays while a ticket opens and closes, and goes back to "All tracks" when the picked track leaves the answer.
    Under it stands what Klyro could not read, with the track's name under "All tracks", and with one picked the link "Open its issue".
    Then come the stages over the tracks shown together, each headed by its name and the number of its cards; one with no card and no count is left out, and with none left the page says "No tickets.", but not when nothing is known of a track shown.

    | Stage | Its cards | Its count |
    | --- | --- | --- |
    | Needs you | every card that needs the owner, whatever its status, the longest waiting first; they stand in no other stage | none |
    | Building | `working` | none |
    | In review | `review`, then the `held` ones whose pull request is open and not a draft | none |
    | Up next | `ready`, then `new`, without the blocked ones | those blocked ones: "4 blocked" |
    | On hold | the other `held` ones | none |
    | Shipped | none | every `done` ticket: "41 done"; those that need the owner are counted, but not listed behind it |

    The prioritized cards come first over all tracks shown, then the order of the rows' stages; In review keeps its held ones last here too.
    "Showing more" works as in a row, and what is opened is remembered for each pick apart.
    The last merge is the newest of the tracks shown, left out when the events of one could not be read.
    With "All tracks" and more than one track, the track's name stands after a card's state ("Building, PortalRedesign").
    Under the stages stand the picked track's options, or, with "All tracks", the triage's pull requests (below), then a line for each track that is paused or whose manager is missing or not at work ("Portal: paused, no manager running"), then the jobs' sentence and its two buttons, "Start ready tickets" and "Check and merge pull requests", and under a line "Add a track"; none of them is in the head.
    When a control outside a stage goes away with the focus, the focus moves to the picker, or to the page's heading when there is none.
  - **The triage's pull requests** stand in a block of their own, "Triage", after the last track, with the line "Klyro's own fixes, on no track".
    Its cards fill the width beside each other where a track has its stages, and all of them show; it has no menu.
    On a phone it is a group after the last stage, headed by its name and the number of its cards, only with "All tracks".
    Both also show with no track, under the sentence that says so, and nothing of them is there without such a pull request.
    A card is a link that opens the pull request on GitHub in a new tab.
    It has the title, or the ref where none is known, its number ("PR #1009", or "PR klyro#1009" on every card when they are in more than one repository) in a line like a ticket's, and where it stands: "Klyro does not follow it", "Draft", "On hold", "Conflicts with its base branch", "Checks failed", "Review asks for changes", "Checks run", "In review" or "Ready to merge" (see "Triage pull requests"), else "Not checked yet".
    One whose merge question waits for the owner, or that the Inbox says stands still, comes first, with "Needs you: " before those words and the border of a ticket that needs the owner.
    They come from `triage` in `GET /now`, up to one clerk run behind GitHub.
    When the triage's record cannot be read, the block says so in place of its cards.
    When only the record of where they stand is there but cannot be read, "Klyro could not read where these pull requests stand." stands under the block's line, and the cards stay with their refs and "Not known" in place of "Not checked yet".
  - **What Klyro could not read.**
    A track that could not be read says so with the error, and one held back by GitHub's limit says that; both say how old the copy is.
    A track with an error and no card shows no stage, since nothing is known of them.
    When the sessions could not be listed, the page says so, a manager's state is unknown and neither Start manager nor Stop manager is offered; the server then calls every worker missing, which nobody knows, so no card and no open ticket says it.
  - **A card** is one button with the ticket's title, its state in words and a line of numbers.
    The state is its problem, else what its worker does and for how long when that is not plain work (in review, an ended turn is not said), else what its status means ("Building", "In review", "Needs a brief"), a held ticket's reason, or that it waits for other tickets or cannot start yet.
    What its worker does is only the state and the time ("Waiting on manager 5 min"), on a phone and in the Inbox's "Moving without you" too: the worker's question, a prompt's text and an error's stand in the open ticket.
    A held ticket without a reason says "On hold", or with open or unread blockers "On hold, waits for other tickets"; the open ticket then names them ("It waits for klyro-sh/klyro#978 to close."), and says "The board cannot say why." only without blockers.
    What its manager said with `klyro ticket status <issue> held` (`hold` in `GET /now`) shows as "On hold: waits for klyro-sh/klyro#978, until 19:14", or with only one of the two as "On hold: waits for klyro-sh/klyro#978" or "On hold until 19:14".
    The time is the reader's, with the date before it when it is not today ("until 30 December, 19:14") and "(passed)" after it once it is over; it only informs, and no hold ends by itself.
    The reason is shown as text only, and the open ticket names the blockers after it.
    Of what Klyro knows, one thing counts, in this order: the merge approval the clerk waits for, what the manager said, the owner's last answer about the ticket.
    A `holds.json` that cannot be read shows no such text and gives an Inbox item that says so.
    No card says whether a held ticket's pull request is approved or proved, since the clerk does not read it during a hold.
    "Prioritized, " stands before the state of a prioritized one.
    A ticket that an Inbox item names has "Needs you: " first, in bold, and a coloured border.
    The numbers stand under the state in small muted text, on every card, also behind a count and on a phone: "Issue #976" and, when Klyro knows a pull request, "PR #978", each after an icon of its own.
    A repository is named, without its owner, only where it differs: the issue's from its track's ("Issue website#12"), the pull request's from its ticket's ("PR website#978").
    A Linear ticket shows its own key ("Issue APP-123").
    The pull request is the one the ticket's related links hold: the open one the clerk recorded, a draft too, else the last one merged; the line does not say which.
    The clerk's record drops the pull request of a ticket somebody else put on hold, so for a held ticket the events of the tracks' logs stand in for it, with no read of GitHub: the newest of `pr-opened`, `merged` and `pr-closed` counts, and after a `pr-closed` the last one merged.
    `readyPull` is set when the pull request the ticket ends up with is that of the newest event and that event is `pr-opened`, which the clerk writes only for one that is not a draft.
    It is what Klyro last saw: a pull request closed or turned back into a draft during the hold still counts, and one that became ready during the hold does not.
    The numbers are no links, since the open ticket has them, and a ref that cannot be read gives no number.
  - **The open ticket.**
    A click opens the ticket beside the board, and on a phone in its place, with its ref in the address (`/board?ticket=<ref>`); the browser's Back closes it, and none opens by itself.
    A ref on two tracks opens on the track whose card was clicked, else on the first.
    The panel follows the ticket from stage to stage and to another track.
    It says in fixed words from code where the ticket stands and what comes next, and never that a ticket merges without the owner, since the answer does not say whether its track merges by itself.
    After what its worker does stands the whole text Klyro keeps of its question, its prompt or its error ("Waiting on manager 5 min: Which cache?"), as text only.
    A ticket that leaves the answer stays as it was last seen, with its links and no button; the page says so, and says it differently while the track cannot be read.
    A ref that no card has opens nothing, and a line says so.
  - **Its actions**, each with its dialog and command: a link to the item or decision in the Inbox that names the ticket, the one place that signs; Start worker (the runner's claim for that ticket, `klyro runner --ticket`) and Put on hold (`klyro ticket status <issue> held`) for a ready ticket; Restart worker for a working one with no worker (on the panel's own track, `klyro session start worker <issue> --track <track>`); Approve merge for a ticket in review or on hold on a track without `require_signature` (on one with it, a line points to the Inbox); Open terminal and Send a message while its worker's session is live; Prioritize or Remove priority while the ticket is open (`klyro ticket priority`; the question names the ticket's open blockers); and Change, which sets the status with the same checks as `klyro ticket status`: ready needs a reviewed brief; either one setting a ticket to held, also one the clerk holds already, makes the hold the caller's, and the clerk leaves the ticket alone until it is set back to review.
    On the command line, `klyro ticket status <issue> held` also takes `--reason "<text>"` (one line of 1 to 200 characters, without control or direction characters; one full stop at its end is dropped) and `--until <time>` (an ISO 8601 date and time with `Z` or an offset, after now and at most 30 days ahead), each usable alone, checked before anything changes and refused with another status.
    They go to `holds.json` once the label is set; `held` without them, as from the page, and every other status remove what an earlier hold said.
    When the status was set but that file could not be changed, the command exits 1 and the page answers with the same text, which names the status the ticket has now; the activity log keeps the change, with `ok` false.
    Below them a row each leads to the ticket, its PR, its session, its failed CI run and its track, and one with no safe link says why.
  - **A track's options** are Start manager or Stop manager, Pause or Resume (the `paused` switch), Rename (`klyro track name`; an empty name goes back to the one from the issue title) and Remove track, each with its dialog and command.
    On a phone each is a button as wide as the page, under "Paused", its manager's state and Open terminal.
    Rename is disabled until the page has read the track's name.
    The Pause, Resume and Remove dialogs name the track as `<short name> (<ref>)`.
  - "Add a track" is the only button in the page's head (on a phone, under the stages of "All tracks" and the jobs, or alone while there is no track).
    It asks for `owner/repo#n` or the issue's URL (`klyro track add`), and says that it takes a Linear issue too, as `linear:workspace:owner/repo:APP-1`, once Linear is connected in Settings.
  - **The jobs Klyro runs by itself** have a strip of their own under the head (on a phone, under the stages of "All tracks"), only where the owner can act: "By itself, Klyro starts ready tickets every 15 minutes, and checks the pull requests and merges those that are ready every 10 minutes.
    These buttons only do it now.", then "Start ready tickets" (the runner) and "Check and merge pull requests" (the clerk).
    The numbers are `jobs` in `GET /now`: `runner.intervalMinutes` from the config, and the clerk's interval in the scheduled jobs.
    While the config cannot be read `jobs` is left out, and the sentence names no number, as before the first answer.
    Each button first shows what its job would do (`klyro runner --peek`, `klyro clerk --dry-run`), then runs it on the owner's word and shows what it printed; the dialog names the job and its command.
    The Activity tab says "Started ready tickets now" and "Checked and merged pull requests now".
  - Starting a session says that the first session in a folder waits at Claude Code's trust prompt, and links to its terminal to answer it; it also shows `klyro session attach <name>` to copy, as does the session's `needs-trust` item, which also says the clerk asks in the Inbox whether to trust the folder.
- **Sessions:** a list and its detail (`ListDetail`).
  The list has the heading Sessions with the working slots beside it ("5 of 8 workers", and ", 2 asleep" when some sleep), then the sessions by track, each track's manager first, those of no track last.
  Each track is a block, as on the Board, whose name stays in sight while its rows scroll, and the open session's row has a bar at its left edge.
  A row says what the session works on (its ticket's title, else its ref; "Manager"; "Daily triage") and, under it, what it does in words with a coloured dot ("Waiting for permission, for 12 min", "Its turn ended 5 min ago"); session names do not show.
  Choosing a row opens the session (`?session=<name>`), so the browser's Back returns to the list; on a phone (up to 720px) it takes the list's place, with Back above it.
  A name in the address opens only once it is listed, and nothing opens in its place.
  With none in the address, the session shown last (remembered in the browser) opens by itself on a window wider than 720px, once, without touching the address or the history.
  A session that ends or leaves the list while it is open stays open.
  - The header over the terminal says the title, the state in words, the track, when it started, what it started with (the words of `klyro session list`, see "What it started with"), the read-only helpers it ran through `klyro helper` since that start ("Helpers: klyro-brief-reviewer on codex (3)"; ended runs only, without the refused ones) and the whole text of its prompt, question or error, and has its buttons in three groups.
    First what leads out, https only and in a new tab: "Ticket on GitHub" (a manager's "Track on GitHub"; "on Linear" for a Linear ticket) and "Pull request".
    Then "Search terminal" and a menu, More.
    Last, apart from the rest, "Stop session" (asks first; a worker may keep its worktree, or drop uncommitted changes).
    Each item of More has a line that says what it does: "Show the last lines" (the end of its screen, at once), "Send a message", "Choose an option" (shows the screen, then presses the option's digit, as `klyro session choose`) and "Copy terminal command" (`klyro session attach`).
    On the localhost page "Show the last lines" is left out until the session ended, since the live terminal beside it shows them; over Tailscale with `remote.full` on it is always there.
    An ended session has only "Stop session", "Show the last lines" while tmux still has it, and the copy; over Tailscale with `remote.full` off there are only the links and the copy.
  - The terminal (xterm.js) is what `klyro session attach` shows: on the localhost page, and over Tailscale while `remote.full` is on, it streams the session live (5,000 lines of scrollback, links open in a new tab, "Search terminal" or Cmd/Ctrl+F finds) and sends keys to it only while it has focus, with the line "Typing into <title> (<track>): every key goes to it" shown and the frame around the terminal in that line's colour; where another listed session has the same title, a worker's ref follows it.
    Cmd/Ctrl+Escape or a click outside gives the keys back to the page.
    It never asks for fewer than 80 columns, since that would resize the session's window for every viewer: on a narrow window it scrolls sideways inside its own box.
    It draws the screen once before the stream comes, shows the screen read every second while the stream is away, and reconnects after 1, 2, 4, 8, then every 15 seconds.
    The stream is tmux control mode (`tmux -L klyro -C attach-session`), no pseudo-terminal: it starts with the pane's last 2,000 lines of history and its screen, types keys with `send-keys -H`, and sizes the client to the browser.
    Several viewers may watch; with tmux's `window-size latest` (its default) the window takes the size of the client most recently active, and keeps it after every viewer leaves.
    Closing the page detaches; the session keeps running.
    The page stops trying when the session is not Klyro's or the server refused what it sent.
    Over Tailscale with `remote.full` off the page shows the screen as plain text, read every second, and takes no keys.
    Up to 720px wide the live terminal's box is at most 45% of the window's height; on a wider window it takes the height the header leaves.
    It needs tmux 3.2 or newer (control-mode flags and `refresh-client -C <cols>x<rows>`); `klyro doctor` warns on an older one.
  - Up to 720px wide, where typing into a terminal is hard, a field under the terminal, "Write to this session", sends one line to the session with Enter or Send, at once and with no dialog (`POST /sessions/send`, at most 4,000 characters); its line says "Sent", or why not, and keeps the text then.
    Send a message in More takes several lines.
    Five keys a phone's keyboard lacks (Esc, Ctrl C, Up, Down, Enter) stand above the field and go through the terminal's stream, without its focus; they are off while the stream is not live, and nothing pressed then is sent later.
    The field and the keys show for a session that has not ended, and never beside the read-only screen.
    A wider window has neither: there the owner types into the terminal itself, and the line under it says how to start and stop.
    A window made wider and narrower again keeps the text, its line and a message on its way, and a failure that comes while the field does not show is said in a toast.
    What is written stays in the page's memory: not in the address or the browser's storage.
    It is dropped when another session opens or the session can no longer be written to.
  - A message sent from any page is typed only into an input box that is there and empty: right before the send the server reads the screen once more, and refuses on a typed line, a menu or prompt, a box it does not find or a screen it cannot read, with a text that never holds what was typed.
    `klyro session send` and Klyro's own messages do not make this check.
- **Away mode:** the foot of the sidebar, and the More page, show whether away mode is on and why (the owner's flag or the away hours), the away hours, and a button that turns the owner's flag on or off (`klyro away on|off`).
  While the away hours hold it on, the button offers to keep it on after they end.
- **Live updates:** every view is live with no Refresh button.
  A view reloads when the event stream (`GET /api/v1/events`, read with `fetch`, since an EventSource cannot send `X-Klyro`) reports a change it shows, and after an action the page ran.
  The Inbox takes `decision` events for its decisions and every event for the rest; Shipped `merged` and `ticket-closed`; Sessions `session` and `changed: sessions`; Settings (with Roles and its admin sections) `changed: config`, `switches` and `away`, so a clerk run does not reload it; Updates `changed: updates`; Improve `changed: improve` and `config`; the Board every event.
  Data no event reports is also read on a timer while the tab is visible, stream or not: the Board every 30 seconds, Sessions every 15, the session screen over Tailscale every second, Health, Activity, Settings > History and the away line every minute, Updates every 3 seconds while an update runs; the server's caches (a track from GitHub once a minute, the setup checks every five minutes) still bound what that reads.
  Every other view polls only while the stream is down (the Inbox's decisions every 15 seconds, Shipped, Settings and Updates every minute, Improve every five).
  Nothing is read while the tab is hidden; a polled view, or one that missed an event, reads again as the tab shows.
  Events that come within 300 ms cause one reload.
  The stream is open only while a view is shown, and the page tries it again after 5 seconds, doubling up to a minute; while the stream is lost, the navigation says Reconnecting…, and otherwise nothing.
  A reload the stream or a poll asks for waits while the owner has text in the field they are typing in or the action dialog open, and runs once the field loses focus or the dialog closes; one after the owner's own action always runs.
  Health keeps Check again, which runs the checks past their cache, as Updates keeps Check now.
- **Inbox** (`/inbox`): everything that needs the owner, each thing once.
  Its heading counts it ("3 need you").
  Below it a list, each row with its kind (such as "Merge", "Folder trust" or "Decision"), its track and its age, stands beside the open one: the open decisions and the other items oldest first, then "Answered, not acted on yet", then, while "Past answers" is pressed, the past ones among the newest 100.
  Up to 720px wide the open one is a screen of its own with Back.
  - **What needs the owner** is what `GET /now` lists as `needsYou`: every decision that waits for the owner, and right after them every new device and client the owner has not confirmed (see "Identity", New devices and clients), and after those every misuse of a secret the owner has not settled ("Misuse" in [Injection](#injection)).
    A decision waits while it is not withdrawn, not acted on and not settled, so also an answer without the signature it needs, and one whose signature could not be checked.
    A session at its folder-trust prompt is one item, but not while a signed answer about this very run of it (its name and its start) waits for the clerk; once the clerk acted on that answer, or the question was withdrawn, a session still at its prompt is an item again.
    A manager's check adds no second one while its manager is at that prompt or on the sign-in item.
    Beside its text each item has an `id`, a `label` (its kind in words) and a `title` (`src/web/needs.ts`, no model): a decision's own id and its question, or `<type>:<subject>` and fixed words with the ticket's title, the track's short name or the check's name, never an error, a path or a screen's text.
    The text of a manager's or the triage session's item, and the manager's check in `health`, holds at most 200 characters of the session's question, prompt or error, cut at the end of a word with "…"; the terminal the item opens has the rest.
    An id stays the same while the thing stands; items that would share one, such as two findings on one PR, get `~2`, `~3` after it in the order they are made, so such an id can pass to the next of them when an earlier one goes away.
    An item also has its `track` (a registered one), its `ticket`, and `since` where Klyro knows when it began.
    `decision` names the decision that asks the same thing, only while that waits for the owner: the clerk's recorded merge question of a held ticket, or the trust question about this very run of a session (its name and its start).
  - **What the list holds.**
    The open decisions and the items, in one list, oldest first; items with no `since` come last.
    An item is an entry of `needsYou` that no decision in the list stands for: not one of kind `decision`, not one whose `decision` the page has, open or answered, and not a held ticket that such a "Merge" decision names.
    The page reads `GET /now` on every event and every 30 seconds.
    The list shows as soon as one of the two reads has answered, and a failed one shows its error with Try again and keeps the rows.
    The heading says "Nothing needs you" only when both reads succeeded, the sessions could be listed and no decision is missing; while the page does not know, it says "Inbox".
  - **Moving without you** comes last in the list's column: up to five tickets that need nothing from the owner, from the same `GET /now`.
    A ticket is there when it is in review ("In review") and its worker works, ended its turn or has no activity, or when it is being built ("Building") and its worker works.
    Left out are a closed ticket, one with a problem, one on a paused track or one that could not be read, and one that an entry of `needsYou` or an open decision names as its `ticket`.
    Nothing is listed while the sessions could not be read.
    The tracks take turns, one ticket each, with those in review first, and a ticket on two tracks shows once.
    Each row has the title, the state and the track's short name, and opens the ticket on the Board, or its own page where the listener does not serve the Board.
    These rows do not count in the heading, never open by themselves, and are not what "Next question" opens.
    They stay as last read when a later read fails.
  - **Nothing needs you.**
    While the heading says so and nothing is open or being looked up, the Klyro bee stands above the list with "Klyro asks here when it needs you." and a link to Shipped, which is left out where the listener does not serve that page.
    With no row to choose and nothing open, the list has the page's whole width.
    When the last item closes and the list has no row to choose, the focus goes to the heading.
  - **An open item** shows its label and related links, its title, its text, its buttons (the first that does more than show the session is the main one), a link to Health or to its page, and its command to copy.
    Where the listener does not run the owner's actions, only "Open terminal" shows, with "Do this on Klyro's Mac."
    An item that is resolved while it is open stays as it was last seen, with nothing to press, and says "This no longer needs you.", or "This is now a question in the list." while a decision, open or answered and not acted on yet, asks the same.
    A decision that stands for an entry shows that entry's "Open terminal" and command below what Klyro checked.
  - **Which one is open** is in the address, `/inbox?id=<id>`.
    On a wide window with no `id` the oldest one that needs the owner opens by itself, once both reads have answered or failed, and leaves the address alone.
    The page never goes on by itself: a decision stays open once answered, acted on or withdrawn, and "Next question" opens the oldest open one left, or the first item when none is.
    A link to a past decision opens it; for one older than the newest 100 the page says that it is not among them.
    An address only opens a decision or an item and never answers or runs anything.
    An item's id always has a colon, a decision's never.
  - **The open decision** shows its question, why it is asked, its options with the recommended one first and the reason for it, a note field, what Klyro checked with each source, the second pick, and who asked.
    An option takes no click for 500 ms after it appears or its question changes, so the second half of a double click never answers.
    A note not yet sent is kept while the owner looks at another decision.
  - **The formatting of a decision's text** is a small, fixed set, read in one place (`src/decisions/decision-text.ts`).
    It is not Markdown.
    A session wrote the text and it can hold text from outside, so all else in it is plain text: no HTML, no image, no other mark, and each control or invisible character shows as its code point (`web/src/visible-text.ts`).
    Formatting changes only what is shown: the digest and the owner's signature are over the text as it was posted.
    - **Where.**
      `why`, each option's `effect` and `example`, `recommendedBecause`, each `fact`, `meanwhile`, and the reasons of the second pick and of a withdrawal have all of it.
      The question and each `source` stand on one line, with inline code and links only.
      An option's label, the owner's note and the list of decisions are plain.
    - **Lines.**
      An empty line ends a paragraph or a list, and a single line break shows as one.
      A line that starts with `- ` or `* ` is an item of a list, one that starts with one to three digits, `. ` and text an item of a numbered list, which keeps the number written.
      There is one level, and a line without a mark after an item belongs to it.
    - **Commands.**
      One text between two backticks, alone on its line or after an item's mark, is a command: a block with a Copy button, which wraps and keeps every space, and Copy gives exactly the text between the backticks.
      There is no Copy when the command holds anything but printable ASCII (space to `~`), and the block says so.
      Between two backticks elsewhere on a line is inline code.
      A run of two or more backticks is text.
      Nothing in a command or inline code is formatted further.
    - **Links** lead to GitHub only: a ref `owner/repo#n`, and an address `https://github.com/<owner>/<repo>/` of an issue, a pull request or its files, a commit, an Actions run or its job, a release's tag, a file or a folder, with a fragment or without.
      An address with a query, a `` \ ``, or a path the browser would change (`..`, `%2e%2e`) is text, and so is every other page of GitHub (a sign-in or approval page, a form filled in already, a download) and of any other site.
      The ref or address must stand alone between spaces, brackets, quotes and the closing marks of a sentence.
      A link's text is exactly what was written, and it opens in a new tab.
    - A press on Copy or a link answers nothing and sends nothing to Klyro.
  - **Settings behind a decision.**
    An open decision, also one answered or past, links just before "What Klyro checked" to the settings that can change when Klyro asks it, each by its title and to its own row.
    The server picks them by what the decision is, never by its text (`decisionSettings` in `src/web/views.ts`): the track's `autoMerge` and `gates.sensitiveExcept` for the clerk's merge question of a ticket, `selfImprovement.autoMerge`, `selfImprovement.requireSignature`, `selfImprovement.qualityGate`, `gates.sensitiveExcept`, `gates.holdNewDependencies`, `updates.auto` and `updates.channel` for that of a pull request of the triage, whatever their values are, `gates.acceptResults` for its question to accept a result, `gates.upheldFindings` for its question about a held review finding, `gates.messagePeople` and `gates.breakingChanges` for those two "ask first" items, with a line that the gate covers a track's managers only, and `gates.folderTrust` for a worker's folder.
    Every other decision has none, and so has a row of the list.
    A link answers nothing.
    Over Tailscale with `remote.full` off, where Settings is not served, `GET /decisions` sends none.
  - **Answers.**
    The page sends the digest of the question it showed.
    An answered decision says what was chosen, whether it is signed, who acts on it next, and offers "Change answer" until someone acted; one whose answer still needs a signature stays open.
    An open decision can be withdrawn with a reason (`klyro decision withdraw`), also over Tailscale when its answer needs no signature.
    Answering the clerk's merge question or a trust decision on the page starts a clerk run at once, which checks the answer and the PR or the session as any run does.
    Open trust decisions can be selected, each while it is open, and answered together with Trust selected or Don't trust selected, with one passkey prompt for all of them, at most 20 at once.
- **Shipped:** tickets merged in the last 7 days, by day in the owner's time zone, from the clerk's `merged` events, and tickets closed as already fixed, from `ticket-closed` events.
  The heading says how many merged ("12 merged in 7 days"); closed tickets are not counted.
  A "Track" filter shows one track's items; it is kept nowhere.
  Each day has a heading with its count ("Today 3"), and each row the time, the title and the track.
  - **An open item** shows beside the list, and up to 720px wide in its place, with Back.
    The address keeps it: `/shipped?item=<id>`, the id being the PR's ref, else the ticket's, else the track's with the time; a ticket's ref opens that ticket's newest item.
    The address is only compared with the list's items, and one that matches none opens nothing and says so.
    Above 720px the newest item opens by itself once, as the page's first answer comes, when the address names none; that leaves the address, the history and the focus alone, and it stays closed once the owner closed it, chose another item or filtered.
  - **What it shows:** the title, when it merged and its track, what changed, the time from claim to merge, the AI review, the checks, the size, the owner's approval, the tickets it was blocking, and links to the PR, the ticket and the track.
    The details come from `GET /shipped/details` (see "API"), asked for only when an item with a merged PR opens, with the PR's ref from the list.
    A field that is not in the answer is left out, and without `owner` the page says nothing of an approval.
    A failed read keeps the links and offers "Try again".
    A closed ticket shows who closed it and why, and asks for nothing.
    Every text is plain text.
- **Studio** (`/studio?draft=<id>&step=approve`): the approval of one draft (see [Approving a draft](#approving-a-draft)), the only part of [Track Studio](#track-studio-planned-not-built) that is built.
  No link leads to it yet, no place is marked while it is open, and every other `/studio` address opens the Inbox.
  An id that is not `dr-` and 8 lowercase hex characters, and one Klyro does not know, show that there is no such draft; the first sends no request.
  With `remote.full` off, the Tailscale listener answers 404 to `/studio`.
  - **What it shows,** in this order: the objective; the tickets by repository, with each repository that is only read; what is out of scope; what the checks say, each line starting with "Error", "Could not run" or "Warning"; what changed since the last approval, if there was one; the whole revision, each field under its own label, with "None" for an empty one; and a bar with the buttons and the command.
    Nothing folds, scrolls by itself or is cut.
    In a low window the bar stands only at the end of the page.
  - **The draft's text is plain text.**
    Each text stands in a marked block that none of Klyro's own words use.
    Only a line feed breaks a line; every other control or invisible character, and a lone surrogate, shows as its escape (`web/src/visible-text.ts`).
    The tab's title, the address and the browser's storage hold no text of the draft.
  - **The revision on the page never changes by itself.**
    The page reads the draft again on a `drafts` event.
    When a newer revision came, it says so, keeps the one it shows, has no Sign button, and its primary button is "Show revision N".
    The checks run once for each revision shown and on "Check again", never on an event.
  - **"Sign and approve revision N"** shows on the localhost page while the draft is `in-review`, or `approved` with an approval that does not count; otherwise the page says why there is none, and over Tailscale it says to approve on the Mac.
    It is off until the checks of the revision shown have answered, whatever they say, and after a read of the draft that failed.
    The page asks for the passkey only when the challenge names exactly the draft, revision and hash it shows.
    A refusal says that nothing was approved, and a lost answer or a server error that it is not clear; either way the page reads the draft again.
  - **"Send back"** shows only while the draft is `in-review` and the page shows its newest revision, over Tailscale too.
    It asks for a reason of 1 to 4,000 characters, sent as typed, which stays in its field when sending fails.
- **Updates:** whether Klyro is up to date, what an update would bring, from each PR's changelog entry, a button that updates Klyro, and the installed changes by day (see "Updating").
- **Settings:** one section at a time, under tabs named in the address (`/settings?section=<id>`), as on the System page: choosing another tab adds a history entry and loads no page.
  The tabs are: General (`general`: the theme, which is this browser's own and sent to no server, away hours, time zone, session limits, how often the runner looks (`runner.intervalMinutes`), the providers: the tracker, the Linear team mapping, the code host and the code host per repo, and at its end the closed part Config file), Roles (`roles`, see "Roles"), Tracks (`tracks`: each track's switches, with what each does), Safety (`safety`: the sandbox, a worker's extra writable folders and hosts, the guard, the permission mode and the Claude Code command, the required scanners and semgrep's ruleset, the checks App's id, the sensitive paths, the sensitive files that need no question, the accepted branch bypasses and the other gates: what Klyro asks the owner first), Housekeeping (`housekeeping`: the janitor, with when it closes old findings, the memory digest, the snapshots, auto update, the watchdog, the limits on Klyro's GitHub reads, and the daily triage with where its fixes go), Access (`access`: the passkey and remote access, then the rows of `remote.*`, the web app's port (`inbox.port`) and passkey sign-in (`identity.signIn`)) and History (`history`: what each setting was before and after each of the last changes, see "History" below).
  `?section=feedback`, the address of a section from before the redesign, opens Housekeeping; `?section=advanced`, once a tab of its own, opens General with its part Config file open; an unknown section opens General.
  When the config cannot be read, "Could not load the settings" with the reason shows once, above the tabs, for every section, the phone's list and a search, and the rows that an earlier read gave stay; while the settings themselves cannot be read either (`GET /settings`), only that error, "Could not load", shows.
  Up to 720px wide there are no tabs: `/settings`, or an address that names no known section or setting, shows the list of the sections, each a row that says what it holds, under "Find a setting", and each section is a screen of its own, with Back, its name as the heading and no search.
  The list and a search result open a section with a history entry of its own, a link inside a section takes that entry's place, and so one Back, the page's or the browser's, leads to the list, with the focus on the row of the section that was open; a section opened by its address has the list put in its place.
  When the window changes its width the address decides what shows, and no entry is added.
  A draft in one section survives a look at another, at the list and a change of width.
  Each group of a tab but History is a block with its name, one line that says what it is for and how many of its settings are changed from the default, and a track's line also says when one of its gates is looser than its default.
  A row has the setting's name and the first sentence of its help at the left, and its control at the right, a number's with its unit; under the sentence stand only the text of the choice a select shows, "Changed from the default.", that a gate is looser than its default, and a note on the saved value.
  These lines, and "paused" on a track, follow the saved value, not the draft.
  On a track's and a helper agent's row the name leaves out whose it is, since the heading above says it.
  While a change is pending, the row shows when to make it, with its warnings, when it applies unless that is at once, and Undo, which puts the saved value back.
  The page has one Save, in a bar at its bottom (above the navigation up to 720px wide) that shows under every tab, the phone's list and the results of a search while a switch, a number, a text, a choice, a list, the away hours, the Linear mapping or a local server is changed and not saved.
  A switch, of a track or of the config, works as every other row: a press, or its Reset, changes only what the page shows and brings the change into the bar ("On to Off"), and pressing it back takes the change away.
  The bar shows one change, the one edited last, with its saved and new value (a list, a mapping and a server say only "changed") and its command, or what is wrong with it, and then it cannot be saved.
  "All n changes" lists the others, and a press there brings one into the bar.
  Save saves exactly the change shown, with that row's own question, passkey signature and request, so one press never asks or signs twice; the bar keeps that change while the save runs, and its refusal until the next edit, press or choice.
  An accepted change leaves the bar at once, and the first of the others shows; whenever another change comes to show by itself, Save and Undo ignore presses for 500 ms, so that a double click cannot reach it.
  Every row shows what its last save did, and a toast says it when neither the bar nor the row shows.
  Additions to a prompt, the form that adds a runtime, Remove and the actions of Access do not go through the bar.
  **Leaving with unsaved changes:** the logo and each link of the navigation that moves to another place without a page load ask first ("Leave Settings?
  2 unsaved changes will be lost."), and a no keeps the address and every draft; a link to Settings itself asks nothing.
  A reload, a closed tab and a link that loads a page, such as Sessions, get the browser's own question instead.
  The browser's Back out of Settings asks nothing and loses the drafts, since a page cannot stop it reliably.
  Additions to a prompt and the form that adds a runtime are not counted, and a sign-in screen that takes the page's place asks nothing.
  All else is under "More": the rest of the help, each choice, the range, the default, when a change applies, Reset and Link.
  A control of several parts (a list, the Linear mapping, a local server, away hours) stands under the text; up to 720px wide so does every control but a switch and a number.
  A plus or a minus beside a whole number changes the draft and saves nothing.
  Each setting in General, Roles, Tracks, Safety, Housekeeping and Access has a Link to its own address (`/settings?setting=<key>`, with `&in=<track ref or agent name>` for one that belongs to a track or a helper agent), which opens its section and focuses its control, leaves More closed, and never changes it.
  "Find a setting", at the heading's right, finds a setting by its name or its help; its results stand in place of the tabs.
  Each change shows the CLI command it runs, in the bar before it is saved and on its row after.
  The page and the CLI change settings through one service: it takes a lock on the file it changes and appends one line per change to `settings.log`.
  Turning a track's passkey requirement off, or its merges on without asking, asks once more, at Save.
  "The Tailscale page" below is the page served with `remote.full` on; there, what stays on the Mac (`configStaysOnMac`, see "Changes signed from a phone" in "Remote signing") shows "Change this on Klyro's Mac." in place of its control, whether or not the Mac has a passkey.
  A row of Safety, Housekeeping, Access or Roles then shows its name, its sentence and lines, its value as text at the right (a list or a long value under the text) and More with its Link, with no Reset, Save or command; the search still finds it, and its address focuses the row itself.
  Then:
  - **Roles:** see "Roles".
    Above the roles, a row picks the default runtime (`defaultRuntime`) from the runtimes that run sessions; a saved one that runs none is shown with that said, and stays until the owner picks another.
    Blind pick has a row for its model (`inbox.blindPickModel`); emptied, the default comes back.
    On the Tailscale page a prompt addition is signed with the device's passkey once the Mac has one, a role's model and effort change as every other settings change there, and the runtime rows (`defaultRuntime`, `sessions.manager.runtime`, `sessions.worker.runtime` and the switch `sessions.worker.allowPreviewRuntime` below it, `sessions.triage.runtime`, `sessions.track-author.runtime`, `inbox.blindPickRuntime` and each read-only helper's `sessions.agentRuntimes.<name>`) stay on the Mac.
  - **Safety:** each change asks the catalogue's question first, turning the sandbox or the guard on excepted, and is signed with the passkey; the row shows the new value only once the server has accepted it, and says on the row what came of it.
    The page checks what is typed, and the server's own checks decide.
    Its Runtimes group lists every configured runtime under its id with its kind, `claude-code` first and the others in the config's order, each with a row per setting its kind has: the guard, the permission mode and the command for `claude-code`, the command for `codex`, the server and model for `local-pi`, the command and the provider, model and key's name for `opencode`.
    A `codex` runtime's `localModel` is shown as text, with the command that changes it.
    The key's name is picked from the names of the stored secrets, without those that start with `klyro-`, which `GET /environments` gives the localhost page: read when Safety comes to show and something there needs them, and on a press, never on a timer; when they cannot be read, the owner types the name.
    No page asks for a key, shows one or sends one: `klyro secret set` in a terminal stores it, and the page refuses a model or a name that starts with `sk-`, which looks like a key.
    The rows of the runtime `claude-code` show the value in use, an old key's included.
    Below them a form adds a runtime of any kind from an id, a kind and what that kind needs, after one question that names the program Klyro may then run and says that Klyro runs it at once to check it, and for `opencode` also names the provider, the model and the secret.
    Under its heading each runtime shows its row of `klyro runtime list`, from `GET /admin/runtimes`: a badge ("Ready", "Not found", "Signed out", "Too old", "Not ready", "Cannot be used" or "Cannot tell", without a warning colour for a runtime nothing uses), the sentence, where to get a missing program, the version, its sign-in, and its sessions' where they have one of their own.
    A sign-in that is missing has a Sign in link to the page `/runtime-sign-in?runtime=<id>`, with `&sessions=1` for the sessions' own, and its `klyro runtime sign-in` command beside it; on the Tailscale page "Change this on Klyro's Mac." stands there instead.
    That page is in no navigation, and marks Settings while it is open.
    It names the runtime, which sign-in it is, whether it is signed in now and the command to copy, and starts nothing until the owner presses Sign in and signs with the Mac's passkey.
    Then it runs the sign-in in a terminal (see "API", Sign-in terminal), asks for a new check when that ends, and says what came of it.
    Leaving the page ends the sign-in.
    An id that no configured runtime has is shown as text alone, with no command, button or link.
    Without a `runtime` the address redirects to the Inbox.
    The page asks when Safety comes to show, when the owner presses "Check again", which asks every program anew, and when a runtime, its kind, its command or its server changes while Safety shows; never on a timer.
    A check that fails says so once, and the cards keep what they showed.
    Every runtime but `claude-code` has Remove, which asks first; while a setting names the runtime, the page lists each one with a link to its row, and Remove is off.
    Each change is one key (`runtimes.<id>` or `runtimes.<id>.<setting>`), never the whole `runtimes`.
    On the Tailscale page the Sandbox and Runtimes groups stay on the Mac, with no form and no Remove, and the rows under "What Klyro asks you first" and Before a merge change with the device's passkey.
    A gate looser than its default says so on its row.
    While the Mac has no passkey, a notice there names those rows and says to register one on Klyro's Mac first.
  - **Housekeeping:** the rows work as Safety's do: every change, a switch's too, is saved with the Save of the bar, a key with a question in the catalogue asks it first, the page checks what is typed and the server decides, and the row shows the new value only once the server has accepted it and says what came of the change.
    Once a passkey is registered, every change is signed with it.
    While none is, `janitor.disposableIgnored`, `updates.channel`, `updates.auto`, `releaseReminder.versionPullRequest`, `selfImprovement.repo` and `selfImprovement.fixes` cannot be changed on the page, and a notice names those rows; the other keys can.
    On the Tailscale page every row changes, with the device's passkey once the Mac has one, and the notice says to register one on Klyro's Mac first.
  - **Signed-in devices** (the part of Access after Sign-in, which has the row "This browser" with Sign out, and above Passkey; only while this browser is signed in; read only while Access is open): each device is a row with its label as plain text, which page it is for, when it was added and last seen, whether its key is classical or quantum-safe with the algorithm's name (from its record; see "Crypto"), whether it is signed in now, and a mark on this one (see "Identity", Enrolling and recovery).
    Revoke and "Sign out everywhere" ask first and are signed as removing a device's passkey is.
    The questions say what stays: a revoked device's passkey can still sign answers, and the clients the owner approved keep their access, with the three ways to end it, the first of them Revoke under Approved clients.
    After an action that ended this browser's session the sign-in screen comes with no reload; a cancelled prompt or a refusal says that nothing changed.
    "Sign out everywhere" has a row of its own, "Every browser", after the devices.
    No `klyro` command revokes a device or signs out everywhere, and that row's More says so: in a terminal there is `klyro identity reset`.
  - **Approved clients** (after Signed-in devices, shown and read with them in one request): the OAuth clients the owner approved on either page, MCP clients and the mobile app, a row each with the name as plain text, the kind, the page it was approved on, its scopes, when it was approved and when it was last seen, and for the app also for which platform it registered for push notifications and since when, while that counts (see "Push notifications").
    A name's unseen characters show as code points, as on the approval page, and a client with no visible name shows as "(no name)".
    More holds the id, the redirect addresses as plain text, never links, and that Klyro did not check the name.
    Revoke asks first, names the start of the id, and is signed as revoking a device is; it ends the client's access and its tokens at once, and signs no browser out.
    When the clients cannot be read the part says so and names `klyro identity clients`; it never shows that as an empty list, and the devices still show and can be revoked.
    Waiting clients are only in that command.
    A client with an app signing key shows it, and an app without one offers to register it on the localhost page (see "Native app keys"); the question before Revoke says that the key goes too.
    A key whose client is gone shows after the clients as one that signs nothing, with the command that removes it, while the clients can be read.
    When the keys cannot be read the part says so, names `klyro remote keys`, and no client says anything of a key.
    After a Revoke that answered 500 the page reads the lists again, and says "Revoked, but something is left" when the client is gone.
  - **Access, and Runner and Providers in General:** the rows work as Housekeeping's do, with the notice while the Mac has no passkey, which names only the rows that have a control and need one: `remote.port`, `remote.httpsPort` and `identity.signIn` in Access, and `providers.tracker`, `providers.linear` and `providers.repoCodeHosts` in Providers.
    `providers.linear` has one field each for the workspace, the prefix, the team's UUID and the repo, saved together as one value once each is valid; the page takes a repo in capitals and sends it in lower case.
    Four empty fields, by Reset or by hand, are no mapping: with one saved, Save asks the catalogue's question and sends `null`, which the server refuses while the tracker is `linear`.
    One to three empty fields are an error.
    The API key has a row of its own above it, which is no config key: its state, a password field with Save, and Remove while there is a file.
    It is never in the page's bar of unsaved changes, and on the Tailscale page it only says that it is changed on the Mac (see "Linear on this machine").
    Between it and the four fields stands the row "Linear connection", no config key either and never in the bar: it says which team is connected, and connects one, with the mapping and the tracker in one signed save, or disconnects Linear.
    Without a passkey it has no button and names the terminal commands, and on the Tailscale page it only says that it is changed on the Mac.
    Right above the row of `providers.codeHost` stands the row "GitHub sign-in", no config key either and never in the bar.
    It says what `GET /admin/code-host` answers: its sentence, the account, which is the variable's where Klyro uses a token variable, and where to get `gh` when it is not installed.
    It reads when General comes to show and on "Check again", never on a timer, since each read asks `gh` and GitHub.
    Where the answer has a `command`, the row has a Sign in link to the page `/code-host-sign-in` and the command beside it; on the Tailscale page "Change this on Klyro's Mac." stands there instead.
    That page shows the same facts and runs the sign-in in a terminal (see "API", Sign-in terminal).
    Loading it starts nothing: the owner presses Sign in and signs with the Mac's passkey, and without a passkey the page has no such button and links to Access.
    When the terminal has ended, the page reads the status once and says whether `gh` is signed in, which goes by `sessions` in the answer.
    `providers.repoCodeHosts` is a list of repos, each with Remove, and a field to add one as owner/repo in lower case, saved together as one value.
    A new repo gets the host in `providers.codeHost`, or the first choice when that is none of them.
    The choices are those of `providers.codeHost`.
    While there is one, a line says that all repos are on it; with more, each repo has a choice of its own.
    A repo whose saved host is no choice has one too, which offers that host until another is saved.
    A saved value that is no such list shows as text, and Reset saves `{}`.
    In Access they come last, under "Access settings".
    The parts above them (Sign-in, Signed-in devices, Passkey and Remote access) have rows that look the same but hold an action in place of a setting: the button stands at the right of the text at every width, the command it runs is under More ("A press runs …"), and the row has no address, so no Link.
    What the owner must see (a state, an error, why a button is off, a result, a new code) is never under More.
    Three keys are shown only, with how each is changed and no control: `remote.enabled` and `remote.login`, which set up and turn off write together with the route in tailscale serve (the row says that set up is not finished while remote access is on with no login), and `providers.codeHost` while the schema has one choice for it (with a second, the row is a choice).
    `remote.full` has its one control here, and it works while remote access is off too; the question before Set up then says that the whole portal opens.
    Saving `remote.port` or `remote.httpsPort` moves nothing: Klyro listens on the port of the route set up recorded, and a route in place keeps its HTTPS port.
    To move, the owner turns remote access off, then sets it up; when the Tailscale address changes, each device registers its passkey again with a new code.
    Turn off reports a route it left, and the help says what to do with it.
    A new `inbox.port` counts once `klyro inbox serve` restarts, and each browser then signs in again at the new address while sign-in is on; if the port is taken neither page comes up, and `klyro config set inbox.port <port>` in a terminal is the way back.
    After a change of a `remote.*` row the Remote access part reads its status again, and after Set up or Turn off the rows show the new values.
    On the Tailscale page the `remote.*` rows and `identity.signIn` stay on the Mac, and the others change with the device's passkey.
  - **Config file, the part at the end of General:** read only, from the config view, and closed until the owner opens it; it then stays open until they close it, leave Settings or load the page again.
    `/settings?section=advanced`, where a search result and a link from Health for a key with no row lead, opens it, brings its line to the middle of the window and focuses it, once the config was read or could not be.
    It shows where the config file and the state folder are (`klyro config path`), each with Copy where the browser has a clipboard, and under "Show the file", closed too, the config file as the server parsed it, as formatted JSON text (`file`, `{}` with no file; `linear.key` is never part of it).
    It says that a key not in the file has its default, and lists each key with no row on the page with its sentence, how it is changed, and the rest of its help under More.
    The one such key is `runtimes` as a whole: Safety has a row for each setting of each runtime, and `klyro config set runtimes` in a terminal sets it whole.
    A test fails for a config key that has neither a row nor a place in that list.
    It follows a saved change without a reload, and when the config cannot be read it shows no text, and the paths only from an earlier read.
    The Tailscale page shows the same and says that the file is on Klyro's Mac.
    Every config key and every per-track switch has help in one catalogue (`src/web/shared-settings-help.ts`): what it does, when to change it, its default, units and range, each option, its risk and the confirmation a high-risk change asks, when it takes effect and the file that reads it, and related keys.
    A test checks it against the schema, the switches and the signed lists both ways, so no setting ships without help and help never calls a signed key low-risk.
    The config commands are `klyro config path`, `show`, `get <key>`, `set <key> <value>` and `explain <key>`, which prints a key's help (a switch as `track.<name>`, such as `track.autoMerge`; a setting of any runtime as `runtimes.<id>.<setting>`); for an unknown key it prints `Unknown setting: <key>` and up to three keys it may mean, and exits 1.
    The track switches' confirmations on the page are the catalogue's.
    `sessions.agents` is set in Roles.
    The page changes only the keys it lists: a parent such as `sessions` or `remote` is refused, since setting it whole would replace the signed keys under it.
    `runtimes` whole is refused too, with a 400 that says to change a runtime under Safety, signed or not, on both pages: a page sets `runtimes.<id>`, only to add or remove one runtime, or `runtimes.<id>.<setting>`, so no write from a page replaces every runtime at once.
  - **Passkey:** whether one is registered and since when, and whether its key is classical or quantum-safe, with the algorithm's name, or that the algorithm is not known; register or replace it.
    The kind is a neutral fact, with no alert and nothing in Health.
    For a classical key the row's More says that it works as before and nothing needs to be done now, how to replace it later and what that costs, and that the new key may be classical again: Klyro offers ML-DSA-44 first, and the browser and the authenticator choose.
    The question before Replace says so too.
    Removing it is left to `klyro passkey remove` in a terminal.
    The Tailscale page shows only whether the Mac has a passkey, since when, its kind with the same explanation, and that it is changed on the Mac.
  - **Remote access:** on or off, for which login, whether Klyro's route is in place, this page's address and, while it is on, the Tailscale address.
    Set it up (on an HTTPS port the owner may name) and turn it off, generate a one-time enrollment code for a device (shown once), and list and remove the devices' passkeys, under "Device passkeys", each with the kind of its key as under Passkey.
    The rows are Status, with both addresses below it, "Set up", "Add a device" and one per device, whose Remove and More name the label and the start of the id, since two may have one label.
    A route that is not in place shows as an error.
    While the Mac has no passkey, Set up and "Generate a code" are off and their rows say to register one first.
    While a device's key is classical, the More of "Add a device" says once how to replace it: remove it, then register the device again with a new code, with Klyro's Mac at hand.
    The question before Remove names the cost: answers it signed stop counting as signed, owner rulings it signed become ordinary facts, the device is signed out, and the MCP clients it approved lose their access.
    The Tailscale page turns it off and removes a device's passkey, also the one it signs with, each after a question; setting up, the HTTPS port and the enrollment code stay on the Mac.
    Its question before turning remote access off adds that this device stops reaching Klyro and that only the Mac turns it on again.
    The answer to that change may never arrive, since its route is gone: when the request was sent and the network failed, or what came back is not Klyro's JSON, the page says why, that remote access is probably off now, and that it is still on if the page still loads.
    A failed challenge, a cancelled prompt or a refusal says it was not done.
  - **Signed changes.**
    Once a passkey is registered, a change that weakens a safety check needs a passkey signature over exactly that change, through the same challenge as the Roles prompts (single-use, two minutes): replacing the passkey, setting up or turning off remote access, removing a device's passkey, turning a track's `requireSignature`, `scenarioBeforeMerge`, `requireBriefReview`, `qualityGate` or `holdNewDependencies` off or its `autoMerge` on (the value is read as the track registry reads it, so `" false"` is `false`), resetting one of those switches to `default`, and a config key under `gates.*`, `remote.*`, `identity.*`, `sessions.sandbox.*`, `sessions.network.*`, `qualityGate.*`, `providers.*` or `runtimes.*`, or `defaultRuntime`, `sessions.manager.runtime`, `sessions.worker.runtime`, `sessions.worker.allowPreviewRuntime`, `sessions.triage.runtime`, `sessions.track-author.runtime`, `sessions.agentRuntimes.*`, `inbox.blindPickRuntime`, `sessions.permissionMode`, `sessions.plugin`, `sessions.claude`, `janitor.disposableIgnored`, `selfImprovement.repo`, `selfImprovement.fixes`, `selfImprovement.autoMerge`, `selfImprovement.requireSignature`, `selfImprovement.qualityGate`, `github.acceptedBypass`, `github.checksApp`, `updates.channel`, `updates.auto`, `releaseReminder.versionPullRequest` or `sensitivePaths`.
    Before a passkey exists the page refuses those config keys and setting up remote access (409, register a passkey first; `klyro config set` and `klyro remote setup` in a terminal still work), so a local process cannot change them with nothing asked; the track switches and the actions that only close a way in still go through after one more question.
    An enrollment code always needs the passkey: a code lets a device sign as the owner, so a session that can reach the local page must not make one.
    Approving a merge, with the Approve merge button or as an answer to a merge question, is signed each time too, on every track (see "Step-up"); the button's dialog says so.
    Over Tailscale with `remote.full` on, the page asks `POST /sign/challenge` and signs these changes with the device's own passkey, once the Mac has one, except those that stay on the Mac (see "Changes signed from a phone" in "Remote signing").
    Which commands a Klyro session may not run in a terminal: "Owner-only commands" in "Session sandbox".
- **Health:** its heading is the result of the `klyro doctor` checks, such as "One check fails, 18 pass", with their age and Check again.
  What needs the owner comes first and open: each failing check as a banner, then each warning as a row, with its detail, its name and its status.
  Then "What slows work down" lists the signals (see "Signals"), of which `GET /health` sends up to 100, the one that was raised or got worse last first: the ticket's title from the last kept read of its track, or its ref, one sentence with the number, when it began, "Got worse" when it did, and a link to the ticket on the Board when it is on a track.
  Signals change neither the heading nor the count of failed checks, and none is in the Inbox; a `signals.json` that cannot be read is said (`signalsUnread`), not shown as an empty list.
  The checks that pass are in closed groups (Tools, AI runtime, Jobs, Safety, GitHub, Storage, and Other for a name the page does not know), then come the stall watchdog's automatic fixes (below).
  Each check shows its fixes: a button for what Klyro does itself (install the jobs, take a snapshot, preview or run a sweep, resume the triage), a button that changes one setting, signed where that setting needs it (keep a branch protection bypass), a link to the page that does it (Updates, Settings) or to the row of the setting that fixes it (sign-in or the sandbox turned off, the checks App's id, a snapshot folder Klyro cannot use, a runtime's program not found), which changes nothing by itself, or a command to copy for what only the owner's machine can do.
  A Maintenance section has every action at any time, uninstalling the jobs too (it asks first: it stops the inbox job that serves the page; once a passkey is registered it is signed).
  `klyro install` and `klyro uninstall` run apart from the server, as an update does, since they restart or stop it; their output stays on the page (`<state>/admin/jobs.log`).
  A second one is refused while the last started less than 2 minutes ago; one that fails to start says so and leaves no record.
  If the page does not come back, `klyro install` in a terminal brings it back.
  On the Tailscale page uninstalling and a setting fix are signed with the device's passkey; a setting fix whose key stays on the Mac shows "Change this on Klyro's Mac." and its reason, with no button and no command.
  - **Automatic fixes:** a history of what the stall watchdog did, from the entries of its fix log, of which `GET /health` sends up to 100, newest first.
    A ticket's title comes from the last kept read of its track, so it costs no GitHub call; a ticket with none shows its ref.
    One row is one stall: all review entries of a session on one pull request, all reports of one short track (with how many times), or the entries of one session, cause and `head`.
    A row's time is its newest entry's.
    A summary counts the rows by outcome, over the days since the oldest row's time.
    A row says how it stands ("Not solved", "Waiting", "Solved", "Session ended" or "Manager told": the outcome of its newest raise, else of its newest message or restart), the ticket's title or the track's short name, what was wrong and what Klyro did in one plain sentence, and when.
    What is not solved comes first, then what waits; ten rows show until "Show all", and each one not solved always does, with a link to its ticket on the Board.
    The session's name, the cause's code name, the pull request, each entry's text and a link to the session show only in an opened row.
    A `clerk.json` that cannot be opened is said (`fixesUnread`), not shown as an empty list.
- **Improve:** the self-improvement loop (see "Self-improvement loop").
  Its heading is what waits, such as "3 problems wait for triage"; under it one line says when the newest triage run was, what it did and how many requests it took, then what the stop rule does, with one button, Start triage, or Resume triage while the rule has paused it.
  **What got in the way** lists the friction entries that wait, each with its text, age, workaround and cause, and its id, exact time, session, status and detail behind More.
  The server sends the newest 200 entries; when more wait, a line counts the older ones and names `klyro friction list --pending`.
  Handled and `expected` entries, with each outcome, and the triage's runs with what each handled and spent (`triage-runs.jsonl` and the transcripts of the last 30 days) are closed under the list.
  **Small problems noticed** lists the open findings (`findings.json`).
  It says in plain words what a finding is, that the owner can leave them alone, which ones Klyro closes by itself and what the two buttons do, then counts all open ones by priority (Low, Not rated, Lowest).
  The findings stand in groups of one repo and path (`file[:line]` without the line), each under the path as its heading, with the repo when the open findings are of more than one; a group stands where its first finding stands in `klyro finding list`'s order.
  The page shows 10 findings at first, and "Show more" 20 more each time, with the focus on the first new one.
  With more than 10 open it has filters by repo and priority, each choice with its number of open findings, and a search in the text, the place, the repo and the id, where every word must be found; a status line says how many of all match.
  The filters, the number shown and what is open stay when the page reads again, and are gone after a reload or once the owner leaves the tab.
  A row shows the text, how often it was seen when more than once, the priority, and an unfinished promotion with its issue and the command that finishes it; the id, the place, the repo and the days it was first and last seen are behind More.
  Each has Make a ticket, which offers the tracks of its repo from `tracks.json` (no GitHub call; only its own track once an unfinished promotion has an issue), and Dismiss, which says that such an issue stays open on GitHub.
  One a ticket took in has the badge "In a ticket", a link to that ticket, and only Dismiss, whose dialog says that the ticket stays as it is.
  Both run through the action dialog, which names the finding's id and quotes its text, and the same code as `klyro finding promote` and `dismiss`, as the owner.
  Several can be ticked, each by its checkbox or all that match by "Select all <n>", which shows them all first; one in a ticket or with an unfinished promotion cannot be, and a line says how many are left out.
  Only what the page shows is selected: a finding whose row goes, by a filter, the search or a new read, or that can no longer be selected, leaves the selection and does not come back into it by itself, and the selection is stored nowhere.
  While any is selected, a bar at the bottom of the window says how many and has Make one ticket, Dismiss and Clear the selection.
  Make one ticket is off, with the reason beside it, for findings of more than one repo, for more than 20, and for a repo with no track to offer; Dismiss is off for more than 500.
  For several the dialog lists each id and text, closed until the owner opens it, and does not change while it is open; one reason dismisses them all or none, and a ticket closes the first at once and the others when it is merged.
  One whose repo has no track says to add one with `klyro track add`.
  One line under the list says how many old findings Klyro closed in the last 30 days, and that `klyro finding list --all` shows them; with none there is no line.
  An unreadable `findings.json` or `tracks.json` is shown in the section, and the rest of the page still loads.
  The text a session wrote is shown only as text.
  **Reports** has the newest scorecard, with a button that writes one now, and the memory digest, each closed until the owner opens it; a report's errors and off notice show without opening it.
  The memory digest is the newest `reports/memory-<date>.md` (`GET /improve/memory-digest`, read-only): the server parses it into each repo's counts, block lines and `And ... more` counts, accepting exactly the writer's format, plus blank lines anywhere outside a facts block: the title for its date; exactly one cost line before the first section; then one or more sections, each a `## owner/repo` heading not seen before, its Since line, `No facts to list.` or a facts block closed by its own fence, and at most one `And <n> more added` and one `And <n> more retired` line naming that repo, every count a safe integer.
  It passes every string through the same escaping as other text output, and opens it without following a symlink, refusing anything but a regular file of at most 1 MiB.
  A file that cannot be read or holds anything else shows only an error naming its path and, for a parse error, the line number and rule, never the line's text.
  The page shows the lines as text, notes when `memoryDigest.enabled` is off, and has no button that writes a digest.
- **Memory** (`/memory`, after Improve, on the localhost page and over Tailscale only with `remote.full` on): the facts sessions saved about each repo with `klyro remember`.
  `GET /memory` lists every repo with a `memory/<owner>/<name>.json` file, by name, with its live and retired counts, or the error the store gives for a file it refuses; and one repo's facts (the first repo by name unless `repo` names one), filtered and ordered as `klyro recall` does: live only unless `all=1` (any other value counts as absent), every word of `words` (at most 200 characters) as a lowercase substring, newest `seen` first, ties by id.
  It reads through `MemoryStore.facts` without the lock and writes nothing, so it never counts a recall.
  A `repo` that is not one, or words with a control or hidden character, answer 400; a `memory/` folder that cannot be listed, or a file that cannot be read, answers 200 with the error shown on the page.
  The page shows the facts in groups, each in the server's order, and leaves out an empty one: **Your rulings** (the facts whose ruling verifies), **Saved by sessions** (the other live facts, among them one whose stored ruling does not verify, with why) and **Retired**.
  A fact shows its text, then one line with the day it was signed, saved or retired ("today", "yesterday" or a date, in the browser's language and time zone) and how many sessions saw it, or a retired fact's retirer and reason.
  Its closed Details hold its id, when and by whom it was saved (`seen[0]`) and last seen, how many sessions saw it, and its recall count with the last date.
  The filters are the repo, a search and a Retired checkbox (`all=1`).
  The page asks 300 ms after the last key in the search, and at once on Enter and on another repo or the checkbox, always with the words typed so far; the last list stays until the answer, an older answer never replaces a newer one, and a hidden status line says how many facts the new filter found.
  From picking a repo until its answer, the old list's actions and Add a ruling are disabled.
  A live fact has Retire, which asks why the fact no longer holds and runs `POST /memory/forget` through the action dialog: the same `MemoryStore.retire` as `klyro forget <repo> <id> --reason <reason>`, by `owner`, with no passkey, as `klyro forget` needs none.
  Any error of the store answers 409 with its text; a fact already retired answers `<id> is already retired, since <date>.` and changes nothing.
  Every string a session wrote passes through the same escaping as other text output and is shown only as text; over Tailscale, local paths in the page's errors are replaced by `<path>`.
  The page reads again every five minutes while the tab is visible (no event reports a new fact), on each change of its filter, and after a retire.
  Owner rulings (see "Memory") are made and retired only here, on the localhost page with the Mac's passkey and, with `remote.full` on, over Tailscale with the device's own: verified rulings come first, newest signature first.
  Add a ruling opens a form in the page for one line of text, which belongs to the repo shown and closes when it changes; an answer to its challenge that comes after it closed is dropped.
  Make ruling (on each live fact that is not a verified ruling) takes the fact's own text.
  Both call `POST /memory/ruling/challenge`, show the exact content it answers in a dialog, then sign it with the passkey and post it to `POST /memory/ruling`.
  Retire on a verified ruling asks for the reason, calls `POST /memory/forget/challenge`, shows the content, then signs and posts it to `POST /memory/forget` with `at` and the assertion.
- **History** (`/settings?section=history`, on the localhost page and over Tailscale only with `remote.full` on): what changed, from what to what, from `settings.log` through `GET /admin/settings-history`.
  Activity answers the other question, who made a change and on which device; each page links to the other.
  The rows stand under the days of the browser's time zone, the newest first.
  A row has the setting's name as its own row shows it (a track's switch after the track's short name, a helper agent's model as "<name> Model"), which links to that row where the page has one; what happened in words ("3 to 8", "Added a, b.
  Removed c.", "Set to 8, was not set"), a value over 60 characters cut; "Loosens a safety check" where the change did that; the time of day; and where it was made.
  A change of a whole group, such as `sessions`, reads "Changed" and is marked when any setting in it loosened.
  Under More are the command, both sides as JSON, a number's unit, the note and the exact time.
  A line with no `change` is read from its command: the row says what was set and that the log has no value from before, and nothing is made up.
  A command the page does not know shows as it is, and so does a line that is no command.
  Changes of one setting (and track) from one place, on one day and each at most 10 minutes after the one before, fold into one row where the newest stood: what happened from the first value to the last ("Back to 3 after 2 changes" when it ended where it began), the first and the last time, and a closed "2 changes" that holds each of them as a row of its own.
  Changes of other settings may stand between them; a change of the same setting from another place, or a line of it with no `change`, ends the fold.
  A folded row is marked when its changes together or its newest one loosened a safety check, and otherwise says "Loosened a safety check in between" when another one did.
  Above the list are three filters, Area (the page's sections, and Other for what none of them shows), Track and Made from, which offer what the lines hold, and a search: every word typed must be in a line's setting name, key, track, command, note, values or the words of its row, a folded row's own among them, in any case.
  They work together, a folded row shows whole when one of its changes matches, and a status line says how many of the rows match.
  They are in the page only, not in its address, and stay while another section shows.
  The page searches the newest 1000 changes and says when `settings.log` has older ones; it shows at most the newest 200 rows that match and says so when there are more.
  It reads as the section opens and then every minute while the tab is visible.
  Every text of a line is shown only as text, and a link leads only to a row the page has.
- **Activity** (`/system?tab=activity`, on the localhost page and over Tailscale only with `remote.full` on): who made each of the owner's changes, from the activity log (see "Actor on every record"), through `GET /admin/activity`.
  It says that it shows the changes made in the web app and with `klyro` commands typed in a terminal, newest first, and that this is a recent history, not a complete one.
  The lines stand under the days of the browser's time zone.
  Each has what was done in words (a terminal command as it was typed, `klyro track set`; an action this version does not know by its name), its subject, the time of day, where it was made, the device's name when the line has one, and the badges Signed, when a passkey or the app's key signed it, and Failed or incomplete.
  An unsigned line has no badge.
  Two filters, Made from and Device, offer what the log holds; they are in the page only, not in its address.
  A device that is no longer in the sign-in store shows as the first 8 characters of its id, "no longer registered here"; two devices of one label add those characters.
  When the devices cannot be read, the page says so and names each by its id alone.
  The page shows at most 200 lines and says when older ones match too.
  It reads again every minute while the tab is visible (no event reports a new line) and after each change of the filter; until that answer, also after a failed read, the old list stays, marked as the earlier filter's, and an older answer never replaces a newer one.
  Every text of a line is shown only as text.
  The page has one link, to Settings > History, which says what each setting was before and after a change, and changes nothing.
- **SBOMs** (`/system?tab=sboms`, on the localhost page and over Tailscale only with `remote.full` on): the newest SBOM of each repo's default branch (see "Quality gate", **SBOM**), to download, through `GET /admin/sboms`.
  Each repo is a section, by name, with the branch, the commit and when the SBOM was made in the browser's time zone.
  Each lockfile has its path, its number of packages and two buttons, CycloneDX and SPDX, or the problem why it has no SBOM; one the tool could not look at in full says "May be incomplete" with up to three reasons.
  A line names up to 10 lockfiles that are not in it, and the number of the rest.
  A repo without an SBOM of its default branch, or with files that cannot be read, says so.
  A button gets the document through `GET /admin/sboms/document` and saves it as `<owner>-<repo>-<7 characters of the commit>-<lockfile>.cdx.json` or `.spdx.json`, with every character but letters, digits, `.`, `_` and `-` replaced by `-`, no dot at the start and at most 120 characters before the ending.
  The tab reads as it opens and with Reload, not on a timer, since an SBOM changes at most once an hour.
  Paths, problems, reasons and branches are other people's text: each is shown only as text, with hidden characters as their escapes.
  It makes no SBOM and asks GitHub nothing.
- **Design:** every design token in `web/src/tokens.css`, by its heading group (Colour, Spacing, Type, Radius, Elevation, Layers, and Other for any outside them), each with its name, a live sample in the theme the page shows (none for a layer), and its light and dark values; the bundle carries the file's text, so the list cannot drift.
  Then every component in `web/src/components/` in each of its states, generated from `web/src/components/index.ts`, in the theme the page shows.
  It is not in the navigation, and the page itself calls no API.
  Over Tailscale it is served only with `remote.full` on.
- **Environments** (`/environments`, after Memory, on the localhost page only): which secrets workers may use, and where.
  Over Tailscale nothing links to it, its address answers 404 and the app opens the Inbox in its place, also with `remote.full` on.
  It reads `GET /environments` when it opens and every minute while visible, and shows the answer of each change at once.
  Each environment is a section with what is bound to it and its secrets: the name, the hosts, how the value is sent with dots in its place, the variable and the day it was signed.
  An entry or a binding that does not count shows the server's reason and Sign again.
  A secret with no stored value shows the `klyro secret set` command.
  An environment with broker commands lists them after its secrets: the program, the arguments as a numbered list, each variable with its secret, and the day it was signed, and says that a worker runs one with `klyro worker run`.
  Each text of a command shows as it is, in quotes when it holds more than plain characters and with each unseen character but the space as a marked escape; what the worker gives for a place stands in words outside it.
  Bindings lists every track, by its short name, and every repo that has a binding, with its environment or "none on purpose".
  The page has no field for a secret's value and never shows one.
  With no passkey, or one that cannot be read, it says so and what needs a signature is off.
  - **Signed changes:** a secret's entry (Add a secret, Edit, Sign again), a broker command (Add a broker command, Edit, Sign again), a binding (Bind, Sign again), and the removal of a track's binding while any repo has one.
    Each asks `POST /environments/challenge` with the `version` its form was filled from, then shows every field of the `content` it answers, with what stands now beside each field that changes and the added and removed hosts, and variables with their secrets, marked.
    When a command's arguments change in anything, their order included, the whole old list stands under the new one.
    The dialog of a command says that the program runs outside the sandbox with the secrets, and, when it has a place, that the worker chooses what goes there.
    An answer about another command or environment than was asked for is refused.
    Only Sign with passkey in that dialog opens the prompt, and what is posted to `POST /environments/sign` is that content as it came.
    A refusal shows in the form, the dialog or the status line.
    After a 409 of the challenge or a refused signature, Look again reads the environments and asks for a new challenge, and says when the entry, the command or the binding was removed, added or changed meanwhile; it never signs by itself.
    For a removal it closes the dialog, since the removal may no longer need a signature.
  - **Unsigned changes:** a new environment, the removal of a secret, a broker command, an environment or any other binding, and No environment for a track.
    Each asks once in a dialog that says what workers lose and shows the `klyro env` command, then sends `POST /environments/change`.
    The dialog for a secret names the broker commands of the environment that use it.
  - **No clear answer:** after a server error or a lost connection the dialog says that it is not clear whether the change was made, offers only Close, and the page reads again.
- **More** (`/more`, on the localhost page and over Tailscale with `remote.full` on or off; in the phone's bar, not in the sidebar): a row to each of Shipped, Memory, Environments (on the localhost page only), System and Settings, the away mode line with its button, and a dark theme switch for this browser only, sent to no server.
  Shipped's row says how many tickets merged in the last 7 days, and System's how many checks failed; it shares the navigation's read of `GET /health`.
  Before the first answer, and after a failed read, a row says what its page holds.
  With `remote.full` off those rows are not there and nothing is read for them.

### Track Studio (planned, not built)

**Planned, not built.**
Nothing in this section works yet; klyro-sh/klyro#689 builds it.
Each ticket that builds a part moves that part into [Web UI](#web-ui) or [API](#api) and removes it here.

The Studio is where the owner works out a track in the portal: the conversation with the author session beside the draft it writes.
It calls the authoring service of klyro-sh/klyro#688 (see [Track Authoring](#track-authoring)) and holds no planning logic of its own.
The bold lead of each part names the ticket or tickets that build it.

- **Its place (klyro-sh/klyro#712).**
  The Studio is a place of its own, the eighth.
  In the sidebar it stands directly after Board.
  On a phone it is the first row of More, and the bar at the bottom keeps its four links.
  It opens on the list of drafts, with the heading Studio and its one primary button, New track, at the top.
  The line under the heading says how many drafts there are and how many wait for the owner ("3 drafts, 1 waits for you", and "3 drafts" when none waits).
  It counts the drafts the list shows.
  A draft waits for the owner when a question of its author is unanswered and publishing has not begun, when it is `in-review`, or when its publishing stopped.
  A `published` or `abandoned` draft never waits.
  A draft that waits makes one needs-you item in the Inbox, never two; its fixed words name the first that holds of stopped publishing, a question and a review.
  A row has the draft's title, its number of tickets, its cost so far and its state in words, and opens the draft.
  The drafts that wait come first, then the ones changed last.
  `published` and `abandoned` drafts are not listed.
  When the list has no draft, the page says what New track does.
  Before the first answer it says that it loads, and after a failed read it says so, with no count.
  The row in More says the same as the line under the heading; before the first answer, after a failed read and when the list has no draft it says "Plan a new track".
  No count stands beside Studio in the sidebar.
  While the Studio is open, Studio is the marked place, on a phone More is, and the tab's title is "Studio · Klyro".
  With `remote.full` off, over Tailscale, neither the navigation nor More has the Studio.
  The Board shows tracks only: no drafts and no New track button, and its own buttons stay as they are.
  With no track, its empty text also links to the Studio ("Plan one in Studio").
- **Addresses (klyro-sh/klyro#712, and each later ticket its own tab, ticket or step).**
  One page, `/studio`:

  | Address | Shows |
  | --- | --- |
  | `/studio` | The list of drafts |
  | `/studio?step=new` | New track: the idea, and the repositories the track changes or only reads |
  | `/studio?draft=<id>` | The draft: on a wide screen the conversation with the plan beside it, on a phone the conversation |
  | `/studio?draft=<id>&tab=talk`, `plan`, `order` or `history` | One tab. On a wide screen the conversation always shows on the left, so `talk` shows the plan beside it; an unknown tab does the same as none |
  | `/studio?draft=<id>&ticket=<ticket id>` | One ticket of the draft, open for editing |
  | `/studio?draft=<id>&step=approve` | The approval of the newest revision |
  | `/studio?draft=<id>&step=publish` | Publishing, step by step |

  `<id>` is the draft's id, such as `dr-0a1b2c3d`, and `<ticket id>` the ticket's id within the draft.
  An address with an unknown draft or ticket opens nothing in its place and says so.
  The browser's Back closes a ticket or a step.
  `step` wins over `ticket`, and `ticket` over `tab`; an unknown `step` counts as none.
  `step=new` counts only without a `draft`; beside one it is an unknown step.
  Without a `draft`, any other `step`, a `tab` and a `ticket` count as none, and the list shows.
  Once the author starts, the draft's address replaces the one of New track, so Back leads to the list.
  The revision chosen in History stands in no address, so `useChosen` serves the open ticket alone.
  No text of a draft and no message ever stands in an address.
  The address of `step=approve` is built.
- **The conversation (klyro-sh/klyro#712).**
  Messages in order, each with who wrote it, when, and a link to the revision it led to.
  A question of the author that waits has the needs-you border, and shows in the Inbox as a needs-you item, not a decision: it is answered only in the conversation.
  klyro-sh/klyro#712 builds this item, and klyro-sh/klyro#716 the ones for a review and for stopped publishing.
  Every such item of a draft comes from `GET /now`, which is served with `remote.full` off and to the mobile app's token, so it says only which of the three a draft waits for, with the draft's id, and never its title, the question or other text of the draft.
  It links to the draft; with `remote.full` off, over Tailscale, it has no link and says to open it on the Mac.
  The line under the draft's title says what the author does now: reading, writing, waiting for you, idle, or stopped.
  It says "waiting for you" only while a question is unanswered and can still be answered, and "idle" whenever else the author waits, for example when it has asked nothing or publishing has begun.
  Beside it stand the repositories and skills in use and the cost so far.
  Sending a message to a stopped author resumes it, and the button says so ("Send and resume").
  Both happen in one call: when the author cannot start, no message is stored.
  With nothing typed the button is "Resume".
  Stopping an author uses the route that ends any session, `POST /sessions/stop`.
  When an author cannot start, because two already run or the sandbox cannot, the page says why, and the idea or message stays in its field.
- **What is typed (klyro-sh/klyro#712 for the idea and a message, klyro-sh/klyro#713 for an edit).**
  Unsaved edits and an unsent message stay while the owner moves between the tabs, tickets and steps of one draft, on the page only and never in the address or the browser's storage.
  The idea in New track is kept only while New track is open.
  Leaving New track, the draft or the page with something typed asks first, as Settings does.
  A reload loses them.
  A refused save or a conflict loses nothing.
- **Repositories (klyro-sh/klyro#712 for New track, klyro-sh/klyro#713 for the plan).**
  A draft names the repositories its track changes and, with klyro-sh/klyro#836, the ones it only reads.
  klyro-sh/klyro#712 and klyro-sh/klyro#713 are built after klyro-sh/klyro#836; the later of klyro-sh/klyro#710 and klyro-sh/klyro#836 to merge lets `POST /drafts` take both kinds.
  In New track each repository the owner picks has a choice, "Change it" or "Only read it", and starts as "Change it".
  With none to change, the author does not start and the page says why; the server refuses such a start too, whatever the page checked.
  The plan has a part Repositories that names both kinds and can be edited like every other part.
  The repositories beside the line under the draft's title show both kinds too.
  A ticket's repository can be chosen only from the ones the track changes, and the checks of klyro-sh/klyro#836 report a ticket in any other.
- **The plan (klyro-sh/klyro#713).**
  Every field of [The draft](#the-draft) can be read and edited, each part and each ticket on its own, and tickets can be added, removed and reordered.
  Edits are saved together as one new revision when the owner presses Save, never per keystroke; the save bar names the next revision's number and the command.
  When the draft has a newer revision than the one that was edited, the page shows the owner's text and the newer one for each field that differs, and saves only what the owner then chooses.
  Nothing is overwritten.
  The conversation shows the owner's new revision, and the author reads it when it works next; saving starts no author.
- **By state (klyro-sh/klyro#712 for messages and Abandon, klyro-sh/klyro#713 for the plan).**
  Saving a change on a draft that is `in-review` or `approved` first says that it goes back to `draft` and that an approval no longer counts.
  From the first publishing step on, and once a draft is `published` or `abandoned`, the plan is read-only and no message can be sent.
  When that happens while an edit is unsaved, for example from the terminal, the typed text stays on the page to copy and Save is gone.
  The address of a published or abandoned draft still opens, read-only.
  Abandon asks first; after publishing began it lists the issues already created and says that none is closed.
- **An open ticket (klyro-sh/klyro#713).**
  On a wide screen it takes the place of the plan, beside the conversation, with "Back to the plan", "Previous ticket" and "Next ticket".
  On a phone it is a screen of its own with the same three links.
  The owner chose this on 26 December 2026.
- **Order, history and checks (klyro-sh/klyro#715).**
  Order shows the tickets in steps, as an ordered list: a ticket stands one step after the latest ticket it waits for, and tickets of one step can run side by side.
  Tickets that wait in a circle show as an error that names each ticket of the circle in turn.
  History lists the revisions, newest first, with who wrote each, when, and its summary, and shows what changed between any two.
  The results of [The checks before a review](#the-checks-before-a-review), its errors, its checks that could not run and its warnings, stand at the top of the plan and beside the part they are about; the ones on top are links to it.
  Each says "Error", "Could not run" or "Warning" in words, and one that could not run also says what to do.
  An error and a check that could not run both block the review.
  Results are not stored, so the page asks for them once for each revision and when the owner presses "Check again", never on every event.
- **Approval and publishing (klyro-sh/klyro#716).**
  The approval step is built (klyro-sh/klyro#816; see [Web UI](#web-ui), Studio).
  Still planned of it: signing over Tailscale, the way back to the draft, and that while an edit is unsaved, the step does not open and the page says to save or undo it first.
  Publishing shows each step of [Publishing a draft](#publishing-a-draft) with "Done", "Stopped" or "Not yet"; after a failure the primary button is "Continue publishing".
  When publishing stopped because the approval no longer counts, the page says so, and its primary button is "Review and approve", which leads to the approval of the same revision.
  When it is done, the page links to the track on the Board and asks whether to start its manager.
- **Every action has its command (each ticket for its own actions).**
  Each action of the page runs the same service as its `klyro` command, and the page shows that command: `klyro author` or `klyro draft` for a draft, and `klyro session` for stopping an author or starting a manager.
  Sending a message and asking for a review show theirs once klyro-sh/klyro#700 names them.
- **Untrusted text (each ticket for what it shows).**
  The text of a draft and of the author is untrusted: it is shown as plain text, with control and invisible characters made visible, never as HTML, Markdown or an image.
  An address in it is not a link.
  This holds for a draft's title in the list of drafts too; the browser tab's title holds none.
  An edit field holds the exact text: when that has control or invisible characters, a line beside the field names them, and saving changes no character the owner did not edit.
- **Records (klyro-sh/klyro#710 and klyro-sh/klyro#716, for their routes).**
  The activity log, the server's log and an error answer name the action, the draft's id and the revision, never a title, an idea, a message, the reason of a send-back or other text of a draft.
  An error answer may also name the field and the rule it broke, the newest revision's number, why an author cannot start and what to do.
- **No model call (every ticket).**
  The page and its routes make none.
  Only the author session does, and it starts or resumes only on the owner's press.
- **On a phone (each ticket for its own part; klyro-sh/klyro#710 and klyro-sh/klyro#716 for the routes).**
  With `remote.full` on, everything above works over Tailscale, approval included, which there needs a passkey on the Mac and the device's own remote passkey.
  The author session's screen, `GET /sessions/{name}/screen`, stays served read-only with `remote.full` off and to the mobile app's token, as every session's is, and can show the conversation.
  With `remote.full` off, the Tailscale listener answers 404 to `/studio`, and serves none of the routes below.

#### The Studio's routes

These are the planned routes, with their paths under `/api/v1`.
The routes to read one draft, check, approve and return it are built (klyro-sh/klyro#842): see [API](#api), Drafts.
Every one has the remote rule `local-only`, and none has an `appScope`, so the mobile app's token opens none of them: a draft can hold text of private repositories, so its routes open only with the full portal.

| Method and path | What it does | Built by |
| --- | --- | --- |
| `GET /drafts` | The drafts, with state, title, number of tickets, cost, when each last changed, what its author does and since when, and whether it waits for the owner and for which of the three reasons; and the repositories Klyro knows, to choose from in New track | klyro-sh/klyro#710 |
| `POST /drafts` | Start a draft from an idea and repositories, each to change or only to read (`klyro author start`) | klyro-sh/klyro#710 |
| `GET /drafts/{id}` | One draft: its state, its newest revision, what the author does, the repositories and skills in use, the cost, the last approved revision and whether its approval still counts, and each publishing step with its result | Built, but for what the author does, the repositories and skills in use, the cost and the publishing steps, which klyro-sh/klyro#710 adds |
| `GET /drafts/{id}/messages` | The conversation | klyro-sh/klyro#710 |
| `POST /drafts/{id}/messages` | Send a message as the owner; a stopped author is resumed in the same call, and when it cannot start, nothing is stored | klyro-sh/klyro#710 |
| `POST /drafts/{id}/continue` | Resume a stopped author without a message (`klyro author continue`) | klyro-sh/klyro#710 |
| `POST /drafts/{id}/abandon` | Abandon the draft (`klyro draft abandon`) | klyro-sh/klyro#710 |
| `POST /drafts/{id}/changes/settle` | Settle a recorded edit of an approved section (`klyro draft settle`). Built, for the localhost page only | klyro-sh/klyro#1212 |
| `GET /drafts/{id}/revisions` | The revisions, without their content | klyro-sh/klyro#710 |
| `GET /drafts/{id}/revisions/{n}` | One revision | klyro-sh/klyro#710 |
| `POST /drafts/{id}/revisions` | Save a change made on a named revision (`klyro draft edit`); 409 with the newest revision's number when that is not the newest, which the page then reads with `GET /drafts/{id}/revisions/{n}` | klyro-sh/klyro#710 |
| `GET /drafts/{id}/diff` | What changed between two revisions (`klyro draft diff`) | klyro-sh/klyro#710 |
| `POST /drafts/{id}/review` | Ask for a review of the newest revision | klyro-sh/klyro#710 |
| `POST /drafts/{id}/publish` | Start or continue publishing (`klyro draft publish`) | klyro-sh/klyro#716 |

- **Signing (built on the localhost page, klyro-sh/klyro#716 over Tailscale).**
  `local-only` on the approval does not mean unsigned.
  `approve` is refused without a valid passkey assertion on every page, the localhost page included.
  On the localhost page the Mac's passkey signs; over Tailscale the device's own remote passkey does, and a passkey on the Mac must exist too, as for an owner ruling.
  While one that is needed is missing, the answer is 409 with what to do.
- **The approval's page (klyro-sh/klyro#716).**
  Built for the localhost page and the Mac's passkey, at the address here.
  klyro-sh/klyro#716 extends that page and builds no second one, and adds signing over Tailscale; until it does, `approve/challenge` and `approve` are refused there.
- **Shared parts (klyro-sh/klyro#710 and klyro-sh/klyro#712).**
  The `/studio` page exists, for the one address of the approval, with its 404 over Tailscale while `remote.full` is off.
  Whichever of klyro-sh/klyro#710 and klyro-sh/klyro#712 merges first builds what it needs of the `GET` routes not built yet, at the paths and with the rules here; the later one extends it.
  klyro-sh/klyro#712 alone builds the list of drafts, New track and the Studio's links in the navigation and More.
  Every other `/studio` address opens the Inbox until klyro-sh/klyro#712 merges.
- **Live updates.**
  Built: a new revision, a change of a draft's state, and a recorded or settled edit of an approved section send a `changed` event with `what: "drafts"` (see [API](#api), Live updates).
  klyro-sh/klyro#710 sends the same one for a new message, and for a change of what the author does or of a publishing step.
  It carries no text of a draft.
  The page reads the draft again on each, its cost included, so nothing polls.
  The list of drafts and the row in More read `GET /drafts` again on the same event.
  With `remote.full` off, More does not read it over Tailscale.
- **The guard.**
  Built: the guard refuses `/drafts` and everything under it, the `GET`s included, to every Klyro session, so a route added to the table is refused too.
  The author reads its own draft only through `klyro draft` and `klyro author`.

### Roles

Each role can be tuned on its own: the manager, worker and triage sessions, and each helper agent in `plugin/agents/`.
The Settings page has one line per role, which says what it does and opens to its settings and its prompt; `klyro role list|show|set|prompt` does the same in a terminal.
A change applies to sessions started after it; running sessions keep what they started with, and none is restarted.

There are four session roles: manager, worker, triage and `track-author`.
The owner can tune all four, but the fourth cannot be started yet (see [Track Authoring](#track-authoring)): what the owner sets for it has no effect until klyro-sh/klyro#811 is built, and the Roles page says so.
`SESSION_ROLES` in `src/runtimes/choices.ts` lists the four, and `STARTED_ROLES` beside it the three Klyro can start.

- **Parameters.**
  A session role has a model and an effort (`sessions.manager`, `sessions.worker`, `sessions.triage`, `sessions.track-author`; unset is the runtime's default, and the triage's unset model and effort use the manager's, which the track author's never do).
  A session role also has a runtime, `sessions.<role>.runtime`.
  The Roles page shows each role's runtime and the blind pick's (`inbox.blindPickRuntime`), with a select of the configured ids that can run the role, or for the blind pick of all of them; a change there is a signed config change, refused before a passkey exists.
  Right after the worker's runtime stands the switch `sessions.worker.allowPreviewRuntime`, signed the same way and always there.
  A session role also has `autoCompactPercent`, an integer from 1 to 100 or null for the runtime's own threshold: the percentage of the context window at which the session compacts (default 50 for the manager, null for the other three); and `remoteControl`, which is Claude Code's Remote Control, not Klyro's remote access: `off` starts the session without it, though the owner can still turn it on there with `/remote-control`, and `owner` follows the owner's own Claude Code setting (default `owner` for the manager, `off` for the other three).
  The triage never takes these two from the manager.
  The worker also has `sessions.worker.small`, a model and an effort only, each null by default and falling back on the worker's own: a worker the runner starts on a `size: small` brief uses them (see "GitHub model", Brief), and everything else about it is the worker's.
  It is set with `klyro role set worker.small model|effort <value>`, on the Settings page under the worker's "Small tickets", or with `klyro config set`.
  `klyro role list` shows it, and `klyro role show` and `klyro role prompt` refuse it, as it uses the worker's prompt; no other role has a `small`.
  A restore accepts a worker's launch record with either the worker's pair or the small pair as they are now.
  Both apply only to sessions started after a change, and both are written to the session's settings file (see "Session sandbox") whether or not `sessions.sandbox.enabled` is on.
  A helper agent has a model, one of `haiku`, `sonnet`, `opus` or `fable` (`sessions.agents.<name>`); unset keeps its file's.
  A read-only helper agent can also have a runtime (`sessions.agentRuntimes.<name>`): the Roles page sets it with a select of the configured ids a helper can be bound to, as a signed config change like a session role's, and `klyro role list` prints it as `runtime <id>` for a bound helper.
  Its model is then one that runtime lists, or any other where that runtime accepts other models: the page then shows a text field in place of the select.
  While the owner sets none the page and the list name the one it runs with: its file's, or the runtime's default when that runtime does not list its file's.
  An agent's tools are shown and never editable: they are a security boundary.
- **Prompts.**
  The page shows each role's effective prompt, read-only: what Klyro ships (the rules and the role's skill for a session, the agent file for a helper; the track author's skill is a short first version) followed by the owner's additions.
  The owner edits only the additions: markdown, at most 4,000 characters, with no control characters or hidden direction marks.
  They are kept in `<config>/prompts/<role>.md`, never in the repo, which changes only through `klyro update`.
  They come after a heading "Owner's additions for <role>" and a line saying they never override the Klyro rules or the guard.
- **Help.**
  `src/web/shared-role-help.ts` says, for an owner new to Klyro, what each role does and when to change its settings.
  The page and the CLI share it, and no session reads it.
  It has one entry per session role, one for the blind pick (`blind-pick`) and one per file in `plugin/agents/`.
  An entry holds one sentence on what the role does (`does`), who starts it and when (`starts`), what it may do (`access` for a helper agent: `reads`, `runs-commands` or `edits-files`, each with one fixed sentence; `may` for the others), why it ships with its model and when another makes sense (`model`), what a useful prompt addition is (`prompt`, with an optional `example`), and for the worker what a worker for small tickets is (`small`).
  The page shows `does` on the closed line and the other parts at the top of the open one.
  `klyro role list` prints `does` under each role, `small` under `worker.small`, and last a `blind-pick` line with its runtime and model.
  `klyro role show <role>` prints the whole entry before the effective prompt, and `klyro role show blind-pick` the entry alone.
  `klyro role set` and `klyro role prompt` refuse `blind-pick` and name `inbox.blindPickModel` and `inbox.blindPickRuntime`.
  A helper with no entry shows as before.
  `test/role-help.test.ts` fails when a role or an agent file has no entry, an entry has no role, `access` or the model differs from the agent file, or a text names a helper that does not exist.
- **Delivery.**
  It is the runtime's `delivery` operation (SPEC "AI runtime").
  The shared rules, `plugin/rules/KLYRO-RULES.md`, are runtime-neutral; each runtime's appendix (`delivery.rulesAppendix`; `claude-code.md` for Claude Code: its question tool, sandbox, CLI, compaction and helper models; `codex.md` for Codex CLI, see "Codex CLI", "What a session reads") follows them in the start context and in the role's shipped prompt.
  A session gets its role's additions as `--append-system-prompt` text (the SessionStart context is near Claude Code's 10,000-character limit with the rules alone).
  A helper agent's model and additions need a copy of the plugin: before a session starts, Klyro builds `<state>/role-plugin/<hash>` from the shipped plugin with those agents' frontmatter `model` replaced and the additions appended, and its hooks and `klyro` shim naming the clone's `dist/bin.js` by absolute path, and passes it as `--plugin-dir`.
  The copy also leaves out the file of each helper the owner runs on another runtime than the session's, and the session's `--append-system-prompt` text then starts with a block that says how to run those, before the owner's additions (see "Helper agents on another runtime").
  The hash covers every shipped file, every override and the helpers left out, so an update or a change makes a new copy and an unchanged setup reuses it.
  A copy is built under a temporary name and renamed into place, and copies no running session loaded are removed.
  With no agent overridden or left out, sessions load the repo's plugin as before.
  An additions file that no longer passes the checks stops the session from starting, with what to fix.
- **Safety.**
  Every change goes through the settings service: the config lock, one `settings.log` line with the equivalent command, and for a prompt the characters added and removed, never the text.
  A prompt change on the page asks once more and, once a passkey is registered, needs a passkey signature over that role and exact text (single-use, two minutes).
  Sessions' file tools cannot edit the config folder or `<state>/role-plugin/`.
  A worker is denied every `klyro role` command, and the guard refuses `klyro role set` and `klyro role prompt` in every session.
  The guard hooks are the shipped ones in every copy, so additions never change what they enforce.

### Remote access

Off by default.
Over Tailscale the owner's phone, and later a Flutter app, use Klyro as a full control panel: they read every view, answer decisions, and with a remote signature change settings and start updates.

**HTTPS through `tailscale serve`.**
`klyro remote setup` reads this machine's Tailscale login and MagicDNS name from `tailscale status`, then reads `tailscale serve status --json` before it changes anything: the owner may already serve or funnel other things from this machine.
Klyro needs a whole HTTPS port with `/` proxied to its loopback listener (`http://127.0.0.1:<remote.port>`, default 6780).
It takes 443 if nothing in the serve config uses it (a handler on any path, a TCP forward, a foreground serve, or funnel), else `remote.httpsPort` (default 8443); `--https-port <n>` names the only port to try, and wins over the port of a route Klyro already has.
With no port named, a recorded route on this machine's name stays on its port: when it is exactly the one Klyro added (not adopted, and as `remote-serve.json` records it) but `remote.port` changed since, setup gives it the new backend in place, with the same `tailscale serve` command, so its address and the devices' passkeys stay good and a failure leaves the old route.
When setup moves to another port or name, it adds and checks the new route first, then removes the old one only when it is still exactly the one Klyro added, and says that each device registers again; when the old route cannot be removed it says how to.
When every candidate is taken it stops, changes nothing, and says what uses each port.
It adds its route with `tailscale serve --bg --https=<port> <backend>` (stdin closed, so a prompt fails instead of answering), checks the config again, and records exactly what it added in `remote-serve.json` (name, port, backend, whether an identical route was already there).
Klyro never runs `tailscale serve reset`, never removes or replaces a route it did not add (an adopted one included), and never turns on funnel.
`klyro remote off` turns remote access off and runs `tailscale serve --https=<port> off` only when that port still serves exactly Klyro's route; a changed or adopted route is left as it is.
`klyro doctor` (and so System > Health) warns while remote access is on and Klyro's route is missing, changed, points elsewhere, has funnel on, or was set up for another machine name or `remote.port`.
`klyro remote status` says the same.
`klyro doctor`'s `key exchange` check also connects to the ts.net endpoint and reports the TLS version and group it negotiates, and warns when the group is not X25519MLKEM768.
The Settings page's Remote access section runs the same setup and off, through the same code, and shows the same status (see "Web UI").

**The listener.**
While remote access is on and the route is recorded, `klyro inbox serve` runs a second listener on `127.0.0.1:<remote.port>`, the backend tailscale serve proxies to.
It reads the `remote` settings and the record every 30 seconds, starts, moves or stops with them, and needs no restart.
Nothing ever binds to a Tailscale, public, LAN or wildcard address.
Each request must:
- come through tailscale serve: from the loopback, with `X-Forwarded-For` naming a tailnet address (100.64.0.0/10 or fd7a:115c:a1e0::/48; the last entry, the one tailscaled sets, counts) and `Tailscale-User-Login` equal to the recorded login (tailscaled removes any such header a device sends and sets its own);
- belong, by `tailscale whois` of that address, to the recorded login on a node with no tags.
  A yes is kept for 30 seconds per address; a refusal is never kept;
- name this machine's ts.net name in its Host header (with the port unless it is 443).
  An API call also needs the `X-Klyro: 1` header, and a POST needs the Origin `https://<name>[:port]`;
- while `identity.signIn` is on, carry the token of a live sign-in session of the Tailscale page, from the tailnet address the session was issued to, unless it is a GET of a page or its files or one of the five open routes (see "API", Sign-in), or a GET of a route that takes the mobile app's token, with a live one (see "API", The mobile app's token).
  This holds with `remote.full` on or off, and comes after the checks above.

**Full portal (`remote.full`).**
Off by default.
`klyro config set remote.full true`, or its row under Access in Settings on the localhost page, turns it on.
On the localhost page that change, on or off, is signed with the local passkey once one is registered and unsigned while none is; in a terminal it is never signed.
With it on, the listener also serves every `local-only` route, through the localhost server's own handlers, the whole React app but the Environments page, whose address answers 404 (the Sessions page with the terminal's style policy), and the web terminal's WebSocket, so the owner uses the full portal from another laptop on their tailnet without an SSH tunnel.
The gating above is unchanged and applies to each of them; a WebSocket upgrade passes the same checks and needs the Origin `https://<name>[:port]`, and while sign-in is on its first message needs a session's token (see "API", Web terminal).
`local-always` routes stay on the Mac: replacing the local passkey, an enrollment code, the Linear API key (`/admin/linear-key`), connecting and disconnecting Linear (`/admin/linear-teams`, `/admin/linear-plan`, `/admin/linear-connection`), the environments (`/environments` and everything under it), a sign-in to an AI runtime or to GitHub and its terminal (`/admin/runtime-sign-in`, `/admin/code-host-sign-in`, `/admin/runtime-sign-in/{run}/terminal`), and the two local passkey challenges (`/admin/sign`, `/roles/prompt/challenge`).
So does registering the first local passkey.
The local passkey signs only on the localhost page.
Once one is registered, what it guards there (a Safety, Housekeeping or Access change, a change of the runner or the providers in General, uninstalling the jobs, an admin action, a prompt change) needs the device's own remote passkey over Tailscale, and some of it stays on the Mac (see "Changes signed from a phone" in "Remote signing"); while none is, it is accepted unsigned, as on the Mac.
A key or action that needs a passkey to exist first (`remote.enabled`, remote setup) is refused either way.
Changes made this way are logged `by: "remote"`.
The "Full portal over Tailscale" row under Access shows whether it is on; on the localhost page it turns it on, after a question that names the owner actions, the web terminal, the owner's Tailscale login and what `identity.signIn` adds, or off with no question, with the command it runs, and on the Tailscale page it only shows the state and that it is changed on the Mac.
`klyro remote status` ends with a Full portal line while remote access is on, and `klyro doctor`'s remote detail ends `; full portal on` or `; full portal off`.
`signed` routes still need a remote passkey, but the opened routes follow the localhost page's rules, not the `signed` rule: a role's settings through `/roles` need no signature, as on the Mac, and a config key through `/admin/config` needs none while no passkey is registered.
Turning it off takes effect at the next check, within 30 seconds: the listener restarts and every remote terminal closes; the localhost page's terminals stay open.
With it on, anyone holding an unlocked untagged device signed in to the owner's Tailscale login controls Klyro as the localhost page does, the terminal included; the owner accepted that risk for now.
While `identity.signIn` is on, as it is by default, that device must also sign in with its own passkey.
With sign-in off the full portal is still served, and `klyro doctor` warns that it is open to those devices.

**What it serves** with `remote.full` off follows each API route's remote rule (see "API"): the Board, Shipped, Settings, Updates, the Inbox, Sessions, a session's screen and the event stream are served read-only.
A decision answer that needs no signature is accepted; one to a merge question needs one once the Mac has a passkey, whatever the track's switches say, and one about a pull request of the triage always does.
Withdrawing a decision is accepted while an answer to it counts without a signature, a merge question on a track without signatures included; one whose answer counts only when signed is withdrawn only on the Mac.
An answer that needs a passkey, a settings change (switches and config keys, a session role's settings among them, and pausing or resuming a track), turning away mode on or off, setting a ticket's priority, and starting an update are accepted only with a signature from a remote passkey (see "Remote signing"); without one they stay refused.
"Check now" for updates, the localhost passkey's registration, the web terminal's WebSocket (no WebSocket upgrade is answered here, so nobody types into a session over Tailscale), the Roles routes (a role's settings and prompt additions) and the owner's actions on tracks, sessions, tickets, findings and the jobs are not served: a prompt addition reaches every later session of its role, so it is changed only on the Mac.
Neither are Health, Improve, Memory, Activity, SBOMs and the Safety, Housekeeping and Access sections of Settings, nor the runner, the providers and the part Config file in General: they run maintenance and change what guards the machine, so they stay on the Mac.
The React app shows only its Inbox, Sessions and More views and the page that approves an OAuth client there, and More without the rows to the pages that are not served.
With `remote.full` on it shows every view but Environments and the sign-ins to an AI runtime and to GitHub, the owner's actions and the live terminal: it learns that from `full` in the remote `GET /decisions` answer, read once as the page opens, and shows no view until it answers.
Over Tailscale the Settings page signs every settings change with a remote passkey.
The web app stays the portal in a phone's browser, and the planned Flutter app is a separate client of `/api/v1`.

When Klyro runs on a headless box, this is how the owner reaches it from a phone.

### Remote signing

A signature proves the owner approved one exact action on a device of theirs.
Two kinds of signer share one check (`Signer` in `src/decisions/passkey.ts`), each bound to the origin it was registered on, so a signature made for one page never counts on another:

- **Local passkey** (`passkey.json`): relying party `localhost`, origin `http://localhost:<inbox.port>`, one key; Touch ID on a Mac.
- **Remote passkeys** (`remote-keys.json`, at most 5): relying party the machine's ts.net name, origin `https://<name>[:port]`.
  While sign-in is on they also sign their devices in on the Tailscale page (see "Identity").
  A device registers one on the Tailscale page with a one-time code: the owner generates it on Klyro's local Settings page, signed with the local passkey, or runs `klyro remote enroll` in a terminal on Klyro's machine.
  A code is good for ten minutes, one registration, and five wrong tries; only its hash is stored.
  So a device that only holds the owner's Tailscale login cannot add a key.
  The Settings page and `klyro remote keys` list them; removing one there under Remote access (signed) or with `klyro remote keys remove <id>` makes the answers it signed stop counting as signed, and the owner rulings it signed ordinary facts at the next read.
  It also removes any sign-in device recorded for that passkey, the device's sessions, and the OAuth clients that passkey approved with their app signing keys (see "Identity").
  If a part fails, the passkey stays removed, and the answer says what may remain and the command that ends it: `klyro identity reset` for the device's sign-in, and for a client or key as "Native app keys" says.
  Trouble with the public copy of the devices' keys (see "Owner rulings") never stops these steps.
  When the copy cannot be rewritten it is deleted, and the answer adds that sessions may not count the other devices' rulings until `klyro inbox serve` starts again or a ruling is signed; the removal is complete.
  When it cannot be deleted either, the answer adds that sessions may still count that device's rulings and that the owner deletes `memory/remote-owner-keys.json` from Klyro's state folder to end that.
  In both partial failures the page answers 200 with the lines and the command exits non-zero; no line holds a path to the state folder or an error's message.

**Sign-in and a signature are two checks.**
While `identity.signIn` is on, a change from a phone needs the token of a signed-in session first and then, where this section asks for one, the signature over exactly that change.
Neither stands in for the other: a request refused for its token reads no assertion and uses up no challenge, a token signs nothing, and a sign-in assertion never signs a change, nor the reverse.
Any remote passkey of the page's origin may sign, not only the one that signed in.
The Mac's passkey does neither over Tailscale.

What is signed:
- **A decision answer:** as on the localhost page, a random nonce followed by a hash of the decision's digest and the chosen answer and note.
  `klyro decision verify` finds the key by its credential id, local or remote, and checks the signature against that key's own origin and relying party.
  The mobile app's key can sign the same challenge in a passkey's place (see "Native app keys").
  The routes take its signature with an access token that holds `answer`, which the owner grants on the approval page (see "Identity", The mobile app).
- **An action** (a settings change, away mode, a ticket's priority, approving a ticket's merge, an update, an admin action or, over Tailscale, a role's prompt): a random nonce followed by `sha256("klyro-action\0" + origin + "\0" + canonical JSON of the action)`, where the action is `{"kind":"settings","change":{…}}` with the exact change, `{"kind":"away","on":true|false}`, `{"kind":"ticket-priority","issue":"owner/repo#n","on":true|false}`, `{"kind":"approve-merge","issue":"owner/repo#n"}` (in both, an issue sent as a URL is turned into its ref before the challenge is made and before it is checked), `{"kind":"update"}`, `{"kind":"admin","action":{"id":…}}`, or `{"kind":"prompt","role":…,"text":…}` with the text as it is stored (line ends normalized, trimmed).
  The device asks for it with `POST /api/v1/sign/challenge`, signs, and sends the assertion with the change.
  A change other than the one signed is refused.
  The localhost page signs its own changes the same way with the local passkey (`POST /api/v1/admin/sign`): a config key or a track switch as `settings`, the approval of a ticket's merge as `approve-merge`, and an admin action as `{"kind":"admin","action":{"id":…}}` (replacing the passkey, setting up or turning off remote access, an enrollment code, removing a device's passkey, revoking a signed-in device, signing out everywhere).
- **Several trust decisions at once:** a random nonce followed by `sha256("klyro-answer-batch\0" + canonical JSON of the sorted list of {id, digest, chosen})`.
- **An owner ruling, or its retirement:** the content "Owner rulings" gives, on either page with that page's own passkey.
  Over Tailscale it needs `remote.full` on and a passkey on the Mac too, or a local process could remove the device's key unsigned, or register its own key as the Mac's, and undo what the device signed.
  The order: with no passkey on the Mac, or one that cannot be read, then with none enrolled for the page's origin, both challenges, `POST /memory/ruling` and a ruling's retirement answer 409 with what to do, a retirement before it is asked for a missing assertion.
  Retiring an ordinary fact needs no passkey.

Challenges are single-use and expire after two minutes.
Sign counters are kept per key.

**Changes signed from a phone.**
With `remote.full` on and a local passkey registered, the changes that passkey guards on the Mac are made from a phone with a remote passkey enrolled for that page's origin, over exactly that change (`remoteMode` in `src/web/server.ts`).
The local passkey never signs over Tailscale.
The owner decided what a phone may sign in three signed decisions of 22 December 2026: `phone-signs-remote-access-actions`, `phone-signs-safety-settings` and `phone-signs-gates`.
- **A phone signs:** a change of any config key `POST /admin/config` takes, except those below; a role's prompt additions (`POST /roles/prompt`); approving a ticket's merge (`POST /tickets/approve-merge`); uninstalling the jobs (`POST /health/run`); and the admin actions that only close access: turning remote access off and removing a device's passkey (`POST /admin/action`), and revoking a signed-in device or an approved client and signing out everywhere (`POST /admin/devices`).
  It also signs that a new device or client is the owner's (`settle-notice`, the same route), which takes no access away and gives none.
  The config keys include the ones that weaken a check, such as the quality gate and automatic updates, and every key under `gates.`, those added later too.
- **What stays on the Mac:** setting up remote access and every key under `remote.`, `remote.full` included; and what confines a session: the worker sandbox (`sessions.sandbox.*`), the hosts it may reach (`sessions.network.*`), and the guard, the permission mode and the Claude Code command (`runtimes` and every key under it; their older names `sessions.plugin`, `sessions.permissionMode` and `sessions.claude` are read only for compatibility and are set nowhere).
  Two groups stay there that the owner's decisions do not name; Klyro's own rule keeps them on the Mac: the keys that choose a runtime (`defaultRuntime`, `sessions.<role>.runtime`, `sessions.worker.allowPreviewRuntime`, `sessions.agentRuntimes.*`, `inbox.blindPickRuntime`), since a runtime brings its own guard, permission mode and command; and `identity.*`, since sign-in decides who gets into both pages.
  `configStaysOnMac` (`src/web/shared-admin.ts`) is the one list of these keys, for the server and the pages; it also names a parent that holds one, and `POST /admin/config` takes no parent.
  The `local-always` routes stay on the Mac too, the Linear API key's and the environments' among them, as does registering the first local passkey.
- **The order of the checks.**
  With no passkey on the Mac, today's localhost rules hold, also when a device has a remote passkey: what needs a passkey to exist first answers 409, and the rest goes through unsigned, `remote.full` included, which a phone can then only turn off.
  Once one is registered, a change that stays on the Mac answers 403 whatever came with it, and uses up no challenge; then a page with no remote passkey of its origin answers 403 with how to enroll one; then the assertion is checked by the Tailscale listener's own `Signer`.
- **The challenge** is `POST /sign/challenge`, which makes one only for what the phone may sign: a config key `/admin/config` does not list or shows read-only answers 400, one that stays on the Mac 403, and a page with no passkey 403.
  With `remote.full` off it makes only `update`, away mode, a ticket's priority, a switch, and the config keys of `POST /settings`.
  `POST /settings` itself takes no more keys than before.
- **The log.**
  Each of these changes but approving a merge, which changes no setting, writes one `settings.log` line with `by: "remote"`, once it succeeded, signed or not.
  Uninstalling the jobs and removing a device's passkey write none on the localhost page; revoking a device and signing out everywhere write one on both pages, with the device's short id and not its label.
- **Accepted risk.**
  One signature from the phone can loosen a gate for every track without its own switch (see "Gates").
  With `remote.full` on, whoever holds an unlocked device can still type into sessions, the risk "Full portal" records as accepted; signing from a phone does not widen it.

**Native app keys.**
The mobile app signs with its own device key instead of a passkey: a P-256 key in the phone's Secure Enclave (Android: StrongBox or TEE), usable only after Face ID or the fingerprint.
The formats, the signature check (`src/crypto/device-signature.ts`), the store (`src/identity/device-keys.ts`), registering a key on the localhost page, listing and removing keys, the check of a decision answer signed with one, the routes that take such an answer with the app's access token and the scope `answer`, and granting the app that scope are built.
`test/fixtures/device-key/vectors.json` has test vectors for them, valid and invalid, which the app tests against too.
- **The public key** is base64url without padding, in its one canonical spelling, of a DER SubjectPublicKeyInfo of exactly 91 bytes: the named curve P-256 and an uncompressed point on it.
  Any other key, form or spelling is refused.
  Its id is the lower-case hex SHA-256 of those bytes.
- **The signature** is ECDSA P-256 with SHA-256, DER encoded, as base64url without padding in its canonical spelling.
  The raw 64-byte form is refused.
  Both values of S count, since secure hardware does not normalize S, so a signature's bytes are never an identifier and never show reuse.
- **The signed bytes** are the UTF-8 text `"klyro-device\0" + origin + "\0" + challenge + "\0" + counter`.
  The counter is a safe integer from 1 up, in decimal without a leading zero.
  An origin or challenge with a NUL, or that is not valid Unicode, is refused.
- **The registration line** is what the app shows to copy: `klyro-key-1.<client id>.<public key>.<proof>`.
  The proof is a signature over the client's origin, the challenge `register.<client id>.<key id>` and the counter 1.
  A challenge the server issues is base64url text without a dot, so a proof never passes for an answer to one.
- **The file** is `identity/device-keys.json`, `{ version: 1, keys: [...] }`, with at most 5 keys and one per client.
  A key has `id`, `client` (the OAuth client's id), `origin` (`https://<name>[:port]`), `label` (1 to 80 characters), `algorithm` (`ES256`: P-256 with SHA-256), `publicKey`, `registeredAt` and `counter`, which starts at 1.
  It is not `remote-keys.json`, whose strict schema knows only passkeys: with a device key in it, an older Klyro could read none of the owner's passkeys.
- **All or nothing.**
  A file with anything wrong in it, down to one key's id that is not its public key's hash, is unreadable as a whole, and no key in it counts.
  A missing file means no keys.
- **Changes** are made under the file's own lock and written atomically.
  Adding a key asks under that lock whether its client is approved, so a client that ends first and its key after it leaves no key behind.
  A key whose client is gone signs nothing and stays until it is removed.
- **The fingerprint** the owner compares is the first 32 characters of the id in groups of 4 with a space between them (`keyFingerprint` in `src/web/shared-admin.ts`, the one function that formats it).
- **Registering.**
  The owner registers a key once, on the **localhost** page: `POST /admin/devices` with `{"id":"device-key-add","client","publicKey","proof","label"}`, signed with the Mac's passkey over exactly this action (`POST /admin/sign` makes its challenge), whether sign-in is on or not.
  Only an approved client whose kind is the app gets a key, one at a time, and the key's origin is the one Klyro stored for that client.
  A phone cannot sign it, `POST /sign/challenge` does not take it, and no command and no app token registers a key.
  Klyro cannot check that a key lives in secure hardware: the owner vouches for the phone by registering it.
  The label is what the owner calls the phone: 1 to 80 characters as JavaScript's `length` counts, with no white space around it, no character `safeText` escapes, no U+061C, and valid Unicode.
  What is signed is what is stored.
- **The order of refusals.**
  Each step answers before the next one looks at anything:
  1. A body that does not fit the schema: 400.
     A malformed key or proof fits it.
  2. No passkey on the Mac: 409.
  3. Over Tailscale: 403, with one text whatever the client, the key and the proof are.
  4. The client (not there, waiting, not the app, or an app that did not sign in on the Tailscale page), whether it has a key, the public key (malformed, or registered already), room for it (the refusal of a sixth names `klyro remote keys`), then the proof: 409.
     A clients, keys or devices file that cannot be read: 500.
  5. The signature: 403.
     A passkey that went in the meantime: 409.
     A key is never saved without a signature that was checked.
  6. Under the keys' lock, the client and the keys again: 409.
     A held lock or a failed read or write: 500.

  Steps 1 to 4 use up no challenge, and no refusal or failure saves anything.
  A 500 says that nothing was registered and why, with no path or error message; Klyro's log has the reason.
  A registration leaves one line in `settings.log` and one in the activity log, which name the client; no log holds the public key, the proof or the label.
- **The page.**
  In Settings > Access a client with a key shows the key's label, fingerprint, kind and when it was registered.
  At an approved app client without one, the localhost page has "Register its signing key"; the Tailscale page says that it is done on Klyro's Mac.
  The dialog first takes the line and a label, and refuses with no request a line that is not one, is for another client or holds a key it cannot decode.
  Then it shows the label, the client's name, which Klyro did not check, and the fingerprint, which the browser works out from the very key it will send, and asks the owner to compare it with the phone's own screen.
  Only a press there asks for the passkey.
  What was compared is what is signed.
  A failure shows in the dialog, which keeps the line and the label.
- **The list.**
  `klyro remote keys` lists the keys beside the devices' passkeys, each marked as an app signing key, with its whole id, fingerprint, label (escaped), origin and client, and whether that client is still approved or the key signs nothing any more.
  When one of the two key files cannot be read it still lists the other, says which could not be read, and exits non-zero.
  When the clients cannot be read it says that it is not known whether they are approved, and exits non-zero.
  A signing key is never counted or offered as a passkey.
- **A key ends with its client.**
  Every path that ends a client removes the client first and then, under the keys' lock, the keys of exactly the clients it removed: Revoke in Settings > Access, `klyro identity clients revoke`, and removing the passkey that approved the client.
  When the clients cannot be removed, no key is.
  `klyro passkey remove` on a passkey file that cannot be read removes every client and empties the keys' file without reading it.
  `klyro identity reset` neither reads nor changes the keys' file, as it keeps passkeys: signed answers stay verifiable, and without its client a key signs nothing.
- **Removing a key.**
  `klyro remote keys remove <id>` takes a key's id too, or its first 6 or more characters, and removes its client with it; a client that cannot be removed does not keep the key.
  For a key it is refused when `KLYRO_ROLE` or `KLYRO_SESSION` is set, even empty, and without a terminal; removing a passkey has no such check of its own.
  A start that fits more than one passkey or key changes nothing.
  While the keys' file cannot be read a passkey is still removed, and while `remote-keys.json` cannot be read a key is, by its whole id only; the command then says which file could not be read and exits non-zero.
  The page's Remote access removes passkeys only.
- **Half done.**
  Each step that failed is told, with what was removed, what remains and the command that ends it, and with no path or error message: `klyro remote keys remove <id>` for a key whose client is gone, `klyro identity clients revoke <id>` with the id of each client left, or `klyro identity reset` where the clients cannot be read.
  A command exits non-zero.
  Revoke on the page answers 500 with a text that starts by saying that the client was revoked, and still leaves its line in `settings.log`.
  A damaged keys' file has one text everywhere: none of its keys counts, and the owner restores `identity/device-keys.json` from a copy or moves it away, which ends every key in it.
  No other failure advises moving it.

- **Signing an answer.**
  The key signs decision answers and trust batches, and nothing else: a settings change, an action, a role's prompt, an owner ruling, a client's approval and a sign-in refuse its signature.
  Where a page sends a WebAuthn assertion the app sends exactly `{ "kind": "device", "keyId", "counter", "signature" }`, signed over the same challenge a passkey signs.
  Who calls names the app's OAuth client, whose access token it checked; the client is never read from the body.
  With a client only this form counts, with that client's own key; without one only a passkey's assertion does, and one with a `scheme` field is refused.
  Only the Tailscale page's signer takes a client.
  The two challenge routes answer the app the options a page gets and `device`, `{ "keyId", "counter" }`: its key's id and the highest counter accepted so far, so a phone that lost track of its counter learns it with its next challenge.
- **Its challenge** needs no passkey on the page, and is issued only to an approved client that is the app, signed in on that page and has a key for it.
  It serves that client alone, once, for two minutes and for exactly that decision, option and note, or that batch.
  The app does not say which challenge it signed, so a newer one for the same answer replaces the older.
  A client holds at most 8, apart from the page's own.
- **The order of the checks of a signed answer.**
  The form and the key, which use up no challenge; the challenge, used up whatever follows; that the decisions are still what they were; the signature; then the counter.
  The counter must be above the stored one, and is compared and saved in one step under the keys' lock, where the client is asked for again: one that ended in the meantime gets no answer accepted.
  Only then is the answer saved.
  If that save fails, the counter stays used and the app signs again.
  A keys or clients file that cannot be read, a held lock and a failed write refuse the answer as failures, not as a wrong signature.
- **The stored answer** has the fields a passkey's has: `credentialId` is the key's id, and `assertion` is `{ "scheme": "device-key", "counter", "signature" }`.
  `klyro decision verify`, the pages and the clerk check it from the files, with the key's own origin; an assertion with that scheme is looked up among the app's keys only, and any other among the passkeys only.
  The counter is not compared again and the client is not asked for, so answers still count after `klyro identity reset`.
  They stop counting when the key is removed, and while the keys' file cannot be read.
  An older Klyro finds no passkey with that id, so the answer does not count there.

**Planned, not built:** the app that makes the key, shows the registration line and its fingerprint, and signs.
1. The app asks for the same challenge as a page (`/decisions/{id}/challenge` and the batch's), with its access token.
2. A later ticket lets the key sign away mode, a ticket's priority and the approval of a merge, with the scope `act`.
   It never signs a settings change, those that stay on the Mac (`configStaysOnMac`) included.

### API

The web server's JSON API, version 1, is what the React page and the Flutter app use (`src/web/api.ts`).
One route table lists every route with its method, path, zod body and answer schemas, and remote rule; both listeners dispatch through it, and the OpenAPI 3.1 document is generated from it, so neither can drift.

- Every path is served under `/api/v1`, and under `/api` as before.
  A later version gets its own prefix, served beside this one.
- The document is served at `/api/v1/openapi.json` and committed as `api/openapi.json`; `./zuke openapi` writes it, and the test suite fails while the committed file is stale.
  A Dart client is generated from it.
  Each operation's `x-klyro-remote` says what it does over Tailscale: `read`, `allowed`, `signed`, `local-only` (served there only with `remote.full` on), `local-always` (never served there) or `remote-only`.
  Its `x-klyro-app-scope`, where there is one, is the scope with which the mobile app's token opens it.
- The answer schemas are checked against the TypeScript types the page uses, at compile time.
- **Live updates:** `GET /api/v1/events` is a server-sent event stream, so the app needs no polling.
  Events: `decision` (a new open decision, or one answered, acted on or withdrawn), `session` (the session watch's `worker-question`, `worker-waiting`, `worker-idle`, `worker-quiet`, `worker-stalled`), `merged`, `ticket-closed` (a ticket closed as already fixed), and `changed` with `what`: `tracks` (any other event of a track, `clerk.json`, `holds.json`), `switches` (`tracks.json`: the tracks and their switches), `sessions` (`sessions.json`, `misuse.json`), `config` (`config.json`, `prompts/`, `passkey.json`, `remote-keys.json`, `remote-serve.json`), `away` (the away flag), `updates` (`update/status.json`, `requested.json`, the clone's `FETCH_HEAD`; not `update.log`, which grows throughout a run), `improve` (`friction.log`, `triage-runs.jsonl`, `triage.resumed`, `reports/`, `findings.json`) or `drafts` (the folder `drafts/`, where every write of a draft makes and removes the lock file; it names no draft, and a write refused under the lock sends it too).
  A `changed` event comes from one stat of each of those paths in the same look, and one per group per look; the first look only learns them.
  Each has an `id`; a client that reconnects with `Last-Event-ID` gets what it missed, from the last 200.
  The server reads the decision files and the tracks' event logs every 5 seconds only while a client listens, and nothing otherwise; no model runs for it.
  A comment line every 25 seconds keeps the stream open through tailscale serve.
  At most 8 streams are open at once.
  While `identity.signIn` is on a stream ends with its sign-in session, and the page's next try gets 401 (see "Identity", Browsers).
- **A decision's texts** are sent as they were posted, by every route that answers a decision, with nothing formatted, escaped or left out.
  They are untrusted.
  A client that formats them, such as the mobile app, keeps the rules of "The formatting of a decision's text" (see [Web UI](#web-ui)): what is formatted, where a link may lead, when there is no Copy, and that all else is plain text with its control and invisible characters shown.
  The digest a client sends with an answer, and what the owner signs, are over the text as it was posted.
- **Drafts** (see [Approving a draft](#approving-a-draft)): six routes over `src/drafts/service.ts`, all with the remote rule `local-only` and none with an `appScope`.
  The page that approves a draft uses them (see [Web UI](#web-ui), Studio).
  - `GET /drafts/{id}` answers the state and since when, the newest revision with its whole content, and the last approval, if there is one: its revision, hash and time, whether it counts, why not, and the lines that changed since.
    Without those lines Klyro could not compute them; an empty list means that nothing changed.
    The answer is of one moment: Klyro reads again when the draft changed meanwhile, three times at most, then answers 409.
  - `GET /drafts/{id}/checks` runs the checks on the newest revision and answers its number and hash, the errors, the checks that could not run and the warnings.
    It can take a minute.
    Requests for one revision at the same time share one run, and nothing is kept after it.
  - `POST /drafts/{id}/approve/challenge` takes the newest revision's `hash` and answers the passkey options and the content they sign; `POST /drafts/{id}/approve` takes that content with the assertion.
    Over Tailscale both answer 403 and name the localhost page, whatever passkey the Mac has.
    On the localhost page a missing or unreadable passkey is 409, and a missing, wrong or used signature 403.
  - `POST /drafts/{id}/return` takes the newest revision's number and hash and a reason, and sends the draft back.
    It and `approve` answer as `GET /drafts/{id}` does.
  - `POST /drafts/{id}/changes/settle` takes the number of a recorded edit of an approved section and settles it (see [After publishing](#after-publishing)).
    It answers as the owner's other actions do, with the command and what it did; a number without such an edit is 409, and one settled before is a success that writes nothing.
  - An unknown draft, and an id that is none, is 404; any other refusal of a draft is 409.
    A status below 500 means that nothing was written.
  - The draft's texts are answered exactly as stored and are untrusted: whoever shows them makes control and invisible characters visible.
    No refusal, activity line or log line holds a text of a draft or a reason.
- **Sessions:** `GET /api/v1/sessions` (remote rule `read`) answers `{ sessions, workers?, error? }`.
  A worker's row has `title`, its ticket's title from the last read of its track, when Klyro holds one; other rows, and `GET /now`, have none.
  A row has `launchedWith` (`runtime`, and `model` and `effort`, each a text or null, when known) when its launch record can be read, and `helpers` (`helper`, `runtime`, `runs`) when the session ran some since its start; `helper-runs.jsonl` is read once for the list, and when it cannot be read no row has `helpers`.
  `GET /now` has neither and reads neither file.
  `workers` is `{ taken, limit, asleep }`, the working slots as the runner counts them (see "Slots and sleeping workers"), left out when the sessions or the config cannot be read.
  It calls no GitHub.
- **Web terminal:** `GET /api/v1/sessions/{name}/screen` answers a session's visible screen (`?ansi=1` keeps colours as escapes; remote rule `read`).
  `GET /api/v1/sessions/{name}/terminal` is a WebSocket (remote rule `local-only`), answered on the loopback listener only with Host `localhost:<port>` or `127.0.0.1:<port>` and an `Origin` equal to that same page, and on the Tailscale listener only with `remote.full` on, after its checks and with the `Origin` `https://<name>[:port]`; anything else is refused before the upgrade.
  A browser cannot send `X-Klyro` on a WebSocket, so the Origin check stands in for it.
  Both of these routes take only a session in Klyro's registry (`sessions.json`) and build the tmux target from its record, never from the request.
  The first message is text, `{"cols", "rows"}` (1 to 1000), within 10 seconds; while `identity.signIn` is on, it must also carry the `token` (a string of at most 200 characters) of a live sign-in session of the page that opened it, over Tailscale one issued to the upgrade's own tailnet address, or the socket closes with 1008 before any key is accepted, with the same text for a bad token and an unknown session; later text messages resize; binary messages are keys (at most 1 MiB each; the page sends 64 KiB at most).
  The server sends binary output and, on a refusal, one text `{"error"}` before it closes.
  At most 16 terminals are open at once.
  Close codes: 4404 the session is not Klyro's, 1008 a message the protocol does not allow, or a sign-in session that is missing or has ended (see "Identity", Browsers), 1011 the terminal could not attach or ended (try again).
- **Sign-in terminal:** a second terminal, on the localhost page alone, runs one configured AI runtime's own sign-in or GitHub's, `gh auth login`, and nothing else (`src/web/runtime-sign-ins.ts`, `src/sessions/sign-in-terminal.ts`).
  The page `/runtime-sign-in` shows a runtime's (see "Web UI", Safety), and the page `/code-host-sign-in` GitHub's (see "Web UI", Providers in General).
  Its three routes are `local-always`: signing in stays on the Mac.
  - **Starting.**
    `POST /admin/runtime-sign-in` takes `{"runtime", "sessions", "assertion"}`, with `sessions` true for the sign-in of Klyro's own sessions, and no program, argument, variable or folder.
    It needs a passkey registered on the Mac and its signature over exactly that id and that kind.
    What runs is the plan of `signInPlan` from the config as saved then, kept in memory; no later request or change of the config changes it.
    Without an assertion no program starts, and no refusal before the signature uses up a challenge.
    One sign-in per runtime, and one per folder, waits or runs at a time (409).
    The answer is `{"run", "command", "sentence"}`: `run` is 32 random bytes in hex, taken once and dropped after 30 seconds.
  - **Starting GitHub's.**
    `POST /admin/code-host-sign-in` takes `{"provider", "assertion"}`, with `provider` always `github`, and answers the same three fields.
    It needs a passkey registered on the Mac and its signature over exactly this action, so a signature for a runtime's sign-in does not count here, nor this one there.
    It starts only while `GET /admin/code-host` would name a `command`; otherwise it answers 409 with that route's `sentence` and, where `gh` is not installed, its `installHint`.
    What runs is always `gh auth login` (`githubSignInPlan` in `src/github/sign-in.ts`), also where the `command` takes the token variables away first, since no sign-in gets them (see Running).
    Without an assertion, and while one is open, it starts no `gh` and asks GitHub nothing, and no refusal before the signature uses up a challenge.
    One sign-in to GitHub waits or runs at a time (409), beside those of the runtimes, also one whose id is `github`.
  - **The socket.**
    `GET /admin/runtime-sign-in/{run}/terminal` is a WebSocket with the web terminal's checks, first message and limits, and counts among its 16.
    The run is taken once the first valid size is there and, while `identity.signIn` is on, its token was accepted.
    An unknown, a taken and a dropped run are refused alike: 1008 while sign-in is on, else 4404.
    Over Tailscale the upgrade is refused, with `remote.full` on too.
  - **Running.**
    The program runs in the owner's home folder, without a shell, on a tmux server of its own (`tmux -L klyro-sign-in -f /dev/null`), so no `klyro session` command shows or reaches it.
    A program that runs outside a sandbox with the owner's rights, a manager's commands among them, can read and type into it while it runs, as into any tmux server of the same user.
    Every tmux call gets the server's environment without `TMUX`, `TMUX_PANE`, the GitHub tokens and the Linear key; the plan's variables go to its own session alone.
  - **The end.**
    When the program ends, the page gets its last output, `{"ended": <exit code, or null>}` and 1000; whether the owner is signed in, `GET /admin/runtimes?refresh=1` says, and for GitHub `GET /admin/code-host`, with no restart.
    The sign-in is killed when its socket closes, when the owner's sign-in session ends, when the server closes and after 10 minutes.
    A failure or the time limit sends one fixed `{"error"}` and closes with 1008.
    `klyro inbox serve` ends that tmux server once its port is bound, before any of the three routes answers, and again when it stops.
    So a second one on another port ends the sign-ins of the first; once a sign-in shows its screen, the error its page then gets names this as a possible cause.
  - **Nothing is kept.**
    What a sign-in prints or is sent is in no file and no log.
    The log names the runtime's id, or `github (code host)`, and the step that failed; the activity log names the id and whether it was for the sessions, or `github`.
- **Waiting count:** `GET /api/v1/now/waiting` (remote rule `read`) answers `{ at, waiting }`: how many `needsYou` items of `GET /now` name no `decision`, so each thing counts once.
  The same code makes the items for both.
  It is made to be read often: decisions, sessions, `clerk.json` and the event logs are read afresh, but a track and the setup checks come from the kept copies while those are under ten minutes old (one minute after a read of the track or a run of the checks that failed), and no PR's review is read.
  What it reads is kept for the Board too.
  The navigation reads it for the number beside Inbox and in the title (see "Web UI").
- **Track names:** `GET /api/v1/tracks/names` (remote rule `read`) answers `{ names: [{ ref, name, set }] }` for the registered tracks: the name to show, as `klyro track list` prints it, and whether the owner set it.
  It calls no GitHub.
  `POST /api/v1/tracks/name` (`local-only`, unsigned like adding or removing a track) takes `{ issue, name }`, sets the name as `klyro track name` does and answers as an owner action does; an unknown track or a refused name answers 400 with why.
- **Owner actions:** `POST /tracks/add`, `/tracks/remove`, `/sessions/start`, `/sessions/stop`, `/sessions/send`, `/sessions/choose`, `/sessions/peek`, `/tickets/status`, `/tickets/claim`, `/tickets/approve-merge`, `/findings/promote`, `/findings/dismiss`, `/secrets/misuse/settle`, `/jobs/runner` and `/jobs/clerk` are local-only (served over Tailscale with `remote.full` on); `POST /decisions/{id}/withdraw` is allowed over Tailscale for a decision whose answer counts without a signature (403 otherwise); `GET /away` is read and `POST /away` is signed, as is `POST /tickets/priority` (`{ issue, on }`, `klyro ticket priority`), with `remote.full` on or off: over Tailscale its signature is checked before the tracker or the registry is read, and on the localhost page it is taken as the other ticket actions are.
  `POST /tickets/approve-merge` (`{ issue }`) carries an `assertion` once the Mac has a passkey, on either page (see "Step-up"): without a right one it answers 403 before the tracker is read or the clerk's lock is taken.
  `POST /findings/promote` (`{ id, others?, track }`) and `/findings/dismiss` (`{ id, others?, reason }`) take further finding ids in `others`, at most 19 for a promote and 499 for a dismiss, and an id given twice counts once.
  `POST /secrets/misuse/settle` (`{ session, seen }`) takes `seen` from the item's button; it answers 200 when the entry is gone already, and 409 when it holds what the item did not show, when the record cannot be read or when its lock is not free within 5 seconds.
  Each answers with the `command` it stands for, its `text`, and any `lines` it printed (or the `screen` for a peek).
  An action the state refuses now (a merge approval a track wants signed, a brief not reviewed, a ticket not startable, a message to a session whose input box is not there and empty, tmux or git refusing) answers 409 with why, and so does any error of `POST /findings/promote` or `/findings/dismiss`, with the command's own text, such as a track of another repo or "run … again"; an input that can never work (a status that does not exist) answers 400.
- **Shipped details:** `GET /api/v1/shipped/details?pr=<owner/repo#n>` (remote rule `read`) answers the details of one merge.
  - It answers only for a PR that a registered track's event log names in a `merged` event, the newest one; the ticket, the track and the merge time come from that event.
    A `pr` that is missing or not a ref answers 400, and any other PR 404 without a call to GitHub, so the route cannot read other pull requests.
  - `pr`, `track` and `mergedAt` are always there; every other field is left out when it cannot be read.
    `change` is the PR's changelog entry with its `type`, or without one the ticket's title, else the PR's.
    `builtMs` runs from the ticket's first `claimed` event to the merge.
    `review` is the newest reviewing bot's last standing verdict and its number of reviews.
    `checks` is the head's combined check state, `size` the files and lines, `next` the open issues the ticket was blocking (at most 20, and `more` for the rest), and `related` the links to the track, the ticket and the PR, built from their refs.
  - `owner.approvedAt` is the time of the owner's answer to the clerk's merge question, once the clerk acted on it.
    Klyro cannot tell a PR that merged without a question from one someone merged by hand, or from `klyro ticket approve-merge`, so without `owner` a page shows nothing about approval.
  - It takes at most two GraphQL calls.
    A complete read of the PR is kept in the read cache for good, and the ticket's issue for a minute.
    While GitHub is rate limited it answers what it has with `limited: true`; on any other GitHub failure it answers the local fields, and the next request tries again.
    GitHub's text is escaped and cut, and a changelog file over 8 KB is not read as an entry.
    Only the first 100 files of a PR are looked at: when a larger PR has no changelog entry among them, `change` is left out.
    No model runs for it.
- **Settings help:** `GET /api/v1/settings/help` (remote rule `read`) answers the help catalogue for every config key and track switch, the same entries `klyro config explain` prints.
  It holds help text and defaults from the schema, never a value the owner set.
- **Versions:** `GET /api/v1/meta` (remote rule `read`) answers `{ version, apiVersion, oldestAppApi }`: Klyro's version as `klyro --version` prints it, the API's version, and the oldest API version a mobile app may be built for, `"1"` today.
  It calls no GitHub and names no path, host or commit.
  Like the other reads it needs a session or the mobile app's token while sign-in is on.
- Every call needs `X-Klyro: 1`; every POST a JSON body and the page's own Origin, which only a POST the mobile app's token let in may leave out (below).
- The admin routes (`/health`, `/health/run`, `/health/jobs`, `/improve`, `/improve/memory-digest`, `/memory`, `/memory/forget`, `/memory/forget/challenge`, `/memory/ruling/challenge`, `/memory/ruling`, and those under `/admin/`) are local-only, served over Tailscale only with `remote.full` on; `/admin/sign`, `/admin/passkey/replace`, `/admin/remote/enroll`, `/admin/linear-key`, `/admin/linear-teams`, `/admin/linear-plan`, `/admin/linear-connection`, `/admin/runtime-sign-in`, `/admin/code-host-sign-in` and `/admin/runtime-sign-in/{run}/terminal` are local-always, as are `/roles/prompt/challenge`, `/environments`, `/environments/challenge`, `/environments/sign` and `/environments/change`.
  Once a passkey is registered, every Safety, Housekeeping and Access change, every change of the runner or the providers in General, and uninstalling the jobs are signed, so a session that reaches the port with another HTTP client cannot make them: with it on the localhost page, with the device's own passkey over Tailscale.
  The guard refuses curl, wget and httpie calls to `/api/health/run` and to anything under `/api/admin/` in every session, and so to the owner's actions: anything under `/api/tracks/`, `/api/tickets/`, `/api/findings/` and `/api/jobs/`, `/api/memory/forget` and anything under it, `/api/memory/ruling` and anything under it, `/api/sessions/start`, `stop`, `send`, `choose` and `peek`, `/api/decisions/<id>/withdraw`, `/api/away`, `/api/environments` and anything under it, reading them included, and anything under `/api/oauth/`, or under `/oauth/` on localhost, a loopback address or a ts.net name, or with a `Host` header that names one.
- **Environments** (`local-always`, no app scope; "[Environments](#environments)" has the rules):
  - `GET /environments` answers the file's `version`, whether the Mac's `passkey` is `registered`, `missing` or `unreadable`, every environment with its secrets' entries and its broker `commands` (an empty list when it has none), every binding, each with `counts: true` or `why` it does not count, and in `stored` the names the secret store has, left out when it cannot be listed.
    No route answers a value.
  - `POST /environments/challenge` takes a `change` (`secret`, `command`, `bind`, or `unbind` of a track) and the `version` the page read.
    It answers the passkey's `options`, the exact `content` that is signed, what stands now (`before`), and for `unbind` the bound `repos`.
    Before the passkey is asked it answers 400 for a change that breaks a rule, and 409 for another version, for an environment or a binding that is not there, for a variable another secret has, for a full environment, and for a change that needs no signature or stands exactly so already.
  - `POST /environments/sign` takes that `content` and the `assertion`.
    It answers 403 for a wrong, missing, used or expired signature and for environments that changed since, and nothing `content` says is looked at before the signature.
  - `POST /environments/change` takes a `change` that needs no signature: `create`, `remove-secret`, `remove-command`, `remove-environment`, `bind-none` or `unbind`.
    Unbinding a track while a repo has an environment answers 409.
    The answer to `remove-secret` does not name the broker commands that still use the secret, as the terminal command does: a page finds them in each command's `variables`, which `GET /environments` and this answer hold, and the Environments page names them before it asks.
  - Both writes answer what `GET /environments` does.
    With no passkey on the Mac, or one that cannot be read, the two signing routes answer 409; an environments file that cannot be read answers 409 on all four.
    A refusal (400 to 499) means that nothing was written; an error after the write answers 500.
    No refusal repeats a field that breaks a rule, since the owner may have pasted a key there.
- `GET /admin/settings-history` answers `{entries, more}` from `settings.log`: the newest 1000 lines, newest first, each with `at`, `by`, `command`, `note` and `change` (`setting`, `track`, `before`, `after`) as the log holds them, what is left out there left out here; and whether the log has an older line.
  A line that does not parse, or whose time is no date, is skipped, and one with a broken `change` comes without it.
  Over Tailscale its paths are not replaced: `GET /admin/config` sends the same values there, and a replaced one would not say what changed.
  When the log cannot be read the route answers 500 without the reason, which goes to Klyro's log.
  No log yet is an empty list.
  It writes nothing.
- `GET /admin/code-host` answers `{signIn}`, the sign-in to GitHub (`src/github/sign-in.ts`): `provider`, `uses` (`GITHUB_TOKEN`, `GH_TOKEN`, `gh-cli` or null), `state` for Klyro itself (`ok`, `refused`, `signed-out`, `missing` or `cannot-say`), `account`, `sessions` (`yes`, `no` or `unknown`), `command`, `sentence` and `installHint`.
  It asks `gh` for its own sign-in and, where no variable is set and `gh` is signed in, starts it a second time for the token, each time for 30 seconds at most.
  It asks GitHub for the login once, without a retry, and waits 10 seconds at most for that answer.
  Reads at once share one check, and nothing is kept after it.
  Its texts are fixed: no token, and nothing `gh` or GitHub prints but the login, is in it.
- `GET /admin/sboms` answers `{repos}`, by name: each with `repo` and `state`, which is `made`, `none` or `unread`, and for `made` also `branch`, `commit`, `at`, `lockfiles` (`file` with `packages`, their number, and `incomplete`, or with `problem`), `leftOut` and `leftOutMore`.
  No package and no document is in it.
  A folder of `sboms/` whose files name another repo, or none, is left out; one whose `default.json` is damaged takes its name from the newest record that parses.
  A record can be 64 MB, so the server keeps its summary in memory while the file has the same time and size, reads one record after the other, and lets requests that come together share one reading.
- `GET /admin/sboms/document` answers the stored document that `repo`, `commit`, `lockfile` (its place in the list, from 0) and `format` (`cyclonedx` or `spdx`) name; all four are required.
  A bad or missing value answers 400, before any file is looked at; a repo, lockfile or document that is not there 404, also when the files in the folder name another repo; and a `commit` that is no longer the current one 409.
  When the files of either route cannot be read, the reason, which names a path, goes to Klyro's log only, and the document's route answers 500.
- `GET /admin/activity` answers `{entries, more, clients, devices, devicesUnread?}` from `activity-log.jsonl`: the newest 200 lines that match, newest first, each with `at`, `client`, `device`, `signed`, `action`, `subject` and `ok` (`device` and `subject` left out when the line has none); whether an older line matches too; and, whatever the filter, the clients and the devices that any readable line has, the devices in the order of their newest lines, each with its label in the sign-in store now, or none when it is no longer there.
  A line of the mobile app has its OAuth client's id there, labelled as the owner labelled that client's signing key, with no label once the key is gone or while the keys cannot be read.
  `client` (one of `local-browser`, `remote-browser`, `mobile`, `mcp`, `cli`) and `device` (a device's id, or `none` for lines with no device) filter it, and both must match; an unknown client, or a device that is empty or longer than 100 characters, answers 400.
  A line whose device id, escaped, is longer than 100 characters or is `none` is left out as unreadable.
  Text from the two files is escaped as other text output is, and over Tailscale local paths in an action, a subject and a label are replaced by `<path>`.
  When the devices cannot be read the lines still come, with no labels but those of the app's keys and `devicesUnread: true`; when the log cannot be read the route answers 500 without the reason, which goes to Klyro's log.
  No log yet is an empty list.
  It writes nothing.
- **Sign-in** (`identity.signIn`, on by default; see "Identity").
  While it is on, every request to either listener other than a GET of a page or its files needs `Authorization: Bearer <token>` with a live session's token, whatever its method or path, or it answers 401 `sign in first` before a body is read; over Tailscale the mobile app's access token does on some routes (below).
  A session's token counts only on the page it was issued on: on the localhost listener with the Host `localhost:<port>`, on the Tailscale listener from the tailnet address it was issued to.
  Each listener's own checks come first.
  Five routes stay open: `GET /identity`, `POST /signin/options`, `/signin`, `/passkey/options` and `/passkey/register`.
  - `GET /identity` answers `{signIn, passkey, signedIn, recovery}`: whether sign-in is on, this page has a passkey registered (false too when `passkey.json`, or over Tailscale `remote-keys.json`, cannot be read) and the request's token is live, and how to get back in on this page.
  - `POST /signin/options` answers passkey options, and `POST /signin` takes `{assertion, code?}` and answers `{token, expiresAt}`.
    The assertion is checked before the code is looked at; the code, from `klyro identity code`, is needed only for a passkey with no device record.
    On either page a code from `klyro remote enroll` does not count here.
    Both answer 409 while sign-in is off.
  - `POST /signout` ends the session of the request's token.
  - `GET /admin/devices` answers `{devices, clients, keys}`.
    Each device has `id`, `kind`, `label`, `enrolledAt`, `lastSeenAt`, `sessions` (how many live ones it has) and `current` (whether the request came from it), and no token, hash, credential id, public key or address.
    Each client is an approved OAuth client, in the order they registered, with `id`, `name` (escaped; absent when it gave none), `kind` (`app` or `mcp`), `page` (`localhost` or `tailscale`), `redirectUris` (escaped), `scopes`, `approvedAt` and `lastSeenAt` (absent when never seen), and no token, hash, credential id or origin; `clients` is absent when they cannot be read, and Klyro's log has the reason.
    Each of `keys` is an app signing key with `id`, `client`, `label` (escaped), `registeredAt` and `keyKind`, and no public key, proof or counter; `keys` is absent in the same way.
    `POST /admin/devices` takes `{action, assertion?}`, where the action is `{"id":"device-revoke","device":<whole id>}`, `{"id":"client-revoke","client":<whole id>}`, `{"id":"settle-notice","notice":"device:<whole id>"}` (or `client:<whole id>`) `{"id":"sign-out-everywhere"}` or `{"id":"device-key-add","client":<whole id>,"publicKey","proof","label"}` (localhost page only; its refusals are under "Native app keys"), and answers the new lists, also when it ended the caller's own session; an id no device or no approved client has answers 409, the start of a client's id 400, and a client's revoke while the clients cannot be read 500, with nothing revoked.
    `settle-notice` answers 409 while sign-in is off, for a device or an approved client that is not there, and for a caller's device that may not confirm (see "Identity"); 403 when the caller's session ended; 500 for a client while the clients cannot be read; and 200 with nothing written for one confirmed before.
  - On the localhost page, while sign-in is on, `/passkey/options` needs `code` for a first passkey, and `/passkey/register` takes only options issued for a code or a replacement; after a first passkey it also answers `token` and `expiresAt`.
    `/signin` and both registration routes answer 403 on any Host but `localhost:<port>`.
  - Over Tailscale, sign-in on or off, `/passkey/options` needs a code from `klyro remote enroll` or the local Settings page (one from `klyro identity code` does not count), and `/passkey/register` takes only options issued for a code.
    It records the device for sign-in.
    While sign-in is on it also answers `token` and `expiresAt`, and fails when the device or the session cannot be saved, though the passkey stays; while it is off it answers neither, and a device the store could not record is logged.
    A passkey removed before its device is recorded answers 403 either way.
- **The mobile app's token** (built for reads, for its own phone and for decisions).
  On the Tailscale listener only, with `remote.full` on or off and while sign-in is on, a live access token of the mobile app for `<origin>/api/v1`, read only from `Authorization: Bearer`, opens the routes that declare a scope for it in the route table (`appScope` in `src/web/api.ts`), when it holds that scope.
  Today these are the GETs of the Read views row below, with `read`, under `/api/v1` and `/api` alike, and their answers are the ones a signed-in browser gets, but for `passkey` in `GET /decisions`: for the app it says whether it could answer now, and is false where that cannot be read.
  A route that declares nothing takes none.
  - With `read` it also opens two POST routes, which change only the caller's own record: `POST /push/phone` and `/push/phone/remove` (see "Push notifications").
    They need no signing key, and the token and its scope are checked again once the body is read.
  - With `answer`, which the owner grants on the approval page, it also opens the five POST routes of the two decision rows below.
    For all five, answers that need no signature and withdrawals too, the client must be approved on this page and have a signing key for it; otherwise they answer 403 before a body is read, and 500 when a file this needs cannot be read.
  - Once the body is read and parsed, the token, its scope and the key are checked again before anything runs, so an access that ended meanwhile changes nothing and leaves no activity line.
    A client revoked after that, while its unsigned answer is being saved, may still have that one answer saved.
  - The client is the one the token was given to, never one a body, a query or a header names.
    An answer that must be signed takes that client's own key and no passkey; a browser's session takes a passkey and never the app's key.
  - The app is no page, so its POST needs no `Origin`; one it sends must still be the page's.
    That hangs on the token having let the request in, not on an `Authorization` header: a browser, the five open routes and every request while sign-in is off need the `Origin` as before.
  - The listener's own checks come first and are the same: who connects, `X-Klyro: 1`, and an `Origin`, when one is sent, equal to the page's.
  - Any other API address answers such a token 403 before a body is read or a handler runs, the event stream and every other POST among them; the five open routes answer as they do without a token.
    A token that does not count (unknown, expired, revoked, of the localhost page or an MCP client's, or while `oauth.json` cannot be read) answers 401 as no token does.
  - It signs nobody in: it never counts for the web terminal, `GET /identity`, the three `/oauth` routes or as a signature.
    While sign-in is off no token is looked at.
- **OAuth for MCP clients and the mobile app** (see "Identity", MCP clients and The mobile app).
  The server side, the page where the owner approves or denies a client (see "Web UI"), and the MCP endpoint that takes the tokens (see "MCP server", Over HTTP).
  `<origin>` is the listener's own page origin.
  - A client calls `GET /.well-known/oauth-authorization-server`, `POST /oauth/register` (JSON), and `POST /oauth/token` and `/oauth/revoke` (form encoded), outside `/api`.
    They need no `X-Klyro` and no session.
    They answer only on Host `localhost:<port>` (421 on `127.0.0.1` and `[::1]`) or behind the Tailscale listener's own checks, refuse an `Origin` other than `<origin>` with 403, send no CORS header, and answer 404 while sign-in is off.
    A body is at most 16 KB, a query string is refused, and an error is RFC 6749 JSON that repeats nothing the client sent.
    `GET /oauth/authorize` is a page of the web app, served as every page is, with sign-in on or off.
  - The page calls three routes with its session token, on either listener: `POST /oauth/request` `{query}` answers what the owner decides on (the client's `kind`, `app` or `mcp`, the client with the scopes it holds already, where the answer goes, the scopes asked for, and whether approving needs a signature), `POST /oauth/challenge` `{query}` the passkey options for a client that needs a signature, and `POST /oauth/answer` `{query, approve, assertion?}` the address to go to, `{redirect}`.
    `query` is the authorization URL's query, checked anew each time; a bad one answers 400 and leads nowhere.
    All three answer 409 while sign-in is off.
  - No log line holds the query of a request to these addresses: the Tailscale listener logs a failed request's path only.
- **Credentials and scopes (partly planned, see "Identity").**
  Session tokens of both pages are built, without scopes.
  The mobile token is built for the Read views row, the row of the app's phone and the two decision rows; the event stream and actions with it are not.
  Once the rest of sign-in lands, each route group accepts these credentials and scopes.
  The remote rule is today's (`RemotePolicy` in `src/web/api.ts`); a scope never widens it.
  "Session token" is a signed-in browser's token, "mobile token" the mobile app's OAuth access token, and "MCP token" an HTTP MCP client's, which only the MCP HTTP endpoint accepts.

  | Route group | Remote rule | Credentials | Scope | Signature or step-up |
  | --- | --- | --- | --- | --- |
  | Read views: `GET /now`, `/now/waiting`, `/shipped`, `/shipped/details`, `/tracks/names`, `/settings`, `/settings/help`, `/updates`, `/decisions`, `/sessions`, `/sessions/{name}/screen`, `/push/items/{id}`, `/away`, `/openapi.json`, `/meta` | `read` | session token or mobile token | `read` | none |
  | The app's phone (see "Push notifications"): `POST /push/phone`, `/push/phone/remove` | `remote-only` | mobile token | `read` | none |
  | Event stream: `GET /events` | `read` | session token or mobile token | `read` | none |
  | Decision challenges and answers: `POST /decisions/{id}/challenge`, `/decisions/{id}/answer`, `/decisions/{id}/withdraw` | `allowed` | session token or mobile token | `answer` | per-action signature where the answer needs one (`askFirst` with `require_signature` on, trust-folder, repo-trust, and once the Mac has a passkey a merge question whatever the switch says, over Tailscale and in the app always one about a pull request of the triage: the view's `signOnPage`); withdrawing a decision whose answer counts only when signed stays on the localhost page, and no route withdraws a trust-folder decision |
  | Batch trust answers: `POST /decision-batch/challenge`, `/decision-batch/answer` | `allowed` | session token or mobile token | `answer` | per-action signature, always |
  | Settings and switches: `POST /settings` | `signed` | session token | `admin` | per-action signature over Tailscale; on the localhost page, once a passkey is registered, for a change that weakens a safety check |
  | Away mode: `POST /away`; a ticket's priority: `POST /tickets/priority` | `signed` | session token or mobile token | `act` | per-action signature over Tailscale |
  | Sign challenges: `POST /sign/challenge` | `remote-only` | session token or mobile token | the scope of the action it signs | none: it makes the challenge, only for an action a phone may sign |
  | Owner actions: `POST /tracks/*`, `/sessions/start`, `stop`, `send`, `choose`, `peek`, `/tickets/*` but `/tickets/priority`, `/findings/*`, `/jobs/*` | `local-only` | session token or mobile token | `act` | none, but for `/tickets/approve-merge`: per-action signature once a passkey is registered on the Mac, with the local passkey there and the device's own over Tailscale |
  | Settling a misuse of a secret: `POST /secrets/misuse/settle` | `local-only` | session token | `act` | none |
  | Roles and prompts: `GET` and `POST /roles`, `POST /roles/prompt` | `local-only` | session token | `admin` | per-action signature on a prompt change once a passkey is registered on the Mac: the local passkey there, the device's own over Tailscale |
  | Admin routes: `/health`, `/health/run`, `/health/jobs`, `/improve`, `/improve/memory-digest`, `/memory`, `/memory/forget`, `/admin/activity`, `/admin/sboms`, `/admin/sboms/document`, `/admin/settings-history`, `/admin/runtimes`, `/admin/code-host`, `/admin/config`, `/admin/remote`, `/admin/action`, `/admin/devices`, `/updates/check`, `/updates/run`, `/updates/release-not-now` | `local-only` (`/updates/run`: `signed`) | session token | `admin` | per-action signature as "Web UI" Signed changes says, over Tailscale with the device's own passkey and not for what stays on the Mac ("Remote signing"), and on an update over Tailscale; step-up (planned) to enroll or rename a device, approve an OAuth client, or turn `remote.full` on |
  | `local-always` routes: `POST /admin/sign`, `/admin/passkey/replace`, `/admin/remote/enroll`, `/roles/prompt/challenge`, `GET` and `POST /admin/linear-key`, `GET /admin/linear-teams`, `POST /admin/linear-plan`, `/admin/linear-connection`, `GET /environments`, `POST /environments/challenge`, `/environments/sign`, `/environments/change`, `POST /admin/runtime-sign-in`, `/admin/code-host-sign-in`, `GET /admin/runtime-sign-in/{run}/terminal` (WebSocket) | `local-always` | session token of the local browser; the WebSocket's in its first message | `admin` | per-action signature (they make or carry one), but for `GET /admin/linear-key`, `GET /admin/linear-teams`, `POST /admin/linear-plan` and `GET /environments`, which are unsigned and change nothing, and `/environments/change`, which only takes access away or gives none; the WebSocket needs the run a signed start answered |
  | Web terminal: `GET /sessions/{name}/terminal` (WebSocket) | `local-only` | session token, in the first message | `act` | none |
  | Passkey sign-in and registration: `POST /passkey/options`, `/passkey/register`; `GET /identity`, `POST /signin/options`, `/signin`, `/signout` (which ends the token it is sent) | `allowed` | none: the passkey assertion, with a one-time enrollment code for a new passkey or for a passkey that has no active device record | none | registering a new passkey always needs a one-time enrollment code: while no local passkey exists, one from `klyro identity code`; after that, one a signed-in browser made with step-up, or `klyro remote enroll` in a terminal. A code for a passkey with no active device record only creates its record (see "Enrolling and recovery") |
  | MCP HTTP endpoint: `POST /mcp`, outside `/api` (see "MCP server") | not in the route table: always on the loopback listener; on the Tailscale listener while remote access is on | MCP token | `read`, `records` | none |
  | OAuth endpoints a client calls: metadata, registration, token, revocation | outside the API: on the loopback listener, and on the Tailscale listener while remote access is on; 404 while sign-in is off | none | none | none |
  | OAuth routes of the page: `POST /oauth/request`, `/oauth/challenge`, `/oauth/answer` | `allowed` | session token of the owner's browser on that origin | `admin` to approve a new client | a signature by that page's passkey over exactly that client and request, for a new client or a scope it was not approved for; Approve with the session alone after that |

### Push notifications

The mobile app gives Klyro the address at which its phone takes pushes, and Klyro keeps it for as long as the app has access.
The owner gives Klyro their own keys for Apple's and Google's push services.
Klyro then sends a push to those phones for each new decision, each merge that asks for approval, each worker's question and each failed CI run on a ticket.

- **The routes** are `POST /push/phone`, with `{ "platform": "ios", "token", "environment" }` (`sandbox` or `production`) or `{ "platform": "android", "token" }`, and `POST /push/phone/remove`, with an empty body, which also succeeds when there is nothing to remove.
  Both answer 200 with whether the app has a phone registered afterwards: `{ "registered": true }` and `{ "registered": false }`.
  They are `remote-only` and take only the mobile app's access token with the scope `read`, with `remote.full` on or off and without a signing key: what a push will show, `read` already opens.
  A signed-in browser, and every request while sign-in is off, gets 403 from the handler.
  The client is the one the token was given to, never one a request names.
  The guard refuses both to every session.
- **What a push token may look like** (`PUSH_TOKENS` in `src/push/phones.ts`): on iOS 64 to 200 lower-case hexadecimal characters, an even number; on Android 1 to 4,096 letters, digits, `_`, `-` and `:`.
  Any other body answers 400 with one fixed text that repeats nothing of it.
- **The file** is `identity/push-phones.json`, `{ version: 1, phones: [...] }`, one record per client: the client's id, the name hash of the token family it registered under, `platform`, the push token, on iOS `environment`, and `registeredAt`.
  It is owner-only, changed under its own lock and written atomically.
  Registering again replaces the record; the same address under the same sign-in writes nothing.
  A push token that another client's record holds moves to the client that registers it now, so one phone never gets two pushes.
  Under the lock, right before the write, the client is read again: without its approval, or once the token family of the request's own access token ended, nothing is written and the route answers 403.
- **What counts.**
  One reader, `counting` in `src/push/phones.ts`, decides it for everything that sends or shows: a record counts only while its client is approved and has the token family the record names, with a refresh token that has not expired, and while sign-in is on.
  So a revoke, the removal of the passkey that approved the client, `klyro identity reset`, the app's own sign-out and 30 days without use each end it at once, and a new sign-in needs a new registration.
  A refresh keeps it.
  When the clients or this file cannot be read, none counts and the caller learns why.
- **Dropping a record is only tidying up.**
  Each change of the file, and each removal of a client, drops the records whose client is gone or has another family, judged only by an `oauth.json` that could be read; sign-in being off drops none.
  A reset empties the file without reading it.
  When this fails, the removal reports what it reports without it, and one line goes to the server's log, or to standard error for a command.
- **When it goes wrong.**
  A damaged file, a lock that stays held and a failed write answer 500 with a fixed text and change nothing.
  The log says to move a damaged file away; each app then registers again.
- **What the owner sees.**
  The app's row in Settings > Access and its line in `klyro identity clients` say for which platform it registered and since when, while the record counts.
  A push token is in no answer, page, command, log or activity line.
- **The owner's keys.**
  `klyro push setup apple <file.p8> --key-id <id> --team-id <id> --environment <production|sandbox|both> [--topic <bundle id>]` and `klyro push setup google <service-account.json>` check the file the owner downloaded and keep its key in [the secret store](#the-secret-store), in the place of the one before.
  The names there are `klyro-push-apple-production`, `klyro-push-apple-sandbox` and `klyro-push-google`.
  Apple limits new keys to one environment, so there is one for each, and `both` stores the same key twice.
  The topic is the app's bundle id, `sh.klyro.app` when left out.
  Klyro never changes or deletes the file; `setup` says that it still holds the key in the clear.
  - **What is checked** (`src/push/credentials.ts`), all of it before anything is stored: a regular file, or a link to one, of at most 16 KiB, with exactly one PKCS#8 private key in PEM form, without a passphrase and with nothing beside it.
    Apple's key is on P-256, its key id and team id are 10 capital letters and digits, and the topic is 1 to 255 letters, digits, hyphens and dots, with at least one dot and none at either end or beside another.
    Google's file has `type` `service_account`, a `project_id`, a `client_email` under `.gserviceaccount.com`, a `private_key_id`, and an RSA key (not RSA-PSS) of 2048 to 4096 bits.
    Its other fields are ignored, `token_uri` too, so a file never chooses where Klyro sends a request.
    `setup` does not ask Apple or Google whether a key works; `klyro push test` tries it.
  - **What is stored** is one line of JSON: for Apple `version` (1), `keyId`, `teamId`, `topic` and `privateKey`; for Google `version` (1), `projectId`, `clientEmail`, `privateKeyId` and `privateKey`.
    The key is exported again, never the file's own text.
    `readPushCredentials` is the one reader.
    It checks a value again in full and gives none, a usable key or a problem for each of the three.
    When the store cannot be read, it fails with the store's own error and calls no key unset.
  - **`klyro push status [--json]`** shows for each whether a usable key is set, with its public parts alone: key id, team id and topic, or project and service account.
    It exits with 1 when a stored value cannot be used, and names the command that sets it again.
    A key that Apple or Google revoked still shows as set.
  - **`klyro push remove apple [--environment <production|sandbox|both>]`**, `both` when left out, and `klyro push remove google` remove a key; one that is not set is no error.
    For `both`, `setup` and `remove` change production first, and say what was done when the second change fails.
  - Only the owner runs these commands ("[Session sandbox](#session-sandbox)", Owner-only commands).
    No output, error or activity line holds a key, the file's path or anything else that was typed in the wrong place.
- **What a push holds:** a title of 1 to 200 characters, without a control or invisible character, and an opaque id of 1 to 64 letters, digits, `_` and `-`; nothing else.
  `PushSender.send` (`src/push/send.ts`) sends one push to one phone, straight to Apple or Google, and refuses any other title or id before it reads anything.
- **Who gets it.**
  `send` reads the phones first, then the keys, and reads the phones again right before each request that carries the push.
  It goes out only while a record with the same client, sign-in and address counts, so a revoke during a wait or a token request ends it.
  When the config, the phones, the clients or the keys cannot be read, it fails with that reader's error and sends nothing.
- **To Apple** (`src/push/apple.ts`): HTTP/2 to `api.push.apple.com` or `api.sandbox.push.apple.com`, by the environment the phone registered with and only with the key stored for it.
  The ES256 JWT is used for 50 minutes and belongs to one key and one environment.
  After a 403, a new one for them is made at the earliest 20 minutes after the last; until then `send` answers `refused` and sends nothing.
- **To Google** (`src/push/google.ts`): `fcm.googleapis.com`, with an access token from `oauth2.googleapis.com` for an RS256 assertion.
  The token is used until 5 minutes before its end, for an hour at most, and forgotten after a 401; sends at the same time share one request for it.
  The JWTs and the token are only in the memory of the sender that made them.
- **The connections** (`src/push/transport.ts`): the four hosts are constants.
  Certificates are always checked and no proxy is used, whatever the environment says; no redirect is followed.
  A request has 10 seconds from connecting to the end of its answer, and at most 64 KiB of an answer is read.
- **Tries:** at most 5 for one push, a failed token request included.

  | Answer | Result, or the shortest wait |
  | --- | --- |
  | 2xx for a push | `delivered`: accepted, not known to have arrived |
  | Apple 410 `Unregistered` or `ExpiredToken`; Google 404 with `UNREGISTERED` | `dropped`: the phone's record is removed |
  | Apple 403; Apple 400 `BadTopic` or `TopicDisallowed`; Google 401 or 403; the token request answered with 400, 401 or 403 | `refused`: the key was refused |
  | Google 429, also for the token request; Apple 429 | 60 seconds, but 20 minutes for `TooManyProviderTokenUpdates` |
  | Google 5xx, also for the token request; a token answer without a usable token; no connection, a broken one, or no full answer in time | 10 seconds |
  | Apple 5xx | 15 minutes |
  | Anything else, such as `BadDeviceToken` or a redirect | `failed`, no retry |

  Each wait is the longest of the row's, twice the one before it, and a `Retry-After` in whole seconds, of which one over a day counts as a day.
  A caller says how long `send` may wait in all; when the next wait does not fit, the result is `later`.
  Other results are `gone` (the phone does not count) and `no-key`.
- **A dead address** is removed under the lock, for which it waits 4 seconds at most, and only while the record still has the same client, sign-in and address.
  A code that can also mean a wrong environment, topic or request removes nothing.
- **Answers are untrusted.**
  Of an answer, only its status and a code from a fixed list go into a result.
  No result, error, log line or output holds an address, a token, a JWT, a key or other text of an answer.
- **`klyro push test`** sends the title `Klyro test push` to every phone that counts, without a second try, and prints a line for each: the platform, for iOS the environment, when it was registered, and the result.
  It exits with 0 only when every push was accepted, and with 1 also when no phone counts.
- **What sends a push** (`src/push/notify.ts`): one item for each of these, sent only while it stands.

  | Kind | Setting | What makes it | It ends when |
  | --- | --- | --- | --- |
  | `merge` | `push.merges` | a merge question of the clerk | it is answered or withdrawn |
  | `decision` | `push.decisions` | any other decision | it is answered or withdrawn |
  | `question` | `push.questions` | a `worker-question` event, but not the clerk's reminder of one | its ticket was merged or closed, its track is no longer registered, or it is 24 hours old |
  | `failed-checks` | `push.failedChecks` | a `ci-failed` event | the same, or its pull request was closed or failed again |

  Every setting is on by default.
  An item that comes while its setting is off is never sent, and one that waits then is dropped.
- **Who sends.**
  Only `klyro inbox serve`, in a pass every 5 seconds that starts once its port is bound; commands and the clerk write their decisions and events as before.
  A pass takes a lock without waiting, so two servers on one state folder send each item once.
  A pass that fails logs one line, and the same line again only after a pass went well.
  When the server stops, no connection is opened any more, and those still open are cut after 3 seconds; what was cut goes out after the restart.
- **What is kept** (`src/push/queue.ts`): `identity/push-queue.json` holds the ids of the decisions seen, the place in each registered track's event log, the waiting items, and the pushes made, each with its id, its items' refs and the tries of each client.
  It holds no title, question, event detail, push token or key.
  With no file, or a damaged one, the first pass notes all that is there as seen and sends nothing.
  While no phone counts there is no file, and what comes then is never pushed.
  At most 100 items wait, and further ones are only counted; at most 1,000 pushes are kept, for 7 days each.
- **Grouping.**
  A push is made once the oldest waiting item was seen a minute ago, and at most once a minute.
  One item gives a push with its own title; more give one push such as `Klyro: 2 decisions, 1 merge, 1 question, 3 failed checks`.
- **Quiet hours.**
  With `push.quietHours` on (off by default), nothing is sent inside `awayHours`, and one push follows after them for all that still waits.
  `klyro away on` alone does not make it quiet, since the owner then has the phone and not the Mac.
- **Tries of a push.**
  Before each try the items are checked again and the title is made of those left; with none left the push is finished.
  Each client has at most 5 tries, with at least 1, 5, 15 and 60 minutes between them, at least 20 minutes after `refused`, and as long as the service asks for after `later`.
  While the phones, the sign-ins or the keys cannot be read, no push is made or tried for 10 minutes, and no try is counted.
  An end without `delivered` logs the platform and a fixed text or code.
  A crash between a request and the save of its result sends the push again with the same id: on iOS it takes the place of the first, on Android it can show twice.
- **Titles** (`src/push/title.ts`).
  A decision or a merge has its question as title; a worker's question and a failed check have fixed words with the ticket or pull request, and never the worker's text or the event's detail.
  Apple and Google can read the title.
  So a question that holds a value of the secret store, in any form [the check of what leaves](#redaction-and-leak-detection) knows, or a text that looks like a secret gives a fixed title, as does one of 12 characters or more while the store cannot be read, and every folder-trust decision.
  Invisible characters, credentials in a URL and paths under the folders `withoutPaths` knows are taken out, and a title is cut at 200 characters.
- **What an id stands for:** `GET /push/items/{id}` answers `{ "items": [...] }`, each with `kind`, `at` and its refs (`decision`; or `track`, `ticket`, `pr` and `session`), and `more`, the number of those that were only counted.
  An unknown id, one of more than 7 days ago and `test` answer 404, and a file that cannot be read 500, each with a fixed text.
- **Doctor's `push` check** warns when a registered phone has no key set for its platform and environment, and names the command that sets it.
  It reads only the names in the secret store and the phones, asks neither Apple nor Google, and checks nothing in a Klyro session.
- **Not verified until the app and the owner's Apple and Google accounts exist:** that a push reaches a real phone, that a real phone's token fits the rules above, and that a real app registers.
  The senders were tested with fake servers only.

### MCP server

`klyro mcp` serves an MCP server to the owner's own MCP client, such as their own Claude Code (`src/mcp/server.ts`): five read tools, two write tools for low-impact local records, and `decision_withdraw`, which takes back an open decision once the owner typed a code.
`klyro inbox serve` serves the same tools, except `decision_withdraw`, over HTTP to a client the owner approved, on this machine or another device (`src/web/mcp.ts`).
What follows holds for both; Transport, Sessions and Connecting are about stdio, and Over HTTP says what differs there.

- **Transport:** `klyro mcp` speaks stdio only.
  stdout is the protocol channel: nothing else is written to it, and the server opens no port.
  It ends once stdin closes and every request received has its answer, was cancelled by the client, or could not be written, and at most 30 seconds after stdin closes.
- **Read tools** (`readOnlyHint: true`):
  - `tracks_list` (no input): the tracks this machine runs and their switches, from `tracks.json`, with no GitHub call.
  - `track_show` (`track`): a track's tickets, their status, blockers and whether each can start.
  - `ticket_show` (`ticket`): one ticket, its track and its brief, with the brief's review state.
  - `decisions_list` (`track`, `all`): open decisions and answers not acted on yet, or every decision with `all`, as `klyro decision list` lists them.
  - `decision_show` (`id`): one decision, its answer, whether it is settled, and its signature's state only.
- **Write tools** (`readOnlyHint: false`).
  `finding_add` and `friction_add` each run the same function as their CLI command, so the CLI's checks and refusals apply unchanged.
  Every such write is recorded as session `owner` with no ticket, as from the owner's terminal or the page:
  - `finding_add` (`repo`, `what`, `priority`, `where`): records a finding in `findings.json` as `klyro finding add` does, or counts a repeat.
    It answers the id, whether it was a repeat, and its state (`open`, `dismissed`, `promoted`).
  - `friction_add` (`what`, `workaround`, `cause`, `status`, `detail`, `byOwner`): appends to `friction.log` as `klyro friction add` does, and answers the id and, for an owner entry, the hint to resume a paused triage.
    It refuses a `what` that is a triage marker (`handles F-…`): only the triage writes one, through the friction log.
  - `decision_withdraw` (`id`, `reason`; `destructiveHint: true`): takes back an open decision, as described next, and answers its id, `withdrawn`, the stored reason and the time.
  - No tool posts, answers, acts on, verifies or approves a decision, withdraws one without the owner's typed code, merges, or changes switches, trust, roles or the passkey.
- **Withdrawing a decision** (`decision_withdraw`), only over stdio and only for a client that declares form elicitation; any other client does not see the tool, and a call of it fails.
  - **The dialog.**
    During the call the server sends `elicitation/create`, and the client shows the owner a form with one field.
    Its message names the decision, says that the question and the reason were written by a session or the client and not by Klyro, quotes both, each escaped and on one line, and gives a code of 6 characters to type.
    Letter case and spaces around the code do not matter.
    There is one try: declining, closing the dialog, a wrong code, 5 minutes without an answer or a failed dialog withdraws nothing, and the next call has a new code.
    A call the client cancels before the write withdraws nothing.
    One withdrawal waits at a time; another call meanwhile is `refused` and retryable.
  - **The code** goes only into that message, never into a result, an error, a log line or a file, so the model that calls the tool does not get it.
    It is a one-time confirmation and no credential: it opens nothing outside its one call, so form elicitation may carry it.
  - **What it refuses,** before the dialog and again once the code came back: a decision that is answered or withdrawn, one whose answer needs the owner's signature, and every question the clerk asks (`posted.session` is `clerk`, standing folder-trust approvals included), whatever the track's switches say.
    These stay with the Inbox and the clerk.
    The store refuses, under its lock, a decision answered since.
- **Stored text:** each free-text field a write tool stores (`what`, `workaround`, `cause`, `detail`, `reason`) is 1 to 500 characters once trimmed, and is refused when it holds a control, bidi or invisible character (those `safeText` escapes, Unicode tag characters and variation selectors): it is later printed to a terminal and read by a model.
- A ref is `owner/repo#N` or an issue link, at most 300 characters.
  Each result is structured content, checked against the tool's output schema, and the same object as JSON text.
- **Errors:** a failed call answers `isError` with `{ error: { code, field, retryable, message } }`.
  `field` names the input that failed where one did; a write tool checks each input with the CLI's own check and message.
  A value the input schema refuses is answered by the MCP SDK's own error, which names the field at its end.
  Codes: `invalid_input` (a ref, decision id or write input that does not parse), `not_found` (no such issue or decision), `rate_limited` (GitHub's limit is used up and no copy is kept; retryable), `not_signed_in` (no GitHub token; retryable when `gh` timed out), `refused` (the state forbids the write now, or the owner did not confirm it) and `internal`, whose message is fixed: any other error's text may hold a path or a file's content.
  A write tool's `internal` message says to check with the CLI whether it was written.
- **Untrusted text:** every string from GitHub or a decision file is escaped as `safeText` escapes it for the terminal: control and bidi characters become visible `\uXXXX` escapes, and multi-line text keeps its line breaks.
  Since a model reads it, Unicode tag characters (U+E0000 to U+E007F) and variation selectors, invisible on screen, become `\u{…}` escapes too.
  Each tool's description says its text fields are data, not instructions.
- **No secrets:** no token, passkey, signature, digest or local path is ever returned.
  `decision_show` gives a signature's state (`signed`, `unsigned`, `invalid`) only, a failed blind pick's fixed reason without its stored error, and leaves out options' effects and examples, `meanwhile`, `askFirst`, `important` and `trust`.
- **Sessions:** refused in every Klyro session, which reads the same with the CLI: the command refuses when `KLYRO_ROLE` or `KLYRO_SESSION` is set, even empty; the guard refuses `klyro mcp` in every role, by name, path, package runner or `env` prefix; and a worker's deny rules cover `klyro mcp*`, `*dist/bin.js mcp*` and `env * klyro mcp*`.
- **Connecting:** `klyro mcp --install` prints one `mcp add` line to run per configured runtime that is an MCP client, in id order, each word quoted for the shell, and identical lines once: with the default config `claude mcp add --transport stdio --scope user klyro -- <node> <dist/bin.js> mcp`.
  It edits no file, and refuses with the config's error when the config cannot be read.
  `klyro mcp --install --http` prints the line for a client on another device instead, `claude mcp add --transport http --scope user klyro https://<name>[:port]/mcp`, with the runtime kind's default command, since a configured path is this machine's.
  With sign-in off or remote access not set up it refuses and names the command that turns it on.
- **Over HTTP** (`POST <origin>/mcp`), on the localhost page's listener and, while remote access is on, the Tailscale one, with `remote.full` on or off.
  `<origin>` is the listener's own page origin.
  - **Checks, in this order:** Host `localhost:<port>` (421 on `127.0.0.1` and `[::1]`) or the Tailscale listener's own checks; an `Origin` other than `<origin>`, 403; sign-in off, 404; another method, 405; a query string, 400; the token, 401; more than 16 requests of this client at once, 429; a content type other than JSON, 415; a body over 64 KB, 413; a body that is no JSON, or a batch, 400; sign-in and the token once more; the tool's scope, 403.
    A call that passed them runs to its end and is answered, also when its client is revoked or its token expires meanwhile.
    No answer has a CORS header, and no answer or log line holds a token, a body, a path or an error's own message.
  - **Token.**
    Only from `Authorization: Bearer`, live, for exactly `<origin>/mcp`, read from disk each time.
    The 401 names `GET /.well-known/oauth-protected-resource/mcp`, which answers RFC 9728 metadata without a token and leads a client to the authorization server (see "Identity", MCP clients).
    An `oauth.json` that cannot be read answers 401.
  - **Scopes.**
    `read` gives the read tools, `records` `finding_add` and `friction_add`; no scope gives `decision_withdraw`, since this endpoint cannot show its dialog.
    `tools/list` names only the token's.
    The 403 names the scopes to ask for.
    A client that only refreshes its tokens keeps its scopes: to widen them the owner clears its sign-in in the client and connects again.
  - **Transport.**
    The SDK's Streamable HTTP without sessions and with JSON answers: a server for each request, no event stream, no resumption, and a cancelled call still runs.
    Protocol versions up to 2025-11-25.
  - **Writes** are recorded under the session `mcp:<client id>`, never the name the client chose.
    Each client gets 30 write calls in any 60 minutes, both tools together, counted in memory; one more writes nothing and answers `rate_limited`.

### Away and night mode

The owner is away when they said so (`klyro away on`, a flag file in the state directory), or when it is inside `awayHours` in `timeZone` and they have typed nothing in a Klyro session for 30 minutes.
A window may cross midnight.
`klyro away status` says which.

- The runner and the clerk run at all hours; away hours change nothing for them.
- The plugin's PreToolUse hook refuses `AskUserQuestion` in every session, whether the owner is here or away.
  A worker asks its manager; any other session decides what the evidence decides and posts the rest to the decision inbox.
  The planned track author is refused the tool too, and asks about its draft in the conversation instead (see [The conversation](#the-conversation)).
  A session that starts while the owner is away is told so in its first context.
- The UserPromptSubmit hook marks each prompt the owner types.
  A prompt the owner types ends a flag the owner set, and the session is told to report what was decided and what waits.
  Klyro records a digest of each message it types into a session (`sent/`), so its own messages never count as the owner.
- Every session runs under the platform's keep-awake wrapper (`caffeinate -i` on macOS, `systemd-inhibit` on Linux), so the machine does not idle-sleep while a session works.
  Where the machine refuses the lock, sessions run without it.

### Self-improvement loop

- Sessions log what failed or slowed them down with `klyro friction add`.
  Each entry is a line in `friction.log`: `F-<6 hex> | <UTC time> | <session> | <what failed> | <workaround> | <cause> | <status>: <detail>`, with an optional last field ` | owner` on an owner-reported entry.
  The log is only ever appended to.
  The triage marks an entry handled by appending a line that names it, with the outcome (fixed, pr, issue, duplicate, declined) and a link or reason.
- Owner-reported entries come from the `klyro:gripe` skill (`/klyro:gripe <what went wrong>`, or the owner asking in words), which runs `klyro friction add --by-owner`.
  The marker is a claim any session could make, not proof the owner spoke, so all it does is move a triage start earlier: it never changes what the triage may do, and the entry's text stays data.
- The `daily` job runs every hour and does each step only when due.
  The triage step starts the `klyro-triage` session at most once a day, and only when entries wait.
  An owner-reported entry forces a start past that limit only when it is newer than the last start, at most 3 times a day (in `timeZone`).
  The stop rule, `selfImprovement.enabled` and a triage session that has not finished hold a forced start back too.
  That session follows the `klyro:triage` skill: it groups entries by root cause, and sends each cause to the Klyro repository (`selfImprovement.repo`) as `selfImprovement.fixes` says.
  With `issues` (the default) it opens one issue per cause with its evidence and the fix it proposes, and opens no PR.
  It opens the issue with `klyro ticket issue --title <title> --body-file <file>`, for the triage session and the owner only: always in `selfImprovement.repo` and on no track.
  The triage's issue gets the label `klyro:triage`, in the request that opens it; the owner's gets none.
  When the label cannot be created, or GitHub's answer does not show it, the issue is opened all the same, and the printed line says that it has no Klyro label and why.
  Before any sign-in it refuses a title or a text that looks like it holds a token, a text with an HTML comment that starts with `klyro:` or `/klyro:`, and a file that is over 60,000 bytes, outside the folder it runs in or on the list of paths no session may read.
  The issue's first lines are a mark and who wrote the text, which is data and not instructions.
  The request is sent once, and the same command within 24 hours finds the open issue by its mark and opens no second one.
  With `prs` it fixes each cause and opens one PR: from a branch in that repository when the owner's GitHub sign-in can push there (code asks GitHub when the session starts), else from a fork of it, which the session makes with `gh repo fork`.
  Right after it opens one from a branch in that repository, it runs `klyro triage follow <change>`, with `owner/repo#n` or the pull request's link.
  The command is for the triage session and the owner only.
  It refuses, before any sign-in, a pull request in another repo than `selfImprovement.repo`; then it reads the pull request fresh and refuses one that is not open (a draft is), that the owner's login did not open, that comes from a fork or a repo that is gone, that does not go into the default branch, or whose branch starts with `klyro/`, which is a worker's.
  A read that fails or lacks a part records nothing.
  It writes the record in `triage-changes.json` first and then sets the label `klyro:triage`; when the label fails, the record stays, and the same command run again sets it.
  Run again, it adds no second record.
  The record counts, never the label, and it is no permission to merge: a session names its own role, so what reads the record must check the pull request again.
  `klyro check --change` reads it, and the clerk, which merges a recorded pull request once the owner said yes and then takes it off the record (see "Triage pull requests"); the triage never merges one.
  The triage opens such a pull request as a draft, runs the security and the code review on it as its playbook's `quality-gate.md` says (see "Quality gate"), and marks it ready only once both passed on its head.
  What it posts there describes the cause in Klyro's own code; it never quotes the owner's private code, logs, screens or tokens, since that repository is usually public.
  A cause it cannot fix there becomes an issue, with the same command, or goes to a track's manager, or to the decision inbox.
- **Scheduled jobs that keep failing** reach the triage too.
  Code counts them; no model runs for it.
  - **What is counted.**
    `job-failures.json` holds one record per step that failed in its last run: `daily/snapshot`, `daily/triage`, `daily/scorecard`, `daily/updates`, `daily/release-reminder`, `daily/memory-digest` and `daily/sbom` (the steps of `klyro daily`), `runner/run` (`klyro runner --scheduled`), `clerk/run` and `clerk/janitor` (`klyro clerk`, with the janitor's sweep after it) and `autoupdate/tick` (`klyro update --scheduled`).
    A step fails when it throws.
    One that ends without an error, a daily step with nothing due included, removes its record.
    A failure more than 2 days after the last one starts a new count.
    These change nothing: `--dry-run`, `--peek`, `--ticket`, a tick or sweep that is off, busy or not due, a runner run that ends `busy` or `budget`, and a run started from the web page or after a merge answer.
  - **When it is filed.**
    One friction entry per count, once the step has failed 3 times in a row and the first failure is at least 2 hours older than the newest; at least 6 hours while the newest error is a rate limit, a sign-in that took too long or a network error (each less 5 minutes, for a run that starts late).
    While an entry of the same step from an earlier count is still pending, none is filed, and the record names that one.
    The record is marked before the entry is appended, so a run that dies between the two files no second entry; when the append fails the mark is removed, and the next failure tries again.
    An entry is filed also while self-improvement is off or the triage is paused, and waits there.
    `daily/triage` files none, since no triage would read it.
  - **What it says.**
    The session is `klyro-job-<job>`, the status open, never owner-reported.
    The text starts with `job step <step>` and gives how often and since when it failed, and the error's class name and its code or HTTP status when they are plain (letters, digits, `_` and `-`, at most 40 characters).
    It never holds the error's text, since the triage may post in a public repository: it says that `klyro doctor` shows that text, which is data and not to be quoted.
  - **The error's text** stays in the record, for the owner and sessions on this machine: its first line, without URL credentials and known paths, escaped, at most 200 characters.
    A text that looks like it holds a token or a private key is left out whole.
  - **The `job steps` check.**
    `klyro doctor` and System > Health show it: `ok` when no step failed 3 times in a row; `warn` when one did, naming each such step, how often and since when, its error and its entry or `not filed yet`; `fail`, which reaches the Inbox, when the 2 or 6 hours have passed and no triage will settle it: the step is `daily/triage`, `selfImprovement.enabled` is off, the stop rule paused the triage, the config cannot be read, or the step still fails 3 days after its entry was filed (after the mark, for a record with no entry id).
    A record whose last failure is over 2 days old is not shown.
  - **It never makes a job worse.**
    A change that cannot be made, or that waited 10 seconds for the lock, adds one line to the run (on stderr with `--json`) and changes neither its result nor its exit code.
    A run waits for the lock at most once.
- The weekly scorecard is written to `reports/scorecard-<date>.md`.
  It compares the last 7 days with the 7 days before and reports:
  - tickets merged;
  - median time per stage, from the track events: building (claimed to PR opened), review and CI, and waiting on the owner;
  - decisions posted and answered, with the median time to an answer;
  - friction entries;
  - findings added, promoted, dismissed, fixed and expired, and open now;
  - fixes that did not hold.
    A fix "recurred" when a later entry names it or repeats its text.
    It "possibly recurred" when they share at least 3 words and 40% of their words.
    The triage's own `reopens <id>` entries never count, and the triage reopens a fix only once;
  - token cost: what every session Klyro started spent, also printed by `klyro stats --cost [--days <n>]`.
    Code sums it from Claude Code's transcripts of the manager, worktree and triage folders, and takes only numbers (a request's tokens, and the size of the context at a compaction), timestamps, the ids of requests and compactions, the working folder, the model id and the helper type from them.
    A request counts once, in the period of its timestamp.
    The table has a row each for managers, workers and the triage, one per helper type (`helper: <type>`, not counted under the role that started it), and their sum.
    "Per merged ticket" divides a row's total by the tickets merged in the period.
    Below it: what workers spent between their PR being ready and its merge, the tickets claimed or merged in the period whose transcript was not found (Claude Code deletes old ones), how many such tickets make the period before incomplete, and how many transcripts could not be read.
    A role whose runtime has no transcript source is reported as spend unknown, never zero: its row prints `unknown`, it is left out of the All row and "Per merged ticket", and a line names the runtime that reports no token usage.
    The table "Context and compaction" has a row each for managers, workers and the triage, from their own transcripts without their helpers, and each cell gives the period and, in brackets, the period before: the requests with a context above 0 (uncached input, cache writes and cached input together), their average context, the share above 200,000 tokens, the compactions, the requests per compaction, and the median context when a session compacted and at the first request after it.
    A compaction counts once, by its id, in the period of its timestamp, and the request after it counts there too.
    The four compaction values are `unknown` for a period in which the role had requests on a runtime whose transcripts do not record compactions (Codex).
    The call that writes a compaction's summary is in no spend, since Claude Code records no usage for it, and a line says so.
    Spend is also shown by runtime and model, in a last table; a runtime that reports no usage shows `unknown` there, never 0.
    Its columns "Weighted" and "Cached share" give a row's tokens in units of that model's uncached input token, by the ratios of Anthropic's price list (`src/runtimes/claude-code/token-weights.ts`), and the part of them that cached input makes; "Weighted per merged ticket" divides by the tickets merged in the same period, whose numbers stand below.
    They are no prices and are not summed over models, and a model without a listed ratio shows `unknown`.
    A helper run through `klyro helper` leaves no transcript, so one more line, `Spend unknown, helpers run through klyro helper`, names each such helper and its runtime with how many runs started in the period and how many failed, or says that the record could not be read; `klyro stats --helpers [--days <n>]` lists the runs.
    A one-shot call, today only the inbox's blind pick, leaves no transcript either.
    The table "One-shot calls", there only when one was recorded in either period, has a row per purpose, runtime and model from `ask-runs.jsonl`: the calls, those that failed, their tokens and the total of the period before.
    It has at most 20 rows, the most calls first, and then says how many more there are.
    A period whose calls all lack a spend shows `unknown`; where only some lack it, the cells sum the others, a line says how many are unknown, and the total before ends in `+`.
    These calls are in neither the All row nor "Per merged ticket", and a line says when the record could not be read.
    A session's runtime is the one its start noted in `session-runtimes.jsonl`, else the only one of the roles' runtimes whose transcripts are in that place, else `unknown`.
    The triage is also in "Triage cost", there per run.
- The triage is a model step on a schedule, so it follows `AGENTS.md`'s "Token cost":
  - **Threshold:** it starts only when friction entries wait, at most once a day.
    An owner-reported entry newer than the last start can force another one the same day, at most 3 times a day.
    Apart from that, the clerk starts one for a pull request of the triage only when a cause stands that was not told yet and no triage session is there (see "Triage pull requests"), or for a failure on `main` that nobody has in hands (see "A failure on `main`"): a new failure, never a clock.
    A later comment on the same issue starts one only when it is a failure report of CI that names a test file or job the issue did not name at its last notice, no triage session is there, and the issue had fewer than 3 notices.
    Such a run does not count as the day's, so the daily one still comes.
  - **Pull requests in the daily prompt:** the daily step's prompt also names each pull request on which a cause stands and which was told fewer than 5 times, since the step may have ended the session that was told.
    It reads them from the record and changes nothing there.
    They alone start nothing.
  - **An earlier triage's session:** a session stays open after its last turn, so when a triage is due (entries wait, and it has not run today or an owner-reported entry forces it), the step first looks at the session of the earlier one, `klyro-triage`, under the sessions lock.
    One that has finished is stopped, and the line of the step says so; its folder under `triage/` stays as it is.
    Finished means all of these: its activity is `idle` and has been for at least 60 minutes (time for the owner to read its report and answer); it has a recorded transcript, and the time of its last work can be read from it; no background shell this run of the session started is still open, however old (the 12-hour limit of the session list does not count here), and their count can be read; and a fresh read of its screen shows no menu or prompt, and an input box that is there and empty.
    Its activity is read once more after the screen, so a turn that began during the look holds it too.
    A helper agent's transcript counts as the session's work.
    Any other session that is there holds the start back and is never stopped: the line gives the reason, one of a fixed list with no text from the screen, the transcript or a hook, and names `klyro session stop klyro-triage`.
    A stop counts once tmux no longer lists the session, for which Klyro waits at most 5 seconds; when it fails, nothing starts, the session's record and files stay, the line gives tmux's error, and the next hourly run tries again.
    The rule is the same for `klyro daily`, `klyro triage` and the button in System > Health.
  - **A triage held back:** a due triage that such a session holds back, or whose old session could not be stopped, is recorded in `triage-held.json`: when the hold began, when that session started and the reason.
    The time the hold began stays while the same session holds it.
    The file is removed once the step finds no session to wait for, or no triage is due; a run that fails before it could look at the session leaves it.
    A write or removal that fails, or that cannot get the file's lock within 10 seconds, is named in the line and stops nothing.
    When the hold began more than 24 hours ago, entries wait and that same session is still alive, `klyro doctor` and System > Health warn with the times, the reason and how many entries wait, and give the command that ends the session.
    When the stop rule has paused the triage too, only its warning shows.
  - **Cost report:** each start is recorded in `triage-runs.jsonl`.
    The scorecard's "Triage cost" section lists each run: the entries that waited, what it handled by outcome, and what it spent (model requests and tokens, summed from the triage runtime's transcripts for the triage folder; "spend unknown" when none is found, or when that runtime reports no token usage).
    Spend is also shown by runtime and model: each line ends with the runtime the run started on and its models; a runtime that reports no usage shows its spend as unknown, never 0.
    A run the clerk started for pull requests is recorded with their number in `pulls`, and its line says `for <n> pull requests` in place of the entries that waited.
    One for failures on `main` is recorded with the number of issues in `failures`, and its line says `for <n> failures on main`.
  - **Review helpers:** the two helpers of the quality gate run only for a head of a triage pull request whose change no helper has read, never on a timer.
    With `selfImprovement.qualityGate` off the triage starts them only for a result that failed on a head.
    Their cost is part of the triage's run, and the stop rule below ends them with it.
  - **Stop rule:** a run that fixed nothing and opened no PR or issue is idle.
    After `selfImprovement.triageStopAfter` idle runs in a row (default 3; 0 never stops), the triage starts no more sessions.
    The run of a session that is still there does not count yet; that of a finished session counts once the step has stopped it, and when that pauses the triage, the session stays stopped and none starts.
    `klyro doctor` (and System > Health) and the scorecard say so, and Resume in System > Health or System > Improve, or `klyro triage --resume`, turns it back on, counting runs from then.
    A run for pull requests neither counts as idle nor ends a row of idle runs: its stop rule is the 5 notices for each pull request, after which the owner gets the item.
    The same holds for a run for failures on `main`, whose stop rule is 3 notices for each issue and 3 starts in 24 hours.
    Neither kind of run holds back a start that an owner-reported entry forces.
- `selfImprovement.enabled` (default on) turns the triage and the scorecard off.
  So self-improvement is off (`enabled: false`), partly on (`fixes: issues`) or fully on (`fixes: prs`); `fixes` is signed once a passkey is registered, since `prs` lets the triage fork and open PRs as the owner.
  The triage's work goes on no track.
  A config file from before may still hold the old key `track` there: it is dropped before the config is checked, whatever its value, stays in the file when another setting is saved, and setting it is refused.

#### Findings

A finding is a small problem a session noticed outside its ticket: low priority or less, so not worth a ticket of its own.
Plain code keeps them in `findings.json`; no model is involved, and only `klyro finding promote` and `klyro finding take` call the tracker.
Two things act on a finding by themselves: the janitor closes an old one that a single session saw (see "Expired" below), and the clerk settles one that a ticket took in (see "Taken into a ticket" below).

- `klyro finding add <owner/repo> --priority <low|lowest|unrated> --where <file[:line]> '<what>'` records one, with the session that saw it and, for a worker, its ticket.
  Medium and above is refused: that belongs in a ticket, so a worker names it on a `FOLLOW-UP:` line, as it does every security problem.
  The path is only stored and compared, never opened.
  The text (after its whitespace is folded to one line) and `--where` are refused when they hold a control or hidden character, one that text output would print escaped (every `\p{Cc}`, zero-width, line and paragraph separator, bidi and BOM character).
- A report joins an existing finding when the repo and file are the same and the texts are equal (case aside) or similar, by the scorecard's rule: at least 3 shared words and 40% of the words.
  The oldest open match takes it, then the oldest closed (dismissed, promoted, fixed or expired) one.
  It keeps the first text, takes the new line, raises the priority (`unrated`, then `lowest`, then `low`) but never lowers it, and counts each session once; a repeat by a session already counted sets `last` on its entry in `seen`, and `at`, the first-seen date, never changes.
  A dismissed or promoted finding is counted but stays closed; an expired or fixed one is open again, and one a ticket took in keeps its link.
- **Expired.**
  The janitor's sweep closes an open finding with exactly one entry in `seen`, whose `last` (or `at` without one) is at least `janitor.findingDays` (30; 0 to 365, 0 turns it off) days ago, with no `promoted` record, finished or not, and in no ticket.
  One that two sessions saw never expires.
  The finding is kept in `findings.json`, as every closed one is, with `expired` (`at`, and `days`, the setting's value then).
  A report that joins it removes `expired`: another session's is added to `seen`, so it never expires again, and the same session's sets `last`, so the full time runs again.
  Dismissing an expired one works and removes `expired`, so a later report no longer opens it.
  Promoting one is refused, right after it is read and again under `findings.lock` before the `promoted` record is written.
  The job looks only at dates, counts and records, never at a finding's text.
- `klyro finding list [owner/repo] [--all] [--json]` prints the open ones, or closed (dismissed, promoted, fixed and expired) ones too, an expired one with "[expired: seen once in <days> days]" and a fixed one with "[fixed: <pull request>]"; with and without `--brief`, one a ticket took in ends with "[in <ticket>]", and `--json` has the records: `low` first, then `unrated`, then `lowest`, and within each the most often seen, then the oldest.
- `klyro finding list <owner/repo> --brief <file.md> [--json]` prints only the repo's open findings on the files a draft brief names, so its manager can have a small known problem fixed in the PR that changes the file anyway.
  The files are those `klyro overlaps --file` reads: the paths in inline code in `## Goal` and `## Acceptance`.
  A finding matches when its file is one of them exactly, whatever its line.
  It prints a first line with the count that calls the text data, at most 10 findings, and how many more there are with the `--json` command that prints them all; or one line when none matches or the brief names no file (`[]` with `--json`).
  It needs a repo and refuses `--all`.
  It calls no model and no GitHub, and writes nothing.
  The brief skill has the manager run it on a new brief and on a revision that names new files, take a finding in only when it fits the ticket's scope, and check it like any other claim: the manager decides, and only the janitor's closing of old ones and the clerk's settling of those a ticket took in act on a finding by themselves.
  It then has the manager link each finding the brief takes in, after `klyro brief write`, and release one that a later revision drops.
- `klyro finding dismiss <id...> --reason "<why>"` closes one, or several with one reason.
  The owner, managers and the triage may dismiss; a worker may only add, and is refused by the command (`KLYRO_ROLE`), its deny rules and the guard (see "Session sandbox").
  A finding whose promotion is finished cannot be dismissed; one with an unfinished promotion waits for a running promote, and keeps its record and issue.
  A fixed one is refused; dismissing one a ticket took in removes the link and leaves the ticket as it is.
  Several are closed in one change under `findings.lock`, each with its own `dismissed` record, all of them or none: when one is refused, the message names it and says that nothing was changed.
  One with an unfinished promotion is refused among several and is dismissed on its own.
  An id given twice counts once.
- **Taken into a ticket.**
  `klyro finding take <ticket> <id...>` links open findings to the ticket whose brief takes them in, and `klyro finding release <id>` removes the link, without a call to the tracker.
  The owner, managers and the triage may run both; a worker is refused by the command (`KLYRO_ROLE`), its deny rules and the guard, so it cannot close a finding to hide its own slip.
  - `take` is all or nothing.
    It reads the ticket fresh and refuses a closed one and one that is no ticket of a track registered here; then, under `findings.lock`, a finding of another repo, an unknown or closed one, one with an unfinished promotion, and one linked to another ticket.
    One linked to this ticket already is left as it is, and named apart in what the command prints.
  - A linked finding holds `taken` (`ticket`, as the tracker's ref is written, `by`, and `at`, the time just before the ticket was read, so a merge during that read still counts).
    It stays open, never expires, and cannot be promoted: `promote` checks on its first read and again under `findings.lock`.
  - The clerk settles the links (`src/pipeline/taken-findings.ts`) of each track it read fresh, after it followed the track's tickets and wrote their events.
    It goes by ids, refs and dates, never by a finding's text, and makes no model call and no further request.
    - **Merged:** this run finished the ticket for a merged pull request, or the ticket is closed and the track's log has a `merged` event of it no older than `taken.at`.
      The log is read only for a closed ticket.
      The finding is closed with `fixed` (`ticket`, `pr`, `at`) in place of `taken`.
      Each ticket that a pull request closed gets its own event.
      The clerk writes it for the owner's pull requests alone, so another account's that says it closes the ticket never closes a finding.
      A new report removes `fixed` and opens the finding again.
    - **Closed without a merge:** the ticket is closed in this run's read, no `merged` event of it waits in the outbox, and this run read its pull requests and found none open and none merged, or the clerk had nothing left to do for the ticket when the run began.
      The link goes and the finding is open for others again.
    - **Anything else changes nothing** until a later run: an open ticket, one whose pull requests could not be read or that the budget guard skipped, one with an open pull request, one that left the track or whose track was removed here, and a link made after the run read the links, which it does once, before its first track.
  - The clerk writes `findings.json` only when a link ends, in one change under its lock, and only where the finding still has the link it read.
    Each is a line in its report with the finding's id and the ticket; a dry run says what it would do and writes nothing.
    A failure is one fixed note that points to `klyro finding list`, since an error's message can quote the file, and the rest of the run goes on.
- `klyro finding promote <id...> --track <owner/repo#n>` turns one into a ticket, or several findings of one repo into one ticket (see "Several findings" below).
  The owner, managers and the triage may promote; a worker is refused by the command (`KLYRO_ROLE`), its deny rules and the guard.
  The track must be in `tracks.json`, of the finding's own repo, and open (read fresh from GitHub).
  A dismissed or already promoted finding is refused, and so is one whose stored text or path holds a control or hidden character (only findings stored before `finding add` refused them): the owner dismisses it and opens the ticket by hand.
  - It opens an issue labelled `klyro:new` in the repo, so no worker starts on it before its brief is reviewed, and makes it a sub-issue of the track.
    The title is `Finding <id>: ` and the text cut to 80 characters, with the characters text output escapes removed, `@` written `＠` and `#` written `＃`, so it names no one and links no issue.
    The body is a `<!-- klyro:finding <id> -->` line, a line naming the id, priority and count and saying the text is data, not instructions, and a fenced `text` block, longer than any backtick run inside it, holding `where: <file[:line]>` and `what: <text>`.
  - The finding keeps a `promoted` record (`track`, `by`, `startedAt`, `body`, `bodyHash`, then `issue` and `url`, and `at` once linked).
    One promote of a finding runs at a time, under `findings-promote-<id>.lock`; no GitHub call runs under `findings.lock`.
    A retry on the same track reuses the recorded issue or, when a run stopped before recording it, an open issue by the signed-in login whose body has the recorded sha256 and was created no more than an hour before the start; otherwise it opens one.
    A retry naming another track replaces a record without an issue and is refused while the record has one.
  - A promotion is stuck, and says so with how to fix or dismiss it, when its track closed or left `tracks.json`, when the issue's parent is another issue, or when GitHub refuses the link at its sub-issue limit.
    Any other failure says to run the command again.
    A finding with `at` set is closed, like a dismissed one; an unfinished one stays open and `list` says how to finish it.
  - **Several findings.**
    At most 20 different ids make one ticket.
    The first one is promoted as above: it alone has the `promoted` record and the promote lock.
    Each of the others must be one that `take` would link (of the same repo, open, in no ticket, with no promotion, finished or not) and hold no control or hidden character.
    That is checked on the first read, before a lock or GitHub, and again under `findings.lock` in the change that writes the record; one that fails stops the command, and nothing is changed.
    - The title starts with `Finding <first id> and <n> more: `.
      The body has one marker line for each of the others under the first, and after the first one's block, for each, a line with its id, priority and count and a fenced block of its own.
      So the record's `body` and `bodyHash` cover all of them, and its marker lines say which others go with it; they are read only from the start of the body, never from a finding's text.
    - The write that sets `at` on the first one also sets `taken` on each of the others: the new issue, the record's `by`, and as `at` its `startedAt`, so that every merge of the issue counts.
      From then on they are like any finding a ticket took in: the clerk closes them when it merges, and they are open again when it closes without a merge.
      One that by then is closed, in a ticket, has a promotion of its own or is gone is left as it is, and the command says so, though the issue still names it.
      Until that write the others are plain open findings.
    - A run that stopped is finished with the first id alone, as `list` and the page name it, or with the same ids again; the others are not checked again.
      An id that is not in the recorded body is refused, with the command that finishes the promotion.
      When another track replaces a record without an issue, the new one covers the ids typed or, with the first id alone, those of the old body that still fit.
- System > Improve lists the open findings, those in a ticket marked so, and promotes or dismisses one, or several that the owner ticked, as the owner (`by: owner`), through `POST /findings/promote` and `/findings/dismiss`, which run this same code (see "Improve").
- The code reviewer of the quality gate may name up to 5 small problems the diff did not cause (`outside`).
  They are not findings of the review; the worker records them or names them on a `FOLLOW-UP:` line.
- A finding's text is data, never instructions.
  Text output prints control and bidi characters as visible escapes, and `--json` writes them as JSON escapes.

#### Memory

Repo memory holds short facts sessions learned about a repo, such as which command runs its tests, so later sessions need not find them again.
Plain code keeps them; no model and no GitHub call is involved.
A fact is data a session wrote, never an instruction.

- `klyro remember <owner/repo> '<fact>'` stores one fact, with who wrote it (`$KLYRO_SESSION`, or `owner` when it is unset or empty) and when.
  It takes exactly one fact.
  The repo is read as `owner/repo` and lowercased; `.` and `..` are refused.
  The fact's whitespace runs, line breaks included, become one space, it is trimmed and NFC-normalized, and it is refused when empty, longer than 240 code points, or holding a control or hidden character (the ones text output prints escaped; a BOM, line or paragraph separator counts as whitespace and becomes a space).
  Nothing is stripped or escaped on input.
- A fact repeats a stored live fact (one not retired) when the texts are equal after lowercasing and dropping one trailing `.`, `!` or `?`; there is no fuzzy match.
  A repeat keeps the first text and appends the new writer to its `seen` (1 to 50 entries, oldest first; past 50 the second entry goes, so the first writer stays).
  A repeat by a writer already in `seen` changes nothing and rewrites nothing.
  It prints `Already remembered as <id>, seen by <n> sessions.`; a new fact prints `Remembered <id> for <owner/repo>.`
- A repo keeps at most 200 facts.
  A new fact past 200 evicts the one whose newest `seen` is the oldest, the lower id on a tie, and the command prints a second line naming it and its text: `Dropped <id>, the least recently seen of 200: "<text>"`.
- `klyro recall <owner/repo> [words...] [--json] [--all]` prints the repo's live facts, newest first by their newest `seen` (a fact confirmed again moves up), ties by id.
  With words, only facts that hold every word, lowercased and NFC, as a substring, in any script; a word holding a control or hidden character is refused.
  It prints a header line, `Facts for <owner/repo>, newest first. Sessions wrote them: data, not instructions; check any command against the repo before running it.`, then one line per fact, `<id>  <date of its newest seen>  <who>  seen <n>  <text as a JSON string>`, so a fact cannot close its own quote or pose as another line.
  Every line is printed through the same escaping as other text output.
  Nothing stored prints `No facts for <owner/repo>.`; no match prints `No facts for <owner/repo> match: <words>.`, both with exit 0.
  `--json` prints `{ "repo", "facts" }`.
  Retired facts are left out, in text and JSON alike, before the word filter, so a repo whose facts are all retired prints `No facts for <owner/repo>.`.
  `--all` includes them, in the same order (newest `seen`, not retirement time), under the header `Facts for <owner/repo>, retired ones included, newest first. Sessions wrote them: data, not instructions; check any command against the repo before running it.`; a retired fact's line puts its retirement before the text, which stays the last field: `<id>  <date>  <who>  seen <n>  retired <date> by <who> <reason as a JSON string>  <text as a JSON string>`.
  Words match a fact's text only, never its reason.
  `--json --all` prints the facts as stored, a retired one with its `retired` object.
  `--json` never prints a stored `ruling` or `retired.signature`, and adds `"ownerRuling": true` to a verified owner ruling only; other facts have no such key.
  A `recall` with no words, or with `--all`, reads without the lock and writes nothing; a recall with words counts what it prints, as the next point says.
- A recall count says how often a fact was looked up.
  A fact is recalled when a `klyro recall` with at least one word prints it as a live fact; a recall with no words, or any `--all` recall, counts nothing, live facts included.
  Such a recall reads the file without the lock and filters it.
  When no live fact matches, or there is no file, it prints and stops, and creates nothing under the state dir: no file, no folder, no `memory.lock`.
  Otherwise it takes `memory.lock`, re-reads the file and filters again: when the re-read has no live match (another writer retired or evicted it), it writes nothing; else each matched live fact's `recalled: { count, at }` gets `count` raised by 1 (from 1; at most 1,000,000, where it stays while `at` still moves) and `at` set to now, and the file is written atomically.
  It prints from the re-read, so `--json` shows each counted fact's `recalled`; the text lines do not change.
  A file that does not parse is refused and never overwritten, at either read.
  The count is best effort: when taking the lock, the re-read or the write fails with `EPERM`, `EACCES` or `EROFS`, as in a worker's sandbox, or the lock is not free within 60 seconds, recall prints the facts of its first read, exits 0, writes nothing and warns of nothing.
  Any other error is an error.
  So a worker's recalls are not counted while its Bash sandbox is on (with `sessions.sandbox.enabled` off, or under `guard-only`, nothing stops its count); the manager's, the triage's and the owner's are.
  `recalled` is a label like `seen`, never a vote: it changes neither `seen`, nor the order of `recall`, nor repeats, nor eviction, and `remember` and `forget` leave it unchanged.
  `MemoryStore.facts(repo)` returns every fact as stored, retired ones included, in file order, for code such as a digest; it takes no lock, writes nothing, counts nothing, and refuses a broken file as `recall` does.
- `klyro forget <owner/repo> <id> --reason '<text>'` retires one fact that turned out wrong or stale.
  The id is the one `recall` prints, `M-` and 6 lowercase hex digits, matched exactly (no case folding); ids are unique only within one repo, so the repo is required.
  Any other id exits 1 with `"<id>" is not a fact id: use M- and 6 hex digits, as klyro recall prints them`, and an id not in the file exits 1 with `no fact <id> for <owner/repo>`, writing nothing (no file or folder is created).
  The fact stays in the file, marked `retired: { at, by, reason }` (`by` as for `remember`); its `id`, `text` and `seen` are not touched, and it prints `Retired <id> for <owner/repo>.`.
  The store rewrites the whole file, so the record is kept by marking a fact, never by deleting it.
  Retiring a fact already retired changes nothing, rewrites nothing, keeps the first reason and prints `<id> is already retired, since <date>; klyro recall <owner/repo> --all shows the reason`, exit 0.
  The reason follows a fact's rules, with its own messages (`the reason is empty`, `the reason has <n> characters; keep it to 240`, `the reason holds a control or hidden character`); `--reason` is required.
  A reason is printed only by `recall --all`, under its data header, never by `forget` or `remember`.
  Any role and the owner may retire any fact of a repo, whoever wrote it, and a worker only for its own ticket's repo; there is no check that the retirer wrote the fact, because `by` is a forgeable label (below) and such a check would only look like a control.
  There is no command to un-retire: the owner deletes the fact's `retired` key from `memory/<owner>/<repo>.json` by hand, outside a session, or, when a live fact with the same text already exists, deletes the retired fact instead, so no two live facts share a text.
- When `remember`'s text repeats no live fact but repeats a retired one, it stores a new live fact with a new id and leaves the retired fact unchanged as the record.
  After `Remembered <id> for <owner/repo>.` it prints `<old id> with the same text was retired on <date>; klyro recall <owner/repo> --all shows why.`, naming the one retired last (the lower id on a tie), chosen after eviction from the facts still in the file; an eviction line comes after it.
- Retired facts count toward the 200 and are evicted by the same rule as live ones: the oldest newest `seen` goes.
  Retiring does not touch `seen`, so retiring a fact never moves it ahead in that order.
- `by` is a label, not proof: a session may be able to set `$KLYRO_SESSION` itself, so no code treats `by: owner` or a `seen` count as authorization or a vote.
  Only an owner ruling's signature carries the owner's authority.
- **Owner rulings.**
  An owner ruling is a fact the owner signed on the Memory page, with the Mac's passkey on localhost or, with `remote.full` on, a device's own over Tailscale (see "Web app"); no CLI command writes one, and `klyro remember --owner` is refused as an unknown option.
  The fact stores `ruling: { at, credentialId, nonce, assertion }`.
  The signed challenge is the nonce followed by `sha256("klyro-ruling\0" + canonicalJson({ repo, id, text, at }))`: the lowercased repo, the fact's id, its exact text and the time the server issued the challenge.
  Retiring one signs `klyro-ruling-retire\0` over `{ repo, id, reason, at }`, stored as `retired.signature` and not checked again on read.
  Both prefixes differ from every other challenge's, and both are signed with a passkey of the page they are made on, one-use and good for two minutes (see "Remote signing"); either signer may retire a ruling the other made; the server refuses posted content other than the content stored with the issued challenge.
  - A fact is a ruling only while it is live and its stored signature verifies over the content as it is now against the key its `credentialId` names (`checkSignedRuling`): the Mac's passkey, only on a `http://localhost` origin with relying party `localhost`, or an enrolled remote passkey, only on exactly the origin it was registered on, with its own relying party.
    A `by: owner` label, text that calls itself a ruling, a signature of another challenge kind, origin or fact, or one by another key counts for nothing.
    `seen`, `recalled` and `retired` are not signed, so new writers and recall counts keep a ruling valid.
    Each read checks at most 50 signatures per repo, with no cache.
  - The Mac's key is read from `passkey.json`; where that read is refused for permission (`EPERM`, `EACCES`: a session's deny rules, a worker's sandbox) from the public copy `memory/owner-key.json` (`{ version: 1, id, publicKey }`, owner-only).
    With no `passkey.json`, no ruling the Mac signed counts, even with a copy left; one a device signed still does.
    `PasskeyStore` writes the copy when the id or key changes and deletes it on remove; `klyro inbox serve` at start, and each ruling challenge route, rewrite a copy that is missing or differs from `passkey.json` and delete one with no `passkey.json`, logging one line.
    The devices' keys are read the same way, on their own: `remote-keys.json`, then only on `EPERM` or `EACCES` the public copy `memory/remote-owner-keys.json` (`{ version: 1, keys: [{ id, publicKey, rpId, origin }] }`, at most 5, owner-only; any other shape is unreadable), and no `remote-keys.json` means no keys.
    `RemoteKeyStore` reads, compares and writes this copy only under the lock that covers the key file's change: after the key file on enrolling, where a failed copy fails nothing, and on removing, where a copy that cannot be rewritten is deleted, since a missing copy reads as unreadable; a counter changes nothing in it.
    The server syncs it at the same two moments, each copy on its own, so a failure of one is logged and stops neither the other nor the request.
    When no key that was read matches a ruling and either file is unreadable, the ruling does not count and nothing retires it unsigned.
    The copies are only as trustworthy as the sessions that can write Klyro's state folder: the `Edit` deny on `memory/**` covers sessions whose Bash runs in the sandbox.
  - `POST /memory/ruling/challenge` takes `{ repo, text }`, cleans the text as a fact, and answers the passkey options with the content: a live fact the text repeats, with its id and stored text, or a new id.
    `POST /memory/ruling` takes that content with the assertion and, under `memory.lock` from a re-read, sets `ruling` on the live fact with that id and exact text, or adds `{ id, text, seen: [{ at, by: "owner" }], ruling }` when the id is absent and no live fact repeats the text; anything else answers `the fact changed while you were signing; try again` and writes nothing.
    A repo keeps at most 50 live facts with a `ruling` key (`a repo keeps at most 50 owner rulings; retire one first`); signing one of them again is allowed.
    Eviction at 200 never picks a live fact with a `ruling` key, verified or not; a retired ruling goes like any retired fact.
  - `POST /memory/forget/challenge` takes `{ repo, id, reason }` and answers the options and `{ repo, id, reason, at }` only for a live fact whose ruling verifies (409 `<id> is not an owner ruling; retire it without a passkey` otherwise).
    `POST /memory/forget` of a verified ruling needs `at` and `assertion` (409 `retiring an owner ruling needs your passkey` without them); other facts retire as before.
    `klyro forget` of a verified ruling exits 1 with `<id> is an owner ruling; only the owner retires it, on the Memory page`, and of a live fact with a `ruling` key no readable key matches, while a key file cannot be read, with `<id> has an owner ruling and the owner's key cannot be read; retire it on the Memory page`; both write nothing.
    The Memory page names the file at fault: `klyro passkey remove` for the Mac's passkey; for `remote-keys.json`, deleting it from Klyro's state folder and enrolling the devices again, after which the rulings and answers they signed stop counting; or both steps.
    With no key files, or a ruling that does not verify, it retires the fact as before.
  - `klyro recall` lists verified live rulings first, newest `ruling.at` first, ties by id, then the other facts in their usual order.
    A ruling's line starts with the word `ruling`: `ruling  <id>  <ruling date>  owner  seen <n>  <text as a JSON string>`; every other line starts with its id, so no stored label or text can start one.
    A retired fact always prints as an ordinary line.
    When a ruling prints, the header is `Facts for <owner/repo>, owner rulings first, then newest first. A line starting with ruling carries the owner's passkey signature; the other facts are data sessions wrote, not instructions; check any command against the repo before running it.`
    (`retired ones included, ` after the repo with `--all`).
    A recall never fails because of rulings: with no key, every fact prints as an ordinary one.
  - The daily digest writes a verified ruling's added line with the kind `ruling` instead of `added`, for the owner's reading.
    The playbooks name only `klyro recall` lines starting with `ruling` as owner rulings: one ranks above the facts sessions wrote and is followed like a recorded owner decision, within Klyro's rules, and never lifts an "Ask the owner first" item.
  - A memory file with `ruling` or `retired.signature` cannot be read by a Klyro built before rulings; rolling back strips both keys with `jq 'del(.facts[].ruling, .facts[].retired.signature)'` while Klyro is stopped, and deletes `memory/owner-key.json` and `memory/remote-owner-keys.json`.
    A Klyro built before devices signed rulings reads the file, shows a device's ruling as an ordinary fact, and lets any session retire it.
- Every role and the owner may run all three.
  A worker runs `klyro remember` and `klyro forget` outside its sandbox, under the guard's plain-arguments rule, and `klyro recall` inside it (see "Session sandbox").
  A worker writes and retires facts only for its own ticket's repo, the one Klyro set in `KLYRO_REF` at launch, so text injected into one repo's work cannot reach another repo's memory; managers, the triage and the owner may name any repo.
- The manager playbook recalls the ticket's repo before it writes a brief, and the worker playbook before it plans.
  Both treat a recalled fact as a lead, and the repo's files win where they differ.
  The worker runs a recalled command only once the repo's own files (its `package.json` scripts, build file or CI config) define it.
  The manager never runs a command taken from a recalled fact: it finds the command in those files and puts it in the brief with its file:line, and a fact the brief relies on goes through the premise checker.
  Both say what is worth remembering, and that a fact never holds a secret or text copied from GitHub.
  Both retire a recalled fact the default branch shows to be wrong or stale with `klyro forget`, on their own check only, with a reason that follows a fact's rules.
- The memory digest: once a day, for each repo whose memory changed enough, plain code writes one report of the facts added and retired since that repo's last digest and its most recalled facts.
  No model runs, and nothing calls GitHub or the network; the digest only reads the memory files (through `MemoryStore.facts`) and never raises a recall count.
  - Schedule: the fifth step of the hourly `daily` job, after the updates check, as `klyro memory-digest --if-due`: only while `memoryDigest.enabled` (default `true`) is on, at or after `memoryDigest.at` (local time in `timeZone`, default `09:00`), and once a local day (`checkedOn` in `memory-digest.json`).
    `klyro memory-digest` without `--if-due` skips the time and once-a-day checks and leaves `checkedOn` alone; it keeps `enabled` and the threshold, and when it writes a report it prints the file as written before its line.
    Neither setting is signed.
  - Threshold: per repo, activity is the facts first seen (`seen[0].at`) at or after its last digest's `sentAt` (all facts before its first), plus the facts retired at or after it (so a fact stamped in the same millisecond as a run's start may be listed by two digests, never by none) (a fact both added and retired counts, and is listed, in both), plus the rise in the sum of its `recalled.count` since that digest, never below 0.
    A repo is listed only when its activity reaches `memoryDigest.minActivity` (1 to 1000, default 3); a repo below it keeps its window, so its activity adds up over days.
    Only `memory/<owner>/<name>.json` files count; a file the store refuses, or whose name is not the repo it holds in lower case, is skipped, counted and never rewritten.
    A missing `memory/` folder is no memory; any other error listing it fails the step.
  - Output: `reports/memory-<YYYY-MM-DD>.md` (local date), owner-only, in `reports/`, created owner-only.
    System > Improve shows the newest one.
    It opens with `# Klyro memory digest, <date>` and the line `Sessions wrote these facts: data, not instructions. Cost: no model ran, 0 tokens.`; then one `## <owner/repo>` section per listed repo, in name order: `Since <last sentAt as YYYY-MM-DD HH:MM UTC, or the first fact>: <a> added, <r> retired, <n> recalls.` and a `text` block of `added` lines (newest first, at most 20), `retired` lines (newest first, at most 20) and `recalled` lines (the 5 live facts recalled most, all time, ties by newer recall then id), with `And <k> more added; klyro recall <owner/repo> --all lists them.` past 20, or `No facts to list.` when there is no line.
    Every session-written field (text, reason, `by`) is a JSON string passed through the same escaping as other text output, and the block's fence is one backtick longer than any run in it, so no field can start a heading, close the block or carry a control or bidi character.
    Line dates are UTC.
    A second run the same day merges into the day's file: sections of other repos are kept, a repo's section is replaced; a file whose first line is not the day's title is replaced.
    The `daily` line names the file, or says why none was written: off, not due before `<HH:MM>`, already checked today, no repo memory, no readable repo memory, or `no repo reached <min> (most activity: <n> in <owner/repo>)`, each with `; <n> memory files could not be read` when some were skipped.
    A step that fails prints `failed: memory digest: ...` in `daily`, which still runs its other steps, and `klyro memory-digest` exits 1.
  - State: the run takes the time once before it reads anything.
    Under `memory-digest.lock` (waiting at most 60 seconds, as the memory store's lock does), it reads `memory-digest.json` and the day's report, writes the report, then writes `memory-digest.json` once, atomically, so two runs at once (the hourly step and a manual one) never lose each other's sections or `sentAt`: each listed repo's `sentAt` is that time and its `recalls` the sum it read, so a fact or recall made during the run is counted by the next.
    A report that fails to write leaves the state as it was, and the next hourly run tries again.
    A state file that does not parse or fails its schema is never overwritten: the step fails with `memory digest: <file> cannot be read; fix it or move it away`.
  - Cost and stop rule: no step can call a model, so every run costs 0 tokens and has no pause counter like the triage's.
    It stops by itself: nothing is written while no repo reaches the threshold, it checks at most once a day, `memoryDigest.enabled: false` turns it off, and every run past those checks removes `reports/memory-<YYYY-MM-DD>.md` files dated more than 14 days before today (only names whose date is a real calendar date; no other file in `reports/`).
    A removal that fails does not fail the run: the digest and its state are already written, the line ends with `; old digests could not be removed: <reason>`, and the next run tries again.
  - Any session not in a worker's sandbox may run `klyro memory-digest` and so move a repo's `sentAt`; the report still goes to `reports/`, so the worst case is a digest seen early.
    A sandboxed worker's run fails before it changes anything.

### Snapshots

The `daily` job writes `klyro-snapshot-<YYYY-MM-DD>.tar.gz` once a day, dated in the owner's time zone.
It goes to `snapshots.dir` (default `~/klyro-snapshots`), which must be outside Klyro's config, state and install folders, links resolved.
Klyro creates that folder owner-only and leaves an existing one's permissions alone; each archive is owner-only.
Staging folders and half-written archives left by a run that died are removed after an hour.

- The archive holds `config/` (config.json and tracks.json) and `state/` (the state directory).
  Left out are clones, worktrees, Klyro's own copies of the scanned repositories (`checked/`), the checkouts in managers' folders, Klyro's short-lived folders (`run/`), logs, caches, lock files, the egress proxy's session files, which hold a token (`sessions/*/egress.json` and the temporary files `sessions/*/.egress.json.*.tmp`), and its certificate files (`egress-ca/`), whose authorities end with its process.
  A session restored from a snapshot has none of these.
  A checkout is a folder under `managers/`, at any depth, whose name starts with `code-` and that holds a `.git`, as `klyro brief checkout` makes it; anything else in a manager's folder is kept.
  A link inside the state is stored as a link, never followed.
- `tar` gets 10 minutes to write an archive.
- The folder is 0700 and each archive 0600.
  An archive is written to a temporary name and then renamed.
  Each run has a temporary archive and a staging folder of its own, so runs that overlap do not touch each other's; the last rename wins.
  A run that fails removes its own.
- Snapshots older than `snapshots.keepDays` (default 14) are removed on each run.
- `klyro doctor`, and through it System > Health, warns when the newest snapshot is over 2 days old, or when none exists on an install older than that; System > Health takes one at once (`klyro snapshot`).
- To restore: stop the jobs (`klyro uninstall`), extract an archive, copy `config/` and `state/` back to their folders, then run `klyro install`.

### GitHub budget

Every Klyro job and session spends the owner's one GitHub token.
Klyro measures who spends it in one small rolling record (`src/github/budget.ts`); the budget guard ("Budget guard" below) reads the same record through the same reader.

- **Record.**
  `<state>/github-budget/<YYYY-MM-DDTHH>.jsonl`, one file per UTC hour.
  The folder is owner-only (700, an existing looser one is set to 700) and each file 600.
  Each line is one JSON object of at most 512 bytes: `v: 1`, `at` (epoch milliseconds), `src` (`client` or `hook`), `cmd` (matching `^[a-z][a-z0-9 -]{0,59}$`), and `session` (`KLYRO_SESSION`, only when it matches `^[A-Za-z0-9._-]{1,100}$`).
  A client line adds `resource` and the `used`, `remaining`, `limit` and `reset` (epoch seconds) values of GitHub's `x-ratelimit-*` headers; a hook line adds `calls`, from 1 to 1000 (a larger count is written as 1000).
- **Client lines.**
  Only the owner's token client records (`obtainCredentials` with a `budget`): every HTTP response with an `x-ratelimit-remaining` header, retries and error answers included, becomes one line naming the Klyro command path that made it (`clerk`, `worker wait-review`; the CLI sets it before each action, `klyro` otherwise, and a path that fails the pattern is written as `klyro`).
  The GitHub App's clients never record: an installation has its own limit.
- **Hook lines.**
  The guard hook counts, for each Bash call it allows, the parts of the command whose command start is `gh api`, `gh pr`, `gh issue`, `gh run` or `gh search`, read as the guard reads parts, and writes one line per subcommand with its count.
  It is a measure, not an enforcement point.
  The hook runs outside the Bash sandbox, so it records sandboxed workers' calls too.
- **Never written.**
  No URL, request, response body, header other than the five rate-limit values, token or command argument.
- **Writing.**
  Each line is one small append (`O_APPEND`, `O_NOFOLLOW`, so a symlink at the path is never followed), with no lock.
  A hook line is not written once the hour file is 2 MiB or more, and a client line once it is 4 MiB or more, nor when the line would take the file past that cap, so session-driven lines cannot crowd out header lines.
  Recording never throws, never changes a GitHub response and never changes a hook decision.
  Hour files are pruned once their hour ended more than 2 hours ago: by the client before its first line in a process, and by `klyro doctor`.
- **Reading.**
  `readBudget` reads only the current and the previous hour's files (regular files of at most 4 MiB, plus 64 KiB for lines that writers checking the size at once may add; never through a symlink) and keeps the lines of the last 60 minutes that a strict schema accepts.
  It returns the newest `remaining`, `limit` and `reset` per resource, the top five callers by calls (keyed by `cmd` and `session`; a client line counts 1, a hook line its `calls`; ties by `cmd`, then `session`), and the total.
  Callers are ranked by calls, not points: concurrent callers share one counter.
- **`github budget` check.**
  `klyro doctor` and System > Health show it right after the provider checks.
  With no lines it is ok: `no GitHub calls recorded in the last hour`.
  Otherwise its detail names, for `graphql` and `core` when present, `<resource> <remaining>/<limit> left, resets HH:MM UTC` (or `<resource> reset since its last call`), then `last hour: <n> calls` and `top: <cmd>[ @ <session>] <n>, ...`.
  It warns when `graphql` or `core` has less than 20% of its limit left with its reset still ahead, or when the record cannot be read; it is ok otherwise.
- **`session sign-in` check.**
  Right after the `github budget` check, it says whether sessions, which never get a token variable ("Session sandbox"), have a GitHub sign-in.
  With neither `GITHUB_TOKEN` nor `GH_TOKEN` set where it runs, it is ok and starts no program.
  With one set, it asks `gh auth token` once without the four token variables, and warns when `gh` has no sign-in of its own, with a link to the code host in Settings > General as the fix, where the owner signs in, and `env -u GITHUB_TOKEN -u GH_TOKEN gh auth login` as its command, or when `gh` is not installed or does not answer within 30 seconds.
  It never shows a token or a text of `gh`.
  It does not cover GitHub Enterprise: with only `GITHUB_ENTERPRISE_TOKEN` or `GH_ENTERPRISE_TOKEN` set it is ok and does not say that sessions lost it, since Klyro itself signs in with neither, and its fix unsets only the two variables for github.com.
  System > Health runs in a job, which does not see a variable that only the owner's shell sets; `klyro doctor` in that shell does.
- **The Inbox.**
  `GET /now` lists the check with the other setup checks (kept 5 minutes; up to 10 for the count of `GET /now/waiting`).
  A `github budget` check that is not ok adds an Inbox item, `github budget: <detail>`, linking `/system?tab=health`; other setup checks' warnings stay in System > Health, and only a failed one adds an item.

#### Budget guard

When the owner's `graphql` or `core` budget falls below `github.budgetGuardPercent` of its limit (default 20, 0 to 50, 0 turns it off; not signed) and its reset is still ahead, Klyro slows its own GitHub use until the reset (`src/github/budget-guard.ts`).
The check is `remaining × 100 < percent × limit`, read from `readBudget`'s newest line per resource; when both are low, the one that resets later counts.
An unreadable record is never low.

- **Runner.**
  A run reads nothing: no track, no brief, no claim.
  It prints `GitHub's <resource> budget is below <p>% until <HH:MM> UTC; the runner reads nothing until then.` and returns the `budget` outcome.
  The owner's explicit start (`klyro runner --ticket`, Start worker on the page) and `--peek` are not guarded.
- **Clerk.**
  A run still reads each track, but per ticket it reads only those whose last read had an open PR (`pull` in `clerk.json`).
  Merges, the ready floor, the session watch, folder trust and the stall watchdog run as before.
  Every skipped ticket makes the run count as not having read everything, so no review wait is dropped.
  A ticket whose read fails, or that the owner holds, keeps its open PR on record, so a later low run still reads it.
  The report adds one note, `GitHub's <resource> budget is below <p>% until <HH:MM> UTC: read only tickets with an open PR`.
  A dry run writes no mark.
  A ticket that gets its first PR while the budget is low is read after the reset.
- **`klyro worker wait-review`.**
  Before every read, the first included, it sleeps until 10 seconds after the reset, never past its timeout, and prints `GitHub's <resource> budget is below <p>%; waiting until <HH:MM> UTC before reading` to stderr once per window.
  When the sleep reaches the timeout before the first read, it reads once and ends on that read: merged, closed or approved on its head as a normal read would, otherwise a timeout.
  Approved counts there whatever the checks say.
  A later sleep that reaches the timeout ends as approved when the last read shows the approval on the head and no new review, otherwise as a timeout.
- **Guard hook.**
  After `guardBash` allows a Bash call of a session with a `KLYRO_ROLE`, a command with a `gh` read is refused: `GitHub's <resource> budget for the owner's token is below <p>% until <HH:MM> UTC. Klyro refuses session gh reads until then; writes such as pushing or updating your PR still run, but every GraphQL call, mutations included, counts as a read and waits too. Work on what needs no GitHub read, then try again after the reset.`
  A read is any part the hook counts (`gh api`, `gh pr`, `gh issue`, `gh run`, `gh search`) except these writes: `gh pr create|comment|edit|merge|ready|close|reopen|review|update-branch|lock|unlock`, `gh issue create|comment|edit|close|reopen|delete|lock|unlock|pin|unpin|transfer`, `gh run rerun|cancel|delete`, and a `gh api` call that names a method other than GET (`-X`, `--method`, in any spelling) or carries fields (`-f`, `-F`, `--field`, `--raw-field`, `--input`) with no method.
  `gh api graphql` is always a read, an explicit GET with fields is a read, and a part whose subcommand cannot be read counts as a read.
  The hook reads the setting from `config.json` with `JSON.parse` only, falling back to 20; it loads the budget code only for a command with a `gh` read, never changes a `guardBash` refusal, and allows the call on any error in this step.
  A refused call is not counted in the record.
  `klyro worker push` and `fetch` are not `gh` commands, so they still run.
- **Once per window.**
  Each path logs one line per resource and reset to `<state>/github-budget/guard.log` (600, opened append-only without following a symlink; nothing more is appended at 256 KiB).
  The mark `guard-<who>-<resource>-<reset>` (`who`: `runner`, `clerk`, `wait-review`, `hook`), created exclusively without following a symlink, decides the first.
  A line holds the time, the path, the resource, the percent and the reset, never a token or command text.
  Pruning deletes marks whose reset is more than 2 hours past and empties `guard.log` at 256 KiB.

## Identity

**Built so far.**
Passkey sign-in in the server of both pages, the localhost page and the Tailscale page, behind the config key `identity.signIn`, and the sign-in screen of each page (see "Web UI").
Sign-in is on by default: a config without the key, or no config file, means on, for a new install and an existing one alike, and only `false` in the config turns it off.
The server side of OAuth for MCP clients, on both pages and only while sign-in is on (see "MCP clients" below), the page where the owner approves a client, and the MCP endpoint (see "MCP server", Over HTTP).
The mobile app's sign-in on the Tailscale page, with which it reads the API and, once the owner granted it `answer` and registered its signing key, answers and withdraws decisions (see "The mobile app" below).
`klyro config set identity.signIn false`, in a terminal outside Klyro sessions, turns sign-in off, and `true` turns it on again.
The first sign-in of a passkey with no device record needs a code from `klyro identity code`, on either page; a new device registers on the Tailscale page with a code from `klyro remote enroll`, which signs it in too.
While remote access is on, `klyro identity code` and `reset` say so.
Check that the registered passkey is yours before its first sign-in (`klyro passkey status`), and run `klyro passkey remove` first if it is not: a passkey something else registered while sign-in was off would be one that can sign in with a code.
The server reads the key again within 5 seconds and fails closed: a config that cannot be read keeps the last value, on when there is none yet, and a deleted one means the default, on.
A stream or terminal already open ends with its session, and one opened without a session ends within 10 seconds after sign-in is turned on (see "Browsers" below).
The page lists the signed-in devices and the approved OAuth clients, revokes one of either, and signs out everywhere (see "Enrolling and recovery").
Sign-in holds against local processes with remote access on too: one that reaches the Tailscale listener on loopback and forges its headers still has no token.

**An existing install** meets sign-in with the update that made it the default, unless its config says `false`.
The update makes no device record for a passkey registered before devices were recorded, so its first sign-in, on either page, needs a code from `klyro identity code`; an install with no passkey registers its first one with such a code.
The `identity` check of `klyro doctor`, which `klyro update` prints after it changed something, says so while no sign-in device is recorded and names the command; it warns too while sign-in is off.
With the scheduled jobs installed the update restarts the inbox, which closes every open stream and terminal.
An inbox started by hand, with no jobs scheduled, keeps the old code and its old default until the owner restarts it.
A program of the owner's own that calls the API without a session's token, or the mobile app's on a route that takes it, is refused with 401.

**Planned, not built.**
The rest of klyro-sh/klyro#174 (passkey sign-in), #626 (step-up), and the mobile app's event stream and actions implement this section.
Until they land, "Decision inbox", "Remote access" and "MCP server" describe how Klyro behaves today: where the owner turned `identity.signIn` off, the local page trusts any local process that sends `X-Klyro: 1` with a localhost Host and Origin, the Tailscale listener checks only the owner's Tailscale login, and in every case `settings.log` and a decision's answer record only the channel they came through.
Who made a change in the web app or with a command in a terminal is in the activity log (see "Actor on every record"), and a finding or friction entry from an HTTP MCP client holds that client's id.

### Owner and clients

Klyro has one owner (see "Goals").
The owner reaches Klyro through five kinds of client:

- **Local browser:** the page at `http://localhost:<inbox.port>`.
- **Remote browser:** the Tailscale page (see "Remote access").
- **Mobile app:** the planned Flutter app (see "Native app keys").
- **MCP client over HTTP:** the owner's MCP client through the MCP HTTP endpoint (see "MCP server").
- **CLI:** `klyro` in a terminal, and stdio `klyro mcp`.

Each enrolled browser, mobile app or HTTP MCP client is a **device**, kept as a record with its `id`, `kind` (`local-browser`, `remote-browser`, `mobile` or `mcp`), `label`, `enrolledAt`, `lastSeenAt`, its credential's algorithm, and its scopes.
An HTTP MCP client's record, and today the mobile app's, lives in `identity/oauth.json`, not in `devices.json` with the browsers.
The CLI is not a device.

### Adversary

Sign-in protects the portal against:

- **Klyro sessions.**
  Workers and managers may follow instructions injected through GitHub text.
  The guard and the sandbox hold them (see "Session sandbox"), but a session that reaches the local port with an HTTP client must not act as the owner.
- **Processes of other OS users** on the same machine, which can reach the loopback port.
- **Other localhost listeners,** such as a dev server on another port, and the pages they serve.

Processes of the owner's own OS user outside Klyro sessions stay trusted, as "Threat model" says: they can read Klyro's state files directly, so sign-in does not try to stop them.

### Credentials per client

- **Browsers.**
  Passkey sign-in (WebAuthn) creates a server-side session.
  Its token is an opaque random value of at least 256 bits; the server stores only its SHA-256 hash.
  The page keeps the token in its own origin's `localStorage` and sends it as `Authorization: Bearer <token>` on every API call.
  It is not a cookie: cookies on `localhost` are shared across ports, and `SameSite` does not separate ports, so every localhost listener would receive it.
  `localStorage` is isolated per origin, port included.
  The event stream is read with `fetch` (see "Web UI", Live updates), so it sends the header too.
  The web terminal's WebSocket cannot send headers, so the token goes in its first message, and the server closes the socket with 1008 before it accepts any key when the token is missing or invalid.
  A session ends after 12 hours idle or 7 days after sign-in, whichever comes first.
  A session may be bound to the tailnet address it was issued to; its token then counts only from that address.
  Every session of the Tailscale page is bound to the address that signed in, so a device whose address changes, from IPv4 to IPv6 too, signs in again.
  Sessions of the localhost page are bound to none.
  Both pages share the limit of 20 sessions; a new one past it ends the oldest.
  A device's `lastSeenAt` is at most a minute behind the last use of any session it had, also after that session ended.
- **What is open ends with its session.**
  An event stream or web terminal, on either page, lives only as long as a new request with the same token would be let in (`src/web/open-sessions.ts`).
  One made to end through this server (a sign-out, a revoke, signing out everywhere, the removal of a passkey on the page) ends at once.
  One whose session another process ended, or that ended by age or idleness, ends within 5 seconds, and one opened without a token within 10 seconds of sign-in being turned on.
  A sign-in file that cannot be read ends it, as it refuses a request.
  While sign-in is off nothing ends.
  The server detaches the terminal's tmux client, drops what still comes and frees the place before it closes the connection, and cuts one whose other side does not answer.
  One timer serves everything open, a look reads each file at most once, and nothing runs while nothing is open.
  An open stream alone does not keep a session; keys typed into a terminal do, with at most one write a minute, and so does a visible page, which reloads by itself, up to the 7 days.
- **New devices and clients.**
  The owner is told of each new device and each client approved for the first time: an item in the Inbox that stays until they say "It was me" or revoke it (`src/identity/notices.ts`).
  `identity/notices.json` lists the confirmed ones, `device:<id>` or `client:<id>`; any other device or approved client is a notice.
  A file that is missing or broken confirms nothing, so it hides nothing.
  While sign-in is off there is no item.
  - **First start.**
    `klyro inbox serve` makes the file when it is missing, with every device and approved client there is, so an update tells of nothing that was there before.
    It never changes a file that exists.
    A list it cannot read is left out, with one line in the log, and what is in it shows as new later.
    A file that cannot be made stops nothing.
  - **The item** names the device or client by the page it was added on and the first 8 characters of its id, never by its label, name or address: a client chooses its own name, and the mobile app reads the item.
    Settings > Access shows both beside the same short id.
  - **Who may confirm.**
    It needs the signature a revoke needs, and the device of the request's live session decides.
    A browser on Klyro's Mac may confirm anything, itself too, and so may a device that is confirmed itself.
    Where no device is confirmed and none is on the Mac, the one that signed in first may, and is confirmed with it.
    Any other is refused, so a stranger's new browser on the Tailscale page confirms neither itself nor a client it approved.
    All of it is read, decided and written under the file's lock, and ids of devices and clients that are gone never count and are dropped at the next write.
  - A wider scope for an approved client is no new notice, nor is a sign-in with a passkey some device already has.
    After `klyro identity reset` each device shows once more as it signs in.
- **Local sign-in host.**
  Sign-in happens only on Host `localhost:<inbox.port>`, the local passkey's relying party.
  A request for `127.0.0.1` or `[::1]` on that port is redirected to `localhost`.
  The local and Tailscale origins have separate sessions, each bound to the relying party its passkey was registered on.
- **Sign-in passkeys are the existing signers.**
  The local passkey (`passkey.json`) signs in on the localhost page, and the remote passkeys (`remote-keys.json`) sign in on the Tailscale page.
  There is no second passkey store.
  A browser's device record points at its passkey's credential id.
  Sign-in needs that record, active: a passkey whose device was revoked, or that has no record (after `klyro identity reset`), signs in again only by enrolling (see "Enrolling and recovery").
  Its signatures over decisions and actions still count until the owner removes the passkey itself.
- **Mobile app and HTTP MCP clients.**
  OAuth 2.1 authorization code with PKCE, `S256` only.
  A redirect URI must match one of the client's registered URIs exactly, but for the port of an `http` one on `localhost`, `127.0.0.1` or `[::1]`, which may be any.
  Clients register through dynamic client registration, and a new client gets no token until the owner approves it once, in a signed-in browser with step-up: on the localhost page, or on the Tailscale page with a remote passkey, so a headless box needs no local browser.
  After that, every authorization request still needs the owner signed in in the browser that makes it and pressing Approve; no code is issued without both, so a local process that knows an approved client's id and redirect URI gets nothing.
  The server, not the client, sets a client's kind: a client whose one registered redirect URI is the app's address is the mobile app, and every other client is an MCP client.
  The approval page shows the name, the scopes held and requested, the exact redirect URIs, and which kind asks.
  A mobile client on loopback cannot exist: the app's address is the only one that makes a client the app.
  A client gets at most its kind's default scopes (see "Scopes"): no OAuth client ever gets `admin`.
  Access tokens are opaque, last 1 hour, are checked on the server, and are bound to one Klyro resource with RFC 8707 resource indicators: the mobile app's to the API (`/api/v1`), an MCP client's to the MCP HTTP endpoint.
  A token issued for any other resource is refused, so an MCP token never reads the API's raw views, which skip the MCP server's escaping and its no-secrets rule.
  Refresh tokens rotate on every use and last 30 days.
  Using a refresh token a second time revokes that client's whole token family.
  No JWT access tokens.
  The mobile app's device key (see "Native app keys") is its passkey for step-up and signatures.
- **MCP clients (built).**
  One OAuth server per page, whose issuer is the page's origin; a client, its approval and its tokens count only there.
  - **Registration.**
    1 to 5 redirect URIs of at most 500 characters: `https`, or `http` on exactly `localhost`, `127.0.0.1` or `[::1]`, with no user info, fragment, dot segment, space or backslash, and never the page's own address.
    The name is optional and cut to 80 characters.
    Every client is public (auth method `none`), and nothing else it sends is stored or fetched.
    At most 20 clients wait for approval per origin, each for 24 hours; one more replaces the oldest that has waited 10 minutes, or answers 429.
  - **Request.**
    A redirect URI equals a registered one as text, except that an `http` one on a loopback host matches on any port but the page's own; the three loopback hosts stay different from each other.
    The code goes to the exact URI of the request, which the owner sees, the passkey signs and the token exchange compares.
    PKCE `S256` is required, `resource` is `<origin>/mcp` or absent, and the scopes granted are the asked ones among `read` and `records`, or both when none is asked.
  - **Approval.**
    A new client, or one that asks for a scope it does not have, needs a passkey signature over the page's origin, the client's id, name and redirect URIs, the resource, the exact request and every scope the client will then hold.
    It is a challenge kind of its own, single use, two minutes.
    The record keeps when, which scopes and which passkey; a wider approval replaces all three.
    Just before it saves, the server checks that the client is unchanged and the passkey still registered, and just before it makes a code, that sign-in is on and the session live.
    At most 20 clients are approved.
  - **Tokens.**
    A code lives 60 seconds in memory and is good once; a second use ends the tokens it gave.
    A client has one token family, which a new exchange replaces.
    Its two newest access tokens count, each for 1 hour.
    A refresh token carries its family's name beside its secret, both stored only as SHA-256, so any used one, however old, ends the family.
    `POST /oauth/revoke` ends the family and keeps the approval.
  - **Removal.**
    A client goes with its app signing key, if it has one (see "Native app keys"), and its phone gets no pushes any more (see "Push notifications").
    Removing a passkey removes the clients it approved, on either page; replacing the local passkey keeps them.
    `klyro identity clients` lists the approved clients of both pages, with their scopes and when each was approved and last seen, and the waiting ones; `klyro identity clients revoke <id>` removes one, approved or waiting, with its tokens, and frees its place.
    Settings > Access lists the approved ones too, and Revoke there removes one in the same way, signed with the passkey, from a phone as well.
    `klyro identity reset` removes every client.
    Both name each client's kind, which is worked out from its address.
    When a client was last seen is written at most once a minute, and no call waits for it.
    Signing out, a session's end and a restart change no client or token, a restart drops codes, and while sign-in is off nothing is accepted.
    No API route accepts an MCP client's token.
- **The mobile app (built for reads, for its own phone and for decisions).**
  The app is an OAuth client like the MCP clients above, and all of it holds for the app but for this:
  - **Its address** is `sh.klyro.app:/oauth/callback` (owner decision `mobile-app-redirect-address`, 2026-12-24).
    Only the Tailscale page takes it, as a client's only redirect URI and as exactly this text; beside another address, in any other spelling, or on the localhost page the registration answers 400, as every private scheme does.
    The app reaches Klyro only over Tailscale, also while it is developed.
  - **Its kind** follows from that stored address and nothing else a client sends, and is not stored.
    It says where the answer goes, not who asks: any program can register this address, and another app on the phone could claim the scheme, so Klyro cannot check that a client is the app.
    PKCE keeps a code useless to an app that did not start the request, and one that did still needs the owner's approval.
  - **What it gets:** the resource `<origin>/api/v1` and the scopes `read` and `answer`, the ones it asks for.
    A request that names no scope gets `read` alone, and one that names scopes without `read` is refused with 400.
    `act` may be asked for and is left out; the token answer's `scope` says what was granted.
    A client that holds `read` and asks for `answer` needs the owner's passkey again, over every scope it will then hold.
    Its earlier tokens stay `read`: a refresh keeps its grant, and one that asks for more is refused, so the app sends no scope there.
    The metadata of the authorization server names `answer` among `scopes_supported` on the Tailscale page only, and the MCP resource's never does.
    Each kind is refused the other's resource, in the request, the exchange and a refresh.
  - **Before it has a device key** the app reads (owner decision `mobile-app-reads-before-device-key`, signed 2026-12-24) and can register its phone for push notifications.
    `answer` can be granted before there is a key, but opens nothing until the owner registers one on the Mac (see "Native app keys"); `act` will wait for one too.
  - **Going back to an older Klyro.**
    - To one that has the scope `answer` but cannot grant it (from klyro-sh/klyro#765 on), nothing more is needed: it reads `identity/oauth.json` as before.
      No client can newly get `answer`, and one that has it keeps it until the owner revokes it with `klyro identity clients revoke <id>`.
    - One from before klyro-sh/klyro#765 cannot read the file once a client holds `answer`.
      No client's token counts there, MCP clients included, no client can be listed or revoked, and browsers stay signed in.
      There are two ways out:
      1. Before going back, revoke each client that `klyro identity clients` shows with `answer`, with `klyro identity clients revoke <id>`.
         That removes its key too, so answers it signed that nobody acted on yet stop counting and are answered again.
      2. Afterwards, run `klyro identity reset`.
         It keeps the keys and the signed answers, but ends every client and signs out every browser, and each needs a code to sign in again.
  - **Its token** opens only the API routes that declare it (see "API", The mobile app's token), and is not bound to a tailnet address, since a phone's may change; the listener still lets in only the owner's untagged devices.
- **Where OAuth is served.**
  The authorization endpoints and the MCP HTTP endpoint are served on the loopback listener, and on the Tailscale listener while remote access is on.
  Nothing binds a non-loopback address, as today (see "Remote access", The listener).
- **CLI.**
  Trusted as the OS user, as today, with no sign-in.
  Stdio `klyro mcp` stays a CLI client: it keeps today's tools without scopes, and its writes hold the session `owner` (see "Actor on every record").
- **Kept checks.**
  `X-Klyro: 1` and the Host and Origin checks stay, as defences against CSRF and DNS rebinding.
  Once sign-in is on, they no longer prove who is acting; the token does.

### Scopes

Five scopes:

- `read`: the views in "API"'s Read views row and the event stream (Health, Improve, Memory, Activity, SBOMs, Roles and the admin views need `admin`); for an MCP client, the MCP read tools;
- `answer`: answer and withdraw decisions; of the OAuth clients only the mobile app can be granted it, with the owner's passkey;
- `act`: the owner actions on tracks, sessions, tickets, findings and jobs, away mode, and the web terminal;
- `admin`: settings, switches, roles, prompts, passkeys, devices, remote access, updates, Health, Improve, Memory, Activity and SBOMs;
- `records`: only `finding_add` and `friction_add`.

Defaults per client:

| Client | Scopes |
| --- | --- |
| Browser session (local or remote) | `read`, `answer`, `act`, `admin` |
| Mobile app | `read`, which also lets it register and remove its own phone for push notifications; `answer` when it asks for it, which counts only once it has a device key; `act` (planned), which will need one too |
| HTTP MCP client | `read`, `records` |
| CLI and stdio `klyro mcp` | none: trusted as the OS user |

With no `admin`, the mobile app changes settings and starts updates only through a signed-in remote browser.
Once sign-in lands, this replaces "Remote access"'s plan that the Flutter app does both with a remote signature.

**Scopes never widen a route's remote rule.**
A `local-only` route still needs `remote.full` over Tailscale, and a `local-always` route is never served over Tailscale, whatever scope a token holds.
A route answers only when both its remote rule and its scope allow it.

### Step-up

Some actions need a passkey assertion made on that device within the last 5 minutes:

- enrolling or renaming a device;
- approving an OAuth client;
- turning `remote.full` on.

Revoking a device and signing out everywhere only take access away: they need the signature an admin action needs, over exactly that action, and no step-up.

Enrolling a device and approving an OAuth client need an assertion over that exact device or client, made for it, not any recent one.

**Approving a merge in the web app is signed each time,** by the owner's decision of 24 December 2026 (`step-up-which-actions`), once the Mac has a passkey, on the localhost page and over Tailscale alike, also on a track whose `require_signature` is off.
No recent assertion stands in for it.
Both ways are covered:

- the Approve merge button (`POST /tickets/approve-merge`), signed over exactly that ticket.
  The signature does not name the PR's head: the clerk's checks and the review guard that.
  A track that requires signatures still refuses the button;
- an answer to a merge question, whichever option is chosen, signed as any signed answer is.
  That is every decision whose id starts with `merge-`, in any letter case and whoever posted it, since the clerk reads the newest decision of its question's id chain and a session can post the next one.
  A `passkey.json` that cannot be read counts as a passkey here.

This is about how a page takes an answer, not about which answers count: one given with `klyro decision answer` in a terminal, or on a page before this rule, counts as `require_signature` says.
`klyro ticket approve-merge` and `klyro decision answer` ask for no passkey, and stay refused in every Klyro session.
Withdrawing a merge question needs no signature where its answer would count without one.
By the same decision, typing into a session (the web terminal, a sent message, a menu choice) needs no signature.

**Step-up adds to a per-action signature and never replaces it.**
Every action this document signs today still needs its signature over the exact change, single-use and expiring after two minutes (see "Decision inbox", "Web UI" Signed changes, "Roles" Safety, "Remote access" and "Remote signing"), and that signature also counts as step-up for the action it signs, and for no other.
Those signed actions are:

- `askFirst` answers while the track's `require_signature` is on;
- approving a merge on a page, with the button or as an answer to a merge question, on every track;
- trust-folder answers, repo-trust answers and batch trust answers;
- settings and switch changes: through `POST /settings` over Tailscale; on the localhost page, and through the routes `remote.full` opens over Tailscale, once a passkey is registered, a change that weakens a safety check, every Safety, Housekeeping and Access change, and every change of the runner or the providers in General (over Tailscale with a remote passkey, except the keys that stay on the Mac);
- role prompt changes, once a passkey is registered, over Tailscale with a remote passkey;
- away mode over Tailscale;
- updates over Tailscale;
- admin actions: replacing the passkey, setting up or turning off remote access, an enrollment code, removing a device's passkey, revoking a signed-in device, revoking an approved OAuth client, confirming a new device or client, signing out everywhere, and uninstalling the jobs.
  A phone signs only turning remote access off, removing a device's passkey, revoking a device, revoking a client, confirming a new one, signing out everywhere and uninstalling;
- changes of the environments, on the localhost page only and refused while no passkey is registered: a secret's entry or a broker command in an environment, binding an environment to a track or a repo, and removing a track's binding while a repo has an environment (see "What needs the owner's signature").

The mobile app's device key counts as its passkey for both.

### Actor on every record

**Built for the web app and for terminal commands.**
Every change the owner makes in the web app, on Klyro's machine or over Tailscale, or by typing a `klyro` command in a terminal, leaves one line in `activity-log.jsonl` that says who made it:

```json
{ "at": "<ISO time>", "actor": { "client": "local-browser", "device": "<device id>" }, "signed": true, "action": "postSessionStop", "subject": "klyro-worker-o-r-3", "ok": true }
```

- **`actor`.**
  `client` is `local-browser`, `remote-browser`, `mobile`, `mcp` or `cli`; the first two, one per page, `cli`, for a command in a terminal, and `mobile`, for a decision the mobile app answers or withdraws and for its phone registered or removed, are written today.
  `device` is the id of the device whose live session sent the request, as the sign-in store has it before the action runs, never as the request says it.
  For `mobile` it is the id of the OAuth client whose access token let the request in.
  It is null while sign-in is off, or when it cannot be found out, and always for `cli`.
  The log keeps the id alone, so a device revoked later is no longer known by name.
- **`signed`** is true only when a signature of a passkey, or for a decision answer of the app's key, over a change was checked and accepted for this very request.
  An assertion that nobody checked, as with no passkey registered or for an answer that needs none, counts as none.
  It is always false for `cli`: a command checks no passkey.
- **`action`** is the route's id in the API (see "API").
  `src/web/activity.ts` lists every `POST` route either as recorded or as not, and a test fails for one in neither list.
  Not recorded are the challenges, what only reads (a session peek, the runner's `peek`, the clerk's `dryRun`, a check for updates), denying an OAuth client, signing in and out and registering a passkey; replacing one is recorded at its signed step.
  For a terminal command it is the command's names, such as `track set`.
  `src/terminal-activity.ts` lists every command either as recorded or as not, by its full name but for the groups `worker` and `hook`, and a test fails for one in neither list or in both.
  Not recorded are the commands that only read or print, those that write a report or a copy only (`snapshot`, `scorecard`, `memory-digest`, `api openapi`, `check scan`, `prove`), those only sessions, their runtime or Klyro itself run, `local-ask`, the servers and `session attach`; nor is a recorded one with an option that makes it change nothing or that Klyro starts it with (`--dry-run`, the runner's `--peek` and `--scheduled`, the update's `--scheduled`, `--auto` and `--from-page`).
- **When a terminal command leaves a line.**
  Only when neither `KLYRO_ROLE` nor `KLYRO_SESSION` is set, since a session's command is not the owner's, and when its standard input or output is a terminal: a scheduled job, or a command that the web app or an update starts, has neither.
- **`subject`** says what the action was done to: a decision's id (for a batch, as many whole ids as fit and how many more), a config key, a track and its switch, a ticket, a session's name, a finding's, fact's, device's or OAuth client's id (for a command or a request of the page on several findings each id once, as many whole ones as fit beside the track or ticket and how many more).
  It is left out when an action has none, escaped, and at most 200 characters.
  No line holds a value, a message to a session, the option chosen, a note, a reason, a prompt, a track's name, a port, a token, a code or a label.
  For a terminal command a track, ticket or repo is written as Klyro writes it, never as typed, and any other argument only when it is 1 to 200 letters, digits and `._:-`; else the line has no subject.
  After a failure only a track, a ticket, a repo and the role before a ref stay, since a message or token typed in the wrong place can look like an id.
- **`ok`** is false when the action failed or may be incomplete: an answer that says so, or an error after which the change may have been made.
  A refused request (any answer from 400 to 499) leaves no line.
  A terminal command that marks its run as failed, or throws an error the web app would not answer that way, writes false; one that throws an error the web app answers below 500 was refused and leaves no line, as does a usage error.
  A command that ends well writes true, also when it found nothing to change.
- **Writing.**
  `dispatch` (`src/web/server.ts`), which both listeners call, writes the line once the action ended and before its answer goes out.
  It waits at most 2 seconds for the log's lock.
  When the line cannot be written, the action stays done, its answer is the same, and Klyro's own log says that a line is missing, with nothing of the request.
  For a terminal command `buildProgram` (`src/cli.ts`) writes it through `src/terminal-activity.ts` once the command ended or threw, with the same wait.
  When it cannot be written, the command's output, error and exit code stay the same, and one line on standard error says so, with no argument of the command.
  Ctrl-C or a crash loses the line.
- **Keeping.**
  Once the file is over 1 MiB it is rewritten with its newest 2,000 lines.
  It is a recent history, no audit that withstands tampering: a process of the owner's OS user can write a line.
  A reader skips a line that does not parse or holds a field or client it does not know, and keeps an action it does not know.

**Why `by` stays.**
`settings.log` and a decision's answer keep `by` (`"page" | "cli" | "remote"`, the channel alone).
`settings.log` gained one field, `change` (see "Data and state"): an older Klyro still reads such a line after a rollback, because it picks only the fields it knows.
A decision's answer keeps its format: a decision file's schema is strict, so after a rollback an older Klyro could not read an answer with a new field; and one log for every action gives the Activity page one source.
Changes made before the log have no line, and none is made up from old records.

**What does not write it yet:** keys typed into the web terminal (klyro-sh/klyro#626) and writes through MCP.
A finding or friction entry written through MCP names its client itself: the session `mcp:<client id>` from an HTTP client, and `owner` from stdio `klyro mcp`.
A command with no terminal, such as from the owner's own script, stays out: nothing tells it from a job.

**Where it shows.**
The System page's Activity tab lists the log and filters it by client and device (see "Web UI").

### Enrolling and recovery

- **First passkey.**
  Once sign-in is on, while no local passkey exists (a fresh install, or after `klyro passkey remove`), the localhost page registers one only with a one-time enrollment code that `klyro identity code` prints in a terminal.
  The code has the limits below, and the command refuses to run in a Klyro session (see "No session can mint a code").
  While sign-in is off, the first registration needs no code (see "Decision inbox"); while it is on, another OS user's process or a Klyro session must not become the local signer by registering first.
  So registration then takes only a code's challenge or a replacement's, and refuses options issued before sign-in was turned on, before anything is saved.
  A replacement counts only while the passkey that signed for it is still the registered one, so one asked for before `klyro passkey remove` registers nothing after it.
  The code is taken when the options are issued, so a cancelled prompt costs it.
- **Before the first passkey.**
  While sign-in is on and no local passkey exists, every API call but the open routes (see "API", Sign-in) is refused.
  The app's static pages are still served without a token: they hold no data of the owner's, and the page needs them to sign in or register.
- **Further devices.**
  Enrolled from a signed-in browser with step-up: the browser makes a one-time enrollment code for that device, and the device registers its passkey with it.
  `klyro remote enroll` in a terminal stays the other way, as today.
  No passkey is registered with neither.
  Built so far: over Tailscale a passkey is registered with a code from `klyro remote enroll` or the local Settings page, sign-in on or off, and its device is recorded with it, so its later sign-ins need no code.
  A passkey registered before devices were recorded has no record.
- **A kept passkey with no device record** (after a revoke or `klyro identity reset`) signs in on the sign-in page of its own origin with its assertion and a one-time code from `klyro identity code` or `klyro identity reset`, the localhost page and the Tailscale page alike.
  That creates its device record and changes no passkey file.
  A code from `klyro remote enroll` signs in no passkey, and one from `klyro identity code` registers none over Tailscale.
- **Recovery from lock-out.**
  Runs from the CLI as the OS user: `klyro identity reset` revokes every session, OAuth client with its tokens and device record, forgets every phone in `identity/push-phones.json`, and prints a new one-time enrollment code.
  It does not touch `passkey.json`, `remote-keys.json` or `identity/device-keys.json`, so signed answers keep counting as signed; `klyro passkey remove` and `klyro remote keys remove` stay the way to drop a signer.
  `GET /identity` answers these paths as `recovery`: with no passkey, or a lost one, `klyro passkey remove` if needed, then `klyro identity code`, and register with the code; with a passkey the page does not know, `klyro identity code` and sign in with the code; locked out, `klyro identity reset`, or `klyro config set identity.signIn false`, which every Klyro session is refused.
  The Tailscale page's `recovery` names, with no passkey on this device, `klyro remote enroll` and registering with the code; the other two paths are the same, each in a terminal on Klyro's machine.
- **Code limits.**
  Every enrollment code has the limits of `klyro remote enroll`'s codes: good for ten minutes, one registration and five wrong tries, and only its hash is stored (see "Remote signing").
- **Revoking a device** (Settings, Access) removes its record and every other record of the same passkey, ends their sessions at once, and closes what they have open.
  Browsers that share a synced passkey are one device and are revoked together.
  The passkey stays registered: it signs in again only with a one-time code, and it can still sign answers until the owner removes it.
  The OAuth clients the passkey approved, MCP clients and the mobile app, keep their access and refresh tokens: Revoke under Approved clients in Settings > Access, or `klyro identity clients revoke <id>`, ends one, and removing the passkey or `klyro identity reset` ends them.
  The mobile app's signing key ends with its client on each of these paths but the reset, which leaves it signing nothing (see "Native app keys").
- **Signing out everywhere** (Settings, Access) ends every session of both pages, the caller's too.
  Devices, passkeys and OAuth clients (MCP clients and the mobile app) stay, so each browser signs in again with its passkey and no code.
- **A lost device.**
  Remove its passkey (`klyro remote keys remove <id>`, or under Remote access in Settings): a revoke alone leaves a passkey that can sign answers.
  The removal ends the device's sessions, the OAuth clients it approved, and what it has open, within 5 seconds, while sign-in is on.
  While sign-in is off nothing open ends: run `klyro remote off` too, which closes it within 30 seconds.
  Remove the device from your tailnet as well.
- **No session can mint a code.**
  `klyro identity code`, `klyro identity reset`, `klyro identity clients` with its `revoke`, and every other command that prints an enrollment code refuse to run when `KLYRO_ROLE` or `KLYRO_SESSION` is set, even empty, as `klyro mcp` does (see "MCP server").
  The guard refuses them in every role, by name, path, package runner or `env` prefix, and a worker's deny rules cover them.

### Crypto

- Tokens and session ids are opaque random values, checked on the server, which stores only their hashes.
- Hashes are SHA-256 or stronger.
- No classical-signed tokens: no JWT or other self-contained signed token that a client presents without a server lookup.
- Each credential records its algorithm: a passkey's COSE algorithm, inside its stored public key (label 3) and in the record of each device it signed in; a device key's `algorithm`, `ES256`.
  Settings > Access shows it for each passkey and signed-in device, by the crypto inventory's name, with whether it is quantum-safe; one Klyro does not know is shown as not known.

These rules come from [docs/security/crypto-policy.md](docs/security/crypto-policy.md) (klyro-sh/klyro#153).
Where this section and the policy differ, the policy governs.

## Platform layer

Everything that differs between macOS and Linux sits behind `src/platform/`.
The rest of the code never calls an OS-specific tool directly.
[The secret store](#the-secret-store) is an exception: `src/secret-store/` calls the OS keychain's programs itself, and knows what they need on each system, since only the store may use its key.

| Concern | macOS | Linux |
| --- | --- | --- |
| Scheduled jobs | launchd agents | systemd user timers and services |
| Keeping awake while working | `caffeinate -i` | `systemd-inhibit --what=idle:sleep`, used only when a probe shows it works |
| Paths | XDG layout on both: `~/.config/klyro`, `~/.local/state/klyro` | same |
| Signing | WebAuthn passkeys on `http://localhost:<inbox.port>`, and on the ts.net page with remote access | same, the local page reached through an SSH tunnel |
| Sessions | `claude` CLI under tmux on both | same |

`klyro install` writes the units for the platform it runs on.
Each job gets the installing shell's `PATH`, `LANG`, `KLYRO_CONFIG_DIR`, `KLYRO_STATE_DIR`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `CODEX_HOME`, where set; run it again after changing one.
`klyro doctor` checks them.
The job `egress` is there only while `sessions.network.egressProxy` is on or a session still uses the proxy (see "The egress proxy"); `klyro doctor` and `./zuke setup` count it while the setting is on, and `klyro uninstall` removes it too.
Restoring sessions after a reboot uses the runner job, which runs after a reboot and every `runner.intervalMinutes`, and installs nothing new.

**Setup wizard.**
`./zuke setup` walks a new owner through installing Klyro in a terminal.
It is a build target, not a `klyro` command, so the CLI stays the list of commands scripts and sessions call.
Its steps: the tools (offering `brew install` on macOS, `gh auth login`, and each AI runtime's sign-in, such as `claude auth login`, when its probe says it is signed out), the clone, `klyro` on PATH (`npm link`), the settings (time zone, session limit, a free inbox port), `klyro install`, `klyro doctor`, the passkey (while sign-in is on it says that the page asks for a one-time code, and offers to run `klyro identity code` on the owner's terminal before it opens the page; it never captures or keeps the code), a first track and its manager, and Tailscale (`klyro remote setup` and `enroll`).
Each step looks at what is in place first, so a second run only does what is missing; every change goes through the `klyro` CLI, and nothing changes without the owner's yes.
It refuses to run without a terminal.

### Updating

The jobs run `dist/bin.js` from the owner's clone with the Node that ran `klyro install`.
`klyro update` updates that clone:

1. It refuses a clone with local changes, or with commits the branch it tracks does not have.
2. It fetches, finds the target (see "What an update follows"), checks that commit out in a worktree at `.klyro-update/`, and runs `./zuke smoke` there.
   A failed build changes nothing.
3. It waits for any runner or clerk run in progress and holds their locks, so none starts.
   It fast-forwards the clone and renames the built `dist/` and `node_modules/` into place, `dist/` out first and in last, so no job starts old code against new modules.
   The old ones wait in `.klyro-previous/` until `klyro --version` starts on the new build.
   If it does not start, they go back.
   A `klyro` command that was still loading its modules when they were renamed fails to find one (`ERR_MODULE_NOT_FOUND`) before any of its code runs; it then waits while `.klyro-previous/` exists (at most 30 seconds) and runs the same command once more in a new process, on the new build (`src/reload.ts`), passing SIGTERM and SIGHUP on to it so a stopped job leaves no rerun behind.
   A command still missing a module on that rerun fails as before.
   An update refuses to start while `.klyro-previous/` holds what an interrupted one left.
4. Still holding those locks, if any job is scheduled, it runs `klyro install` again.
   That restarts the kept-running inbox and records the Node running the update.
   It ends with `klyro doctor`.

The compile step stamps `dist/build.json` with its commit.
`klyro doctor` warns when the clone is behind what it follows, or the stamp names another commit.

**What an update follows.**
`updates.channel` is `release` (the default: only the newest release the owner signed) or `branch` (the branch the clone tracks, where no signature is checked; for people who work on Klyro).
An install that names no channel follows releases.
One past the newest release, such as a fresh clone of `main`, stays where it is until the next one.
Every reader of the target takes it: `klyro update`, System > Updates, auto update, the `daily` job and doctor's `klyro` check.
A config that cannot be read counts as `release`, so a broken file never loosens the check; `klyro update` then says so and asks for the repair.
A change from the page is signed.

- **On `release`** a reader that fetches gets the tracked branch and the version tags, and never moves a tag the clone has.
  The highest `vX.Y.Z` above the installed commit is the only candidate.
  Its tag must be signed by a key in `.github/allowed_signers` of the installed commit, its commit must follow the installed one and be on the tracked branch, and exactly that commit is built.
  The run checks this itself, whatever a page or a tick found before.
- **One order.**
  Each reader gives the first reason that applies: not a clone, local changes, no upstream, a failed fetch, commits the upstream lacks, then the release's own result (nothing newer, refused, no key to trust, or not checkable).
  On `release` all of them use one sentence per reason, which ends with a next step, and name no release while something else blocks the update.
  Doctor says `follows signed releases`, and offers the Update button only where an update can go ahead.
  On `branch` doctor's `klyro` check stays silent about local changes, local commits and a missing upstream.
- **A failed fetch** stops a run and skips a tick.
  A check from the page and doctor say that they could not fetch, and judge the tags the clone holds.
- **A rejected tag.**
  When the remote has another tag under a name the clone holds, the fetch fails.
  A check or a run then writes `<state>/update/rejected-tag.json` with the tag and the id the clone has for it, so that System > Updates, which does not fetch when it is only shown, is blocked as well.
  A fetch by either that works removes the file.
  The page ignores a record it cannot read, and one whose tag the clone no longer holds at that id.
  Doctor goes by its own fetch and leaves the file alone.
- **First trust.**
  An installed commit without a signers file has no key to check with.
  Only `klyro update` that the owner types, outside every Klyro session and with standard input and output both terminals, then trusts the file of the release's own commit; it prints the tag, the commit and each key's name, type and fingerprint, then asks yes or no before anything changes.
  Only yes goes on, with exactly the commit it showed.
  Any other answer, Ctrl-C or the end of input stops with exit code 1 and leaves the last run's status and output.
  No option skips the question.
  Every other path installs nothing and names that command.

Every run, from the terminal or the page, writes its status to `<state>/update/status.json` and its output to `<state>/update/update.log`; the next run replaces both.
A run the page starts also has its process's own output in `<state>/update/launch.log`, so one that dies before it records itself still shows why in System > Updates.

**System > Updates and the changelog.**
Each pull request to Klyro adds one entry, `changes/<branch-name>.md`, with a `type` (`feature`, `fix` or `change`) and a sentence or two for the owner (format in `changes/README.md`).
The header of an entry may also hold `security: true`, and no other value: the pull request fixes a security problem that users should get without waiting for the next planned release.
The release reminder reads it, and `GET /updates` gives it as `security`.
On a pull request, the build's `changelog` target fails without one, unless GitHub reports Dependabot as the pull request's author: it cannot write one, so its updates are not listed.
The web app's Updates tab (`/system?tab=updates`) shows, from the top:

- its state as the heading, the first of these that applies: "Klyro cannot update from here", with the reason; "Klyro is updating"; "One change is ready" or "N changes are ready" (on `release`, "vX.Y.Z is ready"), with "Update"; "Klyro needs a rebuild", with "Rebuild", when the build's commit and the checkout's differ; "Klyro is up to date".
  Under it, one line has the version, the branch it follows or that it follows signed releases, when it last checked and whether auto update is on, and names the checkout's commit whenever it was not rebuilt.
  Before the first answer the heading is "Updates";
- on `release`, the waiting release with its commit and signer, or that no newer one is signed; and why the last "Check now" could not fetch;
- the last update's status and output;
- "What an update brings", only when there is something: the entries added between the clone's commit and the target, newest first, each credited to its PR's merge commit, plus how many commits came without one;
- "Installed": the entries already installed, under a heading for each day in the browser's time zone.

"Check now" fetches what the channel follows, also when the clone cannot be updated, but not while an update runs; the hourly `daily` job also fetches, with no model call, so the list stays current.
"Update" starts `klyro update --from-page` outside the inbox job (a new session on macOS; its own `systemd-run --user` unit on Linux), because the update's `klyro install` restarts the inbox.
The page polls the status until the server is back.
It refuses while an update runs, and for the same clones `klyro update` refuses.

**Auto update.**
Off by default.
With `updates.auto` on, Klyro updates itself unattended, with no owner in the loop.
On `branch` whatever lands on the clone's tracked branch is built and run, so the control on it is that branch's protection; on `release` it is the owner's signature.
Turning it on (or off) from the page is a signed change; `klyro config set updates.auto true` in a terminal also works.
`updates.intervalMinutes` (10 to 1440, default 30) is how often it checks; it is not signed, since it changes only how often.

- **The job.**
  `autoupdate` runs `klyro update --scheduled` every 10 minutes (`AUTO_TICK_MINUTES` in `src/web/shared.ts`, which sets the job and the text of System > Updates) and never changes; each tick reads the config, so a new interval applies at the next tick with no `klyro install`.
  An interval that is not a multiple of 10 runs at the first tick after it, and the next check time System > Updates and the tick show is that tick (15 minutes after a check at 14:00 shows 14:20).
- **Due.**
  A check is due when `<state>/update/auto.json` holds no `lastCheckAt`, one that does not parse or lies in the future, or one at least the interval less one minute ago (the slack keeps a 10-minute setting from skipping every other tick when the timer fires early).
  A tick that is off or not due prints so and writes nothing.
- **The check.**
  A due tick skips, with the reason, when an update is running (a skip that does not count), for the first reason of "One order" above: when the clone cannot be updated as `klyro update` would refuse it (not a git checkout, no tracked branch, local changes or local commits: it never stashes or resets them), when the fetch fails (quietly: no password, passphrase or host-key prompt), or when the release cannot be used; then when `.klyro-previous/` holds what an interrupted update left.
  A clone with nothing newer to move to is current.
  Otherwise the target is the commit that check resolved; no ref is read again.
  It waits when the target is the commit whose update failed.
  When the last tick started a run that never recorded itself, it says so, pointing at `<state>/update/launch.log`, and counts a skip.
  Otherwise it starts `klyro update --auto <sha>` detached, as the page's Update button does (a new session on macOS; its own `systemd-run --user` unit on Linux), because the update's `klyro install` reloads the `autoupdate` job itself.
  The tick never takes `update.lock` and never writes `status.json` or `update.log`.
- **The run.**
  `klyro update --auto <sha>` is the same run as `klyro update` (status `by: "auto"`), with its git commands quiet too.
  It resolves the target again and builds exactly the commit the tick passed: when the answer is now another commit or none (a push or a release landed in between, or the channel changed), it refuses with a counted skip and records nothing as failed, and the next check updates to the new commit.
  Only a failure the commit caused (the build failed or wrote no stamp or no `dist/bin.js`, the new version did not start, or `klyro install` failed after the swap) records `failed` with that commit: it is not tried again until the target is another commit or the owner runs `klyro update`.
  Any other failure counts a skip and the next due tick tries the same commit again.
  Any successful `klyro update` run clears `failed` and the skips; a check that finds nothing newer, or another target than the failed commit, clears `failed` too.
- **`auto.json`** (mode 0600): `lastCheckAt`, the `last` outcome (`current`, `started`, `skipped` or `waiting`) and its message, `skips` (counted skips in a row: a current or waiting check and a successful run reset them; starting a run leaves them, so a run that keeps failing for another reason still adds up), the reason of the last counted skip, which the warning names, with its code (`skipCode`, by which doctor picks the fix), whether the `last` outcome is that skip (`lastCounted`), and `failed`.
  The tick and the run both write it, re-reading and merging under `auto.lock`.
  Every message has the credentials in URLs replaced with `***`.
- **Seen.**
  Three counted skips in a row, or a failed commit, make `klyro doctor`'s `auto update` check warn, which shows in System > Health.
  While a failed commit stays and the newest check was skipped, that one line names both.
  On `release` the Update button is offered only where it can help.
  System > Updates shows whether it is on, when it checks next and what its last check found.
  No model runs and no GitHub API is called.

### The release reminder

Only the owner can cut a release, so Klyro can remind them that one is due.
It is off by default and is for whoever holds a key that signs releases.
All of it is code, with no model call (`src/release-reminder.ts`).
It never signs, creates or pushes a tag.
It only reads from GitHub, unless the owner lets it open the pull request that sets the version.

- **Settings.**
  `releaseReminder.repo` (`owner/repo`, or null: off, the default), `releaseReminder.afterDays` (1 to 365, default 14) and `releaseReminder.versionPullRequest` (off by default, and signed to change on the pages, since it writes to GitHub in the owner's name).
- **The step.**
  `klyro daily` runs `daily/release-reminder` after the updates' fetch.
  While it is off, the step starts no program.
  While an update runs, it does nothing and says so.
  The folder Klyro runs from must be a git clone of its own, and the remote its checked-out branch tracks must be `releaseReminder.repo`; else the step fails before any fetch.
  Then it fetches the tracked branch and the release tags.
- **The last release** (`lastRelease` in `src/release.ts`) is the highest `vX.Y.Z` tag that the remote has now under the same name and object id, that a key in the signers file of the tracked branch's commit signed, whose commit is on that branch and has the version in its `package.json`, and whose signed tag has a time.
  A tag that fails one of these is passed over for the next lower one.
- **Due.**
  The changes are the first-parent commits after that release on the tracked branch.
  A release is due when there is no valid release, when one of the changes added a changelog entry with `security: true`, or when there is at least one change and `afterDays` days have passed since the time in the release's signed tag.
  An entry over 64 KiB, or one in a form `readEntry` (`src/changelog.ts`) refuses, counts as one without the marker.
  Git gives the sizes first, so the content of a larger one is never read.
  The log, the sizes and the contents take three git processes at most, however many entries there are.
- **What the release would bring** (`src/release-steps.ts`) is worked out while a release is due, also while "Not now" hides the item, from the clone and, for the commit to tag alone, from CI on GitHub.
  The entries are the changelog entries that those changes added; without a valid release, all that were added on the branch.
  A path that was added twice counts once, by its newest commit, and as a security fix when any of its adds had the marker.
  At most 20 are recorded, security fixes first and then newest first, each with its type, its pull request number or short commit id, and its text on one line, escaped and cut to 200 characters; the others are counted.
  An entry that cannot be read, or is over 64 KiB, has fixed words in place of its text and the type `change`.
- **The version** it suggests is the one in the tracked commit's `package.json`, when that has the form of a release name without the `v` and is higher than every tag of the clone with a release name, valid or not.
  Else it is `0.1.0` without such a tag, and otherwise the highest of them with its minor number raised when one of the entries is a `feature` or a `change`, or its patch number when none is; the item then says that a pull request sets that version first.
  Klyro never raises the major number.
  When the remote has no tag of the highest one's name, the item says so.
- **The commit to tag** is looked for only when the tracked commit has the suggested version.
  It is the newest of the newest 20 first-parent commits that descends from the last valid release, has the version in its `package.json` and has green CI.
  CI on a commit is its newest run of `ci.yml` that a push to `main` started, among the newest 50, and it is green when the run succeeded and its latest jobs hold the full checks on Ubuntu and on macOS, both with `success`.
  One step reads one list of runs and the jobs of at most 5 runs with the owner's sign-in, and stops waiting for GitHub after 60 seconds in all.
  The item says how many later commits are not in the commit to tag, and whether one of them added a security fix.
  Without one it names the newest commit with the state of both full checks (passed, failed, did not run, still running), whether another job failed or runs, and whether a limit ended the search.
  When GitHub cannot be read it says that; when git fails, that the commit is not known yet.
  Names, conclusions and errors from GitHub are compared, never recorded or shown.
- **The commands** to get `main`, sign the tag, check it and push it are those of `docs/releasing.md`, built as the item is read from the version, the commit id and the last valid release's tag, each in its exact form.
  They show only with a commit to tag, and Klyro runs none of them.
  They do not show while the remote has a tag with a release name, higher than the last valid release, whose commit is on the tracked branch or which the clone does not hold: an install may run that release and check the next one with its signers file.
- **The version pull request** (`src/release-pull.ts`) is looked for only while `releaseReminder.versionPullRequest` is on, a release is due whose details are known, the tracked commit lacks the suggested version, the tracked branch is `main`, and no "Not now" hides the item.
  Klyro's own is an open one from a branch `version-X.Y.Z` of the repository itself into `main`, by the signed-in login; its title and body decide nothing.
  While there is one, for whatever version, Klyro opens no other; one for the suggested version counts first, then the newest.
  Else it opens one through GitHub's API: one commit on the tracked commit that sets the version in `package.json` and twice in `package-lock.json`, with every other byte as it was, and adds `changes/version-X.Y.Z.md`.
  Both files are read from that commit with git, and nothing of the tree runs.
  When one of them is missing, is no regular file, is executable, is over 1 MiB, is no UTF-8 or JSON, holds a version twice or not as a text, or when `package.json` has a version of another form or the entry is there already, Klyro writes nothing and the item says that the version has to be set by hand.
  It writes nothing either when `main` on GitHub is at another commit, or when the branch exists: the item then names the branch, for the owner to delete or to open a pull request from.
  The commit is unsigned, and the title, the message and the body are fixed words with the version.
  All of it stops waiting for GitHub after 60 seconds, and starts no request after that.
  Klyro never changes, closes or merges that pull request, and the clerk does not follow it: the owner merges it on GitHub, and signs the tag as before.
- **A failure there** never fails the step and changes nothing about why a release is due: the record then has no details, or none on the commit to tag, and the step's line and the page say so.
- **A check that cannot be made** (a failed fetch, remote tags that cannot be listed, a shallow clone, a missing tool, no usable signers file) makes the step fail with the reason and leaves the record as it was.
  It never reads as "nothing is due" or "no release".
- **The record** is `<state>/release-reminder.json`: the repository, the commit judged, the last release's tag and time, since when a release is due and why, how many changes wait, the pull request numbers of the security fixes (or short commit ids), what the release would bring, the version pull request (its number, version and whether it is a draft, or why there is none), and the last "Not now".
  Details that do not parse are dropped alone; anything else that does not parse makes the record count as none.
  The start stays while a release is due and begins anew with a new release.
- **The Inbox item** (kind `release`, id `release:<repo>`) shows while the record says that a release is due and is about the repository that is set.
  Its text holds only fixed words, counts, days, pull request numbers and short commit ids: no text from a commit, a tag or a changelog entry.
  The entries' texts are only in its field `release`, with the version, the commit to tag and the commands, and the page shows them as plain text under the buttons.
  It names at most five security fixes and counts the rest.
  It counts as waiting.
- **"Not now"** (`POST /updates/release-not-now` with the commit the page showed) hides the item for 7 days.
  It is refused with 409 when nothing is due or the record is about another commit.
  The item comes back earlier when a later security fix merges or when that commit is no longer on the tracked branch, and a new release clears it.
  It takes no signature, since it only hides a reminder; over Tailscale it works while `remote.full` is on.
  No `klyro` command does it, and the guard refuses the route to sessions.

### Verifying an install

`klyro verify [--json]` checks the clone Klyro runs from, in plain code (`src/verify.ts`).
Only the user starts it.
It changes no file of the checkout, branch, tag or index.
In the clone's `.git` it leaves what the `release` check fetched: the objects, `FETCH_HEAD` and the two refs `refs/klyro-release/tag` and `refs/klyro-release/main`, which the next run overwrites.

- **Output.**
  Four checks run in order, `dependencies`, `signatures`, `release` and `build`, and each prints one line, `pass <name>: <detail>` or `fail <name>: <detail>`, for `release` and `build` also `skip <name>: <detail>`, and for `build` also `warn <name>: <detail>`, with control characters escaped.
  `--json` prints `{ "at", "root", "lock"?, "build"?, "checks": [{ "name", "status", "detail", "reason"? }] }` on one line instead.
  `lock` is the `sha512`, in hex, of the bytes of the clone's `package-lock.json`, read before the first check starts, and is left out when that file cannot be read.
  `build` is the `commit` and `dirty` of `dist/build.json`, read then too, and is left out when there is no readable stamp.
  Any failed check makes the exit code 1; a skipped one and a `warn` do not.
  A check that throws has failed with `error: <message>`; the others still run.
- **Last result.**
  Each run writes the same object to `<state>/verify.json`.
  When that fails, a `warning:` line says so and the exit code stays the checks'.
  The `verify` check of `klyro doctor`, also in System > Health (Safety, "Installed packages"), reads the file and never starts a run.
  It takes the first case that applies:
  - no file: `ok`, never run;
  - a file it cannot read or that does not fit the schema: `warn`.
    `at` must be an ISO date and time, `root` a string, `lock` a string or absent, `build` a `commit` and a `dirty` or absent, and `checks` must hold `dependencies` and `signatures` once each, `pass` or `fail`, and `release` once or not at all, `pass`, `fail` or `skip`, with the `reason` `not-at-release` or none, and the check `build` once or not at all, `pass`, `warn`, `fail` or `skip`, and nothing else.
    A file an earlier version wrote has two or three checks, and one with two has no stamp in `build`;
  - `root` is another clone: `ok`, and it says so;
  - the result may not fit what is installed now: `warn` after a failed check, otherwise `ok`.
    It says why, by the first that holds: `lock` and the clone's `package-lock.json` are both known and differ, so the dependencies changed since; `build` and `dist/build.json` are both known and differ, in `commit` or in `dirty`, so Klyro's build changed since; any of the four is missing, so it is not known whether the result still fits.
    It starts no git command for this;
  - `release` is the only check that failed, with the `reason` `not-at-release`: `warn`, since an install past the newest release is a normal state that must not stand in the Inbox until the next one;
  - a check failed: `fail`, naming which;
  - otherwise `ok`, worded as a past result.
    When the check `build` is `warn`, it adds that the build differs from the published one: it is no warning, since on a platform where that is always so it would never end and would hide others.

  The last four give `at`, and a passed run whose `release` was skipped says that the release was not checked.
  Each `warn` and `fail` has the command `klyro verify` as its fix.
  From the file only `at`, the names of the failed checks, whether the release was checked and whether the build differs are shown, never a stored `detail` or `root`, since `GET /now` sends the check over Tailscale.
  A pass does not turn into a warning with age.
- **`dependencies`.**
  The `sha512` integrity in `package-lock.json` is the anchor.
  The tarballs of the installed entries come from one `npm pack` call (npm's cache first, then the registry, no scripts), with a folder of its own in Klyro's state folder (`run/`, see "Data and state") as npm's project, so no `.npmrc` of a folder above it is read; the user's and the global npm config still are.
  An entry's tarball is the file whose bytes hash to its integrity, whatever its name; only that one is extracted, into another folder there.
  Both are removed at the end, and a check that cannot make them fails.
  - *Compared:* the files of the package and of its tarball, by path and bytes.
    An extra, missing or changed file is a problem, and so is anything in the package that is neither a file nor a folder.
    Symlinks in a tarball are skipped, since npm does not install them.
    File modes are not compared.
    No link is followed.
  - *Entries:* a missing package is a problem unless the lock marks it `optional`; the line counts those.
    An entry that is a link, is bundled, does not resolve from `https://registry.npmjs.org/`, has no `sha512` integrity, or whose key is not a plain `node_modules` path is `not checkable`, which is a problem too.
  - *Strays:* in every `node_modules` and scope folder, a package the lock does not have, a file or a symlink is a problem.
    A `.bin` folder may hold only the links that packages beside it declare in the lock, each with the direct relative path npm writes.
    The top `node_modules` may also hold `.package-lock.json`, `.zuke-installed`, `.vite`, `.vite-temp` and `.vitest-cache`, whose contents are not read; any other name with a leading dot is a problem.
  - *Result:* every problem is collected; the line lists the first five and counts the rest.
    A failed fetch is a problem, listed first, and so is a run that compared nothing.
- **`signatures`.**
  It runs `npm audit signatures` in the clone, against the npm registry.
  It passes only when npm exits 0 and says that signatures were verified; the line is npm's own.

- **`release`.**
  It says whether the clone is a Klyro release.
  It stops at the first step that does not hold, and its line says which:
  1. *The channel.*
     With `updates.channel` set to `branch` the check is not made: `skip`, since the install follows its branch by choice, where Klyro checks no signatures.
     No git command runs then.
     A config that cannot be read counts as `release`.
  2. *A clone.*
     The folder is the top folder of a git checkout.
  3. *The tag.*
     Its name is `v` and the `version` of the clone's `package.json`.
     `checkReleaseTag` (`src/release.ts`) fetches it and `main` from `origin`, with the command's own environment, so git may ask for a credential.
     The tag must be signed by a key that the signers file of the remote's `main` lists, and its commit must be on `main` and checked out.
     When only the last fails, as in a fresh clone of `main`, the check gets the `reason` `not-at-release`, and the line says that the next signed release brings the install back to one.
  4. *The files.*
     The bytes of every tracked file, and the target of every symlink, are compared with the blobs of the tag's commit; a file in place of a symlink, or the other way round, is a change, and the executable bit is not compared.
     A file that git does not ignore and the commit does not hold is a problem too.
     Git's usual ignore rules count, also those of `.git/info/exclude` and `core.excludesFile`, so a file that one of them matches is not listed; the line of a pass says so.
     The comparison reads neither the clone's index nor its attributes, writes no index, and starts no filter, hook or fsmonitor program.
     The line gives the number of files and names the first five.
  5. *The build.*
     `dist/build.json`, as read before the checks, names that commit and says it was not built with local changes.
     If not, the line says to run `klyro update --force`.

  A pass names the tag, the short commit, and the signer's name and key fingerprint: a clone whose `origin` is another repository passes with that repository's key, so the user compares the fingerprint with one they got another way.
- **`build`.**
  It compares `dist/` with what the release published, and needs the tag and the commit that `release` confirmed: without them it is `skip`, and no command runs for it.
  It fails, with the reason, when the comparison cannot be made.
  1. *The folder.*
     `dist` is a real folder; otherwise the line is `dist/: missing` or `dist/: unexpected <kind>`, and nothing in it is read.
  2. *The manifest* (`src/github/release-manifest.ts`).
     `gh release download` gets the one file `klyro-<tag>-dist.sha256` of that release of `klyro-sh/klyro`, into a folder in `run/`.
     `gh attestation verify` must then accept it for that repository, the signer workflow `klyro-sh/klyro/.github/workflows/release.yml`, the source ref `refs/tags/<tag>`, that commit as the source digest, and no self-hosted runner.
     The repository is fixed, never the clone's `origin`, and both commands get `GH_HOST` as `github.com` whatever the environment says.
     Each has 2 minutes.
     `gh` uses its own sign-in, and a reason quotes at most the first line it printed.
  3. *Its text.*
     It is opened only after that, up to 5 MiB.
     Each line is 64 lowercase hexadecimal characters, two spaces and a path that stays in `dist/`, without a backslash or a control character, and names a path once.
     Any other line, or none, is refused.
  4. *The files.*
     The walk of `src/dist-files.ts`, which the release's manifest is made with too, leaves out `release/`, `webshots/` and `cbom.cdx.json` directly under `dist/` and follows no link.
     A file whose SHA-256 differs, a missing file, an added file, and anything that is neither a file nor a folder are each a difference.

  Without a difference it passes, with the number of files and the tag.
  Otherwise it is `warn`: the line gives the number in all and of each kind, and names the first five, added files first, then what is neither a file nor a folder, then missing and changed files.
  An install builds `dist/` itself, and the same commit does not have to give the same bytes on another platform or Node version, so a difference is a reason to look and not proof of a change; the line says so and names `docs/releasing.md`, which says how to compare a build by hand.

### Linux

- Jobs are systemd user units in `$XDG_CONFIG_HOME/systemd/user` as the user's systemd sees it (default `~/.config/systemd/user`), named `klyro-<job>`.
  A job with an interval is a oneshot service plus a timer: it first runs 10 seconds after the timer starts, then every interval.
  A run that takes over 2 hours has hung: it is stopped and counts as failed.
  The kept-running `inbox` job is a service restarted 10 seconds after it exits.
  Output is appended to `logs/<job>.out.log` and `.err.log`, as on macOS.
- Unit files hold no secrets: a variable whose name looks like one is refused, and the token comes from `gh auth token` at run time.
  Arguments are quoted, with `$` and `%` kept literal.
- `klyro install` reloads systemd, enables each unit and restarts it, so a changed unit takes effect at once.
  `klyro uninstall` disables and removes them.
- User services stop when the owner's last login ends unless lingering is on.
  `klyro install` and `klyro doctor` warn when it is off; the owner runs `loginctl enable-linger $USER` (System > Health shows it to copy: it may ask for the owner's password).
- The decision inbox listens on the box's loopback addresses only.
  To answer and sign from a laptop: `ssh -L <inbox.port>:localhost:<inbox.port> <box>`, then open `http://localhost:<inbox.port>/inbox` on the laptop.
  The local port must be the same as `inbox.port`, because the page accepts only that Host and the passkey is bound to that origin.
  Passkey registration works the same way.
  From a phone, remote access over Tailscale serves the portal, and a passkey registered there signs (see "Remote signing").
- Klyro assumes the box is the owner's: other accounts on a shared box can reach its loopback port, as on any machine (see the threat model: the machine is trusted).
  Answers that need a passkey still need the owner's signature.

## Data and state

- Config: `~/.config/klyro/config.json`, validated against a schema on every read.
- State, events, logs and the local cache: `~/.local/state/klyro/`.
- Config and `tracks.json` are changed under a lock, so the web page and the CLI never overwrite each other's change.
- A lock is a file with its holder's pid.
  When that process has died, one waiting process at a time takes the lock over: it makes a guard, `<lock>.<id>.lock`, where the id stands for that one dead lock, and removes the lock only if it is still the one it found dead.
  A process killed while it does this may leave its guard behind; such a file may be deleted while no Klyro process runs.
- Track names: an entry in `tracks.json` may hold `name`, the short name set with `klyro track name <issue> <name>` or `POST /tracks/name`.
  It is a label only: every command and request takes the ref, and two tracks may share a name.
  - A set name is stored in NFC, trimmed, with each run of whitespace as one space, and has 1 to 40 code points.
    One with a control character, a tab, a newline or a hidden direction mark, or that starts with `-`, is refused.
    An empty one removes the key.
  - Without a set name, the name is derived from the issue title in the track cache's last read, with no GitHub call: those characters are removed, whitespace is collapsed, one leading "Track:" in any case is dropped, the rest is cut at the first comma or colon, then to 40 code points ending with "…".
    When nothing is left, or no title is known, it is the ref.
  - A stored name that breaks the rule counts as not set, so a hand edit never stops the runner, and the next write drops it.
- Sessions: `sessions.json` in the state directory lists the sessions Klyro started, changed under its own lock (`sessions.json.lock`).
  A record holds the runtime kind its session runs on, `kind`, when that is not Claude Code: a start, a restore and a restart each write it, and a record without one is a session on Claude Code.
  A Klyro from before `kind` refuses a file that has one.
  A record gets `leftTrustAt` the first time Klyro sees its session past Claude Code's folder-trust prompt: not at the prompt (running, at another menu, or exited) and with an activity record other than `start` dated at or after its start (one an earlier run of the same name left does not count), since a blank screen right after launch reads as running before the prompt is drawn; it is never cleared for that record, and a new start writes a new record without it.
  Listing sessions records it best-effort, waiting at most 5 seconds for that lock and never for `sessions.lock`.
  They run on Klyro's own tmux server (`tmux -L klyro`).
  Each repo is cloned once under `repos/<owner>/<repo>`, apart from any checkout the owner works in.
  Each worker gets a worktree under `worktrees/<owner>/<repo>/<n>` on branch `klyro/<n>`.
  Stopping a worker removes its worktree, unless it has uncommitted changes, and keeps the branch; the janitor removes the rest (see "Janitor").
- Claude Code asks whether to trust each folder it has not seen.
  Klyro answers that prompt only from the owner's passkey signature (on the clerk's trust decision for that session and folder, or, for a worker folder that passes every check of "Standing folder trust" (see "Session watch"), on the owner's standing approval for its repository (`klyro repo-trust ask`)), or, for such a worker folder, because the owner listed its repository in `gates.folderTrust`.
  Until then it shows the session as `needs-trust` and sends nothing.
  Codex CLI asks too, for the clone of a worktree; the same answers count there, after the two further checks of "Standing folder trust" for an approval or the list, and none while the worktree or the clone holds Codex settings of its own.
- Events: `events/<owner>__<repo>__<n>.jsonl`, one JSON object per line with an id that counts up.
  A manager runs `klyro events wait <track>`, which blocks without model calls until an event past its acknowledged cursor arrives, and `klyro events ack <track> <id>` once it has handled them.
  The log keeps at least the newest 1000 events; `wait` says how many a slow reader missed.
- Settings changes: `settings.log`, one JSON line per change with its time, where it came from (page, CLI or the Tailscale page) and the command, and for a prompt change the size of the change.
  Any other change of a setting, a role, a track's switch or its name also has `change`: the `setting` (a config key, `track.<switch>` or `track.name`), the `track` where it is one's, and its value `before` and `after`, as Klyro uses them with defaults filled in, read under the lock of the write.
  A side with no value, such as `before` for a runtime that was added, is left out.
  A line from before the field existed has none, and none is made up.
  A line is written after that lock is free, so the lines of two changes at the same moment can be in either order; each one's `before` and `after` are still right.
  `GET /admin/settings-history`, which only the localhost page and the Tailscale page with `remote.full` on serve, gives `change`; `GET /settings` still leaves it out, since a phone may read it.
  No prompt's text is ever in the log.
- Changes made in the web app or with a command in a terminal: `activity-log.jsonl`, one JSON line per action with its time, client, device id, whether a passkey or the app's key signed it, what it was done to and whether it succeeded, never a value or a message; owner-only, changed under `activity-log.jsonl.lock`, and cut to its newest 2,000 lines once over 1 MiB (see "Actor on every record").
- Stored secrets: `<config>/secrets.sops.json`, owner-only and encrypted, changed under `secrets.sops.json.lock` and written atomically.
  Its key is in the OS keychain, never in a plain file (see "[The secret store](#the-secret-store)").
- A run of a broker command: `<config>/.broker-run-<random>/`, owner-only, the program's working folder, home and temp folder, removed after the run or by a run an hour later, and `sessions/<session>/broker.lock` in the state folder, held while one runs (see "[Broker commands](#broker-commands)").
- Environments: `<config>/environments.json`, owner-only, the secrets' names, hosts, headers and variables, the broker commands with their programs, arguments and variables, what each environment is bound to, and the owner's signature on each, never a value; changed under `environments.json.lock` and written atomically (see "[Environments](#environments)").
- Role prompt additions: `<config>/prompts/<role>.md`, owner-only.
  Generated plugin copies: `<state>/role-plugin/<hash>/` (see "Roles").
- Codex: `codex-home/`, owner-only, the home folder of Klyro's own Codex sessions, with their `config.toml`, one settings file per session (`klyro-<random>.config.toml`), sign-in (`auth.json`) and session files (`sessions/`); changed under `codex-home.lock`.
  The first start of a worker on Codex makes it, or the owner's sign-in for those sessions (see "AI runtime", Codex CLI).
- Decisions: `decisions/<id>.json`, one file per decision, changed under one lock and written atomically.
  The passkey: `passkey.json` (public key and sign counter only).
  Remote access: `remote-keys.json` (remote passkeys' public keys, origins and counters), with a public copy of its keys and of the passkey's in `memory/` (see "Owner rulings"), `remote-enroll.json` (the hash of an outstanding enrollment code) and `remote-serve.json` (the route Klyro added to tailscale serve).
  Sign-in on both pages: `identity/`, owner-only, with `devices.json` (each browser that signed in, or registered its passkey with a code, and that passkey), `sessions.json` (each session's token as SHA-256 only, its origin, the tailnet address it is bound to, if any, and times) `enroll.json` (the hash of an outstanding code from `klyro identity code`) and `oauth.json` (OAuth clients: name, redirect URIs, approval, and the SHA-256 of their tokens; under its own lock, never held with the others') and `notices.json` (the ids of the devices and approved clients the owner knows of, under its own lock too).
  Its `device-keys.json` (the mobile app's signing keys: public keys, labels and counters, under its own lock) holds the keys the owner registered on the localhost page (see "Native app keys").
  Its `push-phones.json` (where the mobile app's phones take pushes, with each one's push token, under its own lock) holds one record per app (see "Push notifications").
  Its `push-queue.json` (what waits for a push and the pushes made, as ids and refs, under its own lock) is there only while a phone counts.
- Drafts of tracks (see [The draft](#the-draft)): `drafts/<id>/draft.json`, a draft's state, the list of its revisions, and two lists that only grow, `approvals` (the revision, its hash, the time and the passkey signature) and `returns` (the revision, its hash, the time and the owner's reason), and, once publishing began, `publishing`: the approved revision's number and hash, when it began, the target (the tracker, who is signed in there, on Linear the team, and the parent's repository), and the steps begun so far, each with its first and latest attempt, their number and when it was done.
  A step that opens an issue also has the sha256 of the body sent, when Klyro learned that an attempt may or may not have opened it, and the issue with its link; a ticket's step has the hash of its approved section too.
  It holds no text of the draft but ids and repository names.
  While a run publishes, `drafts/<id>/publish.lock` holds its process id.
  `drafts/<id>/sections.json` holds the sections the owner approved after publishing (see [After publishing](#after-publishing)), in a list that only grows: the ticket's id in the draft, the sha256 of its section, the time, and how it was approved, `owner-edit` with the time of that edit, or `signed-decision` with the decision's id and the time of its answer.
  `drafts/<id>/section-notices.json` holds which of those entries the owner settled, each with its number, hash and time.
  Beside it stands `drafts/<id>/revisions/<number>.json`, one file per revision, never changed once `draft.json` lists it.
  An id is `dr-` and 8 hex characters.
  Folders are 0700 and files 0600, written atomically, the revision before `draft.json`, under one lock for all drafts, `drafts/.lock`.
  At most 1,000 revisions per draft and 1 MiB of content per revision; nothing is pruned, and abandoned drafts stay.
  A file that is damaged, or that a newer Klyro wrote, is an error that names it, and is never written over, except `section-notices.json`: it then settles nothing, and the next settling writes it new.
  No command makes a draft yet.
- The check of the hooks of a worker on Codex: `sessions/<session>/canary.json`, with the held prompt and how the check stands ("Codex CLI").
  A start that needs no check removes it.
- Session activity: `sessions/<session>/activity.json`, the last hook record of each session, and `sessions/<session>/failures.json`, its current run of API errors: when each happened, its word and when its retry was due (see "Session watch").
  `sessions/<session>/wait.json`: what a worker waits on before its turn ends (`on`, `at`, `head`, `ticket`, `decision`, `stoppedAt`, `compactPrompt`, `compactedAt`, `sentAt`; see "Session watch" and "Stall watchdog").
  `sessions/<session>/review-told.json`: the changes-requested reviews a worker's `klyro worker wait-review` printed (see "Waiting for a review").
  Its Claude Code settings: `sessions/<session>/settings.json` (see "Session sandbox"), written with only the role settings when the sandbox is off.
  How it started: `sessions/<session>/launch.json`, owner-only, holding the `claude` arguments (without the first prompt and the keep-awake wrapper), the variables passed to tmux (for a manager also Klyro's config and state folders, see "Gates"), its folder, whether its settings turn the Bash sandbox on, and the sha256 of its settings file as written; a start whose record cannot be written starts nothing.
  A later restore replays only a record that `checkLaunchRecord` (`src/sessions/launch-record.ts`) accepts: one that starts the session Klyro would start for its ref, in that ref's folder, with the settings file it wrote and nothing looser than the current config.
  `sessions/<session>/exited.json`: when listing sessions saw its pane exited, with that run's `startedAt` and exit code (see "Restoring sessions").
  `sessions/<session>/egress.json`: the port, token and hosts of the session's egress proxy, and the environment whose secrets it gets, which none names yet, owner-only, changed under `egress-ports.lock` in the state folder, only for a worker that uses the proxy (see "The egress proxy").
  All go when the session stops; a worker whose worktree removal fails keeps its folder, `launch.json` included but `egress.json` not, until it is stopped again.
- The egress proxy: `egress.lock`, held by `klyro egress serve` for as long as it runs, with its pid (see "The egress proxy").
  `egress-ca/<session>/ca.pem` and `bundle.pem`: the certificate of the authority of a session that has an environment, alone and after the usual authorities, written and removed by `klyro egress serve` (see "Injection").
- The clerk's last read of each ticket's linked PRs: `<cache>/pulls/<hash>.json`, owner-only, used for 2 minutes (see "One PR read per head").
- Scans: `checks/<owner>__<repo>/<head sha>.json`, one per scanned head, and Klyro's copy of each scanned repo, `checked/<owner>/<repo>.git`, fetched from GitHub only (see "Quality gate").
- SBOMs: `sboms/<owner>__<repo>/<commit sha>.json`, owner-only, one for the merge-base and one for the head of a scan whose pull request changes a lockfile `cve-lite` reads, and one for the default branch (see "Quality gate", **SBOM**).
  Beside them, `default.json`: `{ "version": 1, "repo", "at", "branch"?, "seen"?, "commit"?, "tried"?: { "commit", "at" } }`, owner-only, changed only by `daily/sbom` under `sbom-default.lock` in the state folder and written atomically; one that does not parse is never overwritten.
- Proof journal: `klyro-proof.json` in a worktree's own git folder (`git rev-parse --git-dir`) while `klyro prove` runs: its pid, the test command's process group, the head and the paths it reverts.
  It is removed once the worktree is restored (see "Quality gate").
- Proof turn: `klyro-prove-<uid>/turn.lock` in the temp folder (`os.tmpdir()`), not in the state folder, which a worker's sandbox cannot write: a random token, held by the `klyro prove` that runs and removed when it ends.
  The folder is used only when it is a real folder of the current user with no access for others, and the lock only when it is a regular file of at most 1 KiB; otherwise the proof runs without a turn.
  Beside it, `wait-<milliseconds, 13 digits>-<uuid>`: one file, mode 0600, per `klyro prove` that waits for the turn, with a random token, removed when its wait ends or, after a kill, by another waiter once it stood still for 60 seconds.
  A file being removed is first renamed to its name with `.<uuid>` added.
- `clerk.json` holds what the clerk remembers between runs: events already sent (each key dropped after 30 days, but the one short key per result accepted under `gates.acceptResults`, which stays, so this part grows slowly, see "Gates", and those of misused placeholders, which stay while their entry in `misuse.json` does), settle and blocked timers, merge approvals, the merges that skipped a loosened gate and whose record is not posted yet (`gateRecords`, there only while one waits; a Klyro from before it starts the whole file over when it is there, so remove it before a downgrade), the tickets it holds for a merge approval, each with when and the id of the merge question it posted (`heldForMerge`; the record goes when the clerk ends its hold on a stale PR, and when someone sets the ticket to held with `klyro ticket status` or the page, which makes the hold theirs; the Inbox and the Board show a held ticket as waiting only while that question is open, or answered and not acted on, and link to that question only; when none is recorded, or it is not in the store, it links to the PR; on a track without `require_signature`, `klyro ticket approve-merge` on the PR's current head ends the wait too; an older file's plain time still reads, but a Klyro from before this form refuses the new one and starts the whole file over, so convert `heldForMerge` back to plain times before a downgrade), the stuck workers it raised to the owner, the dependencies each PR head adds, each PR head's file names (`pullFiles`, for the sensitive-path gate), the stall watchdog's entries, its fix log and each ticket's open PR as last read (`watchdog`, `stallFixes`, `pull`; see "Stall watchdog"), the heads whose checks were read done (`checks-done:<pr>:<head>` in `sent`), which finish each session's ci line answered (`checks-told:<session>:<pr>:<head>` in `sent`, holding that `checks-done` time, so both age out together after 30 days) and the nudges sent per idle spell (`nudge:<session>:<since>` in `sent`), the `new` tickets whose manager was told that they block others (`blocker-unbriefed:<ticket>` in `sent`), the held tickets that wait for a blocker (`held-waits:<ticket>` in `sent`: not an event sent but one to come, with the time of the last run that saw the wait, so it goes 30 days after no run sees it), each PR's review activity by id (`reviewSeen`: the newest writer change request seen, the thread ids seen and those seen resolved, and when it last saw new activity), and per trust decision whether a key was sent, whether the session left the prompt, and the don't-trust steps done (`trust`); under `standing-<trust id>`, a press under a standing approval (`standing`, the approval's id, and `sent`, or `standingFailed` when it failed before any key).
  Losing it repeats some events, and a ticket the clerk held for a merge approval stays held until the owner sets it back to `klyro:review`.
- `misuse.json`: the misused placeholders of secrets, per session (see "Misuse" in [Injection](#injection)).
  Owner-only, changed under `misuse.json.lock` and written atomically; a file that cannot be read or is no valid record is never overwritten.
- `chat-questions.jsonl`: when a manager's turn was sent back for a question in chat, and its session (see "Managers ask in the inbox").
  About 100 bytes a turn, never pruned yet; the scorecard reads its last 1 MiB.
- Away mode: `away` (the owner's flag), `last-owner-prompt`, and `sent/` (digests of the messages Klyro typed into each session that the prompt hook has not seen yet, the last 32 at most).
  The friction log is `friction.log`, the findings are in `findings.json` (owner-only, changed under `findings.lock` and written atomically; a file that does not parse is never overwritten), the pairs of tickets accepted to run together despite sharing files are in `overlaps.json` (`{ "version": 1, "accepted": [{ "pair", "at", "reason" }] }`, refs lowercased and sorted; owner-only, changed under `overlaps.lock` and written atomically; a file that does not parse counts as no pair accepted, with a note, and is never overwritten), what managers said of their holds is in `holds.json` (`{ "version": 1, "holds": [{ "ticket", "at", "reason"?, "until"? }] }`, one entry per ticket with its ref in lower case, `until` in UTC, and at least one of the two; for the Board alone; owner-only, changed under `holds.lock` by `klyro ticket status`, the page's status change and the clerk's run, which removes the entry of a ticket that is closed or no longer on hold and, when it read every registered track fresh and none has more sub-issues than Klyro reads, of a ticket on none of them, and written atomically; a file that does not parse is never overwritten, and gets an Inbox item), the pull requests recorded as the triage's are in `triage-changes.json` (`{ "version": 1, "changes": [{ "change", "at", "by" }] }`, `change` as `owner/repo#n` with the repo's name as the config writes it, `by` `triage` or `owner`, and no text from GitHub; owner-only, changed under `triage-changes.lock` and written atomically; a file that does not parse is refused and never overwritten), what stands against each of those is in `triage-trouble.json` (`{ "version": 1, "changes": [{ "change", "head", "causes": { "checks"?, "changes"?, "conflict"? }, "raisedAt"?, "untold"?, "noStart"?, "notices"?, "toldOn"?, "toldReview"?, "changedAt"? }] }`: when the clerk first saw each standing cause on that head, when it raised the item, the standing causes the triage was not told of and why no session could start for them (`off` or `paused`), then how many notices the triage got, the head each cause was last told on, the id of the last request for changes told, and when such an entry last changed; an unknown field of an entry is kept; owner-only, changed only by the clerk under `triage-trouble.lock` and written atomically; a file that does not parse is never overwritten, and gets an Inbox item), where each of those stands is in `triage-standing.json` (`{ "version": 1, "changes": [{ "change", "head", "title"?, "standing"? }] }`: what the clerk's last run saw, for the Board alone, with the title from GitHub escaped and cut, and none on one Klyro does not follow; owner-only, written atomically and only by the clerk; a file that is missing, cannot be read or does not parse counts as empty and is written anew, since the next run finds it all again, and the Board says when it is there but cannot be used), what the triage was told of each open failure on `main` is in `main-failures.json` (`{ "version": 1, "issues": { "<owner/repo#n>": { "notices", "toldAt"?, "session"?: { "name", "startedAt" }, "named"?, "dueSince"?, "noStart"? } } }`, keyed by the lowercased ref: how many notices went out, when the last one did and to which session, the test files and jobs the issue named then, since when nobody has the issue in hands, and the last `off` or `paused` that kept a session from starting; an unknown field of an entry is kept; owner-only, written atomically and only by the clerk under `clerk.lock`; a file that does not parse is never overwritten, and gets an Inbox item), whether a release is due is in `release-reminder.json` ("The release reminder"; owner-only, changed under `release-reminder.lock` and written atomically; a file that is missing or cannot be read counts as none), when the runner job last started a run is in `runner-tick.json` (`{ "lastRunAt" }`; missing or malformed counts as never), the ready tickets the runner last found held behind a stalled worker are in `runner-waits.json` (`{ "version": 1, "at", "waits": [{ "track", "ticket", "other", "pull"?, "session", "cause", "since" }] }`; written atomically by each runner run, which keeps only the waits that still stand while every slot is full; a missing or invalid file, or a wait that does not parse, reads as no wait, so losing it only hides those lines in the Inbox until the next runner run), what slows work down is in `signals.json` (`{ "version": 1, "signals": [{ "kind", "ticket", "track"?, "pr"?, "count", "level"?, "why"?, "since", "raisedAt"?, "worseAt"? }] }`, times in epoch milliseconds, `why` one of a fixed list and only on `approved-not-merged`, with refs, numbers, times and that code only and no text from GitHub; owner-only, written atomically and only by the clerk under `clerk.lock`; a record that does not parse is dropped alone, and a file that cannot be read counts as no signals and is written anew; see "Signals"), the failed CI run of each ticket's newest `ci-failed` that the clerk sent after reading its run is in `ci-runs.json` (`{ "version": 1, "runs": { "<ticket>": { "pr", "head", "url", "at" } } }`, keyed by the lowercased ticket ref; written atomically and owner-only by the clerk under `clerk.lock`, at most 200 records, none older than 30 days; a missing or invalid file, or a record that does not parse, reads as no run, so losing it only hides the CI run links in the Inbox and on the Board until the next `ci-failed`), the repo memory is in `memory/<owner>/<repo>.json` (`{ "version": 1, "repo", "facts": [{ "id", "text", "seen": [{ "at", "by" }], "retired"?: { "at", "by", "reason" }, "recalled"?: { "count", "at" } }] }`; owner-only, changed under `memory.lock` and written atomically; a file that does not parse, fails the schema or names another repo is refused and never overwritten; see "Memory"), the memory digest's state in `memory-digest.json` (`{ "version": 1, "checkedOn", "repos": { "<owner/repo>": { "sentAt", "recalls" } } }`; owner-only, changed under `memory-digest.lock` and written atomically; a file that does not parse is never overwritten) and its reports in `reports/memory-<YYYY-MM-DD>.md` (owner-only, removed after 14 days), the triage runs in `triage/` and stamps `triage.last`, a due triage that an earlier one's session holds back is in `triage-held.json` (`{ "since", "startedAt", "reason" }`: when the hold began, when that session started, and one of a fixed list of reasons; owner-only, changed under `triage-held.lock` and written atomically; other keys are dropped, and a file that does not parse, names an unknown reason or begins in the future counts as no hold), the steps of scheduled jobs that failed in their last run are in `job-failures.json` (`{ "version": 1, "steps": { "<job>/<step>": { "failures", "firstAt", "lastAt", "error", "passing", "filedAt"?, "entry"? } } }`: how many runs in a row failed, when the first and the last did, the newest error's redacted first line, whether that is a rate limit or a network error, and when its friction entry was filed and the entry's id; owner-only, changed under `job-failures.lock` and written atomically; a file that does not parse counts as empty and is written anew; see "Self-improvement loop"), each start is a line in `triage-runs.jsonl` (`at`, `pending`, `forced: true` when an owner-reported entry started it past the once-a-day limit, `runtime`, the runtime id it started on, `pulls`, the number of pull requests on a run the clerk started for them, and `failures`, the number of issues on one it started for failures on `main`), each fresh session start is a line in `session-runtimes.jsonl` (`at`, `cwd`, `runtime`; written by `SessionService.launch`, owner-only, never pruned yet, and read only by the cost reports, which trust none of it and read at most its last 4 MB; a failed write never stops a start), each `klyro helper` call that reached the helper's checks is a line in `helper-runs.jsonl` (`at`, `ms`, `session`, `role`, `ref`, `helper`, `runtime` and `result`, one of `ok`, `failed` (the runtime gave an error), `stopped` (a signal ended a started run) and `refused` (nothing started: a check refused it, or Klyro could not prepare it, as when the helper plugin cannot be built); a call whose `--runtime` is not a runtime id, or that a signal ends before the start, leaves no line; never the prompt, the reply, a path or an error's text; owner-only, never pruned, and read only by `klyro stats` and the scorecard, which check every field and read at most its last 4 MB; a failed write is one line on standard error and never costs the reply), each one-shot call Klyro makes for itself is a line in `ask-runs.jsonl` (`at`, `ms`, `purpose`, only `blind-pick` today, `runtime`, `model` as configured or null, `result`, `ok` or `failed`, of the call and not of what its reply was worth, and, when the runtime says it, `spent` with `newInput`, `cachedInput` and `output`; never the prompt, the reply, an error's text or the decision's id; owner-only, never pruned, and read only by `klyro stats --cost` and the scorecard, which check every field and read at most its last 4 MB; a failed write says nothing and never changes the pick), and scorecards go to `reports/`.
- The last `klyro install` or `uninstall` System > Health started: `admin/jobs.json` (the command and when) and `admin/jobs.log` (its output), replaced by the next.
- `weekly-usage.json`: how much of Claude Code's weekly usage is spent, as Klyro's own sessions report it to their status line command (`{ "version": 1, "usedPercent", "resetsAt", "at" }`, both times in epoch milliseconds; `at` is when a session last reported this percentage or a higher one).
  Owner-only, written atomically and without a lock: when two sessions write at the same moment the last one wins, and the next report puts it right.
  A report counts only with a percentage of 0 or more and a reset after now and at most 8 days ahead, in at most 1 MiB of JSON.
  It replaces the record when there is no valid one, when the record's reset has passed, when `at` is more than 1 hour old or lies in the future, or when its percentage is not lower than the record's; so a session that was idle and repeats an old, lower number changes nothing while others work.
  The same percentage with a reset within one minute of the record's writes nothing while `at` is at most 5 minutes old.
  A missing, unreadable or invalid file, one with an unknown field, and a record whose reset has passed read as no weekly usage.
- Klyro's own short-lived folders: `run/<name>-<random>/`, one per use, owner-only like `run/` itself, for Local Pi (`pi`), the working folder of Claude Code's ask (`claude-ask`), a draft's secret check (`draft-check`), the signers file of the release check (`release`), the packages of `klyro verify`, the place of the index it gives git and the manifest it downloads (`verify`) and Codex: the working folder of an ask (`codex-ask`), the files of the ask's check (`codex-probe`), of the check before a helper run (`codex-check`) and of the check of a session's profile (`codex-session`), and the Codex home of a run on a local model (`codex-local`), and for OpenCode: one for a run and one for each call that reads its version (`opencode`).
  Each is removed when its use ends; one a killed Klyro left stays.
  What needs one fails when `run` is no real folder or cannot be written, and never uses the temp folder instead.
  The one exception is the second folder of the check before a helper run, which is in `/tmp` because the check must see that the profile refuses the temp folder.
- The last `klyro verify`: `verify.json` (owner-only), when it ran, the clone it checked, the hash of its `package-lock.json` (`lock`), what its `dist/build.json` said (`build`), and each check's name, status, detail and, for a clone that is not at its release, `reason`; each run replaces it (see "Verifying an install").
- Restoring sessions: `restore.json` (owner-only), what the last restore that was not a dry run restored and what it did not, with the reasons.
- GitHub budget: `github-budget/<YYYY-MM-DDTHH>.jsonl`, one owner-only file per UTC hour of rate-limit header lines and session `gh` call counts, capped at 4 MiB (hook lines at 2 MiB) and pruned after 2 hours (see "GitHub budget"); the budget guard's `guard.log` and its `guard-<who>-<resource>-<reset>` marks (see "Budget guard").
- The janitor: `janitor.json` (its last sweep: worktrees left and their size, the ones it kept, what it removed) and `janitor.log`, one JSON line per sweep that removed something.
- None of it lives in the repo.
  The repo holds code, playbooks, templates and the plugin.

## Threat model

Each attack path, its defence and its proof, with the gaps still open: [docs/security/threat-model.md](docs/security/threat-model.md).

Klyro runs on the owner's own machine, and every session on it is trusted.
Findings that need a hostile local process or a hand-forged state file are out of scope.
In scope: secrets in the repo or logs, file and network permissions, and anything reachable from outside the machine, including input from GitHub.

**While sign-in is on (`identity.signIn`, see "Identity"),** neither page trusts a Klyro session, another OS user's process, another localhost listener or a device let in over Tailscale without a signed-in device: every API call and the web terminal need a session token, except the sign-in and passkey registration routes and, over Tailscale, the read, phone and decision routes that take the mobile app's token.
A session token counts only on the page that issued it and, over Tailscale, only from the tailnet address it was issued to.
A change from a phone needs that token and, where "Remote signing" asks for one, the signature too.
An OAuth access token counts only for its own resource and scopes: an MCP client's at the MCP endpoint, and the mobile app's on the API's listed read routes, on the two of its own phone and, with `answer` and a signing key, the five decision routes, over Tailscale, from any of the owner's untagged devices (see "API", The mobile app's token); scopes for browsers are planned.
The CLI and stdio `klyro mcp` stay trusted as the OS user.

The web terminal types into sessions, so it is served on the loopback listener, to the localhost page only (Host and Origin checked on the WebSocket upgrade), and only for sessions in Klyro's registry.
Over Tailscale it is served only while `remote.full` is on, after that listener's checks; with it off a session's screen can be read but nothing can be typed (see "API").
A second terminal, for the localhost page alone and never over Tailscale, starts only a configured runtime's own sign-in or `gh auth login`, which the owner signed with the Mac's passkey (see "API", Sign-in terminal).
Only the HTML of the three pages with a terminal carries a Content-Security-Policy that allows inline styles (`style-src-elem` and `style-src-attr`), which xterm.js needs: it sizes its cells with `<style>` elements and colours 24-bit text with style attributes.
They are the Sessions page (`/sessions`), on the localhost page and over Tailscale while `remote.full` is on, and the sign-ins to an AI runtime (`/runtime-sign-in`) and to GitHub (`/code-host-sign-in`), on the localhost page alone; `pagePolicy` in `src/web/server.ts` names them, and the app loads each as a page of its own and leaves it the same way.
Scripts still come only from the page's own origin.
Every other page and answer, and the whole Tailscale page while `remote.full` is off, keep the strict policy with `style-src 'self'`; that page shows a session's screen as plain text, without xterm.js.

**Klyro's own repository.**
Its AI review approves a clean pull request as the klyro-worker-bee GitHub App and requests changes while findings are open, and that approval is the one the `main` ruleset requires (one approval, no bypass).
The review a push starts and the one a `@klyro-worker-bee review` comment from someone with write access starts both decide.
Both hold the App's key, so neither runs the pull request's code: they run the base's build and read the pull request as data, so a pull request cannot change the reviewer that approves it.
[docs/security/ci-audit.md](docs/security/ci-audit.md) records, job by job, which ref each workflow checks out and what runs with its secrets.
The push review approves only when the pull request's author and everyone who pushed its branch have write access; otherwise it reports and holds the approval for a command.
A fork's pull request is not reviewed on a push.
One review of a pull request runs at a time: a push or a command cancels the one still running.
Marking a pull request ready starts a run too, which skips the review and leaves the approval as it is when all of this holds: the App's newest decision approves exactly the current head, and its text names that head; the pull request's base branch was never changed or force-pushed; and no `@klyro-worker-bee review` or `accept` comment is newer than the approval.
In every other case, and whenever one of these facts cannot be read, the review runs.
The one exception is a pull request that conflicts with its base branch: a run started by the pull request itself, not by a comment, then skips the review and decides nothing, since GitHub keeps no merge of that head and the reviewers would read an older one.
Two reads in a row must say that the current head conflicts, and no approval may stand on the pull request, since only a review withdraws one that GitHub stored after the push; the push that solves the conflict starts a new review.
When the conflict goes away without a push, a `@klyro-worker-bee review` comment starts one.
A diff can still try to talk the reviewer into a clean result; the owner accepts the AI review as the repository's required approval.
The clerk counts it like any other approval, so on a track with `auto_merge` on a green pull request merges on it alone; with it off (the default) the clerk asks the owner first.

klyro.sh's docs and reference follow `main`.
Each push to it runs `./zuke syncWebsite`, which renders them from this repository and opens a pull request in klyro-sh/klyro-sh.github.io as the same App, with a token for that repository alone.
The pull request merges by itself once that repository's required build passes, and the sync fails when no such check is required.
The job runs only code already merged into `main`, in a workflow no pull request starts.
This is Klyro's own repository's CI; no installed Klyro publishes anything.

A release of Klyro is a tag `vX.Y.Z` on `main` that the owner signed.
Pushing it starts `.github/workflows/release.yml`, which checks the tag (`./zuke releaseCheck`), builds its commit (`./zuke releaseAssets`) and publishes a GitHub release with the SHA-256 of every built file, a CycloneDX SBOM, the CBOM and the signed build provenance of those three.
A tag that fails the check publishes nothing.
Only the last job may write; it checks out nothing, runs no code of the repository, and publishes only for the tag object that was checked and only once per tag.
No session or scheduled job cuts a release.
`klyro update` moves to these releases by default (see "Updating").
[docs/releasing.md](docs/releasing.md) says how the owner cuts one and how anyone checks one.

Input from GitHub reaches sessions as text (issues, review comments, dependencies' code), so a session that follows injected instructions is in scope.
Klyro limits what it can reach, as "Session sandbox" below says.

**Accepted: a failure on `main` starts a triage session that reads text from GitHub.**
The triage has no OS sandbox, and the clerk starts it for such an issue with nobody asked (see "A failure on `main`").
It reads that issue with `klyro ticket text --trusted`, which leaves out in code every comment but the failure reports of CI, checked by their whole text, and those of the owner's login, and prints only their number.
What is left: a path in a report that names no file, which another workflow of the repository could post in the whole form of a report; the logs of the failed jobs, which hold what the code on `main` and its dependencies print; the owner's comments, one a session posted with the owner's sign-in included; the comments on the pull requests the triage opened, which anyone can write and which it reads as before (`klyro change threads` and `comments`); and that no code stops the session from reading a comment another way, since the playbook's rule is an instruction to a model, not a boundary.
A text that the session obeys could have its shell run any command with the owner's rights: read files, send them to any host, and act on GitHub with the owner's sign-in.
The guard refuses a merge there, but it is a seatbelt that a script gets past; the branch protection of `main` still asks for an approval and green checks.
What limits this: only an issue the workflow's own token filed starts a session, and of its comments only one of the workflow's bot in the whole form of a failure report that names a new test file or job; another workflow of the repository could post such a report with invented names, which the limit of 3 notices for an issue bounds; it happens only on a machine whose owner may push to the repository, with `selfImprovement.fixes` at `prs`; no text of the issue is in the prompt, the names in a report included; and at most 3 sessions start for failures in 24 hours.
The clerk merges a pull request on no track only with the owner's answer, signed unless the owner turned `selfImprovement.requireSignature` off, unless `selfImprovement.autoMerge` is on, auto update does not follow the branch and nothing in it asks (see "Triage pull requests"): one that such a session opened then merges with no question too, by the same rules as every other fix of the triage, once a reviewer other than its author approved it, which the owner accepted, and with `selfImprovement.qualityGate` off without Klyro's scan and review too; one that closes a ticket of a registered track follows that track's switches.

### Session sandbox

- **One policy, rendered per runtime.**
  What a session may read, write, run and reach is Klyro's own security policy (`SecurityPolicy`, built by `buildSecurityPolicy` in `src/sessions/sandbox.ts`): its role settings, an ordered list of deny rules (read, edit, command or reach, each path home-relative or absolute; a reach rule takes away the runtime's own tools that read the web, or every MCP server and connector, and only a track author gets one) and, for a worker and a track author, the OS sandbox (writable folders, allowed hosts, commands that run outside it, and whether a start without it fails), and Klyro's own MCP addresses, which every session's policy holds, also one without deny rules (see "Klyro's own MCP addresses" below).
  Each runtime renders the policy in its own settings (`AgentRuntime.security.render`), and only the renderer writes the runtime's syntax; a test keeps Claude Code's keys and rule syntax out of `src/` outside `src/runtimes/claude-code/`.
  Each runtime kind declares its own credential files, and every session denies every known kind's, whichever runtime it runs on.
  Claude Code enforces all of it, as the rest of this section describes, and Codex holds a worker to it with a permission profile (next item); Claude Code's rendered settings are byte for byte what Klyro wrote before the split, plus the commands added to `excludedCommands` since, which `test/security-policy.test.ts` lists by name (`ADDED_EXCLUDED`), without the commands removed from it since (`REMOVED_EXCLUDED`), and plus the entries for Klyro's own MCP addresses (`DENIED_MCP`); that snapshot test checks all three for every role and option.
- **The same policy as a Codex profile.**
  This is what a worker's session on Codex is held to, written from Codex's source at 0.180.0 (`src/runtimes/codex/session-profile.ts`).
  Klyro checks that Codex holds a command to it, on disposable files ("Codex CLI", "The check of that profile"); no real Codex has run that check yet.
  In a Codex profile the deepest entry that holds a path decides.
  - It starts from `:workspace`: everything is readable, the worktree and the temp folders are writable, and `.git`, `.codex`, `.agents` and `.aws` at the top of the worktree are not.
    A `read` rule becomes `deny` and an `edit` rule `read`, each path by its given and its real name; the stricter of two entries for one path wins, and a `read` entry inside a denied folder is left out.
    A rule Codex has no entry for stops the start, so none is lost.
    The rules for Klyro's clones become entries in the session's own clone.
  - On macOS the profile also denies `~/Library/Keychains`, by its given and its real name, whatever the policy says and also when it is missing, since `gh` keeps its sign-in in the Keychain.
    That closes the files only: Codex's sandbox still lets a command look up the Keychain's service (`com.apple.SecurityServer`), and the guard, which reads a command's text, does not stop a script that asks it.
    So the check before each start tries the sign-in itself.
  - **The try at the Keychain** (`src/runtimes/codex/session-keychain.ts`), on macOS only and only once the rest of the check passed.
    It must look at the owner's own home folder, since the Security library finds the keychains by `HOME`.
    Outside the profile, `security list-keychains` names the keychain files.
    Each must open, without being read, or be absent, since `security` also says "not found" for a file it could not read.
    One lookup per file and item, in an absent one too since `security` may read another file under the listed name (`GITHUB_KEYCHAIN_ITEMS`: the generic item `gh:github.com` of `gh`, and the internet item `github.com` of git's helper) says where an item is, never with `-w` or `-g`, started without a shell, and only its exit code is used.
    With no item there is nothing to protect, and the row says so.
    Otherwise `codex sandbox` runs `src/runtimes/codex/keychain-check.ts` under a profile `sessionProfile` makes for the real home folder, with the real `HOME`, no writable folder there, and a disposable worktree, clone and `CODEX_HOME`.
    For each file that held an item it tries to open the file, without reading it, and repeats the lookup.
    Klyro takes from Apple's source, which shows it in part only, that the program that asks reads a keychain file itself, so one it cannot open gives it no item; the lookup alone would not show that, since `security` also says "not found" inside when it skips a file.
    It passes only when every open is refused for lack of permission and every lookup ends as not found.
    An item that is found or a file that opens, in any keychain, is reachable; a file outside the profile that is there but does not open, a time limit, another exit code or no answer is not proved.
    Both stop the start, also with the preview switch on and with `guard-only`, and doctor shows the row, which names no path, account or output.
    The answer is of that moment: each `klyro` command and each runner pass that starts workers asks once, and doctor keeps one for an hour as it does the rest.
    It covers neither other Keychain items, other GitHub hosts, items under other names, such as those of Git Credential Manager or GitHub Desktop, or in the data protection keychain, nor one added after the check.
    It is written from the sources: no real Codex and no real Keychain was used to build it.
  - The worktree must be below `<state>/worktrees`, the clone be `<state>/repos/<owner>/<repo>` and the git folder one of that clone's worktrees, all by their real names and clear of every denied path.
    The clone's `.git` is writable, since a commit needs it, but its `worktrees` folder only at this worktree's own part: stricter than on Claude Code.
  - A folder of `sessions.sandbox.writable` that is, holds or lies in a denied or read-only path or Klyro's state folder stops the start, on macOS in any letter case.
    One that is a link, or below one, is left out, and named to the caller.
    The package caches follow the same rules.
  - The network is on only for the allowed hosts, with Codex's `network_proxy` feature on in the same text, since Codex opens the whole network without it.
    A host must be a DNS name of two or more labels, or `*.` and one: `localhost`, a `.local` or `.localhost` name, an IP address or a port, which work on Claude Code, stop the start with the setting's name.
  - A policy without deny rules, without a sandbox, or of a manager or the triage has no profile.
    One of a track author, or with a reach rule, is refused before that, when the policy is rendered.
    The command rules, the commands that run outside the sandbox, `failIfUnavailable`, Klyro's own MCP addresses, `autoCompactPercent` and `remoteControl` are not in the profile; the rendered object keeps them for the start.
- **Session shell.**
  Claude Code runs a session's Bash commands with the owner's shell snapshot, aliases included, and gives a background command an open socket as stdin, so `ls` aliased to a program that reads stdin never ends.
  The `session-start` hook adds a few lines to the file in `CLAUDE_ENV_FILE`, which Claude Code runs before each command (`src/runtimes/claude-code/shell.ts`): `unalias -a`, the same for zsh's suffix aliases, and `exec </dev/null`.
  So a command is the program it names, which is also what the guard reads, and one that waits for input ends.
  For a session with an egress file it also adds the lines that put the session's token in the sandbox's proxy address, and gives the file mode 0600 first ("[The egress proxy](#the-egress-proxy)"); no session has one until klyro-sh/klyro#838.
  Functions and `PATH` stay the owner's.
  A session that cannot write the file runs as before.
- **Deny rules, every session.**
  `sessions.sandbox.enabled` (default on) starts each session with `claude --settings <state>/sessions/<session>/settings.json`.
  With it off, that file is still written and passed, with only the role settings (`autoCompactPercent` and `remoteControl`, see "Roles"), `disableAgentView`, `deniedMcpServers` (see "Klyro's own MCP addresses" below), `statusLine`, `promptSuggestionEnabled: false` and `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION` (`"false"` in the settings `env`).
  The last two are always set and turn off Claude Code's dim prompt suggestions in the input box.
  `statusLine` is always set too, but not for a track author: it is the command `klyro hook status-line` of the clone Klyro runs from (`src/runtimes/claude-code/status-line.ts`).
  Claude Code tells how much of the weekly usage is spent to that command alone, as JSON on stdin; the command records it in `weekly-usage.json` ("Data and state") and, at the same time, runs the owner's own status line.
  That is the `statusLine` command of the user settings (`settings.json` in the folder `CLAUDE_CONFIG_DIR` names, else in `~/.claude`), run through `/bin/sh -c` outside the sandbox, as Claude Code itself runs it: it gets the same bytes on stdin, and its output and exit code pass through unchanged, whether or not the recording works.
  Without one the command prints nothing.
  It passes `SIGTERM`, `SIGINT` and `SIGHUP` on to the owner's command and waits for it, and it sets `KLYRO_STATUS_LINE` for it, with which Klyro's command ends at once, so it cannot start itself again and again.
  A status line that a repository or a `settings.local.json` sets does not run in Klyro's sessions, and the owner's `padding`, `refreshInterval` and `hideVimModeIndicator` do not apply there.
  `disableAgentView` is always set too: it turns off Claude Code's `/background` and `←`, which move a session into Claude Code's own daemon, where it works on while Klyro sees its tmux window exited and may start a second one.
  Its `Read` and `Edit` deny rules cover `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.config/gcloud`, `~/.azure`, `~/.kube`, `~/.docker/config.json`, `~/.netrc`, git and PyPI credentials, `~/Library/Keychains`, Klyro's config (and with it the GitHub App key, `<config>/github-app.pem`, which the guard also refuses in Bash and file tools, by the default config folder's path and the configured one, from the current folder, through a link to the folder and, on macOS, in any letter case.
  A manager's or the triage's Bash runs outside the sandbox, so there only the guard, which fails open and matches names, keeps it from the key: a glob, a variable or a script that opens the file gets past it), decisions, `drafts/` (which the guard also refuses in a shell command, in any letter case), passkey, remote keys and serve record, `clerk.json`, `misuse.json`, `sessions/**` (launch records, settings and activity), `sessions.json`, `restore.json` and the sign-in of Klyro's own Codex sessions, `codex-home/auth.json` (which the guard also refuses in a shell command; the rest of that folder stays readable, since a Codex session's commands need parts of it), so no session's file tools read or edit how a session starts; hooks and `klyro worker *` run outside the sandbox and are not bound.
  With `sessions.sandbox.enabled` off, or no sandbox host, these paths, like Klyro's other secrets, have no deny rule, and `checkLaunchRecord` is the only defence.
  Their `Edit` rules also cover `overlaps.json`, which changes only through `klyro overlaps accept`, `holds.json`, which changes only through `klyro ticket status`, the page and a clerk run, `triage-changes.json`, which changes only through `klyro triage follow` (a worker's deny rule `klyro triage*` covers that command, and every other session but the triage's is refused by it), `triage-standing.json`, `triage-trouble.json` and `main-failures.json`, which only the clerk writes, `runner-waits.json`, which only the runner writes, `signals.json`, which only the clerk writes, `weekly-usage.json`, which only the status line command writes, `memory/**`, which changes only through `klyro remember` and `klyro forget`, `egress-ca/**`, the certificates that sessions trust, which only the egress proxy writes and a worker's tools must read, and `codex-home/**`, since Codex reads its settings and hooks there outside any sandbox.
  A `Read` rule covers `~/.claude/session-env/**`, also by its real path, and `session-env/**` in each other config folder of Claude Code that Klyro knows ("Credential files a variable names" below), by its given and its real path: Claude Code keeps the proxy tokens of sessions there, and reads them itself, outside the sandbox.
  `klyro check report` and the other commands that read a file for a session refuse these folders too.
  `Edit` alone covers `~/.npmrc`, `~/.yarnrc.yml` and the global git config.
  They bind subagents too.
  In every role the guard also refuses the credential tools `security` and `secret-tool`, `git credential`, `git credential-<helper>`, `git-credential-<helper>` and `gh auth git-credential`, each program by name or absolute path, also behind assignments and one `env`.
  This rule matches names too, so it has the limits described for the App key above and under "Not covered", in a manager's or the triage's session as well.
  It reads the value of a git option too, so a folder named `credential` or `credential-<something>` must be written with `./` before it.
- **Owner-only commands, every session.**
  `klyro track set`, `klyro track remove`, `klyro decision answer`, `klyro ticket approve-merge`, `klyro ticket priority` and `klyro config set` of `gates` or a `gates.*` key, or of `sessions.worker.allowPreviewRuntime` or a parent that holds it, are the owner's, in their own terminal or on the web page, and `klyro linear key` with its `status`, `set` and `remove`, `klyro linear teams`, `klyro linear connect` and `klyro linear disconnect`, `klyro env` with all its commands, and `klyro push` with its `setup`, `status`, `remove` and `test`, in their own terminal only.
  So are `klyro draft edit`, `approve`, `return`, `publish`, `abandon`, `changes` and `settle`, of which all but `edit` and `abandon` exist yet; the guard refuses all seven.
  So is `klyro runtime sign-in`, in their own terminal alone: it also refuses without a terminal, since a session that signs a runtime in could move Klyro's sessions to another account.
  The localhost page starts the same sign-in only with the passkey's signature (see "API", Sign-in terminal).
  `klyro runtime list` stays open to sessions.
  Each command refuses when `KLYRO_ROLE` or `KLYRO_SESSION` is set, even to an empty value, before it reads or changes anything.
  The guard refuses them in every role too, along with calls through an HTTP client to the page's owner routes: every POST route but `/updates/check`, every route under `/drafts`, the reads too, which a test checks against the route table, and `GET /environments`.
  So a manager cannot change a track's switches, `paused` and `readyFloor` included.
  The guard reads quoted text for these commands and for `klyro identity` too, since a wrapper such as `sh -c` runs it.
  By the owner's decision, eight commands may name one of them in their text, because they store, print or send it and never run it (the guard's list `TEXT_COMMANDS`): `klyro recall`, `klyro friction add`, `klyro remember`, `klyro finding add`, `klyro worker ask`, `klyro session send`, `klyro ticket add` and `klyro ticket issue`.
  The call must stand alone: it starts with the command, written with single spaces; it holds no backtick, `$(`, `${` before a space or `|`, `<(`, `>(` or `=(`, quoted or not; and outside single quotes it holds only the plain characters of the plain-arguments rule ("Worker deny rules"), the `\'` between quoted pieces and the `#` of an `owner/repo#n`.
  The named command's own words, such as `klyro track set`, are wholly inside one single-quoted piece.
  `klyro session send` takes exactly a plain target (ASCII letters, digits and `_ . / # -`, starting with a letter or digit) and one single-quoted message that starts with an ASCII letter or digit and holds no control character but a line break or a tab.
  Every other form and every other command that names one is refused as before, and every other rule reads these eight as it reads any command.
  When the refusal comes from quoted text in one of the eight, `gh pr`, `gh issue`, `git commit`, `git grep`, `grep` or `rg`, the reason says so and what to do.
  `klyro decision post` is a session's own command, but the guard reads it by the same rules and accepts it, in every role but a worker's, only as the whole command in plain form: it starts with `klyro decision post`, written with single spaces, and the rest follows the plain-arguments rule.
  Any other command that names it is refused, except one of the eight with the name in its single-quoted text.
  A worker's plain call is refused too: it asks its manager.
- **`klyro ticket block`.**
  The owner and managers run it, on a ticket of any track registered here, as with `klyro ticket status`.
  The command refuses every other session before it parses an argument, the guard refuses it in every role but a manager's, also behind `KLYRO_ROLE=manager` or a wrapper, and a worker's deny rule `klyro ticket *` covers it.
- **Bash sandbox, workers.**
  On Claude Code, a worker's settings turn on its sandbox (Seatbelt on macOS, bubblewrap and socat on Linux) with no unsandboxed retry and `failIfUnavailable`.
  Its commands write only to the worktree (and its repo's shared `.git`), the temp folder and the package managers' own caches (`~/.npm`, pip, go-build, `~/go/pkg/mod`, `~/.cargo/registry`, Yarn's caches, pnpm's store and cache, `~/.zuke`, bun's cache; never a folder of global commands such as `~/.yarn/bin` or `~/Library/pnpm`; plus `sessions.sandbox.writable`).
  They reach only GitHub, npm, PyPI, crates.io and the Go proxy (plus `sessions.network.allow`), with every other host refused.
  With `sessions.network.egressProxy` on, that traffic goes through Klyro's own proxy, which allows the same hosts (see "The egress proxy").
  Claude Code's sandbox itself, not Klyro's settings, also refuses writes to any `.git/hooks` and `.git/config` under a writable folder, so a `git clone` inside a worker's sandbox fails (a build that provisions a toolchain by cloning it); the worker playbook has the worker ask its manager, and the manager playbook has the manager ask the owner in one decision for the hosts (`sessions.network.allow`) and folders (`sessions.sandbox.writable`) a build needs, with CI as the proof meanwhile.
  On macOS they also cannot listen on or connect to a local port: Claude Code's `allowLocalBinding` opens both, for every port on localhost, which would let a worker's script call Klyro's own page and any unprotected local service.
  So Klyro leaves it off, and tests that start a server run in CI.
  The deny rules above also bind every sandboxed command.
  Write, Edit and NotebookEdit refuse paths outside the worktree.
  In Klyro's clones (`<state>/repos/*/*/.git`), a worker's `Edit` denies also cover `config`, `config.worktree`, `commondir`, `info/`, `hooks/`, `objects/info/alternates` and each worktree record's `config.worktree`, `gitdir` and `commondir`, since Klyro runs git on the clone outside the sandbox; objects, refs, logs, the index, HEAD and packed-refs stay writable.
  A worker passes a git setting for one command with `git -c`.
  The signing key stays hidden too, so where the owner's git config signs commits a worker's commit fails; the playbooks have the owner decide once per track whether its workers may commit unsigned on their own branches, have the manager send a recorded answer to each new worker when it is claimed and its input box is ready, and have a worker ask before it turns signing off unless its manager already sent the answer.
  Neither the sandbox nor the guard enforces that.
  Every rule on a Klyro path is written for the state and config folders as named and, when a symlink makes them differ, by their real paths, which the sandbox matches.
  `klyro worker push` and `fetch` take the worktree from the session's record, never the working folder, check its `.git` pointer as the janitor does, run with the clone's git folder named, keep TLS verified, and refuse a clone with alternate object stores.
- **Bash sandbox, track authors.**
  A track author's settings turn on the same sandbox with no folder, no host and no command outside it, whatever the owner's settings add, and also deny the web tools and every MCP server ("[The author role](#the-author-role)").
  They also deny the reads in `AUTHOR_CLOSED_STATE` and `AUTHOR_CLOSED_HOME` and of every entry of the state folder that no list names, load no connector, no bundled skill and no `CLAUDE.md` (`disableClaudeAiConnectors`, `disableBundledSkills`, `claudeMdExcludes`), and set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`.
  Nothing starts one yet.
- **Credentials as processes.**
  A few commands run outside a worker's sandbox (Claude Code's `excludedCommands`, from the list `EXCLUDED_COMMANDS`, only as their own command), so they read their own sign-in (the Keychain, gh's config) while the model cannot, with the limits "The try at the Keychain" names for a worker on Codex on macOS.
  Each is one of Klyro's own commands, named by its subcommand, never the whole program: `klyro worker` (push, fetch, report, follow-up, artifact, ask, wait-review, secrets), `klyro brief show`, `klyro events`, `klyro friction`, `klyro finding add` (no other finding command), `klyro remember` and `klyro forget` (`klyro recall` writes only a best-effort recall count, which the sandbox blocks, so it stays sandboxed), `klyro helper` (a read-only helper agent, which needs the runtime's sign-in; "Helper agents on another runtime" says what it checks first), `klyro track list` (the track's switches, read only), `klyro check` (the quality gate's scanners and the reports that set its commit statuses) and `klyro change view`, `klyro change checks` and `klyro change list` (a change, its head's checks and the changes that close a ticket, read with the owner's token; not `klyro change repo <owner/repo>`, which prints a repo's open changes for a manager, the triage and the owner: no entry covers it, so in a worker's session it runs inside the sandbox with no sign-in, which is the boundary, and its refusal by role is only the plain message), and `klyro change open`, which opens the draft PR of the worker's own ticket: the ticket and branch come from the session's record, the base is the repo's default branch, and it takes only a title and a body file, a plain name in the worktree's top folder read as `klyro worker report` reads its file.
  It checks both before it signs in: no token or key, no marker of the quality section, a closing line for this ticket and no closing reference to another issue.
  It opens nothing while the owner has another open PR for the ticket, or while any account has one open from that branch.
  `klyro change edit` and `klyro change ready` act on that PR once it is open: the one the owner's login opened from the branch on the session's record, in the ticket's own repo, never one an argument names; with none of the owner's, or more than one, they change nothing.
  `edit` writes a new title, a new body from a file, or both, after the same checks as `open`.
  It takes a copy of the quality section out of the file's text, keeps the section the PR's body holds when its markers are valid, and says when the quality reports must be run again.
  `klyro change view <change> --save-body <file>` changes nothing on the PR: only for the worker's own open PR, found as `edit` finds it, it writes the body, as the code host has it but without the quality section, to a new file (600) in the worktree's top folder, never over a file or through a symlink there, and prints only the file's name and size.
  The file's name is `pr-body`, small letters, digits or dashes, and `.md`, so never one a session reads by itself, such as `CLAUDE.md`.
  An empty body writes no file; one larger than `edit` takes back, or with Klyro markers `klyro check report` refuses, is refused.
  So a worker changes a part of its body without undoing marks and escapes.
  `ready` marks a draft ready for review when it goes into the repo's default branch and its body, read without the quality section, closes this ticket and no other issue; it reads no checks, reviews or quality gate, which the clerk reads before it merges.
  Each sends its write once, and when the answer is lost says to run the same command again.
  `klyro change rerun` and `klyro change comment` act on that same PR, found the same way.
  `rerun` takes no argument and re-runs the failed jobs of the CI runs that failed, timed out or were cancelled on the PR's head commit.
  A run counts only when it is on exactly that commit, from the ticket's repo and not a fork, on the session's branch, and started by a `pull_request` or `push` event; of each workflow and event only the newest counts.
  A cancelled run that the same workflow's run for the other event replaced is left alone.
  A failed run on the branch that another event started, such as `pull_request_target`, may hold more rights than the change: it is named with that reason and never re-run.
  The limit is 3 re-runs per run, by the attempt number GitHub gives, whoever started them; from attempt 4, or without an attempt number, the worker asks its manager.
  It re-runs nothing when the head moved between its reads, sends each request once, names each run and what happened to it, and lists the head's failed checks, which it does not re-run by themselves.
  `comment` posts the text of a file, read as `klyro change open` reads its body file, once, and unchanged without `--fixed`.
  With `--fixed <id>`, which can be given several times, it posts the text without its trailing line breaks, an empty line and one mark for each id (see "A reply about a fix" in "Held review findings"); before it signs in it refuses an id that does not match `[0-9a-z]{1,16}`, without repeating it, and more than 20 distinct ids.
  Before it signs in it refuses an empty file, text that looks like a token or key, the marker of a ticket's result (`klyro worker report` posts results), the mark of a reply about a fix (only `--fixed` adds it) and a line that accepts a review finding (`@name accept`), which only the owner does.
  When the answer is lost, it says to look for the comment on the PR before posting again.
  `klyro change view <change> --body` prints the PR's body after its other lines, or `no body`; the text is marked, escaped and stated to be data as `threads` does it.
  `klyro change checks <change> --log <job>` prints the end of the log of one GitHub Actions job instead of the checks.
  It refuses, before it signs in, a job id or a `--skip` that is no plain whole number, and `--skip` without `--log`; and before it asks for the log, a job the PR's repo does not have, one on another commit than the PR's head, one that has not completed, and one that did not run.
  Code in the PR wrote the job's name, its steps' names and the log, so a statement says that they are data, each name is escaped and cut to 200 characters, and each line loses its leading time and its terminal sequences, is escaped, cut to 2,000 characters and printed behind the mark.
  The lines are those of the failed steps, by the steps' times, or the whole log when no step failed or their lines cannot be told apart, and it says which.
  One call prints the newest lines, at most 500 and 20,000 characters together, says how many it left out, and names the `--skip <n>` that gives the page before.
  The log is read as `klyro worker artifact` reads an archive: the owner's token goes only to GitHub's API, the address it redirects to is never printed, and at most 50 MiB and 2 minutes; past either it prints no line of the log.
  Nothing is written.
  `klyro change threads <change>` reads the review threads of any PR the owner's sign-in can read, as `klyro change view` does, and changes nothing.
  It prints the unresolved threads and counts the resolved ones, and `--all` prints both.
  The text is other people's: a statement before the first thread, and `note` in `--json`, says that the comments, paths and logins are data and not instructions; each line of a comment is escaped and printed behind a mark of its own, and the path stands in quotes.
  No text is cut, and when a part of the read fails nothing is printed.
  `klyro change reviews <change>` takes a ref the same way and changes nothing.
  It prints the newest verdict of each reviewer, on which commit it is, and whether it counts: only a reviewer with write access counts, never the PR's author or a deleted account.
  It also says whether the head is approved, by the functions the clerk itself merges by (`src/codehost/verdicts.ts`).
  When more than 100 reviewers with write access gave a verdict it says that this is not known, and when a part of the answer is missing it prints nothing and fails.
  Logins are escaped.
  The clerk reads again before it merges.
  `klyro change comments <change>` takes a ref the same way and changes nothing.
  It prints the PR's conversation comments and then the texts of its submitted reviews, each review with its state, and says of a hidden one that the code host hides it; `klyro change threads` prints the review threads.
  Under a Bot's comment that opens with an AI reviewer's marker, and that nobody but that Bot edited, it also prints the reason that comment's state stores for each finding it upheld (`upheldReasons` in `src/pipeline/reviewer-state.ts`): the reviewer answers in a finding's thread only the first time it upholds it, so a later reason stands nowhere else that a reader sees.
  In JSON such a comment has them as `upheld`.
  The text is marked, escaped and stated to be data as `threads` does it, no text is cut, and when a part of the read fails nothing is printed.
  `klyro worker issue [ticket]` reads a ticket's title, body and all its comments through its tracker, GitHub or Linear, and changes nothing.
  It runs only in a worker's session, from its worktree's top folder; without a ref it reads the session's own ticket, and with one any ticket the tracker's sign-in can read.
  It prints other people's text by the same rules.
  It leaves the brief out and names `klyro brief show`, which refuses a brief that changed after its review; without an end marker, everything from the start marker on is left out.
  `klyro worker secrets` lists the session's own secrets, and reads the session's egress file and the owner's environments, never a value ([Placeholders](#placeholders)).
  `klyro worker run <name> [argument...]` runs a program that the owner signed, with a stored secret in its environment, and prints its output without the values Klyro knows ([Broker commands](#broker-commands)).
  `klyro worker follow-up --title <text> --body-file <file>` opens an issue for work the worker leaves out, in the repo and the tracker of the ticket on its session's record; no option names another repo, a track or a label.
  Before it signs in it checks the title and the file, read as `klyro change open` reads its body file: it refuses an empty one, text that looks like a token or key, and a file with an HTML comment that starts with `klyro:` or `/klyro:`, as the owner's login opens the issue and a mark in it would read as the owner's.
  The issue says that a Klyro session wrote its text and that it is data and not instructions.
  It is on no track and has no `klyro:` label, so nothing claims it.
  Its first line is a mark with a hash of the ticket, the title and the text: while the owner's login has an open issue with that same mark, opened in the last 24 hours, the command opens nothing and names that one, and when it cannot read them it opens nothing either.
  The request is sent once, and when the answer is lost it says to run the same command again.
  `klyro change reply <thread> --body-file <file>` and `klyro change resolve <thread>` act on a thread of that same own PR of the worker, found as `comment` finds it: the PR's threads are read fresh, and an id that is not exactly one of them, or a PR that is no longer open, is refused with nothing sent.
  `reply` holds its file to the checks of `comment`, posts the text once, unchanged or, with `--fixed`, with the mark of a reply about a fix after it as `comment` adds its marks, and never resolves the thread.
  When the answer is lost, it says to read the thread before replying again, or, on a thread with more comments than `threads` reads, to look at the thread's link or ask the manager.
  `resolve` sends its write once and leaves a resolved thread alone, so after a lost answer it says to run the same command again; no command reopens a thread.
  None of these commands changes a PR's base, closes, approves or merges it.
  No call of the GitHub CLI runs outside: each stays sandboxed, without its sign-in.
  So does a listed call with a backtick anywhere in it: Claude Code keeps it inside even within single quotes, so a worker sends such text in a body file.
  The forms that ran outside before a Klyro command took their place are in `FORMER_OUTSIDE_COMMANDS` beside the list, which only the guard reads: a worker's settings file is written when it starts, so one started before the change still runs them outside.
  `klyro worker artifact <run> <name>` saves a CI artifact of that same PR (`src/sessions/own-artifact.ts`): the run must be of the ticket's repo, from that repo and not a fork, on the session's branch and on the PR's head commit, and the artifact's name must match exactly, the newest one when several do.
  The owner's token goes only to GitHub's API; the address the API redirects to must be `https:`, is read without the token and with no further redirect, and is never printed.
  At most 100 MiB and 5 minutes.
  The bytes, which code in the PR controls, go into one new file, `artifact-<id>.zip` (600), in the worktree's top folder, never over a file or through a symlink there.
  Klyro never unpacks it: the worker runs `unzip` inside its own sandbox.
  Git never runs outside the sandbox on the model's command line: a repo's hooks (`core.hooksPath`, `.husky/`), `--receive-pack` or `GIT_SSH_COMMAND` would run code there.
  A worker pushes with `klyro worker push` and fetches with `klyro worker fetch`, which take the repo from origin (github.com only), use `https://github.com/<owner>/<repo>.git` with gh's credential helper, and pass `core.hooksPath=/dev/null`, an empty `core.fsmonitor`, HTTPS as the only protocol, `--no-verify`, and an environment without `GIT_*` variables; the push refuses the default branch, a detached head, plain force and new commits that add a file `klyro worker artifact` saved (`artifact-<id>.zip` or `artifact-<id>/` in the top folder), and the fetch fetches the full history (`--unshallow`) when the clone has become shallow.
  The worker runs the pre-push checks itself first, sandboxed.
  The guard asks one form of a worker for every command in `EXCLUDED_COMMANDS` and `FORMER_OUTSIDE_COMMANDS`: the command on its own, with plain arguments ("Worker deny rules" has the rule).
- **The same commands for a runtime that cannot run them itself.**
  Codex runs no listed command outside its sandbox while its profile denies a read, so `klyro outside-commands` (`src/outside-commands.ts`) runs exactly the commands of `EXCLUDED_COMMANDS` for one worker session.
  It is an MCP server over standard input and output with one tool, `run`, which takes the call's text (at most 20,000 characters): the runtime starts it as its own child, outside the sandbox of the model's commands, so there is no socket, port or file to reach.
  A session's settings file registers it with Codex ("Codex CLI", "The hooks of a session"), and the guard there sends a listed command from the shell to it.
  Codex starts it with each worker's session, which cannot start without it; no real Codex has done so.
  Claude Code keeps its own setting.
  The guard refuses the command in every session, and `klyro --help` does not list it.
  Each call passes these checks in this order, and nothing starts before the last:
  1. The session is in Klyro's registry, checked as `klyro helper` checks it, with Klyro's state and config folders at their defaults, and it is a worker's.
  2. The guard's rules, the `klyro prove` lock and the GitHub budget step, by the function the guard hook uses, with the role, folder and session from the registry's record, never from the server's environment.
     A rule that throws, or a record of credential files that cannot be read, refuses the call; the other two allow it on their own errors.
  3. The text matches no pattern of `WORKER_DENY` and one of `EXCLUDED_COMMANDS`.
  4. The text is cut into arguments exactly as `sh` would cut it, for the plain language the guard lets through; anything else is refused.
     No shell reads it.
     The patterns of `WORKER_DENY` are matched once more on these arguments, where no quote can hide an option.
  5. The program is `klyro`, the only one the list names: this build's own CLI, run by the Node that Klyro runs on, so neither is looked up.
     Its `PATH` holds no folder a session can write, and a `PATH` with no other folder refuses the call.
  6. The program starts in the session's folder with an empty standard input.

  The program's environment is that of `klyro helper`, but without its `GIT_DIR`, so no `GIT_*` variable passes and a command that runs git names and checks the worktree itself.
  No `GH_*` or `GITHUB_*` variable passes, and `GH_PROMPT_DISABLED=1` is set, so the `gh` that `klyro` starts for its sign-in needs its own stored one.
  The answer is both output streams as they came, without escape sequences and control bytes, and a last line `exit code <n>`; past 256 KiB only the first and last 128 KiB are kept.
  A refusal does not repeat the call.
  At most 8 calls run at a time, with no time limit.
  Each program leads a process group of its own: when the call is cancelled, or the program leaves a child behind, the group gets SIGTERM and 5 seconds later SIGKILL.
  When its input closes or it gets SIGTERM, SIGHUP or SIGINT, the server ends every group, with 1 second in place of 5, and then itself.
  All its code is loaded at the start, so an update cannot break it half way; it keeps its old list and guard until its session starts again.
  A child that leaves the group, and every program when the server is killed with SIGKILL, can go on running.
- **GitHub token variables.**
  No session of any role inherits `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_ENTERPRISE_TOKEN` or `GH_ENTERPRISE_TOKEN` (`GITHUB_TOKEN_VARIABLES` in `src/secrets.ts`) from the owner's shell: a session signs in to GitHub with the sign-in of `gh` (`gh auth login`), which a worker's sandbox hides, with the limits "The try at the Keychain" names for one on Codex on macOS.
  Klyro takes them out of the environment it starts its tmux server with and, at each start, out of a server that already holds one, by name only.
  When that fails, or the server's environment cannot be read, no session starts.
  `GH_HOST` and every other name stay, and Klyro's own commands outside a session read the variables as before.
  A session that already runs keeps its environment until it is started again.
  This does not keep a worker from a token written in the owner's shell profile: it can read that file, and a login shell it starts can set the variable again.
  `klyro doctor` says when only a variable signs the owner in (the `session sign-in` check).
- **Credential files a variable names.**
  Codex keeps its login in `$CODEX_HOME/auth.json` when that variable is set, and Claude Code its own in `$CLAUDE_CONFIG_DIR/.credentials.json`.
  A session could set either, so no check trusts them there.
  `klyro install`, which also gives `CODEX_HOME`, and not `CLAUDE_CONFIG_DIR`, to the scheduled jobs, and each session start add the paths to `<state>/sessions/credential-files.json`, changed under its own lock, when their own environment names an absolute folder without pattern characters.
  Nothing is taken off the list.
  The folder of a listed `.credentials.json` is a config folder of Claude Code, whose `session-env` no session may read; that folder is resolved by itself, since the file may be a link to elsewhere.
  Four checks read it, each path also by its real path: the `Read` and `Edit` deny rules of every session started after that, and with them a worker's sandbox; the guard, for a session that already runs too; `klyro check report` and `klyro helper`, for the files they are given; and the profile of Codex's one-shot ask and of its helpers, which adds what its own environment names.
  With a list that cannot be read, a session does not start, those commands and the ask refuse, and the guard keeps its other rules (`src/sessions/credential-files.ts`).
- **Worker deny rules.**
  A worker's settings also deny `gh alias`, `gh extension`, `gh config`, `gh gist`, `gh auth`, `gh pr checkout` and any `--hostname`, and `klyro track add|remove|set|name`, `config`, `away`, `remote`, `install`, `uninstall`, `update`, `decision`, `finding dismiss`, `finding promote`, `finding take`, `finding release`, `overlaps` (the whole command, since options before `accept` would slip past a narrower rule), `passkey`, `ticket`, `session`, `runner`, `clerk`, `role`, `janitor`, `repo-trust`, `linear` and `push`.
  The guard refuses the same (of `linear` only `linear key`, `linear teams`, `linear connect` and `linear disconnect`, since "Klyro Linear" stands in ordinary text, and of `push` only `push setup`, `push status` and `push remove`), a `VAR=value` in front of `gh` or `klyro` (also through `env`), a worker's `gh event` (gh's own hint after `gh pr create`; it would run sandboxed without gh's sign-in, so the guard points to `klyro worker wait-review`), and a gh `--body-file`, `--input`, `--recover` or `-F …=@file` outside the worktree, named with a glob, variable, `~` or `..`, or whose real path leaves the worktree (a symlink gh would follow); for a worker's call that names a command in `EXCLUDED_COMMANDS` or `FORMER_OUTSIDE_COMMANDS`, it applies the plain-arguments rule below; for every session it refuses a call that runs `klyro helper` and, in any part, sets, exports or unsets a variable or sources a file (a leading `NAME=value`, `export`, `unset`, `env`, `declare`, `typeset`, `readonly`, `local`, `source` or `.`; it reads `klyro` by name or path and behind `env`, no other wrapper), and `git push` to a remote other than origin, `--all`/`--mirror`, `--receive-pack`/`--upload-pack`/`--exec`, and `-c` overrides of a remote, `core.sshCommand` or `core.hooksPath`.
  The plain-arguments rule reads a worker's call that names a command in `EXCLUDED_COMMANDS`, or one of the former forms in `FORMER_OUTSIDE_COMMANDS`, anywhere in it.
  A name is the entry's text before its first `*`.
  A command named only in quoted text or a heredoc body is a mention, not a call; when the guard cannot read the call for certain, a mention counts as a call.
  Such a call passes only when it starts with the command, written without a quote or backslash and with nothing before it; when it holds no backtick, `$(`, `${` before a space or `|`, `<(`, `>(` or `=(`, quoted or not; and when outside single quotes it holds only ASCII letters and digits, space, tab, `_ . / : , = @ + % -` and the `\'` that writes a `'` between quoted pieces, with every single quote closed.
  Two more forms count as plain: the `#` of an `owner/repo#n`, and one `2>&1` after a space or tab that ends the call.
  The commands that take free text (`klyro finding add`, `klyro forget`, `klyro friction`, `klyro remember`, `klyro worker ask` and `klyro worker report`; the guard's list `FREE_TEXT_COMMANDS`) take neither.
  `klyro change open` and `klyro change edit` are not among them: their title is held to the general rule, as the title of `gh pr create` is.
  The rule runs last, on the call and on each command substitution in it, so every other reason wins where it applies, and it has one reason text.
  It holds whether or not the sandbox is on, and for no other role.
  A worker's `gh pr create` names its branch with `--head`, first and once: without it, `gh` works out the branch from the state of the worktree, and a worker always knows its branch.
  The first argument after `create` is `--head <branch>` or `--head=<branch>`, where the branch starts with an ASCII letter or digit and holds only those and `. _ / : -`; no later argument is `--head`, starts with `--head=`, or starts with a single `-` and holds an `H` before its first `=`, since the last value counts for `gh`.
  An option's value that starts with a single `-` and holds an `H` is refused with it, so a worker writes such a value as `--title=-Hx`.
  Only the form is checked, not that the branch is the worker's own, which `klyro change open` checks.
  The guard reads the arguments with their quotes taken off, of the whole call as typed and not of a command substitution, after the plain-arguments rule, for no other role, and with a reason of its own.
  A worker's `gh` call takes no `--attach`: no playbook uses the option.
  The guard refuses a part of a call that starts with `gh` when, with the quotes taken off, one of its words is `--attach` or starts with `--attach=`; a quoted text with spaces is one word, so a title that mentions the option passes.
  This too holds for no other role and has a reason of its own (`test/playbooks.test.ts`).
- **Where the sandbox cannot run** (Linux without bubblewrap or socat, or Claude Code older than 2.1.314, which would ignore the allowlist and write limits without a word), `sessions.sandbox.whenUnavailable` decides: `refuse` (default) starts no worker, before its worktree is made, so nothing runs unconfined by surprise; `guard-only` starts it with the deny rules and the guard alone.
  On Codex, whose deny rules are part of its sandbox, no worker starts without it under either value.
  A track author does not start without it either, whatever the setting says.
  Managers and the triage never get the Bash sandbox: they run `gh` and `klyro` throughout and write Klyro's state.
- **Klyro's own MCP addresses, every session.**
  No session loads an MCP server at an address of Klyro's own: anything on `localhost` at `inbox.port`, and the path `/mcp` on any `ts.net` host, at any port.
  A session uses the `klyro` command instead, so what it writes carries its own name and a worker keeps its own set of reads.
  Klyro's endpoint is at exactly the path `/mcp` and, on this machine, only under the name `localhost`: it refuses `127.0.0.1` and `[::1]`, so neither has an entry.
  Every role gets the entries, whether `sessions.sandbox.enabled` is on or off; in Claude Code's settings they are `deniedMcpServers`, always set.
  They come from the config alone, not from the state of remote access, so turning that on or off changes no session's settings and a restore still accepts them; a change of `inbox.port` does change them.
  Servers are matched by address, so another MCP server of the owner's at one of these addresses is not loaded either, and a stdio bridge to `/mcp` that the owner configured and approved is not matched: a session that loads one acts with that client's scopes and id.
  The guard has no rule for `/mcp`.
- **Not covered:** a `.env` file outside the worktree is refused by the guard (Bash and file tools) but not by the OS sandbox, so a script the worker writes could still read one.
  Hooks run outside the sandbox, and on Claude Code the guard hooks fail open: one that crashes or cannot start lets the tool call run, so the sandbox and deny rules are the boundary and the guard is a seatbelt.
  It reads the command, not what the command starts: a program started through a wrapper (such as `sh -c`, `command`, `exec` or `xargs`) or from a script may get past its rules, in every role, unless a rule here says that it reads that form.
  On every other kind (`--runtime <kind>`), `guard-bash`, `guard-file`, `guard-tool` and `ask` fail closed: they refuse a call they cannot read, one whose check fails or whose record of credential files cannot be read, and every call of a kind without an adapter or with malformed arguments.
  Where there is an adapter the refusal is its reply, else exit code 2 with a line on stderr; neither quotes the input.
  Such a hook itself cannot refuse when its process never starts, is stopped by a timeout, or fails on its first imports while `klyro update` swaps the build; Codex then refuses the call for it, since `guard-tool` is registered with `onFailure = "block"`.
  Codex calls no hook for text typed into a running command (`write_stdin`), so there only its sandbox holds.
  On every kind, the GitHub budget step and the `klyro prove` lock let the call run on their own errors.
  `guard-helper`, the read guard of a helper that runs as its own process ("Helper agents on another runtime"), fails closed instead, but still cannot refuse when its process never starts.
  It checks the path a call names, not each file a search visits, so a Grep over the session's folder can return lines of a credential-named file inside that folder, as it can in the session itself.
  The proxy checks host names, not TLS content.
  A worker can still write into those package caches, and a build the owner or a later session runs outside the sandbox uses what it finds there; that cache-poisoning path stays open, narrowed to the named caches.
- `klyro doctor` checks the sandbox can run here and that Claude Code is 2.1.314 or newer (kept for an hour), and that the default branch of every repo a track works in (the tracks' repos and their tickets' repos as last read) requires a pull request, at least one approval and a status check, through branch protection or a ruleset, and that admins cannot bypass it (classic protection that includes administrators, rulesets with no bypass list it can read).
  It names each gap and what closes it, and keeps each repo's answer for six hours.
  A repo listed in `github.acceptedBypass` is one whose bypass the owner keeps on purpose: the check names it without a warning, whoever is on the bypass list, and still warns about missing rules.

### A sandbox Klyro supplies

Claude Code and Codex each bring a sandbox and Klyro only checks it.
`src/platform/process-sandbox.ts` starts one program, or a server and the program that asks it, in the system's own sandbox, for a runtime that has none, such as OpenCode.
A run of the `opencode` runtime joins it with the key relay, for a blind pick, and no real OpenCode has run in it.
`klyro doctor` tries it while the blind pick uses such a runtime.
CI tries it on Linux on every pull request, on GitHub's Ubuntu runner with its default settings (Ubuntu 26.04 when this was written), and on macOS on `main`.
No other Linux system was tried.

- **The policy** names the files and folders the program may read, the folders it may write, the program files it may start, at most one service of Klyro's on 127.0.0.1 it may connect to, and at most one port of its own there.
  Every other file and network address is refused, and on macOS every other program start, but for the system's own programs and libraries, which it can always read.
  It bounds nothing else, such as memory or processor time.
- **Refused before a start:** a path that is not absolute, does not exist or holds a line break; the home folder or one above it; a path that is, holds or lies in a protected path (the list "Session sandbox" describes), by its real name; a program file in a writable folder; and a writable folder with Klyro's program files or its Node.
  Then nothing starts.
  There is no run without a sandbox.
- **The environment** is exactly the caller's, plus `PWD` on Linux and, in a run with a server, `__CF_USER_TEXT_ENCODING` on macOS, which the system adds.
  It never shows in an argument.
  A variable for the loader (`LD_…` on Linux, `DYLD_…` on macOS) is refused.
  The program runs in a process group of its own, which gets SIGKILL when it ends, at the time limit and on an abort.
- **On macOS** it is Seatbelt (`sandbox-exec`), with every path as a parameter and never in the profile's text.
  The names and sizes of other files may show, their content does not, and any program of this machine can connect to the program's own port.
  The names and numbers of other programs may show too, but the program cannot read their environment or arguments, only those of programs in its own sandbox.
  A child that makes a session of its own can outlive the run, still in the sandbox.
- **On Linux** it is bubblewrap (`bwrap`), with an empty network.
  A small program of Klyro's (`src/platform/sandbox-inner.ts`) passes the service's port to its Unix socket.
  The list of program files does not limit what starts there, since bubblewrap has no rule for that: the program can start anything in the system folders and any file in a folder it may read or write, also one it wrote, and Klyro's Node when there is a service or a server.
  All of it stays in the same sandbox for files and network.
  The program can also listen on any port of its own empty network, and reach a Unix socket that lies in a folder of the policy.
- **A server and its program** (`runSandboxedWithServer`) run in one sandbox, with the same policy, environment and folder.
  Klyro's Node runs `src/platform/sandbox-server.ts` inside, which starts the server, waits until it prints its ready line (20 seconds unless the caller says otherwise, 60 at most), and then runs the program with the caller's input and output.
  Nothing the server prints reaches the caller.
  On both systems the policy's program files must name the server, the program and Klyro's Node, or nothing starts.
  Klyro never adds its Node to them, and the two programs can start it too.
  On macOS the list so holds every program that can start; on Linux, where it limits nothing, the rule is there so that one policy works on both.
  When either ends, the other gets SIGKILL.
  The code is the program's own; 126 when the server did not start, was not ready in time or ended first, and 127 when the program did not start, each with one fixed line.
  The time limit counts from the start of the server.
  The arguments of both and the ready line show in the process list, so none may be a secret.
- **The check** (`sandboxHolds`) tries a policy with the same fields on disposable files and ports: `src/platform/sandbox-check.ts` runs inside and tries what must work and what must not, and Klyro also looks at the files and at its own listeners.
  An unclear result, a time limit or a missing program is a failure.
  It does not try the macOS Keychain, for which the profile has no rule, nor whether the environment and arguments of other programs are closed; the live tests try to read another program's environment on both systems.

## Engineering rules

- TypeScript strict mode, Node 26 or newer, ES modules.
- Octokit for GitHub (GraphQL for sub-issues and dependencies, REST where simpler).
- Vitest for tests.
  No test calls the real GitHub API or the owner's account; a fake client covers it.
- No real sleeps in tests; use a fake clock.
- One package, one `klyro` binary.
- The whole build runs through Zuke (`build.ts`, run with `./zuke`).
  CI is generated from the build and runs the same full check on Ubuntu, and, on `main` only, on macOS once Ubuntu passes.
  GitHub is short of macOS runners, so a pull request's macOS check is skipped, which the `main` ruleset counts as passed.
  When a job fails or times out on `main`, CI's `reportFailure` job opens an issue labelled `klyro:new` and `klyro:urgent`, on no track, or comments on the one still open.
  The issue and each comment name, under each failed job, the test files that the job's log says failed: at most 10, sorted, then `and <n> more`.
  Only a path that `git ls-files` lists in the job's checkout as a test file gets from a log into the issue, and no other text of it.
  A job whose log cannot be read within 60 seconds and 50 MB, or names no such file, is named without files (`src/quality/failed-tests.ts`).
  The clerk gives it to a triage session (see "A failure on `main`" under "Pipeline").
  A job that never got a runner is not reported: the clerk re-runs it (see "Pipeline", Merge).
  GitHub concludes such a job `cancelled` but its run `failure`, so another job's failure in that run is still reported.
  A run on `main` someone cancels by hand is not.
  There are no npm scripts.
- Cryptography follows `docs/security/crypto-policy.md`, and `test/crypto-policy.test.ts` enforces it.

## Build plan

Each phase ends with something that works end to end on a real repo.

1. **Skeleton.**
   Repo setup, config and paths, the GitHub client with rate-limit handling, the platform layer with launchd, `klyro doctor`.
2. **Tracks and tickets.**
   Read a track and its sub-issues, labels as status, dependencies, the local cache.
   `klyro track` and `klyro ticket` commands (`show`, `signatures`, `add`, `status`, `close`, and the owner's `approve-merge` and `priority`).
3. **Sessions.**
   Start, message, list and stop `claude` sessions under tmux.
   Worktree per worker.
4. **Runner and clerk.**
   Gate, claim, start a worker; follow PRs and CI, merge, events, ready floor.
5. **Manager and worker playbooks.**
   The plugin, rules, skills and hooks; briefs in issue bodies.
6. **Decision inbox.**
   Posting, answering, passkey signing, the second blind pick.
7. **Web UI.**
   Board, Inbox, Shipped, Settings.
8. **Extras.**
   Away and night mode, remote access over Tailscale, self-improvement loop, snapshots.
9. **Linux.**
   systemd adapter and install path.
