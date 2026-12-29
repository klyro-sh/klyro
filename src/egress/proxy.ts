import { createHash, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { Agent, type IncomingMessage, type Server as HttpServer } from "node:http";
import { connect, createServer, type NetConnectOpts, type Socket } from "node:net";
import type { Server as TlsServer } from "node:tls";
import { type PrepareRequestFunctionOpts, type PrepareRequestFunctionResult, RequestError, Server } from "proxy-chain";
import { type After, realAfter } from "../clock.js";
import { type Address, allowedAddresses, fixedLookup } from "./addresses.js";
import { hostKey, parseAllowlist } from "./allowlist.js";
import { headersOf, judgeHead, namedByConnection } from "./injection.js";
import { type EgressSecrets, endTls } from "./tls-end.js";

/**
 * The filter of Klyro's egress proxy (SPEC.md "The egress proxy"): whoever
 * holds the token reaches the listed hosts through one port on 127.0.0.1, and
 * nothing else. proxy-chain speaks HTTP; which request goes on, and to which
 * address, is decided here, before anything dials. `klyro egress serve` runs
 * one instance per session (serve.ts). With secrets, the connections of a
 * secret's host go to tls-end.ts in place of a tunnel; serve.ts gives an
 * instance those of its session's file.
 */

/** The user of the proxy's Basic credentials; the password is the token. */
export const EGRESS_USER = "klyro";

const DEFAULT_LIMITS = {
  /** Open client connections; one more is closed at once. */
  connections: 256,
  /** From a connection to its first whole request head. */
  firstRequestMs: 10_000,
  /** A lookup, with its wait for a turn. */
  lookupMs: 30_000,
  /** Lookups at once: the system's lookups share 4 threads of the process. */
  lookups: 2,
  /** Each connection to a target; for a host whose TLS the instance ends, this includes the TLS handshake. */
  dialMs: 30_000,
  // The next three are only for a host whose TLS the instance ends (tls-end.ts).
  /** The client's TLS handshake, and on its own before it, making the certificate for it. */
  handshakeMs: 10_000,
  /** From the end of the handshake, or of the last answer, to the next whole request head. */
  nextRequestMs: 60_000,
  /** The secrets of a request, and on their own after it, their values. */
  secretMs: 10_000,
};
export type EgressLimits = typeof DEFAULT_LIMITS;

/** How long one side of a tunnel may stand still once the other has closed. */
const AFTER_CLOSE_MS = 30_000;
const MAX_HOST_LENGTH = 253;
const MIN_TOKEN_LENGTH = 32;

const REFUSALS = {
  "not-listed": "is not on the list of allowed hosts",
  address: "resolves only to addresses that are not allowed",
  upgrade: "was asked for an upgrade, which is not allowed",
} as const;

/** A request answered with 403. It holds nothing else of the request. */
export interface EgressRefusal {
  /** Cut to 253 characters. */
  readonly host: string;
  readonly port: number;
  readonly reason: keyof typeof REFUSALS;
}

export interface EgressProxyOptions {
  /** 0 picks a free port. */
  readonly port: number;
  /** At least 32 characters. That it is random is for whoever makes it. */
  readonly token: string;
  /** Entries in the form of `sessions.network.allow`. They never change: a new list means a new instance. */
  readonly hosts: readonly string[];
  /** The system's own lookup by default, which knows /etc/hosts and a VPN's DNS. */
  readonly resolve?: (host: string) => Promise<readonly Address[]>;
  readonly onRefusal?: (refusal: EgressRefusal) => void;
  /** Gets the code of an unexpected error, and nothing else: the error's request holds the token. */
  readonly onError?: (code: string) => void;
  readonly limits?: Partial<EgressLimits>;
  /** Starts the timers of the limits; tests pass their own. */
  readonly after?: After;
  /** Without them the instance ends no TLS and looks for no placeholder. */
  readonly secrets?: EgressSecrets;
}

export interface EgressProxy {
  readonly port: number;
  /** Stops listening and closes every connection, both sides of each tunnel included. Every use of a secret was told once it settles. */
  close(): Promise<void>;
}

const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();

/** Runs at most `most` tasks at once. A task keeps its turn until it settles; one whose signal aborts first never starts. */
function turns(most: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  const next = (): void => {
    while (running < most && waiting.length > 0) waiting.shift()!();
  };
  return <T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const start = (): void => {
        running++;
        void (async () => task())().then(resolve, reject).finally(() => {
          running--;
          next();
        });
      };
      waiting.push(start);
      signal.addEventListener("abort", () => {
        const at = waiting.indexOf(start);
        if (at !== -1) waiting.splice(at, 1);
      });
      next();
    });
}

