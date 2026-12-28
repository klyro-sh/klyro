import type { Socket } from "node:net";
import { duplexPair } from "node:stream";
import * as tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { systemClock } from "../src/clock.js";
import { createEgressAuthority } from "../src/egress/authority.js";
import { type EgressSecrets, endTls, type SecretMisuse, type TlsEndInstance } from "../src/egress/tls-end.js";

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
});

/** Sends `request` inside TLS as a client that names `servername`, and gives what came back until the end. No request here gets as far as a dial. */
async function send(request: string, secrets: Partial<EgressSecrets> = {}, servername = HOST) {
  const authority = await createEgressAuthority({ hosts: [HOST], clock: systemClock });
  const misuses: SecretMisuse[] = [];
  const codes: unknown[] = [];
  const addressesOf = vi.fn(async () => [{ address: "192.0.2.1", family: 4 }]);
  const instance: TlsEndInstance = {
    secrets: { authority, names: ["openai"], current: async () => [OPENAI], value: async () => undefined, onMisuse: (misuse) => misuses.push(misuse), ...secrets },
    names: ["openai"],
    hostAuthorities: undefined,
    limits: { handshakeMs: 1, nextRequestMs: 1, secretMs: 1, dialMs: 1 },
    after: () => () => {},
    step: (_client, _ms, _late, work) => work(new AbortController().signal),
    failure: (text, status) => new Failure(text, status),
    statusOf: (error) => (error instanceof Failure ? error.status : undefined),
    addressesOf,
    onUpgrade: () => {},
    track: () => {
      throw new Error("nothing may be dialed");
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

  it("gets no answer from a server the client did not name", async () => {
    const { received, addressesOf } = await send(`GET / HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`, {}, "evil.example.com");
    expect(received).toBe("");
    expect(addressesOf).not.toHaveBeenCalled();
  });
});
