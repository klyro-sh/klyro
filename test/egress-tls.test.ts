import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import * as tls from "node:tls";
import { gzipSync } from "node:zlib";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DAY, systemClock } from "../src/clock.js";
import type { Address } from "../src/egress/addresses.js";
import { createEgressAuthority, type EgressAuthority, type HostCredentials } from "../src/egress/authority.js";
import { type EgressProxy, type EgressProxyOptions, type EgressRefusal, startEgressProxy, startEgressProxyTrusting } from "../src/egress/proxy.js";
import type { EgressSecrets, SecretMisuse, SecretUse } from "../src/egress/tls-end.js";
import { StoredValues } from "../src/secret-store/forms.js";

// These bind a local port, which a worker's sandbox refuses (test/local-port-suites.json).

const HOST = "api.example.com";
const TUNNELLED = "other.example.com";
const VALUE = "sk-live/9f+Qz7=wT3&xK5~pL";
const TOKEN = "egress-token-of-this-test".padEnd(32, "-");
const AUTH = `Proxy-Authorization: Basic ${Buffer.from(`klyro:${TOKEN}`).toString("base64")}\r\n`;
const OPENAI = { secret: "openai", hosts: [HOST], header: "Authorization", prefix: "Bearer" };
const PLACEHOLDER = "klyro-secret:openai";
const GOOD = `Authorization: Bearer ${PLACEHOLDER}\r\n`;
/** Each limit by a length of its own, so that a test fires the one it means. */
const LIMITS = { handshakeMs: 11, nextRequestMs: 12, secretMs: 13, dialMs: 14 };
const DISCARD_MS = 1000;

/** The instance's authority, the one the hosts' certificates come from, one nobody knows, and one that has expired. */
let ours: EgressAuthority;
let theirs: EgressAuthority;
let unknown: EgressAuthority;
let expired: EgressAuthority;
beforeAll(async () => {
  const hosts = [HOST, TUNNELLED];
  ours = await createEgressAuthority({ hosts: [HOST], clock: systemClock });
  theirs = await createEgressAuthority({ hosts, clock: systemClock });
  unknown = await createEgressAuthority({ hosts, clock: systemClock });
  expired = await createEgressAuthority({ hosts, clock: { now: () => Date.now() - 400 * DAY } });
});

const cleanups: (() => unknown)[] = [];
/** Every text that came out of the instance: the answers and what its callbacks got. */
let given: string[] = [];
const unhandled: unknown[] = [];
const onUnhandled = (error: unknown): void => void unhandled.push(error);

beforeEach(() => {
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUnhandled);
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await new Promise((resolve) => setImmediate(resolve));
  process.off("unhandledRejection", onUnhandled);
  process.off("uncaughtException", onUnhandled);
  vi.unstubAllEnvs();
  const [texts, errors] = [given, unhandled.splice(0)];
  given = [];
  expect(errors).toEqual([]);
  const stored = new StoredValues(new Map([["openai", VALUE]]));
  expect(texts.filter((text) => stored.holds(text) || text.includes(encodeURIComponent(VALUE)))).toEqual([]);
});

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const never = (): Promise<never> => new Promise(() => {});

/** The instance's timers, which run only when a test fires them. */
function handTimers() {
  const armed: { ms: number; run: (() => void) | undefined }[] = [];
  let changed = deferred();
  return {
    after: (ms: number, fn: () => void) => {
      const timer: (typeof armed)[number] = { ms, run: fn };
      armed.push(timer);
      changed.resolve();
      changed = deferred();
      return () => {
        timer.run = undefined;
      };
    },
    /** Waits until a timer of `ms` runs, then lets its time pass. */
    fire: async (ms: number): Promise<void> => {
      while (!armed.some((t) => t.ms === ms && t.run !== undefined)) await changed.promise;
      for (const timer of armed.filter((t) => t.ms === ms)) timer.run?.();
    },
    running: (ms: number): number => armed.filter((t) => t.ms === ms && t.run !== undefined).length,
  };
}

interface Seen {
  method: string;
  url: string;
  headers: string[];
  body: string;
  /** Whether the whole request came. */
  complete: boolean;
}
type Serve = (request: IncomingMessage, response: ServerResponse) => void;

/** An HTTPS host. It keeps each request as far as it came, and every byte it decrypted. */
interface Host {
  port: number;
  requests: Seen[];
  connections: () => number;
  /** What it read inside TLS. */
  bytes: () => string;
  sockets: tls.TLSSocket[];
  /** The TCP connections under `sockets`, in the same order. */
  raws: Socket[];
}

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

const hello: Serve = (request, response) => {
  request.resume();
  request.on("end", () => response.end("hello"));
};

async function httpsHost(serve: Serve = hello, credentials?: HostCredentials): Promise<Host> {
  const requests: Seen[] = [];
  const sockets: tls.TLSSocket[] = [];
  const raws: Socket[] = [];
  let bytes = "";
  const http = createHttpServer((request, response) => {
    const seen: Seen = { method: request.method!, url: request.url!, headers: request.rawHeaders, body: "", complete: false };
    requests.push(seen);
    request.on("error", () => {});
    request.on("data", (chunk: Buffer) => (seen.body += chunk.toString("latin1")));
    request.on("end", () => (seen.complete = true));
    serve(request, response);
  });
  // More than 1,000 headers, as the instance sends them on.
  http.maxHeadersCount = 0;
  const server = tls.createServer({ ...(credentials ?? (await theirs.credentialsFor(HOST))), ALPNProtocols: ["http/1.1"] }, (socket) => {
    sockets.push(socket);
    http.emit("connection", socket);
    socket.on("data", (chunk: Buffer) => (bytes += chunk.toString("latin1")));
    socket.on("error", () => {});
  });
  server.on("tlsClientError", () => {});
  server.on("connection", (raw: Socket) => raws.push(raw));
  return { port: await listen(server), requests, connections: () => raws.length, bytes: () => bytes, sockets, raws };
}

/** An HTTPS host that answers each request's head with these bytes, and then does `then` with the connection. */
async function rawHost(answer: string, then: (socket: tls.TLSSocket, raw: Socket) => void = (socket) => socket.end()): Promise<Host> {
  const raws: Socket[] = [];
  const sockets: tls.TLSSocket[] = [];
  let bytes = "";
  const server = tls.createServer({ ...(await theirs.credentialsFor(HOST)) }, (socket) => {
    const raw = raws.at(-1)!;
    sockets.push(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      const before = bytes.includes("\r\n\r\n");
      bytes += chunk.toString("latin1");
      if (!before && bytes.includes("\r\n\r\n")) socket.write(Buffer.from(answer, "latin1"), () => then(socket, raw));
    });
  });
  server.on("connection", (raw: Socket) => raws.push(raw));
  server.on("tlsClientError", () => {});
  return { port: await listen(server), requests: [], connections: () => raws.length, bytes: () => bytes, sockets, raws };
}

