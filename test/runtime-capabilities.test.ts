import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type KlyroConfig, parseConfig } from "../src/config.js";
import { capabilityRefusal, confinedRole, missingCapabilities, roleRefusal } from "../src/runtimes/capabilities.js";
import { SESSION_ROLES, type StartedRole } from "../src/runtimes/choices.js";
import { type KnownRuntime, resolveRuntime, RUNTIME_CAPABILITIES, type RuntimeCapability } from "../src/runtimes/index.js";
import { noSignInText } from "../src/runtimes/sign-in.js";
import type { SessionRecord } from "../src/sessions/registry.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionRestore } from "../src/sessions/restore.js";
import { type SandboxSupport, settingsFile } from "../src/sessions/sandbox.js";
import { launchRecordFile, sessionSecurityPolicy, SessionService, type SessionServiceDeps } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { parseTicketRef } from "../src/refs.js";
import { FakeClock, tempDir } from "./helpers.js";

const ROLES: readonly StartedRole[] = ["manager", "worker", "triage"];
const TICKET = parseTicketRef("o/r#12");
const TRACK = parseTicketRef("o/r#1");

type Raw = { sessions?: Record<string, Record<string, unknown>> };

/** A config with the `fake` runtime id, bound to `role` when one is given. */
function configWith(role?: StartedRole, raw: Raw = {}): KlyroConfig {
  const sessions = { ...raw.sessions, ...(role !== undefined ? { [role]: { ...raw.sessions?.[role], runtime: "fake" } } : {}) };
  return parseConfig({ runtimes: { fake: { kind: "claude-code" } }, sessions });
}

/** Claude Code under the id `fake`, without the capabilities in `lacks`. */
function stub(...lacks: RuntimeCapability[]): KnownRuntime {
  const real = resolveRuntime(parseConfig({}), "claude-code");
  return { ...real, id: "fake", capabilities: new Set(RUNTIME_CAPABILITIES.filter((c) => !lacks.includes(c))) };
}

/** A made-up runtime under the id `fake` that Klyro can hold only for a worker, through its sandbox; without the capabilities in `lacks`. */
function workerOnly(...lacks: RuntimeCapability[]): KnownRuntime {
  const runtime = stub(...lacks);
  return { ...runtime, displayName: "Made Up", sessionRoles: ["worker"], security: { ...runtime.security, sandboxRequired: true } };
}

const GUARD_ONLY: Raw = { sessions: { sandbox: { whenUnavailable: "guard-only" } } };
const SANDBOX_OFF: Raw = { sessions: { sandbox: { enabled: false } } };

/** A service on fakes whose `fake` id resolves to `runtime`; every other id is the real one. */
async function world(config: KlyroConfig, runtime: KnownRuntime, support: SandboxSupport = { ok: true, detail: "ok" }) {
  const stateDir = await tempDir();
  const live = new Map<string, TmuxSession>();
  const tmux = {
    newSession: vi.fn(async (options: NewSessionOptions) => void live.set(options.name, { name: options.name, alive: true, createdAt: "" })),
    list: async () => [...live.values()],
    send: async () => {},
    capture: async () => "",
    kill: vi.fn(async (name: string) => live.delete(name)),
    attachCommand: (name: string) => ["tmux", "attach", name],
  };
  const ensureWorktree = vi.fn(async () => {
    const path = join(stateDir, "worktrees", "o", "r", "12");
    await mkdir(path, { recursive: true });
    return { repoDir: join(stateDir, "repos", "o", "r"), path, branch: "klyro/12" };
  });
  const host = { configDir: join(stateDir, "config"), support: vi.fn(async () => support) };
  const resolve = vi.fn((c: KlyroConfig, id: string) => (id === "fake" ? runtime : resolveRuntime(c, id)));
  const clock = new FakeClock();
  const deps: SessionServiceDeps = {
    tmux,
    workspaces: { ensureWorktree, removeWorktree: async () => {} },
    registry: new SessionRegistry(join(stateDir, "sessions.json")),
    config,
    stateDir,
    clock,
    sandbox: host,
    resolveRuntime: resolve,
  };
  const svc = new SessionService(deps);
  const settings = (name: string) => readFile(settingsFile(stateDir, name), "utf8");
  const launchRecord = async (name: string) => JSON.parse(await readFile(launchRecordFile(stateDir, name), "utf8")) as { sandbox: boolean; runtime?: string };
  return { svc, deps, tmux, live, ensureWorktree, host, resolve, clock, stateDir, settings, launchRecord };
}

