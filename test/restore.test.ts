import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sentFile } from "../src/away.js";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import type { Runner } from "../src/exec.js";
import { runnerOnce } from "../src/pipeline/actions.js";
import { PipelineRunner } from "../src/pipeline/runner.js";
import { guardBash } from "../src/plugin/hooks.js";
import { additionsFile } from "../src/roles.js";
import { activityFile } from "../src/sessions/activity.js";
import { failuresFile } from "../src/sessions/failures.js";
import { Workspaces } from "../src/sessions/git.js";
import { LAUNCH_MISMATCH, LOOSER, SETTINGS_CHANGED } from "../src/sessions/launch-record.js";
import { type Canary, canaryRecordFile } from "../src/sessions/canary.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import {
  endedOnPurpose,
  LOCK_HELD,
  awaitsRestore,
  NOT_GONE,
  RATE_LIMITED,
  RESTORE_PROMPT,
  type RestoreDeps,
  type RestoreReport,
  restoreFile,
  restoreLines,
  SessionRestore,
  TRACK_UNREAD,
  type TrackReader,
} from "../src/sessions/restore.js";
import { settingsFile, WORKER_DENY } from "../src/sessions/sandbox.js";
import {
  exitedFile,
  launchRecordFile,
  SessionService,
  type SessionServiceDeps,
  type SessionView,
  TRIAGE_SESSION,
  type TmuxHost,
} from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import type { Ticket, Track } from "../src/tickets/model.js";
import { githubParts } from "../src/github/refs.js";
import { formatTicketRef, parseTicketRef, type TicketRef } from "../src/refs.js";
import { projectFolderName } from "../src/runtimes/claude-code/transcripts.js";
import { type KnownRuntime, resolveRuntime, transcriptSources } from "../src/runtimes/index.js";
import { sessionRuntimesFile } from "../src/session-runtimes.js";
import { readTokenCost } from "../src/token-cost.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";

const noRun: Runner = () => Promise.reject(new Error("no program runs here"));

/** A fake tmux server in memory; `list` shows a session from its `newSession` on. */
class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession>();
  readonly started: NewSessionOptions[] = [];
  listError: Error | undefined;
  newSessionError: Error | undefined;
  async newSession(options: NewSessionOptions): Promise<void> {
    if (this.newSessionError !== undefined) throw this.newSessionError;
    this.started.push(options);
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "" });
  }
  async list(): Promise<TmuxSession[]> {
    if (this.listError !== undefined) throw this.listError;
    return [...this.sessions.values()];
  }
  async send(): Promise<void> {}
  async capture(name: string): Promise<string> {
    return `screen of ${name}\n`;
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
}

const TRACK = parseTicketRef("o/r#1");
const TICKET = parseTicketRef("o/r#12");

function ticket(ref: TicketRef, over: Partial<Ticket> = {}): Ticket {
  return { ref: ref, title: "t", url: "", closed: false, status: "working", labels: [], blockedBy: [], blockersUnread: 0, askBeforeMerge: false, ...over };
}

type Result = Awaited<ReturnType<TrackReader["readAll"]>>[number];

function trackResult(ref: TicketRef, tickets: Ticket[], over: { closed?: boolean; fresh?: boolean } = {}): Result {
  const track = { ref: ref, title: "track", url: "", closed: over.closed ?? false, labelled: true, tickets, ticketsTruncated: false } as unknown as Track;
  const entry = { ref: ref, addedAt: "2026-12-01T00:00:00.000Z", switches: {} } as Result["entry"];
  return { entry, view: { entry, track, fresh: over.fresh ?? true } };
}

function trackError(ref: TicketRef, message: string): Result {
  return { entry: { ref: ref, addedAt: "2026-12-01T00:00:00.000Z", switches: {} } as Result["entry"], error: new Error(message) };
}

const iso = (ms: number) => new Date(ms).toISOString();

async function world(config: Record<string, unknown> = {}, extra: Partial<SessionServiceDeps> = {}) {
  const stateDir = await tempDir();
  const projects = join(await tempDir(), "projects");
  await mkdir(projects);
  const home = await tempDir();
  const tmux = new FakeTmux();
  const clock = new FakeClock();
  const paths = new Workspaces(noRun, stateDir);
  const workspaces = {
    ensureWorktree: async (ref: TicketRef) => {
      const path = paths.worktreePath(ref);
      await mkdir(path, { recursive: true });
      return { repoDir: paths.repoDir(githubParts(ref).owner, githubParts(ref).repo), path, branch: `klyro/${githubParts(ref).number}` };
    },
    removeWorktree: async () => {},
  };
  const registry = new SessionRegistry(join(stateDir, "sessions.json"));
  const deps: SessionServiceDeps = { tmux, workspaces, registry, config: parseConfig(config), stateDir, clock, env: { CLAUDE_CONFIG_DIR: dirname(projects) }, home, ...extra };
  const svc = new SessionService(deps);
  const counts = { created: 0, reads: 0 };
  let results: Result[] = [trackResult(TRACK, [ticket(TICKET)])];
  let tracksError: { create?: Error; read?: Error } = {};

  const restore = (sessions: RestoreDeps["sessions"] = svc) =>
    new SessionRestore({
      sessions,
      tracks: async () => {
        counts.created += 1;
        if (tracksError.create !== undefined) throw tracksError.create;
        return {
          readAll: async () => {
            counts.reads += 1;
            if (tracksError.read !== undefined) throw tracksError.read;
            return results;
          },
        };
      },
      clock,
    });

  /** The session service as restore sees it, with some of its members replaced. */
  const sessionsWith = (over: Partial<RestoreDeps["sessions"]>): RestoreDeps["sessions"] => ({
    list: (o) => svc.list(o),
    launchCurrent: (r) => svc.launchCurrent(r),
    runtimeOf: (id) => svc.runtimeOf(id),
    capabilityRefusalFor: () => undefined,
    sandboxSupport: () => svc.sandboxSupport(),
    transcriptsFor: (role) => svc.transcriptsFor(role),
    stateDir,
    resume: (n, s, start) => svc.resume(n, s, start),
    ...over,
  });

  /** Writes the session's activity record, `at` one second from now. */
  const activity = async (name: string, record: Record<string, unknown>) => {
    clock.advance(1000);
    const file = activityFile(stateDir, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ at: iso(clock.now()), ...record }));
  };

  /** A transcript in the session folder's project folder (or `folder`), with a first `cwd` line. */
  const transcript = async (cwd: string, id: string, options: { folder?: string; lineCwd?: string; lineId?: string } = {}) => {
    const file = join(projects, options.folder ?? projectFolderName(cwd), `${id}.jsonl`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `{"type":"summary"}\n${JSON.stringify({ type: "user", cwd: options.lineCwd ?? cwd, sessionId: options.lineId ?? id })}\n`);
    return file;
  };

  /** Starts a session, gives it a conversation, then ends its tmux session: it is gone. */
  const gone = async (role: "worker" | "manager", ref: TicketRef = role === "worker" ? TICKET : TRACK, options: { track?: TicketRef | null } = {}) => {
    const track = options.track === null ? undefined : (options.track ?? TRACK);
    const view = role === "worker" ? await svc.startWorker(ref, track !== undefined ? { track } : {}) : await svc.startManager(ref);
    const name = view.record.name;
    const id = randomUUID();
    const file = await transcript(view.record.cwd, id);
    await activity(name, { event: "stop", transcriptPath: file });
    tmux.sessions.delete(name);
    tmux.started.length = 0;
    return { name, id, file, record: view.record };
  };

  return {
    stateDir,
    projects,
    home,
    tmux,
    clock,
    registry,
    deps,
    svc,
    counts,
    restore,
    sessionsWith,
    activity,
    transcript,
    gone,
    setResults: (next: Result[]) => {
      results = next;
    },
    setTracksError: (next: { create?: Error; read?: Error }) => {
      tracksError = next;
    },
  };
}

