import { basename, dirname, join } from "node:path";
import { repoAccess } from "../codehost/access.js";
import { codexHomeDir } from "../paths.js";
import type { SessionRole } from "../runtimes/choices.js";
import { CLAUDE_CODE_SESSION_ENV } from "../runtimes/credentials.js";
import type { AgentRuntime, DenyRule, McpAddress, SandboxPolicy, SecurityPolicy } from "../runtimes/types.js";
import type { RemoteControl } from "../web/shared.js";
import { AUTHOR_REFUSED } from "./author-commands.js";
import { type SandboxSupport, sandboxSupport } from "./os-sandbox.js";
import { CREDENTIAL_PATHS, klyroSecretPaths } from "./protected-paths.js";

/**
 * Klyro's session security policy, in its own words: deny rules for
 * credentials and Klyro's own secrets, and for a worker and a track author an
 * OS sandbox with a network allowlist, an author's with no host in it. Each
 * runtime renders it in its own settings (`AgentRuntime.security`; Claude
 * Code's in src/runtimes/claude-code/settings.ts, with what each of its keys
 * does).
 *
 * The guard hooks fail open: a hook that crashes or cannot start lets the
 * tool call run. The sandbox and the deny rules here do not depend on them.
 */

export { CREDENTIAL_PATHS };

/** Files a worker may read but must never change: a token in them reaches every later build. */
const PROTECTED_WRITES: readonly string[] = ["~/.npmrc", "~/.yarnrc.yml", "~/.gitconfig", "~/.config/git"];

/**
 * Files in the shared `.git` of Klyro's clones (`<state>/repos/<owner>/<repo>`)
 * that a worker must not write: each can name a program (a filter, hook,
 * fsmonitor) that git, run outside the sandbox by Klyro's janitor or
 * worktree setup, would then start as the owner, or point git elsewhere.
 * Objects, refs, logs, the index, HEAD and packed-refs stay writable:
 * committing needs them.
 */
export const CLONE_PROTECTED: readonly string[] = [
  "config",
  "config.worktree",
  "commondir",
  "info",
  "info/**",
  "hooks",
  "hooks/**",
  "objects/info/alternates",
  "objects/info/http-alternates",
  "worktrees/*/config.worktree",
  "worktrees/*/gitdir",
  "worktrees/*/commondir",
];

/** Hosts a worker's sandboxed commands can reach: the code host's (RepoAccess.sandboxHosts) and the package registries. */
export const DEFAULT_ALLOWED_DOMAINS: readonly string[] = [
  ...repoAccess.github.sandboxHosts,
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
];

/**
 * The package managers' own caches under the home directory, which installs
 * write to; outside them a sandboxed command writes only in the worktree and
 * temp. Each is named on its own, never a whole `~/.cache`: what a sandboxed
 * command leaves in one of these is used later by builds outside the sandbox.
 */
export const DEFAULT_WRITABLE: readonly string[] = [
  "~/.npm",
  "~/.cache/pip",
  "~/Library/Caches/pip",
  "~/.cache/go-build",
  "~/Library/Caches/go-build",
  "~/go/pkg/mod",
  "~/.cargo/registry",
  // Yarn Berry's global cache and Yarn 1's cache; not ~/.yarn, whose bin/ holds global commands.
  "~/.yarn/berry/cache",
  "~/.cache/yarn",
  "~/Library/Caches/Yarn",
  // pnpm's store and metadata cache (https://pnpm.io/settings/store); not ~/Library/pnpm, which holds global bins.
  "~/Library/pnpm/store",
  "~/.local/share/pnpm/store",
  "~/Library/Caches/pnpm",
  "~/.cache/pnpm",
  "~/.zuke",
  "~/.bun/install/cache",
];

/**
 * Commands that run outside the sandbox: they need credentials the sandbox
 * hides (gh's sign-in, the Keychain), read Klyro's config, or write its state.
 * Claude Code matches the whole call, so they leave the sandbox only as their
 * own command. Each names its subcommand: what a worker's playbook runs, and
 * nothing that runs git hooks, installs code or reaches another host.
 */