describe("missingCapabilities", () => {
  it("needs the guard's hook for every role, with the sandbox on or off", () => {
    for (const role of ROLES) {
      for (const raw of [{}, SANDBOX_OFF]) expect(missingCapabilities(role, stub("pre-tool-hook"), configWith(undefined, raw))).toEqual(["pre-tool-hook"]);
    }
  });

  it("needs file deny rules only while the sandbox setting is on", () => {
    for (const role of ROLES) {
      expect(missingCapabilities(role, stub("file-deny-rules"), configWith())).toEqual(["file-deny-rules"]);
      expect(missingCapabilities(role, stub("file-deny-rules"), configWith(undefined, SANDBOX_OFF))).toEqual([]);
    }
  });

  it("needs the OS sandbox for a worker under refuse only", () => {
    const runtime = stub("os-sandbox");
    expect(missingCapabilities("worker", runtime, configWith())).toEqual(["os-sandbox"]);
    expect(missingCapabilities("worker", runtime, configWith(undefined, GUARD_ONLY))).toEqual([]);
    expect(missingCapabilities("worker", runtime, configWith(undefined, SANDBOX_OFF))).toEqual([]);
    expect(missingCapabilities("manager", runtime, configWith())).toEqual([]);
    expect(missingCapabilities("triage", runtime, configWith())).toEqual([]);
  });

  it("needs nothing a session can do without, and nothing of claude-code", () => {
    const optional = stub("resume", "transcripts-with-usage", "helper-agents", "auto-compact", "remote-control", "tool-limits");
    for (const role of ROLES) {
      expect(missingCapabilities(role, optional, configWith())).toEqual([]);
      expect(missingCapabilities(role, resolveRuntime(parseConfig({}), "claude-code"), parseConfig({}))).toEqual([]);
    }
  });

  it("lists what is missing in the capabilities' own order, and the refusal names it", () => {
    const runtime = stub("os-sandbox", "pre-tool-hook");
    const missing = missingCapabilities("worker", runtime, configWith());
    expect(capabilityRefusal("worker", runtime, missing)).toBe("worker cannot run on runtime fake: it lacks pre-tool-hook, os-sandbox");
  });
});

