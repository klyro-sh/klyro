/**
 * The sensitive-path gate's list: files whose change the clerk asks the owner
 * about before it merges, whatever the track's switches say, unless the
 * owner's `gates.sensitiveExcept` takes them off it.
 *
 * The list comes from the running Klyro build and the owner's config, never
 * from the PR it judges, so a PR that edits this file is judged by the old
 * list, and this file is on it.
 */
import { posix } from "node:path";

import { isDependencyFile } from "./dependencies.js";

/**
 * GitHub lists at most this many files of a PR and does not say when it cut
 * the list, so a PR with this many files may hide a sensitive one past it.
 */
export const MAX_PULL_FILES = 3000;

/**
 * Sensitive in every repo, besides every file a dependency detector reads
 * (`isDependencyFile`: manifests, lockfiles, registry config, workflows and
 * actions): repo automation, the build and its launchers, code owners, and
 * the files that configure the sessions Klyro starts in the repo.
 */
export const SENSITIVE_DEFAULTS: readonly string[] = [
  ".github/**",
  "**/.github/**",
  "build.ts",
  "zuke",
  "zuke.ps1",
  "zuke.json",
  // GNU make reads GNUmakefile, then makefile, then Makefile: whichever it finds first is the build.
  "**/GNUmakefile",
  "**/makefile",
  "**/Makefile",
  "**/Dockerfile",
  // GitHub reads CODEOWNERS from .github/, the top folder or docs/.
  "CODEOWNERS",
  ".github/CODEOWNERS",
  "docs/CODEOWNERS",
  ".claude/**",
  ".mcp.json",
  "**/CLAUDE.md",
];

/** The repo whose extras below apply, lowercased. */
export const KLYRO_REPO = "klyro-sh/klyro";

/**
 * Sensitive in Klyro's own repo too: the update path, the guard and plugin
 * hooks, the sandbox (its policy and OS probe), the paths every session is
 * denied, the AI runtimes, the helper command, the outside-commands server, safe git, and the code that
 * decides this list.
 */
export const KLYRO_EXTRAS: readonly string[] = [
  "src/update.ts",
  // Which tag is a release: the signature check and the keys it trusts.
  "src/release.ts",
  // How the release check and the survey run git: the environment, the time limit and what counts as no answer.
  "src/release-git.ts",
  // What stops an update, in which order, before the release check is asked.
  "src/update-survey.ts",
  // What the owner is told about a release, with the commands it names.
  "src/release-steps.ts",
  // The pull request that sets a release's version: what it changes, and when Klyro opens one.
  "src/release-pull.ts",
  "src/release-text.ts",
  "src/plugin/**",
  "src/sessions/sandbox.ts",
  // The commands a track author's deny rules are built from (klyro-sh/klyro#813).
  "src/sessions/author-commands.ts",
  // The credential paths and Klyro's own secrets that every session is denied.
  "src/sessions/protected-paths.ts",
  // The session security policy's OS probe (klyro-sh/klyro#260).
  "src/sessions/os-sandbox.ts",
  // Every AI runtime, a new kind's files included: the command line, settings, sandbox and plugin a session
  // starts with, how the guard reads its calls, the credential files, and the check of what a role needs.
  "src/runtimes/**",
  // Who may run `klyro helper`, the file it sends as the prompt, its tools, settings and environment, and the
  // program it starts (src/runtime-command.ts comes with klyro-sh/klyro#480).
  "src/helper.ts",
  "src/commands/helper.ts",
  // The server that runs a worker's listed commands outside its sandbox: what it lets through, and what it starts.
  "src/outside-commands.ts",
  "src/commands/outside-commands.ts",
  // `klyro worker run`: what it starts outside the sandbox with secrets, and what of the output it takes out.
  "src/broker.ts",
  // How that server and `klyro worker run` start a program, and what of its output is taken out.
  "src/program-starter.ts",
  "src/runtime-command.ts",
  "src/sessions/safe-git.ts",
  "plugin/hooks/**",
  "plugin/bin/**",
  "src/pipeline/sensitive-paths.ts",
  "src/pipeline/dependencies.ts",
];

/**
 * Files whose change always asks for a pull request of the triage, in any repo
 * and whatever `gates.sensitiveExcept` says: the code that decides these
 * merges, so that a change to it never merges itself, code that guards the
 * owner's machine, secrets and devices, and what a session is told, what its
 * commands refuse, what the web API accepts, what makes a brief count as ready
 * and how the page has the owner sign, and code that shows or records what was
 * loosened, keeps Klyro's state and events whole or sets up what a machine
 * runs. A file on neither this list nor the sensitive one merges without
 * asking, but in Klyro's own repo only one of `RUNS_NOWHERE` does. It counts
 * only while `selfImprovement.autoMerge` is on, since every pull request of the
 * triage asks while it is off, and never for a ticket's pull request.
 */