export const EXCLUDED_COMMANDS: readonly string[] = [
  "klyro worker *",
  "klyro brief show *",
  "klyro events *",
  "klyro friction *",
  // Only `add`: `list` needs no credentials, and a worker never dismisses or promotes a finding.
  "klyro finding add *",
  // Write the repo memory in Klyro's state folder; `klyro recall` writes only a best-effort recall count, which the sandbox blocks, so it stays sandboxed.
  "klyro remember *",
  "klyro forget *",
  // Runs a read-only helper agent on the runtime, whose sign-in the sandbox hides. What it takes from the worker's
  // side is checked in src/helper.ts before a process starts: the session, the prompt's file and the runtime, and that
  // no program, PATH folder or git config a worker can write is used (src/runtime-command.ts, and GIT_DIR in the
  // helper's environment).
  "klyro helper *",
  // The track's switches are in Klyro's config folder, which the sandbox closes.
  // No `*`: it needs no arguments, and `klyro track add|remove|set|name` stay denied.
  "klyro track list",
  // Read a change, its head's checks, the changes that close a ticket, a
  // change's review threads, its reviewers' verdicts and its comments with the
  // owner's token, which the sandbox hides, and open, edit, mark ready, re-run the failed CI
  // of, comment on, and reply in and resolve the review threads of the worker's
  // own change: `open`, `edit`, `ready`, `rerun`, `comment`, `reply` and
  // `resolve` take the ticket and branch from the session's record and check the
  // title, the body or comment file, the CI runs, the thread and whose change it
  // is themselves (src/sessions/own-change.ts).
  // Each by name, so a later `klyro change` write stays sandboxed until it is listed.
  // `klyro change repo`, a repo's open changes, is not one: it is not for a
  // worker, whose call stays in the sandbox, where the owner's sign-in cannot be read.
  "klyro change view *",
  "klyro change checks *",
  "klyro change list *",
  "klyro change open *",
  "klyro change edit *",
  // It takes no arguments, and a trailing ` *` matches the bare command too (src/runtimes/claude-code/settings.ts).
  // With the `*`, a call with an extra argument also reaches the command, which refuses it and says why.
  "klyro change ready *",
  // It takes no arguments either, so the same holds.
  "klyro change rerun *",
  // It takes only `--body-file <file>` and `--fixed <id>`, which the ` *` lets through; the command checks the file and each id itself.
  "klyro change comment *",
  // Takes a ref, as the other reads do; it changes nothing, and marks and escapes the text it prints.
  "klyro change threads *",
  // Both take a thread's id, which must be one of the threads of the worker's own open change; `reply` checks its file as `comment` does.
  "klyro change reply *",
  "klyro change resolve *",
  // Takes a ref, as the other reads do; it changes nothing, and escapes the logins it prints.
  "klyro change reviews *",
  // Takes a ref too; it changes nothing, and marks and escapes the comments and review texts it prints.
  // "klyro change comment *" does not cover it: that pattern's text before the * ends in a space.
  "klyro change comments *",
  // The quality gate: the scanners read the worktree, and the reports set
  // commit statuses with the owner's GitHub token from the Keychain.
  "klyro check *",
];

/**
 * The `gh` forms that ran outside the sandbox before a Klyro command took
 * their place. Only the guard reads this list: it holds them to the
 * plain-arguments rule as it does EXCLUDED_COMMANDS, since a worker's settings
 * file is written when it starts, and one started before the change still runs
 * them outside. No entry is in both lists, and none is added back without a
 * security review. The list can go once no such worker is left: every worker
 * session started before klyro-sh/klyro#787 has ended.
 */
export const FORMER_OUTSIDE_COMMANDS: readonly string[] = [
  "gh pr view *",
  "gh run view *",
  "gh pr list *",
  "gh pr create *",
  "gh pr edit *",
  "gh pr ready *",
  "gh pr checks *",
  "gh pr comment *",
  "gh pr diff *",
  "gh pr status *",
  "gh issue view *",
  "gh issue list *",
  "gh issue create *",
  "gh run list *",
  "gh run rerun *",
  "gh run watch *",
  "gh repo view *",
  "gh api graphql *",
  "gh api repos/*",
  "gh api --paginate repos/*",
  "gh api /repos/*",
];

/**
 * Command patterns a worker never runs, sandboxed or not: gh commands that run
 * code in the owner's shell, print or change gh's sign-in, upload files, or
 * reach another host; and Klyro commands that change switches, away mode,
 * remote access, the jobs or decisions. Deny rules match past leading
 * variable assignments and inside compound commands.
 */
