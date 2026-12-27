import { appendFile, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { sentFile } from "../away.js";
import type { Clock } from "../clock.js";
import { repoAccess } from "../codehost/access.js";
import type { KlyroConfig } from "../config.js";
import type { EventBus, NewEvent } from "../events/bus.js";
import type { Runner } from "../exec.js";
import { type FindingStore, FindingsUnreadableError } from "../findings.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { LockTimeoutError, withLock } from "../lock.js";
import type { ReadCache } from "../tracker/tracker.js";
import type { ClerkState } from "../pipeline/state.js";
import { readActivity } from "../sessions/activity.js";
import { handoffRoot, SESSION_NAME } from "../sessions/handoff.js";
import type { SessionRecord, SessionRegistry } from "../sessions/registry.js";
import { cloneProblem, driverOff, guardRepo, NOT_A_WORKTREE, SAFE_GIT_CONFIG, SAFE_GIT_NETWORK, safeGitEnv, type TrustedWorktree, trustWorktree } from "../sessions/safe-git.js";
import { awaitsRestore } from "../sessions/restore.js";
import { SessionService, type SessionState, type SessionView } from "../sessions/service.js";
import { parseChangeRef, parseTicketRef, ticketAtPath, ticketFromPathSegments, ticketIdentity, type TicketRef, ticketRepoKey, ticketShortId } from "../refs.js";
import { githubParts } from "../github/refs.js";
import type { TrackJson } from "../github/ref-json.js";
import type { TrackRegistry } from "../tracks/registry.js";
import { trackKey } from "../tracks/service.js";
import { safeText } from "../text.js";
import { DANGLING_AFTER_MS, type DockerItem, DockerJanitor } from "./docker.js";

/** States in which a session counts as live: its worktree and containers are in use. */
const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

/** Why a worktree whose worker waits to be restored is listed as kept, once it has waited `janitor.reportKeptAfterDays`. */
export const WAITING_REASON = "its worker still waits to be restored; klyro session restore --dry-run says why";

/** The note, and the saved `tracks` value, when the registered tracks could not be read. */
const TRACKS_UNREAD = "tracks could not be read";

/** How long the janitor waits for a session start or stop to finish before it leaves the rest for the next sweep. */
const SESSIONS_LOCK_WAIT_MS = 5 * 60_000;

/** Measuring sizes stops after this long in one sweep, and one folder after DU_ONE_MS; the rest read "size unknown". */
const DU_BUDGET_MS = 10 * 60_000;
const DU_ONE_MS = 5 * 60_000;

/** Where a fetched PR head is kept in Klyro's clone; never a branch or a remote ref. */
const PULL_REFS = "refs/klyro/pull";

/** Ignored names saved per kept worktree; the rest are only counted, in `ignoredMore`. */
const IGNORED_SAVED = 20;

const keptSchema = z.strictObject({
  path: z.string(),
  /** The ticket, as `owner/repo#n` in lower case. */
  ticket: z.string(),
  reason: z.string(),
  /** Unset when it could not be measured in time. */
  bytes: z.number().optional(),
  /** The newest of the folder's, its index's and its HEAD log's change times, epoch ms. */
  untouchedSince: z.number(),
  head: z.string().optional(),
  /** Set only on a worktree kept because its worker still waits to be restored (the backstop); absent on every other entry. */
  waiting: z.literal(true).optional(),
  /**
   * Set only on a worktree kept for git-ignored files outside
   * janitor.disposableIgnored: each file's first path segment, once. Its
   * commits were not checked, so it is not counted as pushed either.
   */
  ignored: z.array(z.string()).optional(),
  /** How many more names there were past the saved `ignored` ones; absent when none. */
  ignoredMore: z.number().optional(),
});

/** A worktree the janitor left in place because removing it could lose work. */
export type KeptWorktree = z.infer<typeof keptSchema>;

const countsSchema = z.strictObject({
  worktrees: z.number().default(0),
  branches: z.number().default(0),
  sessionFiles: z.number().default(0),
  docker: z.number().default(0),
  bytes: z.number().default(0),
  /** Old findings closed, never removed. */
  findings: z.number().default(0),
});

export type JanitorCounts = z.infer<typeof countsSchema>;

const stateSchema = z.strictObject({
  version: z.literal(1),
  /** When the last sweep ran, epoch ms. */
  lastRun: z.number().optional(),
  /** Every worktree folder left, and what the ones not in use hold. */
  worktrees: z.strictObject({ count: z.number(), bytes: z.number() }).default({ count: 0, bytes: 0 }),
  kept: z.array(keptSchema).default([]),
  /** What the last sweep removed, and the findings it closed. */
  last: countsSchema.prefault({}),
  /** What every sweep removed or closed, added up. */
  total: countsSchema.prefault({}),
  /** Kept worktrees already reported to a manager, keyed `<path>@<head>`; kept until the folder is gone. */
  reported: z.record(z.string(), z.number()).default({}),
  /** Why Docker was skipped on the last sweep, when it was. */
  docker: z.string().optional(),
  /** Why the worktree and Docker sweeps were skipped on the last sweep, when they were. */
  tracks: z.string().optional(),
  /** Folder sizes, kept while the folder's change time stays the same. */
  sizes: z.record(z.string(), z.strictObject({ mtime: z.number(), bytes: z.number() })).default({}),
  /** Tickets whose PR heads were fetched once into refs/klyro/pull/, so they are not fetched again. */
  fetched: z.record(z.string(), z.number()).default({}),
});

export type JanitorState = z.infer<typeof stateSchema>;

function emptyState(): JanitorState {
  return stateSchema.parse({ version: 1 });
}

export function janitorStateFile(stateDir: string): string {
  return join(stateDir, "janitor.json");
}

/** The state, and whether a file was there but could not be read (then nothing already reported is reported again). */
async function loadState(stateDir: string): Promise<{ state: JanitorState; unreadable: boolean }> {
  let text: string;
  try {
    text = await readFile(janitorStateFile(stateDir), "utf8");
  } catch (error) {
    if (isNotFound(error)) return { state: emptyState(), unreadable: false };
    throw error;
  }
  try {
    const parsed = stateSchema.safeParse(JSON.parse(text));
    if (parsed.success) return { state: parsed.data, unreadable: false };
  } catch {
    // below
  }
  return { state: emptyState(), unreadable: true };
}

/** The janitor's last results, or an empty state when it never ran or the file is broken. */
export async function readJanitorState(stateDir: string): Promise<JanitorState> {
  return (await loadState(stateDir)).state;
}

export interface JanitorDeps {
  readonly run: Runner;
  readonly stateDir: string;
  readonly clock: Clock;
  readonly config: KlyroConfig["janitor"];
  readonly sessions: Pick<SessionService, "list">;
  readonly registry: Pick<SessionRegistry, "list" | "remove">;
  /** The clerk's last read of each ticket and its PR heads; no GitHub call. */
  readonly clerkState: () => Promise<Pick<ClerkState, "tickets" | "pullHeads">>;
  /** Each registered track's lowercased ref and whether it is closed, from kept copies; no GitHub call. */
  readonly tracks: () => Promise<ReadonlyMap<string, boolean>>;
  /** `read` finds the PRs of a ticket the clerk saw before it kept PR heads. */
  readonly events?: Pick<EventBus, "append" | "read">;
  readonly findings: Pick<FindingStore, "expire">;
}

export interface SweepOptions {
  /** List what would go and the bytes it frees; change nothing. */
  readonly dryRun?: boolean;
  /** Sweep now, even if the last sweep was less than `janitor.intervalMinutes` ago. */
  readonly force?: boolean;
}

export interface JanitorReport {
  /** Another sweep holds the lock. */
  readonly busy: boolean;
  /** Set when the sweep did not run, with why. */
  readonly skipped?: string;
  /** One line per thing removed or closed, or that would be. */
  readonly actions: string[];
  readonly kept: KeptWorktree[];
  readonly notes: string[];
  readonly counts: JanitorCounts;
}

/** A worktree folder the janitor may look at. */
export interface Candidate {
  readonly owner: string;
  readonly repo: string;
  readonly path: string;
  /** The ticket's identity: lower-case `owner/repo#n` for GitHub. */
  readonly ticket: string;
  readonly session: string;
}

type Trusted = TrustedWorktree;

interface GitTarget {
  /** Klyro's clone, checked again before each call. */
  readonly repoDir: string;
  readonly gitDir: string;
  readonly workTree?: string;
}

type Tickets = Pick<ClerkState, "tickets" | "pullHeads">;

interface ReflogEntry {
  readonly sha: string;
  readonly subject: string;
}

/** A rebase's reflog subject, as `rebase (pick): …` or `pull --rebase origin main (finish): …`, with its step: the first `(…): `, since a remote given as a URL holds a colon and a commit's own subject comes after. */
const REBASE_STEP = /^(?:rebase|pull)\b.*?\(([a-z]+)\): (.*)$/;

/**
 * HEAD's reflog, newest first, without the steps of each rebase that finished
 * on `branch`. A commit made by hand while a rebase was stopped stays, and so
 * does every step of a rebase that was aborted or never finished.
 */
export function withoutFinishedRebases(entries: readonly ReflogEntry[], branch: string | undefined): ReflogEntry[] {
  let finished = false;
  return entries.filter(({ subject }) => {
    const [, step, detail] = REBASE_STEP.exec(subject) ?? [];
    if (step === undefined) return true;
    if (step === "finish") finished = branch !== undefined && detail === `returning to refs/heads/${branch}`;
    else if (step === "abort") finished = false;
    const drop = finished;
    if (step === "start") finished = false;
    return !drop;
  });
}

/**
 * The janitor: removes what Klyro's workers leave behind once nothing needs
 * it, and only what Klyro made. Pure code, no model call.
 *
 * - Worktrees under `<state>/worktrees` with no live session whose ticket is
 *   not being worked on, when they hold no uncommitted change, no ignored file
 *   outside `janitor.disposableIgnored`, no commit made on a detached HEAD
 *   that nothing else holds (a finished rebase's steps aside), and every commit is on GitHub (a remote branch,
 *   a PR head the clerk saw, or one fetched into refs/klyro/pull/). Others are
 *   kept and reported.
 * - `klyro/<n>` and `klyro/<ID>` branches in Klyro's own clones whose ticket is done or
 *   closed, once their tip is on GitHub; then `git worktree prune`.
 * - Session folders and sent-message files of sessions Klyro no longer lists.
 * - Docker resources of worker sessions that are not live (see docker.ts).
 *
 * It also closes, and never removes, the open findings one session saw and
 * none reported again for `janitor.findingDays`.
 *
 * A worker's sandbox can write its worktree and the clone's shared `.git`,
 * and the janitor runs git outside it. So it never follows a worktree's
 * `.git` file: it finds the worktree's folder in the clone itself, checks the
 * pointers both ways, refuses a clone whose config names anything Klyro did
 * not set, and runs every git call with an explicit git dir and work tree,
 * no hooks, fsmonitor or filters, and no GIT_* variables.
 *
 * Each removal runs under the sessions lock and checks everything again
 * there, so a session that started, or a commit made, meanwhile is kept.
 */
export class Janitor {
  private lockBlocked = false;
  private filters: string[] | undefined;
  private readonly clones = new Map<string, string | undefined>();

  constructor(private readonly deps: JanitorDeps) {}

  private get worktreesDir(): string {
    return join(this.deps.stateDir, "worktrees");
  }

  private get now(): number {
    return this.deps.clock.now();
  }

  async sweep(options: SweepOptions = {}): Promise<JanitorReport> {
    const empty = { actions: [], kept: [], notes: [], counts: countsSchema.parse({}) };
    try {
      return await withLock(join(this.deps.stateDir, "janitor.lock"), { clock: this.deps.clock, waitMs: 0 }, () => this.sweepLocked(options));
    } catch (error) {
      if (error instanceof LockTimeoutError) return { busy: true, ...empty, notes: ["another janitor is running"] };
      throw error;
    }
  }

  private async sweepLocked(options: SweepOptions): Promise<JanitorReport> {
    const dry = options.dryRun === true;
    const { state, unreadable } = await loadState(this.deps.stateDir);
    const interval = this.deps.config.intervalMinutes * 60_000;
    if (options.force !== true && !dry && state.lastRun !== undefined && this.now - state.lastRun < interval) {
      return { busy: false, skipped: "swept less than janitor.intervalMinutes ago", actions: [], kept: [], notes: [], counts: countsSchema.parse({}) };
    }
    this.lockBlocked = false;
    this.clones.clear();
    const report = { busy: false, actions: [] as string[], kept: [] as KeptWorktree[], notes: [] as string[], counts: countsSchema.parse({}) };
    const clerk = await this.deps.clerkState();
    // Without the tracks a waiting worker looks like any gone one: the worktree and Docker sweeps are skipped, nothing of a worker is removed.
    let tracks: ReadonlyMap<string, boolean> = new Map();
    let skipWorkers = false;
    try {
      tracks = await this.deps.tracks();
    } catch {
      skipWorkers = true;
      report.notes.push(`${TRACKS_UNREAD}: the worktree and docker sweeps wait for the next run`);
    }
    const kept = skipWorkers ? { names: new Set<string>(), waiting: new Map<string, number>() } : await this.keptNames(await this.deps.sessions.list(), clerk, tracks);

    const folders = skipWorkers ? [] : await this.worktreeFolders();
    // A worker that has waited too long to be restored is listed, without a look inside; it is still not removed.
    const after = this.deps.config.reportKeptAfterDays * 86_400_000;
    for (const c of folders) {
      const since = kept.waiting.get(c.session);
      if (since !== undefined && this.now - since > after) await this.keep(report, c, undefined, WAITING_REASON, { waitingSince: since });
    }
    // Only folders the janitor may act on are looked at or measured; a live, waiting or working one is left be.
    const inspected = folders.filter((c) => !kept.names.has(c.session) && !isWorking(clerk, c.ticket));
    const sizes = skipWorkers ? new Map<string, number>() : await this.sizes(inspected, state);
    const removedPaths = new Set<string>();

    for (const c of inspected) {
      const info = clerk.tickets[c.ticket];
      const bytes = sizes.get(c.path);
      const keep = (reason: string, trusted?: Trusted, head?: string, ignored?: readonly string[]) =>
        this.keep(report, c, bytes, reason, { trusted, head, ignored });
      if (info === undefined) {
        await keep("its ticket is not on a track Klyro reads, so the janitor cannot tell whether it is still needed");
        continue;
      }
      const trusted = await this.trust(c);
      if (typeof trusted === "string") {
        await keep(trusted);
        continue;
      }
      const finished = info.closed || info.status === "done";
      let verdict = await this.checkWork(c, trusted, clerk);
      if (verdict.unpushed === true && finished && !dry && (await this.fetchPulls(c, clerk, state, report))) verdict = await this.checkWork(c, trusted, clerk);
      if (verdict.reason !== undefined) {
        await keep(verdict.reason, trusted, verdict.head, verdict.ignored);
        continue;
      }
      const real = await realpath(c.path).catch(() => c.path);
      if (dry) {
        removedPaths.add(c.path).add(real);
        this.count(report, "worktrees", `would remove worktree ${c.path} (${sizeText(bytes)})`, bytes);
        continue;
      }
      const done = await this.withSessionsLock(report, async () => {
        if ((await this.keptNames(await this.deps.sessions.list(), clerk, tracks)).names.has(c.session)) return false;
        // Checked again under the lock: a commit or file made since the scan keeps it.
        const again = await this.trust(c);
        if (typeof again === "string") {
          await keep(again);
          return false;
        }
        const recheck = await this.checkWork(c, again, clerk);
        if (recheck.reason !== undefined) {
          await keep(recheck.reason, again, recheck.head, recheck.ignored);
          return false;
        }
        const removed = await this.git(this.cloneTarget(c.owner, c.repo), ["worktree", "remove", c.path]);
        if (removed.code !== 0) {
          await keep(`git would not remove it: ${firstLine(removed.stderr)}`, again, recheck.head);
          return false;
        }
        await this.forgetGoneWorker(c, finished);
        return true;
      });
      if (done === true) {
        removedPaths.add(c.path).add(real);
        this.count(report, "worktrees", `removed worktree ${c.path} (${sizeText(bytes)})`, bytes);
      }
    }

    await this.sweepBranches(report, clerk, dry, removedPaths, state);
    await this.sweepSessionFiles(report, dry);
    if (this.deps.config.docker && !skipWorkers) await this.sweepDocker(report, folders, removedPaths, clerk, tracks, dry, state);

    if (!dry) {
      if (skipWorkers) {
        // The last full sweep's worktrees and kept list stay until a sweep reads the tracks again.
        state.tracks = TRACKS_UNREAD;
      } else {
        const left = inspected.filter((c) => !removedPaths.has(c.path));
        state.worktrees = { count: folders.length - (inspected.length - left.length), bytes: left.reduce((sum, c) => sum + (sizes.get(c.path) ?? 0), 0) };
        await this.reportKept(report, state, clerk, unreadable);
        state.kept = report.kept;
        delete state.tracks;
      }
    }
    await this.closeFindings(report, dry);
    if (!dry) await this.saveState(report, state);
    return report;
  }

  /** Closes the old findings; a failure is a note, so what the sweep already did still counts. No line names a finding's text or path. */
  private async closeFindings(report: JanitorReport, dry: boolean): Promise<void> {
    const days = this.deps.config.findingDays;
    if (days === 0) return;
    try {
      for (const f of await this.deps.findings.expire(days, { dryRun: dry })) {
        this.count(report, "findings", `${dry ? "would close" : "closed"} finding ${f.id}: seen once, ${f.days} day${f.days === 1 ? "" : "s"} ago`);
      }
    } catch (error) {
      report.notes.push(findingsNote(error));
    }
  }

  /** Writes janitor.json with this sweep's counts added, and the log line of what it removed or closed. */
  private async saveState(report: JanitorReport, state: JanitorState): Promise<void> {
    state.lastRun = this.now;
    state.last = { ...report.counts };
    for (const key of Object.keys(report.counts) as Array<keyof JanitorCounts>) state.total[key] += report.counts[key];
    await writeFileAtomic(janitorStateFile(this.deps.stateDir), `${JSON.stringify(state, null, 2)}\n`);
    if (report.actions.length > 0) await logLine(this.deps.stateDir, { at: new Date(this.now).toISOString(), ...report.counts, removed: report.actions });
  }

  /**
   * The sessions whose worktree and Docker resources are in use: live ones,
   * and gone workers that wait to be restored (`awaitsRestore`). `waiting`
   * holds when each of the latter went quiet: the later of its start and its
   * last activity, epoch ms.
   */
  private async keptNames(
    views: readonly SessionView[],
    clerk: Pick<ClerkState, "tickets">,
    tracks: ReadonlyMap<string, boolean>,
  ): Promise<{ names: Set<string>; waiting: Map<string, number> }> {
    const names = liveNames(views);
    const waiting = new Map<string, number>();
    for (const view of views) {
      const record = view.record;
      if (names.has(record.name)) continue;
      if (!(await awaitsRestore(this.deps.stateDir, view, clerk.tickets[record.ref.toLowerCase()], tracks))) continue;
      names.add(record.name);
      const started = Date.parse(record.startedAt);
      const activity = await readActivity(this.deps.stateDir, record.name).catch(() => undefined);
      const last = activity === undefined ? Number.NaN : Date.parse(activity.at);
      waiting.set(record.name, Number.isFinite(last) && last > started ? last : started);
    }
    return { names, waiting };
  }

  private count(report: JanitorReport, what: keyof JanitorCounts, line: string, bytes?: number): void {
    report.actions.push(line);
    report.counts[what] += 1;
    report.counts.bytes += bytes ?? 0;
  }

  /** No git call: a worktree kept for an altered pointer is not looked into at all. */
  private async keep(
    report: { kept: KeptWorktree[] },
    c: Candidate,
    bytes: number | undefined,
    reason: string,
    { trusted, head, waitingSince, ignored }: { trusted?: Trusted | undefined; head?: string | undefined; waitingSince?: number | undefined; ignored?: readonly string[] | undefined } = {},
  ): Promise<void> {
    const times = [c.path, ...(trusted !== undefined ? [join(trusted.admin, "index"), join(trusted.admin, "logs", "HEAD")] : [])];
    const untouchedSince = waitingSince ?? Math.max(0, ...(await Promise.all(times.map((p) => stat(p).then((s) => s.mtimeMs, () => 0)))));
    report.kept.push({
      path: c.path,
      ticket: c.ticket,
      reason,
      untouchedSince,
      ...(bytes !== undefined ? { bytes } : {}),
      ...(head !== undefined ? { head } : {}),
      ...(waitingSince !== undefined ? { waiting: true as const } : {}),
      ...(ignored !== undefined && ignored.length > 0 ? { ignored: ignored.slice(0, IGNORED_SAVED) } : {}),
      ...(ignored !== undefined && ignored.length > IGNORED_SAVED ? { ignoredMore: ignored.length - IGNORED_SAVED } : {}),
    });
  }

  /**
   * The worktree's folder in Klyro's clone, found from the clone's side and
   * checked both ways; or why it cannot be trusted. Its own `.git` file is
   * only compared, never followed.
   */
  private async trust(c: Candidate): Promise<Trusted | string> {
    const repoDir = this.repoDir(c.owner, c.repo);
    const problem = await this.cloneProblem(repoDir);
    if (problem !== undefined) return `Klyro's clone cannot be trusted: ${problem}`;
    const trusted = await trustWorktree(this.deps.run, repoDir, c.path);
    return trusted === NOT_A_WORKTREE ? `${NOT_A_WORKTREE}; look at it and delete it by hand` : trusted;
  }

  private async cloneProblem(repoDir: string): Promise<string | undefined> {
    if (!this.clones.has(repoDir)) this.clones.set(repoDir, await cloneProblem(this.deps.run, repoDir));
    return this.clones.get(repoDir);
  }

  /**
   * Whether removing the worktree could lose work: an uncommitted change
   * (untracked files count), an ignored file that is not a dependency or
   * build folder, a commit not on GitHub, or a commit made on a detached
   * HEAD that no branch, remote branch or PR head holds.
   */
  private async checkWork(c: Candidate, trusted: Trusted, clerk: Tickets): Promise<{ reason?: string; head?: string; unpushed?: boolean; ignored?: string[] }> {
    const at = { repoDir: this.repoDir(c.owner, c.repo), gitDir: trusted.admin, workTree: c.path };
    // A submodule's own repo (its config, its attributes) is the worker's: git is never let near it.
    const files = await this.git(at, ["ls-files", "--stage"]);
    if (files.code !== 0) return { reason: `git could not list its files: ${firstLine(files.stderr)}` };
    if (files.stdout.split("\n").some((l) => l.startsWith("160000 "))) return { reason: "contains a submodule; look at it and delete it by hand" };
    const status = await this.git(at, ["status", "--porcelain", "--untracked-files=normal", "--ignored", "--ignore-submodules=all"]);
    if (status.code !== 0) return { reason: `git could not read its status: ${firstLine(status.stderr)}` };
    const lines = status.stdout.split("\n").filter((l) => l.trim() !== "");
    const changed = lines.filter((l) => !l.startsWith("!! ")).length;
    const local = lines.filter((l) => l.startsWith("!! ")).map((l) => unquote(l.slice(3))).filter((p) => !this.disposable(p));
    const headRead = await this.git(at, ["rev-parse", "--verify", "HEAD"]);
    const head = headRead.code === 0 ? headRead.stdout.trim() : "";
    const withHead = head !== "" ? { head } : {};
    if (changed > 0) return { reason: `${changed} uncommitted change${changed === 1 ? "" : "s"}`, ...withHead };
    if (local.length > 0) {
      // A worker controls its worktree: `keep` saves at most IGNORED_SAVED of these, then a count.
      const ignored = [...new Set(local.map((l) => l.split("/")[0] + (l.includes("/") ? "/" : "")))];
      return { reason: `local-only files: ${local.slice(0, 3).join(", ")}${local.length > 3 ? ` and ${local.length - 3} more` : ""}`, ignored, ...withHead };
    }
    if (head === "") return { reason: "git could not read its HEAD" };
    const heads = clerk.pullHeads[c.ticket]?.heads ?? [];
    const unpushed = await this.notOnGitHub(at, [head], heads, false);
    if (unpushed > 0) return { reason: `${unpushed} commit${unpushed === 1 ? "" : "s"} not on GitHub`, head, unpushed: true };
    const detached = await this.detachedCommits(at, trusted.branch, heads);
    if (detached > 0) return { reason: `local-only commits: ${detached} made on a detached HEAD that no branch holds`, head };
    return { head };
  }

  /**
   * How many commits reachable from `shas` are held by no remote branch, no
   * fetched PR head and no PR head the clerk saw (and, with `branches`, no
   * local branch); 0 means all are. Unknown heads are skipped.
   */
  private async notOnGitHub(at: GitTarget, shas: readonly string[], heads: readonly string[], branches: boolean): Promise<number> {
    const counted = await this.git(at, [
      "rev-list", "--count", "--ignore-missing", ...shas, "--not", "--remotes", `--glob=${PULL_REFS}/*`, ...(branches ? ["--branches"] : []), ...heads.filter(isSha),
    ]);
    const count = counted.code === 0 ? Number(counted.stdout.trim()) : Number.NaN;
    return Number.isFinite(count) ? count : Math.max(1, shas.length);
  }

  /**
   * Commits in HEAD's reflog but not its branch's (made while detached) that
   * nothing else holds. A finished rebase's steps do not count: the branch
   * went on from its result, and its own reflog keeps what was rebased.
   */
  private async detachedCommits(at: GitTarget, branch: string | undefined, heads: readonly string[]): Promise<number> {
    const log = async (ref: string): Promise<ReflogEntry[]> => {
      const read = await this.git(at, ["log", "-g", "--format=%H%x09%gs", ref]);
      if (read.code !== 0) return [];
      return read.stdout.split("\n").flatMap((line) => {
        const [sha = "", subject = ""] = line.trim().split("\t", 2);
        return isSha(sha) ? [{ sha, subject }] : [];
      });
    };
    const onBranch = new Set(branch !== undefined ? (await log(`refs/heads/${branch}`)).map((e) => e.sha) : []);
    const made = withoutFinishedRebases(await log("HEAD"), branch);
    const only = [...new Set(made.map((e) => e.sha))].filter((sha) => !onBranch.has(sha)).slice(0, 500);
    if (only.length === 0) return 0;
    return this.notOnGitHub(at, only, heads, true);
  }

  private disposable(path: string): boolean {
    const parts = path.replace(/\/+$/, "").split("/");
    const name = parts.at(-1) ?? "";
    return this.deps.config.disposableIgnored.some((p) => (p.startsWith("*.") ? name.endsWith(p.slice(1)) : parts.includes(p)));
  }

  /**
   * A finished ticket's commits that are on no remote branch may be in a PR
   * GitHub merged before the clerk kept PR heads. Fetches each of its PRs'
   * heads once into refs/klyro/pull/<n>, from github.com over HTTPS only.
   * Returns whether anything was fetched.
   */
  private async fetchPulls(c: Candidate, clerk: Tickets, state: JanitorState, report: { notes: string[] }): Promise<boolean> {
    if (state.fetched[c.ticket] !== undefined) return false;
    state.fetched[c.ticket] = this.now;
    let any = false;
    for (const n of await this.pullNumbers(c, clerk)) {
      const fetched = await this.git(
        this.cloneTarget(c.owner, c.repo),
        [
          ...SAFE_GIT_NETWORK,
          ...repoAccess.github.gitCredentials,
          "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head",
          repoAccess.github.remoteUrl(c.owner, c.repo),
          `+refs/pull/${n}/head:${PULL_REFS}/${n}`,
        ],
        5 * 60_000,
      );
      if (fetched.code === 0) any = true;
      else report.notes.push(`could not fetch PR #${n}'s head for ${c.ticket}: ${firstLine(fetched.stderr)}`);
    }
    return any;
  }

  /** The ticket's PRs in its own repo, from the track's events (`merged`, `pr-opened`, `pr-closed`). */
  private async pullNumbers(c: Candidate, clerk: Tickets): Promise<number[]> {
    const track = clerk.tickets[c.ticket]?.track;
    if (track === undefined || this.deps.events === undefined) return [];
    const events = await this.deps.events.read(parseTicketRef(track), 0).catch(() => []);
    const numbers = new Set<number>();
    for (const e of events) {
      if (e.ticket?.toLowerCase() !== c.ticket || e.pr === undefined) continue;
      try {
        const pr = githubParts(parseChangeRef(e.pr));
        if (pr.owner.toLowerCase() === c.owner && pr.repo.toLowerCase() === c.repo) numbers.add(pr.number);
      } catch {
        // not a PR ref
      }
    }
    return [...numbers];
  }

  /** A gone worker record of a finished ticket is forgotten with its folder; a running or exited one is the owner's. */
  private async forgetGoneWorker(c: Candidate, finished: boolean): Promise<void> {
    if (!finished) return;
    for (const v of await this.deps.sessions.list()) {
      if (v.record.role !== "worker" || v.state !== "gone" || v.record.name !== c.session) continue;
      await this.deps.registry.remove(v.record.name);
    }
  }

  /** `gone` holds the worktrees this sweep removed, or would remove in a dry run: their branches are free. */
  private async sweepBranches(report: JanitorReport, clerk: Tickets, dry: boolean, gone: ReadonlySet<string>, state: JanitorState): Promise<void> {
    for (const { owner, repo, dir } of await this.cloneDirs()) {
      const problem = await this.cloneProblem(dir);
      if (problem !== undefined) {
        report.notes.push(`left ${dir} alone: ${problem}`);
        continue;
      }
      const at = this.cloneTarget(owner, repo);
      if (!dry) await this.git(at, ["worktree", "prune"]);
      const refs = await this.git(at, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/klyro/"]);
      if (refs.code !== 0) continue;
      const checkedOut = new Set((await this.worktreeList(at)).filter((e) => !gone.has(e.path)).map((e) => e.branch));
      for (const line of refs.stdout.split("\n")) {
        const [branch = "", sha = ""] = line.trim().split(" ");
        const ref = branchTicket(branch, owner, repo, clerk);
        if (ref === undefined || !isSha(sha) || checkedOut.has(branch)) continue;
        const ticket = ticketIdentity(ref);
        const info = clerk.tickets[ticket];
        if (info === undefined || !(info.closed || info.status === "done")) continue;
        const heads = clerk.pullHeads[ticket]?.heads ?? [];
        const candidate: Candidate = { owner, repo, path: "", ticket, session: SessionService.nameFor("worker", ref) };
        let unpushed = await this.notOnGitHub(at, [sha], heads, false);
        if (unpushed > 0 && !dry && (await this.fetchPulls(candidate, clerk, state, report))) unpushed = await this.notOnGitHub(at, [sha], heads, false);
        if (unpushed > 0) {
          report.notes.push(`kept ${branch} in ${dir}: ${ticket} is finished but ${unpushed} commit${unpushed === 1 ? " is" : "s are"} not on GitHub`);
          continue;
        }
        if (dry) {
          this.count(report, "branches", `would delete branch ${branch} in ${dir}`);
          continue;
        }
        const deleted = await this.withSessionsLock(report, async () => {
          if (liveNames(await this.deps.sessions.list()).has(candidate.session)) return false;
          // Checked again under the lock: the branch must still be where the check saw it.
          const tip = await this.git(at, ["rev-parse", "--verify", `refs/heads/${branch}`]);
          if (tip.code !== 0 || tip.stdout.trim() !== sha || (await this.notOnGitHub(at, [sha], heads, false)) > 0) {
            report.notes.push(`kept ${branch} in ${dir}: it changed while the janitor looked`);
            return false;
          }
          // -D: a squash merge leaves the branch unmerged in git's eyes; the check above saw every commit on GitHub.
          const result = await this.git(at, ["branch", "-D", branch]);
          if (result.code !== 0) report.notes.push(`git would not delete ${branch} in ${dir}: ${firstLine(result.stderr)}`);
          return result.code === 0;
        });
        if (deleted === true) this.count(report, "branches", `deleted branch ${branch} in ${dir}`);
      }
    }
  }

  /** `sessions/<name>/` and `handoff/<name>/` folders and `sent/` files of sessions no longer in sessions.json. */
  private async sweepSessionFiles(report: JanitorReport, dry: boolean): Promise<void> {
    const work = async () => {
      const names = new Set((await this.deps.registry.list()).map((r) => r.name));
      const sent = new Set([...names].map((n) => sentFile(this.deps.stateDir, n)));
      const stale: string[] = [];
      for (const dir of await readdir(join(this.deps.stateDir, "sessions")).catch((): string[] => [])) {
        if (SESSION_NAME.test(dir) && !names.has(dir)) stale.push(join(this.deps.stateDir, "sessions", dir));
      }
      for (const dir of await readdir(handoffRoot(this.deps.stateDir)).catch((): string[] => [])) {
        if (SESSION_NAME.test(dir) && !names.has(dir)) stale.push(join(handoffRoot(this.deps.stateDir), dir));
      }
      for (const file of await readdir(join(this.deps.stateDir, "sent")).catch((): string[] => [])) {
        const path = join(this.deps.stateDir, "sent", file);
        if (/^[0-9a-f]{16}(\.lock)?$/.test(file) && !sent.has(path.replace(/\.lock$/, ""))) stale.push(path);
      }
      for (const path of stale) {
        if (!dry) await rm(path, { recursive: true, force: true });
        report.counts.sessionFiles += 1;
      }
      if (stale.length > 0) report.actions.push(`${dry ? "would remove" : "removed"} ${stale.length} leftover session file${stale.length === 1 ? "" : "s"}`);
    };
    if (dry) await work();
    else await this.withSessionsLock(report, work);
  }

  /**
   * Removes the Docker resources of sessions that are not live. A session
   * whose worktree is still there and whose ticket is not finished may come
   * back (a stopped or paused worker resumes): only its stopped containers
   * go; its networks, volumes and images stay until the worktree is gone or
   * the ticket is done or closed.
   */
  private async sweepDocker(
    report: JanitorReport,
    folders: readonly Candidate[],
    removed: ReadonlySet<string>,
    clerk: Tickets,
    tracks: ReadonlyMap<string, boolean>,
    dry: boolean,
    state: JanitorState,
  ): Promise<void> {
    const sessions = new Map<string, { ticket: string; worktree: boolean }>();
    for (const r of await this.deps.registry.list()) {
      if (r.role === "worker") sessions.set(r.name, { ticket: r.ref.toLowerCase(), worktree: false });
    }
    for (const c of folders) sessions.set(c.session, { ticket: c.ticket, worktree: !removed.has(c.path) });
    const docker = new DockerJanitor(this.deps.run, await dockerRoots(this.deps.stateDir));
    const found = await docker.find(new Set(sessions.keys()));
    if (!found.available) {
      // Docker is optional: absent or stopped, nothing of it is cleaned and nothing fails.
      if (found.note !== undefined) report.notes.push(`docker skipped: ${found.note}`);
      if (!dry) state.docker = found.note;
      return;
    }
    if (!dry) delete state.docker;
    for (const line of found.ambiguous) report.notes.push(`left docker ${line}`);
    // A worker that waits to be restored counts as live: `kept` holds both.
    const pick = (kept: ReadonlySet<string>): DockerItem[] =>
      found.items.filter((i) => {
        if (i.kind === "image" && i.dangling === true && i.createdAt !== undefined && this.now - i.createdAt >= DANGLING_AFTER_MS) return true;
        if (kept.has(i.session)) return false;
        const info = sessions.get(i.session);
        const ticket = info === undefined ? undefined : clerk.tickets[info.ticket];
        const finished = ticket !== undefined && (ticket.closed || ticket.status === "done");
        if (finished || info?.worktree !== true) return true;
        return i.kind === "container" && i.running !== true;
      });
    const describe = (i: DockerItem) => `${i.kind} ${i.name}${i.bytes !== undefined ? ` (${formatBytes(i.bytes)})` : ""}`;
    if (dry) {
      for (const i of pick((await this.keptNames(await this.deps.sessions.list(), clerk, tracks)).names)) this.count(report, "docker", `would remove docker ${describe(i)}`, i.bytes);
      return;
    }
    await this.withSessionsLock(report, async () => {
      const items = pick((await this.keptNames(await this.deps.sessions.list(), clerk, tracks)).names);
      if (items.length === 0) return;
      const result = await docker.remove(items);
      report.notes.push(...result.notes);
      for (const i of result.removed) this.count(report, "docker", `removed docker ${describe(i)}`, i.bytes);
    });
  }

  /**
   * Tells a track's manager once about a kept worktree nothing touched for
   * `reportKeptAfterDays`, so someone decides about the work in it. A report
   * is remembered until the folder is gone; with an unreadable state file,
   * every kept worktree counts as reported, so no manager is woken twice.
   */
  private async reportKept(report: JanitorReport, state: JanitorState, clerk: Pick<ClerkState, "tickets">, unreadable: boolean): Promise<void> {
    const after = this.deps.config.reportKeptAfterDays * 24 * 60 * 60_000;
    for (const key of Object.keys(state.reported)) {
      const path = key.slice(0, key.lastIndexOf("@"));
      if (!(await stat(path).then(() => true, () => false))) delete state.reported[key];
    }
    const byTrack = new Map<string, Array<{ key: string; event: NewEvent }>>();
    for (const k of report.kept) {
      const key = `${k.path}@${k.head ?? ""}`;
      if (unreadable) state.reported[key] ??= this.now;
      const track = clerk.tickets[k.ticket]?.track;
      if (track === undefined || this.now - k.untouchedSince < after || state.reported[key] !== undefined) continue;
      const list = byTrack.get(track) ?? [];
      const days = Math.floor((this.now - k.untouchedSince) / 86_400_000);
      const detail =
        k.waiting === true
          ? `${k.path} has waited ${days} days and is kept: its worker still waits to be restored. Run klyro session restore --dry-run to see why, then stop the worker (klyro session stop) or set its ticket back to ready`
          : `${k.path} (${sizeText(k.bytes)}) has had no change for ${days} days and is kept: ${k.reason}. Push or drop that work, then the janitor removes it`;
      list.push({ key, event: { type: "worktree-kept", ticket: k.ticket, detail } });
      byTrack.set(track, list);
    }
    for (const [track, items] of byTrack) {
      try {
        await this.deps.events?.append(parseTicketRef(track), items.map((i) => i.event));
        for (const { key } of items) state.reported[key] = this.now;
      } catch (error) {
        report.notes.push(`${track}: could not tell the manager about kept worktrees (${(error as Error).message})`);
      }
    }
  }

  /** Runs `fn` under the sessions lock; once the lock could not be had, the rest waits for the next sweep. */
  private async withSessionsLock<T>(report: { notes: string[] }, fn: () => Promise<T>): Promise<T | undefined> {
    if (this.lockBlocked) return undefined;
    try {
      return await withLock(join(this.deps.stateDir, "sessions.lock"), { clock: this.deps.clock, waitMs: SESSIONS_LOCK_WAIT_MS }, fn);
    } catch (error) {
      if (!(error instanceof LockTimeoutError)) throw error;
      this.lockBlocked = true;
      report.notes.push("a session start or stop held the sessions lock; the rest is left for the next sweep");
      return undefined;
    }
  }

  private repoDir(owner: string, repo: string): string {
    return join(this.deps.stateDir, "repos", owner, repo);
  }

  private cloneTarget(owner: string, repo: string): GitTarget {
    return { repoDir: this.repoDir(owner, repo), gitDir: join(this.repoDir(owner, repo), ".git") };
  }

  /** Klyro's clones, `<state>/repos/<owner>/<repo>`; never a checkout of the owner's own. */
  private async cloneDirs(): Promise<Array<{ owner: string; repo: string; dir: string }>> {
    const out: Array<{ owner: string; repo: string; dir: string }> = [];
    const root = join(this.deps.stateDir, "repos");
    for (const owner of await dirs(root)) {
      for (const repo of await dirs(join(root, owner))) {
        const dir = join(root, owner, repo);
        if (await stat(join(dir, ".git")).then(() => true, () => false)) out.push({ owner, repo, dir });
      }
    }
    return out;
  }

  /** The ticket folders under `<state>/worktrees`. */
  private worktreeFolders(): Promise<Candidate[]> {
    return listWorktreeFolders(this.worktreesDir);
  }

  private async worktreeList(at: GitTarget): Promise<Array<{ path: string; branch?: string }>> {
    const listed = await this.git(at, ["worktree", "list", "--porcelain"]);
    if (listed.code !== 0) return [];
    const out: Array<{ path: string; branch?: string }> = [];
    for (const line of listed.stdout.split("\n")) {
      if (line.startsWith("worktree ")) out.push({ path: line.slice("worktree ".length) });
      else if (line.startsWith("branch refs/heads/") && out.length > 0) {
        const last = out[out.length - 1];
        if (last !== undefined) out[out.length - 1] = { ...last, branch: line.slice("branch refs/heads/".length) };
      }
    }
    return out;
  }

  /**
   * Each folder's size in bytes, from `du -sk` one folder at a time: a size
   * is reused while the folder's change time stays the same, one folder gets
   * DU_ONE_MS and the sweep DU_BUDGET_MS. Past that a size is unknown.
   */
  private async sizes(candidates: readonly Candidate[], state: JanitorState): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    const kept: JanitorState["sizes"] = {};
    const deadline = this.now + DU_BUDGET_MS;
    for (const c of candidates) {
      const mtime = await stat(c.path).then((s) => s.mtimeMs, () => undefined);
      if (mtime === undefined) continue;
      const cached = state.sizes[c.path];
      if (cached !== undefined && cached.mtime === mtime) {
        sizes.set(c.path, cached.bytes);
        kept[c.path] = cached;
        continue;
      }
      const left = deadline - this.now;
      if (left <= 0) continue;
      // du does not follow links; a folder it cannot read in full still prints its total.
      const result = await this.deps.run("du", ["-sk", c.path], { timeoutMs: Math.min(DU_ONE_MS, left) });
      const kb = /^(\d+)\s/.exec(result.stdout)?.[1];
      if (result.code === 124 || kb === undefined) continue;
      const bytes = Number(kb) * 1024;
      sizes.set(c.path, bytes);
      kept[c.path] = { mtime, bytes };
    }
    state.sizes = kept;
    return sizes;
  }

  /**
   * Every call: the clone checked again just before it (another worker may
   * have changed it since the scan), an explicit git dir (and work tree), no
   * hooks, fsmonitor, untracked cache, submodules, gc or filters, no GIT_*
   * variables.
   */
  private async git(at: GitTarget, args: readonly string[], timeoutMs = 10 * 60_000) {
    const filters = await this.ownerFilters();
    const guard = await guardRepo(this.deps.run, at.repoDir, at.workTree !== undefined ? at.gitDir : undefined);
    if ("problem" in guard) return { code: 1, stdout: "", stderr: `Klyro's clone cannot be trusted: ${guard.problem}` };
    return this.deps.run(
      "git",
      [`--git-dir=${at.gitDir}`, ...(at.workTree !== undefined ? [`--work-tree=${at.workTree}`] : []), ...SAFE_GIT_CONFIG, ...filters, ...guard.args, ...args],
      { timeoutMs, env: safeGitEnv(), cwd: at.workTree ?? at.gitDir },
    );
  }

  /**
   * Filter drivers the owner's global or system config defines (git-lfs,
   * say) are turned off for the janitor's calls: a worktree's
   * `.gitattributes` could name one.
   */
  private async ownerFilters(): Promise<string[]> {
    if (this.filters !== undefined) return this.filters;
    const drivers = new Set<string>();
    for (const scope of ["--system", "--global"]) {
      const listed = await this.deps.run("git", ["config", scope, "--includes", "--name-only", "--get-regexp", "^filter\\."], {
        env: safeGitEnv(),
        cwd: this.deps.stateDir,
        timeoutMs: 30_000,
      });
      for (const key of listed.stdout.split("\n")) {
        const match = /^filter\.(.+)\.[^.]+$/.exec(key.trim());
        if (match?.[1] !== undefined) drivers.add(match[1]);
      }
    }
    this.filters = [...drivers].flatMap((d) => driverOff("filter", d));
    return this.filters;
  }
}

/**
 * What a stopped worker leaves that its stop does not remove: its sent-message
 * file and, once its worktree is gone, its Docker resources. A worker stopped
 * with its worktree kept may resume, so its containers and volumes stay. The
 * caller holds the sessions lock. Never throws; what it noted is written to
 * janitor.log.
 */
export async function cleanEndedSession(
  deps: Pick<JanitorDeps, "run" | "stateDir" | "config" | "clock">,
  record: SessionRecord,
  options: { readonly keepWorktree?: boolean } = {},
): Promise<void> {
  if (!deps.config.enabled) return;
  const notes: string[] = [];
  try {
    await rm(sentFile(deps.stateDir, record.name), { force: true });
    await rm(`${sentFile(deps.stateDir, record.name)}.lock`, { force: true });
    if (!deps.config.docker || options.keepWorktree === true) return;
    if (record.worktree !== undefined && (await stat(record.worktree.path).then(() => true, () => false))) return;
    const docker = new DockerJanitor(deps.run, await dockerRoots(deps.stateDir));
    const found = await docker.find(new Set([record.name]));
    if (found.note !== undefined) notes.push(`docker skipped: ${found.note}`);
    notes.push(...found.ambiguous.map((a) => `left docker ${a}`));
    const mine = found.items.filter((i) => i.session === record.name);
    if (mine.length > 0) {
      const result = await docker.remove(mine);
      notes.push(...result.notes, ...result.removed.map((i) => `removed docker ${i.kind} ${i.name}`));
    }
  } catch (error) {
    notes.push(`cleanup failed: ${(error as Error).message}`);
  } finally {
    if (notes.length > 0) {
      await logLine(deps.stateDir, { at: new Date(deps.clock.now()).toISOString(), session: record.name, notes }).catch(() => undefined);
    }
  }
}

/**
 * Each registered track's lowercased ref and whether it is closed, from the
 * copy the GraphQL cache kept of it; no GitHub call. A track with no kept
 * copy, or one that cannot be read, counts as open.
 */
export async function trackClosures(registry: Pick<TrackRegistry, "list">, cache: Pick<ReadCache, "peek">): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  for (const entry of await registry.list()) {
    const kept = await cache.peek<TrackJson>(trackKey(entry.ref)).catch(() => undefined);
    out.set(ticketIdentity(entry.ref), kept?.closed === true);
  }
  return out;
}

