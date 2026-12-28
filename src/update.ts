import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { Runner, RunResult } from "./exec.js";
import { fetchReleaseTags, type FetchResult } from "./release.js";
import type { ReleaseDeps } from "./release-git.js";
import { releaseName, releaseSentence } from "./release-text.js";
import { firstStop, type StopCode, type Survey, surveyClone, type UpdateStop } from "./update-survey.js";
import { SWAP_DIR } from "./reload.js";
import type { UpdateChannel } from "./web/shared.js";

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
   * until a check finds another target. It covers five cases: `./zuke` did not build it, the build wrote no
   * dist/build.json or no dist/bin.js, the built `klyro --version` did not start, or `klyro install`
   * failed after the swap (the briefs of klyro-sh/klyro#140 and #237 count each of them as a failed commit).
   */
  readonly kind: "commit" | undefined;
  /** Which of the reasons that stop an update this is, when it is one of them. */
  readonly stop: StopCode | undefined;
  constructor(message: string, { kind, stop }: { readonly kind?: "commit" | undefined; readonly stop?: StopCode | undefined } = {}) {
    super(message);
    this.name = "UpdateError";
    this.kind = kind;
    this.stop = stop;
  }
}

/** The owner did not trust the keys of a first release; nothing changed, the last run's record included. */
export class KeysNotTrusted extends UpdateError {
  constructor() {
    super("the keys were not trusted, so nothing changed");
    this.name = "KeysNotTrusted";
  }
}

const TRUST_QUESTION =
  "Compare each fingerprint with one that the owner of the release gave you another way.\nTrust these keys and install this release? [y/N] ";

export interface UpdateDeps {
  /** The clone Klyro runs from: the folder holding dist/ and node_modules/. */
  readonly root: string;
  readonly run: Runner;
  /** Klyro's state folder, for the release check. */
  readonly stateDir: string;
  /** What the update moves to (`updates.channel`). */
  readonly channel: UpdateChannel;
  /**
   * Asks the owner whether to trust a release by the keys of its own commit,
   * when the installed one lists none; true only for a yes. Absent, no such
   * release is installed: only `klyro update` that the owner types has it.
   */
  readonly askTrust?: (question: string) => Promise<boolean>;
  /** Called once the commit to build is settled, before anything changes. */
  readonly settled?: () => Promise<void>;
  /** Notes what the fetch of the release tags found, for the readers that never fetch. */
  readonly noteFetch?: (result: FetchResult) => Promise<void>;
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
   * The commit to update to (auto update): the run resolves the target again
   * and refuses when it is another commit or none, so it builds exactly this one.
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
  /** The release it moved to, on the channel `release`. */
  readonly tag?: string;
}

/**
 * Brings the clone up to date with what `channel` follows. The new version is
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
  const { head, upstream, target, tag } = await findTarget(deps);
  await deps.settled?.();
  const stamp = await readBuildStamp(deps.root);
  if (head === target && stamp?.commit === head && !stamp.dirty && deps.force !== true) {
    if (deps.channel === "branch") deps.out(`already up to date at ${short(head)}`);
    return { updated: false, doctorFailed: false, from: head, to: head };
  }
  // The survey counted the local commits; this holds for the very commit that is built, should the ref have moved since.
  if (!(await git.isAncestor(head, target))) throw new UpdateError(localCommits(upstream), { stop: "local-commits" });

  await refuseLeftovers(deps.root);
  const staging = join(deps.root, STAGING_DIR);
  await removeWorktree(deps, staging);
  await git.read(["worktree", "add", "--detach", "--quiet", staging, target]);
  let failure: unknown;
  try {
    deps.out(`building ${short(target)}; this takes a few minutes`);
    const built = await deps.build(staging);
    if (built.code !== 0) {
      throw new UpdateError(`the build of ${short(target)} failed, so nothing changed:\n${tail(`${built.stdout}\n${built.stderr}`)}`, { kind: "commit" });
    }
    if ((await readBuildStamp(staging))?.commit !== target) {
      throw new UpdateError(`the build of ${short(target)} wrote no dist/build.json for it, so nothing changed`, { kind: "commit" });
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
    else if (failure instanceof UpdateError) failure = new UpdateError(`${failure.message}\n(also ${note})`, failure);
  }
  if (failure !== undefined) throw failure;
  deps.out(head === target ? `rebuilt ${short(head)}` : updatedLine(head, target, tag));
  const doctor = await deps.klyro(["doctor"]);
  print(deps, doctor.stdout);
  return { updated: true, doctorFailed: doctor.code !== 0, from: head, to: target, ...(tag !== undefined ? { tag } : {}) };
}

/** `updated abc1234 to def5678`, or `updated abc1234 to v1.2.3 (def5678)` for a release. */
export function updatedLine(from: string, to: string, tag: string | undefined): string {
  return `updated ${short(from)} to ${tag !== undefined ? releaseName({ tag, commit: to }) : short(to)}`;
}

