import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Runner, RunResult } from "./exec.js";
import { writeFileAtomic } from "./fsutil.js";
import { cut, redactUrl, safeText } from "./text.js";
import type { UpdateChannel } from "./web/shared.js";

/**
 * Finds the newest release the owner signed: a `vX.Y.Z` tag ahead of HEAD
 * whose SSH signature verifies against the signers file of the commit already
 * installed. The remote is untrusted: a newest tag that fails a check is
 * refused by name, never passed over for a lower one. git and ssh-keygen do
 * the cryptography. docs/releasing.md says how the owner cuts a release.
 *
 * `resolveUpdateTarget` gives what an update moves to on a channel
 * (`updates.channel`): the tracked branch's commit, or the newest signed
 * release. `surveyClone` puts everything that can stop an update in one order
 * and asks it last, so that every reader gives the same first reason, in the
 * words of `releaseSentence`.
 *
 * `checkReleaseTag` checks one pushed tag, on the checkout a release is built
 * from, against the signers file of the remote's `main`.
 */

/** The keys whose tags are releases, in ssh-keygen's allowed-signers format. */
export const SIGNERS_FILE = ".github/allowed_signers";
export const TOOLS_MESSAGE = "klyro update needs git 2.34+ and ssh-keygen from OpenSSH 8.2+ to check release signatures";

const DEFAULT_TIMEOUT_MS = 120_000;
/** The most a reason quotes of a line another program printed. */
const MAX_QUOTED = 300;
const NO_UPSTREAM = "the checked-out branch tracks no remote branch";
/** Whose signers file a tag is checked against, in a reason: the one of HEAD. */
const INSTALLED = "the installed";

export interface ReleaseDeps {
  /** The top folder of the clone Klyro runs from. */
  readonly root: string;
  readonly run: Runner;
  /** The environment of every command. Required, so that each caller chooses one: an unattended caller's never waits on a prompt. */
  readonly env: NodeJS.ProcessEnv;
  /** The time limit of each command. */
  readonly timeoutMs?: number;
}

export interface SignerKey {
  readonly principal: string;
  /** The key type as the signers file spells it, such as `ssh-ed25519`. */
  readonly type: string;
  readonly fingerprint: string;
}

/**
 * What kind of check a tag failed, which decides the next step: its own
 * signature, header or kind; a key that the installed signers file lacks; or
 * where its commit lies.
 */
export type RefusedCode = "bad-tag" | "unlisted-key" | "not-ahead" | "not-on-branch";

/** Why no check could be made. */
export type UnavailableCode = "tools" | "no-answer" | "shallow" | "no-upstream" | "installed-signers" | "release-signers" | "temp-file" | "git-failed";

export type ReleaseResult =
  | {
      readonly kind: "target";
      readonly tag: string;
      /** The id of the tag object that was checked. */
      readonly object: string;
      readonly commit: string;
      readonly principal: string;
      readonly fingerprint: string;
      /** The keys trusted for the first time, when HEAD had no signers file. */
      readonly firstTrusted?: readonly SignerKey[];
    }
  | { readonly kind: "none" }
  | { readonly kind: "refused"; readonly tag: string; readonly code: RefusedCode; readonly reason: string }
  /** Every check passed, but only against the tag's own signers file. */
  | { readonly kind: "untrusted"; readonly tag: string; readonly commit: string; readonly keys: readonly SignerKey[] }
  | { readonly kind: "unavailable"; readonly code: UnavailableCode; readonly reason: string };

export type ReleaseTagResult =
  | {
      readonly kind: "valid";
      readonly tag: string;
      /** The id of the tag object that was checked. */
      readonly object: string;
      readonly commit: string;
      readonly principal: string;
      readonly fingerprint: string;
    }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/** What the tracked branch's commit is, for the channel `branch`. */
export type BranchTarget =
  | { readonly kind: "target"; readonly commit: string; readonly tag?: undefined }
  /** `reason` is git's first error line; when git did not run, `ran` is false and `reason` says so. */
  | { readonly kind: "unreadable"; readonly ran: boolean; readonly reason: string };

export type FetchResult =
  | { readonly fetched: true }
  | {
      readonly fetched: false;
      readonly reason: string;
      /** The first tag that the fetch refused to move, since the clone has another one of that name. */
      readonly rejectedTag?: string;
      /** The remote gave no answer: no connection, or a time limit. */
      readonly offline?: true;
    };

/** The check could not be made; it says nothing about any tag. */
class Unavailable extends Error {
  constructor(
    message: string,
    readonly code: UnavailableCode = "git-failed",
  ) {
    super(message);
  }
}

/** A tag failed a check. */
class Refused extends Error {
  constructor(
    message: string,
    readonly code: RefusedCode = "bad-tag",
  ) {
    super(message);
  }
}

/** Text a program printed, or the remote chose, as a reason may quote it. */
function quoted(text: string): string {
  return cut(safeText(redactUrl(text.trim())), MAX_QUOTED);
}

/** The first line that is not empty and no `hint:`. */
function firstOutputLine(text: string): string | undefined {
  return text.split("\n").find((line) => line.trim() !== "" && !line.startsWith("hint:"));
}

