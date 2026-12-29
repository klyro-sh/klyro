/**
 * What a session start, a resume and a restart do with a runtime's own
 * `sessionEnv` and `prepareSession` (klyro-sh/klyro#640), and that they do for
 * Claude Code, which has neither, exactly what they did before.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sentFile } from "../src/away.js";
import { parseConfig } from "../src/config.js";
import { githubParts } from "../src/github/refs.js";
import { parseTicketRef, type TicketRef } from "../src/refs.js";
import type { KnownRuntime } from "../src/runtimes/index.js";
import type { SessionPrepareInput } from "../src/runtimes/types.js";
import { projectFolderName } from "../src/runtimes/claude-code/transcripts.js";
import { activityFile } from "../src/sessions/activity.js";
import { Workspaces } from "../src/sessions/git.js";
import { launchRecordSchema, SETTINGS_CHANGED } from "../src/sessions/launch-record.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { RESTORE_PROMPT, SessionRestore } from "../src/sessions/restore.js";
import { settingsFile } from "../src/sessions/sandbox.js";
import { exitedFile, launchRecordFile, type ResumeStart, SessionService, type SessionServiceDeps, type TmuxHost } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { fakeRuntime } from "./fake-runtime.js";
import { FakeClock, tempDir } from "./helpers.js";

/** Hears each file read, renamed into place, opened by its own name or removed, before it happens (`read`: after). */
const files = vi.hoisted(() => ({ on: (_what: string, _file: string): void | Promise<void> => {} }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const mocked = {
    ...real,
    readFile: async (...args: Parameters<typeof real.readFile>) => {
      const content = await real.readFile(...args);
      await files.on("read", String(args[0]));
      return content;
    },
    rename: async (...args: Parameters<typeof real.rename>) => {
      await files.on("write", String(args[1]));
      return real.rename(...args);
    },
    open: async (...args: Parameters<typeof real.open>) => {
      await files.on("open", String(args[0]));
      return real.open(...args);
    },
    rm: async (...args: Parameters<typeof real.rm>) => {
      await files.on("remove", String(args[0]));
      return real.rm(...args);
    },
  };
  return { ...mocked, default: mocked };
});
beforeEach(() => {
  files.on = () => {};
});

const TRACK = parseTicketRef("o/r#1");
const TICKET = parseTicketRef("o/r#12");
const W = SessionService.nameFor("worker", TICKET);
/** When the run of failures that `restart` expects began. */
const RUN = Date.UTC(2026, 11, 10, 11, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const exists = (file: string) => stat(file).then(() => true, () => false);

/** A fake tmux server in memory that logs what it is asked to change. */
class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession>();
  readonly started: NewSessionOptions[] = [];
  constructor(private readonly log: (step: string) => void) {}
  async newSession(options: NewSessionOptions): Promise<void> {
    this.log("tmux new");
    this.started.push(options);
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "" });
  }
  async list(): Promise<TmuxSession[]> {
    this.log("tmux list");
    return [...this.sessions.values()];
  }
  async send(): Promise<void> {}
  async capture(name: string): Promise<string> {
    return `screen of ${name}\n`;
  }
  async kill(name: string): Promise<boolean> {
    this.log("tmux kill");
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
}

