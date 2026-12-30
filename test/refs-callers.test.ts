/**
 * The sessions layer and its callers as they leave the state folder, start
 * tmux sessions and answer the owner. The golden files under
 * test/fixtures/state-195/ and the literals in this suite were made on main
 * before those callers moved to TicketRef (klyro-sh/klyro#195): this suite
 * proves that move keeps every session name, folder, stored file, printed
 * answer and refusal the same.
 */
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import type { Runner } from "../src/exec.js";
import { DockerJanitor } from "../src/janitor/docker.js";
import { parseTicketRef, TicketRefError, ticketShortId } from "../src/refs.js";
import { activityFile } from "../src/sessions/activity.js";
import { Workspaces } from "../src/sessions/git.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import { restoreLines, SessionRestore, type TrackReader } from "../src/sessions/restore.js";
import { SessionService, type TmuxHost } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { workerOpenPull } from "../src/sessions/wait-review.js";
import { SettingsService } from "../src/settings.js";
import { parseBrief, withBrief } from "../src/tickets/brief.js";
import type { Ticket, Track } from "../src/tickets/model.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { projectFolderName } from "../src/runtimes/claude-code/transcripts.js";
import { portalActions } from "../src/web/actions.js";
import { WebViews } from "../src/web/views.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const FIXTURE = join(import.meta.dirname, "fixtures", "state-195");

function golden(name: string): string {
  return join(FIXTURE, "golden", name);
}

function after(name: string): string {
  return join(FIXTURE, "after", name);
}

const noRun: Runner = () => Promise.reject(new Error("no program runs here"));

/** JSON with the temporary folder's path written as `<state>`. */
function stable(value: unknown, dir: string): string {
  return `${JSON.stringify(value, null, 2).replaceAll(dir, "<state>")}\n`;
}

/** What `fn` returned, or the name and message it threw. */
async function outcome(fn: () => unknown): Promise<unknown> {
  try {
    return { value: await fn() };
  } catch (error) {
    return { threw: (error as Error).name, message: (error as Error).message };
  }
}

async function missing(path: string): Promise<boolean> {
  return access(path).then(
    () => false,
    () => true,
  );
}

const BRIEF = withBrief(
  "",
  parseBrief(
    [
      "## Goal",
      "",
      "Change `src/a.ts`.",
      "",
      "## Acceptance",
      "",
      "- a test passes",
      "",
      "## Security",
      "",
      "None: the change only rewords a help line.",
      "",
      "## Out of scope",
      "",
      "None.",
      "",
      "## Accepted edge cases",
      "",
      "None.",
    ].join("\n"),
    "write",
  ),
);
const LABELS = ["klyro:new", "klyro:ready", "klyro:working", "klyro:review", "klyro:held", "klyro:done", "klyro:track", "klyro:ask-before-merge"];

/** Track Zed/App#1 with ticket Zed/App#10, working, and Zed/App#11, ready. */
function github(): FakeGitHub {
  const gh = new FakeGitHub();
  gh.repoLabels.set("Zed/App", new Set(LABELS));
  gh.addIssue("Zed/App#1", { title: "App track", subIssues: ["Zed/App#10", "Zed/App#11"], labels: ["klyro:track"] });
  gh.addIssue("Zed/App#10", { title: "Ten", labels: ["klyro:working"], body: BRIEF });
  gh.addIssue("Zed/App#11", { title: "Eleven", labels: ["klyro:ready"], body: BRIEF });
  return gh;
}

/** A copy of test/left-trust.test.ts's tmux, recording each `newSession`'s options. */
class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession>();
  readonly started: NewSessionOptions[] = [];
  async newSession(options: NewSessionOptions): Promise<void> {
    this.started.push(options);
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "" });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  async send(): Promise<void> {}
  async sendKey(): Promise<void> {}
  async capture(): Promise<string> {
    return "working\n";
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
}

/** A session service over a FakeTmux, with worktree paths and branches from a real `Workspaces`. */
async function sessionWorld(options: { makeFolders?: boolean } = {}) {
  const stateDir = await tempDir();
  const projects = join(await tempDir(), "projects");
  await mkdir(projects);
  const clock = new FakeClock();
  const tmux = new FakeTmux();
  const ws = new Workspaces(noRun, stateDir);
  const registry = new SessionRegistry(join(stateDir, "sessions.json"), { clock });
  const svc = new SessionService({
    tmux,
    workspaces: {
      ensureWorktree: async (ref: Parameters<Workspaces["ensureWorktree"]>[0]) => {
        const path = ws.worktreePath(ref);
        if (options.makeFolders === true) await mkdir(path, { recursive: true });
        return { repoDir: "/repos", path, branch: ws.branchFor(ref) };
      },
      removeWorktree: async () => {},
    },
    registry,
    config: parseConfig({}),
    stateDir,
    clock,
    env: { CLAUDE_CONFIG_DIR: dirname(projects) },
    home: "/home/owner",
  });
  return { stateDir, projects, clock, tmux, registry, svc };
}