type World = Awaited<ReturnType<typeof world>>;

/** Asserts the run started nothing, reported `reason` for `name`, and kept its record. */
async function expectFailed(w: World, name: string, reason: string, report?: RestoreReport) {
  const r = report ?? (await w.restore().run({ dryRun: false }));
  expect(r.restored).toEqual([]);
  expect(r.failed.find((f) => f.session === name)?.reason).toBe(reason);
  expect(w.tmux.started).toEqual([]);
  expect((await w.registry.get(name))?.name).toBe(name);
}

describe("restore: starts what a reboot ended", () => {
  it("starts a gone worker once with its recorded command, --resume, its id and the worker prompt", async () => {
    const w = await world({}, { keepAwake: (argv) => ["/usr/bin/caffeinate", "-i", ...argv] });
    const { name, id } = await w.gone("worker");
    const launch = JSON.parse(await readFile(launchRecordFile(w.stateDir, name), "utf8"));
    const report = await w.restore().run({ dryRun: false });
    expect(report.restored).toEqual([{ session: name, ref: "o/r#12" }]);
    expect(report.failed).toEqual([]);
    expect(w.tmux.started).toHaveLength(1);
    const started = w.tmux.started[0];
    expect(started?.command).toEqual(["/usr/bin/caffeinate", "-i", ...launch.argv, "--resume", id, "--", RESTORE_PROMPT.worker]);
    expect(started?.cwd).toBe(launch.cwd);
    expect(started?.env).toEqual(launch.env);
  });

  it("records no new runtime for a restored session, and its transcript keeps the original start's", async () => {
    const config = { runtimes: { second: { kind: "claude-code" } }, sessions: { worker: { runtime: "second" } } };
    const w = await world(config);
    const startedAt = w.clock.now();
    const { name, record } = await w.gone("worker");
    const file = sessionRuntimesFile(w.stateDir);
    const before = await readFile(file, "utf8");
    expect(before).toBe(`${JSON.stringify({ at: startedAt, cwd: record.cwd, runtime: "second" })}\n`);
    expect((await w.restore().run({ dryRun: false })).restored.map((r) => r.session)).toEqual([name]);
    expect(await readFile(file, "utf8")).toBe(before);

    const line = { type: "assistant", timestamp: iso(startedAt + 1), requestId: "r", cwd: record.cwd, message: { model: "m", usage: { output_tokens: 1 } } };
    await writeFile(join(w.projects, projectFolderName(record.cwd), "own.jsonl"), JSON.stringify(line));
    const transcripts = transcriptSources(parseConfig(config), { CLAUDE_CONFIG_DIR: dirname(w.projects) }, w.home);
    const cost = await readTokenCost({ transcripts, stateDir: w.stateDir, events: [], now: w.clock.now() + 1, days: 7 });
    expect(cost).toMatchObject({ byRuntime: [{ label: "Worker", runtime: "second", model: "m" }] });
  });

  it("starts a gone manager of a registered, open track with the manager prompt", async () => {
    const w = await world();
    const { name, id } = await w.gone("manager");
    const launch = JSON.parse(await readFile(launchRecordFile(w.stateDir, name), "utf8"));
    const report = await w.restore().run({ dryRun: false });
    expect(report.restored).toEqual([{ session: name, ref: "o/r#1" }]);
    expect(w.tmux.started.map((s) => s.command)).toEqual([[...launch.argv, "--resume", id, "--", RESTORE_PROMPT.manager]]);
    expect(w.tmux.started[0]?.env).toEqual(launch.env);
  });

  it("starts a restored worker even when maxWorkingSessions workers are live", async () => {
    const w = await world({ maxWorkingSessions: 1 });
    const { name } = await w.gone("worker");
    const other = parseTicketRef("o/r#13");
    await w.svc.startWorker(other, { track: TRACK });
    w.setResults([trackResult(TRACK, [ticket(TICKET), ticket(other)])]);
    w.tmux.started.length = 0;
    const report = await w.restore().run({ dryRun: false });
    expect(report.restored).toEqual([{ session: name, ref: "o/r#12" }]);
    expect(w.tmux.started).toHaveLength(1);
  });

  it("accepts a transcript in another project folder whose first cwd line is the session's folder and id", async () => {
    const w = await world();
    const { name, record } = await w.gone("worker");
    const id = randomUUID();
    const file = await w.transcript(record.cwd, id, { folder: "-some-other-name" });
    await w.activity(name, { event: "stop", transcriptPath: file });
    const report = await w.restore().run({ dryRun: false });
    expect(report.restored).toEqual([{ session: name, ref: "o/r#12" }]);
    expect(w.tmux.started[0]?.command).toContain(id);
  });

  it("writes restore.json owner-only with what it restored and what it did not", async () => {
    const w = await world();
    const { name } = await w.gone("worker");
    const manager = await w.gone("manager");
    await rm(manager.record.cwd, { recursive: true });
    await w.restore().run({ dryRun: false });
    const file = restoreFile(w.stateDir);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved).toEqual({
      version: 1,
      at: iso(w.clock.now()),
      restored: [{ session: name, ref: "o/r#12" }],
      failed: [{ session: manager.name, ref: "o/r#1", reason: "its folder is gone" }],
    });
  });
});

it("still reports what it restored when restore.json cannot be written", async () => {
  const w = await world();
  const { name } = await w.gone("worker");
  // A non-empty folder where the file goes makes the write fail.
  await mkdir(join(restoreFile(w.stateDir), "x"), { recursive: true });
  const report = await w.restore().run({ dryRun: false });
  expect(report.restored).toEqual([{ session: name, ref: "o/r#12" }]);
  expect(report.failed).toHaveLength(1);
  expect(report.failed[0]?.reason).toMatch(/^restore\.json could not be written: /);
  expect(restoreLines(report)[0]).toBe(`restored ${name} (o/r#12)`);
});

