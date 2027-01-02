import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { type ClientRequest, createServer, type IncomingHttpHeaders, request as httpRequest, type ServerResponse } from "node:http";
import type { RequestOptions } from "node:https";
import { type AddressInfo, connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, createServer as createTlsServer, type TLSSocket } from "node:tls";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type After, systemClock } from "../src/clock.js";
import { createEgressAuthority } from "../src/egress/authority.js";
import { type KeyRelay, type KeyRelayOptions, type RelayLimits, startKeyRelay } from "../src/key-relay/relay.js";

// These bind a local port, which a worker's sandbox refuses (test/local-port-suites.json).
// No test reaches a provider: `request` sends to a server of the test's own, and the key is made up.

const KEY = "sk-made-up-for-this-test-0123456789";
const MiB = 1024 * 1024;
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Sent {
  readonly options: RequestOptions;
  readonly request: ClientRequest;
}
interface Arrived {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  readonly response: ServerResponse;
}

/** A provider of the test's own: `answer` gets each request once it has arrived whole. */
async function provider(answer: (response: ServerResponse, arrived: Arrived) => void) {
  const sent: Sent[] = [];
  const arrived: Arrived[] = [];
  const server = createServer((request, response) => {
    response.on("error", () => {});
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      const all = { url: request.url!, headers: request.headers, body, response };
      arrived.push(all);
      answer(response, all);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const request = (options: RequestOptions): ClientRequest => {
    const { method, path, headers } = options;
    const made = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false } as RequestOptions);
    sent.push({ options, request: made });
    return made;
  };
  return { sent, arrived, request };
}

/** Waits until the relay's request to the provider has closed, with an error or without. */
const ends = ({ request }: Sent): Promise<unknown> => new Promise((resolve) => request.once("close", resolve));

/** Timers a test sets off itself. */
class Timers {
  readonly waiting = new Set<{ ms: number; fn: () => void }>();
  readonly after: After = (ms, fn) => {
    const timer = { ms, fn };
    this.waiting.add(timer);
    return () => void this.waiting.delete(timer);
  };
  fire(ms: number): void {
    for (const timer of this.waiting) if (timer.ms === ms) timer.fn();
  }
}

async function start(options: Partial<KeyRelayOptions> = {}): Promise<KeyRelay> {
  const relay = await startKeyRelay({ provider: "anthropic", key: KEY, model: "the-model", listen: { port: 0 }, after: new Timers().after, ...options });
  cleanups.push(() => relay.close());
  return relay;
}

/** One connection of the program inside, with all it received. */
class Program {
  received = "";
  readonly closed: Promise<unknown>;
  constructor(readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => (this.received += chunk.toString("latin1")));
    socket.on("error", () => {});
    this.closed = new Promise((resolve) => socket.once("close", resolve));
  }
  async until(text: string): Promise<void> {
    while (!this.received.includes(text)) {
      if (this.socket.destroyed) throw new Error(`closed before "${text}": ${this.received}`);
      await Promise.race([once(this.socket, "data"), this.closed]);
    }
  }
  get status(): number {
    return Number(this.received.split(" ")[1]);
  }
  /** The head in lower case, and the body as it came, with the marks of its chunks. */
  get head(): string {
    return this.received.slice(0, this.received.indexOf("\r\n\r\n")).toLowerCase();
  }
  get body(): string {
    return this.received.slice(this.received.indexOf("\r\n\r\n") + 4);
  }
}

async function open(to: number | string, text: string): Promise<Program> {
  const program = new Program(typeof to === "string" ? connect(to) : connect(to, "127.0.0.1"));
  cleanups.push(() => program.socket.destroy());
  await once(program.socket, "connect");
  program.socket.write(text);
  return program;
}

const REQUEST = { model: "the-model", max_tokens: 100, messages: [{ role: "user", content: "hi" }] };
const BODY = JSON.stringify(REQUEST);
const TYPE = "content-type: application/json\r\n";

const headOf = (target: string, more: string, method = "POST"): string => `${method} ${target} HTTP/1.1\r\nhost: relay\r\n${more}\r\n`;
const whole = (target: string, body = BODY, more = TYPE, method = "POST"): string => headOf(target, `${more}content-length: ${Buffer.byteLength(body)}\r\n`, method) + body;
const chunk = (text: string): string => `${text.length.toString(16)}\r\n${text}\r\n`;

/** Sends one request and waits until its connection ended. */
async function send(relay: KeyRelay, text: string): Promise<Program> {
  const program = await open(relay.port!, text);
  await program.closed;
  return program;
}
const post = (relay: KeyRelay, body = BODY, more = TYPE): Promise<Program> => send(relay, whole(`${relay.basePath}/messages`, body, more));

const fine = (response: ServerResponse): void => void response.writeHead(200, { "content-type": "application/json" }).end("{\"ok\":true}");

