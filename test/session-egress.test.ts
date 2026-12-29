/**
 * A worker's start, restore, restart and stop with Klyro's egress proxy
 * (klyro-sh/klyro#838). No test here binds or asks a port: `egressPorts`
 * stands in for both.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { parseAllowlist } from "../src/egress/allowlist.js";
import { egressFile } from "../src/egress/session-file.js";
import { githubParts } from "../src/github/refs.js";
import { parseTicketRef, type TicketRef } from "../src/refs.js";
import { projectFolderName } from "../src/runtimes/claude-code/transcripts.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { activityFile } from "../src/sessions/activity.js";
import { Workspaces } from "../src/sessions/git.js";
import { LOOSER } from "../src/sessions/launch-record.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionRestore } from "../src/sessions/restore.js";
import { DEFAULT_ALLOWED_DOMAINS, settingsFile } from "../src/sessions/sandbox.js";
import { launchRecordFile, type ResumeStart, SessionService, type SessionServiceDeps, type TmuxHost, TRIAGE_SESSION } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import type { Track } from "../src/tickets/model.js";
import { FakeClock, tempDir } from "./helpers.js";

const TRACK = parseTicketRef("o/r#1");
const TICKET = parseTicketRef("o/r#12");
const W = SessionService.nameFor("worker", TICKET);
const M = SessionService.nameFor("manager", TRACK);
/** When the run of failures that `restart` expects began. */
const RUN = Date.UTC(2026, 11, 10, 11, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const exists = (file: string) => stat(file).then(() => true, () => false);
const START_AGAIN = "the egress proxy is on and this session has no usable egress file (missing); start it again";

interface EgressJson {
  version: number;
  port: number;
  token: string;
  hosts: string[];
}

class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession>();
  readonly calls: Array<readonly [what: string, ...unknown[]]> = [];
  newSessionError: Error | undefined;
  constructor(private readonly step: (step: string) => void) {}
  async newSession(options: NewSessionOptions): Promise<void> {
    this.step("tmux new");
    this.calls.push(["new", options]);
    if (this.newSessionError !== undefined) throw this.newSessionError;
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "" });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  async send(name: string, text: string): Promise<void> {
    this.calls.push(["send", name, text]);
  }
  async capture(name: string): Promise<string> {
    return `screen of ${name}\n`;
  }
  async kill(name: string): Promise<boolean> {
    this.step("tmux kill");
    this.calls.push(["kill", name]);
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
}

const supported = { configDir: "/cfg/klyro", support: async () => ({ ok: true, detail: "ok" }) };
const unsupported = { configDir: "/cfg/klyro", support: async () => ({ ok: false, detail: "bubblewrap missing" }) };

