import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { type ClientRequest, request } from "node:http";
import { join } from "node:path";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { Protocol } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { Signer } from "../src/decisions/passkey.js";
import { findingsFile } from "../src/findings.js";
import { frictionFile } from "../src/friction.js";
import { newToken } from "../src/identity/common.js";
import type { OAuthScope } from "../src/identity/oauth.js";
import type { McpServices } from "../src/mcp/server.js";
import { resolvePaths } from "../src/paths.js";
import { serve } from "./serve-inbox.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const HOUR = 60 * 60_000;
const CALLBACK = "http://127.0.0.1:4567/callback";
const METADATA = "/.well-known/oauth-protected-resource/mcp";
const ACCEPT = "application/json, text/event-stream";
const SECRET = "fake-test-secret in /Users/someone/private.txt";
const FINDING = { repo: "o/r", what: "a stale comment", priority: "low", where: "src/a.ts:1" };
const BOTH: readonly OAuthScope[] = ["read", "records"];
const READS = ["decision_show", "decisions_list", "ticket_show", "track_show", "tracks_list"];
const WRITES = ["finding_add", "friction_add"];
type Json = Record<string, any>;
type Headers = Record<string, string | undefined>;
interface Answer {
  readonly status: number;
  readonly text: string;
  readonly body: Json;
  readonly headers: Record<string, string | string[] | undefined>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** A promise the test settles. */
function gate() {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** What an MCP client keeps: its registration, tokens and verifier, and the address it sent the owner to. */
class Keeper implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  held: OAuthTokens | undefined;
  asked: URL | undefined;
  private verifier = "";
  readonly redirectUrl = CALLBACK;
  readonly clientMetadata = { client_name: "SDK client", redirect_uris: [CALLBACK] };
  clientInformation = () => this.info;
  saveClientInformation = (info: OAuthClientInformationMixed) => void (this.info = info);
  tokens = () => this.held;
  saveTokens = (tokens: OAuthTokens) => void (this.held = tokens);
  redirectToAuthorization = (url: URL) => void (this.asked = url);
  saveCodeVerifier = (verifier: string) => void (this.verifier = verifier);
  codeVerifier = () => this.verifier;
  invalidateCredentials = (what: "all" | "client" | "tokens" | "verifier" | "discovery") => {
    if (what === "all" || what === "client") this.info = undefined;
    if (what === "all" || what === "tokens") this.held = undefined;
  };
}

/** The localhost page with the MCP endpoint, its passkey registered and one browser signed in. */
async function world(services: Partial<McpServices> = {}) {
  const log: string[] = [];
  const signIn = { on: true };
  // Answers a change at once; the real one reads the config at most every 5 seconds.
  const signInConfig = { signInOn: async () => signIn.on };
  const s = await serve({ config: JSON.stringify({ timeZone: "UTC", identity: { signIn: true } }), signInConfig, mcp: services, log: (line) => void log.push(line) });
  const key = new SoftAuthenticator(s.origin);
  const signer = new Signer({ passkeys: s.passkeys, clock: s.clock, origin: s.origin });
  await signer.register(key.register(await signer.registrationOptions()) as never);
  const passkey = await s.passkeys.read();
  if (passkey === undefined) throw new Error("no passkey");
  const device = await s.identity.addDevice({ kind: "local-browser", label: "browser", credentialId: passkey.id, publicKey: passkey.publicKey });
  const session = (await s.identity.startSession(device.id, s.origin)).token;
  const { clients } = s.identity;
  const resource = `${s.origin}/mcp`;

  /** New tokens for an approved client, in place of the ones it had. */
  const renew = async (id: string, scopes: readonly OAuthScope[] = BOTH, origin = s.origin) => {
    const issued = await clients.startFamily(id, origin, { family: newToken(), resource: `${origin}/mcp`, scopes });
    if (issued === undefined) throw new Error("not approved");
    return issued;
  };
  /** An approved client with its first tokens, stored as the page's Approve stores them. */
  const granted = async (scopes: readonly OAuthScope[] = BOTH, options: { approved?: readonly OAuthScope[]; origin?: string } = {}) => {
    const { origin = s.origin, approved = scopes } = options;
    const client = await clients.register({ origin, name: "Chosen name", redirectUris: [CALLBACK] });
    if ("retryAfter" in client) throw new Error("full");
    expect(await clients.confirm(client, { credentialId: passkey.id, registered: async () => true, scopes: approved })).toBe("confirmed");
    const { accessToken, refreshToken } = await renew(client.id, scopes, origin);
    return { id: client.id, token: accessToken, refresh: refreshToken };
  };

  /** Starts a request; the caller sends its body. */
  const start = (method: string, path: string, headers: Headers = {}): { readonly req: ClientRequest; readonly answer: Promise<Answer> } => {
    const all = { Host: `localhost:${s.server.port}`, ...headers };
    const sent = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) as Record<string, string>;
    const req = request({ host: "127.0.0.1", port: s.server.port, path, method, headers: sent });
    const answer = new Promise<Answer>((resolve, reject) => {
      req.on("response", (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text, body: text.startsWith("{") ? (JSON.parse(text) as Json) : {}, headers: res.headers }));
      });
      req.on("error", reject);
    });
    return { req, answer };
  };
  /** Sends one request; whatever the answer is, no cache keeps it, no other page may read it and it opens no session. */
  const raw = async (method: string, path: string, headers: Headers = {}, body?: string) => {
    const { req, answer } = start(method, path, headers);
    req.end(body);
    const got = await answer;
    const what = `${method} ${path} ${got.status}`;
    expect(Object.keys(got.headers).filter((h) => h.startsWith("access-control-")), what).toEqual([]);
    expect([got.headers["cache-control"], got.headers["mcp-session-id"]], what).toEqual(["no-store", undefined]);
    return got;
  };
  const headersOf = (token: string | undefined, more: Headers = {}): Headers => ({ "Content-Type": "application/json", Accept: ACCEPT, ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}), ...more });
  const post = (token: string | undefined, message: unknown, more: Headers = {}, path = "/mcp") => raw("POST", path, headersOf(token, more), typeof message === "string" ? message : JSON.stringify(message));
  const rpc = (method: string, params?: Json, id: number | string = 1) => ({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
  const toolCall = (name: string, args: Json = {}, id: number | string = 1) => rpc("tools/call", { name, arguments: args }, id);
  const call = (token: string | undefined, name: string, args: Json = {}) => post(token, toolCall(name, args));
  const tools = async (token: string) => ((await post(token, rpc("tools/list"))).body.result.tools as Array<{ name: string }>).map((t) => t.name).sort();

  /** One of the page's routes for an authorization request, called by the signed-in browser. */
  const page = (path: "challenge" | "answer", body: unknown) => s.api(`/api/v1/oauth/${path}`, body, { Authorization: `Bearer ${session}` });
  /** The owner's Approve of the address a client opened; the code, or the status when it is refused. */
  const approve = async (url: URL | undefined, signed: boolean): Promise<string | number> => {
    const query = url?.search ?? "";
    const assertion = signed ? key.sign((await page("challenge", { query })).body as { challenge: string }) : undefined;
    const answer = await page("answer", { query, approve: true, ...(assertion !== undefined ? { assertion } : {}) });
    return answer.status === 200 ? (new URL(answer.body.redirect as string).searchParams.get("code") ?? "") : answer.status;
  };
  /** An SDK client that keeps its credentials in `keeper`, and every request it made. */
  const sdk = (keeper: Keeper) => {
    const requests: string[] = [];
    const recorded = async (input: string | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      requests.push(`${init?.method ?? "GET"} ${new URL(input).pathname} ${response.status}`);
      return response;
    };
    const client = new Client({ name: "test", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(resource), { authProvider: keeper, fetch: recorded });
    return { client, transport, requests, connect: () => client.connect(transport), use: (name: string, args: Json = {}) => client.callTool({ name, arguments: args }) };
  };
  /** A connected SDK client that holds the tokens of a stored client. */
  const connected = async (client: { id: string; token: string; refresh: string }) => {
    const keeper = new Keeper();
    keeper.info = { client_id: client.id };
    keeper.held = { access_token: client.token, refresh_token: client.refresh, token_type: "Bearer" };
    const c = sdk(keeper);
    await c.connect();
    return { ...c, keeper };
  };

  const findings = async () => (JSON.parse(await readFile(findingsFile(s.dir), "utf8").catch(() => '{"findings":[]}')) as Json).findings as Json[];
  const friction = () => readFile(frictionFile(s.dir), "utf8").catch(() => "");
  /** Runs the owner's command that revokes a client. */
  const revokeInTerminal = async (id: string) => {
    let out = "";
    const paths = { ...resolvePaths({}, s.dir), stateDir: s.dir, configFile: s.configFile };
    const program = buildProgram({ env: {}, isTerminal: () => true, paths, clock: s.clock, run: async () => ({ code: 0, stdout: "", stderr: "" }), out: (t) => (out += t), fail: () => {}, interactive: async () => 0, stdin: async () => "" });
    await program.parseAsync(["node", "klyro", "identity", "clients", "revoke", id]);
    return out;
  };
  return { ...s, log, signIn, session, clients, resource, renew, granted, start, raw, headersOf, post, rpc, toolCall, call, tools, approve, sdk, connected, findings, friction, revokeInTerminal };
}
type World = Awaited<ReturnType<typeof world>>;

const errorOf = (answer: Answer): Json => (JSON.parse(answer.body.result.content[0].text as string) as Json).error;
const refused = (w: World, scope = "read records", error?: string) => `Bearer ${error !== undefined ? `error="${error}", ` : ""}resource_metadata="${w.origin}${METADATA}", scope="${scope}"`;

/** A request whose token was accepted and whose body has not ended. */
async function halfSent(w: World, token: string, message: unknown) {
  const check = vi.spyOn(w.clients, "check");
  const text = JSON.stringify(message);
  const { req, answer } = w.start("POST", "/mcp", w.headersOf(token, { "Content-Length": String(text.length) }));
  req.write(text.slice(0, 10));
  await vi.waitFor(() => expect(check).toHaveBeenCalled());
  await Promise.all(check.mock.results.map((r) => r.value as Promise<unknown>));
  return { finish: () => (req.end(text.slice(10)), answer) };
}

describe("an MCP client the owner approves", () => {
  it("connects with the SDK from the first 401, and reads and writes", async () => {
    const w = await world();
    const keeper = new Keeper();
    const first = w.sdk(keeper);
    await expect(first.connect()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(first.requests).toEqual(["POST /mcp 401", `GET ${METADATA} 200`, "GET /.well-known/oauth-authorization-server 200", "POST /oauth/register 201"]);
    expect(keeper.asked?.searchParams.get("scope")).toBe("read records");
    expect(keeper.asked?.searchParams.get("resource")).toBe(w.resource);
    await first.transport.finishAuth(String(await w.approve(keeper.asked, true)));
    const c = w.sdk(keeper);
    await c.connect();
    expect((await c.client.listTools()).tools.map((t) => t.name).sort()).toEqual([...READS, ...WRITES].sort());
    expect((await c.use("tracks_list")).structuredContent).toMatchObject({ tracks: [{ track: "o/r#1" }] });
    expect((await c.use("finding_add", FINDING)).structuredContent).toMatchObject({ repeat: false, state: "open" });
    expect(await w.findings()).toHaveLength(1);
  });

  it("gets read when it asks for read and answer, and nothing when it asks for answer alone", async () => {
    const w = await world();
    const registered = await w.raw("POST", "/oauth/register", { "Content-Type": "application/json" }, JSON.stringify({ redirect_uris: [CALLBACK] }));
    const client_id = registered.body.client_id as string;
    const verifier = newToken();
    const asks = (scope: string) => {
      const url = new URL(`${w.origin}/oauth/authorize`);
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      url.search = new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256", scope }).toString();
      return url;
    };
    expect(await w.approve(asks("answer"), false)).toBe(400);
    const code = String(await w.approve(asks("read answer"), true));
    const form = new URLSearchParams({ grant_type: "authorization_code", client_id, code, code_verifier: verifier, resource: w.resource }).toString();
    const issued = await w.raw("POST", "/oauth/token", { "Content-Type": "application/x-www-form-urlencoded" }, form);
    expect([issued.status, issued.body.scope]).toEqual([200, "read"]);
    expect(await w.tools(issued.body.access_token as string)).toEqual(READS);
    expect((await w.clients.list()).map((c) => c.approval?.scopes)).toEqual([["read"]]);
  });

  it("asks for a wider scope only after a refresh did not help, once, and then needs a signature", async () => {
    const w = await world();
    const c = await w.connected(await w.granted(["read"]));
    c.requests.length = 0;
    await expect(c.use("finding_add", FINDING)).rejects.toThrow("403");
    expect(c.requests.filter((r) => !r.startsWith("GET "))).toEqual(["POST /mcp 403", "POST /oauth/token 200", "POST /mcp 403"]);
    expect(await w.findings()).toEqual([]);
    c.keeper.held = undefined;
    await expect(c.use("finding_add", FINDING)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(c.keeper.asked?.searchParams.get("scope")).toBe("read records");
    expect(await w.approve(c.keeper.asked, false)).toBe(403);
    await c.transport.finishAuth(String(await w.approve(c.keeper.asked, true)));
    expect((await c.use("finding_add", FINDING)).structuredContent).toMatchObject({ repeat: false });
  });

  it("needs only Approve for a scope it was approved for before", async () => {
    const w = await world();
    const c = await w.connected(await w.granted(["read"], { approved: BOTH }));
    c.keeper.held = undefined;
    await expect(c.use("finding_add", FINDING)).rejects.toBeInstanceOf(UnauthorizedError);
    await c.transport.finishAuth(String(await w.approve(c.keeper.asked, false)));
    expect((await c.use("finding_add", FINDING)).structuredContent).toMatchObject({ repeat: false });
  });

  it("signs in again after its tokens are revoked, and registers anew after the owner removed it", async () => {
    const w = await world();
    const { id, ...tokens } = await w.granted();
    const c = await w.connected({ id, ...tokens });
    const revoked = await w.raw("POST", "/oauth/revoke", { "Content-Type": "application/x-www-form-urlencoded" }, new URLSearchParams({ client_id: id, token: tokens.token }).toString());
    expect(revoked.status).toBe(200);
    await expect(c.use("tracks_list")).rejects.toBeInstanceOf(UnauthorizedError);
    expect(c.keeper.asked?.searchParams.get("client_id")).toBe(id);
    await c.transport.finishAuth(String(await w.approve(c.keeper.asked, false)));
    expect((await c.use("tracks_list")).isError).toBeUndefined();

    expect(await w.revokeInTerminal(id)).toContain(id);
    await expect(c.use("tracks_list")).rejects.toBeInstanceOf(UnauthorizedError);
    const next = c.keeper.asked?.searchParams.get("client_id");
    expect(next).not.toBe(id);
    expect(await w.approve(c.keeper.asked, false)).toBe(403);
    await c.transport.finishAuth(String(await w.approve(c.keeper.asked, true)));
    expect((await c.use("tracks_list")).isError).toBeUndefined();
    expect((await w.clients.list()).map((x) => x.id)).toEqual([next]);
  });
});

describe("the checks before a call", () => {
  it("answers the protected resource metadata without a token", async () => {
    const w = await world();
    const answer = await w.raw("GET", METADATA);
    expect([answer.status, answer.body]).toEqual([200, { resource: w.resource, authorization_servers: [w.origin], scopes_supported: ["read", "records"], bearer_methods_supported: ["header"] }]);
  });

  it("come in their order, each with its status, and let no other page read an answer", async () => {
    const w = await world();
    const { token } = await w.granted();
    const list = JSON.stringify(w.rpc("tools/list"));
    const good = w.headersOf(token);
    const foreign = { Origin: "http://localhost:1" };
    const numeric = { Host: `127.0.0.1:${w.server.port}` };
    const large = JSON.stringify({ ...w.rpc("tools/list"), pad: "x".repeat(64 * 1024) });
    // Each of the later ones fails its own check and the next one too.
    const cases: Array<[string, Answer, number]> = [
      ["a loopback address, and a foreign origin", await w.raw("POST", "/mcp", { ...good, ...numeric, ...foreign }, list), 421],
      ["the other loopback address", await w.raw("POST", "/mcp", { ...good, Host: `[::1]:${w.server.port}` }, list), 421],
      ["a foreign origin, and another method", await w.raw("GET", "/mcp", { ...good, ...foreign }), 403],
      ["another method, and a query", await w.raw("GET", "/mcp?x=1", good), 405],
      ["a query, and no token", await w.raw("POST", "/mcp?x=1", w.headersOf(undefined), list), 400],
      ["an empty query", await w.raw("POST", "/mcp?", good, list), 400],
      ["no token, and another content type", await w.raw("POST", "/mcp", w.headersOf(undefined, { "Content-Type": "text/plain" }), list), 401],
      ["another content type, and a larger body", await w.raw("POST", "/mcp", { ...good, "Content-Type": "text/plain" }, large), 415],
      ["a larger body that is no JSON", await w.raw("POST", "/mcp", good, `${large}{`), 413],
      ["a body that is no JSON", await w.raw("POST", "/mcp", good, "{"), 400],
      ["a batch", await w.raw("POST", "/mcp", good, `[${list}]`), 400],
      ["a body that is no JSON-RPC message", await w.raw("POST", "/mcp", good, "{}"), 400],
      ["another Accept", await w.raw("POST", "/mcp", { ...good, Accept: "application/json" }, list), 406],
      ["the metadata from a loopback address", await w.raw("GET", METADATA, numeric), 421],
      ["the metadata from a foreign origin", await w.raw("GET", METADATA, foreign), 403],
      ["the metadata with a query", await w.raw("GET", `${METADATA}?x=1`), 400],
      ["the page's own origin", await w.raw("POST", "/mcp", { ...good, Origin: w.origin }, list), 200],
      ["a charset", await w.raw("POST", "/mcp", { ...good, "Content-Type": "application/json; charset=utf-8" }, list), 200],
      ["the metadata", await w.raw("GET", METADATA), 200],
    ];
    for (const [what, answer, status] of cases) expect(answer.status, what).toBe(status);
    for (const [method, path, allow] of [["GET", "/mcp", "POST"], ["DELETE", "/mcp", "POST"], ["PUT", "/mcp", "POST"], ["POST", METADATA, "GET"]] as const) {
      const answer = await w.raw(method, path, good);
      expect([answer.status, answer.headers.allow], `${method} ${path}`).toEqual([405, allow]);
    }
    // Any other spelling is handled as before: the API's own checks and the pages.
    expect((await w.raw("POST", "/mcp/", good, list)).status).toBe(403);
    expect((await w.raw("POST", "/x/../mcp", good, list)).status).toBe(403);
    expect((await w.raw("GET", "/mcp/", good)).status).toBe(404);
  });

  it("answer 404 while sign-in is off, before the method, and a token from before does not count", async () => {
    const w = await world();
    const { token } = await w.granted();
    w.signIn.on = false;
    expect((await w.call(token, "tracks_list")).status).toBe(404);
    expect((await w.raw("GET", "/mcp")).status).toBe(404);
    expect((await w.raw("GET", METADATA)).status).toBe(404);
    // A foreign origin is refused before that.
    for (const [method, path] of [["POST", "/mcp"], ["GET", METADATA]] as const) expect((await w.raw(method, path, { Origin: "http://localhost:1" })).status, path).toBe(403);
    w.signIn.on = true;
    expect((await w.call(token, "tracks_list")).status).toBe(200);
  });

  it("answer 404 on a server built without the endpoint's services", async () => {
    const s = await serve({ config: JSON.stringify({ timeZone: "UTC", identity: { signIn: true } }) });
    expect((await fetch(`${s.origin}/mcp`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${s.origin}${METADATA}`)).status).toBe(404);
  });

  it("take a token only from the header, live, and of this page", async () => {
    const list = vi.fn(async () => []);
    const w = await world({ registry: { list } });
    const { token } = await w.granted();
    const old = await w.granted();
    await w.clients.revoke(old.id, w.origin, old.token);
    const elsewhere = await w.granted(BOTH, { origin: "https://mac.tail1234.ts.net" });
    const message = w.toolCall("tracks_list");
    const none = [await w.post(undefined, message), await w.post(undefined, { ...message, access_token: token }), await w.post(undefined, message, { Authorization: `Basic ${token}` })];
    for (const answer of none) expect([answer.status, answer.headers["www-authenticate"]]).toEqual([401, refused(w)]);
    const bad: Array<[string, string]> = [["unknown", "fake-test-token".padEnd(43, "x")], ["revoked", old.token], ["a page's session", w.session], ["another page's", elsewhere.token], ["a refresh token", (await w.granted()).refresh], ["empty", ""]];
    for (const [what, value] of bad) {
      const answer = await w.post(value, message);
      expect([answer.status, answer.headers["www-authenticate"]], what).toEqual([401, refused(w, "read records", "invalid_token")]);
      if (value !== "") expect(answer.text, what).not.toContain(value);
    }
    const inAddress = await w.post(undefined, message, {}, `/mcp?access_token=${token}`);
    expect([inAddress.status, inAddress.text.includes(token)]).toEqual([400, false]);
    expect((await w.post(token, message)).status).toBe(200);
    expect((await w.post(undefined, message, { Authorization: `bearer  ${token}` })).status).toBe(200);
    expect(list).toHaveBeenCalledTimes(2);
    w.clock.advance(HOUR);
    expect((await w.post(token, message)).headers["www-authenticate"]).toBe(refused(w, "read records", "invalid_token"));
    await writeFile(join(w.dir, "identity", "oauth.json"), "{");
    const unread = await w.post(token, message);
    expect([unread.status, unread.headers["www-authenticate"]]).toEqual([401, refused(w, "read records", "invalid_token")]);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("run again once the body is read", async () => {
    const w = await world();
    const message = w.toolCall("finding_add", FINDING);
    const cases: Array<[string, number, (id: string) => unknown]> = [
      ["revoked", 401, (id) => w.clients.remove(id)],
      ["expired", 401, () => w.clock.advance(HOUR)],
      ["sign-in off", 404, () => (w.signIn.on = false)],
    ];
    for (const [what, status, change] of cases) {
      const { id, token } = await w.granted();
      const sent = await halfSent(w, token, message);
      await change(id);
      const answer = await sent.finish();
      expect(answer.status, what).toBe(status);
      expect(answer.headers["www-authenticate"], what).toBe(status === 401 ? refused(w, "read records", "invalid_token") : undefined);
      vi.restoreAllMocks();
    }
    expect(await w.findings()).toEqual([]);
  });
});

describe("scopes", () => {
  it("counts no scope of the app: a token that holds answer lists, calls and is told as one without it", async () => {
    const w = await world();
    const { token } = await w.granted(["read", "answer"]);
    expect(await w.tools(token)).toEqual(READS);
    const answer = await w.call(token, "finding_add", FINDING);
    expect([answer.status, answer.headers["www-authenticate"]]).toEqual([403, refused(w, "read records", "insufficient_scope")]);
  });

  it("decide which tools a token lists and calls", async () => {
    const list = vi.fn(async () => []);
    const w = await world({ registry: { list } });
    const reader = await w.granted(["read"]);
    const recorder = await w.granted(["records"]);
    expect(await w.tools(reader.token)).toEqual(READS);
    expect(await w.tools(recorder.token)).toEqual(WRITES);
    for (const [token, tool, args] of [[reader.token, "finding_add", FINDING], [reader.token, "friction_add", { what: "slow" }], [recorder.token, "tracks_list", {}]] as const) {
      const answer = await w.call(token, tool, args);
      expect([answer.status, answer.headers["www-authenticate"]], tool).toEqual([403, refused(w, "read records", "insufficient_scope")]);
    }
    expect([list.mock.calls.length, await w.findings(), await w.friction()]).toEqual([0, [], ""]);
    const unknown = await w.call(reader.token, "no_such_tool");
    expect([unknown.status, unknown.body.result.isError]).toEqual([200, true]);
    expect(unknown.body.result.content[0].text).toContain("not found");
  });

  it("never give decision_withdraw, also to a client that shows forms", async () => {
    const get = vi.fn();
    const w = await world({ inbox: get });
    const { token } = await w.granted(BOTH);
    const start = await w.post(token, w.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: { elicitation: { form: {} } }, clientInfo: { name: "t", version: "0" } }));
    expect(start.status).toBe(200);
    expect(await w.tools(token)).toEqual([...READS, ...WRITES].sort());
    const called = await w.call(token, "decision_withdraw", { id: "d1", reason: "x" });
    expect([called.status, called.body.result.isError]).toEqual([200, true]);
    expect(called.body.result.content[0].text).toContain("not found");
    expect(get).not.toHaveBeenCalled();
  });
});

describe("the transport", () => {
  it("answers in JSON without a session, and has no newer protocol to offer", async () => {
    const w = await world();
    const { token } = await w.granted();
    const called = await w.call(token, "tracks_list");
    expect([called.status, called.headers["content-type"], called.headers["mcp-session-id"]]).toEqual([200, "application/json", undefined]);
    const notified = await w.post(token, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect([notified.status, notified.text, notified.headers["mcp-session-id"]]).toEqual([202, "", undefined]);
    const newer = await w.post(token, w.rpc("server/discover"), { "MCP-Protocol-Version": "2026-07-28" });
    expect([newer.status, newer.body.error.code, newer.headers["mcp-session-id"]]).toEqual([400, -32000, undefined]);
  });

  it("gives two requests with one id each their own answer", async () => {
    const both = gate();
    let waiting = 0;
    const w = await world({
      inbox: async () => {
        if (++waiting === 2) both.open();
        await both.opened;
        throw new Error("off");
      },
    });
    const one = await w.granted();
    const other = await w.granted();
    const [a, b] = await Promise.all([w.post(one.token, w.toolCall("decision_show", { id: "first" }, 7)), w.post(other.token, w.toolCall("decisions_list", { track: "o/r#1" }, 7))]);
    expect([a.body.id, b.body.id, errorOf(a).code, errorOf(b).code]).toEqual([7, 7, "internal", "internal"]);
    const wrong = await Promise.all(["not one", "nor two"].map((track) => w.post(one.token, w.toolCall("track_show", { track }, 7))));
    expect(wrong.map((r) => /not one|nor two/.exec(errorOf(r).message as string)?.[0])).toEqual(["not one", "nor two"]);
  });
});

describe("limits", () => {
  it("runs at most 16 requests of one client at once, and frees a place after an answer, an error and a call whose client left", async () => {
    let held = gate();
    let calls = 0;
    const w = await world({
      registry: {
        list: async () => {
          calls++;
          await held.opened;
          return [];
        },
      },
    });
    const one = await w.granted();
    const other = await w.granted();
    const message = JSON.stringify(w.toolCall("tracks_list"));
    const begin = () => {
      const { req, answer } = w.start("POST", "/mcp", w.headersOf(one.token));
      req.end(message);
      return { req, answer };
    };
    const running = Array.from({ length: 16 }, begin);
    await vi.waitFor(() => expect(calls).toBe(16));
    const full = await w.post(one.token, w.rpc("tools/list"));
    expect([full.status, full.headers["retry-after"]]).toEqual([429, "1"]);
    // Before the content type and the size, so that waiting bodies are limited too; after the token.
    const large = "x".repeat(64 * 1024 + 1);
    expect((await w.post(one.token, large, { "Content-Type": "text/plain" })).status).toBe(429);
    expect((await w.post("fake-test-token", large)).status).toBe(401);
    expect((await w.post(other.token, w.rpc("tools/list"))).status).toBe(200);
    const [left, ...rest] = running;
    left?.answer.catch(() => {});
    left?.req.destroy();
    await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    expect((await w.post(one.token, w.rpc("tools/list"))).status).toBe(429);
    held.open();
    for (const { answer } of rest) expect((await answer).status).toBe(200);
    // Errors give their places back too: more of them than there are places, and all fit again.
    for (let i = 0; i < 17; i++) expect((await w.post(one.token, "{")).status).toBe(400);
    held = gate();
    const again = Array.from({ length: 16 }, begin);
    await vi.waitFor(() => expect(calls).toBe(32));
    held.open();
    for (const { answer } of again) expect((await answer).status).toBe(200);
  });

  it("takes 30 writes of one client in an hour, both tools together", async () => {
    const w = await world();
    const { id, token } = await w.granted();
    const other = await w.granted();
    const write = (by: string, i: number) => (i % 2 === 0 ? w.call(by, "finding_add", { ...FINDING, what: `finding ${i}` }) : w.call(by, "friction_add", { what: `friction ${i}` }));
    await write(token, 0);
    w.clock.advance(10 * 60_000);
    for (let i = 1; i < 30; i++) expect((await write(token, i)).body.result.isError, String(i)).toBeUndefined();
    const before = [await w.findings(), await w.friction()];
    for (const i of [30, 31]) {
      const answer = await write(token, i);
      expect(errorOf(answer)).toMatchObject({ code: "rate_limited", retryable: true, message: expect.stringContaining("try again in 50 min") });
    }
    expect([await w.findings(), await w.friction()]).toEqual(before);
    expect((await w.call(token, "tracks_list")).body.result.isError).toBeUndefined();
    expect((await write(other.token, 32)).body.result.isError).toBeUndefined();
    w.clock.advance(50 * 60_000);
    const renewed = (await w.renew(id)).accessToken;
    expect((await write(renewed, 34)).body.result.isError).toBeUndefined();
    expect(errorOf(await write(renewed, 35)).code).toBe("rate_limited");
  });
});

describe("what a write records", () => {
  it("is the client's id, not the name it chose, and the same finding of two clients is one", async () => {
    const w = await world();
    const one = await w.granted();
    const other = await w.granted();
    for (const { token } of [one, other]) await w.call(token, "finding_add", FINDING);
    await w.call(one.token, "friction_add", { what: "slow start" });
    const findings = await w.findings();
    expect(findings).toHaveLength(1);
    expect(findings[0]?.seen.map((s: Json) => s.session)).toEqual([`mcp:${one.id}`, `mcp:${other.id}`]);
    const friction = await w.friction();
    expect(friction).toContain(`| mcp:${one.id} | slow start |`);
    for (const text of [JSON.stringify(findings), friction]) expect(text).not.toContain("Chosen name");
  });

  it("is kept, once, when the client goes, is revoked or expires or sign-in ends while it runs", async () => {
    const recorded: string[] = [];
    let step = { started: gate(), go: gate() };
    const addFinding: McpServices["addFinding"] = async ({ what }) => {
      const { started, go } = step;
      started.open();
      await go.opened;
      recorded.push(what);
      return { finding: { id: "K-1" } as never, repeat: false };
    };
    const w = await world({ addFinding });
    const cases: Array<[string, number | undefined, (id: string, req: ClientRequest) => unknown]> = [
      ["gone", undefined, (_id, req) => req.destroy()],
      ["revoked", 401, (id) => w.clients.remove(id)],
      ["expired", 401, () => w.clock.advance(HOUR)],
      ["sign-in off", 404, () => (w.signIn.on = false)],
    ];
    for (const [what, next, change] of cases) {
      step = { started: gate(), go: gate() };
      const { id, token } = await w.granted();
      const { req, answer } = w.start("POST", "/mcp", w.headersOf(token));
      const settled = answer.then((a) => a.body.result.structuredContent as Json, () => undefined);
      req.end(JSON.stringify(w.toolCall("finding_add", { ...FINDING, what })));
      await step.started.opened;
      await change(id, req);
      step.go.open();
      expect(await settled, what).toEqual(next === undefined ? undefined : { id: "K-1", repeat: false, state: "open" });
      await vi.waitFor(() => expect(recorded.filter((r) => r === what), what).toHaveLength(1));
      if (next !== undefined) expect((await w.call(token, "tracks_list")).status, what).toBe(next);
    }
    expect(recorded).toEqual(["gone", "revoked", "expired", "sign-in off"]);
  });
});

describe("errors", () => {
  it("tell nothing of a service's or the server's own error, the token or the body, in an answer or the log", async () => {
    const fails = async () => {
      throw new Error(SECRET);
    };
    const w = await world({ registry: { list: fails }, addFinding: fails });
    const { token } = await w.granted();
    const marked = { ...FINDING, what: "marker" };
    const answers = [await w.call(token, "tracks_list"), await w.call(token, "finding_add", marked)];
    for (const answer of answers) expect([answer.status, errorOf(answer).code]).toEqual([200, "internal"]);
    const throws = () => {
      throw new Error(SECRET);
    };
    const inside = Protocol.prototype as unknown as { _onrequest: () => void; _onnotification: () => void };
    vi.spyOn(inside, "_onrequest").mockImplementation(throws);
    vi.spyOn(inside, "_onnotification").mockImplementation(throws);
    const request = await w.call(token, "finding_add", marked);
    expect([request.status, request.body.error]).toEqual([500, "server_error"]);
    const notification = await w.post(token, { jsonrpc: "2.0", method: "notifications/initialized", params: { what: "marker" } });
    expect([notification.status, notification.body]).toEqual([400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }]);
    expect(w.log).toEqual(["An MCP request over HTTP failed."]);
    vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest").mockResolvedValueOnce(new Response(SECRET, { status: 400 }));
    const unreadable = await w.call(token, "finding_add", marked);
    expect([unreadable.status, unreadable.body.error]).toEqual([500, "server_error"]);
    expect(w.log).toEqual(["An MCP request over HTTP failed.", "An MCP request over HTTP failed."]);
    for (const text of [...answers.map((a) => a.text), request.text, notification.text, unreadable.text, ...w.log]) {
      for (const word of ["fake-test-secret", "/Users", "marker", token]) expect(text).not.toContain(word);
    }
  });
});