describe("restore: silent skips", () => {
  it("starts and reports none of: running, exited, triage, an exited.json of this run, an exit or logout of this run", async () => {
    const w = await world();
    const running = await w.svc.startManager(parseTicketRef("o/r#2"));
    const exited = await w.svc.startManager(parseTicketRef("o/r#3"));
    w.tmux.sessions.set(exited.record.name, { name: exited.record.name, alive: false, exitCode: 0, createdAt: "" });
    await w.svc.startTriage("triage");
    w.tmux.sessions.delete(TRIAGE_SESSION);
    const marked = await w.gone("manager", parseTicketRef("o/r#4"));
    await writeFile(exitedFile(w.stateDir, marked.name), JSON.stringify({ at: iso(w.clock.now()), startedAt: marked.record.startedAt }));
    const quit = await w.gone("manager", parseTicketRef("o/r#5"));
    await w.activity(quit.name, { event: "session-end", message: "prompt_input_exit", transcriptPath: quit.file });
    const logout = await w.gone("manager", parseTicketRef("o/r#6"));
    await w.activity(logout.name, { event: "session-end", message: "logout", transcriptPath: logout.file });
    w.tmux.started.length = 0;
    const report = await w.restore().run({ dryRun: false });
    expect(report.restored).toEqual([]);
    expect(report.failed).toEqual([]);
    expect(w.tmux.started).toEqual([]);
    expect(report.skipped.map((s) => [s.session, s.why])).toEqual([
      [TRIAGE_SESSION, "the triage session is not restored"],
      [marked.name, "it exited before tmux went away"],
      [quit.name, "it ended on purpose (prompt_input_exit)"],
      [logout.name, "it ended on purpose (logout)"],
    ]);
    expect(report.skipped.map((s) => s.session)).not.toContain(running.record.name);
    // Nothing was left after the local skips: GitHub is not read.
    expect(w.counts).toEqual({ created: 0, reads: 0 });
  });

  const ticketSkips: Array<[string, Partial<Ticket>, { closed?: boolean } | undefined, string]> = [
    ["its ticket is closed", { closed: true }, undefined, "its ticket is closed"],
    ["its ticket is ready", { status: "ready" }, undefined, "its ticket is ready"],
    ["its listing track is closed", {}, { closed: true }, "its track is closed"],
  ];
  it.each(ticketSkips)("skips a worker when %s", async (_name, over, trackOver, why) => {
    const w = await world();
    const { name } = await w.gone("worker");
    w.setResults([trackResult(TRACK, [ticket(TICKET, over)], trackOver ?? {})]);
    const report = await w.restore().run({ dryRun: false });
    expect(report).toMatchObject({ restored: [], failed: [], skipped: [{ session: name, why }] });
    expect(w.tmux.started).toEqual([]);
  });

  it("skips a manager whose track is closed, or no longer registered", async () => {
    const w = await world();
    const { name } = await w.gone("manager");
    w.setResults([trackResult(TRACK, [], { closed: true })]);
    expect((await w.restore().run({ dryRun: false })).skipped).toEqual([{ session: name, ref: "o/r#1", why: "its track is closed" }]);
    w.setResults([]);
    expect((await w.restore().run({ dryRun: false })).skipped).toEqual([{ session: name, ref: "o/r#1", why: "its track is no longer registered" }]);
    expect(w.tmux.started).toEqual([]);
  });

  const restoredEnds: Array<[string, Record<string, unknown>]> = [
    ["a session-end with other", { event: "session-end", message: "other" }],
    ["a session-end with clear", { event: "session-end", message: "clear" }],
    ["a session-end with no message", { event: "session-end" }],
  ];
  it.each(restoredEnds)("restores a session whose last activity is %s", async (_name, record) => {
    const w = await world();
    const { name, file } = await w.gone("manager");
    await w.activity(name, { ...record, transcriptPath: file });
    expect((await w.restore().run({ dryRun: false })).restored).toEqual([{ session: name, ref: "o/r#1" }]);
  });

  it("restores a session whose logout is from an earlier run, and one whose exited.json is older or unreadable", async () => {
    const w = await world();
    const early = await w.gone("manager", parseTicketRef("o/r#2"));
    await writeFile(activityFile(w.stateDir, early.name), JSON.stringify({ event: "session-end", message: "logout", at: "2020-01-01T00:00:00.000Z", transcriptPath: early.file }));
    const older = await w.gone("manager", parseTicketRef("o/r#3"));
    await writeFile(exitedFile(w.stateDir, older.name), JSON.stringify({ at: "2020-01-01T00:00:00.000Z", startedAt: "2020-01-01T00:00:00.000Z" }));
    const broken = await w.gone("manager", parseTicketRef("o/r#4"));
    await writeFile(exitedFile(w.stateDir, broken.name), "{not json");
    w.setResults([2, 3, 4].map((n) => trackResult(parseTicketRef(`o/r#${n}`), [])));
    const report = await w.restore().run({ dryRun: false });
    expect(report.restored.map((r) => r.session).sort()).toEqual([early.name, older.name, broken.name].sort());
  });

  it("says when a session ended on purpose", () => {
    const startedAt = "2026-12-10T12:00:00.000Z";
    const end = (message: string | undefined, at = "2026-12-10T12:05:00.000Z") => ({ event: "session-end" as const, at, ...(message !== undefined ? { message } : {}) });
    expect(endedOnPurpose(end("prompt_input_exit"), startedAt)).toBe(true);
    expect(endedOnPurpose(end("logout", startedAt), startedAt)).toBe(true);
    expect(endedOnPurpose(end("logout", "2026-12-10T11:59:59.000Z"), startedAt)).toBe(false);
    expect(endedOnPurpose(end("other"), startedAt)).toBe(false);
    expect(endedOnPurpose(end(undefined), startedAt)).toBe(false);
    expect(endedOnPurpose({ event: "stop", at: "2026-12-10T12:05:00.000Z" }, startedAt)).toBe(false);
    expect(endedOnPurpose(undefined, startedAt)).toBe(false);
  });
});