/** Runs `klyro …` through `buildProgram`; resolves with its output, rejects with its error. */
function cli(deps: { env: Record<string, string>; paths: Awaited<ReturnType<typeof tempPaths>>; gh?: FakeGitHub; cwd?: string; clock?: FakeClock }) {
  return async (...argv: string[]) => {
    let output = "";
    const program = buildProgram({
      env: deps.env,
      paths: deps.paths,
      ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
      run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run,
      out: (text) => {
        output += text;
      },
      fail: () => {
        output += "(failed)\n";
      },
      interactive: async () => 0,
      stdin: async () => "",
      untilStopped: async () => {},
      ...(deps.gh !== undefined ? { github: { fetch: deps.gh.fetch, throttle: false } } : {}),
      clock: deps.clock ?? new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...argv]);
    return output;
  };
}

describe("sessions started for refs with case and links", () => {
  it("keep sessions.json, tmux names, folders, prompts and find as on main", async () => {
    const w = await sessionWorld();
    const worker = await w.svc.startWorker(parseTicketRef("zed/app#10"), { track: parseTicketRef("https://github.com/Zed/App/issues/1") });
    const manager = await w.svc.startManager(parseTicketRef("Zed/App#1"));
    expect(worker.record.name).toBe("klyro-worker-zed-app-10-3e9409");
    expect(manager.record.name).toBe("klyro-manager-zed-app-1-327694");

    const stored = (await readFile(join(w.stateDir, "sessions.json"), "utf8")).replaceAll(w.stateDir, "<state>");
    await expect(stored).toMatchFileSnapshot(after("sessions.json"));
    const started = w.tmux.started.map((s) => ({ name: s.name, cwd: s.cwd, env: s.env, prompt: s.command.at(-1) }));
    await expect(stable(started, w.stateDir)).toMatchFileSnapshot(golden("tmux.json"));

    expect((await w.svc.find("ZED/APP#10")).record.name).toBe("klyro-worker-zed-app-10-3e9409");
    expect((await w.svc.find("https://github.com/Zed/App/issues/1")).record.name).toBe("klyro-manager-zed-app-1-327694");
  });
});

describe("a track switch set by its link", () => {
  it("logs the command and keeps tracks.json as on main", async () => {
    const dir = await tempDir();
    const clock = new FakeClock();
    const registry = new TrackRegistry(join(dir, "tracks.json"), clock);
    await registry.add(parseTicketRef("Zed/App#1"), new Date(clock.now()));
    const settings = new SettingsService({ configFile: join(dir, "config.json"), registry, logFile: join(dir, "settings.log"), clock });
    const { command } = await settings.setSwitch("https://github.com/Zed/App/issues/1", "paused", "true", "page");
    expect(command).toBe("klyro track set Zed/App#1 paused true");
    await expect(await readFile(join(dir, "settings.log"), "utf8")).toMatchFileSnapshot(after("settings.log"));
    await expect(await readFile(join(dir, "tracks.json"), "utf8")).toMatchFileSnapshot(after("tracks.json"));
  });
});

describe("the owner's actions on the page", () => {
  it("answer, refuse and start as on main", async () => {
    const gh = github();
    const paths = await tempPaths();
    // The same answer on every OS: no sandbox probe refuses the worker.
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(join(paths.configDir, "config.json"), JSON.stringify({ sessions: { sandbox: { whenUnavailable: "guard-only" } } }));
    const runner = fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running on /tmp/tmux-501/default" } : undefined));
    const actions = portalActions({ env: { GITHUB_TOKEN: "t" }, paths, run: runner.run, clock: new FakeClock(), github: { fetch: gh.fetch, throttle: false } });
    const answers: Record<string, unknown> = {};
    answers.addTrack = await outcome(() => actions.addTrack("https://github.com/Zed/App/issues/1"));
    answers.setTicketStatus = await outcome(() => actions.setTicketStatus("zed/app#10", "held"));
    answers.removeTrack = await outcome(() => actions.removeTrack("ZED/APP#1"));

    await expect(actions.startSession("worker", "zed/-app#10")).rejects.toThrow(
      '"zed/-app#10" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link',
    );
    await expect(actions.startSession("worker", "zed/app#10", "zed/-app#1")).rejects.toThrow(
      '"zed/-app#1" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link',
    );
    expect(await missing(join(paths.stateDir, "sessions.json"))).toBe(true);
    expect(await missing(join(paths.stateDir, "worktrees"))).toBe(true);

    answers.startSession = await outcome(() => actions.startSession("worker", "ZED/APP#11", "https://github.com/Zed/App/issues/1"));
    await expect(stable(answers, paths.stateDir)).toMatchFileSnapshot(golden("actions.json"));
  });
});

