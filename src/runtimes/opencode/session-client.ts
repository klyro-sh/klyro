/**
 * The calls Klyro makes to OpenCode's server for the session of an agent: find
 * or create it, hand over a prompt, interrupt it, ask whether it runs or waits
 * for a person, and read how its turns ended and what it used. Written from the
 * source of OpenCode v2.6.7; no real OpenCode has answered it, and nothing uses
 * it yet.
 *
 * What an answer means. The server runs beside commands the agent starts, which
 * may learn its password. So an answer is a hint for what Klyro shows and does
 * next. It is never proof that work was done, never a permission and never a
 * count of money. `running` and `waiting` know only what this one server
 * process holds: `false` and zero are no proof that nothing runs or waits. No
 * call here answers a permission request.
 *
 * What the caller must know, since OpenCode answers a repeated id with the
 * first one and says nothing:
 *
 * - `directory` is the folder's real path, absolute and already tidy: no `..`,
 *   no double slash, no slash at the end. OpenCode tidies the path as text and
 *   stores that, without following links, and the client compares it exactly.
 * - `unreachable` and `stopped` may both come after OpenCode took a prompt. The
 *   caller repeats with the same id, which starts no second prompt while
 *   OpenCode still has the first one. A redirect is `unreachable` too, since
 *   `fetch` throws for one here and does not say why.
 * - HTTP 409 for a prompt has more than one cause: the id belongs to another
 *   session or to another kind of entry, or the session is closed.
 *
 * What `state` and `endedTurns` mean. Every time is in milliseconds since 1970.
 *
 * - `open` says that the latest run has no end noted, and not that it runs:
 *   OpenCode notes no end when its server is killed or shut down during a run.
 *   `startedAt` counts only while `open` is true. After a person takes back a
 *   part of the conversation it can be the end of an earlier run.
 * - An entry of `endedTurns` stands for all that happened between two times the
 *   session went idle, so several prompts can share one. A missing entry proves
 *   nothing: when a person takes back a part of the conversation, its entries go
 *   too. Ids are compared for equality only, never for order.
 * - The two calls show two moments. A caller asks `state` first, and takes an
 *   entry as new only when it has not seen its id before.
 * - The tokens are the session's totals so far, for display only. They leave out
 *   sub-agents, which have sessions of their own, and may leave out a request
 *   that was broken off. What a session has spent is what Klyro's key relay
 *   counted.
 * - The relay answers 402 at a session's own token limit, which may come back
 *   here as `billing_error`, and 429 when the session has made all its requests
 *   or sent all its bytes, which may come back as `rate_limit` although no later
 *   try can help. So a caller checks the relay's counts before it acts on a
 *   word. Today these show the token limit and the number of requests, but not
 *   the bytes sent.
 * - An error word and `open` are hints like the rest: a command of the agent may
 *   be able to forge them. So a caller limits its retries, and checks what it can
 *   see itself before it calls the owner.
 */
import { z } from "zod";
import type { ApiErrorWord } from "../../sessions/api-errors.js";

/** The most Klyro reads of one answer. */
export const MAX_SESSION_ANSWER_BYTES = 4 * 1024 * 1024;

/** Why a call gave no value: the first of these that fits. */
export type SessionCallFailure = "stopped" | "unreachable" | "refused" | "missing" | "conflict" | "not-ready" | "failed" | "bad-answer";

/** `error` is in Klyro's own words and holds nothing of the answer but the HTTP status. */
export type SessionCallResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: SessionCallFailure; readonly error: string };

/** `steer` reaches the agent while it works, `queue` after that. */
export type PromptDelivery = "steer" | "queue";

/** Whether a run is open, and what the session has used so far. The module's comment says what each can prove. */
export interface OpenCodeSessionState {
  readonly open: boolean;
  /** When the latest run started, in milliseconds since 1970; left out when OpenCode notes none. */
  readonly startedAt?: number;
  /** The names of `UsageLine` in src/runtimes/types.ts. `output` holds the reasoning too. */
  readonly tokens: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheCreation: number };
}

/** One time the session went idle. */
export interface OpenCodeTurnEnd {
  readonly id: string;
  /** In milliseconds since 1970. */
  readonly at: number;
  readonly outcome: "succeeded" | "failed" | "interrupted";
  /** Only for `failed`, and always there then. */
  readonly error?: ApiErrorWord;
}

