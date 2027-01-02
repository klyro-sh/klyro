import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import type { Runner } from "../src/exec.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { statusLineCommand } from "../src/runtimes/claude-code/settings.js";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { additionsBlock, readAgents, routedHelpersBlock, sessionParams, writeAdditions } from "../src/roles.js";
import { Workspaces } from "../src/sessions/git.js";
import {
  checkLaunchRecord,
  confinedAsRole,
  LAUNCH_MISMATCH,
  type LaunchCurrent,
  type LaunchRecord,
  launchRecordSchema,
  LOOSER,
  SETTINGS_CHANGED,
} from "../src/sessions/launch-record.js";
import { type SessionRecord, SessionRegistry } from "../src/sessions/registry.js";
import { settingsFile } from "../src/sessions/sandbox.js";
import {
  launchRecordFile,
  SessionService,
  type SessionServiceDeps,
  settingsBytes,
  TRIAGE_SESSION,
  type TmuxHost,
} from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { githubParts } from "../src/github/refs.js";
import { parseTicketRef } from "../src/refs.js";
import { SESSION_ROLES } from "../src/runtimes/choices.js";
import { READ_ONLY_HELPERS } from "../src/runtimes/catalog.js";
import { fakeRuntime } from "./fake-runtime.js";
import { FakeClock, tempDir } from "./helpers.js";

