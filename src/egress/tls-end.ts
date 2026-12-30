import { ClientRequest, createServer, type IncomingMessage, type ServerResponse, STATUS_CODES } from "node:http";
import type { Socket } from "node:net";
import { connect, createServer as createTlsServer, type Server, type TLSSocket } from "node:tls";
import type { After } from "../clock.js";
import { type Address, fixedLookup } from "./addresses.js";
import { hostKey } from "./allowlist.js";
import type { EgressAuthority, HostCredentials } from "./authority.js";
import { BodyScanner, type Framing, type Head, headersOf, judgeHead, namedByConnection, type Pass, type Place, withValues } from "./injection.js";

/**
 * The connections of a host that has a secret (SPEC.md "Injection"): the proxy
 * ends the client's TLS here, asks the rules of injection.ts about each
 * request, and sends it with the values in over a TLS connection of its own.
 * serve-secrets.ts gives an instance the secrets of its session's file, where
 * a worker's start and restore write them (src/sessions/session-secrets.ts).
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
  const headers = headersOf(rawHeaders);
  const dropped = new Set([...HOP_BY_HOP, ...namedByConnection(headers), "content-length"]);
  const length = headers.filter(({ key }) => key === "content-length");
  // The length goes last: Node encodes a Content-Disposition that follows it a second time.
  return [...headers.filter(({ key }) => !dropped.has(key)), ...length].flatMap(({ name, raw }) => [name, raw]);
}

/** An error's code, for the line a client gets. It holds no address and nothing of the request. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? ` (${code})` : "";
}

/** One client's connection whose TLS ends here, and everything about it that changes. */
interface Connection {
  readonly instance: TlsEndInstance;
  readonly client: Socket;
  readonly host: string;
  readonly port: number;
  /** The request in progress, if there is one. */
  current: Exchange | undefined;
  /** Set once the instance answered by itself or cut the connection, or the client left: nothing that still arrives counts. */
  over: boolean;
  cancelWait: () => void;
}

