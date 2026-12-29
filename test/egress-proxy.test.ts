import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, connect, createServer, type NetConnectOpts, type Server, Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Address, SESSION_PORTS } from "../src/egress/addresses.js";
import { type EgressProxy, type EgressProxyOptions, type EgressRefusal, startEgressProxy } from "../src/egress/proxy.js";

// These bind a local port, which a worker's sandbox refuses (test/local-port-suites.json).

/** Every port the proxy dialed, the proxy's last socket to a target, and the ports where a dial never gets an answer. */
const net = vi.hoisted(() => ({ dialed: [] as number[], last: undefined as Socket | undefined, silent: new Set<number>() }));

vi.mock("node:net", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:net")>();
  return {
    ...original,
    connect: (options: NetConnectOpts) => {
      const { port } = options as { port: number | string };
      net.dialed.push(Number(port));
      net.last = net.silent.has(Number(port)) ? Object.assign(new original.Socket(), { connecting: true }) : original.connect(options);
      return net.last;
    },
  };
});

const TOKEN = "egress-token-of-this-test".padEnd(32, "-");
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  net.dialed = [];
  net.silent.clear();
});

const basic = (user: string, token: string): string => `Proxy-Authorization: Basic ${Buffer.from(`${user}:${token}`).toString("base64")}\r\n`;
const AUTH = basic("klyro", TOKEN);

const answer = (...addresses: string[]): Address[] => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
const LOOPBACK = async (): Promise<Address[]> => answer("127.0.0.1");

async function start(hosts: string[], options: Partial<EgressProxyOptions> = {}): Promise<EgressProxy> {
  const proxy = await startEgressProxy({ port: 0, token: TOKEN, hosts, resolve: LOOPBACK, ...options });
  cleanups.push(() => proxy.close());
  return proxy;
}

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

interface Seen {
  method: string;
  url: string;
  headers: string[];
  body: string;
}

/** An HTTP target that answers "hello" and keeps every request it parsed. */
async function web(): Promise<{ port: number; requests: Seen[]; connections: () => number }> {
  const requests: Seen[] = [];
  let connections = 0;
  const server = createHttpServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      requests.push({ method: request.method!, url: request.url!, headers: request.rawHeaders, body });
      response.end("hello");
    });
  });
  server.on("connection", () => connections++);
  return { port: await listen(server), requests, connections: () => connections };
}

/** A TCP target that hands each connection to `serve`. */
const tcp = (serve: (socket: Socket) => void): Promise<number> => listen(createServer({ allowHalfOpen: true }, serve));
const echo = (): Promise<number> => tcp((socket) => socket.pipe(socket));

/** An open connection to a proxy, with everything it received. */
class Client {
  received = "";
  readonly closed: Promise<unknown>;
  constructor(readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => (this.received += chunk.toString("latin1")));
    socket.on("error", () => {});
    this.closed = new Promise((resolve) => socket.once("close", resolve));
  }
  /** Waits until what arrived holds `text`. */
  async until(text: string): Promise<string> {
    while (!this.received.includes(text)) {
      if (this.socket.destroyed) throw new Error(`closed before "${text}": ${this.received}`);
      await Promise.race([once(this.socket, "data"), this.closed]);
    }
    return this.received;
  }
}

async function open(proxy: EgressProxy, text = ""): Promise<Client> {
  const socket = new Socket({ allowHalfOpen: true });
  socket.connect(proxy.port, "127.0.0.1");
  cleanups.push(() => socket.destroy());
  await once(socket, "connect");
  const client = new Client(socket);
  socket.on("end", () => socket.end());
  if (text !== "") socket.write(text);
  return client;
}

/** Sends one request and returns all that came back until the connection closed. */
async function send(proxy: EgressProxy, text: string): Promise<string> {
  const client = await open(proxy, text);
  await client.closed;
  return client.received;
}

const status = (response: string): number => Number(response.split(" ")[1]);
const bodyOf = (response: string): string => response.slice(response.indexOf("\r\n\r\n") + 4);

