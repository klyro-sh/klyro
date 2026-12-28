import { randomBytes, timingSafeEqual } from "node:crypto";
import { type ClientRequest, createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Agent, request as httpsRequest, type RequestOptions } from "node:https";
import type { Socket } from "node:net";
import { finished } from "node:stream/promises";
import { type After, realAfter } from "../clock.js";
import { isSecretValue } from "../secret-store/store.js";
import { failureOf, KeyFilter } from "./answers.js";
import { parseBody, readBody, Refused } from "./body.js";
import { listen, type RelayAddress } from "./listen.js";
import { errorType, PROVIDERS, type RelayProvider } from "./providers.js";

/**
 * The key relay (SPEC.md "The key relay"): it serves one run of a program in a
 * sandbox. The program sends its requests here without a key; the relay checks
 * each one, adds the owner's key and sends it to the one provider. It writes
 * no log, and no error or answer of its own holds the key or the token.
 */

/** The defaults, which a caller can only lower. */
const LIMITS = {
  /** All requests with the right token, whatever their answer. */
  requests: 200,
  atOnce: 4,
  /** The body of one request. */
  bodyBytes: 16 * 1024 * 1024,
  /** The bodies of all requests. */
  totalBytes: 64 * 1024 * 1024,
  /** What one request may ask for. */
  outputTokens: 32_000,
  /** From a request's head to the end of its answer. */
  requestMs: 10 * 60_000,
};
export type RelayLimits = typeof LIMITS;

const MAX_CONNECTIONS = 32;
const HEAD_MS = 10_000;

export interface KeyRelayOptions {
  readonly provider: RelayProvider;
  /** Kept in memory only, until `close`. */
  readonly key: string;
  /** The one model a request may name. */
  readonly model: string;
  readonly listen: RelayAddress;
  readonly limits?: Partial<RelayLimits>;
  /** Sends to the provider; tests pass their own. */
  readonly request?: (options: RequestOptions) => ClientRequest;
  /** Starts the timers; tests pass their own. */
  readonly after?: After;
}

export interface RelayCounts {
  /** Every request with the right token. */
  readonly requests: number;
  /** Those the relay answered without sending them on. */
  readonly refused: number;
  /** Those sent on that did not end as a complete 2xx answer. */
  readonly failed: number;
}

export interface KeyRelay {
  /** What the program's base address ends with. It holds the token. */
  readonly basePath: string;
  /** Only with a port. */
  readonly port?: number;
  counts(): RelayCounts;
  /** Ends every open request on both sides, stops listening and forgets the key. */
  close(): Promise<void>;
}

function limitsOf(given: Partial<RelayLimits> = {}): RelayLimits {
  const limits = { ...LIMITS };
  for (const name of Object.keys(LIMITS) as (keyof RelayLimits)[]) {
    const value = given[name];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 1 || value > LIMITS[name]) throw new Error(`The key relay's limit ${name} must be a whole number from 1 to ${LIMITS[name]}`);
    limits[name] = value;
  }
  return limits;
}