/**
 * The eight calls. The signal holds a call's time limit. A call rejects for an
 * id that is not one of OpenCode's form and for a wrong `limit`, before any
 * request, and for nothing else.
 */
export interface OpenCodeSessions {
  find(id: string, directory: string, signal: AbortSignal): Promise<SessionCallResult<undefined>>;
  create(session: { readonly id: string; readonly directory: string; readonly title: string }, signal: AbortSignal): Promise<SessionCallResult<undefined>>;
  prompt(id: string, prompt: { readonly id: string; readonly text: string; readonly delivery: PromptDelivery }, signal: AbortSignal): Promise<SessionCallResult<undefined>>;
  /** `interrupted` is false when nothing ran. */
  interrupt(id: string, signal: AbortSignal): Promise<SessionCallResult<{ readonly interrupted: boolean }>>;
  running(id: string, signal: AbortSignal): Promise<SessionCallResult<boolean>>;
  /** How many permission requests and forms of the session wait for a person. */
  waiting(id: string, signal: AbortSignal): Promise<SessionCallResult<{ readonly permissions: number; readonly forms: number }>>;
  state(id: string, signal: AbortSignal): Promise<SessionCallResult<OpenCodeSessionState>>;
  /** The newest first. `limit` is a whole number from 1 to 200. */
  endedTurns(id: string, limit: number, signal: AbortSignal): Promise<SessionCallResult<readonly OpenCodeTurnEnd[]>>;
}

type Failure = Extract<SessionCallResult<never>, { ok: false }>;

const SESSION_ID = /^ses_[A-Za-z0-9]{1,64}$/;
const PROMPT_ID = /^msg_[A-Za-z0-9]{1,64}$/;

const sessionAnswer = z.object({ data: z.object({ id: z.string(), location: z.object({ directory: z.string() }) }) });
const promptAnswer = z.object({ data: z.object({ id: z.string(), sessionID: z.string(), type: z.literal("user"), payload: z.object({ text: z.string() }) }) });
const interruptAnswer = z.object({ interrupted: z.boolean() });
// The entries of a record or a list are checked one by one, up to the first bad one:
// zod would keep an issue for each, many times the size of the answer.
const activeAnswer = z.object({ data: z.record(z.string(), z.unknown()) });
const activeEntry = z.object({ type: z.literal("running") });
const listAnswer = z.object({ data: z.array(z.unknown()) });
const listEntry = z.object({ id: z.string(), sessionID: z.string() });
// The last time a JavaScript date can hold.
const time = z.int().min(0).max(8_640_000_000_000_000);
const tokenCount = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const stateAnswer = z.object({
  data: z.object({
    id: z.string(),
    time: z.object({ busy: time.optional(), idle: time.optional() }),
    tokens: z.object({ input: tokenCount, output: tokenCount, reasoning: tokenCount, cache: z.object({ read: tokenCount, write: tokenCount }) }),
  }),
});
// `error` counts only for a failed turn, so its form is checked there alone.
const turnEntry = z.object({ id: z.string().regex(PROMPT_ID), type: z.literal("idle"), time: z.object({ created: time }), outcome: z.enum(["succeeded", "failed", "interrupted"]), error: z.unknown().optional() });
const turnError = z.object({ type: z.string() });
const missingSession = z.object({ _tag: z.literal("SessionNotFoundError") });

const MAX_TURNS = 200;

/**
 * OpenCode's types of an error that ended a turn, in Klyro's words; any other
 * type is `other`. OpenCode's own `unknown` is left out on purpose: it also
 * covers a wrong setting or a missing agent, and Klyro retries its `unknown`.
 * So is `empty-response`, which comes after OpenCode's own further tries.
 * `provider.no-route` also covers a model OpenCode could not set up.
 */
const ERROR_WORDS: ReadonlyMap<string, ApiErrorWord> = new Map<string, ApiErrorWord>([
  ["provider.auth", "authentication_failed"],
  ["provider.quota", "billing_error"],
  ["provider.free-limit", "billing_error"],
  ["provider.go-limit", "billing_error"],
  ["provider.go-access", "billing_error"],
  ["provider.go-active", "billing_error"],
  ["provider.budget-limit", "billing_error"],
  ["provider.model-budget-limit", "billing_error"],
  ["provider.chatgpt-limit", "billing_error"],
  ["provider.chatgpt-workspace-limit", "billing_error"],
  ["provider.rate-limit", "rate_limit"],
  ["provider.internal", "server_error"],
  ["provider.transport", "server_error"],
  ["provider.timeout", "server_error"],
  ["provider.unknown", "unknown"],
  ["provider.invalid-output", "unknown"],
  ["provider.invalid-request", "invalid_request"],
  ["provider.content-filter", "invalid_request"],
  ["provider.unsupported-operation", "invalid_request"],
  ["provider.no-route", "model_not_found"],
  ["output-limit", "max_output_tokens"],
]);

