import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdir, writeFile } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import WebSocket from "ws";
import { identityCodes, sessionTerminals } from "../src/context.js";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { EnrollmentStore, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import type { RunOptions } from "../src/exec.js";
import { IdentityStore } from "../src/identity/store.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { ControlAttachment, ControlParser, type ControlProcess, type ControlSpawn, unescapeOutput } from "../src/sessions/tmux-control.js";
import { SettingsService } from "../src/settings.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { buildOpenApi } from "../src/web/api.js";
import { type RunningRemoteServer, startRemoteServer } from "../src/web/remote.js";
import { screenSchema } from "../src/web/schemas-terminal.js";
import { LiveFeed } from "../src/web/feed.js";
import { LOCAL_PAGE_CSP, refuseUpgrade, type RunningInboxServer, SECURITY_HEADERS, startInboxServer } from "../src/web/server.js";
import { HELLO_TIMEOUT_MS, MAX_INPUT_BYTES, MAX_TERMINALS, SessionTerminals, type SessionTerminalsDeps } from "../src/web/terminal.js";
import { watched } from "./serve-inbox.js";
import { WebViews } from "../src/web/views.js";
import type { Peer } from "../src/remote/tailscale.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const SESSION = "klyro-worker-o-r-2-abc123";

describe("tmux control-mode parser", () => {
  it("unescapes octal bytes and leaves the rest, UTF-8 included", () => {
    expect(unescapeOutput(Buffer.from("hi\\015\\012\\134x")).toString("latin1")).toBe("hi\r\n\\x");
    expect(unescapeOutput(Buffer.from("\\033[31mrot\\033[0m")).toString()).toBe("\x1b[31mrot\x1b[0m");
    expect(unescapeOutput(Buffer.from("ü ✓")).toString("utf8")).toBe("ü ✓");
    // Not an escape: fewer than three octal digits, or digits 8 and 9.
    expect(unescapeOutput(Buffer.from("a\\01")).toString()).toBe("a\\01");
    expect(unescapeOutput(Buffer.from("\\089")).toString()).toBe("\\089");
  });

  it("reads output of several panes, blocks, notifications and the exit, across chunk edges", () => {
    const parser = new ControlParser();
    const text =
      "%begin 1700000000 10 0\n%end 1700000000 10 0\n%session-changed $0 s\n" +
      "%output %0 one\\015\\012\n%output %12 other pane\n" +
      "%begin 1700000000 11 1\nline a\n%end 1700000000 99 1\n\x1b[1mbold\x1b[0m\n%end 1700000000 11 1\n" +
      "%begin 1700000000 12 1\nunknown command: nope\n%error 1700000000 12 1\n" +
      "%extended-output %0 15 : late\\012\n%exit server exited\n";
    const bytes = Buffer.from(text);
    const events = [];
    // One byte at a time: every line is split somewhere.
    for (let i = 0; i < bytes.length; i++) events.push(...parser.push(bytes.subarray(i, i + 1)));
    expect(events.map((e) => (e.kind === "output" ? { ...e, data: e.data.toString() } : e.kind === "block" ? { ...e, lines: e.lines.map(String) } : e))).toEqual([
      { kind: "block", fromClient: false, error: false, lines: [] },
      { kind: "notification", line: "%session-changed $0 s" },
      { kind: "output", pane: "%0", data: "one\r\n" },
      { kind: "output", pane: "%12", data: "other pane" },
      // An %end of another command inside a block is the block's content.
      { kind: "block", fromClient: true, error: false, lines: ["line a", "%end 1700000000 99 1", "\x1b[1mbold\x1b[0m"] },
      { kind: "block", fromClient: true, error: true, lines: ["unknown command: nope"] },
      { kind: "output", pane: "%0", data: "late\n" },
      { kind: "exit", reason: "server exited" },
    ]);
  });

  it("keeps a multi-byte character split between chunks whole", () => {
    const parser = new ControlParser();
    const bytes = Buffer.from("%output %1 ✓\n");
    const events = [...parser.push(bytes.subarray(0, 12)), ...parser.push(bytes.subarray(12))];
    expect(events).toHaveLength(1);
    expect(events[0]?.kind === "output" && events[0].data.toString("utf8")).toBe("✓");
  });
});

/**
 * Stands in for `tmux -C attach-session`: it answers each command line with
 * a %begin/%end block, as tmux does, after the attach's own block.
 */
class FakeTmux {
  readonly spawned: Array<{ program: string; args: readonly string[] }> = [];
  readonly lines: string[] = [];
  history = ["old 1", "old 2"];
  screen = ["\x1b[32m$\x1b[0m ls", "a  b", ""];
  failAttach: string | undefined;
  /** Never answers a command, as a hung tmux. */
  silent = false;
  /** Sent in the same chunk right after the cursor block's %end, as tmux may. */
  afterCursor = "";
  ended = 0;
  killed = 0;
  private data: (chunk: Buffer) => void = () => {};
  private exit: (code: number | null, stderr: string) => void = () => {};
  private n = 100;

  readonly spawn: ControlSpawn = (program, args) => {
    this.spawned.push({ program, args });
    // Its own, so that the end of one process is not told to the one started last.
    let data: (chunk: Buffer) => void = () => {};
    let exit: (code: number | null, stderr: string) => void = () => {};
    const proc: ControlProcess = {
      write: (line) => {
        this.lines.push(line);
        this.answer(line);
      },
      end: () => {
        this.ended++;
        if (this.silent) return;
        setImmediate(() => {
          data(Buffer.from("%exit\n"));
          exit(0, "");
        });
      },
      kill: () => {
        this.killed++;
      },
      onData: (listener) => {
        data = this.data = listener;
      },
      onExit: (listener) => {
        exit = this.exit = listener;
      },
    };
    setImmediate(() => {
      if (this.failAttach !== undefined) return this.exit(1, this.failAttach);
      this.send("%begin 1 1 0\n%end 1 1 0\n%session-changed $1 s\n");
    });
    return proc;
  };

  send(text: string): void {
    this.data(Buffer.from(text));
  }

  /** The bytes of one %output line for pane %3. */
  output(text: string, pane = "%3"): void {
    const escaped = [...Buffer.from(text)].map((b) => (b < 32 || b === 92 ? Buffer.from(`\\${b.toString(8).padStart(3, "0")}`) : Buffer.from([b])));
    this.data(Buffer.concat([Buffer.from(`%output ${pane} `), ...escaped, Buffer.from("\n")]));
  }

  private answer(line: string): void {
    if (this.silent) return;
    const n = ++this.n;
    let body: string[] = [];
    let after = "";
    if (line.startsWith("display-message") && line.includes("pane_id")) body = [`%3 ${this.history.length}`];
    else if (line.startsWith("display-message")) {
      body = [`4 1 ${this.screen.length}`];
      after = this.afterCursor;
    } else if (line.startsWith("capture-pane") && line.includes("-E -1")) body = this.history;
    else if (line.startsWith("capture-pane")) body = this.screen;
    setImmediate(() => this.send(`%begin 2 ${n} 1\n${body.map((b) => `${b}\n`).join("")}%end 2 ${n} 1\n${after}`));
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("control attachment", () => {
  it("attaches to the named session only, sized to the browser, and starts with history, screen and cursor", async () => {
    const tmux = new FakeTmux();
    const a = new ControlAttachment({ spawn: tmux.spawn, env: {}, session: SESSION, cols: 120, rows: 3 });
    const snapshot = (await a.ready).toString();
    expect(tmux.spawned).toEqual([{ program: "tmux", args: ["-L", "klyro", "-C", "attach-session", "-t", `=${SESSION}`] }]);
    expect(tmux.lines).toEqual([
      "refresh-client -C 120x3",
      `display-message -p -t '=${SESSION}:' '#{pane_id} #{history_size}'`,
      // Sent together, the cursor read right after the screen.
      "capture-pane -p -e -J -S -2000 -E -1 -t %3",
      "capture-pane -p -e -t %3",
      "display-message -p -t %3 '#{cursor_x} #{cursor_y} #{pane_height}'",
    ]);
    expect(snapshot).toBe("\x1b[H\x1b[2Jold 1\r\nold 2\r\n\x1b[32m$\x1b[0m ls\r\na  b\r\n\x1b[2;5H");
    a.close();
  });

  it("hands on the pane's output after the snapshot, never another pane's, and types and resizes through the control channel", async () => {
    const tmux = new FakeTmux();
    tmux.history = [];
    const a = new ControlAttachment({ spawn: tmux.spawn, env: {}, session: SESSION, cols: 80, rows: 24 });
    // Before the capture: already in the snapshot, so dropped.
    tmux.output("before");
    await a.ready;
    expect(tmux.lines.some((l) => l.includes("-E -1"))).toBe(false); // no history to read
    tmux.output("queued\r\n");
    const seen: string[] = [];
    a.onOutput((d) => seen.push(d.toString()));
    tmux.output("live ✓");
    tmux.output("not ours", "%4");
    expect(seen).toEqual(["queued\r\n", "live ✓"]);

    a.input(Buffer.from("ls\r"));
    a.input(Buffer.alloc(300, 0x61));
    a.resize(100, 30);
    const sent = tmux.lines.slice(-4);
    expect(sent[0]).toBe("send-keys -t %3 -H 6c 73 0d");
    expect(sent[1]).toBe(`send-keys -t %3 -H ${Array(256).fill("61").join(" ")}`);
    expect(sent[2]).toBe(`send-keys -t %3 -H ${Array(44).fill("61").join(" ")}`);
    expect(sent[3]).toBe("refresh-client -C 100x30");

    const exited: string[] = [];
    a.onExit((r) => exited.push(r));
    a.close();
    await tick();
    expect(tmux.ended).toBe(1);
    expect(exited).toHaveLength(1);
  });

  it("keeps output that comes in the same chunk right after the capture's last block", async () => {
    const tmux = new FakeTmux();
    tmux.afterCursor = "%output %3 AFTER\\015\\012\n";
    const a = new ControlAttachment({ spawn: tmux.spawn, env: {}, session: SESSION, cols: 80, rows: 3 });
    await a.ready;
    const seen: string[] = [];
    a.onOutput((d) => seen.push(d.toString()));
    expect(seen).toEqual(["AFTER\r\n"]);
    a.close();
  });

  it("fails ready when tmux does not answer in time, and kills a client that does not exit after the detach", async () => {
    const tmux = new FakeTmux();
    tmux.silent = true;
    const timers: Array<{ ms: number; fn: () => void }> = [];
    const after = (ms: number, fn: () => void) => {
      const timer = { ms, fn };
      timers.push(timer);
      return () => {
        if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1);
      };
    };
    const a = new ControlAttachment({ spawn: tmux.spawn, env: {}, session: SESSION, cols: 80, rows: 24, after });
    expect(timers.map((t) => t.ms)).toEqual([10_000]);
    timers.shift()?.fn();
    await expect(a.ready).rejects.toThrow("tmux did not answer within 10 seconds");
    expect(tmux.ended).toBe(1);
    expect(tmux.killed).toBe(0);
    expect(timers.map((t) => t.ms)).toEqual([2_000]);
    timers.shift()?.fn();
    expect(tmux.killed).toBe(1);
  });

  it("refuses a name that is not a session name, and fails ready when tmux cannot attach", async () => {
    const tmux = new FakeTmux();
    expect(() => new ControlAttachment({ spawn: tmux.spawn, env: {}, session: "x; kill-server", cols: 1, rows: 1 })).toThrow(/not a session name/);
    expect(tmux.spawned).toHaveLength(0);
    tmux.failAttach = "can't find session: =gone";
    const a = new ControlAttachment({ spawn: tmux.spawn, env: {}, session: "gone", cols: 10, rows: 10 });
    await expect(a.ready).rejects.toThrow("can't find session: =gone");
  });
});

// ---- the servers ----

const inboxServers: RunningInboxServer[] = [];
const remoteServers: RunningRemoteServer[] = [];
afterEach(async () => {
  for (const s of inboxServers.splice(0)) await s.close();
  for (const s of remoteServers.splice(0)) await s.close();
});

type SetupOptions = Partial<Pick<SessionTerminalsDeps, "maxBuffered" | "log" | "registry" | "signInOn" | "authorize">> & { readonly openSignIn?: () => Promise<boolean> };

async function setup(options: SetupOptions = {}) {
  const dir = await tempDir();
  const clock = new FakeClock();
  const tracks = new TrackRegistry(join(dir, "tracks.json"));
  await tracks.add(parseTicketRef("o/r#1"), new Date(0));
  const sessions = new SessionRegistry(join(dir, "sessions.json"));
  await sessions.put({ name: SESSION, role: "worker", ref: "o/r#2", cwd: dir, startedAt: "2026-12-10T10:00:00.000Z" });
  const runs: Array<{ program: string; args: readonly string[]; options?: RunOptions }> = [];
  const tmux = new FakeTmux();
  const timers: Array<() => void> = [];
  const delays: number[] = [];
  // Off unless a test says, as the servers below have it; what is open is then never held against a session.
  const signInConfig = { signInOn: options.openSignIn ?? (async () => false) };
  /** The store what is open is held against. */
  const watching = new IdentityStore(dir, clock);
  const open = watched({ identity: watching, signInConfig, clock });
  const terminal = new SessionTerminals({
    openSessions: open.openSessions,
    registry: options.registry ?? sessions,
    signInOn: options.signInOn ?? (async () => false),
    authorize:
      options.authorize ??
      (async () => {
        throw new Error("no terminal here is gated");
      }),
    run: async (program, args, options) => {
      runs.push({ program, args, ...(options !== undefined ? { options } : {}) });
      return { code: 0, stdout: args.includes("-e") ? "\x1b[1m$\x1b[0m\n" : "$\n", stderr: "" };
    },
    env: { PATH: "/bin", TMUX: "/tmp/owner", CLAUDECODE: "1" },
    clock,
    spawn: tmux.spawn,
    after: (ms, fn) => {
      delays.push(ms);
      timers.push(fn);
      return () => {
        if (timers.includes(fn)) timers.splice(timers.indexOf(fn), 1);
      };
    },
    ...(options.maxBuffered !== undefined ? { maxBuffered: options.maxBuffered } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const remoteKeys = new RemoteKeyStore(join(dir, "remote-keys.json"), clock);
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
    passkeys,
    remoteKeys,
    registry: tracks,
    events: new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} }),
    blindPick: async () => ({ state: "failed", error: "off" }),
    url: "http://localhost/inbox",
    now: () => clock.now(),
  });
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({ timeZone: "UTC" }));
  const settings = new SettingsService({ configFile, registry: tracks, logFile: join(dir, "settings.log"), clock });
  const views = new WebViews({
    registry: tracks,
    tracks: async () => {
      throw new Error("not signed in");
    },
    sessions: async () => ({ list: async () => [] }),
    store: inbox.store,
    settled: async () => false,
    events: new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} }),
    doctor: async () => [],
    config: async () => ({}) as never,
    settings,
    clock,
  });
  const uiDir = join(dir, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html>app");
  return { dir, clock, terminal, tmux, runs, timers, delays, inbox, passkeys, remoteKeys, settings, views, uiDir, open, watching };
}

