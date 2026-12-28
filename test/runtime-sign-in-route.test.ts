import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createAdminService } from "../src/commands/admin.js";
import { activityLog, type ContextDeps, identityStore, runtimeSignIns } from "../src/context.js";
import { parseConfig } from "../src/config.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import type { RunResult } from "../src/exec.js";
import { signInPlan } from "../src/runtimes/sign-in.js";
import { API_PREFIX, buildOpenApi, type ServerSide } from "../src/web/api.js";
import { runtimeSignInResultSchema } from "../src/web/schemas-admin.js";
import { dispatch, type Handling, localhostHandlers, recordingOf } from "../src/web/server.js";
import { adminCommand } from "../src/web/shared-admin.js";
import { SIGN_IN_WAIT_MS } from "../src/web/runtime-sign-ins.js";
import type { SignInPage } from "../src/web/signin.js";
import { SessionTerminals } from "../src/web/terminal.js";
import type { WebViews } from "../src/web/views.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { FakeSignInTmux, ManualTimers, settle, until } from "./sign-in-rig.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const ORIGIN = "http://localhost:6767";
const CONFIG = {
  runtimes: {
    codex: { kind: "codex", command: "cx-cli" },
    codex2: { kind: "codex", command: "cx-two" },
    flint: { kind: "local-pi", local: { server: "rec", model: "flint" } },
  },
};
/** What each made-up program answers; any other is missing. */
const PROGRAMS: Readonly<Record<string, string>> = {
  "claude --version": "2.1.350 (Claude Code)",
  "claude auth status --json": '{"loggedIn":true}',
  "cx-cli --version": "codex-cli 0.180.0",
  "cx-cli login status": "Logged in",
  "cx-two --version": "codex-cli 0.180.0",
  "cx-two login status": "Logged in",
};
const NOTHING = { runtime: "codex", sessions: false };

/** The localhost page's handlers over a state of its own, without a port, as in linear-key-page.test.ts. */
async function world({ passkey = true, env = {}, missing = "", begin = true }: { passkey?: boolean; env?: Record<string, string>; missing?: string; begin?: boolean } = {}) {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  const save = (config: unknown) => writeFile(paths.configFile, JSON.stringify(config));
  await save(CONFIG);
  const clock = new FakeClock();
  const tmux = new FakeSignInTmux();
  const timers = new ManualTimers();
  const ran: string[] = [];
  const run: ContextDeps["run"] = async (program, args, options): Promise<RunResult> => {
    if (program === "tmux") return tmux.run(program, args, options);
    ran.push([program, ...args].join(" "));
    const stdout = program === missing ? undefined : PROGRAMS[[program, ...args].join(" ")];
    return stdout === undefined ? { code: 127, stdout: "", stderr: `${program}: not found` } : { code: 0, stdout, stderr: "" };
  };
  const deps: ContextDeps = { env: { PATH: "/bin", ...env }, paths, run, clock, home: "/home/owner" };
  const passkeys = new PasskeyStore(join(paths.stateDir, "passkey.json"));
  const signer = new Signer({ passkeys, clock, origin: ORIGIN });
  const page = { origin: ORIGIN, onHost: () => true, peer: () => undefined, kind: "local-browser", passkey: async () => undefined, recovery: "" } as SignInPage;
  const logged: string[] = [];
  const log = (line: string) => void logged.push(line);
  const signIns = runtimeSignIns(deps, { log, spawn: tmux.spawn, after: timers.after });
  if (begin) signIns.begin();
  const handling = {
    signer, passkeys, clock, page, port: 6767, admin: createAdminService(deps, {} as WebViews, passkeys), identity: identityStore(deps),
    signInConfig: { signInOn: async () => false }, activity: activityLog(deps), log, signIns,
  } as unknown as Handling;
  const request = async (method: "GET" | "POST", path: string, body?: unknown, side: ServerSide = "local", over: Handling = handling) => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url: path, headers: { origin: ORIGIN, "content-type": "application/json", "x-klyro": "1" } }) as unknown as IncomingMessage;
    const answer = { status: 0, text: "" };
    const res = {
      writeHead: (code: number) => {
        answer.status = code;
        return res;
      },
      end: (chunk?: unknown) => void (answer.text += String(chunk ?? "")),
    };
    await dispatch(req, res as unknown as ServerResponse, new URL(`${API_PREFIX}${path}`, ORIGIN), localhostHandlers(over), side, recordingOf(over, page));
    return { status: answer.status, body: JSON.parse(answer.text) as Record<string, any> };
  };
  const key = new SoftAuthenticator(ORIGIN);
  if (passkey) await signer.register(key.register(await signer.registrationOptions()) as never);
  const sign = async (what: { runtime: string; sessions: boolean }) => {
    const challenge = await request("POST", "/admin/sign", { action: { kind: "admin", action: { id: "runtime-sign-in", ...what } } });
    expect(challenge.status, JSON.stringify(challenge.body)).toBe(200);
    return key.sign(challenge.body as { challenge: string });
  };
  const post = (body: unknown, side?: ServerSide) => request("POST", "/admin/runtime-sign-in", body, side);
  const start = async (runtime: string, sessions = false) => post({ runtime, sessions, assertion: await sign({ runtime, sessions }) });
  /** Opens the terminal of a run, as the WebSocket does. */
  const open = async (run: string) => {
    const told: unknown[] = [];
    const before = tmux.of("new-session").length;
    const taken = signIns.take(run) ?? expect.fail("no such run");
    const screen = taken({ cols: 90, rows: 30 }, { output: () => true, ended: (code) => void told.push({ ended: code }), failed: (error) => void told.push({ error }) });
    // Making the plan's folder is real work on the disk.
    await until(() => tmux.of("new-session").length > before);
    await settle();
    return { screen, told };
  };
  /** That nothing was started, made or kept. */
  const nothing = async () => {
    expect(tmux.of("new-session")).toEqual([]);
    expect(await readdir(paths.stateDir)).not.toContain("codex-home");
    expect(timers.count(SIGN_IN_WAIT_MS)).toBe(0);
  };
  return { deps, paths, save, clock, tmux, timers, ran, logged, handling, signIns, request, sign, post, start, open, nothing };
}