describe("what the provider gets", () => {
  /** The one beta that goes on, and one that does not. */
  const BETA = "interleaved-thinking-2025-05-14";
  const OTHER_BETA = "files-api-2025-04-14";
  const asking = (...betas: string[]): string => `anthropic-beta: ${betas.join(", ")}\r\n`;
  const OWN = `${TYPE}x-api-key: mine\r\nauthorization: Bearer mine\r\ncookie: a=b\r\nx-other: 1\r\n`;

  it("is Anthropic's fixed address and headers, and no other header of the program", async () => {
    const { sent, arrived, request } = await provider(fine);
    const relay = await start({ request });
    const text = whole(`${relay.basePath}/messages?beta=true`, BODY, `${OWN}${asking(OTHER_BETA, BETA)}`);
    expect((await send(relay, text)).status).toBe(200);
    const { options } = sent[0]!;
    expect({ host: options.host, port: options.port, path: options.path, method: options.method }).toEqual({ host: "api.anthropic.com", port: 443, path: "/v1/messages", method: "POST" });
    expect(options.headers).toEqual({
      host: "api.anthropic.com",
      "content-type": "application/json",
      "content-length": String(BODY.length),
      accept: "application/json",
      "accept-encoding": "identity",
      "x-api-key": KEY,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": BETA,
    });
    expect(arrived[0]!.body).toBe(BODY);
    expect(relay.counts()).toEqual({ requests: 1, refused: 0, failed: 0 });
  });

  it("holds no anthropic-beta when the program asks for another one only", async () => {
    const { sent, request } = await provider(fine);
    await post(await start({ request }), BODY, `${OWN}${asking(OTHER_BETA)}`);
    expect(sent[0]!.options.headers).not.toHaveProperty("anthropic-beta");
  });

  it("is OpenAI's fixed address and headers", async () => {
    const { sent, request } = await provider(fine);
    const relay = await start({ request, provider: "openai" });
    const body = JSON.stringify({ model: "the-model", max_output_tokens: 1, store: false, stream: true, input: [{ role: "user", content: "hi" }] });
    expect((await send(relay, whole(`${relay.basePath}/responses`, body, `${OWN}${asking(BETA)}`))).status).toBe(200);
    const { options } = sent[0]!;
    expect([options.host, options.port, options.path]).toEqual(["api.openai.com", 443, "/v1/responses"]);
    expect(options.headers).toEqual({
      host: "api.openai.com",
      "content-type": "application/json",
      "content-length": String(body.length),
      accept: "text/event-stream",
      "accept-encoding": "identity",
      authorization: `Bearer ${KEY}`,
    });
  });

  it("comes over the relay's own agent with the certificate checked, whatever the environment says", async () => {
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9");
    const { sent, request } = await provider(fine);
    await post(await start({ request }));
    const { options } = sent[0]!;
    expect(options.rejectUnauthorized).toBe(true);
    const agent = options.agent as unknown as { options: Record<string, unknown>; keepAlive: boolean };
    expect(agent.options["rejectUnauthorized"]).toBe(true);
    expect(agent.options["proxyEnv"]).toBeUndefined();
    expect(agent.keepAlive).toBe(false);
  });

  it("holds a doubled key once, with the value that was checked", async () => {
    const { arrived, request } = await provider(fine);
    const relay = await start({ request });
    expect((await post(relay, `{"model":"another",${BODY.slice(1)}`)).status).toBe(200);
    expect(arrived[0]!.body).toBe(BODY);
    expect((await post(relay, `${BODY.slice(0, -1)},"model":"another"}`)).status).toBe(400);
    expect(arrived).toHaveLength(1);
  });
});

describe("what gets through", () => {
  it("is nothing without the token, on another path or by another method", async () => {
    const { sent, request } = await provider(fine);
    const relay = await start({ request });
    const { basePath } = relay;
    const wrong = basePath.replace(/^\/./, (start) => (start === "/A" ? "/B" : "/A"));
    for (const text of [whole("/messages"), whole(`${wrong}/messages`), whole(`http://127.0.0.1${basePath}/messages`), whole(basePath.slice(0, 20)), whole("/")]) {
      const program = await send(relay, text);
      expect([program.status, program.body]).toEqual([404, ""]);
    }
    expect(relay.counts().requests).toBe(0);
    const targets = ["", "/files", "/../files", "/messages/", "/messages?beta=false", "/messages/../files", "/%6dessages", "/responses", "/messages/count_tokens"];
    for (const target of targets) expect((await send(relay, whole(basePath + target))).status).toBe(404);
    for (const method of ["GET", "PUT", "DELETE"]) expect((await send(relay, whole(`${basePath}/messages`, BODY, TYPE, method))).status).toBe(404);
    expect(relay.counts()).toEqual({ requests: targets.length + 3, refused: targets.length + 3, failed: 0 });
    expect(sent).toEqual([]);
  });

  it("is only JSON that the check allows, with a reason in the provider's form", async () => {
    const { sent, request } = await provider(fine);
    const relay = await start({ request });
    for (const more of ["", "content-type: text/plain\r\n", `${TYPE}content-encoding: gzip\r\n`]) expect((await post(relay, BODY, more)).status).toBe(400);
    const broken = await post(relay, "{\"model\": secret-part");
    expect(broken.status).toBe(400);
    expect(broken.body).not.toContain("secret-part");
    const refused = await post(relay, JSON.stringify({ ...REQUEST, mcp_servers: [] }));
    expect(JSON.parse(refused.body)).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: "The key relay refused the request: mcp_servers is not an allowed field" },
    });
    expect(refused.head).toContain("connection: close");
    expect(sent).toEqual([]);
  });

  it("is no body of 10 MiB of nested arrays, and the next request is served", async () => {
    const { sent, request } = await provider(fine);
    const relay = await start({ request });
    const deep = "[".repeat(5 * MiB) + "]".repeat(5 * MiB);
    const call = `{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"read","input":{"a":${deep}}}]}`;
    const program = await post(relay, BODY.replace("\"messages\":[", `"messages":[${call},`));
    expect(program.status).toBe(400);
    expect(program.body).toContain("nested deeper than 100 levels");
    expect(sent).toEqual([]);
    expect((await post(relay)).status).toBe(200);
  });
});