/** One request on its way through the instance, from its head to the end of its answer. */
interface Exchange {
  readonly connection: Connection;
  /** The client's side of the connection, inside its TLS. */
  readonly secure: TLSSocket;
  readonly request: IncomingMessage;
  /** Undefined for a CONNECT, which the rules refuse. */
  readonly response: ServerResponse | undefined;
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

/** An exchange that the client can be answered on: every one but a CONNECT. */
type Answerable = Exchange & { readonly response: ServerResponse };
/** An exchange whose connection to the host is open and verified. */
type Dialed = Answerable & { readonly target: TLSSocket };

// The ways a request and a connection end.

/** Ends a request, and tells which values it used. */
function settle(exchange: Exchange): void {
  if (exchange.settled) return;
  const { connection, request, used, status } = exchange;
  const { instance, host } = connection;
  exchange.settled = true;
  connection.current = undefined;
  exchange.target?.destroy();
  // What is left of the body goes nowhere, and must not hold up the connection.
  request.resume();
  const [path] = request.url!.split("?", 1);
  for (const { secret } of used) instance.tell(() => instance.secrets.onUse?.({ secret, host, method: request.method!, path: path!, status }));
}

function finish(connection: Connection): void {
  connection.over = true;
  connection.cancelWait();
  if (connection.current !== undefined) settle(connection.current);
}

function drop(connection: Connection): void {
  finish(connection);
  connection.client.destroy();
}

/** Ends the connection so that the client cannot take what it got for a whole answer. */
function cut(connection: Connection): void {
  finish(connection);
  if (!connection.client.destroyed) connection.client.resetAndDestroy();
}

/** Answers by itself, with one line, and closes the connection. */
function answer(connection: Connection, secure: TLSSocket, status: number, text: string): void {
  const { client, instance } = connection;
  if (connection.over) return;
  finish(connection);
  if (client.destroyed) return;
  const line = `${text.trimEnd()}\n`;
  const head = [`HTTP/1.1 ${status} ${STATUS_CODES[status]}`, "Connection: close", "Content-Type: text/plain; charset=utf-8", `Content-Length: ${Buffer.byteLength(line)}`];
  secure.end(`${head.join("\r\n")}\r\n\r\n${line}`);
  secure.resume();
  client.once("close", instance.after(DISCARD_MS, () => client.destroy()));
}

/** Ends a request that is under way: with an answer of its own, unless a part of the host's may be on its way to the client already. */
function breakOff(connection: Connection, secure: TLSSocket, status: number, text: string): void {
  if (connection.current?.response?.headersSent) cut(connection);
  else answer(connection, secure, status, text);
}

/** Closes the connection when `cancelWait` is not called in time. */
function wait(connection: Connection, ms: number): void {
  connection.cancelWait();
  connection.cancelWait = connection.instance.after(ms, () => drop(connection));
}

/**
 * Whether nothing that happens to the host's connection changes the outcome any more: the request is over, or the
 * host's whole answer is here, also when the client has yet to read it.
 */
const decided = (exchange: Exchange): boolean => exchange.settled || exchange.reply?.complete === true;

// The stages of a request, in the order `serve` takes them.

/** Asks the owner of the secrets, whose errors are not for the client. */
function ask<T>({ connection, secure }: Exchange, work: () => Promise<T>): Promise<T> {
  const { instance, host } = connection;
  return instance.step(secure, instance.limits.secretMs, `Klyro's egress proxy did not get the secrets for ${host} in time.`, async () => {
    try {
      return await work();
    } catch (error) {
      instance.report(error);
      throw instance.failure(`Klyro's egress proxy could not get the secrets for ${host}.`, 502);
    }
  });
}

function misused({ connection }: Exchange, secret: string, place: SecretMisuse["place"]): void {
  const { instance, host } = connection;
  instance.tell(() => instance.secrets.onMisuse?.({ secret, host, place }));
}

/** Holds the head against the rules. Undefined when they refuse it: the client has its answer then. */
async function judge(exchange: Exchange): Promise<Pass | undefined> {
  const { connection, secure, request } = exchange;
  const { instance, host, port } = connection;
  const secrets = await ask(exchange, async () => instance.secrets.current());
  const verdict = judgeHead({ tls: true, host, port, method: request.method!, target: request.url!, rawHeaders: request.rawHeaders, names: instance.secrets.names, secrets });
  if (verdict.kind !== "refuse") return verdict;
  for (const { secret, place } of verdict.misuse) misused(exchange, secret, place);
  if (verdict.rule === "upgrade") instance.onUpgrade(host, port);
  answer(connection, secure, verdict.status, verdict.text);
  return undefined;
}

/** The addresses of the host that are allowed, looked up again for each request. */
function resolve({ connection, secure }: Exchange): Promise<readonly Address[]> {
  return connection.instance.addressesOf(secure, connection.host, connection.port);
}

/** The headers with the values in, or a failure that names none of them. */
async function fetchValues(exchange: Exchange, pass: Pass): Promise<readonly string[]> {
  const { instance, host } = exchange.connection;
  if (pass.swaps.length === 0) return pass.headers;
  const values = await ask(exchange, () => Promise.all(pass.swaps.map(async ({ secret }) => [secret, await instance.secrets.value(secret)] as const)));
  try {
    return withValues(pass, new Map(values.filter((pair): pair is [string, string] => pair[1] !== undefined)));
  } catch (error) {
    instance.report(error);
    throw instance.failure(`Klyro's egress proxy has no usable value for a secret of this request to ${host}, so it was not sent.`, 502);
  }
}

/** Opens the connection to the host, and gives it only once its certificate is verified. */
async function dial(exchange: Answerable, addresses: readonly Address[]): Promise<Dialed> {
  const { instance, host, port } = exchange.connection;
  const { failure, report, hostAuthorities } = instance;
  const target = await instance.step(exchange.secure, instance.limits.dialMs, `Klyro's egress proxy could not connect to ${host} in time.`, (signal) =>
    new Promise<TLSSocket>((opened, reject) => {
      const socket = instance.track(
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
      const broke = (error: Error): void => {
        if (!signal.aborted) report(error);
        failed(error);
      };
      const closed = (): void => failed();
      signal.addEventListener("abort", () => socket.destroy());
      socket.once("error", broke);
      socket.once("close", closed);
      socket.once("secureConnect", () => {
        if (!socket.authorized) {
          socket.destroy();
          return failed();
        }
        // What fails from here on is for the request to report, once.
        socket.off("error", broke);
        socket.off("close", closed);
        opened(socket);
      });
    }),
  );
  const dialed = Object.assign(exchange, { target });
  if (exchange.settled || target.destroyed) {
    target.destroy();
    // It broke as it opened, when neither the dial nor the request listened.
    if (!exchange.settled && target.errored !== null) report(target.errored);
    throw failure(`Klyro's egress proxy lost its connection to ${host}.`, 502);
  }
  return dialed;
}

/** Sends the request to the host, whose answer goes back as it comes. */
function forward(exchange: Dialed, pass: Pass, headers: readonly string[], expectsContinue: boolean): void {
  const out = sendHead(exchange, pass, headers);
  exchange.used = pass.swaps;
  if (pass.framed.kind === "none") {
    out.end();
    exchange.request.resume();
    return;
  }
  if (expectsContinue) exchange.response.writeContinue();
  sendBody(exchange, out);
}

/** Sends the head of a request to the host, and passes the host's answer on as it comes. */
function sendHead(exchange: Dialed, pass: Pass, headers: readonly string[]): ClientRequest {
  const { connection, secure, request, response, target } = exchange;
  const { instance, host } = connection;
  const out = new HostRequest({
    createConnection: () => target,
    method: request.method!,
    path: pass.target,
    headers: [...headers, "Connection", "close", ...framingHeaders(pass.framed)],
    insecureHTTPParser: false,
  });
  // By default Node drops the headers after the 1,000th without a word.
  out.maxHeadersCount = 0;

  const hostFailed = (error?: unknown): void => {
    if (decided(exchange)) return;
    if (error !== undefined) instance.report(error);
    breakOff(connection, secure, 502, `Klyro's egress proxy got no whole answer from ${host}${codeOf(error)}.`);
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

/** Sends the body on as it comes. A placeholder in it ends the request before the whole of it went out. */
function sendBody(exchange: Dialed, out: ClientRequest): void {
  const { connection, secure, request, target } = exchange;
  const scanner = new BodyScanner(connection.instance.secrets.names);
  /** False when the host takes no more for now. */
  const send = ({ bytes, found }: ReturnType<BodyScanner["push"]>): boolean => {
    if (decided(exchange)) return true;
    if (found === undefined) return bytes.length === 0 || out.write(bytes);
    misused(exchange, found, "body");
    target.destroy();
    breakOff(connection, secure, 403, `Klyro's egress proxy refused this request (placeholder): the secret ${found} may not stand in a body.`);
    return true;
  };
  request.on("data", (chunk: Buffer) => {
    if (send(scanner.push(chunk))) return;
    request.pause();
    out.once("drain", () => request.resume());
  });
  request.once("end", () => {
    send(scanner.end());
    if (!decided(exchange)) out.end();
  });
}

const isAnswerable = (exchange: Exchange): exchange is Answerable => exchange.response !== undefined;

/** Takes one request through the rules and to the host. */
async function serve(exchange: Exchange, expectsContinue: boolean): Promise<void> {
  const pass = await judge(exchange);
  if (pass === undefined) return;
  if (!isAnswerable(exchange)) throw new Error("the rules passed a CONNECT");
  const addresses = await resolve(exchange);
  const headers = await fetchValues(exchange, pass);
  forward(await dial(exchange, addresses), pass, headers, expectsContinue);
}

/** Starts on a request, unless the connection is over or still has one. */
function begin(connection: Connection, secure: TLSSocket, request: IncomingMessage, response: ServerResponse | undefined, expectsContinue: boolean): void {
  const { instance, host } = connection;
  request.on("error", ignore);
  response?.on("error", ignore);
  if (connection.over) {
    request.resume();
    return;
  }
  // One request at a time, as on a plain connection.
  if (connection.current !== undefined) return drop(connection);
  connection.cancelWait();
  const exchange: Exchange = { connection, secure, request, response, target: undefined, reply: undefined, used: [], status: "failed", settled: false };
  connection.current = exchange;
  response?.once("close", () => {
    settle(exchange);
    if (!connection.over) wait(connection, instance.limits.nextRequestMs);
  });
  serve(exchange, expectsContinue).catch((error: unknown) => {
    const status = instance.statusOf(error);
    if (status !== undefined) return answer(connection, secure, status, (error as Error).message);
    if (!connection.over) instance.report(error);
    answer(connection, secure, 502, `Klyro's egress proxy could not send this request to ${host}.`);
  });
}

/** Everything the client asks for inside its TLS connection. */
function serveHttp(connection: Connection, secure: TLSSocket): void {
  const http = createServer({ insecureHTTPParser: false, requireHostHeader: false, keepAliveTimeout: 0 });
  // By default Node drops the headers after the 1,000th without a word, a second Host or a Content-Length too.
  http.maxHeadersCount = 0;
  http.on("request", (request, response) => begin(connection, secure, request, response, false));
  // Without these two, Node would answer an Expect by itself, before the rules saw the request.
  http.on("checkContinue", (request, response) => begin(connection, secure, request, response, true));
  http.on("checkExpectation", (request, response) => begin(connection, secure, request, response, false));
  http.on("connect", (request) => begin(connection, secure, request, undefined, false));
  http.on("clientError", (error) => {
    if (connection.over) return;
    connection.instance.report(error);
    breakOff(connection, secure, 400, "Klyro's egress proxy could not read this request: it is not valid HTTP/1.1.");
  });
  http.emit("connection", secure);
  wait(connection, connection.instance.limits.nextRequestMs);
}

/**
 * The TLS server for one CONNECT to `host`, as `hostKey` gives it. It never
 * listens: proxy-chain hands it the client's connection once it answered 200.
 */
export function endTls(instance: TlsEndInstance, client: Socket, host: string, port: number, credentials: HostCredentials): Server {
  const connection: Connection = { instance, client, host, port, current: undefined, over: false, cancelWait: ignore };
  client.once("close", () => finish(connection));

  const server = createTlsServer({ ...credentials, ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.2" });
  server.on("connection", () => wait(connection, instance.limits.handshakeMs));
  server.on("tlsClientError", (error) => {
    if (connection.over) return;
    instance.report(error);
    drop(connection);
  });
  server.on("secureConnection", (secure) => {
    connection.cancelWait();
    secure.on("error", ignore);
    if (typeof secure.servername === "string" && hostKey(secure.servername) === host) serveHttp(connection, secure);
    else drop(connection);
  });
  return server;
}