export const WORKER_DENY: readonly string[] = [
  "gh alias *",
  "gh extension *",
  "gh ext *",
  "gh config *",
  "gh gist *",
  "gh auth *",
  "gh pr checkout *",
  "gh api *--hostname*",
  "gh * --hostname*",
  "klyro track add *",
  "klyro track remove *",
  "klyro track set *",
  "klyro track name *",
  "klyro config *",
  "klyro away *",
  "klyro remote *",
  "klyro install*",
  "klyro uninstall*",
  "klyro update*",
  "klyro decision *",
  "klyro finding dismiss*",
  "klyro finding promote*",
  "klyro finding take*",
  "klyro finding release*",
  "klyro passkey *",
  "klyro ticket *",
  // Starting the triage and recording its pull requests are the owner's and the triage's.
  "klyro triage*",
  "klyro session *",
  "klyro runner*",
  // The whole command: options before `accept` would slip past a narrower rule, and a worker needs neither.
  "klyro overlaps*",
  "klyro clerk*",
  "klyro role *",
  "klyro janitor*",
  // Asking for or revoking a standing folder-trust approval is the owner's and the manager's.
  "klyro repo-trust *",
  // The MCP server is for the owner's own client; a session reads the same with the CLI.
  "klyro mcp*",
  "*dist/bin.js mcp*",
  "env * klyro mcp*",
  // Sign-in codes and reset are the owner's, in their own terminal.
  "klyro identity*",
  "*dist/bin.js identity*",
  "env * klyro identity*",
  // The secret store is the owner's, in their own terminal.
  "klyro secret*",
  "*dist/bin.js secret*",
  "env * klyro secret*",
  // So are the environments, which say who may use a secret and where.
  "klyro env*",
  "*dist/bin.js env*",
  "env * klyro env*",
  // A draft is edited, approved, sent back, published and abandoned by the owner; a worker needs none of its commands.
  "klyro draft*",
  "*dist/bin.js draft*",
  "env * klyro draft*",
  // The Linear API key is the owner's, in their own terminal.
  "klyro linear*",
  "*dist/bin.js linear*",
  "env * klyro linear*",
  // So are the Apple and Google push keys.
  "klyro push*",
  "*dist/bin.js push*",
  "env * klyro push*",
  // Claude Code runs the plugin's hooks itself, not through Bash: only a worker writing another session's activity matches.
  "klyro hook*",
];

/**
 * Command patterns a track author never runs: `gh`, the programs that print a
 * stored sign-in, and every command of the CLI but those in AUTHOR_COMMANDS,
 * by name, as `dist/bin.js` and behind `env`, with or without a variable. They
 * are a seatbelt: another spelling, such as the path of `klyro`, `npx` or
 * `sh -c`, gets past them. The guard (src/plugin/hooks.ts) and the CLI refuse
 * those spellings too, and the sandbox holds what gets past all three. The
 * sandbox does not cover the macOS Keychain, so there the patterns on
 * `git credential` and `security` are all that is in the way.
 */
export const AUTHOR_DENY: readonly string[] = [
  "gh *",
  "git credential*",
  "git-credential-*",
  "security *",
  "secret-tool *",
  ...AUTHOR_REFUSED.flatMap((name) => [`klyro ${name}*`, `*dist/bin.js ${name}*`, `env klyro ${name}*`, `env * klyro ${name}*`]),
];

/** What takes the tools away from a track author that run outside its sandbox and could send out what it reads. */
const AUTHOR_REACH: readonly DenyRule[] = [
  { kind: "reach", what: "web" },
  { kind: "reach", what: "connectors" },
];

/**
 * What Klyro keeps directly below its state folder and a track author may not
 * read: other sessions' code, events and messages, and Klyro's own records.
 * What it read there could reach a published draft. A name with `/**` is a
 * folder with everything in it. `klyroSecretPaths` closes the rest for every
 * session, except AUTHOR_OPEN_STATE. An entry in none of the three is closed
 * when an author starts (`unlistedState`); this list also closes what is first
 * written after that, so test/author-policy.test.ts fails for a name in src/
 * that is in none of them.
 */
export const AUTHOR_CLOSED_STATE: readonly string[] = [
  "repos/**",
  "worktrees/**",
  "events/**",
  "managers/**",
  "triage/**",
  "checked/**",
  "checks/**",
  "handoff/**",
  "cache/**",
  "codex-home/**",
  "run/**",
  "sent/**",
  "logs/**",
  "reports/**",
  "admin/**",
  "egress-ca/**",
  "github-budget/**",
  "update/**",
  "sboms/**",
  "activity-log.jsonl",
  "ask-runs.jsonl",
  "away",
  "chat-questions.jsonl",
  "ci-runs.json",
  "findings.json",
  "friction.log",
  "helper-runs.jsonl",
  "holds.json",
  "janitor.json",
  "janitor.log",
  "job-failures.json",
  "last-owner-prompt",
  "lookout.json",
  "main-failures.json",
  "memory-digest.json",
  "overlaps.json",
  "release-reminder.json",
  "runner-tick.json",
  "runner-waits.json",
  "session-runtimes.jsonl",
  "settings.log",
  "signals.json",
  "triage-changes.json",
  "triage-held.json",
  "triage-runs.jsonl",
  "triage-standing.json",
  "triage-trouble.json",
  "triage.last",
  "triage.resumed",
  "verify.json",
  "weekly-usage.json",
];