async function world(config: Record<string, unknown> = {}, extra: Partial<SessionServiceDeps> = {}) {
  const stateDir = await tempDir();
  const home = await tempDir();
  const steps: string[] = [];
  const warned: string[] = [];
  const tmux = new FakeTmux((step) => void steps.push(step));
  const clock = new FakeClock();
  const paths = new Workspaces(() => Promise.reject(new Error("no program runs here")), stateDir);
  const registry = new SessionRegistry(join(stateDir, "sessions.json"));
  const deps: SessionServiceDeps = {
    tmux,
    workspaces: {
      ensureWorktree: async (ref: TicketRef) => {
        const { owner, repo, number } = githubParts(ref);
        const path = paths.worktreePath(ref);
        await mkdir(path, { recursive: true });
        return { repoDir: paths.repoDir(owner, repo), path, branch: `klyro/${number}` };
      },
      removeWorktree: async () => {},
    },
    registry,
    config: parseConfig(config),
    stateDir,
    clock,
    env: { PATH: "/opt/bin:/bin", CLAUDE_CONFIG_DIR: join(home, ".claude") },
    home,
    node: "/opt/node",
    warn: (message) => void warned.push(message),
    keepAwake: (argv) => {
      steps.push("keep awake");
      return ["awake", ...argv];
    },
    ...extra,
  };
  const svc = new SessionService(deps);
  const restore = new SessionRestore({ sessions: svc, tracks: () => Promise.reject(new Error("no track is read here")), clock });
  /** The session's activity record, a second from now. */
  const activity = async (record: Record<string, unknown>) => {
    clock.advance(1000);
    await mkdir(dirname(activityFile(stateDir, W)), { recursive: true });
    await writeFile(activityFile(stateDir, W), JSON.stringify({ at: iso(clock.now()), ...record }));
  };
  /** The checked start of the running or gone worker, from the real restore checks. */
  const resumeStart = async (): Promise<ResumeStart> => {
    const built = await restore.resumeStart((await registry.get(W)) ?? expect.fail("no registry record"));
    return "start" in built ? built.start : expect.fail(`no start: ${built.fail}`);
  };
  const startedAt = async () => (await registry.get(W))?.startedAt ?? expect.fail("no registry record");
  return { stateDir, home, steps, warned, tmux, registry, svc, activity, resumeStart, startedAt };
}
type World = Awaited<ReturnType<typeof world>>;

/** The steps `run` takes that this file can see, in order: tmux calls, the keep-awake wrapper, and Klyro's files. */
async function stepsOf(w: World, run: () => Promise<unknown>): Promise<string[]> {
  w.steps.length = 0;
  files.on = (what, file) => {
    const path = relative(w.stateDir, file);
    if (!path.startsWith("..") && !/\.(tmp|lock)$/.test(path)) w.steps.push(`${what} ${path.replaceAll(W, "<name>").replace(/^sent\/\w+$/, "sent/<digest>")}`);
  };
  try {
    await run();
  } finally {
    files.on = () => {};
  }
  return [...w.steps];
}