/** The localhost server's sign-in wiring, with sign-in off. */
function signInOff(dir: string, clock: FakeClock) {
  return {
    identity: new IdentityStore(dir, clock),
    identityCodes: new EnrollmentStore(join(dir, "identity", "enroll.json"), clock),
    signInConfig: { signInOn: async () => false },
  };
}

async function local(options: SetupOptions = {}) {
  const s = await setup(options);
  const server = await startInboxServer({ ...signInOff(s.dir, s.clock), openSessions: s.open.openSessions, inbox: s.inbox, passkeys: s.passkeys, clock: s.clock, port: 0, views: s.views, settings: s.settings, uiDir: s.uiDir, terminal: s.terminal });
  inboxServers.push(server);
  const origin = `http://localhost:${server.port}`;
  return { ...s, server, origin };
}

interface Opened {
  readonly ws: WebSocket;
  readonly messages: Array<{ binary: boolean; text: string }>;
  readonly closed: Promise<number>;
  next(count: number): Promise<void>;
}

/** Opens a terminal socket; rejects with the HTTP status when the upgrade is refused. */
function open(port: number, path: string, headers: Record<string, string>): Promise<Opened> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    const messages: Array<{ binary: boolean; text: string }> = [];
    const waiters: Array<() => void> = [];
    ws.on("message", (data, binary) => {
      messages.push({ binary, text: Buffer.from(data as Buffer).toString() });
      for (const w of waiters.splice(0)) w();
    });
    const closed = new Promise<number>((done) => ws.on("close", (code) => done(code)));
    ws.on("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c));
      res.on("end", () => reject(Object.assign(new Error(`refused ${res.statusCode}: ${body}`), { status: res.statusCode, body })));
    });
    ws.on("error", (error) => reject(error));
    ws.on("open", () =>
      resolve({
        ws,
        messages,
        closed,
        next: async (count) => {
          while (messages.length < count) await new Promise<void>((r) => waiters.push(r));
        },
      }),
    );
  });
}

