import { Octokit } from "octokit";
import { onlyReads, type OutgoingCheck } from "../secret-store/outgoing.js";
import { type BudgetTarget, recordingFetch } from "./budget.js";

export interface GitHubClientOptions {
  readonly token: string;
  readonly userAgent?: string;
  /** Replaces global fetch; tests pass a fake. */
  readonly fetch?: typeof fetch;
  /** Longest wait, in seconds, that a rate-limited request may sleep before its one retry. */
  readonly maxRetryAfterSeconds?: number;
  readonly onWarn?: (message: string) => void;
  /**
   * Throttling on by default. Its limiter is shared by every client in the
   * process and spaces writes (GraphQL included) about a second apart, so
   * tests turn it off.
   */
  readonly throttle?: boolean;
  /**
   * Records each response's rate-limit headers in the GitHub budget record
   * (budget.ts). Only the owner's token client sets it; the App's clients
   * have their own limit and do not record.
   */
  readonly budget?: BudgetTarget;
  /** Looks for stored secrets in every request that writes. Undefined only for a client that sends no text. */
  readonly outgoing: OutgoingCheck | undefined;
}

export type GitHubClient = Octokit;

/**
 * Builds the one Octokit client Klyro uses. Throttling and retries come from
 * the plugins bundled in `octokit`. A rate-limited request is retried once,
 * and only when GitHub asks for a short wait; otherwise the error reaches the
 * caller, where the search cache serves the last good answer.
 */
export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  const maxWait = options.maxRetryAfterSeconds ?? 60;
  const warn = options.onWarn ?? ((message: string) => process.stderr.write(`${message}\n`));
  const shouldRetry = (kind: string) => (retryAfter: number, request: { method: string; url: string; request: { retryCount: number; noRateLimitRetry?: unknown } }) => {
    const retry = request.request.noRateLimitRetry !== true && request.request.retryCount === 0 && retryAfter <= maxWait;
    warn(`GitHub ${kind} on ${request.method} ${request.url}; ${retry ? `retrying in ${retryAfter}s` : "not retrying"}`);
    return retry;
  };
  const inner = options.fetch;
  const fetcher =
    options.budget !== undefined
      ? recordingFetch(inner ?? ((input, init) => globalThis.fetch(input, init)), options.budget)
      : inner;
  const client = new Octokit({
    auth: options.token,
    userAgent: options.userAgent ?? "klyro",
    ...(fetcher ? { request: { fetch: fetcher } } : {}),
    log: { debug: () => {}, info: () => {}, warn, error: warn },
    throttle: {
      enabled: options.throttle ?? true,
      onRateLimit: shouldRetry("rate limit"),
      onSecondaryRateLimit: shouldRetry("secondary rate limit"),
    },
    // The plugin's defaults plus 429, which the throttling handlers own.
    retry: { doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451] },
  });
  if (options.outgoing !== undefined) checkRequests(client, options.outgoing);
  return client;
}

/**
 * Checks each request that writes before it is sent. The hook added last runs
 * first: so this one is outside the throttling and the retries, runs once per
 * request, and its error reaches the caller as it is.
 */
function checkRequests(client: GitHubClient, outgoing: OutgoingCheck): void {
  client.hook.before("request", async (options) => {
    // The rest holds what goes into the address too. The headers hold the token.
    const { headers, request, mediaType, baseUrl, url, method, ...parameters } = options as typeof options & { readonly query?: unknown };
    if (method === "GET" || method === "HEAD") return;
    if (url === "/graphql" && typeof parameters.query === "string" && onlyReads(parameters.query)) return;
    // It ends the App's token and carries no text, so it goes out also while the store cannot be read. No other
    // route is left out: a write can hold a text in its address alone.
    if (method === "DELETE" && url === "/installation/token" && Object.keys(parameters).length === 0) return;
    // The route is a fixed text that is long enough for the check to ask the store, so while the store cannot be
    // read, a write with only short texts, such as a label or a close, is not sent either.
    await outgoing.check("GitHub", { url, ...parameters });
  });
}

export interface ViewerInfo {
  readonly login: string;
  readonly rateLimit: { readonly remaining: number; readonly limit: number; readonly resetAt: string };
}

/** How the viewer is read: `once` never sends the request again, not after a rate limit either; `signal` ends it. */
export interface ViewerOptions {
  readonly once?: boolean;
  readonly signal?: AbortSignal;
}

export async function fetchViewer(client: GitHubClient, { once = false, signal }: ViewerOptions = {}): Promise<ViewerInfo> {
  // A limit that is already over asks for a wait of 0 seconds, which every `maxRetryAfterSeconds` allows: `retries` does not stop that one.
  const request = { ...(once ? { retries: 0, noRateLimitRetry: true } : {}), ...(signal !== undefined ? { signal } : {}) };
  const data = await client.graphql<{ viewer: { login: string }; rateLimit: ViewerInfo["rateLimit"] }>(
    "query { viewer { login } rateLimit { remaining limit resetAt } }",
    ...(Object.keys(request).length > 0 ? [{ request }] : []),
  );
  return { login: data.viewer.login, rateLimit: data.rateLimit };
}

/** What the token can do on one repo: its classic scopes, whether the repo is private, and push access. */
export interface TokenAccess {
  /** The classic token's scopes from `X-OAuth-Scopes`; undefined for a fine-grained or App token, which gets no such header. */
  readonly scopes?: readonly string[];
  readonly private: boolean;
  readonly push: boolean;
}

/**
 * Reads one repo with the token, without retries, so a diagnostic never waits
 * on them. The `X-OAuth-Scopes` header is parsed into scopes and never printed.
 */
export async function fetchTokenAccess(client: GitHubClient, owner: string, repo: string): Promise<TokenAccess> {
  const response = await client.rest.repos.get({ owner, repo, request: { retries: 0 } });
  const header = response.headers["x-oauth-scopes"];
  const scopes =
    typeof header === "string"
      ? header
          .split(",")
          .map((scope) => scope.trim())
          .filter((scope) => scope !== "")
      : undefined;
  return { ...(scopes !== undefined ? { scopes } : {}), private: response.data.private, push: response.data.permissions?.push === true };
}