const plain = (url: string, more = "", auth = AUTH): string => `GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nConnection: close\r\n${auth}${more}\r\n`;
const connectTo = (target: string, auth = AUTH): string => `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`;

/** Opens a tunnel and drops the 200's head from what it received. */
async function tunnel(proxy: EgressProxy, target: string): Promise<Client> {
  const client = await open(proxy, connectTo(target));
  await client.until("\r\n\r\n");
  expect(status(client.received)).toBe(200);
  client.received = bodyOf(client.received);
  return client;
}

/** A promise with its resolver, for a lookup a test answers by hand. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
/** The proxy's limit timers, which run only when a test fires them. */
function handTimers() {
  const armed: { ms: number; run: (() => void) | undefined }[] = [];
  let changed = deferred<void>();
  return {
    after: (ms: number, fn: () => void) => {
      const timer: (typeof armed)[number] = { ms, run: fn };
      armed.push(timer);
      changed.resolve();
      changed = deferred<void>();
      return () => {
        timer.run = undefined;
      };
    },
    /** Waits until `count` timers of `ms` were ever started, then runs those not cancelled. */
    fire: async (ms: number, count: number): Promise<void> => {
      while (armed.filter((t) => t.ms === ms).length < count) await changed.promise;
      for (const timer of armed.filter((t) => t.ms === ms)) timer.run?.();
    },
  };
}
const never = (): Promise<never> => new Promise(() => {});