interface Instance {
  proxy: EgressProxy;
  port: number;
  uses: SecretUse[];
  misuses: SecretMisuse[];
  refusals: EgressRefusal[];
  codes: string[];
  timers: ReturnType<typeof handTimers>;
  resolve: ReturnType<typeof vi.fn<(host: string) => Promise<Address[]>>>;
}

const LOOPBACK: Address[] = [{ address: "127.0.0.1", family: 4 }];

type StartProxy = (options: EgressProxyOptions) => Promise<EgressProxy>;
const trusting = (authority: string): StartProxy => (options) => startEgressProxyTrusting(options, [authority]);

/** An instance with the secret `openai` for HOST, which leads to `port` on this machine. */
async function start(port: number, secrets: Partial<EgressSecrets> = {}, options: Partial<EgressProxyOptions> = {}, startProxy: StartProxy = trusting(theirs.certificate)): Promise<Instance> {
  const [uses, misuses, refusals, codes]: [SecretUse[], SecretMisuse[], EgressRefusal[], string[]] = [[], [], [], []];
  const keep = <T>(list: T[]) => (item: T) => {
    list.push(item);
    given.push(JSON.stringify(item));
  };
  const timers = handTimers();
  const resolve = vi.fn(async (_host: string) => LOOPBACK);
  const proxy = await startProxy({
    port: 0,
    token: TOKEN,
    hosts: [HOST, TUNNELLED, `127.0.0.1:${port}`],
    resolve,
    after: timers.after,
    limits: LIMITS,
    onRefusal: keep(refusals),
    onError: keep(codes),
    secrets: {
      authority: ours,
      names: ["openai"],
      current: async () => [OPENAI],
      value: async () => VALUE,
      onUse: keep(uses),
      onMisuse: keep(misuses),
      ...secrets,
    },
    ...options,
  });
  cleanups.push(() => proxy.close());
  return { proxy, port, uses, misuses, refusals, codes, timers, resolve };
}

/** An open connection, with everything it received and how it ended. */
class Client {
  received = "";
  /** Whether the other side ended it in an orderly way. */
  ended = false;
  error: string | undefined;
  readonly closed: Promise<unknown>;
  constructor(readonly socket: Socket) {
    const at = given.push("") - 1;
    socket.on("data", (chunk: Buffer) => {
      this.received += chunk.toString("latin1");
      // Bodies are the host's own, and a large one is no answer to look through.
      if (this.received.length < 100_000) given[at] = this.received;
    });
    socket.on("end", () => (this.ended = true));
    socket.on("error", (error: NodeJS.ErrnoException) => (this.error = error.code ?? "UNKNOWN"));
    this.closed = new Promise((resolve) => socket.once("close", resolve));
  }
  async until(text: string): Promise<string> {
    while (!this.received.includes(text)) {
      if (this.socket.destroyed) throw new Error(`closed before "${text}": ${this.received}`);
      await Promise.race([once(this.socket, "data").catch(() => {}), this.closed]);
    }
    return this.received;
  }
  /** What came until the connection closed. */
  async all(): Promise<string> {
    await this.closed;
    return this.received;
  }
}

async function open(instance: Instance, text = "", allowHalfOpen = false): Promise<Client> {
  const socket = connect({ port: instance.proxy.port, host: "127.0.0.1", allowHalfOpen });
  cleanups.push(() => socket.destroy());
  await once(socket, "connect");
  const client = new Client(socket);
  if (text !== "") socket.write(text);
  return client;
}

/** A connection after the 200 to its CONNECT. */
async function connected(instance: Instance, host = HOST, allowHalfOpen = false): Promise<Socket> {
  const { socket } = await open(instance, `CONNECT ${host}:${instance.port} HTTP/1.1\r\nHost: ${host}:${instance.port}\r\n${AUTH}\r\n`, allowHalfOpen);
  let answered = "";
  while (!answered.includes("\r\n\r\n")) answered += ((await once(socket, "data")) as [Buffer])[0].toString("latin1");
  expect(answered).toMatch(/^HTTP\/1\.1 200 /);
  socket.removeAllListeners("data");
  return socket;
}

/** A TLS connection through a CONNECT, which trusts only the instance's own authority. */
async function inside(instance: Instance, options: tls.ConnectionOptions = {}, allowHalfOpen = false): Promise<Client & { tls: tls.TLSSocket; raw: Socket }> {
  const raw = await connected(instance, HOST, allowHalfOpen);
  const socket = tls.connect({ socket: raw, ca: ours.certificate, servername: HOST, ALPNProtocols: ["http/1.1"], ...options });
  const client = Object.assign(new Client(socket), { tls: socket, raw });
  await Promise.race([new Promise((resolve) => socket.once("secureConnect", resolve)), client.closed]);
  return client;
}

const head = (instance: Instance, line: string, more = GOOD): string => `${line} HTTP/1.1\r\nHost: ${HOST}:${instance.port}\r\n${more}\r\n`;

/** Sends one request inside TLS and gives all that came back until the connection closed. */
async function send(instance: Instance, request: string): Promise<string> {
  const client = await inside(instance);
  client.socket.write(request, "latin1");
  return client.all();
}
/** The same for an answer after which the connection stays open. */
async function ask(instance: Instance, request: string, until = "hello"): Promise<string> {
  const client = await inside(instance);
  client.socket.write(request, "latin1");
  return client.until(until);
}

const status = (response: string): number => Number(response.split(" ")[1]);
const bodyOf = (response: string): string => response.slice(response.indexOf("\r\n\r\n") + 4);
const pairsOf = (headers: readonly string[]): string[] => headers.flatMap((name, i) => (i % 2 === 0 ? [`${name}: ${headers[i + 1]}`] : []));
const chunked = (body: string): string => `${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`;

/** An answer of the instance's own: one line, and a connection that is closed in order. */
function expectOwn(response: string, code: number, text: RegExp | string): void {
  expect(status(response)).toBe(code);
  expect(response).toMatch(/\r\nConnection: close\r\n/);
  if (text instanceof RegExp) expect(bodyOf(response)).toMatch(text);
  else expect(bodyOf(response)).toContain(text);
  expect(bodyOf(response)).toMatch(/^[^\n]+\n$/);
}