/** Starts a relay for one run. Rejects when an option is wrong or it cannot listen. */
export async function startKeyRelay(options: KeyRelayOptions): Promise<KeyRelay> {
  const limits = limitsOf(options.limits);
  if (!isSecretValue(options.key)) throw new Error("The key relay needs a key of one line of printable ASCII characters; the one given is not, and is not repeated here");
  let secret: { readonly key: string; readonly filter: KeyFilter } | undefined = { key: options.key, filter: new KeyFilter(options.key) };
  const { model } = options;
  const provider = PROVIDERS[options.provider];
  const send = options.request ?? httpsRequest;
  const after = options.after ?? realAfter;
  const basePath = `/${randomBytes(32).toString("base64url")}/v1`;
  // Of its own and with these settings, since variables of the environment change Node's defaults.
  const agent = new Agent({ keepAlive: false, rejectUnauthorized: true });

  const counts = { requests: 0, refused: 0, failed: 0 };
  let open = 0;
  let totalBytes = 0;

  /** The target below the base path, or undefined without the right token. */
  const below = (target: string): string | undefined => {
    const given = Buffer.from(target.slice(0, basePath.length));
    const wanted = Buffer.from(basePath);
    return given.length === wanted.length && timingSafeEqual(given, wanted) ? target.slice(basePath.length) : undefined;
  };

  const takeBytes = (bytes: number): void => {
    totalBytes += bytes;
    if (totalBytes > limits.totalBytes) throw new Refused(429, "The key relay refused the request: this run has sent all it may");
  };

  /** Refuses what the head alone shows. */
  const checkHead = (request: IncomingMessage, target: string): void => {
    if (counts.requests > limits.requests) throw new Refused(429, "The key relay refused the request: this run has made all the requests it may");
    if (open > limits.atOnce) throw new Refused(429, "The key relay refused the request: too many are open at once");
    if (request.method !== "POST" || !provider.targets.includes(target)) throw new Refused(404, "The key relay does not serve this address");
    if (request.headers["content-type"]?.split(";")[0]!.trim().toLowerCase() !== "application/json" || request.headers["content-encoding"] !== undefined) {
      throw new Refused(400, "The key relay refused the request: its body must be application/json without an encoding");
    }
    if (Number(request.headers["content-length"] ?? 0) > limits.bodyBytes) throw new Refused(413, "The key relay refused the request: its body is too long");
  };

  /** The checked body, written again: a doubled key in what came cannot mean another thing to the provider. */
  const checkedBody = (bytes: Buffer): { body: Buffer; stream: boolean } => {
    const parsed = parseBody(bytes);
    const reason = provider.refuse(parsed, { model, outputTokens: limits.outputTokens });
    if (reason !== undefined) throw new Refused(400, `The key relay refused the request: ${reason}`);
    const body = Buffer.from(JSON.stringify(parsed));
    // Numbers can get longer when they are written again, and what goes to the provider counts.
    if (body.length > limits.bodyBytes) throw new Refused(413, "The key relay refused the request: its body is too long");
    takeBytes(Math.max(0, body.length - bytes.length));
    return { body, stream: (parsed as { stream?: boolean }).stream === true };
  };

  /** Serves one request with the right token, from its head until its answer has ended. */
  const serve = async (request: IncomingMessage, response: ServerResponse, target: string): Promise<void> => {
    let upstream: ClientRequest | undefined;
    let sent = false;
    let over = false;

    const answer = (status: number, body: string, headers: Record<string, string> = {}): void => {
      over = true;
      counts[sent ? "failed" : "refused"]++;
      upstream?.destroy();
      response.writeHead(status, { "content-type": "application/json", ...headers, "content-length": Buffer.byteLength(body), connection: "close" });
      response.end(body);
    };
    const own = (status: number, message: string, headers: Record<string, string> = {}): void =>
      answer(status, JSON.stringify(provider.error(errorType(status), message)), { ...headers, "content-type": "application/json" });
    /** Counts an answer that did not end whole, and ends the request to the provider. */
    const stop = (): void => {
      if (!over && sent && !response.writableFinished) counts.failed++;
      over = true;
      upstream?.destroy();
    };
    /** Ends the request with the relay's own answer, or by a cut once an answer has begun. */
    const end = (error: unknown): void => {
      if (response.headersSent) {
        // Counted now and not at the response's close, which can come after the program has seen the cut.
        stop();
        response.destroy();
      } else if (over || response.destroyed) return;
      else if (error instanceof Refused) own(error.status, error.message);
      else if (sent) own(502, "The key relay got no complete answer from the provider");
      else own(400, "The key relay could not read the request");
    };

    counts.requests++;
    open++;
    const cancel = after(limits.requestMs, () => end(new Refused(504, "The key relay ended the request: its time is over")));
    response.once("close", () => {
      open--;
      cancel();
      stop();
    });

    try {
      checkHead(request, target);
      const { body, stream } = checkedBody(await readBody(request, limits.bodyBytes, takeBytes));
      if (over || secret === undefined) return;
      const { key, filter } = secret;
      const headers = {
        host: provider.host,
        "content-type": "application/json",
        "content-length": String(body.length),
        accept: stream ? "text/event-stream" : "application/json",
        "accept-encoding": "identity",
        ...provider.headers(key, request.headers),
      };
      const reply = await new Promise<IncomingMessage>((resolve, reject) => {
        sent = true;
        upstream = send({ method: "POST", host: provider.host, port: 443, path: provider.path, headers, agent, rejectUnauthorized: true });
        upstream.on("response", resolve);
        upstream.on("error", reject);
        upstream.on("close", () => reject(new Error("the provider closed the connection")));
        upstream.end(body);
      });
      reply.on("error", () => {});
      const failure = await failureOf(reply, filter);
      if (over) return;
      if (failure === undefined) {
        response.writeHead(reply.statusCode!, { ...filter.headers(reply.headers), connection: "close" });
        response.flushHeaders();
        // Not a pipeline: when the provider breaks off, that would cut the program before `end` has counted it.
        reply.pipe(response);
        await finished(reply);
      } else if (failure.body === undefined) own(failure.status, "The provider's answer is not one that the key relay passes on", failure.headers);
      else answer(failure.status, failure.body, failure.headers);
    } catch (error) {
      end(error);
    }
  };

  const heads = new Map<Socket, () => void>();
  const used = new WeakSet<Socket>();
  const server = createServer({ headersTimeout: 0, requestTimeout: 0 }, (request, response) => {
    const { socket } = request;
    heads.get(socket)?.();
    request.on("error", () => {});
    response.on("error", () => {});
    // One request for each connection: every answer closes it, so a second one was sent before the first had its answer.
    if (used.has(socket) || secret === undefined) return void socket.destroy();
    used.add(socket);
    const target = below(request.url ?? "");
    if (target === undefined) response.writeHead(404, { "content-length": 0, connection: "close" }).end();
    else void serve(request, response, target).catch(() => socket.destroy());
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.on("connection", (socket: Socket) => {
    const cancel = after(HEAD_MS, () => socket.destroy());
    heads.set(socket, cancel);
    socket.once("close", () => {
      cancel();
      heads.delete(socket);
    });
  });

  const port = await listen(server, options.listen);
  // An accept that fails, such as for want of file descriptors, is emitted here and would end the process.
  server.on("error", () => {});

  let closed: Promise<void> | undefined;
  return {
    basePath,
    ...(port === undefined ? {} : { port }),
    counts: () => ({ ...counts }),
    close: () =>
      (closed ??= new Promise((resolve) => {
        secret = undefined;
        server.close(() => {
          agent.destroy();
          resolve();
        });
        for (const socket of heads.keys()) socket.destroy();
      })),
  };
}
