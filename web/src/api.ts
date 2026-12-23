import { authorization, refusedToken, storedToken } from "./session";

/** An answer that is not a success: the server's own text, with the status it came with. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Whether the message is Klyro's own: false for an error that came without its JSON, such as a proxy's 502. */
    readonly fromKlyro = true,
  ) {
    super(message);
  }
}

/** A request that was sent and got no answer of Klyro's: the network failed, or what came back is not Klyro's JSON. */
export class NoAnswerError extends Error {}

/**
 * Calls Klyro's JSON API. Every call sends the header the server requires of its own page, and the
 * sign-in token when there is one, only to the page's own origin. A 401 from there is a refused token.
 */
export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const url = new URL(path, location.href);
  const own = url.origin === location.origin;
  const token = own ? storedToken() : undefined;
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "X-Klyro": "1", ...authorization(token), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (own && response.status === 401) refusedToken(token, url.pathname !== "/api/identity");
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new ApiError(data.error ?? `request failed (${response.status})`, response.status, typeof data.error === "string");
  return data as T;
}

const asked = new Map<string, Promise<unknown>>();

/**
 * Reads `path` for a poll. Polls that ask in the same turn share one request: a view and the navigation's count both
 * load as the page opens, on an event and as the tab shows. A later read never joins one already sent, which may be
 * older than the change it asks about.
 */
export function read<T>(path: string): Promise<T> {
  const sent = asked.get(path);
  if (sent !== undefined) return sent as Promise<T>;
  const request = api<T>(path);
  asked.set(path, request);
  queueMicrotask(() => asked.delete(path));
  return request;
}

/**
 * The same call for a change that may take away the route its answer comes back on: only an error with Klyro's own
 * text is thrown as it is. NoAnswerError stands for a `fetch` that failed, an error without that text, and a
 * success that `expected` does not know.
 */
export async function apiOrNoAnswer<T>(path: string, body: unknown, expected: (data: Partial<T>) => boolean): Promise<T> {
  let data: T;
  try {
    data = await api<T>(path, body);
  } catch (e) {
    if (e instanceof ApiError && e.fromKlyro) throw e;
    throw new NoAnswerError((e as Error).message, { cause: e });
  }
  if (typeof data !== "object" || data === null || !expected(data)) throw new NoAnswerError("the answer was not Klyro's");
  return data;
}

/** "3 minutes ago", for times shown beside live data. */
export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} days ago`;
}
