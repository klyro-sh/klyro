import * as tls from "node:tls";
import { duplexPair } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HYBRID_GROUP, judgeKeyExchange, probeKeyExchange, readKeyExchange } from "../src/remote/key-exchange.js";

/** Every client socket probeKeyExchange opens, so a test can check it was destroyed. */
const opened: tls.TLSSocket[] = [];
vi.mock("node:tls", async (original) => {
  const real = await original<typeof import("node:tls")>();
  return {
    ...real,
    connect: (...args: Parameters<typeof real.connect>) => {
      const socket = real.connect(...args);
      opened.push(socket);
      return socket;
    },
  };
});

/**
 * TLS over an in-memory stream pair, with an external PSK in place of a
 * certificate: no port, no network, no key files. In TLS 1.3 a PSK handshake
 * (psk_dhe_ke) negotiates the key exchange group as a certificate one does.
 * The key is a fixed test constant, never a real one.
 */
const PSK = Buffer.alloc(32, 0x5a);
const TLS13 = "TLS_AES_128_GCM_SHA256";
const clientPsk = { pskCallback: () => ({ psk: PSK, identity: "klyro-test" }), ciphers: TLS13 };

const servers: tls.TLSSocket[] = [];

/** A server TLSSocket with default options apart from the PSK and `options`, and the client end of its stream. */
function server(options: tls.TLSSocketOptions = {}): { socket: tls.TLSSocket; peer: ReturnType<typeof duplexPair>[1] } {
  const [here, peer] = duplexPair();
  // TLSSocket takes a server's pskCallback at run time, though @types/node lists it only on TlsOptions.
  const serverOptions: tls.TLSSocketOptions & Pick<tls.TlsOptions, "pskCallback"> = { isServer: true, pskCallback: () => PSK, ciphers: TLS13, ...options };
  const socket = new tls.TLSSocket(here, serverOptions);
  socket.on("error", () => {});
  servers.push(socket);
  return { socket, peer };
}

afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
  opened.splice(0);
});

describe("Node's TLS defaults", () => {
  it("offer the hybrid ML-KEM group: DEFAULT_ECDH_CURVE is auto and OpenSSL is 3.5 or newer", () => {
    expect(tls.DEFAULT_ECDH_CURVE).toBe("auto");
    const [major = 0, minor = 0] = process.versions.openssl.split(".").map(Number);
    expect(major > 3 || (major === 3 && minor >= 5), `this Node build's OpenSSL ${process.versions.openssl} is older than 3.5, so it cannot negotiate ML-KEM (${HYBRID_GROUP})`).toBe(true);
  });
});

describe("probeKeyExchange", () => {
  it("negotiates X25519MLKEM768 with a default server, and destroys the client socket", async () => {
    const { socket, peer } = server();
    const result = await probeKeyExchange({ socket: peer, ...clientPsk });
    expect(result).toEqual({ protocol: "TLSv1.3", group: "X25519MLKEM768" });
    expect(judgeKeyExchange(result, "https://mac.ts.net:443", process.versions.openssl)).toEqual({ status: "ok", detail: "https://mac.ts.net:443: TLSv1.3, X25519MLKEM768 (hybrid ML-KEM)" });
    // Node reports no ephemeral key on a server socket.
    expect(readKeyExchange(socket).group).toBeNull();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.destroyed).toBe(true);
  });

  it("reads X25519 from a server that allows only X25519, and warns", async () => {
    const { peer } = server({ ecdhCurve: "X25519" });
    const result = await probeKeyExchange({ socket: peer, ...clientPsk });
    expect(result).toEqual({ protocol: "TLSv1.3", group: "X25519" });
    const judged = judgeKeyExchange(result, "https://mac.ts.net:443", "3.5.7");
    expect(judged.status).toBe("warn");
    expect(judged.detail).toContain("X25519 (not hybrid ML-KEM)");
    expect(judged.detail).toContain("update Tailscale");
  });

  it("reads no group from a TLS 1.2 PSK-only handshake, and warns", async () => {
    const { peer } = server({ maxVersion: "TLSv1.2", ciphers: "PSK-AES128-GCM-SHA256" });
    // The client offers the TLS 1.2 PSK cipher too: with a TLS 1.3 suite alone it offers only TLS 1.3.
    // A TLS 1.2 PSK handshake has no certificate, so Node's host name check has nothing to match.
    const result = await probeKeyExchange({ socket: peer, ...clientPsk, ciphers: `${TLS13}:PSK-AES128-GCM-SHA256`, checkServerIdentity: () => undefined });
    expect(result).toEqual({ protocol: "TLSv1.2", group: null });
    const judged = judgeKeyExchange(result, "https://mac.ts.net:443", "3.5.7");
    expect(judged.status).toBe("warn");
    expect(judged.detail).toContain("no ephemeral key exchange");
  });

  it("rejects after the timeout when the peer never answers, and destroys the socket", async () => {
    const [, peer] = duplexPair();
    await expect(probeKeyExchange({ socket: peer, ...clientPsk }, 100)).rejects.toThrow("timed out after 100 ms");
    expect(opened).toHaveLength(1);
    const client = opened[0] as tls.TLSSocket;
    expect(client.destroyed).toBe(true);
    // The error listener stays until close, so a late error does not throw.
    expect(() => client.emit("error", new Error("late"))).not.toThrow();
  });
});

describe("judgeKeyExchange", () => {
  const classical = { protocol: "TLSv1.3", group: "X25519" };
  const where = "https://mac.ts.net:8443";

  it("advises updating Node when its OpenSSL is older than 3.5", () => {
    expect(judgeKeyExchange(classical, where, "3.0.13")).toEqual({
      status: "warn",
      detail: "https://mac.ts.net:8443: TLSv1.3, X25519 (not hybrid ML-KEM); update Node: its OpenSSL 3.0.13 has no ML-KEM",
    });
  });

  it("advises updating Tailscale or checking OPENSSL_CONF on OpenSSL 3.5 or newer, or one it cannot read", () => {
    const advice = "update Tailscale on this machine, or check OPENSSL_CONF: tailscale serve or this machine's OpenSSL settings chose this group";
    expect(judgeKeyExchange(classical, where, "3.5.7").detail).toBe(`https://mac.ts.net:8443: TLSv1.3, X25519 (not hybrid ML-KEM); ${advice}`);
    expect(judgeKeyExchange(classical, where, "3.5.7").detail).toContain("check OPENSSL_CONF");
    expect(judgeKeyExchange(classical, where, "custom").detail).toContain("update Tailscale");
  });

  it("prints a null protocol as unknown protocol", () => {
    expect(judgeKeyExchange({ protocol: null, group: HYBRID_GROUP }, where, "3.5.7")).toEqual({
      status: "ok",
      detail: "https://mac.ts.net:8443: unknown protocol, X25519MLKEM768 (hybrid ML-KEM)",
    });
  });
});