describe("what comes back", () => {
  it("is a 2xx answer as it comes, with the listed headers only", async () => {
    const { arrived, request } = await provider((response) => {
      response.writeHead(200, { "content-type": "text/event-stream", "request-id": "r1", "x-request-id": `a-${KEY}`, "set-cookie": "a=b", "retry-after": "1" });
      response.write("event: one\n\n");
    });
    const relay = await start({ request });
    const program = await open(relay.port!, whole(`${relay.basePath}/messages`));
    await program.until("event: one");
    expect(program.received).not.toContain("event: two");
    arrived[0]!.response.end("event: two\n\n");
    await program.closed;
    expect(program.received).toContain("event: two");
    expect(program.head).toContain("content-type: text/event-stream");
    expect(program.head).toContain("request-id: r1");
    expect(program.head).toContain("retry-after: 1");
    expect(program.head).not.toContain("x-request-id");
    expect(program.head).not.toContain("set-cookie");
    expect(program.received).not.toContain(KEY);
    expect(relay.counts()).toEqual({ requests: 1, refused: 0, failed: 0 });
  });

  const failures: [string, number, (response: ServerResponse) => void, string][] = [
    ["a 401 that repeats the key", 401, (r) => r.writeHead(401, { "request-id": KEY }).end(`{"bad":"${KEY}"}`), "refused the key"],
    ["a 403 that repeats a part of it", 403, (r) => r.writeHead(403).end(KEY.slice(0, 20)), "refused the key"],
    ["a 500 that repeats it", 500, (r) => r.writeHead(500, { "x-request-id": KEY }).end(`before ${KEY} after`), "before [the key] after"],
    ["a 500 that repeats it in base64", 500, (r) => r.writeHead(500).end(Buffer.from(`xx${KEY}`).toString("base64")), "not one that the key relay passes on"],
    ["a 529 without it", 529, (r) => r.writeHead(529, { "retry-after": "7" }).end("overloaded"), "overloaded"],
    ["a 500 whose key lies across the 64 KiB mark", 500, (r) => r.writeHead(500).end("x".repeat(64 * 1024 - 10) + KEY), "not one that the key relay passes on"],
    ["a 302", 502, (r) => r.writeHead(302, { location: "https://elsewhere.example/" }).end(), "another address"],
    ["an answer in gzip", 502, (r) => r.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync("hi")), "encoding"],
    ["a failure that breaks off", 502, (r) => {
      r.writeHead(500, { "content-length": "100" }).write("part", () => r.destroy());
    }, "no complete answer"],
  ];

  it.each(failures)("holds no key after %s", async (_, status, answer, text) => {
    const { sent, request } = await provider(answer);
    const relay = await start({ request });
    const program = await post(relay);
    expect(program.status).toBe(status);
    expect(program.body).toContain(text);
    expect(program.received).not.toContain(KEY.slice(0, 20));
    expect(sent).toHaveLength(1);
    expect(relay.counts()).toEqual({ requests: 1, refused: 0, failed: 1 });
  });

  it("holds no key when a 500 has it split over two chunks", async () => {
    const { request } = await provider((response) => {
      response.writeHead(500);
      response.write(`before ${KEY.slice(0, 15)}`, () => setImmediate(() => response.end(`${KEY.slice(15)} after`)));
    });
    const program = await post(await start({ request }));
    expect(program.body).toBe("before [the key] after");
  });

  it("is a 502 when the provider cannot be reached", async () => {
    const free = createServer().listen(0, "127.0.0.1");
    await once(free, "listening");
    const { port } = free.address() as AddressInfo;
    free.close();
    await once(free, "close");
    const relay = await start({ request: ({ headers }) => httpRequest({ host: "127.0.0.1", port, method: "POST", headers: headers!, agent: false }) });
    expect((await post(relay)).status).toBe(502);
    expect(relay.counts()).toEqual({ requests: 1, refused: 0, failed: 1 });
  });

  it("is a 502 when sending throws", async () => {
    const relay = await start({
      request: () => {
        throw new Error(KEY);
      },
    });
    const program = await post(relay);
    expect(program.status).toBe(502);
    expect(program.received).not.toContain(KEY);
  });
});

describe("a side that goes away", () => {
  it("leaves the relay serving when the program resets in the middle of a body", async () => {
    const { request } = await provider(fine);
    const relay = await start({ request, limits: { atOnce: 1 } });
    const program = await open(relay.port!, headOf(`${relay.basePath}/messages`, `${TYPE}content-length: 1000\r\n`) + "{\"model\":");
    await vi.waitFor(() => expect(relay.counts().requests).toBe(1));
    program.socket.resetAndDestroy();
    await vi.waitFor(async () => expect((await post(relay)).status).toBe(200));
  });

  it("cuts the program when the provider breaks in the middle of an answer, and goes on serving", async () => {
    let broken = false;
    const { request } = await provider((response) => {
      if (broken) return fine(response);
      broken = true;
      response.writeHead(200).write("event: one\n\n", () => response.destroy());
    });
    const relay = await start({ request });
    const program = await post(relay);
    expect(program.received).not.toMatch(/\r\n0\r\n\r\n$/);
    expect(relay.counts().failed).toBe(1);
    expect((await post(relay)).status).toBe(200);
  });

  it("ends the request to the provider when the program hangs up", async () => {
    const { sent, request } = await provider((response) => void response.writeHead(200).write("event: one\n\n"));
    const relay = await start({ request });
    const program = await open(relay.port!, whole(`${relay.basePath}/messages`));
    await program.until("event: one");
    const ended = ends(sent[0]!);
    program.socket.destroy();
    await ended;
    expect(relay.counts()).toEqual({ requests: 1, refused: 0, failed: 1 });
  });
});

