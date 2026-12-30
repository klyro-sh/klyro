import { z } from "zod";
import { CHANGE_TYPES, type RawChange } from "./changelog.js";
import type { After } from "./clock.js";
import type { CiJob, CodeHost, PushRun } from "./codehost/codehost.js";
import { COMMIT_ID } from "./patterns.js";
import { MACOS_JOB } from "./pipeline/macos-rerun.js";
import { isHigherRelease, type LastRelease, SIGNERS_FILE, versionOf } from "./release.js";
import { type Commands, commandsFor, readSmallBlobs, readWith, type ReleaseDeps, Unavailable } from "./release-git.js";
import { shown } from "./shown.js";
import { UBUNTU_JOB } from "./tracks/failure-report.js";
import type { NeedRelease } from "./web/shared.js";

/**
 * What the release that is due would bring, which version to use and which
 * commit to tag (SPEC.md "The release reminder"), for the record and the Inbox
 * item of release-reminder.ts. Everything read is untrusted: a version, a tag
 * and a commit id must have their exact form, the text of an entry is escaped
 * and cut before it is recorded, and names, conclusions and errors from GitHub
 * are only compared.
 */

/** The most entries the record holds; the others are counted. */
const MAX_LISTED = 20;
const MAX_VERSION = 64;
/** A larger package.json counts as one without a version, and its content is not read. */
export const MAX_PACKAGE_BYTES = 1024 * 1024;
const FIRST_VERSION = "0.1.0";
/** Stands in place of the text of an entry that cannot be read. */
const UNREADABLE = "This changelog entry cannot be read.";

/** Whom a change is credited to: its pull request, or a direct push's short commit id. */
export const CREDIT = /^(?:#[1-9]\d{0,15}|[0-9a-f]{7})$/;

/** Whether a text is the name of a release without its `v`, and no longer than the record holds. */
export const isVersion = (text: string): boolean => text.length <= MAX_VERSION && versionOf(`v${text}`) !== undefined;
const version = z.string().refine(isVersion);
const releaseTag = z
  .string()
  .max(MAX_VERSION + 1)
  .refine((tag) => versionOf(tag) !== undefined);

/** The branch a release is cut from; CI on a commit counts only when a push to it started the run. */
export const BRANCH = "main";
/** Only the newest commits of the branch are looked at for one to tag. */
const MAX_COMMITS = 20;
/** Of so many CI runs one step reads the jobs. */
const MAX_JOB_READS = 5;
/** How long one step waits for GitHub in all, sign-in included. */
const GITHUB_LIMIT_MS = 60_000;

const jobState = z.enum(["passed", "failed", "did-not-run", "running"]);
type JobState = z.infer<typeof jobState>;
const commitId = z.string().regex(COMMIT_ID);

/** The commit to tag, or why there is none. */
const toTagSchema = z.discriminatedUnion("found", [
  z.strictObject({
    found: z.literal("commit"),
    commit: commitId,
    /** How many commits of the branch came after it, and whether one of them added a security fix. */
    later: z.number().int().min(0).max(MAX_COMMITS - 1),
    laterSecurity: z.boolean(),
    /** A tag that may be a release some install runs is newer than the last valid release, so no command shows. */
    newerTag: z.boolean(),
  }),
  z.strictObject({
    found: z.literal("none"),
    /** The newest commit of the branch, and its two full checks. */
    commit: commitId,
    ubuntu: jobState,
    macos: jobState,
    /** Why its CI is not green although both passed: what another job did. */
    other: z.enum(["failed", "running"]).optional(),
    /** A limit ended the search, so an older commit may be one to tag. */
    limited: z.boolean(),
  }),
  z.strictObject({ found: z.literal("unread") }),
]);
type ToTag = z.infer<typeof toTagSchema>;

/** The pull request that sets the version (release-pull.ts), or why there is none. */
export const versionPullSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("open"), number: z.number().int().positive(), version, draft: z.boolean() }),
  /** A branch with the name Klyro would use is there, without an open pull request of Klyro's. */
  z.strictObject({ state: z.literal("branch") }),
  z.strictObject({ state: z.literal("not-prepared"), cause: z.enum(["github", "files"]) }),
]);
export type VersionPull = z.infer<typeof versionPullSchema>;

