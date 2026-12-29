import { ClientRequest, createServer, type IncomingMessage, type ServerResponse, STATUS_CODES } from "node:http";
import type { Socket } from "node:net";
import { connect, createServer as createTlsServer, type Server, type TLSSocket } from "node:tls";
import type { After } from "../clock.js";
import { type Address, fixedLookup } from "./addresses.js";
import { hostKey } from "./allowlist.js";
import type { EgressAuthority, HostCredentials } from "./authority.js";
import { BodyScanner, type Framing, type Head, judgeHead, type Pass, type Place, withValues } from "./injection.js";

/**
 * The connections of a host that has a secret (SPEC.md "Injection"): the proxy
 * ends the client's TLS here, asks the rules of injection.ts about each
 * request, and sends it with the values in over a TLS connection of its own.
 * Nothing gives an instance secrets yet: klyro-sh/klyro#327 does.
 */

/** A value that went out to a host. It holds the secret's name, never its value. */
export interface SecretUse {
  readonly secret: string;
  readonly host: string;
  readonly method: string;
  /** Without its query. */
  readonly path: string;
  /** What the host answered, also when its answer broke off later; `failed` when it gave none. */
  readonly status: number | "failed";
}

/** A placeholder where it may not stand. */
export interface SecretMisuse {
  readonly secret: string;
  readonly host: string;
  readonly place: Place | "body";
}

export interface EgressSecrets {
  /** Its hosts decide where TLS is ended. */
  readonly authority: EgressAuthority;
  /** The names of all the session's secrets when the instance starts. They never change for an instance. */
  readonly names: readonly string[];
  /** The secrets that count at this moment. Asked for each request inside TLS, so a removal holds from the next one on. */
  readonly current: () => Promise<Head["secrets"]>;
  /** Asked only for a swap, after the request's head has passed. Undefined when there is no value. */
  readonly value: (name: string) => Promise<string | undefined>;
  /** Called once for each secret whose value was written to a host, when that request ends, however it ends. */
  readonly onUse?: (use: SecretUse) => void;
  readonly onMisuse?: (misuse: SecretMisuse) => void;
}

export interface TlsEndLimits {
  /** From the answer to a CONNECT to the end of the client's TLS handshake; and as long before that answer, to make the certificate for it. */
  readonly handshakeMs: number;
  /** From the end of the handshake, or of the last answer, to the next whole request head. */
  readonly nextRequestMs: number;
  /** For `current()`, and for all the `value` calls of one request together. */
  readonly secretMs: number;
  /** The TCP connection and the TLS handshake to the host together. */
  readonly dialMs: number;
}

/** What an instance of the proxy lends to the connections whose TLS it ends. */
export interface TlsEndInstance {
  readonly secrets: EgressSecrets;
  /** The names of `secrets`, as they were when the instance started. */
  readonly names: readonly string[];
  readonly hostAuthorities: readonly string[] | undefined;
  readonly limits: TlsEndLimits;
  readonly after: After;
  /** Runs one step of a request, and rejects with a failure when its time is over, its client left or the proxy closes. */
  step<T>(client: Socket, ms: number, late: string, work: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** An error that the client is answered with. */
  failure(text: string, status: number): Error;
  /** The status of an error that `failure` or one of the instance's own steps made; undefined for any other. */
  statusOf(error: unknown): number | undefined;
  /** Looks the host up and gives the addresses that are allowed; rejects with a failure when there is none. */
  addressesOf(client: Socket, host: string, port: number): Promise<readonly Address[]>;
  onUpgrade(host: string, port: number): void;
  /** Has `close()` of the instance end this connection too. */
  track<S extends Socket>(target: S): S;
  /** Gives the code of an unexpected error to the owner of the instance. */
  report(error: unknown): void;
  /** Runs a callback of the owner of the instance, whose failure changes nothing. */
  tell(callback: () => unknown): void;
}

/** How long the rest of what a client sends is thrown away after an answer of the instance's own: a socket closed with unread bytes resets, and the client could lose the answer. */
const DISCARD_MS = 1000;

/** Headers of an answer that are only about the connection to the host. `content-length` is set apart in `answerHeaders`. */
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "te", "trailer", "transfer-encoding", "upgrade"];

const ignore = (): void => {};

/** Written to send a head at once and byte for byte: `flushHeaders` would encode it as UTF-8. */
const NOTHING = Buffer.alloc(0);

/**
 * A request that never gets a `Transfer-Encoding` of Node's own, which adds one to a method that usually has a body.
 * Node does not document this property. Its constructor sets it and, for a list of headers, reads it before it returns,
 * so it cannot be set on the request afterwards. Checked on Node 26.7.0; when a later Node reads it another way, the
 * tests on framing in test/egress-tls-end.test.ts, which need no port, and in test/egress-tls.test.ts fail.
 */