describe("a request with the placeholder in the right header", () => {
  it("reaches the host with the value there, and everything else as it was sent", async () => {
    const host = await httpsHost();
    const instance = await start(host.port);
    const request = `POST /v1/a%2Fb?q=1&q=%zz HTTP/1.1\r\nhost: ${HOST}:${host.port}\r\nX-One: 1\r\nauthorization: bearer ${PLACEHOLDER}\r\nx-one: caf\xe9 \t2\r\n${AUTH}Content-Disposition: x; name="\xc3\xa9"\r\nContent-Length: 6\r\n\r\nb\xffo\x00dy`;
    const response = await ask(instance, request);
    expect(status(response)).toBe(200);
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]).toMatchObject({ method: "POST", url: "/v1/a%2Fb?q=1&q=%zz", body: "b\xffo\x00dy", complete: true });
    expect(pairsOf(host.requests[0]!.headers)).toEqual([
      `Host: ${HOST}:${host.port}`,
      "X-One: 1",
      `authorization: Bearer ${VALUE}`,
      "x-one: caf\xe9 \t2",
      'Content-Disposition: x; name="\xc3\xa9"',
      "Connection: close",
      "Content-Length: 6",
    ]);
    await vi.waitFor(() => expect(instance.uses).toEqual([{ secret: "openai", host: HOST, method: "POST", path: "/v1/a%2Fb", status: 200 }]));
    expect(instance.misuses).toEqual([]);
  });

  it("keeps a chunked body chunked, and drops its trailers", async () => {
    const host = await httpsHost();
    const instance = await start(host.port);
    await ask(instance, head(instance, "PUT /", `${GOOD}Transfer-Encoding: chunked\r\nTrailer: X-Late\r\n`) + `3\r\nabc\r\n0\r\nX-Late: ${PLACEHOLDER}\r\n\r\n`);
    expect(host.requests).toMatchObject([{ body: "abc", complete: true }]);
    expect(pairsOf(host.requests[0]!.headers)).toContain("Transfer-Encoding: chunked");
    expect(host.bytes()).not.toContain("X-Late");
  });

  it.each(["POST", "DELETE", "PUT", "GET"])("adds no framing to a %s without a body", async (method) => {
    const host = await httpsHost();
    const instance = await start(host.port);
    await ask(instance, head(instance, `${method} /`));
    expect(host.requests).toMatchObject([{ method, body: "", complete: true }]);
    expect(host.bytes().toLowerCase()).not.toMatch(/transfer-encoding|content-length/);
  });

  it("answers Expect: 100-continue itself, once the request has passed", async () => {
    const host = await httpsHost();
    const instance = await start(host.port);
    const client = await inside(instance);
    client.socket.write(head(instance, "POST /", `${GOOD}Expect: 100-continue\r\nContent-Length: 2\r\n`));
    expect(await client.until("\r\n\r\n")).toBe("HTTP/1.1 100 Continue\r\n\r\n");
    client.socket.write("ok");
    await client.until("hello");
    expect(host.requests).toMatchObject([{ body: "ok" }]);
    expect(host.bytes().toLowerCase()).not.toContain("expect");
    const refused = await send(instance, head(instance, "POST /", `X-Other: ${PLACEHOLDER}\r\nExpect: 100-continue\r\nContent-Length: 2\r\n`));
    expect(status(refused)).toBe(403);
    await ask(instance, head(instance, "GET /", "Expect: something\r\n"));
  });

  it("offers HTTP/1.1 alone", async () => {
    const instance = await start((await httpsHost()).port);
    expect((await inside(instance, { ALPNProtocols: ["h2", "http/1.1"] })).tls.alpnProtocol).toBe("http/1.1");
    const only = await inside(instance, { ALPNProtocols: ["h2"] });
    await only.closed;
    expect(only.received).toBe("");
  });
});

it("keeps a host that no secret has a tunnel, with the host's own certificate and every byte as it was", async () => {
  const bytes = Buffer.alloc(300_000, Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
  const server = tls.createServer({ ...(await theirs.credentialsFor(TUNNELLED)), allowHalfOpen: true }, (accepted) => accepted.pipe(accepted));
  const port = await listen(server);
  const instance = await start(port);
  const socket = tls.connect({ socket: await connected(instance, TUNNELLED, true), ca: theirs.certificate, servername: TUNNELLED });
  await once(socket, "secureConnect");
  const { cert } = await theirs.credentialsFor(TUNNELLED);
  expect(socket.getPeerX509Certificate()!.toString().replace(/\s/g, "")).toBe(cert.replace(/\s/g, ""));
  const parts: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => parts.push(chunk));
  socket.end(bytes);
  await once(socket, "end");
  expect(Buffer.concat(parts).equals(bytes)).toBe(true);
});

