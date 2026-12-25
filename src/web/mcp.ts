import type { IncomingMessage, ServerResponse } from "node:http";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Clock } from "../clock.js";
import { MCP_SCOPES, type McpScope } from "../identity/oauth.js";
import type { IdentityStore } from "../identity/store.js";
import { createMcpServer, type McpReadServices, type McpServices, type McpWriteServices, toolScope } from "../mcp/server.js";
import { RateLimitedError } from "../tracker/tracker.js";
import { SECURITY_HEADERS } from "./api.js";
import { checkAccessToken, checkClientRequest, invalidRequest, needMediaType, notFound, OAuthError, readText, sendJson } from "./oauth.js";
import { type SignInConfig, type SignInPage, signInNeeded } from "./signin.js";

/**
 * Klyro's MCP endpoint over HTTP (SPEC "MCP server"), one per listener and
 * bound to its page's origin, for the clients the owner approved
 * (src/web/oauth.ts). It works only while `identity.signIn` is on. No answer
 * or log line holds a token, a body, a path or an error's own message.
 */
const MCP_PATH = "/mcp";
const METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";
const MAX_MCP_BODY = 64 * 1024;
/** Requests of one client that run at once. */
const MAX_RUNNING = 16;
/** Write calls of one client in any `WRITE_WINDOW_MS`. */
export const MAX_WRITES = 30;
const WRITE_WINDOW_MS = 60 * 60_000;
const FAILED = "something went wrong on Klyro's machine";

export interface McpHttpDeps {
  readonly reads: McpReadServices;
  /** The writes, recorded under `session`. */
  readonly writes: (session: string) => McpWriteServices;
  readonly clock: Clock;
}

/**
 * What the MCP endpoints of one `klyro inbox serve` share: the services, and
 * what each client runs and wrote. The Tailscale listener starts anew when its
 * settings change, and the counts stay.
 */
export class McpHttp {
  private readonly running = new Map<string, number>();
  private readonly written = new Map<string, readonly number[]>();

  constructor(private readonly deps: McpHttpDeps) {}

  /** Takes one of the client's places, or answers undefined when it has none left. The caller frees it. */
  start(client: string): (() => void) | undefined {
    const count = this.running.get(client) ?? 0;
    if (count >= MAX_RUNNING) return undefined;
    this.running.set(client, count + 1);
    return () => {
      const left = (this.running.get(client) ?? 1) - 1;
      if (left > 0) this.running.set(client, left);
      else this.running.delete(client);
    };
  }

  /** The tools' services for one client: its writes carry its id, never the name it chose, and are limited. The limit is on calls, so one that fails counts too. */
  servicesFor(client: string): McpServices {
    const writes = this.deps.writes(`mcp:${client}`);
    return {
      ...this.deps.reads,
      addFinding: async (input) => {
        this.countWrite(client);
        return writes.addFinding(input);
      },
      addFriction: async (input) => {
        this.countWrite(client);
        return writes.addFriction(input);
      },
    };
  }

  private countWrite(client: string): void {
    const now = this.deps.clock.now();
    const recent = (this.written.get(client) ?? []).filter((at) => now - at < WRITE_WINDOW_MS);
    const [oldest] = recent;
    if (oldest !== undefined && recent.length >= MAX_WRITES) {
      const minutes = Math.ceil((oldest + WRITE_WINDOW_MS - now) / 60_000);
      throw new RateLimitedError(`this client made ${MAX_WRITES} writes within an hour, the most it may; nothing was written, try again in ${minutes} min`);
    }
    this.written.set(client, [...recent, now]);
  }
}

export interface McpEndpointDeps {
  readonly identity: Pick<IdentityStore, "clients">;
  readonly signInConfig: SignInConfig;
  /** Absent, both addresses answer 404. */
  readonly mcp?: McpHttp | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

/** `scopes`: those of the token that count at this endpoint. */
type AcceptedClient = Omit<NonNullable<Awaited<ReturnType<typeof checkAccessToken>>>, "scopes"> & { readonly scopes: readonly McpScope[] };

export class McpEndpoint {
  private readonly resource: string;
  private readonly metadataUrl: string;

  constructor(
    private readonly deps: McpEndpointDeps,
    private readonly page: SignInPage,
  ) {
    this.resource = `${page.origin}${MCP_PATH}`;
    this.metadataUrl = `${page.origin}${METADATA_PATH}`;
  }