/** A fixture the tests change field by field. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const noRun: Runner = () => Promise.reject(new Error("no program runs here"));

/** A fake tmux server in memory. */
class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession & { options: NewSessionOptions }>();
  async newSession(options: NewSessionOptions): Promise<void> {
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "", options });
  }
  async list(): Promise<TmuxSession[]> {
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

const sandboxOk = { configDir: "/cfg/klyro", support: async () => ({ ok: true, detail: "ok" }) };

/** A service whose worktrees sit where Klyro puts them, so a real start's record can pass the check. */
async function service(config: Record<string, unknown> = {}, extra: Partial<Pick<SessionServiceDeps, "keepAwake" | "sandbox" | "pluginDir" | "node" | "roles" | "resolveRuntime">> = {}) {
  const stateDir = await tempDir();
  const tmux = new FakeTmux();
  const paths = new Workspaces(noRun, stateDir);
  let dirty = false;
  const workspaces = {
    ensureWorktree: async (ref: ReturnType<typeof parseTicketRef>) => ({ repoDir: paths.repoDir(githubParts(ref).owner, githubParts(ref).repo), path: paths.worktreePath(ref), branch: `klyro/${githubParts(ref).number}` }),
    removeWorktree: async () => {
      if (dirty) throw new Error("contains modified or untracked files, use --force to delete it");
    },
  };
  const deps: SessionServiceDeps = {
    tmux,
    workspaces,
    registry: new SessionRegistry(join(stateDir, "sessions.json")),
    config: parseConfig(config),
    stateDir,
    clock: new FakeClock(),
    ...extra,
  };
  return { svc: new SessionService(deps), deps, tmux, stateDir, makeDirty: () => { dirty = true; } };
}

async function readRecord(stateDir: string, name: string): Promise<LaunchRecord> {
  return launchRecordSchema.parse(JSON.parse(await readFile(launchRecordFile(stateDir, name), "utf8")));
}

const ticket = parseTicketRef("Octo/App#12");
const W = SessionService.nameFor("worker", ticket);
const track = parseTicketRef("o/r#1");
const M1 = SessionService.nameFor("manager", track);

describe("launch.json", () => {
  it("records how a worker, a manager and the triage start: the command without its prompt, the variables, the folder and the settings hash", async () => {
    const { svc, tmux, stateDir } = await service({ sessions: { worker: { model: "opus" } } }, { sandbox: sandboxOk, node: "/opt/node" });
    await svc.startWorker(ticket, { prompt: "go", track });
    await svc.startManager(track);
    await svc.startTriage("triage now");
    for (const name of [W, M1, TRIAGE_SESSION]) {
      const options = tmux.sessions.get(name)?.options;
      const record = await readRecord(stateDir, name);
      expect(record.argv).toEqual(options?.command.slice(0, -2));
      expect(options?.command.at(-2)).toBe("--");
      expect(record.env).toEqual(options?.env);
      expect(record.cwd).toBe(options?.cwd);
      const bytes = await readFile(settingsFile(stateDir, name));
      expect(record.settingsSha256).toBe(sha256(bytes));
      expect(record.sandbox).toBe(JSON.parse(bytes.toString()).sandbox?.enabled === true);
    }
    expect((await readRecord(stateDir, W)).sandbox).toBe(true);
    expect((await readRecord(stateDir, M1)).sandbox).toBe(false);
  });

  it("gives a manager, and no other role, the config and state folders, and a restore accepts that", async () => {
    const configDir = await tempDir();
    const { svc, tmux, stateDir } = await service({}, { roles: { configDir, bin: "/opt/klyro/dist/bin.js" } });
    const manager = await svc.startManager(track);
    await svc.startWorker(ticket, { prompt: "go", track });
    await svc.startTriage("triage now");
    const folders = { KLYRO_CONFIG_DIR: configDir, KLYRO_STATE_DIR: stateDir };
    const record = await readRecord(stateDir, M1);
    expect(record.env).toMatchObject(folders);
    expect(tmux.sessions.get(M1)?.options.env).toEqual(record.env);
    expect(checkLaunchRecord(record, manager.record, await svc.launchCurrent(manager.record))).toEqual({ ok: true });
    for (const name of [W, TRIAGE_SESSION]) {
      for (const env of [(await readRecord(stateDir, name)).env, tmux.sessions.get(name)?.options.env]) {
        for (const key of Object.keys(folders)) expect(env, name).not.toHaveProperty(key);
      }
    }
    // Without the owner's config folder a manager gets neither.
    const plain = await service();
    await plain.svc.startManager(track);
    for (const key of Object.keys(folders)) expect((await readRecord(plain.stateDir, M1)).env).not.toHaveProperty(key);
  });

  it("records the command before the keep-awake wrapper", async () => {
    const { svc, tmux, stateDir } = await service({}, { keepAwake: (argv) => ["/usr/bin/caffeinate", "-i", ...argv] });
    await svc.startWorker(ticket, { prompt: "go" });
    expect(tmux.sessions.get(W)?.options.command[0]).toBe("/usr/bin/caffeinate");
    const record = await readRecord(stateDir, W);
    expect(record.argv[0]).toBe("claude");
    expect(record.argv).toEqual(tmux.sessions.get(W)?.options.command.slice(2, -2));
  });

  it("records sandbox off and the base settings' hash when sessions.sandbox.enabled is off", async () => {
    const { svc, stateDir } = await service({ sessions: { sandbox: { enabled: false } } }, { sandbox: sandboxOk });
    await svc.startWorker(ticket, { prompt: "go" });
    const record = await readRecord(stateDir, W);
    expect(record.sandbox).toBe(false);
    const bytes = await readFile(settingsFile(stateDir, W), "utf8");
    expect(record.settingsSha256).toBe(sha256(bytes));
    // The base-only worker settings' hash, with Klyro's own MCP addresses blocked, but for the status line, which names this clone's path.
    const { statusLine, ...pinned } = JSON.parse(bytes) as Record<string, unknown>;
    expect(statusLine).toEqual({ type: "command", command: statusLineCommand() });
    expect(sha256(settingsBytes(pinned))).toBe("65c19e801cecdb30bc722f4a96e8550c82f64cf3925f8db5783ccf291e22d882");
    // Without those addresses they are the ones the builders at commit 2625d09 wrote (before klyro-sh/klyro#260).
    const { deniedMcpServers: _denied, ...before } = pinned;
    expect(sha256(settingsBytes(before))).toBe("2312bab4dd62e770195d26c9eed2d0a161f70b3de2af484cd4be585ef0dd63c8");
  });

  it("starts nothing when the record cannot be written", async () => {
    const { svc, tmux, stateDir } = await service();
    // A non-empty folder where the file goes makes the write fail.
    await mkdir(join(launchRecordFile(stateDir, W), "x"), { recursive: true });
    await expect(svc.startWorker(ticket)).rejects.toThrow();
    expect(tmux.sessions.size).toBe(0);
    expect(await svc.list()).toEqual([]);
  });

  it("goes when the session stops, and stays with the record when the worktree has uncommitted changes", async () => {
    const { svc, stateDir, makeDirty } = await service();
    await svc.startWorker(ticket);
    await svc.stop(W);
    await expect(readFile(launchRecordFile(stateDir, W))).rejects.toThrow();

    await svc.startWorker(ticket);
    makeDirty();
    await expect(svc.stop(W)).rejects.toThrow(/modified or untracked/);
    expect((await svc.list()).map((v) => v.record.name)).toEqual([W]);
    await readRecord(stateDir, W);
  });

  it("still refuses a worker without the sandbox before its worktree is made, and writes no record", async () => {
    const sandbox = { configDir: "/cfg", support: async () => ({ ok: false, detail: "bubblewrap missing" }) };
    const { svc, tmux, stateDir, deps } = await service({}, { sandbox });
    let ensured = 0;
    const ensure = deps.workspaces.ensureWorktree.bind(deps.workspaces);
    (deps.workspaces as { ensureWorktree: typeof ensure }).ensureWorktree = async (ref) => {
      ensured += 1;
      return ensure(ref);
    };
    await expect(svc.startWorker(ticket)).rejects.toThrow(/without the Bash sandbox: bubblewrap missing/);
    expect(ensured).toBe(0);
    expect(tmux.sessions.size).toBe(0);
    await expect(readFile(launchRecordFile(stateDir, W))).rejects.toThrow();
  });
});

describe("checkLaunchRecord on real starts", () => {
  it("accepts what a worker and a manager wrote, read back with the same deps", async () => {
    const { svc, stateDir } = await service(
      { sessions: { permissionMode: "acceptEdits", worker: { model: "opus", effort: "high" } } },
      { sandbox: sandboxOk, node: "/opt/node", pluginDir: "/opt/klyro/plugin" },
    );
    const worker = await svc.startWorker(ticket, { track });
    const manager = await svc.startManager(track);
    for (const started of [worker, manager]) {
      const record = await readRecord(stateDir, started.record.name);
      expect(checkLaunchRecord(record, started.record, await svc.launchCurrent(started.record))).toEqual({ ok: true });
    }
  });

  it("accepts a small worker and a normal one, whose records differ only in --model and --effort", async () => {
    const { svc, stateDir } = await service(
      { sessions: { permissionMode: "acceptEdits", worker: { model: "opus", effort: "high", small: { model: "haiku", effort: "low" } } } },
      { sandbox: sandboxOk, node: "/opt/node", pluginDir: "/opt/klyro/plugin" },
    );
    const records: LaunchRecord[] = [];
    for (const size of ["small", undefined] as const) {
      const started = await svc.startWorker(ticket, { track, ...(size !== undefined ? { size } : {}) });
      const record = await readRecord(stateDir, W);
      expect(checkLaunchRecord(record, started.record, await svc.launchCurrent(started.record)), String(size)).toEqual({ ok: true });
      records.push(record);
      await svc.stop(W);
    }
    const [small, normal] = records as [LaunchRecord, LaunchRecord];
    const flag = (argv: readonly string[], name: string) => argv[argv.indexOf(name) + 1];
    expect([flag(small.argv, "--model"), flag(small.argv, "--effort")]).toEqual(["haiku", "low"]);
    expect([flag(normal.argv, "--model"), flag(normal.argv, "--effort")]).toEqual(["opus", "high"]);
    for (const name of ["--permission-mode", "--plugin-dir", "--settings"]) expect(flag(small.argv, name), name).toBe(flag(normal.argv, name));
    expect(flag(small.argv, "--permission-mode")).toBe("acceptEdits");
    const withoutPair = (argv: readonly string[]) => argv.filter((_, i) => !["--model", "--effort"].includes(argv[i - 1] ?? ""));
    expect(withoutPair(small.argv)).toEqual(withoutPair(normal.argv));
    expect({ ...small, argv: [] }).toEqual({ ...normal, argv: [] });
    expect(small.sandbox).toBe(true);
  });

  it("writes no runtime on a default config, and the role's runtime id when it is another", async () => {
    const plain = await service();
    await plain.svc.startWorker(ticket);
    expect(await readRecord(plain.stateDir, W)).not.toHaveProperty("runtime");
    expect(JSON.parse(await readFile(launchRecordFile(plain.stateDir, W), "utf8"))).not.toHaveProperty("runtime");

    const cc2 = { kind: "claude-code", command: "/opt/cc2/claude" };
    const { svc, stateDir } = await service({ runtimes: { cc2 }, sessions: { manager: { runtime: "cc2" } } });
    const manager = await svc.startManager(track);
    const triage = await svc.startTriage("go");
    const worker = await svc.startWorker(ticket);
    for (const started of [manager, triage]) {
      const record = await readRecord(stateDir, started.record.name);
      expect(record.runtime, started.record.role).toBe("cc2");
      expect(record.argv[0]).toBe("/opt/cc2/claude");
      const current = await svc.launchCurrent(started.record);
      expect(current).toMatchObject({ runtime: "cc2", command: "/opt/cc2/claude" });
      expect(checkLaunchRecord(record, started.record, current)).toEqual({ ok: true });
    }
    expect(await readRecord(stateDir, W)).not.toHaveProperty("runtime");
    expect((await readRecord(stateDir, W)).argv[0]).toBe("claude");
    expect((await svc.launchCurrent(worker.record)).runtime).toBe("claude-code");
  });

  it("refuses a worker's record after sessions.worker.runtime moves to another runtime that still resolves", async () => {
    const runtimes = { a: { kind: "claude-code" }, b: { kind: "claude-code" } };
    const before = await service({ runtimes, sessions: { worker: { runtime: "a" } } });
    const started = await before.svc.startWorker(ticket);
    const record = await readRecord(before.stateDir, W);
    expect(record.runtime).toBe("a");
    expect(checkLaunchRecord(record, started.record, await before.svc.launchCurrent(started.record))).toEqual({ ok: true });
    const after = new SessionService({ ...before.deps, config: parseConfig({ runtimes, sessions: { worker: { runtime: "b" } } }) });
    expect(checkLaunchRecord(record, started.record, await after.launchCurrent(started.record))).toEqual({ ok: false, reason: LAUNCH_MISMATCH });
  });

  it("accepts a default-config session, which passes no --permission-mode", async () => {
    const { svc, stateDir } = await service();
    const started = await svc.startManager(track);
    const record = await readRecord(stateDir, M1);
    expect(record.argv).not.toContain("--permission-mode");
    expect(checkLaunchRecord(record, started.record, await svc.launchCurrent(started.record))).toEqual({ ok: true });
  });

  it("accepts a record in the format written before the runtime built the argv", async () => {
    const { svc, stateDir } = await service({ sessions: { permissionMode: "acceptEdits", worker: { model: "opus" } } });
    const started = await svc.startWorker(ticket, { track });
    const written = await readRecord(stateDir, W);
    const cwd = new Workspaces(noRun, stateDir).worktreePath(ticket);
    // Spelt out as launch wrote it: version 1, no runtime key, the claude array without `--` and the prompt.
    const old = launchRecordSchema.parse(JSON.parse(JSON.stringify({
      version: 1,
      argv: ["claude", "--name", W, "--model", "opus", "--permission-mode", "acceptEdits", "--settings", settingsFile(stateDir, W)],
      env: { KLYRO_SESSION: W, KLYRO_ROLE: "worker", KLYRO_REF: "Octo/App#12", KLYRO_ROOT: cwd, KLYRO_TRACK: "o/r#1", COMPOSE_PROJECT_NAME: W },
      cwd,
      sandbox: written.sandbox,
      settingsSha256: written.settingsSha256,
    })));
    expect(old).toEqual(written);
    expect(checkLaunchRecord(old, started.record, await svc.launchCurrent(started.record))).toEqual({ ok: true });
  });

  it("gives launchCurrent the small pair for a worker only", async () => {
    const config = { sessions: { worker: { model: "opus", effort: "high", small: { model: "haiku" } } } };
    const { svc } = await service(config);
    const worker = await svc.startWorker(ticket);
    const manager = await svc.startManager(track);
    const triage = await svc.startTriage("go");
    expect((await svc.launchCurrent(worker.record)).small).toEqual(sessionParams(parseConfig(config), "worker", "small"));
    expect((await svc.launchCurrent(worker.record)).small).toEqual({ model: "haiku", effort: "high" });
    for (const started of [manager, triage]) expect(await svc.launchCurrent(started.record), started.record.role).not.toHaveProperty("small");
  });

  it("accepts a worker started with a generated role plugin and the owner's additions", async () => {
    const configDir = await tempDir();
    await writeAdditions(configDir, "worker", "Keep commits small.");
    const { svc, stateDir } = await service(
      { sessions: { agents: { "klyro-lookup": "sonnet" } } },
      { pluginDir: pluginDir(), roles: { configDir, bin: "/opt/klyro/dist/bin.js" } },
    );
    const started = await svc.startWorker(ticket);
    const record = await readRecord(stateDir, W);
    expect(started.record.plugin).toMatch(new RegExp(`^${join(stateDir, "role-plugin")}/`));
    expect(record.argv).toContain("--append-system-prompt");
    const current = await svc.launchCurrent(started.record);
    expect(current.pluginDir).toBe(started.record.plugin);
    expect(checkLaunchRecord(record, started.record, current)).toEqual({ ok: true });
  });
});

const BIN = "/opt/klyro/dist/bin.js";
const HELPER = "klyro-code-reviewer";
const cc2 = { cc2: { kind: "claude-code", command: "claude-two" } };

describe("a helper bound to another runtime", () => {
  const flag = (argv: readonly string[], name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const hookNames = async (dir: string) => [...(await readFile(join(dir, "hooks", "hooks.json"), "utf8")).matchAll(/ hook ([a-z-]+)/g)].map((m) => m[1]);

  it("changes nothing of a launch while none is bound", async () => {
    const configDir = await tempDir();
    const { svc, stateDir, tmux } = await service({}, { pluginDir: pluginDir(), roles: { configDir, bin: BIN } });
    const views = [await svc.startWorker(ticket), await svc.startManager(track), await svc.startTriage("go")];
    for (const { record } of views) {
      const launch = await readRecord(stateDir, record.name);
      expect(launch.argv).toEqual(["claude", "--name", record.name, "--plugin-dir", pluginDir(), "--settings", settingsFile(stateDir, record.name)]);
      expect(Object.keys(launch).sort()).toEqual(["argv", "cwd", "env", "sandbox", "settingsSha256", "version"]);
      expect(tmux.sessions.get(record.name)?.options.command.slice(0, -2)).toEqual(launch.argv);
      expect(record).not.toHaveProperty("plugin");
    }
  });

  it("is left out of the session, which is told how to run it before the owner's additions, and a restore accepts it until the binding changes", async () => {
    const configDir = await tempDir();
    await writeAdditions(configDir, "worker", "Keep commits small.");
    const raw = { runtimes: cc2, sessions: { agentRuntimes: { [HELPER]: "cc2" } } };
    const { svc, deps, stateDir } = await service(raw, { pluginDir: pluginDir(), roles: { configDir, bin: BIN } });
    const { record } = await svc.startWorker(ticket);
    const launch = await readRecord(stateDir, record.name);
    const plugin = flag(launch.argv, "--plugin-dir") ?? "";
    expect(plugin).toBe(record.plugin);
    const shipped = (await readAgents(pluginDir())).map((a) => a.name);
    expect((await readAgents(plugin)).map((a) => a.name)).toEqual(shipped.filter((name) => name !== HELPER));
    const hooks = await hookNames(pluginDir());
    expect(hooks.filter((name) => name?.startsWith("guard-")).length).toBeGreaterThan(0);
    expect(await hookNames(plugin)).toEqual(hooks);
    expect(flag(launch.argv, "--append-system-prompt")).toBe(`${routedHelpersBlock([HELPER])}\n\n${additionsBlock("worker", "Keep commits small.")}`);
    expect(checkLaunchRecord(launch, record, await svc.launchCurrent(record))).toEqual({ ok: true });
    const unbound = new SessionService({ ...deps, config: parseConfig({ runtimes: cc2 }) });
    expect(checkLaunchRecord(launch, record, await unbound.launchCurrent(record))).toMatchObject({ ok: false });
  });

  it("stays an agent of a session on its own runtime", async () => {
    const { svc, stateDir } = await service(
      { runtimes: cc2, sessions: { worker: { runtime: "cc2" }, agentRuntimes: { [HELPER]: "cc2" } } },
      { pluginDir: pluginDir(), roles: { configDir: await tempDir(), bin: BIN } },
    );
    const worker = await readRecord(stateDir, (await svc.startWorker(ticket)).record.name);
    expect(flag(worker.argv, "--plugin-dir")).toBe(pluginDir());
    expect(worker.argv).not.toContain("--append-system-prompt");
    const manager = await readRecord(stateDir, (await svc.startManager(track)).record.name);
    expect(flag(manager.argv, "--append-system-prompt")).toBe(routedHelpersBlock([HELPER]));
  });

  it("adds no block to a session that loads no plugin, or of a service with no roles, which loads the shipped one", async () => {
    const sessions = { agentRuntimes: { [HELPER]: "cc2" } };
    const off = await service({ runtimes: { ...cc2, "claude-code": { kind: "claude-code", plugin: false } }, sessions }, { pluginDir: pluginDir(), roles: { configDir: await tempDir(), bin: BIN } });
    const plain = await service({ runtimes: cc2, sessions }, { pluginDir: pluginDir() });
    for (const [{ svc, stateDir }, plugin] of [[off, undefined], [plain, pluginDir()]] as const) {
      const { record } = await svc.startWorker(ticket);
      const launch = await readRecord(stateDir, record.name);
      expect(flag(launch.argv, "--plugin-dir")).toBe(plugin);
      expect(launch.argv).not.toContain("--append-system-prompt");
      expect(checkLaunchRecord(launch, record, await svc.launchCurrent(record))).toEqual({ ok: true });
    }
  });
});

describe("a runtime without helper agents", () => {
  const made = fakeRuntime({ id: "made" });

  it("leaves all four read-only helpers out of a session, bound or not and with no roles too, and a restore accepts it", async () => {
    expect(made.capabilities.has("helper-agents")).toBe(false);
    const block = routedHelpersBlock(READ_ONLY_HELPERS, false);
    const roles = { configDir: await tempDir(), bin: BIN };
    for (const extra of [{}, { roles }]) {
      for (const agentRuntimes of [{}, { [HELPER]: "cc2" }]) {
        const { svc, stateDir } = await service(
          { runtimes: { ...cc2, made: { kind: "claude-code" } }, defaultRuntime: "made", sessions: { agentRuntimes } },
          { pluginDir: pluginDir(), sandbox: sandboxOk, resolveRuntime: () => made, ...extra },
        );
        const { record } = await svc.startWorker(ticket);
        const launch = await readRecord(stateDir, record.name);
        expect(launch.argv.join("\n")).toContain(block);
        const current = await svc.launchCurrent(record);
        expect(current.appendSystemPrompt).toBe(block);
        expect(checkLaunchRecord(launch, record, current)).toEqual({ ok: true });
      }
    }
  });

  it("asks a delivery that builds a plugin to leave all four out", async () => {
    const seen: (readonly string[])[] = [];
    const runtime = { ...made, delivery: { ...made.delivery, prepare: async (input: Parameters<typeof made.delivery.prepare>[0]) => { seen.push((await input()).leaveOut); return { pluginDir: null }; } } };
    for (const extra of [{}, { roles: { configDir: await tempDir(), bin: BIN } }]) {
      const { svc } = await service({ runtimes: { made: { kind: "claude-code" } }, defaultRuntime: "made" }, { pluginDir: pluginDir(), sandbox: sandboxOk, resolveRuntime: () => runtime, ...extra });
      await svc.startWorker(ticket);
    }
    expect(seen).toEqual([READ_ONLY_HELPERS, READ_ONLY_HELPERS]);
  });
});

describe("checkLaunchRecord", () => {
  const stateDir = "/nonexistent/klyro-state";
  const configDir = "/nonexistent/klyro-config";
  /** The role's runtime now, which reads the record's argv. */
  const parser = resolveRuntime(parseConfig({}), "claude-code");
  const settingsSha = "a".repeat(64);
  const worktree = join(stateDir, "worktrees", "octo", "app", "12");
  const generated = join(stateDir, "role-plugin", "0123456789abcdef0123");

  function worker() {
    const registryRecord: SessionRecord = {
      name: W,
      role: "worker",
      ref: "Octo/App#12",
      cwd: worktree,
      worktree: { repoDir: join(stateDir, "repos", "octo", "app"), path: worktree, branch: "klyro/12" },
      track: "o/r#1",
      startedAt: "2026-12-13T10:00:00.000Z",
    };
    const record: LaunchRecord = {
      version: 1,
      argv: [
        "claude", "--name", W, "--model", "opus", "--effort", "high", "--permission-mode", "acceptEdits",
        "--plugin-dir", "/opt/klyro/plugin", "--settings", settingsFile(stateDir, W), "--append-system-prompt", "-- the owner's additions",
      ],
      env: { KLYRO_SESSION: W, KLYRO_ROLE: "worker", KLYRO_REF: "Octo/App#12", KLYRO_ROOT: worktree, KLYRO_TRACK: "o/r#1", COMPOSE_PROJECT_NAME: W, KLYRO_NODE: "/opt/node" },
      cwd: worktree,
      sandbox: true,
      settingsSha256: settingsSha,
    };
    const current: Mutable<LaunchCurrent> = {
      runtime: "claude-code",
      parser,
      command: "claude",
      options: { permissionMode: "acceptEdits" },
      sessionEnv: {},
      sandbox: true,
      settingsSha256: settingsSha,
      settingsFileSha256: settingsSha,
      shippedPluginDir: "/opt/klyro/plugin",
      pluginDir: "/opt/klyro/plugin",
      node: "/opt/node",
      model: "opus",
      effort: "high",
      appendSystemPrompt: "-- the owner's additions",
      stateDir,
      configDir,
    };
    return { record, registryRecord, current };
  }

  function manager() {
    const cwd = join(stateDir, "managers", "o", "r", "1");
    const registryRecord: SessionRecord = { name: M1, role: "manager", ref: "o/r#1", cwd, startedAt: "2026-12-13T10:00:00.000Z" };
    const record: LaunchRecord = {
      version: 1,
      argv: ["claude", "--name", M1, "--settings", settingsFile(stateDir, M1)],
      env: { KLYRO_SESSION: M1, KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1", KLYRO_ROOT: cwd },
      cwd,
      sandbox: false,
      settingsSha256: settingsSha,
    };
    const current: Mutable<LaunchCurrent> = {
      runtime: "claude-code", parser, command: "claude", options: { permissionMode: null }, sessionEnv: {}, sandbox: false, settingsSha256: settingsSha, settingsFileSha256: settingsSha,
      shippedPluginDir: null, pluginDir: null, node: null, model: null, effort: null, appendSystemPrompt: null, stateDir, configDir,
    };
    return { record, registryRecord, current };
  }

  type Case = ReturnType<typeof worker>;
  const run = (c: Case) => checkLaunchRecord(c.record, c.registryRecord, c.current);
  const refusal = (reason: string) => ({ ok: false, reason });
  /** Replaces a flag's value, or removes the flag with `undefined`. */
  const setFlag = (argv: string[], flag: string, value: string | undefined) => {
    const at = argv.indexOf(flag);
    if (value === undefined) argv.splice(at, 2);
    else argv[at + 1] = value;
  };

  it("accepts the records the fixtures describe", () => {
    expect(run(worker())).toEqual({ ok: true });
    expect(run(manager())).toEqual({ ok: true });
  });

  it("accepts a manager's record with both current folders or with neither, and no other set of them", () => {
    const withFolders = (c: Case, folders: Record<string, string>) => {
      Object.assign(c.record.env, folders);
      return run(c);
    };
    const both = { KLYRO_CONFIG_DIR: configDir, KLYRO_STATE_DIR: stateDir };
    expect(withFolders(manager(), both)).toEqual({ ok: true });
    expect(withFolders(manager(), {})).toEqual({ ok: true });
    for (const folders of [{ KLYRO_CONFIG_DIR: configDir }, { KLYRO_STATE_DIR: stateDir }, { ...both, KLYRO_CONFIG_DIR: "/tmp/other" }, { ...both, KLYRO_STATE_DIR: "/tmp/other" }]) {
      expect(withFolders(manager(), folders), JSON.stringify(folders)).toEqual(refusal(LAUNCH_MISMATCH));
    }
    for (const folders of [both, { KLYRO_CONFIG_DIR: configDir }, { KLYRO_STATE_DIR: stateDir }]) {
      expect(withFolders(worker(), folders), JSON.stringify(folders)).toEqual(refusal(LAUNCH_MISMATCH));
    }
    // A service that passes no folders accepts none.
    const none = manager();
    none.current.configDir = null;
    expect(withFolders(none, both)).toEqual(refusal(LAUNCH_MISMATCH));
  });

  it("reads a record without a runtime as claude-code", () => {
    const c = worker();
    expect(c.record).not.toHaveProperty("runtime");
    expect(run(c)).toEqual({ ok: true });
    c.current.runtime = "cc2";
    expect(run(c)).toEqual(refusal(LAUNCH_MISMATCH));
  });

  it("refuses a record whose runtime is not the role's runtime now, even one that still resolves", () => {
    const gone = worker();
    gone.record.runtime = "gone";
    expect(run(gone)).toEqual(refusal(LAUNCH_MISMATCH));
    const moved = worker();
    moved.record.runtime = "a";
    moved.current.runtime = "b";
    expect(run(moved)).toEqual(refusal(LAUNCH_MISMATCH));
    const same = worker();
    same.record.runtime = "a";
    same.current.runtime = "a";
    expect(run(same)).toEqual({ ok: true });
  });

  it("refuses a program other than the current runtime's command", () => {
    const c = worker();
    c.current.command = "/opt/claude";
    expect(run(c)).toEqual(refusal(LAUNCH_MISMATCH));
  });

  it("refuses a ref it cannot parse without throwing", () => {
    const c = worker();
    c.registryRecord.ref = "not a ref";
    c.record.env.KLYRO_REF = "not a ref";
    expect(() => run(c)).not.toThrow();
    expect(run(c)).toEqual(refusal(LAUNCH_MISMATCH));
  });

  it("does no I/O: frozen inputs and no state folder on disk", () => {
    const deepFreeze = <T>(value: T): T => {
      if (value !== null && typeof value === "object") {
        for (const inner of Object.values(value)) deepFreeze(inner);
        Object.freeze(value);
      }
      return value;
    };
    const c = deepFreeze(worker());
    expect(run(c)).toEqual({ ok: true });
  });

  const mismatches: Array<[string, (c: Case) => void]> = [
    ["a different program", (c) => { c.record.argv[0] = "/tmp/evil"; }],
    ["an extra flag", (c) => { c.record.argv.push("--dangerously-skip-permissions", "true"); }],
    ["a lone extra flag", (c) => { c.record.argv.push("--dangerously-skip-permissions"); }],
    ["a --model value that starts with -", (c) => { setFlag(c.record.argv, "--model", "-x"); }],
    ["a flag given twice", (c) => { c.record.argv.splice(5, 0, "--model", "opus"); }],
    ["two flags out of order", (c) => {
      c.record.argv = ["claude", "--model", "opus", "--name", W, ...c.record.argv.slice(5)];
    }],
    ["no --name", (c) => { setFlag(c.record.argv, "--name", undefined); }],
    ["--name naming another session", (c) => { setFlag(c.record.argv, "--name", M1); }],
    ["--plugin-dir set to another folder", (c) => { setFlag(c.record.argv, "--plugin-dir", "/tmp/plugin"); }],
    ["--plugin-dir escaping role-plugin", (c) => {
      const dir = `${join(stateDir, "role-plugin")}/../x`;
      setFlag(c.record.argv, "--plugin-dir", dir);
      c.registryRecord.plugin = dir;
    }],
    ["a worker rewritten as a manager", (c) => {
      c.registryRecord.role = "manager";
      c.record.env.KLYRO_ROLE = "manager";
    }],
    ["a worker rewritten as a manager, name and settings included, in its worktree", (c) => {
      const name = SessionService.nameFor("manager", ticket);
      c.registryRecord.role = "manager";
      c.registryRecord.name = name;
      setFlag(c.record.argv, "--name", name);
      setFlag(c.record.argv, "--settings", settingsFile(stateDir, name));
      c.record.env = { ...c.record.env, KLYRO_SESSION: name, KLYRO_ROLE: "manager" };
      delete c.record.env.COMPOSE_PROJECT_NAME;
    }],
    ["a worker moved to another folder", (c) => {
      const other = join(stateDir, "worktrees", "octo", "other", "1");
      c.record.cwd = other;
      c.registryRecord.cwd = other;
      c.record.env.KLYRO_ROOT = other;
      if (c.registryRecord.worktree !== undefined) c.registryRecord.worktree.path = other;
    }],
    ["--settings pointing at another file", (c) => { setFlag(c.record.argv, "--settings", "/tmp/settings.json"); }],
    ["--settings removed", (c) => { setFlag(c.record.argv, "--settings", undefined); }],
    ["--settings removed, with no settings file", (c) => {
      setFlag(c.record.argv, "--settings", undefined);
      c.current.settingsFileSha256 = null;
    }],
    ["an extra variable", (c) => { c.record.env.NODE_OPTIONS = "--require /tmp/x.js"; }],
    ["KLYRO_SESSION naming another session", (c) => { c.record.env.KLYRO_SESSION = M1; }],
    ["KLYRO_NODE other than the current node", (c) => { c.record.env.KLYRO_NODE = "/tmp/node"; }],
    ["a cwd other than the derived one", (c) => { c.record.cwd = "/tmp"; }],
    ["a worker's cwd other than its worktree", (c) => {
      if (c.registryRecord.worktree !== undefined) c.registryRecord.worktree.path = "/tmp/wt";
    }],
  ];
  it.each(mismatches)("refuses %s", (_name, change) => {
    const c = worker();
    change(c);
    expect(run(c)).toEqual(refusal(LAUNCH_MISMATCH));
  });

  it("accepts exactly the variables of the role's runtime now beside Klyro's own", () => {
    const withEnv = (extra: Record<string, string>) => {
      const c = worker();
      c.current.sessionEnv = { MADE_UP_HOME: "/s/made-up" };
      Object.assign(c.record.env, extra);
      return run(c);
    };
    expect(withEnv({ MADE_UP_HOME: "/s/made-up" })).toEqual({ ok: true });
    expect(withEnv({}), "without it").toEqual(refusal(LAUNCH_MISMATCH));
    expect(withEnv({ MADE_UP_HOME: "/tmp/other" }), "another value").toEqual(refusal(LAUNCH_MISMATCH));
    expect(withEnv({ MADE_UP_HOME: "/s/made-up", MADE_UP_MORE: "1" }), "one more").toEqual(refusal(LAUNCH_MISMATCH));
  });

  describe("on a codex runtime with a local model", () => {
    const LOCAL = { baseUrl: "http://127.0.0.1:11434/v1", model: "tiny", contextTokens: 65_536 };
    type Local = typeof LOCAL;
    /** A record written with `before`, checked against the config's `now`. */
    const moved = (before: Local | undefined, now: Local | undefined) => {
      const c = worker();
      const desk = (localModel: Local | undefined) => codexRuntime("desk", { command: "codex", ...(localModel ? { localModel } : {}) });
      const [then, current] = [desk(before), desk(now)];
      c.record.runtime = "desk";
      c.record.argv = then.launchArgs({ name: W, model: null, effort: "high", settingsFile: settingsFile(stateDir, W), pluginDir: null, appendSystemPrompt: null, confined: false });
      Object.assign(c.record.env, then.sessionEnv?.(stateDir));
      Object.assign(c.current, {
        runtime: "desk", parser: current, command: "codex", options: current.launchOptions(), sessionEnv: current.sessionEnv?.(stateDir) ?? {},
        pluginDir: null, model: null, effort: "high", appendSystemPrompt: null,
      });
      return run(c);
    };

    it("accepts a record while localModel is the same, and one without it", () => {
      expect(moved(LOCAL, { ...LOCAL })).toEqual({ ok: true });
      expect(moved(undefined, undefined)).toEqual({ ok: true });
    });

    it.each([{ baseUrl: "http://127.0.0.1:8080/v1" }, { model: "other" }, { contextTokens: 32_768 }])("refuses one after a change to %j", (change) => {
      expect(moved(LOCAL, { ...LOCAL, ...change })).toEqual(refusal(LOOSER));
    });

    it("refuses one after localModel was added or removed", () => {
      expect(moved(undefined, LOCAL)).toEqual(refusal(LAUNCH_MISMATCH));
      expect(moved(LOCAL, undefined)).toEqual(refusal(LAUNCH_MISMATCH));
    });
  });

  it("refuses a manager moved to another folder", () => {
    const c = manager();
    c.record.cwd = "/tmp/m";
    c.registryRecord.cwd = "/tmp/m";
    c.record.env.KLYRO_ROOT = "/tmp/m";
    expect(run(c)).toEqual(refusal(LAUNCH_MISMATCH));
  });

  /** A triage session's record and entry. */
  function triage(): Case {
    const cwd = join(stateDir, "triage");
    return {
      registryRecord: { name: TRIAGE_SESSION, role: "triage", ref: "friction", cwd, startedAt: "2026-12-13T10:00:00.000Z" },
      record: {
        version: 1,
        argv: ["claude", "--name", TRIAGE_SESSION, "--settings", settingsFile(stateDir, TRIAGE_SESSION)],
        env: { KLYRO_SESSION: TRIAGE_SESSION, KLYRO_ROLE: "triage", KLYRO_REF: "friction", KLYRO_ROOT: cwd },
        cwd,
        sandbox: false,
        settingsSha256: settingsSha,
      },
      current: manager().current,
    };
  }

  it.each([["worker", worker], ["manager", manager], ["triage", triage]] as const)("refuses a %s's record with a track author's command line, and passes it without", (_role, made) => {
    const c = made();
    expect(run(c)).toEqual({ ok: true });
    const { program: _program, options: _options, settingsFile: file, ...parsed } = parser.parseLaunchArgs(c.record.argv) ?? expect.fail("no launch");
    const confined = parser.launchArgs({ ...parsed, settingsFile: file ?? "", confined: true });
    c.record.argv.splice(3, 0, ...confined.slice(3, 8));
    expect(parser.parseLaunchArgs(c.record.argv)).toMatchObject({ confined: true });
    expect(run(c)).toEqual(refusal(LAUNCH_MISMATCH));
  });

  it("takes a command line as a role's only when both are confined or neither is", () => {
    const parsed = parser.parseLaunchArgs(manager().record.argv) ?? expect.fail("no launch");
    const taken = (confined: boolean) => SESSION_ROLES.filter((role) => confinedAsRole(role, { ...parsed, confined }));
    expect(taken(true)).toEqual(["track-author"]);
    expect(taken(false)).toEqual(["manager", "worker", "triage"]);
  });

  it("refuses a triage whose name is not the triage session's", () => {
    const ok = triage();
    expect(run(ok)).toEqual({ ok: true });
    const other = "klyro-triage-2";
    const renamed: Case = {
      ...ok,
      registryRecord: { ...ok.registryRecord, name: other },
      record: { ...ok.record, argv: ["claude", "--name", other, "--settings", settingsFile(stateDir, other)], env: { ...ok.record.env, KLYRO_SESSION: other } },
    };
    expect(run(renamed)).toEqual(refusal(LAUNCH_MISMATCH));
  });

  it("refuses a settings file that changed or is gone", () => {
    const changed = worker();
    changed.current.settingsFileSha256 = "b".repeat(64);
    expect(run(changed)).toEqual(refusal(SETTINGS_CHANGED));
    const gone = worker();
    gone.current.settingsFileSha256 = null;
    expect(run(gone)).toEqual(refusal(SETTINGS_CHANGED));
  });

  const looser: Array<[string, (c: Case) => void]> = [
    ["another permission mode", (c) => { c.current.options = { permissionMode: "default" }; }],
    ["a sandbox the record lacks", (c) => { c.record.sandbox = false; }],
    ["other settings now", (c) => { c.current.settingsSha256 = "c".repeat(64); }],
    ["a role-plugin folder other than the current one", (c) => {
      setFlag(c.record.argv, "--plugin-dir", generated);
      c.registryRecord.plugin = generated;
      c.current.pluginDir = join(stateDir, "role-plugin", "fedcba9876543210fedc");
    }],
    ["a plugin folder while none is loaded now", (c) => { c.current.pluginDir = null; }],
    ["another model", (c) => { c.current.model = "sonnet"; }],
    ["no model while one is set now", (c) => { setFlag(c.record.argv, "--model", undefined); }],
    ["another effort", (c) => { c.current.effort = "low"; }],
    ["other additions", (c) => { c.current.appendSystemPrompt = "other"; }],
    ["no additions while some are set now", (c) => { setFlag(c.record.argv, "--append-system-prompt", undefined); }],
  ];
  it.each(looser)("refuses %s as looser than the config", (_name, change) => {
    const c = worker();
    change(c);
    expect(run(c)).toEqual(refusal(LOOSER));
  });

  describe("with a small worker pair", () => {
    /** The worker fixture with `--model` and `--effort` set, and small `haiku`/`low` now. */
    const small = (model: string, effort: string) => {
      const c = worker();
      setFlag(c.record.argv, "--model", model);
      setFlag(c.record.argv, "--effort", effort);
      c.current.small = { model: "haiku", effort: "low" };
      return c;
    };
    /** A manager or triage record started with `haiku`/`low`, whose own settings are `opus`/`high`. */
    const other = (role: "manager" | "triage") => {
      const c = manager();
      if (role === "triage") {
        const cwd = join(stateDir, "triage");
        c.registryRecord = { name: TRIAGE_SESSION, role: "triage", ref: "friction", cwd, startedAt: "2026-12-13T10:00:00.000Z" };
        c.record = { ...c.record, argv: ["claude", "--name", TRIAGE_SESSION, "--settings", settingsFile(stateDir, TRIAGE_SESSION)], env: { KLYRO_SESSION: TRIAGE_SESSION, KLYRO_ROLE: "triage", KLYRO_REF: "friction", KLYRO_ROOT: cwd }, cwd };
      }
      c.current.model = "opus";
      c.current.effort = "high";
      return c;
    };

    it("accepts the worker's pair and the small pair", () => {
      expect(run(small("opus", "high"))).toEqual({ ok: true });
      expect(run(small("haiku", "low"))).toEqual({ ok: true });
    });

    it("refuses any other pair, and the small pair on a manager or the triage, as looser", () => {
      for (const [model, effort] of [["sonnet", "high"], ["haiku", "high"], ["opus", "low"]] as const) {
        expect(run(small(model, effort)), `${model}/${effort}`).toEqual(refusal(LOOSER));
      }
      for (const role of ["manager", "triage"] as const) {
        const c = other(role);
        c.record.argv.splice(3, 0, "--model", "opus", "--effort", "high");
        expect(run(c), `${role} with its own pair`).toEqual({ ok: true });
        setFlag(c.record.argv, "--model", "haiku");
        setFlag(c.record.argv, "--effort", "low");
        expect(run(c), role).toEqual(refusal(LOOSER));
      }
    });

    it("refuses the old small pair after the owner changes it", () => {
      const c = small("haiku", "low");
      c.current.small = { model: "sonnet", effort: "low" };
      expect(run(c)).toEqual(refusal(LOOSER));
    });
  });

  it("accepts a generated plugin folder that is the current one", () => {
    const c = worker();
    setFlag(c.record.argv, "--plugin-dir", generated);
    c.registryRecord.plugin = generated;
    c.current.pluginDir = generated;
    expect(run(c)).toEqual({ ok: true });
  });

  it("accepts additions that start with - when they equal the current ones", () => {
    const c = worker();
    expect(c.record.argv.at(-1)).toBe("-- the owner's additions");
    expect(run(c)).toEqual({ ok: true });
  });
});