async function world(options: { on?: boolean; sessions?: Record<string, unknown>; allow?: string[]; extra?: Partial<SessionServiceDeps> } = {}) {
  const stateDir = await tempDir();
  const home = await tempDir();
  const steps: string[] = [];
  const warned: string[] = [];
  const tmux = new FakeTmux((step) => void steps.push(step));
  const clock = new FakeClock();
  const paths = new Workspaces(() => Promise.reject(new Error("no program runs here")), stateDir);
  const registry = new SessionRegistry(join(stateDir, "sessions.json"));
  const git = { refuses: false, ensured: 0 };
  /** What the port answers, and what happens while it is asked. */
  const proxy = { answers: true, asked: [] as number[], during: async (): Promise<void> => {} };
  const configOf = (on: boolean, allow = options.allow ?? []) => parseConfig({ sessions: { ...options.sessions, network: { allow, egressProxy: on } } });
  const deps: SessionServiceDeps = {
    tmux,
    workspaces: {
      ensureWorktree: async (ref: TicketRef) => {
        git.ensured++;
        const { owner, repo, number } = githubParts(ref);
        const path = paths.worktreePath(ref);
        await mkdir(path, { recursive: true });
        return { repoDir: paths.repoDir(owner, repo), path, branch: `klyro/${number}` };
      },
      removeWorktree: async () => {
        if (git.refuses) throw new Error("contains modified or untracked files");
      },
    },
    registry,
    config: configOf(options.on ?? true),
    stateDir,
    clock,
    env: { CLAUDE_CONFIG_DIR: join(home, ".claude") },
    home,
    warn: (message) => void warned.push(message),
    sandbox: supported,
    egressPorts: {
      free: async () => true,
      answers: async (port) => {
        steps.push("ask");
        proxy.asked.push(port);
        await proxy.during();
        return proxy.answers;
      },
    },
    ...options.extra,
  };
  const file = egressFile(stateDir, W);
  /** The service with the setting on or off, and other hosts, on the same state. */
  const service = (on = options.on ?? true, allow?: string[]) => new SessionService({ ...deps, config: configOf(on, allow) });
  const svc = service();
  const restore = (sessions = svc) =>
    new SessionRestore({
      sessions,
      clock,
      tracks: async () => ({
        readAll: async () => {
          const ticket = { ref: TICKET, title: "t", url: "", closed: false, status: "working", labels: [], blockedBy: [], blockersUnread: 0, askBeforeMerge: false };
          const track = { ref: TRACK, title: "track", url: "", closed: false, labelled: true, tickets: [ticket], ticketsTruncated: false } as unknown as Track;
          return [{ entry: { ref: TRACK, addedAt: "2026-12-01T00:00:00.000Z", switches: {} }, view: { entry: { ref: TRACK, addedAt: "", switches: {} }, track, fresh: true } }] as never;
        },
      }),
    });
  const activity = async (record: Record<string, unknown>) => {
    clock.advance(1000);
    await mkdir(dirname(activityFile(stateDir, W)), { recursive: true });
    await writeFile(activityFile(stateDir, W), JSON.stringify({ at: iso(clock.now()), ...record }));
  };
  const record = async () => (await registry.get(W)) ?? expect.fail("no registry record");
  return {
    stateDir, home, steps, warned, tmux, clock, registry, git, proxy, svc, service, restore, activity, record, file,
    egress: async () => JSON.parse(await readFile(file, "utf8")) as EgressJson,
    settings: async (name = W) => JSON.parse(await readFile(settingsFile(stateDir, name), "utf8")) as { sandbox?: { network: Record<string, unknown> } },
    launchRecord: () => readFile(launchRecordFile(stateDir, W), "utf8"),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Starts the worker and gives it a conversation, stalled on an API error. */
async function working(w: World, svc = w.svc): Promise<void> {
  await svc.startWorker(TICKET, { prompt: "go", track: TRACK });
  const { cwd } = await w.record();
  const id = randomUUID();
  const transcript = join(w.home, ".claude", "projects", projectFolderName(cwd), `${id}.jsonl`);
  await mkdir(dirname(transcript), { recursive: true });
  await writeFile(transcript, `${JSON.stringify({ type: "user", cwd, sessionId: id })}\n`);
  await w.activity({ event: "stop-failure", error: "overloaded", retries: 3, runAt: iso(RUN), transcriptPath: transcript });
  w.steps.length = 0;
  w.tmux.calls.length = 0;
  w.proxy.asked.length = 0;
}

/** The checked start of the worker, as the watchdog builds it. */
async function resumeStart(w: World): Promise<ResumeStart> {
  const built = await w.restore().resumeStart(await w.record());
  return "start" in built ? built.start : expect.fail(`no start: ${built.fail}`);
}

/** No start or restore gives a session an environment yet. */
const FIELDS = ["version", "port", "token", "hosts"];

const edit = async (w: World, change: Partial<EgressJson>) => writeFile(w.file, JSON.stringify({ ...(await w.egress()), ...change }));

describe("a start", () => {
  it("with the setting off names no port and removes the egress file an earlier run left", async () => {
    const w = await world({ on: false });
    await mkdir(dirname(w.file), { recursive: true });
    await writeFile(w.file, "left over");
    await w.svc.startWorker(TICKET, { prompt: "go" });
    expect(await exists(w.file)).toBe(false);
    expect(await readdir(dirname(w.file))).toEqual(["launch.json", "settings.json"]);
    expect(Object.keys((await w.settings()).sandbox?.network ?? {})).toEqual(["allowedDomains", "strictAllowlist"]);
    expect(w.proxy.asked).toEqual([]);
    expect(await exists(join(w.stateDir, "egress-ports.lock"))).toBe(false);
  });

  it("with it on waits for the port, then names it in the settings, with the hosts the sandbox allows", async () => {
    const w = await world({ allow: ["*.example.com", "a.test:8443"] });
    w.proxy.during = async () => {
      expect(await exists(settingsFile(w.stateDir, W))).toBe(false);
      expect(w.git.ensured).toBe(0);
    };
    await w.svc.startWorker(TICKET);
    const { port, hosts } = await w.egress();
    expect(Object.keys(await w.egress())).toEqual(FIELDS);
    const network = (await w.settings()).sandbox?.network;
    expect(network).toMatchObject({ httpProxyPort: port, socksProxyPort: port, strictAllowlist: true });
    expect(hosts).toEqual(network?.allowedDomains);
    expect(hosts).toEqual([...DEFAULT_ALLOWED_DOMAINS, "*.example.com", "a.test:8443"]);
    expect(w.proxy.asked).toEqual([port]);
    expect(w.steps).toEqual(["ask", "tmux new"]);
  });

  it("uses it for no manager, no triage, no worker without the sandbox and none on a runtime that cannot", async () => {
    const w = await world();
    await w.svc.startManager(TRACK);
    await w.svc.startTriage("go");
    const guardOnly = await world({ sessions: { sandbox: { whenUnavailable: "guard-only" } }, extra: { sandbox: unsupported } });
    await guardOnly.svc.startWorker(TICKET);
    const off = await world({ sessions: { sandbox: { enabled: false } } });
    await off.svc.startWorker(TICKET);
    const cannot = await world({
      extra: {
        resolveRuntime: (config, id) => {
          const runtime = resolveRuntime(config, id);
          const { egressProxy: _none, ...security } = runtime.security;
          return { ...runtime, security };
        },
      },
    });
    await cannot.svc.startWorker(TICKET);
    for (const [at, name] of [[w, M], [w, TRIAGE_SESSION], [guardOnly, W], [off, W], [cannot, W]] as const) {
      expect(await exists(egressFile(at.stateDir, name)), name).toBe(false);
      expect(JSON.stringify(await at.settings(name))).not.toContain("ProxyPort");
      expect(at.proxy.asked).toEqual([]);
    }
  });

  it("gives each start a new token", async () => {
    const w = await world();
    const tokens: string[] = [];
    for (let i = 0; i < 2; i++) {
      await w.svc.startWorker(TICKET);
      tokens.push((await w.egress()).token);
      await w.svc.stop(W);
    }
    expect(new Set(tokens).size).toBe(2);
    for (const token of tokens) expect(token.length).toBeGreaterThanOrEqual(32);
  });

  it("is stopped by a host the proxy does not take, which it names; the proxy takes every default host", async () => {
    expect(() => parseAllowlist(DEFAULT_ALLOWED_DOMAINS)).not.toThrow();
    const w = await world({ allow: ["example.com:99999"] });
    await expect(w.svc.startWorker(TICKET)).rejects.toThrow("example.com:99999");
    await expectNothingLeft(w);
  });

  async function expectNothingLeft(w: World) {
    expect(await exists(w.file)).toBe(false);
    expect(await w.registry.list()).toEqual([]);
    expect(w.tmux.sessions.size).toBe(0);
  }

  it("fails after 10 seconds when the port does not answer, and leaves nothing", async () => {
    const w = await world();
    w.proxy.answers = false;
    const from = w.clock.now();
    const error: unknown = await w.svc.startWorker(TICKET).catch((e: unknown) => e);
    expect((error as Error).message).toBe(`Klyro's egress proxy does not answer on port ${w.proxy.asked[0]}; run \`klyro install\`, and see ${w.stateDir}/logs/egress.out.log`);
    expect(w.clock.now() - from).toBe(10_000);
    expect(w.git.ensured).toBe(0);
    await expectNothingLeft(w);
  });

  it("leaves no egress file when tmux fails, and keeps it when tmux has the session all the same", async () => {
    const w = await world();
    w.tmux.newSessionError = new Error("no server");
    await expect(w.svc.startWorker(TICKET)).rejects.toThrow("no server");
    await expectNothingLeft(w);

    const kept = await world();
    vi.spyOn(kept.tmux, "newSession").mockImplementationOnce(async ({ name }) => {
      kept.tmux.sessions.set(name, { name, alive: true, createdAt: "" });
      throw new Error("lost the answer");
    });
    await expect(kept.svc.startWorker(TICKET)).rejects.toThrow("lost the answer");
    expect(await exists(kept.file)).toBe(true);
  });

  it("says that the port stays open when a failed start cannot remove its egress file", async () => {
    const w = await world();
    vi.spyOn(w.tmux, "newSession").mockImplementationOnce(async () => {
      await rm(w.file);
      await mkdir(w.file);
      throw new Error("no server");
    });
    await expect(w.svc.startWorker(TICKET)).rejects.toThrow("no server");
    expect(w.warned).toEqual([expect.stringContaining(`${W}: could not remove its egress file, so the egress proxy keeps its port open`)]);
  });
});

describe("a restore", () => {
  it("keeps port and token, and brings the hosts up to date and waits before tmux starts the session", async () => {
    const w = await world();
    await working(w);
    const before = await w.egress();
    await edit(w, { hosts: ["old.test"] });
    w.tmux.sessions.clear();
    w.proxy.during = async () => expect(await w.egress()).toEqual(before);
    expect(await w.restore().run({ dryRun: false })).toMatchObject({ restored: [{ session: W }], failed: [] });
    expect(w.steps).toEqual(["ask", "tmux new"]);
    expect(w.proxy.asked).toEqual([before.port]);
    expect(await w.egress()).toEqual(before);
    expect(Object.keys(await w.egress())).toEqual(FIELDS);
  });

  /** What is wrong with the egress file or the proxy, and the reason a restore gives; `port` is that of the settings. */
  const problems: ReadonlyArray<readonly [what: string, reason: (port: number) => string, spoil: (w: World) => Promise<unknown>]> = [
    ["the file is missing", () => START_AGAIN, (w) => rm(w.file)],
    ["the file is bad", () => START_AGAIN.replace("missing", "not-json"), (w) => writeFile(w.file, "{")],
    ["the file names another port", () => LOOSER, async (w) => edit(w, { port: (await w.egress()).port + 1 })],
    ["the port does not answer", (port) => `does not answer on port ${port}`, async (w) => void (w.proxy.answers = false)],
  ];

  it.each(problems)("starts nothing when %s", async (_what, reason, spoil) => {
    const w = await world();
    await working(w);
    const { port } = await w.egress();
    w.tmux.sessions.clear();
    await spoil(w);
    const report = await w.restore().run({ dryRun: false });
    expect(report.restored).toEqual([]);
    expect(report.failed).toEqual([{ session: W, ref: "o/r#12", reason: expect.stringContaining(reason(port)) }]);
    expect(w.steps).not.toContain("tmux new");
    expect(await w.record()).toBeDefined();
  });

  it.each(problems)("the watchdog's restart kills nothing when %s", async (_what, reason, spoil) => {
    const w = await world();
    await working(w);
    const { port } = await w.egress();
    const start = await resumeStart(w);
    const { startedAt } = await w.record();
    await spoil(w);
    // The file may also go bad after the checks passed, so the restart itself refuses it too.
    const outcome = await w.svc.restart(W, startedAt, RUN, start);
    expect(outcome.kind).toBe("prepare-failed");
    const built = await w.restore().resumeStart(await w.record());
    if (w.proxy.answers) expect(built).toEqual({ fail: reason(port) });
    else expect(outcome).toMatchObject({ message: expect.stringContaining(reason(port)) });
    expect(w.steps).not.toContain("tmux kill");
    expect(w.tmux.sessions.has(W)).toBe(true);
  });

  it("the watchdog's restart waits before the kill, and kills nothing when the session goes on meanwhile", async () => {
    const w = await world();
    await working(w);
    const start = await resumeStart(w);
    const { startedAt } = await w.record();
    w.proxy.during = () => w.activity({ event: "prompt" });
    expect(await w.svc.restart(W, startedAt, RUN, start)).toEqual({ kind: "not-stalled" });
    expect(w.steps).toEqual(["ask"]);

    w.proxy.during = async () => {};
    await w.activity({ event: "stop-failure", error: "overloaded", retries: 3, runAt: iso(RUN) });
    w.steps.length = 0;
    expect(await w.svc.restart(W, startedAt, RUN, start)).toMatchObject({ kind: "started" });
    expect(w.steps).toEqual(["ask", "tmux kill", "tmux new"]);
  });

  it("as a dry run writes no file, does not wait, and names a missing file as the reason", async () => {
    const w = await world();
    await working(w);
    await edit(w, { hosts: ["old.test"] });
    const text = await readFile(w.file, "utf8");
    w.tmux.sessions.clear();
    expect(await w.restore().run({ dryRun: true })).toMatchObject({ restored: [{ session: W }] });
    expect(await readFile(w.file, "utf8")).toBe(text);
    await rm(w.file);
    expect(await w.restore().run({ dryRun: true })).toMatchObject({ restored: [], failed: [{ reason: START_AGAIN }] });
    expect(await exists(w.file)).toBe(false);
    expect(w.proxy.asked).toEqual([]);
  });

  it.each([[false, START_AGAIN], [true, LOOSER]] as const)("refuses a worker started with the setting %s once it is the other", async (on, reason) => {
    const w = await world();
    await working(w, w.service(on));
    w.tmux.sessions.clear();
    const report = await w.restore(w.service(!on)).run({ dryRun: false });
    expect(report).toMatchObject({ restored: [], failed: [{ reason }] });
    expect(reason).toContain("start it again");
    expect(w.steps).not.toContain("tmux new");
  });
});

it("a stop removes the egress file, also when git refuses to remove the worktree", async () => {
  const w = await world();
  await w.svc.startWorker(TICKET);
  w.git.refuses = true;
  await expect(w.svc.stop(W)).rejects.toThrow("contains modified");
  expect(await exists(w.file)).toBe(false);
  expect(await exists(launchRecordFile(w.stateDir, W))).toBe(true);
  w.git.refuses = false;
  // Without the file too, a stop goes through.
  await w.svc.stop(W);
  expect(await w.svc.list()).toEqual([]);
});

it("a stop goes through when the egress file cannot be removed, and says that the port stays open", async () => {
  const w = await world();
  await w.svc.startWorker(TICKET);
  await rm(w.file);
  await mkdir(w.file);
  await w.svc.stop(W);
  expect(await w.svc.list()).toEqual([]);
  expect(w.warned).toEqual([expect.stringContaining(`${W}: could not remove its egress file, so the egress proxy keeps its port open`)]);
});

it("the token is only in the egress file: in no output, error, event, record, settings or tmux call", async () => {
  const w = await world();
  const said: unknown[] = [];
  const printed = [vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write"), ...(["log", "warn", "error"] as const).map((name) => vi.spyOn(console, name))];
  const tokens = new Set<string>();
  /** Every file under the state folder but the egress file, as text. */
  const others = async (): Promise<string> => {
    const texts: string[] = [];
    for (const entry of await readdir(w.stateDir, { recursive: true, withFileTypes: true })) {
      const file = join(entry.parentPath, entry.name);
      if (entry.isFile() && file !== w.file) texts.push(`${file}\n${await readFile(file, "utf8")}`);
    }
    return texts.join("\n");
  };
  /** Looks for every token seen so far. */
  const check = async (what: string) => {
    if (await exists(w.file)) tokens.add((await w.egress()).token);
    const errors = said.map((s) => (s instanceof Error ? `${s.stack} ${String(s.cause)}` : JSON.stringify(s)));
    const all = [await others(), JSON.stringify(w.tmux.calls), ...errors, ...w.warned, JSON.stringify(printed.map((spy) => spy.mock.calls))].join("\n");
    for (const token of tokens) expect(all.includes(token), what).toBe(false);
  };
  try {
    // A failed start: its token is read while it waits.
    w.proxy.answers = false;
    w.proxy.during = async () => void tokens.add((await w.egress()).token);
    said.push(await w.svc.startWorker(TICKET).catch((e: unknown) => e));
    await check("a failed start");
    w.proxy.answers = true;
    w.proxy.during = async () => {};

    await working(w);
    said.push(await w.record());
    await check("a start");
    w.tmux.sessions.clear();
    said.push(await w.restore().run({ dryRun: true }), await w.restore().run({ dryRun: false }));
    await check("a restore");
    w.tmux.sessions.clear();
    w.proxy.answers = false;
    said.push(await w.restore().run({ dryRun: false }));
    await edit(w, { port: 1 });
    said.push(await w.restore().run({ dryRun: false }));
    await check("a failed restore");
    said.push(await w.svc.stop(W));
    await check("a stop");
    expect(tokens.size).toBe(2);
    expect(said.filter((s) => s instanceof Error)).toHaveLength(1);
  } finally {
    for (const spy of printed) spy.mockRestore();
  }
});