describe("restore: reported reasons", () => {
  it("reports a missing worktree and a missing manager folder", async () => {
    const w = await world();
    const worker = await w.gone("worker");
    const manager = await w.gone("manager");
    await rm(worker.record.cwd, { recursive: true });
    await rm(manager.record.cwd, { recursive: true });
    const report = await w.restore().run({ dryRun: false });
    await expectFailed(w, worker.name, "its worktree is gone", report);
    await expectFailed(w, manager.name, "its folder is gone", report);
  });

  it("reports no launch.json, and one that fails its schema", async () => {
    const w = await world();
    const { name } = await w.gone("worker");
    const file = launchRecordFile(w.stateDir, name);
    const text = await readFile(file, "utf8");
    await rm(file);
    await expectFailed(w, name, "no launch record: it started before Klyro recorded how it starts sessions");
    await writeFile(file, JSON.stringify({ ...JSON.parse(text), version: 2 }));
    await expectFailed(w, name, "its launch record cannot be read");
  });

  it("reports a record that needs the sandbox where it cannot run now, and a service with no sandbox check", async () => {
    const ok = { configDir: "/cfg/klyro", support: async () => ({ ok: true, detail: "ok" }) };
    const w = await world({}, { sandbox: ok });
    const { name } = await w.gone("worker");
    const refused = new SessionService({ ...w.deps, sandbox: { configDir: "/cfg/klyro", support: async () => ({ ok: false, detail: "bubblewrap missing" }) } });
    await expectFailed(w, name, "its sandbox cannot run here: bubblewrap missing", await w.restore(refused).run({ dryRun: false }));
    const { sandbox: _s, ...without } = w.deps;
    await expectFailed(w, name, "its sandbox cannot run here: no sandbox check", await w.restore(new SessionService(without)).run({ dryRun: false }));
  });

  it("reports a settings file with one byte changed, and a looser permission mode", async () => {
    const w = await world();
    const { name } = await w.gone("worker");
    const file = settingsFile(w.stateDir, name);
    const bytes = await readFile(file);
    await appendFile(file, " ");
    await expectFailed(w, name, SETTINGS_CHANGED);
    await writeFile(file, bytes);
    const stricter = new SessionService({ ...w.deps, config: parseConfig({ sessions: { permissionMode: "acceptEdits" } }) });
    await expectFailed(w, name, LOOSER, await w.restore(stricter).run({ dryRun: false }));
  });

  it("reports a launch record that does not match, as checkLaunchRecord says", async () => {
    const w = await world();
    const { name } = await w.gone("worker");
    const file = launchRecordFile(w.stateDir, name);
    const launch = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...launch, env: { ...launch.env, NODE_OPTIONS: "--require /tmp/x.js" } }));
    await expectFailed(w, name, LAUNCH_MISMATCH);
  });

  it("reports a launch record whose runtime the config no longer has as a mismatch, not an unknown runtime", async () => {
    const w = await world();
    const { name } = await w.gone("worker");
    const file = launchRecordFile(w.stateDir, name);
    const launch = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...launch, runtime: "gone" }));
    await expectFailed(w, name, LAUNCH_MISMATCH);
  });

  it("reports a runtime that cannot resume, and starts nothing, before it reads the conversation", async () => {
    const w = await world();
    const { name, record } = await w.gone("worker");
    await rm(activityFile(w.stateDir, name));
    const { resumeArgs: _resume, ...noResume } = w.svc.runtimeOf("claude-code");
    const sessions = w.sessionsWith({ runtimeOf: () => noResume as ReturnType<SessionService["runtimeOf"]> });
    const reason = "its runtime claude-code cannot resume a session";
    expect(await w.restore(sessions).resumeStart(record)).toEqual({ fail: reason });
    // With resume, the same session fails on its missing conversation instead.
    expect(await w.restore().resumeStart(record)).not.toEqual({ fail: reason });
    await expectFailed(w, name, reason, await w.restore(sessions).run({ dryRun: false }));
  });

  it("finds no conversation to resume, and starts nothing, when the role's runtime has no transcripts", async () => {
    const w = await world();
    const { name, record } = await w.gone("worker");
    const sessions = w.sessionsWith({ transcriptsFor: () => undefined });
    // With the Claude source, the same session resumes.
    expect(await w.restore().resumeStart(record)).toHaveProperty("start");
    expect(await w.restore(sessions).resumeStart(record)).toEqual({ fail: "no conversation to resume" });
    await expectFailed(w, name, "no conversation to resume", await w.restore(sessions).run({ dryRun: false }));
  });

  it("reports the owner's additions that are not valid with the error's message", async () => {
    const configDir = await tempDir();
    const w = await world({}, { roles: { configDir, bin: "/opt/klyro/dist/bin.js" } });
    const { name } = await w.gone("worker");
    await mkdir(dirname(additionsFile(configDir, "worker")), { recursive: true });
    await writeFile(additionsFile(configDir, "worker"), "bell \u0007 here");
    await expectFailed(w, name, "additions may not hold control or hidden characters (U+0007)");
  });

  it("reports a plugin folder that is gone", async () => {
    const plugin = await tempDir();
    const w = await world({}, { pluginDir: plugin });
    const { name } = await w.gone("worker");
    await rm(plugin, { recursive: true });
    await expectFailed(w, name, "its plugin folder is gone");
  });

  describe("the conversation", () => {
    const cases: Array<[string, (w: World, s: Awaited<ReturnType<World["gone"]>>) => Promise<Record<string, unknown>>, string]> = [
      ["no transcriptPath", async () => ({ event: "stop" }), "no conversation to resume"],
      ["a hostile file name", async (w, s) => ({ event: "stop", transcriptPath: join(w.projects, projectFolderName(s.record.cwd), "x;rm -rf ~.jsonl") }), "its transcript is not a Claude Code conversation"],
      ["a path outside the projects folder", async (w, s) => {
        const file = join(w.home, "elsewhere", projectFolderName(s.record.cwd), `${s.id}.jsonl`);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, "{}\n");
        return { event: "stop", transcriptPath: file };
      }, "its transcript is not a Claude Code conversation"],
      ["a path holding ..", async (w, s) => ({ event: "stop", transcriptPath: `${w.projects}/x/../${projectFolderName(s.record.cwd)}/${s.id}.jsonl` }), "its transcript is not a Claude Code conversation"],
      ["a symlink to a real transcript", async (w, s) => {
        const id = randomUUID();
        const link = join(w.projects, projectFolderName(s.record.cwd), `${id}.jsonl`);
        await symlink(s.file, link);
        return { event: "stop", transcriptPath: link };
      }, "its transcript is not a Claude Code conversation"],
      ["a transcript file that is gone", async (w, s) => ({ event: "stop", transcriptPath: join(w.projects, projectFolderName(s.record.cwd), `${randomUUID()}.jsonl`) }), "its transcript is gone"],
      ["a transcript of another folder", async (w, s) => {
        const id = randomUUID();
        return { event: "stop", transcriptPath: await w.transcript(s.record.cwd, id, { folder: "-another", lineCwd: "/somewhere/else" }) };
      }, "its transcript belongs to another folder"],
      ["another folder's transcript whose first cwd line has another session's id", async (w, s) => {
        const id = randomUUID();
        return { event: "stop", transcriptPath: await w.transcript(s.record.cwd, id, { folder: "-another", lineId: randomUUID() }) };
      }, "its transcript belongs to another folder"],
    ];
    it.each(cases)("reports %s", async (_name, activity, reason) => {
      const w = await world();
      const s = await w.gone("worker");
      await w.activity(s.name, await activity(w, s));
      await expectFailed(w, s.name, reason);
    });
  });

  describe("tracks and tickets", () => {
    const other = parseTicketRef("o/r#2");
    const cases: Array<[string, () => Result[], string]> = [
      ["the ticket on no track", () => [trackResult(TRACK, [])], "its ticket is on no track Klyro reads"],
      ["the ticket on no track while another track is stale", () => [trackResult(TRACK, []), trackResult(other, [], { fresh: false })], "GitHub is rate limited; its track was not read fresh"],
      ["a track read with an error", () => [trackError(other, "boom other"), trackError(TRACK, "boom own")], "its track could not be read: boom own"],
      ["a stale listing track", () => [trackResult(TRACK, [ticket(TICKET)], { fresh: false })], "GitHub is rate limited; its track was not read fresh"],
      ["two status labels", () => [trackResult(TRACK, [ticket(TICKET, { status: "working", statusProblem: "has 2 status labels (klyro:ready, klyro:working); reading it as working" })])], "its ticket's labels do not say one status: has 2 status labels (klyro:ready, klyro:working); reading it as working"],
      ["the ticket on another track", () => [trackResult(TRACK, []), trackResult(other, [ticket(TICKET)])], "its ticket moved to another track; start it again"],
    ];
    it.each(cases)("reports %s", async (_name, results, reason) => {
      const w = await world();
      const { name } = await w.gone("worker");
      w.setResults(results());
      await expectFailed(w, name, reason);
    });

    it("reports a worker started without a track", async () => {
      const w = await world();
      const { name } = await w.gone("worker", TICKET, { track: null });
      await expectFailed(w, name, "it was started without a track; start it again");
    });

    it("reports every candidate when the track service cannot be created, or readAll throws", async () => {
      for (const which of ["create", "read"] as const) {
        const w = await world();
        const worker = await w.gone("worker");
        const manager = await w.gone("manager");
        w.setTracksError({ [which]: new Error(`no ${which}`) });
        const report = await w.restore().run({ dryRun: false });
        await expectFailed(w, worker.name, `its track could not be read: no ${which}`, report);
        await expectFailed(w, manager.name, `its track could not be read: no ${which}`, report);
        expect(w.counts.created).toBe(1);
      }
    });

    it("reports a manager whose track read failed, or is stale", async () => {
      const w = await world();
      const { name } = await w.gone("manager");
      w.setResults([trackError(TRACK, "nope")]);
      await expectFailed(w, name, "its track could not be read: nope");
      w.setResults([trackResult(TRACK, [], { fresh: false })]);
      await expectFailed(w, name, "GitHub is rate limited; its track was not read fresh");
    });
  });

  it("reports tmux that cannot be read once, and starts nothing", async () => {
    const w = await world();
    await w.gone("worker");
    w.tmux.listError = new Error("tmux server crashed");
    const report = await w.restore().run({ dryRun: false });
    expect(report.failed).toEqual([{ reason: "tmux could not be read: tmux server crashed" }]);
    expect(w.tmux.started).toEqual([]);
  });

  it("keeps the record and reports a tmux that refuses to start it", async () => {
    const w = await world();
    const { name, record } = await w.gone("worker");
    w.tmux.newSessionError = new Error("no space");
    await expectFailed(w, name, "tmux could not start it: no space");
    expect(await w.registry.get(name)).toEqual(record);
  });

  it("reports the runtime's own text, and no word of tmux, when it could not prepare the session", async () => {
    const w = await world();
    const { name } = await w.gone("worker");
    const reason = "trust its hooks first";
    const sessions = w.sessionsWith({ resume: async () => ({ kind: "prepare-failed", message: reason }) });
    const failed = [{ session: name, ref: "o/r#12", reason }];
    expect((await w.restore(sessions).run({ dryRun: false })).failed).toEqual(failed);
    expect(JSON.parse(await readFile(restoreFile(w.stateDir), "utf8"))).toMatchObject({ failed });
  });

  it("reports a record that could not be updated after tmux started it, once", async () => {
    const w = await world();
    const { name } = await w.gone("worker");
    vi.spyOn(w.registry, "put").mockRejectedValue(new Error("disk full"));
    const report = await w.restore().run({ dryRun: false });
    expect(w.tmux.started).toHaveLength(1);
    expect(report.restored).toEqual([]);
    expect(report.failed).toEqual([{ session: name, ref: "o/r#12", reason: "restored but its record was not updated: disk full" }]);
  });
});