/**
 * Makes a plain request name the host that was checked, and drops the headers
 * its `Connection` names. Those that frame the body stay: dropped on the
 * client's word, the body would reach the target as a second request.
 */
function cleanHeaders(request: IncomingMessage, host: string): void {
  const headers = headersOf(request.rawHeaders);
  const dropped = new Set(namedByConnection(headers));
  for (const framing of ["content-length", "transfer-encoding"]) dropped.delete(framing);
  dropped.add("host");
  request.rawHeaders = ["Host", host, ...headers.filter(({ key }) => !dropped.has(key)).flatMap(({ name, raw }) => [name, raw])];
}

/** Once one side of a tunnel closed, lets the other take what was sent in full, or cuts it as the first was cut. */
function closeAfter(closed: Socket, other: Socket): void {
  if (closed.readableEnded && closed.errored === null) other.setTimeout(AFTER_CLOSE_MS, () => other.destroy());
  else other.destroy();
}

/**
 * The TLS server as the `customConnectServer` of proxy-chain, whose type asks for an HTTP one. All proxy-chain does with
 * it is to emit `connection` with the client's socket, once it answered the CONNECT (dist/custom_connect.js), and a TLS
 * server takes that as an HTTP one does. Check that file when the pinned version of proxy-chain changes.
 */
function asCustomConnectServer(server: Pick<TlsServer, "emit">): HttpServer {
  return server as HttpServer;
}

/** Starts one instance, for one session. Rejects when the port is taken or an entry of `hosts` is not a host. */
export function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  return startInstance(options, undefined);
}

/**
 * For tests only: an instance that checks a secret's host against these authorities, as PEM, in place of Node's own.
 * They are no option of `startEgressProxy`, so nothing passed to that weakens the check. No code in src/ calls this
 * (test/egress-tls-end.test.ts).
 */
export function startEgressProxyTrusting(options: EgressProxyOptions, hostAuthorities: readonly string[]): Promise<EgressProxy> {
  return startInstance(options, hostAuthorities);
}

/**
 * The secrets as an instance keeps them: with its own copy of the names, which never changes. The rest is asked of the
 * owner's object itself, which may be of a class, whose methods a spread would lose.
 */
function keptSecrets(owner: EgressSecrets): EgressSecrets {
  return {
    authority: owner.authority,
    names: Object.freeze([...owner.names]),
    current: () => owner.current(),
    value: (name) => owner.value(name),
    onUse: (use) => owner.onUse?.(use),
    onMisuse: (misuse) => owner.onMisuse?.(misuse),
  };
}

