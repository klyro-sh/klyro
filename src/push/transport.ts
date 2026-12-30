import { type ClientHttp2Session, connect, type SecureClientSessionOptions } from "node:http2";
import { Agent, request, type RequestOptions } from "node:https";
import type { ClientRequest } from "node:http";
import { type After, DAY, realAfter } from "../clock.js";

/**
 * The requests to Apple's and Google's push services (SPEC "Push
 * notifications"): one connection per request, to one of four fixed hosts,
 * with a limit on its time and on how much of its answer is read.
 *
 * What an answer holds is untrusted: only a code from a fixed list goes
 * further than the sender that reads it.
 */

/** Every host a push needs. Nothing changes one: no setting, stored value, environment variable or answer. */
export const PUSH_HOSTS = {
  production: "api.push.apple.com",
  sandbox: "api.sandbox.push.apple.com",
  google: "fcm.googleapis.com",
  googleTokens: "oauth2.googleapis.com",
} as const;
type GoogleHost = typeof PUSH_HOSTS.google | typeof PUSH_HOSTS.googleTokens;
type AppleHost = typeof PUSH_HOSTS.production | typeof PUSH_HOSTS.sandbox;

/** What opens the connections and times them. Tests pass their own in code; nothing the owner sets fills it. */
export interface PushNetwork {
  readonly http2: (authority: string, options: SecureClientSessionOptions) => ClientHttp2Session;
  readonly https: (options: RequestOptions) => ClientRequest;
  readonly after: After;
}

export const REAL_PUSH_NETWORK: PushNetwork = { http2: (authority, options) => connect(authority, options), https: (options) => request(options), after: realAfter };

/** The time of one request, from connecting to the end of its answer. */
export const REQUEST_MS = 10_000;
/** The most that is read of an answer. */
export const MAX_ANSWER_BYTES = 64 * 1024;

export const MINUTE = 60_000;
/** How long Apple and Google keep a push for a phone they cannot reach. */
export const KEPT_SECONDS = DAY / 1000;

/** The header or the claims of a JWT, as they go into its text. */
export const jwtPart = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

export interface Answer {
  readonly status: number;
  readonly retryAfter: string | undefined;
  /** Undefined when it is longer than `MAX_ANSWER_BYTES`. */
  readonly body: string | undefined;
}
/** A full answer, or a fixed text that says why there is none. */
export type Reply = Answer | { readonly lost: string };

/** What one try to send came to. */
export type Outcome =
  | { readonly state: "delivered" }
  | { readonly state: "gone" }
  | { readonly state: "dropped" }
  | { readonly state: "refused"; readonly code: string }
  | { readonly state: "failed"; readonly reason: string }
  | { readonly state: "wait"; readonly ms: number; readonly reason: string };

/** Explicit, because the default follows NODE_TLS_REJECT_UNAUTHORIZED. */
const CHECKED = { rejectUnauthorized: true } as const;

