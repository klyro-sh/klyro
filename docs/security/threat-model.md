# Klyro threat model

Klyro runs on the owner's machine with their GitHub and Claude credentials, merges pull requests its own sessions wrote, and updates itself from the branch it tracks. This document lists what it protects, each path an attacker could take, the defence on that path and where that defence is held. [SPEC.md](../../SPEC.md) is the source of truth: this document links to it for detail and does not restate it. [evidence.md](evidence.md) lists, for each defence, the test, workflow, build target or setting that proves it. To report a vulnerability, see [SECURITY.md](../../SECURITY.md).

Each attack path below has a `Defence:` line. A path with no defence yet, or only a partial one, is marked **Open** with the ticket that will close it. A gap the SPEC accepts on purpose is marked **Accepted** and links the SPEC text.

## What is protected

- **The owner's credentials:** the GitHub sign-in `gh` holds, the Claude sign-in, SSH, cloud and registry credentials, and Klyro's own passkeys and decisions.
- **The owner's machine:** its files, its processes and its local network services, which Klyro's sessions and scheduled jobs run beside.
- **The repos Klyro writes to:** their branches, pull requests, issues and commit statuses, and what merges into their default branches.
- **Users' installs:** every machine that runs Klyro from a clone of klyro-sh/klyro and updates it with `klyro update`.

## Trust assumptions

SPEC.md treats the owner's machine and every local process on it as trusted today: "Klyro runs on the owner's own machine, and every session on it is trusted. Findings that need a hostile local process or a hand-forged state file are out of scope." ([SPEC.md "Threat model"](../../SPEC.md#threat-model), first paragraph). In scope are secrets in the repo or logs, file and network permissions, and anything reachable from outside the machine, including input from GitHub.