describe("web terminal socket", () => {
  it("streams a registered session to the localhost page and types its keys into it", async () => {
    const { server, origin, tmux } = await local();
    const t = await open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { Host: `localhost:${server.port}`, Origin: origin });
    t.ws.send(JSON.stringify({ cols: 90, rows: 3 }));
    await t.next(1);
    expect(t.messages[0]?.binary).toBe(true);
    expect(t.messages[0]?.text).toContain("old 2\r\n\x1b[32m$\x1b[0m ls");
    expect(tmux.spawned[0]?.args).toEqual(["-L", "klyro", "-C", "attach-session", "-t", `=${SESSION}`]);
    tmux.output("hello\r\n");
    await t.next(2);
    expect(t.messages[1]).toEqual({ binary: true, text: "hello\r\n" });

    t.ws.send(Buffer.from("y\r"), { binary: true });
    t.ws.send(JSON.stringify({ cols: 100, rows: 40 }));
    while (!tmux.lines.includes("refresh-client -C 100x40")) await tick();
    expect(tmux.lines).toContain("send-keys -t %3 -H 79 0d");

    // Closing the page detaches; the session keeps running.
    t.ws.close();
    while (tmux.ended === 0) await tick();
    expect(tmux.lines.some((l) => l.startsWith("kill"))).toBe(false);
  });

  it("refuses an upgrade without the page's own Origin, as another name, or for another path", async () => {
    const { server, origin, tmux } = await local();
    const path = `/api/v1/sessions/${SESSION}/terminal`;
    const host = `localhost:${server.port}`;
    await expect(open(server.port, path, { Host: host })).rejects.toMatchObject({ status: 403 });
    await expect(open(server.port, path, { Host: host, Origin: "http://evil.example" })).rejects.toMatchObject({ status: 403 });
    await expect(open(server.port, path, { Host: host, Origin: `http://localhost:${server.port + 1}` })).rejects.toMatchObject({ status: 403 });
    await expect(open(server.port, path, { Host: host, Origin: `https://localhost:${server.port}` })).rejects.toMatchObject({ status: 403 });
    // DNS rebinding: another name pointed at this machine, with its own page as Origin.
    await expect(open(server.port, path, { Host: `evil.example:${server.port}`, Origin: `http://evil.example:${server.port}` })).rejects.toMatchObject({ status: 421 });
    await expect(open(server.port, path, { Host: `[::1]:${server.port}`, Origin: `http://[::1]:${server.port}` })).rejects.toMatchObject({ status: 421 });
    await expect(open(server.port, "/api/v1/events", { Host: host, Origin: origin })).rejects.toMatchObject({ status: 404 });
    await expect(open(server.port, "/api/v1/sessions/..%2f/terminal", { Host: host, Origin: origin })).rejects.toMatchObject({ status: 404 });
    await expect(open(server.port, "/api/v1/sessions/Has%20Space/terminal", { Host: host, Origin: origin })).rejects.toMatchObject({ status: 404 });
    expect(tmux.spawned).toHaveLength(0);
    // 127.0.0.1 works as its own origin.
    const t = await open(server.port, path, { Host: `127.0.0.1:${server.port}`, Origin: `http://127.0.0.1:${server.port}` });
    t.ws.close();
  });

  it("attaches only to a session in Klyro's registry, never to another tmux target", async () => {
    const { server, origin, tmux } = await local();
    for (const name of ["klyro-unknown", "owner-own-session"]) {
      const t = await open(server.port, `/api/v1/sessions/${name}/terminal`, { Host: `localhost:${server.port}`, Origin: origin });
      t.ws.send(JSON.stringify({ cols: 80, rows: 24 }));
      expect(await t.closed).toBe(4404);
      expect(JSON.parse(t.messages[0]?.text ?? "{}")).toEqual({ error: `no Klyro session named ${name}` });
    }
    expect(tmux.spawned).toHaveLength(0);
  });

  it("closes with an error when the first message is not a size, or does not come in time", async () => {
    const { server, origin, tmux, timers } = await local();
    const headers = { Host: `localhost:${server.port}`, Origin: origin };
    const path = `/api/v1/sessions/${SESSION}/terminal`;
    for (const first of ["hello", JSON.stringify({ cols: 0, rows: 10 }), JSON.stringify({ cols: 80, rows: 1001 }), JSON.stringify({ cols: 80, rows: 24, x: 1 })]) {
      const t = await open(server.port, path, headers);
      t.ws.send(first);
      expect(await t.closed).toBe(1008);
      expect(JSON.parse(t.messages[0]?.text ?? "{}").error).toMatch(/terminal's size/);
    }
    const t = await open(server.port, path, headers);
    while (timers.length === 0) await tick();
    timers[0]?.();
    expect(await t.closed).toBe(1011);
    expect(JSON.parse(t.messages[0]?.text ?? "{}").error).toMatch(/did not come within 10 seconds/);
    expect(tmux.spawned).toHaveLength(0);
  });

  it("says why when tmux cannot attach", async () => {
    const { server, origin, tmux } = await local();
    tmux.failAttach = "can't find session";
    const t = await open(server.port, `/api/sessions/${SESSION}/terminal`, { Host: `localhost:${server.port}`, Origin: origin });
    t.ws.send(JSON.stringify({ cols: 80, rows: 24 }));
    expect(await t.closed).toBe(1011);
    expect(JSON.parse(t.messages[0]?.text ?? "{}").error).toContain("can't find session");
  });

  it("opens at most 16 terminals, even when upgrades come at once, and frees a slot when one closes", async () => {
    const { server, origin } = await local();
    const headers = { Host: `localhost:${server.port}`, Origin: origin };
    const path = `/api/v1/sessions/${SESSION}/terminal`;
    const results = await Promise.allSettled(Array.from({ length: MAX_TERMINALS + 1 }, () => open(server.port, path, headers)));
    const opened = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const refused = results.flatMap((r) => (r.status === "rejected" ? [r.reason as { status?: number }] : []));
    expect(opened).toHaveLength(MAX_TERMINALS);
    expect(refused.map((r) => r.status)).toEqual([503]);
    opened[0]?.ws.close();
    await opened[0]?.closed;
    let again: Opened | undefined;
    for (let i = 0; i < 50 && again === undefined; i++) again = await open(server.port, path, headers).catch(async () => (await tick(), undefined));
    expect(again).toBeDefined();
    for (const t of [...opened, again]) t?.ws.close();
  });

  it("closes a socket that sends more than 1 MiB at once", async () => {
    const { server, origin, tmux } = await local();
    const t = await open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { Host: `localhost:${server.port}`, Origin: origin });
    t.ws.send(JSON.stringify({ cols: 80, rows: 24 }));
    await t.next(1);
    t.ws.send(Buffer.alloc(MAX_INPUT_BYTES + 1, 0x61), { binary: true });
    expect(await t.closed).toBe(1009);
    expect(tmux.lines.some((l) => l.startsWith("send-keys"))).toBe(false);
  });

  it("closes a page that leaves too much output unread", async () => {
    const { server, origin, tmux } = await local({ maxBuffered: -1 });
    const t = await open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { Host: `localhost:${server.port}`, Origin: origin });
    t.ws.send(JSON.stringify({ cols: 80, rows: 24 }));
    await t.next(1);
    tmux.output("more");
    expect(await t.closed).toBe(1011);
    expect(JSON.parse(t.messages[1]?.text ?? "{}").error).toMatch(/does not keep up/);
  });

  it("refuses an upgrade that does not come from this machine", async () => {
    const { terminal } = await setup();
    const socket = new PassThrough();
    let written = "";
    socket.on("data", (c: Buffer) => (written += c.toString()));
    const req = {
      socket: { remoteAddress: "192.168.1.5" },
      url: `/api/v1/sessions/${SESSION}/terminal`,
      headers: { host: "localhost:6767", origin: "http://localhost:6767", upgrade: "websocket" },
    } as unknown as IncomingMessage;
    await terminal.upgrade(req, socket, Buffer.alloc(0), 6767);
    await tick();
    expect(written).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
    expect(written).toContain("only this machine may open a terminal");
  });

  it("logs why an upgrade failed before the server drops the connection", async () => {
    const lines: string[] = [];
    const { terminal } = await setup({ log: (line) => lines.push(line) });
    (terminal as unknown as { sockets: { handleUpgrade: () => void } }).sockets.handleUpgrade = () => {
      throw new Error("bad handshake");
    };
    const req = {
      socket: { remoteAddress: "127.0.0.1" },
      url: `/api/v1/sessions/${SESSION}/terminal`,
      headers: { host: "localhost:6767", origin: "http://localhost:6767", upgrade: "websocket" },
    } as unknown as IncomingMessage;
    await expect(terminal.upgrade(req, new PassThrough(), Buffer.alloc(0), 6767)).rejects.toThrow("bad handshake");
    expect(lines).toEqual([`terminal for ${SESSION} could not open: bad handshake`]);
  });

  it("answers a plain GET of the terminal with 426, and serves the /sessions page", async () => {
    const { origin } = await local();
    const plain = await fetch(`${origin}/api/v1/sessions/${SESSION}/terminal`, { headers: { "X-Klyro": "1" } });
    expect(plain.status).toBe(426);
    const page = await fetch(`${origin}/sessions`);
    expect(page.status).toBe(200);
    // Only the pages with a terminal allow the inline styles xterm.js writes; other pages and the API stay strict.
    expect(page.headers.get("content-security-policy")).toBe(LOCAL_PAGE_CSP);
    for (const other of ["/inbox", "/board", "/system", "/settings"]) {
      const strict = await fetch(`${origin}${other}`);
      expect(strict.status).toBe(200);
      expect(strict.headers.get("content-security-policy")).toBe(SECURITY_HEADERS["Content-Security-Policy"]);
    }
    expect(SECURITY_HEADERS["Content-Security-Policy"]).not.toContain("unsafe-inline");
    expect(LOCAL_PAGE_CSP).toContain("script-src 'self';");
    expect(plain.headers.get("content-security-policy")).toBe(SECURITY_HEADERS["Content-Security-Policy"]);
  });

  it("serves /runtime-sign-in with the policy of a terminal, and sends it to the Inbox without a runtime", async () => {
    const { origin } = await local();
    const signIn = await fetch(`${origin}/runtime-sign-in?runtime=x`);
    expect([signIn.status, signIn.headers.get("content-security-policy")]).toEqual([200, LOCAL_PAGE_CSP]);
    // With no runtime it shows the Inbox, at its own address and under the strict policy.
    for (const path of ["/runtime-sign-in", "/runtime-sign-in?runtime=", "/runtime-sign-in?sessions=1"]) {
      const inbox = await fetch(`${origin}${path}`, { redirect: "manual" });
      expect([inbox.status, inbox.headers.get("location"), inbox.headers.get("content-security-policy")], path).toEqual([302, "/inbox", SECURITY_HEADERS["Content-Security-Policy"]]);
    }
  });
});

