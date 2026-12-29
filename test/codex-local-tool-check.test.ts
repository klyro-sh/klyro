import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { MAX_ANSWER_BYTES, toolCallProblem } from "../src/runtimes/codex/local-tool-check.js";
import { sessionSandboxReadiness } from "../src/runtimes/codex/session-readiness.js";
import { resolveRuntime } from "../src/runtimes/index.js";

vi.mock("../src/runtimes/codex/session-readiness.js", () => ({ sessionSandboxReadiness: vi.fn() }));

const LOCAL = { baseUrl: "http://127.0.0.1:11434/v1", model: "tiny", contextTokens: 65_536 };
const AT = LOCAL.baseUrl;
/** In every answer; no text of Klyro's may hold it. */
const MARKER = "servermarker";

const NOT_CALLED = "the model tiny did not call Klyro's tool the way Codex offers it, and a worker needs that tool. The server may not know tools of the type namespace, or the model may be too weak for tools";
const UNREADABLE = `Klyro could not read the answer of the model server at ${AT} to a request with its tool: it was too long, was no event stream, ended early, or reported an error, as a server may that does not take such a tool`;
const NO_ANSWER = `the model server at ${AT} gave no answer to a request with Klyro's tool, or sent the request elsewhere`;
const REFUSED = `the model server at ${AT} refused a request with Klyro's tool (HTTP 400)`;
const LATE = `the model server at ${AT} did not finish Klyro's check in time. Load the model tiny first, then try again`;

type Item = Record<string, unknown>;
const call = (change: Item = {}): Item => ({ type: "function_call", namespace: "mcp__klyro", name: "run", arguments: JSON.stringify({ command: "klyro track list" }), call_id: MARKER, ...change });
const text: Item = { type: "message", role: "assistant", content: [{ type: "output_text", text: MARKER }] };
const event = (type: string, more: Item = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
const items = (...all: Item[]) => all.map((item) => event("response.output_item.done", { item })).join("");
const COMPLETED = event("response.completed", { response: { id: MARKER } });
const stream = (body: string | ReadableStream<Uint8Array>) => new Response(body, { headers: { "content-type": "text/event-stream" } });
const answer = (...all: Item[]) => stream(event("response.created") + items(...all) + COMPLETED);
const RIGHT = () => answer(call());
const WRONG = () => answer(text);

/** A server that lists the model, unless told otherwise, and gives the answers in turn. */
function server(answers: readonly (() => Response | Promise<Response>)[], listed = LOCAL.model) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const posts = () => calls.filter(({ init }) => init?.method === "POST");
  const request: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (init?.method !== "POST") return Response.json({ data: [{ id: listed }] });
    const next = answers[posts().length - 1];
    if (next === undefined) throw new Error("a request too many");
    return next();
  };
  return { request, calls, posts };
}

const signal = () => new AbortController().signal;

