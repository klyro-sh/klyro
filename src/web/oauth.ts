import type { IncomingMessage, ServerResponse } from "node:http";
import type { z } from "zod";
import type { Clock } from "../clock.js";
import { assertionOf, type ClientApproval, SignatureError, type Signer } from "../decisions/passkey.js";
import { hashToken, newToken, sameHash } from "../identity/common.js";
import { ACCESS_TOKEN_MS, CLIENT_SCOPES, type IssuedTokens, MAX_APPROVED, MCP_SCOPES, type OAuthClient, type OAuthScope } from "../identity/oauth.js";
import type { IdentityStore } from "../identity/store.js";
import { Refusal } from "../refusal.js";
import { safeText } from "../text.js";
import { API_PREFIX, type Handlers, HttpError, type RouteContext, SECURITY_HEADERS } from "./api.js";
import type { oauthAnswerBody, oauthQueryBody, oauthRequestSchema } from "./schemas.js";
import { APP_REDIRECT_URI, type AppScope, clientKind, CODE_MS, type OAuthClientKind } from "./shared.js";
import { bearerToken, type SignInConfig, type SignInPage, signedIn, signInNeeded } from "./signin.js";

/**
 * Klyro's OAuth 2.1 authorization server for MCP clients and, on the Tailscale
 * page, the mobile app (SPEC "Identity"), one per listener and bound to its page's origin, which is the issuer. A
 * client calls the metadata, registration, token and revocation endpoints
 * itself. The owner's signed-in page calls the three API routes, and only
 * those make a code. All of it works only while `identity.signIn` is on.
 */
const MAX_OAUTH_BODY = 16 * 1024;

/** The most a client of each kind gets. The app's request is held to more (`grantedScopes`). */
const KIND_SCOPES: { readonly app: readonly AppScope[]; readonly mcp: readonly OAuthScope[] } = { app: ["read", "answer"], mcp: MCP_SCOPES };

/** How long a used code is remembered, so that a second use ends the tokens it gave. */
const USED_CODE_MS = 60 * 60_000;
const MAX_URI = 500;
const MAX_URIS = 5;
const MAX_NAME = 80;
const MAX_STATE = 2000;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];
const FAILED = "something went wrong on Klyro's machine; its inbox log has the details";

/** An error a client is told: RFC 6749's code, and a text that holds nothing the client sent. */
export class OAuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(message);
  }
}

export const invalidRequest = (message: string, status = 400, headers: Readonly<Record<string, string>> = {}) => new OAuthError(status, "invalid_request", message, headers);
export const notFound = () => invalidRequest("not found", 404);
const invalidClient = () => new OAuthError(401, "invalid_client", "this client is not approved here; register it and ask the owner to approve it");
const invalidGrant = () => new OAuthError(400, "invalid_grant", "the code or token does not count, or not for this request");
const invalidTarget = () => new OAuthError(400, "invalid_target", "tokens are given only for this client's own resource");

export interface OAuthDeps {
  readonly identity: Pick<IdentityStore, "check" | "clients">;
  readonly signInConfig: SignInConfig;
  readonly clock: Clock;
  readonly log?: ((line: string) => void) | undefined;
}

/** A code, kept in memory only and as its hash. */
interface IssuedCode {
  readonly hash: string;
  readonly expires: number;
  readonly client: string;
  readonly redirectUri: string;
  readonly challenge: string;
  /** What its tokens are for: the resource of the client's kind. */
  readonly resource: string;
  readonly scopes: readonly OAuthScope[];
  usedAt?: number;
  /** The name of the token family it gave. */
  family?: string;
  /** Uses of one code run one at a time. */
  queue: Promise<unknown>;
}

/** An authorization request that passed every check. */
interface AuthorizationRequest {
  readonly query: string;
  readonly client: OAuthClient;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly resource: string;
  readonly state?: string | undefined;
  readonly scopes: readonly OAuthScope[];
}

interface Endpoint {
  readonly method: "GET" | "POST";
  readonly type?: string;
  readonly answer: (body: string) => Promise<{ readonly status: number; readonly body: unknown }> | { readonly status: number; readonly body: unknown };
}

