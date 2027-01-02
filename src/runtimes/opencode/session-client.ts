/**
 * The calls Klyro makes to OpenCode's server for the session of an agent: find
 * or create it, hand over a prompt, interrupt it, and ask whether it runs or
 * waits for a person. Written from the source of OpenCode v2.6.7; no real
 * OpenCode has answered it, and nothing uses it yet.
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
 */
import { z } from "zod";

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

/**
 * The six calls. The signal holds a call's time limit. A call rejects for an id
 * that is not one of OpenCode's form, before any request, and for nothing else.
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
}

type Failure = Extract<SessionCallResult<never>, { ok: false }>;

const SESSION_ID = /^ses_[A-Za-z0-9]{1,64}$/;
const PROMPT_ID = /^msg_[A-Za-z0-9]{1,64}$/;

const sessionAnswer = z.object({ data: z.object({ id: z.string(), location: z.object({ directory: z.string() }) }) });
const promptAnswer = z.object({ data: z.object({ id: z.string(), sessionID: z.string(), type: z.literal("user"), payload: z.object({ text: z.string() }) }) });
const interruptAnswer = z.object({ interrupted: z.boolean() });
// The entries of the next two are checked one by one, up to the first bad one:
// zod would keep an issue for each, many times the size of the answer.
const activeAnswer = z.object({ data: z.record(z.string(), z.unknown()) });
const activeEntry = z.object({ type: z.literal("running") });
const listAnswer = z.object({ data: z.array(z.unknown()) });
const listEntry = z.object({ id: z.string(), sessionID: z.string() });
const missingSession = z.object({ _tag: z.literal("SessionNotFoundError") });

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
  };
}