describe("the CLI", () => {
  it("refuses a worker whose --track does not parse, writing nothing", async () => {
    const paths = await tempPaths();
    const klyro = cli({ env: { GITHUB_TOKEN: "t" }, paths, gh: github() });
    await expect(klyro("session", "start", "worker", "zed/app#10", "--track", "zed/-app#1")).rejects.toThrow(
      '"zed/-app#1" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link',
    );
    expect(await missing(join(paths.stateDir, "sessions.json"))).toBe(true);
    expect(await missing(join(paths.stateDir, "worktrees"))).toBe(true);
  });

  it("shows and checks a brief named by link and in lower case as on main", async () => {
    const paths = await tempPaths();
    const klyro = cli({ env: { GITHUB_TOKEN: "t" }, paths, gh: github() });
    await expect(await klyro("brief", "show", "https://github.com/Zed/App/issues/10")).toMatchFileSnapshot(golden("brief-show.txt"));
    await expect(await klyro("brief", "check", "zed/app#10")).toMatchFileSnapshot(golden("brief-check.txt"));
  });
});

describe("the docker sweep's session for a worktree path", () => {
  it("names, or throws, as on main", async () => {
    const docker = new DockerJanitor(noRun, ["/wt"]);
    const names: Record<string, unknown> = {};
    for (const path of ["/wt/o/r/12", "/wt/o/r/012", "/wt/Zed/App/10", "/wt/a:b/r/1"]) names[path] = await outcome(() => docker.sessionForPath(path));
    expect(names).toEqual({
      "/wt/o/r/12": { value: "klyro-worker-o-r-12-58f7d7" },
      "/wt/o/r/012": { value: "klyro-worker-o-r-12-58f7d7" },
      "/wt/Zed/App/10": { value: "klyro-worker-zed-app-10-3e9409" },
      "/wt/a:b/r/1": {
        threw: "TicketRefError",
        message: '"a:b/r#1" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link',
      },
    });
  });
});

describe("a Linear ticket's worktree path", () => {
  it("names its worker's session to the docker sweep, and any other folder none", () => {
    const docker = new DockerJanitor(noRun, ["/wt"]);
    const session = SessionService.nameFor("worker", parseTicketRef("linear:acme:o/r:APP-42"));
    expect(docker.sessionForPath("/wt/o/r/acme/APP-42")).toBe(session);
    expect(docker.sessionForPath("/wt/o/r/acme/APP-42/packages/web")).toBe(session);
    for (const path of ["/wt/o/r/acme", "/wt/o/r/acme/notes", "/wt/o/r/acme/app-42", "/elsewhere/o/r/acme/APP-42"]) expect(docker.sessionForPath(path), path).toBeUndefined();
    // Below a folder of digits everything is the GitHub ticket's, so no Linear ref has such a workspace.
    expect(docker.sessionForPath("/wt/o/r/42/APP-1")).toBe(SessionService.nameFor("worker", parseTicketRef("o/r#42")));
    expect(() => parseTicketRef("linear:42:o/r:APP-1")).toThrow(TicketRefError);
    expect(ticketShortId(parseTicketRef("linear:42-acme:o/r:APP-1"))).toBe("APP-1");
  });
});

