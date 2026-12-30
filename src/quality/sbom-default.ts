import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type Clock, DAY } from "../clock.js";
import type { Runner } from "../exec.js";
import { isNotFound, temporaryFor, writeFileAtomic } from "../fsutil.js";
import { parseRepo } from "../github/refs.js";
import { LockTimeoutError, withLock } from "../lock.js";
import { LEFT_OUT } from "../secret-store/forms.js";
import type { SecretStore } from "../secret-store/store.js";
import { remoteDefaultBranch } from "../sessions/git.js";
import type { WorktreeGit } from "../sessions/safe-git.js";
import { type CheckedRepo, openChecked } from "./checked.js";
import { ScanError } from "./diff.js";
import { changedLockfiles, codeOf, loadSbom, makeSbom, NOT_READ, OUT_OF_TIME, prepareSbomTool, readSbom, SBOM_TIME_MS, type SbomLockfile, type SbomRecord, type SbomTool, shownCause } from "./sbom.js";
import { cveLitePlace, repoFolder } from "./scan.js";

/**
 * The SBOM of each repo's default branch, for every repo a scan made one for,
 * and the removal of old SBOMs: the last step of `klyro daily`. Plain code: no
 * model runs, no merge waits for it, and it sends no package name anywhere.
 */

/** No further repo is started once this has passed. */
const STEP_MS = 10 * 60_000;
const FETCH_LIMITS = { waitMs: 60_000, timeoutMs: 5 * 60_000 };
/** How long a making that left something out is not tried again, unless a lockfile changes. */
const TRY_AGAIN_MS = DAY;
const KEEP_MS = 30 * DAY;

export const NOT_SCANNED = "not read: no scan of a pull request read this version of it, and reading it would send its package names out";

const COMMIT = /^[0-9a-f]{40}$/;
const RECORD = /^([0-9a-f]{40})\.json$/;

const defaultSchema = z.strictObject({
  version: z.literal(1),
  repo: z.string(),
  /** When it last looked at the repo, also when that failed. */
  at: z.iso.datetime(),
  branch: z.string().optional(),
  /** The newest commit of the branch it looked at. */
  seen: z.string().regex(COMMIT).optional(),
  /** The commit whose record is the current SBOM. */
  commit: z.string().regex(COMMIT).optional(),
  /** The last making that gave no record, or one with a problem that can pass. */
  tried: z.strictObject({ commit: z.string().regex(COMMIT), at: z.iso.datetime() }).optional(),
});
type DefaultState = z.infer<typeof defaultSchema>;

const DEFAULT_FILE = "default.json";