class HostRequest extends ClientRequest {}
Object.defineProperty(HostRequest.prototype, "useChunkedEncodingByDefault", { get: () => false, set: ignore });

function framingHeaders(framed: Framing): string[] {
  if (framed.kind === "length") return ["Content-Length", framed.length];
  return framed.kind === "chunked" ? ["Transfer-Encoding", "chunked"] : [];
}

/** The end-to-end headers of a host's answer, as they came. */
function answerHeaders(rawHeaders: readonly string[]): string[] {
  const pairs: [string, string][] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) pairs.push([rawHeaders[i]!, rawHeaders[i + 1]!]);
  const named = pairs.filter(([name]) => name.toLowerCase() === "connection").flatMap(([, value]) => value.split(",").map((n) => n.trim().toLowerCase()));
  const dropped = new Set([...HOP_BY_HOP, ...named, "content-length"]);
  const length = pairs.filter(([name]) => name.toLowerCase() === "content-length");
  // The length goes last: Node encodes a Content-Disposition that follows it a second time.
  return [...pairs.filter(([name]) => !dropped.has(name.toLowerCase())), ...length].flat();
}

/** An error's code, for the line a client gets. It holds no address and nothing of the request. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? ` (${code})` : "";
}

/** One request on its way through the instance, from its head to the end of its answer. */
interface Exchange {
  readonly request: IncomingMessage;
  /** The connection to the host, once there is one. */
  target: TLSSocket | undefined;
  /** The host's answer, once its head is here. */
  reply: IncomingMessage | undefined;
  /** The values that went out, once the head did. */
  used: Pass["swaps"];
  /** The status the host answered with, or that it did not. */
  status: SecretUse["status"];
  /** Set once the request is over, whichever way it ended. Nothing that still arrives for it counts. */
  settled: boolean;
}

/** What the helpers of an exchange need of the client's connection. */
interface Ending {
  /** Answers by itself, or cuts the connection when a part of the host's answer went out. */
  breakOff(status: number, text: string): void;
  report(error: unknown): void;
}

/**
 * Whether nothing that happens to the host's connection changes the outcome any more: the request is over, or the
 * host's whole answer is here, also when the client has yet to read it.
 */
const decided = (exchange: Exchange): boolean => exchange.settled || exchange.reply?.complete === true;

/** Opens the connection to the host, and gives it only once its certificate is verified. */
function dial(instance: TlsEndInstance, secure: TLSSocket, host: string, port: number, addresses: readonly Address[]): Promise<TLSSocket> {
  const { failure, report, hostAuthorities } = instance;
  return instance.step(secure, instance.limits.dialMs, `Klyro's egress proxy could not connect to ${host} in time.`, (signal) =>
    new Promise((opened, reject) => {
      const target = instance.track(
        connect({
          host,
          port,
          servername: host,
          lookup: fixedLookup(addresses),
          // Said here, so that neither NODE_TLS_REJECT_UNAUTHORIZED nor another default of the process turns the check off.
          rejectUnauthorized: true,
          minVersion: "TLSv1.2",
          ALPNProtocols: ["http/1.1"],
          ...(hostAuthorities === undefined ? {} : { ca: [...hostAuthorities] }),
        }),
      );
      const failed = (error?: unknown): void => reject(failure(`Klyro's egress proxy could not open a verified connection to ${host}${codeOf(error)}.`, 502));
      signal.addEventListener("abort", () => target.destroy());
      target.once("secureConnect", () => {
        if (target.authorized) return opened(target);
        target.destroy();
        failed();
      });
      target.once("error", (error) => {
        if (!signal.aborted) report(error);
        failed(error);
      });
      target.once("close", () => failed());
    }),
  );
}

/** Sends the head of a request to the host, and passes the host's answer on as it comes. */
function sendHead(exchange: Exchange, target: TLSSocket, response: ServerResponse, pass: Pass, headers: readonly string[], host: string, ending: Ending): ClientRequest {
  const out = new HostRequest({
    createConnection: () => target,
    method: exchange.request.method!,
    path: pass.target,
    headers: [...headers, "Connection", "close", ...framingHeaders(pass.framed)],
    insecureHTTPParser: false,
  });
  // By default Node drops the headers after the 1,000th without a word.
  out.maxHeadersCount = 0;

  const hostFailed = (error?: unknown): void => {
    if (decided(exchange)) return;
    if (error !== undefined) ending.report(error);
    ending.breakOff(502, `Klyro's egress proxy got no whole answer from ${host}${codeOf(error)}.`);
  };
  out.on("error", hostFailed);
  out.once("close", () => hostFailed());
  out.once("response", (reply) => {
    exchange.reply = reply;
    reply.on("error", hostFailed);
    reply.once("close", () => hostFailed());
    if (exchange.settled) return;
    exchange.status = reply.statusCode!;
    try {
      response.sendDate = false;
      response.writeHead(exchange.status, reply.statusMessage, answerHeaders(reply.rawHeaders));
      // Now, not with the first bytes of the body, which may take long.
      response.write(NOTHING);
      reply.pipe(response);
    } catch (error) {
      hostFailed(error);
    }
  });

  out.write(NOTHING);
  return out;
}