interface FoundTarget {
  readonly head: string;
  readonly upstream: string;
  /** The commit to build: HEAD itself when there is no newer release. */
  readonly target: string;
  readonly tag?: string;
}

/** Fetches, and finds the commit to build; throws the first reason that stops the update, before anything changes. */
async function findTarget(deps: UpdateDeps): Promise<FoundTarget> {
  const { channel, expect } = deps;
  const access: ReleaseDeps = { root: deps.root, run: deps.run, stateDir: deps.stateDir, env: deps.env ?? process.env, timeoutMs: GIT_TIMEOUT_MS };
  const found = await surveyClone(access, {
    channel,
    atFirst: true,
    firstTrust: deps.askTrust !== undefined,
    fetch: async (upstream) => {
      deps.out(`fetching ${channel === "release" ? `${upstream} and the release tags` : upstream}`);
      if (channel === "branch") {
        await gitIn(deps).read(["fetch", "--quiet"]);
        return { fetched: true };
      }
      const result = await fetchReleaseTags(access);
      await deps.noteFetch?.(result);
      return result;
    },
  });
  const { head = "", upstream = "", target } = found;
  const stop = firstStop(found);
  if (stop !== undefined) throw new UpdateError(channel === "branch" ? branchText(stop, found) : stop.message, { stop: stop.code });
  if (target?.kind === "none") {
    const sentence = releaseSentence(target, { root: deps.root, head, upstream });
    if (expect !== undefined) throw new UpdateError(`the update to ${short(expect)} was not started: ${sentence}`);
    deps.out(sentence);
    return { head, upstream, target: head };
  }
  if (target?.kind !== "target") throw new UpdateError("found no commit to update to");
  if (target.tag !== undefined) {
    if (expect !== undefined && expect !== target.commit) {
      throw new UpdateError(`the newest signed release is ${releaseName(target)}, not ${short(expect)}, which the check that started this update found; the next check updates to it`);
    }
    if (target.firstTrusted !== undefined) {
      deps.out(`the installed version lists no signing key; this update trusts the keys that ${target.tag} lists:`);
      for (const key of target.firstTrusted) deps.out(`  ${key.principal} ${key.type} ${key.fingerprint}`);
    }
    deps.out(`release ${target.tag}, commit ${target.commit}, signed by ${target.principal} with ${target.fingerprint}`);
    if (target.firstTrusted !== undefined && (await deps.askTrust?.(TRUST_QUESTION)) !== true) throw new KeysNotTrusted();
    return { head, upstream, target: target.commit, tag: target.tag };
  }
  if (expect !== undefined && expect !== target.commit) {
    throw new UpdateError(`${upstream} moved to ${short(target.commit)} after the check that started this update to ${short(expect)}; the next check updates to it`);
  }
  return { head, upstream, target: target.commit };
}

function localCommits(upstream: string): string {
  return `this checkout has commits ${upstream} does not; update it by hand`;
}

/** The words `klyro update` has for a reason on `branch`, where they differ from the page's. */
function branchText(stop: UpdateStop, { upstream = "", target }: Survey): string {
  if (stop.code === "no-upstream") return `${stop.message} first`;
  if (stop.code === "local-commits") return localCommits(upstream);
  if (target?.kind === "unreadable") return target.ran ? `git rev-parse failed: ${target.reason}` : target.reason;
  return stop.message;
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
      throw new UpdateError(`the build of ${short(target)} wrote no dist/bin.js, so nothing changed`, { kind: "commit" });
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
    throw new UpdateError(`the update is in place, but \`klyro install\` failed: ${firstLine(installed.stderr || installed.stdout)}`, { kind: "commit" });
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
      throw new UpdateError(`the new version does not start: ${firstLine(started.stderr || started.stdout)}`, { kind: "commit" });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // Only the new version failing to start is the commit's fault; a rename or other error is not.
    const kind = error instanceof UpdateError ? error.kind : undefined;
    const problems = await rollBack(deps, { previous, head, movedOut, movedIn });
    if (problems.length > 0) {
      throw new UpdateError(`${reason}; putting the previous version back also failed (${problems.join("; ")}), so see README "Update" to recover by hand`, { kind });
    }
    throw new UpdateError(`${reason}; the previous version is back in place`, { kind });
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
