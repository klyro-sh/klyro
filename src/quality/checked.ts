import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Clock } from "../clock.js";
import { repoAccess } from "../codehost/access.js";
import type { Runner, RunResult } from "../exec.js";
import { ensurePrivateDir } from "../fsutil.js";
import { withLock } from "../lock.js";
import { configEnv, ownerGitEnv, SAFE_GIT_CONFIG, SAFE_GIT_NETWORK, type WorktreeGit } from "../sessions/safe-git.js";

/**
 * Klyro's own copy of a repo's commits, which `klyro check` reads instead of
 * a worker's clone. A worker can write its clone's objects, shallow list and
 * commit-graph, and with them make git show other content, or hide commits,
 * under the same sha. This copy is a bare repo that only Klyro writes, in a
 * folder no worker's sandbox can write, filled only by fetches from GitHub:
 * git computes the id of every object it fetches, so each commit here is the
 * one GitHub has under that sha.
 */
export interface CheckedRepo {
  /** git on the copy. No hook, filter or driver can run: only Klyro writes the copy's config, and git reads no attributes there. */
  readonly git: WorktreeGit;
  /**
   * Fetches every branch into `origin/*` and the commits named: the problem
   * when GitHub does not have one of `commits`. One of `optional` that is not
   * a full sha, or that GitHub does not have, is left out without a word.
   */
  readonly fetch: (commits: readonly string[], optional?: readonly string[], limits?: FetchLimits) => Promise<string | undefined>;
  /**
   * Fetches every branch into `origin/*`, and every tag and pull request's
   * head below HISTORY_REFS, for a search of the whole history: how many of
   * each there are, or the problem.
   */
  readonly fetchHistory: () => Promise<HistoryRefs | { readonly problem: string }>;
  /** The environment for a program that starts `git log` on the copy itself (gitleaks). */
  readonly historyEnv: NodeJS.ProcessEnv;
  /** Writes a commit's files into a new owner-only folder, runs `use` there, and removes the folder. */
  readonly withFiles: <T>(commit: string, use: (dir: string) => Promise<T>) => Promise<T>;
}

/** How long a fetch may take, for a caller that cannot wait as long as a scan. */
export interface FetchLimits {
  /** How long it waits for another one of the same copy. */
  readonly waitMs?: number;
  /** How long each call of git may run. */
  readonly timeoutMs?: number;
}

/** How many refs of each kind a repo has. */
export interface HistoryRefs {
  readonly branches: number;
  readonly tags: number;
  readonly pulls: number;
}

/** Where `fetchHistory` keeps what is no branch: outside every place where git looks for a short name. */
export const HISTORY_REFS = "refs/klyro-history";
export const TAG_REFS = `${HISTORY_REFS}/tags`;
const PULL_REFS = `${HISTORY_REFS}/pull`;
const BRANCH_REFS = "refs/remotes/origin";
const BRANCHES = `+refs/heads/*:${BRANCH_REFS}/*`;

/** The empty tree: attributes are read from it, so a committed `.gitattributes` names no filter, line-end change or export rule. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SHA = /^[0-9a-f]{40}$/;
const NAME = /^[A-Za-z0-9._-]+$/;

/** What to do about a commit GitHub does not have, for a worker's own branch. */
const PUSH_FIRST = "push it with `klyro worker push`, then run this again";

/**
 * The copy of `owner/repo` under `<state>/checked`, made on first use; nothing
 * is fetched until `fetch`. `missing` ends the problem of a commit GitHub does
 * not have.
 */
