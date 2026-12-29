import { readdir, readFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { join, relative } from "node:path";
import { type Duplex, duplexPair } from "node:stream";
import * as tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { systemClock } from "../src/clock.js";
import { createEgressAuthority } from "../src/egress/authority.js";
import { type EgressSecrets, endTls, type SecretMisuse, type TlsEndInstance } from "../src/egress/tls-end.js";

/** Set by a test that has a host: takes the instance's side of a connection to it. */
let dialed: ((there: Duplex) => void) | undefined;
vi.mock("node:tls", async (original) => {
  const actual = await original<typeof import("node:tls")>();
  const connect = (options: tls.ConnectionOptions): tls.TLSSocket => {
    if (options.host === undefined || dialed === undefined) return actual.connect(options);
    const [here, there] = duplexPair();
    dialed(there);
    return actual.connect({ ...options, socket: here });
  };
  return { ...actual, connect };
});

// In memory, without a port, so that `klyro prove` can run them. test/egress-tls.test.ts has the rest, with a real host.

const HOST = "api.example.com";
const OPENAI = { secret: "openai", hosts: [HOST], header: "Authorization", prefix: "Bearer" };
const GOOD = "Authorization: Bearer klyro-secret:openai\r\n";

class Failure extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const open: { destroy(): unknown }[] = [];
afterEach(() => {
  for (const socket of open.splice(0)) socket.destroy();
  dialed = undefined;
});

/** Sends `request` inside TLS as a client that names `servername`, and gives what came back until the end. Without `host`, no request may get as far as a dial; with it, one gets the answer of a host that keeps the bytes it was sent in `host.bytes`, or whose connection ends with `host.breaks` as it opens. */
async function send(request: string, secrets: Partial<EgressSecrets> = {}, servername = HOST, host?: { bytes: string; breaks?: Error }) {
  const authority = await createEgressAuthority({ hosts: [HOST], clock: systemClock });
  if (host !== undefined) {
    // It never listens. test/proof.test.ts takes a suite with the usual factory call for one that binds a port.
    const server = new tls.Server(await authority.credentialsFor(HOST), (secure) => {
      secure.on("error", () => {});
      secure.on("data", (chunk: Buffer) => {
        host.bytes += chunk.toString("latin1");
        if (host.bytes.includes("\r\n\r\n")) secure.end("HTTP/1.1 204 No Content\r\n\r\n");
      });
    });
    dialed = (hostSide) => {
      open.push(hostSide);
      server.emit("connection", hostSide);
    };
  }
  const misuses: SecretMisuse[] = [];
  const codes: unknown[] = [];
  const addressesOf = vi.fn(async () => [{ address: "192.0.2.1", family: 4 }]);
  const instance: TlsEndInstance = {
    secrets: { authority, names: ["openai"], current: async () => [OPENAI], value: async () => undefined, onMisuse: (misuse) => misuses.push(misuse), ...secrets },
    names: ["openai"],
    hostAuthorities: host && [authority.certificate],
    limits: { handshakeMs: 1, nextRequestMs: 1, secretMs: 1, dialMs: 1 },
    after: () => () => {},
    step: (_client, _ms, _late, work) => work(new AbortController().signal),
    failure: (text, status) => new Failure(text, status),
    statusOf: (error) => (error instanceof Failure ? error.status : undefined),
    addressesOf,
    onUpgrade: () => {},
    track: (target) => {
      if (host === undefined) throw new Error("nothing may be dialed");
      open.push(target);
      // As the real one does, so that no error goes unhandled.
      target.on("error", () => {});
      const { breaks } = host;
      if (breaks !== undefined) target.once("secureConnect", () => target.destroy(breaks));
      return target;
    },
    report: (error) => codes.push((error as { code?: unknown }).code),
    tell: (callback) => void callback(),
  };
  const [here, there] = duplexPair();
  const client = here as unknown as Socket;
  endTls(instance, client, HOST, 443, await authority.credentialsFor(HOST)).emit("connection", client);
  const socket = tls.connect({ socket: there, ca: authority.certificate, servername, checkServerIdentity: () => undefined });
  open.push(here, there, socket);
  let received = "";
  socket.on("data", (chunk: Buffer) => (received += chunk.toString()));
  socket.on("error", () => {});
  const ended = new Promise((resolve) => {
    socket.once("end", resolve);
    socket.once("close", resolve);
    here.once("close", resolve);
  });
  socket.write(request);
  await ended;
  return { received, misuses, codes, addressesOf };
}

describe("a request inside the TLS that the proxy ends", () => {
  it("is refused by the rules before the host is looked up", async () => {
    const { received, misuses, addressesOf } = await send(`GET / HTTP/1.1\r\nHost: ${HOST}\r\nX-Other: klyro-secret:openai\r\n\r\n`);
    expect(received).toMatch(/^HTTP\/1\.1 403 Forbidden\r\nConnection: close\r\n/);
    expect(received).toContain("(placeholder): the secret openai may only be the whole value of its own header");
    expect(misuses).toEqual([{ secret: "openai", host: HOST, place: "header" }]);
    expect(addressesOf).not.toHaveBeenCalled();
  });

  it("is refused when it is a CONNECT, or no HTTP", async () => {
    expect((await send(`CONNECT ${HOST}:443 HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`)).received).toMatch(/^HTTP\/1\.1 400 [^]*\(method\)/);
    const { received, codes } = await send("nonsense\r\n\r\n");
    expect(received).toMatch(/^HTTP\/1\.1 400 [^]*not valid HTTP/);
    expect(codes).toHaveLength(1);
  });

  it("is not sent when its secret has no value", async () => {
    const { received, addressesOf } = await send(`GET / HTTP/1.1\r\nHost: ${HOST}\r\n${GOOD}\r\n`);
    expect(received).toMatch(/^HTTP\/1\.1 502 [^]*no usable value/);
    expect(addressesOf).toHaveBeenCalledTimes(1);
  });

  // HostRequest relies on a property that Node does not document: these fail when a Node reads it another way.
  it.each(["POST", "PUT", "DELETE", "GET"])("reaches the host with no framing added to a %s without a body", async (method) => {
    const host = { bytes: "" };
    const { received } = await send(`${method} /a HTTP/1.1\r\nHost: ${HOST}\r\nX-One: 1\r\nConnection: close\r\n\r\n`, {}, HOST, host);
    expect(host.bytes).toBe(`${method} /a HTTP/1.1\r\nHost: ${HOST}\r\nX-One: 1\r\nConnection: close\r\n\r\n`);
    expect(received).toMatch(/^HTTP\/1\.1 204 /);
  });

  it("is not sent, and the error is reported once, when the connection to the host breaks as it opens", async () => {
    const host = { bytes: "", breaks: Object.assign(new Error("broken"), { code: "EMARK" }) };
    const { received, codes } = await send(`GET / HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`, {}, HOST, host);
    expect(received).toMatch(/^HTTP\/1\.1 502 [^]*lost its connection/);
    expect([host.bytes, codes]).toEqual(["", ["EMARK"]]);
  });

  it("gets no answer from a server the client did not name", async () => {
    const { received, addressesOf } = await send(`GET / HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`, {}, "evil.example.com");
    expect(received).toBe("");
    expect(addressesOf).not.toHaveBeenCalled();
  });
});

it("is given other authorities for a host's certificate by no code but the tests", async () => {
  const src = join(import.meta.dirname, "..", "src");
  const files = (await readdir(src, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name)).map((entry) => join(entry.parentPath, entry.name));
  const texts = await Promise.all(files.map(async (file) => ({ file: relative(src, file), text: await readFile(file, "utf8") })));
  const naming = (word: string) => texts.filter(({ text }) => text.includes(word)).map(({ file }) => file).sort();
  // serve.ts, which starts the instances of sessions, must never be in either list.
  expect(naming("startEgressProxyTrusting")).toEqual([join("egress", "proxy.ts")]);
  expect(naming("hostAuthorities")).toEqual([join("egress", "proxy.ts"), join("egress", "tls-end.ts")]);
});