describe("an allowed host", () => {
  it("is reached by a plain request", async () => {
    const target = await web();
    const response = await send(await start(["allowed.test", `127.0.0.1:${target.port}`]), plain(`http://allowed.test:${target.port}/a?b=c`));
    expect(status(response)).toBe(200);
    expect(response).toContain("hello");
    expect(target.requests).toMatchObject([{ method: "GET", url: "/a?b=c", body: "" }]);
  });

  it("is reached by CONNECT, and the tunnel changes no byte in either direction", async () => {
    const bytes = Buffer.alloc(300_000, Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
    const port = await echo();
    const client = await tunnel(await start(["allowed.test", `127.0.0.1:${port}`]), `allowed.test:${port}`);
    client.socket.end(bytes);
    await client.closed;
    expect(Buffer.from(client.received, "latin1").equals(bytes)).toBe(true);
  });

  it("gets what a client sent together with its CONNECT", async () => {
    const port = await echo();
    const client = await open(await start(["allowed.test", `127.0.0.1:${port}`]), `${connectTo(`allowed.test:${port}`)}early`);
    expect(await client.until("early")).toMatch(/^HTTP\/1\.1 200 /);
  });

  it("is reached at the allowed one of its addresses", async () => {
    const target = await web();
    const proxy = await start(["allowed.test", `127.0.0.1:${target.port}`], { resolve: async () => answer("169.254.169.254", "127.0.0.2", "127.0.0.1", "::1") });
    expect(status(await send(proxy, plain(`http://allowed.test:${target.port}/`)))).toBe(200);
    const client = await tunnel(proxy, `allowed.test:${target.port}`);
    client.socket.write("GET / HTTP/1.0\r\n\r\n");
    await client.until("hello");
    expect(target.requests).toHaveLength(2);
  });

  it("is localhost when the list has it, and not otherwise", async () => {
    const target = await web();
    const url = `http://localhost:${target.port}/`;
    expect(status(await send(await start([`localhost:${target.port}`]), plain(url)))).toBe(200);
    expect(status(await send(await start(["allowed.test"]), plain(url)))).toBe(403);
    expect(target.requests).toHaveLength(1);
  });

  it("is an unusual spelling of a listed address on a plain request, and not on CONNECT", async () => {
    const target = await web();
    const proxy = await start([`127.0.0.1:${target.port}`]);
    expect(status(await send(proxy, plain(`http://0x7f.1:${target.port}/`)))).toBe(200);
    expect(status(await send(proxy, connectTo(`0x7f.1:${target.port}`)))).toBe(403);
    expect(target.connections()).toBe(1);
  });
});

describe("a refused request gets 403 and dials nothing", () => {
  it.each([
    ["a host off the list", ["allowed.test"], "other.test"],
    ["the name under a wildcard", ["*.example.com"], "example.com"],
    ["another port than the listed one", ["allowed.test:1"], "allowed.test"],
    ["an address off the list", ["allowed.test", "10.0.0.1"], "127.0.0.1"],
    ["an address only a wildcard would match", ["*.0.0.1"], "127.0.0.1"],
    ["IPv6 loopback", ["127.0.0.1", "localhost"], "[::1]"],
    ["an IPv4 address inside an IPv6 one", ["127.0.0.1", "localhost"], "[::ffff:127.0.0.1]"],
  ])("%s", async (_what, hosts, host) => {
    const target = await web();
    const refusals: EgressRefusal[] = [];
    const proxy = await start(hosts, { onRefusal: (r) => refusals.push(r) });
    for (const request of [plain(`http://${host}:${target.port}/`), connectTo(`${host}:${target.port}`)]) {
      const response = await send(proxy, request);
      expect(status(response)).toBe(403);
      expect(bodyOf(response)).toMatch(/^Klyro's egress proxy refused this request: \S+ is not on the list of allowed hosts\.\n$/);
    }
    expect(refusals.map((r) => r.reason)).toEqual(["not-listed", "not-listed"]);
    expect(net.dialed).toEqual([]);
    expect(target.connections()).toBe(0);
  });

  it("a plain request that asks for an upgrade", async () => {
    const target = await web();
    const proxy = await start(["allowed.test", `127.0.0.1:${target.port}`]);
    const upgrade = `GET http://allowed.test:${target.port}/ HTTP/1.1\r\nHost: allowed.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${AUTH}\r\n`;
    expect(status(await send(proxy, upgrade))).toBe(403);
    expect(net.dialed).toEqual([]);
  });

  const own = Object.values(networkInterfaces()).flatMap((all) => all ?? []).filter((i) => !i.internal);
  it.each([
    "127.0.0.1", "127.0.0.2", "::1", "0.0.0.0", "169.254.169.254", "fd00:ec2::254", "100.100.100.100", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "224.0.0.1",
    ...own.slice(0, 1).map((i) => i.address),
  ])("an allowed name that resolves to %s", async (address) => {
    const target = await web();
    const proxy = await start(["allowed.test"], { resolve: async () => answer(address) });
    for (const request of [plain(`http://allowed.test:${target.port}/`), connectTo(`allowed.test:${target.port}`)]) {
      const response = await send(proxy, request);
      expect(status(response)).toBe(403);
      expect(response).not.toContain(address);
    }
    expect(net.dialed).toEqual([]);
  });

  it("an allowed name that resolves to a listed address, on another port than its entry's", async () => {
    const proxy = await start(["allowed.test", "127.0.0.1:3000"]);
    expect(status(await send(proxy, plain("http://allowed.test:3001/")))).toBe(403);
    expect(status(await send(proxy, connectTo("allowed.test:3001")))).toBe(403);
    expect(net.dialed).toEqual([]);
  });
});

describe("a session's port on this machine", () => {
  /** Listens on a port of the range, the last one that nothing holds. The listen is the check, so nothing can take the port in between. */
  async function listenInRange(server: Server): Promise<number> {
    for (let port: number = SESSION_PORTS.last; port >= SESSION_PORTS.first; port--) {
      try {
        return await listen(server, port);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      }
    }
    throw new Error("no port of the range is free");
  }

  it("is reached by no request, though the list names the machine, while another port is", async () => {
    let inside = 0;
    const port = await listenInRange(createServer(() => inside++));
    const target = await web();
    const refusals: EgressRefusal[] = [];
    const proxy = await start(["localhost", "127.0.0.1"], { onRefusal: (refusal) => refusals.push(refusal) });
    for (const host of ["localhost", "127.0.0.1"]) {
      expect(status(await send(proxy, connectTo(`${host}:${port}`))), host).toBe(403);
      expect(status(await send(proxy, plain(`http://${host}:${port}/`))), host).toBe(403);
      expect(status(await send(proxy, plain(`http://${host}:${target.port}/`))), host).toBe(200);
      const client = await tunnel(proxy, `${host}:${target.port}`);
      client.socket.write("GET / HTTP/1.0\r\n\r\n");
      await client.until("hello");
    }
    expect(refusals).toEqual(["localhost", "localhost", "127.0.0.1", "127.0.0.1"].map((host) => ({ host, port, reason: "address" })));
    expect(net.dialed).not.toContain(port);
    expect(inside).toBe(0);
    expect(target.requests).toHaveLength(4);
  });
});

describe("DNS rebinding", () => {
  it.each(["plain", "CONNECT"])("asks once and dials only the first answer: %s", async (kind) => {
    const target = await web();
    const resolve = vi.fn(async () => answer("127.0.0.2")).mockImplementationOnce(LOOPBACK);
    const proxy = await start(["allowed.test", `127.0.0.1:${target.port}`], { resolve });
    if (kind === "plain") expect(status(await send(proxy, plain(`http://allowed.test:${target.port}/`)))).toBe(200);
    else await tunnel(proxy, `allowed.test:${target.port}`);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(target.connections()).toBe(1);
  });
});

describe("the token", () => {
  it.each([
    ["none", "", 407],
    ["a wrong user", basic("other", TOKEN), 407],
    ["a wrong token", basic("klyro", `${TOKEN}x`), 407],
    ["an empty token", basic("klyro", ""), 407],
    ["one that is not Basic", `Proxy-Authorization: Bearer ${TOKEN}\r\n`, 400],
  ])("%s gets no lookup and no dial", async (_what, auth, code) => {
    const target = await web();
    const resolve = vi.fn(LOOPBACK);
    const proxy = await start(["allowed.test", `127.0.0.1:${target.port}`], { resolve });
    for (const request of [plain(`http://allowed.test:${target.port}/`, "", auth), connectTo(`allowed.test:${target.port}`, auth)]) {
      const response = await send(proxy, request);
      expect(status(response)).toBe(code);
      expect(response).not.toContain(TOKEN);
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(net.dialed).toEqual([]);
  });

  it("never reaches the target", async () => {
    const target = await web();
    await send(await start([`127.0.0.1:${target.port}`]), plain(`http://127.0.0.1:${target.port}/`));
    const headers = target.requests[0]!.headers.join("\n").toLowerCase();
    expect(headers).not.toContain("proxy-authorization");
    expect(headers).not.toContain(Buffer.from(`klyro:${TOKEN}`).toString("base64").toLowerCase());
  });

  it("must have 32 characters, checked before the port opens, and the error holds no part of it", async () => {
    const target = await web();
    const short = "abcdefgh-middle-of-it--stuvwxyz";
    expect(short).toHaveLength(31);
    for (const token of ["", short]) {
      // The target's port is taken, which would be EADDRINUSE.
      const error = (await startEgressProxy({ port: target.port, token, hosts: [] }).catch((e: unknown) => e)) as Error;
      expect(error.message).toBe("The egress proxy's token is too short: it needs at least 32 characters");
      expect(error).not.toHaveProperty("code");
    }
    const error = (await startEgressProxy({ port: 0, token: short, hosts: [] }).catch((e: unknown) => e)) as Error;
    for (const part of [short, short.slice(0, 8), short.slice(-8)]) expect(`${error.stack}`).not.toContain(part);
    const long = `${short}~`;
    const proxy = await start([`127.0.0.1:${target.port}`], { token: long });
    expect(status(await send(proxy, plain(`http://127.0.0.1:${target.port}/`, "", basic("klyro", long))))).toBe(200);
  });
});

describe("the head of a plain request", () => {
  const values = (seen: Seen, name: string): string[] => seen.headers.filter((_, i, all) => i % 2 === 1 && all[i - 1]!.toLowerCase() === name);

  it.each([
    ["a foreign Host", "HTTP/1.1", "Host: evil.test\r\n"],
    ["a second Host", "HTTP/1.1", "Host: allowed.test\r\nHost: evil.test\r\n"],
    ["a Host named in Connection", "HTTP/1.1", "Host: evil.test\r\nConnection: host\r\n"],
    ["HTTP/1.0 without a Host", "HTTP/1.0", ""],
  ])("names the checked host: %s", async (_what, version, headers) => {
    const target = await web();
    const proxy = await start(["allowed.test", `127.0.0.1:${target.port}`]);
    const response = await send(proxy, `GET http://Allowed.test.:${target.port}/ ${version}\r\n${headers}Connection: close\r\n${AUTH}\r\n`);
    expect(status(response)).toBe(200);
    expect(values(target.requests[0]!, "host")).toEqual([`allowed.test:${target.port}`]);
  });

  it("loses the headers its Connection names", async () => {
    const target = await web();
    const proxy = await start([`127.0.0.1:${target.port}`]);
    await send(proxy, plain(`http://127.0.0.1:${target.port}/`, "Connection: X-One , x-two\r\nX-One: 1\r\nx-TWO: 2\r\nX-Three: 3\r\n"));
    const [seen] = target.requests;
    expect([values(seen!, "x-one"), values(seen!, "x-two"), values(seen!, "x-three")]).toEqual([[], [], ["3"]]);
  });

  it("gets 400 with no dial without a Host on HTTP/1.1", async () => {
    const proxy = await start(["127.0.0.1"]);
    expect(status(await send(proxy, `GET http://127.0.0.1:1/ HTTP/1.1\r\n${AUTH}\r\n`))).toBe(400);
    expect(net.dialed).toEqual([]);
  });

  const SECOND = "GET /second HTTP/1.1\r\nHost: evil.test\r\n\r\n";
  it.each([
    ["a chunked GET", "GET", `Transfer-Encoding: chunked\r\n`, `${SECOND.length.toString(16)}\r\n${SECOND}\r\n0\r\n\r\n`],
    ["a GET that names Content-Length in Connection", "GET", `Connection: content-length\r\nContent-Length: ${SECOND.length}\r\n`, SECOND],
    ["a DELETE that names Content-Length in Connection", "DELETE", `Connection: content-length\r\nContent-Length: ${SECOND.length}\r\n`, SECOND],
    ["a chunked GET that names Transfer-Encoding in Connection", "GET", `Connection: transfer-encoding\r\nTransfer-Encoding: chunked\r\n`, `${SECOND.length.toString(16)}\r\n${SECOND}\r\n0\r\n\r\n`],
  ])("keeps a body from becoming a second request: %s", async (_what, method, headers, body) => {
    const target = await web();
    const proxy = await start([`127.0.0.1:${target.port}`]);
    const host = `127.0.0.1:${target.port}`;
    expect(status(await send(proxy, `${method} http://${host}/first HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n${AUTH}${headers}\r\n${body}`))).toBe(200);
    expect(target.requests).toMatchObject([{ method, url: "/first", body: SECOND }]);
  });

  it("never lets a request with both framings reach the target as two", async () => {
    const target = await web();
    const host = `127.0.0.1:${target.port}`;
    await send(await start([host]), `POST http://${host}/first HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n${AUTH}Content-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n${SECOND}`);
    expect(target.requests.filter((r) => r.url !== "/first")).toEqual([]);
    expect(target.requests.length).toBeLessThan(2);
  });

  it.each(["ftp://127.0.0.1/", "https://127.0.0.1/", "/path"])("gets 400 with no dial for the target %s", async (url) => {
    const proxy = await start(["127.0.0.1"]);
    expect(status(await send(proxy, `GET ${url} HTTP/1.1\r\nHost: 127.0.0.1\r\n${AUTH}\r\n`))).toBe(400);
    expect(net.dialed).toEqual([]);
  });
});

it("closes a connection that speaks SOCKS", async () => {
  const client = await open(await start(["127.0.0.1"]));
  client.socket.write(Buffer.from([5, 1, 0]));
  await client.closed;
  expect(net.dialed).toEqual([]);
});

describe("instances", () => {
  it("share neither token, hosts nor connections", async () => {
    const [one, two] = [await web(), await web()];
    const tokens = { first: "1".repeat(32), second: "2".repeat(32) };
    const first = await start([`127.0.0.1:${one.port}`], { token: tokens.first });
    const second = await start([`127.0.0.1:${two.port}`], { token: tokens.second });
    const code = async (proxy: EgressProxy, token: string, port: number) => status(await send(proxy, plain(`http://127.0.0.1:${port}/`, "", basic("klyro", token))));
    expect([await code(first, tokens.first, one.port), await code(first, tokens.first, two.port), await code(first, tokens.second, one.port)]).toEqual([200, 403, 407]);
    expect([await code(second, tokens.second, two.port), await code(second, tokens.second, one.port), await code(second, tokens.first, two.port)]).toEqual([200, 403, 407]);
  });

  it("open a new connection to the target for each plain request", async () => {
    const target = await web();
    const client = await open(await start([`127.0.0.1:${target.port}`]));
    const request = `GET http://127.0.0.1:${target.port}/ HTTP/1.1\r\nHost: x\r\n${AUTH}\r\n`;
    client.socket.write(request);
    await client.until("hello");
    client.received = "";
    client.socket.write(request);
    await client.until("hello");
    expect(target.connections()).toBe(2);
  });

  it("reject a taken port and a bad entry", async () => {
    const port = await echo();
    await expect(startEgressProxy({ port, token: TOKEN, hosts: [] })).rejects.toMatchObject({ code: "EADDRINUSE" });
    await expect(startEgressProxy({ port: 0, token: TOKEN, hosts: ["https://example.com"] })).rejects.toThrow("is not a host");
  });
});

describe("limits", () => {
  it("closes the 257th connection of one instance, while another still serves", async () => {
    const target = await web();
    const full = await start([`127.0.0.1:${target.port}`]);
    const other = await start([`127.0.0.1:${target.port}`]);
    const clients: Client[] = [];
    for (let i = 0; i < 256; i++) clients.push(await open(full));
    await (await open(full)).closed;
    expect(clients.filter((c) => c.socket.destroyed)).toEqual([]);
    expect(status(await send(other, plain(`http://127.0.0.1:${target.port}/`)))).toBe(200);
  });

  it("cuts a head that never ends, and no open tunnel", async () => {
    const timers = handTimers();
    const port = await echo();
    const proxy = await start([`127.0.0.1:${port}`], { after: timers.after });
    const kept = await tunnel(proxy, `127.0.0.1:${port}`);
    const slow = await open(proxy, "GET http://127.0.0.1/ HTTP/1.1\r\nX-Slow: ");
    await timers.fire(10_000, 2);
    await slow.closed;
    kept.socket.write("still here");
    await kept.until("still here");
  });

  it("answers 504 to lookups that hang, and starts no third one", async () => {
    const timers = handTimers();
    const resolve = vi.fn(never);
    const proxy = await start(["allowed.test"], { resolve, after: timers.after });
    const responses = Promise.all([send(proxy, plain("http://allowed.test/")), send(proxy, connectTo("allowed.test:443")), send(proxy, plain("http://allowed.test/"))]);
    await timers.fire(30_000, 3);
    expect((await responses).map(status)).toEqual([504, 504, 504]);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("gives a waiting lookup its turn once one is done", async () => {
    const answers = [deferred<Address[]>(), deferred<Address[]>()];
    let asked = 0;
    const proxy = await start(["allowed.test"], { resolve: () => answers[asked++]!.promise, limits: { lookups: 1 } });
    const responses = [send(proxy, plain("http://allowed.test/")), send(proxy, plain("http://allowed.test/"))];
    answers[0]!.resolve(answer("127.0.0.1"));
    answers[1]!.resolve(answer("127.0.0.1"));
    expect((await Promise.all(responses)).map(status)).toEqual([403, 403]);
    expect(asked).toBe(2);
  });

  it("answers 504 to a dial that hangs", async () => {
    net.silent.add(4444);
    const timers = handTimers();
    const proxy = await start(["127.0.0.1"], { after: timers.after });
    const tunnelled = send(proxy, connectTo("127.0.0.1:4444"));
    await timers.fire(30_000, 1);
    expect(status(await tunnelled)).toBe(504);
    const requested = send(proxy, plain("http://127.0.0.1:4444/"));
    await timers.fire(30_000, 2);
    expect(status(await requested)).toBe(504);
  });

  it("closes a connection that sends a second request before the first one's answer", async () => {
    const resolve = vi.fn(never);
    const request = plain("http://allowed.test/");
    const client = await open(await start(["allowed.test"], { resolve }), request + request);
    await client.closed;
    expect(resolve.mock.calls.length).toBeLessThan(2);
  });
});

describe("failures", () => {
  it("answers 502 to a CONNECT whose dial is refused, and to a name that does not resolve", async () => {
    const taken = createServer().listen(0, "127.0.0.1");
    await once(taken, "listening");
    const { port } = taken.address() as AddressInfo;
    await new Promise((resolve) => taken.close(resolve));
    const refused = await send(await start([`127.0.0.1:${port}`]), connectTo(`127.0.0.1:${port}`));
    expect(status(refused)).toBe(502);
    expect(bodyOf(refused).trim().split("\n")).toHaveLength(1);
    for (const resolve of [async () => [], () => Promise.reject(new Error("no 127.0.0.1")), () => { throw new Error("no 127.0.0.1"); }]) {
      const response = await send(await start(["allowed.test"], { resolve }), plain("http://allowed.test/"));
      expect(status(response)).toBe(502);
      expect(response).not.toContain("127.0.0.1");
    }
  });

  it("gives a client that finished sending the target's whole answer", async () => {
    const whole = "x".repeat(2_000_000);
    const port = await tcp((socket) => {
      socket.resume();
      socket.on("end", () => socket.end(whole));
    });
    const client = await tunnel(await start([`127.0.0.1:${port}`]), `127.0.0.1:${port}`);
    client.socket.end("question");
    await client.closed;
    expect(client.received.length).toBe(whole.length);
  });

  it("cuts the side that is left after 30 seconds without progress, counted from when the other closed", async () => {
    const accepted = deferred<Socket>();
    const targetEnded = deferred<void>();
    const targetClosed = deferred<void>();
    const port = await tcp((socket) => {
      socket.resume();
      socket.once("data", () => accepted.resolve(socket));
      socket.once("end", () => targetEnded.resolve());
      socket.once("close", () => targetClosed.resolve());
    });
    const client = await tunnel(await start([`127.0.0.1:${port}`]), `127.0.0.1:${port}`);
    const left = net.last!;
    const armed = deferred<{ ms: number; run: () => void }>();
    const idle = vi.spyOn(left, "setTimeout").mockImplementation((ms, run) => {
      armed.resolve({ ms, run: run! });
      return left;
    });
    // The target's side never gets rid of its last bytes, as with a target that stops reading.
    const finishing = deferred<void>();
    vi.spyOn(left, "_final").mockImplementation(() => finishing.resolve());
    client.socket.end("question");
    const target = await accepted.promise;
    // A client that only finished sending has not closed: no limit runs while its answer is open.
    await finishing.promise;
    expect(idle).not.toHaveBeenCalled();
    target.end("answer");
    await client.closed;
    expect(client.received).toBe("answer");
    const timer = await armed.promise;
    expect(timer.ms).toBe(30_000);
    expect(left.destroyed).toBe(false);
    timer.run();
    await Promise.all([targetEnded.promise, targetClosed.promise]);
    expect(left.destroyed).toBe(true);
  });

  it("keeps the other connections when a target resets", async () => {
    const target = await web();
    const kept = await echo();
    const resets = await tcp((socket) => socket.once("data", () => socket.resetAndDestroy()));
    const proxy = await start([`127.0.0.1:${kept}`, `127.0.0.1:${resets}`, `127.0.0.1:${target.port}`]);
    const stays = await tunnel(proxy, `127.0.0.1:${kept}`);
    const cut = await tunnel(proxy, `127.0.0.1:${resets}`);
    cut.socket.write("go");
    await cut.closed;
    expect(status(await send(proxy, plain(`http://127.0.0.1:${resets}/`)))).toBeGreaterThanOrEqual(500);
    stays.socket.write("still here");
    await stays.until("still here");
    expect(status(await send(proxy, plain(`http://127.0.0.1:${target.port}/`)))).toBe(200);
  });

  it.each(["plain", "CONNECT"])("does not dial for a client that left during the lookup: %s", async (kind) => {
    const target = await web();
    const asked = deferred<void>();
    const lookup = deferred<Address[]>();
    const resolve = () => (asked.resolve(), lookup.promise);
    const proxy = await start(["allowed.test", "127.0.0.1"], { resolve });
    const client = await open(proxy, kind === "plain" ? plain("http://allowed.test:1/") : connectTo("allowed.test:1"));
    await asked.promise;
    client.socket.destroy();
    await client.closed;
    const served = async () => expect(status(await send(proxy, plain(`http://127.0.0.1:${target.port}/`)))).toBe(200);
    // The proxy reads the end of the first connection before a request sent after it.
    await served();
    lookup.resolve(answer("127.0.0.1"));
    await served();
    expect(net.dialed).toEqual([target.port, target.port]);
  });
});

describe("close()", () => {
  it("during a lookup leads to no dial", async () => {
    const asked = deferred<void>();
    const lookup = deferred<Address[]>();
    const proxy = await start(["allowed.test", "127.0.0.1"], { resolve: () => (asked.resolve(), lookup.promise) });
    const client = await open(proxy, connectTo("allowed.test:1"));
    await asked.promise;
    const closed = proxy.close();
    lookup.resolve(answer("127.0.0.1"));
    await closed;
    await client.closed;
    expect(net.dialed).toEqual([]);
  });

  it("closes both sides of a tunnel whose target never closes its own", async () => {
    const targetEnded = deferred<void>();
    const port = await tcp((socket) => {
      socket.resume();
      socket.on("end", () => targetEnded.resolve());
    });
    const proxy = await start([`127.0.0.1:${port}`], { after: handTimers().after });
    const client = await tunnel(proxy, `127.0.0.1:${port}`);
    const idle = vi.spyOn(Socket.prototype, "setTimeout");
    cleanups.push(() => idle.mockRestore());
    await proxy.close();
    await Promise.all([client.closed, targetEnded.promise]);
    // The limits' timers never fire here, and no side was left to a socket's idle timer: both were closed at once.
    expect(idle).not.toHaveBeenCalled();
    await expect(open(proxy)).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});

describe("what the callbacks get", () => {
  it("is the host, the port and the reason of a refusal, and nothing else of the request", async () => {
    const refusals: EgressRefusal[] = [];
    const proxy = await start(["allowed.test"], { onRefusal: (r) => refusals.push(r) });
    await send(proxy, plain(`http://marker.test:81/marker-path/${TOKEN}?marker-query=${TOKEN}`, `X-Marker: ${TOKEN}\r\n`));
    await send(proxy, connectTo("marker.test:443"));
    await send(proxy, connectTo(`${"a".repeat(1000)}:443`));
    expect(refusals).toEqual([
      { host: "marker.test", port: 81, reason: "not-listed" },
      { host: "marker.test", port: 443, reason: "not-listed" },
      { host: "a".repeat(253), port: 443, reason: "not-listed" },
    ]);
  });

  it("is only the code of an unexpected error, and a callback that throws changes nothing", async () => {
    const codes: string[][] = [];
    const onError = (...args: string[]): void => {
      codes.push(args);
      throw new Error("onError failed");
    };
    // An answer that is no list is an error proxy-chain reports with the whole request, in its requestFailed event.
    const broken = await start(["allowed.test"], { onError, resolve: async () => undefined as never });
    const response = await send(broken, plain(`http://allowed.test/${TOKEN}`));
    expect(status(response)).toBe(500);
    expect(response).not.toContain(TOKEN);
    const onRefusal = (): void => {
      throw Object.assign(new Error(TOKEN), { code: "EMARK" });
    };
    expect(status(await send(await start([], { onError, onRefusal }), plain("http://allowed.test/")))).toBe(403);
    expect(codes).toEqual([["UNKNOWN"], ["EMARK"]]);
  });
});