describe("resume of a runtime the config no longer has", () => {
  it("returns prepare-failed naming the runtime and what to do, and starts nothing", async () => {
    const w = await world();
    const { name, record } = await w.gone("worker");
    const start = { runtime: "gone", argv: ["claude", "--resume", "1"], launchArgv: ["claude"], settingsSha256: "a".repeat(64), cwd: record.cwd, env: {}, prompt: "Klyro: restarted" };
    expect(await w.svc.resume(name, record.startedAt, start)).toEqual({
      kind: "prepare-failed",
      message: "its runtime gone is no longer in the config; add runtimes.gone back, or start the session again",
    });
    expect(w.tmux.started).toEqual([]);
    expect(await w.registry.get(name)).toEqual(record);
  });
});

describe("resume: never two copies", () => {
  it("starts a session once when two runs start together", async () => {
    const w = await world();
    const { name } = await w.gone("worker");
    // Both runs read tmux before either resumes, as two runs starting together do; without this a slow start lets one
    // run list the session already running again, and it has nothing to skip.
    let listed = 0;
    let bothListed: () => void = () => {};
    const barrier = new Promise<void>((resolve) => (bothListed = resolve));
    const sessions = w.sessionsWith({
      list: async (o) => {
        const views = await w.svc.list(o);
        if (++listed === 2) bothListed();
        await barrier;
        return views;
      },
    });
    // A run that ends without listing opens the barrier too, so the test fails on its assertions, not on a timeout.
    const run = () => w.restore(sessions).run({ dryRun: false }).finally(bothListed);
    w.clock.standStill();
    const [a, b] = await Promise.all([run(), run()]);
    expect(w.tmux.started).toHaveLength(1);
    expect([...a.restored, ...b.restored]).toEqual([{ session: name, ref: "o/r#12" }]);
    expect([...a.skipped, ...b.skipped]).toEqual([{ session: name, ref: "o/r#12", why: NOT_GONE }]);
  });

  it("starts nothing and reports nothing when the record's startedAt changed between the scan and the lock", async () => {
    const w = await world();
    const { name, record } = await w.gone("worker");
    const sessions = w.sessionsWith({
      resume: async (n, s, start) => {
        await w.registry.put({ ...record, startedAt: iso(w.clock.now() + 60_000) });
        return w.svc.resume(n, s, start);
      },
    });
    const report = await w.restore(sessions).run({ dryRun: false });
    expect(w.tmux.started).toEqual([]);
    expect(report.failed).toEqual([]);
    expect(report.skipped).toEqual([{ session: name, ref: "o/r#12", why: "it is running again or was stopped" }]);
  });

  it("waits on a held lock once per run and reports every candidate", async () => {
    const w = await world();
    const worker = await w.gone("worker");
    const manager = await w.gone("manager");
    // A live holder: this process.
    await writeFile(join(w.stateDir, "sessions.lock"), `${process.pid}\n`);
    const resume = vi.spyOn(w.svc, "resume");
    const report = await w.restore().run({ dryRun: false });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(w.tmux.started).toEqual([]);
    expect(report.failed.map((f) => [f.session, f.reason])).toEqual([
      [worker.name, LOCK_HELD],
      [manager.name, LOCK_HELD],
    ]);
  });

  it("writes a new startedAt and no leftTrustAt, other fields unchanged; the old run's trust mark no longer applies", async () => {
    const w = await world();
    const { name, record } = await w.gone("worker");
    expect(await w.registry.markLeftTrust(name, record.startedAt, iso(w.clock.now()))).toBe(true);
    w.clock.advance(5000);
    await w.restore().run({ dryRun: false });
    const after = await w.registry.get(name);
    const { leftTrustAt: _l, startedAt: _s, ...rest } = after ?? record;
    const { startedAt: _o, ...before } = record;
    expect(after?.startedAt).toBe(iso(w.clock.now()));
    expect(after?.leftTrustAt).toBeUndefined();
    expect(rest).toEqual(before);
    expect(await w.registry.markLeftTrust(name, record.startedAt, iso(w.clock.now()))).toBe(false);
    expect((await w.registry.get(name))?.leftTrustAt).toBeUndefined();
  });
});

