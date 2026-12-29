import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { discoverAuthorizationServerMetadata, exchangeAuthorization, refreshAuthorization, registerClient, startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { describe, expect, it, vi } from "vitest";
import { signInConfig } from "../src/context.js";
import { Signer } from "../src/decisions/passkey.js";
import { IdentityStore } from "../src/identity/store.js";
import { API_ROUTES, OPEN_ROUTE_IDS } from "../src/web/api.js";
import { checkAccessToken } from "../src/web/oauth.js";
import { serve } from "./serve-inbox.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CALLBACK = "http://127.0.0.1:4567/callback";
const VERIFIER = "fake-test-verifier".padEnd(43, "x");
const s256 = (text: string) => createHash("sha256").update(text).digest("base64url");
const METADATA = "/.well-known/oauth-authorization-server";
const FORM = "application/x-www-form-urlencoded";
type Json = Record<string, any>;
type Changes = Record<string, string | undefined>;

/** The localhost page with sign-in on, its passkey registered and one browser signed in. */
async function world() {
  const log: string[] = [];
  const s = await serve({ mcp: {}, admin: true, config: JSON.stringify({ timeZone: "UTC", identity: { signIn: true } }), log: (line) => void log.push(line) });
  const key = new SoftAuthenticator(s.origin);
  const signer = new Signer({ passkeys: s.passkeys, clock: s.clock, origin: s.origin });
  await signer.register(key.register(await signer.registrationOptions()) as never);
  const passkey = await s.passkeys.read();
  if (passkey === undefined) throw new Error("no passkey");
  const signIn = async () => {
    const device = await s.identity.addDevice({ kind: "local-browser", label: "browser", credentialId: passkey.id, publicKey: passkey.publicKey });
    return (await s.identity.startSession(device.id, s.origin)).token;
  };
  let session = await signIn();
  const file = join(s.dir, "identity", "oauth.json");
  const resource = `${s.origin}/mcp`;

  /** A request as sent, with any Host, method and body, on a connection of its own: a kept one may be closed by `restart` just as the next request takes it. */
  const raw = (method: string, path: string, headers: Changes = {}, body?: string) =>
    new Promise<{ status: number; text: string; body: Json; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
      const all = { Host: `localhost:${s.server.port}`, ...headers };
      const sent = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) as Record<string, string>;
      const req = request({ host: "127.0.0.1", port: s.server.port, path, method, headers: sent, agent: false }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text, body: text.startsWith("{") ? (JSON.parse(text) as Json) : {}, headers: res.headers }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const form = (fields: Changes) => new URLSearchParams(Object.entries(fields).filter((e): e is [string, string] => e[1] !== undefined)).toString();
  const register = (metadata: unknown, headers: Changes = {}) => raw("POST", "/oauth/register", { "Content-Type": "application/json", ...headers }, typeof metadata === "string" ? metadata : JSON.stringify(metadata));
  const token = (fields: Changes) => raw("POST", "/oauth/token", { "Content-Type": FORM }, form(fields));
  const revoke = (fields: Changes) => raw("POST", "/oauth/revoke", { "Content-Type": FORM }, form(fields));
  /** One of the page's three routes, called by the signed-in browser. */
  const page = (path: "request" | "challenge" | "answer", body: unknown, bearer = session) => s.api(`/api/v1/oauth/${path}`, body, { Authorization: `Bearer ${bearer}` });
  /** A client that waits for approval; its id. */
  const client = async (metadata: Json = {}) => {
    const answer = await register({ client_name: "Test client", redirect_uris: [CALLBACK], ...metadata });
    expect(answer.status, answer.text).toBe(201);
    return answer.body.client_id as string;
  };
  const query = (id: string, changes: Changes = {}) =>
    form({ response_type: "code", client_id: id, redirect_uri: CALLBACK, code_challenge: s256(VERIFIER), code_challenge_method: "S256", state: "s 1/&", ...changes });
  const assertion = async (q: string) => {
    const options = await page("challenge", { query: q });
    expect(options.status, JSON.stringify(options.body)).toBe(200);
    return key.sign(options.body as { challenge: string });
  };
  const codeIn = (answer: { status: number; body: Json }) => {
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return new URL(answer.body.redirect as string).searchParams.get("code") ?? "";
  };
  /** Approves with a signature and answers the code. */
  const approve = async (q: string) => codeIn(await page("answer", { query: q, approve: true, assertion: await assertion(q) }));
  /** A code for a client approved already. */
  const again = async (q: string) => codeIn(await page("answer", { query: q, approve: true }));
  const exchange = (id: string, code: string, changes: Changes = {}) => token({ grant_type: "authorization_code", client_id: id, code, code_verifier: VERIFIER, redirect_uri: CALLBACK, resource, ...changes });
  const refresh = (id: string, refreshToken: string, changes: Changes = {}) => token({ grant_type: "refresh_token", client_id: id, refresh_token: refreshToken, ...changes });
  const checks = { identity: s.identity, signInConfig: signInConfig({ paths: { configFile: s.configFile }, clock: s.clock }) };
  const check = (accessToken: string, wanted = resource) => checkAccessToken(checks, accessToken, wanted);
  /** An approved client with its first tokens. */
  const granted = async (changes: Changes = {}) => {
    const id = await client();
    const code = await approve(query(id, changes));
    const answer = await exchange(id, code);
    expect(answer.status, answer.text).toBe(200);
    return { id, code, access: answer.body.access_token as string, refresh: answer.body.refresh_token as string };
  };
  const stored = async () => ((JSON.parse(await readFile(file, "utf8")) as Json).clients ?? []) as Json[];
  const setSignIn = async (on: boolean) => {
    await writeFile(s.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: on } }));
    s.clock.advance(5_000);
  };
  return {
    ...s, log, key, passkey, file, resource, raw, form, register, token, revoke, page, client, query, assertion, codeIn, approve, again, exchange, refresh, check, granted, stored, setSignIn,
    session: () => session,
    signInAgain: async () => void (session = await signIn()),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Runs `change` between an answer's own check of the client and the save. */
function beforeSave(w: World, change: () => Promise<unknown>) {
  const { clients } = w.identity;
  const confirm = clients.confirm.bind(clients);
  vi.spyOn(clients, "confirm").mockImplementationOnce(async (...args) => {
    await change();
    return confirm(...args);
  });
}

describe("the OAuth flow on the localhost page", () => {
  it("is completed by the MCP SDK's own client functions", async () => {
    const w = await world();
    const metadata = await discoverAuthorizationServerMetadata(w.origin);
    if (metadata === undefined) throw new Error("no metadata");
    const clientInformation = await registerClient(w.origin, { metadata, clientMetadata: { client_name: "SDK client", redirect_uris: [CALLBACK] } });
    const resource = new URL(w.resource);
    const { authorizationUrl, codeVerifier } = await startAuthorization(w.origin, { metadata, clientInformation, redirectUrl: CALLBACK, scope: "read records", state: "abc", resource });
    const query = authorizationUrl.search;
    const shown = await w.page("request", { query });
    expect(shown.body).toMatchObject({ client: { id: clientInformation.client_id, name: "SDK client", redirectUris: [CALLBACK] }, redirectUri: CALLBACK, redirectHost: "127.0.0.1:4567", loopback: true, scopes: ["read", "records"], needsSignature: true });
    const authorizationCode = await w.approve(query);
    const tokens = await exchangeAuthorization(w.origin, { metadata, clientInformation, authorizationCode, codeVerifier, redirectUri: CALLBACK, resource });
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read records" });
    const next = await refreshAuthorization(w.origin, { metadata, clientInformation, refreshToken: tokens.refresh_token ?? "", resource });
    expect(await w.check(next.access_token)).toEqual({ id: clientInformation.client_id, name: "SDK client", scopes: ["read", "records"], family: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it("answers its metadata", async () => {
    const w = await world();
    const o = w.origin;
    const answer = await w.raw("GET", METADATA);
    expect([answer.status, answer.body]).toEqual([200, {
      issuer: o,
      authorization_endpoint: `${o}/oauth/authorize`,
      token_endpoint: `${o}/oauth/token`,
      registration_endpoint: `${o}/oauth/register`,
      revocation_endpoint: `${o}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["read", "records"],
      authorization_response_iss_parameter_supported: true,
    }]);
    const page = await w.raw("GET", "/oauth/authorize?client_id=x");
    expect([page.status, page.headers["content-type"]]).toEqual([200, "text/html; charset=utf-8"]);
  });

  it("is closed while sign-in is off, writes nothing, and keeps what was granted", async () => {
    const w = await world();
    const { id, access, refresh } = await w.granted();
    await w.setSignIn(false);
    const before = await readFile(w.file, "utf8");
    const answers = [await w.raw("GET", METADATA), await w.register({ redirect_uris: [CALLBACK] }), await w.refresh(id, refresh), await w.revoke({ client_id: id, token: access }), await w.register("{")];
    expect(answers.map((a) => a.status)).toEqual([404, 404, 404, 404, 404]);
    for (const [path, body] of [["request", {}], ["challenge", {}], ["answer", { approve: true }], ["answer", { approve: false }]] as const) {
      expect((await w.page(path, { query: w.query(id), ...body })).status, path).toBe(409);
    }
    expect(await w.check(access)).toBeUndefined();
    expect(await readFile(w.file, "utf8")).toBe(before);
    await w.setSignIn(true);
    expect(await w.check(access)).toMatchObject({ id });
  });
});

describe("the checks on the endpoints a client calls", () => {
  it("need no X-Klyro, and refuse another origin and the loopback addresses", async () => {
    const w = await world();
    const cases = [["GET", METADATA], ["POST", "/oauth/register"], ["POST", "/oauth/token"], ["POST", "/oauth/revoke"]] as const;
    for (const [method, path] of cases) {
      const foreign = await w.raw(method, path, { Origin: "http://localhost:1" });
      const numeric = await w.raw(method, path, { Host: `127.0.0.1:${w.server.port}` });
      const six = await w.raw(method, path, { Host: `[::1]:${w.server.port}` });
      const own = await w.raw(method, path, { Origin: w.origin });
      expect([foreign.status, numeric.status, six.status], path).toEqual([403, 421, 421]);
      expect(own.status, path).toBe(method === "GET" ? 200 : 415);
      for (const { headers } of [foreign, numeric, own]) {
        expect(Object.keys(headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
        expect(headers["cache-control"]).toBe("no-store");
      }
    }
  });

  it("answer each error with its status and code, and nothing the client sent", async () => {
    const w = await world();
    const json = { "Content-Type": "application/json" };
    const urlencoded = { "Content-Type": FORM };
    const cases: Array<[string, Awaited<ReturnType<World["raw"]>>, number, string]> = [
      ["a query", await w.raw("POST", "/oauth/token?marker=1", urlencoded, "grant_type=refresh_token"), 400, "invalid_request"],
      ["a repeated parameter", await w.raw("POST", "/oauth/token", urlencoded, "grant_type=marker&grant_type=marker"), 400, "invalid_request"],
      ["a missing parameter", await w.token({ grant_type: "refresh_token", client_id: "marker" }), 400, "invalid_request"],
      ["an empty parameter", await w.token({ grant_type: "refresh_token", client_id: "marker", refresh_token: "" }), 400, "invalid_request"],
      ["a missing token", await w.revoke({ client_id: "marker" }), 400, "invalid_request"],
      ["another content type", await w.raw("POST", "/oauth/token", json, "{}"), 415, "invalid_request"],
      ["another content type at registration", await w.raw("POST", "/oauth/register", urlencoded, "a=marker"), 415, "invalid_request"],
      ["a larger body", await w.raw("POST", "/oauth/register", json, JSON.stringify({ a: "marker".repeat(3000) })), 413, "invalid_request"],
      ["another grant", await w.token({ grant_type: "marker", client_id: "marker" }), 400, "unsupported_grant_type"],
      ["an unknown client", await w.refresh("marker", "marker"), 401, "invalid_client"],
      ["an unknown client's code", await w.exchange("marker", "marker"), 401, "invalid_client"],
      ["an unknown client's revocation", await w.revoke({ client_id: "marker", token: "marker" }), 401, "invalid_client"],
      ["a body that is not JSON", await w.register("marker"), 400, "invalid_client_metadata"],
      ["a body that is not an object", await w.register("[]"), 400, "invalid_client_metadata"],
    ];
    for (const [what, answer, status, error] of cases) {
      expect([answer.status, answer.body.error], what).toEqual([status, error]);
      expect(Object.keys(answer.body), what).toEqual(["error", "error_description"]);
      expect(answer.text, what).not.toContain("marker");
    }
    for (const [method, path, allow] of [["POST", METADATA, "GET"], ["GET", "/oauth/register", "POST"], ["PUT", "/oauth/token", "POST"], ["OPTIONS", "/oauth/revoke", "POST"]] as const) {
      const answer = await w.raw(method, path);
      expect([answer.status, answer.body.error, answer.headers.allow], path).toEqual([405, "invalid_request", allow]);
    }
  });

  it("take a content type with a charset, an unknown parameter and an empty one", async () => {
    const w = await world();
    const { id, refresh } = await w.granted();
    const body = w.form({ grant_type: "refresh_token", client_id: id, refresh_token: refresh, scope: "", resource: "", other: "1" });
    expect((await w.raw("POST", "/oauth/token", { "Content-Type": `${FORM}; charset=UTF-8` }, body)).status).toBe(200);
    expect((await w.register({ redirect_uris: [CALLBACK] }, { "Content-Type": "application/json; charset=utf-8" })).status).toBe(201);
  });
});

describe("registration", () => {
  it("takes and refuses redirect URIs", async () => {
    const w = await world();
    const port = w.server.port;
    const taken = [
      "https://app.example/cb", "https://app.example:8443/cb?x=1", "http://localhost:4567/cb", "http://localhost/cb", "http://127.0.0.1:1/", "http://[::1]:4567/cb", `https://app.example/${"a".repeat(500 - 20)}`,
    ];
    const refused = [
      "", "cb", "/cb", "myapp://cb", "javascript:alert(1)", "ftp://localhost/cb", "http://app.example/cb", "http://127.0.0.2/cb", "http://127.1:4567/cb", "http://LOCALHOST:4567/cb", "http://localhost.:4567/cb", "http://sub.localhost:4567/cb",
      "https://app.example/cb#x", "https://app.example/cb#", "https://app.example/a b", "https://app.example/\u00e9", "https://app.example\\@evil.example/", "https://u@app.example/cb", "https://u:p@app.example/cb", "http://localhost:4567@evil.example/cb",
      "https://app.example/a/../cb", "https://app.example/./cb", "https://app.example/%2e%2E/cb", "https://app.example/a/..", "https:///cb", "https://app.example:99999/cb", "https://app.example:x/cb", "http://localhost:/cb", `https://app.example/${"a".repeat(481)}`,
      `http://localhost:${port}/cb`, `http://127.0.0.1:${port}/cb`, `http://[::1]:${port}/`, `http://localhost:0${port}/cb`, `https://localhost:${port}/cb`,
    ];
    expect(taken.at(-1)).toHaveLength(500);
    expect(refused.find((u) => u.length > 100)).toHaveLength(501);
    for (const uri of taken) {
      const answer = await w.register({ redirect_uris: [uri] });
      expect([answer.status, answer.body.redirect_uris], uri).toEqual([201, [uri]]);
    }
    for (const uri of [...refused, 7, null]) {
      const answer = await w.register({ redirect_uris: [CALLBACK, uri] });
      expect([answer.status, answer.body.error], String(uri)).toEqual([400, "invalid_redirect_uri"]);
    }
    for (const metadata of [{}, { redirect_uris: [] }, { redirect_uris: CALLBACK }, { redirect_uris: Array(6).fill(CALLBACK) }, { redirect_uris: [CALLBACK], grant_types: ["refresh_token"] }, { redirect_uris: [CALLBACK], response_types: ["token"] }, { redirect_uris: [CALLBACK], client_name: 7 }]) {
      const answer = await w.register(metadata);
      expect([answer.status, answer.body.error], JSON.stringify(metadata)).toEqual([400, "invalid_client_metadata"]);
    }
    expect(await w.stored()).toHaveLength(taken.length);
  });

  it("refuses the mobile app's address on this page, which the app never reaches", async () => {
    const w = await world();
    for (const redirect_uris of [["sh.klyro.app:/oauth/callback"], ["sh.klyro.app:/oauth/callback", CALLBACK]]) {
      const answer = await w.register({ redirect_uris });
      expect([answer.status, answer.body.error]).toEqual([400, "invalid_redirect_uri"]);
    }
    // Nor does one stored for this page get a request read, or a token of its own resource read the API.
    const client = await w.identity.clients.register({ origin: w.origin, redirectUris: ["sh.klyro.app:/oauth/callback"] });
    if ("retryAfter" in client) throw new Error("no place for a client");
    expect((await w.page("request", { query: w.query(client.id, { redirect_uri: "sh.klyro.app:/oauth/callback" }) })).status).toBe(400);
    await w.identity.clients.confirm(client, { credentialId: w.passkey.id, registered: async () => true, scopes: ["read"] });
    const tokens = await w.identity.clients.startFamily(client.id, w.origin, { family: "fake-test-family", resource: `${w.origin}/api/v1`, scopes: ["read"] });
    expect((await w.api("/api/v1/now", undefined, { Authorization: `Bearer ${tokens?.accessToken}` })).status).toBe(401);
  });

  it("makes a public client with a cut name, and stores no secret, link or unknown field", async () => {
    const w = await world();
    const answer = await w.register({
      redirect_uris: [CALLBACK], client_name: "\u{1f41d}".repeat(90), token_endpoint_auth_method: "client_secret_basic", grant_types: ["authorization_code"], response_types: ["code"], logo_uri: "https://app.example/logo.png", other: "marker",
    });
    expect(answer.body).toEqual({
      client_id: expect.any(String), client_id_issued_at: Math.floor(w.clock.now() / 1000), client_name: "\u{1f41d}".repeat(80), redirect_uris: [CALLBACK],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
    });
    const text = await readFile(w.file, "utf8");
    for (const word of ["secret", "logo", "marker"]) expect(text).not.toContain(word);
  });

  it("reads a client with a lastSeenAt like one without, and writes none for a check alone", async () => {
    const w = await world();
    const { id, access } = await w.granted();
    expect(await readFile(w.file, "utf8")).not.toContain("lastSeenAt");
    const clients = await w.stored();
    await writeFile(w.file, JSON.stringify({ version: 1, clients: clients.map((c) => ({ ...c, lastSeenAt: new Date(w.clock.now()).toISOString() })) }));
    expect(await w.check(access)).toMatchObject({ id });
    expect((await w.page("request", { query: w.query(id) })).body).toMatchObject({ needsSignature: false });
  });

  it("keeps 20 waiting clients per origin, each for 24 hours, and gives a place away only after 10 minutes", async () => {
    const w = await world();
    const { id } = await w.granted();
    const first = await w.client();
    w.clock.advance(MINUTE);
    for (let i = 1; i < 20; i++) await w.client();
    const full = await w.register({ redirect_uris: [CALLBACK] });
    expect([full.status, full.body.error, full.headers["retry-after"]]).toEqual([429, "temporarily_unavailable", "540"]);
    expect(await w.identity.clients.register({ origin: "https://mac.tail1234.ts.net", redirectUris: [CALLBACK] })).toHaveProperty("id");
    w.clock.advance(9 * MINUTE);
    const late = await w.client();
    expect((await w.page("request", { query: w.query(first) })).status).toBe(400);
    expect((await w.page("request", { query: w.query(id) })).status).toBe(200);
    w.clock.advance(DAY);
    await w.signInAgain();
    expect((await w.page("request", { query: w.query(late) })).status).toBe(400);
    expect((await w.page("request", { query: w.query(id) })).status).toBe(200);
    const kept = await w.client();
    expect((await w.stored()).map((c) => c.id)).toEqual([id, kept]);
  });

  it("approves at most 20 clients", async () => {
    const w = await world();
    for (let i = 0; i < 20; i++) await w.approve(w.query(await w.client()));
    const query = w.query(await w.client());
    const answer = await w.page("answer", { query, approve: true, assertion: await w.assertion(query) });
    expect([answer.status, answer.body.error]).toEqual([409, expect.stringContaining("klyro identity clients revoke")]);
    expect((await w.stored()).filter((c) => c.approval !== undefined)).toHaveLength(20);
  });
});

describe("when a client was last seen", () => {
  const useOf = (w: World, access: string) => w.raw("POST", "/mcp", { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${access}` }, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  const seen = async (w: World) => (await w.stored())[0]?.lastSeenAt as string | undefined;
  /** Keeps the store's lock until the returned function is called. */
  const hold = async (w: World, id: string) => {
    const client = await w.identity.clients.find(id, w.origin);
    if (client === undefined) throw new Error("no such client");
    let release = () => {};
    const released = new Promise<boolean>((resolve) => (release = () => resolve(true)));
    let held = () => {};
    const holding = new Promise<void>((resolve) => (held = resolve));
    const done = w.identity.clients.confirm(client, { credentialId: w.passkey.id, registered: () => (held(), released) });
    await holding;
    return async () => {
      release();
      await done;
      await w.identity.clients.idle();
    };
  };

  it("is written when the MCP endpoint accepts its token, at most once a minute", async () => {
    const w = await world();
    const { access } = await w.granted();
    const start = w.clock.now();
    const times = [];
    for (const wait of [0, 59_000, 1_000, 59_999]) {
      w.clock.advance(wait);
      expect((await useOf(w, access)).status).toBe(200);
      await w.identity.clients.idle();
      times.push(await seen(w));
    }
    expect(times).toEqual([start, start, start + MINUTE, start + MINUTE].map((at) => new Date(at).toISOString()));
    w.clock.advance(HOUR);
    expect((await useOf(w, access)).status).toBe(401);
    await w.identity.clients.idle();
    expect(await seen(w)).toBe(new Date(start + MINUTE).toISOString());
  });

  it("holds up no call while the store is locked, and waits as one write", async () => {
    const w = await world();
    const { id, access } = await w.granted();
    const release = await hold(w, id);
    const change = vi.spyOn(w.identity.clients as unknown as { change: () => Promise<unknown> }, "change");
    for (let i = 0; i < 10; i++) expect((await useOf(w, access)).status).toBe(200);
    expect(change).toHaveBeenCalledTimes(1);
    expect(await seen(w)).toBeUndefined();
    await release();
    expect(await seen(w)).toBe(new Date(w.clock.now()).toISOString());
  });

  it("brings no client back that was removed while the write waited", async () => {
    const w = await world();
    const { id, access } = await w.granted();
    const release = await hold(w, id);
    // Waits in front of the time's own write.
    const removed = w.identity.clients.clear();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await useOf(w, access)).status).toBe(200);
    await release();
    await removed;
    expect(await w.stored()).toEqual([]);
  });

  it("changes no answer when it cannot be written, and is tried again", async () => {
    const w = await world();
    const { access } = await w.granted();
    const write = vi.spyOn(w.identity.clients as unknown as { write: () => Promise<void> }, "write").mockRejectedValueOnce(new Error("disk full"));
    expect((await useOf(w, access)).status).toBe(200);
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    await w.identity.clients.idle();
    expect(await seen(w)).toBeUndefined();
    expect((await useOf(w, access)).status).toBe(200);
    await w.identity.clients.idle();
    expect(await seen(w)).toBeDefined();
    expect(w.log).toEqual([]);
  });
});

describe("reading an authorization request", () => {
  it("matches a redirect URI only exactly, but for the port on a loopback host", async () => {
    const w = await world();
    const registered = "http://localhost:4567/a%2Fb?x=1";
    const id = await w.client({ redirect_uris: [registered] });
    expect((await w.page("request", { query: w.query(id, { redirect_uri: registered }) })).body).toMatchObject({ redirectUri: registered, redirectHost: "localhost:4567", loopback: true });
    for (const [uri, host] of [["http://localhost:4568/a%2Fb?x=1", "localhost:4568"], ["http://localhost/a%2Fb?x=1", "localhost"]]) {
      expect((await w.page("request", { query: w.query(id, { redirect_uri: uri }) })).body, uri).toMatchObject({ redirectUri: uri, redirectHost: host, client: { redirectUris: [registered] } });
    }
    for (const host of ["127.0.0.1", "[::1]"]) {
      const other = await w.client({ redirect_uris: [`http://${host}/cb`] });
      expect((await w.page("request", { query: w.query(other, { redirect_uri: `http://${host}:4568/cb` }) })).status, host).toBe(200);
      expect((await w.page("request", { query: w.query(other, { redirect_uri: "http://localhost:4568/cb" }) })).status, host).toBe(400);
    }
    const web = await w.client({ redirect_uris: ["https://app.example/cb", "https://localhost:4567/cb"] });
    for (const uri of ["https://app.example:8443/cb", "https://app.example:443/cb", "https://localhost:4568/cb", "https://localhost/cb", "http://localhost:4567/cb"]) {
      expect((await w.page("request", { query: w.query(web, { redirect_uri: uri }) })).status, uri).toBe(400);
    }
    for (const uri of [
      "http://localhost:4568/a%2Fb", "http://localhost:4568/other?x=1", "http://localhost:99999/a%2Fb?x=1", "http://localhost:4567/a%2fb?x=1", "http://localhost:4567/a/b?x=1", "http://localhost:4567/%61%2Fb?x=1", "http://localhost:4567/a%2Fb", "http://localhost:4567/a%2Fb?x=2",
      "http://127.0.0.1:4567/a%2Fb?x=1", "https://localhost:4567/a%2Fb?x=1", "http://localhost:4567@evil.example/a%2Fb?x=1", "http://localhost:4567/c/../a%2Fb?x=1", `${registered}#x`, `http://localhost:${w.server.port}/a%2Fb?x=1`, undefined,
    ]) {
      const answer = await w.page("request", { query: w.query(id, { redirect_uri: uri }) });
      expect([answer.status, Object.keys(answer.body)], String(uri)).toEqual([400, ["error"]]);
    }
  });

  it("refuses every other bad request with 400 and no redirect, on each of the three routes", async () => {
    const w = await world();
    const id = await w.client();
    const bad: Array<[string, string]> = [
      ["unknown client", w.query("nobody")],
      ["no client", w.query(id, { client_id: undefined })],
      ["another response type", w.query(id, { response_type: "token" })],
      ["no challenge", w.query(id, { code_challenge: undefined })],
      ["a short challenge", w.query(id, { code_challenge: "a".repeat(42) })],
      ["a long challenge", w.query(id, { code_challenge: "a".repeat(44) })],
      ["a challenge with another character", w.query(id, { code_challenge: `${"a".repeat(42)}+` })],
      ["the plain method", w.query(id, { code_challenge_method: "plain" })],
      ["no method", w.query(id, { code_challenge_method: undefined })],
      ["a repeated parameter", `${w.query(id)}&state=again`],
      ["a long state", w.query(id, { state: "s".repeat(2001) })],
      ["a state that does not decode", `${w.query(id, { state: undefined })}&state=%FF`],
      ["another resource", w.query(id, { resource: `${w.origin}/api/v1` })],
      ["no scope a client can have", w.query(id, { scope: "admin act" })],
      ["only the scope of the app", w.query(id, { scope: "answer" })],
    ];
    for (const [what, query] of bad) {
      for (const [path, body] of [["request", { query }], ["challenge", { query }], ["answer", { query, approve: false }]] as const) {
        const answer = await w.page(path, body);
        expect([answer.status, Object.keys(answer.body)], `${what}: ${path}`).toEqual([400, ["error"]]);
      }
    }
    expect((await w.page("request", { query: "a".repeat(8001) })).status).toBe(400);
    for (const [changes, scopes] of [[{ resource: w.resource }, ["read", "records"]], [{ scope: "records admin" }, ["records"]], [{ scope: "read answer" }, ["read"]], [{ scope: "", state: undefined }, ["read", "records"]]] as const) {
      expect((await w.page("request", { query: w.query(id, changes) })).body.scopes).toEqual(scopes);
    }
  });

  it("says that a redirect stays on this machine only for a loopback host", async () => {
    const w = await world();
    for (const [uri, loopback] of [
      ["http://127.0.0.1:4567/cb", true], ["http://[::1]:4567/cb", true], ["https://127.0.0.2/cb", true], ["https://app.localhost/cb", true],
      ["https://127.app.example/cb", false], ["https://127.0.0.1.app.example/cb", false], ["https://localhost.app.example/cb", false], ["https://app.example/cb", false],
    ] as const) {
      const id = await w.client({ redirect_uris: [uri] });
      expect((await w.page("request", { query: w.query(id, { redirect_uri: uri }) })).body, uri).toMatchObject({ redirectHost: new URL(uri).host, loopback });
    }
  });

  it("escapes the name a client chose, and says when it gave none", async () => {
    const w = await world();
    const named = await w.client({ client_name: "a\u001b[2J\u202eb" });
    expect((await w.page("request", { query: w.query(named) })).body.client).toMatchObject({ name: "a\\u001b[2J\\u202eb" });
    const nameless = await w.client({ client_name: undefined });
    expect((await w.page("request", { query: w.query(nameless) })).body.client).not.toHaveProperty("name");
  });
});

describe("approval", () => {
  it("of a new client takes only a signature over exactly this client and request", async () => {
    const w = await world();
    const other = "http://127.0.0.1:4567/other";
    const id = await w.client({ redirect_uris: [CALLBACK, other] });
    const query = w.query(id);
    const auth = { Authorization: `Bearer ${w.session()}` };
    const change = { kind: "config", key: "maxWorkingSessions", value: "3" };
    const used = await w.assertion(w.query(await w.client()));
    const settings = w.key.sign((await w.api("/api/v1/admin/sign", { action: change }, auth)).body as { challenge: string });
    const signIn = w.key.sign((await w.api("/api/v1/signin/options", {})).body as { challenge: string });
    const wrong: Array<[string, unknown]> = [
      ["none", undefined],
      ["another client", used],
      ["the same one again", used],
      ["other scopes", await w.assertion(w.query(id, { scope: "read" }))],
      ["another redirect URI", await w.assertion(w.query(id, { redirect_uri: other }))],
      ["another loopback port", await w.assertion(w.query(id, { redirect_uri: "http://127.0.0.1:4568/callback" }))],
      ["another challenge", await w.assertion(w.query(id, { code_challenge: s256("other") }))],
      ["another state", await w.assertion(w.query(id, { state: "other" }))],
      ["a sign-in", signIn],
      ["a settings change", settings],
      ["nothing readable", {}],
    ];
    for (const [what, assertion] of wrong) {
      const answer = await w.page("answer", { query, approve: true, ...(assertion === undefined ? {} : { assertion }) });
      expect([answer.status, Object.keys(answer.body)], what).toEqual([403, ["error"]]);
      expect((await w.stored()).filter((c) => c.approval !== undefined), what).toEqual([]);
    }
    expect((await w.api("/api/v1/signin", { assertion: await w.assertion(query) })).status).toBe(403);
    expect((await w.api("/api/v1/admin/config", { key: change.key, value: change.value, assertion: await w.assertion(query) }, auth)).status).toBe(403);
    const slow = await w.assertion(query);
    w.clock.advance(2 * MINUTE);
    expect((await w.page("answer", { query, approve: true, assertion: slow })).status).toBe(403);
    expect((await w.stored()).filter((c) => c.approval !== undefined)).toEqual([]);
  });

  it("answers iss and state with a code and after Deny, and keeps the redirect URI's own query", async () => {
    const w = await world();
    const uri = "https://app.example/cb?x=1";
    const id = await w.client({ redirect_uris: [uri] });
    const query = w.query(id, { redirect_uri: uri });
    const denied = await w.page("answer", { query, approve: false });
    expect(denied.body.redirect).toBe(`${uri}&error=access_denied&state=s%201%2F%26&iss=${encodeURIComponent(w.origin)}`);
    expect((await w.stored())[0]).not.toHaveProperty("approval");
    const approved = await w.page("answer", { query, approve: true, assertion: await w.assertion(query) });
    const { searchParams } = new URL(approved.body.redirect as string);
    expect(Object.fromEntries(searchParams)).toEqual({ x: "1", code: expect.stringMatching(/^[\w-]{43}$/), state: "s 1/&", iss: w.origin });
    const stateless = await w.page("answer", { query: w.query(id, { redirect_uri: uri, state: undefined }), approve: true });
    expect(new URL(stateless.body.redirect as string).searchParams.has("state")).toBe(false);
  });

  it("once given needs a session and no signature, and gives no code when the session ends meanwhile", async () => {
    const w = await world();
    const id = await w.client();
    const query = w.query(id);
    await w.approve(query);
    expect(await w.again(query)).not.toBe("");
    expect((await w.page("challenge", { query })).status).toBe(409);
    for (const bearer of ["", "fake-test-token".padEnd(43, "x")]) expect((await w.page("answer", { query, approve: true }, bearer)).status).toBe(401);
    beforeSave(w, () => w.identity.endSession(w.session()));
    const ended = await w.page("answer", { query, approve: true });
    expect([ended.status, Object.keys(ended.body)]).toEqual([401, ["error"]]);
  });

  it("for read does not cover records", async () => {
    const w = await world();
    const id = await w.client();
    await w.approve(w.query(id, { scope: "read" }));
    const wider = w.query(id, { scope: "read records" });
    const answer = await w.page("answer", { query: wider, approve: true });
    expect([answer.status, Object.keys(answer.body)]).toEqual([403, ["error"]]);
    expect((await w.stored())[0]?.approval).toEqual({ at: expect.any(String), scopes: ["read"], credentialId: w.passkey.id });
    expect((await w.page("request", { query: wider })).body.needsSignature).toBe(true);
  });

  it("is shown with the scopes the client holds already beside those it asks for", async () => {
    const w = await world();
    const scopes = async (id: string, scope: string) => {
      const { body } = await w.page("request", { query: w.query(id, { scope }) });
      return [(body.client as Json).scopes, body.scopes, body.needsSignature];
    };
    const id = await w.client();
    expect(await scopes(id, "read records")).toEqual([[], ["read", "records"], true]);
    await w.approve(w.query(id, { scope: "read" }));
    expect(await scopes(id, "read records")).toEqual([["read"], ["read", "records"], true]);
    await w.approve(w.query(id, { scope: "read records" }));
    expect(await scopes(id, "read")).toEqual([["read", "records"], ["read"], false]);
  });

  it("is refused when the owner's sign-in, the client or the passkey goes between the challenge and the save", async () => {
    const outside = (w: World) => new IdentityStore(w.dir, w.clock);
    const approved = async (w: World) => (await w.stored()).filter((c) => c.approval !== undefined);
    // Between the challenge and the answer.
    for (const [change, status] of [
      [(w: World) => outside(w).reset(), 401],
      [async (w: World) => (await w.passkeys.remove(), await outside(w).removeForCredential(w.passkey.id)), 401],
      [(w: World) => outside(w).clients.clear(), 400],
    ] as const) {
      const w = await world();
      const query = w.query(await w.client());
      const assertion = await w.assertion(query);
      await change(w);
      const answer = await w.page("answer", { query, approve: true, assertion });
      expect([answer.status, Object.keys(answer.body)]).toEqual([status, ["error"]]);
    }
    // Between the answer's own check and the save.
    const rename = async (w: World) => writeFile(w.file, JSON.stringify({ version: 1, clients: (await w.stored()).map((c) => ({ ...c, name: "Renamed" })) }));
    for (const [change, status] of [
      [(w: World) => outside(w).clients.clear(), 409],
      [rename, 409],
      [(w: World) => w.passkeys.remove(), 403],
    ] as const) {
      const w = await world();
      const query = w.query(await w.client());
      const assertion = await w.assertion(query);
      beforeSave(w, () => Promise.resolve(change(w)));
      const answer = await w.page("answer", { query, approve: true, assertion });
      expect([answer.status, Object.keys(answer.body)]).toEqual([status, ["error"]]);
      expect(await approved(w)).toEqual([]);
    }
  });

  it("gives one code for one signature sent twice at once", async () => {
    const w = await world();
    const query = w.query(await w.client());
    const assertion = await w.assertion(query);
    const answers = await Promise.all([1, 2].map(() => w.page("answer", { query, approve: true, assertion })));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 403]);
  });
});

describe("a code", () => {
  it("goes to the request's own loopback port, and is exchanged only for that address", async () => {
    const w = await world();
    const id = await w.client();
    const asked = CALLBACK.replace("4567", "4568");
    const query = w.query(id, { redirect_uri: asked });
    const answer = await w.page("answer", { query, approve: true, assertion: await w.assertion(query) });
    expect((answer.body.redirect as string).startsWith(`${asked}?code=`)).toBe(true);
    expect((await w.exchange(id, w.codeIn(answer))).body.error).toBe("invalid_grant");
    expect((await w.exchange(id, await w.again(query), { redirect_uri: asked })).status).toBe(200);
  });

  it("counts once, for its client, verifier, redirect URI and resource, for 60 seconds, and not after a restart", async () => {
    const w = await world();
    const id = await w.client();
    const other = await w.client();
    const query = w.query(id);
    await w.approve(query);
    await w.approve(w.query(other));
    for (const [what, client, changes, error] of [
      ["verifier", id, { code_verifier: "another-verifier".padEnd(43, "x") }, "invalid_grant"],
      ["short verifier", id, { code_verifier: "x".repeat(42) }, "invalid_grant"],
      ["verifier with another character", id, { code_verifier: "+".repeat(43) }, "invalid_grant"],
      ["client", other, {}, "invalid_grant"],
      ["redirect URI", id, { redirect_uri: "http://127.0.0.1:4567/other" }, "invalid_grant"],
      ["resource", id, { resource: `${w.origin}/api/v1` }, "invalid_target"],
    ] as const) {
      const code = await w.again(query);
      const wrong = await w.exchange(client, code, changes);
      expect([wrong.status, wrong.body.error], what).toEqual([400, error]);
      expect((await w.exchange(id, code)).body.error, what).toBe("invalid_grant");
    }
    for (const verifier of ["y".repeat(42), "y".repeat(129), `${"y".repeat(42)}!`]) {
      const code = await w.again(w.query(id, { code_challenge: s256(verifier) }));
      expect((await w.exchange(id, code, { code_verifier: verifier })).body.error).toBe("invalid_grant");
    }
    const late = await w.again(query);
    w.clock.advance(MINUTE);
    expect((await w.exchange(id, late)).body.error).toBe("invalid_grant");
    const inTime = await w.again(query);
    w.clock.advance(MINUTE - 1);
    expect((await w.exchange(id, inTime, { redirect_uri: undefined, resource: undefined })).status).toBe(200);
    const lost = await w.again(query);
    await w.restart();
    expect((await w.exchange(id, lost)).body.error).toBe("invalid_grant");
  });

  it("used twice at once gives at most one answer with tokens, and those no longer count", async () => {
    const w = await world();
    const id = await w.client();
    const code = await w.approve(w.query(id));
    const answers = await Promise.all([w.exchange(id, code), w.exchange(id, code)]);
    const tokens = answers.filter((a) => a.status === 200);
    expect(tokens).toHaveLength(1);
    expect(answers.find((a) => a.status !== 200)?.body.error).toBe("invalid_grant");
    expect(await w.check(tokens[0]?.body.access_token as string)).toBeUndefined();
    expect((await w.refresh(id, tokens[0]?.body.refresh_token as string)).body.error).toBe("invalid_grant");
  });

  it("replaces the earlier family only when it is exchanged, and what the earlier one left ends nothing", async () => {
    const w = await world();
    const first = await w.granted();
    const code = await w.again(w.query(first.id));
    expect(await w.check(first.access)).toBeDefined();
    const second = (await w.exchange(first.id, code)).body;
    expect(await w.check(first.access)).toBeUndefined();
    expect((await w.refresh(first.id, first.refresh)).body.error).toBe("invalid_grant");
    expect((await w.exchange(first.id, first.code)).body.error).toBe("invalid_grant");
    expect(await w.check(second.access_token)).toBeDefined();
    w.clock.advance(HOUR - 1);
    expect((await w.exchange(first.id, code)).body.error).toBe("invalid_grant");
    expect((await w.refresh(first.id, second.refresh_token)).body.error).toBe("invalid_grant");
  });

  it("and a refresh give no tokens once the client is removed", async () => {
    const w = await world();
    const id = await w.client();
    const code = await w.approve(w.query(id));
    await new IdentityStore(w.dir, w.clock).removeForCredential(w.passkey.id);
    const gone = await w.exchange(id, code);
    expect([gone.status, gone.body.error]).toEqual([401, "invalid_client"]);
    const v = await world();
    const { id: other, refresh } = await v.granted();
    await new IdentityStore(v.dir, v.clock).removeForCredential(v.passkey.id);
    const refused = await v.refresh(other, refresh);
    expect([refused.status, refused.body.error]).toEqual([401, "invalid_client"]);
    const waiting = await v.refresh(await v.client(), refresh);
    expect([waiting.status, waiting.body.error]).toEqual([401, "invalid_client"]);
  });
});

describe("tokens", () => {
  it("end in time, count for one resource, and only the two newest access tokens count", async () => {
    const w = await world();
    const { id, access, refresh } = await w.granted();
    expect(await w.check(access, `${w.origin}/api/v1`)).toBeUndefined();
    expect(await w.check(refresh)).toBeUndefined();
    const second = (await w.refresh(id, refresh)).body;
    expect(await w.check(access)).toBeDefined();
    const third = (await w.refresh(id, second.refresh_token)).body;
    expect(await w.check(access)).toBeUndefined();
    expect(await w.check(second.access_token)).toBeDefined();
    w.clock.advance(HOUR - 1);
    expect(await w.check(third.access_token)).toBeDefined();
    w.clock.advance(1);
    expect(await w.check(third.access_token)).toBeUndefined();
    w.clock.advance(30 * DAY - HOUR - 1);
    const fourth = await w.refresh(id, third.refresh_token);
    expect(fourth.status).toBe(200);
    w.clock.advance(30 * DAY);
    expect((await w.refresh(id, fourth.body.refresh_token)).body.error).toBe("invalid_grant");
  });

  it("end together when a used refresh token comes back, however old", async () => {
    const w = await world();
    const { id, refresh } = await w.granted();
    let last = { refresh_token: refresh } as Json;
    for (let i = 0; i < 3; i++) last = (await w.refresh(id, last.refresh_token)).body;
    expect((await w.refresh(id, refresh)).body.error).toBe("invalid_grant");
    expect(await w.check(last.access_token)).toBeUndefined();
    expect((await w.refresh(id, last.refresh_token)).body.error).toBe("invalid_grant");
    const other = await w.granted();
    const answers = await Promise.all([w.refresh(other.id, other.refresh), w.refresh(other.id, other.refresh)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 400]);
    expect(await w.check(answers.find((a) => a.status === 200)?.body.access_token)).toBeUndefined();
  });

  it("survive a made-up token, another client's, and a refused resource or scope", async () => {
    const w = await world();
    const { id, access, refresh } = await w.granted();
    const other = await w.granted();
    const made = "fake-test-token".padEnd(43, "x");
    for (const token of [made, `${made}.${made}`, "x", other.refresh]) expect((await w.refresh(id, token)).body.error).toBe("invalid_grant");
    expect(await w.check(access)).toBeDefined();
    expect(await w.check(other.access)).toBeDefined();
    expect((await w.refresh(id, refresh, { resource: `${w.origin}/api/v1` })).body.error).toBe("invalid_target");
    const good = await w.refresh(id, refresh);
    expect(good.status).toBe(200);
    expect((await w.refresh(id, good.body.refresh_token, { scope: "read admin" })).body.error).toBe("invalid_scope");
    const narrow = await w.refresh(id, good.body.refresh_token, { scope: "read" });
    expect(narrow.body.scope).toBe("read");
    expect(await w.check(narrow.body.access_token)).toMatchObject({ scopes: ["read"] });
    const full = await w.refresh(id, narrow.body.refresh_token);
    expect(await w.check(full.body.access_token)).toMatchObject({ scopes: ["read", "records"] });
  });

  it("leave a file that does not grow, is the owner's alone and holds none of them", async () => {
    const w = await world();
    const { id, code, access, refresh } = await w.granted();
    const seen = [code, access, refresh, ...refresh.split(".")];
    let last = refresh;
    let early = 0;
    for (let i = 1; i <= 100; i++) {
      const { body } = await w.refresh(id, last);
      last = body.refresh_token as string;
      seen.push(body.access_token as string, last);
      if (i === 2) early = (await stat(w.file)).size;
    }
    expect((await stat(w.file)).size).toBeLessThanOrEqual(early + 8);
    expect((await stat(w.file)).mode & 0o777).toBe(0o600);
    const text = await readFile(w.file, "utf8");
    for (const secret of seen) expect(text.includes(secret)).toBe(false);
  });

  it("are ended by a revocation that names one of them, and by no other", async () => {
    const w = await world();
    const live = await w.granted();
    expect((await w.revoke({ client_id: live.id, token: live.access })).status).toBe(200);
    expect(await w.check(live.access)).toBeUndefined();
    expect((await w.page("request", { query: w.query(live.id) })).body.needsSignature).toBe(false);
    const current = await w.granted();
    expect((await w.revoke({ client_id: current.id, token: current.refresh, token_type_hint: "access_token" })).status).toBe(200);
    expect(await w.check(current.access)).toBeUndefined();
    const used = await w.granted();
    const next = (await w.refresh(used.id, used.refresh)).body;
    expect((await w.revoke({ client_id: used.id, token: used.refresh })).status).toBe(200);
    expect(await w.check(next.access_token)).toBeUndefined();
    const kept = await w.granted();
    const other = await w.granted();
    let last = kept.refresh;
    let newest = "";
    for (let i = 0; i < 2; i++) {
      const { body } = await w.refresh(kept.id, last);
      [last, newest] = [body.refresh_token as string, body.access_token as string];
    }
    for (const token of [kept.access, "fake-test-token".padEnd(43, "x"), other.access, other.refresh]) expect((await w.revoke({ client_id: kept.id, token })).status).toBe(200);
    expect(await w.check(newest)).toBeDefined();
    expect(await w.check(other.access)).toBeDefined();
  });

  it("sign nobody in: an access token answers 401 on every route but the open ones", async () => {
    const w = await world();
    const { access } = await w.granted();
    for (const route of API_ROUTES.filter((r) => r.remote !== "remote-only" && !OPEN_ROUTE_IDS.includes(r.id))) {
      const path = `/api/v1${route.path.replace(/\{[a-z]+\}/g, "x")}`;
      const answer = await w.raw(route.method, path, { "X-Klyro": "1", Origin: w.origin, "Content-Type": "application/json", Authorization: `Bearer ${access}` }, route.method === "POST" ? "{}" : undefined);
      expect(answer.status, route.id).toBe(401);
    }
  });
});

describe("a store that cannot be read", () => {
  it.each(["text", "folder"])("answers 500 with no path, logs no query, and leaves signing in alone (%s)", async (kind) => {
    const w = await world();
    const { id, access, refresh } = await w.granted();
    await rm(w.file);
    await (kind === "text" ? writeFile(w.file, "{") : mkdir(w.file));
    expect(await w.check(access)).toBeUndefined();
    const query = w.query(id, { state: "marker" });
    const failed = [
      await w.register({ redirect_uris: [CALLBACK] }), await w.exchange(id, "fake-test-code"), await w.refresh(id, refresh), await w.revoke({ client_id: id, token: access }),
    ];
    for (const answer of failed) {
      expect([answer.status, answer.body.error]).toEqual([500, "server_error"]);
      expect(answer.text).not.toContain(w.dir);
    }
    for (const [path, body] of [["request", { query }], ["challenge", { query }], ["answer", { query, approve: true }]] as const) {
      const answer = await s500(w, `/api/v1/oauth/${path}?marker=1`, body);
      expect([answer.status, JSON.stringify(answer.body).includes(w.dir)], path).toEqual([500, false]);
    }
    expect(w.log).toHaveLength(7);
    expect(w.log.join("\n")).not.toContain("marker");
    const assertion = w.key.sign((await w.api("/api/v1/signin/options", {})).body as { challenge: string });
    expect((await w.api("/api/v1/signin", { assertion })).status).toBe(200);
  });
  const s500 = (w: World, path: string, body: unknown) => w.api(path, body, { Authorization: `Bearer ${w.session()}` });
});
