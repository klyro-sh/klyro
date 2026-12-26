import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { repoAccess } from "../codehost/access.js";
import type { Runner } from "../exec.js";
import { ensurePrivateDir } from "../fsutil.js";
import { parseRepo } from "../github/refs.js";
import { ticketPathSegments, type TicketRef, ticketRepo, ticketShortId } from "../refs.js";
import { checkoutTop, cloneProblem, guardRepo, readPlain, SAFE_GIT_CONFIG, SAFE_GIT_NETWORK, safeGitEnv, type WorktreeGit } from "./safe-git.js";

/** A ticket's worktree: `<state>/worktrees/<owner lowercased>/<repo lowercased>/<n>`. */
export function worktreePathIn(stateDir: string, ref: TicketRef): string {
  return join(stateDir, "worktrees", ...ticketPathSegments(ref));
}

/** How long `git worktree add` may take: it writes a whole checkout, which passes the usual 30 s on a busy machine. */
export const WORKTREE_ADD_MS = 300_000;

export class GitError extends Error {
  constructor(action: string, stderr: string) {
    super(`git could not ${action}: ${stderr.trim() || "no reason given"}`);
    this.name = "GitError";
  }
}

export interface Worktree {
  /** Klyro's own clone the worktree belongs to. */
  readonly repoDir: string;
  readonly path: string;
  readonly branch: string;
}

/**
 * Klyro's clones and worktrees. Each repo is cloned once under
 * `<state>/repos/<owner>/<repo>`, apart from any checkout the owner works in,
 * and each ticket gets its own worktree and branch under `<state>/worktrees`.
 */
export class Workspaces {
  constructor(
    private readonly run: Runner,
    private readonly stateDir: string,
  ) {}

  repoDir(owner: string, repo: string): string {
    return join(this.stateDir, "repos", owner.toLowerCase(), repo.toLowerCase());
  }

  /**
   * The clone that the worktree holding `dir` says it belongs to; undefined
   * when it names none of Klyro's. Only a hint, since a worker can rewrite the
   * worktree's `.git` file: `openWorktree` checks it against the clone.
   */
  async repoDirOf(dir: string): Promise<string | undefined> {
    const top = await checkoutTop(dir);
    const pointer = top === undefined ? undefined : await readPlain(join(top, ".git"));
    const [, owner, repo] = /^gitdir: .*\/repos\/([\w-]+)\/([\w.-]+)\/\.git\/worktrees\/[^/]+$/.exec(pointer ?? "") ?? [];
    return owner === undefined || repo === undefined || repo === "." || repo === ".." ? undefined : this.repoDir(owner, repo);
  }

  worktreePath(ref: TicketRef): string {
    return worktreePathIn(this.stateDir, ref);
  }

  branchFor(ref: TicketRef): string {
    return `klyro/${ticketShortId(ref)}`;
  }

  /** Clones the repo with `gh` on first use, then fetches so new worktrees start from the latest default branch. */
  async ensureClone(owner: string, repo: string): Promise<string> {
    const dir = this.repoDir(owner, repo);
    if (await exists(join(dir, ".git"))) {
      // A worker's sandbox can write the clone's shared .git; git runs here outside it.
      const problem = await cloneProblem(this.run, dir);
      if (problem !== undefined) throw new GitError(`use Klyro's clone of ${owner}/${repo} (look at it, or delete ${dir} to clone again)`, problem);
      // The URL is pinned: the clone's own remote.origin.url could name a helper program (`foo::...`).
      const fetched = await this.git(
        dir,
        [...repoAccess.github.gitCredentials, "fetch", "--prune", "--no-tags", "--no-recurse-submodules", repoAccess.github.remoteUrl(owner, repo), "+refs/heads/*:refs/remotes/origin/*"],
        120_000,
      );
      if (fetched.code !== 0) throw new GitError(`fetch ${owner}/${repo}`, fetched.stderr);
      return dir;
    }
    await ensurePrivateDir(join(this.stateDir, "repos", owner.toLowerCase()));
    const cloned = await repoAccess.github.clone(this.run, owner, repo, dir);
    if (cloned.code !== 0) {
      throw new GitError(`clone ${owner}/${repo} into ${dir} (delete that folder if a clone stopped partway, then start again)`, cloned.stderr);
    }
    return dir;
  }