For the local portal, passkey sign-in narrows that assumption: while `identity.signIn` is on (off by default) and remote access is off, a local process is no longer trusted only because it can reach the port. What stays **Open** is listed under [The local portal](#the-local-portal-klyro-inbox-serve).

## Attack paths

### Dependencies

An attacker publishes a malicious version of an npm package Klyro uses, of one of the `@zuke/*` build packages, or tampers with what the `./zuke` launcher downloads and installs.

Defence: `package-lock.json` pins every installed version and its integrity hash; the [`./zuke`](../../zuke) launcher installs with `npm ci --ignore-scripts`, so no package's install script runs, and downloads Node only when the one on `PATH` is too old, checking it against a pinned SHA-256 before it unpacks it. AGENTS.md asks for new dependencies pinned to an exact version published more than about 7 days ago. In a worker's session the quality gate runs osv-scanner on what the branch changes ([SPEC.md "Quality gate"](../../SPEC.md#quality-gate)), and a pull request that adds or changes a dependency waits for the owner's approval on tracks with `hold_new_dependencies` on (the default) ([SPEC.md "Per-track switches"](../../SPEC.md#per-track-switches)).

- **Open:** several entries in `package.json` are ranges, not exact versions (`commander`, `octokit`, `zod`, `@zuke/core`, `@zuke/node`, `@zuke/npm`, `@zuke/tsc`, `@zuke/vitest`, `@types/node`), so a lockfile refresh can take a new version unreviewed; npm registry signatures are not checked, and pull requests have no dependency review. [klyro-sh/klyro#151](https://github.com/klyro-sh/klyro/issues/151) closes this.
- **Accepted:** package-cache poisoning. A worker may write the package managers' caches, and a build run later outside the sandbox uses what it finds there: "that cache-poisoning path stays open, narrowed to the named caches" ([SPEC.md "Session sandbox"](../../SPEC.md#session-sandbox), "Not covered").

### The update channel (`klyro update`)

An attacker who can change what `klyro update` fetches gets their code run by every scheduled job on every install.

Defence: `klyro update` fetches only the branch the clone tracks, refuses a clone with local changes or with commits that branch lacks, builds the new commit in a separate worktree and runs `./zuke smoke` there before anything changes, and puts the old build back if the new one does not start ([SPEC.md "Updating"](../../SPEC.md#updating), [`src/update.ts`](../../src/update.ts)). The Updates page lists every changelog entry an update would bring before the owner starts it. On klyro-sh/klyro, what reaches `main` has passed CI and the required review ([CI](#ci) below).

- **Open:** commits and releases are not signed, and `klyro update` checks no signature: it trusts whatever the tracked branch holds on GitHub. [klyro-sh/klyro#164](https://github.com/klyro-sh/klyro/issues/164) closes this.
- **Open:** a user cannot check that their own install matches a published, reviewed commit. [klyro-sh/klyro#165](https://github.com/klyro-sh/klyro/issues/165) closes this.

### CI

An attacker's pull request runs code in CI ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)) or reaches the AI review's secrets ([`.github/workflows/ai-review.yml`](../../.github/workflows/ai-review.yml): `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `WORKER_BEE_APP_ID`, `WORKER_BEE_APP_KEY` and the job's `GITHUB_TOKEN`).

Defence: both workflows are generated from [`build.ts`](../../build.ts) (CI fails while the committed `ci.yml` is stale) and run with `permissions: contents: read` by default, check out with `persist-credentials: "false"`, and pin the Zuke action to a commit. CI holds no secret. The AI review limits egress to a list of hosts, reviews a push only for a pull request from the same repository, and starts a review on a comment only after a preflight checks that the commenter has write access ([SPEC.md "Threat model"](../../SPEC.md#threat-model), "Klyro's own repository").

The [CI audit](ci-audit.md) checked every job: no job that holds a secret checks out or runs the pull request's head code. The review jobs check out the base branch, which the pinned checkout action enforces by refusing a custom `ref` on `pull_request_target` and `issue_comment`, and read the pull request as data. [`test/workflows.test.ts`](../../test/workflows.test.ts) keeps it so: every action pinned to a commit with its version, a permissions block on every workflow and job, `write` only on the review jobs' `pull-requests`, no head checkout on a trigger that holds secrets, and no secret on `pull_request`.

- **Defence:** CI's `workflowLint` job runs zizmor, pinned by SHA-256 in [`build.ts`](../../build.ts), on every push and pull request: dangerous triggers, template injection, permissions, and every action pinned to a commit, which is the SHA-pin check as its own CI step. The OpenSSF Scorecard ([`.github/workflows/scorecard.yml`](../../.github/workflows/scorecard.yml)) scores the repository on `main` and weekly, and the README shows its badge. The lint catches mistakes, not a hostile pull request: a pull request can change `build.ts` and [`.github/zizmor.yml`](../../.github/zizmor.yml) too, so a new ignore or a new zizmor pin is a reviewer's sign-off, and [`test/workflow-lint.test.ts`](../../test/workflow-lint.test.ts) pins the ignore list ([CI audit](ci-audit.md)).
- **Defence:** supply-chain files (the workflows, `build.ts`, the `./zuke` launcher, lockfiles and manifests, and on Klyro's own repo the update path, the guard and the plugin's hooks) never merge without the owner: the clerk's sensitive-path gate always asks in the decision inbox before it merges a pull request that changes one, whatever the track's switches say, unless the owner took the file off the list with the signed setting `gates.sensitiveExcept` (empty by default), and the list comes from the running build and the owner's config, never from the pull request ([`src/pipeline/sensitive-paths.ts`](../../src/pipeline/sensitive-paths.ts), [SPEC.md "Pipeline"](../../SPEC.md#pipeline); proved by [`test/sensitive-paths.test.ts`](../../test/sensitive-paths.test.ts) and [`test/pipeline.test.ts`](../../test/pipeline.test.ts)). CODEOWNERS and branch protection that require the owner's review on these paths are not set: Klyro opens its pull requests with the owner's own token, and GitHub does not let an author approve their own pull request.

### AI-authored pull requests and prompt injection

Text from GitHub (an issue, a brief's sources, a review comment, a dependency's code) tells a session to leak a credential, reach another host, or get unreviewed code merged.

Defence: Klyro builds one runtime-neutral security policy per session ([`src/sessions/sandbox.ts`](../../src/sessions/sandbox.ts)) and each runtime renders it in its own settings; today only Claude Code runs sessions, and it enforces all of it ([`src/runtimes/claude-code/settings.ts`](../../src/runtimes/claude-code/settings.ts)). Every session starts with deny rules that keep credentials (every known runtime's own credential files among them, also in a folder that `CODEX_HOME` names, [`src/sessions/credential-files.ts`](../../src/sessions/credential-files.ts)) and Klyro's own state out of its file tools; every worker runs in Claude Code's Bash sandbox, writing only its worktree, the temp folder and the package caches, and reaching only GitHub and the package registries; a few named subcommands run outside the sandbox with their own sign-in, so the model never sees a token; git never runs unsandboxed on the model's command line ([SPEC.md "Session sandbox"](../../SPEC.md#session-sandbox), [`src/sessions/sandbox.ts`](../../src/sessions/sandbox.ts), [`src/sessions/safe-git.ts`](../../src/sessions/safe-git.ts)). The guard refuses merges, approvals, hand-set statuses, pushes to the default branch, piped downloads and printing the token ([`src/plugin/hooks.ts`](../../src/plugin/hooks.ts)). Only the clerk merges, and only a pull request that is green, approved on its head by someone other than its author, settled, and past the quality gate where the track has it on ([SPEC.md "Pipeline"](../../SPEC.md#pipeline), [SPEC.md "Quality gate"](../../SPEC.md#quality-gate), [`src/pipeline/clerk.ts`](../../src/pipeline/clerk.ts)). `klyro doctor` warns about a default branch that does not require a pull request, an approval and a status check, or that admins can bypass ([`src/doctor.ts`](../../src/doctor.ts)).

- **Accepted:** a `.env` file outside the worktree: "a `.env` file outside the worktree is refused by the guard (Bash and file tools) but not by the OS sandbox, so a script the worker writes could still read one" ([SPEC.md "Session sandbox"](../../SPEC.md#session-sandbox), "Not covered").
- **Accepted:** the guard hooks fail open: "one that crashes or cannot start lets the tool call run, so the sandbox and deny rules are the boundary and the guard is a seatbelt" ([SPEC.md "Session sandbox"](../../SPEC.md#session-sandbox), "Not covered").
- **Accepted:** the proxy checks host names only: "The proxy checks host names, not TLS content" ([SPEC.md "Session sandbox"](../../SPEC.md#session-sandbox), "Not covered").
- **Accepted:** a diff that talks the AI review into a clean result: "A diff can still try to talk the reviewer into a clean result; the owner accepts the AI review as the repository's required approval" ([SPEC.md "Threat model"](../../SPEC.md#threat-model), "Klyro's own repository").

### The local portal (`klyro inbox serve`)

A web page in the owner's browser, or another process on the machine, calls the portal's API to answer a decision, change a setting, or type into a session.

Defence: the server listens on the loopback only and answers only Host `localhost` or `127.0.0.1` on its port; every API call needs `X-Klyro: 1`, every POST a JSON body and, if it sends an Origin, its own; the web terminal's WebSocket checks Host and Origin before the upgrade and takes only sessions in Klyro's registry; risky answers and settings changes that weaken a safety check need a passkey signature over the exact action; every page's Content-Security-Policy loads scripts only from its own origin ([SPEC.md "API"](../../SPEC.md#api), [SPEC.md "Remote signing"](../../SPEC.md#remote-signing), [SPEC.md "Threat model"](../../SPEC.md#threat-model), [`src/web/server.ts`](../../src/web/server.ts)). The guard refuses `curl`, `wget` and `httpie` calls from any session to the owner's action and admin routes. While `identity.signIn` is on, every API call but the sign-in and registration routes, and the web terminal, needs the token of a session the owner's passkey started, on Host `localhost` only; a first passkey needs a one-time code from `klyro identity code`, which no session can run; and the server treats a config it cannot read, or one deleted since, as sign-in on ([SPEC.md "Identity"](../../SPEC.md#identity)).

- **Open:** while `identity.signIn` is off, the default, any local process that sends `X-Klyro: 1` is trusted as the owner for every unsigned call. Turning it on closes this while remote access is off; [klyro-sh/klyro#214](https://github.com/klyro-sh/klyro/issues/214) makes it the default.
- **Open:** while remote access is on, a local process can reach the Tailscale listener on loopback and forge the `X-Forwarded-For` and `Tailscale-User-Login` headers `tailscale serve` sets (`admit` in [`src/web/remote.ts`](../../src/web/remote.ts)), and that listener asks for no sign-in. `klyro doctor` and `GET /identity` warn while both are on. [klyro-sh/klyro#206](https://github.com/klyro-sh/klyro/issues/206) closes this.
- **Open:** a stream or terminal opened while sign-in was off stays open until it closes or `klyro inbox serve` restarts, and records do not say which actor made a change. [klyro-sh/klyro#175](https://github.com/klyro-sh/klyro/issues/175) closes this.

### The remote portal over Tailscale

Someone on the owner's tailnet, or holding the owner's Tailscale login, uses the portal from another device.

Defence: remote access is off by default. The Tailscale listener answers only requests that arrive through `tailscale serve` and whose address belongs, by `tailscale whois`, to the owner's recorded login on a node with no tags ([SPEC.md "Remote access"](../../SPEC.md#remote-access), [`src/web/remote.ts`](../../src/web/remote.ts)); a device registers a remote passkey only with a one-time enrollment code made on the local page or in a terminal on the machine, and signed answers and settings changes need that passkey, bound to the Tailscale origin ([SPEC.md "Remote signing"](../../SPEC.md#remote-signing)); with `remote.full` on, once the Mac has a passkey, each config change, prompt change, uninstall of the jobs, turning remote access off and removal of a device's passkey needs the device's own passkey over exactly that change, while remote access setup, `remote.*`, `identity.*`, the sandbox, its allowed hosts, the runtimes and the choice of one are refused from a phone (`remoteMode` in [`src/web/server.ts`](../../src/web/server.ts)); the remote terminal is read-only (a session's screen as plain text, nothing typed) unless `remote.full` is on, and each route declares its remote rule ([SPEC.md "API"](../../SPEC.md#api)); the Tailscale page keeps the strict Content-Security-Policy ([SPEC.md "Threat model"](../../SPEC.md#threat-model)). Tests: [`test/remote.test.ts`](../../test/remote.test.ts) and [`test/remote-full.test.ts`](../../test/remote-full.test.ts).

- **Accepted:** one signature from a phone can loosen a gate for every track without its own switch. With `gates.requireSignature` off, later "ask me first" answers and `POST /tickets/approve-merge` need no signature on those tracks, over Tailscale too ([SPEC.md "Gates"](../../SPEC.md#gates) names the answers that always need one); with `gates.autoMerge` on, green and approved PRs merge without asking. Removing the device's passkey does not set the gate back; the owner does. The change is in `settings.log` with `by: "remote"`, and each skipped gate is recorded.
- **Open:** sign-in rests on the Tailscale identity alone: a device with the owner's Tailscale login reads every view, and with `remote.full` on uses every unsigned action, without a passkey. [klyro-sh/klyro#154](https://github.com/klyro-sh/klyro/issues/154) and [klyro-sh/klyro#174](https://github.com/klyro-sh/klyro/issues/174) close this.

### The MCP server (`klyro mcp`)

An MCP client, or a model behind it, uses `klyro mcp` to read Klyro's state or write records, or is steered by text from GitHub the tools return.

Defence: stdio only, with no port; five read tools and two write tools for low-impact local records, which run the CLI's own functions and checks; no tool answers, approves, merges or changes switches, trust, roles or the passkey; untrusted text is escaped, including invisible Unicode; no token, signature or local path is ever returned; every Klyro session is refused it by the command, the guard and a worker's deny rules ([SPEC.md "MCP server"](../../SPEC.md#mcp-server), [`src/mcp/server.ts`](../../src/mcp/server.ts)).

- **Open:** `klyro mcp` acts as the owner for whoever starts it, and there is no authentication for MCP over HTTP. [klyro-sh/klyro#177](https://github.com/klyro-sh/klyro/issues/177) and [klyro-sh/klyro#178](https://github.com/klyro-sh/klyro/issues/178) close this.

### Cryptography

The passkeys, the action signatures and the hashes Klyro stores rest on today's algorithms.

Defence: signatures are WebAuthn passkeys checked by `@simplewebauthn/server`, over a nonce and a SHA-256 hash of the exact action, with single-use challenges that expire after two minutes and a sign counter per key ([SPEC.md "Remote signing"](../../SPEC.md#remote-signing), [`src/decisions/passkey.ts`](../../src/decisions/passkey.ts)). `klyro doctor`'s `key exchange` check warns when the remote portal's endpoint does not negotiate the hybrid post-quantum group X25519MLKEM768, and the crypto policy test refuses code that narrows Node's TLS groups ([crypto-policy.md "Key exchange"](crypto-policy.md#key-exchange), [`src/remote/key-exchange.ts`](../../src/remote/key-exchange.ts)).

- **Accepted:** the group a browser negotiates with the remote portal is invisible to Klyro, because `tailscale serve` terminates the TLS and Klyro's listener gets plain HTTP; doctor checks only what Node's own client negotiates.