describe("a worker's KLYRO_REF", () => {
  /** A worker record for o/r#2, as test/worker-report.test.ts builds it. */
  async function workerWorld() {
    const paths = await tempPaths();
    const worktree = await tempDir();
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: "klyro-worker-a",
      role: "worker",
      ref: "o/r#2",
      cwd: worktree,
      worktree: { repoDir: join(paths.stateDir, "repos", "o", "r"), path: worktree, branch: "klyro/2" },
      startedAt: "2026-12-10T12:00:00.000Z",
    } as SessionRecord);
    const env = (ref: string) => ({ GITHUB_TOKEN: "t", KLYRO_ROLE: "worker", KLYRO_SESSION: "klyro-worker-a", KLYRO_REF: ref });
    return { paths, worktree, env };
  }

  it("passes klyro worker report's check only for the session's ticket", async () => {
    const w = await workerWorld();
    // Run from another folder: a report that passed the KLYRO_REF check stops at the folder check.
    const elsewhere = await tempDir();
    const report = (ref: string) => cli({ env: w.env(ref), paths: w.paths, cwd: elsewhere })("worker", "report", "--file", "r.md");
    for (const ok of ["O/R#2", "https://github.com/o/r/issues/2"]) {
      await expect(report(ok)).rejects.toThrow("klyro worker report runs from this worker's worktree, in its top folder");
    }
    await expect(report("o/r#3")).rejects.toThrow("KLYRO_REF (o/r#3) is not this session's ticket (o/r#2)");
    await expect(report("o/-r#2")).rejects.toThrow("KLYRO_REF (o/-r#2) is not this session's ticket (o/r#2)");
  });

  it("passes workerOpenPull's check only for the session's ticket", async () => {
    const w = await workerWorld();
    const host = { owner: async () => "Owner", changesClosing: async () => [] };
    const open = (ref: string) => workerOpenPull({ env: w.env(ref), stateDir: w.paths.stateDir }, host);
    for (const ok of ["O/R#2", "https://github.com/o/r/issues/2"]) {
      await expect(open(ok)).rejects.toThrow("o/r#2 has no open PR of yours from klyro/2 that closes it; open the PR first");
    }
    await expect(open("o/r#3")).rejects.toThrow("KLYRO_REF (o/r#3) is not this session's ticket (o/r#2)");
    await expect(open("o/-r#2")).rejects.toThrow('"o/-r#2" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link');
  });

  it("limits klyro remember to the ticket's repo", async () => {
    const paths = await tempPaths();
    const klyro = cli({ env: { KLYRO_SESSION: "w1", KLYRO_ROLE: "worker", KLYRO_REF: "https://github.com/o/r/issues/7" }, paths });
    expect(await klyro("remember", "o/r", "Run the unit tests with ./zuke test.")).toMatch(/^Remembered/);
    await expect(klyro("remember", "x/y", "Run the unit tests with ./zuke test.")).rejects.toThrow("a worker remembers facts only for its own ticket's repo, o/r");
  });
});

describe("repo-trust ask --track", () => {
  it("takes a registered track in the repo, by any case or link, and refuses others as on main", async () => {
    const paths = await tempPaths();
    const clock = new FakeClock();
    const tracks = new TrackRegistry(join(paths.configDir, "tracks.json"), clock);
    await tracks.add(parseTicketRef("Zed/App#1"), new Date(clock.now()));
    await tracks.add(parseTicketRef("acme/lib#1"), new Date(clock.now()));
    const klyro = cli({ env: {}, paths, clock });
    const passed = async (track: string) => {
      const result = await outcome(() => klyro("repo-trust", "ask", "zed/app", "--track", track));
      const message = (result as { message?: string }).message ?? "";
      expect(message).not.toMatch(/is not a registered track|is not in zed\/app|no registered track/);
    };
    await passed("ZED/APP#1");
    await passed("https://github.com/Zed/App/issues/1");
    await expect(klyro("repo-trust", "ask", "zed/app", "--track", "zed/app#2")).rejects.toThrow("zed/app#2 is not a registered track");
    await expect(klyro("repo-trust", "ask", "zed/app", "--track", "acme/lib#1")).rejects.toThrow("acme/lib#1 is not in zed/app");
  });
});

describe("klyro check report --ticket", () => {
  it("refuses a ticket with no open PR of the owner's, and one that does not parse, as on main", async () => {
    const paths = await tempPaths();
    const dir = await tempDir();
    const file = join(dir, "proof.json");
    const head = "a".repeat(40);
    await writeFile(
      file,
      JSON.stringify({ version: 1, head, mergeBase: "c".repeat(40), base: "origin/main", command: [], tests: [], reverted: [], outcome: "skipped", runs: {} }),
    );
    const klyro = cli({ env: { GITHUB_TOKEN: "t" }, paths, gh: github() });
    await expect(klyro("check", "report", "--kind", "proof", "--file", file, "--ticket", "ZED/APP#10", "--dir", dir)).rejects.toThrow(
      "ZED/APP#10 has no open pull request of yours that closes it",
    );
    await expect(klyro("check", "report", "--kind", "proof", "--file", file, "--ticket", "zed/-app#10", "--dir", dir)).rejects.toThrow(
      '"zed/-app#10" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link',
    );
  });
});