/** Sends the body on as it comes, but for a placeholder: `refused` gets its secret before the whole of it went out. */
function sendBody(exchange: Exchange, out: ClientRequest, scanner: BodyScanner, refused: (secret: string) => void): void {
  const { request } = exchange;
  /** False when the host takes no more for now. */
  const pass = ({ bytes, found }: ReturnType<BodyScanner["push"]>): boolean => {
    if (decided(exchange)) return true;
    if (found === undefined) return bytes.length === 0 || out.write(bytes);
    refused(found);
    return true;
  };
  request.on("data", (chunk: Buffer) => {
    if (pass(scanner.push(chunk))) return;
    request.pause();
    out.once("drain", () => request.resume());
  });
  request.once("end", () => {
    pass(scanner.end());
    if (!decided(exchange)) out.end();
  });
}

/**
 * The TLS server for one CONNECT to `host`, as `hostKey` gives it. It never
 * listens: proxy-chain hands it the client's connection once it answered 200.
 */
export function endTls(instance: TlsEndInstance, client: Socket, host: string, port: number, credentials: HostCredentials): Server {
  const { secrets, names, limits, after, step, failure, report, tell } = instance;

  /** The request in progress, if there is one. */
  let current: { settle: () => void; response: ServerResponse | undefined } | undefined;
  /** Set once the instance answered by itself or cut the connection: nothing that still arrives counts. */
  let over = false;

  let cancelWait = ignore;
  /** Closes the connection when `cancelWait` is not called in time. */
  const wait = (ms: number): void => {
    cancelWait();
    cancelWait = after(ms, () => drop());
  };

  const finish = (): void => {
    over = true;
    cancelWait();
    current?.settle();
  };
  const drop = (): void => {
    finish();
    client.destroy();
  };
  /** Ends the connection so that the client cannot take what it got for a whole answer. */
  const cut = (): void => {
    finish();
    if (!client.destroyed) client.resetAndDestroy();
  };
  client.once("close", finish);

  /** Answers by itself, with one line, and closes the connection. */
  const answer = (secure: TLSSocket, status: number, text: string): void => {
    if (over) return;
    finish();
    if (client.destroyed) return;
    const line = `${text.trimEnd()}\n`;
    const head = [`HTTP/1.1 ${status} ${STATUS_CODES[status]}`, "Connection: close", "Content-Type: text/plain; charset=utf-8", `Content-Length: ${Buffer.byteLength(line)}`];
    secure.end(`${head.join("\r\n")}\r\n\r\n${line}`);
    secure.resume();
    client.once("close", after(DISCARD_MS, () => client.destroy()));
  };

  /** Ends a request that is under way: with an answer of its own, unless a part of the host's may be on its way to the client already. */
  const breakOff = (secure: TLSSocket, status: number, text: string): void => {
    if (current?.response?.headersSent) cut();
    else answer(secure, status, text);
  };

  const misused = (secret: string, place: SecretMisuse["place"]): void => tell(() => secrets.onMisuse?.({ secret, host, place }));

  /** Asks the owner of the secrets, whose errors are not for the client. */
  const ask = <T>(secure: TLSSocket, work: () => Promise<T>): Promise<T> =>
    step(secure, limits.secretMs, `Klyro's egress proxy did not get the secrets for ${host} in time.`, async () => {
      try {
        return await work();
      } catch (error) {
        report(error);
        throw failure(`Klyro's egress proxy could not get the secrets for ${host}.`, 502);
      }
    });

  /** The request with the values in, or a failure that names none of them. */
  const headersFor = async (secure: TLSSocket, pass: Pass): Promise<readonly string[]> => {
    if (pass.swaps.length === 0) return pass.headers;
    const values = await ask(secure, () => Promise.all(pass.swaps.map(async ({ secret }) => [secret, await secrets.value(secret)] as const)));
    try {
      return withValues(pass, new Map(values.filter((pair): pair is [string, string] => pair[1] !== undefined)));
    } catch (error) {
      report(error);
      throw failure(`Klyro's egress proxy has no usable value for a secret of this request to ${host}, so it was not sent.`, 502);
    }
  };

  /** Takes one request through the rules and to the host. `response` is undefined for a CONNECT, which the rules refuse. */
  const serve = async (secure: TLSSocket, request: IncomingMessage, response: ServerResponse | undefined, expectsContinue: boolean): Promise<void> => {
    const exchange: Exchange = { request, target: undefined, reply: undefined, used: [], status: "failed", settled: false };
    const settle = (): void => {
      if (exchange.settled) return;
      exchange.settled = true;
      current = undefined;
      exchange.target?.destroy();
      // What is left of the body goes nowhere, and must not hold up the connection.
      request.resume();
      const [path] = request.url!.split("?", 1);
      for (const { secret } of exchange.used) tell(() => secrets.onUse?.({ secret, host, method: request.method!, path: path!, status: exchange.status }));
    };
    current = { settle, response };
    response?.once("close", () => {
      settle();
      if (!over) wait(limits.nextRequestMs);
    });

    const secretsNow = await ask(secure, async () => secrets.current());
    const verdict = judgeHead({ tls: true, host, port, method: request.method!, target: request.url!, rawHeaders: request.rawHeaders, names, secrets: secretsNow });
    if (verdict.kind === "refuse") {
      for (const { secret, place } of verdict.misuse) misused(secret, place);
      if (verdict.rule === "upgrade") instance.onUpgrade(host, port);
      return answer(secure, verdict.status, verdict.text);
    }
    if (response === undefined) throw new Error("the rules passed a CONNECT");

    const addresses = await instance.addressesOf(secure, host, port);
    const headers = await headersFor(secure, verdict);
    const target = await dial(instance, secure, host, port, addresses);
    exchange.target = target;
    if (exchange.settled || target.destroyed) {
      target.destroy();
      throw failure(`Klyro's egress proxy lost its connection to ${host}.`, 502);
    }

    const ending: Ending = { breakOff: (status, text) => breakOff(secure, status, text), report };
    const out = sendHead(exchange, target, response, verdict, headers, host, ending);
    exchange.used = verdict.swaps;
    if (verdict.framed.kind === "none") {
      out.end();
      request.resume();
      return;
    }
    if (expectsContinue) response.writeContinue();
    sendBody(exchange, out, new BodyScanner(names), (secret) => {
      misused(secret, "body");
      target.destroy();
      ending.breakOff(403, `Klyro's egress proxy refused this request (placeholder): the secret ${secret} may not stand in a body.`);
    });
  };

  const http = createServer({ insecureHTTPParser: false, requireHostHeader: false, keepAliveTimeout: 0 });
  // By default Node drops the headers after the 1,000th without a word, a second Host or a Content-Length too.
  http.maxHeadersCount = 0;

  /** Everything the client asks for inside its TLS connection. */
  const serveHttp = (secure: TLSSocket): void => {
    const begin = (request: IncomingMessage, response: ServerResponse | undefined, expectsContinue: boolean): void => {
      request.on("error", ignore);
      response?.on("error", ignore);
      if (over) request.resume();
      // One request at a time, as on a plain connection.
      else if (current !== undefined) drop();
      else {
        cancelWait();
        serve(secure, request, response, expectsContinue).catch((error: unknown) => {
          const status = instance.statusOf(error);
          if (status !== undefined) return answer(secure, status, (error as Error).message);
          if (!over) report(error);
          answer(secure, 502, `Klyro's egress proxy could not send this request to ${host}.`);
        });
      }
    };
    http.on("request", (request, response) => begin(request, response, false));
    // Without these two, Node would answer an Expect by itself, before the rules saw the request.
    http.on("checkContinue", (request, response) => begin(request, response, true));
    http.on("checkExpectation", (request, response) => begin(request, response, false));
    http.on("connect", (request) => begin(request, undefined, false));
    http.on("clientError", (error) => {
      if (over) return;
      report(error);
      breakOff(secure, 400, "Klyro's egress proxy could not read this request: it is not valid HTTP/1.1.");
    });
    http.emit("connection", secure);
    wait(limits.nextRequestMs);
  };

  const server = createTlsServer({ ...credentials, ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.2" });
  server.on("connection", () => wait(limits.handshakeMs));
  server.on("tlsClientError", (error) => {
    if (over) return;
    report(error);
    drop();
  });
  server.on("secureConnection", (secure) => {
    cancelWait();
    secure.on("error", ignore);
    if (typeof secure.servername === "string" && hostKey(secure.servername) === host) serveHttp(secure);
    else drop();
  });
  return server;
}
