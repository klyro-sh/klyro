import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { systemClock } from "../src/clock.js";
import { createEgressAuthority } from "../src/egress/authority.js";
import { AuthorityFiles, bundleFile } from "../src/egress/authority-files.js";
import { startEgressProxy } from "../src/egress/proxy.js";
import { proxyAnswers } from "../src/egress/ready.js";
import { prepareShell } from "../src/runtimes/claude-code/shell.js";
import { content, put, tokenOf } from "./egress-serve-fakes.js";
import { tempDir } from "./helpers.js";

// These bind a local port, which a worker's sandbox refuses (test/local-port-suites.json).

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

async function instance(session: string, hosts: string[] = []): Promise<number> {
  const proxy = await startEgressProxy({ port: 0, token: tokenOf(session), hosts });
  cleanups.push(() => proxy.close());
  return proxy.port;
}

describe("proxyAnswers", () => {
  const answering = (status: number, headers: Record<string, string | string[]> = {}) =>
    listen(createHttpServer((_, response) => void response.writeHead(status, headers).end()));

  it("is true for an instance of the egress proxy", async () => {
    expect(await proxyAnswers(await instance("a"))).toBe(true);
  });

  it("is false for any other answer", async () => {
    const klyro = 'Basic realm="Klyro"';
    expect(await proxyAnswers(await answering(407, { "Proxy-Authenticate": klyro })), "the check can pass here").toBe(true);
    expect(await proxyAnswers(await answering(200, { "Proxy-Authenticate": klyro }))).toBe(false);
    expect(await proxyAnswers(await answering(407, { "Proxy-Authenticate": 'Basic realm="Other"' }))).toBe(false);
    expect(await proxyAnswers(await answering(407, { "Proxy-Authenticate": [klyro, klyro] }))).toBe(false);
    expect(await proxyAnswers(await answering(407))).toBe(false);
    expect(await proxyAnswers(await listen(createServer((socket) => socket.end("no HTTP\r\n\r\n"))))).toBe(false);
  });

  it("is false when nobody listens, and within its second when nobody answers", async () => {
    const closed = createServer();
    const port = await listen(closed);
    closed.close();
    await once(closed, "close");
    expect(await proxyAnswers(port)).toBe(false);

    let asked = "";
    const silent = await listen(createServer((socket) => socket.on("data", (data) => (asked += data.toString("latin1")))));
    const from = performance.now();
    expect(await proxyAnswers(silent)).toBe(false);
    expect(performance.now() - from).toBeLessThan(5_000);
    expect(asked).toMatch(/^GET http:\/\/klyro\.invalid\/ HTTP\/1\.1\r\n/);
    expect(asked).not.toMatch(/authorization/i);
  });
});

const noCurl = spawnSync("curl", ["--version"]).error !== undefined;

describe.skipIf(noCurl)(`a command with the lines of its session${noCurl ? " (skipped: no curl on this machine)" : ""}`, () => {
  /** What `curl` prints for `url` in a sandboxed command of `session` whose proxy is on `port`: the status of the proxy's answer to a CONNECT, or the target's. */
  async function curl(session: string, port: number, url: string): Promise<string> {
    const stateDir = await tempDir();
    const file = join(stateDir, "env.sh");
    await put(stateDir, session, content(session, port));
    await prepareShell({ CLAUDE_ENV_FILE: file, KLYRO_SESSION: session }, stateDir, async () => []);
    const command = `${await readFile(file, "utf8")}curl -q --silent --max-time 10 --output /dev/null --write-out '%{http_code}' '${url}'`;
    const env = { PATH: process.env.PATH, SANDBOX_RUNTIME: "1", HTTP_PROXY: `http://localhost:${port}`, NO_PROXY: "", no_proxy: "" };
    const child = spawn("bash", ["--norc", "-c", command], { env, stdio: ["ignore", "pipe", "inherit"] });
    let printed = "";
    child.stdout.on("data", (data: Buffer) => (printed += data.toString()));
    await once(child, "close");
    return printed;
  }

  it("reaches its session's hosts, no other host, and nothing on another session's port", async () => {
    const seen: (string | undefined)[] = [];
    const target = `127.0.0.1:${await listen(createHttpServer((request, response) => {
      seen.push(request.headers["proxy-authorization"]);
      response.writeHead(204).end();
    }))}`;
    const [first, second] = [await instance("a", [target]), await instance("b", [target])];
    expect(await curl("a", first, `http://${target}/`)).toBe("204");
    expect(await curl("a", first, "http://other.test/")).toBe("403");
    expect(await curl("b", first, `http://${target}/`)).toBe("407");
    expect(await curl("b", second, `http://${target}/`)).toBe("204");
    expect(seen).toEqual([undefined, undefined]);
  });
});

describe("a Node program and a server with a certificate of the session's authority", () => {
  const HOST = "api.example.com";
  const PROGRAM = `require("node:https")
    .get({ host: "127.0.0.1", port: Number(process.argv[1]), servername: "${HOST}", headers: { Host: "${HOST}" } }, (response) => console.log(response.resume().statusCode))
    .on("error", (error) => console.log(error.code));`;

  it("completes a request with the session's bundle in NODE_EXTRA_CA_CERTS, and fails on the certificate without", async () => {
    const authority = await createEgressAuthority({ hosts: [HOST], clock: systemClock });
    const stateDir = await tempDir();
    await new AuthorityFiles(stateDir, () => {}, (kind) => (kind === "default" ? rootCertificates : [])).write("a", authority.certificate);
    const port = await listen(createHttpsServer(await authority.credentialsFor(HOST), (_, response) => void response.writeHead(204).end()));
    const ask = async (env: Record<string, string>): Promise<string> => {
      const child = spawn(process.execPath, ["-e", PROGRAM, String(port)], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "inherit"] });
      let printed = "";
      child.stdout.on("data", (data: Buffer) => (printed += data.toString()));
      await once(child, "close");
      return printed.trim();
    };
    expect(await ask({ NODE_EXTRA_CA_CERTS: bundleFile(stateDir, "a") })).toBe("204");
    expect(await ask({})).toMatch(/^(UNABLE_TO_|SELF_SIGNED_CERT)/);
  });
});