const done = <T>(value: T): SessionCallResult<T> => ({ ok: true, value });
const failure = (reason: SessionCallFailure, error: string): Failure => ({ ok: false, reason, error });

const stopped = () => failure("stopped", "Klyro stopped the request to OpenCode's server before it was done");
const unreachable = () => failure("unreachable", "OpenCode's server gave no whole answer, or sent the request elsewhere");
const badAnswer = (status: number) => failure("bad-answer", `OpenCode's server gave an answer Klyro cannot use (HTTP ${status})`);

/** The failure a status alone decides, or undefined for one whose body counts. */
function statusFailure(status: number): Failure | undefined {
  if (status === 401) return failure("refused", "OpenCode's server refused Klyro's password (HTTP 401)");
  if (status === 409) return failure("conflict", "OpenCode's server has something else under this id, or the session is closed (HTTP 409)");
  if (status === 503) return failure("not-ready", "OpenCode's server is starting or stopping (HTTP 503)");
  if (status === 404 || (status >= 200 && status <= 299)) return undefined;
  return failure("failed", `OpenCode's server could not do what Klyro asked (HTTP ${status})`);
}

/** Ends an answer nobody reads on. Nothing waits for it, and its failure changes nothing. */
async function discard(stream: { cancel(): Promise<void> } | null): Promise<void> {
  try {
    await stream?.cancel();
  } catch {
    // The answer is dropped either way.
  }
}

/** The JSON of an answer, or undefined when it is too long or no JSON. Throws when the connection breaks. */
async function readJson(body: ReadableStream<Uint8Array> | null): Promise<unknown> {
  if (body === null) return undefined;
  const reader = body.getReader();
  // Text and not a list of pieces: a server that sends single bytes would fill the memory with the pieces.
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    bytes += next.value.byteLength;
    if (bytes > MAX_SESSION_ANSWER_BYTES) {
      void discard(reader);
      return undefined;
    }
    text += decoder.decode(next.value, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    return undefined;
  }
}

function checkId(form: RegExp, id: string, what: string): void {
  if (!form.test(id)) throw new Error(`This is no id of an OpenCode ${what}`);
}

/** An entry of the list of ended turns, or undefined when it is none. Of its error only Klyro's own word leaves. */
function readTurnEnd(answer: unknown): OpenCodeTurnEnd | undefined {
  const entry = turnEntry.safeParse(answer).data;
  if (entry === undefined) return undefined;
  const turn = { id: entry.id, at: entry.time.created, outcome: entry.outcome };
  if (entry.outcome !== "failed") return turn;
  if (entry.error === undefined) return { ...turn, error: "other" };
  const error = turnError.safeParse(entry.error).data;
  return error && { ...turn, error: ERROR_WORDS.get(error.type) ?? "other" };
}

/**
 * The client for the server on `port` of this machine. `request` is the only way
 * out, and the password goes into its `authorization` header alone. Throws for a
 * port or a password that cannot be one.
 */
