import { readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { RunResult } from "./exec.js";
import { writeFileAtomic } from "./fsutil.js";
import { type BranchTarget, type FetchResult, type ReleaseResult, resolveUpdateTarget } from "./release.js";
import { type Commands, commandsFor, firstOutputLine, NO_UPSTREAM, quoted, type ReleaseDeps, Unavailable, type UnavailableCode } from "./release-git.js";
import { releaseSentence, type SentenceContext } from "./release-text.js";
import type { UpdateChannel } from "./web/shared.js";

/**
 * Whether the clone can be updated, and to what: everything that can stop an
 * update, in one order for every reader, and the record of a tag that a fetch
 * refused to move, for the readers that never fetch.
 */

/** Why an update cannot go ahead. Its code stays inside Klyro; the page and the commands show the message. */
export interface UpdateStop {
  readonly code: StopCode;
  readonly message: string;
}

/** In the order they are looked for; `unavailable` is also a git command that failed on the way. */
export const STOP_CODES = ["not-a-clone", "local-changes", "no-upstream", "fetch-failed", "rejected-tag", "local-commits", "refused", "untrusted", "unavailable"] as const;
export type StopCode = (typeof STOP_CODES)[number];

/** One reason the survey found. */
export interface SurveyReason extends UpdateStop {
  /** False only for a failed fetch that says nothing about a tag: the clone can still be judged by what it holds. */
  readonly blocks: boolean;
}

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
  /** Every reason found, in the order they are looked for. Read it through `firstStop` or `firstBlock`. */
  readonly reasons: readonly SurveyReason[];
  /** What an update moves to. On `release` only when nothing blocks it, so no reader names a release it would not install. */
  readonly target?: BranchTarget | ReleaseResult;
}

/** The first reason of any kind, for a reader that installs or reports an attempt: the run, the tick, the daily job. */
export function firstStop({ reasons }: Survey): SurveyReason | undefined {
  return reasons[0];
}

/** The first reason that keeps the clone from being updated as it is, for a reader that shows a failed fetch apart: the page and doctor. */
export function firstBlock({ reasons }: Survey): SurveyReason | undefined {
  return reasons.find((reason) => reason.blocks);
}

/** Whether `root` is the top folder of a git checkout. A folder inside another repository is not: a fetch there would change that one. */
export async function isClone(deps: ReleaseDeps): Promise<boolean> {
  try {
    const top = await commandsFor(deps).git(["rev-parse", "--show-toplevel"]);
    return top.code === 0 && (await realpath(top.stdout.trim()).catch(() => "")) === (await realpath(deps.root).catch(() => deps.root));
  } catch (error) {
    // Without an answer nothing says that a fetch would stay in this folder.
    if (error instanceof Unavailable) return false;
    throw error;
  }
}

/**
 * What every reader of the update target goes by, on both channels: it looks
 * for the reasons that stop an update in one order, and asks for the target
 * last. The order: not a clone, local changes, no upstream, a failed fetch,
 * commits the upstream lacks, then the resolver's result.
 */
export async function surveyClone(deps: ReleaseDeps, options: SurveyOptions): Promise<Survey> {
  const { channel, atFirst = false } = options;
  const commands = commandsFor(deps);
  const git = (...args: string[]) => commands.git(args);
  const stopped = (code: StopCode, message: string, more: Survey = { reasons: [] }, blocks = true): Survey => ({ ...more, reasons: [...more.reasons, { code, message, blocks }] });
  // On `release` every reason ends with a next step; on `branch` these are git's own words, as before.
  const unavailable = (reason: string, code: UnavailableCode, more: Survey) =>
    stopped("unavailable", channel === "release" ? releaseSentence({ kind: "unavailable", reason, code }, { root: deps.root, head: more.head ?? "", upstream: more.upstream ?? "" }) : reason, more);
  const failure = (command: string, result: RunResult, more: Survey) => unavailable(`git ${command} failed: ${quoted(firstOutputLine(result.stderr) ?? `exit code ${result.code}`)}`, "git-failed", more);
  // On `branch` the view still lists what the branch holds beside the reason; on `release` the first reason ends it.
  const ends = atFirst || channel === "release";

  let found: Survey = { reasons: [] };
  try {
    if (!(await isClone(deps))) {
      return stopped("not-a-clone", `${deps.root} is not a git checkout; update it by hand`);
    }
    const headRead = await git("rev-parse", "HEAD");
    if (headRead.code !== 0) return failure("rev-parse", headRead, found);
    const head = headRead.stdout.trim();
    found = { ...found, head };
    const status = await git("status", "--porcelain");
    if (status.code !== 0) return failure("status", status, found);
    if (status.stdout.trim() !== "") found = stopped("local-changes", `${deps.root} has local changes; commit or discard them first`, found);
    const upstreamRead = await git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
    if (upstreamRead.code !== 0) return stopped("no-upstream", `${NO_UPSTREAM}; check out main`, found);
    const upstream = upstreamRead.stdout.trim();
    found = { ...found, upstream };
    if (firstBlock(found) !== undefined && ends) return found;

    const context: SentenceContext = { root: deps.root, head, upstream };
    const fetched = await options.fetch?.(upstream);
    const rejected = fetched?.fetched === false && fetched.rejectedTag !== undefined ? fetched : undefined;
    if (rejected !== undefined) {
      found = stopped("rejected-tag", releaseSentence(rejected, context), found);
    } else {
      if (fetched?.fetched === false) {
        found = stopped("fetch-failed", channel === "release" ? releaseSentence(fetched, context) : `could not fetch ${upstream}`, found, false);
        if (atFirst) return found;
      }
      const recorded = channel === "release" ? await options.recorded?.() : undefined;
      if (recorded !== undefined) found = stopped("rejected-tag", releaseSentence({ fetched: false, reason: "", rejectedTag: recorded }, context), found);
    }
    if (firstBlock(found) !== undefined && ends) return found;

    const ahead = await git("rev-list", "--count", "@{u}..HEAD");
    if (ahead.code !== 0) return failure("rev-list", ahead, found);
    const count = Number(ahead.stdout.trim());
    if (count > 0) found = stopped("local-commits", `this checkout has ${count} commit${count === 1 ? "" : "s"} ${upstream} does not; update it by hand`, found);
    if (firstBlock(found) !== undefined && ends) return found;

    const target = await resolveUpdateTarget(deps, channel, options.firstTrust === true ? { firstTrust: true } : {});
    if (target.kind === "target" || target.kind === "none") return { ...found, target };
    if (target.kind === "unreadable") return { ...stopped("unavailable", `could not read ${upstream}: ${target.reason}`, found), target };
    return { ...stopped(target.kind, releaseSentence(target, context), found), target };
  } catch (error) {
    // git gave no answer: the reasons found until then stand before that one.
    if (error instanceof Unavailable) return unavailable(error.message, error.code, found);
    throw error;
  }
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
