import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { Runner, RunResult } from "./exec.js";
import { resolveUpdateTarget } from "./release.js";
import { SWAP_DIR } from "./reload.js";

/** Where `klyro update` checks out and builds the new version, inside the clone so the swap is a rename. */
export const STAGING_DIR = ".klyro-update";
/** Where the version being replaced waits until the new one has started. */
export const PREVIOUS_DIR = SWAP_DIR;
/**
 * What the build makes and the update swaps in: the jobs run dist/bin.js with
 * these modules. dist/ goes out first and comes in last, so a job never starts
 * old code against new modules; between the renames it finds no dist/bin.js.
 */
const SWAPPED = ["dist", "node_modules"] as const;
const GIT_TIMEOUT_MS = 120_000;

/** Written to dist/build.json by the build's compile step. */
export interface BuildStamp {
  readonly commit: string;
  readonly dirty: boolean;
}

export async function readBuildStamp(root: string): Promise<BuildStamp | undefined> {
  try {
    const value = JSON.parse(await readFile(join(root, "dist", "build.json"), "utf8")) as Partial<BuildStamp>;
    if (typeof value.commit === "string" && typeof value.dirty === "boolean") return { commit: value.commit, dirty: value.dirty };
  } catch {
    // Missing or unreadable: an older build, or one made by hand.
  }
  return undefined;
}

/**
 * Whether the owner may run `file` (its owner execute bit, following a
 * symlink); undefined when there is no such file. Any other error is thrown.
 */