const NOT_SIGNED_IN = { error: "not signed in, or no such session" };
const TOKEN = "fake-test-token";
const hello = (token?: string) => JSON.stringify({ cols: 80, rows: 24, ...(token !== undefined ? { token } : {}) });

/** Waits long enough for anything already resolved to have acted. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await tick();
}

/** The one refusal of a gated terminal: its text, then 1008. */
async function expectRefused(t: Opened): Promise<void> {
  expect(await t.closed).toBe(1008);
  expect(t.messages.map((m) => ({ binary: m.binary, body: JSON.parse(m.text) as unknown }))).toEqual([{ binary: false, body: NOT_SIGNED_IN }]);
}

/** An upgrade request on a stand-in socket, for what a real client cannot time. */
function upgradeRequest(): IncomingMessage {
  return {
    socket: { remoteAddress: "127.0.0.1" },
    url: `/api/v1/sessions/${SESSION}/terminal`,
    headers: { host: "localhost:6767", origin: "http://localhost:6767", upgrade: "websocket" },
  } as unknown as IncomingMessage;
}

const RESET = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });

/** The server's own socket of the next connection to `port`. */
function nextServerSocket(port: number): Promise<Socket> {
  return new Promise((resolve) => {
    const onSocket = (message: unknown) => {
      const { socket } = message as { socket: Socket };
      if (socket.localPort === port) resolve(socket);
    };
    subscribe("net.server.socket", onSocket);
    onTestFinished(() => void unsubscribe("net.server.socket", onSocket));
  });
}

/** Ends a server's socket with an error, and waits until it is closed. */
async function failSocket(socket: Socket): Promise<void> {
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  socket.destroy(RESET);
  await closed;
}

describe("a refused upgrade", () => {
  const upgradeWith = (change: { address?: string; headers?: Record<string, string> }) => async (socket: PassThrough) => {
    const { terminal } = await setup();
    const req = upgradeRequest();
    const changed = { ...req, socket: { remoteAddress: change.address ?? "127.0.0.1" }, headers: { ...req.headers, ...change.headers } } as unknown as IncomingMessage;
    return () => void terminal.upgrade(changed, socket, Buffer.alloc(0), 6767);
  };

  it.each<[string, (socket: PassThrough) => Promise<() => void>]>([
    ["another address", upgradeWith({ address: "192.168.1.5" })],
    ["another Host", upgradeWith({ headers: { host: "evil.example:6767" } })],
    ["another Origin", upgradeWith({ headers: { origin: "http://evil.example" } })],
    ["refuseUpgrade itself", async (socket) => () => refuseUpgrade(socket, 404, "not found")],
  ])("handles a connection error right after the refusal: %s", async (_what, prepare) => {
    const socket = new PassThrough();
    const refuse = await prepare(socket);
    refuse();
    expect(socket.writableEnded).toBe(true);
    expect(socket.listenerCount("error")).toBe(1);
    expect(() => socket.emit("error", RESET)).not.toThrow();
  });

  it("does nothing to a socket that is already destroyed", async () => {
    const socket = new PassThrough();
    const errors: unknown[] = [];
    socket.on("error", (error) => errors.push(error));
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.destroy();
    await closed;
    expect(() => refuseUpgrade(socket, 403, "refused")).not.toThrow();
    await settle();
    expect(errors).toEqual([]);
  });
});

