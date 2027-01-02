import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGN_IN_NOT_PROVED, SIGN_IN_OPEN } from "../src/runtimes/codex/session-keychain.js";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { type Runner, runProcess } from "../src/exec.js";
import { Workspaces } from "../src/sessions/git.js";
import { writeHandoff } from "../src/sessions/handoff.js";
import { sessionRuntimesFile } from "../src/session-runtimes.js";
import { type Canary, canaryPrompt, canaryRecordFile } from "../src/sessions/canary.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { ASLEEP_AFTER_MS } from "../src/sessions/slots.js";
import { activityFile } from "../src/sessions/activity.js";
import { SessionError, SessionService, type SessionServiceDeps, TRIAGE_SESSION, type TmuxHost, type WorkspaceHost } from "../src/sessions/service.js";
import { workerFetch, workerPush } from "../src/commands/sessions.js";
import { EXCLUDED_COMMANDS } from "../src/sessions/sandbox.js";
import { wasSentByKlyro } from "../src/away.js";
import { GITHUB_TOKEN_VARIABLES } from "../src/secrets.js";
import { sessionEnv, Tmux, TmuxError, type NewSessionOptions, type TmuxSession } from "../src/sessions/tmux.js";
import { githubParts } from "../src/github/refs.js";
import { parseTicketRef } from "../src/refs.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import type { KlyroPaths } from "../src/paths.js";
import { statusLineCommand } from "../src/runtimes/claude-code/settings.js";
import { CLAUDE_CODE_SCREEN, peekText } from "../src/runtimes/claude-code/screen.js";
import type { ScreenReader, SessionPrepareInput } from "../src/runtimes/types.js";
import { type KnownRuntime, RUNTIME_CAPABILITIES } from "../src/runtimes/index.js";
import { settingsFile } from "../src/sessions/sandbox.js";
import { launchRecordFile } from "../src/sessions/service.js";
import { fakeRuntime } from "./fake-runtime.js";
import { DIM_SCREEN, TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";
import { CODEX_SCREEN } from "../src/runtimes/codex/screen.js";
import { recordActivity } from "../src/sessions/activity.js";
import * as codex from "./fixtures/codex/screens-0.180.0.js";

describe("Tmux", () => {
  it("starts a detached session on Klyro's own server, running the command without a shell", async () => {
    const { run, calls } = fakeRunner(() => ({ code: 0 }));
    await new Tmux(run, new FakeClock(), {}).newSession({
      name: "klyro-worker-o-r-1",
      cwd: "/w",
      command: ["claude", "--", "hello; rm -rf /"],
      env: { KLYRO_ROLE: "worker" },
    });
    expect(calls[0]?.args).toEqual(["-L", "klyro", "show-environment", "-g"]);
    expect(calls[1]?.args).toEqual([
      "-L", "klyro", "new-session", "-d", "-s", "klyro-worker-o-r-1", "-c", "/w", "-x", "200", "-y", "50",
      "-e", "KLYRO_ROLE=worker", "--", "claude", "--", "hello; rm -rf /",
    ]);
    expect(calls[2]?.args).toEqual(["-L", "klyro", "set-option", "-w", "-t", "=klyro-worker-o-r-1:", "remain-on-exit", "on"]);
  });

  it("reads running and exited sessions, and none when the server is down", async () => {
    let stdout = "a|0||1765368000\nb|1|3|1765368060\n";
    let code = 0;
    let stderr = "";
    const tmux = new Tmux(fakeRunner(() => ({ code, stdout, stderr })).run, new FakeClock(), {});
    expect(await tmux.list()).toEqual([
      { name: "a", alive: true, createdAt: "2025-12-10T12:00:00.000Z" },
      { name: "b", alive: false, exitCode: 3, createdAt: "2025-12-10T12:01:00.000Z" },
    ]);
    code = 1;
    stdout = "";
    stderr = "no server running on /private/tmp/tmux-501/klyro";
    expect(await tmux.list()).toEqual([]);
  });

  it("sends a message as one bracketed paste, then Enter", async () => {
    const { run, calls } = fakeRunner(() => ({ code: 0 }));
    const clock = new FakeClock();
    await new Tmux(run, clock, {}).send("s", "line one\nline two Enter C-c");
    const buffer = calls[0]?.args[4] ?? "";
    expect(buffer).toMatch(/^klyro-[0-9a-f]{12}$/);
    expect(calls.map((c) => c.args.slice(2))).toEqual([
      ["set-buffer", "-b", buffer, "--", "line one\nline two Enter C-c"],
      ["paste-buffer", "-p", "-d", "-b", buffer, "-t", "=s:"],
      ["send-keys", "-t", "=s:", "Enter"],
    ]);
    expect(clock.sleeps).toEqual([300]);
  });

  it("gives sessions a clean environment: no Claude Code or tmux variables, PATH from this call", async () => {
    const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    const run: Runner = async (_program, args, options) => {
      calls.push({ args, env: options?.env });
      if (args[2] === "show-environment") return { code: 0, stdout: "CLAUDECODE=1\nHOME=/h\n-CLAUDE_CODE_SESSION_ID\nTMUX_PANE=%1\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const env = { PATH: "/opt/bin:/bin", HOME: "/h", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "abc", TMUX: "/tmp/x,1,0" };
    await new Tmux(run, new FakeClock(), env).newSession({ name: "s", cwd: "/", command: ["claude"] });
    expect(calls.every((c) => c.env !== undefined && Object.keys(c.env).sort().join() === "HOME,PATH")).toBe(true);
    expect(calls.filter((c) => c.args[2] === "set-environment").map((c) => c.args.slice(2))).toEqual([
      ["set-environment", "-g", "-u", "CLAUDECODE"],
      ["set-environment", "-g", "-u", "CLAUDE_CODE_SESSION_ID"],
      ["set-environment", "-g", "-u", "TMUX_PANE"],
    ]);
    const created = calls.find((c) => c.args[2] === "new-session")?.args ?? [];
    expect(created.slice(created.indexOf("-e"), created.indexOf("--"))).toEqual(["-e", "PATH=/opt/bin:/bin"]);
  });

  it("drops the runtimes' and tmux's own variables by prefix and exact name, and keeps TMUX_TMPDIR and PATH", () => {
    const env = { LINEAR_API_KEY: "fixture", PATH: "/bin", TMUX_TMPDIR: "/tmp/t", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", TMUX: "/tmp/x,1,0", TMUX_PANE: "%1", HOME: "/h" };
    expect(Object.keys(sessionEnv(env)).sort()).toEqual(["HOME", "PATH", "TMUX_TMPDIR"]);
  });

  it("unsets a CLAUDECODE server variable and leaves PATH and TMUX_TMPDIR", async () => {
    const { run, calls } = fakeRunner((_p, args) => (args[2] === "show-environment" ? { code: 0, stdout: "PATH=/bin\nCLAUDECODE=1\nTMUX_TMPDIR=/tmp/t\n" } : { code: 0 }));
    await new Tmux(run, new FakeClock(), {}).newSession({ name: "s", cwd: "/", command: ["true"] });
    expect(calls.filter((c) => c.args[2] === "set-environment").map((c) => c.args.slice(2))).toEqual([["set-environment", "-g", "-u", "CLAUDECODE"]]);
  });

  it("drops exactly the four variables gh reads a token from", () => {
    expect([...GITHUB_TOKEN_VARIABLES]).toEqual(["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_ENTERPRISE_TOKEN"]);
    const kept = { GH_HOST: "ghe.example", GITHUB_ACTIONS: "true", GITHUB_TOKEN_FILE: "/x", MY_GH_TOKEN: "x" };
    expect(sessionEnv({ ...kept, ...Object.fromEntries(GITHUB_TOKEN_VARIABLES.map((name) => [name, "fixture"])) })).toEqual(kept);
  });

  describe.each(["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_ENTERPRISE_TOKEN"])("with %s set", (name) => {
    const start = (run: Runner, env = {}) => new Tmux(run, new FakeClock(), env).newSession({ name: "s", cwd: "/", command: ["true"] });

    it("keeps it out of the tmux call that starts a session, and keeps GH_HOST", async () => {
      expect(sessionEnv({ [name]: "fixture", GH_HOST: "ghe.example" })).toEqual({ GH_HOST: "ghe.example" });
      const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
      await start(async (_program, args, options) => {
        calls.push({ args, env: options?.env });
        return { code: 0, stdout: "", stderr: "" };
      }, { [name]: "fixture-value", GH_HOST: "ghe.example" });
      expect(calls.find((c) => c.args[2] === "new-session")?.env).toEqual({ GH_HOST: "ghe.example" });
      expect(JSON.stringify(calls)).not.toContain("fixture-value");
    });

    it("unsets it by name on a server that already holds it", async () => {
      const { run, calls } = fakeRunner((_p, args) => (args[2] === "show-environment" ? { code: 0, stdout: `${name}=fixture-value\nGH_HOST=ghe.example\n` } : { code: 0 }));
      await start(run);
      const names = calls.map((c) => c.args[2]);
      expect(calls.filter((c) => c.args[2] === "set-environment").map((c) => c.args.slice(2))).toEqual([["set-environment", "-g", "-u", name]]);
      expect(names.indexOf("set-environment")).toBeLessThan(names.indexOf("new-session"));
      expect(JSON.stringify(calls)).not.toContain("fixture-value");
    });

    it("refuses the start when the server keeps it, naming the variable and not its value", async () => {
      const { run, calls } = fakeRunner((_p, args) =>
        args[2] === "show-environment" ? { code: 0, stdout: `${name}=fixture-value\n` } : args[2] === "set-environment" ? { code: 1, stderr: "lost server" } : { code: 0 },
      );
      const error = await start(run).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(TmuxError);
      expect((error as Error).message).toBe(`tmux could not take ${name} out of its server's environment, so no session was started: lost server`);
      expect(calls.map((c) => c.args[2])).not.toContain("new-session");
    });
  });

  it("starts a session although another variable cannot be unset", async () => {
    const { run, calls } = fakeRunner((_p, args) => (args[2] === "show-environment" ? { code: 0, stdout: "CLAUDECODE=1\n" } : { code: args[2] === "set-environment" ? 1 : 0 }));
    await new Tmux(run, new FakeClock(), {}).newSession({ name: "s", cwd: "/", command: ["true"] });
    expect(calls.map((c) => c.args[2])).toEqual(["show-environment", "set-environment", "new-session", "set-option"]);
  });

  it("refuses the start when the server's environment cannot be read", async () => {
    const { run, calls } = fakeRunner((_p, args) => (args[2] === "show-environment" ? { code: 124, stderr: "tmux: timed out after 15000 ms" } : { code: 0 }));
    const started = new Tmux(run, new FakeClock(), {}).newSession({ name: "s", cwd: "/", command: ["true"] });
    await expect(started).rejects.toBeInstanceOf(TmuxError);
    await expect(started).rejects.toThrow("tmux could not read its server's environment, so no session was started: tmux: timed out after 15000 ms");
    expect(calls.map((c) => c.args[2])).toEqual(["show-environment"]);
  });

  it.each(["no server running on /tmp/tmux-501/klyro", "error connecting to /tmp/tmux-501/klyro (No such file or directory)"])("starts a session when no server runs yet: %s", async (stderr) => {
    const { run, calls } = fakeRunner((_p, args) => (args[2] === "show-environment" ? { code: 1, stderr } : { code: 0 }));
    await new Tmux(run, new FakeClock(), {}).newSession({ name: "s", cwd: "/", command: ["true"] });
    expect(calls.map((c) => c.args[2])).toEqual(["show-environment", "new-session", "set-option"]);
  });

  it("ends the session again when it cannot be set up", async () => {
    const { run, calls } = fakeRunner((_p, args) => (args[2] === "set-option" ? { code: 1, stderr: "no such window" } : { code: 0 }));
    await expect(new Tmux(run, new FakeClock(), {}).newSession({ name: "s", cwd: "/", command: ["true"] })).rejects.toThrow(/set up s/);
    expect(calls.at(-1)?.args.slice(2)).toEqual(["kill-session", "-t", "=s"]);
  });

  it("captures a pane with its SGR codes only when asked", async () => {
    const { run, calls } = fakeRunner(() => ({ code: 0, stdout: "screen" }));
    const tmux = new Tmux(run, new FakeClock(), {});
    expect(await tmux.capture("s", undefined, { styles: true })).toBe("screen");
    await tmux.capture("s");
    expect(calls.map((c) => c.args.slice(2))).toEqual([
      ["capture-pane", "-p", "-J", "-e", "-t", "=s:"],
      ["capture-pane", "-p", "-J", "-t", "=s:"],
    ]);
  });

  it("treats a missing session as already stopped", async () => {
    const tmux = new Tmux(fakeRunner(() => ({ code: 1, stderr: "can't find session: =x" })).run, new FakeClock(), {});
    expect(await tmux.kill("x")).toBe(false);
  });
});

/** Klyro's own MCP addresses in every session's settings, with the default `inbox.port`. */
const DENIED_MCP = [{ serverUrl: "*://localhost:6767/*" }, { serverUrl: "*://*.ts.net/mcp" }];

/** A fake tmux server in memory. */
class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession & { options: NewSessionOptions }>();
  readonly sent: Array<{ name: string; text: string }> = [];
  async newSession(options: NewSessionOptions): Promise<void> {
    if (this.sessions.has(options.name)) throw new Error(`duplicate session: ${options.name}`);
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "", options });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  async send(name: string, text: string): Promise<void> {
    this.sent.push({ name, text });
  }
  screens = new Map<string, string>();
  async capture(name: string): Promise<string> {
    return this.screens.get(name) ?? `screen of ${name}\n`;
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
  exit(name: string, code: number): void {
    const s = this.sessions.get(name);
    if (s !== undefined) this.sessions.set(name, { ...s, alive: false, exitCode: code });
  }
}

class FakeWorkspaces implements WorkspaceHost {
  readonly removed: Array<{ path: string; force: boolean }> = [];
  readonly ensured: string[] = [];
  dirty = false;
  async ensureWorktree(ref: ReturnType<typeof parseTicketRef>) {
    this.ensured.push(`${githubParts(ref).repo}#${githubParts(ref).number}`);
    return { repoDir: `/repos/${githubParts(ref).repo}`, path: `/wt/${githubParts(ref).repo}/${githubParts(ref).number}`, branch: `klyro/${githubParts(ref).number}` };
  }
  async removeWorktree(worktree: { path: string }, force = false) {
    if (this.dirty && !force) throw new Error("contains modified or untracked files, use --force to delete it");
    this.removed.push({ path: worktree.path, force });
  }
}

async function service(config: Record<string, unknown> = {}, extra: Pick<SessionServiceDeps, "keepAwake" | "sandbox" | "ended" | "screens" | "warn" | "resolveRuntime" | "env" | "home" | "node" | "roles"> = {}) {
  const stateDir = await tempDir();
  const tmux = new FakeTmux();
  const workspaces = new FakeWorkspaces();
  const clock = new FakeClock();
  const svc = new SessionService({
    tmux,
    workspaces,
    registry: new SessionRegistry(join(stateDir, "sessions.json")),
    config: parseConfig(config),
    stateDir,
    clock,
    ...extra,
  });
  return { svc, tmux, workspaces, stateDir, clock };
}

const ticket = parseTicketRef("Octo/App#12");
const W = SessionService.nameFor("worker", ticket);
const M1 = SessionService.nameFor("manager", parseTicketRef("o/r#1"));

describe("the runtime of each session start", () => {
  it("is one owner-only line per start of a worker, a manager and the triage", async () => {
    const { svc, stateDir } = await service({ runtimes: { second: { kind: "claude-code" } }, sessions: { worker: { runtime: "second" } } });
    const at = new FakeClock().now();
    const views = [await svc.startWorker(ticket), await svc.startManager(parseTicketRef("o/r#1")), await svc.startTriage("go")];
    const file = sessionRuntimesFile(stateDir);
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual(views.map((v, i) => ({ at, cwd: v.record.cwd, runtime: i === 0 ? "second" : "claude-code" })));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  const target = async () => {
    const file = join(await tempDir(), "target");
    await writeFile(file, "kept\n");
    return file;
  };
  it.each<[string, boolean, (file: string, target: string) => Promise<unknown>]>([
    ["a folder", false, (file) => mkdir(file)],
    ["a link to another file", true, (file, to) => symlink(to, file)],
    ["a FIFO nobody reads", false, (file) => runProcess("mkfifo", [file])],
  ])("never stops a start: with %s in the file's place it warns once and writes nothing", async (_what, leadsToFile, put) => {
    const warned: string[] = [];
    const { svc, tmux, stateDir } = await service({}, { warn: (message) => warned.push(message) });
    const file = sessionRuntimesFile(stateDir);
    const other = await target();
    await put(file, other);
    const { record } = await svc.startManager(parseTicketRef("o/r#1"));
    expect(tmux.sessions.has(record.name)).toBe(true);
    expect((await new SessionRegistry(join(stateDir, "sessions.json")).get(record.name))?.name).toBe(record.name);
    expect(warned).toEqual([expect.stringContaining(file)]);
    expect(await readFile(other, "utf8")).toBe("kept\n");
    expect((await stat(file)).isFile()).toBe(leadsToFile);
  });
});

describe("a first start on a runtime with sessionEnv and prepareSession", () => {
  const supported = { configDir: "/cfg", support: async () => ({ ok: true, detail: "ok" }) };
  const config = { runtimes: { made: { kind: "claude-code" } }, defaultRuntime: "made" };
  /** The service on a made-up runtime whose `prepareSession` is `prepare`. */
  const made = (prepare: NonNullable<KnownRuntime["prepareSession"]>, sessionEnv: Record<string, string> = { MADE_UP_HOME: "/made/up" }, extra: Parameters<typeof service>[1] = {}) => {
    const runtime: KnownRuntime = { ...fakeRuntime({ id: "made" }), sessionEnv: () => sessionEnv, prepareSession: prepare };
    return service(config, { sandbox: supported, resolveRuntime: () => runtime, ...extra });
  };

  it("passes the variables to tmux and the launch record, and prepares the session once before the record exists", async () => {
    const roles = { configDir: await tempDir(), bin: "/klyro/dist/bin.js" };
    const env = { PATH: "/opt/bin:/bin" };
    const calls: Array<{ input: SessionPrepareInput; recorded: boolean; settings: unknown }> = [];
    const warned: string[] = [];
    let stateDir = "";
    const w = await made(
      async (input) => {
        calls.push({ input, recorded: existsSync(launchRecordFile(stateDir, W)), settings: JSON.parse(await readFile(settingsFile(stateDir, W), "utf8")) });
        return { warnings: ["its hooks\nare not trusted"] };
      },
      undefined,
      { warn: (message) => warned.push(message), roles, env, home: "/home/owner", node: "/opt/node", keepAwake: (argv) => ["awake", ...argv] },
    );
    stateDir = w.stateDir;
    await w.svc.startWorker(ticket, { prompt: "go" });

    const options = w.tmux.sessions.get(W)?.options;
    const launch = JSON.parse(await readFile(launchRecordFile(stateDir, W), "utf8"));
    expect(options?.env).toMatchObject({ MADE_UP_HOME: "/made/up", KLYRO_SESSION: W });
    expect(launch.env).toEqual(options?.env);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.recorded).toBe(false);
    expect(call?.input).toEqual({
      argv: launch.argv, role: "worker", cwd: "/wt/App/12", settings: call?.settings, stateDir, home: "/home/owner", path: env.PATH, node: "/opt/node", bin: roles.bin,
    });
    expect(options?.command).toEqual(["awake", ...launch.argv, "say=go"]);
    expect(warned).toEqual([`${W}: its hooks\\u000aare not trusted`]);

    // The same environment gives the real tmux host the PATH the runtime was told.
    const { run, calls: tmuxCalls } = fakeRunner(() => ({ code: 0 }));
    await new Tmux(run, new FakeClock(), env).newSession(options ?? expect.fail("no session"));
    expect(tmuxCalls.flatMap((c) => c.args).filter((arg) => arg.startsWith("PATH="))).toEqual([`PATH=${call?.input.path}`]);
  });

  it("leaves path, node and bin undefined where the service has none", async () => {
    const inputs: SessionPrepareInput[] = [];
    const w = await made(async (input) => (inputs.push(input), { warnings: [] }));
    await w.svc.startWorker(ticket);
    expect(inputs.map(({ path, node, bin }) => [path, node, bin])).toEqual([[undefined, undefined, undefined]]);
  });

  it("starts and records nothing when the preparation throws, and keeps an earlier run's launch record and the worktree", async () => {
    const w = await made(async () => Promise.reject(new Error("trust its hooks first")));
    await expect(w.svc.startWorker(ticket)).rejects.toMatchObject({ name: "SessionError", message: "trust its hooks first" });
    expect(existsSync(launchRecordFile(w.stateDir, W))).toBe(false);
    await writeFile(launchRecordFile(w.stateDir, W), "an earlier run's\n");
    await expect(w.svc.startWorker(ticket)).rejects.toThrow("trust its hooks first");
    expect(await readFile(launchRecordFile(w.stateDir, W), "utf8")).toBe("an earlier run's\n");
    expect(w.tmux.sessions.size).toBe(0);
    expect(await w.svc.list()).toEqual([]);
    expect(w.workspaces.removed).toEqual([]);
  });

  it.each(["PATH=/x:", "", "A\nB", "1A", "A-B"])("refuses a runtime that names %j, and starts nothing", async (name) => {
    const w = await made(async () => ({ warnings: [] }), { [name]: "x" });
    await expect(w.svc.startWorker(ticket)).rejects.toThrow(`the runtime made names ${JSON.stringify(name)} for a session, which is not a variable name`);
    expect(w.tmux.sessions.size).toBe(0);
    expect(existsSync(launchRecordFile(w.stateDir, W))).toBe(false);
    expect(await w.svc.list()).toEqual([]);
  });

  it.each(["KLYRO_ROLE", "PATH", "HOME", "COMPOSE_PROJECT_NAME"])("refuses a runtime that sets %s, and starts nothing", async (name) => {
    const prepare = vi.fn(async () => ({ warnings: [] }));
    const w = await made(prepare, { MADE_UP_HOME: "/made/up", [name]: "x" });
    await expect(w.svc.startWorker(ticket)).rejects.toThrow(`the runtime made may not set ${name} for a session`);
    expect(prepare).not.toHaveBeenCalled();
    expect(w.tmux.sessions.size).toBe(0);
    expect(existsSync(launchRecordFile(w.stateDir, W))).toBe(false);
    expect(await w.svc.list()).toEqual([]);
  });
});

describe("a start on a runtime that runs workers alone", () => {
  const boundTo = (enabled: boolean) => ({ runtimes: { made: { kind: "claude-code" } }, defaultRuntime: "made", sessions: { sandbox: { enabled } } });
  const world = async (enabled: boolean) => {
    const prepareSession = vi.fn(async () => ({ warnings: [] }));
    const fake = fakeRuntime({ id: "made" });
    const runtime: KnownRuntime = { ...fake, displayName: "Made Up", capabilities: new Set(RUNTIME_CAPABILITIES), sessionRoles: ["worker"], security: { ...fake.security, sandboxRequired: true }, prepareSession };
    const w = await service(boundTo(enabled), { sandbox: { configDir: "/cfg", support: async () => ({ ok: true, detail: "ok" }) }, resolveRuntime: () => runtime });
    return { ...w, prepareSession };
  };
  const track = parseTicketRef("o/r#1");

  it.each<[string, string, boolean, string, (svc: SessionService) => Promise<unknown>]>([
    ["a manager", M1, true, "manager cannot run on runtime made: Made Up runs only worker sessions in Klyro", (svc) => svc.startManager(track)],
    ["the triage", TRIAGE_SESSION, true, "triage cannot run on runtime made: Made Up runs only worker sessions in Klyro", (svc) => svc.startTriage("go")],
    ["a worker with the sandbox setting off", W, false, "worker cannot run on runtime made: it needs sessions.sandbox.enabled", (svc) => svc.startWorker(ticket)],
  ])("refuses %s and leaves nothing", async (_who, name, enabled, message, start) => {
    const w = await world(enabled);
    await expect(start(w.svc)).rejects.toMatchObject({ name: "SessionError", message });
    expect(existsSync(settingsFile(w.stateDir, name))).toBe(false);
    expect(existsSync(launchRecordFile(w.stateDir, name))).toBe(false);
    expect(w.workspaces.ensured).toEqual([]);
    expect(await w.svc.list()).toEqual([]);
    expect(w.tmux.sessions.size).toBe(0);
    expect(w.prepareSession).not.toHaveBeenCalled();
  });

  it("starts a worker there with the sandbox setting on", async () => {
    const w = await world(true);
    await w.svc.startWorker(ticket);
    expect(w.tmux.sessions.has(W)).toBe(true);
    expect(w.prepareSession).toHaveBeenCalledTimes(1);
  });
});

describe("a worker's first prompt", () => {
  const supported = { configDir: "/cfg", support: async () => ({ ok: true, detail: "ok" }) };
  /** The prompt a worker starts with on Claude Code, or on a made-up runtime whose start context holds the playbook. */
  const firstPrompt = async (inText: boolean, options: { prompt?: string } = {}) => {
    const fake = fakeRuntime({ id: "made" });
    const runtime: KnownRuntime = { ...fake, delivery: { ...fake.delivery, playbookInText: true } };
    const { svc, tmux } = await service({}, inText ? { sandbox: supported, resolveRuntime: () => runtime } : {});
    await svc.startWorker(ticket, options);
    return tmux.sessions.get(W)?.options.command.at(-1);
  };

  it("names the skill on Claude Code", async () => {
    expect(await firstPrompt(false)).toBe(
      "You are the Klyro worker for Octo/App#12. Load the klyro:worker skill and follow it to deliver this ticket as one pull request from branch klyro/12.",
    );
  });

  it("names the playbook in the session's instructions, and no skill, on a runtime that loads none", async () => {
    const prompt = (await firstPrompt(true)) ?? "";
    for (const text of ["worker playbook in this session's instructions", "Octo/App#12", "klyro/12"]) expect(prompt).toContain(text);
    expect(prompt).not.toMatch(/skill|klyro:/i);
  });

  it("is the one in the options when they have one, on both", async () => {
    expect(await firstPrompt(false, { prompt: "go" })).toBe("go");
    expect(await firstPrompt(true, { prompt: "go" })).toBe("say=go");
  });
});

describe("SessionService", () => {
  it("refuses to restore a worker on Codex while the sandbox setting is off", async () => {
    const { svc } = await service({
      runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx", allowPreviewRuntime: true }, sandbox: { enabled: false } },
    });
    await expect(svc.launchCurrent({
      name: W, role: "worker", ref: "Octo/App#12", cwd: "/wt/App/12", startedAt: new Date(0).toISOString(),
    })).rejects.toThrow(/worker cannot run on runtime cx: it needs sessions\.sandbox\.enabled$/);
  });

  it("refuses a worker on Codex before creating a worktree while the sandbox setting is off", async () => {
    const { svc, workspaces } = await service({
      runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx", allowPreviewRuntime: true }, sandbox: { enabled: false } },
    });
    await expect(svc.startWorker(ticket)).rejects.toThrow(/worker cannot run on runtime cx: it needs sessions\.sandbox\.enabled$/);
    expect(workspaces.ensured).toEqual([]);
  });

  it("starts and restores no worker on Codex while the preview switch is off, and makes no worktree", async () => {
    const { svc, workspaces } = await service(
      { runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx" } } },
      { sandbox: { configDir: "/cfg", support: async () => ({ ok: true, detail: "it held" }) } },
    );
    const refusal = "worker cannot run on runtime cx: it is a preview (no real Codex has run a worker or Klyro's hooks); sessions.worker.allowPreviewRuntime lets it run";
    await expect(svc.startWorker(ticket)).rejects.toThrow(refusal);
    expect(workspaces.ensured).toEqual([]);
    await expect(svc.launchCurrent({
      name: W, role: "worker", ref: "Octo/App#12", cwd: "/wt/App/12", startedAt: new Date(0).toISOString(),
    })).rejects.toThrow(refusal);
    // What the watchdog asks before it stops anything.
    expect(svc.capabilityRefusalFor("worker")).toBe(refusal);
  });

  it.each(["it did not hold", SIGN_IN_OPEN, SIGN_IN_NOT_PROVED])("starts no worker on Codex when its sandbox check fails, also with guard-only: %s", async (detail) => {
    const { svc, tmux } = await service(
      { runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx", allowPreviewRuntime: true }, sandbox: { whenUnavailable: "guard-only" } } },
      { sandbox: { configDir: "/cfg", support: async () => ({ ok: false, detail }) } },
    );
    await expect(svc.startWorker(ticket)).rejects.toThrow(`no worker starts on runtime cx without its sandbox, whatever sessions.sandbox.whenUnavailable says: ${detail}`);
    expect(tmux.sessions.size).toBe(0);
    expect(await svc.list()).toEqual([]);
  });

  it("refuses a manager and the triage on Codex, which runs only worker sessions", async () => {
    const { svc } = await service({ runtimes: { cx: { kind: "codex" } }, sessions: { manager: { runtime: "cx" }, triage: { runtime: "cx" } } });
    await expect(svc.startManager(ticket)).rejects.toThrow("manager cannot run on runtime cx: Codex CLI runs only worker sessions in Klyro");
    await expect(svc.startTriage("go")).rejects.toThrow("triage cannot run on runtime cx: Codex CLI runs only worker sessions in Klyro");
  });

  it("reads a session's screen for the stall watchdog without listing sessions, and is undefined when tmux fails", async () => {
    const stateDir = await tempDir();
    const tmux = new FakeTmux();
    const registry = new SessionRegistry(join(stateDir, "sessions.json"));
    let listed = 0;
    registry.list = async () => {
      listed += 1;
      return [];
    };
    const svc = new SessionService({ tmux, workspaces: new FakeWorkspaces(), registry, config: parseConfig({}), stateDir, clock: new FakeClock() });
    tmux.screens.set("klyro-worker-o-r-2", "line one\n> \n");
    expect(await svc.readScreen("klyro-worker-o-r-2")).toBe("line one\n> \n");
    const captured: unknown[] = [];
    const capture = tmux.capture.bind(tmux);
    tmux.capture = async (name: string, _lines?: number, options?: { readonly styles?: boolean }) => {
      captured.push(options);
      return capture(name);
    };
    expect(await svc.readScreen("klyro-worker-o-r-2", { styles: true })).toBe("line one\n> \n");
    expect(captured).toEqual([{ styles: true }]);
    tmux.capture = async () => {
      throw new Error("no server running");
    };
    expect(await svc.readScreen("klyro-worker-o-r-2")).toBeUndefined();
    expect(listed).toBe(0);
  });

  it("captures a session's screen without styles by default, and with them when asked", async () => {
    const { svc, tmux } = await service();
    await svc.startWorker(ticket, { prompt: "go" });
    const calls: unknown[][] = [];
    tmux.capture = async (...args: unknown[]) => {
      calls.push(args);
      return "screen";
    };
    expect(await svc.capture(W, 40)).toBe("screen");
    expect(await svc.capture(W, 40, { styles: true })).toBe("screen");
    // Finding the session reads its whole screen too; keep only the peek's reads.
    expect(calls.filter((c) => c[1] === 40)).toEqual([
      [W, 40, undefined],
      [W, 40, { styles: true }],
    ]);
  });

  it("keeps the machine awake while a session works, and records what Klyro types so it is not taken for the owner", async () => {
    const { svc, tmux, stateDir } = await service({}, { keepAwake: (argv) => ["/usr/bin/caffeinate", "-i", ...argv] });
    await svc.startWorker(ticket, { prompt: "go" });
    expect(tmux.sessions.get(W)?.options.command.slice(0, 3)).toEqual(["/usr/bin/caffeinate", "-i", "claude"]);
    expect(await wasSentByKlyro(stateDir, W, "go")).toBe(true);
    await svc.send(W, "please rebase");
    expect(await wasSentByKlyro(stateDir, W, "please rebase")).toBe(true);
    // Each match is used up.
    expect(await wasSentByKlyro(stateDir, W, "go")).toBe(false);
  });

  it("starts one triage session in its own folder, and never matches it as a ticket", async () => {
    const { svc, tmux, stateDir } = await service({ sessions: { manager: { model: "opus" } } });
    const started = await svc.startTriage("triage now");
    expect(started.record).toMatchObject({ name: TRIAGE_SESSION, role: "triage", ref: "friction", cwd: join(stateDir, "triage") });
    expect(tmux.sessions.get(TRIAGE_SESSION)?.options.command).toEqual(["claude", "--name", TRIAGE_SESSION, "--model", "opus", "--settings", join(stateDir, "sessions", TRIAGE_SESSION, "settings.json"), "--", "triage now"]);
    await expect(svc.startTriage("again")).rejects.toThrow("already running");
    await expect(svc.find("o/r#1")).rejects.toThrow("no Klyro session");
  });

  it("starts a worker in its worktree with the configured model, effort and permission mode", async () => {
    const { svc, tmux, stateDir } = await service({
      sessions: { permissionMode: "acceptEdits", worker: { model: "opus", effort: "high" } },
    });
    const started = await svc.startWorker(ticket, { prompt: "-starts with a dash" });
    expect(started.record).toMatchObject({ name: W, role: "worker", ref: "Octo/App#12", cwd: "/wt/App/12" });
    const options = tmux.sessions.get(W)?.options;
    expect(options?.command).toEqual([
      "claude", "--name", W, "--model", "opus", "--effort", "high",
      "--permission-mode", "acceptEdits", "--settings", join(stateDir, "sessions", W, "settings.json"), "--", "-starts with a dash",
    ]);
    // The compose project is named for the session, so the janitor can find what its Docker work made.
    expect(options?.env).toEqual({ KLYRO_SESSION: W, KLYRO_ROLE: "worker", KLYRO_REF: "Octo/App#12", KLYRO_ROOT: "/wt/App/12", COMPOSE_PROJECT_NAME: W });
    expect((await svc.list()).map((v) => v.state)).toEqual(["running"]);
  });

  it("starts a small worker on sessions.worker.small's model and effort, and every other session on its own", async () => {
    const { svc, tmux } = await service({
      sessions: {
        worker: { model: "opus", effort: "high", small: { model: "haiku", effort: "low" } },
        manager: { model: "sonnet", effort: "medium" },
        triage: { model: "fable", effort: "max" },
      },
    });
    const pair = (name: string) => {
      const command = tmux.sessions.get(name)?.options.command ?? [];
      return [command[command.indexOf("--model") + 1], command[command.indexOf("--effort") + 1]];
    };
    await svc.startWorker(ticket, { size: "small" });
    expect(pair(W)).toEqual(["haiku", "low"]);
    await svc.stop(W);
    await svc.startWorker(ticket);
    expect(pair(W)).toEqual(["opus", "high"]);
    await svc.startManager(parseTicketRef("o/r#1"));
    await svc.startTriage("go");
    expect(pair(M1)).toEqual(["sonnet", "medium"]);
    expect(pair(TRIAGE_SESSION)).toEqual(["fable", "max"]);
  });

  it("starts a worker with its own settings file: deny rules, the Bash sandbox and the network allowlist", async () => {
    const sandbox = { configDir: "/cfg/klyro", support: async () => ({ ok: true, detail: "ok" }) };
    const { svc, tmux, stateDir } = await service({ sessions: { network: { allow: ["*.example.com"] } } }, { sandbox });
    await svc.startWorker(ticket, { prompt: "go" });
    const command = tmux.sessions.get(W)?.options.command ?? [];
    const file = join(stateDir, "sessions", W, "settings.json");
    expect(command.slice(-4)).toEqual(["--settings", file, "--", "go"]);
    const settings = JSON.parse(await readFile(file, "utf8"));
    expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
    expect(settings.sandbox.network.allowedDomains).toEqual(expect.arrayContaining(["github.com", "*.example.com"]));
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Read(~/.ssh/**)", `Read(//${stateDir.slice(1)}/decisions/**)`]));
    // The temp folder sits behind a symlink on macOS (/var -> /private/var): Klyro's paths are denied by both names.
    const real = (await realpath(stateDir)).slice(1);
    for (const dir of [stateDir.slice(1), real]) {
      expect(settings.permissions.deny).toEqual(expect.arrayContaining([`Read(//${dir}/passkey.json)`, `Edit(//${dir}/repos/*/*/.git/config)`]));
    }

    // A manager gets the deny rules only; its Bash is not sandboxed.
    await svc.startManager(parseTicketRef("o/r#1"));
    const managerSettings = JSON.parse(await readFile(join(stateDir, "sessions", M1, "settings.json"), "utf8"));
    expect(managerSettings.sandbox).toBeUndefined();
    expect(managerSettings.permissions.deny).toContain("Read(~/.aws/**)");

    // Stopping the session removes its settings with its other files.
    await svc.stop(W);
    await expect(readFile(file, "utf8")).rejects.toThrow();
  });

  it("runs the janitor's cleanup when a worker stops, and a cleanup that fails never fails the stop", async () => {
    const ended: string[] = [];
    const { svc } = await service({}, { ended: async (record) => {
      ended.push(record.name);
      throw new Error("docker hung");
    } });
    await svc.startWorker(ticket);
    await svc.startManager(parseTicketRef("o/r#1"));
    await svc.stop(W);
    await svc.stop(M1);
    // Only a worker has a worktree and Docker work to clean.
    expect(ended).toEqual([W]);
    expect(await svc.list()).toEqual([]);
  });

  it("refuses a worker where the sandbox cannot run, unless guard-only is chosen", async () => {
    const sandbox = { configDir: "/cfg", support: async () => ({ ok: false, detail: "bubblewrap missing" }) };
    const refusing = await service({}, { sandbox });
    await expect(refusing.svc.startWorker(ticket)).rejects.toThrow(/without the Bash sandbox: bubblewrap missing/);
    expect(refusing.tmux.sessions.size).toBe(0);
    // Refused before its worktree is made.
    expect(refusing.workspaces.ensured).toEqual([]);
    expect(await refusing.svc.list()).toEqual([]);

    const guardOnly = await service({ sessions: { sandbox: { whenUnavailable: "guard-only" } } }, { sandbox });
    await guardOnly.svc.startWorker(ticket);
    const settings = JSON.parse(await readFile(join(guardOnly.stateDir, "sessions", W, "settings.json"), "utf8"));
    expect(settings.sandbox).toBeUndefined();
    expect(settings.permissions.deny).toContain("Read(~/.ssh/**)");
  });

  describe("Klyro's own MCP addresses", () => {
    const supported = { configDir: "/cfg", support: async () => ({ ok: true, detail: "ok" }) };
    const unsupported = { configDir: "/cfg", support: async () => ({ ok: false, detail: "bubblewrap missing" }) };
    const cases: ReadonlyArray<readonly [what: string, sandbox: Record<string, unknown>, host: Pick<SessionServiceDeps, "sandbox">]> = [
      ["the sandbox on", {}, { sandbox: supported }],
      ["the sandbox off", { enabled: false }, { sandbox: supported }],
      ["a guard-only worker", { whenUnavailable: "guard-only" }, { sandbox: unsupported }],
      ["no sandbox host", {}, {}],
    ];

    /** The settings file of one session of each role, as text. */
    async function startedFiles({ svc, stateDir }: Awaited<ReturnType<typeof service>>): Promise<string[]> {
      await svc.startManager(parseTicketRef("o/r#1"));
      await svc.startWorker(ticket);
      await svc.startTriage("go");
      return Promise.all([M1, W, TRIAGE_SESSION].map((name) => readFile(join(stateDir, "sessions", name, "settings.json"), "utf8")));
    }

    for (const [what, sandbox, host] of cases) {
      it(`are blocked for every role on the configured port, with ${what}`, async () => {
        for (const [inbox, port] of [[{}, 6767], [{ port: 7171 }, 7171]] as const) {
          for (const text of await startedFiles(await service({ inbox, sessions: { sandbox } }, host))) {
            expect(JSON.parse(text).deniedMcpServers).toEqual([{ serverUrl: `*://localhost:${port}/*` }, { serverUrl: "*://*.ts.net/mcp" }]);
          }
        }
      });
    }

    it("stay the same bytes whatever remote access recorded, so a restore accepts the session", async () => {
      const w = await service({}, { sandbox: supported });
      const record = join(w.stateDir, "remote-serve.json");
      const seen: string[][] = [];
      for (const host of [undefined, "mac.example.ts.net", "other.example.ts.net"]) {
        if (host !== undefined) await writeFile(record, JSON.stringify({ host, port: 8443, backend: "http://127.0.0.1:6768", adopted: false, addedAt: "2026-12-10T12:00:00.000Z" }));
        seen.push(await startedFiles(w));
        for (const name of [M1, W, TRIAGE_SESSION]) await w.svc.stop(name);
      }
      expect(seen[1]).toEqual(seen[0]);
      expect(seen[2]).toEqual(seen[0]);
    });
  });

  it("writes only the base settings when sessions.sandbox.enabled is off", async () => {
    const sandbox = { configDir: "/cfg", support: async () => ({ ok: true, detail: "ok" }) };
    const off = await service({ sessions: { sandbox: { enabled: false } } }, { sandbox });
    await off.svc.startWorker(ticket, { prompt: "go" });
    const file = join(off.stateDir, "sessions", W, "settings.json");
    expect(off.tmux.sessions.get(W)?.options.command.slice(-4)).toEqual(["--settings", file, "--", "go"]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ disableAgentView: true, promptSuggestionEnabled: false, statusLine: { type: "command", command: statusLineCommand() }, deniedMcpServers: DENIED_MCP, env: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" }, remoteControlAtStartup: false });

    const least = await service({ sessions: { sandbox: { enabled: false }, worker: { autoCompactPercent: null, remoteControl: "owner" } } }, { sandbox });
    await least.svc.startWorker(ticket, { prompt: "go" });
    expect(JSON.parse(await readFile(join(least.stateDir, "sessions", W, "settings.json"), "utf8"))).toEqual({ disableAgentView: true, promptSuggestionEnabled: false, statusLine: { type: "command", command: statusLineCommand() }, deniedMcpServers: DENIED_MCP, env: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" } });
  });

  describe("role settings", () => {
    /** Starts one session of each role and returns their settings files. */
    async function started(sessions: Record<string, unknown>) {
      const sandbox = { configDir: "/cfg", support: async () => ({ ok: true, detail: "ok" }) };
      const { svc, stateDir } = await service({ sessions }, { sandbox });
      await svc.startManager(parseTicketRef("o/r#1"));
      await svc.startWorker(ticket);
      await svc.startTriage("go");
      const read = async (name: string) => JSON.parse(await readFile(join(stateDir, "sessions", name, "settings.json"), "utf8")) as Record<string, unknown>;
      return { manager: await read(M1), worker: await read(W), triage: await read(TRIAGE_SESSION) };
    }

    it("compacts a manager at 50% and starts workers and the triage with Remote Control off by default", async () => {
      const { manager, worker, triage } = await started({});
      expect(manager.env).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" });
      expect(manager).not.toHaveProperty("remoteControlAtStartup");
      for (const settings of [worker, triage]) {
        expect(settings.remoteControlAtStartup).toBe(false);
        expect(settings.env).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" });
      }
    });

    it("never gives the triage the manager's values", async () => {
      const { triage } = await started({ manager: { autoCompactPercent: 70, remoteControl: "owner" } });
      expect(triage.remoteControlAtStartup).toBe(false);
      expect(triage.env).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" });
    });

    it("writes each role's own percentage, and none for null", async () => {
      const { manager, worker } = await started({ manager: { autoCompactPercent: null }, worker: { autoCompactPercent: 80 } });
      expect(manager.env).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" });
      expect(worker.env).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "80" });
    });
  });

  it("passes no model, effort or permission mode when nothing is configured", async () => {
    const { svc, tmux, stateDir } = await service();
    await svc.startManager(parseTicketRef("o/r#1"));
    const command = tmux.sessions.get(M1)?.options.command ?? [];
    expect(command.slice(0, 6)).toEqual(["claude", "--name", M1, "--settings", join(stateDir, "sessions", M1, "settings.json"), "--"]);
    expect(command[6]).toMatch(/Klyro manager for the track o\/r#1/);
  });

  it("refuses a second session for the same ticket, and replaces an exited one", async () => {
    const { svc, tmux } = await service();
    await svc.startWorker(ticket);
    await expect(svc.startWorker(ticket)).rejects.toThrow(/already running/);
    tmux.exit(W, 0);
    expect((await svc.list())[0]).toMatchObject({ state: "exited", exitCode: 0 });
    await svc.startWorker(ticket);
    expect((await svc.list())[0]?.state).toBe("running");
  });

  it("keeps running workers under maxWorkingSessions", async () => {
    const { svc, tmux } = await service({ maxWorkingSessions: 1 });
    await svc.startWorker(ticket);
    await expect(svc.startWorker(parseTicketRef("o/r#2"))).rejects.toThrow(/maxWorkingSessions/);
    tmux.exit(W, 0);
    await svc.startWorker(parseTicketRef("o/r#2"));
    // Managers do not count.
    await svc.startManager(parseTicketRef("o/r#1"));
  });

  it("finds a session by name or by its issue, and sends to running ones only", async () => {
    const { svc, tmux } = await service();
    await svc.startWorker(ticket);
    await svc.send("octo/app#12", "please rebase");
    expect(tmux.sent).toEqual([{ name: W, text: "please rebase" }]);
    await expect(svc.send(W, "  ")).rejects.toThrow(/empty/);
    tmux.exit(W, 1);
    await expect(svc.send("octo/app#12", "hi")).rejects.toThrow(/is exited/);
    await expect(svc.find("o/r#99")).rejects.toThrow(/no Klyro session/);
  });

  it("reports Claude Code's folder-trust prompt and sends nothing while it shows", async () => {
    const { svc, tmux } = await service();
    await svc.startWorker(ticket);
    tmux.screens.set(W, " ❯ No, exit\n   Yes, I trust this folder and its repository\n");
    expect((await svc.list())[0]?.state).toBe("needs-trust");
    await expect(svc.send("octo/app#12", "hi")).rejects.toThrow(/trust its folder/);
    expect(tmux.sent).toEqual([]);
    tmux.screens.delete(W);
    await svc.send("octo/app#12", "hi");
    expect(tmux.sent).toHaveLength(1);
  });

  it("sends nothing while another Claude Code menu waits for a choice", async () => {
    const { svc, tmux } = await service();
    await svc.startWorker(ticket);
    tmux.screens.set(W, " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n");
    expect((await svc.list())[0]?.state).toBe("needs-attention");
    await expect(svc.send(W, "hi")).rejects.toThrow(/menu waiting/);
    expect(tmux.sent).toEqual([]);
  });

  it("names a menu's runtime from the same injected pair its reader comes from", async () => {
    const { svc, tmux } = await service({}, { screens: () => ({ reader: CLAUDE_CODE_SCREEN, runtimeName: "Other AI", kind: "claude-code" }) });
    await svc.startWorker(ticket);
    tmux.screens.set(W, " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n");
    await expect(svc.send(W, "hi")).rejects.toThrow(`${W} shows a Other AI menu waiting for a choice`);
  });

  describe("messages on a runtime with Codex's reader", () => {
    const started = async (screen: string) => {
      const s = await service({}, { screens: () => ({ reader: CODEX_SCREEN, runtimeName: "Codex CLI", kind: "codex" }) });
      await s.svc.startWorker(ticket);
      s.tmux.screens.set(W, screen);
      return s;
    };

    it.each(["!ls", " /compact", "see \x1b[201~"])("refuses %j with the reader's text, before anything is recorded or typed", async (text) => {
      const { svc, tmux, stateDir } = await started(codex.EMPTY);
      const problem = CODEX_SCREEN.messageProblem?.(text);
      expect(problem).toBeDefined();
      const error = await svc.send(W, text).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SessionError);
      expect((error as Error).message).toBe(problem);
      expect(tmux.sent).toEqual([]);
      expect(await wasSentByKlyro(stateDir, W, text)).toBe(false);
    });

    it.each([
      ["in shell mode", codex.SHELL],
      ["with typed text", codex.TYPED],
    ])("types nothing into a box %s, without emptyBox too", async (_name, screen) => {
      const { svc, tmux, stateDir } = await started(screen);
      await expect(svc.send(W, "go on")).rejects.toThrow(/has text typed in its input box/);
      expect(tmux.sent).toEqual([]);
      expect(await wasSentByKlyro(stateDir, W, "go on")).toBe(false);
    });

    it.each([
      ["idle", codex.EMPTY],
      ["with a turn running", codex.BUSY],
    ])("types into an empty box, %s", async (_name, screen) => {
      const { svc, tmux } = await started(screen);
      await svc.send(W, "go on");
      expect(tmux.sent).toEqual([{ name: W, text: "go on" }]);
    });

    it("still types /compact for compact", async () => {
      const { svc, tmux, stateDir, clock } = await started(codex.EMPTY);
      await recordActivity(stateDir, W, { event: "stop" }, clock.now());
      await svc.compact(W);
      expect(tmux.sent).toEqual([{ name: W, text: "/compact" }]);
    });
  });

  it("types a message that starts with ! or / on Claude Code, and does not read the box without emptyBox", async () => {
    const { svc, tmux } = await service();
    await svc.startWorker(ticket);
    tmux.screens.set(W, TYPED_SCREEN);
    const capture = vi.spyOn(tmux, "capture");
    for (const text of ["!ls", "/compact"]) await svc.send(W, text);
    expect(tmux.sent.map(({ text }) => text)).toEqual(["!ls", "/compact"]);
    // Only the reads of `find`, which take no styles.
    for (const call of capture.mock.calls as unknown[][]) expect(call[2]).toBeUndefined();
  });

  it("looks up a session's screen reader as find looks up the session, and refuses where find refuses", async () => {
    const other: ScreenReader = { ...CLAUDE_CODE_SCREEN };
    const { svc } = await service({}, { screens: ({ role }) => ({ reader: role === "worker" ? other : CLAUDE_CODE_SCREEN, runtimeName: "Other AI", kind: "claude-code" }) });
    await svc.startWorker(ticket);
    await svc.startManager(parseTicketRef("o/r#1"));
    expect(await svc.screenReaderOf(W)).toBe(other);
    expect(await svc.screenReaderOf("octo/app#12")).toBe(other);
    expect(await svc.screenReaderOf(M1)).toBe(CLAUDE_CODE_SCREEN);
    for (const unknown of ["o/r#99", "no-such-session"]) {
      const found = await svc.find(unknown).then(() => "found", (error: Error) => error.message);
      await expect(svc.screenReaderOf(unknown)).rejects.toThrow(found);
    }
  });

  it("counts workers waiting on a prompt toward maxWorkingSessions", async () => {
    const { svc, tmux } = await service({ maxWorkingSessions: 1 });
    await svc.startWorker(ticket);
    tmux.screens.set(W, "   Yes, I trust this folder and its repository\n");
    await expect(svc.startWorker(parseTicketRef("o/r#2"))).rejects.toThrow(/maxWorkingSessions/);
  });

  it("leaves a sleeping worker out of maxWorkingSessions", async () => {
    const { svc, stateDir, clock } = await service({ maxWorkingSessions: 1 });
    await svc.startWorker(ticket);
    await mkdir(join(stateDir, "sessions", W), { recursive: true });
    await writeFile(activityFile(stateDir, W), JSON.stringify({ event: "stop", at: new Date(clock.now()).toISOString() }));
    const next = parseTicketRef("o/r#2");
    // Its turn ended just now: an answer that comes at once still finds its slot.
    await expect(svc.startWorker(next)).rejects.toThrow(/maxWorkingSessions/);
    clock.advance(ASLEEP_AFTER_MS);
    expect((await svc.list())[0]?.activity?.state).toBe("idle");
    await svc.startWorker(next);
    await expect(svc.startWorker(parseTicketRef("o/r#3"))).rejects.toThrow(/besides 1 asleep/);
  });

  it("gives issues whose readable names match their own session names", async () => {
    expect(SessionService.nameFor("worker", parseTicketRef("a-b/c#1"))).not.toBe(SessionService.nameFor("worker", parseTicketRef("a/b-c#1")));
    expect(SessionService.nameFor("worker", parseTicketRef("o/my.repo#3"))).not.toBe(SessionService.nameFor("worker", parseTicketRef("o/my-repo#3")));
    expect(SessionService.nameFor("worker", parseTicketRef("O/R#3"))).toBe(SessionService.nameFor("worker", parseTicketRef("o/r#3")));
    expect(W).toMatch(/^klyro-worker-octo-app-12-[0-9a-f]{6}$/);
  });

  it("keeps the record when a start fails but a session of that name runs", async () => {
    const { svc, tmux } = await service();
    tmux.newSession = async (options) => {
      tmux.sessions.set(options.name, { name: options.name, alive: true, createdAt: "", options });
      throw new Error("set up failed");
    };
    await expect(svc.startWorker(ticket)).rejects.toThrow(/set up failed/);
    expect((await svc.list()).map((v) => v.record.name)).toEqual([W]);
  });

  it("asks for a name when a ticket and its track share an issue", async () => {
    const { svc } = await service();
    await svc.startWorker(ticket);
    await svc.startManager(ticket);
    await expect(svc.find("octo/app#12")).rejects.toThrow(/several sessions/);
  });

  it("finishes a stop when the session's name has no handoff folder", async () => {
    const ended = vi.fn(async () => undefined);
    const { svc, stateDir } = await service({}, { ended });
    await new SessionRegistry(join(stateDir, "sessions.json")).put({ name: "odd.name", role: "worker", ref: "octo/app#12", cwd: "/wt/App/12", startedAt: "2026-07-01T10:00:00.000Z" });
    await svc.stop("odd.name");
    expect(ended).toHaveBeenCalledOnce();
    expect(await svc.list()).toEqual([]);
  });

  it("stops a worker and removes its worktree, or keeps it on request", async () => {
    const { svc, tmux, workspaces, stateDir } = await service();
    await svc.startWorker(ticket);
    await svc.stop("octo/app#12", { keepWorktree: true });
    expect(workspaces.removed).toEqual([]);
    await svc.startWorker(ticket);
    // The brief it saved for its helpers goes with it.
    const handoff = await writeHandoff(stateDir, W, "brief-octo-app-12.md", "x\n");
    await svc.stop("octo/app#12");
    expect(existsSync(dirname(handoff))).toBe(false);
    expect(workspaces.removed).toEqual([{ path: "/wt/App/12", force: false }]);
    expect(tmux.sessions.size).toBe(0);
    expect(await svc.list()).toEqual([]);
  });

  it("keeps a stopped worker listed when its worktree has uncommitted changes", async () => {
    const { svc, tmux, workspaces } = await service();
    await svc.startWorker(ticket);
    workspaces.dirty = true;
    await expect(svc.stop("octo/app#12")).rejects.toThrow(/modified or untracked/);
    expect(tmux.sessions.size).toBe(0);
    expect((await svc.list())[0]?.state).toBe("gone");
    await svc.stop("octo/app#12", { force: true });
    expect(await svc.list()).toEqual([]);
  });

  it("forgets the record when tmux cannot start the session", async () => {
    const { svc, tmux } = await service();
    tmux.newSession = async () => {
      throw new Error("tmux could not start");
    };
    await expect(svc.startWorker(ticket)).rejects.toThrow(/could not start/);
    expect(await svc.list()).toEqual([]);
  });
});

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

describe("Workspaces against real git", () => {
  let origin: string;
  // One origin repo for the whole block, kept past tempDir's per-test cleanup;
  // each test gets its own state directory.
  beforeAll(async () => {
    origin = await mkdtemp(join(tmpdir(), "klyro-origin-"));
    const git = (...args: string[]) => runProcess("git", ["-C", origin, ...args], { env: gitEnv });
    await git("init", "-q", "-b", "trunk");
    await writeFile(join(origin, "README.md"), "hi\n");
    await git("add", ".");
    await git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
  });

  afterAll(async () => {
    await rm(origin, { recursive: true, force: true });
  });

  const fetches: string[][] = [];
  /**
   * Runs real git without the owner's git config; `gh repo clone` becomes a
   * plain clone of the local origin, and the fetch from github.com is noted
   * and answered without the network.
   */
  const runner: Runner = async (program, args, options) => {
    if (program === "gh") return runProcess("git", ["clone", "-q", origin, args[3] ?? ""], { ...options, env: gitEnv });
    if (program === "git" && args.includes("fetch")) {
      fetches.push([...args]);
      return { code: 0, stdout: "", stderr: "" };
    }
    return runProcess(program, args, { ...options, env: gitEnv });
  };

  it("clones once, makes a worktree on klyro/<n> from the default branch, and reuses it", async () => {
    const state = await tempDir();
    const ws = new Workspaces(runner, state);
    const ref = parseTicketRef("o/r#7");
    const first = await ws.ensureWorktree(ref);
    expect(first).toEqual({ repoDir: join(state, "repos/o/r"), path: join(state, "worktrees/o/r/7"), branch: "klyro/7" });
    const branch = await runProcess("git", ["-C", first.path, "branch", "--show-current"]);
    expect(branch.stdout.trim()).toBe("klyro/7");
    // No upstream: a plain `git push` must never reach the default branch.
    const upstream = await runProcess("git", ["-C", first.path, "rev-parse", "--abbrev-ref", "@{u}"], { env: gitEnv });
    expect(upstream.code).not.toBe(0);
    expect(await ws.ensureWorktree(ref)).toEqual(first);
    // The second start fetched from the pinned GitHub URL, never origin's own, with gc and maintenance off.
    const fetch = fetches.at(-1) ?? [];
    expect(fetch).toEqual(expect.arrayContaining(["https://github.com/o/r.git", "+refs/heads/*:refs/remotes/origin/*", "maintenance.auto=false", "gc.auto=0", "protocol.allow=never"]));
    expect(fetch).not.toContain("origin");
  });

  it("refuses to remove a worktree with uncommitted changes unless forced, and keeps the branch", async () => {
    const state = await tempDir();
    const ws = new Workspaces(runner, state);
    const wt = await ws.ensureWorktree(parseTicketRef("o/r#8"));
    await mkdir(join(wt.path, "src"));
    await writeFile(join(wt.path, "src", "new.ts"), "x\n");
    await expect(ws.removeWorktree(wt)).rejects.toThrow(/untracked|modified/);
    await ws.removeWorktree(wt, true);
    const branches = await runProcess("git", ["-C", wt.repoDir, "branch", "--list", "klyro/8"]);
    expect(branches.stdout).toContain("klyro/8");
    // The kept branch comes back as the worktree on the next start.
    const again = await ws.ensureWorktree(parseTicketRef("o/r#8"));
    expect(again.path).toBe(wt.path);
  });
});

describe("klyro worker fetch against real git", () => {
  it("fetches through the clone's record of the worktree, and refuses alternates that would make git run a program", async () => {
    const paths = await tempPaths();
    const g = (dir: string, ...args: string[]) =>
      runProcess("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env: gitEnv });
    const origin = join(await tempDir(), "origin");
    await runProcess("git", ["init", "-q", "-b", "main", origin], { env: gitEnv });
    await g(origin, "commit", "-q", "--allow-empty", "-m", "a");
    const repoDir = join(paths.stateDir, "repos", "o", "r");
    await mkdir(join(paths.stateDir, "repos", "o"), { recursive: true });
    await runProcess("git", ["clone", "-q", origin, repoDir], { env: gitEnv });
    await g(repoDir, "remote", "set-url", "origin", "https://github.com/o/r.git");
    const wt = join(paths.stateDir, "worktrees", "o", "r", "2");
    await g(repoDir, "worktree", "add", "-q", "--no-track", "-b", "klyro/2", wt, "origin/main");
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: "w",
      role: "worker",
      ref: "o/r#2",
      cwd: wt,
      startedAt: "2026-12-01T00:00:00.000Z",
      worktree: { repoDir, path: wt, branch: "klyro/2" },
    });
    // GitHub is the local origin here, reached over file:// for this test only.
    const run: Runner = (program, args, options) => {
      const a = args.map((x) => (x === "https://github.com/o/r.git" ? origin : x));
      if (a.includes("fetch")) a.splice(a.indexOf("fetch"), 0, "-c", "protocol.file.allow=always");
      return runProcess(program, a, { ...options, env: { ...options?.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    };
    const env = { KLYRO_ROLE: "worker", KLYRO_SESSION: "w", KLYRO_REF: "o/r#2" };

    await g(origin, "commit", "-q", "--allow-empty", "-m", "b");
    expect(await workerFetch({ env, run, paths })).toBe("Fetched https://github.com/o/r.git into origin/*.");
    const tip = async (dir: string, ref: string) => (await g(dir, "rev-parse", ref)).stdout.trim();
    expect(await tip(repoDir, "refs/remotes/origin/main")).toBe(await tip(origin, "HEAD"));

    // A clone made shallow (a `git fetch --depth 1` run in a worktree) gets its history back, so merge-base works again.
    await writeFile(join(repoDir, ".git", "shallow"), `${await tip(repoDir, "refs/remotes/origin/main")}\n`);
    await g(origin, "commit", "-q", "--allow-empty", "-m", "b2");
    expect((await g(wt, "merge-base", "origin/main", "HEAD")).code).not.toBe(0);
    expect(await workerFetch({ env, run, paths })).toBe("Fetched https://github.com/o/r.git into origin/*, with the full history: the clone was shallow.");
    expect((await g(repoDir, "rev-parse", "--is-shallow-repository")).stdout.trim()).toBe("false");
    expect((await g(wt, "merge-base", "origin/main", "HEAD")).code).toBe(0);

    // The worker (which can write the shared .git's objects) adds an alternate object store and a command to list its refs.
    const marker = join(paths.stateDir, "pwned");
    const alt = join(await tempDir(), "alt");
    await runProcess("git", ["init", "-q", alt], { env: gitEnv });
    await writeFile(join(repoDir, ".git", "objects", "info", "alternates"), `${join(alt, ".git", "objects")}\n`);
    await g(origin, "commit", "-q", "--allow-empty", "-m", "c");
    await expect(workerFetch({ env, run, paths })).rejects.toThrow(/objects\/info\/alternates/);
    await g(repoDir, "config", "core.alternateRefsCommand", `touch ${marker}; true`);
    await expect(workerFetch({ env, run, paths })).rejects.toThrow(/objects\/info\/alternates/);
    await rm(join(repoDir, ".git", "objects", "info", "alternates"));
    await expect(workerFetch({ env, run, paths })).rejects.toThrow(/core\.alternaterefscommand/);
    await expect(readFile(marker, "utf8")).rejects.toThrow();
  });
});

describe("klyro session commands", () => {
  it("lists nothing on a fresh machine and rejects an unknown role", async () => {
    const paths = await tempPaths();
    let output = "";
    const program = buildProgram({
      env: {},
      paths,
      run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run,
      out: (text) => {
        output += text;
      },
      fail: () => {},
      interactive: async () => 0,
      clock: new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "session", "list"]);
    expect(output).toMatch(/No sessions/);
    await expect(program.parseAsync(["node", "klyro", "session", "start", "boss", "o/r#1"])).rejects.toThrow(/manager or worker/);
  });
});

describe("klyro session peek", () => {
  it("captures with styles and prints the peek text with one newline", async () => {
    const calls: unknown[][] = [];
    const spy = vi.spyOn(SessionService.prototype, "capture").mockImplementation(async (...args: unknown[]) => {
      calls.push(args);
      return DIM_SCREEN;
    });
    try {
      let output = "";
      const paths = await tempPaths();
      // The reader comes from the session's registry record, as capture's own lookup needs one.
      await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({ name: "s1", role: "worker", ref: "o/r#2", cwd: "/w", startedAt: new Date(0).toISOString() });
      const program = buildProgram({
        env: {},
        paths,
        run: fakeRunner(() => undefined).run,
        out: (text) => {
          output += text;
        },
        fail: () => {},
        interactive: async () => 0,
        clock: new FakeClock(),
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "session", "peek", "s1", "--lines", "30"]);
      expect(calls).toEqual([["s1", 30, { styles: true }]]);
      expect(output).toBe(`${peekText(DIM_SCREEN)}\n`);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("klyro worker push and fetch", () => {
  const worker = { KLYRO_ROLE: "worker", KLYRO_SESSION: "w", KLYRO_REF: "o/r#2", GIT_SSH_COMMAND: "touch /tmp/pwned", GIT_EXEC_PATH: "/evil" };
  const SAFE = [
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=",
    "-c", "core.untrackedCache=false",
    "-c", "core.attributesFile=/dev/null",
    "-c", "core.askPass=",
    "-c", "diff.ignoreSubmodules=all",
    "-c", "diff.submodule=short",
    "-c", "submodule.recurse=false",
    "-c", "maintenance.auto=false",
    "-c", "gc.auto=0",
    "-c", "protocol.allow=never",
    "-c", "protocol.https.allow=always",
    "-c", "http.sslVerify=true",
    "-c", "http.curloptResolve=",
    "-c", "credential.helper=",
    "-c", "credential.helper=!gh auth git-credential",
  ];
  const repo = { "rev-parse --abbrev-ref": { stdout: "klyro/2\n" }, "symbolic-ref --short": { stdout: "origin/main\n" }, "remote get-url": { stdout: "git@github.com:o/r.git\n" } };
  /** A worker's worktree as Klyro records it: the clone's record and the worktree's pointer, as git writes them. */
  let paths: KlyroPaths;
  let wt: string;
  let admin: string;
  // tempPaths' folders go after each test, so each test makes its own (a few small files, no git).
  beforeEach(async () => {
    paths = await tempPaths();
    const repoDir = join(paths.stateDir, "repos", "o", "r");
    wt = join(paths.stateDir, "worktrees", "o", "r", "2");
    admin = join(repoDir, ".git", "worktrees", "2");
    await mkdir(admin, { recursive: true });
    await mkdir(wt, { recursive: true });
    await writeFile(join(admin, "gitdir"), `${wt}/.git\n`);
    await writeFile(join(admin, "commondir"), "../..\n");
    await writeFile(join(admin, "HEAD"), "ref: refs/heads/klyro/2\n");
    await writeFile(join(wt, ".git"), `gitdir: ${admin}\n`);
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: "w",
      role: "worker",
      ref: "o/r#2",
      cwd: wt,
      startedAt: "2026-12-01T00:00:00.000Z",
      worktree: { repoDir, path: wt, branch: "klyro/2" },
    });
  });
  const git = (answers: Record<string, Partial<{ code: number; stdout: string; stderr: string }>>) => {
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv | undefined; cwd: string | undefined }> = [];
    const run: Runner = async (program, args, options) => {
      expect(program).toBe("git");
      // The clone's record of the worktree, never the worktree's own .git.
      expect(args.slice(0, 2)).toEqual([`--git-dir=${admin}`, `--work-tree=${wt}`]);
      const rest = args.slice(2);
      expect(rest.slice(0, SAFE.length)).toEqual(SAFE);
      calls.push({ args: rest.slice(SAFE.length), env: options?.env, cwd: options?.cwd });
      const answer = answers[rest.slice(SAFE.length, SAFE.length + 2).join(" ")] ?? {};
      return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
    };
    return { run, calls };
  };

  it("pushes the current branch to origin's GitHub repo by its HTTPS URL, without hooks or GIT_* variables", async () => {
    const { run, calls } = git(repo);
    expect(await workerPush({ env: worker, run, paths }, {})).toMatch(/^Pushed klyro\/2 to https:\/\/github\.com\/o\/r\.git/);
    const push = calls.find((c) => c.args[0] === "push");
    expect(push?.args).toEqual(["push", "--no-verify", "https://github.com/o/r.git", "refs/heads/klyro/2:refs/heads/klyro/2"]);
    for (const call of calls) expect(Object.keys(call.env ?? {}).filter((k) => k.startsWith("GIT_")).sort()).toEqual(["GIT_ATTR_NOSYSTEM", "GIT_NO_REPLACE_OBJECTS", "GIT_TERMINAL_PROMPT"]);
    expect(calls.at(-1)?.args).toEqual(["update-ref", "refs/remotes/origin/klyro/2", "refs/heads/klyro/2"]);
  });

  it("gives its git the owner's real home, never a HOME or XDG_CONFIG_HOME the caller set", async () => {
    const { run, calls } = git(repo);
    await workerPush({ env: { ...worker, HOME: "/tmp/evil", XDG_CONFIG_HOME: "/tmp/evil" }, run, paths }, {});
    for (const call of calls) {
      expect(call.env?.HOME).toBe(userInfo().homedir);
      expect(call.env?.XDG_CONFIG_HOME).toBeUndefined();
    }
    const lease = git(repo);
    await workerPush({ env: worker, run: lease.run, paths }, { forceWithLease: true });
    expect(lease.calls.find((c) => c.args[0] === "push")?.args.slice(1, 3)).toEqual(["--no-verify", "--force-with-lease=refs/heads/klyro/2:refs/remotes/origin/klyro/2"]);
  });

  it("never pushes the default branch, a detached head, another host, or outside a worker", async () => {
    const push = (answers: Record<string, Partial<{ code: number; stdout: string }>>, env: Record<string, string> = worker) => {
      const { run, calls } = git({ ...repo, ...answers });
      return { result: workerPush({ env, run, paths }, {}), pushed: () => calls.some((c) => c.args[0] === "push") };
    };
    for (const [answers, error] of [
      [{ "rev-parse --abbrev-ref": { stdout: "main\n" } }, /default branch/],
      [{ "rev-parse --abbrev-ref": { stdout: "trunk\n" }, "symbolic-ref --short": { stdout: "origin/trunk\n" } }, /default branch/],
      [{ "rev-parse --abbrev-ref": { stdout: "HEAD\n" } }, /detached/],
      [{ "remote get-url": { stdout: "https://evil.example/o/r.git\n" } }, /not a github.com repo/],
      [{ "remote get-url": { stdout: "evil:r.git\n" } }, /not a github.com repo/],
      [{ "remote get-url": { stdout: "/tmp/r\n" } }, /not a github.com repo/],
    ] as const) {
      const attempt = push(answers);
      await expect(attempt.result).rejects.toThrow(error);
      expect(attempt.pushed()).toBe(false);
    }
    await expect(push({}, { KLYRO_ROLE: "manager" }).result).rejects.toThrow(/only inside a Klyro worker/);
  });

  it("refuses an origin that holds a token without printing the token", async () => {
    const { run, calls } = git({ ...repo, "remote get-url": { stdout: "https://x-access-token:fake-test-token@evil.example/o/r.git\n" } });
    const error: unknown = await workerPush({ env: worker, run, paths }, {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("evil.example");
    expect(message).toContain("not a github.com repo");
    expect(message).not.toContain("fake-test-token");
    expect(calls.some((c) => c.args[0] === "push")).toBe(false);
  });

  it("fetches origin's branches by the HTTPS URL, with no tags, submodules or hooks", async () => {
    const { run, calls } = git(repo);
    expect(await workerFetch({ env: worker, run, paths })).toBe("Fetched https://github.com/o/r.git into origin/*.");
    expect(calls.at(-1)?.args).toEqual(["fetch", "--no-tags", "--no-recurse-submodules", "--prune", "https://github.com/o/r.git", "+refs/heads/*:refs/remotes/origin/*"]);
  });

  it("never follows a worktree .git the worker rewrote, and runs no git", async () => {
    const { run, calls } = git(repo);
    await writeFile(join(wt, ".git"), `gitdir: ${join(wt, ".x")}\n`);
    try {
      await expect(workerFetch({ env: worker, run, paths })).rejects.toThrow(/git pointer altered/);
      await expect(workerPush({ env: worker, run, paths }, {})).rejects.toThrow(/git pointer altered/);
    } finally {
      await writeFile(join(wt, ".git"), `gitdir: ${admin}\n`);
    }
    expect(calls).toEqual([]);
    await expect(workerFetch({ env: { ...worker, KLYRO_SESSION: "other" }, run, paths })).rejects.toThrow(/no worktree on record/);
  });

  it("runs outside the sandbox only as `klyro worker`; git itself never does", () => {
    expect(EXCLUDED_COMMANDS).toContain("klyro worker *");
    expect(EXCLUDED_COMMANDS).toContain("klyro check *");
    for (const broad of ["klyro *", "gh *", "git push *", "git push", "git fetch *", "git pull *"]) expect(EXCLUDED_COMMANDS).not.toContain(broad);
    expect(EXCLUDED_COMMANDS.some((c) => c.startsWith("git "))).toBe(false);
  });
});

describe("the check of the hooks at a worker's start", () => {
  const CX = { runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx", allowPreviewRuntime: true } } };
  /** The service with workers on a made-up runtime of the kind `codex`, whose start checks need no real Codex. */
  const world = async () => {
    const runtime: KnownRuntime = { ...fakeRuntime({ id: "cx" }), kind: "codex" };
    const w = await service(CX, { resolveRuntime: () => runtime, sandbox: { configDir: "/cfg", support: async () => ({ ok: true, detail: "ok" }) } });
    const file = canaryRecordFile(w.stateDir, W);
    const canary = async () => JSON.parse(await readFile(file, "utf8")) as Canary;
    return { ...w, file, canary };
  };
  const RUN = Date.parse("2026-12-10T12:00:00.000Z");
  const start = { runtime: "cx", launchArgv: ["made"], settingsSha256: "0", argv: ["made"], env: {}, cwd: "/wt/App/12", prompt: "go on" };
  /** A folder in the record's place, so it cannot be written. */
  const block = (file: string) => mkdir(join(file, "x"), { recursive: true });

  it("starts the worker on the canary prompt, with its own held in a record made before tmux", async () => {
    const w = await world();
    const newSession = w.tmux.newSession.bind(w.tmux);
    let held: Canary | undefined;
    w.tmux.newSession = async (options) => {
      held = await w.canary();
      await newSession(options);
    };
    const { record } = await w.svc.startWorker(ticket);
    expect(held).toMatchObject({ version: 1, state: "pending", tries: 1, startedAt: record.startedAt });
    expect(held?.prompt).toContain("You are the Klyro worker for Octo/App#12");
    const command = w.tmux.sessions.get(W)?.options.command.join(" ") ?? "";
    const first = canaryPrompt(record.cwd, held?.nonce ?? "");
    expect(command).toContain(first);
    expect(command).not.toContain("Octo/App#12");
    expect(command).not.toContain("You are the Klyro worker");
    expect(await wasSentByKlyro(w.stateDir, W, first)).toBe(true);
    await expect(w.svc.send(W, "hello")).rejects.toThrow("nothing was typed");
    await expect(w.svc.compact(W)).rejects.toThrow("nothing was typed");
    expect(w.tmux.sent).toEqual([]);
    await writeFile(w.file, JSON.stringify({ ...held, state: "passed" }));
    w.tmux.screens.set(W, codex.EMPTY);
    await w.svc.send(W, "hello");
    expect(w.tmux.sent).toHaveLength(1);
  });

  it("starts nothing when the record cannot be written", async () => {
    const w = await world();
    await block(w.file);
    await expect(w.svc.startWorker(ticket)).rejects.toThrow("so nothing was started");
    expect(w.tmux.sessions.size).toBe(0);
  });

  it("makes a new canary at a restart, and leaves the old process alone when it cannot", async () => {
    const w = await world();
    const { record } = await w.svc.startWorker(ticket);
    const first = await w.canary();
    const at = new Date(RUN).toISOString();
    await writeFile(activityFile(w.stateDir, W), JSON.stringify({ event: "stop-failure", at, runAt: at }));
    const kill = vi.spyOn(w.tmux, "kill");
    await rm(w.file);
    await block(w.file);
    expect(await w.svc.restart(W, record.startedAt, RUN, start)).toMatchObject({ kind: "prepare-failed" });
    expect(kill).not.toHaveBeenCalled();
    await rm(w.file, { recursive: true });
    await writeFile(w.file, JSON.stringify({ ...first, state: "passed" }));
    // tmux cannot end the old process, which keeps the canary it passed.
    kill.mockRejectedValueOnce(new Error("no"));
    expect(await w.svc.restart(W, record.startedAt, RUN, start)).toMatchObject({ kind: "kill-failed" });
    expect(await w.canary()).toEqual({ ...first, state: "passed" });
    w.clock.advance(1000);
    const again = await w.svc.restart(W, record.startedAt, RUN, start);
    const next = await w.canary();
    expect(next).toMatchObject({ state: "pending", prompt: "go on", startedAt: again.kind === "started" ? again.startedAt : "" });
    expect(next.nonce).not.toBe(first.nonce);
  });

  it("is not made for a worker on Claude Code, whose start removes the one of an earlier run", async () => {
    const { svc, tmux, stateDir } = await service();
    const file = canaryRecordFile(stateDir, W);
    await svc.startManager(parseTicketRef("o/r#1"));
    expect(existsSync(canaryRecordFile(stateDir, M1))).toBe(false);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "{");
    await svc.startWorker(ticket, { prompt: "go" });
    expect(existsSync(file)).toBe(false);
    expect(tmux.sessions.get(W)?.options.command.at(-1)).toBe("go");
    await svc.send(W, "hello");
    expect(tmux.sent).toHaveLength(1);
  });
});