/** The details as `release-reminder.json` holds them. */
export const releaseDetailsSchema = z.strictObject({
  version,
  /** The tracked branch's package.json has that version already. */
  onMain: z.boolean(),
  /** The highest release tag of the clone, when the remote has no tag of that name. */
  notOnRemote: releaseTag.optional(),
  /** Security fixes first, then newest first. */
  entries: z
    .array(
      z.strictObject({
        type: z.enum(CHANGE_TYPES),
        security: z.boolean(),
        by: z.string().regex(CREDIT),
        // Holds the limit too: `shown` changes a text that is longer or not escaped.
        text: z.string().refine((text) => shown(text) === text),
      }),
    )
    .max(MAX_LISTED),
  /** How many entries are not among them. */
  more: z.number().int().min(0),
  /** Absent while the branch lacks the version, and when it could not be worked out. One that does not parse is dropped alone. */
  toTag: toTagSchema.optional().catch(undefined),
  /** Absent once the branch has the version, and while `releaseReminder.versionPullRequest` is off. One that does not parse is dropped alone. */
  versionPull: versionPullSchema.optional().catch(undefined),
});
export type ReleaseDetails = z.infer<typeof releaseDetailsSchema>;

/** A changelog entry that a commit of the range added. */
export interface AddedEntry {
  readonly path: string;
  /** Its commit, as `CREDIT` says. */
  readonly by: string;
  /** The full id of that commit. */
  readonly commit: string;
  /** Absent for an entry that is too large or that `readEntry` refuses. */
  readonly change?: RawChange;
}

/** How CI on the branch is read. */
export interface CiSource {
  /** `owner/repo`. */
  readonly repo: string;
  /** Signs in and gives the code host of the repository. */
  readonly host: () => Promise<Pick<CodeHost, "pushRuns" | "runJobs">>;
  readonly after: After;
}

/** The details, from the entries added since the last release, newest first, and what of the commit to tag could not be read. Throws when git fails or a limit does not hold, but not for the commit to tag. */
export async function releaseDetails(deps: ReleaseDeps, last: LastRelease, added: readonly AddedEntry[], ci: CiSource): Promise<{ readonly details: ReleaseDetails; readonly problem?: string | undefined }> {
  const { upstream, highest } = last;
  if (highest !== undefined) releaseTag.parse(highest.tag);
  const entries = oncePerPath(added);
  const listed = [...entries.filter((entry) => entry.security), ...entries.filter((entry) => !entry.security)].slice(0, MAX_LISTED);
  const chosen = await versionOnBranch(commandsFor(deps), upstream);
  const onMain = chosen !== undefined && isVersion(chosen) && (highest === undefined || isHigherRelease(`v${chosen}`, highest.tag));
  const details = releaseDetailsSchema.parse({
    version: onMain ? chosen : nextVersion(highest?.tag, entries),
    onMain,
    ...(highest !== undefined && !highest.onRemote ? { notOnRemote: highest.tag } : {}),
    entries: listed.map(({ by, security, change }) => ({ type: typeOf(change), security, by, text: change === undefined ? UNREADABLE : shown(oneLine(change.body)) })),
    more: entries.length - listed.length,
  });
  if (!onMain) return { details };
  try {
    const toTag = toTagSchema.parse(await commitToTag(deps, last, details.version, added, ci));
    return { details: { ...details, toTag }, ...(toTag.found === "unread" ? { problem: NOT_READ } : {}) };
  } catch (error) {
    return { details, problem: NOT_WORKED_OUT[error instanceof Unavailable || error instanceof z.ZodError ? "failed" : "bug"] };
  }
}

/** What the step's line says of the commit to tag. The error's own text goes nowhere. */
const NOT_READ = "GitHub could not be read, so the commit to tag is not known";
const NOT_WORKED_OUT = { failed: "the commit to tag could not be worked out", bug: "the commit to tag could not be worked out, by an error in Klyro" } as const;