/**
 * The client an access token was given to and the scopes it holds, for exactly
 * `resource`. Undefined for any other token, while sign-in is off, and when the
 * store cannot be read; it never throws. The client's name is as the client
 * chose it: escape it before showing it. `family` is the name hash of the token's
 * family. `lastSeenAt` is what the store holds.
 */
export async function checkAccessToken(
  deps: { readonly identity: { readonly clients: Pick<IdentityStore["clients"], "check"> }; readonly signInConfig: SignInConfig },
  token: string,
  resource: string,
): Promise<{ readonly id: string; readonly name?: string; readonly scopes: readonly OAuthScope[]; readonly family: string; readonly lastSeenAt?: string } | undefined> {
  try {
    if (!(await signInNeeded(deps))) return undefined;
    const found = await deps.identity.clients.check(token, resource);
    if (found?.client.family === undefined) return undefined;
    const { id, name, family, lastSeenAt } = found.client;
    return { id, ...(name !== undefined ? { name } : {}), scopes: found.scopes, family: family.name, ...(lastSeenAt !== undefined ? { lastSeenAt } : {}) };
  } catch {
    return undefined;
  }
}

/** What the tokens of a client of this kind are for, on the page at `origin`. */
function resourceOf(kind: OAuthClientKind, origin: string): string {
  return `${origin}${kind === "app" ? API_PREFIX : "/mcp"}`;
}

/** Whether the mobile app may register on this page: it reaches Klyro only over Tailscale. */
const takesApp = (page: SignInPage): boolean => page.kind === "remote-browser";

/** The mobile app whose live access token for this page's API the request carries; undefined for any other token or none. Which routes it opens is the caller's to check. */
export async function checkAppRequest(req: IncomingMessage, deps: Parameters<typeof checkAccessToken>[0], page: SignInPage): ReturnType<typeof checkAccessToken> {
  const token = bearerToken(req);
  return token === undefined || !takesApp(page) ? undefined : checkAccessToken(deps, token, resourceOf("app", page.origin));
}

/**
 * The checks every endpoint a client calls makes first, in this order. These
 * requests carry no `X-Klyro` and no session, so the Host, Origin and sign-in
 * checks are here; the listener's own checks came before.
 */
export async function checkClientRequest(req: IncomingMessage, deps: Pick<OAuthDeps, "signInConfig">, page: SignInPage, method: string): Promise<void> {
  if (!page.onHost(req)) throw invalidRequest(`this server answers only as ${page.origin}`, 421);
  if (req.headers.origin !== undefined && req.headers.origin !== page.origin) throw invalidRequest("requests from other pages are refused", 403);
  if (!(await signInNeeded(deps))) throw notFound();
  if (req.method !== method) throw invalidRequest(`use ${method}`, 405, { Allow: method });
  if ((req.url ?? "").includes("?")) throw invalidRequest("this address takes no query string");
}

export class AuthorizationServer {
  private codes: IssuedCode[] = [];
  private readonly origin: string;
  private readonly endpoints: ReadonlyMap<string, Endpoint>;

  constructor(
    private readonly deps: OAuthDeps,
    private readonly signer: Pick<Signer, "clientApprovalOptions" | "verifyClientApproval">,
    private readonly page: SignInPage,
  ) {
    this.origin = page.origin;
    const form = "application/x-www-form-urlencoded";
    this.endpoints = new Map<string, Endpoint>([
      ["/.well-known/oauth-authorization-server", { method: "GET", answer: () => ({ status: 200, body: this.metadata() }) }],
      ["/oauth/register", { method: "POST", type: "application/json", answer: (body) => this.register(body) }],
      ["/oauth/token", { method: "POST", type: form, answer: (body) => this.token(formParameters(body)) }],
      ["/oauth/revoke", { method: "POST", type: form, answer: (body) => this.revoke(formParameters(body)) }],
    ]);
  }