describe("SessionService.restart: a running session stalled on an API error", () => {
  const RUN = Date.UTC(2026, 11, 10, 11, 0, 0);
  const START = { runtime: "claude-code", argv: ["claude", "--resume", "11111111-1111-4111-8111-111111111111"], launchArgv: ["claude"], settingsSha256: "a".repeat(64), cwd: "/w", env: { A: "1" }, prompt: "Klyro: restarted" };

  /** A running worker whose last record is a stop-failure in the run of failures that began at RUN, with a failures.json. */
  async function stalled() {
    const ended = vi.fn(async () => {});
    const w = await world({}, { ended });
    const view = await w.svc.startWorker(TICKET, { track: TRACK });
    const name = view.record.name;
    await w.activity(name, { event: "stop-failure", error: "overloaded", retries: 3, runAt: iso(RUN) });
    await writeFile(failuresFile(w.stateDir, name), JSON.stringify({ failures: [{ at: RUN, error: "overloaded" }] }));
    w.tmux.started.length = 0;
    const calls: string[] = [];
    const kill = w.tmux.kill.bind(w.tmux);
    const newSession = w.tmux.newSession.bind(w.tmux);
    vi.spyOn(w.tmux, "kill").mockImplementation(async (n) => {
      calls.push(`kill ${n}`);
      return kill(n);
    });
    vi.spyOn(w.tmux, "newSession").mockImplementation(async (o) => {
      calls.push(`new ${o.name}`);
      return newSession(o);
    });
    const removeWorktree = vi.spyOn(w.deps.workspaces, "removeWorktree");
    const remove = vi.spyOn(w.registry, "remove");
    return { ...w, name, record: view.record, calls, ended, removeWorktree, remove };
  }

  it("kills, then starts it again with its conversation in its folder, and keeps its worktree, record, activity and failures", async () => {
    const w = await stalled();
    w.clock.advance(5000);
    const outcome = await w.svc.restart(w.name, w.record.startedAt, RUN, START);
    expect(outcome).toEqual({ kind: "started", startedAt: iso(w.clock.now()) });
    expect(w.calls).toEqual([`kill ${w.name}`, `new ${w.name}`]);
    expect(w.tmux.started).toEqual([{ name: w.name, cwd: "/w", command: [...START.argv, "--", START.prompt], env: { A: "1" } }]);
    const after = await w.registry.get(w.name);
    expect(after?.startedAt).toBe(iso(w.clock.now()));
    expect(after?.leftTrustAt).toBeUndefined();
    expect(w.removeWorktree).not.toHaveBeenCalled();
    expect(w.remove).not.toHaveBeenCalled();
    expect(w.ended).not.toHaveBeenCalled();
    await expect(stat(activityFile(w.stateDir, w.name))).resolves.toBeDefined();
    await expect(stat(failuresFile(w.stateDir, w.name))).resolves.toBeDefined();
  });

  it("returns not-gone and kills nothing for another run's record, a missing record, or a session tmux does not list", async () => {
    const w = await stalled();
    expect(await w.svc.restart(w.name, iso(0), RUN, START)).toEqual({ kind: "not-gone" });
    expect(await w.svc.restart("klyro-worker-nobody", w.record.startedAt, RUN, START)).toEqual({ kind: "not-gone" });
    w.tmux.sessions.delete(w.name);
    expect(await w.svc.restart(w.name, w.record.startedAt, RUN, START)).toEqual({ kind: "not-gone" });
    expect(w.calls).toEqual([]);
  });

  it("returns not-stalled and kills nothing once a prompt replaced the record, or for another run of failures", async () => {
    const w = await stalled();
    expect(await w.svc.restart(w.name, w.record.startedAt, RUN - 60_000, START)).toEqual({ kind: "not-stalled" });
    await w.activity(w.name, { event: "prompt" });
    expect(await w.svc.restart(w.name, w.record.startedAt, RUN, START)).toEqual({ kind: "not-stalled" });
    expect(w.calls).toEqual([]);
  });

  it("reads the run start from the record's time when it has no runAt", async () => {
    const w = await stalled();
    await w.activity(w.name, { event: "stop-failure", error: "overloaded", retries: 3 });
    const at = w.clock.now();
    expect(await w.svc.restart(w.name, w.record.startedAt, at, START)).toMatchObject({ kind: "started" });
  });

  it("returns kill-failed and starts nothing when the kill throws", async () => {
    const w = await stalled();
    vi.spyOn(w.tmux, "kill").mockRejectedValue(new Error("no server running"));
    expect(await w.svc.restart(w.name, w.record.startedAt, RUN, START)).toEqual({ kind: "kill-failed", message: "no server running" });
    expect(w.tmux.started).toEqual([]);
  });

  it("returns kill-failed and kills nothing when a check before the kill throws", async () => {
    const w = await stalled();
    vi.spyOn(w.registry, "get").mockRejectedValueOnce(new Error("sessions.json is broken"));
    expect(await w.svc.restart(w.name, w.record.startedAt, RUN, START)).toEqual({ kind: "kill-failed", message: "sessions.json is broken" });
    w.tmux.listError = new Error("no server running");
    expect(await w.svc.restart(w.name, w.record.startedAt, RUN, START)).toEqual({ kind: "kill-failed", message: "no server running" });
    expect(w.calls).toEqual([]);
    expect(w.tmux.started).toEqual([]);
  });

  it("returns kill-failed and starts nothing while tmux still lists it 5 s after the kill", async () => {
    const w = await stalled();
    vi.spyOn(w.tmux, "kill").mockResolvedValue(true);
    const t = w.clock.now();
    expect(await w.svc.restart(w.name, w.record.startedAt, RUN, START)).toEqual({ kind: "kill-failed", message: "tmux still lists it 5 s after the kill" });
    expect(w.clock.now() - t).toBe(5000);
    expect(new Set(w.clock.sleeps)).toEqual(new Set([200]));
    expect(w.tmux.started).toEqual([]);
  });

  it("returns tmux-failed, never a throw, when a step after the kill throws", async () => {
    const w = await stalled();
    const list = w.tmux.list.bind(w.tmux);
    let calls = 0;
    vi.spyOn(w.tmux, "list").mockImplementation(async () => {
      calls += 1;
      if (calls === 2) throw new Error("no server running");
      return list();
    });
    expect(await w.svc.restart(w.name, w.record.startedAt, RUN, START)).toEqual({ kind: "tmux-failed", message: "no server running" });
    expect(w.calls).toEqual([`kill ${w.name}`]);
    expect(w.tmux.started).toEqual([]);
  });

  it("returns record-failed when the record cannot be written after the start", async () => {
    const w = await stalled();
    vi.spyOn(w.registry, "put").mockRejectedValue(new Error("disk full"));
    expect(await w.svc.restart(w.name, w.record.startedAt, RUN, START)).toEqual({ kind: "record-failed", message: "disk full" });
    expect(w.tmux.started).toHaveLength(1);
  });
});

describe("SessionRestore and the restart outcomes", () => {
  it("resumeStart gives the start that run uses", async () => {
    const w = await world();
    const { record, id } = await w.gone("worker");
    const built = await w.restore().resumeStart(record);
    if (!("start" in built)) throw new Error(`no start: ${built.fail}`);
    expect(built.start.argv.slice(-2)).toEqual(["--resume", id]);
    await w.restore().run({ dryRun: false });
    expect(w.tmux.started[0]?.command).toEqual([...built.start.argv, "--", built.start.prompt]);
    expect(w.tmux.started[0]?.cwd).toBe(built.start.cwd);
  });

  it.each([
    [{ kind: "kill-failed", message: "no server" } as const, "failed"],
    [{ kind: "not-stalled" } as const, "skipped"],
  ])("reports %o as %s", async (outcome, how) => {
    const w = await world();
    const { name } = await w.gone("worker");
    const sessions = w.sessionsWith({ resume: async () => outcome });
    const report = await w.restore(sessions).run({ dryRun: false });
    if (how === "failed") expect(report.failed).toEqual([{ session: name, ref: "o/r#12", reason: "tmux could not stop it: no server" }]);
    else expect(report.skipped).toEqual([{ session: name, ref: "o/r#12", why: NOT_GONE }]);
  });
});

