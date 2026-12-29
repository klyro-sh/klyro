/** One push to one phone: what goes to Apple and Google, the tokens, the tries, and what an answer may do. */
import { verify } from "node:crypto";
import { request as httpsRequest } from "node:https";
import * as https from "node:https";
import { connect as connectHttp2 } from "node:http2";
import { writeFile } from "node:fs/promises";
import { duplexPair } from "node:stream";
import * as tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DAY, systemClock } from "../src/clock.js";
import { ConfigError } from "../src/config.js";
import { createEgressAuthority } from "../src/egress/authority.js";
import { PushPhonesUnreadableError } from "../src/push/phones.js";
import { InvalidPushError, type PushResult } from "../src/push/send.js";
import type { PushNetwork } from "../src/push/transport.js";
import { hold } from "./app-keys.js";
import { ANDROID, type Act, APPLE_HOST, APPLE_KEYS, appleKey, appleKeys, FCM_HOST, googleKey, IOS, jwtParts, okToken, type PushWorld, pushWorld, PUSH, RSA_KEYS, SANDBOX_HOST, TOKEN_HOST } from "./push-world.js";

const MINUTE = 60_000;
const apple = (status: number, reason?: string, headers = {}): Act => ({ status, headers, body: reason === undefined ? "" : JSON.stringify({ reason }) });
const fcm = (status: number, code?: string, errorCode?: string, headers = {}): Act => ({
  status,
  headers,
  body: JSON.stringify({ error: { code: status, message: "a text", status: code, details: errorCode === undefined ? [] : [{ "@type": "type.googleapis.com/google.rpc.BadRequest" }, { "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode }] } }),
});
const oauth = (status: number, error?: string, headers = {}): Act => ({ status, headers, body: JSON.stringify({ error, error_description: "a text" }) });
const bearer = (w: PushWorld, host: string) => w.services.to(host).map((s) => String(s.headers.authorization).replace(/^bearer /i, ""));
const LOST = (host: string) => `no connection to ${host}, or it broke`;
const TIMED_OUT = (host: string) => `no full answer from ${host} within 10 seconds`;

/** Whatever a test made: nothing may be left open. */
const worlds: PushWorld[] = [];
const world = async () => {
  const w = await pushWorld();
  worlds.push(w);
  return w;
};
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const w of worlds.splice(0)) {
    await vi.waitFor(() => expect(w.services.open, "connections left").toBe(0));
    expect(w.services.timers.size, "timers left").toBe(0);
  }
});

describe("what goes to Apple", () => {
  it("is one HTTP/2 request with the title and the id alone, under a JWT that verifies", async () => {
    const w = await world();
    const phone = await w.phone(IOS());
    expect(await w.send(phone)).toEqual({ state: "delivered" });
    const [sent] = w.services.seen;
    const now = Math.floor(w.clock.now() / 1000);
    expect(w.services.seen).toHaveLength(1);
    expect(sent).toMatchObject({ host: APPLE_HOST, method: "POST", path: `/3/device/${phone.token}` });
    expect(sent?.body).toBe('{"aps":{"alert":{"title":"Klyro wants you"}},"id":"d-1"}');
    expect(sent?.headers).toMatchObject({ "apns-topic": "sh.klyro.app", "apns-push-type": "alert", "apns-priority": "10", "apns-expiration": String(now + 86_400), "apns-collapse-id": "d-1", authorization: expect.stringMatching(/^bearer /) });
    const jwt = jwtParts(bearer(w, APPLE_HOST)[0] ?? "");
    expect(jwt.head).toEqual({ alg: "ES256", kid: "ABCDE12345" });
    expect(jwt.claims).toEqual({ iss: "TEAM123456", iat: now });
    expect(jwt.signature).toHaveLength(64);
    expect(verify("sha256", jwt.signed, { key: APPLE_KEYS.publicKey, dsaEncoding: "ieee-p1363" }, jwt.signature)).toBe(true);
  });

  it("goes to the environment's own host, with its own key", async () => {
    const w = await world();
    const other = appleKeys();
    w.keys.now = { ...w.keys.now, apple: { production: appleKey(), sandbox: appleKey(other.privateKey, { keyId: "SANDBOX123" }) } };
    await w.send(await w.phone(IOS("sandbox", "cd")));
    await w.send(await w.phone(IOS("production")));
    expect(w.services.seen.map((s) => s.host)).toEqual([SANDBOX_HOST, APPLE_HOST]);
    expect(bearer(w, SANDBOX_HOST).map((t) => jwtParts(t).head.kid)).toEqual(["SANDBOX123"]);
    expect(bearer(w, APPLE_HOST).map((t) => jwtParts(t).head.kid)).toEqual(["ABCDE12345"]);
  });
});

describe("what goes to Google", () => {
  it("is a token request with a signed assertion, then the push with the title and the id alone", async () => {
    const w = await world();
    const phone = await w.phone(ANDROID());
    expect(await w.send(phone)).toEqual({ state: "delivered" });
    const [token, sent] = w.services.seen;
    expect(w.services.seen).toHaveLength(2);
    expect(token).toMatchObject({ host: TOKEN_HOST, method: "POST", path: "/token", headers: { "content-type": "application/x-www-form-urlencoded" } });
    const form = new URLSearchParams(token?.body);
    expect([...form.keys()]).toEqual(["grant_type", "assertion"]);
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const jwt = jwtParts(form.get("assertion") ?? "");
    const iat = Math.floor(w.clock.now() / 1000);
    expect(jwt.head).toEqual({ alg: "RS256", typ: "JWT", kid: "0a1b2c" });
    expect(jwt.claims).toEqual({ iss: "push@example-app.iam.gserviceaccount.com", scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600 });
    expect(verify("RSA-SHA256", jwt.signed, RSA_KEYS.publicKey, jwt.signature)).toBe(true);
    expect(sent).toMatchObject({ host: FCM_HOST, method: "POST", path: "/v1/projects/example-app/messages:send", headers: { authorization: "Bearer fake-access-token", "content-type": "application/json" } });
    expect(sent?.body).toBe(`{"message":{"token":"${phone.token}","notification":{"title":"Klyro wants you"},"data":{"id":"d-1"},"android":{"ttl":"86400s"}}}`);
  });
});

describe("the connections", () => {
  it("ask for certificate checks and no proxy, and only for the four hosts, whatever the environment says", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example:1");
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    const w = await world();
    for (const address of [IOS("production"), IOS("sandbox", "cd"), ANDROID()]) await w.send(await w.phone(address));
    expect(w.services.asked.map((a) => a.host)).toEqual([APPLE_HOST, SANDBOX_HOST, TOKEN_HOST, FCM_HOST]);
    for (const { host, options } of w.services.asked) {
      expect(options, host).toMatchObject({ rejectUnauthorized: true, servername: host });
      expect(options, host).not.toHaveProperty("checkServerIdentity");
    }
    for (const { options } of w.services.asked.slice(2)) {
      expect(options.agent).toBeInstanceOf(https.Agent);
      expect(options.agent).not.toBe(https.globalAgent);
      expect((options.agent as https.Agent).options).not.toHaveProperty("proxyEnv");
    }
  });

  it("send nothing to a server whose certificate nobody vouches for, also with NODE_TLS_REJECT_UNAUTHORIZED=0", async () => {
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const authority = await createEgressAuthority({ hosts: [APPLE_HOST, TOKEN_HOST], clock: systemClock });
    const w = await world();
    const [ios, android] = [await w.phone(IOS()), await w.phone(ANDROID())];
    const got: string[] = [];
    /** Real TLS over memory; `ca` is what the client trusts beside its own list. */
    const network = (ca?: string): PushNetwork => {
      const dial = (host: string, options: tls.ConnectionOptions, alpn: string) => {
        const [client, server] = duplexPair();
        void authority.credentialsFor(host).then(({ key, cert }) => {
          const secure = new tls.TLSSocket(server as never, { isServer: true, key, cert, ALPNProtocols: [alpn] });
          secure.on("error", () => {});
          secure.once("data", () => (got.push(host), client.destroy()));
        });
        return tls.connect({ ...options, ...(ca === undefined ? {} : { ca }), socket: client, ALPNProtocols: [alpn] });
      };
      return {
        ...w.services.network,
        http2: (at, options) => connectHttp2(at, { ...options, createConnection: () => dial(new URL(at).host, options as tls.ConnectionOptions, "h2") }),
        https: ({ agent: _own, ...options }) => httpsRequest({ ...options, createConnection: () => dial(String(options.host), options as tls.ConnectionOptions, "http/1.1") }),
      };
    };
    const send = async (made: PushNetwork) => {
      const { pushSender } = await import("../src/context.js");
      const sender = pushSender({ paths: w.paths, clock: w.clock, pushNetwork: made }, { credentials: async () => w.keys.now, report: () => {} });
      return [await sender.send(ios, PUSH), await sender.send(android, PUSH)];
    };
    const lost = [{ state: "later", waitMs: 10_000, reason: LOST(APPLE_HOST) }, { state: "later", waitMs: 10_000, reason: LOST(TOKEN_HOST) }];
    expect(await send(network())).toEqual(lost);
    expect(got).toEqual([]);
    // The same servers get the request once the client trusts their authority.
    await send(network(authority.certificate));
    expect(got).toEqual([APPLE_HOST, TOKEN_HOST]);
  });

  it("follow no redirect", async () => {
    const w = await world();
    const elsewhere = { location: "https://example.com/elsewhere" };
    w.services.answer(APPLE_HOST, apple(307, undefined, elsewhere));
    expect(await w.sendAll(await w.phone(IOS()))).toEqual({ state: "failed", reason: "HTTP 307" });
    w.services.answer(TOKEN_HOST, { status: 302, headers: elsewhere });
    const android = await w.phone(ANDROID());
    expect(await w.sendAll(android)).toEqual({ state: "failed", reason: "HTTP 302" });
    w.services.answer(FCM_HOST, { status: 308, headers: elsewhere });
    expect(await w.sendAll(android)).toEqual({ state: "failed", reason: "HTTP 308" });
    expect(w.services.seen.map((s) => s.host)).toEqual([APPLE_HOST, TOKEN_HOST, TOKEN_HOST, FCM_HOST]);
  });
});

describe("the key", () => {
  it.each<[string, (w: PushWorld) => void, Parameters<PushWorld["phone"]>[0], string]>([
    ["only the sandbox key for a production phone", (w) => void (w.keys.now = { ...w.keys.now, apple: { production: { state: "none" }, sandbox: appleKey() } }), IOS("production"), "--environment production`"],
    ["only the production key for a sandbox phone", (w) => void (w.keys.now = { ...w.keys.now, apple: { production: appleKey(), sandbox: { state: "none" } } }), IOS("sandbox"), "--environment sandbox`"],
    ["no Google key", (w) => void (w.keys.now = { ...w.keys.now, google: { state: "none" } }), ANDROID(), "`klyro push setup google <service-account.json>`"],
    ["a stored value that cannot be used", (w) => void (w.keys.now = { ...w.keys.now, google: { state: "problem", message: "the stored key cannot be used" } }), ANDROID(), "the stored key cannot be used"],
  ])("is missing with %s, and no connection is opened", async (_what, change, address, names) => {
    const w = await world();
    change(w);
    expect(await w.send(await w.phone(address))).toEqual({ state: "no-key", text: expect.stringContaining(names) });
    expect(w.services.asked).toEqual([]);
  });
});

describe("a title and an id", () => {
  it.each<[string, { title?: string; id?: string }]>([
    ["an empty title", { title: "" }],
    ["201 characters", { title: "a".repeat(201) }],
    ["an escape character", { title: "a\u001b[2Jb" }],
    ["the first half of a surrogate pair", { title: "a\ud83d" }],
    ["the second half", { title: "\ude00a" }],
    ["an empty id", { id: "" }],
    ["an id of 65 characters", { id: "a".repeat(65) }],
    ["an id with a space", { id: "a b" }],
    ["an id with a line end", { id: "a\n" }],
  ])("are refused with %s, before anything is read", async (_what, change) => {
    const w = await world();
    const phone = await w.phone(IOS());
    await writeFile(w.identity.phones.file, "{ nope");
    await expect(w.send(phone, change)).rejects.toBeInstanceOf(InvalidPushError);
    expect(w.keys.reads).toBe(0);
    expect(w.services.asked).toEqual([]);
  });

  it("fit in a body under 4,096 bytes at their longest, and a whole pair is taken", async () => {
    const w = await world();
    const change = { title: "€".repeat(200), id: "a".repeat(64) };
    await w.send(await w.phone(IOS()), change);
    await w.send(await w.phone({ platform: "android", token: "a".repeat(200) }), change);
    for (const { host, body } of w.services.seen) expect(Buffer.byteLength(body), host).toBeLessThan(4096);
    expect(await w.send(await w.phone(IOS("production", "cd")), { title: "😀" })).toEqual({ state: "delivered" });
  });
});

describe("Apple's JWT", () => {
  it("is kept for 50 minutes", async () => {
    const w = await world();
    const phone = await w.phone(IOS());
    await w.send(phone);
    w.clock.advance(50 * MINUTE - 1);
    await w.send(phone);
    w.clock.advance(1);
    await w.send(phone);
    const [first, second, third] = bearer(w, APPLE_HOST);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });

  it("is made again at the earliest 20 minutes after one that Apple refused, and at once for another key", async () => {
    const w = await world();
    const phone = await w.phone(IOS());
    w.services.answer(APPLE_HOST, apple(403, "InvalidProviderToken"));
    const refused = { state: "refused", code: "InvalidProviderToken" };
    expect(await w.send(phone)).toEqual(refused);
    w.clock.advance(20 * MINUTE - 1);
    expect(await w.send(phone)).toEqual(refused);
    expect(w.services.seen).toHaveLength(1);
    const first = w.keys.now;
    w.keys.now = { ...first, apple: { ...first.apple, production: appleKey(appleKeys().privateKey) } };
    expect(await w.send(phone)).toEqual({ state: "delivered" });
    // The key from before is still held back.
    w.keys.now = first;
    expect(await w.send(phone)).toEqual(refused);
    w.clock.advance(1);
    expect(await w.send(phone)).toEqual({ state: "delivered" });
    expect(new Set(bearer(w, APPLE_HOST)).size).toBe(3);
  });

  it("stays after BadTopic", async () => {
    const w = await world();
    const phone = await w.phone(IOS());
    w.services.answer(APPLE_HOST, apple(400, "BadTopic"));
    expect(await w.send(phone)).toEqual({ state: "refused", code: "BadTopic" });
    expect(await w.send(phone)).toEqual({ state: "delivered" });
    const [first, second] = bearer(w, APPLE_HOST);
    expect(second).toBe(first);
  });

  it("stays when an older one is refused late", async () => {
    const w = await world();
    const phone = await w.phone(IOS());
    let late = (_act: Act): void => {};
    w.services.answer(APPLE_HOST, () => new Promise<Act>((resolve) => (late = resolve)));
    const old = w.send(phone);
    await vi.waitFor(() => expect(w.services.seen).toHaveLength(1));
    w.clock.advance(51 * MINUTE);
    await w.send(phone);
    late(apple(403, "ExpiredProviderToken"));
    expect(await old).toEqual({ state: "refused", code: "ExpiredProviderToken" });
    expect(await w.send(phone)).toEqual({ state: "delivered" });
    const [, second, third] = bearer(w, APPLE_HOST);
    expect(third).toBe(second);
  });

  it("belongs to one environment: a 403 from the sandbox changes nothing for production", async () => {
    const w = await world();
    const production = await w.phone(IOS("production"));
    const sandbox = await w.phone(IOS("sandbox", "cd"));
    await w.send(production);
    w.services.answer(SANDBOX_HOST, apple(403, "BadEnvironmentKeyIdInToken"));
    expect(await w.send(sandbox)).toEqual({ state: "refused", code: "BadEnvironmentKeyIdInToken" });
    expect(await w.send(production)).toEqual({ state: "delivered" });
    const [before, after] = bearer(w, APPLE_HOST);
    expect(after).toBe(before);
  });

  it("is made anew after a 403 and a clock that was set back by a day", async () => {
    const w = await world();
    const phone = await w.phone(IOS());
    w.services.answer(APPLE_HOST, apple(403, "ExpiredProviderToken"));
    await w.send(phone);
    w.clock.advance(-DAY);
    expect(await w.send(phone)).toEqual({ state: "delivered" });
    expect(jwtParts(bearer(w, APPLE_HOST)[1] ?? "").claims.iat).toBe(Math.floor(w.clock.now() / 1000));
  });
});

describe("Google's access token", () => {
  it("is asked for once by sends at the same time", async () => {
    const w = await world();
    const phones = [await w.phone(ANDROID("one")), await w.phone(ANDROID("two"))];
    expect(await Promise.all(phones.map((p) => w.send(p)))).toEqual([{ state: "delivered" }, { state: "delivered" }]);
    expect(w.services.to(TOKEN_HOST)).toHaveLength(1);
    expect(w.services.to(FCM_HOST)).toHaveLength(2);
  });

  it.each([
    ["5 minutes before its end", 1800, 25 * MINUTE],
    ["an hour, when it would last longer", 86_400, 60 * MINUTE],
  ])("is used until %s", async (_what, expiresIn, used) => {
    const w = await world();
    const phone = await w.phone(ANDROID());
    w.services.answer(TOKEN_HOST, okToken("fake-first", expiresIn), okToken("fake-second"));
    await w.send(phone);
    w.clock.advance(used - 1);
    await w.send(phone);
    w.clock.advance(1);
    await w.send(phone);
    expect(bearer(w, FCM_HOST)).toEqual(["fake-first", "fake-first", "fake-second"]);
  });

  it.each<[string, Act]>([
    ["a line end", okToken("fake\ntoken")],
    ["a space", okToken("fake token")],
    ["no characters", okToken("")],
    ["4,097 characters", okToken("a".repeat(4097))],
    ["no expires_in", { status: 200, body: '{"access_token":"fake-access-token"}' }],
    ["an expires_in of 300", okToken("fake-access-token", 300)],
    ["an expires_in that is no whole number", okToken("fake-access-token", 3600.5)],
    ["no JSON", { status: 200, body: "fake" }],
    ["more than 64 KiB around it", { status: 200, body: JSON.stringify({ access_token: "fake-access-token", expires_in: 3600, more: "x".repeat(64 * 1024) }) }],
  ])("is not taken with %s, which counts as a failed try", async (_what, act) => {
    const w = await world();
    w.services.answer(TOKEN_HOST, act);
    const phone = await w.phone(ANDROID());
    expect(await w.send(phone)).toEqual({ state: "later", waitMs: 10_000, reason: "Google's answer held no access token that can be used" });
    expect(w.services.to(FCM_HOST)).toEqual([]);
  });

  it("is asked for again after a 401, after another key and after a clock that was set back, and kept after a 403", async () => {
    const w = await world();
    const phone = await w.phone(ANDROID());
    w.services.answer(TOKEN_HOST, ...["one", "two", "three", "four"].map((n) => okToken(`fake-${n}`)));
    w.services.answer(FCM_HOST, fcm(401, "UNAUTHENTICATED"), fcm(403, "PERMISSION_DENIED", "SENDER_ID_MISMATCH"));
    expect(await w.send(phone)).toEqual({ state: "refused", code: "UNAUTHENTICATED" });
    expect(await w.send(phone)).toEqual({ state: "refused", code: "SENDER_ID_MISMATCH" });
    await w.send(phone);
    w.keys.now = { ...w.keys.now, google: googleKey({ privateKeyId: "ffff" }) };
    await w.send(phone);
    w.clock.advance(-DAY);
    await w.send(phone);
    expect(bearer(w, FCM_HOST)).toEqual(["fake-one", "fake-two", "fake-two", "fake-three", "fake-four"]);
  });

  it("stays when an older one is refused late", async () => {
    const w = await world();
    const phone = await w.phone(ANDROID());
    let late = (_act: Act): void => {};
    w.services.answer(TOKEN_HOST, okToken("fake-old"), okToken("fake-new"));
    w.services.answer(FCM_HOST, () => new Promise<Act>((resolve) => (late = resolve)));
    const old = w.send(phone);
    await vi.waitFor(() => expect(w.services.to(FCM_HOST)).toHaveLength(1));
    w.clock.advance(56 * MINUTE);
    await w.send(phone);
    late(fcm(401, "UNAUTHENTICATED"));
    await old;
    await w.send(phone);
    expect(bearer(w, FCM_HOST)).toEqual(["fake-old", "fake-new", "fake-new"]);
  });
});

type Row = [string, "ios" | "android", string, Act, PushResult];
const later = (waitMs: number, reason: string): PushResult => ({ state: "later", waitMs, reason });
const ROWS: Row[] = [
  ["Apple 201", "ios", APPLE_HOST, apple(201), { state: "delivered" }],
  ["Google 204", "android", FCM_HOST, { status: 204 }, { state: "delivered" }],
  ["Apple 410 Unregistered", "ios", APPLE_HOST, apple(410, "Unregistered"), { state: "dropped" }],
  ["Apple 410 ExpiredToken", "ios", APPLE_HOST, apple(410, "ExpiredToken"), { state: "dropped" }],
  ["Google 404 UNREGISTERED", "android", FCM_HOST, fcm(404, "NOT_FOUND", "UNREGISTERED"), { state: "dropped" }],
  ["Apple 403", "ios", APPLE_HOST, apple(403, "InvalidProviderToken"), { state: "refused", code: "InvalidProviderToken" }],
  ["Apple 403 without a body", "ios", APPLE_HOST, apple(403), { state: "refused", code: "HTTP 403" }],
  ["Apple 400 BadTopic", "ios", APPLE_HOST, apple(400, "BadTopic"), { state: "refused", code: "BadTopic" }],
  ["Apple 400 TopicDisallowed", "ios", APPLE_HOST, apple(400, "TopicDisallowed"), { state: "refused", code: "TopicDisallowed" }],
  ["Google 401", "android", FCM_HOST, fcm(401, "UNAUTHENTICATED", "THIRD_PARTY_AUTH_ERROR"), { state: "refused", code: "THIRD_PARTY_AUTH_ERROR" }],
  ["Google 403", "android", FCM_HOST, fcm(403, "PERMISSION_DENIED"), { state: "refused", code: "PERMISSION_DENIED" }],
  ["the token request's 400", "android", TOKEN_HOST, oauth(400, "invalid_grant"), { state: "refused", code: "invalid_grant" }],
  ["the token request's 401", "android", TOKEN_HOST, oauth(401, "invalid_client"), { state: "refused", code: "invalid_client" }],
  ["the token request's 403", "android", TOKEN_HOST, oauth(403), { state: "refused", code: "HTTP 403" }],
  ["Google 429", "android", FCM_HOST, fcm(429, "RESOURCE_EXHAUSTED", "QUOTA_EXCEEDED"), later(MINUTE, "QUOTA_EXCEEDED")],
  ["the token request's 429", "android", TOKEN_HOST, oauth(429), later(MINUTE, "HTTP 429")],
  ["Apple 429", "ios", APPLE_HOST, apple(429, "TooManyRequests"), later(MINUTE, "TooManyRequests")],
  ["Apple 429 for its JWTs", "ios", APPLE_HOST, apple(429, "TooManyProviderTokenUpdates"), later(20 * MINUTE, "TooManyProviderTokenUpdates")],
  ["Google 503", "android", FCM_HOST, fcm(503, "UNAVAILABLE"), later(10_000, "UNAVAILABLE")],
  ["the token request's 500", "android", TOKEN_HOST, oauth(500), later(10_000, "HTTP 500")],
  ["a broken answer of Apple's", "ios", APPLE_HOST, "cut", later(10_000, LOST(APPLE_HOST))],
  ["a broken answer of Google's", "android", FCM_HOST, "cut", later(10_000, LOST(FCM_HOST))],
  ["a broken token answer", "android", TOKEN_HOST, "cut", later(10_000, LOST(TOKEN_HOST))],
  ["Apple 503", "ios", APPLE_HOST, apple(503), later(15 * MINUTE, "HTTP 503")],
  ["Apple 400 BadDeviceToken", "ios", APPLE_HOST, apple(400, "BadDeviceToken"), { state: "failed", reason: "BadDeviceToken" }],
  ["Apple 400 DeviceTokenNotForTopic", "ios", APPLE_HOST, apple(400, "DeviceTokenNotForTopic"), { state: "failed", reason: "DeviceTokenNotForTopic" }],
  ["Apple 400 Unregistered", "ios", APPLE_HOST, apple(400, "Unregistered"), { state: "failed", reason: "Unregistered" }],
  ["Apple 410 without a code", "ios", APPLE_HOST, apple(410), { state: "failed", reason: "HTTP 410" }],
  ["Google 400 INVALID_ARGUMENT", "android", FCM_HOST, fcm(400, "INVALID_ARGUMENT", "INVALID_ARGUMENT"), { state: "failed", reason: "INVALID_ARGUMENT" }],
  ["Google 404 without UNREGISTERED", "android", FCM_HOST, fcm(404, "NOT_FOUND"), { state: "failed", reason: "NOT_FOUND" }],
  ["the token request's 404", "android", TOKEN_HOST, oauth(404), { state: "failed", reason: "HTTP 404" }],
];

describe("one answer", () => {
  it.each(ROWS)("%s", async (_what, platform, host, act, result) => {
    const w = await world();
    const kept = await w.phone(platform === "ios" ? ANDROID("other") : IOS("sandbox", "cd"));
    const phone = await w.phone(platform === "ios" ? IOS() : ANDROID());
    const before = await w.file();
    w.services.answer(host, act);
    expect(await w.send(phone)).toEqual(result);
    expect(w.services.to(host)).toHaveLength(1);
    expect(w.clock.sleeps).toEqual([]);
    if (result.state === "dropped") expect(JSON.parse(await w.file())).toEqual({ version: 1, phones: [kept] });
    else expect(await w.file()).toBe(before);
    expect(w.reports).toEqual([]);
  });

  it.each([[APPLE_HOST, IOS()], [TOKEN_HOST, ANDROID()], [FCM_HOST, ANDROID()]])("a refused connection to %s", async (host, address) => {
    const w = await world();
    w.services.refusing.add(host);
    expect(await w.send(await w.phone(address))).toEqual(later(10_000, LOST(host)));
    expect(w.clock.sleeps).toEqual([]);
  });

  it.each([[APPLE_HOST, IOS()], [TOKEN_HOST, ANDROID()], [FCM_HOST, ANDROID()]])("none from %s within 10 seconds", async (host, address) => {
    const w = await world();
    w.services.answer(host, "hang");
    const sending = w.send(await w.phone(address));
    await vi.waitFor(() => expect(w.services.to(host)).toHaveLength(1));
    expect([...w.services.timers.values()].map((t) => t.ms)).toEqual([10_000]);
    w.services.expire();
    expect(await sending).toEqual(later(10_000, TIMED_OUT(host)));
  });

  it.each([[APPLE_HOST, IOS(), 15 * MINUTE], [FCM_HOST, ANDROID(), 10_000]])("one from %s without an end is cut, and its status decides", async (host, address, wait) => {
    const w = await world();
    w.services.answer(host, "endless");
    expect(await w.send(await w.phone(address))).toEqual(later(wait, "HTTP 503"));
  });
});

describe("the tries", () => {
  it("are five at most, a failed token request included, with waits that grow at least twofold", async () => {
    const w = await world();
    w.services.answer(TOKEN_HOST, oauth(500), okToken());
    w.services.answer(FCM_HOST, fcm(503, "UNAVAILABLE"), "cut", fcm(500, "INTERNAL"), fcm(503, "UNAVAILABLE"));
    expect(await w.sendAll(await w.phone(ANDROID()))).toEqual({ state: "failed", reason: "UNAVAILABLE" });
    expect(w.clock.sleeps).toEqual([10_000, 20_000, 40_000, 80_000]);
    expect(w.services.seen).toHaveLength(6);
  });

  it("wait as long as the row of the last answer says", async () => {
    const w = await world();
    w.services.answer(FCM_HOST, fcm(503, "UNAVAILABLE"), fcm(429, "RESOURCE_EXHAUSTED"));
    expect(await w.sendAll(await w.phone(ANDROID()))).toEqual({ state: "delivered" });
    w.services.answer(APPLE_HOST, "cut", apple(503));
    expect(await w.sendAll(await w.phone(IOS()))).toEqual({ state: "delivered" });
    expect(w.clock.sleeps).toEqual([10_000, MINUTE, 10_000, 15 * MINUTE]);
  });

  it.each([
    ["120", 2 * MINUTE],
    ["5", MINUTE],
    [String(2 * 86_400), DAY],
    ["9".repeat(400), DAY],
    ["soon", MINUTE],
    ["1.5", MINUTE],
    ["Fri, 01 Jan 2027 00:00:00 GMT", MINUTE],
  ])("take a Retry-After of %s for a wait of %i ms", async (given, wait) => {
    const w = await world();
    const headers = { "retry-after": given };
    w.services.answer(APPLE_HOST, apple(429, "TooManyRequests", headers));
    expect(await w.send(await w.phone(IOS()))).toMatchObject({ waitMs: wait });
    w.services.answer(TOKEN_HOST, oauth(429, undefined, headers));
    expect(await w.send(await w.phone(ANDROID()))).toMatchObject({ waitMs: wait });
  });

  it("stop when the next wait does not fit in what is left", async () => {
    const w = await world();
    w.services.answer(FCM_HOST, fcm(503, "UNAVAILABLE"), fcm(503, "UNAVAILABLE"));
    expect(await w.send(await w.phone(ANDROID()), { maxWaitMs: 29_999 })).toEqual(later(20_000, "UNAVAILABLE"));
    expect(w.clock.sleeps).toEqual([10_000]);
  });
});

describe("a dead address", () => {
  it.each(["a new address", "a new sign-in"])("leaves the record its client registered meanwhile with %s", async (what) => {
    const w = await world();
    const phone = await w.phone(IOS());
    w.services.answer(APPLE_HOST, async () => {
      if (what === "a new address") await w.identity.phones.register(phone, IOS("production", "cd"));
      else await w.identity.phones.register(await w.signsIn(phone.client), IOS());
      return apple(410, "Unregistered");
    });
    expect(await w.send(phone)).toEqual({ state: "dropped" });
    expect((JSON.parse(await w.file()) as { phones: unknown[] }).phones).toHaveLength(1);
  });

  it("is dropped after 4 seconds while the lock is held, with one line that does not hold it", async () => {
    const w = await world();
    const phone = await w.phone(IOS());
    const before = await w.file();
    const free = await hold(w.identity.phones.file);
    w.services.answer(APPLE_HOST, apple(410, "Unregistered"));
    expect(await w.send(phone)).toEqual({ state: "dropped" });
    expect(w.clock.sleeps.reduce((a, b) => a + b, 0)).toBe(4000);
    await free();
    expect(w.reports).toEqual([expect.stringContaining("could not be removed")]);
    expect(w.reports[0]).not.toContain(phone.token);
    expect(await w.file()).toBe(before);
  });
});

describe("a phone that does not count", () => {
  it("gets nothing, before the keys are read", async () => {
    const w = await world();
    const phone = await w.phone(IOS());
    await w.identity.removeClient(phone.client);
    expect(await w.send(phone)).toEqual({ state: "gone" });
    expect(w.keys.reads).toBe(0);
    expect(w.services.asked).toEqual([]);
  });

  const ends: [string, (w: PushWorld, client: string) => Promise<unknown>][] = [
    ["its client was revoked", (w, client) => w.identity.removeClient(client)],
    ["sign-in was turned off", (w) => w.signIn(false)],
    ["its sign-in expired", async (w) => w.clock.advance(31 * DAY)],
    ["it registered another address", async (w, client) => w.identity.phones.register(await w.signsIn(client), ANDROID("new"))],
  ];
  it.each(ends)("gets no push once %s during the token request", async (_what, end) => {
    const w = await world();
    const phone = await w.phone(ANDROID());
    w.services.answer(TOKEN_HOST, async () => (await end(w, phone.client), okToken()));
    expect(await w.send(phone)).toEqual({ state: "gone" });
    expect(w.services.to(FCM_HOST)).toEqual([]);
  });

  it.each(ends)("gets no second try once %s during a wait", async (_what, end) => {
    const w = await world();
    const phone = await w.phone(IOS());
    w.services.answer(APPLE_HOST, "cut");
    const sleep = w.clock.sleep.bind(w.clock);
    vi.spyOn(w.clock, "sleep").mockImplementation(async (ms) => {
      await sleep(ms);
      if (ms === 10_000) await end(w, phone.client);
    });
    expect(await w.sendAll(phone)).toEqual({ state: "gone" });
    expect(w.services.seen).toHaveLength(1);
  });
});

describe("what cannot be read", () => {
  it("makes send reject with the reader's error, and sends nothing", async () => {
    const w = await world();
    const phone = await w.phone(IOS());
    const good = await w.file();
    await writeFile(w.identity.phones.file, "{ nope");
    await expect(w.send(phone)).rejects.toBeInstanceOf(PushPhonesUnreadableError);
    await writeFile(w.identity.phones.file, good);
    await writeFile(w.identity.clients.file, "{ nope");
    await expect(w.send(phone)).rejects.toThrow("oauth.json is not valid JSON");
    await writeFile(w.paths.configFile, "{ nope");
    await expect(w.send(phone)).rejects.toBeInstanceOf(ConfigError);
    expect(w.keys.reads).toBe(0);
    const v = await world();
    const failure = new Error("the store is closed");
    const to = await v.phone(IOS());
    vi.spyOn(v.keys, "now", "get").mockImplementation(() => {
      throw failure;
    });
    await expect(v.send(to)).rejects.toBe(failure);
    expect([...w.services.asked, ...v.services.asked]).toEqual([]);
  });
});

describe("an answer's own text", () => {
  it("never gets into a result, whatever it holds in the place of a code", async () => {
    const w = await world();
    const [ios, android] = [await w.phone(IOS()), await w.phone(ANDROID())];
    for (const bad of ["SomethingNew", "a\u001b[2J", ios.token, android.token, "fake-access-token", "constructor"]) {
      w.services.answer(APPLE_HOST, apple(400, bad));
      expect(await w.send(ios)).toEqual({ state: "failed", reason: "HTTP 400" });
      w.services.answer(FCM_HOST, fcm(400, bad), fcm(400, "INVALID_ARGUMENT", bad));
      expect(await w.send(android)).toEqual({ state: "failed", reason: "HTTP 400" });
      expect(await w.send(android)).toEqual({ state: "failed", reason: "HTTP 400" });
    }
    const fresh = w.make();
    w.services.answer(TOKEN_HOST, oauth(400, ios.token));
    expect(await fresh.send(android, PUSH)).toEqual({ state: "refused", code: "HTTP 400" });
  });

  it.each(["[]", "null", '"text"', "{", '{"error":"text"}', '{"error":{"details":{}}}'])("may be %s", async (body) => {
    const w = await world();
    w.services.answer(FCM_HOST, { status: 400, body });
    expect(await w.send(await w.phone(ANDROID()))).toEqual({ state: "failed", reason: "HTTP 400" });
    w.services.answer(APPLE_HOST, { status: 400, body });
    expect(await w.send(await w.phone(IOS()))).toEqual({ state: "failed", reason: "HTTP 400" });
  });
});
