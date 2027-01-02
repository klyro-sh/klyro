import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_SESSION_ANSWER_BYTES, openCodeSessions, type OpenCodeSessions, type SessionCallResult } from "../src/runtimes/opencode/session-client.js";

const MARKER = "marker4711";
const PORT = 4096;
const AT = `http://127.0.0.1:${PORT}`;
const PASSWORD = `pass-${MARKER}`;
const AUTHORIZATION = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`;
const SESSION = "ses_Agent1";
const OTHER = "ses_Other2";
const PROMPT = "msg_First1";
const FOLDER = "/work/tree";
const TEXT = `Do the ticket ${MARKER}`;

type Reply = () => Response | Promise<Response>;
type Call = (client: OpenCodeSessions, signal: AbortSignal) => Promise<SessionCallResult<unknown>>;

/** A server that gives the answers in turn and keeps what it was asked. */
function server(...replies: readonly Reply[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const request: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = replies[calls.length - 1];
    if (next === undefined) throw new Error("a request too many");
    return next();
  };
  return { calls, client: openCodeSessions({ port: PORT, password: PASSWORD }, request) };
}

const live = () => new AbortController().signal;
const json = (value: unknown, status = 200): Reply => () => Response.json(value, { status });
const text = (value: string, status = 200): Reply => () => new Response(value, { status });

/** In every right answer beside what the client reads. */
const MORE = { extra: MARKER, time: { created: 1 } };
const session = (change: object = {}) => ({ data: { id: SESSION, title: MARKER, location: { directory: FOLDER, ...MORE }, ...MORE, ...change }, ...MORE });
const prompt = (change: object = {}) => ({ data: { id: PROMPT, sessionID: SESSION, type: "user", payload: { text: TEXT, ...MORE }, ...MORE, ...change }, ...MORE });
const active = (...ids: readonly string[]) => ({ data: Object.fromEntries(ids.map((id) => [id, { type: "running", ...MORE }])), ...MORE });
const list = (...ids: readonly string[]) => ({ data: ids.map((sessionID, at) => ({ id: `${MARKER}${at}`, sessionID, ...MORE })), ...MORE });

const find: Call = (client, signal) => client.find(SESSION, FOLDER, signal);
const create: Call = (client, signal) => client.create({ id: SESSION, directory: FOLDER, title: "Ticket 7" }, signal);
const send: Call = (client, signal) => client.prompt(SESSION, { id: PROMPT, text: TEXT, delivery: "queue" }, signal);
const interrupt: Call = (client, signal) => client.interrupt(SESSION, signal);
const running: Call = (client, signal) => client.running(SESSION, signal);
const waiting: Call = (client, signal) => client.waiting(SESSION, signal);
const state: Call = (client, signal) => client.state(SESSION, signal);
const LIMIT = 3;
const endedTurns: Call = (client, signal) => client.endedTurns(SESSION, LIMIT, signal);

const TOKENS = { input: 1, output: 20, reasoning: 300, cache: { read: 4000, write: 50_000, ...MORE }, ...MORE };
/** The session as `state` reads it. */
const status = (times: object = { busy: 20, idle: 10 }, change: object = {}) => ({ data: { id: SESSION, title: MARKER, tokens: TOKENS, ...MORE, time: { created: 1, ...times }, ...change }, ...MORE });
/** An entry of an ended turn, and a whole answer of them. */
const turn = (change: object = {}) => ({ id: "msg_End1", type: "idle", outcome: "succeeded", metadata: { note: MARKER }, extra: MARKER, time: { created: 7, ...MORE }, ...change });
const turns = (...entries: readonly unknown[]) => ({ data: entries, ...MORE });
const failed = (type: unknown) => turn({ outcome: "failed", error: { type, message: MARKER, response: { body: MARKER } } });

interface Case {
  readonly name: string;
  readonly call: Call;
  readonly replies: readonly Reply[];
  readonly value: unknown;
  readonly requests: readonly { readonly method: string; readonly path: string; readonly body?: unknown }[];
}
const CASES: readonly Case[] = [
  { name: "find", call: find, replies: [json(session())], value: undefined, requests: [{ method: "GET", path: `/api/session/${SESSION}` }] },
  { name: "create", call: create, replies: [json(session())], value: undefined, requests: [{ method: "POST", path: "/api/session", body: { id: SESSION, title: "Ticket 7", location: { directory: FOLDER } } }] },
  { name: "prompt", call: send, replies: [json(prompt())], value: undefined, requests: [{ method: "POST", path: `/api/session/${SESSION}/prompt`, body: { id: PROMPT, text: TEXT, delivery: "queue" } }] },
  { name: "interrupt", call: interrupt, replies: [json({ interrupted: true, ...MORE })], value: { interrupted: true }, requests: [{ method: "POST", path: `/api/session/${SESSION}/interrupt` }] },
  { name: "running", call: running, replies: [json(active(OTHER, SESSION))], value: true, requests: [{ method: "GET", path: "/api/session/active" }] },
  {
    name: "waiting", call: waiting, replies: [json(list(SESSION, SESSION)), json(list(SESSION))], value: { permissions: 2, forms: 1 },
    requests: [{ method: "GET", path: `/api/session/${SESSION}/permission` }, { method: "GET", path: `/api/session/${SESSION}/form` }],
  },
  {
    name: "state", call: state, replies: [json(status())], value: { open: true, startedAt: 20, tokens: { input: 1, output: 320, cacheRead: 4000, cacheCreation: 50_000 } },
    requests: [{ method: "GET", path: `/api/session/${SESSION}` }],
  },
  {
    name: "endedTurns", call: endedTurns, replies: [json(turns(failed("provider.auth"), turn({ id: "msg_End0" })))],
    value: [{ id: "msg_End1", at: 7, outcome: "failed", error: "authentication_failed" }, { id: "msg_End0", at: 7, outcome: "succeeded" }],
    requests: [{ method: "GET", path: `/api/session/${SESSION}/message?type=idle&order=desc&limit=${LIMIT}` }],
  },
];

/** The calls whose failures and bodies are tested in full, each with a right answer. */
const READS: readonly { readonly name: string; readonly call: Call; readonly answer: unknown }[] = [
  { name: "find", call: find, answer: session() },
  { name: "state", call: state, answer: status() },
  { name: "endedTurns", call: endedTurns, answer: turns(turn()) },
];

describe("the eight calls", () => {
  it.each(CASES)("$name sends exactly this and reads the value", async ({ call, replies, value, requests }) => {
    const { client, calls } = server(...replies);
    const signal = live();
    expect(await call(client, signal)).toStrictEqual({ ok: true, value });
    expect(calls).toHaveLength(requests.length);
    for (const [at, { method, path, body }] of requests.entries()) {
      const { body: sent, ...init } = calls[at]!.init;
      expect(calls[at]!.url).toBe(`${AT}${path}`);
      expect(init).toEqual({ method, redirect: "error", headers: { authorization: AUTHORIZATION, ...(body === undefined ? {} : { "content-type": "application/json" }) }, signal });
      expect(init.signal).toBe(signal);
      expect(sent === undefined ? undefined : JSON.parse(sent as string)).toEqual(body);
    }
  });

  it.each(["steer", "queue"] as const)("sends the delivery %s", async (delivery) => {
    const { client, calls } = server(json(prompt()));
    expect((await client.prompt(SESSION, { id: PROMPT, text: TEXT, delivery }, live())).ok).toBe(true);
    expect(JSON.parse(calls[0]!.init.body as string).delivery).toBe(delivery);
  });

  it.each([true, false])("passes on interrupted: %s", async (interrupted) => {
    expect(await interrupt(server(json({ interrupted })).client, live())).toEqual({ ok: true, value: { interrupted } });
  });

  it("says that a session does not run when only another one does, or none", async () => {
    for (const answer of [active(OTHER), active()]) expect(await running(server(json(answer)).client, live())).toEqual({ ok: true, value: false });
  });

  it("gives the first failure of waiting, and asks for the forms only after the permissions", async () => {
    const first = server(text("", 500));
    expect(await waiting(first.client, live())).toMatchObject({ ok: false, reason: "failed" });
    expect(first.calls).toHaveLength(1);
    const second = server(json(list()), text("", 503));
    expect(await waiting(second.client, live())).toMatchObject({ ok: false, reason: "not-ready" });
  });

  it("reads an answer that comes in single bytes, also within a letter", async () => {
    const folder = "/work/bäume";
    const bytes = new TextEncoder().encode(JSON.stringify(session({ location: { directory: folder } })));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    expect((await server(() => new Response(body)).client.find(SESSION, folder, live())).ok).toBe(true);
  });
});

describe("state", () => {
  it.each([
    { name: "neither time", times: {}, value: { open: false } },
    { name: "a start alone", times: { busy: 20 }, value: { open: true, startedAt: 20 } },
    { name: "an end alone", times: { idle: 20 }, value: { open: false } },
    { name: "an end before the start", times: { busy: 20, idle: 19 }, value: { open: true, startedAt: 20 } },
    { name: "both at once", times: { busy: 20, idle: 20 }, value: { open: false, startedAt: 20 } },
    { name: "an end after the start", times: { busy: 20, idle: 21 }, value: { open: false, startedAt: 20 } },
    { name: "a start at 0", times: { busy: 0 }, value: { open: true, startedAt: 0 } },
    { name: "the last time a date can hold", times: { busy: 8_640_000_000_000_000 }, value: { open: true, startedAt: 8_640_000_000_000_000 } },
  ])("reads $name", async ({ times, value }) => {
    expect(await state(server(json(status(times))).client, live())).toStrictEqual({ ok: true, value: { ...value, tokens: { input: 1, output: 320, cacheRead: 4000, cacheCreation: 50_000 } } });
  });

  it("takes counts up to the largest safe number, also as the sum for output", async () => {
    const max = Number.MAX_SAFE_INTEGER;
    const tokens = { input: max, output: max - 1, reasoning: 1, cache: { read: 0, write: max } };
    expect(await state(server(json(status({}, { tokens }))).client, live())).toStrictEqual({ ok: true, value: { open: false, tokens: { input: max, output: max, cacheRead: 0, cacheCreation: max } } });
  });
});

describe("endedTurns", () => {
  const read = async (...entries: readonly unknown[]) => {
    const result = await endedTurns(server(json(turns(...entries))).client, live());
    return result.ok ? result.value : expect.fail(result.error);
  };

  it("gives the three outcomes in the server's order, and ignores the error of a turn that did not fail", async () => {
    const entries = [
      turn({ id: "msg_b", outcome: "interrupted", error: 1 }),
      turn({ id: "msg_c", outcome: "failed", time: { created: 9 }, error: { type: "provider.rate-limit" } }),
      turn({ id: "msg_a", error: { type: "provider.auth" } }),
    ];
    expect(await read(...entries)).toStrictEqual([
      { id: "msg_b", at: 7, outcome: "interrupted" },
      { id: "msg_c", at: 9, outcome: "failed", error: "rate_limit" },
      { id: "msg_a", at: 7, outcome: "succeeded" },
    ]);
  });

  it("gives an empty list when no turn ended", async () => {
    expect(await read()).toStrictEqual([]);
  });

  it.each([
    ["provider.auth", "authentication_failed"],
    ...["quota", "free-limit", "go-limit", "go-access", "go-active", "budget-limit", "model-budget-limit", "chatgpt-limit", "chatgpt-workspace-limit"].map((type) => [`provider.${type}`, "billing_error"]),
    ["provider.rate-limit", "rate_limit"],
    ...["internal", "transport", "timeout"].map((type) => [`provider.${type}`, "server_error"]),
    ...["unknown", "invalid-output"].map((type) => [`provider.${type}`, "unknown"]),
    ...["invalid-request", "content-filter", "unsupported-operation"].map((type) => [`provider.${type}`, "invalid_request"]),
    ["provider.no-route", "model_not_found"],
    ["output-limit", "max_output_tokens"],
    ...["unknown", "aborted", "empty-response", "compaction.failed", "permission.rejected", "tool.execution", "made.up", "", "constructor", "__proto__", "toString"].map((type) => [type, "other"]),
  ])("words the error type %j as %s", async (type, word) => {
    expect(await read(failed(type))).toStrictEqual([{ id: "msg_End1", at: 7, outcome: "failed", error: word }]);
  });

  it("words a failed turn without an error as other", async () => {
    expect(await read(turn({ outcome: "failed" }))).toStrictEqual([{ id: "msg_End1", at: 7, outcome: "failed", error: "other" }]);
  });

  it.each([1, 200])("takes the limit %d, and as many entries", async (limit) => {
    const { client, calls } = server(json(turns(...Array.from({ length: limit }, () => turn()))));
    const result = await client.endedTurns(SESSION, limit, live());
    expect(result.ok && result.value.length).toBe(limit);
    expect(new URL(calls[0]!.url).searchParams.get("limit")).toBe(String(limit));
  });
});

it("lets no text of the server out of state and endedTurns", async () => {
  const answers: readonly { call: Call; answer: unknown; ok: boolean }[] = [
    { call: state, answer: status(), ok: true },
    { call: state, answer: status({}, { id: MARKER }), ok: false },
    { call: endedTurns, answer: turns(failed("provider.quota"), failed(MARKER), turn()), ok: true },
    { call: endedTurns, answer: turns(turn({ type: MARKER })), ok: false },
    { call: endedTurns, answer: turns(turn({ id: `msg_${MARKER}/` })), ok: false },
    { call: endedTurns, answer: turns(turn({ outcome: "failed", error: MARKER })), ok: false },
  ];
  for (const { call, answer, ok } of answers) {
    expect(JSON.stringify(answer)).toContain(MARKER);
    const result = await call(server(json(answer)).client, live());
    expect(result.ok).toBe(ok);
    expect(JSON.stringify(result)).not.toContain(MARKER);
  }
});

/** An error as a careless `fetch` might word it. */
const leak = () => new Error(`${MARKER} ${AUTHORIZATION} ${TEXT}`);
const broken: Reply = () => new Response(new ReadableStream<Uint8Array>({
  start: (controller) => controller.enqueue(new TextEncoder().encode('{"data":')),
  pull: (controller) => controller.error(leak()),
}, { highWaterMark: 0 }));
const errorBody = (tag: string) => ({ _tag: tag, message: MARKER, sessionID: MARKER });

interface Failure {
  readonly name: string;
  readonly reason: string;
  readonly reply: Reply;
  readonly call?: Call;
}
/** What every call makes the same of. */
const SHARED: readonly Failure[] = [
  { name: "a request that throws", reason: "unreachable", reply: () => { throw leak(); } },
  { name: "a redirect, for which fetch throws", reason: "unreachable", reply: () => { throw new TypeError("fetch failed", { cause: leak() }); } },
  { name: "a body that breaks off", reason: "unreachable", reply: broken },
  { name: "401", reason: "refused", reply: json(errorBody("UnauthorizedError"), 401) },
  { name: "404 for the session", reason: "missing", reply: json(errorBody("SessionNotFoundError"), 404) },
  { name: "404 for a location", reason: "bad-answer", reply: json(errorBody("LocationNotFoundError"), 404) },
  { name: "404 with HTML", reason: "bad-answer", reply: text(`<html>${MARKER}</html>`, 404) },
  { name: "404 with a right answer", reason: "bad-answer", reply: json(session(), 404) },
  { name: "409", reason: "conflict", reply: json(errorBody("ConflictError"), 409) },
  { name: "503", reason: "not-ready", reply: json({ code: "service_starting", message: MARKER }, 503) },
  ...[400, 500, 502].map((status): Failure => ({ name: String(status), reason: "failed", reply: text(MARKER, status) })),
  { name: "no JSON", reason: "bad-answer", reply: text(MARKER) },
  { name: "no body", reason: "bad-answer", reply: () => new Response(null, { status: 204 }) },
];
const FAILURES: readonly Failure[] = [
  ...READS.flatMap(({ name: of, call }) => SHARED.map((row): Failure => ({ ...row, name: `${row.name}, for ${of}`, call }))),
  { name: "a field too few", reason: "bad-answer", reply: json({ data: { id: SESSION, title: MARKER } }) },
  { name: "another session", reason: "bad-answer", reply: json(session({ id: MARKER })) },
  { name: "another session in another folder", reason: "bad-answer", reply: json(session({ id: OTHER, location: { directory: MARKER } })) },
  { name: "another folder", reason: "conflict", reply: json(session({ location: { directory: `/${MARKER}` } })) },
  { name: "another folder, for create", reason: "conflict", call: create, reply: json(session({ location: { directory: `${FOLDER}/` } })) },
  { name: "another prompt with another text", reason: "bad-answer", call: send, reply: json(prompt({ id: "msg_Other2", payload: { text: MARKER } })) },
  { name: "another session's prompt with another text", reason: "bad-answer", call: send, reply: json(prompt({ sessionID: OTHER, payload: { text: MARKER } })) },
  { name: "another text", reason: "conflict", call: send, reply: json(prompt({ payload: { text: `${TEXT} ` } })) },
];

/** The reason of a failure whose text holds nothing of the password, the prompt or the server. */
function reasonOf(result: SessionCallResult<unknown>): string {
  if (result.ok) return expect.fail("the call succeeded");
  expect(Object.keys(result).sort()).toEqual(["error", "ok", "reason"]);
  expect(result.error).not.toBe("");
  for (const secret of [MARKER, AUTHORIZATION, AUTHORIZATION.slice("Basic ".length), TEXT, FOLDER]) expect(result.error).not.toContain(secret);
  return result.reason;
}

describe("a failure", () => {
  it.each(FAILURES)("is $reason for $name, and quotes nothing", async ({ reason, reply, call = find }) => {
    expect(reasonOf(await call(server(reply).client, live()))).toBe(reason);
  });

  it.each(CASES)("is stopped for $name with a signal that aborted before, without a request", async ({ call, replies }) => {
    const { client, calls } = server(...replies);
    expect(reasonOf(await call(client, AbortSignal.abort(leak())))).toBe("stopped");
    expect(calls).toEqual([]);
  });

  it.each(READS)("is stopped for $name when the signal aborts during the request, whatever comes of it", async ({ call, answer }) => {
    for (const after of [() => { throw leak(); }, json(answer), json({}, 401), json({}, 500)] satisfies Reply[]) {
      const control = new AbortController();
      const reply: Reply = () => {
        control.abort(leak());
        return after();
      };
      expect(reasonOf(await call(server(reply).client, control.signal))).toBe("stopped");
    }
  });

  it("is stopped when the signal aborts while the body is read", async () => {
    for (const end of ["error", "close"] as const) {
      const control = new AbortController();
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          control.abort();
          if (end === "error") return controller.error(leak());
          controller.enqueue(new TextEncoder().encode(JSON.stringify(session())));
          controller.close();
        },
      }, { highWaterMark: 0 });
      expect(reasonOf(await find(server(() => new Response(body)).client, control.signal))).toBe("stopped");
    }
  });

  it("is stopped when the signal aborts during the second request of waiting", async () => {
    const control = new AbortController();
    const { client, calls } = server(json(list()), () => {
      control.abort();
      return Response.json(list());
    });
    expect(reasonOf(await waiting(client, control.signal))).toBe("stopped");
    expect(calls).toHaveLength(2);
  });
});

describe("an answer without the right form", () => {
  const data = { id: SESSION, location: { directory: FOLDER } };
  const sent = { id: PROMPT, sessionID: SESSION, type: "user", payload: { text: TEXT } };
  const sessions: readonly unknown[] = [null, [], {}, { data: null }, { data: { ...data, id: undefined } }, { data: { ...data, id: 1 } }, { data: { id: SESSION } }, { data: { ...data, location: {} } }, { data: { ...data, location: { directory: 1 } } }, data, session({ id: OTHER })];
  const prompts: readonly unknown[] = [
    {}, sent,
    ...(["id", "sessionID", "type", "payload"] as const).flatMap((field) => [{ data: { ...sent, [field]: undefined } }, { data: { ...sent, [field]: 1 } }]),
    { data: { ...sent, type: "assistant" } }, { data: { ...sent, payload: {} } }, { data: { ...sent, payload: { text: 1 } } },
    prompt({ id: "msg_Other2" }), prompt({ sessionID: OTHER }),
  ];
  const lists: readonly unknown[] = [{}, [], { data: {} }, { data: [1] }, { data: [{ sessionID: SESSION }] }, { data: [{ id: 1, sessionID: SESSION }] }, { data: [{ id: "a" }] }, { data: [{ id: "a", sessionID: 1 }] }, list(SESSION, OTHER)];
  /** A copy with one field, named by its path, set to another value or taken out. */
  const changed = (value: object, path: string, to: unknown): unknown => {
    const copy = structuredClone(value) as Record<string, unknown>;
    const names = path.split(".");
    const last = names.pop()!;
    let at = copy;
    for (const name of names) at = at[name] as Record<string, unknown>;
    at[last] = to;
    return copy;
  };
  const TIMES = [-1, 1.5, 8_640_000_000_000_001];
  const COUNTS = [-1, 1.5, 2 ** 53];
  const counts = ["input", "output", "reasoning", "cache.read", "cache.write"].map((name) => `data.tokens.${name}`);
  const states: readonly unknown[] = [
    {}, [], null, status().data, status({}, { id: OTHER }),
    ...["data", "data.id", "data.time", "data.tokens", "data.tokens.cache", ...counts].flatMap((path) => [undefined, null, "1", true].map((to) => changed(status(), path, to))),
    ...["data.time.busy", "data.time.idle"].flatMap((path) => [null, "1", true, ...TIMES].map((to) => changed(status(), path, to))),
    ...counts.flatMap((path) => COUNTS.map((to) => changed(status(), path, to))),
    status({}, { tokens: { ...TOKENS, output: 2 ** 53 - 1, reasoning: 1 } }),
  ];
  const entries: readonly unknown[] = [
    1, null,
    ...["id", "type", "time", "time.created", "outcome"].flatMap((path) => [undefined, null, 1.5, true].map((to) => changed(turn(), path, to))),
    ...["1", ...TIMES].map((to) => changed(turn(), "time.created", to)),
    turn({ type: "assistant" }), turn({ outcome: "stopped" }), turn({ outcome: "constructor" }),
    ...["msg_a/b", "ses_a", "msg_", "msg_a\n", `msg_${"a".repeat(65)}`].map((id) => turn({ id })),
    ...[null, 1, "provider.auth", {}, { type: 1 }, { type: null }].map((error) => turn({ outcome: "failed", error })),
  ];
  const endings: readonly unknown[] = [{}, [], null, { data: {} }, { data: 1 }, ...entries.flatMap((entry) => [turns(entry), turns(turn(), entry)]), turns(...Array.from({ length: LIMIT + 1 }, () => turn()))];
  const rows: readonly { name: string; call: Call; before?: readonly Reply[]; answers: readonly unknown[] }[] = [
    { name: "find", call: find, answers: sessions },
    { name: "create", call: create, answers: sessions },
    { name: "prompt", call: send, answers: prompts },
    { name: "interrupt", call: interrupt, answers: [{}, { interrupted: 1 }, { data: { interrupted: true } }] },
    { name: "running", call: running, answers: [{}, { data: [] }, { data: 1 }, { data: { [SESSION]: {} } }, { data: { [SESSION]: { type: "idle" } } }, { data: { [SESSION]: { type: 1 } } }, { data: { [SESSION]: null } }] },
    { name: "waiting for permissions", call: waiting, answers: lists },
    { name: "waiting for forms", call: waiting, before: [json(list(SESSION))], answers: lists },
    { name: "state", call: state, answers: states },
    { name: "endedTurns", call: endedTurns, answers: endings },
  ];
  it.each(rows)("is a bad answer of $name", async ({ call, before = [], answers }) => {
    for (const answer of answers) expect(reasonOf(await call(server(...before, json(answer)).client, live())), JSON.stringify(answer)).toBe("bad-answer");
  });
});

describe("the body of an answer", () => {
  /** An endless body that counts what was taken from it, and whether it was cancelled. */
  function endless(chunk: number, cancelFails = false) {
    const seen = { pulls: 0, cancelled: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        seen.pulls += 1;
        controller.enqueue(new Uint8Array(chunk).fill(0x20));
      },
      cancel() {
        seen.cancelled += 1;
        if (cancelFails) throw leak();
      },
    }, { highWaterMark: 0 });
    return { seen, body };
  }

  const withReads = (statuses: readonly number[]) => READS.flatMap(({ name, call }) => statuses.flatMap((status) => [false, true].map((cancelFails) => ({ name, call, status, cancelFails }))));

  it.each(withReads([401, 409, 500, 503]))("of $name is cancelled unread for $status (a cancel that fails: $cancelFails)", async ({ call, status, cancelFails }) => {
    const { seen, body } = endless(16, cancelFails);
    reasonOf(await call(server(() => new Response(body, { status })).client, live()));
    expect(seen).toEqual({ pulls: 0, cancelled: 1 });
  });

  it.each(withReads([200, 404]))("of $name is read up to the limit for $status (a cancel that fails: $cancelFails), whatever content-length says", async ({ call, status, cancelFails }) => {
    const chunk = 1024 * 1024;
    const { seen, body } = endless(chunk, cancelFails);
    const reply: Reply = () => new Response(body, { status, headers: { "content-length": "10" } });
    expect(reasonOf(await call(server(reply).client, live()))).toBe("bad-answer");
    expect(seen).toEqual({ pulls: MAX_SESSION_ANSWER_BYTES / chunk + 1, cancelled: 1 });
  });

  it.each(READS)("of $name may be exactly as long as the limit, and no byte longer", async ({ call, answer }) => {
    const whole = JSON.stringify(answer).padEnd(MAX_SESSION_ANSWER_BYTES, " ");
    expect((await call(server(text(whole)).client, live())).ok).toBe(true);
    expect(reasonOf(await call(server(text(`${whole} `)).client, live()))).toBe("bad-answer");
  });
});

it.each([{ name: "create", call: create, first: session() }, { name: "prompt", call: send, first: prompt() }])("repeats $name after a lost answer with the same id and body", async ({ call, first }) => {
  const { client, calls } = server(broken, json(first));
  expect(reasonOf(await call(client, live()))).toBe("unreachable");
  expect(await call(client, live())).toEqual({ ok: true, value: undefined });
  expect(calls[1]!.url).toBe(calls[0]!.url);
  expect(calls[1]!.init.body).toBe(calls[0]!.init.body);
});

describe("what the client refuses before a request", () => {
  const LONG = "a".repeat(65);
  const thrown = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => expect.fail("the call was made"), (reason: unknown) => String(reason));
    for (const secret of [MARKER, AUTHORIZATION]) expect(error).not.toContain(secret);
    return error;
  };

  it.each(["ses_", "ses_a/b", "ses_..", "ses_a?x", "msg_a", "ses_a\n", `ses_${LONG}`])("rejects the session id %j in every call", async (id) => {
    const { client, calls } = server();
    const all = [
      client.find(id, FOLDER, live()),
      client.create({ id, directory: FOLDER, title: MARKER }, live()),
      client.prompt(id, { id: PROMPT, text: TEXT, delivery: "steer" }, live()),
      client.interrupt(id, live()),
      client.running(id, live()),
      client.waiting(id, live()),
      client.state(id, live()),
      client.endedTurns(id, 1, live()),
    ];
    for (const promise of all) expect(await thrown(promise)).toContain("no id of an OpenCode session");
    expect(calls).toEqual([]);
  });

  it.each([0, 201, 1.5, Number.NaN])("rejects the limit %d", async (limit) => {
    const { client, calls } = server();
    expect(await thrown(client.endedTurns(SESSION, limit, live()))).toContain("whole number from 1 to 200");
    expect(calls).toEqual([]);
  });

  it.each(["msg_", "msg_a/b", "ses_a", `msg_${LONG}`])("rejects the prompt id %j", async (id) => {
    const { client, calls } = server();
    expect(await thrown(client.prompt(SESSION, { id, text: TEXT, delivery: "steer" }, live()))).toContain("no id of an OpenCode prompt");
    expect(calls).toEqual([]);
  });

  it("takes ids of 64 characters", async () => {
    const id = `ses_${"a".repeat(64)}`;
    expect(await server(json(active(id))).client.running(id, live())).toEqual({ ok: true, value: true });
  });

  it("throws at once for a port or a password that cannot be one, and quotes neither", () => {
    const request: typeof fetch = () => expect.fail("a request was made");
    for (const port of [0, 65_536, 1.5, -1, Number.NaN]) {
      const make = () => openCodeSessions({ port, password: PASSWORD }, request);
      expect(make).toThrow("whole number from 1 to 65535");
      expect(make).not.toThrow(MARKER);
    }
    expect(() => openCodeSessions({ port: PORT, password: "" }, request)).toThrow("needs a password");
    for (const port of [1, 65_535]) expect(() => openCodeSessions({ port, password: PASSWORD }, request)).not.toThrow();
  });
});

describe("the module", () => {
  const read = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");

  it("imports zod alone, and uses no clock, random number, process or request of its own", () => {
    const code = read("src/runtimes/opencode/session-client.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const lines = code.split("\n").filter((line) => /\bimport\b|\brequire\b|\bfrom\s+["']/.test(line) && !line.startsWith("import type "));
    expect(lines).toEqual(['import { z } from "zod";']);
    for (const banned of [/\bDate\b/, /Math\.random/, /crypto/i, /\bprocess\./, /setTimeout/, /\bfetch\s*\(/]) expect(code).not.toMatch(banned);
  });

  it("is not loaded with the config", () => {
    for (const path of ["src/runtimes/opencode/settings.ts", "src/config.ts", "src/runtimes/catalog.ts"]) expect(read(path), path).not.toContain("session-client");
  });
});