async function startInstance(options: EgressProxyOptions, hostAuthorities: readonly string[] | undefined): Promise<EgressProxy> {
  const list = parseAllowlist(options.hosts);
  if (options.token.length < MIN_TOKEN_LENGTH) throw new Error(`The egress proxy's token is too short: it needs at least ${MIN_TOKEN_LENGTH} characters`);
  const credentials = sha256(`${EGRESS_USER}:${options.token}`);
  const limits: EgressLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const resolve = options.resolve ?? ((host: string) => lookup(host, { all: true }));
  const after = options.after ?? realAfter;
  const lookupTurn = turns(limits.lookups);
  const closing = new AbortController();
  const secrets = options.secrets && keptSecrets(options.secrets);
  /** Every open or opening connection to a target. */
  const targets = new Set<Socket>();

  const report = (error: unknown): void => {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    // The callback's own failure, also one of a promise it returns, must not end the process.
    void (async () => options.onError?.(typeof code === "string" ? code : "UNKNOWN"))().catch(() => {});
  };

  /** Runs a callback whose failure, also one of a promise it returns, changes nothing. */
  const tell = (callback: () => unknown): void => void (async () => callback())().catch(report);

  const noteRefusal = (host: string, port: number, reason: EgressRefusal["reason"]): void =>
    tell(() => options.onRefusal?.({ host: host.slice(0, MAX_HOST_LENGTH), port, reason }));

  /** Notes a refusal, and gives the error that answers it. */
  const refuse = (host: string, port: number, reason: EgressRefusal["reason"]): RequestError => {
    noteRefusal(host, port, reason);
    return new RequestError(`Klyro's egress proxy refused this request: ${host.slice(0, MAX_HOST_LENGTH)} ${REFUSALS[reason]}.\n`, 403);
  };

  const track = <S extends Socket>(target: S): S => {
    targets.add(target);
    target.on("error", () => {});
    target.once("close", () => targets.delete(target));
    if (closing.signal.aborted) target.destroy();
    return target;
  };

  /** Runs one step of a request, and gives up on it when its time is over, its client left or the proxy closes. */
  const step = async <T>(client: Socket, ms: number, late: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const stop = new AbortController();
    const stopped = new Promise<never>((_, reject) => stop.signal.addEventListener("abort", () => reject(stop.signal.reason as Error)));
    const left = (): void => stop.abort(new RequestError("The connection ended.\n", 502));
    const cancel = after(ms, () => stop.abort(new RequestError(late, 504)));
    client.once("close", left);
    // Until a tunnel is open, a client that stopped sending is one that left: the two look the same.
    client.once("end", left);
    closing.signal.addEventListener("abort", left);
    try {
      if (client.destroyed || client.readableEnded || closing.signal.aborted) left();
      return await Promise.race([stopped, stop.signal.aborted ? stopped : work(stop.signal)]);
    } finally {
      cancel();
      client.off("close", left);
      client.off("end", left);
      closing.signal.removeEventListener("abort", left);
    }
  };

  const lookUp = async (client: Socket, host: string): Promise<readonly Address[]> => {
    const failed = new RequestError(`Klyro's egress proxy could not resolve ${host}.\n`, 502);
    const answers = await step(client, limits.lookupMs, `Klyro's egress proxy got no answer in time to the lookup of ${host}.\n`, (signal) =>
      lookupTurn(signal, () => resolve(host)).catch(() => Promise.reject(failed)),
    );
    if (answers.length === 0) throw failed;
    return answers;
  };

  const addressesOf = async (client: Socket, host: string, port: number): Promise<readonly Address[]> => {
    const addresses = await allowedAddresses(host, port, list, (name) => lookUp(client, name));
    if (addresses.length === 0) throw refuse(host, port, "address");
    return addresses;
  };

  const dial = (client: Socket, host: string, port: number, addresses: readonly Address[]): Promise<Socket> =>
    step(client, limits.dialMs, `Klyro's egress proxy could not connect to ${host} in time.\n`, (signal) =>
      new Promise((opened, reject) => {
        const target = track(connect({ host, port, lookup: fixedLookup(addresses), allowHalfOpen: true }));
        signal.addEventListener("abort", () => target.destroy());
        target.once("connect", () => opened(target));
        target.once("error", () => reject(new RequestError(`Klyro's egress proxy could not connect to ${host}.\n`, 502)));
      }),
    );

  /** The server proxy-chain hands this one CONNECT to: it never listens, and joins the client to the open target. */
  const tunnelTo = (client: Socket, target: Socket): HttpServer => {
    client.on("error", () => {});
    client.once("close", () => closeAfter(client, target));
    target.once("close", () => closeAfter(target, client));
    return createServer((joined) => {
      joined.pipe(target);
      target.pipe(joined);
    }) as HttpServer;
  };

  /** The server proxy-chain hands this one CONNECT to when the host has a secret. */
  const tlsEndFor = async (client: Socket, host: string, port: number, kept: EgressSecrets): Promise<HttpServer> => {
    const hostCredentials = await step(client, limits.handshakeMs, `Klyro's egress proxy did not make a certificate for ${host} in time.\n`, async () => {
      try {
        return await kept.authority.credentialsFor(host);
      } catch (error) {
        report(error);
        throw new RequestError(`Klyro's egress proxy could not make a certificate for ${host}.\n`, 502);
      }
    });
    const instance = {
      secrets: kept,
      hostAuthorities,
      limits,
      after,
      step,
      failure: (text: string, status: number) => new RequestError(text, status),
      statusOf: (error: unknown) => (error instanceof RequestError ? error.statusCode : undefined),
      addressesOf,
      onUpgrade: (asked: string, at: number) => noteRefusal(asked, at, "upgrade"),
      track,
      report,
      tell,
    };
    return asCustomConnectServer(endTls(instance, client, host, port, hostCredentials));
  };

  // Without keep-alive, so no connection to a target outlives its request.
  const agent = new Agent({ keepAlive: false });
  agent.createConnection = (connection) => {
    const target = track(connect(connection as NetConnectOpts));
    const cancel = after(limits.dialMs, () => target.destroy(Object.assign(new Error("dial timed out"), { code: "ETIMEDOUT" })));
    target.once("connect", cancel);
    target.once("close", cancel);
    return target;
  };

  const prepare = async ({ request, username, password, hostname, port, isHttp }: PrepareRequestFunctionOpts): Promise<PrepareRequestFunctionResult> => {
    if (!timingSafeEqual(sha256(`${username}:${password}`), credentials)) return { requestAuthentication: true };
    const client = request.socket;
    const host = hostKey(hostname);
    if (!list.allows(host, port)) throw refuse(host, port, "not-listed");
    if (isHttp && request.headers.upgrade !== undefined) throw refuse(host, port, "upgrade");
    if (isHttp && secrets !== undefined) {
      const { method = "", url: target = "", rawHeaders } = request;
      const verdict = judgeHead({ tls: false, host, port, method, target, rawHeaders, names: secrets.names, secrets: [] });
      if (verdict.kind === "refuse") {
        for (const { secret, place } of verdict.misuse) tell(() => secrets.onMisuse?.({ secret, host, place }));
        throw new RequestError(`${verdict.text}\n`, verdict.status);
      }
    }
    const addresses = await addressesOf(client, host, port);
    if (!isHttp && secrets?.authority.covers(host)) return { customConnectServer: await tlsEndFor(client, host, port, secrets) };
    if (!isHttp) return { customConnectServer: tunnelTo(client, await dial(client, host, port, addresses)) };
    cleanHeaders(request, port === 80 ? host : `${host}:${port}`);
    return { httpAgent: agent, dnsLookup: fixedLookup(addresses) as NonNullable<PrepareRequestFunctionResult["dnsLookup"]> };
  };

  const proxy = new Server({ port: options.port, host: "127.0.0.1", authRealm: "Klyro", prepareRequestFunction: prepare });
  proxy.on("requestFailed", ({ error }: { error: unknown }) => report(error));

  const http = proxy.server;
  http.maxConnections = limits.connections;
  // An accept that fails, such as for want of file descriptors, is emitted here and would end the process.
  http.on("error", report);

  /** Every client whose connection has not ended yet. */
  const clients = new Set<Socket>();
  const firstRequest = new WeakMap<Socket, () => void>();
  http.on("connection", (client: Socket) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    const cancel = after(limits.firstRequestMs, () => client.destroy());
    firstRequest.set(client, cancel);
    client.once("close", cancel);
  });
  // One request at a time per connection, so that the limit on connections also bounds the lookups and dials.
  const busy = new WeakSet<Socket>();
  http.prependListener("request", (request, response) => {
    const client = request.socket;
    firstRequest.get(client)?.();
    if (busy.has(client)) client.destroy();
    busy.add(client);
    response.once("close", () => busy.delete(client));
  });
  http.prependListener("connect", (request) => {
    firstRequest.get(request.socket)?.();
    if (busy.has(request.socket)) request.socket.destroy();
  });

  await proxy.listen();

  let closed: Promise<void> | undefined;
  return {
    port: proxy.port,
    close: () =>
      (closed ??= (async () => {
        closing.abort();
        for (const target of targets) target.destroy();
        // The server's own close can settle before its clients' do, and a request under way tells the secrets it used only then.
        const left = [...clients].map((client) => new Promise((ended) => client.once("close", ended)));
        await proxy.close(true);
        // A destroyed socket always closes, so the wait below ends.
        for (const client of clients) client.destroy();
        await Promise.all(left);
      })()),
  };
}
