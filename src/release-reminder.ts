import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { CHANGES_DIR, isEntryFile, prNumber, type RawChange, readEntry } from "./changelog.js";
import { type After, type Clock, DAY } from "./clock.js";
import { type CodeHosts, codeHostForRepo, repoAccessForRepo } from "./codehost/registry.js";
import type { KlyroConfig } from "./config.js";
import { writeFileAtomic } from "./fsutil.js";
import { withLock } from "./lock.js";
import { COMMIT_ID, REPO_NAME } from "./patterns.js";
import { Refusal } from "./refusal.js";
import { fetchReleaseTags, isHigherRelease, lastRelease, type LastRelease, trackedRemote } from "./release.js";
import { commandsFor, NO_UPSTREAM, quoted, readSmallBlobs, type ReleaseDeps, Unavailable } from "./release-git.js";
import { versionPull } from "./release-pull.js";
import { type AddedEntry, BRANCH, CREDIT, type ReleaseDetails, releaseDetails, releaseDetailsSchema, releaseNeedDetails } from "./release-steps.js";
import { isClone } from "./update-survey.js";
import { type IsAlive, updateRunning } from "./updates.js";
import type { NeedRelease } from "./web/shared.js";
import { NOT_NOW_DAYS } from "./web/shared-actions.js";

/**
 * Reminds the owner that a release is due (SPEC.md "The release reminder"): the
 * daily job's check, its record in `<state>/release-reminder.json`, and the
 * owner's "Not now". Code only, no model. Everything fetched is untrusted: why
 * a release is due goes by an entry's marker alone, and of a commit only a pull
 * request number or its id goes on to the record and the Inbox. What the
 * release would bring is worked out in release-steps.ts, and the pull request
 * that sets its version, which the owner has to turn on, is release-pull.ts's.
 */

/** The most security fixes the item names. */
const NAMED_FIXES = 5;
/** An entry is a line or two: a larger file counts as one that cannot be read, and git does not give its content. */
const MAX_ENTRY_BYTES = 64 * 1024;
/** How often the check looks again at a "Not now" that came while git ran, before it gives up. */
const MAX_LOOKS = 5;
/** The lock is held only to read and write one small file. */
const LOCK = { waitMs: 10_000, retryMs: 50 } as const;

const time = z.iso.datetime();
const sha = z.string().regex(COMMIT_ID);
const count = z.number().int().min(0);

const recordSchema = z.strictObject({
  version: z.literal(1),
  repo: z.string().regex(REPO_NAME),
  /** The tracked branch's commit the last check judged. */
  commit: sha,
  /** The last valid release, when there is one. */
  release: z.strictObject({ tag: z.string().regex(/^v\d+\.\d+\.\d+$/), at: time }).optional(),
  /** Present while a release is due. */
  due: z
    .strictObject({
      since: time,
      why: z.enum(["no-release", "security", "days"]),
      /** The changes since the last release; absent without one. */
      changes: count.optional(),
      /** The security fixes to name, newest first: `#12`, or a direct push's short commit id. */
      fixes: z.array(z.string().regex(CREDIT)),
      /** What the release would bring; absent when that could not be worked out. Details that do not parse are dropped alone. */
      details: releaseDetailsSchema.optional().catch(undefined),
    })
    .optional(),
  /** The owner's last "Not now", and the commit it was given for. `ended`: a security fix came after it, so it hides nothing. */
  notNow: z.strictObject({ commit: sha, at: time, ended: z.literal(true).optional() }).optional(),
});
type ReminderRecord = z.infer<typeof recordSchema>;
type NotNow = NonNullable<ReminderRecord["notNow"]>;

export type ReminderSettings = KlyroConfig["releaseReminder"];

export function releaseReminderFile(stateDir: string): string {
  return join(stateDir, "release-reminder.json");
}