/** What of the state folder a track author may read. No rule may cover one of these: a deny rule cannot be opened again for a path inside it. */
export const AUTHOR_OPEN_STATE: readonly string[] = [
  // `klyro recall`, the one command an author runs, reads the repo memory.
  "memory",
  // A session loads its skills from its generated plugin copy.
  "role-plugin",
  // An author's own folder, `authors/<draft id>/` (klyro-sh/klyro#811), with its checkouts in it (klyro-sh/klyro#812).
  "authors",
];

/**
 * Which of these names directly below the state folder no list decides,
 * sorted: not AUTHOR_CLOSED_STATE, not AUTHOR_OPEN_STATE, and nothing that
 * `klyroSecretPaths` closes whole. A track author may read none of them.
 */
export function unlistedState({ stateDir, configDir, realPaths }: Pick<SessionSettingsInput, "stateDir" | "configDir" | "realPaths">, names: readonly string[]): string[] {
  const states = unique([stateDir, realPaths?.[stateDir] ?? stateDir]).map(absolute);
  const secrets = klyroSecretPaths(stateDir, configDir, realPaths).map(({ path }) => absolute(path));
  const listed = new Set([
    ...AUTHOR_CLOSED_STATE.map((path) => path.replace(/\/\*\*$/, "")),
    ...AUTHOR_OPEN_STATE,
    ...secrets.filter((path) => states.includes(dirname(path))).map((path) => basename(path)),
  ]);
  return unique(names).filter((name) => !listed.has(name)).sort();
}

/** Under the home folder, what Claude Code keeps of every session, the author's own too: transcripts, copies of edited files and typed prompts. */
export const AUTHOR_CLOSED_HOME: readonly string[] = ["~/.claude/projects/**", "~/.claude/file-history/**", "~/.claude/history.jsonl"];

/**
 * Where Klyro's own MCP endpoint (src/web/mcp.ts) is: at `/mcp` on the
 * inbox page's local port, and at `/mcp` on its Tailscale name. Only the
 * config decides it, never the state of remote access or this machine's
 * name: the settings' hash is in each launch record, so a change here
 * makes a restore refuse the sessions that run.
 */
export function ownMcpAddresses(inboxPort: number): readonly McpAddress[] {
  return [
    { kind: "localhost", port: inboxPort },
    { kind: "domain", domain: "ts.net", path: "/mcp" },
  ];
}

/** The settings a role has whether or not the sandbox and deny rules are on. */
export interface BaseSettingsInput {
  /** `sessions.<role>.autoCompactPercent`; null leaves the runtime's own threshold. */
  readonly autoCompactPercent: number | null;
  /** `sessions.<role>.remoteControl`; "owner" leaves the owner's own setting. */
  readonly remoteControl: RemoteControl;
  /** Klyro's own MCP addresses (`ownMcpAddresses`), which no session loads a server from. */
  readonly ownMcpAddresses: readonly McpAddress[];
}

export interface SessionSettingsInput extends BaseSettingsInput {
  readonly role: SessionRole;
  readonly stateDir: string;
  readonly configDir: string;
  /** Turn the OS sandbox on (a worker, and always a track author). */
  readonly sandbox: boolean;
  /** With the sandbox on: the session refuses to start when it cannot run it. */
  readonly failIfUnavailable: boolean;
  /** Hosts the owner added (`sessions.network.allow`); a track author gets none of them. */
  readonly allowDomains: readonly string[];
  /** Folders the owner added (`sessions.sandbox.writable`); a track author gets none of them. */
  readonly writable: readonly string[];
  /** `stateDir` and `configDir` mapped to their real paths, where a symlink makes them differ. */
  readonly realPaths?: Readonly<Record<string, string>>;
  /** The credential files a variable named (src/sessions/credential-files.ts), each by its given and its real path. */
  readonly credentialFiles?: readonly string[];
  /** The folders with other sessions' proxy tokens beside `~/.claude/session-env` (`sessionEnvFolders`, src/sessions/credential-files.ts). */
  readonly sessionEnvFolders?: readonly string[];
  /** A track author only, which gets no policy without it: the names of what stands directly below the state folder (`authorStateEntries`, src/sessions/service.ts). */
  readonly stateEntries?: readonly string[];
}