describe("the limits", () => {
  it("answer the 201st request with 429, and count none with a wrong token", async () => {
    const { sent, request } = await provider(fine);
    const relay = await start({ request });
    for (let i = 0; i < 300; i++) await send(relay, whole("/wrong/v1/messages"));
    expect(relay.counts().requests).toBe(0);
    for (let i = 0; i < 200; i++) expect((await post(relay)).status).toBe(200);
    expect((await post(relay)).status).toBe(429);
    expect(sent).toHaveLength(200);
    expect(relay.counts()).toEqual({ requests: 201, refused: 1, failed: 0 });
  });

  it("answer a fifth request with 429 while four bodies are still arriving", async () => {
    const { request } = await provider(fine);
    const relay = await start({ request });
    const text = whole(`${relay.basePath}/messages`);
    const four = await Promise.all([1, 2, 3, 4].map(() => open(relay.port!, text.slice(0, -5))));
    await vi.waitFor(() => expect(relay.counts().requests).toBe(4));
    expect((await post(relay)).status).toBe(429);
    for (const program of four) program.socket.write(text.slice(-5));
    await Promise.all(four.map((program) => program.closed));
    expect(four.map((program) => program.status)).toEqual([200, 200, 200, 200]);
    expect((await post(relay)).status).toBe(200);
  });

  it("answer a request past totalBytes with 429", async () => {
    const { sent, request } = await provider(fine);
    const relay = await start({ request, limits: { totalBytes: BODY.length + 10 } });
    expect((await post(relay)).status).toBe(200);
    expect((await post(relay)).status).toBe(429);
    expect(sent).toHaveLength(1);
  });

  it("answer a body over bodyBytes with 413, by its length or by its chunks", async () => {
    const { sent, request } = await provider(fine);
    const relay = await start({ request, limits: { bodyBytes: BODY.length } });
    expect((await post(relay)).status).toBe(200);
    expect((await post(relay, `${BODY} `)).status).toBe(413);
    const program = await open(relay.port!, headOf(`${relay.basePath}/messages`, `${TYPE}transfer-encoding: chunked\r\n`) + chunk(BODY) + chunk(" "));
    await program.closed;
    expect(program.status).toBe(413);
    expect(program.head).toContain("connection: close");
    expect(sent).toHaveLength(1);
  });

  it("count a body as long as it is written again, for one request and for all", async () => {
    const { sent, request } = await provider(fine);
    const body = BODY.replace("}]", ",\"content\":[{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"n\",\"input\":{\"a\":1e20}}]}]");
    const written = JSON.stringify(JSON.parse(body)).length;
    const statusWith = async (limits: Partial<RelayLimits>): Promise<number> => (await post(await start({ request, limits }), body)).status;
    expect(await statusWith({ bodyBytes: written - 1 })).toBe(413);
    expect(await statusWith({ totalBytes: written - 1 })).toBe(429);
    expect(sent).toEqual([]);
    expect(await statusWith({ bodyBytes: written, totalBytes: written })).toBe(200);
  });

  it("answer with 504 at requestMs, and cut an answer that has begun", async () => {
    const timers = new Timers();
    let begin = false;
    const { sent, request } = await provider((response) => {
      if (begin) response.writeHead(200).write("event: one\n\n");
    });
    const relay = await start({ request, after: timers.after, limits: { requestMs: 60_000 } });
    const text = whole(`${relay.basePath}/messages`);

    const silent = await open(relay.port!, text);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const ended = ends(sent[0]!);
    timers.fire(60_000);
    await Promise.all([silent.closed, ended]);
    expect(silent.status).toBe(504);

    const half = await open(relay.port!, text.slice(0, -5));
    await vi.waitFor(() => expect(relay.counts().requests).toBe(2));
    timers.fire(60_000);
    await half.closed;
    expect(half.status).toBe(504);

    begin = true;
    const begun = await open(relay.port!, text);
    await begun.until("event: one");
    timers.fire(60_000);
    await begun.closed;
    expect(begun.received).not.toMatch(/\r\n0\r\n\r\n$/);
    expect(relay.counts()).toEqual({ requests: 3, refused: 1, failed: 2 });
    await vi.waitFor(() => expect(timers.waiting.size).toBe(0));
  });

  it("close a connection without a whole head after 10 seconds, and one past 32", async () => {
    const timers = new Timers();
    const { request } = await provider(fine);
    const relay = await start({ request, after: timers.after });
    const idle = await Promise.all(Array.from({ length: 32 }, () => open(relay.port!, "POST / HTTP/1.1\r\n")));
    await vi.waitFor(() => expect(timers.waiting.size).toBe(32));
    const more = await open(relay.port!, whole(`${relay.basePath}/messages`));
    await more.closed;
    expect(more.received).toBe("");
    timers.fire(10_000);
    await Promise.all(idle.map((program) => program.closed));
    expect((await post(relay)).status).toBe(200);
  });

  it("take one request for each connection", async () => {
    const { sent, request } = await provider(() => {});
    const relay = await start({ request });
    const text = whole(`${relay.basePath}/messages`);
    await (await open(relay.port!, text + text)).closed;
    expect(relay.counts().requests).toBe(1);
    expect(sent.length).toBeLessThan(2);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "above"])("are refused at the start when one is %s", async (value) => {
    const defaults = { requests: 200, atOnce: 4, bodyBytes: 16 * MiB, totalBytes: 64 * MiB, outputTokens: 32_000, requestMs: 600_000 };
    for (const [name, most] of Object.entries(defaults)) {
      await expect(start({ limits: { [name]: value === "above" ? most + 1 : value } })).rejects.toThrow(`limit ${name} must be a whole number`);
    }
  });
});