export function openChecked(run: Runner, stateDir: string, clock: Clock, owner: string, repo: string, missing = PUSH_FIRST): CheckedRepo {
  if (![owner, repo].every((n) => NAME.test(n) && n !== "." && n !== "..")) throw new Error(`"${owner}/${repo}" is not a GitHub repo name`);
  const root = join(stateDir, "checked");
  const folder = join(root, owner.toLowerCase());
  const dir = join(folder, `${repo.toLowerCase()}.git`);
  const env: NodeJS.ProcessEnv = { ...ownerGitEnv(), GIT_DIR: dir, GIT_NO_LAZY_FETCH: "1", GIT_ATTR_SOURCE: EMPTY_TREE };
  // Files are written as stored, whatever line-end setting the owner's own config has.
  const exact = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];
  const git: WorktreeGit = (args, timeoutMs = 60_000, maxOutputBytes) =>
    run("git", [...SAFE_GIT_CONFIG, ...exact, ...args], { cwd: folder, env, timeoutMs, ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}) });

  const ensure = async () => {
    await ensurePrivateDir(root);
    await ensurePrivateDir(folder);
    if (await lstat(join(dir, "HEAD")).then(() => true, () => false)) return undefined;
    // No template: the owner's init.templateDir could hold hooks. GitHub's ids are SHA-1, whatever the owner's default.
    const made = await run("git", [...SAFE_GIT_CONFIG, "init", "--quiet", "--bare", "--template=", "--object-format=sha1", dir], { cwd: folder, env: ownerGitEnv(), timeoutMs: 30_000 });
    return made.code === 0 ? undefined : `could not make Klyro's copy of ${owner}/${repo} in ${dir}: ${made.stderr.trim()}`;
  };
  const has = async (commit: string) => (await git(["cat-file", "-e", `${commit}^{commit}`])).code === 0;
  const fromGitHub = (refspecs: readonly string[], timeoutMs = 600_000) =>
    git([...SAFE_GIT_NETWORK, ...repoAccess.github.gitCredentials, "fetch", "--quiet", "--prune", "--no-tags", "--no-recurse-submodules", repoAccess.github.remoteUrl(owner, repo), ...refspecs], timeoutMs);
  const notFetched = ({ code, stderr }: RunResult) => `could not fetch ${owner}/${repo} from GitHub: ${stderr.trim() || `exit ${code}`}`;
  // Two scans of one repo at once would both update origin/*.
  // A first fetch of a large repo can take a while: wait well past one fetch's timeout.
  const locked = <T>(work: () => Promise<T>, waitMs = 60 * 60_000) => withLock(`${dir}.lock`, { clock, waitMs }, work);

  const fetch = async (commits: readonly string[], optional: readonly string[] = [], { waitMs, timeoutMs }: FetchLimits = {}): Promise<string | undefined> => {
    const odd = commits.find((c) => !SHA.test(c));
    if (odd !== undefined) return `"${odd}" is not a full commit sha`;
    return locked(async () => {
      const problem = await ensure();
      if (problem !== undefined) return problem;
      const branches = await fromGitHub([BRANCHES], timeoutMs);
      if (branches.code !== 0) return notFetched(branches);
      for (const commit of commits) {
        if (await has(commit)) continue;
        const one = await fromGitHub([commit], timeoutMs);
        if (await has(commit)) continue;
        const why = one.stderr.trim();
        // GitHub answers "not our ref" for a commit it does not have; anything else is the network or the sign-in.
        if (one.code !== 0 && why !== "" && !/not our ref|couldn't find remote ref|no such remote ref/i.test(why)) return `could not fetch ${commit.slice(0, 7)} of ${owner}/${repo} from GitHub: ${why}`;
        return `GitHub's ${owner}/${repo} has no commit ${commit.slice(0, 7)}; ${missing}`;
      }
      for (const commit of optional.filter((c) => SHA.test(c))) if (!(await has(commit))) await fromGitHub([commit], timeoutMs);
      return undefined;
    }, waitMs);
  };

  const fetchHistory = (): Promise<HistoryRefs | { readonly problem: string }> =>
    locked(async () => {
      const problem = await ensure();
      if (problem !== undefined) return { problem };
      const fetched = await fromGitHub([BRANCHES, `+refs/tags/*:${TAG_REFS}/*`, `+refs/pull/*/head:${PULL_REFS}/*`], 30 * 60_000);
      if (fetched.code !== 0) return { problem: notFetched(fetched) };
      const listed = await git(["for-each-ref", "--format=%(refname)", BRANCH_REFS, HISTORY_REFS]);
      if (listed.code !== 0) return { problem: `could not list what was fetched of ${owner}/${repo}: ${listed.stderr.trim() || `exit ${listed.code}`}` };
      const refs = listed.stdout.split("\n");
      const below = (folder: string) => refs.filter((ref) => ref.startsWith(`${folder}/`)).length;
      return { branches: below(BRANCH_REFS), tags: below(TAG_REFS), pulls: below(PULL_REFS) };
    });

  const withFiles = async <T>(commit: string, use: (dir: string) => Promise<T>): Promise<T> => {
    if (!SHA.test(commit)) throw new Error(`"${commit}" is not a full commit sha`);
    await ensurePrivateDir(root);
    const temp = await mkdtemp(join(root, ".files-"));
    try {
      const files = join(temp, "files");
      await mkdir(files);
      // A private index: the copy keeps none, and checkout-index writes each file as stored, starting no driver.
      const index = { ...env, GIT_INDEX_FILE: join(temp, "index") };
      const step = async (args: readonly string[], input?: string) => {
        const done = await run("git", [...SAFE_GIT_CONFIG, ...exact, ...args], { cwd: folder, env: index, timeoutMs: 600_000, ...(input !== undefined ? { input } : {}) });
        if (done.code !== 0) throw new Error(`could not write the files of ${commit.slice(0, 7)}: ${done.stderr.trim()}`);
        return done.stdout;
      };
      await step(["read-tree", commit]);
      // A git older than GIT_ATTR_SOURCE (2.40) reads attributes from the index: take the commit's out first. The scanners read none.
      const attributes = (await step([`--work-tree=${files}`, "ls-files", "-z"])).split("\0").filter((f) => f === ".gitattributes" || f.endsWith("/.gitattributes"));
      if (attributes.length > 0) await step([`--work-tree=${files}`, "update-index", "--force-remove", "-z", "--stdin"], attributes.map((f) => `${f}\0`).join(""));
      await step([`--work-tree=${files}`, "checkout-index", "--all"]);
      return await use(files);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  };

  return { git, fetch, fetchHistory, historyEnv: { ...env, ...configEnv([...SAFE_GIT_CONFIG, ...SAFE_GIT_NETWORK, ...exact]) }, withFiles };
}