  /** Answers a request to one of the two addresses, each exactly as spelt; false for any other. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const path = (req.url ?? "").split("?", 1)[0];
    if (path !== MCP_PATH && path !== METADATA_PATH) return false;
    try {
      const { mcp } = this.deps;
      if (mcp === undefined) throw notFound();
      await checkClientRequest(req, this.deps, this.page, path === MCP_PATH ? "POST" : "GET");
      if (path === MCP_PATH) await this.serve(req, res, mcp);
      else sendJson(res, 200, { resource: this.resource, authorization_servers: [this.page.origin], scopes_supported: [...MCP_SCOPES], bearer_methods_supported: ["header"] });
    } catch (error) {
      if (error instanceof OAuthError) sendJson(res, error.status, { error: error.code, error_description: error.message }, error.headers);
      // Nobody is there to answer when the client went away while it sent its body.
      else if (!res.destroyed) {
        const log = this.deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
        log("An MCP request over HTTP failed.");
        sendJson(res, 500, { error: "server_error", error_description: FAILED });
      }
    }
    return true;
  }

  private async serve(req: IncomingMessage, res: ServerResponse, mcp: McpHttp): Promise<void> {
    const { id, lastSeenAt } = await this.client(req);
    // Not waited for: it needs the store's lock, and it never throws.
    void this.deps.identity.clients.noteSeen(id, lastSeenAt);
    const done = mcp.start(id);
    if (done === undefined) throw new OAuthError(429, "temporarily_unavailable", `at most ${MAX_RUNNING} requests of one client run at once`, { "Retry-After": "1" });
    try {
      needMediaType(req, "application/json");
      const message = jsonObject(await readText(req, MAX_MCP_BODY));
      // The body can take long: asked again, and from here to the call nothing else decides.
      const { scopes } = await this.client(req);
      this.needScope(message, scopes);
      await answer(req, res, this.resource, message, mcp.servicesFor(id), scopes);
    } finally {
      done();
    }
  }

  /** The client whose live token for this page the request carries. */
  private async client(req: IncomingMessage): Promise<AcceptedClient> {
    const sent = bearerToken(req.headers.authorization ?? "");
    const found = sent === undefined ? undefined : await checkAccessToken(this.deps, sent, this.resource);
    // Asked after the token, which does not count either while sign-in is off.
    if (!(await signInNeeded(this.deps))) throw notFound();
    if (found !== undefined) return { ...found, scopes: MCP_SCOPES.filter((s) => found.scopes.includes(s)) };
    if (sent === undefined) throw new OAuthError(401, "invalid_request", "an access token is needed", this.challenge(MCP_SCOPES));
    throw new OAuthError(401, "invalid_token", "the access token does not count here", this.challenge(MCP_SCOPES, "invalid_token"));
  }

  /** Refuses a call of a tool the token's scopes do not give. A tool that does not exist is left to the SDK. */
  private needScope(message: object, scopes: readonly McpScope[]): void {
    const { method, params } = message as { readonly method?: unknown; readonly params?: { readonly name?: unknown } | null };
    const needed = method === "tools/call" ? toolScope(params?.name) : undefined;
    if (needed === undefined || scopes.includes(needed)) return;
    const wanted = MCP_SCOPES.filter((s) => s === needed || scopes.includes(s));
    throw new OAuthError(403, "insufficient_scope", `this tool needs the scope ${needed}`, this.challenge(wanted, "insufficient_scope"));
  }

  private challenge(scopes: readonly McpScope[], error?: string): Readonly<Record<string, string>> {
    const parts = [...(error !== undefined ? [`error="${error}"`] : []), `resource_metadata="${this.metadataUrl}"`, `scope="${scopes.join(" ")}"`];
    return { "WWW-Authenticate": `Bearer ${parts.join(", ")}` };
  }
}

/** What an `Authorization` header gives as its bearer token, maybe empty; undefined for another scheme or none. */
function bearerToken(header: string): string | undefined {
  const [scheme = ""] = header.split(" ", 1);
  return scheme.toLowerCase() === "bearer" ? header.slice(scheme.length).trim() : undefined;
}

/** The body as one JSON value. MCP dropped batches, so an array is refused; what else is no JSON-RPC message the SDK refuses. */
function jsonObject(text: string): object {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw invalidRequest("the body is not JSON");
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw invalidRequest("send one JSON-RPC message, not a batch");
  return json;
}

/**
 * Runs one message in a server and a transport of its own, without a session,
 * and sends the answer once the call has ended, also when the client is gone
 * by then. The transport sees only the three headers it needs, never the token.
 */
async function answer(req: IncomingMessage, res: ServerResponse, url: string, message: object, services: McpServices, scopes: readonly McpScope[]): Promise<void> {
  const headers = new Headers();
  for (const name of ["accept", "content-type", "mcp-protocol-version"]) {
    const value = req.headers[name];
    if (value !== undefined) headers.set(name, String(value));
  }
  const server = createMcpServer(services, scopes);
  try {
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    const response = await transport.handleRequest(new Request(url, { method: "POST", headers }), { parsedBody: message });
    const text = await response.text();
    // Before the headers go out, so that a failure here still gets the fixed 500.
    const body = response.status === 400 ? withoutData(text) : text;
    if (res.destroyed) return;
    const type = response.headers.get("content-type");
    res.writeHead(response.status, { ...SECURITY_HEADERS, ...(type !== null ? { "Content-Type": type } : {}) });
    res.end(body);
  } finally {
    await server.close();
  }
}

/** The SDK's 400 without the text of the error behind it, which it puts in `data`. */
function withoutData(text: string): string {
  const body = JSON.parse(text) as { error?: { data?: unknown } };
  delete body.error?.data;
  return JSON.stringify(body);
}
