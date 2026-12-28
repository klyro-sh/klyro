import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { buildProgram } from "../src/cli.js";
import { type ContextDeps, runtimeSignIns } from "../src/context.js";
import { EnrollmentStore, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { IdentityStore } from "../src/identity/store.js";
import { SIGN_IN_LIMIT_MS, SIGN_IN_POLL_MS } from "../src/sessions/sign-in-terminal.js";
import { API_PREFIX } from "../src/web/api.js";
import { CUT_AFTER_MS } from "../src/web/open-sessions.js";
import { startRemoteServer } from "../src/web/remote.js";
import { SIGN_IN_WAIT_MS } from "../src/web/runtime-sign-ins.js";
import { type InboxServerDeps, startInboxServer } from "../src/web/server.js";
import { HELLO_TIMEOUT_MS, SessionTerminals } from "../src/web/terminal.js";
import type { SignInPlan } from "../src/runtimes/sign-in.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { watched } from "./serve-inbox.js";
import { FakeSignInTmux, ManualTimers, settle, tick } from "./sign-in-rig.js";

/** The terminal of a runtime's sign-in over a real WebSocket. The tmux and its control client are made up. */

const SIZE = JSON.stringify({ cols: 90, rows: 30 });
const OWN: SignInPlan = { program: "cx-cli", args: ["login"], env: {}, folder: null, sentence: "" };
const GATED = [1008, [{ error: "not signed in, or no such sign-in" }]];

interface Opened {
  readonly ws: WebSocket;
  readonly texts: unknown[];
  readonly shown: string[];
  readonly closed: Promise<number>;
}

/** Opens a socket; rejects with the HTTP status when the upgrade is refused. */
function connect(port: number, run: string, headers: Record<string, string>): Promise<Opened> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${API_PREFIX}/admin/runtime-sign-in/${run}/terminal`, { headers });
    const texts: unknown[] = [];
    const shown: string[] = [];
    ws.on("message", (data, binary) => {
      const text = Buffer.from(data as Buffer).toString();
      if (binary) shown.push(text);
      else texts.push(JSON.parse(text));
    });
    const closed = new Promise<number>((done) => ws.on("close", done));
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      reject(Object.assign(new Error("refused"), { status: res.statusCode }));
    });
    ws.on("error", reject);
    ws.on("open", () => resolve({ ws, texts, shown, closed }));
  });
}

async function until(holds: () => boolean): Promise<void> {
  while (!holds()) await tick();
}

/** The localhost server with sign-ins to runtimes; with `signIn`, the token "good" signs in. */
async function serving({ signIn = false } = {}) {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  await writeFile(paths.configFile, "{}");
  const clock = new FakeClock();
  const tmux = new FakeSignInTmux();
  const timers = new ManualTimers();
  const logged: string[] = [];
  const log = (line: string) => void logged.push(line);
  const deps: ContextDeps = { env: { PATH: "/bin" }, paths, run: tmux.run, clock, home: "/home/owner" };
  const signIns = runtimeSignIns(deps, { log, spawn: tmux.spawn, after: timers.after });
  /** What the store says of the token's session. */
  const session = { live: true };
  const open = watched({
    identity: { check: async () => undefined, live: async (claims: readonly unknown[]) => claims.map(() => (session.live ? { lastSeenAt: new Date(clock.now()).toISOString() } : undefined)) } as never,
    signInConfig: { signInOn: async () => signIn },
    clock,
  });
  const terminal = new SessionTerminals({
    registry: { get: async () => undefined }, run: tmux.run, env: {}, clock, signIns, log, after: timers.after,
    signInOn: async () => signIn, authorize: async (token) => token === "good", openSessions: open.openSessions,
  });
  const identity = { identity: new IdentityStore(paths.stateDir, clock), identityCodes: new EnrollmentStore(join(paths.stateDir, "enroll.json"), clock), signInConfig: { signInOn: async () => signIn }, openSessions: open.openSessions };
  // Only what the server reads as it starts and closes: no test here calls another route.
  const serverDeps = { ...identity, clock, terminal, signIns, log, port: 0, inbox: {}, passkeys: { syncOwnerKey: async () => undefined }, views: {}, settings: {} } as unknown as InboxServerDeps;
  const server = await startInboxServer(serverDeps);
  onTestFinished(() => server.close());
  const host = `localhost:${server.port}`;
  const headers = { Host: host, Origin: `http://${host}` };
  const start = (id = "codex", plan = OWN) => signIns.keep(id, plan);
  const socket = (run: string, over: Record<string, string> = {}, port = server.port) => connect(port, run, { ...headers, ...over });
  /** A sign-in whose first screen the page has. */
  const running = async () => {
    const run = start();
    const t = await socket(run);
    t.ws.send(SIZE);
    await until(() => t.shown.length === 1);
    return { ...t, run };
  };
  const started = () => tmux.of("new-session").length;
  const kills = () => tmux.of("kill-session").length;
  return { paths, clock, tmux, timers, logged, signIns, session, open, terminal, identity, server, serverDeps, start, socket, running, started, kills };
}