export function openCodeSessions({ port, password }: { readonly port: number; readonly password: string }, request: typeof fetch): OpenCodeSessions {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("The port of OpenCode's server must be a whole number from 1 to 65535");
  if (password === "") throw new Error("OpenCode's server needs a password");
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

  /** One request. `read` turns the JSON of a 2xx answer into the result, or undefined when it does not have the right form or names something else. */
  async function call<T>(method: "GET" | "POST", path: string, body: object | undefined, signal: AbortSignal, read: (answer: unknown) => SessionCallResult<T> | undefined): Promise<SessionCallResult<T>> {
    if (signal.aborted) return stopped();
    try {
      const response = await request(`http://127.0.0.1:${port}${path}`, {
        method,
        redirect: "error",
        headers: { authorization, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      });
      const early = signal.aborted ? stopped() : statusFailure(response.status);
      if (early !== undefined) {
        void discard(response.body);
        return early;
      }
      const answer = await readJson(response.body);
      if (signal.aborted) return stopped();
      if (response.status !== 404) return read(answer) ?? badAnswer(response.status);
      return missingSession.safeParse(answer).success ? failure("missing", "OpenCode's server does not know the session (HTTP 404)") : badAnswer(404);
    } catch {
      // The error may quote the server, the prompt or a header.
      return signal.aborted ? stopped() : unreachable();
    }
  }

  const readSession = (id: string, directory: string) => (answer: unknown): SessionCallResult<undefined> | undefined => {
    const session = sessionAnswer.safeParse(answer).data?.data;
    if (session?.id !== id) return undefined;
    return session.location.directory === directory ? done(undefined) : failure("conflict", "OpenCode has this session in another folder");
  };

  /** The number of entries in one list of what waits in the session. */
  const count = (id: string, list: "permission" | "form", signal: AbortSignal) =>
    call("GET", `/api/session/${id}/${list}`, undefined, signal, (answer) => {
      const entries = listAnswer.safeParse(answer).data?.data;
      return entries?.every((entry) => listEntry.safeParse(entry).data?.sessionID === id) ? done(entries.length) : undefined;
    });

  return {
    async find(id, directory, signal) {
      checkId(SESSION_ID, id, "session");
      return call("GET", `/api/session/${id}`, undefined, signal, readSession(id, directory));
    },

    async create({ id, directory, title }, signal) {
      checkId(SESSION_ID, id, "session");
      return call("POST", "/api/session", { id, title, location: { directory } }, signal, readSession(id, directory));
    },

    async prompt(id, { id: promptId, text, delivery }, signal) {
      checkId(SESSION_ID, id, "session");
      checkId(PROMPT_ID, promptId, "prompt");
      return call("POST", `/api/session/${id}/prompt`, { id: promptId, text, delivery }, signal, (answer) => {
        const prompt = promptAnswer.safeParse(answer).data?.data;
        if (prompt?.id !== promptId || prompt.sessionID !== id) return undefined;
        return prompt.payload.text === text ? done(undefined) : failure("conflict", "OpenCode already has another prompt under this id");
      });
    },

    async interrupt(id, signal) {
      checkId(SESSION_ID, id, "session");
      return call("POST", `/api/session/${id}/interrupt`, undefined, signal, (answer) => {
        const parsed = interruptAnswer.safeParse(answer);
        return parsed.success ? done({ interrupted: parsed.data.interrupted }) : undefined;
      });
    },

    async running(id, signal) {
      checkId(SESSION_ID, id, "session");
      return call("GET", "/api/session/active", undefined, signal, (answer) => {
        const active = activeAnswer.safeParse(answer).data?.data;
        if (active === undefined || !Object.values(active).every((entry) => activeEntry.safeParse(entry).success)) return undefined;
        return done(Object.hasOwn(active, id));
      });
    },

    async waiting(id, signal) {
      checkId(SESSION_ID, id, "session");
      const permissions = await count(id, "permission", signal);
      if (!permissions.ok) return permissions;
      const forms = await count(id, "form", signal);
      return forms.ok ? done({ permissions: permissions.value, forms: forms.value }) : forms;
    },

    async state(id, signal) {
      checkId(SESSION_ID, id, "session");
      return call("GET", `/api/session/${id}`, undefined, signal, (answer) => {
        const session = stateAnswer.safeParse(answer).data?.data;
        if (session?.id !== id) return undefined;
        const { time: { busy, idle }, tokens: { input, output, reasoning, cache } } = session;
        const allOutput = output + reasoning;
        if (!Number.isSafeInteger(allOutput)) return undefined;
        return done({
          open: busy !== undefined && (idle === undefined || idle < busy),
          ...(busy === undefined ? {} : { startedAt: busy }),
          tokens: { input, output: allOutput, cacheRead: cache.read, cacheCreation: cache.write },
        });
      });
    },

    async endedTurns(id, limit, signal) {
      checkId(SESSION_ID, id, "session");
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TURNS) throw new Error(`The limit of ended turns must be a whole number from 1 to ${MAX_TURNS}`);
      return call("GET", `/api/session/${id}/message?type=idle&order=desc&limit=${limit}`, undefined, signal, (answer) => {
        const entries = listAnswer.safeParse(answer).data?.data;
        if (entries === undefined || entries.length > limit) return undefined;
        const turns: OpenCodeTurnEnd[] = [];
        for (const entry of entries) {
          const turn = readTurnEnd(entry);
          if (turn === undefined) return undefined;
          turns.push(turn);
        }
        return done(turns);
      });
    },
  };
}