/** The sign-in or a read of GitHub failed or took too long. It holds nothing of the error behind it, which is never shown. */
export class Unread extends Error {}

/** What `work` gives; any error of it is one of a read. */
export async function reading<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new Unread();
  }
}

/** The newest commit of the branch that can be tagged, or what stands against one. Throws when git fails. */
async function commitToTag(deps: ReleaseDeps, last: LastRelease, version: string, added: readonly AddedEntry[], ci: CiSource): Promise<ToTag> {
  // One more than is looked at, to know whether the limit ended the search.
  const newest = await newestCommits(deps, last, version, MAX_COMMITS + 1);
  const search: Search = {
    commits: newest.filter(({ fits }, i) => fits && i < MAX_COMMITS).map(({ commit }) => commit),
    head: last.upstream,
    beyond: newest[MAX_COMMITS]?.fits === true,
  };
  let found: ToTag | string;
  try {
    found = await withinLimit(ci.after, (signal) => greenCommit(ci, search, signal));
  } catch (error) {
    if (error instanceof Unread) return { found: "unread" };
    throw error;
  }
  if (typeof found !== "string") return found;
  const later = newest.slice(0, newest.findIndex(({ commit }) => commit === found)).map(({ commit }) => commit);
  return {
    found: "commit",
    commit: found,
    later: later.length,
    laterSecurity: added.some(({ commit, change }) => change?.security === true && later.includes(commit)),
    newerTag: await newerTagOnBranch(deps, last),
  };
}

/**
 * Whether the remote has a release tag, newer than the last valid release, whose
 * commit is on the branch: an install may run it, and checks the next release
 * with its signers file. One that the clone does not hold under the same id
 * counts too, until a fetch brings it. One that leads to no commit does not.
 */
async function newerTagOnBranch(deps: ReleaseDeps, { upstream, passedOver }: LastRelease): Promise<boolean> {
  if (passedOver.length === 0) return false;
  const { read } = commandsFor(deps);
  const tags = async (...options: string[]) => new Set((await read(["for-each-ref", ...options, "--format=%(objectname) %(refname)", "refs/tags"])).split("\n"));
  const [held, onBranch] = [await tags(), await tags(`--merged=${upstream}`)];
  return passedOver.some(({ tag, object }) => {
    const line = `${object} refs/tags/${tag}`;
    return !held.has(line) || onBranch.has(line);
  });
}

interface BranchCommit {
  readonly commit: string;
  /** It descends from the last release, when there is one, and its package.json has the version. */
  readonly fits: boolean;
}

/** The newest `count` first-parent commits of the branch, newest first, with at most five processes, however many there are. */
async function newestCommits(deps: ReleaseDeps, { upstream, release }: LastRelease, version: string, count: number): Promise<BranchCommit[]> {
  const { read } = commandsFor(deps);
  const listed = await read(["log", "--first-parent", `--max-count=${count}`, "--no-show-signature", "--no-color", "--format=%H %T", upstream]);
  const commits = listed.trimEnd().split("\n").map((line) => {
    const [commit = "", tree = ""] = line.split(" ");
    if (!COMMIT_ID.test(commit) || !COMMIT_ID.test(tree)) throw new Unavailable("git log did not list the commits of the branch");
    return { commit, tree };
  });
  const following = release === undefined ? undefined : new Set((await read(["rev-list", "--ancestry-path", `${release.commit}..${upstream}`])).split("\n"));
  const blobs = await packageBlobs(deps, commits.map(({ tree }) => tree));
  const texts = await readSmallBlobs(deps, [...new Set(blobs.values())], MAX_PACKAGE_BYTES, "package.json");
  const having = new Set([...texts].filter(([, text]) => versionIn(text) === version).map(([blob]) => blob));
  return commits.map(({ commit, tree }) => ({ commit, fits: following?.has(commit) !== false && having.has(blobs.get(tree) ?? "") }));
}

