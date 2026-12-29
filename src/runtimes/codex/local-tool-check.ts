/**
 * Whether a model server on this machine can do a worker's work on Codex
 * (SPEC "Codex CLI", A local model): the model must call the tool `run` of the
 * server `klyro` the way Codex offers it. Without that tool a worker can
 * neither push nor ask its manager, and some servers drop a tool of type
 * `namespace` without an error. The request is written from Codex's source at
 * 0.180.0; no real server has answered it.
 */
import { z } from "zod";
import { modelListProblem } from "../local-server.js";
import type { LocalModelSettings } from "./local-model.js";

/** The limit of the whole check, which the caller sets: the server may have to load the model first. */
export const TOOL_CHECK_TIMEOUT_MS = 60_000;

/** The most Klyro reads of one answer. */
export const MAX_ANSWER_BYTES = 1024 * 1024;

const NAMESPACE = "mcp__klyro";
const TOOL = "run";

/** The body of the one request, with Codex's form of a tool from an MCP server. It holds nothing of a ticket or a repository. */
const requestBody = (model: string) => ({
  model,
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: `Call the tool ${TOOL} once, with the command \`klyro track list\`. Do not answer with text.` }] }],
  tools: [{
    type: "namespace",
    name: NAMESPACE,
    description: "The tools of the server klyro.",
    tools: [{
      type: "function",
      name: TOOL,
      description: "Runs one klyro command and returns what it prints.",
      parameters: { type: "object", properties: { command: { type: "string", description: "The command as typed in a shell" } }, required: ["command"] },
    }],
  }],
  tool_choice: "auto",
  stream: true,
  store: false,
});

const Event = z.object({ type: z.string(), item: z.unknown().optional() });
const ToolCall = z.object({ type: z.literal("function_call"), namespace: z.literal(NAMESPACE), name: z.literal(TOOL), arguments: z.string() });
const Arguments = z.object({ command: z.string().trim().min(1) });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Only the form of the call counts: nothing runs its command, and nothing keeps it. */
function isToolCall(item: unknown): boolean {
  const call = ToolCall.safeParse(item);
  return call.success && Arguments.safeParse(parseJson(call.data.arguments)).success;
}

/** The answer is too long, is no event stream, ended before it was complete, or reports an error of the server's. */
class UnreadableAnswer extends Error {}

/** The text of each event of a stream, as it comes. An event the stream breaks off is not one. */
async function* eventTexts(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let bytes = 0;
  let line = "";
  let data: string[] = [];
  // Leaving the loop early cancels the stream.
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_ANSWER_BYTES) throw new UnreadableAnswer();
    const [first = "", ...rest] = decoder.decode(chunk, { stream: true }).split("\n");
    line += first;
    for (const next of rest) {
      const whole = line.replace(/\r$/, "");
      line = next;
      if (whole.startsWith("data:")) data.push(whole.slice("data:".length));
      if (whole !== "" || data.length === 0) continue;
      yield data.join("\n");
      data = [];
    }
  }
}

const FAILED_EVENTS: ReadonlySet<string> = new Set(["response.failed", "response.incomplete", "error"]);

/** Whether a complete answer holds the call. Throws for one that failed or did not end. */
async function holdsToolCall(body: ReadableStream<Uint8Array>): Promise<boolean> {
  let called = false;
  for await (const text of eventTexts(body)) {
    const event = Event.safeParse(parseJson(text));
    if (!event.success) continue;
    const { type, item } = event.data;
    if (FAILED_EVENTS.has(type)) throw new UnreadableAnswer();
    if (type === "response.completed") return called;
    if (type === "response.output_item.done" && isToolCall(item)) called = true;
  }
  throw new UnreadableAnswer();
}

/** One try: undefined when the model called the tool, else why not. */
async function tryOnce({ baseUrl, model }: LocalModelSettings, request: typeof fetch, signal: AbortSignal): Promise<string | undefined> {
  let response: Response;
  try {
    response = await request(`${baseUrl}/responses`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(requestBody(model)),
      signal,
    });
  } catch {
    return `the model server at ${baseUrl} gave no answer to a request with Klyro's tool, or sent the request elsewhere`;
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return `the model server at ${baseUrl} refused a request with Klyro's tool (HTTP ${response.status})`;
  }
  try {
    if (response.body === null) throw new UnreadableAnswer();
    if (await holdsToolCall(response.body)) return undefined;
  } catch {
    // Also a connection that broke. The error may quote the server.
    return `Klyro could not read the answer of the model server at ${baseUrl} to a request with its tool: it was too long, was no event stream, ended early, or reported an error, as a server may that does not take such a tool`;
  }
  return `the model ${model} did not call Klyro's tool the way Codex offers it, and a worker needs that tool. The server may not know tools of the type namespace, or the model may be too weak for tools`;
}

/**
 * Why a worker cannot run on this server, in Klyro's own words, or undefined
 * when the model called the tool. It reads the model list, then asks at most
 * twice. `signal` ends all of it, and holds its time limit.
 */
export async function toolCallProblem(local: LocalModelSettings, request: typeof fetch, signal: AbortSignal): Promise<string | undefined> {
  const { baseUrl, model } = local;
  const late = `the model server at ${baseUrl} did not finish Klyro's check in time. Load the model ${model} first, then try again`;
  if (signal.aborted) return late;
  const listProblem = await modelListProblem(local, request, signal);
  if (signal.aborted) return late;
  if (listProblem !== undefined) return listProblem;
  let problem: string | undefined;
  for (let tries = 0; tries < 2; tries += 1) {
    problem = await tryOnce(local, request, signal);
    if (signal.aborted) return late;
    if (problem === undefined) return undefined;
  }
  return problem;
}