export const TRIAGE_ALWAYS_ASK: readonly string[] = [
  "src/pipeline/**",
  "src/decisions/**",
  "src/one-shot-ask.ts",
  "src/codehost/**",
  "src/github/**",
  "src/identity/**",
  "src/crypto/**",
  "src/quality/**",
  "src/tracker/**",
  "src/tracks/**",
  "src/commands/checks.ts",
  "src/commands/decisions.ts",
  "src/gates.ts",
  "src/config.ts",
  "src/settings.ts",
  "src/owner-only.ts",
  "src/cli.ts",
  "src/context.ts",
  "src/sessions/triage-change.ts",
  "src/plugin/**",
  "plugin/**",
  "src/web/server.ts",
  "src/web/remote.ts",
  "src/web/signing-keys.ts",
  "src/web/shared-admin.ts",
  "src/web/admin.ts",
  "src/web/api.ts",
  "src/web/actions.ts",
  "src/secret-store/**",
  "src/broker.ts",
  "src/egress/**",
  "src/remote/**",
  "src/key-relay/**",
  "src/janitor/**",
  "src/install.ts",
  "src/sessions/service.ts",
  "src/sessions/session-secrets.ts",
  "src/sessions/asks-for-value.ts",
  "src/sessions/need-secret.ts",
  "src/sessions/need-secret-text.ts",
  "src/sessions/secret-readiness.ts",
  "src/web/signin.ts",
  "src/web/oauth.ts",
  "src/web/mcp.ts",
  "src/web/terminal.ts",
  "src/mcp/**",
  "src/environments/**",
  "src/platform/**",
  "src/sessions/credential-files.ts",
  "src/sessions/safe-read.ts",
  "src/linear/**",
  "src/autoupdate.ts",
  "src/exec.ts",
  "src/bin.ts",
  "src/secrets.ts",
  "src/recorded-text.ts",
  "src/no-echo.ts",
  "src/fsutil.ts",
  "src/paths.ts",
  "src/paths-inside.ts",
  "src/verify.ts",
  "src/updates.ts",
  "src/drafts/**",
  "src/commands/secret.ts",
  "src/commands/env.ts",
  "src/commands/identity.ts",
  "src/commands/remote.ts",
  "src/commands/repo-trust.ts",
  "src/commands/linear.ts",
  "src/commands/mcp.ts",
  "src/commands/egress.ts",
  "src/commands/runtimes.ts",
  "src/commands/pipeline.ts",
  "src/commands/sessions.ts",
  "src/sessions/own-change.ts",
  "src/sessions/own-artifact.ts",
  "src/sessions/worker-self.ts",
  "src/sessions/worker-secrets.ts",
  "src/sessions/new-file.ts",
  "src/sessions/follow-up.ts",
  "src/sessions/report.ts",
  "src/sessions/git.ts",
  "src/sessions/registry.ts",
  "src/sessions/restore.ts",
  "src/sessions/launch-file.ts",
  "src/sessions/launch-record.ts",
  "src/sessions/screen-redact.ts",
  "src/sessions/triage-issue.ts",
  "src/web/merge-answer.ts",
  "src/commands/session-texts.ts",
  "src/sessions/tmux.ts",
  "src/commands/tracks.ts",
  "src/commands/extras.ts",
  "src/refs.ts",
  "src/memory.ts",
  "web/src/session.ts",
  "web/src/signed-config.ts",
  "src/sessions/brief-checkout.ts",
  "src/commands/briefs.ts",
  "web/src/client-name.ts",
  "web/src/passkey.ts",
  "web/src/run-action.ts",
  "web/src/action-dialog.tsx",
  "web/src/action-specs.tsx",
  "web/src/identity.tsx",
  "web/src/api.ts",
  "web/src/views/SignIn.tsx",
  "web/src/views/Authorize.tsx",
  "web/src/views/RuntimeSignIn.tsx",
  "web/src/views/CodeHostSignIn.tsx",
  "web/src/views/SignInRun.tsx",
  "web/src/views/PasskeyNotice.tsx",
  "web/src/views/Inbox.tsx",
  "web/src/views/inbox/**",
  "web/src/views/settings/**",
  "web/src/views/Admin.tsx",
  "web/src/views/Settings.tsx",
  "web/src/views/Roles.tsx",
  "web/src/views/Memory.tsx",
  "web/src/views/Health.tsx",
  "web/src/views/Updates.tsx",
  "web/src/live.ts",
  "web/src/views/terminal/**",
  "web/*",
  "web/public/**",
  "website/**",
  "vitest.config.ts",
  "tsconfig.json",
  "tsconfig.build.json",
  ".klyro/**",
  ".nvmrc",
  ".gitignore",
  "AGENTS.md",
  "src/text.ts",
  "src/shown.ts",
  "src/commands/comment-lines.ts",
  "src/commands/issue-text.ts",
  "src/commands/drafts.ts",
  "src/sessions/canary.ts",
  "src/web/schemas.ts",
  "src/web/schemas-admin.ts",
  "src/web/schemas-actions.ts",
  "src/web/schemas-terminal.ts",
  "src/web/schemas-drafts.ts",
  "src/web/shared-actions.ts",
  "src/patterns.ts",
  "src/tickets/**",
  "src/triage-start.ts",
  "src/roles.ts",
  "src/commands/roles.ts",
  "src/commands/findings.ts",
  "src/commands/changes.ts",
  "src/commands/memory.ts",
  "src/findings-promote.ts",
  "src/snapshot.ts",
  "src/sessions/handoff.ts",
  "src/reload.ts",
  "src/web/shared.ts",
  "src/web/shared-key-label.ts",
  "src/web/shared-linear-key.ts",
  "src/sessions/wait-review.ts",
  "src/sessions/wait.ts",
  "src/sessions/failures.ts",
  "src/commands/job-log.ts",
  "src/findings.ts",
  "src/triage-trouble.ts",
  "src/agent-frontmatter.ts",
  "src/commands/overlaps.ts",
  "src/web/activity-view.ts",
  "src/web/sboms-view.ts",
  "src/run-folder.ts",
  "src/web/runtime-checks.ts",
  "src/web/schemas-environments.ts",
  "src/doctor.ts",
  "src/doctor-secrets.ts",
  "src/doctor-store.ts",
  "src/activity-log.ts",
  "src/terminal-activity.ts",
  "src/web/activity.ts",
  "src/lock.ts",
  "src/events/bus.ts",
  "src/setup/wizard.ts",
  "src/web/views.ts",
  "src/web/shared-settings-help.ts",
  "src/push/phones.ts",
  "src/push/notify.ts",
  "src/push/sources.ts",
  "src/push/queue.ts",
  "src/push/title.ts",
  "src/web/shared-push.ts",
  "src/sessions/sign-in-terminal.ts",
  "src/web/runtime-sign-ins.ts",
  "web/src/views/studio/**",
  "web/src/draft-api.ts",
  "web/src/visible-text.ts",
  "web/src/copy-button.tsx",
  "src/sessions/author-commands.ts",
  "src/release-reminder.ts",
  "src/release-steps.ts",
  "src/commands/push.ts",
  "src/push/credentials.ts",
  "src/push/apple.ts",
  "src/push/google.ts",
  "src/push/send.ts",
  "src/push/transport.ts",
  "src/web/shared-environments.ts",
  "src/web/shared-local-pages.ts",
  "src/web/shared-terminal-pages.ts",
  "web/src/views/Environments.tsx",
  "web/src/views/environments/**",
  // Lays out the hosts and the old values in the dialog the owner signs.
  "web/src/views/environments.css",
  // Decides which files of an install `klyro verify` compares with the release.
  "src/dist-files.ts",
  // Names what may merge: a pull request that adds its own new file there must ask.
  "test/always-ask.test.ts",
];