describe("a refused request inside TLS dials nothing and closes the connection", () => {
  const cases: [string, (i: Instance) => string, number, string, SecretMisuse["place"][], EgressRefusal["reason"][]][] = [
    ["CONNECT", (i) => `CONNECT ${HOST}:${i.port} HTTP/1.1\r\nHost: ${HOST}:${i.port}\r\n${GOOD}\r\n`, 400, "(method)", [], []],
    ["CONNECT with a body", (i) => `CONNECT ${HOST}:${i.port} HTTP/1.1\r\nHost: ${HOST}:${i.port}\r\n${GOOD}Content-Length: 9\r\n\r\nabc`, 400, "(method)", [], []],
    ["TRACE", (i) => head(i, "TRACE /"), 400, "(method)", [], []],
    ["an absolute target", (i) => head(i, `GET https://${HOST}/`), 400, "(target)", ["host"], []],
    ["an upgrade", (i) => head(i, "GET /", `${GOOD}Connection: Upgrade\r\nUpgrade: websocket\r\n`), 403, "(upgrade)", [], ["upgrade"]],
    ["another Host", () => `GET / HTTP/1.1\r\nHost: evil.test\r\n${GOOD}\r\n`, 400, "(host)", ["host"], []],
    ["no Host", () => `GET / HTTP/1.1\r\n${GOOD}\r\n`, 400, "(host)", ["host"], []],
    ["a second Host after 1,000 headers", (i) => head(i, "GET /", `${"a:\r\n".repeat(1100)}Host: evil.test\r\n${GOOD}`), 400, "(host)", ["host"], []],
    ["a placeholder in another header", (i) => head(i, "GET /", `X-Other: ${PLACEHOLDER}\r\n`), 403, "(placeholder)", ["header"], []],
    ["a placeholder in the path", (i) => head(i, `GET /${PLACEHOLDER}`, ""), 403, "(placeholder)", ["path"], []],
    ["a placeholder in the query", (i) => head(i, `GET /?a=${encodeURIComponent(PLACEHOLDER)}`, ""), 403, "(placeholder)", ["query"], []],
  ];
  it.each(cases)("%s", async (_what, request, code, rule, places, reasons) => {
    const host = await httpsHost();
    const value = vi.fn(async () => VALUE);
    const instance = await start(host.port, { value });
    const response = await send(instance, request(instance));
    expectOwn(response, code, /^Klyro's egress proxy refused this request/);
    expect(response).toContain(`${rule}: `);
    expect(instance.misuses).toEqual(places.map((place) => ({ secret: "openai", host: HOST, place })));
    expect(instance.refusals).toEqual(reasons.map((reason) => ({ host: HOST, port: host.port, reason })));
    expect([host.connections(), instance.uses, value.mock.calls]).toEqual([0, [], []]);
    // Once for the CONNECT.
    expect(instance.resolve).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["two lengths", "Content-Length: 1\r\nContent-Length: 1\r\n\r\nx"],
    ["a length that is no number", "Content-Length: +1\r\n\r\nx"],
    ["no request at all", "\x00\x01\x02"],
    ["a head past Node's limit", `X-Long: ${"x".repeat(70_000)}\r\n\r\n`],
  ])("one that Node's parser refuses: %s", async (_what, rest) => {
    const host = await httpsHost();
    const current = vi.fn(async () => [OPENAI]);
    const instance = await start(host.port, { current });
    expectOwn(await send(instance, `POST / HTTP/1.1\r\nHost: ${HOST}:${host.port}\r\n${GOOD}${rest}`), 400, /not valid HTTP/);
    expect([host.connections(), current.mock.calls, instance.uses, instance.misuses, instance.refusals]).toEqual([0, [], [], [], []]);
    expect(instance.codes).toHaveLength(1);
  });

  it("still gives the whole answer to a client that goes on sending", async () => {
    const host = await httpsHost();
    const instance = await start(host.port);
    const client = await inside(instance, {}, true);
    client.socket.write(head(instance, "POST /", `X-Other: ${PLACEHOLDER}\r\nContent-Length: 100000000\r\n`));
    const more = Buffer.alloc(100_000, "x");
    for (let i = 0; i < 20; i++) await new Promise((resolve) => client.socket.write(more, resolve));
    expectOwn(await client.until("Connection.\n"), 403, /may only be the whole value/);
    expect(client.error).toBeUndefined();
    await new Promise((resolve) => client.socket.write(more, resolve));
    expect(client.socket.destroyed).toBe(false);
    // It is given a second for that, and no more.
    await instance.timers.fire(DISCARD_MS);
    while (!client.socket.destroyed) await new Promise((resolve) => client.socket.write(more, resolve));
    expect(host.connections()).toBe(0);
  });
});

describe("a request that two servers could read in two ways", () => {
  const SECOND = `GET /second HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`;
  it.each([
    ["a chunked GET", "GET", "Transfer-Encoding: chunked\r\n", chunked(SECOND)],
    ["both framings", "POST", "Content-Length: 5\r\nTransfer-Encoding: chunked\r\n", `0\r\n\r\n${SECOND}`],
    ["both framings, the other way round", "POST", "Transfer-Encoding: chunked\r\nContent-Length: 5\r\n", `0\r\n\r\n${SECOND}`],
    ["two lengths", "POST", `Content-Length: 0\r\nContent-Length: ${SECOND.length}\r\n`, SECOND],
    ["a list of lengths", "POST", `Content-Length: 0, ${SECOND.length}\r\n`, SECOND],
    ["another coding", "POST", "Transfer-Encoding: gzip\r\n", SECOND],
    ["two codings", "POST", "Transfer-Encoding: gzip, chunked\r\n", chunked(SECOND)],
    ["a coding twice", "POST", "Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n", chunked(SECOND)],
    ["a length named in Connection", "GET", `Connection: content-length\r\nContent-Length: ${SECOND.length}\r\n`, SECOND],
    ["a length after 1,000 headers", "GET", `${"a:\r\n".repeat(1100)}Content-Length: ${SECOND.length}\r\n`, SECOND],
  ])("reaches the host as one request or none: %s", async (_what, method, framing, body) => {
    const host = await httpsHost();
    const instance = await start(host.port);
    const client = await inside(instance);
    client.socket.write(head(instance, `${method} /first`, GOOD + framing) + body);
    await client.until("\r\n\r\n");
    expect(host.requests.length).toBeLessThan(2);
    for (const seen of host.requests) expect(seen).toMatchObject({ method, url: "/first", body: SECOND, complete: true });
    expect(host.connections()).toBe(host.requests.length);
  });
});

describe("a plain request", () => {
  const plain = (port: number, target: string, more = "", auth = AUTH): string => `GET http://${HOST}:${port}${target} HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n${auth}${more}\r\n`;

  it("with a placeholder in its head gets 403, with no lookup and no dial", async () => {
    const host = await httpsHost();
    const current = vi.fn(async () => [OPENAI]);
    const instance = await start(host.port, { current });
    for (const request of [plain(host.port, "/", GOOD), plain(host.port, `/?a=${PLACEHOLDER}`)]) {
      const response = await (await open(instance, request)).all();
      expect(status(response)).toBe(403);
      expect(bodyOf(response)).toBe("Klyro's egress proxy refused this request (placeholder): the secret openai goes out over HTTPS only.\n");
    }
    expect(instance.misuses).toEqual([0, 1].map(() => ({ secret: "openai", host: HOST, place: "plain" })));
    expect([instance.resolve.mock.calls, current.mock.calls, instance.refusals, host.connections()]).toEqual([[], [], [], 0]);
  });

  it("with a placeholder and no token gets 407, and is no misuse", async () => {
    const instance = await start(1);
    expect(status(await (await open(instance, plain(1, "/", GOOD, ""))).all())).toBe(407);
    expect(instance.misuses).toEqual([]);
  });

  it("without a placeholder goes on as before", async () => {
    const asked: (string | undefined)[] = [];
    const server = createHttpServer((request, response) => {
      asked.push(request.url);
      response.end("hello");
    });
    const instance = await start(await listen(server));
    expect(bodyOf(await (await open(instance, plain(instance.port, "/a"))).all())).toContain("hello");
    expect(asked).toEqual(["/a"]);
  });
});

describe("a body", () => {
  it("with a placeholder late in it is cut before the placeholder is whole, and the client gets 403", async () => {
    const host = await httpsHost();
    const instance = await start(host.port);
    const body = `${"x".repeat(200_000)}${PLACEHOLDER} and more`;
    const client = await inside(instance);
    client.socket.write(head(instance, "POST /a?b", `${GOOD}Content-Length: ${body.length}\r\n`) + body.slice(0, 100_000));
    await vi.waitFor(() => expect(host.requests[0]?.body.length).toBeGreaterThan(0));
    client.socket.write(body.slice(100_000, 200_007));
    client.socket.write(body.slice(200_007));
    expectOwn(await client.all(), 403, /the secret openai may not stand in a body/);
    expect(instance.misuses).toEqual([{ secret: "openai", host: HOST, place: "body" }]);
    expect(instance.uses).toEqual([{ secret: "openai", host: HOST, method: "POST", path: "/a", status: "failed" }]);
    await vi.waitFor(() => expect(host.sockets[0]!.destroyed).toBe(true));
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]!.complete).toBe(false);
    expect(host.bytes()).toContain(`Authorization: Bearer ${VALUE}\r\n`);
    expect(host.bytes().split(VALUE)).toHaveLength(2);
    expect(host.bytes()).not.toContain(PLACEHOLDER);
  });

  it("with a placeholder after the host's answer began ends in a reset", async () => {
    const host = await httpsHost((_request, response) => void response.write("early"));
    const instance = await start(host.port);
    const client = await inside(instance);
    client.socket.write(head(instance, "POST /", `${GOOD}Transfer-Encoding: chunked\r\n`));
    await client.until("early");
    client.socket.write(chunked(PLACEHOLDER));
    await client.closed;
    expect(client.received).not.toContain("Klyro");
    expect(client.ended).toBe(false);
    expect(instance.uses).toEqual([{ secret: "openai", host: HOST, method: "POST", path: "/", status: 200 }]);
  });

  it("of 64 MiB passes unchanged, and as it comes", async () => {
    const [size, part] = [64 * 1024 * 1024, 1024 * 1024];
    const first = deferred();
    const got = createHash("sha256");
    let length = 0;
    const server = tls.createServer({ ...(await theirs.credentialsFor(HOST)) });
    const http = createHttpServer((request, response) => {
      request.on("data", (chunk: Buffer) => {
        length += chunk.length;
        got.update(chunk);
        first.resolve();
      });
      request.on("end", () => response.end("hello"));
    });
    server.on("secureConnection", (socket) => http.emit("connection", socket));
    const instance = await start(await listen(server));
    const client = await inside(instance);
    const sent = createHash("sha256");
    client.socket.write(head(instance, "POST /", `${GOOD}Content-Length: ${size}\r\n`));
    for (let i = 0; i < size / part; i++) {
      const chunk = Buffer.alloc(part, `${i} klyro-secret:open `);
      sent.update(chunk);
      if (!client.socket.write(chunk)) await once(client.socket, "drain");
      if (i === 0) await first.promise;
    }
    await client.until("hello");
    expect(length).toBe(size);
    expect(got.digest("hex")).toBe(sent.digest("hex"));
  });
});