describe("restore --dry-run", () => {
  it("takes no lock, writes nothing, starts nothing, and says what it would do", async () => {
    const w = await world();
    const ok = await w.gone("worker");
    const bad = await w.gone("manager");
    await rm(bad.record.cwd, { recursive: true });
    const exited = await w.svc.startManager(parseTicketRef("o/r#3"));
    w.tmux.sessions.set(exited.record.name, { name: exited.record.name, alive: false, exitCode: 1, createdAt: "" });
    await w.svc.startTriage("triage");
    w.tmux.sessions.delete(TRIAGE_SESSION);
    w.tmux.started.length = 0;
    await writeFile(join(w.stateDir, "sessions.lock"), `${process.pid}\n`);
    const sentBefore = await readFile(sentFile(w.stateDir, ok.name), "utf8");
    const report = await w.restore().run({ dryRun: true });
    expect(restoreLines(report)).toEqual([
      `would restore ${ok.name} (o/r#12)`,
      `would not restore ${bad.name} (o/r#1): its folder is gone`,
      `skip ${TRIAGE_SESSION} (friction): the triage session is not restored`,
    ]);
    expect(w.tmux.started).toEqual([]);
    expect(await readFile(sentFile(w.stateDir, ok.name), "utf8")).toBe(sentBefore);
    await expect(stat(restoreFile(w.stateDir))).rejects.toThrow();
    await expect(stat(exitedFile(w.stateDir, exited.record.name))).rejects.toThrow();
  });
});

describe("SessionService.list and exited.json", () => {
  it("records leftTrustAt only without record: false", async () => {
    const w = await world();
    const view = await w.svc.startManager(TRACK);
    await w.activity(view.record.name, { event: "stop" });
    await w.svc.list({ record: false });
    expect((await w.registry.get(view.record.name))?.leftTrustAt).toBeUndefined();
    await w.svc.list();
    expect((await w.registry.get(view.record.name))?.leftTrustAt).toBeDefined();
  });

  it("writes exited.json for an exited pane once, not with record: false, survives a failed write, and a new start removes it", async () => {
    const w = await world();
    const view = await w.svc.startWorker(TICKET, { track: TRACK });
    const name = view.record.name;
    w.tmux.sessions.set(name, { name, alive: false, exitCode: 3, createdAt: "" });
    await w.svc.list({ record: false });
    await expect(stat(exitedFile(w.stateDir, name))).rejects.toThrow();
    await w.svc.list();
    expect(JSON.parse(await readFile(exitedFile(w.stateDir, name), "utf8"))).toEqual({ at: iso(w.clock.now()), startedAt: view.record.startedAt, exitCode: 3 });
    await w.svc.startWorker(TICKET, { track: TRACK });
    await expect(stat(exitedFile(w.stateDir, name))).rejects.toThrow();

    // A folder where the file goes: the write fails, and list still answers.
    w.tmux.sessions.set(name, { name, alive: false, createdAt: "" });
    await mkdir(join(exitedFile(w.stateDir, name), "x"), { recursive: true });
    const views = await w.svc.list();
    expect(views.map((v) => [v.record.name, v.state])).toEqual([[name, "exited"]]);
  });
});

describe("runnerOnce restores first", () => {
  const report = (over: Partial<RestoreReport> = {}): RestoreReport => ({ dryRun: false, restored: [], failed: [], skipped: [], ...over });

  async function run(restore: () => Promise<RestoreReport>, options = { peek: false }) {
    const order: string[] = [];
    const runner = vi.spyOn(PipelineRunner.prototype, "run").mockImplementation(async () => {
      order.push("runner");
      return { kind: "ran", claimed: [parseTicketRef("o/r#2")], failed: [], notes: [] };
    });
    const peek = vi.spyOn(PipelineRunner.prototype, "peek").mockResolvedValue({ candidates: [], unreviewed: [], notes: [], held: [] } as unknown as Awaited<ReturnType<PipelineRunner["peek"]>>);
    const restoreSpy = vi.spyOn(SessionRestore.prototype, "run").mockImplementation(async () => {
      order.push("restore");
      return restore();
    });
    try {
      const paths = await tempPaths();
      const result = await runnerOnce({ env: { GITHUB_TOKEN: "t" }, paths, run: async () => ({ code: 127, stdout: "", stderr: "" }) }, options);
      return { result, order, restoreCalls: restoreSpy.mock.calls.length };
    } finally {
      runner.mockRestore();
      peek.mockRestore();
      restoreSpy.mockRestore();
    }
  }

  it("runs the restore before the runner claims, its lines first and its JSON under restore", async () => {
    const r = report({ restored: [{ session: "s1", ref: "o/r#9" }], failed: [{ session: "s2", ref: "o/r#8", reason: "bad \u001b[2J" }] });
    const { result, order } = await run(async () => r);
    expect(order).toEqual(["restore", "runner"]);
    expect(result.lines).toEqual(["restored s1 (o/r#9)", "not restored s2 (o/r#8): bad \\u001b[2J", "claimed o/r#2"]);
    expect(result.failed).toBe(false);
    expect(result.json).toMatchObject({ kind: "ran", restore: { dryRun: false, restored: r.restored, failed: r.failed, skipped: [] } });
  });

  it("turns a restore that throws into one line and still claims", async () => {
    const { result, order } = await run(async () => {
      throw new Error("no \u001b state");
    });
    expect(order).toEqual(["restore", "runner"]);
    expect(result.lines).toEqual(["restore failed: no \\u001b state", "claimed o/r#2"]);
    expect(result.failed).toBe(false);
    expect(result.json).toMatchObject({ restore: { dryRun: false, restored: [], failed: [{ reason: "restore failed: no \u001b state" }], skipped: [] } });
  });

  it("runs no restore with peek", async () => {
    const { restoreCalls } = await run(async () => report(), { peek: true });
    expect(restoreCalls).toBe(0);
  });
});

describe("klyro session restore", () => {
  async function klyro(r: RestoreReport, ...args: string[]) {
    const spy = vi.spyOn(SessionRestore.prototype, "run").mockResolvedValue(r);
    try {
      let output = "";
      let failed = 0;
      const deps = {
        env: {},
        paths: await tempPaths(),
        run: async () => ({ code: 127, stdout: "", stderr: "" }),
        out: (t: string) => {
          output += t;
        },
        fail: () => {
          failed += 1;
        },
        interactive: async () => 0,
      };
      await buildProgram(deps).parseAsync(["node", "klyro", "session", "restore", ...args]);
      return { output, failed, dryRun: spy.mock.calls[0]?.[0].dryRun };
    } finally {
      spy.mockRestore();
    }
  }
  const ok = { dryRun: false, restored: [{ session: "s1", ref: "o/r#1" }], failed: [], skipped: [{ session: "s3", ref: "o/r#3", why: "its ticket is done" }] };
  const bad = { ...ok, failed: [{ session: "s2", ref: "o/r#2", reason: "evil \u001b[2J" }] };

  it("exits 0 when everything was restored or skipped, and 1 when one was not restored", async () => {
    expect(await klyro(ok)).toEqual({ output: "restored s1 (o/r#1)\n", failed: 0, dryRun: false });
    expect(await klyro(bad)).toEqual({ output: "restored s1 (o/r#1)\nnot restored s2 (o/r#2): evil \\u001b[2J\n", failed: 1, dryRun: false });
  });

  it("with --dry-run exits 1 only on a would-not-restore line", async () => {
    expect(await klyro({ ...ok, dryRun: true }, "--dry-run")).toEqual({
      output: "would restore s1 (o/r#1)\nskip s3 (o/r#3): its ticket is done\n",
      failed: 0,
      dryRun: true,
    });
    expect((await klyro({ ...bad, dryRun: true }, "--dry-run")).failed).toBe(1);
  });

  it("prints raw reasons as JSON with --json", async () => {
    const { output, failed } = await klyro(bad, "--json");
    expect(output).toContain("\\u001b[2J");
    expect(JSON.parse(output)).toEqual({ dryRun: false, restored: ok.restored, failed: bad.failed, skipped: ok.skipped });
    expect(failed).toBe(1);
  });
});