describe("Claude Code, which has neither member", () => {
  const ID = "3f0c5a52-7d1e-4b6e-9a43-2f6d0c1b8e77";
  /** A worker started on Claude Code, with a conversation to resume. */
  async function started() {
    const w = await world();
    const startSteps = await stepsOf(w, () => w.svc.startWorker(TICKET, { prompt: "go", track: TRACK }));
    const cwd = join(w.stateDir, "worktrees", "o", "r", "12");
    const transcript = join(w.home, ".claude", "projects", projectFolderName(cwd), `${ID}.jsonl`);
    await mkdir(dirname(transcript), { recursive: true });
    await writeFile(transcript, `${JSON.stringify({ type: "user", cwd, sessionId: ID })}\n`);
    const env = { KLYRO_SESSION: W, KLYRO_ROLE: "worker", KLYRO_REF: "o/r#12", KLYRO_ROOT: cwd, KLYRO_TRACK: "o/r#1", COMPOSE_PROJECT_NAME: W, KLYRO_NODE: "/opt/node" };
    const argv = ["claude", "--name", W, "--settings", join(w.stateDir, "sessions", W, "settings.json")];
    return { ...w, w, startSteps, cwd, transcript, env, argv };
  }
  /** The steps of a start again, once tmux no longer lists the session. */
  const AGAIN = ["keep awake", "read sent/<digest>", "write sent/<digest>", "remove sessions/<name>/exited.json", "tmux new", "read sessions.json", "write sessions.json"];

  // Every value below was taken from the code before the two members existed.
  it("starts with the same tmux call, launch record and steps as before", async () => {
    const s = await started();
    expect(s.tmux.started).toEqual([{ name: W, cwd: s.cwd, command: ["awake", ...s.argv, "--", "go"], env: s.env }]);
    expect(Object.keys(s.tmux.started[0]?.env ?? {})).toEqual(Object.keys(s.env));
    const sha = createHash("sha256").update(await readFile(settingsFile(s.stateDir, W))).digest("hex");
    expect(await readFile(launchRecordFile(s.stateDir, W), "utf8")).toBe(`{
  "version": 1,
  "argv": [
    "claude",
    "--name",
    "${W}",
    "--settings",
    "${s.stateDir}/sessions/${W}/settings.json"
  ],
  "env": {
    "KLYRO_SESSION": "${W}",
    "KLYRO_ROLE": "worker",
    "KLYRO_REF": "o/r#12",
    "KLYRO_ROOT": "${s.cwd}",
    "KLYRO_TRACK": "o/r#1",
    "COMPOSE_PROJECT_NAME": "${W}",
    "KLYRO_NODE": "/opt/node"
  },
  "cwd": "${s.cwd}",
  "sandbox": false,
  "settingsSha256": "${sha}"
}
`);
    expect(s.startSteps).toEqual([
      "tmux list", "tmux list", "write sessions/credential-files.json", "write sessions/<name>/settings.json", "keep awake", "write sessions/<name>/launch.json", "open session-runtimes.jsonl",
      "write sessions.json", "write sent/<digest>", "remove sessions/<name>/exited.json", "tmux new",
    ]);
  });

  it("resumes and restarts with the same tmux calls and steps as before", async () => {
    const s = await started();
    const again = { name: W, cwd: s.cwd, command: ["awake", ...s.argv, "--resume", ID, "--", RESTORE_PROMPT.worker], env: s.env };
    await s.activity({ event: "stop-failure", error: "overloaded", retries: 3, runAt: iso(RUN), transcriptPath: s.transcript });
    s.tmux.started.length = 0;
    const start = await s.resumeStart();
    const before = await s.startedAt();
    expect(await stepsOf(s.w, () => s.svc.restart(W, before, RUN, start))).toEqual([
      "read sessions.json", "read sessions/<name>/activity.json", "tmux list", "tmux kill", "tmux list", ...AGAIN,
    ]);
    expect(s.tmux.started).toEqual([again]);

    s.tmux.sessions.clear();
    s.tmux.started.length = 0;
    const next = await s.resumeStart();
    const restarted = await s.startedAt();
    expect(await stepsOf(s.w, () => s.svc.resume(W, restarted, next))).toEqual(["read sessions.json", "tmux list", ...AGAIN]);
    expect(s.tmux.started).toEqual([again]);
    expect(s.warned).toEqual([]);
  });

  it("is not killed by a restart whose runtime the config no longer has", async () => {
    const s = await started();
    await s.activity({ event: "stop-failure", error: "overloaded", retries: 3, runAt: iso(RUN), transcriptPath: s.transcript });
    const start = { ...(await s.resumeStart()), runtime: "gone" };
    const at = await s.startedAt();
    expect(await stepsOf(s.w, async () => {
      expect(await s.svc.restart(W, at, RUN, start)).toEqual({
        kind: "prepare-failed",
        message: "its runtime gone is no longer in the config; add runtimes.gone back, or start the session again",
      });
    })).not.toContain("tmux kill");
    expect(s.tmux.sessions.has(W)).toBe(true);
  });
});