/**
 * The files of Klyro's own public repo that run on nobody's machine: changelog
 * entries and the spec. What else merges there reaches others: an install that
 * updates itself from `main` builds `src/` and the web app, who works on
 * Klyro and the triage run its tests and build, and `docs/` and `README.md`
 * go to klyro.sh on each push. The clerk cannot read the settings of other
 * people's machines, so in `KLYRO_REPO` a pull request of the triage merges
 * without asking only when each of its files is one of these, and on neither
 * list that asks. Nothing lifts that. Other repos do not use it.
 */
export const RUNS_NOWHERE: readonly string[] = ["changes/**", "SPEC.md"];

/** Whether the file is outside `RUNS_NOWHERE`. That list loosens, so it is read narrowly: case counts, and a dot name matches no `*`. */
export const mayReachOthers = (path: string): boolean => !RUNS_NOWHERE.some((glob) => posix.matchesGlob(path, glob));

/** A file of a PR as the gate reads it: its name, and a renamed file's old name. */
export interface NamedFile {
  readonly filename: string;
  readonly previousFilename?: string;
}

/**
 * Stands in for a leading dot of a path segment. Node's glob never lets `*`
 * or `**` match a name that starts with a dot, so `src/plugin/**` would miss
 * `src/plugin/.x`; with every such dot swapped, in the path and the glob
 * alike, dot names match like any other and a literal `.github` still matches.
 */
const DOT = "\uE000";

/** The path's segment-leading dots swapped. */
function undotted(path: string): string {
  return path.replace(/(^|\/)\./g, `$1${DOT}`);
}

