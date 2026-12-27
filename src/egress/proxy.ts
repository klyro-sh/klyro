import { createHash, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { Agent, type IncomingMessage, type Server as HttpServer } from "node:http";
import { connect, createServer, type NetConnectOpts, type Socket } from "node:net";
import { type PrepareRequestFunctionOpts, type PrepareRequestFunctionResult, RequestError, Server } from "proxy-chain";
import { type After, realAfter } from "../clock.js";
import { type Address, allowedAddresses, fixedLookup } from "./addresses.js";
import { hostKey, parseAllowlist } from "./allowlist.js";

/**
 * The filter of Klyro's egress proxy (SPEC.md "The egress proxy"): whoever
 * holds the token reaches the listed hosts through one port on 127.0.0.1, and
 * nothing else. proxy-chain speaks HTTP; which request goes on, and to which
 * address, is decided here, before anything dials. `klyro egress serve` runs
 * one instance per session (serve.ts).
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
  dialMs: 30_000,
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
}

export interface EgressProxy {
  readonly port: number;
  /** Stops listening and closes every connection, both sides of each tunnel included. */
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
  const pairs: [string, string][] = [];
  for (let i = 0; i + 1 < request.rawHeaders.length; i += 2) pairs.push([request.rawHeaders[i]!, request.rawHeaders[i + 1]!]);
  const dropped = new Set(
    pairs.filter(([name]) => name.toLowerCase() === "connection").flatMap(([, value]) => value.split(",").map((n) => n.trim().toLowerCase())),
  );
  for (const framing of ["content-length", "transfer-encoding"]) dropped.delete(framing);
  dropped.add("host");
  request.rawHeaders = ["Host", host, ...pairs.filter(([name]) => !dropped.has(name.toLowerCase())).flat()];
}

/** Once one side of a tunnel closed, lets the other take what was sent in full, or cuts it as the first was cut. */
function closeAfter(closed: Socket, other: Socket): void {
  if (closed.readableEnded && closed.errored === null) other.setTimeout(AFTER_CLOSE_MS, () => other.destroy());
  else other.destroy();
}

/** Starts one instance, for one session. Rejects when the port is taken or an entry of `hosts` is not a host. */
export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const list = parseAllowlist(options.hosts);
  if (options.token.length < MIN_TOKEN_LENGTH) throw new Error(`The egress proxy's token is too short: it needs at least ${MIN_TOKEN_LENGTH} characters`);
  const credentials = sha256(`${EGRESS_USER}:${options.token}`);
  const limits: EgressLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const resolve = options.resolve ?? ((host: string) => lookup(host, { all: true }));
  const after = options.after ?? realAfter;
  const lookupTurn = turns(limits.lookups);
  const closing = new AbortController();
  /** Every open or opening connection to a target. */
  const targets = new Set<Socket>();

  const report = (error: unknown): void => {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    try {
      options.onError?.(typeof code === "string" ? code : "UNKNOWN");
    } catch {
      // The callback's own failure must not end the process.
    }
  };

  const refuse = (host: string, port: number, reason: EgressRefusal["reason"]): RequestError => {
    const shown = host.slice(0, MAX_HOST_LENGTH);
    try {
      options.onRefusal?.({ host: shown, port, reason });
    } catch (error) {
      report(error);
    }
    return new RequestError(`Klyro's egress proxy refused this request: ${shown} ${REFUSALS[reason]}.\n`, 403);
  };

  const track = (target: Socket): Socket => {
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
    const addresses = await allowedAddresses(host, port, list, (name) => lookUp(client, name));
    if (addresses.length === 0) throw refuse(host, port, "address");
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

  const firstRequest = new WeakMap<Socket, () => void>();
  http.on("connection", (client: Socket) => {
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
        await proxy.close(true);
      })()),
  };
}
