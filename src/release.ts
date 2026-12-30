import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { RunResult } from "./exec.js";
import { type Commands, commandsFor, didNotRun, failed, firstOutputLine, NO_UPSTREAM, quoted, type ReleaseDeps, Unavailable, type UnavailableCode } from "./release-git.js";
import { RunFolderError, withRunFolder } from "./run-folder.js";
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
 * release. Its readers ask through `surveyClone` (update-survey.ts), and
 * `releaseSentence` (release-text.ts) puts its answers into words.
 *
 * `checkReleaseTag` checks one pushed tag, on the checkout a release is built
 * from, against the signers file of the remote's `main`.
 *
 * `lastRelease` gives the highest valid release on the tracked branch, for the
 * reminder that a release is due (release-reminder.ts).
 */

/** The keys whose tags are releases, in ssh-keygen's allowed-signers format. */
export const SIGNERS_FILE = ".github/allowed_signers";
export const TOOLS_MESSAGE = "klyro update needs git 2.34+ and ssh-keygen from OpenSSH 8.2+ to check release signatures";

/** Whose signers file a tag is checked against, in a reason: the one of HEAD. */
const INSTALLED = "the installed";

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
  | {
      readonly kind: "refused";
      readonly reason: string;
      /** The tag passed the checks of its signature and of `main`, but another commit is checked out. */
      readonly notCheckedOut?: true;
    }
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

/** A tag failed a check. */
class Refused extends Error {
  constructor(
    message: string,
    readonly code: RefusedCode = "bad-tag",
  ) {
    super(message);
  }
}

/** The tag's commit is not the one checked out. */
class NotCheckedOut extends Refused {}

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
    const tracked = await trackedRemote({ git, read });
    if (tracked === undefined) return not(NO_UPSTREAM);
    const { remote, branch, tracking } = tracked;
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

/** The remote the checked-out branch tracks, the branch there and its remote-tracking ref; undefined when it tracks none. */
export async function trackedRemote({ git, read }: Pick<Commands, "git" | "read">): Promise<{ readonly remote: string; readonly branch: string; readonly tracking: string } | undefined> {
  const head = await git(["symbolic-ref", "--quiet", "HEAD"]);
  if (head.code !== 0) return undefined;
  const format = "%(upstream:remotename)%0a%(upstream:remoteref)%0a%(upstream)";
  const [remote = "", branch = "", tracking = ""] = (await read(["for-each-ref", `--format=${format}`, head.stdout.trim()])).split("\n");
  // The remote "." is this clone itself.
  return remote === "" || remote === "." || branch === "" || tracking === "" ? undefined : { remote, branch, tracking };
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
    for (const held of heldAbove) if (installed !== undefined && (await isRelease(deps, commands, held, installed))) return { kind: "none" };
    return await check(deps, commands, { candidate, head, upstream, installed, firstTrust: options.firstTrust === true });
  } catch (error) {
    if (error instanceof Refused && candidate !== undefined) return { kind: "refused", tag: candidate.tag, code: error.code, reason: error.message };
    if (error instanceof Unavailable) return { kind: "unavailable", code: error.code, reason: error.message };
    throw error;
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
    const { signer, commit } = await signedCommit(deps, commands, { tag, object }, keys, "main's");
    if (!(await isAncestor(git, commit, main))) throw new Refused("its commit is not on main");
    if (commit !== head) throw new NotCheckedOut("its commit is not the one checked out");
    await requireVersion(commands, commit, tag.slice(1));
    return { kind: "valid", tag, object, commit, principal: signer.principal, fingerprint: signer.fingerprint };
  } catch (error) {
    if (error instanceof Refused) return { kind: "refused", reason: error.message, ...(error instanceof NotCheckedOut ? { notCheckedOut: true as const } : {}) };
    if (error instanceof Unavailable) return { kind: "unavailable", reason: error.message };
    throw error;
  }
}

export interface LastRelease {
  /** The commit the tracked branch points at, which lists the keys and which the release was looked for on. */
  readonly upstream: string;
  /** The highest valid release; absent when no tag is one. */
  readonly release?: { readonly tag: string; readonly commit: string; /** The time in the signed tag, in ms. */ readonly taggedAt: number };
  /** The clone's highest tag with a release name, valid or not, and whether the remote has a tag of that name; absent when no tag has one. */
  readonly highest?: { readonly tag: string; readonly onRemote: boolean };
  /** The remote's tags with a release name that are higher than `release`, or all of them without one. None of them is valid; `object` is the id the remote has for it. */
  readonly passedOver: ReadonlyArray<{ readonly tag: string; readonly object: string }>;
}

/**
 * The highest release tag that is valid now: on the remote under the same name
 * and id, signed by a key that the tracked branch's commit lists, on that
 * branch, and with its version in package.json. A tag that fails a check is
 * passed over for the next lower one. Call it after a fetch: it lists the
 * remote's tags and fetches nothing. Throws Unavailable when a check cannot be
 * made, so that never reads as "no release".
 */