  /**
   * Answers a request to one of the endpoints a client calls; false for any
   * other path.
   */
  async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    const endpoint = this.endpoints.get(pathname);
    if (endpoint === undefined) return false;
    try {
      await checkClientRequest(req, this.deps, this.page, endpoint.method);
      if (endpoint.type !== undefined) needMediaType(req, endpoint.type);
      const { status, body } = await endpoint.answer(endpoint.type === undefined ? "" : await readText(req, MAX_OAUTH_BODY));
      sendJson(res, status, body);
    } catch (error) {
      if (error instanceof OAuthError) sendJson(res, error.status, { error: error.code, error_description: error.message }, error.headers);
      else {
        this.logFailure(pathname, error);
        sendJson(res, 500, { error: "server_error", error_description: FAILED });
      }
    }
    return true;
  }

  /** The three routes of the owner's page. */
  handlers(): Handlers {
    const route = (name: string, run: (ctx: RouteContext) => Promise<unknown>) => async (ctx: RouteContext) => {
      try {
        await this.needOwner(ctx.req);
        return await run(ctx);
      } catch (error) {
        if (error instanceof HttpError || error instanceof SignatureError || error instanceof Refusal) throw error;
        // A store's own message holds a path, and on localhost an escaped error's message is the answer.
        this.logFailure(name, error);
        throw new HttpError(500, FAILED);
      }
    };
    return {
      postOAuthRequest: route("/oauth/request", async ({ body }) => this.describe(await this.read((body as z.infer<typeof oauthQueryBody>).query))),
      postOAuthChallenge: route("/oauth/challenge", async ({ body }) => {
        const request = await this.read((body as z.infer<typeof oauthQueryBody>).query);
        if (!needsSignature(request)) throw new Refusal("this client is approved for these scopes already; no signature is needed");
        return this.signer.clientApprovalOptions(this.approval(request));
      }),
      postOAuthAnswer: route("/oauth/answer", async ({ req, body }) => {
        const { query, approve, assertion } = body as z.infer<typeof oauthAnswerBody>;
        const request = await this.read(query);
        if (!approve) return { redirect: this.redirect(request, { error: "access_denied" }) };
        await this.confirm(request, assertion, req);
        // Asked again after every wait: from here to the code nothing else runs.
        await this.needOwner(req);
        return { redirect: this.redirect(request, { code: this.issueCode(request) }) };
      }),
    };
  }

  private async needOwner(req: IncomingMessage): Promise<void> {
    if (!(await signInNeeded(this.deps))) throw new Refusal("sign-in is off (`identity.signIn`), so no client can ask for access");
    if (!(await signedIn(req, this.deps, this.page))) throw new HttpError(401, "sign in first");
  }

  private async confirm(request: AuthorizationRequest, assertion: Readonly<Record<string, unknown>> | undefined, req: IncomingMessage): Promise<void> {
    const wider = needsSignature(request);
    if (assertion === undefined && wider) throw new SignatureError("approving this client needs your passkey");
    let signed: Parameters<IdentityStore["clients"]["confirm"]>[1];
    // One that was sent is always checked and used up, so sent twice it never gives two codes.
    if (assertion !== undefined) {
      const { credentialId } = await this.signer.verifyClientApproval(this.approval(request), assertionOf(assertion));
      const registered = async () => (await this.page.passkey(credentialId)) !== undefined;
      signed = { credentialId, registered, scopes: wider ? heldScopes(request) : undefined };
      await this.needOwner(req);
    }
    switch (await this.deps.identity.clients.confirm(request.client, signed)) {
      case "confirmed":
        return;
      case "changed":
        throw new Refusal("this client was removed or changed meanwhile; start again from the client");
      case "passkey-gone":
        throw new SignatureError("that passkey is no longer registered; start again");
      case "full":
        throw new Refusal(`${MAX_APPROVED} clients are approved, the most there can be; revoke one under Approved clients in Settings > Access, or with \`klyro identity clients revoke <id>\` in a terminal, where \`klyro identity clients\` lists them`);
    }
  }

  private approval(request: AuthorizationRequest): ClientApproval {
    const { id, name, redirectUris } = request.client;
    return { clientId: id, name, redirectUris, resource: request.resource, query: request.query, scopes: heldScopes(request) };
  }

  private describe(request: AuthorizationRequest): z.infer<typeof oauthRequestSchema> {
    const { client, redirectUri, scopes } = request;
    const { host, hostname } = new URL(redirectUri);
    return {
      kind: clientKind(client),
      client: {
        id: client.id,
        ...(client.name !== undefined ? { name: safeText(client.name) } : {}),
        registeredAt: client.registeredAt,
        redirectUris: client.redirectUris.map(safeText),
        scopes: [...(client.approval?.scopes ?? [])],
      },
      redirectUri: safeText(redirectUri),
      redirectHost: safeText(host),
      loopback: LOOPBACK_HOSTS.includes(hostname) || /^127(?:\.\d{1,3}){3}$|\.localhost$/.test(hostname),
      scopes: [...scopes],
      needsSignature: needsSignature(request),
    };
  }

  /** Checks an authorization request. A bad one is refused here, and its redirect URI is never followed. */
  private async read(query: string): Promise<AuthorizationRequest> {
    const refuse = (why: string) => new HttpError(400, `this request cannot be answered: ${why}`);
    const parameters = queryParameters(query);
    if (typeof parameters === "string") throw refuse(parameters);
    const client = await this.deps.identity.clients.find(parameters.get("client_id") ?? "", this.origin);
    if (client === undefined) throw refuse("no such client is registered on this page; a client waits at most 24 hours, so register it again");
    const redirectUri = parameters.get("redirect_uri");
    if (redirectUri === undefined) throw refuse("it names no redirect_uri");
    const kind = clientKind(client);
    const problem = kind === "app" && redirectUri === APP_REDIRECT_URI && takesApp(this.page) ? undefined : redirectUriProblem(redirectUri, this.origin);
    if (problem !== undefined) throw refuse(`its redirect_uri ${problem}`);
    if (!client.redirectUris.some((registered) => sameRedirectUri(registered, redirectUri))) throw refuse("its redirect_uri is not one the client registered");
    if (parameters.get("response_type") !== "code") throw refuse("its response_type must be code");
    const challenge = parameters.get("code_challenge") ?? "";
    if (parameters.get("code_challenge_method") !== "S256" || !CHALLENGE.test(challenge)) throw refuse("it needs a code_challenge of 43 characters with the method S256");
    const state = parameters.get("state");
    if (state !== undefined && state.length > MAX_STATE) throw refuse(`its state is longer than ${MAX_STATE} characters`);
    const resource = resourceOf(kind, this.origin);
    if ((parameters.get("resource") ?? resource) !== resource) throw refuse(`its resource must be ${resource}`);
    const scopes = grantedScopes(kind, scopeList(parameters.get("scope")));
    if (typeof scopes === "string") throw refuse(scopes);
    return { query, client, redirectUri, challenge, resource, state, scopes };
  }

  /** The redirect URI as the client sent it, its own query kept, with the answer added. */
  private redirect(request: AuthorizationRequest, answer: Readonly<Record<string, string>>): string {
    const { redirectUri, state } = request;
    const added = Object.entries({ ...answer, ...(state !== undefined ? { state } : {}), iss: this.origin }).map(([key, value]) => `${key}=${encodeURIComponent(value)}`);
    return `${redirectUri}${redirectUri.includes("?") ? "&" : "?"}${added.join("&")}`;
  }

  private issueCode(request: AuthorizationRequest): string {
    const code = newToken();
    this.dropOldCodes();
    this.codes.push({
      hash: hashToken(code),
      expires: this.deps.clock.now() + CODE_MS,
      client: request.client.id,
      redirectUri: request.redirectUri,
      challenge: request.challenge,
      resource: request.resource,
      scopes: request.scopes,
      queue: Promise.resolve(),
    });
    return code;
  }

  private dropOldCodes(): void {
    const now = this.deps.clock.now();
    this.codes = this.codes.filter((c) => now < (c.usedAt === undefined ? c.expires : c.usedAt + USED_CODE_MS));
  }

  private metadata(): Record<string, unknown> {
    return {
      issuer: this.origin,
      authorization_endpoint: `${this.origin}/oauth/authorize`,
      token_endpoint: `${this.origin}/oauth/token`,
      registration_endpoint: `${this.origin}/oauth/register`,
      revocation_endpoint: `${this.origin}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...(takesApp(this.page) ? CLIENT_SCOPES : MCP_SCOPES)],
      authorization_response_iss_parameter_supported: true,
    };
  }

  private async register(text: string): Promise<{ status: number; body: unknown }> {
    const { name, redirectUris } = clientMetadata(text, this.page);
    const client = await this.deps.identity.clients.register({ origin: this.origin, name, redirectUris });
    if ("retryAfter" in client) {
      throw new OAuthError(429, "temporarily_unavailable", "too many clients wait for approval; try again later", { "Retry-After": String(client.retryAfter) });
    }
    return {
      status: 201,
      body: {
        client_id: client.id,
        client_id_issued_at: Math.floor(Date.parse(client.registeredAt) / 1000),
        ...(client.name !== undefined ? { client_name: client.name } : {}),
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    };
  }

  private async token(parameters: ReadonlyMap<string, string>): Promise<{ status: number; body: unknown }> {
    const grant = needed(parameters, "grant_type");
    if (grant !== "authorization_code" && grant !== "refresh_token") throw new OAuthError(400, "unsupported_grant_type", "use authorization_code or refresh_token");
    const issued = grant === "authorization_code" ? await this.exchange(parameters) : await this.refresh(parameters);
    return {
      status: 200,
      body: { access_token: issued.accessToken, token_type: "Bearer", expires_in: ACCESS_TOKEN_MS / 1000, refresh_token: issued.refreshToken, scope: issued.scopes.join(" ") },
    };
  }

  private async exchange(parameters: ReadonlyMap<string, string>): Promise<IssuedTokens> {
    const [clientId, code, verifier] = [needed(parameters, "client_id"), needed(parameters, "code"), needed(parameters, "code_verifier")];
    // The store asks again under its lock; a client that never counted uses up nobody's code.
    if ((await this.deps.identity.clients.find(clientId, this.origin))?.approval === undefined) throw invalidClient();
    this.dropOldCodes();
    const hash = hashToken(code);
    const found = this.codes.find((c) => sameHash(c.hash, hash));
    if (found === undefined) throw invalidGrant();
    const use = found.queue.then(() => this.useCode(found, clientId, verifier, parameters));
    found.queue = use.catch(() => undefined);
    return use;
  }

  private async useCode(code: IssuedCode, clientId: string, verifier: string, parameters: ReadonlyMap<string, string>): Promise<IssuedTokens> {
    const { clients } = this.deps.identity;
    if (code.usedAt !== undefined) {
      if (code.family !== undefined) await clients.endFamily(code.family);
      throw invalidGrant();
    }
    const now = this.deps.clock.now();
    code.usedAt = now;
    const redirectUri = parameters.get("redirect_uri");
    const proven = VERIFIER.test(verifier) && Buffer.from(hashToken(verifier), "hex").toString("base64url") === code.challenge;
    if (now >= code.expires || code.client !== clientId || !proven || (redirectUri !== undefined && redirectUri !== code.redirectUri)) throw invalidGrant();
    if ((parameters.get("resource") ?? code.resource) !== code.resource) throw invalidTarget();
    // Named before the save, so a second use ends the family even when this answer is lost.
    code.family = newToken();
    const issued = await clients.startFamily(clientId, this.origin, { family: code.family, resource: code.resource, scopes: code.scopes });
    if (issued === undefined) throw invalidClient();
    return issued;
  }

  private async refresh(parameters: ReadonlyMap<string, string>): Promise<IssuedTokens> {
    const [clientId, token] = [needed(parameters, "client_id"), needed(parameters, "refresh_token")];
    const issued = await this.deps.identity.clients.refresh(clientId, this.origin, token, { resource: parameters.get("resource"), scopes: scopeList(parameters.get("scope")) });
    switch (issued) {
      case "invalid_client":
        throw invalidClient();
      case "invalid_grant":
        throw invalidGrant();
      case "invalid_target":
        throw invalidTarget();
      case "invalid_scope":
        throw new OAuthError(400, "invalid_scope", "a refresh never gives more than the owner approved for these tokens");
      default:
        return issued;
    }
  }

  private async revoke(parameters: ReadonlyMap<string, string>): Promise<{ status: number; body: unknown }> {
    const [clientId, token] = [needed(parameters, "client_id"), needed(parameters, "token")];
    if (!(await this.deps.identity.clients.revoke(clientId, this.origin, token))) throw invalidClient();
    return { status: 200, body: {} };
  }

  /** `what` is a fixed path: never the address a request named, whose query may hold a code. */
  private logFailure(what: string, error: unknown): void {
    const log = this.deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
    log(`OAuth request ${what} failed: ${(error as Error).message}`);
  }
}

/** A request's address as a log may hold it: without its query, which can carry a client's request. */
export function loggedAddress(url: string | undefined): string {
  return (url ?? "?").split("?", 1)[0] || "?";
}

/**
 * Whether a request may go to `asked` when the client registered `registered`:
 * the same text, but for the port of an `http` address on a loopback host,
 * which a client picks anew for each sign-in (RFC 8252, 7.3). Both have passed
 * `redirectUriProblem`, so the host is spelt as here and what follows it is a
 * port, a path or a query.
 */
function sameRedirectUri(registered: string, asked: string): boolean {
  const portless = (uri: string) => uri.replace(/^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])):\d+(?=[/?]|$)/i, "$1");
  return portless(registered) === portless(asked);
}

/** Why a client may not register this redirect URI on the page at `origin`, or undefined. The text is judged as written, before a parser tidies it. */
function redirectUriProblem(uri: string, origin: string): string | undefined {
  if (uri.length === 0 || uri.length > MAX_URI) return `must have 1 to ${MAX_URI} characters`;
  if (!/^[\x21-\x7e]+$/.test(uri) || uri.includes("\\")) return "must be printable ASCII without spaces or backslashes";
  if (uri.includes("#")) return "must have no fragment";
  const parts = /^(https?):\/\/([^/?]+)([^?]*)/i.exec(uri);
  const [, scheme = "", authority = "", path = ""] = parts ?? [];
  if (parts === null || !URL.canParse(uri)) return "must be an https address, or an http one on this machine";
  if (authority.includes("@")) return "must hold no user name or password";
  const host = /^(\[[^\]]*\]|[^:]+)(?::\d+)?$/.exec(authority)?.[1];
  if (host === undefined) return "must name a host, and a port only as a number";
  if (scheme.toLowerCase() === "http" && !LOOPBACK_HOSTS.includes(host)) return `may use http only on ${LOOPBACK_HOSTS.join(", ")}`;
  if (path.split("/").some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) return "must have no dot segments";
  if (namesPage(new URL(uri), new URL(origin))) return "must not lead back to Klyro's own page";
  return undefined;
}

/** Whether a parsed address is the page's own. The localhost page has three names for one port, whatever the scheme. */
function namesPage(uri: URL, page: URL): boolean {
  const port = (url: URL) => url.port || (url.protocol === "https:" ? "443" : "80");
  const host = (url: URL) => url.hostname.replace(/\.$/, "");
  if (port(uri) !== port(page)) return false;
  return page.hostname === "localhost" ? LOOPBACK_HOSTS.includes(host(uri)) : uri.protocol === page.protocol && host(uri) === host(page);
}

/** The scopes the client holds once this request is approved: the ones it has and the ones asked for. */
function heldScopes(request: AuthorizationRequest): OAuthScope[] {
  return CLIENT_SCOPES.filter((s) => request.scopes.includes(s) || request.client.approval?.scopes.includes(s) === true);
}

function needsSignature(request: AuthorizationRequest): boolean {
  return !request.scopes.every((s) => request.client.approval?.scopes.includes(s) === true);
}

/**
 * What a request that asks for `asked` gets once approved, or why it is
 * refused. A scope the kind cannot have is left out. The app gets `answer` only
 * when it names it, and never without `read`.
 */
function grantedScopes(kind: OAuthClientKind, asked: readonly string[] | undefined): readonly OAuthScope[] | string {
  if (kind === "app") {
    if (asked === undefined) return ["read"];
    if (!asked.includes("read")) return "the app must ask for the scope read too, whatever else it asks for";
  }
  const scopes = KIND_SCOPES[kind].filter((s) => asked === undefined || asked.includes(s));
  return scopes.length > 0 ? scopes : `it asks for none of the scopes a client can have: ${KIND_SCOPES[kind].join(", ")}`;
}

/** The scopes a parameter names, or undefined when it names none. */
function scopeList(value: string | undefined): string[] | undefined {
  const list = (value ?? "").split(" ").filter((s) => s !== "");
  return list.length === 0 ? undefined : list;
}

/** Each parameter once, an empty one left out; undefined when one is repeated. */
function onceEach(text: string): Map<string, string> | undefined {
  const all = [...new URLSearchParams(text)];
  if (new Set(all.map(([key]) => key)).size !== all.length) return undefined;
  return new Map(all.filter(([, value]) => value !== ""));
}

/** The parameters of an authorization URL's query, or why it cannot be read. */
function queryParameters(query: string): Map<string, string> | string {
  if (!/^[\x21-\x7e]*$/.test(query)) return "its address holds characters a URL cannot";
  try {
    // URLSearchParams replaces what does not decode, and a state must go back as it came.
    decodeURIComponent(query);
  } catch {
    return "its address does not decode";
  }
  return onceEach(query) ?? "it names a parameter twice";
}

function formParameters(body: string): Map<string, string> {
  const parameters = onceEach(body);
  if (parameters === undefined) throw invalidRequest("a parameter is repeated");
  return parameters;
}

/** `name` is one of this file's own words, so the answer repeats nothing the client sent. */
function needed(parameters: ReadonlyMap<string, string>, name: string): string {
  const value = parameters.get(name);
  if (value === undefined) throw invalidRequest(`${name} is missing`);
  return value;
}

/** What Klyro keeps of a registration (RFC 7591): the name and the redirect URIs. Everything else is checked or ignored, never stored or fetched. */
function clientMetadata(text: string, page: SignInPage): { readonly name?: string | undefined; readonly redirectUris: string[] } {
  const refuse = (message: string) => new OAuthError(400, "invalid_client_metadata", message);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw refuse("the body is not JSON");
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw refuse("the body is not a JSON object");
  const sent = new Map(Object.entries(json).filter(([, value]) => value !== ""));
  const uris: unknown = sent.get("redirect_uris");
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_URIS) throw refuse(`redirect_uris must list 1 to ${MAX_URIS} addresses`);
  // The app's address counts only alone and as exactly this text; anywhere else it is a private scheme like any other.
  const app = takesApp(page) && uris.length === 1 && uris[0] === APP_REDIRECT_URI;
  const redirectUris = uris.map((uri: unknown) => {
    const problem = app ? undefined : typeof uri === "string" ? redirectUriProblem(uri, page.origin) : "must be text";
    if (problem !== undefined) throw new OAuthError(400, "invalid_redirect_uri", `a redirect URI ${problem}`);
    return uri as string;
  });
  for (const [key, value] of [["grant_types", "authorization_code"], ["response_types", "code"]] as const) {
    const list: unknown = sent.get(key);
    if (list !== undefined && !(Array.isArray(list) && list.includes(value))) throw refuse(`${key} must include ${value}`);
  }
  const name: unknown = sent.get("client_name");
  if (name !== undefined && typeof name !== "string") throw refuse("client_name must be text");
  // Through UTF-8, which has no lone surrogates, and cut by code point: the name never holds half a character.
  const cut = name === undefined ? "" : [...Buffer.from(name, "utf8").toString("utf8")].slice(0, MAX_NAME).join("");
  return { ...(cut.trim() !== "" ? { name: cut } : {}), redirectUris };
}

export function needMediaType(req: IncomingMessage, type: string): void {
  const sent = (req.headers["content-type"] ?? "").split(";", 1)[0]?.trim().toLowerCase();
  if (sent !== type) throw invalidRequest(`send ${type}`, 415);
}

/** The body as text. A larger one is refused without being kept; Node discards the rest. */
export function readText(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // Its events are over when the client went away before this: nothing below would ever settle.
    if (req.destroyed) return reject(new Error("the request ended early"));
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= max) chunks.push(chunk);
      else {
        chunks.length = 0;
        reject(invalidRequest(`send at most ${max / 1024} KB`, 413));
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
    req.on("close", () => reject(new Error("the request ended early")));
  });
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers, "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
