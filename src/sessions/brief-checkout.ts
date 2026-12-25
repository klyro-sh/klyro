import { mkdir, rm, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { repoAccessFor } from "../codehost/registry.js";
import type { Runner, RunResult } from "../exec.js";
import { inSession } from "../owner-only.js";
import type { Env } from "../paths.js";
import { type TicketRef, ticketRepo, ticketShortId } from "../refs.js";
import { Refusal } from "../refusal.js";
import { othersLines, safeText } from "../text.js";
import { SAFE_GIT_CONFIG, safeGitEnv } from "./safe-git.js";

export interface BriefCheckout {
  readonly branch: string;
  /** The full commit id. */
  readonly commit: string;
  /** The checkout's full path. */
  readonly path: string;
}

/** The folder a checkout goes in: the session's own, which `KLYRO_ROOT` names, or outside a session the current one. */
async function parentFolder(env: Env, cwd: string): Promise<string> {
  if (!inSession(env)) return resolve(cwd);
  const root = env.KLYRO_ROOT;
  const isFolder = root !== undefined && isAbsolute(root) && (await stat(root).then((info) => info.isDirectory(), () => false));
  if (!isFolder) throw new Refusal("KLYRO_ROOT does not name this session's folder as an absolute path, so Klyro does not know where to make the checkout.");
  return root;
}

/** What git said, safe to print on one line. */
function gitSaid(result: RunResult): string {
  return othersLines(result.stderr).filter((line) => line.trim() !== "").join("; ") || `git exited with ${result.code}`;
}

/**
 * A fresh shallow checkout of the default branch of the ticket's repo, for a
 * manager that checks a brief's facts. It goes in a new folder `code-<id>`;
 * one that is there already is refused, never reused or deleted. A failure
 * removes the folder this call made.
 */
export async function checkoutForBrief(run: Runner, env: Env, cwd: string, ref: TicketRef): Promise<BriefCheckout> {
  const name = ticketRepo(ref);
  // The code host checks the name by its own rules before it starts git.
  const [owner = "", repo = ""] = name.split("/");
  const path = join(await parentFolder(env, cwd), `code-${ticketShortId(ref)}`);
  try {
    // Not recursive, so a file, a folder or a symlink of that name is refused, and the files go nowhere else.
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Refusal(`${safeText(path)} is there already; delete it first, then run this again.`);
  }
  try {
    const cloned = await repoAccessFor(ref).checkout(run, owner, repo, path);
    if (cloned.code !== 0) throw new Error(`could not check out ${name}: ${gitSaid(cloned)}`);
    return { ...(await headOf(run, path, name)), path };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    try {
      await rm(path, { recursive: true, force: true });
    } catch (left) {
      throw new Error(`${why}; ${safeText(path)} could not be removed (${safeText(left instanceof Error ? left.message : String(left))}), so delete it yourself`, { cause: error });
    }
    throw error;
  }
}

/** The branch and the commit a new checkout is at. */
async function headOf(run: Runner, path: string, name: string): Promise<{ branch: string; commit: string }> {
  // The git folder is named, so git never looks for a repo in the folders above.
  const git = (...args: string[]) => run("git", [`--git-dir=${join(path, ".git")}`, ...SAFE_GIT_CONFIG, ...args], { cwd: path, env: safeGitEnv(), timeoutMs: 30_000 });
  const head = await git("symbolic-ref", "HEAD");
  if (head.code !== 0) throw new Error(`could not read the branch of ${name}: ${gitSaid(head)}`);
  const ref = head.stdout.trim();
  // Exits 0 and prints nothing when the branch has no commit.
  const commit = await git("for-each-ref", "--format=%(objectname)", ref);
  if (commit.code !== 0) throw new Error(`could not read the commit of ${name}: ${gitSaid(commit)}`);
  if (commit.stdout.trim() === "") throw new Error(`${name} has no commit on its default branch, so there is nothing to check out`);
  return { branch: ref.replace(/^refs\/heads\//, ""), commit: commit.stdout.trim() };
}