describe("roleRefusal", () => {
  const off = configWith(undefined, SANDBOX_OFF);

  it("names a missing capability first, whatever else applies", () => {
    expect(roleRefusal("manager", workerOnly("pre-tool-hook"), off)).toBe("manager cannot run on runtime fake: it lacks pre-tool-hook");
    expect(roleRefusal("worker", workerOnly("pre-tool-hook"), off)).toBe("worker cannot run on runtime fake: it lacks pre-tool-hook");
  });

  it("then a role the runtime does not run, naming those it does in their own order", () => {
    for (const config of [configWith(), off]) {
      for (const role of ["manager", "triage"] as const) expect(roleRefusal(role, workerOnly(), config)).toBe(`${role} cannot run on runtime fake: Made Up runs only worker sessions in Klyro`);
    }
    // A worker it does not run: its role is named before the sandbox setting.
    expect(roleRefusal("worker", { ...workerOnly(), sessionRoles: ["triage", "manager"] }, off)).toBe("worker cannot run on runtime fake: Made Up runs only manager and triage sessions in Klyro");
  });

  it("says of a runtime with an empty list only that it runs no sessions, and never that its model is on this machine", () => {
    const none = { ...stub(), displayName: "Made Up", sessionRoles: [], signInArgs: null };
    for (const role of ROLES) expect(roleRefusal(role, none, configWith())).toBe(`${role} cannot run on runtime fake: Made Up runs no sessions in Klyro`);
    expect(noSignInText(none)).toBe("Made Up (fake) has no sign-in");
  });

  it("then a worker with the sandbox setting off, only where the runtime needs its sandbox", () => {
    expect(roleRefusal("worker", workerOnly(), off)).toBe("worker cannot run on runtime fake: it needs sessions.sandbox.enabled");
    expect(roleRefusal("worker", { ...stub(), sessionRoles: ["worker"] }, off)).toBeUndefined();
  });

  it("last a worker on a runtime that is a preview for it, with the runtime's own words, until the switch is on", () => {
    const preview = { ...workerOnly(), workerPreview: "nobody tried it" };
    const allowed: Raw = { sessions: { worker: { allowPreviewRuntime: true } } };
    expect(roleRefusal("worker", preview, off)).toBe("worker cannot run on runtime fake: it needs sessions.sandbox.enabled");
    expect(roleRefusal("worker", preview, configWith())).toBe("worker cannot run on runtime fake: it is a preview (nobody tried it); sessions.worker.allowPreviewRuntime lets it run");
    expect(roleRefusal("worker", preview, configWith(undefined, allowed))).toBeUndefined();
    // The switch lifts nothing else.
    expect(roleRefusal("worker", preview, configWith(undefined, { sessions: { ...allowed.sessions, ...SANDBOX_OFF.sessions } }))).toBe("worker cannot run on runtime fake: it needs sessions.sandbox.enabled");
    expect(roleRefusal("manager", preview, configWith(undefined, allowed))).toBe("manager cannot run on runtime fake: Made Up runs only worker sessions in Klyro");
    // The preview is the worker's alone.
    for (const role of ["manager", "triage"] as const) expect(roleRefusal(role, { ...preview, sessionRoles: ROLES }, configWith())).toBeUndefined();
  });

  it("gives nothing for a worker on a runtime with everything, nor for any role on one that names no roles", () => {
    expect(roleRefusal("worker", workerOnly(), configWith())).toBeUndefined();
    expect(roleRefusal("worker", workerOnly(), configWith(undefined, GUARD_ONLY))).toBeUndefined();
    expect(stub().sessionRoles).toBeUndefined();
    for (const role of ROLES) for (const config of [configWith(), off]) expect(roleRefusal(role, stub(), config)).toBeUndefined();
    // The sandbox a runtime needs is a worker's: the others have none anywhere.
    const needing = { ...workerOnly(), sessionRoles: ROLES };
    for (const role of ["manager", "triage"] as const) expect(roleRefusal(role, needing, off)).toBeUndefined();
  });
});

describe("the gate at a start", () => {
  it("refuses a worker before its worktree, settings, sandbox probe and window", async () => {
    const w = await world(configWith("worker"), stub("os-sandbox", "pre-tool-hook"));
    await expect(w.svc.startWorker(TICKET)).rejects.toThrow("worker cannot run on runtime fake: it lacks pre-tool-hook, os-sandbox");
    expect(w.ensureWorktree).not.toHaveBeenCalled();
    expect(w.tmux.newSession).not.toHaveBeenCalled();
    expect(w.host.support).not.toHaveBeenCalled();
    await expect(w.settings(SessionService.nameFor("worker", TICKET))).rejects.toThrow(/ENOENT/);
  });

  it("refuses a manager before its settings and window", async () => {
    const w = await world(configWith("manager"), stub("pre-tool-hook"));
    await expect(w.svc.startManager(TRACK)).rejects.toThrow("manager cannot run on runtime fake: it lacks pre-tool-hook");
    expect(w.tmux.newSession).not.toHaveBeenCalled();
    expect(w.host.support).not.toHaveBeenCalled();
    await expect(w.settings(SessionService.nameFor("manager", TRACK))).rejects.toThrow(/ENOENT/);
  });

  it("refuses the triage on the manager's runtime when it has none of its own", async () => {
    const w = await world(configWith("manager"), stub("pre-tool-hook"));
    await expect(w.svc.startTriage("go")).rejects.toThrow("triage cannot run on runtime fake: it lacks pre-tool-hook");
    expect(w.tmux.newSession).not.toHaveBeenCalled();
    await expect(w.settings("klyro-triage")).rejects.toThrow(/ENOENT/);
  });

  it("checks the runtime the role is bound to, not the default", async () => {
    const bound = await world(configWith("worker"), stub("pre-tool-hook"));
    await expect(bound.svc.startWorker(TICKET)).rejects.toThrow(/worker cannot run on runtime fake/);
    const other = await world(configWith("manager"), stub("pre-tool-hook"));
    const view = await other.svc.startWorker(TICKET);
    expect(await other.launchRecord(view.record.name)).not.toHaveProperty("runtime");
  });

  it("renders and launches a worker on one runtime object, resolved once", async () => {
    const real = stub();
    const render = vi.fn(real.security.render.bind(real.security));
    const launchArgs = vi.fn(real.launchArgs.bind(real));
    const w = await world(configWith("worker"), real);
    // A new object at each resolve: spies on the first are both called only when that object is passed along.
    w.resolve.mockImplementation((c, id) => (id === "fake" ? { ...real, security: { ...real.security }, launchArgs: real.launchArgs.bind(real) } : resolveRuntime(c, id)));
    w.resolve.mockImplementationOnce(() => ({ ...real, security: { ...real.security, render }, launchArgs }));
    const view = await w.svc.startWorker(TICKET, { size: "small" });
    expect(render).toHaveBeenCalledTimes(1);
    expect(launchArgs).toHaveBeenCalledTimes(1);
    expect(w.resolve.mock.calls.map(([, id]) => id)).toEqual(["fake"]);
    expect((await w.launchRecord(view.record.name)).runtime).toBe("fake");
  });
});

