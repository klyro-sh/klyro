/**
 * The TLS key exchange the remote portal's endpoint negotiates
 * (docs/security/crypto-policy.md "Key exchange"). Klyro terminates no TLS
 * itself: `tailscale serve` does, so `klyro doctor` connects to it as a
 * client and reads the group the handshake chose. The probe never narrows
 * the groups Node offers, so it sees what Node's hybrid default gets.
 */
import { connect, type ConnectionOptions, type TLSSocket } from "node:tls";

/** The hybrid post-quantum group the policy asks for: ML-KEM-768 with X25519. */
export const HYBRID_GROUP = "X25519MLKEM768";

export interface KeyExchange {
  /** The TLS version, such as `TLSv1.3`; null when the socket has none. */
  protocol: string | null;
  /** The key exchange group, such as `X25519MLKEM768`; null when there was none, or on a server socket. */
  group: string | null;
}

/** What a finished handshake used. On a server socket Node reports no ephemeral key, so the group is null. */
export function readKeyExchange(socket: TLSSocket): KeyExchange {
  const info = socket.getEphemeralKeyInfo() as { name?: string } | null;
  return { protocol: socket.getProtocol(), group: info?.name ?? null };
}

/**
 * Connects with `options`, reads the key exchange once the handshake is
 * done, and closes the connection. Rejects on an error, or after
 * `timeoutMs`; the socket is destroyed either way.
 */
export function probeKeyExchange(options: ConnectionOptions, timeoutMs = 5000): Promise<KeyExchange> {
  return new Promise((resolve, reject) => {
    const socket = connect(options);
    // Kept until the socket closes, so an error after the promise settles never throws.
    const onError = (error: Error): void => settle(() => reject(error));
    socket.on("error", onError);
    socket.once("close", () => socket.off("error", onError));
    // socket.setTimeout does not fire for a TLS socket over an in-memory stream, so a timer does.
    const timer = setTimeout(() => settle(() => reject(new Error(`timed out after ${timeoutMs} ms`))), timeoutMs);
    let settled = false;
    function settle(done: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      done();
    }
    socket.once("secureConnect", () => {
      const result = readKeyExchange(socket);
      settle(() => resolve(result));
    });
  });
}

/** True for an OpenSSL version `<major>.<minor>` older than 3.5, which has no ML-KEM. One it cannot read counts as new enough. */
function opensslTooOld(openssl: string): boolean {
  const m = /^(\d+)\.(\d+)/.exec(openssl.trim());
  if (m === null) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major < 3 || (major === 3 && minor < 5);
}

/** `ok` when the group is the hybrid one, `warn` otherwise, with what to update. */
export function judgeKeyExchange(k: KeyExchange, where: string, openssl: string): { status: "ok" | "warn"; detail: string } {
  const protocol = k.protocol ?? "unknown protocol";
  if (k.group === HYBRID_GROUP) return { status: "ok", detail: `${where}: ${protocol}, ${HYBRID_GROUP} (hybrid ML-KEM)` };
  const advice = opensslTooOld(openssl)
    ? `update Node: its OpenSSL ${openssl} has no ML-KEM`
    : "update Tailscale on this machine, or check OPENSSL_CONF: tailscale serve or this machine's OpenSSL settings chose this group";
  return { status: "warn", detail: `${where}: ${protocol}, ${k.group ?? "no ephemeral key exchange"} (not hybrid ML-KEM); ${advice}` };
}