/** The worktrees folder as Klyro names it and as the system resolves it, for paths Docker reports. */
async function dockerRoots(stateDir: string): Promise<string[]> {
  const dir = join(stateDir, "worktrees");
  const real = await realpath(dir).catch(() => dir);
  return real === dir ? [dir] : [dir, real];
}

async function logLine(stateDir: string, line: Record<string, unknown>): Promise<void> {
  await appendFile(join(stateDir, "janitor.log"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

function isWorking(clerk: Pick<ClerkState, "tickets">, ticket: string): boolean {
  const info = clerk.tickets[ticket];
  return info !== undefined && !info.closed && info.status === "working";
}

/**
 * The ticket whose branch `klyro/<short id>` is in the clone of owner/repo. A
 * GitHub number names it alone; an id Klyro would not write (0, or
 * zero-padded) names none. A Linear id does not say its workspace, so it
 * counts only when exactly one ticket the clerk read in this repo has it.
 */
function branchTicket(branch: string, owner: string, repo: string, clerk: Pick<ClerkState, "tickets">): TicketRef | undefined {
  const id = /^klyro\/([^/]+)$/.exec(branch)?.[1];
  if (id === undefined) return undefined;
  const numbered = ticketFromPathSegments("github", [owner, repo, id]);
  if (numbered !== undefined) return numbered;
  const named = Object.keys(clerk.tickets)
    .map(parseTicketRef)
    .filter((ref) => ticketRepoKey(ref) === `${owner}/${repo}` && ticketShortId(ref) === id);
  return named.length === 1 ? named[0] : undefined;
}

function isSha(text: string): boolean {
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(text);
}

/** git quotes a path with unusual characters in porcelain output. */
function unquote(path: string): string {
  return path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
}

function liveNames(sessions: readonly SessionView[]): Set<string> {
  return new Set(sessions.filter((v) => LIVE.has(v.state)).map((v) => v.record.name));
}

/**
 * The worktree folders under `root` (`<state>/worktrees`): `<owner>/<repo>/<n>`
 * for a GitHub ticket, `<owner>/<repo>/<workspace>/<ID>` for a Linear one. Only
 * a folder Klyro could have made counts: names the parser reads, a number
 * without a leading zero, an id in capitals. It reads folder names only.
 */
export async function listWorktreeFolders(root: string): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const owner of await dirs(root)) {
    for (const repo of await dirs(join(root, owner))) {
      const add = (names: readonly string[]): boolean => {
        const ref = ticketAtPath([owner, repo, ...names]);
        if (ref === undefined) return false;
        out.push({ owner, repo, path: join(root, owner, repo, ...names), ticket: ticketIdentity(ref), session: SessionService.nameFor("worker", ref) });
        return true;
      };
      for (const name of await dirs(join(root, owner, repo))) {
        if (add([name])) continue;
        // Not a GitHub ticket's worktree, so it may be the folder of a Linear workspace.
        for (const id of await dirs(join(root, owner, repo, name))) add([name, id]);
      }
    }
  }
  return out;
}

async function dirs(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

/** Why the old findings were not closed. An unexpected error is named by its code, such as ENOSPC, or its class: its text names the file's path. */
function findingsNote(error: unknown): string {
  if (error instanceof LockTimeoutError) return "another klyro held the findings; the next sweep closes the old ones";
  if (error instanceof FindingsUnreadableError) return "findings.json could not be read; klyro finding list says why";
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const why = typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : error instanceof Error ? error.constructor.name : "unknown error";
  return `the old findings could not be closed (${why}); the next sweep tries again`;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

/** Bytes as people read them: "1.2 GB", "340 MB". */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${unit === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** A size, or "size unknown" when it could not be measured in time. */
export function sizeText(bytes: number | undefined): string {
  return bytes === undefined ? "size unknown" : formatBytes(bytes);
}

/** The lines `klyro janitor run` and the clerk print for a sweep. */
export function formatJanitorReport(report: JanitorReport, dry: boolean): string[] {
  if (report.busy) return ["Another janitor is running; nothing to do."];
  if (report.skipped !== undefined) return [];
  const lines = report.actions.map(safeText);
  for (const k of report.kept) lines.push(`kept ${k.path} (${sizeText(k.bytes)}): ${safeText(k.reason)}`);
  for (const note of report.notes) lines.push(`  ${safeText(note)}`);
  const would = dry ? "would be " : "";
  lines.push(`Janitor: ${janitorCounts(report.counts)} ${would}removed; ${report.counts.findings} finding${report.counts.findings === 1 ? "" : "s"} ${would}closed.`);
  return lines;
}

/** What a sweep removed, or every sweep so far, in one line; the findings it closed are said apart. */
export function janitorCounts(c: { worktrees: number; branches: number; sessionFiles: number; docker: number; bytes: number }): string {
  return `${c.worktrees} worktrees, ${c.branches} branches, ${c.sessionFiles} session files, ${c.docker} Docker resources, ${formatBytes(c.bytes)}`;
}