describe("the secrets of the moment", () => {
  it("are asked for again on each request, so a removed one no longer works", async () => {
    const host = await httpsHost();
    let secrets = [OPENAI];
    const instance = await start(host.port, { current: async () => secrets });
    const client = await inside(instance);
    const next = async (more: string, until: string): Promise<string> => {
      client.received = "";
      client.socket.write(head(instance, "GET /", more));
      return client.until(until);
    };
    await next(GOOD, "hello");
    secrets = [];
    await next("", "hello");
    expect(host.requests).toHaveLength(2);
    expectOwn(await next(GOOD, "now.\n"), 403, /the secret openai is not for this host, or may not be used now/);
    await client.closed;
    expect(instance.misuses).toEqual([{ secret: "openai", host: HOST, place: "host" }]);
    expect(host.connections()).toBe(2);
  });

  it.each<[string, Partial<EgressSecrets>]>([
    ["value gives undefined", { value: async () => undefined }],
    ["value rejects", { value: () => Promise.reject(new Error(VALUE)) }],
    ["value throws", { value: () => { throw new Error(VALUE); } }],
    ["value gives a line end", { value: async () => `${VALUE}\r\nX-Evil: 1` }],
    ["current rejects", { current: () => Promise.reject(Object.assign(new Error(VALUE), { statusCode: 200 })) }],
    ["current gives a host that is none", { current: async () => [{ ...OPENAI, hosts: [`https://${VALUE}`] }] }],
  ])("answer 502 with nothing sent when %s", async (_what, secrets) => {
    const host = await httpsHost();
    const instance = await start(host.port, secrets);
    expectOwn(await send(instance, head(instance, "GET /")), 502, HOST);
    expect([host.bytes(), instance.uses, instance.misuses]).toEqual(["", [], []]);
    expect(instance.codes).toEqual(["UNKNOWN"]);
  });

  it.each<[string, Partial<EgressSecrets>]>([["value", { value: never }], ["current", { current: never }]])("answer 504 when %s never settles", async (_what, secrets) => {
    const host = await httpsHost();
    const instance = await start(host.port, secrets);
    const response = send(instance, head(instance, "GET /"));
    await instance.timers.fire(LIMITS.secretMs);
    expectOwn(await response, 504, HOST);
    expect(host.connections()).toBe(0);
  });
});

describe("a client", () => {
  it.each<[string, tls.ConnectionOptions]>([
    ["names another server", { servername: "evil.example.com", checkServerIdentity: () => undefined }],
    ["names none", { servername: "", checkServerIdentity: () => undefined }],
  ])("that %s in TLS is closed without an answer", async (_what, options) => {
    const host = await httpsHost();
    const instance = await start(host.port);
    const client = await inside(instance, options);
    client.socket.write(head(instance, "GET /"));
    expect(await client.all()).toBe("");
    expect([host.connections(), instance.uses, instance.misuses]).toEqual([0, [], []]);
  });

  it("may spell the server's name in another case", async () => {
    const instance = await start((await httpsHost()).port);
    const client = await inside(instance, { servername: "API.Example.com" });
    client.socket.write(head(instance, "GET /"));
    await client.until("hello");
  });

  it("that sends plain text after its CONNECT is closed without an HTTP answer", async () => {
    const host = await httpsHost();
    const instance = await start(host.port);
    const client = new Client(await connected(instance));
    client.socket.write(head(instance, "GET /"));
    expect(await client.all()).not.toContain("HTTP");
    expect([host.connections(), instance.uses, instance.misuses]).toEqual([0, [], []]);
  });

  it("that sends a second request before the first one's answer is closed", async () => {
    const host = await httpsHost(() => {});
    const instance = await start(host.port);
    const client = await inside(instance);
    client.socket.write(head(instance, "GET /1"));
    await vi.waitFor(() => expect(host.requests).toHaveLength(1));
    client.socket.write(head(instance, "GET /2"));
    expect(await client.all()).toBe("");
    const both = await inside(instance);
    both.socket.write(head(instance, "GET /3") + head(instance, "GET /4"));
    expect(await both.all()).toBe("");
    expect(host.requests.filter((r) => r.url === "/2" || r.url === "/4")).toEqual([]);
    expect(instance.uses[0]).toMatchObject({ path: "/1", status: "failed" });
  });
});

