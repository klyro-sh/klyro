import { randomBytes, timingSafeEqual } from "node:crypto";
import { type ClientRequest, createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Agent, request as httpsRequest, type RequestOptions } from "node:https";
import type { Socket } from "node:net";
import { finished } from "node:stream/promises";
import { type After, realAfter } from "../clock.js";
import { isSecretValue } from "../secret-store/store.js";
import { failureOf, KeyFilter } from "./answers.js";
import { parseBody, readBody, Refused } from "./body.js";
import { Exchange, type Metering, type Tally } from "./exchange.js";
import { listen, type RelayAddress } from "./listen.js";
import { PROVIDERS, type RelayProvider } from "./providers.js";
import { type Tokens, UsageReader } from "./usage.js";

/**
 * The key relay (SPEC.md "The key relay"): it serves one run of a program in a
 * sandbox, or one session. The program sends its requests here without a key;
 * the relay checks each one, adds the owner's key and sends it to the one
 * provider. It writes no log, and no error or answer of its own holds the key
 * or the token.
 *
 * A command in the sandbox of a session can use the relay by itself, so the
 * relay counts the session's tokens in the provider's answers and stops at a
 * limit. It reads each answer to its end, also when the program has gone.
 */

/** The defaults for a run, which a caller can only lower. */
const RUN_LIMITS = {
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
export type RelayLimits = typeof RUN_LIMITS;

/** The same for a session, which makes many more requests over hours. */
const SESSION_LIMITS: RelayLimits = { ...RUN_LIMITS, requests: 50_000, atOnce: 8, totalBytes: 64 * 1024 * 1024 * 1024 };

/** The most tokens a session may use. The caller must choose both. */
export interface SessionLimits {
  /** Input that did not come from the provider's cache, input written to it, and output, together. */
  readonly newTokens: number;
  /** Input read from the provider's cache, which costs much less. */
  readonly cachedTokens: number;
}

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
  /** Serves a whole session instead of one run, and counts its tokens. */
  readonly session?: SessionLimits;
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
  /** Only for a session. `limitReached` is about the two sums, not about the other limits. */
  readonly tokens?: Tokens & { readonly limitReached: boolean };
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

function limitsOf(highest: RelayLimits, given: Partial<RelayLimits> = {}): RelayLimits {
  const limits = { ...highest };
  for (const name of Object.keys(highest) as (keyof RelayLimits)[]) {
    const value = given[name];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 1 || value > highest[name]) throw new Error(`The key relay's limit ${name} must be a whole number from 1 to ${highest[name]}`);
    limits[name] = value;
  }
  return limits;
}

/** The sums of a session, which only grow. */
class SessionTokens {
  private new = 0;
  private cached = 0;

  constructor(private readonly limits: SessionLimits) {
    for (const name of ["newTokens", "cachedTokens"] as const) {
      if (!Number.isSafeInteger(limits[name]) || limits[name] < 1) throw new Error(`The key relay's session limit ${name} must be a whole number from 1 to ${Number.MAX_SAFE_INTEGER}`);
    }
  }

  add(tokens: Tokens): void {
    this.new += tokens.new;
    this.cached += tokens.cached;
  }

  counts(): Tokens & { readonly limitReached: boolean } {
    return { new: this.new, cached: this.cached, limitReached: this.new >= this.limits.newTokens || this.cached >= this.limits.cachedTokens };
  }
}