describe("gated web terminal", () => {
  /** A localhost page with sign-in on, where only TOKEN is signed in unless `authorize` says otherwise. */
  async function gated(options: SetupOptions = {}) {
    const calls: Array<{ token: string; host: string }> = [];
    const authorize = options.authorize ?? (async (token: string) => token === TOKEN);
    const s = await local({
      signInOn: async () => true,
      ...options,
      authorize: (token, host) => {
        calls.push({ token, host });
        return authorize(token, host);
      },
    });
    const dial = (name = SESSION) => open(s.server.port, `/api/v1/sessions/${name}/terminal`, { Host: `localhost:${s.server.port}`, Origin: s.origin });
    return { ...s, calls, dial };
  }

  /** An `authorize` that waits for the test's answer. */
  function held() {
    let answer: (ok: boolean) => void = () => {};
    const pending = new Promise<boolean>((resolve) => (answer = resolve));
    return { authorize: () => pending, answer };
  }

  it("attaches once for a signed-in token, at the first message's size, and then works as an ungated one", async () => {
    const { dial, tmux, calls, server, timers, delays } = await gated();
    const t = await dial();
    t.ws.send(JSON.stringify({ cols: 90, rows: 3, token: TOKEN }));
    await t.next(1);
    expect(t.messages[0]?.text).toContain("old 2");
    expect(tmux.lines[0]).toBe("refresh-client -C 90x3");
    expect(delays[0]).toBe(HELLO_TIMEOUT_MS);
    t.ws.send(Buffer.from("y\r"), { binary: true });
    t.ws.send(JSON.stringify({ cols: 100, rows: 40, token: "another" }));
    while (!tmux.lines.includes("refresh-client -C 100x40")) await tick();
    expect(tmux.lines).toContain("send-keys -t %3 -H 79 0d");
    expect(tmux.spawned).toHaveLength(1);
    expect(calls).toEqual([{ token: TOKEN, host: `localhost:${server.port}` }]);
    // No timer is left to close a terminal that attached.
    for (const fire of [...timers]) fire();
    await settle();
    expect(t.ws.readyState).toBe(WebSocket.OPEN);
    t.ws.close();
  });

  it("refuses a first message with no token, or that does not parse, without asking authorize", async () => {
    const { dial, tmux, calls } = await gated();
    for (const first of [hello(), "hello", JSON.stringify({ cols: 0, rows: 24, token: TOKEN }), hello("x".repeat(201))]) {
      const t = await dial();
      t.ws.send(first);
      await expectRefused(t);
    }
    expect(calls).toEqual([]);
    expect(tmux.spawned).toHaveLength(0);
  });

  it("closes on a binary message first", async () => {
    const { dial, tmux, calls } = await gated();
    const t = await dial();
    t.ws.send(Buffer.from(hello(TOKEN)), { binary: true });
    t.ws.send(hello(TOKEN));
    expect(await t.closed).toBe(1008);
    await settle();
    expect(calls).toEqual([]);
    expect(tmux.spawned).toHaveLength(0);
  });

  it("refuses an unknown name as it refuses a wrong token, whatever the token", async () => {
    const { dial, tmux } = await gated();
    for (const [name, token] of [["klyro-unknown", "wrong"], ["klyro-unknown", TOKEN], [SESSION, "wrong"]] as const) {
      const t = await dial(name);
      t.ws.send(hello(token));
      await expectRefused(t);
    }
    expect(tmux.spawned).toHaveLength(0);
  });

  it.each([["an unknown name", "klyro-unknown"], ["a known session", SESSION]])("refuses %s that sends nothing after the timeout", async (_what, name) => {
    const { dial, tmux, timers } = await gated();
    const t = await dial(name);
    while (timers.length === 0) await tick();
    timers[0]?.();
    await expectRefused(t);
    expect(tmux.spawned).toHaveLength(0);
  });

  it.each([["text", false], ["binary", true]])("closes on a second %s message while the check is pending, and starts nothing when it then succeeds", async (_what, binary) => {
    const check = held();
    const { dial, tmux, calls } = await gated({ authorize: check.authorize });
    const t = await dial();
    t.ws.send(hello(TOKEN));
    t.ws.send(binary ? Buffer.from("y\r") : hello(TOKEN), { binary });
    expect(await t.closed).toBe(1008);
    check.answer(true);
    await settle();
    expect(calls).toHaveLength(1);
    expect(tmux.spawned).toHaveLength(0);
  });

  it("starts nothing for a client that left while the check was pending", async () => {
    const check = held();
    const { dial, tmux, calls, terminal } = await gated({ authorize: check.authorize });
    const t = await dial();
    t.ws.send(hello(TOKEN));
    while (calls.length === 0) await tick();
    t.ws.terminate();
    const { clients } = (terminal as unknown as { sockets: { clients: Set<unknown> } }).sockets;
    while (clients.size > 0) await tick();
    check.answer(true);
    await settle();
    expect(tmux.spawned).toHaveLength(0);
  });

  it("refuses when the check fails", async () => {
    const { dial, tmux } = await gated({ authorize: () => Promise.reject(new Error("disk")) });
    const t = await dial();
    t.ws.send(hello(TOKEN));
    await expectRefused(t);
    expect(tmux.spawned).toHaveLength(0);
  });

  it("refuses a check still pending at the timeout, and starts nothing when it then succeeds", async () => {
    const check = held();
    const { dial, tmux, timers, calls } = await gated({ authorize: check.authorize });
    const t = await dial();
    t.ws.send(hello(TOKEN));
    while (calls.length === 0) await tick();
    timers[0]?.();
    await expectRefused(t);
    check.answer(true);
    await settle();
    expect(tmux.spawned).toHaveLength(0);
  });

  it.each<[string, () => Promise<boolean>]>([
    ["rejects", () => Promise.reject(new Error("unreadable"))],
    [
      "throws",
      () => {
        throw new Error("unreadable");
      },
    ],
  ])("gates the terminal when signInOn %s", async (_what, signInOn) => {
    const { dial, tmux } = await gated({ signInOn });
    const t = await dial();
    t.ws.send(hello());
    await expectRefused(t);
    expect(tmux.spawned).toHaveLength(0);
  });

  it("takes no slot for a socket that died while signInOn was pending", async () => {
    let release: () => void = () => {};
    let asked = 0;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    const { dial, terminal } = await gated({
      signInOn: async () => {
        if (asked++ === 0) await waiting;
        return false;
      },
    });
    const dead = new PassThrough();
    const upgrade = terminal.upgrade(upgradeRequest(), dead, Buffer.alloc(0), 6767);
    const gone = new Promise((resolve) => dead.once("close", resolve));
    dead.destroy();
    await gone;
    release();
    await upgrade;
    const opened: Opened[] = [];
    for (let i = 0; i < MAX_TERMINALS; i++) opened.push(await dial());
    await expect(dial()).rejects.toMatchObject({ status: 503 });
    for (const t of opened) t.ws.close();
  });

  it("survives a connection reset while signInOn is pending, or the registry read on either listener", async () => {
    const never = new Promise<never>(() => {});
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });

    const asking = new PassThrough();
    const first = await setup({ signInOn: () => never });
    void first.terminal.upgrade(upgradeRequest(), asking, Buffer.alloc(0), 6767);
    await settle();
    expect(() => asking.emit("error", reset)).not.toThrow();

    let reads = 0;
    const second = await setup({
      registry: {
        get: () => {
          reads++;
          return never;
        },
      },
    });
    const near = new PassThrough();
    void second.terminal.upgrade(upgradeRequest(), near, Buffer.alloc(0), 6767);
    const far = new PassThrough();
    void second.terminal.attach(upgradeRequest(), far, Buffer.alloc(0), "https://mac.tail1234.ts.net", { gate: undefined });
    while (reads < 2) await tick();
    expect(() => near.emit("error", reset)).not.toThrow();
    expect(() => far.emit("error", reset)).not.toThrow();
  });

  it("not gated, ignores a token, refuses one over 200 characters as malformed, and closes an unknown name with 4404", async () => {
    const { dial, tmux, calls } = await gated({ signInOn: async () => false });
    const t = await dial();
    t.ws.send(hello("x".repeat(200)));
    await t.next(1);
    expect(t.messages[0]?.text).toContain("old 2");
    expect(tmux.spawned).toHaveLength(1);
    t.ws.close();
    const long = await dial();
    long.ws.send(hello("x".repeat(201)));
    expect(await long.closed).toBe(1008);
    expect(JSON.parse(long.messages[0]?.text ?? "{}").error).toMatch(/terminal's size/);
    expect(await (await dial("klyro-unknown")).closed).toBe(4404);
    expect(calls).toEqual([]);
    expect(tmux.spawned).toHaveLength(1);
  });

  describe("with the real sign-in sessions", () => {
    async function real() {
      const paths = await tempPaths();
      await mkdir(paths.stateDir, { recursive: true });
      const clock = new FakeClock();
      await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({ name: SESSION, role: "worker", ref: "o/r#2", cwd: paths.stateDir, startedAt: "2026-12-10T10:00:00.000Z" });
      const tmux = new FakeTmux();
      const { openSessions } = watched({ identity: new IdentityStore(paths.stateDir, clock), signInConfig: { signInOn: async () => true }, clock });
      const terminal = sessionTerminals(
        { env: {}, paths, clock, run: async () => ({ code: 0, stdout: "", stderr: "" }) },
        { signInOn: async () => true, openSessions, spawn: tmux.spawn, after: () => () => {} },
      );
      const s = await setup();
      const identity = new IdentityStore(paths.stateDir, clock);
      const server = await startInboxServer({
        inbox: s.inbox, passkeys: s.passkeys, clock, port: 0, views: s.views, settings: s.settings, uiDir: s.uiDir, terminal,
        openSessions,
        identity,
        identityCodes: identityCodes({ paths, clock }),
        signInConfig: { signInOn: async () => true },
      });
      inboxServers.push(server);
      expect(server.port).not.toBe(6767); // inbox.port's default
      const origin = `http://localhost:${server.port}`;
      const signer = new Signer({ passkeys: s.passkeys, clock, origin });
      const key = new SoftAuthenticator(origin);
      await signer.register(key.register(await signer.registrationOptions()) as never);
      const passkey = await s.passkeys.read();
      if (passkey === undefined) throw new Error("no passkey");
      const device = await identity.addDevice({ kind: "local-browser", label: "Safari", credentialId: passkey.id, publicKey: passkey.publicKey });
      const tokenFor = async (page: string) => (await identity.startSession(device.id, page)).token;
      const dial = (host = `localhost:${server.port}`) => open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { Host: host, Origin: `http://${host}` });
      /** Signs in on the page's own routes, as its sign-in screen does. */
      const signIn = async (): Promise<string> => {
        const post = async (path: string, body: unknown) => {
          const answer = await fetch(`${origin}/api/v1${path}`, { method: "POST", headers: { "X-Klyro": "1", Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
          expect(answer.status, path).toBe(200);
          return (await answer.json()) as Record<string, string>;
        };
        const options = await post("/signin/options", {});
        return (await post("/signin", { assertion: key.sign(options as { challenge: string }) })).token ?? "";
      };
      return { server, origin, tmux, tokenFor, dial, signIn };
    }

    it("attaches for this page's own token", async () => {
      const { origin, tmux, tokenFor, dial } = await real();
      const t = await dial();
      t.ws.send(hello(await tokenFor(origin)));
      await t.next(1);
      expect(t.messages[0]?.text).toContain("old 2");
      expect(tmux.spawned).toHaveLength(1);
      t.ws.close();
    });

    it("attaches for a token from /signin", async () => {
      const { tmux, dial, signIn } = await real();
      const token = await signIn();
      const t = await dial();
      t.ws.send(hello(token));
      await t.next(1);
      expect(t.messages[0]?.text).toContain("old 2");
      expect(tmux.spawned).toHaveLength(1);
      t.ws.close();
    });

    it("refuses a wrong token, another port's, and any token on 127.0.0.1", async () => {
      const { server, origin, tmux, tokenFor, dial } = await real();
      const own = await tokenFor(origin);
      const numeric = `127.0.0.1:${server.port}`;
      const attempts: Array<[string | undefined, string]> = [
        [undefined, TOKEN],
        [undefined, `${own.slice(0, -1)}${own.endsWith("A") ? "B" : "A"}`],
        [undefined, await tokenFor("http://localhost:6767")],
        [numeric, own],
        // Even one started for that very origin: sign-in belongs to localhost.
        [numeric, await tokenFor(`http://${numeric}`)],
      ];
      for (const [host, token] of attempts) {
        const t = await dial(host);
        t.ws.send(hello(token));
        await expectRefused(t);
      }
      expect(tmux.spawned).toHaveLength(0);
    });
  });
});

describe("session screen route", () => {
  it("reads the registered session's screen, with ANSI escapes only when asked", async () => {
    const { origin, runs } = await local();
    const plain = await fetch(`${origin}/api/v1/sessions/${SESSION}/screen`, { headers: { "X-Klyro": "1" } });
    expect(plain.status).toBe(200);
    const body = screenSchema.parse(await plain.json());
    expect(body).toEqual({ name: SESSION, screen: "$\n", ansi: false, at: "2026-12-10T12:00:00.000Z" });
    const ansi = screenSchema.parse(await (await fetch(`${origin}/api/v1/sessions/${SESSION}/screen?ansi=1`, { headers: { "X-Klyro": "1" } })).json());
    expect(ansi.screen).toBe("\x1b[1m$\x1b[0m\n");
    expect(runs.map((r) => r.args)).toEqual([
      ["-L", "klyro", "capture-pane", "-p", "-t", `=${SESSION}:`],
      ["-L", "klyro", "capture-pane", "-p", "-e", "-t", `=${SESSION}:`],
    ]);
    // The owner's own tmux and Claude Code's variables stay out, as for every Klyro tmux call.
    expect(runs[0]?.options?.env?.TMUX).toBeUndefined();
    expect(runs[0]?.options?.env?.CLAUDECODE).toBeUndefined();
    expect((await fetch(`${origin}/api/v1/sessions/klyro-unknown/screen`, { headers: { "X-Klyro": "1" } })).status).toBe(404);
    expect(runs).toHaveLength(2);
  });
});

describe("a web terminal and its sign-in session", () => {
  const PASSKEY = { credentialId: "fake-credential", publicKey: Buffer.from("a10326", "hex").toString("base64url") };
  const keys = (tmux: FakeTmux) => tmux.lines.filter((l) => l.startsWith("send-keys"));
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 2_000 && !done(); i++) await tick();
  };

  /** The localhost page with sign-in on, and a terminal open for a token of its own. */
  async function signedIn(options: { signIn?: () => Promise<boolean> } = {}) {
    const signInOn = options.signIn ?? (async () => true);
    let identity: IdentityStore | undefined;
    const s = await setup({ signInOn, openSignIn: signInOn, authorize: async (token, host) => (await identity?.check(token, `http://${host}`)) !== undefined });
    const store = new IdentityStore(s.dir, s.clock);
    identity = store;
    const feed = new LiveFeed({ store: { list: async () => [] }, registry: { list: async () => [] }, events: { read: async () => [] }, clock: s.clock, every: () => () => {} });
    const server = await startInboxServer({ feed, ...signInOff(s.dir, s.clock), signInConfig: { signInOn }, openSessions: s.open.openSessions, inbox: s.inbox, passkeys: s.passkeys, clock: s.clock, port: 0, views: s.views, settings: s.settings, uiDir: s.uiDir, terminal: s.terminal });
    inboxServers.push(server);
    const origin = `http://localhost:${server.port}`;
    const device = await store.addDevice({ kind: "local-browser", label: "Safari", ...PASSKEY });
    const token = async () => (await store.startSession(device.id, origin)).token;
    const dial = () => open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { Host: `localhost:${server.port}`, Origin: origin });
    const attach = async (withToken?: string) => {
      const t = await dial();
      t.ws.send(hello(withToken));
      await t.next(1);
      return t;
    };
    const post = (path: string, bearer: string) => fetch(`${origin}/api/v1${path}`, { method: "POST", headers: { "X-Klyro": "1", Origin: origin, "Content-Type": "application/json", Authorization: `Bearer ${bearer}` }, body: "{}" });
    return { ...s, origin: () => origin, port: server.port, store, device, token, dial, attach, post };
  }
  type Rig = Awaited<ReturnType<typeof signedIn>>;
  const causes: Array<[string, (s: Rig, token: string) => Promise<unknown>]> = [
    ["a sign-out by another process", (s, token) => s.store.endSession(token)],
    ["signing out everywhere", (s) => s.store.endAllSessions()],
    ["a revoke", (s) => s.store.revokeDevice(s.device.id)],
    ["the passkey's removal", (s) => s.store.removeForCredential(PASSKEY.credentialId)],
    ["a reset", (s) => s.store.reset()],
    ["12 hours without keys", async (s) => s.clock.advance(12 * 60 * 60_000)],
    ["a sessions file that does not parse", (s) => writeFile(join(s.dir, "identity", "sessions.json"), "{")],
    ["a devices file that does not parse", (s) => writeFile(join(s.dir, "identity", "devices.json"), "{")],
  ];

  it.each(causes)("closes it at the next look after %s, with a refused sign-in's code and text", async (_name, cause) => {
    const s = await signedIn();
    const token = await s.token();
    const t = await s.attach(token);
    await s.open.turn();
    expect(t.ws.readyState).toBe(WebSocket.OPEN);
    await cause(s, token);
    await s.open.turn();
    expect(await t.closed).toBe(1008);
    expect(JSON.parse(t.messages.at(-1)?.text ?? "{}")).toEqual({ error: "not signed in, or no such session" });
    expect(s.tmux.ended).toBe(1);
    expect(s.open.timers()).toEqual([]);
  });

  it("closes it at once after a sign-out on the page, and leaves another session's open", async () => {
    const s = await signedIn();
    const [mine, others] = [await s.token(), await s.token()];
    const t = await s.attach(mine);
    const other = await s.attach(others);
    expect((await s.post("/signout", mine)).status).toBe(200);
    expect(await t.closed).toBe(1008);
    expect(other.ws.readyState).toBe(WebSocket.OPEN);
    other.ws.close();
    await other.closed;
    await until(() => s.open.timers().length === 0);
    expect(s.open.timers()).toEqual([]);
  });

  it("lets go of tmux and the place, takes no key and is cut, whatever a client that ignores the close does", async () => {
    const s = await signedIn();
    const token = await s.token();
    const all: Opened[] = [];
    const accepted = nextServerSocket(s.port);
    for (let i = 0; i < MAX_TERMINALS; i++) all.push(await s.attach(token));
    const connection = await accepted;
    await expect(s.dial()).rejects.toMatchObject({ status: 503 });
    // It hears nothing, so it answers no close and goes on typing.
    const deaf = all[0]!;
    deaf.ws.pause();
    const before = s.timers.length;
    await s.store.endSession(token);
    await s.open.turn();
    expect(s.tmux.ended).toBe(MAX_TERMINALS);
    const next = await s.attach(await s.token());
    const typed = keys(s.tmux).length;
    deaf.ws.send(Buffer.from("rm\r"), { binary: true });
    deaf.ws.send(hello(token));
    for (let i = 0; i < 50; i++) await tick();
    expect(keys(s.tmux)).toHaveLength(typed);
    expect(s.tmux.spawned).toHaveLength(MAX_TERMINALS + 1);
    expect(s.delays).toContain(2_000);
    expect(s.timers.length).toBeGreaterThan(before);
    expect(connection.destroyed).toBe(false);
    for (const run of [...s.timers]) run();
    // The server cut it: the client has read nothing yet.
    expect(connection.destroyed).toBe(true);
    deaf.ws.resume();
    await deaf.closed;
    next.ws.close();
  });

  it("closes one opened with sign-in off once sign-in is on or nobody can say, but not one that sent a live token", async () => {
    for (const later of [async () => true, async () => Promise.reject(new Error("no"))]) {
      let signIn: () => Promise<boolean> = async () => false;
      const s = await signedIn({ signIn: () => signIn() });
      const none = await s.attach();
      const live = await s.attach(await s.token());
      await s.open.turn();
      expect(none.ws.readyState).toBe(WebSocket.OPEN);
      signIn = later;
      await s.open.turn();
      expect(await none.closed).toBe(1008);
      expect(live.ws.readyState).toBe(WebSocket.OPEN);
      live.ws.close();
    }
  });

  it("keeps the session with the keys typed, and not by staying open", async () => {
    const s = await signedIn();
    const token = await s.token();
    const t = await s.attach(token);
    const seen = async () => Date.parse((await s.store.live([{ token, origin: s.origin() }]))[0]?.lastSeenAt ?? "");
    for (let hour = 0; hour < 24; hour += 8) {
      s.clock.advance(8 * 60 * 60_000);
      await s.open.turn();
      const typed = keys(s.tmux).length;
      t.ws.send(Buffer.from("a"), { binary: true });
      await until(() => keys(s.tmux).length > typed);
      // The fake clock moves on when something sleeps on it, so within the minute, not at the same moment.
      while (!(s.clock.now() - (await seen()) < 60_000)) await tick();
    }
    expect(t.ws.readyState).toBe(WebSocket.OPEN);
    s.clock.advance(12 * 60 * 60_000);
    await s.open.turn();
    expect(await t.closed).toBe(1008);
  });

  it("reads each file once a look, and none for a key but for the one use a minute", async () => {
    const s = await signedIn();
    const reads: string[] = [];
    // The one place the store reads each file.
    const files = s.watching as unknown as Record<"readSessions" | "readDevices", () => Promise<unknown>>;
    for (const name of ["readSessions", "readDevices"] as const) {
      const read = files[name].bind(s.watching);
      files[name] = () => (reads.push(name), read());
    }
    const check = s.watching.check.bind(s.watching);
    let used: Promise<unknown> = Promise.resolve();
    s.watching.check = (...args) => {
      reads.push("check");
      const answer = check(...args);
      used = answer;
      return answer;
    };
    const open_ = [await s.attach(await s.token()), await s.attach(await s.token()), await s.attach(await s.token())];
    const leave = new AbortController();
    for (let i = 0; i < 2; i++) {
      const stream = await fetch(`${s.origin()}/api/v1/events`, { headers: { "X-Klyro": "1", Authorization: `Bearer ${await s.token()}` }, signal: leave.signal });
      expect(stream.status).toBe(200);
    }
    expect(s.open.openSessions.size).toBe(5);
    expect(s.open.timers()).toHaveLength(1);
    await s.open.openSessions.look();
    reads.length = 0;
    await s.open.openSessions.look();
    expect(reads).toEqual(["readSessions", "readDevices"]);
    reads.length = 0;
    s.clock.advance(60_000);
    for (let i = 0; i < 100; i++) {
      open_[0]?.ws.send(Buffer.from("a"), { binary: true });
      s.clock.advance(500);
    }
    await until(() => keys(s.tmux).length === 100);
    expect(keys(s.tmux)).toHaveLength(100);
    await used;
    // The use reads each file to check the session, and the sessions once more under the lock to write it.
    expect(reads).toEqual(["check", "readSessions", "readDevices", "readSessions"]);
    leave.abort();
    for (const t of open_) t.ws.close();
    await Promise.all(open_.map((t) => t.closed));
  });
});