/** The record; a file that is missing or cannot be read counts as none. */
async function readRecord(stateDir: string): Promise<ReminderRecord | undefined> {
  try {
    const parsed = recordSchema.safeParse(JSON.parse(await readFile(releaseReminderFile(stateDir), "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the record again under its lock and writes what `change` makes of it. */
async function changeRecord(stateDir: string, clock: Clock, change: (record: ReminderRecord | undefined) => ReminderRecord | undefined): Promise<ReminderRecord | undefined> {
  return withLock(join(stateDir, "release-reminder.lock"), { clock, ...LOCK }, async () => {
    const next = change(await readRecord(stateDir));
    if (next !== undefined) await writeFileAtomic(releaseReminderFile(stateDir), `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
}

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function hides(notNow: NotNow | undefined, now: number): boolean {
  return notNow !== undefined && notNow.ended !== true && now < Date.parse(notNow.at) + NOT_NOW_DAYS * DAY;
}

// ---- The daily check ----

export interface ReminderDeps extends ReleaseDeps {
  readonly clock: Clock;
  readonly settings: ReminderSettings;
  /** Which code host holds the repository, for the check of the remote's URL. */
  readonly providers: KlyroConfig["providers"];
  /** The owner's sign-in, asked for only when CI on the branch is read, or for the pull request that sets the version. */
  readonly signIn: () => Promise<CodeHosts>;
  /** The timer of the time limit on GitHub. */
  readonly after: After;
  readonly alive?: IsAlive;
}

/**
 * The step of the daily job: fetches, judges whether a release is due and
 * records it. The line to print. It throws, and changes nothing, when the
 * check cannot be made, so a failure never reads as "nothing is due".
 */
export async function checkReleaseReminder(deps: ReminderDeps): Promise<string> {
  const { repo } = deps.settings;
  if (repo === null) return "release reminder: off (releaseReminder.repo is not set)";
  // Two fetches at once can fail on git's ref locks.
  if (await updateRunning(deps.stateDir, deps.alive)) return "release reminder: not checked, since an update is running";
  try {
    return `release reminder: ${await check(deps, repo)}`;
  } catch (error) {
    if (error instanceof Unavailable) throw new Error(`release reminder: ${error.message}`, { cause: error });
    throw error;
  }
}

async function check(deps: ReminderDeps, repo: string): Promise<string> {
  const { stateDir, clock } = deps;
  if (!(await isClone(deps))) throw new Unavailable("the folder Klyro runs from is not a git clone of its own");
  const branch = await requireRemote(deps, repo);
  const fetched = await fetchReleaseTags(deps);
  if (!fetched.fetched) throw new Unavailable(fetched.reason);
  const last = await lastRelease(deps);
  const sinceRelease = last.release === undefined ? undefined : await changesSince(deps, last.release.commit, last.upstream);
  // One time for both, so that a release is never due without its details having been tried.
  const now = deps.clock.now();
  const why = whyDue(last, sinceRelease, now, deps.settings.afterDays);
  const found: Found = why === undefined ? {} : await detailsOf(deps, repo, last, sinceRelease);
  const { details, problem } = branch === `refs/heads/${BRANCH}` ? await withVersionPull(deps, repo, last.upstream, now, found) : found;

  // git never runs under the lock. A "Not now" given meanwhile is looked at again.
  for (let look = 0; look < MAX_LOOKS; look += 1) {
    const before = ownRecord(await readRecord(stateDir), repo)?.notNow;
    const after = before === undefined ? undefined : await fixesAfter(deps, before.commit, last.upstream);
    let overtaken = false;
    const record = await changeRecord(stateDir, clock, (read) => {
      const own = ownRecord(read, repo);
      overtaken = own?.notNow?.commit !== before?.commit || own?.notNow?.at !== before?.at;
      return overtaken ? undefined : judged({ own, repo, last, sinceRelease, after, now, why, details });
    });
    if (!overtaken) return line(record, now, problem);
  }
  throw new Unavailable("its record kept changing; the next run checks again");
}

/** The record while it is about `repo`; one about another repository counts as none. */
function ownRecord(record: ReminderRecord | undefined, repo: string): ReminderRecord | undefined {
  return record !== undefined && sameRepo(record.repo, repo) ? record : undefined;
}

/** The branch on the remote that the checked-out branch tracks. Throws unless that remote is `repo`, so that nothing is fetched from another one. */
async function requireRemote(deps: ReminderDeps, repo: string): Promise<string> {
  const commands = commandsFor(deps);
  const tracked = await trackedRemote(commands);
  if (tracked === undefined) throw new Unavailable(NO_UPSTREAM, "no-upstream");
  const url = (await commands.read(["remote", "get-url", "--", tracked.remote])).split("\n")[0] ?? "";
  const found = repoAccessForRepo(deps.providers, repo).originRepo(url);
  if (found === undefined || !sameRepo(`${found.owner}/${found.repo}`, repo)) {
    throw new Unavailable(`the checked-out branch tracks the remote ${quoted(tracked.remote)}, which is not ${repo} (releaseReminder.repo)`);
  }
  return tracked.branch;
}

/** What the step's line says when the details could not be worked out: git or a limit failed, or, for any other error, Klyro itself did. */
const NO_DETAILS = { failed: "what it would bring could not be worked out", bug: "what it would bring could not be worked out, by an error in Klyro" } as const;

interface Found {
  readonly details?: ReleaseDetails;
  /** What could not be worked out, and what became of the pull request for the version, in fixed words. */
  readonly problem?: string | undefined;
}

/** What the release would bring, or why that could not be worked out, which changes nothing about why it is due and never fails the step. */
async function detailsOf(deps: ReminderDeps, repo: string, last: LastRelease, sinceRelease: Changes | undefined): Promise<Found> {
  try {
    return await releaseDetails(deps, last, sinceRelease?.added ?? (await addedEntries(deps, last.upstream)), sourceFor(deps, repo));
  } catch (error) {
    return { problem: NO_DETAILS[error instanceof Unavailable || error instanceof z.ZodError ? "failed" : "bug"] };
  }
}

/**
 * What was found, with the pull request that sets the version, while the owner
 * turned it on, the branch lacks the version, and no "Not now" hides the item:
 * GitHub is not asked otherwise. It changes nothing else and never throws.
 */
async function withVersionPull(deps: ReminderDeps, repo: string, commit: string, now: number, found: Found): Promise<Found> {
  const { details } = found;
  if (!deps.settings.versionPullRequest || details === undefined || details.onMain) return found;
  if (hides(ownRecord(await readRecord(deps.stateDir), repo)?.notNow, now)) return found;
  const { pull, said } = await versionPull(deps, commit, details.version, sourceFor(deps, repo));
  const told = [found.problem, said].filter((text) => text !== undefined);
  return { details: { ...details, ...(pull !== undefined ? { versionPull: pull } : {}) }, ...(told.length > 0 ? { problem: told.join("; ") } : {}) };
}

/** How GitHub is asked about `repo`, signed in only once it is. */
function sourceFor(deps: ReminderDeps, repo: string) {
  return { repo, after: deps.after, host: async () => codeHostForRepo(await deps.signIn(), deps.providers, repo) };
}

interface Changes {
  readonly count: number;
  /** The changelog entries they added, newest first. */
  readonly added: readonly AddedEntry[];
  readonly fixes: readonly string[];
}

async function changesSince(deps: ReleaseDeps, from: string, to: string): Promise<Changes> {
  const listed = (await commandsFor(deps).read(["rev-list", "--count", "--first-parent", `${from}..${to}`])).trim();
  if (!/^\d+$/.test(listed)) throw new Unavailable("git rev-list gave no count");
  const added = await addedEntries(deps, `${from}..${to}`);
  return { count: Number(listed), added, fixes: securityFixes(added) };
}

/** The security fixes added after `from`; undefined when `from` is not on the tracked branch (any more). */
async function fixesAfter(deps: ReleaseDeps, from: string, to: string): Promise<readonly string[] | undefined> {
  const { git } = commandsFor(deps);
  // A commit that left the branch may be gone from the clone too.
  if ((await git(["rev-parse", "--verify", "--quiet", `${from}^{commit}`])).code !== 0) return undefined;
  const args = ["merge-base", "--is-ancestor", from, to];
  const { code } = await git(args);
  if (code > 1) throw new Unavailable("git merge-base failed");
  return code === 0 ? securityFixes(await addedEntries(deps, `${from}..${to}`)) : undefined;
}

/** The commits that added an entry marked `security: true`, newest first, each by its pull request's number or its short id. */
function securityFixes(added: readonly AddedEntry[]): string[] {
  return [...new Set(added.filter(({ change }) => change?.security === true).map(({ by }) => by))];
}

/**
 * The changelog entries that the commits of `range` added, newest first, without the text of those that cannot be read. Three
 * processes at most, however many entries there are.
 */
async function addedEntries(deps: ReleaseDeps, range: string): Promise<AddedEntry[]> {
  const log = await commandsFor(deps).read([
    "log", "-z", "--root", "--first-parent", "--diff-merges=first-parent", "--diff-filter=A", "--no-renames", "--raw", "--no-abbrev", "--no-show-signature", "--no-color",
    "--format=%H%x1f%s", range, "--", `${CHANGES_DIR}/`,
  ]);
  const added = loggedEntries(log);
  if (added.length === 0) return [];
  const texts = await readSmallBlobs(deps, [...new Set(added.map((entry) => entry.blob))], MAX_ENTRY_BYTES, "changelog entry");
  const changes = new Map([...texts].map(([blob, text]) => [blob, readable(text)]));
  return added.map(({ path, by, commit, blob }) => {
    const change = changes.get(blob);
    return { path, by, commit, ...(change !== undefined ? { change } : {}) };
  });
}

/** Reads `git log -z --raw`. No commit message or path holds a NUL, so neither can pose as another part. */
function loggedEntries(log: string): Array<Omit<AddedEntry, "change"> & { readonly blob: string }> {
  const found: Array<Omit<AddedEntry, "change"> & { readonly blob: string }> = [];
  const parts = log.split("\0");
  let by = "";
  let inCommit = "";
  for (let i = 0; i < parts.length; i += 1) {
    const part = (parts[i] ?? "").replace(/^\n/, "");
    const change = /^:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]+) A$/.exec(part);
    if (change === null) {
      const [commit = "", subject = ""] = part.split("\x1f", 2);
      if (/^[0-9a-f]{40,64}$/.test(commit)) [by, inCommit] = [nameOf(commit, subject), commit];
      continue;
    }
    i += 1;
    // Only a regular file: a submodule's id is no object of this clone.
    const path = parts[i] ?? "";
    if (/^100/.test(change[1] ?? "") && isEntryFile(path)) found.push({ path, by, commit: inCommit, blob: change[2] ?? "" });
  }
  return found;
}

function nameOf(commit: string, subject: string): string {
  const pr = prNumber(subject);
  return pr !== undefined && Number.isSafeInteger(pr) && pr > 0 ? `#${pr}` : commit.slice(0, 7);
}

/** An entry, whatever the length of its text; undefined for one whose form `readEntry` refuses. */
function readable(source: string): RawChange | undefined {
  try {
    return readEntry(source);
  } catch {
    return undefined;
  }
}

interface Judgement {
  readonly own: ReminderRecord | undefined;
  readonly repo: string;
  readonly last: LastRelease;
  /** Absent without a valid release. */
  readonly sinceRelease: Changes | undefined;
  /** The security fixes after the last "Not now"; undefined without one, or when its commit left the branch. */
  readonly after: readonly string[] | undefined;
  readonly now: number;
  readonly why: Why | undefined;
  readonly details: ReleaseDetails | undefined;
}

type Why = NonNullable<ReminderRecord["due"]>["why"];

/** The record after a check. */
function judged({ own, repo, last, sinceRelease, after, now, why, details }: Judgement): ReminderRecord {
  const { release, upstream } = last;
  const isNew = release !== undefined && (own?.release === undefined || isHigherRelease(release.tag, own.release.tag));
  const kept = isNew || after === undefined ? undefined : own?.notNow;
  return {
    version: 1,
    repo,
    commit: upstream,
    ...(release !== undefined ? { release: { tag: release.tag, at: new Date(release.taggedAt).toISOString() } } : {}),
    ...(why !== undefined
      ? {
          due: {
            since: (isNew ? undefined : own?.due?.since) ?? new Date(now).toISOString(),
            why,
            ...(sinceRelease !== undefined ? { changes: sinceRelease.count } : {}),
            // Without a release nothing says which earlier fixes users already have: only those after "Not now" are named.
            fixes: [...(sinceRelease?.fixes ?? after ?? [])],
            ...(details !== undefined ? { details } : {}),
          },
        }
      : {}),
    ...(kept !== undefined ? { notNow: { ...kept, ...(after !== undefined && after.length > 0 ? { ended: true as const } : {}) } } : {}),
  };
}

function whyDue({ release }: LastRelease, changes: Changes | undefined, now: number, afterDays: number): Why | undefined {
  if (release === undefined || changes === undefined) return "no-release";
  if (changes.fixes.length > 0) return "security";
  return changes.count > 0 && now - release.taggedAt >= afterDays * DAY ? "days" : undefined;
}

const LINES = { "no-release": "no valid release was found", security: "a security fix is in no release", days: "the last release is old enough" } as const;

/** What the step prints: fixed words only. */
function line(record: ReminderRecord | undefined, now: number, problem: string | undefined): string {
  if (record?.due === undefined) return "no release is due";
  return `a release is due, since ${LINES[record.due.why]}${problem === undefined ? "" : `; ${problem}`}${hides(record.notNow, now) ? "; hidden by Not now" : "; see the Inbox"}`;
}

// ---- The Inbox item ----

/** What the Inbox shows while a release is due. */
export interface DueRelease {
  readonly repo: string;
  /** The commit "Not now" is given for. */
  readonly commit: string;
  readonly since: string;
  readonly text: string;
  /** What the release would bring; absent while that is not known. */
  readonly release?: NeedRelease;
  /** The number of the open pull request that sets a version, while the tracked branch lacks the version to release. */
  readonly pull?: number;
}

export interface ReminderReadDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  readonly settings: ReminderSettings;
}

/** The item, or undefined while nothing is due, the reminder is off or set to another repository, or "Not now" hides it. */
export async function dueRelease({ stateDir, clock, settings }: ReminderReadDeps): Promise<DueRelease | undefined> {
  if (settings.repo === null) return undefined;
  const record = ownRecord(await readRecord(stateDir), settings.repo);
  const now = clock.now();
  if (record?.due === undefined || hides(record.notNow, now)) return undefined;
  const { since, details } = record.due;
  const pull = details?.onMain === false && details.versionPull?.state === "open" ? details.versionPull.number : undefined;
  return {
    repo: record.repo,
    commit: record.commit,
    since,
    text: itemText(record, record.due, now),
    ...(details !== undefined ? { release: releaseNeedDetails(details, record.release?.tag) } : {}),
    ...(pull !== undefined ? { pull } : {}),
  };
}

function itemText({ release }: ReminderRecord, due: NonNullable<ReminderRecord["due"]>, now: number): string {
  const sentences: string[] = [];
  if (due.why === "no-release" || release === undefined) {
    sentences.push("No release signed by a key that is listed now was found.");
    if (due.fixes.length > 0) sentences.push(`Merged since your last "Not now", with a security fix: ${named(due.fixes)}.`);
  } else {
    if (due.fixes.length > 0) sentences.push(`A security fix is in no release yet: ${named(due.fixes)}.`);
    else sentences.push(`The last release is ${plural(Math.max(0, Math.floor((now - Date.parse(release.at)) / DAY)), "day")} old.`);
    if (due.changes !== undefined) sentences.push(`${plural(due.changes, "change")} ${due.changes === 1 ? "waits" : "wait"} for a release.`);
  }
  sentences.push("The steps are in docs/releasing.md.");
  return sentences.join(" ");
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** The first five fixes in words, and how many more there are. */
function named(fixes: readonly string[]): string {
  const words = fixes.slice(0, NAMED_FIXES).map((fix) => (fix.startsWith("#") ? `pull request ${fix}` : `commit ${fix}`));
  const more = fixes.length - words.length;
  return `${words.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** The owner's "Not now" for the item as the page showed it at `commit`; until when it hides the item. */
export async function releaseNotNow({ stateDir, clock, settings }: ReminderReadDeps, commit: string): Promise<{ readonly until: string }> {
  const { repo } = settings;
  const now = clock.now();
  await changeRecord(stateDir, clock, (read) => {
    const record = repo === null ? undefined : ownRecord(read, repo);
    if (record?.due === undefined) throw new Refusal("no release is due, so there is nothing to put off");
    if (record.commit !== commit) throw new Refusal("the reminder changed since the page showed it; look at it again");
    return { ...record, notNow: { commit, at: new Date(now).toISOString() } };
  });
  return { until: new Date(now + NOT_NOW_DAYS * DAY).toISOString() };
}