/**
 * The glob's dots swapped where they may start a segment's name: at the start
 * or after `/`, and also inside a brace, class or extglob (after `{`, `,`,
 * `(`, `|`, `[` or `!`), as in `**\/{.env,x}`.
 */
function undottedGlob(glob: string, inside: boolean): string {
  return glob.replace(inside ? /(^|[/{,(|[!])\./g : /(^|\/)\./g, `$1${DOT}`);
}

/**
 * Whether the path matches the glob in any of three readings: as Node reads
 * them, and with dot names swapped at segment starts or inside braces too.
 * A path counts when any reading matches, so a swap can only add matches and
 * a glob such as `foo{.bak,}`, which the inner swap would break, still
 * matches as Node reads it.
 */
function readings(path: string, glob: string): boolean {
  if (posix.matchesGlob(path, glob)) return true;
  // A reading the same as one already tried is skipped: Node compiles the glob on every call.
  const swapped = undotted(path);
  const outer = undottedGlob(glob, false);
  if ((swapped !== path || outer !== glob) && posix.matchesGlob(swapped, outer)) return true;
  const inner = undottedGlob(glob, true);
  return inner !== outer && posix.matchesGlob(swapped, inner);
}

/**
 * Whether the path matches the glob, ignoring case: on a case-insensitive
 * checkout, such as macOS's default, `claude.md` or `ZUKE` is opened as
 * `CLAUDE.md` or `zuke`. Both are lowercased; the glob as written is tried
 * too, so a lowercased escape such as `\W` cannot lose a match.
 */
function matches(path: string, glob: string): boolean {
  const lowerPath = path.toLowerCase();
  const lowerGlob = glob.toLowerCase();
  return readings(path, glob) || ((lowerPath !== path || lowerGlob !== glob) && readings(lowerPath, lowerGlob));
}

/** The globs that apply to `repo` (owner/repo): the defaults, Klyro's own extras on its repo, then the owner's. */
export function sensitiveGlobs(repo: string, extra: readonly string[]): string[] {
  return [...SENSITIVE_DEFAULTS, ...(repo.toLowerCase() === KLYRO_REPO ? KLYRO_EXTRAS : []), ...extra];
}

/** Whether one path is sensitive in `repo`, given the owner's extra globs. Case is ignored, so a name that differs only in case counts. */
export function isSensitive(repo: string, path: string, extra: readonly string[]): boolean {
  return isDependencyFile(path, true) || sensitiveGlobs(repo, extra).some((glob) => matches(path, glob));
}

/** Whether the path matches one of the globs, read as the sensitive list is. */
export function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => matches(path, glob));
}

/** An entry of `gates.sensitiveExcept` that names its repo: `owner/repo:glob`. */
const REPO_ENTRY = /^([A-Za-z0-9-]+\/[A-Za-z0-9._-]+):(.+)$/s;

/**
 * Whether the owner's `gates.sensitiveExcept` takes `path` off the list in
 * `repo`. It loosens the gate, so it is read narrowly, as Node reads a glob:
 * a plain `*` or `**` matches no name that starts with a dot. Case is
 * ignored on every OS, as in the list itself. A file one of the owner's own
 * `sensitivePaths` globs names stays on the list, and Klyro's own extras come
 * off it only for an entry that names Klyro's repo: `src/**`, written with
 * another repo in mind, must not take the guard off.
 */
export function isExcepted(repo: string, path: string, extra: readonly string[], except: readonly string[]): boolean {
  if (extra.some((glob) => matches(path, glob))) return false;
  const lowerRepo = repo.toLowerCase();
  const lowerPath = path.toLowerCase();
  const klyros = lowerRepo === KLYRO_REPO && KLYRO_EXTRAS.some((glob) => matches(path, glob));
  return except.some((entry) => {
    const own = REPO_ENTRY.exec(entry);
    if (own === null) return !klyros && posix.matchesGlob(lowerPath, entry.toLowerCase());
    return own[1]?.toLowerCase() === lowerRepo && posix.matchesGlob(lowerPath, (own[2] ?? "").toLowerCase());
  });
}

/**
 * The names a PR's files go by, in file order, each once: a renamed file
 * counts under its new and its old name, so moving a sensitive file out of a
 * listed path still counts. The clerk keeps these names per head.
 */
export function fileNames(files: readonly NamedFile[]): string[] {
  return [...new Set(files.flatMap((file) => [file.filename, ...(file.previousFilename === undefined ? [] : [file.previousFilename])]))];
}

/** The names, of those given, that are sensitive in `repo`, in the order given, each once. */
export function sensitiveFiles(repo: string, names: readonly string[], extra: readonly string[]): string[] {
  return [...new Set(names.filter((name) => isSensitive(repo, name, extra)))];
}
