import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { systemClock } from "../src/clock.js";
import { parseConfig } from "../src/config.js";
import { createEgressAuthority } from "../src/egress/authority.js";
import { EGRESS_USER, startEgressProxyTrusting } from "../src/egress/proxy.js";
import { EgressServer } from "../src/egress/serve.js";
import { egressFile } from "../src/egress/session-file.js";
import { parseTicketRef } from "../src/refs.js";
import { prepareShell } from "../src/runtimes/claude-code/shell.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionService } from "../src/sessions/service.js";
import { content, entry, failure, fakeSources, noSources, part, put, tokenOf } from "./egress-serve-fakes.js";
import { FakeClock, tempDir } from "./helpers.js";

// These bind a local port, which a worker's sandbox refuses (test/local-port-suites.json).

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: Server, port = 0): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

/** A target that sends back what it gets, and its entry on a list of hosts. */
async function target(): Promise<string> {
  return `127.0.0.1:${await listen(createServer((socket) => socket.pipe(socket)))}`;
}

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

/** Asks the proxy on `port` for a tunnel; the status of its answer, and the connection. */
async function tunnel(port: number, host: string, token: string): Promise<{ status: number; socket: Socket }> {
  const socket = connect(port, "127.0.0.1");
  cleanups.push(() => socket.destroy());
  socket.on("error", () => {});
  await once(socket, "connect");
  const answer = once(socket, "data") as Promise<[Buffer]>;
  const credentials = Buffer.from(`${EGRESS_USER}:${token}`).toString("base64");
  socket.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\nProxy-Authorization: Basic ${credentials}\r\n\r\n`);
  const [head] = await answer;
  return { status: Number(head.toString("latin1").split(" ")[1]), socket };
}

async function refusesConnections(port: number): Promise<boolean> {
  const socket = connect(port, "127.0.0.1");
  return new Promise((resolve) => {
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
  });
}

function serverOn(stateDir: string) {
  const lines: string[] = [];
  const clock = new FakeClock();
  const server = new EgressServer({ stateDir, clock, write: (text) => lines.push(text), sources: noSources() });
  cleanups.push(() => server.shutdown());
  return { server, lines, clock };
}

describe("klyro egress serve on real ports", () => {
  it("serves a new file's hosts, a changed file's on the same port, and ends an open tunnel with its file", async () => {
    const stateDir = await tempDir();
    const [first, second, port] = [await target(), await target(), await freePort()];
    const { server, lines } = serverOn(stateDir);
    await server.scan();
    await put(stateDir, "a", content("a", port, { hosts: [first] }));
    await server.scan();
    const open = await tunnel(port, first, tokenOf("a"));
    expect(open.status).toBe(200);
    expect((await tunnel(port, "other.test:443", tokenOf("a"))).status).toBe(403);
    expect((await tunnel(port, first, tokenOf("b"))).status).toBe(407);
    expect(lines).toEqual([`a: port ${port} opened\n`, "a: refused other.test:443: not-listed\n"]);

    const ended = once(open.socket, "close");
    await put(stateDir, "a", content("a", port, { hosts: [second] }));
    await server.scan();
    await ended;
    expect((await tunnel(port, first, tokenOf("a"))).status).toBe(403);
    const last = await tunnel(port, second, tokenOf("a"));
    expect(last.status).toBe(200);

    const gone = once(last.socket, "close");
    await rm(egressFile(stateDir, "a"));
    await server.scan();
    await gone;
    expect(await refusesConnections(port)).toBe(true);
  });

  it("opens every session's port again after a restart, with the same token", async () => {
    const stateDir = await tempDir();
    const host = await target();
    const ports = [await freePort(), await freePort()];
    for (const [i, name] of ["a", "b"].entries()) await put(stateDir, name, content(name, ports[i]!, { hosts: [host] }));
    for (let run = 0; run < 2; run++) {
      const { server } = serverOn(stateDir);
      await server.scan();
      for (const [i, name] of ["a", "b"].entries()) expect((await tunnel(ports[i]!, host, tokenOf(name))).status).toBe(200);
      await server.shutdown();
      for (const port of ports) expect(await refusesConnections(port)).toBe(true);
    }
  });

  it("logs a port another listener holds once, with no error code, and opens it after that closed", async () => {
    const stateDir = await tempDir();
    const holder = createServer();
    const port = await listen(holder);
    await put(stateDir, "a", content("a", port));
    const { server, lines, clock } = serverOn(stateDir);
    for (let i = 0; i < 10; i++) {
      await server.scan();
      clock.advance(10_000);
    }
    expect(lines).toEqual([`a: port ${port} failed to open: EADDRINUSE\n`]);
    holder.close();
    await once(holder, "close");
    await server.scan();
    expect(lines.slice(1)).toEqual([`a: port ${port} opened\n`]);
  });

  it("answers a worker's start, takes only that worker's token, and closes its port at the scan after its stop", async () => {
    const stateDir = await tempDir();
    const { server } = serverOn(stateDir);
    // The next scan comes while a start waits, as it does with the job running.
    const clock = Object.assign(new FakeClock(), { sleep: () => server.scan() });
    const live = new Set<string>();
    const svc = new SessionService({
      tmux: {
        newSession: async ({ name }) => void live.add(name),
        list: async () => [...live].map((name) => ({ name, alive: true, createdAt: "" })),
        send: async () => {},
        capture: async () => "",
        kill: async (name) => live.delete(name),
        attachCommand: () => [],
      },
      workspaces: { ensureWorktree: async () => ({ repoDir: "/r", path: "/w", branch: "klyro/1" }), removeWorktree: async () => {} },
      registry: new SessionRegistry(join(stateDir, "sessions.json")),
      config: parseConfig({ sessions: { network: { allow: [await target()], egressProxy: true } } }),
      stateDir,
      clock,
      sandbox: { configDir: "/cfg", support: async () => ({ ok: true, detail: "ok" }) },
    });
    const workers = [];
    for (const ref of ["o/r#1", "o/r#2"]) {
      const { record } = await svc.startWorker(parseTicketRef(ref));
      const { port, token, hosts } = JSON.parse(await readFile(egressFile(stateDir, record.name), "utf8")) as { port: number; token: string; hosts: string[] };
      workers.push({ name: record.name, port, token, host: hosts.at(-1)! });
    }
    const [first, second] = [workers[0]!, workers[1]!];
    expect((await tunnel(first.port, first.host, first.token)).status).toBe(200);
    // The second worker on the first one's port, with its own token.
    expect((await tunnel(first.port, first.host, second.token)).status).toBe(407);

    await svc.stop(first.name);
    await server.scan();
    expect(await refusesConnections(first.port)).toBe(true);
    expect((await tunnel(second.port, second.host, second.token)).status).toBe(200);
  });

  it("exits 0 within 5 seconds of SIGTERM with an open tunnel, and removes its lock", async () => {
    const root = await tempDir();
    const stateDir = join(root, "state");
    const [host, port] = [await target(), await freePort()];
    await put(stateDir, "a", content("a", port, { hosts: [host] }));
    const argv = ["--import", join(import.meta.dirname, "ts-transform.mjs"), join(import.meta.dirname, "..", "src", "bin.ts"), "egress", "serve"];
    const env = { PATH: process.env.PATH, HOME: root, KLYRO_STATE_DIR: stateDir, KLYRO_CONFIG_DIR: join(root, "config") };
    const child = spawn(process.execPath, argv, { env, stdio: ["ignore", "pipe", "inherit"] });
    cleanups.push(() => child.kill("SIGKILL"));
    const exited = once(child, "exit");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    expect((await lines.next()).value).toBe("egress proxy started");
    expect((await lines.next()).value).toBe(`a: port ${port} opened`);
    expect(existsSync(join(stateDir, "egress.lock"))).toBe(true);
    const open = await tunnel(port, host, tokenOf("a"));
    expect(open.status).toBe(200);
    const from = performance.now();
    child.kill("SIGTERM");
    expect(await exited).toEqual([0, null]);
    expect(performance.now() - from).toBeLessThan(5_000);
    expect(existsSync(join(stateDir, "egress.lock"))).toBe(false);
  });
});

describe("a session with an environment, on real ports", () => {
  const HOST = "api.example.com";
  const VALUE = "VALUE-MARKER-9f3Q";

  /** An open session whose secret `openai` is for a host on this machine with a certificate of its own. */
  async function world(answers = true) {
    const theirs = await createEgressAuthority({ hosts: [HOST], clock: systemClock });
    const seen: { url: string | undefined; authorization: string | undefined }[] = [];
    const host = createHttpsServer({ ...(await theirs.credentialsFor(HOST)) }, (request, response) => {
      seen.push({ url: request.url, authorization: request.headers.authorization });
      if (answers) response.end("hello");
    });
    const hostPort = await listen(host);
    const stateDir = await tempDir();
    const port = await freePort();
    const sources = fakeSources();
    sources.environments.give("prod", entry("openai"));
    sources.store.data.values.set("openai", VALUE);
    const lines: string[] = [];
    const server = new EgressServer({
      stateDir,
      clock: systemClock,
      write: (text) => lines.push(text),
      sources,
      readAuthorities: () => [],
      start: (options) => startEgressProxyTrusting({ ...options, resolve: async () => [{ address: "127.0.0.1", family: 4 }] }, [theirs.certificate]),
    });
    cleanups.push(() => server.shutdown());
    const hosts = [`${HOST}:${hostPort}`, `127.0.0.1:${hostPort}`];
    await put(stateDir, "a", content("a", port, { hosts, secrets: part({ hosts: [HOST, "elsewhere.test"] }) }));
    await server.scan();
    /** A TLS connection through the session's port, which trusts only the file of the session's authority. */
    const inside = async (): Promise<TLSSocket> => {
      const { status, socket } = await tunnel(port, `${HOST}:${hostPort}`, tokenOf("a"));
      expect(status).toBe(200);
      const secure = connectTls({ socket, ca: await readFile(join(stateDir, "egress-ca", "a", "ca.pem"), "utf8"), servername: HOST });
      secure.on("error", () => {});
      await once(secure, "secureConnect");
      return secure;
    };
    const send = (secure: TLSSocket, path: string): void =>
      void secure.write(`GET ${path} HTTP/1.1\r\nHost: ${HOST}:${hostPort}\r\nAuthorization: Bearer klyro-secret:openai\r\n\r\n`);
    /** Sends a request and gives what comes back, up to `until`. */
    const ask = async (secure: TLSSocket, path: string, until: string): Promise<string> => {
      let answer = "";
      const got = (chunk: Buffer): void => void (answer += chunk.toString("latin1"));
      secure.on("data", got);
      send(secure, path);
      await vi.waitFor(() => expect(answer).toContain(until), { timeout: 5_000 });
      secure.off("data", got);
      return answer;
    };
    return { stateDir, port, hostPort, server, sources, seen, lines, inside, send, ask };
  }

  it("puts the value in for the host, and stops on the same connection once the entry is removed", async () => {
    const { sources, seen, lines, inside, ask } = await world();
    const secure = await inside();
    expect(await ask(secure, "/PATH-MARKER?q=QUERY-MARKER", "hello")).toMatch(/^HTTP\/1\.1 200 /);
    expect(seen).toEqual([{ url: "/PATH-MARKER?q=QUERY-MARKER", authorization: `Bearer ${VALUE}` }]);
    sources.environments.give("prod");
    expect(await ask(secure, "/again", "openai")).toMatch(/^HTTP\/1\.1 403 /);
    expect(seen).toHaveLength(1);
    expect(lines.slice(1)).toEqual([`a: used openai on ${HOST}: GET 200\n`, `a: misused openai on ${HOST}: host\n`]);
    expect(lines.join("")).not.toContain("MARKER");
  });

  it("refuses a host of the secrets that the session may not reach", async () => {
    const { port, lines } = await world();
    expect((await tunnel(port, "elsewhere.test:443", tokenOf("a"))).status).toBe(403);
    expect(lines.slice(1)).toEqual(["a: refused elsewhere.test:443: not-listed\n"]);
  });

  it("answers 502 when the environments or the store cannot be read, and tells nobody the error", async () => {
    const { sources, seen, lines, inside, ask } = await world();
    sources.environments.failure = failure("EACCES");
    const answers = [await ask(await inside(), "/", "could not get the secrets")];
    sources.environments.failure = undefined;
    sources.store.readAll = () => Promise.reject(failure("EPERM"));
    answers.push(await ask(await inside(), "/", "could not get the secrets"));
    for (const answer of answers) expect(answer).toMatch(/^HTTP\/1\.1 502 /);
    expect(seen).toEqual([]);
    expect(lines.slice(1)).toEqual(["a: error ENVIRONMENTS_UNREADABLE\n", "a: error SECRET_STORE_UNREADABLE\n"]);
    expect([...answers, ...lines].join("")).not.toMatch(/MARKER|EACCES|EPERM/);
  });

  it("puts the value in for a program of a worker that was started with the environment, which never sees it", async () => {
    const { stateDir, hostPort, server, sources, seen, lines } = await world();
    const svc = new SessionService({
      tmux: { newSession: async () => {}, list: async () => [], send: async () => {}, capture: async () => "", kill: async () => true, attachCommand: () => [] },
      workspaces: { ensureWorktree: async () => ({ repoDir: "/r", path: "/w", branch: "klyro/2" }), removeWorktree: async () => {} },
      registry: new SessionRegistry(join(stateDir, "sessions.json")),
      config: parseConfig({ sessions: { network: { allow: [HOST, `127.0.0.1:${hostPort}`], egressProxy: true } } }),
      stateDir,
      // The next scan comes while the start waits, as it does with the job running.
      clock: Object.assign(new FakeClock(), { sleep: () => server.scan() }),
      sandbox: { configDir: "/cfg", support: async () => ({ ok: true, detail: "ok" }) },
      secrets: sources,
    });
    const { record, notes } = await svc.startWorker(parseTicketRef("acme/app#2"), { track: parseTicketRef("acme/app#1") });
    expect(notes).toEqual([]);
    const { port } = JSON.parse(await readFile(egressFile(stateDir, record.name), "utf8")) as { port: number };
    const lineFile = join(await tempDir(), "env.sh");
    await prepareShell({ CLAUDE_ENV_FILE: lineFile, KLYRO_SESSION: record.name }, stateDir, async () => []);
    const program = `require("node:https").get({ host: "${HOST}", port: ${hostPort}, path: "/", headers: { authorization: "Bearer klyro-secret:openai" } }, (r) => { console.log(r.statusCode); r.pipe(process.stdout); }).on("error", (e) => { console.log(e); });`;
    const child = spawn("bash", ["-c", '. "$1"; env; node -e "$2"', "bash", lineFile, program], {
      // The Node that runs this test comes first.
      env: { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, SANDBOX_RUNTIME: "1", HTTP_PROXY: `http://localhost:${port}`, NODE_USE_ENV_PROXY: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanups.push(() => child.kill("SIGKILL"));
    let printed = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => void (printed += chunk.toString("utf8")));
    await once(child, "close");
    expect(printed).toMatch(/\n200\nhello$/);
    expect(seen).toEqual([{ url: "/", authorization: `Bearer ${VALUE}` }]);
    expect(lines).toContain(`${record.name}: used openai on ${HOST}: GET 200\n`);
    expect([printed, ...lines].join("")).not.toContain(VALUE);
  });

  it("logs the use of a request that is under way when its instance closes", async () => {
    const { stateDir, server, seen, lines, inside, send } = await world(false);
    send(await inside(), "/");
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
    await rm(egressFile(stateDir, "a"));
    await server.scan();
    expect(lines.slice(1)).toEqual([`a: used openai on ${HOST}: GET failed\n`, expect.stringMatching(/^a: port \d+ closed\n$/)]);
  });
});