interface Commands {
  /** Runs git in the clone. Throws Unavailable when it timed out or was not found. */
  readonly git: (args: readonly string[], config?: readonly string[]) => Promise<RunResult>;
  /** The same, and throws Unavailable for any exit code but 0; the output. */
  readonly read: (args: readonly string[]) => Promise<string>;
  readonly sshKeygen: (args: readonly string[], input: string) => Promise<RunResult>;
}

/** The runner's own codes for a program that timed out (124) or was not found (127). */
function didNotRun(result: RunResult): boolean {
  return result.code === 124 || result.code === 127;
}

function commandsFor(deps: ReleaseDeps): Commands {
  const env: NodeJS.ProcessEnv = {
    ...deps.env,
    // This module reads git's messages.
    LC_ALL: "C",
    // Commits and history are read as they are, whatever the clone replaces or grafts.
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: "/dev/null",
  };
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const git: Commands["git"] = async (args, config = []) => {
    // GIT_GRAFT_FILE alone would add a deprecation hint to the output.
    const all = ["-C", deps.root, "-c", "advice.graftFileDeprecated=false", ...config.flatMap((c) => ["-c", c]), ...args];
    const result = await deps.run("git", all, { env, timeoutMs });
    if (didNotRun(result)) throw new Unavailable(`git ${args[0] ?? ""} did not run: ${quoted(firstOutputLine(result.stderr) ?? "")}`, "no-answer");
    return result;
  };
  return {
    git,
    read: async (args) => {
      const result = await git(args);
      if (result.code !== 0) throw failed(args, result);
      return result.stdout;
    },
    sshKeygen: (args, input) => deps.run("ssh-keygen", args, { env, timeoutMs, input }),
  };
}

function failed(args: readonly string[], result: RunResult): Unavailable {
  return new Unavailable(`git ${args[0] ?? ""} failed: ${quoted(firstOutputLine(result.stderr) ?? `exit code ${result.code}`)}`);
}

/**
 * What an update moves to on `channel`, as the clone holds it. It never
 * fetches, and it does not say whether the clone may be updated.
 */
export function resolveUpdateTarget(deps: ReleaseDeps, channel: "branch"): Promise<BranchTarget>;
export function resolveUpdateTarget(deps: ReleaseDeps, channel: UpdateChannel, options?: { readonly firstTrust?: boolean }): Promise<BranchTarget | ReleaseResult>;
export function resolveUpdateTarget(deps: ReleaseDeps, channel: UpdateChannel, options: { readonly firstTrust?: boolean } = {}): Promise<BranchTarget | ReleaseResult> {
  return channel === "release" ? resolveRelease(deps, options) : branchTarget(deps);
}

/** The full id of the commit the tracked branch points at. */
async function branchTarget(deps: ReleaseDeps): Promise<BranchTarget> {
  try {
    const result = await readUpstream(commandsFor(deps));
    if (result.code !== 0) return { kind: "unreadable", ran: true, reason: quoted(firstOutputLine(result.stderr) ?? `exit code ${result.code}`) };
    return { kind: "target", commit: result.stdout.trim() };
  } catch (error) {
    if (error instanceof Unavailable) return { kind: "unreadable", ran: false, reason: error.message };
    throw error;
  }
}

/**
 * Fetches the tracked branch and the tags from its remote. A tag the clone
 * already has is never moved or deleted, whatever the clone's own fetch
 * settings say: the fetch then fails and names the tag.
 */
export async function fetchReleaseTags(deps: ReleaseDeps): Promise<FetchResult> {
  const not = (line: string) => ({ fetched: false as const, reason: `could not fetch release tags: ${line}` });
  const { git, read } = commandsFor(deps);
  try {
    const head = await git(["symbolic-ref", "--quiet", "HEAD"]);
    if (head.code !== 0) return not(NO_UPSTREAM);
    const format = "%(upstream:remotename)%0a%(upstream:remoteref)%0a%(upstream)";
    const [remote = "", branch = "", tracking = ""] = (await read(["for-each-ref", `--format=${format}`, head.stdout.trim()])).split("\n");
    // The remote "." is this clone itself.
    if (remote === "" || remote === "." || branch === "" || tracking === "") return not(NO_UPSTREAM);
    // No --quiet: with it, git does not say which tag it refused to move.
    const result = await git(["fetch", "--no-tags", "--no-prune", "--refmap=", "--", remote, `+${branch}:${tracking}`, "refs/tags/*:refs/tags/*"]);
    if (result.code === 0) return { fetched: true };
    const rejectedTag = REJECTED_TAG.exec(result.stderr)?.[1];
    return {
      ...not(quoted(fetchProblem(result))),
      ...(rejectedTag !== undefined ? { rejectedTag } : OFFLINE.test(result.stderr) ? { offline: true as const } : {}),
    };
  } catch (error) {
    if (error instanceof Unavailable) return { ...not(error.message), ...(error.code === "no-answer" ? { offline: true as const } : {}) };
    throw error;
  }
}