describe("workers never restore or write another session's activity", () => {
  it("refuses a worker's klyro session restore and klyro hook, with or without a variable in front", () => {
    for (const command of ["klyro session restore", "klyro hook stop", "klyro hook session-end"]) {
      expect(guardBash(command, "worker")).toMatch(/^A worker runs only `klyro worker`/);
    }
    // Refused, by the rule against a variable in front or by the subcommand rule.
    expect(guardBash("KLYRO_SESSION=x klyro hook stop", "worker")).toBeDefined();
    expect(guardBash("klyro hook stop", "manager")).toBeUndefined();
  });

  it("denies klyro hook to a worker's Bash", () => {
    expect(WORKER_DENY).toContain("klyro hook*");
  });
});

describe("restore reasons the manager waits on", () => {
  it("are named in the manager skill's worker-gone row, so a reworded reason fails here", async () => {
    const skill = await readFile(join(import.meta.dirname, "..", "plugin", "skills", "manager", "SKILL.md"), "utf8");
    const row = skill.split("\n").find((l) => l.startsWith("| `worker-gone` |")) ?? "";
    const rateLimited = RATE_LIMITED.split(";")[0] ?? "";
    expect(rateLimited).toBe("GitHub is rate limited");
    expect(row).toContain(`\`${rateLimited}\``);
    expect(row).toContain(`\`${TRACK_UNREAD}\``);
  });
});

describe("awaitsRestore agrees with a restore dry run", () => {
  type Arranged = { status?: string; results?: Result[] };
  type Case = { name: string; waits: boolean; arrange: (w: World, g: Awaited<ReturnType<World["gone"]>>) => Promise<Arranged> };
  const cases: Case[] = [
    { name: "a worker restore would start", waits: true, arrange: async () => ({}) },
    {
      name: "a run that ended on purpose",
      waits: false,
      arrange: async (w, g) => {
        await w.activity(g.name, { event: "session-end", message: "prompt_input_exit", transcriptPath: g.file });
        return {};
      },
    },
    {
      name: "an exited.json that holds the run's start",
      waits: false,
      arrange: async (w, g) => {
        await writeFile(exitedFile(w.stateDir, g.name), JSON.stringify({ at: g.record.startedAt, startedAt: g.record.startedAt }));
        return {};
      },
    },
    { name: "a ticket set back to ready", waits: false, arrange: async () => ({ status: "ready", results: [trackResult(TRACK, [ticket(TICKET, { status: "ready" })])] }) },
    { name: "a track that was unregistered", waits: false, arrange: async () => ({ results: [] }) },
    { name: "a closed track", waits: false, arrange: async () => ({ results: [trackResult(TRACK, [ticket(TICKET)], { closed: true })] }) },
  ];

  it.each(cases)("$name", async ({ waits, arrange }) => {
    const w = await world();
    const g = await w.gone("worker");
    const arranged = await arrange(w, g);
    const results = arranged.results ?? [trackResult(TRACK, [ticket(TICKET)])];
    w.setResults(results);
    const report = await w.restore().run({ dryRun: true });
    const restores = report.restored.some((e) => e.session === g.name);
    // The janitor's inputs for the same state: the clerk's last read of the ticket, and each registered track's kept copy.
    const tracks = new Map(results.map((r) => [formatTicketRef(r.entry.ref).toLowerCase(), r.view?.track.closed === true]));
    const view = (await w.svc.list({ record: false })).find((v) => v.record.name === g.name);
    expect(view?.state).toBe("gone");
    const waiting = await awaitsRestore(w.stateDir, view as SessionView, { track: formatTicketRef(TRACK), status: arranged.status ?? "working", closed: false }, tracks);
    expect({ restores, waiting }).toEqual({ restores: waits, waiting: waits });
  });
});

describe("restore: the check of the hooks", () => {
  /** A gone worker on Claude Code's own runtime under the kind `codex`, so its transcripts are the ones `world` writes. */
  const setUp = async () => {
    const w = await world({}, { resolveRuntime: (config, id) => ({ ...resolveRuntime(config, id), kind: "codex" }) as KnownRuntime });
    const { name } = await w.gone("worker");
    const file = canaryRecordFile(w.stateDir, name);
    const canary = async () => JSON.parse(await readFile(file, "utf8")) as Canary;
    return { ...w, name, file, canary, first: await canary() };
  };

  it.each<[string, (first: Canary) => string, (first: Canary) => string]>([
    ["the restore prompt after one that passed", (c) => JSON.stringify({ ...c, state: "passed" }), () => RESTORE_PROMPT.worker],
    ["the start's own prompt after a pending one", (c) => JSON.stringify(c), (c) => c.prompt],
    ["the start's own prompt when the record cannot be read", () => "{", (c) => c.prompt],
    ["the start's own prompt when the record is of another version", (c) => JSON.stringify({ ...c, version: 2 }), (c) => c.prompt],
  ])("holds %s, under a new nonce", async (_what, text, held) => {
    const w = await setUp();
    expect(w.first.prompt).toContain("You are the Klyro worker for o/r#12");
    await writeFile(w.file, text(w.first));
    expect((await w.restore().run({ dryRun: false })).failed).toEqual([]);
    const now = await w.canary();
    expect(now).toMatchObject({ state: "pending", tries: 1, prompt: held(w.first), startedAt: (await w.registry.get(w.name))?.startedAt });
    expect(now.nonce).not.toBe(w.first.nonce);
    expect(w.tmux.started).toHaveLength(1);
    expect(w.tmux.started[0]?.command.join(" ")).toContain(now.nonce);
    expect(w.tmux.started[0]?.command.join(" ")).not.toContain(held(w.first));
  });

  it("leaves a manager's prompt as it is, whatever record lies in its folder", async () => {
    const w = await world();
    const { name } = await w.gone("manager");
    await writeFile(canaryRecordFile(w.stateDir, name), "{");
    await w.restore().run({ dryRun: false });
    expect(w.tmux.started[0]?.command.at(-1)).toBe(RESTORE_PROMPT.manager);
    await expect(stat(canaryRecordFile(w.stateDir, name))).rejects.toThrow("ENOENT");
  });

  it("starts nothing when the record cannot be written", async () => {
    const w = await setUp();
    await rm(w.file);
    await mkdir(join(w.file, "x"), { recursive: true });
    const report = await w.restore().run({ dryRun: false });
    expect(report.restored).toEqual([]);
    expect(report.failed.map((f) => f.reason).join()).toContain("could not be written");
    expect(w.tmux.started).toEqual([]);
  });
});