/** Starts a relay for one run or one session. Rejects when an option is wrong or it cannot listen. */
export async function startKeyRelay(options: KeyRelayOptions): Promise<KeyRelay> {
  const limits = limitsOf(options.session === undefined ? RUN_LIMITS : SESSION_LIMITS, options.limits);
  const session = options.session === undefined ? undefined : new SessionTokens({ ...options.session });
  if (!isSecretValue(options.key)) throw new Error("The key relay needs a key of one line of printable ASCII characters; the one given is not, and is not repeated here");
  let secret: { readonly key: string; readonly filter: KeyFilter } | undefined = { key: options.key, filter: new KeyFilter(options.key) };
  const { model } = options;
  const served = session === undefined ? "this run" : "this session";
  const provider = PROVIDERS[options.provider];
  const send = options.request ?? httpsRequest;
  const after = options.after ?? realAfter;
  const basePath = `/${randomBytes(32).toString("base64url")}/v1`;
  // Of its own and with these settings, since variables of the environment change Node's defaults.
  const agent = new Agent({ keepAlive: false, rejectUnauthorized: true });

  const counts: Tally = { requests: 0, refused: 0, failed: 0 };
  /** Those with a side that has not ended. */
  const open = new Set<Exchange>();
  let totalBytes = 0;

  /** The target below the base path, or undefined without the right token. */
  const below = (target: string): string | undefined => {
    const given = Buffer.from(target.slice(0, basePath.length));
    const wanted = Buffer.from(basePath);
    return given.length === wanted.length && timingSafeEqual(given, wanted) ? target.slice(basePath.length) : undefined;
  };

  const takeBytes = (bytes: number): void => {
    totalBytes += bytes;
    if (totalBytes > limits.totalBytes) throw new Refused(429, `The key relay refused the request: ${served} has sent all it may`);
  };

  /** Refuses what the head alone shows. */
  const checkHead = (request: IncomingMessage, target: string): void => {
    if (counts.requests > limits.requests) throw new Refused(429, `The key relay refused the request: ${served} has made all the requests it may`);
    if (open.size > limits.atOnce) throw new Refused(429, "The key relay refused the request: too many are open at once");
    if (request.method !== "POST" || !provider.targets.includes(target)) throw new Refused(404, "The key relay does not serve this address");
    if (request.headers["content-type"]?.split(";")[0]!.trim().toLowerCase() !== "application/json" || request.headers["content-encoding"] !== undefined) {
      throw new Refused(400, "The key relay refused the request: its body must be application/json without an encoding");
    }
    if (Number(request.headers["content-length"] ?? 0) > limits.bodyBytes) throw new Refused(413, "The key relay refused the request: its body is too long");
  };

  /** The checked body, written again: a doubled key in what came cannot mean another thing to the provider. */
  const checkedBody = (bytes: Buffer): { body: Buffer; stream: boolean; mostOutput: number } => {
    const parsed = parseBody(bytes);
    const reason = provider.refuse(parsed, { model, outputTokens: limits.outputTokens, limitBudget: session !== undefined });
    if (reason !== undefined) throw new Refused(400, `The key relay refused the request: ${reason}`);
    const body = Buffer.from(JSON.stringify(parsed));
    // Numbers can get longer when they are written again, and what goes to the provider counts.
    if (body.length > limits.bodyBytes) throw new Refused(413, "The key relay refused the request: its body is too long");
    takeBytes(Math.max(0, body.length - bytes.length));
    const { stream, max_tokens, max_output_tokens, thinking } = parsed as { stream?: boolean; max_tokens?: number; max_output_tokens?: number; thinking?: { budget_tokens?: number } };
    return { body, stream: stream === true, mostOutput: Math.max(max_tokens ?? max_output_tokens ?? 0, thinking?.budget_tokens ?? 0) };
  };

  /** Serves one request with the right token, from its head until its answer has ended. */
  const serve = async (request: IncomingMessage, response: ServerResponse, target: string): Promise<void> => {
    const exchange = new Exchange(response, provider, counts, after, () => void open.delete(exchange));
    counts.requests++;
    open.add(exchange);
    const cancel = after(limits.requestMs, () => exchange.end(new Refused(504, "The key relay ended the request: its time is over")));
    response.once("close", () => {
      cancel();
      exchange.leave();
    });

    try {
      checkHead(request, target);
      const { body, stream, mostOutput } = checkedBody(await readBody(request, limits.bodyBytes, takeBytes));
      if (exchange.over || secret === undefined) return;
      const { key, filter } = secret;
      const headers = {
        host: provider.host,
        "content-type": "application/json",
        "content-length": String(body.length),
        accept: stream ? "text/event-stream" : "application/json",
        "accept-encoding": "identity",
        ...provider.headers(key, request.headers),
      };
      const ask = (): ClientRequest => send({ method: "POST", host: provider.host, port: 443, path: provider.path, headers, agent, rejectUnauthorized: true });
      // Here and not at the head, since a body can be held back until the limit is reached. Nothing is awaited from here to the sending.
      if (session?.counts().limitReached === true) throw new Refused(402, "The key relay refused the request: this session has used all the tokens it may");
      const metering: Metering | undefined = session && {
        usage: new UsageReader(options.provider, stream),
        estimate: { input: body.length, output: mostOutput },
        add: (tokens) => session.add(tokens),
      };
      const reply = await exchange.send(ask, body, metering);
      reply.on("error", () => {});
      const failure = await failureOf(reply, filter);
      // A session reads a 2xx answer to its end also when the program has gone, since its tokens count.
      const readsOn = metering !== undefined && failure === undefined;
      if (exchange.over && !readsOn) return;
      if (failure === undefined) {
        if (!exchange.over) {
          response.writeHead(reply.statusCode!, { ...filter.headers(reply.headers), connection: "close" });
          response.flushHeaders();
        }
        if (metering !== undefined) return await exchange.passOn(reply, metering);
        // Not a pipeline: when the provider breaks off, that would cut the program before `exchange.end` has counted it.
        reply.pipe(response);
        await finished(reply);
      } else if (failure.body === undefined) exchange.answerOwn(failure.status, "The provider's answer is not one that the key relay passes on", failure.headers);
      else exchange.answer(failure.status, failure.body, failure.headers);
    } catch (error) {
      // First the tokens of what was sent, then what the program sees.
      exchange.settle();
      exchange.end(error);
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
    counts: () => ({ ...counts, ...(session === undefined ? {} : { tokens: session.counts() }) }),
    close: () =>
      (closed ??= new Promise((resolve) => {
        secret = undefined;
        server.close(() => {
          agent.destroy();
          resolve();
        });
        for (const socket of heads.keys()) socket.destroy();
        // Also those whose program has gone, and at once, so that no count comes after the end.
        for (const exchange of open) exchange.stop();
      })),
  };
}