describe("toolCallProblem", () => {
  it("reads the model list, then sends exactly this request, and passes a right answer", async () => {
    const { request, calls } = server([RIGHT]);
    const limit = signal();
    expect(await toolCallProblem(LOCAL, request, limit)).toBeUndefined();
    expect(calls.map(({ url }) => url)).toEqual([`${AT}/models`, `${AT}/responses`]);
    const { body, ...init } = calls[1]!.init!;
    expect(init).toEqual({ method: "POST", redirect: "error", headers: { "content-type": "application/json" }, signal: limit });
    expect(JSON.parse(body as string)).toEqual({
      model: "tiny",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: expect.stringContaining("klyro track list") }] }],
      tools: [{
        type: "namespace",
        name: "mcp__klyro",
        description: expect.any(String),
        tools: [{
          type: "function",
          name: "run",
          description: expect.any(String),
          parameters: { type: "object", properties: { command: { type: "string", description: expect.any(String) } }, required: ["command"] },
        }],
      }],
      tool_choice: "auto",
      stream: true,
      store: false,
    });
  });

  it.each<[string, () => Response]>([
    ["comes after other items", () => answer({ type: "reasoning", summary: [] }, text, call())],
    ["comes in small pieces with CRLF", () => {
      const bytes = new TextEncoder().encode((items(call({ note: "é" })) + COMPLETED).replaceAll("\n", "\r\n"));
      return stream(new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); } }));
    }],
    ["comes with a comment and an event that is no JSON", () => stream(`: ping\n\ndata: ${MARKER}\n\n${items(call())}${COMPLETED}`)],
  ])("passes when the call %s", async (_what, right) => {
    const { request, posts } = server([right]);
    expect(await toolCallProblem(LOCAL, request, signal())).toBeUndefined();
    expect(posts()).toHaveLength(1);
  });

  it("passes a wrong answer followed by a right one", async () => {
    const { request, posts } = server([WRONG, RIGHT]);
    expect(await toolCallProblem(LOCAL, request, signal())).toBeUndefined();
    expect(posts()).toHaveLength(2);
  });

  it.each<[string, () => Response, string]>([
    ["a flat name without a namespace", () => answer(call({ name: "mcp__klyro__run", namespace: undefined })), NOT_CALLED],
    ["another tool of the namespace", () => answer(call({ name: MARKER })), NOT_CALLED],
    ["plain text", WRONG, NOT_CALLED],
    ["arguments that are no JSON", () => answer(call({ arguments: MARKER })), NOT_CALLED],
    ["an empty command", () => answer(call({ arguments: '{"command":" "}' })), NOT_CALLED],
    ["HTTP 400", () => new Response(MARKER, { status: 400 }), REFUSED],
    ["a request that rejects", () => { throw new TypeError(MARKER); }, NO_ANSWER],
    ["no event stream", () => Response.json({ output: [call()] }), UNREADABLE],
    ["no body", () => new Response(null), UNREADABLE],
    ["an end before response.completed, after a right call", () => stream(items(call())), UNREADABLE],
    ["a response.completed that broke off", () => stream(items(call()) + COMPLETED.trimEnd()), UNREADABLE],
    ["response.failed after a right call", () => stream(items(call()) + event("response.failed", { response: { error: MARKER } }) + COMPLETED), UNREADABLE],
    ["response.incomplete after a right call", () => stream(items(call()) + event("response.incomplete") + COMPLETED), UNREADABLE],
    ["an error event after a right call", () => stream(items(call()) + event("error", { message: MARKER }) + COMPLETED), UNREADABLE],
  ])("fails twice, and asks no third time, for %s", async (_what, bad, problem) => {
    const { request, posts } = server([bad, bad]);
    const found = await toolCallProblem(LOCAL, request, signal());
    expect(found).toBe(problem);
    expect(found).not.toContain(MARKER);
    expect(posts()).toHaveLength(2);
  });

  it("stops reading an answer without an end after 1 MiB", async () => {
    const piece = new TextEncoder().encode(`: ${"x".repeat(64 * 1024 - 4)}\n\n`);
    let sent = 0;
    let cancelled = 0;
    const endless = () => stream(new ReadableStream({ pull(controller) { sent += piece.length; controller.enqueue(piece); }, cancel() { cancelled += 1; } }));
    const { request } = server([endless, endless]);
    expect(await toolCallProblem(LOCAL, request, signal())).toBe(UNREADABLE);
    expect(cancelled).toBe(2);
    // A stream has one piece ready beyond what was read.
    expect(sent).toBeLessThanOrEqual(2 * (MAX_ANSWER_BYTES + 3 * piece.length));
  });

  it("gives the text of the second try when two differ", async () => {
    expect(await toolCallProblem(LOCAL, server([() => new Response(MARKER, { status: 400 }), WRONG]).request, signal())).toBe(NOT_CALLED);
    expect(await toolCallProblem(LOCAL, server([WRONG, () => new Response(MARKER, { status: 400 })]).request, signal())).toBe(REFUSED);
  });

  it("posts nothing when the list does not name the model", async () => {
    const { request, posts } = server([RIGHT], "other");
    expect(await toolCallProblem(LOCAL, request, signal())).toBe(`the model server at ${AT} does not list tiny`);
    expect(posts()).toEqual([]);
  });

  it("gives the text for the time limit, and sends nothing more, once the signal is aborted", async () => {
    const before = server([RIGHT]);
    expect(await toolCallProblem(LOCAL, before.request, AbortSignal.abort())).toBe(LATE);
    expect(before.calls).toEqual([]);

    for (const stopAt of [1, 2]) {
      const limit = new AbortController();
      const { request, calls } = server([RIGHT, RIGHT]);
      const stopping: typeof fetch = async (...args) => {
        const response = request(...args);
        if (calls.length === stopAt) {
          limit.abort();
          throw new Error(MARKER);
        }
        return response;
      };
      expect(await toolCallProblem(LOCAL, stopping, limit.signal)).toBe(LATE);
      expect(calls).toHaveLength(stopAt);
    }
  });
});

describe("sandboxReadiness of a codex runtime", () => {
  const readiness = vi.mocked(sessionSandboxReadiness);
  afterEach(() => void readiness.mockReset());

  function ready(id: "desk" | "cx", held: boolean, request: typeof fetch) {
    readiness.mockResolvedValue({ ok: held, detail: held ? "it held" : "it did not hold" });
    const config = parseConfig({ runtimes: { desk: { kind: "codex", localModel: LOCAL }, cx: { kind: "codex" } } });
    return resolveRuntime(config, id, { request }).security.sandboxReadiness("darwin", async () => { throw new Error("nothing may run"); });
  }

  it("asks the model server once the sandbox passed, each time with a signal", async () => {
    const right = server([RIGHT]);
    expect(await ready("desk", true, right.request)).toEqual({ ok: true, detail: "it held. The model server called Klyro's tool" });
    const wrong = server([WRONG, WRONG]);
    expect(await ready("desk", true, wrong.request)).toEqual({ ok: false, detail: NOT_CALLED, cause: "model-server" });
    const calls = [...right.calls, ...wrong.calls];
    expect(calls).toHaveLength(5);
    for (const { init } of calls) expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("asks no server when the sandbox check failed, or without localModel", async () => {
    const { request, calls } = server([]);
    expect(await ready("desk", false, request)).toEqual({ ok: false, detail: "it did not hold" });
    expect(await ready("cx", true, request)).toEqual({ ok: true, detail: "it held" });
    expect(calls).toEqual([]);
  });
});
