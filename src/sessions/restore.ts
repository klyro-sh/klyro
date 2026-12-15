import { homedir } from "node:os";
import { createReadStream } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { LockTimeoutError } from "../lock.js";
import { safeText } from "../text.js";
import { parseIssueRef, sameIssue } from "../tickets/ref.js";
import type { TrackService } from "../tracks/service.js";
import { parseTranscriptLine, projectFolderName } from "../transcripts.js";
import { type ActivityRecord, readActivity } from "./activity.js";
import { checkLaunchRecord, type LaunchRecord, launchRecordSchema } from "./launch-record.js";
import type { SessionRecord } from "./registry.js";
import { exitedFile, launchRecordFile, readExited, type ResumeStart, type SessionService, type SessionView } from "./service.js";
import { githubParts } from "../github/refs.js";

/**
 * Starts again the managers and workers a reboot or a tmux crash ended:
 * registered sessions whose tmux session is gone and that should still run.
 * Each resumes its own conversation (`--resume <id>`) with exactly the
 * arguments, folder and variables its launch record holds, and only after
 * every check below passes. The runner job runs it first (`runnerOnce`), and
 * `klyro session restore` runs it by hand. SPEC.md "Restoring sessions".
 */

/** The first message a restored session gets, by role. */
export const RESTORE_PROMPT = {
  worker:
    "Klyro restarted this session after a reboot or a tmux restart; processes you started before are gone. Check your branch, your pull request and its checks, then carry on where you stopped.",
  manager:
    "Klyro restarted this session after a reboot or a tmux restart; processes you started before are gone. Re-read current-state.md, make sure exactly one `klyro events wait` watcher is running, then carry on.",
} as const;

export const LOCK_HELD = "the sessions lock is held; the next run tries again";
export const NOT_GONE = "it is running again or was stopped";
/**
 * Reasons that clear on their own: the manager skill's `worker-gone` row
 * tells the manager to wait on a line starting with either, so a test pins
 * both to that text.
 */
export const RATE_LIMITED = "GitHub is rate limited; its track was not read fresh";
export const TRACK_UNREAD = "its track could not be read";
const NOT_A_CONVERSATION = "its transcript is not a Claude Code conversation";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Ticket statuses whose worker should still run. */
const WANTED: ReadonlySet<string> = new Set(["working", "review", "held"]);

export type TrackReader = Pick<TrackService, "readAll">;
type TrackResults = Awaited<ReturnType<TrackReader["readAll"]>>;

export interface RestoreDeps {
  readonly sessions: Pick<SessionService, "list" | "resume" | "launchCurrent" | "sandboxSupport" | "projectsDir" | "stateDir">;
  /** Created only when a candidate is left after the local skips. */
  readonly tracks: () => Promise<TrackReader>;
  readonly clock: Clock;
}

export interface RestoreEntry {
  readonly session: string;
  readonly ref: string;
}

export interface RestoreReport {
  readonly dryRun: boolean;
  /** Started; in a dry run, the ones it would start. */
  readonly restored: RestoreEntry[];
  /** Not started, for a reported reason. Without a session when tmux could not be read. */
  readonly failed: Array<Partial<RestoreEntry> & { readonly reason: string }>;
  /** Not started and not reported: nothing to restore. */
  readonly skipped: Array<RestoreEntry & { readonly why: string }>;
}

/** `<state>/restore.json`: what the last run that was not a dry run did. */
export function restoreFile(stateDir: string): string {
  return join(stateDir, "restore.json");
}

/**
 * Whether the session's last activity says the owner ended this run on
 * purpose: Claude Code's SessionEnd with reason `prompt_input_exit` or
 * `logout`, recorded at or after the run began. A record an earlier run left
 * never counts; a reboot gives `other` or no SessionEnd at all.
 */
export function endedOnPurpose(activity: ActivityRecord | undefined, startedAt: string): boolean {
  return (
    activity !== undefined &&
    activity.event === "session-end" &&
    (activity.message === "prompt_input_exit" || activity.message === "logout") &&
    Date.parse(activity.at) >= Date.parse(startedAt)
  );
}