/** The line git prints for a tag it did not move. The first name is whole also with `fetch.output=compact`, and holds no space. */
const REJECTED_TAG = /^ *! \[rejected\] +(\S+) +-> .*\(would clobber existing tag\)$/m;
/** What git, curl and ssh print when the remote cannot be reached, rather than when it refuses. */
const OFFLINE =
  /could ?n[o']t resolve (?:host|proxy)|temporary failure in name resolution|(?:failed|could ?n[o']t|unable) to connect|connection (?:timed out|refused|reset|closed)|(?:operation|connect(?:ion)?) timed out|network is (?:unreachable|down)|no route to host/i;

function fetchProblem(result: RunResult): string {
  const lines = result.stderr.split("\n");
  return (
    lines.find((line) => /^\s*! \[rejected\]/.test(line)) ??
    lines.find((line) => /^(fatal|error):/.test(line)) ??
    firstOutputLine(result.stderr) ??
    `git fetch exited with code ${result.code}`
  );
}

/**
 * The newest signed release ahead of HEAD, from what the clone already holds:
 * it never fetches. HEAD, the upstream and the tags are read once, and every
 * later step uses those ids. With `firstTrust`, a clone whose HEAD has no
 * signers file accepts a tag that passes against the file of its own commit.
 */
export async function resolveRelease(deps: ReleaseDeps, options: { readonly firstTrust?: boolean } = {}): Promise<ReleaseResult> {
  const commands = commandsFor(deps);
  let candidate: Candidate | undefined;
  try {
    await requireTools(commands);
    const head = (await commands.read(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    const upstream = await upstreamCommit(commands);
    await requireFullHistory(commands);
    const { newest, heldAbove } = await splitTags(commands, head);
    candidate = newest;
    if (candidate === undefined) return { kind: "none" };
    const installed = await signersAt(deps, commands, head, "installed-signers");
    for (const held of heldAbove) if (installed !== undefined && (await isRelease(commands, held, installed))) return { kind: "none" };
    return await check(deps, commands, { candidate, head, upstream, installed, firstTrust: options.firstTrust === true });
  } catch (error) {
    if (error instanceof Refused && candidate !== undefined) return { kind: "refused", tag: candidate.tag, code: error.code, reason: error.message };
    if (error instanceof Unavailable) return { kind: "unavailable", code: error.code, reason: error.message };
    throw error;
  }
}

/** Where a sentence's next step takes place. */
export interface SentenceContext {
  readonly root: string;
  /** The installed commit. */
  readonly head: string;
  /** The tracked branch, such as `origin/main`. */
  readonly upstream: string;
}

/** What a sentence can be about: a result of the resolver, or a fetch that failed. */
export type Told = ReleaseResult | Extract<FetchResult, { readonly fetched: false }>;

/**
 * The one sentence for a result on the channel `release`, which every reader
 * shows. It ends with a next step that can work for its reason.
 */
export function releaseSentence(result: Told, context: SentenceContext): string {
  if ("fetched" in result) return fetchSentence(result, context);
  switch (result.kind) {
    case "target":
      return `the signed release ${releaseName(result)}, signed by ${result.principal} (${result.fingerprint}), is ready; install it in System > Updates or with \`klyro update\``;
    case "none":
      return `no signed release newer than ${shortId(context.head)}; wait for the next one, or follow ${context.upstream}, where Klyro checks no signatures: klyro config set updates.channel branch`;
    case "refused":
      return `the release ${result.tag} is refused: ${result.reason}; ${refusedStep(result, context)}`;
    case "untrusted":
      return `the release ${releaseName(result)} is signed, but the installed version lists no key to trust; run \`klyro update\` in a terminal, which shows the fingerprints of its keys and trusts them`;
    case "unavailable":
      return `the releases cannot be checked: ${result.reason}; ${UNAVAILABLE_STEP[result.code]}`;
  }
}

/** `v1.2.3 (abc1234)`. */
export function releaseName({ tag, commit }: { readonly tag: string; readonly commit: string }): string {
  return `${tag} (${shortId(commit)})`;
}

function shortId(commit: string): string {
  return commit.slice(0, 7);
}

function refusedStep({ tag, code }: Extract<ReleaseResult, { readonly kind: "refused" }>, context: SentenceContext): string {
  switch (code) {
    case "bad-tag":
      return `a higher good release takes its place; or ${compareStep(tag, context)}`;
    case "unlisted-key":
      return "this install may have skipped the release that brought the key: docs/releasing.md says how to catch up by hand";
    case "not-on-branch":
      return "the clone must track `main` of klyro-sh/klyro: check out that branch, then check again";
    case "not-ahead":
      return "wait for a higher release";
  }
}

const UNAVAILABLE_STEP: Readonly<Record<UnavailableCode, string>> = {
  tools: "install or update both, then check again",
  "no-answer": "see that git and ssh-keygen run and answer on this machine, then check again",
  shallow: "then check again",
  "no-upstream": "check out main, then check again",
  "installed-signers": "docs/releasing.md says how to move by hand to a version whose list can be used",
  "release-signers": "wait for a higher release",
  "temp-file": "make room in the temp folder or let Klyro write there, then check again",
  "git-failed": "run `git fsck` in the clone, repair what it names, then check again",
};

/** Such a name can stand in a command as it is: nothing in it means anything to a shell, and it is no option. */
const PLAIN_TAG = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** How to tell which of two tags is the real one, and to drop the clone's. The command is shown only for a plain name. */
function compareStep(tag: string, { root }: SentenceContext): string {
  const remove = PLAIN_TAG.test(tag) ? `run \`git tag -d ${tag}\` in ${root}` : `delete it in ${root}`;
  return `compare it with the releases on GitHub, and if it is gone or differs there, ${remove} and check again`;
}

function fetchSentence(result: Extract<FetchResult, { readonly fetched: false }>, context: SentenceContext): string {
  const { rejectedTag, offline, reason } = result;
  // The fetch fails for as long as the two differ, so a higher release helps only once the remote's tag is gone.
  if (rejectedTag !== undefined) {
    return `the tag ${quoted(rejectedTag)} in this clone differs from the remote's; a higher good release takes its place once the remote's is deleted; or ${compareStep(rejectedTag, context)}`;
  }
  return `${reason}; ${offline === true ? "check the connection" : "fix what git reports"}, then check again`;
}

/** Why an update cannot go ahead. Its code stays inside Klyro; the page and the commands show the message. */
export interface UpdateStop {
  readonly code: StopCode;
  readonly message: string;
}

/** In the order they are looked for; `unavailable` is also a git command that failed on the way. */
export const STOP_CODES = ["not-a-clone", "local-changes", "no-upstream", "fetch-failed", "rejected-tag", "local-commits", "refused", "untrusted", "unavailable"] as const;
export type StopCode = (typeof STOP_CODES)[number];

export interface SurveyOptions {
  readonly channel: UpdateChannel;
  /** Fetches, or gives the result of a fetch just made; left out by a reader that never fetches. */
  readonly fetch?: (upstream: string) => Promise<FetchResult>;
  /** The rejected tag an earlier fetch left on record (`readRejectedTag`), for the channel `release`. */
  readonly recorded?: () => Promise<string | undefined>;
  /** Stop at the first reason, as a run does; without it a failed fetch still lets the clone's own tags be judged. */
  readonly atFirst?: boolean;
  /** Trust the keys of a release's own commit when the installed one lists none (`resolveRelease`). */
  readonly firstTrust?: boolean;
}

export interface Survey {
  /** The installed commit, and the branch it tracks, when they could be read. */
  readonly head?: string;
  readonly upstream?: string;
  /** The first reason that applies, a failed fetch included. */
  readonly stop?: UpdateStop;
  /** The first reason but for a failed fetch that says nothing about a tag: what keeps the clone from being updated as it is. */
  readonly blocked?: UpdateStop;
  /** What an update moves to. On `release` only when nothing blocks it, so no reader names a release it would not install. */
  readonly target?: BranchTarget | ReleaseResult;
}

/** Whether `root` is the top folder of a git checkout. A folder inside another repository is not: a fetch there would change that one. */
export async function isClone(deps: ReleaseDeps): Promise<boolean> {
  const top = await deps.run("git", ["-C", deps.root, "rev-parse", "--show-toplevel"], { env: deps.env, timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  return top.code === 0 && (await realpath(top.stdout.trim()).catch(() => "")) === (await realpath(deps.root).catch(() => deps.root));
}

/**
 * What every reader of the update target goes by, on both channels: it looks
 * for the reasons that stop an update in one order, and asks for the target
 * last. The order: not a clone, local changes, no upstream, a failed fetch,
 * commits the upstream lacks, then the resolver's result.
 */
export async function surveyClone(deps: ReleaseDeps, options: SurveyOptions): Promise<Survey> {
  const { channel, atFirst = false } = options;
  const git = (...args: string[]) => deps.run("git", ["-C", deps.root, ...args], { env: deps.env, timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  const stopped = (code: StopCode, message: string, more: Survey = {}): Survey => ({ ...more, stop: more.stop ?? { code, message }, blocked: more.blocked ?? { code, message } });
  const failure = (command: string, result: RunResult, more: Survey) => stopped("unavailable", `git ${command} failed: ${quoted(firstOutputLine(result.stderr) ?? `exit code ${result.code}`)}`, more);
  // On `branch` the view still lists what the branch holds beside the reason; on `release` the first reason ends it.
  const ends = atFirst || channel === "release";

  if (!(await isClone(deps))) {
    return stopped("not-a-clone", `${deps.root} is not a git checkout; update it by hand`);
  }
  const headRead = await git("rev-parse", "HEAD");
  if (headRead.code !== 0) return failure("rev-parse", headRead, {});
  const head = headRead.stdout.trim();
  let found: Survey = { head };
  const status = await git("status", "--porcelain");
  if (status.code !== 0) return failure("status", status, found);
  if (status.stdout.trim() !== "") found = stopped("local-changes", `${deps.root} has local changes; commit or discard them first`, found);
  const upstreamRead = await git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
  if (upstreamRead.code !== 0) return stopped("no-upstream", `${NO_UPSTREAM}; check out main`, found);
  const upstream = upstreamRead.stdout.trim();
  found = { ...found, upstream };
  if (found.blocked !== undefined && ends) return found;

  const context: SentenceContext = { root: deps.root, head, upstream };
  const fetched = await options.fetch?.(upstream);
  const rejected = fetched?.fetched === false && fetched.rejectedTag !== undefined ? fetched : undefined;
  if (rejected !== undefined) {
    found = stopped("rejected-tag", releaseSentence(rejected, context), found);
  } else {
    if (fetched?.fetched === false) {
      const stop: UpdateStop = { code: "fetch-failed", message: channel === "release" ? releaseSentence(fetched, context) : fetched.reason };
      found = { ...found, stop: found.stop ?? stop };
      if (atFirst) return found;
    }
    const recorded = channel === "release" ? await options.recorded?.() : undefined;
    if (recorded !== undefined) found = stopped("rejected-tag", releaseSentence({ fetched: false, reason: "", rejectedTag: recorded }, context), found);
  }
  if (found.blocked !== undefined && ends) return found;

  const ahead = await git("rev-list", "--count", "@{u}..HEAD");
  if (ahead.code !== 0) return failure("rev-list", ahead, found);
  const count = Number(ahead.stdout.trim());
  if (count > 0) found = stopped("local-commits", `this checkout has ${count} commit${count === 1 ? "" : "s"} ${upstream} does not; update it by hand`, found);
  if (found.blocked !== undefined && ends) return found;

  const target = await resolveUpdateTarget(deps, channel, options.firstTrust === true ? { firstTrust: true } : {});
  if (target.kind === "target" || target.kind === "none") return { ...found, target };
  if (target.kind === "unreadable") return { ...stopped("unavailable", `could not read ${upstream}: ${target.reason}`, found), target };
  return { ...stopped(target.kind, releaseSentence(target, context), found), target };
}

/** The file in the update folder that holds the tag a fetch refused to move, so that a reader that never fetches knows of it. */
export const REJECTED_TAG_FILE = "rejected-tag.json";
const rejectedTagSchema = z.object({ tag: z.string(), object: z.string() });

/** The id of the clone's tag, or undefined when it has none of that name. */
async function tagObject({ git }: Commands, tag: string): Promise<string | undefined> {
  const result = await git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

/**
 * Notes in `folder` what a fetch by a check or an update run found: a rejected
 * tag with the id the clone has for it, and nothing after a fetch that worked.
 * Any other failure says nothing about the tag on record. A record that cannot
 * be written changes no check or run: the next fetch refuses the tag again.
 */
export async function recordFetch(deps: ReleaseDeps, folder: string, result: FetchResult): Promise<void> {
  const file = join(folder, REJECTED_TAG_FILE);
  try {
    if (result.fetched) return await rm(file, { force: true });
    if (result.rejectedTag === undefined) return;
    const object = await tagObject(commandsFor(deps), result.rejectedTag);
    if (object !== undefined) await writeFileAtomic(file, `${JSON.stringify({ tag: result.rejectedTag, object })}\n`);
  } catch {
    // See above.
  }
}

/** The rejected tag on record, while the clone still holds it at the id it had then; a record that cannot be read counts as none. */
export async function readRejectedTag(deps: ReleaseDeps, folder: string): Promise<string | undefined> {
  try {
    const record = rejectedTagSchema.parse(JSON.parse(await readFile(join(folder, REJECTED_TAG_FILE), "utf8")));
    return (await tagObject(commandsFor(deps), record.tag)) === record.object ? record.tag : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where checkReleaseTag fetches to, so that it reads and changes no branch,
 * tag or remote-tracking ref of the checkout. Both refs stay after a run: the
 * next run overwrites them, and nothing else reads them.
 */
const CHECKED_TAG_REF = "refs/klyro-release/tag";
const CHECKED_MAIN_REF = "refs/klyro-release/main";

/**
 * Whether the remote's `tag` is a release that may be built from this
 * checkout: signed by a key that the remote's `main` lists, on `main`, checked
 * out, and with its version in package.json. The tag and `main` are fetched
 * and their ids read once; every later step uses those ids. Whoever pushes a
 * tag chooses its commit, so no signers file but that of `main` counts.
 */
export async function checkReleaseTag(deps: ReleaseDeps, tag: string): Promise<ReleaseTagResult> {
  const commands = commandsFor(deps);
  const { git, read } = commands;
  try {
    if (!RELEASE_NAME.test(tag)) throw new Refused(`${quoted(JSON.stringify(tag))} is not a release name, v<major>.<minor>.<patch>`);
    await requireTools(commands);
    await requireFullHistory(commands);
    const refspecs = [`+refs/tags/${tag}:${CHECKED_TAG_REF}`, `+refs/heads/main:${CHECKED_MAIN_REF}`];
    const fetched = await git(["fetch", "--no-tags", "--no-prune", "--refmap=", "--", "origin", ...refspecs]);
    if (fetched.code !== 0) throw new Unavailable(`could not fetch ${tag} and main: ${quoted(fetchProblem(fetched))}`);
    const ids = await read(["rev-parse", CHECKED_TAG_REF, `${CHECKED_MAIN_REF}^{commit}`, "HEAD^{commit}"]);
    const [object = "", main = "", head = ""] = ids.split("\n");

    const keys = await signersAt(deps, commands, main, "installed-signers");
    if (keys === undefined) throw new Unavailable(`main has no ${SIGNERS_FILE}`);
    const { signer, commit } = await signedCommit(commands, { tag, object }, keys, "main's");
    if (!(await isAncestor(git, commit, main))) throw new Refused("its commit is not on main");
    if (commit !== head) throw new Refused("its commit is not the one checked out");
    await requireVersion(commands, commit, tag.slice(1));
    return { kind: "valid", tag, object, commit, principal: signer.principal, fingerprint: signer.fingerprint };
  } catch (error) {
    if (error instanceof Refused) return { kind: "refused", reason: error.message };
    if (error instanceof Unavailable) return { kind: "unavailable", reason: error.message };
    throw error;
  }
}

const PackageVersion = z.object({ version: z.string() });

/** Throws Refused unless package.json in `commit` has `version`. */
async function requireVersion(commands: Commands, commit: string, version: string): Promise<void> {
  const text = await fileAt(commands, commit, "package.json");
  if (text === undefined) throw new Refused("its commit has no package.json");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Refused("package.json in its commit is not JSON");
  }
  const found = PackageVersion.safeParse(json);
  if (!found.success) throw new Refused("package.json in its commit has no version");
  if (found.data.version !== version) throw new Refused(`package.json in its commit has version ${quoted(found.data.version)}`);
}

async function requireFullHistory({ read }: Commands): Promise<void> {
  if ((await read(["rev-parse", "--is-shallow-repository"])).trim() !== "false") {
    throw new Unavailable("this clone is shallow, so its history cannot be checked; run `git fetch --unshallow` in it", "shallow");
  }
}

async function requireTools({ git, sshKeygen }: Commands): Promise<void> {
  const version = /^git version (\d+)\.(\d+)/.exec((await git(["--version"])).stdout);
  const [major, minor] = [Number(version?.[1] ?? 0), Number(version?.[2] ?? 0)];
  if (major < 2 || (major === 2 && minor < 34)) throw new Unavailable(TOOLS_MESSAGE, "tools");
  // An empty signature: a version that knows the command says that no key matched, and writes no file.
  const probe = await sshKeygen(["-Y", "find-principals", "-s", "/dev/null", "-f", "/dev/null"], "");
  if (probe.code === 124) throw sshKeygenDidNotRun(probe);
  if (probe.code !== 255 || !probe.stderr.includes("No principal matched.")) throw new Unavailable(TOOLS_MESSAGE, "tools");
}

function sshKeygenDidNotRun(result: RunResult): Unavailable {
  return new Unavailable(`ssh-keygen did not run: ${quoted(firstOutputLine(result.stderr) ?? "")}`, "no-answer");
}

function readUpstream({ git }: Commands): Promise<RunResult> {
  return git(["rev-parse", "--verify", "@{u}^{commit}"]);
}

async function upstreamCommit(commands: Commands): Promise<string> {
  const result = await readUpstream(commands);
  if (result.code !== 0) throw new Unavailable(`${NO_UPSTREAM}: ${quoted(firstOutputLine(result.stderr) ?? "")}`, "no-upstream");
  return result.stdout.trim();
}

interface Candidate {
  readonly tag: string;
  /** What the ref points at: the tag object, or anything else for a lightweight tag. */
  readonly object: string;
  /** The commit the tag leads to, through any number of tags. */
  readonly commit?: string;
}

const RELEASE_NAME = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TAG_REF = /^([0-9a-f]+) refs\/tags\/(.+)$/;

interface SplitTags {
  /** The highest release tag that HEAD does not already hold. A tag that leads to no commit counts. */
  readonly newest?: Candidate;
  /** The higher ones, highest first: HEAD holds their commits. */
  readonly heldAbove: readonly Candidate[];
}

async function splitTags({ git, read }: Commands, head: string): Promise<SplitTags> {
  const listed = await read(["for-each-ref", "--format=%(objectname) %(refname)", "refs/tags"]);
  const releases = listed.split("\n").flatMap((line) => {
    const [, object = "", tag = ""] = TAG_REF.exec(line) ?? [];
    const version = RELEASE_NAME.exec(tag);
    return version === null ? [] : [{ object, tag, version: version.slice(1).map(BigInt) }];
  });
  releases.sort((a, b) => compareVersions(b.version, a.version));
  const heldAbove: Candidate[] = [];
  for (const { object, tag } of releases) {
    const peeled = await git(["rev-parse", "--verify", "--quiet", `${object}^{commit}`]);
    if (peeled.code !== 0) return { newest: { tag, object }, heldAbove };
    const commit = peeled.stdout.trim();
    if (!(await isAncestor(git, commit, head))) return { newest: { tag, object, commit }, heldAbove };
    heldAbove.push({ tag, object, commit });
  }
  return { heldAbove };
}

/**
 * Whether a tag that HEAD holds is a release, so that a lower tag brings
 * nothing: a bad tag the clone once fetched stops counting once a higher
 * release is installed. Only a tag signed by a key HEAD lists is one. Any
 * other could hide every later release: an unsigned tag with a high number on
 * an old commit, or one by a key that was removed from the list.
 */
async function isRelease(commands: Commands, held: Candidate, installed: readonly SignerEntry[]): Promise<boolean> {
  try {
    await signedCommit(commands, held, installed, INSTALLED);
    return true;
  } catch (error) {
    if (error instanceof Refused) return false;
    throw error;
  }
}

function compareVersions(a: readonly bigint[], b: readonly bigint[]): number {
  for (const [i, left] of a.entries()) {
    const right = b[i] ?? 0n;
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

async function isAncestor(git: Commands["git"], ancestor: string, of: string): Promise<boolean> {
  const args = ["merge-base", "--is-ancestor", ancestor, of];
  const result = await git(args);
  if (result.code > 1) throw failed(args, result);
  return result.code === 0;
}

interface Check {
  readonly candidate: Candidate;
  readonly head: string;
  readonly upstream: string;
  /** The keys HEAD lists; undefined when it has no signers file. */
  readonly installed: readonly SignerEntry[] | undefined;
  readonly firstTrust: boolean;
}

/** Runs the four checks on one tag; throws Refused at the first that fails. */
async function check(deps: ReleaseDeps, commands: Commands, { candidate, head, upstream, installed, firstTrust }: Check): Promise<ReleaseResult> {
  const { git } = commands;
  const { tag, object } = candidate;
  const keys = installed ?? (await ownSigners(deps, commands, candidate));
  const { signer, commit } = await signedCommit(commands, candidate, keys, installed !== undefined ? INSTALLED : "its own");
  if (!(await isAncestor(git, head, commit))) throw new Refused("its commit does not descend from the installed commit", "not-ahead");
  if (!(await isAncestor(git, commit, upstream))) throw new Refused("its commit is not on the tracked branch", "not-on-branch");

  if (installed === undefined && !firstTrust) return { kind: "untrusted", tag, commit, keys: keys.map(publicPart) };
  return {
    kind: "target",
    tag,
    object,
    commit,
    principal: signer.principal,
    fingerprint: signer.fingerprint,
    ...(installed === undefined ? { firstTrusted: keys.map(publicPart) } : {}),
  };
}

/** Checks (a) and (b): who signed the tag, and the commit it names. `whose` says whose signers file holds `keys`. */
async function signedCommit(
  commands: Commands,
  { tag, object }: Candidate,
  keys: readonly SignerEntry[],
  whose: string,
): Promise<{ readonly signer: SignerKey; readonly commit: string }> {
  const { read } = commands;
  if ((await read(["cat-file", "-t", object])).trim() !== "tag") throw new Refused("it is a lightweight tag, which carries no signature");
  const content = await read(["cat-file", "tag", object]);
  const signer = await verifySignature(commands, { object, content, keys, whose });
  return { signer, commit: taggedCommit(content, tag) };
}

/** The keys of the signers file in the tag's own commit. */
async function ownSigners(deps: ReleaseDeps, commands: Commands, { commit }: Candidate): Promise<readonly SignerEntry[]> {
  if (commit === undefined) throw new Refused("it leads to no commit");
  const keys = await signersAt(deps, commands, commit, "release-signers");
  if (keys === undefined) throw new Refused(`its commit has no ${SIGNERS_FILE}`);
  return keys;
}

interface SignerEntry extends SignerKey {
  readonly base64: string;
}

/** The text of a file in a commit; undefined only when the commit's tree does not hold the path. */
async function fileAt({ read }: Commands, commit: string, path: string, code?: UnavailableCode): Promise<string | undefined> {
  const listed = await read(["ls-tree", "--full-tree", "-z", commit, "--", path]);
  if (listed === "") return undefined;
  const blob = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(listed)?.[1];
  if (blob === undefined) throw new Unavailable(`${path} in ${commit.slice(0, 7)} is not a regular file`, code);
  return read(["cat-file", "blob", blob]);
}

/** The keys of the signers file in a commit; undefined only when the commit's tree does not hold the path. `code` is the one of a file that cannot be used. */
async function signersAt(deps: ReleaseDeps, commands: Commands, commit: string, code: UnavailableCode): Promise<readonly SignerEntry[] | undefined> {
  const text = await fileAt(commands, commit, SIGNERS_FILE, code);
  if (text === undefined) return undefined;
  try {
    return await readEntries(deps, text);
  } catch (error) {
    if (error instanceof SignersFileError) throw new Unavailable(`${SIGNERS_FILE} in ${commit.slice(0, 7)} cannot be used: ${error.message}`, code);
    throw error;
  }
}

/** A signers file that trusts something other than plain keys listed one by one. */
export class SignersFileError extends Error {}

const SIGNER_LINE = /^([A-Za-z0-9._@+-]+)[ \t]+namespaces="git"[ \t]+([a-z0-9@.-]+)[ \t]+([A-Za-z0-9+/]+={0,2})(?:[ \t].*)?$/;

/**
 * The keys of a signers file. Stricter than ssh-keygen: one line it cannot
 * vouch for makes the whole file unusable (SignersFileError), so the keys
 * reported are always the keys trusted.
 */
export async function readSigners(deps: ReleaseDeps, text: string): Promise<readonly SignerKey[]> {
  return (await readEntries(deps, text)).map(publicPart);
}

function publicPart({ principal, type, fingerprint }: SignerEntry): SignerKey {
  return { principal, type, fingerprint };
}

async function readEntries(deps: ReleaseDeps, text: string): Promise<readonly SignerEntry[]> {
  const parsed = text.split("\n").flatMap((line, i) => {
    if (/^\s*(#|$)/.test(line)) return [];
    const match = SIGNER_LINE.exec(line);
    if (match === null) throw new SignersFileError(`line ${i + 1} is not \`<name> namespaces="git" <key type> <key>\``);
    const [, principal = "", type = "", base64 = ""] = match;
    return [{ principal, type, base64 }];
  });
  if (parsed.length === 0) throw new SignersFileError("it lists no key");
  const result = await commandsFor(deps).sshKeygen(["-l", "-E", "sha256", "-f", "-"], parsed.map((k) => `${k.type} ${k.base64}\n`).join(""));
  if (didNotRun(result)) throw sshKeygenDidNotRun(result);
  // One line per key it can read, in order; it leaves out the ones it cannot.
  const lines = result.stdout.split("\n").filter((line) => line !== "");
  if (result.code !== 0 || lines.length !== parsed.length) throw new SignersFileError("ssh-keygen cannot read every key in it");
  return parsed.map((key, i) => {
    const match = /^\d+ (SHA256:[A-Za-z0-9+/]+) .*\(([A-Z0-9-]+)\)$/.exec(lines[i] ?? "");
    if (match === null || match[2]?.endsWith("-CERT") !== false) throw new SignersFileError("it lists something other than a plain public key");
    return { ...key, fingerprint: match[1] ?? "" };
  });
}

interface Signature {
  readonly object: string;
  readonly content: string;
  readonly keys: readonly SignerEntry[];
  /** Whose signers file the keys come from, for the reason. */
  readonly whose: string;
}

/** Check (a): an SSH signature by one of `keys`, and which. */
async function verifySignature({ git }: Commands, { object, content, keys, whose }: Signature): Promise<SignerKey> {
  const result = await withSignersFile(keys, (file) =>
    git(["verify-tag", object], [
      `gpg.ssh.allowedSignersFile=${file}`,
      "gpg.ssh.program=ssh-keygen",
      // verify-tag takes any kind of signature, and the machine's keyring or config could call one good: these always fail.
      "gpg.openpgp.program=false",
      "gpg.x509.program=false",
    ]),
  );
  if (result.code !== 0) throw signatureProblem(content, result.stderr, whose);
  const good = /^Good "git" signature for (\S+) with \S+ key (SHA256:[A-Za-z0-9+/]+)$/m.exec(result.stderr);
  const signer = keys.find((key) => key.principal === good?.[1] && key.fingerprint === good[2]);
  if (signer === undefined) throw new Unavailable("git verify-tag accepted the tag but did not name a listed key");
  return publicPart(signer);
}

function signatureProblem(content: string, stderr: string, whose: string): Refused {
  if (!/^-----BEGIN SSH SIGNATURE-----$/m.test(content)) {
    return new Refused(/^-----BEGIN (PGP SIGNATURE|PGP MESSAGE|SIGNED MESSAGE)-----$/m.test(content) ? "its signature is not an SSH signature" : "it is not signed");
  }
  if (stderr.includes("No principal matched.")) {
    const key = /key (SHA256:[A-Za-z0-9+/]+)/.exec(stderr)?.[1];
    // Only the installed list can lack a key that an earlier release brought.
    return new Refused(`it is signed by a key${key !== undefined ? ` (${key})` : ""} that ${whose} ${SIGNERS_FILE} does not list`, whose === INSTALLED ? "unlisted-key" : "bad-tag");
  }
  return new Refused(`its signature does not verify: ${quoted(firstOutputLine(stderr) ?? "git gave no reason")}`);
}

/**
 * Runs `use` with a file that holds exactly `keys`, in a temp folder only the
 * owner can open. It is written from the keys read, not copied, so ssh-keygen
 * cannot read a line another way.
 */
async function withSignersFile<T>(keys: readonly SignerEntry[], use: (file: string) => Promise<T>): Promise<T> {
  const cannot = (error: unknown): never => {
    throw new Unavailable(`could not write the signers file to check against: ${(error as Error).message}`, "temp-file");
  };
  // mkdtemp makes the folder with mode 0700.
  const dir = await mkdtemp(join(tmpdir(), "klyro-release-")).catch(cannot);
  try {
    const file = join(dir, "allowed_signers");
    await writeFile(file, keys.map((key) => `${key.principal} namespaces="git" ${key.type} ${key.base64}\n`).join(""), { mode: 0o600 }).catch(cannot);
    return await use(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Check (b): the commit a tag object names, when its header is exactly the
 * four lines git writes and names this tag. A signature covers the object,
 * not the ref, so a signed object under another name is refused here.
 */
function taggedCommit(content: string, tag: string): string {
  const end = content.indexOf("\n\n");
  const [object = "", type = "", name = "", tagger = "", ...more] = (end === -1 ? "" : content.slice(0, end)).split("\n");
  const commit = /^object ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(object)?.[1];
  if (commit === undefined || !type.startsWith("type ") || !name.startsWith("tag ") || !tagger.startsWith("tagger ") || more.length > 0) {
    throw new Refused("its header is not exactly one object, type, tag and tagger line");
  }
  if (type !== "type commit") throw new Refused(`it tags a ${quoted(type.slice("type ".length))}, not a commit`);
  if (name !== `tag ${tag}`) throw new Refused(`the signed tag is named ${quoted(name.slice("tag ".length))}`);
  return commit;
}