describe("a runtime with sessionEnv and prepareSession", () => {
  const ID = randomUUID();
  type Prepare = (input: SessionPrepareInput) => Promise<{ warnings: string[] }>;

  /** A worker started on the made-up runtime, its last turn a stop-failure of the run at RUN. `prepare` is what later preparations do. */
  async function started() {
    const inputs: SessionPrepareInput[] = [];
    const behaviour: { prepare: Prepare } = { prepare: async () => ({ warnings: [] }) };
    const runtime: KnownRuntime = {
      ...fakeRuntime({ id: "made" }),
      sessionEnv: (stateDir) => ({ MADE_UP_HOME: join(stateDir, "made-up") }),
      prepareSession: async (input) => {
        inputs.push(input);
        return behaviour.prepare(input);
      },
    };
    const w = await world(
      { runtimes: { made: { kind: "claude-code" } }, defaultRuntime: "made" },
      { resolveRuntime: () => runtime, sandbox: { configDir: "/cfg", support: async () => ({ ok: true, detail: "ok" }) } },
    );
    behaviour.prepare = async () => ({ warnings: ["first"] });
    await w.svc.startWorker(TICKET, { prompt: "go", track: TRACK });
    const cwd = join(w.stateDir, "worktrees", "o", "r", "12");
    const source = runtime.transcripts?.({}, w.home) ?? expect.fail("the fake has transcripts");
    const transcript = join(source.location, source.folderOf(cwd), `${ID}.log`);
    await mkdir(dirname(transcript), { recursive: true });
    await writeFile(transcript, `${JSON.stringify({ id: ID, cwd })}\n`);
    const stalled = () => w.activity({ event: "stop-failure", error: "overloaded", retries: 3, runAt: iso(RUN), transcriptPath: transcript });
    await stalled();
    const launch = launchRecordSchema.parse(JSON.parse(await readFile(launchRecordFile(w.stateDir, W), "utf8")));
    const settings: unknown = JSON.parse(await readFile(settingsFile(w.stateDir, W), "utf8"));
    /** What each preparation of this worker gets. */
    const input = { argv: launch.argv, role: "worker", cwd, settings, stateDir: w.stateDir, home: w.home, path: "/opt/bin:/bin", node: "/opt/node", bin: undefined };
    return { ...w, w, inputs, behaviour, launch, input, stalled };
  }
  type Started = Awaited<ReturnType<typeof started>>;

  it("goes the whole way: a start, a resume after tmux lost it, and a restart, each prepared and warned of once", async () => {
    const s = await started();
    expect(s.inputs).toEqual([s.input]);
    expect(s.warned).toEqual([`${W}: first`]);

    s.behaviour.prepare = async () => ({ warnings: ["second"] });
    s.tmux.sessions.clear();
    const start = await s.resumeStart();
    expect(start).toMatchObject({ launchArgv: s.launch.argv, settingsSha256: s.launch.settingsSha256, argv: [...s.launch.argv, "continue", ID] });
    expect(await s.svc.resume(W, await s.startedAt(), start)).toMatchObject({ kind: "started" });
    expect(s.tmux.started).toHaveLength(2);
    expect(s.tmux.started[1]).toMatchObject({ command: ["awake", ...start.argv, `say=${start.prompt}`], env: s.launch.env });
    expect(s.launch.env.MADE_UP_HOME).toBe(join(s.stateDir, "made-up"));
    expect(s.inputs).toEqual([s.input, s.input]);
    expect(s.warned).toEqual([`${W}: first`, `${W}: second`]);

    s.behaviour.prepare = async () => {
      s.steps.push("prepare");
      return { warnings: ["third"] };
    };
    await s.stalled();
    const again = await s.resumeStart();
    const at = await s.startedAt();
    const steps = await stepsOf(s.w, async () => expect(await s.svc.restart(W, at, RUN, again)).toMatchObject({ kind: "started" }));
    expect(steps.filter((step) => ["prepare", "tmux kill", "tmux new"].includes(step))).toEqual(["prepare", "tmux kill", "tmux new"]);
    expect(s.inputs).toEqual([s.input, s.input, s.input]);
    expect(s.warned).toEqual([`${W}: first`, `${W}: second`, `${W}: third`]);
  });

  const failures: ReadonlyArray<readonly [what: string, message: string, called: number, fail: (s: Started) => Promise<unknown>]> = [
    ["the preparation throws", "trust its hooks first", 1, async (s) => {
      s.behaviour.prepare = () => Promise.reject(new Error("trust its hooks first"));
    }],
    ["the settings file changed after the check", SETTINGS_CHANGED, 0, (s) => writeFile(settingsFile(s.stateDir, W), "{}\n")],
    ["the settings file is gone after the check", SETTINGS_CHANGED, 0, (s) => rm(settingsFile(s.stateDir, W))],
  ];

  it.each(failures)("resumes nothing and changes nothing when %s", async (_what, message, called, fail) => {
    const s = await started();
    s.tmux.sessions.clear();
    s.tmux.started.length = 0;
    s.inputs.length = 0;
    const start = await s.resumeStart();
    await writeFile(exitedFile(s.stateDir, W), "{}");
    const sent = await readFile(sentFile(s.stateDir, W), "utf8");
    const record = await s.registry.get(W);
    await fail(s);
    expect(await s.svc.resume(W, await s.startedAt(), start)).toEqual({ kind: "prepare-failed", message });
    expect(s.inputs).toHaveLength(called);
    expect(s.tmux.started).toEqual([]);
    expect(await exists(exitedFile(s.stateDir, W))).toBe(true);
    expect(await readFile(sentFile(s.stateDir, W), "utf8")).toBe(sent);
    expect(await s.registry.get(W)).toEqual(record);
  });

  it.each(failures)("kills nothing on a restart when %s", async (_what, message, called, fail) => {
    const s = await started();
    s.inputs.length = 0;
    const start = await s.resumeStart();
    await fail(s);
    s.steps.length = 0;
    expect(await s.svc.restart(W, await s.startedAt(), RUN, start)).toEqual({ kind: "prepare-failed", message });
    expect(s.inputs).toHaveLength(called);
    expect(s.steps).not.toContain("tmux kill");
    expect(s.tmux.sessions.has(W)).toBe(true);
  });

  it("gives kill-failed, not prepare-failed, when the check after the preparation or the kill fails", async () => {
    const s = await started();
    const start = await s.resumeStart();
    vi.spyOn(s.tmux, "kill").mockRejectedValueOnce(new Error("no server running"));
    expect(await s.svc.restart(W, await s.startedAt(), RUN, start)).toEqual({ kind: "kill-failed", message: "no server running" });
    expect(s.tmux.started).toHaveLength(1);
  });

  it("prepares nothing on a restart that is not-gone or not-stalled", async () => {
    const s = await started();
    s.inputs.length = 0;
    const start = await s.resumeStart();
    expect(await s.svc.restart(W, iso(0), RUN, start)).toEqual({ kind: "not-gone" });
    expect(await s.svc.restart(W, await s.startedAt(), RUN - 1, start)).toEqual({ kind: "not-stalled" });
    s.tmux.sessions.clear();
    expect(await s.svc.restart(W, await s.startedAt(), RUN, start)).toEqual({ kind: "not-gone" });
    expect(s.inputs).toEqual([]);
  });

  it("kills nothing when the session goes on while it is prepared", async () => {
    const s = await started();
    const start = await s.resumeStart();
    s.behaviour.prepare = async () => {
      await s.activity({ event: "prompt" });
      return { warnings: [] };
    };
    s.steps.length = 0;
    expect(await s.svc.restart(W, await s.startedAt(), RUN, start)).toEqual({ kind: "not-stalled" });
    expect(s.steps).not.toContain("tmux kill");
    expect(s.tmux.sessions.has(W)).toBe(true);
  });

  it("reads the settings file once per resume, so a file swapped after that read is not what the runtime gets", async () => {
    const s = await started();
    s.tmux.sessions.clear();
    s.inputs.length = 0;
    const start = await s.resumeStart();
    const at = await s.startedAt();
    const settings = settingsFile(s.stateDir, W);
    let reads = 0;
    files.on = async (what, file) => {
      if (what !== "read" || file !== settings) return;
      reads += 1;
      await writeFile(settings, JSON.stringify({ forbid: [], cage: null, shun: [] }));
    };
    expect(await s.svc.resume(W, at, start)).toMatchObject({ kind: "started" });
    expect(reads).toBe(1);
    expect(s.inputs).toEqual([s.input]);
  });
});