export async function lastRelease(deps: ReleaseDeps): Promise<LastRelease> {
  const commands = commandsFor(deps);
  const { git, read } = commands;
  await requireTools(commands);
  const upstream = await upstreamCommit(commands);
  await requireFullHistory(commands);
  const keys = await signersAt(deps, commands, upstream, "installed-signers");
  if (keys === undefined) throw new Unavailable(`the tracked branch has no ${SIGNERS_FILE}`, "installed-signers");
  const tracked = await trackedRemote(commands);
  if (tracked === undefined) throw new Unavailable(NO_UPSTREAM, "no-upstream");
  const onRemote = new Set((await read(["ls-remote", "--tags", "--refs", "--", tracked.remote])).split("\n"));
  const remoteTags = releasesIn([...onRemote]);
  const tags = await releaseTags(commands);
  const top = tags[0]?.tag;
  const found = { upstream, ...(top !== undefined ? { highest: { tag: top, onRemote: [...onRemote].some((line) => line.endsWith(`\trefs/tags/${top}`)) } } : {}) };
  for (const { tag, object } of tags) {
    if (!onRemote.has(`${object}\trefs/tags/${tag}`)) continue;
    try {
      const { commit, taggedAt } = await signedCommit(deps, commands, { tag, object }, keys, "the tracked branch's");
      if (!(await isAncestor(git, commit, upstream))) continue;
      await requireVersion(commands, commit, tag.slice(1));
      if (taggedAt === undefined) throw new Refused("its signed tag has no time");
      return { ...found, release: { tag, commit, taggedAt }, passedOver: remoteTags.filter((other) => isHigherRelease(other.tag, tag)) };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
    }
  }
  return { ...found, passedOver: remoteTags };
}

/** Whether release `tag` has a higher version than release `than`. */
export function isHigherRelease(tag: string, than: string): boolean {
  return compareVersions(versionOf(tag) ?? [], versionOf(than) ?? []) > 0;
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
/** A line of `git for-each-ref` as `releaseTags` asks for it, or of `git ls-remote`. */
const TAG_REF = /^([0-9a-f]+)[ \t]refs\/tags\/(.+)$/;

interface SplitTags {
  /** The highest release tag that HEAD does not already hold. A tag that leads to no commit counts. */
  readonly newest?: Candidate;
  /** The higher ones, highest first: HEAD holds their commits. */
  readonly heldAbove: readonly Candidate[];
}

/** The numbers of a release name; undefined for any other text. */
export function versionOf(tag: string): readonly bigint[] | undefined {
  return RELEASE_NAME.exec(tag)?.slice(1).map(BigInt);
}

/** The clone's tags with a release name, highest first, checked for nothing else. */
async function releaseTags({ read }: Commands): Promise<ReadonlyArray<{ readonly tag: string; readonly object: string }>> {
  return releasesIn((await read(["for-each-ref", "--format=%(objectname) %(refname)", "refs/tags"])).split("\n"));
}

/** The tags with a release name in lines of an id and a ref, highest first. */
function releasesIn(lines: readonly string[]): ReadonlyArray<{ readonly tag: string; readonly object: string }> {
  const releases = lines.flatMap((line) => {
    const [, object = "", tag = ""] = TAG_REF.exec(line) ?? [];
    const version = versionOf(tag);
    return version === undefined ? [] : [{ object, tag, version }];
  });
  return releases.sort((a, b) => compareVersions(b.version, a.version)).map(({ object, tag }) => ({ object, tag }));
}

async function splitTags(commands: Commands, head: string): Promise<SplitTags> {
  const { git } = commands;
  const heldAbove: Candidate[] = [];
  for (const { object, tag } of await releaseTags(commands)) {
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
async function isRelease(deps: ReleaseDeps, commands: Commands, held: Candidate, installed: readonly SignerEntry[]): Promise<boolean> {
  try {
    await signedCommit(deps, commands, held, installed, INSTALLED);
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
  const { signer, commit } = await signedCommit(deps, commands, candidate, keys, installed !== undefined ? INSTALLED : "its own");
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
  deps: ReleaseDeps,
  commands: Commands,
  { tag, object }: Candidate,
  keys: readonly SignerEntry[],
  whose: string,
): Promise<{ readonly signer: SignerKey; readonly commit: string; readonly taggedAt?: number }> {
  const { read } = commands;
  if ((await read(["cat-file", "-t", object])).trim() !== "tag") throw new Refused("it is a lightweight tag, which carries no signature");
  const content = await read(["cat-file", "tag", object]);
  const signer = await verifySignature(deps, commands, { object, content, keys, whose });
  const commit = taggedCommit(content, tag);
  const header = content.split("\n\n", 1)[0]?.split("\n") ?? [];
  const seconds = /^tagger .*> (\d{1,12}) [+-]\d{4}$/.exec(header.find((line) => line.startsWith("tagger ")) ?? "")?.[1];
  return { signer, commit, ...(seconds !== undefined ? { taggedAt: Number(seconds) * 1000 } : {}) };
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
async function verifySignature({ stateDir }: ReleaseDeps, { git }: Commands, { object, content, keys, whose }: Signature): Promise<SignerKey> {
  const result = await withSignersFile(stateDir, keys, (file) =>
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
 * Runs `use` with a file that holds exactly `keys`, in a folder of its own
 * in Klyro's state folder that only the owner can open. It is written from the
 * keys read, not copied, so ssh-keygen cannot read a line another way.
 */
async function withSignersFile<T>(stateDir: string, keys: readonly SignerEntry[], use: (file: string) => Promise<T>): Promise<T> {
  const cannot = (error: unknown): never => {
    throw new Unavailable(`could not write the signers file to check against: ${(error as Error).message}`, "temp-file");
  };
  return withRunFolder(stateDir, "release", async (dir) => {
    const file = join(dir, "allowed_signers");
    await writeFile(file, keys.map((key) => `${key.principal} namespaces="git" ${key.type} ${key.base64}\n`).join(""), { mode: 0o600 }).catch(cannot);
    return use(file);
  }).catch((error: unknown) => {
    if (error instanceof RunFolderError) return cannot(error);
    throw error;
  });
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