describe("a session", () => {
  const PLENTY = { newTokens: 1_000_000, cachedTokens: 1_000_000 };
  const REQUEST_MS = 10 * 60_000;
  const ANSWER_MS = 20 * 60_000;
  const STALL_MS = 30_000;
  const LIMIT_TEXT = "The key relay refused the request: this session has used all the tokens it may";
  const CLOSING_CHUNK = "\r\n0\r\n\r\n";

  const event = (value: { type: string; [field: string]: unknown }): string => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
  const INPUT = { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 };
  const START = event({ type: "message_start", message: { usage: { ...INPUT, output_tokens: 1 } } });
  const END = event({ type: "message_delta", delta: {}, usage: { output_tokens: 7 } }) + event({ type: "message_stop" });
  const STREAMED = JSON.stringify({ ...REQUEST, stream: true });
  const DONE = { new: 37, cached: 30, limitReached: false };
  const NONE = { new: 0, cached: 0, limitReached: false };

  const openSession = (options: Partial<KeyRelayOptions> = {}): Promise<KeyRelay> => start({ session: PLENTY, ...options });
  const openStream = (relay: KeyRelay, body = STREAMED): Promise<Program> => open(relay.port!, whole(`${relay.basePath}/messages`, body));
  const begin = (response: ServerResponse): boolean => response.writeHead(200, { "content-type": "text/event-stream" }).write(START);
  const complete = (response: ServerResponse): void => void response.writeHead(200).end(START + END);
  const tokensAre = (relay: KeyRelay, tokens: unknown): Promise<void> => vi.waitFor(() => expect(relay.counts().tokens).toEqual(tokens));

  const openaiBody = (text: string, more: object = {}): string =>
    JSON.stringify({ model: "the-model", max_output_tokens: 100, store: false, input: [{ role: "user", content: text }], ...more });

  it("counts an answer of each provider, streamed or not, and passes its bytes on", async () => {
    const usage = { input_tokens: 40, input_tokens_details: { cached_tokens: 30 }, output_tokens: 7 };
    const cases = [
      ["anthropic", BODY, JSON.stringify({ usage: { ...INPUT, output_tokens: 7 } }), 37],
      ["anthropic", STREAMED, START + END, 37],
      ["openai", openaiBody("hi"), JSON.stringify({ usage }), 17],
      ["openai", openaiBody("hi", { stream: true }), event({ type: "response.completed", response: { usage } }), 17],
      ["anthropic", BODY, "no JSON", BODY.length + 100],
      ["anthropic", STREAMED, `data: {"type":"message_delta","usage":{"output_tokens":-1}}\n\n${START}${END}`, STREAMED.length + 100],
    ] as const;
    for (const [name, body, answer, sum] of cases) {
      const { request } = await provider((response) => void response.writeHead(200).end(answer));
      const relay = await openSession({ request, provider: name });
      const program = await send(relay, whole(`${relay.basePath}/${name === "openai" ? "responses" : "messages"}`, body));
      expect(program.body).toBe(`${chunk(answer)}0\r\n\r\n`);
      expect(relay.counts()).toEqual({ requests: 1, refused: 0, failed: 0, tokens: { new: sum, cached: sum === 37 || sum === 17 ? 30 : 0, limitReached: false } });
    }
  });

  it.each([
    ["anthropic", "messages", JSON.stringify({ ...REQUEST, model: "made-up-model" })],
    ["openai", "responses", JSON.stringify({ model: "made-up-model", max_output_tokens: 100, store: false, input: [{ role: "user", content: "hi" }] })],
  ] as const)("refuses a wrong model for %s in a session", async (name, path, body) => {
    const { sent, request } = await provider(complete);
    for (const [relay, served] of [[await openSession({ request, provider: name }), "this session"], [await start({ request, provider: name }), "this run"]] as const) {
      const program = await send(relay, whole(`${relay.basePath}/${path}`, body));
      expect(program.status).toBe(400);
      const message = `The key relay refused the request: model is not the model of ${served}`;
      expect(JSON.parse(program.body)).toEqual(name === "anthropic"
        ? { type: "error", error: { type: "invalid_request_error", message } }
        : { error: { message, type: "invalid_request_error", param: null, code: null } });
      expect(program.body).not.toContain("made-up-model");
    }
    expect(sent).toHaveLength(0);
  });

  it("passes the first bytes on before the provider has sent the rest", async () => {
    const { arrived, request } = await provider(begin);
    const relay = await openSession({ request });
    const program = await openStream(relay);
    await program.until("message_start");
    expect(relay.counts().tokens).toEqual(NONE);
    arrived[0]!.response.end(END);
    await program.closed;
    expect(program.received).toContain("message_stop");
    expect(relay.counts().tokens).toEqual(DONE);
  });

  describe("reads an answer to its end and keeps its place", () => {
    async function readsOn(answer: (response: ServerResponse) => void, leave: (program: Program, timers: Timers) => unknown): Promise<void> {
      const timers = new Timers();
      const { sent, arrived, request } = await provider(answer);
      const relay = await openSession({ request, after: timers.after, limits: { atOnce: 1 } });
      const program = await openStream(relay);
      await vi.waitFor(() => expect(arrived).toHaveLength(1));
      await leave(program, timers);
      await program.closed;
      await vi.waitFor(() => expect(relay.counts().failed).toBe(1));
      expect((await post(relay)).status).toBe(429);
      expect(sent[0]!.request.destroyed).toBe(false);
      expect(relay.counts().tokens).toEqual(NONE);

      const { response } = arrived[0]!;
      if (!response.headersSent) begin(response);
      response.end(END);
      await tokensAre(relay, DONE);
      const next = await openStream(relay);
      await vi.waitFor(() => expect(arrived).toHaveLength(2));
      arrived[1]!.response.end(END);
      await next.closed;
      expect(relay.counts()).toMatchObject({ requests: 3, refused: 1, failed: 1 });
      await vi.waitFor(() => expect(timers.waiting.size).toBe(0));
    }

    it("when the program leaves after message_start", () =>
      readsOn(begin, async (program) => {
        await program.until("message_start");
        program.socket.destroy();
      }));

    it("when the program leaves before any event", () => readsOn(() => {}, (program) => program.socket.destroy()));

    it("when the time of the request is over before an answer", () =>
      readsOn(() => {}, async (program, timers) => {
        timers.fire(REQUEST_MS);
        await program.closed;
        expect(program.status).toBe(504);
      }));

    it("when the time of the request is over during the answer", () =>
      readsOn(begin, async (program, timers) => {
        await program.until("message_start");
        timers.fire(REQUEST_MS);
        await program.closed;
        expect(program.received).not.toContain(CLOSING_CHUNK);
      }));
  });

  it("cuts a program that takes no byte for 30 seconds, and reads the long answer to its end", async () => {
    const timers = new Timers();
    const filler = event({ type: "content_block_delta", delta: { type: "text_delta", text: "x".repeat(MiB) } });
    const { arrived, request } = await provider((response) => {
      begin(response);
      for (let i = 0; i < 30; i++) response.write(filler);
      response.end(END);
    });
    const relay = await openSession({ request, after: timers.after });
    const program = await openStream(relay);
    await program.until("message_start");
    program.socket.pause();
    // Fired until it cuts: before the buffers between the two are full, every piece is taken at once.
    await vi.waitFor(() => {
      timers.fire(STALL_MS);
      expect(relay.counts().failed).toBe(1);
    });
    expect(arrived[0]!.response.writableFinished).toBe(false);
    expect(relay.counts().tokens).toEqual(NONE);
    await tokensAre(relay, DONE);
    program.socket.resume();
    await program.closed;
    expect(program.received).not.toContain("message_stop");
    await vi.waitFor(() => expect(timers.waiting.size).toBe(0));
  });

  describe("adds an estimate for what was not reported", () => {
    const breaking = (response: ServerResponse): void => void response.writeHead(200).write(START, () => response.destroy());

    it("when the provider breaks off", async () => {
      const { request } = await provider(breaking);
      const relay = await openSession({ request });
      const program = await openStream(relay);
      await program.closed;
      expect(program.received).toContain("message_start");
      expect(relay.counts()).toEqual({ requests: 1, refused: 0, failed: 1, tokens: { new: 130, cached: 30, limitReached: false } });
      await (await openStream(relay, JSON.stringify({ ...REQUEST, stream: true, thinking: { type: "enabled", budget_tokens: 500 } }))).closed;
      expect(relay.counts().tokens).toEqual({ new: 130 + 530, cached: 60, limitReached: false });
    });

    const body = openaiBody("x".repeat(1_000 - openaiBody("").length));
    const ESTIMATED = { new: 1_100, cached: 0, limitReached: false };

    it.each<[string, (response: ServerResponse) => void]>([
      ["closes without an answer", (response) => void response.destroy()],
      ["answers in gzip", (response) => void response.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync("{}"))],
    ])("when the provider %s", async (_, answer) => {
      expect(body).toHaveLength(1_000);
      const { request } = await provider(answer);
      const relay = await openSession({ request, provider: "openai" });
      expect((await send(relay, whole(`${relay.basePath}/responses`, body))).status).toBe(502);
      expect(relay.counts()).toEqual({ requests: 1, refused: 0, failed: 1, tokens: ESTIMATED });
    });

    it("when the provider is silent for 20 minutes", async () => {
      const timers = new Timers();
      const { sent, arrived, request } = await provider(() => {});
      const relay = await openSession({ request, provider: "openai", after: timers.after });
      const program = await open(relay.port!, whole(`${relay.basePath}/responses`, body));
      await vi.waitFor(() => expect(arrived).toHaveLength(1));
      timers.fire(REQUEST_MS);
      await program.closed;
      expect(relay.counts().tokens).toEqual(NONE);
      const ended = ends(sent[0]!);
      timers.fire(ANSWER_MS);
      expect(relay.counts().tokens).toEqual(ESTIMATED);
      await ended;
      expect(timers.waiting.size).toBe(0);
    });
  });

  describe("adds nothing", () => {
    it.each([400, 429, 500])("for a %i of the provider, also when the program has gone", async (status) => {
      const usage = JSON.stringify({ usage: { ...INPUT, output_tokens: 7 } });
      let wait = false;
      const { sent, arrived, request } = await provider((response) => {
        if (!wait) response.writeHead(status).end(usage);
      });
      const relay = await openSession({ request });
      expect((await post(relay)).status).toBe(status);
      wait = true;
      const program = await openStream(relay);
      await vi.waitFor(() => expect(arrived).toHaveLength(2));
      program.socket.destroy();
      await vi.waitFor(() => expect(relay.counts().failed).toBe(2));
      const ended = ends(sent[1]!);
      arrived[1]!.response.writeHead(status).write("a part");
      await ended;
      expect(relay.counts().tokens).toEqual(NONE);
    });

    it("for a refused connection, a request that throws and one the relay refuses", async () => {
      const free = createServer().listen(0, "127.0.0.1");
      await once(free, "listening");
      const { port } = free.address() as AddressInfo;
      free.close();
      await once(free, "close");
      const refused = await openSession({ request: ({ headers }) => httpRequest({ host: "127.0.0.1", port, method: "POST", headers: headers!, agent: false }) });
      const throwing = await openSession({
        request: () => {
          throw new Error(KEY);
        },
      });
      for (const relay of [refused, throwing]) {
        expect((await post(relay)).status).toBe(502);
        expect((await post(relay, "{}")).status).toBe(400);
        expect(relay.counts()).toEqual({ requests: 2, refused: 1, failed: 1, tokens: NONE });
      }
    });
  });

  it.each([["trusts", 1], ["does not trust", 0]])("counts a silent provider over TLS whose certificate the relay %s for %i request", async (_, stood) => {
    const HOST = "provider.example";
    const authority = await createEgressAuthority({ hosts: [HOST], clock: systemClock });
    const accepted: TLSSocket[] = [];
    const server = createTlsServer(await authority.credentialsFor(HOST), (socket) => {
      socket.on("error", () => {});
      socket.once("data", () => accepted.push(socket));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(() => {
      for (const socket of accepted) socket.destroy();
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    const createConnection = () => tlsConnect({ socket: connect(port, "127.0.0.1"), servername: HOST, ...(stood === 1 ? { ca: authority.certificate } : {}) });
    const relay = await openSession({ request: ({ method, path, headers }) => httpRequest({ method, path, headers, createConnection } as RequestOptions) });
    const program = await openStream(relay);
    if (stood === 1) {
      await vi.waitFor(() => expect(accepted).toHaveLength(1));
      program.socket.destroy();
      await vi.waitFor(() => expect(relay.counts().failed).toBe(1));
      expect(relay.counts().tokens).toEqual(NONE);
      accepted[0]!.destroy();
    } else {
      await program.closed;
      expect(program.status).toBe(502);
    }
    await tokensAre(relay, { new: stood * (STREAMED.length + 100), cached: 0, limitReached: false });
    expect(accepted).toHaveLength(stood);
  });

  describe("at its limit", () => {
    it.each([
      ["newTokens", "message_stop", CLOSING_CHUNK],
      ["cachedTokens", "message_stop", CLOSING_CHUNK],
      ["newTokens", "message_start", undefined],
    ])("of %s answers 402 to a request sent when the end of an answer is seen", async (name, last, closing) => {
      const { arrived, request } = await provider((response) => {
        if (closing !== undefined) complete(response);
        else response.writeHead(200).write(START, () => response.destroy());
      });
      const relay = await openSession({ request, session: { ...PLENTY, [name]: name === "newTokens" ? 37 : 30 } });
      expect(relay.counts().tokens?.limitReached).toBe(false);
      const first = await openStream(relay);
      await first.until(last);
      await (closing === undefined ? first.closed : first.until(closing));
      const second = await post(relay);
      expect(second.status).toBe(402);
      expect(JSON.parse(second.body)).toEqual({ type: "error", error: { type: "billing_error", message: LIMIT_TEXT } });
      expect(arrived).toHaveLength(1);
      expect(relay.counts()).toMatchObject({ requests: 2, refused: 1, tokens: { limitReached: true } });
    });

    it("answers in OpenAI's form", async () => {
      const { request } = await provider((response) => void response.writeHead(200).end("{}"));
      const relay = await openSession({ request, provider: "openai", session: { ...PLENTY, newTokens: 1 } });
      const text = whole(`${relay.basePath}/responses`, openaiBody("hi"));
      expect((await send(relay, text)).status).toBe(200);
      const program = await send(relay, text);
      expect(program.status).toBe(402);
      expect(JSON.parse(program.body)).toEqual({ error: { message: LIMIT_TEXT, type: "billing_error", param: null, code: null } });
    });

    it("answers 402 to a request whose body was held back until then", async () => {
      const { arrived, request } = await provider(complete);
      const relay = await openSession({ request, session: { ...PLENTY, newTokens: 37 } });
      const text = whole(`${relay.basePath}/messages`);
      const held = await open(relay.port!, text.slice(0, -5));
      await vi.waitFor(() => expect(relay.counts().requests).toBe(1));
      await (await openStream(relay)).closed;
      held.socket.write(text.slice(-5));
      await held.closed;
      expect(held.status).toBe(402);
      expect(arrived).toHaveLength(1);
      expect(relay.counts()).toMatchObject({ requests: 2, refused: 1, failed: 0 });
    });
  });

  it("serves more than 200 requests, and 8 but not 9 at once", async () => {
    let hold = false;
    const { arrived, request } = await provider((response) => {
      if (!hold) complete(response);
    });
    const relay = await openSession({ request });
    for (let i = 0; i < 201; i++) expect((await post(relay)).status).toBe(200);
    hold = true;
    const eight = await Promise.all(Array.from({ length: 8 }, () => openStream(relay)));
    await vi.waitFor(() => expect(arrived).toHaveLength(209));
    expect((await post(relay)).status).toBe(429);
    for (const { response } of arrived.slice(201)) complete(response);
    await Promise.all(eight.map((program) => program.closed));
    expect(eight.map((program) => program.status)).toEqual(Array.from({ length: 8 }, () => 200));
  });

  it.each<[string, Partial<RelayLimits>, string]>([
    ["requests", { requests: 1 }, "has made all the requests it may"],
    ["totalBytes", { totalBytes: BODY.length }, "has sent all it may"],
  ])("names itself in the 429 at its limit %s, as a run does", async (_, limits, text) => {
    const { request } = await provider(complete);
    for (const [relay, name] of [[await openSession({ request, limits }), "this session"], [await start({ request, limits }), "this run"]] as const) {
      expect((await post(relay)).status).toBe(200);
      const refused = await post(relay);
      expect(refused.status).toBe(429);
      expect(JSON.parse(refused.body)).toEqual({ type: "error", error: { type: "rate_limit_error", message: `The key relay refused the request: ${name} ${text}` } });
    }
  });

  it("refuses a limit that is not allowed, without the key", async () => {
    const highest = { requests: 50_000, atOnce: 8, bodyBytes: 16 * MiB, totalBytes: 64 * 1024 * MiB, outputTokens: 32_000, requestMs: REQUEST_MS };
    await openSession({ limits: highest });
    for (const [name, most] of Object.entries(highest)) {
      await expect(openSession({ limits: { [name]: most + 1 } })).rejects.toThrow(`limit ${name} must be a whole number`);
    }
    for (const name of ["newTokens", "cachedTokens"]) {
      for (const value of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
        const error = await openSession({ session: { ...PLENTY, [name]: value } }).then(() => undefined, (e: Error) => e);
        expect(error?.message).toBe(`The key relay's session limit ${name} must be a whole number from 1 to 9007199254740991`);
      }
    }
  });

  it("limits budget_tokens as the output, which a run does not", async () => {
    const { request } = await provider(complete);
    const [session, run] = [await openSession({ request }), await start({ request })];
    const thinking = (more: object): string => JSON.stringify({ ...REQUEST, thinking: { type: "enabled", ...more } });
    for (const budget_tokens of [0, 1.5, 32_001]) {
      const refused = await post(session, thinking({ budget_tokens }));
      expect(refused.status).toBe(400);
      expect(refused.body).toContain("thinking.budget_tokens must be a whole number from 1 to 32000");
      expect((await post(run, thinking({ budget_tokens }))).status).toBe(200);
    }
    for (const relay of [session, run]) for (const more of [{}, { budget_tokens: 32_000 }]) expect((await post(relay, thinking(more))).status).toBe(200);
  });

  it("closes every open request, adds each once and leaves no timer", async () => {
    const timers = new Timers();
    const { sent, arrived, request } = await provider((response) => {
      if (arrived.length === 1) begin(response);
    });
    const relay = await openSession({ request, after: timers.after });
    const left = await openStream(relay);
    await left.until("message_start");
    left.socket.destroy();
    await vi.waitFor(() => expect(relay.counts().failed).toBe(1));
    const waiting = await openStream(relay);
    await vi.waitFor(() => expect(arrived).toHaveLength(2));
    const ended = Promise.all(sent.map(ends));
    await relay.close();
    const tokens = { new: 130 + STREAMED.length + 100, cached: 30, limitReached: false };
    expect(relay.counts()).toEqual({ requests: 2, refused: 0, failed: 2, tokens });
    await Promise.all([ended, waiting.closed]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(relay.counts().tokens).toEqual(tokens);
    expect(timers.waiting.size).toBe(0);
  });
});

describe("the start and the end", () => {
  it("refuses a key that cannot be one, without repeating it", async () => {
    for (const key of ["", "short-key", "a key with\na line end", "k".repeat(9000)]) {
      const error = await start({ key }).then(() => undefined, (e: Error) => e);
      expect(error?.message).toContain("is not repeated here");
      if (key !== "") expect(error?.message).not.toContain(key);
    }
  });

  it("makes another token of 256 bits at each start", async () => {
    const [one, two] = [await start(), await start()];
    expect(one.basePath).toMatch(/^\/[\w-]{43}\/v1$/);
    expect(one.basePath).not.toBe(two.basePath);
  });

  it("ends an open request on both sides and frees the port", async () => {
    const { sent, request } = await provider(() => {});
    const relay = await start({ request });
    const program = await open(relay.port!, whole(`${relay.basePath}/messages`));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const ended = ends(sent[0]!);
    await Promise.all([relay.close(), relay.close(), program.closed, ended]);
    const again = await start({ request, listen: { port: relay.port! } });
    expect(again.port).toBe(relay.port);
  });

  describe("on a Unix socket", () => {
    /** Short, since the path of a socket has at most about 100 characters. */
    async function folder(mode: number): Promise<string> {
      const base = await mkdtemp(join(tmpdir(), "kr-"));
      cleanups.push(() => rm(base, { recursive: true, force: true }));
      const inside = join(base, "s");
      await mkdir(inside);
      await chmod(inside, mode);
      return inside;
    }

    it("serves there with mode 0600, and removes it", async () => {
      const { request } = await provider(fine);
      const socket = join(await folder(0o700), "relay");
      const relay = await start({ request, listen: { socket } });
      expect(relay.port).toBeUndefined();
      expect((await stat(socket)).mode & 0o777).toBe(0o600);
      const program = await open(socket, whole(`${relay.basePath}/messages`));
      await program.closed;
      expect(program.status).toBe(200);
      await relay.close();
      await expect(stat(socket)).rejects.toThrow("ENOENT");
    });

    it.each([0o750, 0o701, 0o720])("refuses a folder of mode %o", async (mode) => {
      await expect(start({ listen: { socket: join(await folder(mode), "relay") } })).rejects.toThrow("open to other users");
    });

    it("refuses a path that exists, and leaves it", async () => {
      const socket = join(await folder(0o700), "relay");
      await writeFile(socket, "mine");
      await expect(start({ listen: { socket } })).rejects.toThrow("already taken");
      expect(await readFile(socket, "utf8")).toBe("mine");
    });
  });
});