describe("web terminal over Tailscale", () => {
  const HOST = "mac.tail1234.ts.net";
  async function remote(options: { full?: boolean; peer?: Peer; whois?: () => Promise<Peer>; log?: (line: string) => void; terminal?: SetupOptions; signInOn?: () => Promise<boolean> } = {}) {
    const s = await setup(options.terminal);
    // With remote.full on, the localhost server runs beside it and hands over its handlers of the local-only routes.
    let localServer: RunningInboxServer | undefined;
    if (options.full === true) {
      localServer = await startInboxServer({ ...signInOff(s.dir, s.clock), openSessions: s.open.openSessions, inbox: s.inbox, passkeys: s.passkeys, clock: s.clock, port: 0, views: s.views, settings: s.settings, uiDir: s.uiDir, terminal: s.terminal });
      inboxServers.push(localServer);
    }
    const httpsPort = options.full === true ? 8443 : 443;
    const server = await startRemoteServer({
      inbox: s.inbox,
      views: {
        now: async () => ({ at: "2026-12-10T12:00:00.000Z", needsYou: [], tracks: [], sessions: [], health: [] }),
        waiting: async () => ({ at: "2026-12-10T12:00:00.000Z", waiting: 0 }),
        summary: async () => ({ at: "2026-12-10T12:00:00.000Z", needsYou: [], slow: [], slowMore: 0, tracks: [] }),
        shipped: async () => ({ days: [], timeZone: "UTC", total: 0 }),
        trackNames: async () => ({ names: [{ ref: "o/r#1", name: "portal", set: false }] }),
        shippedDetails: async (pr) => ({ pr: pr ?? "", track: "o/r#1", mergedAt: "2026-12-10T11:00:00.000Z" }),
        settings: async () => ({}) as never,
        sessionRows: async () => ({ rows: [] }),
      },
      settings: s.settings,
      remoteKeys: s.remoteKeys,
      enrollment: new EnrollmentStore(join(s.dir, "remote-enroll.json"), s.clock),
      ...signInOff(s.dir, s.clock), openSessions: s.open.openSessions,
      ...(options.signInOn !== undefined ? { signInConfig: { signInOn: options.signInOn } } : {}),
      terminal: s.terminal,
      clock: s.clock,
      port: 0,
      host: HOST,
      httpsPort,
      login: "owner@example.com",
      whois: async () => (options.whois !== undefined ? options.whois() : (options.peer ?? { login: "owner@example.com", tagged: false })),
      isTailnet: () => true,
      uiDir: s.uiDir,
      ...(options.log !== undefined ? { log: options.log } : {}),
      ...(localServer !== undefined ? { full: localServer.fullRemote } : {}),
    });
    remoteServers.push(server);
    const headers = { Host: httpsPort === 443 ? HOST : `${HOST}:${httpsPort}`, "X-Forwarded-For": "100.64.0.9", "Tailscale-User-Login": "owner@example.com", "X-Klyro": "1" };
    const get = (path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: server.port, path, headers }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.end();
      });
    return { ...s, server, headers, get, localServer };
  }

  it("serves the screen read-only and refuses the terminal socket, with or without an upgrade", async () => {
    const { server, headers, get, tmux } = await remote();
    const screen = await get(`/api/v1/sessions/${SESSION}/screen`);
    expect(screen.status).toBe(200);
    expect(JSON.parse(screen.body).screen).toBe("$\n");
    expect((await get(`/api/v1/sessions/${SESSION}/terminal`)).status).toBe(403);
    await expect(open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { ...headers, Origin: `https://${HOST}` })).rejects.toMatchObject({ status: 403 });
    expect(tmux.spawned).toHaveLength(0);
    // The Tailscale page keeps the strict policy: it shows the screen as plain text, without xterm.js.
    const page = await new Promise<string | undefined>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: server.port, path: "/sessions", headers }, (res) => {
        res.resume();
        resolve(res.headers["content-security-policy"] as string | undefined);
      });
      req.on("error", reject);
      req.end();
    });
    expect(page).toBe(SECURITY_HEADERS["Content-Security-Policy"]);
    expect(page).not.toContain("unsafe-inline");
  });

  it("with remote.full, streams a registered session to the owner's own ts.net page", async () => {
    const { server, headers, tmux } = await remote({ full: true });
    const t = await open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { ...headers, Origin: `https://${HOST}:8443` });
    t.ws.send(JSON.stringify({ cols: 90, rows: 3 }));
    await t.next(1);
    expect(t.messages[0]?.text).toContain("old 2");
    expect(tmux.spawned[0]?.args).toEqual(["-L", "klyro", "-C", "attach-session", "-t", `=${SESSION}`]);
    t.ws.send(Buffer.from("y\r"), { binary: true });
    while (!tmux.lines.includes("send-keys -t %3 -H 79 0d")) await tick();
    t.ws.close();
  });

  it("with remote.full and sign-in on, takes only a token of this page from the address it was issued to", async () => {
    const rejects = async (): Promise<boolean> => Promise.reject(new Error("no"));
    for (const signInOn of [async () => true, rejects]) {
      // The localhost page's own check is never asked: it throws here.
      const { server, headers, tmux, dir, clock, remoteKeys, localServer } = await remote({ full: true, signInOn });
      const page = `https://${HOST}:8443`;
      const identity = new IdentityStore(dir, clock);
      const signer = new Signer({ remoteKeys, clock, origin: page });
      await signer.register(new SoftAuthenticator(page, HOST).register(await signer.registrationOptions()) as never, { label: "phone" });
      const [phone] = await remoteKeys.list();
      if (phone === undefined) throw new Error("no passkey");
      const device = await identity.addDevice({ kind: "remote-browser", label: phone.label, credentialId: phone.id, publicKey: phone.publicKey });
      const token = async (origin: string, peer?: string) => (await identity.startSession(device.id, origin, peer)).token;
      const dial = (address = "100.64.0.9") => open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { ...headers, "X-Forwarded-For": address, Origin: page });
      const own = await token(page, "100.64.0.9");
      const refused: Array<[string | undefined, string?]> = [
        [undefined],
        [TOKEN],
        [own, "100.64.0.10"],
        [await token(page, "100.64.0.10")],
        [await token(page)],
        [await token(`http://localhost:${localServer?.port}`)],
      ];
      for (const [bad, address] of refused) {
        const t = await dial(address);
        t.ws.send(hello(bad));
        await expectRefused(t);
      }
      expect(tmux.spawned).toHaveLength(0);
      const t = await dial();
      t.ws.send(hello(own));
      await t.next(1);
      expect(t.messages[0]?.text).toContain("old 2");
      expect(tmux.spawned).toHaveLength(1);
      t.ws.close();
    }
  });

  it("with remote.full, closes a terminal whose session ended, held to the address it was issued to", async () => {
    const page = `https://${HOST}:8443`;
    const causes: Array<(store: IdentityStore, token: string, dir: string, clock: FakeClock, device: string) => Promise<unknown>> = [
      (store, token) => store.endSession(token),
      (store) => store.endAllSessions(),
      (store) => store.removeForCredential("fake-credential"),
      (store) => store.reset(),
      (_store, _token, dir) => writeFile(join(dir, "identity", "sessions.json"), "{"),
      (_store, _token, dir) => writeFile(join(dir, "identity", "devices.json"), "{"),
      (store, _token, _dir, _clock, device) => store.revokeDevice(device),
      async (_store, _token, _dir, clock) => clock.advance(12 * 60 * 60_000),
    ];
    for (const cause of causes) {
      const s = await remote({ full: true, signInOn: async () => true, terminal: { openSignIn: async () => true } });
      const store = new IdentityStore(s.dir, s.clock);
      const device = await store.addDevice({ kind: "remote-browser", label: "phone", credentialId: "fake-credential", publicKey: Buffer.from("a10326", "hex").toString("base64url") });
      const { token } = await store.startSession(device.id, page, "100.64.0.9");
      const t = await open(s.server.port, `/api/v1/sessions/${SESSION}/terminal`, { ...s.headers, Origin: page });
      t.ws.send(hello(token));
      await t.next(1);
      await s.open.turn();
      expect(t.ws.readyState).toBe(WebSocket.OPEN);
      await cause(store, token, s.dir, s.clock, device.id);
      await s.open.turn();
      expect(await t.closed).toBe(1008);
      expect(s.tmux.ended).toBe(1);
      t.ws.close();
    }
  });

  it("with remote.full and sign-in off, needs no token", async () => {
    // The localhost page's sign-in does not decide here.
    const { server, headers, tmux } = await remote({ full: true, signInOn: async () => false, terminal: { signInOn: async () => true } });
    const t = await open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { ...headers, Origin: `https://${HOST}:8443` });
    t.ws.send(hello());
    await t.next(1);
    expect(tmux.spawned).toHaveLength(1);
    t.ws.close();
  });

  it("with remote.full, refuses an upgrade from another page, another login, a tagged node or another name, before any tmux client", async () => {
    const path = `/api/v1/sessions/${SESSION}/terminal`;
    const own = `https://${HOST}:8443`;
    const { server, headers, tmux } = await remote({ full: true });
    await expect(open(server.port, path, { ...headers, Origin: "https://evil.example" })).rejects.toMatchObject({ status: 403 });
    await expect(open(server.port, path, headers)).rejects.toMatchObject({ status: 403 });
    await expect(open(server.port, path, { ...headers, Origin: `http://localhost:${server.port}` })).rejects.toMatchObject({ status: 403 });
    await expect(open(server.port, path, { ...headers, Origin: own, "Tailscale-User-Login": "someone@else.com" })).rejects.toMatchObject({ status: 403 });
    await expect(open(server.port, path, { ...headers, Origin: own, Host: `evil.example:8443` })).rejects.toMatchObject({ status: 421 });
    expect(tmux.spawned).toHaveLength(0);
    const tagged = await remote({ full: true, peer: { login: "owner@example.com", tagged: true } });
    await expect(open(tagged.server.port, path, { ...tagged.headers, Origin: own })).rejects.toMatchObject({ status: 403 });
    const other = await remote({ full: true, peer: { login: "someone@else.com", tagged: false } });
    await expect(open(other.server.port, path, { ...other.headers, Origin: own })).rejects.toMatchObject({ status: 403 });
    expect([tagged.tmux.spawned, other.tmux.spawned]).toEqual([[], []]);
  });

  it("with remote.full, closing the listener ends its terminals and leaves the localhost page's open", async () => {
    const { server, headers, localServer } = await remote({ full: true });
    const path = `/api/v1/sessions/${SESSION}/terminal`;
    const far = await open(server.port, path, { ...headers, Origin: `https://${HOST}:8443` });
    const port = localServer?.port ?? 0;
    const near = await open(port, path, { Host: `localhost:${port}`, Origin: `http://localhost:${port}` });
    await server.close();
    remoteServers.splice(remoteServers.indexOf(server), 1);
    await far.closed;
    await tick();
    expect(near.ws.readyState).toBe(WebSocket.OPEN);
    near.ws.close();
  });

  it("with remote.full, ends an upgrade still waiting on whois when the listener closes", async () => {
    let asked = false;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { server, headers, tmux } = await remote({
      full: true,
      whois: async () => {
        asked = true;
        await held;
        return { login: "owner@example.com", tagged: false };
      },
    });
    const opening = open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { ...headers, Origin: `https://${HOST}:8443` }).then(
      (t) => t.ws.readyState,
      () => "refused",
    );
    while (!asked) await tick();
    await server.close();
    remoteServers.splice(remoteServers.indexOf(server), 1);
    release();
    expect(await opening).toBe("refused");
    expect(tmux.spawned).toHaveLength(0);
  });

  it.each([
    ["the owner's login", "owner@example.com"],
    ["another login", "someone@else.com"],
  ])("with remote.full, keeps serving when a connection fails during the identity check, which then answers with %s", async (_what, login) => {
    let checks = 0;
    let asked: () => void = () => {};
    let answer: (peer: Peer) => void = () => {};
    const wasAsked = new Promise<void>((resolve) => (asked = resolve));
    const answered = new Promise<Peer>((resolve) => (answer = resolve));
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const { server, headers, get } = await remote({
      full: true,
      log,
      terminal: { log },
      whois: async () => {
        if (checks++ > 0) return { login: "owner@example.com", tagged: false };
        asked();
        return answered;
      },
    });
    const dial = () => open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { ...headers, Origin: `https://${HOST}:8443` });
    const accepted = nextServerSocket(server.port);
    const ended = dial().then(
      () => "opened",
      () => "ended",
    );
    const socket = await accepted;
    await wasAsked;
    await failSocket(socket);
    expect(await ended).toBe("ended");
    answer({ login, tagged: false });
    expect((await get("/api/v1/now")).status).toBe(200);
    // The connection that ended holds no place.
    const opened: Opened[] = [];
    for (let i = 0; i < MAX_TERMINALS; i++) opened.push(await dial());
    expect(opened).toHaveLength(MAX_TERMINALS);
    expect(lines).toEqual([]);
    for (const t of opened) t.ws.close();
  });

  it("with remote.full, an error on an open terminal's connection closes it and its tmux client, and a new one opens", async () => {
    const { server, headers, tmux } = await remote({ full: true });
    const dial = () => open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { ...headers, Origin: `https://${HOST}:8443` });
    const accepted = nextServerSocket(server.port);
    const t = await dial();
    t.ws.send(JSON.stringify({ cols: 80, rows: 24 }));
    await t.next(1);
    await failSocket(await accepted);
    expect(await t.closed).toBe(1006);
    while (tmux.ended === 0) await tick();
    // The first client's exit comes one turn after its end.
    await tick();
    const again = await dial();
    again.ws.send(JSON.stringify({ cols: 80, rows: 24 }));
    await again.next(1);
    expect(again.messages[0]?.text).toContain("old 2");
    expect(tmux.spawned).toHaveLength(2);
    again.ws.close();
  });

  it("with remote.full, serves the whole app, and the Sessions page with the terminal's policy", async () => {
    const { server, headers, get } = await remote({ full: true });
    expect((await get("/board")).body).toBe("<!doctype html>app");
    expect((await get("/system?tab=health")).body).toBe("<!doctype html>app");
    const cspOf = (path: string) =>
      new Promise<string | undefined>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: server.port, path, headers }, (res) => {
          res.resume();
          resolve(res.headers["content-security-policy"] as string | undefined);
        });
        req.on("error", reject);
        req.end();
      });
    expect(await cspOf("/sessions")).toBe(LOCAL_PAGE_CSP);
    // Only the Sessions page gets the terminal's looser policy; every other page keeps the strict one.
    const health = await cspOf("/system?tab=health");
    expect(health).toBe(SECURITY_HEADERS["Content-Security-Policy"]);
    expect(health).not.toBe(LOCAL_PAGE_CSP);
  });

  it("documents the routes' remote rules in the OpenAPI document", () => {
    const doc = buildOpenApi() as { paths: Record<string, Record<string, Record<string, unknown>>> };
    const socket = doc.paths["/sessions/{name}/terminal"]?.get;
    expect(socket?.["x-klyro-remote"]).toBe("local-only");
    expect(Object.keys(socket?.responses as object)).toContain("101");
    expect(doc.paths["/sessions/{name}/screen"]?.get?.["x-klyro-remote"]).toBe("read");
  });
});