  /**
   * The ticket's worktree, created on its own branch from the default branch
   * when missing. An existing worktree or branch is reused as it is, so a
   * worker that was stopped picks up where it left off.
   */
  async ensureWorktree(ref: TicketRef): Promise<Worktree> {
    const { owner, repo } = parseRepo(ticketRepo(ref));
    const repoDir = await this.ensureClone(owner, repo);
    const path = this.worktreePath(ref);
    const branch = this.branchFor(ref);
    if (await this.hasWorktree(repoDir, path)) return { repoDir, path, branch };
    await ensurePrivateDir(join(this.stateDir, "worktrees"));
    // Forget worktrees whose folders are gone, so their branch can be checked out again.
    await this.git(repoDir, ["worktree", "prune"]);
    const branchExists = (await this.git(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
    const added = branchExists
      ? await this.git(repoDir, ["worktree", "add", path, branch], WORKTREE_ADD_MS)
      : // --no-track: the branch must not push to or pull from the default branch.
        await this.git(repoDir, ["worktree", "add", "--no-track", "-b", branch, path, await this.defaultBranch(repoDir)], WORKTREE_ADD_MS);
    if (added.code !== 0) {
      throw new GitError(
        `make a worktree for ${branch} at ${path} (if that folder is left over from an earlier run and holds nothing you need, delete it and start again)`,
        added.stderr,
      );
    }
    return { repoDir, path, branch };
  }

  /**
   * Removes a worktree and keeps its branch. git refuses when the worktree has
   * changes that are not committed, and so does this, unless `force` is set.
   */
  async removeWorktree(worktree: Worktree, force = false): Promise<void> {
    if (!(await this.hasWorktree(worktree.repoDir, worktree.path))) return;
    const removed = await this.git(worktree.repoDir, ["worktree", "remove", ...(force ? ["--force"] : []), worktree.path]);
    if (removed.code !== 0) throw new GitError(`remove the worktree ${worktree.path}`, removed.stderr);
  }

  private async defaultBranch(repoDir: string): Promise<string> {
    let head = await this.git(repoDir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    if (head.code !== 0) {
      await this.git(repoDir, ["remote", "set-head", "origin", "--auto"], 60_000);
      head = await this.git(repoDir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    }
    if (head.code !== 0) throw new GitError("find the default branch", head.stderr);
    return head.stdout.trim();
  }

  /** git lists real paths; on macOS a temp or state path may sit behind a symlink. */
  private async hasWorktree(repoDir: string, path: string): Promise<boolean> {
    const listed = await this.worktreePaths(repoDir);
    if (listed.includes(path)) return true;
    const real = await realpath(path).catch(() => undefined);
    return real !== undefined && listed.includes(real);
  }

  private async worktreePaths(repoDir: string): Promise<string[]> {
    const listed = await this.git(repoDir, ["worktree", "list", "--porcelain"]);
    if (listed.code !== 0) throw new GitError("list worktrees", listed.stderr);
    return listed.stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
  }

  /**
   * Every call runs outside the sandbox on a repo a worker can write to, so
   * the clone is checked again just before it: no hooks, fsmonitor, filters,
   * gc, submodules or GIT_* variables, and the network over HTTPS only.
   */
  private async git(dir: string, args: readonly string[], timeoutMs = 30_000) {
    const guard = await guardRepo(this.run, dir);
    if ("problem" in guard) return { code: 1, stdout: "", stderr: `Klyro's clone cannot be trusted: ${guard.problem}` };
    return this.run("git", ["-C", dir, ...SAFE_GIT_CONFIG, ...SAFE_GIT_NETWORK, ...guard.args, ...args], { timeoutMs, env: safeGitEnv() });
  }
}

/** Options for a network call of `openWorktree`'s git: HTTPS only, with gh's credentials. */
const GITHUB = [...SAFE_GIT_NETWORK, ...repoAccess.github.gitCredentials];

/** The repo's default branch, asked from GitHub, or the `problem` that kept it from saying. */
export async function remoteDefaultBranch(git: WorktreeGit, owner: string, repo: string): Promise<{ branch: string } | { problem: string }> {
  const listed = await git([...GITHUB, "ls-remote", "--symref", repoAccess.github.remoteUrl(owner, repo), "HEAD"], 60_000);
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(listed.stdout)?.[1];
  return branch !== undefined ? { branch } : { problem: listed.stderr.trim() || "GitHub names none" };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