describe("a worker on a runtime without os-sandbox under guard-only", () => {
  it("starts with the deny rules, no sandbox, and no probe of the machine", async () => {
    const config = configWith("worker", GUARD_ONLY);
    const w = await world(config, stub("os-sandbox"));
    const policy = await sessionSecurityPolicy(w.deps, "worker", stub("os-sandbox"));
    expect(policy.sandbox).toBeNull();
    const failed = { ...w.deps, sandbox: { configDir: w.host.configDir, support: async () => ({ ok: false, detail: "none here" }) } };
    const where = await sessionSecurityPolicy(failed, "worker", stub());
    expect(policy.rules).not.toBeNull();
    expect(policy.rules).toEqual(where.rules);

    const view = await w.svc.startWorker(TICKET);
    expect(w.host.support).not.toHaveBeenCalled();
    expect((await w.launchRecord(view.record.name)).sandbox).toBe(false);
    const settings = JSON.parse(await w.settings(view.record.name)) as { permissions: { deny: string[] }; sandbox?: unknown };
    expect(settings).not.toHaveProperty("sandbox");
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Read(~/.ssh/**)", "Read(~/.aws/**)"]));
  });
});

describe("a worker on a runtime whose deny rules need its sandbox", () => {
  const needing = (): KnownRuntime => {
    const runtime = stub();
    return { ...runtime, security: { ...runtime.security, sandboxRequired: true } };
  };

  it.each([["refuse", {}], ["guard-only", GUARD_ONLY]])("does not start where the sandbox does not hold, with whenUnavailable at %s", async (_name, raw) => {
    const w = await world(configWith("worker", raw), needing(), { ok: false, detail: "it did not hold" });
    await expect(w.svc.startWorker(TICKET)).rejects.toThrow("no worker starts on runtime fake without its sandbox, whatever sessions.sandbox.whenUnavailable says: it did not hold");
    expect(w.ensureWorktree).not.toHaveBeenCalled();
    expect(w.live.size).toBe(0);
  });

  it("gets the sandbox where it holds", async () => {
    const w = await world(configWith("worker", GUARD_ONLY), needing());
    expect((await sessionSecurityPolicy(w.deps, "worker", needing())).sandbox).toMatchObject({ failIfUnavailable: true });
  });
});

describe("role settings the runtime cannot honour", () => {
  it("are null and off in the policy, with the sandbox setting on and off, whatever the config's runtime is", async () => {
    for (const raw of [{}, SANDBOX_OFF]) {
      // The config binds the manager to claude-code: only the runtime passed in counts.
      const w = await world(configWith(undefined, raw), stub());
      expect(await sessionSecurityPolicy(w.deps, "manager", stub("auto-compact", "remote-control"))).toMatchObject({ autoCompactPercent: null, remoteControl: "off" });
      expect(await sessionSecurityPolicy(w.deps, "manager", resolveRuntime(w.deps.config, "claude-code"))).toMatchObject({ autoCompactPercent: 50, remoteControl: "owner" });
    }
  });
});

describe("the gate at a restore", () => {
  /** A session started while its role's runtime was whole, then judged by a service whose `fake` runtime lacks `lacks`. */
  const startedThenBound = (role: "worker" | "manager", raw: Raw, ...lacks: RuntimeCapability[]) => startedThenOn(stub(...lacks), role, raw);

  /** A session started on Claude Code, then judged by a service whose `fake` runtime is `runtime`, under the config `now`. */
  async function startedThenOn(runtime: KnownRuntime, role: "worker" | "manager", raw: Raw, now: Raw = raw) {
    const w = await world(configWith(undefined, raw), stub());
    const { record }: { record: SessionRecord } = role === "worker" ? await w.svc.startWorker(TICKET, { track: TRACK }) : await w.svc.startManager(TRACK);
    const deps = { ...w.deps, config: configWith(role, now), resolveRuntime: (c: KlyroConfig, id: string) => (id === "fake" ? runtime : resolveRuntime(c, id)) };
    const svc = new SessionService(deps);
    w.tmux.newSession.mockClear();
    w.host.support.mockClear();
    const sandboxSupport = vi.spyOn(svc, "sandboxSupport");
    const track = {
      entry: { ref: TRACK, addedAt: "2026-12-01T00:00:00.000Z", switches: {} },
      view: { fresh: true, track: { ref: TRACK, closed: false, tickets: [{ ref: TICKET, closed: false, status: "working" }] } },
    };
    const restore = new SessionRestore({ sessions: svc, tracks: async () => ({ readAll: async () => [track] as never }), clock: w.clock });
    return { ...w, svc, restore, record, sandboxSupport };
  }

  it("launchCurrent refuses without a probe and leaves the settings file as it was", async () => {
    const w = await startedThenBound("manager", {}, "pre-tool-hook");
    await writeFile(settingsFile(w.stateDir, w.record.name), "as it was");
    await expect(w.svc.launchCurrent(w.record)).rejects.toThrow("manager cannot run on runtime fake: it lacks pre-tool-hook");
    expect(w.host.support).not.toHaveBeenCalled();
    expect(await w.settings(w.record.name)).toBe("as it was");
  });

  it("fails an unsandboxed session's restore with the refusal and starts nothing", async () => {
    const w = await startedThenBound("manager", {}, "pre-tool-hook");
    expect((await w.launchRecord(w.record.name)).sandbox).toBe(false);
    w.live.clear();
    const report = await w.restore.run({ dryRun: false });
    expect(report.restored).toEqual([]);
    expect(report.failed).toEqual([{ session: w.record.name, ref: "o/r#1", reason: "manager cannot run on runtime fake: it lacks pre-tool-hook" }]);
    expect(w.tmux.newSession).not.toHaveBeenCalled();
  });

  it("fails a sandboxed worker's restore before it asks whether the sandbox can run", async () => {
    const w = await startedThenBound("worker", {}, "os-sandbox");
    expect((await w.launchRecord(w.record.name)).sandbox).toBe(true);
    w.live.clear();
    const report = await w.restore.run({ dryRun: false });
    expect(report.restored).toEqual([]);
    expect(report.failed).toEqual([{ session: w.record.name, ref: "o/r#12", reason: "worker cannot run on runtime fake: it lacks os-sandbox" }]);
    expect(w.sandboxSupport).not.toHaveBeenCalled();
    expect(w.host.support).not.toHaveBeenCalled();
    expect(w.tmux.newSession).not.toHaveBeenCalled();
  });

  it.each([
    ["a manager on a runtime that runs workers alone", "manager", {}, "manager cannot run on runtime fake: Made Up runs only worker sessions in Klyro"],
    ["a worker started before the sandbox setting was turned off", "worker", SANDBOX_OFF, "worker cannot run on runtime fake: it needs sessions.sandbox.enabled"],
  ] as const)("fails the restore of %s, and starts nothing", async (_what, role, now, reason) => {
    const w = await startedThenOn(workerOnly(), role, {}, now);
    w.live.clear();
    const report = await w.restore.run({ dryRun: false });
    expect(report.restored).toEqual([]);
    expect(report.failed).toEqual([{ session: w.record.name, ref: role === "manager" ? "o/r#1" : "o/r#12", reason }]);
    expect(w.host.support).not.toHaveBeenCalled();
    expect(w.tmux.newSession).not.toHaveBeenCalled();
  });

  it("gives the stall watchdog the refusal before anything is killed", async () => {
    const w = await startedThenBound("worker", {}, "os-sandbox");
    expect(await w.restore.resumeStart(w.record)).toEqual({ fail: "worker cannot run on runtime fake: it lacks os-sandbox" });
    expect(w.tmux.kill).not.toHaveBeenCalled();
    expect(w.live.has(w.record.name)).toBe(true);
  });

  it("refuses nothing of a runtime with every capability", async () => {
    const w = await startedThenBound("worker", {});
    for (const role of ROLES) expect(w.svc.capabilityRefusalFor(role)).toBeUndefined();
  });
});

describe("a codex runtime with a local model", () => {
  /** The gate's answer for `role`, with the preview allowed unless `worker` says otherwise. */
  function refusal(role: StartedRole, { contextTokens = 65_536, worker = {}, sandbox = {} }: { contextTokens?: number; worker?: object; sandbox?: object } = {}) {
    const localModel = { baseUrl: "http://127.0.0.1:11434/v1", model: "tiny", contextTokens };
    const config = parseConfig({ runtimes: { desk: { kind: "codex", localModel } }, defaultRuntime: "desk", sessions: { worker: { allowPreviewRuntime: true, ...worker }, sandbox } });
    return roleRefusal(role, resolveRuntime(config, "desk"), config);
  }

  it.each(["manager", "triage"] as const)("refuses a %s with the text for Codex", (role) => {
    expect(refusal(role)).toBe(`${role} cannot run on runtime desk: Codex CLI runs only worker sessions in Klyro`);
  });

  it("lets a worker run with 65,536 tokens and the preview switch on", () => {
    expect(refusal("worker")).toBeUndefined();
  });

  const modelSet = (key: string) => `worker cannot run on runtime desk: ${key} is set, and this runtime runs only its configured model, tiny. Clear it with \`klyro config set ${key} null\``;
  it.each([
    ["too little context", { contextTokens: 65_535, worker: { allowPreviewRuntime: false } }, "worker cannot run on runtime desk: its localModel has contextTokens 65535, and a worker needs at least 65536. Raise it, and the model server's own context too"],
    ["a model of its own", { worker: { model: "other", allowPreviewRuntime: false } }, modelSet("sessions.worker.model")],
    ["a model for small tickets", { worker: { small: { model: "other" } } }, modelSet("sessions.worker.small.model")],
    ["the sandbox off", { contextTokens: 65_535, sandbox: { enabled: false } }, "worker cannot run on runtime desk: it needs sessions.sandbox.enabled"],
    ["the preview switch off", { worker: { allowPreviewRuntime: false } }, "worker cannot run on runtime desk: it is a preview (no real Codex has run a worker or Klyro's hooks); sessions.worker.allowPreviewRuntime lets it run"],
  ])("refuses a worker with %s", (_what, given, text) => {
    expect(refusal("worker", given)).toBe(text);
  });
});

describe("a model server that failed its check", () => {
  const PROBLEM = "the model server at http://127.0.0.1:11434/v1 does not list tiny";
  const FAILED = { ok: false, detail: PROBLEM, cause: "model-server" as const };

  it("refuses a worker's start with the problem and no word about the sandbox", async () => {
    const w = await world(configWith("worker", GUARD_ONLY), workerOnly(), FAILED);
    const error = await w.svc.startWorker(TICKET).catch((reason: unknown) => reason);
    expect((error as Error).message).toBe(`no worker starts on runtime fake: ${PROBLEM}`);
    expect((error as Error).message).not.toMatch(/sandbox/i);
    expect(w.ensureWorktree).not.toHaveBeenCalled();
  });

  it("refuses a restore the same way", async () => {
    const w = await world(configWith("worker"), workerOnly());
    const { record } = await w.svc.startWorker(TICKET, { track: TRACK });
    w.host.support.mockResolvedValue(FAILED);
    const restore = new SessionRestore({ sessions: w.svc, tracks: async () => ({ readAll: async () => [] }), clock: w.clock });
    const result = await restore.resumeStart(record);
    expect(result).toEqual({ fail: `no worker starts on the runtime workers use now: ${PROBLEM}` });
    expect(JSON.stringify(result)).not.toMatch(/sandbox/i);
  });
});

describe("confinedRole", () => {
  it("is true for a track author alone", () => {
    expect(SESSION_ROLES.filter(confinedRole)).toEqual(["track-author"]);
  });
});