/**
 * What a worker or a track author's start gets of the OS sandbox: `on`; `off`,
 * by the setting; `without` it, under "guard-only"; or, where no worker starts,
 * why: the model server on this machine failed, the role or the runtime needs
 * the sandbox, or `sessions.sandbox.whenUnavailable` is "refuse". The one place
 * that decides it, for the start (`sessionSecurityPolicy`) and for doctor.
 */
export type SandboxAtStart = { readonly kind: "on" | "off" | "without" } | { readonly kind: "model-server" | "required" | "refused"; readonly detail: string };

/**
 * `support` is asked only when the answer rests on it. A runtime without
 * `os-sandbox` has no sandbox, whatever the machine can do. A track author never
 * starts without one on a machine that cannot run it, whatever the settings say.
 */
export async function sandboxAtStart(
  role: "worker" | "track-author",
  { enabled, whenUnavailable }: { readonly enabled: boolean; readonly whenUnavailable: "guard-only" | "refuse" },
  runtime: Pick<AgentRuntime, "capabilities"> & { readonly security: Pick<AgentRuntime["security"], "sandboxRequired"> },
  support: () => Promise<SandboxSupport>,
): Promise<SandboxAtStart> {
  if (!enabled) return { kind: "off" };
  if (!runtime.capabilities.has("os-sandbox")) return { kind: "without" };
  const { ok, cause, detail } = await support();
  if (ok) return { kind: "on" };
  if (cause === "model-server") return { kind: "model-server", detail };
  if (role === "track-author" || runtime.security.sandboxRequired === true) return { kind: "required", detail };
  return whenUnavailable === "refuse" ? { kind: "refused", detail } : { kind: "without" };
}

/** What a role's sandbox opens. An author builds nothing and Klyro makes its checkouts, so it gets no folder, no host and no command outside, whatever the owner's settings add. */
function sandboxOpens({ role, writable, allowDomains }: SessionSettingsInput): Pick<SandboxPolicy, "writable" | "allowedHosts" | "outsideCommands"> {
  if (role === "track-author") return { writable: [], allowedHosts: [], outsideCommands: [] };
  return {
    writable: unique([...DEFAULT_WRITABLE, ...writable]),
    allowedHosts: unique([...DEFAULT_ALLOWED_DOMAINS, ...allowDomains]),
    outsideCommands: [...EXCLUDED_COMMANDS],
  };
}

/**
 * The security policy of one session with its deny rules on. The order of
 * `rules` is the order of the rendered rules. Throws for a track author
 * without a sandbox, or with one it may start without, or without the entries
 * of the state folder.
 */