const restoreFileSchema = z.object({
  version: z.literal(1),
  at: z.string(),
  restored: z.array(z.object({ session: z.string(), ref: z.string() })),
  failed: z.array(z.object({ session: z.string().optional(), ref: z.string().optional(), reason: z.string() })),
});

/** What the last restore run that was not a dry run wrote. */
export type RestoreFile = z.infer<typeof restoreFileSchema>;

/** `restore.json`, or undefined when no run wrote it yet; throws when it cannot be read or parsed. */
export async function readRestoreFile(stateDir: string): Promise<RestoreFile | undefined> {
  let text: string;
  try {
    text = await readFile(restoreFile(stateDir), "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  const parsed = restoreFileSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error("restore.json does not have the shape a restore run writes");
  return parsed.data;
}

/**
 * Whether a gone worker still waits for the runner to restore it, by the
 * rules restore itself applies with no GitHub call: its ticket (the clerk's
 * last read) is open and `working`, `review` or `held`, its track is
 * registered and not closed (`tracks`: lowercased ref to closed), its
 * worktree is there, and its run neither exited nor ended on purpose. The
 * janitor keeps what such a worker needs. Writes nothing and never throws;
 * an unexpected error counts as waiting, so the janitor keeps.
 */
export async function awaitsRestore(
  stateDir: string,
  view: SessionView,
  ticket: { readonly track: string; readonly status: string; readonly closed: boolean } | undefined,
  tracks: ReadonlyMap<string, boolean>,
): Promise<boolean> {
  try {
    const record = view.record;
    if (view.state !== "gone" || record.role !== "worker") return false;
    if (ticket === undefined || ticket.closed || !WANTED.has(ticket.status)) return false;
    if (tracks.get(ticket.track.toLowerCase()) !== false) return false;
    return (await worktreeThere(record)) && (await runEnded(stateDir, record)) === undefined;
  } catch {
    // Unexpected: keep. The janitor then leaves the worktree and containers alone, the side that loses no data.
    return true;
  }
}

/**
 * Restore's local rules, shared by `SessionRestore` and `awaitsRestore` so
 * the janitor keeps exactly what restore would start. Why this run of the
 * session needs no restore (it exited, or it ended on purpose), or undefined.
 * A file that is missing or does not parse counts as no file.
 */
async function runEnded(stateDir: string, record: SessionRecord): Promise<string | undefined> {
  const exited = await readExited(exitedFile(stateDir, record.name)).catch(() => undefined);
  if (exited?.startedAt === record.startedAt) return "it exited before tmux went away";
  const activity = await readActivity(stateDir, record.name).catch(() => undefined);
  if (endedOnPurpose(activity, record.startedAt)) return `it ended on purpose (${activity?.message ?? ""})`;
  return undefined;
}

/** Whether a worker's recorded worktree is still a folder. */
async function worktreeThere(record: SessionRecord): Promise<boolean> {
  return record.worktree !== undefined && (await isDirectory(record.worktree.path));
}

/** A reason a candidate is not started, reported; or a silent skip. */
type Verdict = { readonly fail: string } | { readonly skip: string } | { readonly ok: true };
const fail = (reason: string) => ({ fail: reason }) as const;
const skip = (why: string): Verdict => ({ skip: why });
const OK: Verdict = { ok: true };

export class SessionRestore {
  constructor(private readonly deps: RestoreDeps) {}

  async run(options: { readonly dryRun: boolean }): Promise<RestoreReport> {
    const report: RestoreReport = { dryRun: options.dryRun, restored: [], failed: [], skipped: [] };
    const { sessions } = this.deps;
    let views;
    try {
      views = await sessions.list({ record: !options.dryRun });
    } catch (error) {
      report.failed.push({ reason: `tmux could not be read: ${(error as Error).message}` });
      return this.finish(report);
    }
    const stateDir = sessions.stateDir;
    const candidates: SessionRecord[] = [];
    for (const v of views) {
      if (v.state !== "gone") continue;
      const record = v.record;
      const entry = { session: record.name, ref: record.ref };
      if (record.role === "triage") {
        report.skipped.push({ ...entry, why: "the triage session is not restored" });
        continue;
      }
      const ended = await runEnded(stateDir, record);
      if (ended !== undefined) {
        report.skipped.push({ ...entry, why: ended });
        continue;
      }
      candidates.push(record);
    }
    if (candidates.length === 0) return this.finish(report);

    // GitHub once per run, and only now that something may need it.
    let tracks: TrackResults | { readonly error: string };
    try {
      tracks = await (await this.deps.tracks()).readAll();
    } catch (error) {
      tracks = { error: (error as Error).message };
    }

    let lockHeld = false;
    for (const record of candidates) {
      const entry = { session: record.name, ref: record.ref };
      const verdict = "error" in tracks ? fail(`${TRACK_UNREAD}: ${tracks.error}`) : trackVerdict(record, tracks);
      const checked = "ok" in verdict ? await this.checks(record) : verdict;
      if ("skip" in checked) {
        report.skipped.push({ ...entry, why: checked.skip });
        continue;
      }
      if ("fail" in checked) {
        report.failed.push({ ...entry, reason: checked.fail });
        continue;
      }
      if (options.dryRun) {
        report.restored.push(entry);
        continue;
      }
      if (lockHeld) {
        report.failed.push({ ...entry, reason: LOCK_HELD });
        continue;
      }
      try {
        const outcome = await sessions.resume(record.name, record.startedAt, checked.start);
        switch (outcome.kind) {
          case "started":
            report.restored.push(entry);
            break;
          case "not-gone":
            report.skipped.push({ ...entry, why: NOT_GONE });
            break;
          case "tmux-failed":
            report.failed.push({ ...entry, reason: `tmux could not start it: ${outcome.message}` });
            break;
          case "record-failed":
            report.failed.push({ ...entry, reason: `restored but its record was not updated: ${outcome.message}` });
            break;
        }
      } catch (error) {
        if (error instanceof LockTimeoutError) {
          lockHeld = true;
          report.failed.push({ ...entry, reason: LOCK_HELD });
        } else {
          report.failed.push({ ...entry, reason: (error as Error).message });
        }
      }
    }
    return this.finish(report);
  }

  /** Writes `restore.json` after a run that was not a dry run. */
  private async finish(report: RestoreReport): Promise<RestoreReport> {
    if (report.dryRun) return report;
    const at = new Date(this.deps.clock.now()).toISOString();
    // Typed by the schema doctor reads it with, so the two cannot drift apart.
    const file: RestoreFile = { version: 1, at, restored: report.restored, failed: report.failed };
    try {
      await writeFileAtomic(restoreFile(this.deps.sessions.stateDir), `${JSON.stringify(file, null, 2)}\n`);
    } catch (error) {
      // The sessions it started are running: the report still says so.
      report.failed.push({ reason: `restore.json could not be written: ${(error as Error).message}` });
    }
    return report;
  }

  /** The checks before a start, in order; the first that fails is the reason. */
  private async checks(record: SessionRecord): Promise<{ readonly fail: string } | { readonly start: ResumeStart }> {
    const { sessions } = this.deps;
    // 1. Its folder.
    if (record.role === "worker") {
      if (!(await worktreeThere(record))) return fail("its worktree is gone");
    } else if (!(await isDirectory(record.cwd))) {
      return fail("its folder is gone");
    }
    // 2. How it started.
    let launch: LaunchRecord;
    try {
      const text = await readFile(launchRecordFile(sessions.stateDir, record.name), "utf8");
      const parsed = launchRecordSchema.safeParse(JSON.parse(text));
      if (!parsed.success) return fail("its launch record cannot be read");
      launch = parsed.data;
    } catch (error) {
      if (isNotFound(error)) return fail("no launch record: it started before Klyro recorded how it starts sessions");
      return fail("its launch record cannot be read");
    }
    // 3. The sandbox it ran in.
    if (launch.sandbox) {
      const support = await sessions.sandboxSupport();
      if (support === undefined) return fail("the Bash sandbox cannot run here: no sandbox check");
      if (!support.ok) return fail(`the Bash sandbox cannot run here: ${support.detail}`);
    }
    // 4. The record against what Klyro would start now.
    let check;
    try {
      check = checkLaunchRecord(launch, record, await sessions.launchCurrent(record));
    } catch (error) {
      return fail((error as Error).message);
    }
    if (!check.ok) return fail(check.reason);
    // 5. Its plugin folder.
    const pluginAt = launch.argv.indexOf("--plugin-dir");
    const plugin = pluginAt === -1 ? undefined : launch.argv[pluginAt + 1];
    if (plugin !== undefined && !(await isDirectory(plugin))) return fail("its plugin folder is gone");
    // 6. Its own conversation.
    const codex = launch.argv[0] === "codex" && launch.argv[1] === "--sandbox";
    const conversation = codex
      ? await codexConversation(this.deps.sessions.stateDir, record)
      : await this.conversation(record);
    if ("fail" in conversation) return conversation;
    const role = record.role === "worker" ? "worker" : "manager";
    return {
      start: { argv: [...launch.argv, codex ? "resume" : "--resume", conversation.id], cwd: launch.cwd, env: { ...launch.env }, prompt: RESTORE_PROMPT[role] },
    };
  }

  /**
   * The id of the conversation to resume, from the session's own activity
   * record: a regular file `<projects>/<folder>/<uuid>.jsonl` whose folder is
   * the session's, or whose first line with a `cwd` names the session's
   * folder and that id. Only the id goes on the command line.
   */
  private async conversation(record: SessionRecord): Promise<{ readonly fail: string } | { readonly id: string }> {
    const activity = await readActivity(this.deps.sessions.stateDir, record.name).catch(() => undefined);
    const path = activity?.transcriptPath;
    if (path === undefined || path === "") return { fail: "no conversation to resume" };
    if (resolve(path) !== path) return { fail: NOT_A_CONVERSATION };
    const projects = resolve(this.deps.sessions.projectsDir());
    const folderDir = dirname(path);
    const folder = basename(folderDir);
    const file = basename(path);
    if (dirname(folderDir) !== projects || folder === "" || !file.endsWith(".jsonl")) return { fail: NOT_A_CONVERSATION };
    const id = file.slice(0, -".jsonl".length);
    if (!UUID.test(id)) return { fail: NOT_A_CONVERSATION };
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      return { fail: isNotFound(error) ? "its transcript is gone" : NOT_A_CONVERSATION };
    }
    if (!info.isFile()) return { fail: NOT_A_CONVERSATION };
    const real = await realpath(record.cwd).catch(() => undefined);
    const names = new Set([record.cwd, ...(real !== undefined ? [real] : [])].map(projectFolderName));
    if (names.has(folder)) return { id };
    // Claude Code, not Klyro, names the folder: the transcript's own first `cwd` line decides then.
    const first = await firstCwdLine(path).catch(() => undefined);
    if (first !== undefined && first.cwd === record.cwd && first.sessionId === id) return { id };
    return { fail: "its transcript belongs to another folder" };
  }
}

/** Whether the read tracks still want this session, and the track checks' reason when they cannot say. */
function trackVerdict(record: SessionRecord, results: TrackResults): Verdict {
  if (record.role === "manager") {
    const own = results.find((r) => sameRef(githubParts(r.entry.ref), record.ref));
    if (own === undefined) return skip("its track is no longer registered");
    if (own.error !== undefined) return fail(`${TRACK_UNREAD}: ${own.error.message}`);
    if (own.view === undefined) return fail(`${TRACK_UNREAD}: no view`);
    if (!own.view.fresh) return fail(RATE_LIMITED);
    if (own.view.track.closed) return skip("its track is closed");
    return OK;
  }
  let ref;
  try {
    ref = parseIssueRef(record.ref);
  } catch {
    return fail("its ticket ref cannot be read");
  }
  const listing = results.filter((r) => r.view?.track.tickets.some((t) => sameIssue(githubParts(t.ref), ref)) === true);
  if (listing.length === 0) {
    const errors = results.filter((r) => r.error !== undefined);
    if (errors.length > 0) {
      const own = errors.find((r) => record.track !== undefined && sameRef(githubParts(r.entry.ref), record.track)) ?? errors[0];
      return fail(`${TRACK_UNREAD}: ${own?.error?.message ?? ""}`);
    }
    if (results.some((r) => r.view?.fresh === false)) return fail(RATE_LIMITED);
    return fail("its ticket is on no track Klyro reads");
  }
  const track = listing.find((r) => record.track !== undefined && sameRef(githubParts(r.entry.ref), record.track)) ?? listing[0];
  const view = track?.view;
  if (track === undefined || view === undefined) return fail("its ticket is on no track Klyro reads");
  if (!view.fresh) return fail(RATE_LIMITED);
  const ticket = view.track.tickets.find((t) => sameIssue(githubParts(t.ref), ref));
  if (view.track.closed) return skip("its track is closed");
  if (ticket === undefined) return fail("its ticket is on no track Klyro reads");
  if (ticket.closed) return skip("its ticket is closed");
  if (!WANTED.has(ticket.status)) return skip(`its ticket is ${ticket.status}`);
  if (ticket.statusProblem !== undefined) return fail(`its ticket's labels do not say one status: ${ticket.statusProblem}`);
  if (record.track === undefined) return fail("it was started without a track; start it again");
  if (!sameRef(githubParts(track.entry.ref), record.track)) return fail("its ticket moved to another track; start it again");
  return OK;
}

function sameRef(a: Parameters<typeof sameIssue>[0], b: string): boolean {
  try {
    return sameIssue(a, parseIssueRef(b));
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isDirectory(), () => false);
}

/** The transcript's first line that has a string `cwd`; reading stops there. */
async function firstCwdLine(file: string): Promise<{ cwd: string; sessionId: string | undefined } | undefined> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const parsed = parseTranscriptLine(line);
      if (typeof parsed?.cwd === "string") return { cwd: parsed.cwd, sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : undefined };
    }
    return undefined;
  } finally {
    lines.close();
    stream.destroy();
  }
}