interface PushRequest<H extends string> {
  readonly host: H;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** A POST over HTTP/2, as Apple asks for. */
export function postHttp2(network: PushNetwork, { host, path, headers, body }: PushRequest<AppleHost>): Promise<Reply> {
  return withinLimit(network.after, host, (settle, broken, owns) => {
    const session = network.http2(`https://${host}`, { ...CHECKED, servername: host, settings: { enablePush: false } });
    owns(() => session.destroy());
    // Once the server said that it goes away, `destroy` of the session alone waits for the server to end the connection.
    // Not at once: the session may still be writing its last frame.
    session.on("connect", (_session, socket) => owns(() => void setImmediate(() => socket.destroy())));
    session.on("error", broken);
    session.on("close", broken);
    const stream = session.request({ ":method": "POST", ":path": path, ...headers });
    const answer = answerReader(settle);
    let ended = false;
    stream.on("response", (head) => answer.head(head[":status"], head["retry-after"]));
    stream.on("data", (chunk: Buffer) => answer.data(chunk));
    stream.on("end", () => (ended = true));
    // A connection that breaks ends the stream too: only the code tells that from a full answer.
    stream.on("close", () => {
      if (ended && !stream.aborted && stream.rstCode === 0) answer.end();
      broken();
    });
    stream.on("error", broken);
    stream.end(body);
  });
}

/** A POST over HTTP/1.1, for Google. It follows no redirect. */
export function postHttps(network: PushNetwork, { host, path, headers, body }: PushRequest<GoogleHost>): Promise<Reply> {
  return withinLimit(network.after, host, (settle, broken, owns) => {
    // An agent of its own: Node's global one takes a proxy from the environment when NODE_USE_ENV_PROXY is set.
    const agent = new Agent({ keepAlive: false });
    owns(() => agent.destroy());
    const sent = network.https({ ...CHECKED, method: "POST", host, port: 443, servername: host, path, headers: { ...headers, "content-length": String(Buffer.byteLength(body)) }, agent });
    owns(() => sent.destroy());
    const answer = answerReader(settle);
    sent.on("response", (response) => {
      answer.head(response.statusCode, response.headers["retry-after"]);
      response.on("data", (chunk: Buffer) => answer.data(chunk));
      response.on("end", () => (response.complete ? answer.end() : broken()));
      response.on("error", broken);
    });
    sent.on("error", broken);
    sent.on("close", broken);
    sent.end(body);
  });
}

/** Runs one request until it settles, breaks or has taken `REQUEST_MS`, then ends its timer and closes what it owns. */
function withinLimit(after: After, host: string, start: (settle: (reply: Reply) => void, broken: () => void, owns: (close: () => void) => void) => void): Promise<Reply> {
  return new Promise((resolve) => {
    const closes: (() => void)[] = [];
    let settled = false;
    let cancel = (): void => {};
    const settle = (reply: Reply): void => {
      if (settled) return;
      settled = true;
      cancel();
      for (const close of closes.reverse()) close();
      resolve(reply);
    };
    const broken = (): void => settle({ lost: `no connection to ${host}, or it broke` });
    cancel = after(REQUEST_MS, () => settle({ lost: `no full answer from ${host} within ${REQUEST_MS / 1000} seconds` }));
    try {
      start(settle, broken, (close) => void closes.push(close));
    } catch {
      broken();
    }
  });
}

/** Collects one answer, and settles as soon as it ends or is too long. */
function answerReader(settle: (answer: Answer) => void) {
  let head: Omit<Answer, "body"> | undefined;
  const chunks: Buffer[] = [];
  let length = 0;
  const finish = (body: string | undefined): void => {
    if (head !== undefined) settle({ ...head, body });
  };
  return {
    head: (status: number | undefined, retryAfter: string | string[] | undefined): void => {
      if (status !== undefined) head = { status, retryAfter: typeof retryAfter === "string" ? retryAfter : undefined };
    },
    data: (chunk: Buffer): void => {
      length += chunk.length;
      if (length > MAX_ANSWER_BYTES) finish(undefined);
      else chunks.push(chunk);
    },
    end: (): void => finish(Buffer.concat(chunks).toString("utf8")),
  };
}

/** The JSON of an answer, or undefined. The parser's error is dropped: it can quote the text. */
export function answerJson({ body }: Answer): unknown {
  try {
    return JSON.parse(body ?? "");
  } catch {
    return undefined;
  }
}

/** The code an answer gave when it is one of `known`, else only its status. */
export const knownCode = (given: string | undefined, known: ReadonlySet<string>, { status }: Answer): string => (given !== undefined && known.has(given) ? given : `HTTP ${status}`);

/** To try again after `ms`, or later when the answer's `Retry-After` says so, in whole seconds and at most a day. */
export function waitAtLeast(ms: number, reason: string, answer?: Answer): Outcome {
  const asked = /^\d+$/.test(answer?.retryAfter ?? "") ? Math.min(Number(answer?.retryAfter) * 1000, DAY) : 0;
  return { state: "wait", ms: Math.max(ms, asked), reason };
}

export interface ClosableNetwork {
  readonly network: PushNetwork;
  /** From now on every connection is refused. */
  close(): void;
  /** Destroys the connections still open, with their sockets. */
  cut(): void;
}

/** A network whose connections can be refused and cut, for the end of the server. */
export function closable(real: PushNetwork): ClosableNetwork {
  let closed = false;
  let isCut = false;
  const open = new Set<{ destroy(): unknown }>();
  const keep = (part: { destroy(): unknown; once(event: "close", listener: () => void): unknown }): void => {
    open.add(part);
    part.once("close", () => open.delete(part));
    if (isCut) part.destroy();
  };
  const refuse = (): void => {
    if (closed) throw new Error("the server stops");
  };
  return {
    network: {
      after: real.after,
      http2: (authority, options) => {
        refuse();
        const session = real.http2(authority, options);
        keep(session);
        session.once("connect", (_session, socket) => keep(socket));
        return session;
      },
      https: (options) => {
        refuse();
        const request = real.https(options);
        keep(request);
        request.once("socket", keep);
        return request;
      },
    },
    close: () => void (closed = true),
    cut: () => {
      isCut = true;
      for (const part of [...open]) part.destroy();
    },
  };
}