describe("the host's certificate", () => {
  const cases: [string, () => Promise<HostCredentials>][] = [
    ["is for another name", () => theirs.credentialsFor(TUNNELLED)],
    ["comes from an authority nobody knows", () => unknown.credentialsFor(HOST)],
    ["comes from the instance's own authority", () => ours.credentialsFor(HOST)],
  ];
  describe.each(["", "0"])("with NODE_TLS_REJECT_UNAUTHORIZED=%s", (env) => {
    it.each(cases)("that %s gets no byte of the request", async (_what, credentials) => {
      vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", env);
      const host = await httpsHost(hello, await credentials());
      const instance = await start(host.port);
      expectOwn(await send(instance, head(instance, "GET /")), 502, `could not open a verified connection to ${HOST}`);
      expect([host.connections(), host.bytes(), instance.uses]).toEqual([1, "", []]);
    });

    it("that has expired gets no byte of the request", async () => {
      vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", env);
      const credentials = await expired.credentialsFor(HOST);
      const host = await httpsHost(hello, credentials);
      const instance = await start(host.port, {}, {}, trusting(expired.certificate));
      expectOwn(await send(instance, head(instance, "GET /")), 502, /CERT_HAS_EXPIRED/);
      expect([host.bytes(), instance.uses]).toEqual(["", []]);
    });
  });

  it("is checked against Node's own authorities when the instance is given none", async () => {
    const host = await httpsHost();
    const instance = await start(host.port, {}, {}, startEgressProxy);
    expectOwn(await send(instance, head(instance, "GET /")), 502, HOST);
    expect(host.bytes()).toBe("");
  });

  it("is checked against Node's own authorities also when a wider object names others", async () => {
    const host = await httpsHost();
    const instance = await start(host.port, {}, {}, (options) => {
      const wider = { ...options, hostAuthorities: [theirs.certificate] };
      return startEgressProxy(wider);
    });
    expectOwn(await send(instance, head(instance, "GET /")), 502, `could not open a verified connection to ${HOST}`);
    expect([host.bytes(), instance.uses]).toEqual(["", []]);
  });
});

it("answers 504 for a host that accepts and never does the handshake", async () => {
  let bytes = Buffer.alloc(0);
  const accepted = deferred();
  const port = await listen(createServer((socket) => socket.on("data", (chunk: Buffer) => ((bytes = Buffer.concat([bytes, chunk])), accepted.resolve()))));
  const instance = await start(port);
  const response = send(instance, head(instance, "GET /"));
  await accepted.promise;
  await instance.timers.fire(LIMITS.dialMs);
  expectOwn(await response, 504, HOST);
  // Its own hello alone, a TLS handshake record.
  expect(bytes[0]).toBe(0x16);
  expect(instance.uses).toEqual([]);
});

it("answers 502 for a host that refuses the connection", async () => {
  const instance = await start(1);
  expectOwn(await send(instance, head(instance, "GET /")), 502, /ECONNREFUSED/);
});

it("checks the host's addresses again for each request", async () => {
  const host = await httpsHost();
  const instance = await start(host.port);
  const client = await inside(instance);
  client.socket.write(head(instance, "GET /"));
  await client.until("hello");
  client.received = "";
  instance.resolve.mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);
  client.socket.write(head(instance, "GET /"));
  expectOwn(await client.all(), 403, /not allowed/);
  expect(client.received).not.toContain("169.254");
  expect(instance.refusals).toEqual([{ host: HOST, port: host.port, reason: "address" }]);
  expect(host.connections()).toBe(1);
  instance.resolve.mockResolvedValueOnce(LOOPBACK).mockImplementationOnce(never);
  const late = await inside(instance);
  late.socket.write(head(instance, "GET /"));
  await instance.timers.fire(30_000);
  expectOwn(await late.all(), 504, HOST);
});