export async function entryExecutable(file: string): Promise<boolean | undefined> {
  try {
    return ((await stat(file)).mode & 0o100) !== 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export class UpdateError extends Error {
  /**
   * "commit": the commit itself failed, so auto update records it as failed and does not try it again
   * until a newer commit lands. It covers five cases: `./zuke` did not build it, the build wrote no
   * dist/build.json or no dist/bin.js, the built `klyro --version` did not start, or `klyro install`
   * failed after the swap (the briefs of klyro-sh/klyro#140 and #237 count each of them as a failed commit).
   */
  readonly kind: "commit" | undefined;
  constructor(message: string, kind?: "commit") {
    super(message);
    this.name = "UpdateError";
    this.kind = kind;
  }
}

export interface UpdateDeps {
  /** The clone Klyro runs from: the folder holding dist/ and node_modules/. */
  readonly root: string;
  readonly run: Runner;
  readonly out: (line: string) => void;
  /** Installs dependencies in and builds the checkout at `dir` (`./zuke smoke`). */
  readonly build: (dir: string) => Promise<RunResult>;
  /** Runs root/dist/bin.js with `args`: after the swap, the new version. */
  readonly klyro: (args: readonly string[]) => Promise<RunResult>;
  /** Whether any Klyro job is scheduled, so the update re-installs them. */
  readonly jobsInstalled: () => Promise<boolean>;
  /**
   * Runs `fn` while no runner or clerk run is in progress, and keeps new ones
   * from starting, so the swap and the re-install never cut one short.
   */
  readonly quiet: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Rebuild even when the clone and its build are current. */
  readonly force?: boolean;
  /**
   * The commit to update to (auto update): the run refuses when the fetched
   * tracked branch points elsewhere, so it builds exactly this commit.
   */
  readonly expect?: string;
  /** The environment of every git command; the unattended auto update passes one that never waits on a prompt. */
  readonly env?: NodeJS.ProcessEnv;
}

export interface UpdateResult {
  readonly updated: boolean;
  /** Whether the `klyro doctor` run after the update found a failure. */
  readonly doctorFailed: boolean;
  /** The commit the clone was at, and the one it is at now. */
  readonly from?: string;
  readonly to?: string;
}

/**
 * Brings the clone up to date with the branch it tracks. The new version is
 * checked out and built in a worktree first; only a build that passed is
 * swapped in, by renaming node_modules/ and dist/, so the old version keeps
 * working while the new one builds. A command that was still loading its
 * modules when they were renamed waits for the swap to end and runs again
 * (src/reload.ts). A new version that does not start is swapped
 * back out. The jobs are then installed again, which
 * restarts the inbox and records the Node running this update. The swap and
 * the re-install wait until no runner or clerk run is in progress.
 */
export async function runUpdate(deps: UpdateDeps): Promise<UpdateResult> {
  const git = gitIn(deps);
  const top = await git.read(["rev-parse", "--show-toplevel"]).catch(() => undefined);
  if (top === undefined || (await realpath(top)) !== (await realpath(deps.root))) {
    throw new UpdateError(`${deps.root} is not a git checkout; update it by hand`);
  }
  if ((await git.read(["status", "--porcelain"])) !== "") {
    throw new UpdateError(`${deps.root} has local changes; commit or discard them first`);
  }
  const upstream = await git.read(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).catch(() => {
    throw new UpdateError("the checked-out branch tracks no remote branch; check out main first");
  });
  deps.out(`fetching ${upstream}`);
  await git.read(["fetch", "--quiet"]);
  const head = await git.read(["rev-parse", "HEAD"]);
  const resolved = await resolveUpdateTarget({ root: deps.root, run: deps.run, env: deps.env ?? process.env, timeoutMs: GIT_TIMEOUT_MS });
  if (resolved.kind === "unavailable") throw new UpdateError(resolved.ran ? `git rev-parse failed: ${resolved.reason}` : resolved.reason);
  const target = resolved.commit;
  if (deps.expect !== undefined && deps.expect !== target) {
    throw new UpdateError(`${upstream} moved to ${short(target)} after the check that started this update to ${short(deps.expect)}; the next check updates to it`);
  }
  const stamp = await readBuildStamp(deps.root);
  if (head === target && stamp?.commit === head && !stamp.dirty && deps.force !== true) {
    deps.out(`already up to date at ${short(head)}`);
    return { updated: false, doctorFailed: false, from: head, to: head };
  }
  if (!(await git.isAncestor(head, target))) {
    throw new UpdateError(`this checkout has commits ${upstream} does not; update it by hand`);
  }

  await refuseLeftovers(deps.root);
  const staging = join(deps.root, STAGING_DIR);
  await removeWorktree(deps, staging);
  await git.read(["worktree", "add", "--detach", "--quiet", staging, target]);
  let failure: unknown;
  try {
    deps.out(`building ${short(target)}; this takes a few minutes`);
    const built = await deps.build(staging);
    if (built.code !== 0) {
      throw new UpdateError(`the build of ${short(target)} failed, so nothing changed:\n${tail(`${built.stdout}\n${built.stderr}`)}`, "commit");
    }
    if ((await readBuildStamp(staging))?.commit !== target) {
      throw new UpdateError(`the build of ${short(target)} wrote no dist/build.json for it, so nothing changed`, "commit");
    }
    await makeEntryExecutable(join(staging, "dist", "bin.js"), target);
    deps.out("waiting for any runner or clerk run to finish");
    await deps.quiet(async () => {
      deps.out("switching to the new version and restarting the jobs");
      await swapIn(deps, staging, head, target);
      await reinstall(deps);
    });
  } catch (error) {
    failure = error;
  }
  try {
    await removeWorktree(deps, staging);
  } catch (error) {
    const note = `could not remove ${staging}: ${(error as Error).message}`;
    if (failure === undefined) deps.out(`warning: ${note}`);
    else if (failure instanceof UpdateError) failure = new UpdateError(`${failure.message}\n(also ${note})`, failure.kind);
  }
  if (failure !== undefined) throw failure;
  deps.out(head === target ? `rebuilt ${short(head)}` : `updated ${short(head)} to ${short(target)}`);
  const doctor = await deps.klyro(["doctor"]);
  print(deps, doctor.stdout);
  return { updated: true, doctorFailed: doctor.code !== 0, from: head, to: target };
}

/**
 * `npm link` points the owner's `klyro` command at dist/bin.js, and tsc writes
 * it without the execute bit, so the staged entry gets it before the swap. A
 * build that has no entry, or one that stays unrunnable, changes nothing.
 */
async function makeEntryExecutable(entry: string, target: string): Promise<void> {
  try {
    await chmod(entry, 0o755);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new UpdateError(`the build of ${short(target)} wrote no dist/bin.js, so nothing changed`, "commit");
    }
    throw new UpdateError(`could not make the new dist/bin.js executable (${(error as Error).message}), so nothing changed`);
  }
  if ((await entryExecutable(entry)) !== true) {
    const mode = await stat(entry).then(
      (s) => (s.mode & 0o777).toString(8).padStart(4, "0"),
      () => "unknown",
    );
    throw new UpdateError(`could not make the new dist/bin.js executable (its mode is still ${mode}), so nothing changed`);
  }
}

async function reinstall(deps: UpdateDeps): Promise<void> {
  if (!(await deps.jobsInstalled())) {
    deps.out("no jobs are scheduled; run `klyro install` to schedule them");
    return;
  }
  const installed = await deps.klyro(["install"]);
  print(deps, installed.stdout);
  if (installed.code !== 0) {
    throw new UpdateError(`the update is in place, but \`klyro install\` failed: ${firstLine(installed.stderr || installed.stdout)}`, "commit");
  }
}

/** An interrupted swap leaves the old version in .klyro-previous/; it must go back by hand before anything replaces it. */
async function refuseLeftovers(root: string): Promise<void> {
  const previous = join(root, PREVIOUS_DIR);
  const left = await readdir(previous).catch(() => []);
  if (left.length > 0) {
    throw new UpdateError(
      `${previous} holds ${left.join(" and ")} from an update that did not finish. ` +
        `Move ${left.join(" and ")} back into ${root} (replacing any there), or delete ${previous} and run \`./zuke smoke\` in ${root}; then run \`klyro update\` again`,
    );
  }
  await rm(previous, { recursive: true, force: true });
}

/** Fast-forwards the clone and renames the built folders in; puts the old ones back if the new version does not start. */
async function swapIn(deps: UpdateDeps, staging: string, head: string, target: string): Promise<void> {
  const git = gitIn(deps);
  const previous = join(deps.root, PREVIOUS_DIR);
  await mkdir(previous, { recursive: true });
  await git.read(["merge", "--ff-only", "--quiet", target]);
  const movedOut: string[] = [];
  const movedIn: string[] = [];
  try {
    for (const name of SWAPPED) {
      if (await moveIfThere(join(deps.root, name), join(previous, name))) movedOut.push(name);
    }
    for (const name of [...SWAPPED].reverse()) {
      await rename(join(staging, name), join(deps.root, name));
      movedIn.push(name);
    }
    const started = await deps.klyro(["--version"]);
    if (started.code !== 0) {
      throw new UpdateError(`the new version does not start: ${firstLine(started.stderr || started.stdout)}`, "commit");
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // Only the new version failing to start is the commit's fault; a rename or other error is not.
    const kind = error instanceof UpdateError ? error.kind : undefined;
    const problems = await rollBack(deps, { previous, head, movedOut, movedIn });
    if (problems.length > 0) {
      throw new UpdateError(`${reason}; putting the previous version back also failed (${problems.join("; ")}), so see README "Update" to recover by hand`, kind);
    }
    throw new UpdateError(`${reason}; the previous version is back in place`, kind);
  }
  // The launcher's install marker came from the staging build; the merge made package-lock.json newer.
  const now = new Date();
  await utimes(join(deps.root, "node_modules", ".zuke-installed"), now, now).catch(() => {});
  await rm(previous, { recursive: true, force: true });
}

/** Undoes what the swap did, one step at a time; returns what could not be undone. */
async function rollBack(
  deps: UpdateDeps,
  done: { previous: string; head: string; movedOut: readonly string[]; movedIn: readonly string[] },
): Promise<string[]> {
  const problems: string[] = [];
  const attempt = async (what: string, step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (error) {
      problems.push(`${what}: ${(error as Error).message}`);
    }
  };
  for (const name of done.movedIn) await attempt(`remove new ${name}`, () => rm(join(deps.root, name), { recursive: true, force: true }));
  for (const name of done.movedOut) await attempt(`restore ${name}`, () => rename(join(done.previous, name), join(deps.root, name)));
  await attempt("reset the checkout", () => gitIn(deps).read(["reset", "--keep", "--quiet", done.head]));
  // Keep .klyro-previous/ while it still holds something to recover.
  if (problems.length === 0) await attempt(`remove ${PREVIOUS_DIR}`, () => rm(done.previous, { recursive: true, force: true }));
  return problems;
}

/** Renames `from` to `to`; false when there was nothing at `from`. */
async function moveIfThere(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Removes the staging worktree, including one a crashed update left behind. */
async function removeWorktree(deps: UpdateDeps, staging: string): Promise<void> {
  await deps.run("git", ["-C", deps.root, "worktree", "remove", "--force", staging], gitOptions(deps));
  await rm(staging, { recursive: true, force: true });
  await deps.run("git", ["-C", deps.root, "worktree", "prune"], gitOptions(deps));
}

function gitOptions(deps: Pick<UpdateDeps, "env">): { timeoutMs: number; env?: NodeJS.ProcessEnv } {
  return { timeoutMs: GIT_TIMEOUT_MS, ...(deps.env !== undefined ? { env: deps.env } : {}) };
}

function gitIn(deps: Pick<UpdateDeps, "root" | "run" | "env">) {
  return {
    read: async (args: readonly string[]): Promise<string> => {
      const result = await deps.run("git", ["-C", deps.root, ...args], gitOptions(deps));
      if (result.code !== 0) throw new UpdateError(`git ${args[0] ?? ""} failed: ${firstLine(result.stderr || result.stdout)}`);
      return result.stdout.trim();
    },
    isAncestor: async (ancestor: string, of: string): Promise<boolean> => {
      const result = await deps.run("git", ["-C", deps.root, "merge-base", "--is-ancestor", ancestor, of], gitOptions(deps));
      if (result.code === 0) return true;
      if (result.code === 1) return false;
      throw new UpdateError(`git merge-base failed: ${firstLine(result.stderr)}`);
    },
  };
}

function print(deps: UpdateDeps, text: string): void {
  const trimmed = text.trimEnd();
  if (trimmed !== "") deps.out(trimmed);
}

export function short(commit: string): string {
  return commit.slice(0, 7);
}

/** The first line of a command's output, for a one-line message. */
export function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

function tail(text: string, lines = 20): string {
  return text.trim().split("\n").slice(-lines).join("\n");
}