/** The lines `klyro session restore` and the runner print for a run; every reason through `safeText`. */
export function restoreLines(report: RestoreReport): string[] {
  const label = (e: Partial<RestoreEntry>) => `${e.session ?? ""} (${e.ref ?? ""})`;
  const lines: string[] = [];
  for (const e of report.restored) lines.push(`${report.dryRun ? "would restore" : "restored"} ${label(e)}`);
  for (const e of report.failed) {
    if (e.session === undefined) lines.push(safeText(e.reason));
    else lines.push(`${report.dryRun ? "would not restore" : "not restored"} ${label(e)}: ${safeText(e.reason)}`);
  }
  if (report.dryRun) for (const e of report.skipped) lines.push(`skip ${label(e)}: ${safeText(e.why)}`);
  return lines;
}

/** What `--json` prints and the runner's JSON carries under `restore`: raw reasons. */
export function restoreJson(report: RestoreReport): object {
  return { dryRun: report.dryRun, restored: report.restored, failed: report.failed, skipped: report.skipped };
}

/** Codex records the thread id and working directory in the first session_meta event. */
export async function codexConversation(stateDir: string, record: SessionRecord, root = process.env.CODEX_HOME ?? join(homedir(), ".codex")) {
  const fail = { fail: "no matching Codex session transcript" };
  const path = (await readActivity(stateDir, record.name).catch(() => undefined))?.transcriptPath;
  if (!path) return fail;
  const dir = join(root, "sessions");
  if (!path.startsWith(dir + "/") || !/^\d{4}\/\d\d\/\d\d\/rollout-[^/]+\.jsonl$/.test(path.slice(dir.length + 1))) return fail;
  const canonicalRoot = await realpath(root).catch(() => undefined);
  if (!canonicalRoot || await realpath(path).catch(() => "") !== join(canonicalRoot, path.slice(root.length))) return fail;
  if (!(await lstat(path).catch(() => undefined))?.isFile()) return fail;
  const stream = createReadStream(path, { encoding: "utf8", end: 1024 * 1024 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const first = JSON.parse(line);
      const id: unknown = first?.payload?.id;
      if (first?.type !== "session_meta" || typeof id !== "string" || !UUID.test(id) ||
          !path.endsWith("-" + id + ".jsonl") || first.payload.cwd !== record.cwd) return fail;
      return { id };
    }
  } catch { return fail; }
  finally { lines.close(); stream.destroy(); }
  return fail;
}