/** The empty tree, by the length of the ids of a repository: git knows it without an object. */
const EMPTY_TREES: Readonly<Record<number, string>> = {
  40: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  64: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

/** The blob of package.json in each tree where it is a regular file. */
async function packageBlobs(deps: ReleaseDeps, trees: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const pairs = trees.map((tree) => `${EMPTY_TREES[tree.length] ?? ""} ${tree}`);
  const found = new Map<string, string>();
  let tree = "";
  for (const line of (await readWith(deps, pairs, ["diff-tree", "--stdin", "--raw", "--no-abbrev", "--no-renames", "--no-color", "--", "package.json"])).split("\n")) {
    // The two trees of a pair, and then the file that the second one adds.
    tree = /^[0-9a-f]+ ([0-9a-f]+)$/.exec(line)?.[1] ?? tree;
    const blob = /^:0{6} 100\d{3} 0+ ([0-9a-f]+) A\tpackage\.json$/.exec(line)?.[1];
    if (blob !== undefined) found.set(tree, blob);
  }
  return found;
}

/** Ends `work` after the limit, whether or not the open call has ended, and aborts its signal. */
export async function withinLimit<T>(after: After, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = new AbortController();
  let cancel = (): void => {};
  const late = new Promise<never>((_, reject) => {
    cancel = after(GITHUB_LIMIT_MS, () => {
      reject(new Unread());
      limit.abort();
    });
  });
  try {
    return await Promise.race([late, work(limit.signal)]);
  } finally {
    cancel();
  }
}

interface Search {
  /** The commits that fit, newest first. */
  readonly commits: readonly string[];
  /** The newest commit of the branch. */
  readonly head: string;
  /** The first commit that is not looked at fits too. */
  readonly beyond: boolean;
}

/** The newest commit whose CI is green, or what CI says of the head. Throws when GitHub cannot be read. */
async function greenCommit({ repo, host }: CiSource, { commits, head, beyond }: Search, signal: AbortSignal): Promise<ToTag | string> {
  const { pushRuns, runJobs } = await reading(async () => {
    const reads = await host();
    return { pushRuns: reads.pushRuns?.bind(reads), runJobs: reads.runJobs?.bind(reads) };
  });
  if (pushRuns === undefined || runJobs === undefined) throw new Unread();
  signal.throwIfAborted();
  const newestRun = new Map<string, PushRun>();
  for (const run of await reading(() => pushRuns(repo, BRANCH, signal))) {
    if (run.runNumber > (newestRun.get(run.headSha)?.runNumber ?? -1)) newestRun.set(run.headSha, run);
  }
  let left = MAX_JOB_READS;
  let limited = beyond;
  let headJobs: readonly CiJob[] = [];
  for (const commit of commits) {
    const run = newestRun.get(commit);
    if (run === undefined || (commit !== head && !succeeded(run))) continue;
    if (left === 0) {
      limited = true;
      break;
    }
    left -= 1;
    signal.throwIfAborted();
    const jobs = await reading(() => runJobs(repo, run.id, signal));
    if (succeeded(run) && [UBUNTU_JOB, MACOS_JOB].every((name) => stateOf(name, jobs, run) === "passed")) return commit;
    if (commit === head) headJobs = jobs;
  }
  const run = newestRun.get(head);
  const [ubuntu, macos] = [stateOf(UBUNTU_JOB, headJobs, run), stateOf(MACOS_JOB, headJobs, run)];
  const other = ubuntu === "passed" && macos === "passed" ? { other: run?.status === "completed" ? ("failed" as const) : ("running" as const) } : {};
  return { found: "none", commit: head, ubuntu, macos, ...other, limited };
}

const succeeded = ({ status, conclusion }: Pick<PushRun, "status" | "conclusion">): boolean => status === "completed" && conclusion === "success";

/** The state of the job `name` of a run. Of several with that name, one that did not pass counts. */
function stateOf(name: string, jobs: readonly CiJob[], run: PushRun | undefined): JobState {
  const named = jobs.filter((job) => job.name === name);
  const job = named.find((one) => !succeeded(one)) ?? named[0];
  if (job === undefined) return run === undefined || run.status === "completed" ? "did-not-run" : "running";
  if (job.status !== "completed") return "running";
  if (job.conclusion === "success") return "passed";
  return job.conclusion === "skipped" ? "did-not-run" : "failed";
}

interface Entry extends AddedEntry {
  /** One of the adds of its path had the marker. */
  readonly security: boolean;
}

/** Each path once, as its newest commit added it. */
function oncePerPath(added: readonly AddedEntry[]): Entry[] {
  const byPath = new Map<string, Entry>();
  for (const entry of added) {
    const newer = byPath.get(entry.path);
    byPath.set(entry.path, { ...(newer ?? entry), security: newer?.security === true || entry.change?.security === true });
  }
  return [...byPath.values()];
}

const typeOf = (change: RawChange | undefined): RawChange["type"] => change?.type ?? "change";

/** An entry's text on one line, as `parseChange` gives it, but in time linear in its length. */
function oneLine(body: string): string {
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ");
}

/** The number after the highest taken one. Never a higher major number: that is the owner's choice, in package.json. */
function nextVersion(highest: string | undefined, entries: readonly Entry[]): string {
  if (highest === undefined) return FIRST_VERSION;
  const [major = 0n, minor = 0n, patch = 0n] = versionOf(highest) ?? [];
  return entries.some(({ change }) => typeOf(change) !== "fix") ? `${major}.${minor + 1n}.0` : `${major}.${minor}.${patch + 1n}`;
}

const packageVersion = z.object({ version: z.string() });

/** The version text in the commit's package.json; undefined when that file is missing, no regular file, too large, no JSON or without one. */
async function versionOnBranch({ read }: Commands, commit: string): Promise<string | undefined> {
  const listed = await read(["ls-tree", "--full-tree", "--long", "-z", commit, "--", "package.json"]);
  const [, blob, size] = /^100\d{3} blob ([0-9a-f]+) +(\d+)\t/.exec(listed) ?? [];
  if (blob === undefined || Number(size) > MAX_PACKAGE_BYTES) return undefined;
  return versionIn(await read(["cat-file", "blob", blob]));
}

function versionIn(text: string): string | undefined {
  try {
    return packageVersion.safeParse(JSON.parse(text)).data?.version;
  } catch {
    return undefined;
  }
}

/** The details as the Inbox item gives them. `release` is the tag of the last valid release, when there is one. */
export function releaseNeedDetails({ version, onMain, notOnRemote, entries, more, toTag, versionPull }: ReleaseDetails, release: string | undefined): NeedRelease {
  const commands = onMain && toTag?.found === "commit" && !toTag.newerTag ? tagCommands(version, toTag.commit, release) : undefined;
  return {
    version,
    sentences: [
      ...(onMain ? [`package.json on main has version ${version} already.`] : versionSentences(version, versionPull)),
      ...(notOnRemote !== undefined ? [`The tag ${notOnRemote} is in Klyro's clone and not on GitHub, and its number counts as used.`] : []),
      ...(onMain ? toTagSentences(toTag) : []),
      ...(commands !== undefined ? COMMAND_WORDS : []),
    ],
    ...(commands !== undefined ? { commands } : {}),
    sinceRelease: release !== undefined,
    entries,
    more,
  };
}

/** What still has to happen before the branch has the version, by what the last check found of Klyro's pull request for it. */
function versionSentences(version: string, pull: VersionPull | undefined): string[] {
  const first = `First set version ${version} in package.json on main, by a pull request.`;
  if (pull === undefined) return [first];
  if (pull.state === "branch") {
    return [first, `The branch version-${version} is on GitHub without an open pull request of yours into main: delete it so that Klyro makes a new one, or look at what it holds and open one from it.`];
  }
  if (pull.state === "not-prepared") {
    return [
      first,
      pull.cause === "github"
        ? "GitHub could not be read or did not confirm the pull request for it, and the next check looks again."
        : "Klyro cannot set the version in the files of this commit, so it has to be set by hand.",
    ];
  }
  if (pull.version !== version) return [first, `Pull request #${pull.number} is open for version ${pull.version}, and Klyro prepares one for ${version} once it is closed.`];
  return [
    `Pull request #${pull.number} is the one for version ${version} and still has to merge: look at its files, and merge it on GitHub once its review and checks pass.`,
    ...(pull.draft ? ["It is a draft, so mark it ready for review first."] : []),
  ];
}

/** What the owner must know before running the commands. */
const COMMAND_WORDS = [
  "Run the commands in a clone of your own, not in the one Klyro runs from.",
  "Use the path of your own public key in place of $HOME/.ssh/release.pub.",
  "Only your key can sign, so Klyro cannot run them.",
  "Do not push the tag when a check differs from what docs/releasing.md says.",
];

/**
 * The commands of docs/releasing.md with these values, which
 * test/release-steps.test.ts holds equal to it; undefined when a value lacks
 * its exact form, since the owner runs them in a shell. No comment stands in
 * them: zsh does not take one at its prompt.
 */
function tagCommands(version: string, commit: string, release: string | undefined): NeedRelease["commands"] {
  const tag = `v${version}`;
  if (versionOf(tag) === undefined || !COMMIT_ID.test(commit) || (release !== undefined && versionOf(release) === undefined)) return undefined;
  return [
    { title: "Get main", command: "git fetch origin main" },
    { title: "Sign the tag", command: `git -c gpg.format=ssh -c user.signingkey="$HOME/.ssh/release.pub" \\\n  tag -s ${tag} -m 'Klyro ${tag}' ${commit}` },
    {
      title: "Check the tag",
      command: [
        'signers="$(mktemp)"',
        // An install checks the tag with the file of the release it runs.
        `git show ${release ?? tag}:${SIGNERS_FILE} > "$signers"`,
        `git -c gpg.ssh.allowedSignersFile="$signers" verify-tag ${tag}`,
        `git cat-file tag ${tag} | head -4`,
        `git merge-base --is-ancestor ${tag} origin/main && echo 'on main'`,
        ...(release !== undefined ? [`git merge-base --is-ancestor ${release} ${tag} && echo 'follows ${release}'`] : []),
        'rm "$signers"',
      ].join("\n"),
    },
    { title: "Push that one tag", command: `git push origin refs/tags/${tag}` },
  ];
}

const STATE_WORDS: Readonly<Record<JobState, string>> = { passed: "passed", failed: "failed", "did-not-run": "did not run", running: "is still running" };
const OTHER_WORDS = { failed: "Another CI job failed there.", running: "Another CI job is still running there." } as const;

function toTagSentences(toTag: ToTag | undefined): string[] {
  if (toTag === undefined) return ["The commit to tag is not known yet."];
  const short = "commit" in toTag ? toTag.commit.slice(0, 7) : "";
  switch (toTag.found) {
    case "unread":
      return ["GitHub could not be read, so the commit to tag is not known."];
    case "none":
      return [
        toTag.limited ? "Only the newest commits were looked at, so an older one may be one to tag." : "No commit on main can be tagged now.",
        `On ${short}, the newest commit on main, the full check on Ubuntu ${STATE_WORDS[toTag.ubuntu]} and the one on macOS ${STATE_WORDS[toTag.macos]}.`,
        ...(toTag.other !== undefined ? [OTHER_WORDS[toTag.other]] : []),
      ];
    case "commit": {
      const { later, laterSecurity, newerTag } = toTag;
      return [
        `The commit to tag is ${short}.`,
        ...(later > 0 ? [`${later} later ${later === 1 ? "change is" : "changes are"} not in it.`] : []),
        ...(laterSecurity ? [`${later === 1 ? "It adds" : "They add"} a security fix.`] : []),
        ...(newerTag ? ["A newer tag on GitHub does not pass the release check now, for example because its key is not listed now, so no commands show here. docs/releasing.md has the steps."] : []),
      ];
    }
  }
}