export function buildSecurityPolicy(input: SessionSettingsInput): SecurityPolicy {
  if (input.role === "track-author" && !(input.sandbox && input.failIfUnavailable)) {
    throw new Error("A track-author session needs its OS sandbox, and must not start without it; Klyro built an inconsistent policy.");
  }
  const { stateEntries } = input;
  if (input.role === "track-author" && stateEntries === undefined) {
    throw new Error("A track-author session needs the entries of the state folder, to close those no list names; Klyro built an inconsistent policy.");
  }
  const unlisted = input.role === "track-author" ? unlistedState(input, stateEntries ?? []) : [];
  // Each Klyro path by the name it was given and, behind a symlink, by its real one: the sandbox matches real paths.
  const both = (dir: string) => unique([dir, input.realPaths?.[dir] ?? dir]).map(absolute);
  const states = both(input.stateDir);
  // One list with `klyro check report`'s read refusal (protected-paths.ts), so the two cannot drift.
  const klyroSecrets = klyroSecretPaths(input.stateDir, input.configDir, input.realPaths).map((s) => `${absolute(s.path)}${s.folder ? "/**" : ""}`);
  const credentials = [...CREDENTIAL_PATHS.flatMap((p) => [p, `${p}/**`]), ...(input.credentialFiles ?? []).map(absolute)];
  const read = (path: string): DenyRule => ({ kind: "read", path });
  const edit = (path: string): DenyRule => ({ kind: "edit", path });
  const command = (pattern: string): DenyRule => ({ kind: "command", pattern });
  const rules: DenyRule[] = [
    ...credentials.map(read),
    ...credentials.map(edit),
    ...klyroSecrets.map(read),
    ...klyroSecrets.map(edit),
    // The files with the tokens of the sessions' egress proxies, whatever this session's role, runtime and proxy.
    ...[CLAUDE_CODE_SESSION_ENV, ...(input.sessionEnvFolders ?? []).map(absolute)].map((folder) => read(`${folder}/**`)),
    ...PROTECTED_WRITES.map(edit),
    // Accepted overlaps change only through `klyro overlaps accept`, which a worker may not run.
    ...states.map((d) => edit(`${d}/overlaps.json`)),
    // The reasons of holds change only through `klyro ticket status`, which a worker may not run, and a clerk run.
    ...states.map((d) => edit(`${d}/holds.json`)),
    // The triage's pull requests are recorded only through `klyro triage follow`, which checks each one.
    ...states.map((d) => edit(`${d}/triage-changes.json`)),
    // What the clerk keeps about them, for the Board and for its own items, changes only through a clerk run.
    ...states.map((d) => edit(`${d}/triage-standing.json`)),
    ...states.map((d) => edit(`${d}/triage-trouble.json`)),
    // What the triage was told of a failure on `main` changes only through a clerk run.
    ...states.map((d) => edit(`${d}/main-failures.json`)),
    // The runner's waits change only through a runner run.
    ...states.map((d) => edit(`${d}/runner-waits.json`)),
    // What slows work down, for System > Health, changes only through a clerk run.
    ...states.map((d) => edit(`${d}/signals.json`)),
    // The weekly usage that sessions report is written only by their status line command.
    ...states.map((d) => edit(`${d}/weekly-usage.json`)),
    // What the lookout found, and what bounds its asks, changes only through its own run.
    ...states.map((d) => edit(`${d}/lookout.json`)),
    // Repo memory changes only through `klyro remember` and `klyro forget`, under their lock.
    ...states.map((d) => edit(`${d}/memory/**`)),
    // What a Linear brief review receipt says is taken as the owner's own edit; only `klyro brief` writes one.
    ...states.map((d) => edit(`${d}/cache/linear-reviews/**`)),
    // The certificates that sessions trust are written only by the egress proxy. A worker's tools must read them.
    ...states.map((d) => edit(`${d}/egress-ca/**`)),
    // Codex reads its settings, hooks and rules here outside any sandbox, so what a session wrote would run in the next one.
    ...states.map((d) => edit(`${codexHomeDir(d)}/**`)),
    // The generated plugin copies (src/roles.ts) hold the hooks every later session runs.
    edit(`${absolute(input.stateDir)}/role-plugin/**`),
    ...(input.role === "worker" ? WORKER_DENY.map(command) : []),
    ...(input.role === "worker" ? states.flatMap((d) => CLONE_PROTECTED.map((p) => edit(`${d}/repos/*/*/.git/${p}`))) : []),
    ...(input.role === "track-author" ? [...AUTHOR_DENY.map(command), ...AUTHOR_REACH] : []),
    ...(input.role === "track-author" ? [...states.flatMap((d) => AUTHOR_CLOSED_STATE.map((name) => `${d}/${name}`)), ...AUTHOR_CLOSED_HOME].map(read) : []),
    // What no list names, as a file and as a folder.
    ...states.flatMap((d) => unlisted.flatMap((name) => [`${d}/${name}`, `${d}/${name}/**`])).map(read),
  ];
  return {
    role: input.role,
    autoCompactPercent: input.autoCompactPercent,
    remoteControl: input.remoteControl,
    ownMcpAddresses: input.ownMcpAddresses,
    rules,
    sandbox: input.sandbox ? { ...sandboxOpens(input), failIfUnavailable: input.failIfUnavailable } : null,
  };
}

/** Where a session's settings file is written: beside its activity record, removed when the session stops. */
export function settingsFile(stateDir: string, session: string): string {
  return join(stateDir, "sessions", session, "settings.json");
}

// The OS probe lives in a leaf module, so the runtime's readiness check imports it without a cycle back to here.
export { type SandboxSupport, sandboxSupport };

function trimSlash(path: string): string {
  return path.replace(/^\/+/, "").replace(/\/+$/, "");
}

/** An absolute path with exactly one leading `/` and no trailing one, as a DenyRule names it. */
function absolute(path: string): string {
  return `/${trimSlash(path)}`;
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}