describe("the terminal of a runtime's sign-in", () => {
  it("shows the sign-in, takes keys and sizes, and ends with the program's exit code", async () => {
    const s = await serving();
    const t = await s.running();
    expect(t.shown[0]).toContain("https://example.com/device");
    t.ws.send(Buffer.from("y\r"), { binary: true });
    t.ws.send(JSON.stringify({ cols: 100, rows: 40 }));
    await until(() => s.tmux.clients[0]?.lines.includes("refresh-client -C 100x40") === true);
    expect(s.tmux.clients[0]?.lines).toContain("send-keys -t %3 -H 79 0d");
    s.tmux.sessions.set(`sign-in-${t.run.slice(0, 16)}`, "1|0");
    s.tmux.clients[0]?.output("Signed in");
    await s.timers.fire(SIGN_IN_POLL_MS);
    expect([await t.closed, t.texts, t.shown.at(-1)]).toEqual([1000, [{ ended: 0 }], "Signed in"]);
    expect([s.started(), s.kills(), s.tmux.sessions.size]).toEqual([1, 1, 0]);
  });

  it("is refused for another Host, another Origin and an address that is not the loopback", async () => {
    const s = await serving();
    const run = s.start();
    await expect(s.socket(run, { Host: "evil.example" })).rejects.toMatchObject({ status: 421 });
    await expect(s.socket(run, { Origin: "http://evil.example" })).rejects.toMatchObject({ status: 403 });
    let said = "";
    const socket = { on: () => socket, off: () => socket, once: () => socket, end: (text: string) => void (said = text) };
    await s.terminal.upgrade({ socket: { remoteAddress: "192.0.2.7" }, headers: {} } as never, socket as never, Buffer.alloc(0), s.server.port);
    expect(said).toContain("403");
    expect(s.started()).toBe(0);
  });

  it("starts a run once, for the first valid size, and refuses unknown, taken and dropped ones alike", async () => {
    const s = await serving();
    const run = s.start();
    const wrong = await s.socket(run);
    wrong.ws.send("hello");
    expect(await wrong.closed).toBe(1008);
    const late = await s.socket(run);
    const first = await s.socket(run);
    first.ws.send(SIZE);
    await until(() => first.shown.length === 1);
    late.ws.send(SIZE);
    const dropped = s.start("claude-code");
    const waiting = await s.socket(dropped);
    await s.timers.fire(SIGN_IN_WAIT_MS);
    waiting.ws.send(SIZE);
    const unknown = await s.socket("f".repeat(64));
    unknown.ws.send(SIZE);
    for (const t of [late, waiting, unknown]) expect([await t.closed, t.texts]).toEqual([4404, [{ error: "no such sign-in" }]]);
    expect(s.started()).toBe(1);
    const silent = await s.socket(run);
    await until(() => s.timers.count(HELLO_TIMEOUT_MS) === 1);
    await s.timers.fire(HELLO_TIMEOUT_MS);
    expect(await silent.closed).toBe(1011);
  });

  it("needs a live token while sign-in is on, and a bad one does not use the run up", async () => {
    const s = await serving({ signIn: true });
    const run = s.start();
    const size = (token?: string) => JSON.stringify({ cols: 90, rows: 30, token });
    const attempt = async (name: string, message: string) => {
      const t = await s.socket(name);
      t.ws.send(message);
      return [await t.closed, t.texts];
    };
    expect(await attempt(run, size())).toEqual(GATED);
    expect(await attempt(run, size("bad"))).toEqual(GATED);
    expect(await attempt("f".repeat(64), size("good"))).toEqual(GATED);
    expect(s.started()).toBe(0);
    const t = await s.socket(run);
    t.ws.send(size("good"));
    await until(() => t.shown.length === 1);
    expect(await attempt(run, size("good"))).toEqual(GATED);
    // The end of the owner's session kills it at once and closes the socket.
    s.session.live = false;
    await s.open.turn();
    expect(s.kills()).toBe(1);
    expect([await t.closed, t.texts]).toEqual(GATED);
    expect(s.started()).toBe(1);
  });

  it("is killed when its page closes, after 10 minutes, and when the server closes", async () => {
    const s = await serving();
    const closing = await s.running();
    closing.ws.close();
    await until(() => s.kills() === 1);
    await settle();
    const long = await s.running();
    await s.timers.fire(SIGN_IN_LIMIT_MS);
    expect([await long.closed, long.texts]).toEqual([1008, [{ error: "the sign-in was ended after 10 minutes" }]]);
    expect(s.kills()).toBe(2);
    await settle();
    await s.running();
    await s.server.close();
    expect([s.kills(), s.tmux.sessions.size, s.tmux.calls.at(-1)?.args.at(-1)]).toEqual([3, 0, "kill-server"]);
  });

  it("kills at once for a page that never closes its socket, and cuts it after 2 seconds", async () => {
    const s = await serving();
    const t = await s.running();
    // Only the server cuts here: the page's side never calls it.
    const cut = vi.spyOn(WebSocket.prototype, "terminate");
    onTestFinished(() => cut.mockRestore());
    // The page reads nothing any more, so it never answers the close.
    t.ws.pause();
    await s.timers.fire(SIGN_IN_LIMIT_MS);
    expect([s.kills(), cut.mock.calls.length]).toEqual([1, 0]);
    await s.timers.fire(CUT_AFTER_MS);
    // Still paused: a page that answered the close would need no cut.
    expect(cut).toHaveBeenCalledTimes(1);
    t.ws.resume();
    await t.closed;
  });

  it("puts neither the run, what is typed nor what tmux says in the log or a file", async () => {
    const s = await serving();
    s.tmux.answers["new-session"] = () => ({ code: 1, stderr: "TMUX-MARKER" });
    const run = s.start();
    const t = await s.socket(run);
    t.ws.send(SIZE);
    expect(await t.closed).toBe(1008);
    expect(t.texts).toEqual([{ error: "Klyro could not start the sign-in in tmux" }]);
    const files = (await readdir(s.paths.stateDir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    const texts = await Promise.all(files.map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")));
    for (const secret of [run, "MARKER"]) expect([...texts, ...s.logged, JSON.stringify(t.texts)].join("\n")).not.toContain(secret);
  });

  it("is never served over Tailscale, with remote.full on too", async () => {
    const s = await serving({ signIn: true });
    const run = s.start();
    const name = "mac.example.ts.net";
    const remote = await startRemoteServer({
      ...s.identity, clock: s.clock, terminal: s.terminal, port: 0, host: name, httpsPort: 443, login: "owner@example.com",
      whois: async () => ({ login: "owner@example.com", tagged: false }), isTailnet: () => true, full: s.server.fullRemote,
      inbox: {}, views: {}, settings: {}, remoteKeys: new RemoteKeyStore(join(s.paths.stateDir, "remote-keys.json"), s.clock), enrollment: s.identity.identityCodes,
    } as unknown as Parameters<typeof startRemoteServer>[0]);
    onTestFinished(() => remote.close());
    const headers = { Host: name, Origin: `https://${name}`, "X-Forwarded-For": "100.64.0.9", "Tailscale-User-Login": "owner@example.com" };
    await expect(connect(remote.port, run, headers)).rejects.toMatchObject({ status: 404 });
    expect(s.started()).toBe(0);
  });
});

describe("a server that starts", () => {
  it("ends the sign-ins of an earlier one before its socket answers, and none when its port is taken", async () => {
    const s = await serving();
    await settle();
    expect(s.tmux.of("kill-server")).toHaveLength(1);
    const second = runtimeSignIns({ env: {}, paths: s.paths, run: s.tmux.run, clock: s.clock }, {});
    await expect(startInboxServer({ ...s.serverDeps, signIns: second, port: s.server.port })).rejects.toThrow("EADDRINUSE");
    expect(s.tmux.of("kill-server")).toHaveLength(1);
  });

  it.each([[{ code: 1, stdout: "", stderr: "" }], [{ code: 127, stdout: "", stderr: "tmux: not found" }]])("serves with tmux answering %o", async (answer) => {
    const paths = await tempPaths();
    for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
    await writeFile(paths.configFile, "{}");
    const servers: string[][] = [];
    let out = "";
    let ran = false;
    const program = buildProgram({
      env: {}, paths, clock: new FakeClock(),
      run: async (name, args) => {
        if (name === "tmux" && args.includes("kill-server")) servers.push([...args]);
        return answer;
      },
      out: (text) => void (out += text), fail: () => {}, interactive: async () => 0, stdin: async () => "",
      untilStopped: async () => {
        expect(out).toContain("Serving Klyro's web app at http://localhost:");
        ran = true;
      },
    });
    await program.parseAsync(["node", "klyro", "inbox", "serve", "--port", "0"]);
    expect([ran, servers[0]]).toEqual([true, ["-L", "klyro-sign-in", "-f", "/dev/null", "kill-server"]]);
  });
});