/** What is known of the default branch in a repo's folder, or undefined when it was never looked at. */
async function loadState(dir: string): Promise<DefaultState | undefined> {
  const file = join(dir, DEFAULT_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  try {
    return defaultSchema.parse(JSON.parse(text));
  } catch {
    throw new ScanError(`${file} does not parse; remove the file`);
  }
}

/**
 * The SBOM of a repo's default branch, or undefined when there is none. What
 * `loadSbom` says of the record's texts holds here too. An error names the
 * damaged file by its full path. Nothing calls it yet: it is for the download
 * in the web app (klyro-sh/klyro#1225).
 */
export async function loadDefaultSbom(stateDir: string, repo: string): Promise<{ readonly branch: string; readonly record: SbomRecord } | undefined> {
  const state = await loadState(repoFolder(stateDir, "sboms", repo));
  if (state?.commit === undefined || state.branch === undefined) return undefined;
  const record = await loadSbom(stateDir, repo, state.commit);
  return record === undefined ? undefined : { branch: state.branch, record };
}

export interface DefaultSbomOptions {
  readonly run: Runner;
  readonly clock: Clock;
  readonly stateDir: string;
  readonly secretStore: SecretStore;
}

/** A repo's folder below `sboms`. */
interface Folder {
  readonly dir: string;
  readonly repo: string;
  readonly state: DefaultState | undefined;
}

/** What the step did, for its one line. */
interface Done {
  readonly made: string[];
  readonly trouble: string[];
  removed: number;
}

/** Makes the SBOMs that are due and removes old ones: the line to print, safe for a terminal. */
export async function keepDefaultSboms(options: DefaultSbomOptions): Promise<string> {
  try {
    return await withLock(join(options.stateDir, "sbom-default.lock"), { clock: options.clock, waitMs: 0 }, () => keep(options));
  } catch (error) {
    // Only this lock's: a wait for a repo's copy ends inside.
    if (error instanceof LockTimeoutError) return "sbom: another run is at work";
    throw error;
  }
}

async function keep(options: DefaultSbomOptions): Promise<string> {
  const started = options.clock.now();
  const done: Done = { made: [], trouble: [], removed: 0 };
  const folders = await openFolders(options.stateDir, done);
  if (folders.length > 0) await lookAtAll(options, folders, started, done);
  for (const { dir, repo } of folders) {
    try {
      done.removed += await removeOld(options, dir);
    } catch (error) {
      done.trouble.push(`could not remove old files of ${repo} (${codeOf(error)})`);
    }
  }
  const parts = [
    ...(done.made.length > 0 ? [`made ${done.made.join(", ")}`] : []),
    ...done.trouble,
    ...(done.removed > 0 ? [`removed ${done.removed} old file${done.removed === 1 ? "" : "s"}`] : []),
  ];
  return `sbom: ${parts.length > 0 ? parts.join("; ") : "nothing new"}`;
}

/** The folders whose repo is known. Any other is named and left alone. */
async function openFolders(stateDir: string, { trouble }: Done): Promise<Folder[]> {
  const root = join(stateDir, "sboms");
  const isFolder = await lstat(root).then((stat) => stat.isDirectory(), () => false);
  if (!isFolder) return [];
  const folders: Folder[] = [];
  for (const entry of (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory())) {
    const opened = await openFolder(stateDir, join(root, entry.name));
    if ("problem" in opened) trouble.push(`left sboms/${shownCause(entry.name, undefined)} alone (${opened.problem})`);
    else folders.push(opened);
  }
  return folders;
}

async function openFolder(stateDir: string, dir: string): Promise<Folder | { readonly problem: string }> {
  try {
    const state = await loadState(dir);
    const repo = state?.repo ?? (await newestRecord(dir))?.record.repo;
    if (repo === undefined) return { problem: "no SBOM in it says which repo it is for" };
    if (!isRepoName(repo) || repoFolder(stateDir, "sboms", repo) !== dir) return { problem: "its files name another repo" };
    return { dir, repo, state };
  } catch (error) {
    return { problem: error instanceof ScanError ? `its ${DEFAULT_FILE} does not parse; remove that file` : `it could not be read (${codeOf(error)})` };
  }
}

/** Whether GitHub could have a repo of this name: the folder's name alone does not say it, and the name is printed. */
function isRepoName(repo: string): boolean {
  try {
    parseRepo(repo);
    return true;
  } catch {
    return false;
  }
}

/** The name and time of each regular file with such a name; no link is followed. */
async function filesIn(dir: string, wanted: (name: string) => boolean): Promise<{ readonly name: string; readonly mtimeMs: number }[]> {
  const files: { name: string; mtimeMs: number }[] = [];
  for (const name of (await readdir(dir)).filter(wanted)) {
    // A scan can replace or remove a file at any time.
    const stat = await lstat(join(dir, name)).catch(() => undefined);
    if (stat?.isFile() === true) files.push({ name, mtimeMs: stat.mtimeMs });
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

const recordsIn = (dir: string) => filesIn(dir, (name) => RECORD.test(name));

/** The newest record that parses. */
async function newestRecord(dir: string): Promise<{ readonly name: string; readonly record: SbomRecord } | undefined> {
  for (const { name } of await recordsIn(dir)) {
    const record = await readSbom(join(dir, name)).catch(() => undefined);
    if (record !== undefined) return { name, record };
  }
  return undefined;
}

/** Removes the records older than 30 days, but never the current one: how many files went. */
async function removeOld({ clock }: DefaultSbomOptions, dir: string): Promise<number> {
  const before = clock.now() - KEEP_MS;
  const old = (await filesIn(dir, (name) => RECORD.test(temporaryFor(name) ?? name))).filter((file) => file.mtimeMs < before);
  if (old.length === 0) return 0;
  // Read again: this run may have changed it. One that no longer parses throws, and nothing is removed.
  const commit = (await loadState(dir))?.commit;
  const kept = commit !== undefined ? `${commit}.json` : (await newestRecord(dir))?.name;
  let removed = 0;
  for (const { name } of old) {
    if (name === kept) continue;
    await rm(join(dir, name), { force: true });
    removed += 1;
  }
  return removed;
}

async function lookAtAll(options: DefaultSbomOptions, folders: readonly Folder[], started: number, done: Done): Promise<void> {
  const { run, clock, stateDir, secretStore } = options;
  const tool = await prepareSbomTool({ place: placeFor(run), stateDir, secretStore }).catch((error: unknown) => ({ problem: `the check of its version could not be started (${codeOf(error)})` }));
  if ("problem" in tool) {
    done.trouble.push(`made none: ${tool.problem}`);
    return;
  }
  const lookedAt = ({ state }: Folder) => (state === undefined ? 0 : Date.parse(state.at));
  const queue = [...folders].sort((a, b) => lookedAt(a) - lookedAt(b));
  for (const [i, folder] of queue.entries()) {
    if (clock.now() - started >= STEP_MS) {
      const left = queue.length - i;
      done.trouble.push(`left ${left} repo${left === 1 ? "" : "s"} for the next run`);
      return;
    }
    await look(options, tool, folder, done);
  }
}

const placeFor = (run: Runner) => (dir: string) => cveLitePlace({ run }, { dir });

/** Looks at one repo, makes its SBOM when that is due, and records what it saw. Its trouble never stops the others. */
async function look(options: DefaultSbomOptions, tool: SbomTool, folder: Folder, { made, trouble }: Done): Promise<void> {
  const { run, clock, stateDir } = options;
  const { dir, repo, state } = folder;
  const now = clock.now();
  let next: DefaultState = { ...state, version: 1, repo, at: new Date(now).toISOString() };
  try {
    const { owner, repo: name } = parseRepo(repo);
    const checked = openChecked(run, stateDir, clock, owner, name);
    const newest = await newestCommit(checked, owner, name);
    if ("problem" in newest) trouble.push(`could not look at ${repo} (${shownCause(newest.problem, tool.values)})`);
    else {
      const { branch, commit } = newest;
      next = { ...next, branch, seen: commit };
      if (await isDue(checked.git, state, commit, now)) {
        const record = await make(options, tool, checked, folder, commit);
        const { tried: _, ...rest } = next;
        const again = "none" in record || record.lockfiles.some(canPass) ? { tried: { commit, at: next.at } } : {};
        next = { ...rest, ...("none" in record ? {} : { commit }), ...again };
        const at = `${repo} at ${commit.slice(0, 7)}`;
        if ("none" in record) trouble.push(`no SBOM of ${at} (${record.none})`);
        else made.push(`${at}${withoutText(record)}`);
      }
    }
  } catch (error) {
    trouble.push(`could not look at ${repo} (${error instanceof LockTimeoutError ? "another klyro uses its copy" : codeOf(error)})`);
  }
  await writeFileAtomic(join(dir, DEFAULT_FILE), `${JSON.stringify(next, null, 2)}\n`).catch((error: unknown) => {
    trouble.push(`could not write ${DEFAULT_FILE} of ${repo} (${codeOf(error)})`);
  });
}

/** Whether a later making can do better: a Python lockfile that is not read online stays unread. */
const canPass = (entry: SbomLockfile) => "problem" in entry && entry.problem !== NOT_READ && entry.problem !== NOT_SCANNED;

function withoutText({ lockfiles }: SbomRecord): string {
  const count = lockfiles.filter((entry) => "problem" in entry).length;
  return count === 0 ? "" : ` without ${count} lockfile${count === 1 ? "" : "s"}`;
}

/** The default branch and its commit, fetched from GitHub. */
async function newestCommit(checked: CheckedRepo, owner: string, repo: string): Promise<{ readonly branch: string; readonly commit: string } | { readonly problem: string }> {
  const problem = await checked.fetch([], [], FETCH_LIMITS);
  if (problem !== undefined) return { problem };
  const asked = await remoteDefaultBranch(checked.git, owner, repo);
  if ("problem" in asked) return { problem: `could not read its default branch: ${asked.problem}` };
  // The name is GitHub's text: only inside a full ref can git read it as neither an option nor another ref.
  const shown = await checked.git(["show-ref", "--verify", "--hash", `refs/remotes/origin/${asked.branch}`]);
  const commit = shown.stdout.trim();
  return shown.code === 0 && COMMIT.test(commit) ? { branch: asked.branch, commit } : { problem: "its default branch was not fetched" };
}

async function isDue(git: WorktreeGit, state: DefaultState | undefined, newest: string, now: number): Promise<boolean> {
  if (state?.tried !== undefined && now - Date.parse(state.tried.at) >= TRY_AGAIN_MS) return true;
  if (state?.seen === newest) return false;
  const last = state?.tried?.commit ?? state?.commit;
  if (last === undefined) return true;
  // After a forced push git may no longer have the last one.
  return changedLockfiles(git, last, newest).then((files) => files.length > 0, () => true);
}

async function make({ run, clock, stateDir }: DefaultSbomOptions, tool: SbomTool, checked: CheckedRepo, { dir, repo }: Folder, commit: string): Promise<SbomRecord | { readonly none: string }> {
  const started = clock.now();
  const timeLeft = () => started + SBOM_TIME_MS - clock.now();
  const python = (lockfile: string, name: string) => takenOver({ dir, git: checked.git, tool, timeLeft }, lockfile, name, commit);
  const result = await makeSbom({ ...tool, place: placeFor(run), clock, stateDir, checked, repo, python, timeLeft }, commit);
  return "none" in result ? result : result.record;
}

interface Stored {
  readonly dir: string;
  readonly git: WorktreeGit;
  readonly tool: SbomTool;
  readonly timeLeft: () => number;
}

/** The entry a scan made of the same content at the same path, or why there is none: reading a Python lockfile would send its package names out. */
async function takenOver({ dir, git, tool, timeLeft }: Stored, lockfile: string, name: string, commit: string): Promise<SbomLockfile> {
  // A path that holds a secret has a name that other paths can have too.
  const blob = name === lockfile ? await blobOf(git, commit, lockfile) : undefined;
  let holdsSecret = false;
  for (const file of blob === undefined ? [] : await recordsIn(dir)) {
    if (timeLeft() <= 0) return { file: name, problem: OUT_OF_TIME };
    const scanned = RECORD.exec(file.name)?.[1] ?? "";
    // Before the record is read, which can be large.
    if ((await blobOf(git, scanned, lockfile)) !== blob) continue;
    const record = await readSbom(join(dir, file.name)).catch(() => undefined);
    const entry = record?.lockfiles.find((one) => one.file === lockfile && "packages" in one);
    if (record === undefined || entry === undefined || !("packages" in entry)) continue;
    if (tool.values?.holds(JSON.stringify(entry)) !== true) return { ...entry, tool: entry.tool ?? record.tool };
    // One stored since that scan.
    holdsSecret = true;
  }
  return { file: name, problem: holdsSecret ? LEFT_OUT : NOT_SCANNED };
}

/** The id of a regular file's content in a commit. */
async function blobOf(git: WorktreeGit, commit: string, path: string): Promise<string | undefined> {
  const listed = await git(["--literal-pathspecs", "ls-tree", "-z", commit, "--", path]);
  return listed.code === 0 ? /^100\d{3} blob ([0-9a-f]{40})\t/.exec(listed.stdout)?.[1] : undefined;
}