describe("the host's answer", () => {
  it("comes back with its repeats and nothing added", async () => {
    const body = gzipSync("hello".repeat(1000));
    const headers = ["set-cookie", "a=1", "X-Late", "1", "Set-Cookie", "b=2", "Content-Length", `${body.length}`, "Content-Disposition", 'x; name="\xc3\xa9"', "Content-Encoding", "gzip", "Keep-Alive", "timeout=5", "X-Hop", "1", "Connection", "close, x-hop"];
    const host = await rawHost(`HTTP/1.1 200 Fine by me\r\n${pairsOf(headers).join("\r\n")}\r\n\r\n${body.toString("latin1")}`);
    const instance = await start(host.port);
    const client = await inside(instance);
    client.socket.write(head(instance, "GET /"));
    await vi.waitFor(() => expect(client.received).toContain(body.toString("latin1")));
    const [line, ...rest] = client.received.slice(0, client.received.indexOf("\r\n\r\n")).split("\r\n");
    expect(line).toBe("HTTP/1.1 200 Fine by me");
    expect(rest).toEqual(["set-cookie: a=1", "X-Late: 1", "Set-Cookie: b=2", 'Content-Disposition: x; name="\xc3\xa9"', "Content-Encoding: gzip", `Content-Length: ${body.length}`, "Connection: keep-alive"]);
    expect(bodyOf(client.received)).toBe(body.toString("latin1"));
  });

  it("is right for a HEAD, a 204 and a 304, and leaves the connection open", async () => {
    const host = await httpsHost((request, response) => {
      response.sendDate = false;
      if (request.method === "HEAD") response.writeHead(200, { "Content-Length": "5" }).end();
      else if (request.url === "/204") response.writeHead(204).end();
      else if (request.url === "/304") response.writeHead(304, { ETag: '"a"' }).end();
      else response.end("hello");
    });
    const instance = await start(host.port);
    const client = await inside(instance);
    for (const [line, expected] of [
      ["HEAD /", "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: keep-alive\r\n\r\n"],
      ["GET /204", "HTTP/1.1 204 No Content\r\nConnection: keep-alive\r\n\r\n"],
      ["GET /304", 'HTTP/1.1 304 Not Modified\r\nETag: "a"\r\nConnection: keep-alive\r\n\r\n'],
      ["GET /", "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: keep-alive\r\n\r\nhello"],
    ] as const) {
      client.received = "";
      client.socket.write(head(instance, line));
      expect(await client.until(expected.slice(-5))).toBe(expected);
    }
    expect(host.connections()).toBe(4);
    await vi.waitFor(() => expect(instance.uses.map((use) => use.status)).toEqual([200, 204, 304, 200]));
  });

  it("goes on as it comes, before the host has finished it", async () => {
    const more = deferred();
    const host = await httpsHost((_request, response) => {
      response.flushHeaders();
      void more.promise.then(() => response.end("hello"));
    });
    const instance = await start(host.port);
    const client = await inside(instance);
    client.socket.write(head(instance, "GET /"));
    expect(status(await client.until("\r\n\r\n"))).toBe(200);
    more.resolve();
    await client.until("hello");
  });

  it("is not a 1xx one", async () => {
    const early = "HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\n";
    const host = await rawHost(`${early}HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello`);
    const instance = await start(host.port);
    expect(await ask(instance, head(instance, "GET /"))).toBe("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: keep-alive\r\n\r\nhello");
    const switching = await rawHost("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n", () => {});
    const second = await start(switching.port);
    expectOwn(await send(second, head(second, "GET /")), 502, HOST);
  });

  /** Each breaks off once the client has the first part. */
  const breaks: [string, string, (socket: tls.TLSSocket, raw: Socket) => void][] = [
    ["ends too early", "HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\nhello", (socket) => socket.end()],
    ["ends in the middle of a chunk", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n50\r\nhello", (socket) => socket.end()],
    ["is reset", "HTTP/1.1 200 OK\r\n\r\nhello", (_socket, raw) => raw.resetAndDestroy()],
  ];
  it.each(breaks)("that %s ends in a reset, not in a clean end", async (_what, answer, then) => {
    const got = deferred();
    const instance = await start((await rawHost(answer, (...sockets) => void got.promise.then(() => then(...sockets)))).port);
    const client = await inside(instance);
    client.socket.write(head(instance, "GET /"));
    expect(status(await client.until("hello"))).toBe(200);
    got.resolve();
    await client.closed;
    expect(client.ended).toBe(false);
    expect(client.error).toBe("ECONNRESET");
    expect(instance.uses).toMatchObject([{ status: 200 }]);
  });

  it.each([
    ["is no HTTP", "nonsense\r\n\r\n"],
    ["says its length twice", "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\nhello!"],
    ["never comes", ""],
    ["has a status of no use", "HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n"],
  ])("that %s gives 502", async (_what, answer) => {
    const instance = await start((await rawHost(answer)).port);
    expectOwn(await send(instance, head(instance, "GET /")), 502, `got no whole answer from ${HOST}`);
    expect(instance.uses).toHaveLength(1);
  });

  // More than the buffers on the way to the client hold, so that the host is done while the end still waits in the instance.
  it("comes back whole to a client that reads it slower than the host sends it", async () => {
    const size = 12_000_000;
    const host = await httpsHost((_request, response) => response.end("x".repeat(size)));
    const instance = await start(host.port);
    const client = await inside(instance);
    const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    client.socket.pause();
    client.socket.write(head(instance, "GET /"));
    const closed = new Promise((resolve) => client.socket.once("close", resolve));
    while (bodyOf(client.received).length < size && !client.socket.destroyed) {
      const more = Promise.race([new Promise((resolve) => client.socket.once("data", resolve)), closed]);
      client.socket.resume();
      await more;
      client.socket.pause();
      // Time for the host's close to arrive.
      for (let i = 0; i < 50; i++) await turn();
    }
    client.socket.resume();
    expect(bodyOf(client.received).length).toBe(size);
    expect([client.error, client.socket.destroyed]).toEqual([undefined, false]);
    await vi.waitFor(() => expect(instance.uses).toMatchObject([{ status: 200 }]));
  });

  it("before the body is through does not end the connection", async () => {
    const host = await httpsHost((_request, response) => response.end("hello"));
    const instance = await start(host.port);
    const client = await inside(instance);
    client.socket.write(head(instance, "POST /", `${GOOD}Content-Length: 200000\r\n`));
    await client.until("hello");
    client.received = "";
    client.socket.write("x".repeat(200_000) + head(instance, "GET /"));
    await client.until("hello");
    expect(instance.uses[0]).toMatchObject({ method: "POST", status: 200 });
  });
});

describe("the limits", () => {
  it("close a connection whose handshake does not end", async () => {
    const instance = await start(1);
    const client = new Client(await connected(instance));
    await instance.timers.fire(LIMITS.handshakeMs);
    expect(await client.all()).toBe("");
  });

  it("close a connection without a whole head, after the handshake and after an answer", async () => {
    const instance = await start((await httpsHost()).port);
    const first = await inside(instance);
    first.socket.write("GET / HTTP/1.1\r\nX-Slow: ");
    await instance.timers.fire(LIMITS.nextRequestMs);
    expect(await first.all()).toBe("");
    const second = await inside(instance);
    second.socket.write(head(instance, "GET /"));
    await second.until("hello");
    await instance.timers.fire(LIMITS.nextRequestMs);
    await second.closed;
  });

  it("do not run while a request does", async () => {
    const asked = deferred();
    const host = await httpsHost(() => asked.resolve());
    const instance = await start(host.port);
    const client = await inside(instance);
    client.socket.write(head(instance, "GET /"));
    await asked.promise;
    for (const ms of Object.values(LIMITS)) expect(instance.timers.running(ms)).toBe(0);
  });

  it("count these connections too", async () => {
    const instance = await start((await httpsHost()).port, {}, { limits: { ...LIMITS, connections: 1 } });
    await inside(instance);
    expect(await (await open(instance)).all()).toBe("");
  });
});

describe("a failure ends one connection and nothing else", () => {
  /** A host whose answer to `/slow` stays open, and which never answers `/silent`. */
  const mixed = (): Promise<Host> =>
    httpsHost((request, response) => {
      if (request.url === "/silent") return;
      if (request.url === "/slow") response.write("part");
      else hello(request, response);
    });
  const cases: [string, (instance: Instance, host: Host) => Promise<void>][] = [
    ["a reset by the client during the handshake", async (i) => void (await connected(i)).resetAndDestroy()],
    [
      "a reset by the client in a record of its handshake",
      async (i) => {
        const raw = await connected(i);
        raw.write(Buffer.from([0x16, 3, 1, 2, 0, 1]), () => raw.resetAndDestroy());
        await once(raw, "close");
      },
    ],
    [
      "a reset by the client in a head",
      async (i) => {
        const client = await inside(i);
        await new Promise((resolve) => client.socket.write("GET / HTTP/1.1\r\nHo", resolve));
        client.raw.resetAndDestroy();
        await client.closed;
      },
    ],
    [
      "a reset by the client in a body",
      async (i, host) => {
        const client = await inside(i);
        client.socket.write(`${head(i, "POST /silent", `${GOOD}Content-Length: 100\r\n`)}part`);
        await vi.waitFor(() => expect(host.requests[0]?.body).toBe("part"));
        client.raw.resetAndDestroy();
        await vi.waitFor(() => expect(i.uses).toMatchObject([{ path: "/silent", status: "failed" }]));
      },
    ],
    [
      "a reset by the client in an answer",
      async (i) => {
        const client = await inside(i);
        client.socket.write(head(i, "GET /slow"));
        await client.until("part");
        client.raw.resetAndDestroy();
        await vi.waitFor(() => expect(i.uses).toMatchObject([{ path: "/slow", status: 200 }]));
      },
    ],
    [
      "a reset by the host in a body",
      async (i, host) => {
        const client = await inside(i);
        client.socket.write(`${head(i, "POST /silent", `${GOOD}Content-Length: 100\r\n`)}part`);
        await vi.waitFor(() => expect(host.requests[0]?.body).toBe("part"));
        host.raws[0]!.resetAndDestroy();
        expectOwn(await client.all(), 502, HOST);
      },
    ],
    [
      "a reset by the host in an answer",
      async (i, host) => {
        const client = await inside(i);
        client.socket.write(head(i, "GET /slow"));
        await client.until("part");
        host.raws[0]!.resetAndDestroy();
        await client.closed;
        expect(client.ended).toBe(false);
      },
    ],
  ];
  it.each(cases)("%s", async (_what, fail) => {
    const host = await mixed();
    const instance = await start(host.port);
    await fail(instance, host);
    expect(status(await ask(instance, head(instance, "GET /")))).toBe(200);
  });

  it.each(["POST /silent", "GET /slow"])("a reset by the host is reported once: %s", async (line) => {
    const host = await mixed();
    const instance = await start(host.port);
    const client = await inside(instance);
    client.socket.write(head(instance, line));
    if (line === "GET /slow") await client.until("part");
    else await vi.waitFor(() => expect(host.requests).toHaveLength(1));
    host.raws[0]!.resetAndDestroy();
    await client.closed;
    expect(instance.codes).toEqual(["ECONNRESET"]);
  });

  it("keeps the names it started with, and calls an owner of a class as that object", async () => {
    class Owner implements EgressSecrets {
      readonly authority = ours;
      readonly names = ["openai"];
      readonly seen: string[] = [];
      async current() {
        return this.names.length === 0 ? [OPENAI] : [];
      }
      async value() {
        return this.names.length === 0 ? VALUE : undefined;
      }
      onUse({ secret }: SecretUse) {
        this.seen.push(`use ${secret}`);
      }
      onMisuse({ secret, place }: SecretMisuse) {
        this.seen.push(`misuse ${secret} ${place}`);
      }
    }
    const owner = new Owner();
    const host = await httpsHost();
    const instance = await start(host.port, {}, {}, (options) => startEgressProxyTrusting({ ...options, secrets: owner }, [theirs.certificate]));
    owner.names.length = 0;
    expect(status(await ask(instance, head(instance, "GET /")))).toBe(200);
    expect(host.bytes()).toContain(VALUE);
    expectOwn(await send(instance, head(instance, "GET /", `X-Other: ${PLACEHOLDER}\r\n`)), 403, /placeholder/);
    await vi.waitFor(() => expect(owner.seen).toEqual(["use openai", "misuse openai header"]));
  });

  it("a credentialsFor that rejects gives the CONNECT 502", async () => {
    const host = await httpsHost();
    const credentialsFor = vi.fn(ours.credentialsFor).mockRejectedValueOnce(new Error(VALUE));
    const instance = await start(host.port, { authority: { ...ours, credentialsFor } });
    const response = await (await open(instance, `CONNECT ${HOST}:${host.port} HTTP/1.1\r\nHost: x\r\n${AUTH}\r\n`)).all();
    expect(status(response)).toBe(502);
    expect(bodyOf(response)).toMatch(/^[^\n]+\n$/);
    expect(instance.codes).toEqual(["UNKNOWN"]);
    expect(status(await ask(instance, head(instance, "GET /")))).toBe(200);
  });

  it("a callback that throws or rejects changes nothing", async () => {
    const fails = [() => { throw Object.assign(new Error(VALUE), { code: "EMARK" }); }, () => Promise.reject(new Error(VALUE)) as never];
    for (const fail of fails) {
      const instance = await start((await httpsHost()).port, { onUse: fail, onMisuse: fail }, { onRefusal: fail, onError: fail });
      const client = await inside(instance);
      client.socket.write(head(instance, "GET /"));
      await client.until("hello");
      client.received = "";
      client.socket.write(head(instance, "GET /", `X-Other: ${PLACEHOLDER}\r\n`));
      expectOwn(await client.all(), 403, /placeholder/);
      expectOwn(await send(instance, head(instance, "GET /", "Upgrade: x\r\n")), 403, /upgrade/);
      expectOwn(await send(instance, "nonsense\r\n\r\n"), 400, /not valid/);
    }
  });
});

describe("close()", () => {
  it("ends a connection in its handshake", async () => {
    const instance = await start(1);
    const client = new Client(await connected(instance));
    await instance.proxy.close();
    await client.closed;
  });

  it("ends one that waits for the secrets, for the host and in an answer, and records a value that went out", async () => {
    const host = await httpsHost((request, response) => void (request.url === "/slow" && response.write("part")));
    let current: EgressSecrets["current"] = async () => [OPENAI];
    const instance = await start(host.port, { current: () => current() });
    const [idle, silent, slow, waiting] = [await inside(instance), await inside(instance), await inside(instance), await inside(instance)];
    silent.socket.write(head(instance, "GET /silent"));
    slow.socket.write(head(instance, "GET /slow"));
    await slow.until("part");
    await vi.waitFor(() => expect(host.requests).toHaveLength(2));
    const asked = deferred();
    current = () => (asked.resolve(), never());
    waiting.socket.write(head(instance, "GET /waiting"));
    await asked.promise;
    await instance.proxy.close();
    await Promise.all([idle, silent, slow, waiting].map((client) => client.closed));
    await vi.waitFor(() => expect(host.sockets.every((socket) => socket.destroyed)).toBe(true));
    expect(instance.uses.map(({ path, status: got }) => [path, got]).sort()).toEqual([["/silent", "failed"], ["/slow", 200]]);
    expect(host.connections()).toBe(2);
  });
});