describe("starting a sign-in from the page", () => {
  it("answers a run for a signed request, and starts exactly the plan once its terminal opens", async () => {
    const w = await world();
    const answer = await w.start("codex", true);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const { run, command, sentence } = runtimeSignInResultSchema.parse(answer.body);
    const plan = await signInPlan(w.deps, parseConfig(CONFIG), "codex", "sessions");
    expect(run).toMatch(/^[0-9a-f]{64}$/);
    expect([command, sentence]).toEqual(["klyro runtime sign-in codex --sessions", plan.sentence]);
    expect(w.tmux.of("new-session")).toEqual([]);
    await w.open(run);
    const [args = []] = w.tmux.of("new-session");
    expect(args.slice(args.indexOf("--") + 1)).toEqual([plan.program, ...plan.args]);
    expect(args[args.indexOf("-e") + 1]).toBe(`CODEX_HOME=${plan.env.CODEX_HOME}`);
    expect(args[args.indexOf("-s") + 1]).toBe(`sign-in-${run.slice(0, 16)}`);
    expect((await stat(join(w.paths.stateDir, "codex-home"))).mode & 0o777).toBe(0o700);
  });

  it("runs others beside it, but none to the same folder, with one environment for all", async () => {
    for (const own of [{ CODEX_HOME: "/a" }, {}]) {
      const w = await world({ env: { ...own, TMUX: "x", TMUX_PANE: "x", LINEAR_API_KEY: "x", GH_TOKEN: "x" } });
      for (const [runtime, sessions] of [["codex", true], ["claude-code", false], ["codex2", false]] as const) {
        const answer = await w.start(runtime, sessions);
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        await w.open(answer.body.run);
      }
      expect(w.tmux.of("new-session")).toHaveLength(3);
      for (const call of w.tmux.calls) expect(call.env).toEqual({ PATH: "/bin", ...own });
    }
    const w = await world();
    await w.open((await w.start("codex", true)).body.run);
    expect(await w.start("codex2", true)).toEqual({ status: 409, body: { error: "a sign-in to the same folder is already open" } });
    expect(await w.start("codex", false)).toEqual({ status: 409, body: { error: "a sign-in of codex is already open" } });
  });

  it.each<[string, { runtime: string; sessions: boolean }, string]>([
    ["an id that is not configured", { runtime: "nope", sessions: false }, ""],
    ["a runtime with no sign-in", { runtime: "flint", sessions: false }, ""],
    ["sessions that use the owner's sign-in", { runtime: "claude-code", sessions: true }, ""],
    ["a missing program", { runtime: "codex", sessions: true }, "cx-cli"],
  ])("refuses %s with the plan's own text", async (_name, what, missing) => {
    const w = await world({ missing });
    const text = await signInPlan(w.deps, parseConfig(CONFIG), what.runtime, what.sessions ? "sessions" : "own").then(() => expect.fail("a plan"), (error: Error) => error.message);
    expect(await w.start(what.runtime, what.sessions)).toEqual({ status: 409, body: { error: text } });
    await w.nothing();
  });

  it("refuses a body with anything more in it", async () => {
    const w = await world();
    const assertion = await w.sign(NOTHING);
    for (const extra of [{ command: "sh" }, { args: ["-c"] }, { env: { A: "b" } }, { folder: "/" }]) expect((await w.post({ ...NOTHING, assertion, ...extra })).status).toBe(400);
    for (const wrong of [{ runtime: "", sessions: false }, { runtime: "x".repeat(101), sessions: false }, { runtime: "codex", sessions: "yes" }, { runtime: "codex" }]) expect((await w.post(wrong)).status).toBe(400);
    expect(w.ran).toEqual([]);
    await w.nothing();
  });

  it("needs a passkey on the Mac, and its signature over exactly this sign-in", async () => {
    const none = await world({ passkey: false });
    expect((await none.post(NOTHING)).status).toBe(409);
    expect(none.ran).toEqual([]);
    const w = await world();
    for (const signed of [{ runtime: "codex2", sessions: false }, { runtime: "codex", sessions: true }]) expect((await w.post({ ...NOTHING, assertion: await w.sign(signed) })).status).toBe(403);
    await w.nothing();
  });

  it("starts no program and uses up no challenge without an assertion or beside an open one", async () => {
    const w = await world();
    expect((await w.post(NOTHING)).status).toBe(403);
    expect(w.ran).toEqual([]);
    const { run } = (await w.start("codex", true)).body;
    const assertion = await w.sign(NOTHING);
    const before = w.ran.length;
    expect((await w.post({ ...NOTHING, assertion })).status).toBe(409);
    expect(w.ran).toHaveLength(before);
    const { screen } = await w.open(run);
    screen.end();
    await screen.done;
    await settle();
    expect((await w.post({ ...NOTHING, assertion })).status).toBe(200);
  });

  it("keeps the plan it answered for, whatever the config says later", async () => {
    const w = await world();
    const { run } = (await w.start("codex")).body;
    await w.save({ runtimes: { codex: { kind: "codex", command: "another" } } });
    await w.open(run);
    expect(w.tmux.of("new-session")[0]?.slice(-2)).toEqual(["cx-cli", "login"]);
  });

  it("gives one run for two signed starts at once", async () => {
    const w = await world();
    const bodies = [{ ...NOTHING, assertion: await w.sign(NOTHING) }, { ...NOTHING, assertion: await w.sign(NOTHING) }];
    const statuses = (await Promise.all(bodies.map((body) => w.post(body)))).map((answer) => answer.status).sort();
    expect(statuses[0]).toBe(200);
    expect([403, 409]).toContain(statuses[1]);
    expect(w.timers.count(SIGN_IN_WAIT_MS)).toBe(1);
  });

  it("drops a run after 30 seconds, takes one once, and frees the runtime after a kill, also one that failed", async () => {
    const w = await world();
    const assertion = await w.sign(NOTHING);
    const first = (await w.post({ ...NOTHING, assertion })).body.run;
    await w.timers.fire(SIGN_IN_WAIT_MS);
    expect(w.signIns.take(first)).toBeUndefined();
    expect((await w.post({ ...NOTHING, assertion })).status).toBe(403);
    expect(w.timers.count(SIGN_IN_WAIT_MS)).toBe(0);
    for (const fails of [true, false]) {
      const { run } = (await w.start("codex")).body;
      const { screen } = await w.open(run);
      expect(w.signIns.take(run)).toBeUndefined();
      w.tmux.answers["kill-session"] = () => (fails ? { code: 1 } : undefined);
      screen.end();
      await screen.done;
      await settle();
    }
    expect((await w.start("codex")).status).toBe(200);
  });

  it("is refused over Tailscale, and its terminal's address answers 426 to a plain GET", async () => {
    const w = await world();
    const assertion = await w.sign(NOTHING);
    for (const side of ["remote", "remote-full"] as const) expect((await w.post({ ...NOTHING, assertion }, side)).status).toBe(403);
    const path = `/admin/runtime-sign-in/${"a".repeat(64)}/terminal`;
    expect((await w.request("GET", path)).status).toBe(426);
    const { signIns: _none, ...without } = w.handling;
    expect((await w.request("GET", path, undefined, "local", without as Handling)).status).toBe(404);
    expect((await w.request("POST", "/admin/runtime-sign-in", { ...NOTHING, assertion }, "local", without as Handling)).status).toBe(404);
    await w.nothing();
  });

  it("leaves one line in the activity log with the id and which sign-in, and the run nowhere", async () => {
    const w = await world();
    const { run } = (await w.start("codex", true)).body;
    const { screen } = await w.open(run);
    w.tmux.clients[0]?.output("PRINTED-MARKER");
    screen.input(Buffer.from("TYPED-MARKER"));
    w.tmux.answers["kill-session"] = () => ({ code: 1, stderr: "TMUX-MARKER" });
    screen.end();
    await screen.done;
    const lines = (await readFile(join(w.paths.stateDir, "activity-log.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([expect.objectContaining({ action: "postRuntimeSignIn", subject: "codex sessions", signed: true })]);
    const files = (await readdir(w.paths.stateDir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    const texts = await Promise.all(files.map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")));
    for (const secret of [run, "MARKER"]) expect([...texts, ...w.logged].join("\n")).not.toContain(secret);
  });
});

describe("the life of the server", () => {
  it("answers no start before the sign-ins of an earlier server are ended, also when that failed", async () => {
    const w = await world({ begin: false });
    const assertion = await w.sign(NOTHING);
    let answered = false;
    const answer = w.post({ ...NOTHING, assertion }).finally(() => (answered = true));
    await settle();
    expect([answered, w.tmux.calls.length, w.ran.length]).toEqual([false, 0, 0]);
    w.tmux.answers["kill-server"] = () => ({ code: 1, stderr: "" });
    w.signIns.begin();
    expect((await answer).status).toBe(200);
    expect(w.tmux.of("kill-server")).toHaveLength(1);
    expect(w.logged).toHaveLength(1);
  });

  it("drops what waits when it closes, waits for a start and its kill, and then ends the tmux server", async () => {
    const w = await world();
    const waiting = (await w.start("claude-code")).body.run;
    let go: () => void = () => {};
    w.tmux.answers["new-session"] = () => new Promise((resolve) => (go = () => resolve(undefined)));
    const { told } = await w.open((await w.start("codex")).body.run);
    const from = w.tmux.calls.length;
    let closed = false;
    const closing = w.signIns.close().then(() => (closed = true));
    await settle();
    expect([closed, w.signIns.take(waiting)]).toEqual([false, undefined]);
    go();
    await closing;
    expect(w.tmux.calls.slice(from).map((call) => call.args[4])).toEqual(["kill-session", "kill-server"]);
    expect(told).toEqual([]);
    expect((await w.start("codex2")).status).toBe(409);
  });

  it("ends nobody's sign-in when it never had its port", async () => {
    const w = await world({ begin: false });
    await w.signIns.close();
    expect(w.tmux.calls).toEqual([]);
  });
});

it("logs why a sign-in's terminal could not open, without its run, which then waits on", async () => {
  const w = await world();
  const { run } = (await w.start("codex")).body;
  const terminal = new SessionTerminals({
    registry: { get: async () => undefined }, run: w.deps.run, env: {}, clock: w.clock, signIns: w.signIns, log: (line) => void w.logged.push(line),
    signInOn: async () => false, authorize: async () => false, openSessions: { open: () => expect.fail("nothing is open") },
  });
  (terminal as unknown as { sockets: { handleUpgrade: () => void } }).sockets.handleUpgrade = () => {
    throw new Error("bad handshake");
  };
  const req = { method: "GET", url: `${API_PREFIX}/admin/runtime-sign-in/${run}/terminal`, headers: { host: "localhost:6767", origin: ORIGIN, upgrade: "websocket" }, socket: { remoteAddress: "127.0.0.1" } };
  await expect(terminal.upgrade(req as unknown as IncomingMessage, new PassThrough(), Buffer.alloc(0), 6767)).rejects.toThrow("bad handshake");
  expect(w.logged).toEqual(["terminal for a runtime's sign-in could not open: bad handshake"]);
  expect(w.signIns.take(run)).toBeDefined();
});

it("quotes an id in the command only when the shell needs it", () => {
  expect(adminCommand({ id: "runtime-sign-in", runtime: "codex", sessions: false })).toBe("klyro runtime sign-in codex");
  expect(adminCommand({ id: "runtime-sign-in", runtime: "it's $(x)", sessions: true })).toBe("klyro runtime sign-in 'it'\\''s $(x)' --sessions");
});

it("documents the sign-in's socket apart from a session's, without the Tailscale page", () => {
  const paths = buildOpenApi().paths as Record<string, { get: { parameters: Array<{ name: string; description?: string }>; responses: Record<string, { description: string }> } }>;
  const of = (path: string) => [paths[path]?.get.responses["101"]?.description ?? "", paths[path]?.get.parameters.find((p) => p.name === "Origin")?.description ?? ""];
  for (const text of of("/admin/runtime-sign-in/{run}/terminal")) expect(text).toMatch(/^(?!.*(?:Tailscale|ts\.net)).*localhost/);
  for (const text of of("/sessions/{name}/terminal")) expect(text).toContain("Tailscale");
});