type Result = Awaited<ReturnType<TrackReader["readAll"]>>[number];

function ticketOf(ref: string): Ticket {
  return { ref: parseTicketRef(ref), title: "t", url: "", closed: false, status: "working", labels: [], blockedBy: [], blockersUnread: 0, askBeforeMerge: false };
}

function trackResult(ref: string, tickets: Ticket[]): Result {
  const track = { ref: parseTicketRef(ref), title: "track", url: "", closed: false, labelled: true, tickets, ticketsTruncated: false } as unknown as Track;
  const entry = { ref: parseTicketRef(ref), addedAt: "2026-12-01T00:00:00.000Z", switches: {} } as Result["entry"];
  return { entry, view: { entry, track, fresh: true } };
}

describe("restore of a worker whose ticket moved", () => {
  it("reports the move, and prints its lines, as on main", async () => {
    const w = await sessionWorld({ makeFolders: true });
    const gone = async (view: Awaited<ReturnType<SessionService["startManager"]>>) => {
      const id = randomUUID();
      const transcript = join(w.projects, projectFolderName(view.record.cwd), `${id}.jsonl`);
      await mkdir(dirname(transcript), { recursive: true });
      await writeFile(transcript, `{"type":"summary"}\n${JSON.stringify({ type: "user", cwd: view.record.cwd, sessionId: id })}\n`);
      w.clock.advance(1000);
      const activity = activityFile(w.stateDir, view.record.name);
      await mkdir(dirname(activity), { recursive: true });
      await writeFile(activity, JSON.stringify({ at: new Date(w.clock.now()).toISOString(), event: "stop", transcriptPath: transcript }));
      w.tmux.sessions.delete(view.record.name);
    };
    await gone(await w.svc.startWorker(parseTicketRef("zed/app#10"), { track: parseTicketRef("Zed/App#1") }));
    await gone(await w.svc.startManager(parseTicketRef("Zed/App#1")));
    const restore = new SessionRestore({
      sessions: w.svc,
      tracks: async () => ({ readAll: async () => [trackResult("Zed/App#1", []), trackResult("Zed/App#2", [ticketOf("zed/app#10")])] }),
      clock: w.clock,
    });
    const report = await restore.run({ dryRun: true });
    expect(report.failed.find((f) => f.session === "klyro-worker-zed-app-10-3e9409")?.reason).toBe("its ticket moved to another track; start it again");
    await expect(`${restoreLines(report).join("\n")}\n`).toMatchFileSnapshot(golden("restore.txt"));
  });
});

describe("the web board of a track that cannot be read", () => {
  it("is the empty board, as on main", async () => {
    const dir = await tempDir();
    const clock = new FakeClock(Date.parse("2026-12-10T12:00:00Z"));
    const registry = new TrackRegistry(join(dir, "tracks.json"));
    await registry.add(parseTicketRef("Zed/App#1"), new Date(0));
    const views = new WebViews({
      registry,
      tracks: async () => ({
        read: async () => {
          throw new Error("GitHub is down");
        },
      }),
      sessions: async () => ({ list: async () => [] }),
      store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
      settled: async () => true,
      events: new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} }),
      doctor: async () => [],
      config: async () => parseConfig({}),
      settings: new SettingsService({ configFile: join(dir, "config.json"), registry, logFile: join(dir, "settings.log"), clock }),
      clock,
      escalations: async () => [],
      stalls: async () => [],
      mergeHolds: async () => new Map(),
    });
    const now = await views.now();
    await expect(stable(now.tracks, dir)).toMatchFileSnapshot(golden("empty-board.json"));
  });
});

describe("the first clone and worktree of a ticket", () => {
  it("runs the same programs as on main", async () => {
    const stateDir = await tempDir();
    const runner = fakeRunner(() => ({ code: 0 }));
    const result = await outcome(() => new Workspaces(runner.run, stateDir).ensureWorktree(parseTicketRef("Zed/App#10")));
    await expect(stable({ calls: runner.calls, result }, stateDir)).toMatchFileSnapshot(golden("clone.json"));
  });
});
