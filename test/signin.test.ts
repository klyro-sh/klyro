import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { type IncomingMessage, request, type ServerResponse } from "node:http";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ActivityLog } from "../src/activity-log.js";
import { buildProgram } from "../src/cli.js";
import { checkSignedAnswer, PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { enrollmentStore, identityCodes, remoteKeyStore, signInConfig } from "../src/context.js";
import { loadConfig, parseConfig } from "../src/config.js";
import { IdentityStore } from "../src/identity/store.js";
import type { SignInConfig } from "../src/web/server.js";
import { API_ROUTES } from "../src/web/api.js";
import { summarySchema } from "../src/web/schemas.js";
import { MAX_LISTENERS } from "../src/web/feed.js";
import { type DeviceRow, NEEDS_CODE, SIGN_IN_RECOVERY } from "../src/web/shared-admin.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { WebSocket } from "ws";
import { EventEmitter } from "node:events";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { serve } from "./serve-inbox.js";
import { addKey, appWithKey, DAMAGED, HELD, hold } from "./app-keys.js";
import { sampleDecision } from "./decision-fixtures.js";
import { SoftDevice } from "./soft-device.js";

/** Told of each Tailscale listener `klyro inbox serve` starts here, with the port it picked: a recorded route on port 0 lets it take a free one. */
const listener = vi.hoisted(() => ({ starting: (_port: Promise<number>): void => {} }));
/** The built web app `klyro inbox serve` serves here; unset, the server's own default. */
const pages = vi.hoisted((): { uiDir?: string } => ({}));
/** The activity log each server `klyro inbox serve` starts here was given. */
const activityOf = vi.hoisted((): { local?: unknown; remote?: unknown } => ({}));
vi.mock("../src/web/server.js", async (original) => {
  const actual = await original<typeof import("../src/web/server.js")>();
  return { ...actual, startInboxServer: (deps: Parameters<typeof actual.startInboxServer>[0]) => {
    activityOf.local = deps.activity;
    return actual.startInboxServer({ ...pages, ...deps });
  } };
});
vi.mock("../src/web/remote.js", async (original) => {
  const actual = await original<typeof import("../src/web/remote.js")>();
  return {
    ...actual,
    startRemoteServer: (deps: Parameters<typeof actual.startRemoteServer>[0]) => {
      activityOf.remote = deps.activity;
      const server = actual.startRemoteServer({ ...pages, ...deps });
      listener.starting(server.then(({ port }) => port));
      return server;
    },
  };
});

const HOST = "mac.tail1234.ts.net";
/** What `tailscale whois --json` answers for the owner's own device. */
const WHOIS = JSON.stringify({ Node: { Tags: [] }, UserProfile: { LoginName: "owner@example.com" } });
const SIGN_IN_ON = JSON.stringify({ timeZone: "UTC", identity: { signIn: true } });
const SIGN_IN_OFF = JSON.stringify({ timeZone: "UTC", identity: { signIn: false } });
/** A config that does not name sign-in, which leaves it at its default. */
const NO_IDENTITY = JSON.stringify({ timeZone: "UTC" });

/** The server with sign-in on; `passkey` registers one as if it was there before, with no device record. */
async function gated(options: Parameters<typeof serve>[0] & { passkey?: boolean } = {}) {
  const s = await serve({ admin: true, config: SIGN_IN_ON, ...options });
  const key = new SoftAuthenticator(s.origin);
  const numeric = `127.0.0.1:${s.server.port}`;
  if (options.passkey !== false) {
    const signer = new Signer({ passkeys: s.passkeys, clock: s.clock, origin: s.origin });
    await signer.register(key.register(await signer.registrationOptions()) as never);
  }
  /** A request with any Host, method and body, which fetch does not allow. */
  const send = (method: string, path: string, headers: Record<string, string | undefined> = {}, body?: string) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const all = { Host: `localhost:${s.server.port}`, Origin: s.origin, "X-Klyro": "1", "Content-Type": "application/json", ...headers };
      const req = request({ host: "127.0.0.1", port: s.server.port, path, method, headers: Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) as Record<string, string> }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : {} }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const post = (path: string, body: unknown, headers: Record<string, string | undefined> = {}) => send("POST", path, headers, JSON.stringify(body));
  const code = async () => (await s.codes.issue()).code;
  const assertion = async (by = key) => by.sign((await s.api("/api/v1/signin/options", {})).body as { challenge: string });
  const signIn = async (withCode?: string) => s.api("/api/v1/signin", { assertion: await assertion(), ...(withCode !== undefined ? { code: withCode } : {}) });
  /** Signs in with a new code and returns the token. */
  const token = async () => {
    const answer = await signIn(await code());
    expect(answer.status).toBe(200);
    return answer.body.token as string;
  };
  const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });
  const now = async (headers: Record<string, string> = {}) => (await s.api("/api/v1/now", undefined, headers)).status;
  const stored = async (name: "devices" | "sessions") => {
    const text = await readFile(join(s.dir, "identity", `${name}.json`), "utf8").catch(() => undefined);
    return text === undefined ? 0 : (JSON.parse(text) as Record<string, unknown[]>)[name]?.length;
  };
  const passkeyFile = () => readFile(join(s.dir, "passkey.json"), "utf8").catch(() => undefined);
  const setConfig = (config: unknown) => writeFile(s.configFile, JSON.stringify({ timeZone: "UTC", ...(config as object) }));
  return { ...s, key, numeric, send, post, code, assertion, signIn, token, bearer, now, stored, passkeyFile, setConfig };
}
const wrong = "AAAAA-AAAAA";

describe("sign-in on the localhost page: the gate", () => {
  it("answers the count of what waits as GET /now is answered: with X-Klyro and a token, and nothing but the time and the number", async () => {
    const s = await gated();
    const auth = s.bearer(await s.token());
    expect((await s.api("/api/v1/now/waiting")).status).toBe(401);
    expect((await fetch(`${s.origin}/api/v1/now/waiting`, { headers: auth })).status).toBe(403);
    const answer = await s.api("/api/v1/now/waiting", undefined, auth);
    expect([answer.status, answer.body]).toEqual([200, { at: expect.any(String), waiting: expect.any(Number) }]);
    expect((await s.api("/api/v1/now", undefined, auth)).body.needsYou).toHaveLength(answer.body.waiting as number);
  });

  it("answers the summary of how work is going only with a token", async () => {
    const s = await gated();
    const path = "/api/v1/now/summary";
    expect((await s.api(path)).status).toBe(401);
    const auth = s.bearer(await s.token());
    const answer = await s.api(path, undefined, auth);
    expect(answer.status).toBe(200);
    expect(summarySchema.parse(answer.body).needsYou).toEqual((await s.api("/api/v1/now", undefined, auth)).body.needsYou);
  });

  it("answers the versions on GET /meta to a signed-in browser only, and no other field", async () => {
    const s = await gated();
    const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect((await s.api("/api/v1/meta")).status).toBe(401);
    const answer = await s.api("/api/v1/meta", undefined, s.bearer(await s.token()));
    expect([answer.status, answer.body]).toEqual([200, { version, apiVersion: "1", oldestAppApi: "1" }]);
  });

  it("answers 401 without a token on every route but the five open ones", async () => {
    const s = await gated();
    const open = ["getIdentity", "postSignInOptions", "postSignIn", "postPasskeyOptions", "postPasskeyRegister"];
    const local = API_ROUTES.filter((r) => r.remote !== "remote-only");
    expect(local.length).toBeGreaterThan(50);
    for (const route of local) {
      const path = `/api/v1${route.path.replace(/\{[a-z]+\}/g, "x")}`;
      const answer = await s.send(route.method, path, {}, route.method === "POST" ? "{}" : undefined);
      if (open.includes(route.id)) expect(answer.status, route.id).not.toBe(401);
      else expect(answer, route.id).toEqual({ status: 401, body: { error: "sign in first" } });
    }
  });

  it("answers 401 whatever the method or path, and before it reads a body", async () => {
    const s = await gated();
    for (const [method, path] of [["POST", "/api/v1/nope"], ["GET", "/api/v1/nope"], ["POST", "/nope.json"], ["POST", "/board"], ["HEAD", "/api/v1/now"], ["GET", "/api/v1/signin"]] as const) {
      expect((await s.send(method, path)).status, `${method} ${path}`).toBe(401);
    }
    expect((await s.send("GET", "/nope.json")).status).toBe(404);
    expect((await s.send("POST", "/api/v1/admin/config", { "Content-Type": "text/plain" }, "{}")).status).toBe(401);
    expect((await s.send("POST", "/api/v1/admin/config", {}, "{")).status).toBe(401);
    const identity = await s.api("/api/v1/identity");
    expect(identity).toMatchObject({ status: 200, body: { signIn: true, passkey: true, signedIn: false, recovery: SIGN_IN_RECOVERY } });
  });

  it("serves the API, the event stream and a signed config change to a signed-in browser", async () => {
    const s = await gated({ feed: true });
    const auth = s.bearer(await s.token());
    expect(await s.now(auth)).toBe(200);
    expect((await s.api("/api/v1/identity", undefined, auth)).body.signedIn).toBe(true);
    const events = await fetch(`${s.origin}/api/v1/events`, { headers: { "X-Klyro": "1", ...auth } });
    expect([events.status, events.headers.get("content-type")]).toEqual([200, expect.stringContaining("text/event-stream")]);
    await events.body?.cancel();
    const change = { kind: "config", key: "maxWorkingSessions", value: "3" };
    const options = await s.api("/api/v1/admin/sign", { action: change }, auth);
    const changed = await s.api("/api/v1/admin/config", { key: change.key, value: change.value, assertion: s.key.sign(options.body as { challenge: string }) }, auth);
    expect(changed.status).toBe(200);
    expect((await loadConfig(s.configFile)).config.maxWorkingSessions).toBe(3);
  });

  it("asks for nothing while sign-in is off, and has no sign-in to offer", async () => {
    const s = await gated({ config: SIGN_IN_OFF });
    expect(await s.now()).toBe(200);
    expect((await s.api("/api/v1/signin/options", {})).status).toBe(409);
    expect((await s.api("/api/v1/signin", { assertion: {} })).status).toBe(409);
    expect((await s.api("/api/v1/passkey/options", { code: await s.code() })).status).toBe(400);
    expect((await s.api("/api/v1/signout", {})).body).toEqual({ signedOut: true });
  });

  it("takes a token only on this page's own host and origin, and not after sign-out or once its device is gone", async () => {
    const s = await gated();
    const first = await s.token();
    expect((await s.send("GET", "/api/v1/now", { ...s.bearer(first), Host: s.numeric })).status).toBe(401);
    expect((await s.send("GET", "/api/v1/now", { ...s.bearer(first), Origin: "http://localhost:1" })).status).toBe(403);
    expect((await s.api("/api/v1/signout", {}, s.bearer(first))).body).toEqual({ signedOut: true });
    expect(await s.now(s.bearer(first))).toBe(401);
    const second = (await s.signIn()).body.token as string;
    expect(await s.now(s.bearer(second))).toBe(200);
    await writeFile(join(s.dir, "identity", "devices.json"), JSON.stringify({ version: 1, devices: [] }));
    expect(await s.stored("sessions")).toBe(1);
    expect(await s.now(s.bearer(second))).toBe(401);
  });

  it("answers GET /identity alike with remote access on and off", async () => {
    const s = await gated();
    for (const signIn of [true, false]) {
      const answers = [];
      for (const enabled of [true, false]) {
        await s.setConfig({ identity: { signIn }, remote: { enabled } });
        s.clock.advance(5_000);
        answers.push((await s.api("/api/v1/identity")).body);
      }
      expect(answers[0]).toEqual({ signIn, passkey: true, signedIn: false, recovery: SIGN_IN_RECOVERY });
      expect(answers[1]).toEqual(answers[0]);
    }
  });
});

describe("sign-in on the localhost page: signing in", () => {
  it("refuses another host, and starts no session there", async () => {
    const s = await gated();
    await s.token();
    const before = await s.stored("sessions");
    expect((await s.post("/api/v1/signin", { assertion: await s.assertion() }, { Host: s.numeric })).status).toBe(403);
    expect(await s.stored("sessions")).toBe(before);
  });

  it("refuses a signature made for an admin action, and one used before", async () => {
    const s = await gated();
    const auth = s.bearer(await s.token());
    const action = await s.api("/api/v1/admin/sign", { action: { kind: "admin", action: { id: "remote-off" } } }, auth);
    expect(action.status).toBe(200);
    expect((await s.api("/api/v1/signin", { assertion: s.key.sign(action.body as { challenge: string }) })).status).toBe(403);
    const assertion = await s.assertion();
    expect((await s.api("/api/v1/signin", { assertion })).status).toBe(200);
    expect((await s.api("/api/v1/signin", { assertion })).status).toBe(403);
  });

  it("does not look at the code before the passkey signed", async () => {
    const s = await gated();
    const code = await s.code();
    expect((await s.api("/api/v1/signin", { assertion: {}, code })).status).toBe(403);
    // More guesses than a code survives (ENROLL_MAX_TRIES is 5), with an assertion no passkey made.
    const garbage = async () => ({ ...(await s.assertion(new SoftAuthenticator(s.origin))), id: s.key.id, rawId: s.key.id });
    for (let i = 0; i < 6; i++) expect((await s.api("/api/v1/signin", { assertion: await garbage(), code: wrong })).status).toBe(403);
    expect((await s.signIn(code)).status).toBe(200);
  });

  it("refuses an assertion with an empty response, and starts no session", async () => {
    const s = await gated();
    expect((await s.api("/api/v1/signin", { assertion: { response: {} } })).status).toBe(403);
    expect([await s.stored("devices"), await s.stored("sessions")]).toEqual([0, 0]);
  });

  it("adds a passkey with no device record only with the right code, once", async () => {
    const s = await gated();
    const none = await s.signIn();
    expect(none).toMatchObject({ status: 403, body: { error: "run `klyro identity code` in a terminal and enter the code" } });
    const used = await s.code();
    await s.codes.take(used);
    expect((await s.signIn(used)).status).toBe(403);
    const code = await s.code();
    expect((await s.signIn(wrong)).status).toBe(403);
    expect([await s.stored("devices"), await s.stored("sessions")]).toEqual([0, 0]);
    const signedIn = await s.signIn(code);
    expect(signedIn).toMatchObject({ status: 200, body: { token: expect.any(String), expiresAt: expect.any(String) } });
    expect(await s.identity.devices()).toMatchObject([{ kind: "local-browser", label: "localhost browser", credentialId: s.key.id }]);
    // The device is known now, so the used code is told apart only without one.
    await s.identity.reset();
    expect((await s.signIn(code)).status).toBe(403);
  });

  it.each([false, true])("removes the client and key a passkey approved when it goes while its browser is recorded (the keys' step fails: %s)", async (fails) => {
    const logged: string[] = [];
    const s = await gated({ log: (line) => void logged.push(line) });
    await appWithKey(s.identity, s.key.id);
    const other = await appWithKey(s.identity, "other-passkey");
    const add = s.identity.addDevice.bind(s.identity);
    vi.spyOn(s.identity, "addDevice").mockImplementationOnce(async (input) => {
      const device = await add(input);
      // The passkey goes once its browser is written, before anything is cleaned up after it.
      await s.passkeys.remove();
      if (fails) await writeFile(s.identity.appKeys.file, "{");
      return device;
    });
    const refused = await s.signIn(await s.code());
    expect([refused.status, refused.body]).toEqual([403, { error: "that passkey is no longer registered; start again" }]);
    expect((await s.identity.clients.list()).map((c) => c.id)).toEqual([other.client]);
    expect(await s.stored("devices")).toBe(0);
    if (fails) {
      expect(logged.filter((l) => l.includes(s.identity.appKeys.file))).toHaveLength(1);
      expect(await readFile(s.identity.appKeys.file, "utf8")).toBe("{");
    } else expect(await s.identity.appKeys.list()).toEqual([other.key]);
  });

  it("keeps no device for a passkey removed while it signed in", async () => {
    const s = await gated();
    const add = s.identity.addDevice.bind(s.identity);
    vi.spyOn(s.identity, "addDevice").mockImplementation(async (input) => {
      // As `klyro passkey remove` does, both steps before the device is written.
      await s.passkeys.remove();
      await s.identity.removeForCredential(s.key.id);
      return add(input);
    });
    expect((await s.signIn(await s.code())).status).toBe(403);
    expect([await s.stored("devices"), await s.stored("sessions")]).toEqual([0, 0]);
  });
});

describe("sign-in on the localhost page: registering the passkey", () => {
  it("registers a first passkey only with the right code, and signs it in", async () => {
    const s = await gated({ passkey: false });
    const used = await s.code();
    await s.codes.take(used);
    for (const body of [{}, { code: wrong }, { code: used }]) expect((await s.api("/api/v1/passkey/options", body)).status, JSON.stringify(body)).toBe(403);
    const code = await s.code();
    expect((await s.api("/api/v1/passkey/options", { code: wrong })).status).toBe(403);
    const options = await s.api("/api/v1/passkey/options", { code });
    expect(options.status).toBe(200);
    const registered = await s.api("/api/v1/passkey/register", { response: s.key.register(options.body as { challenge: string }) });
    expect(registered).toMatchObject({ status: 200, body: { registered: true, token: expect.any(String), expiresAt: expect.any(String) } });
    expect(await s.identity.devices()).toMatchObject([{ credentialId: s.key.id, label: "localhost browser" }]);
    expect(await s.now(s.bearer(registered.body.token as string))).toBe(200);
  });

  it("takes an ML-DSA-44 passkey from the code to a signed answer, and names its kind beside an ES256 device's", async () => {
    const s = await gated({ passkey: false });
    const key = new SoftAuthenticator(s.origin, "localhost", "ML-DSA-44");
    const options = await s.api("/api/v1/passkey/options", { code: await s.code() });
    const registered = await s.api("/api/v1/passkey/register", { response: key.register(options.body as { challenge: string }) });
    expect(registered).toMatchObject({ status: 200, body: { registered: true, token: expect.any(String) } });
    const first = s.bearer(registered.body.token as string);
    expect((await s.api("/api/v1/signout", {}, first)).status).toBe(200);
    expect(await s.now(first)).toBe(401);
    const again = await s.api("/api/v1/signin", { assertion: await s.assertion(key) });
    expect(again.status).toBe(200);
    const auth = s.bearer(again.body.token as string);

    const { decision } = await s.inbox.store.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const answer = { chosen: "disk", note: "" };
    expect((await s.api("/api/v1/decisions/deploy/answer", { ...answer, digest: decision.digest }, auth)).status).toBe(409);
    const challenge = await s.api("/api/v1/decisions/deploy/challenge", answer, auth);
    const signed = await s.api("/api/v1/decisions/deploy/answer", { ...answer, digest: decision.digest, assertion: key.sign(challenge.body as { challenge: string }) }, auth);
    expect(signed.status, JSON.stringify(signed.body)).toBe(200);
    expect(await checkSignedAnswer(await s.inbox.store.get("deploy"), s.passkeys)).toEqual({ state: "signed" });

    await s.identity.addDevice({ kind: "remote-browser", label: "phone", credentialId: "fake-credential", publicKey: s.key.publicKey });
    const list = (await s.api("/api/v1/admin/devices", undefined, auth)).body.devices as DeviceRow[];
    expect(list.map((d) => [d.label, d.keyKind?.algorithm, d.keyKind?.quantumSafe])).toEqual([["localhost browser", "ML-DSA-44", true], ["phone", "ES256", false]]);
  });

  it("refuses another host before it takes the code or the challenge", async () => {
    const s = await gated({ passkey: false });
    const code = await s.code();
    expect((await s.post("/api/v1/passkey/options", { code }, { Host: s.numeric })).status).toBe(403);
    const options = await s.post("/api/v1/passkey/options", { code });
    expect(options.status).toBe(200);
    const response = s.key.register(options.body as { challenge: string });
    expect((await s.post("/api/v1/passkey/register", { response }, { Host: s.numeric })).status).toBe(403);
    expect((await s.post("/api/v1/passkey/register", { response })).status).toBe(200);
  });

  it("keeps the code while a passkey is registered", async () => {
    const s = await gated();
    const code = await s.code();
    expect((await s.api("/api/v1/passkey/options", { code })).status).toBe(403);
    expect((await s.signIn(code)).status).toBe(200);
  });

  it("refuses options issued before sign-in was turned on, and saves nothing", async () => {
    const s = await gated({ passkey: false, config: SIGN_IN_OFF });
    const options = await s.api("/api/v1/passkey/options", {});
    expect(options.status).toBe(200);
    await s.setConfig({ identity: { signIn: true } });
    s.clock.advance(5_000);
    expect((await s.api("/api/v1/passkey/register", { response: s.key.register(options.body as { challenge: string }) })).status).toBe(403);
    expect([await s.passkeyFile(), await s.stored("devices"), await s.stored("sessions")]).toEqual([undefined, 0, 0]);
  });

  it("refuses a response with nothing in it, with sign-in on and off", async () => {
    for (const config of [SIGN_IN_ON, SIGN_IN_OFF]) {
      const s = await gated({ passkey: false, config });
      expect((await s.api("/api/v1/passkey/register", { response: {} })).status, config).toBe(403);
      expect([await s.passkeyFile(), await s.stored("devices"), await s.stored("sessions")]).toEqual([undefined, 0, 0]);
    }
  });

  it("refuses a registration with an empty response, with sign-in on and off", async () => {
    for (const config of [SIGN_IN_ON, SIGN_IN_OFF]) {
      const s = await gated({ passkey: false, config });
      expect((await s.api("/api/v1/passkey/register", { response: { response: {} } })).status, config).toBe(403);
      expect([await s.passkeyFile(), await s.stored("devices"), await s.stored("sessions")]).toEqual([undefined, 0, 0]);
    }
  });

  it("moves the device to a replacement passkey, keeps its token and starts no session", async () => {
    const s = await gated();
    const auth = s.bearer(await s.token());
    const challenge = await s.api("/api/v1/admin/sign", { action: { kind: "admin", action: { id: "passkey-replace" } } }, auth);
    const replace = await s.api("/api/v1/admin/passkey/replace", { assertion: s.key.sign(challenge.body as { challenge: string }) }, auth);
    expect(replace.status).toBe(200);
    const next = new SoftAuthenticator(s.origin);
    const registered = await s.api("/api/v1/passkey/register", { response: next.register(replace.body.options as { challenge: string }) }, auth);
    expect(registered).toMatchObject({ status: 200, body: { registered: true } });
    expect(registered.body.token).toBeUndefined();
    expect((await s.identity.devices()).map((d) => d.credentialId)).toEqual([next.id]);
    expect(await s.stored("sessions")).toBe(1);
    expect(await s.now(auth)).toBe(200);
  });

  it("registers again with a code after `klyro passkey remove`", async () => {
    const s = await gated();
    const old = await s.token();
    // What `klyro passkey remove` calls (src/commands/decisions.ts).
    const removed = await s.passkeys.remove();
    await s.identity.removeForCredential(removed?.id ?? "");
    expect(await s.now(s.bearer(old))).toBe(401);
    expect((await s.api("/api/v1/identity")).body.passkey).toBe(false);
    const options = await s.api("/api/v1/passkey/options", { code: await s.code() });
    const registered = await s.api("/api/v1/passkey/register", { response: new SoftAuthenticator(s.origin).register(options.body as { challenge: string }) });
    expect(await s.now(s.bearer(registered.body.token as string))).toBe(200);
  });

  it("shows how to recover from an unreadable passkey.json, and takes no code for it", async () => {
    const s = await gated();
    const assertion = await s.assertion();
    await writeFile(join(s.dir, "passkey.json"), "{");
    expect(await s.api("/api/v1/identity")).toMatchObject({ status: 200, body: { passkey: false, recovery: SIGN_IN_RECOVERY } });
    const code = await s.code();
    expect((await s.api("/api/v1/passkey/options", { code })).status).not.toBe(200);
    expect((await s.api("/api/v1/signin", { assertion, code })).status).not.toBe(200);
    expect(await s.passkeyFile()).toBe("{");
    await expect(s.codes.take(code)).resolves.toBeUndefined();
  });
});

describe("sign-in on the localhost page: on by default", () => {
  const defaults = [["a config without identity", NO_IDENTITY], ["no config file", null]] as const;

  it.each(defaults)("refuses the API and the event stream without a token, with %s", async (_name, config) => {
    const s = await gated({ config, feed: true });
    expect(await s.now()).toBe(401);
    const events = await fetch(`${s.origin}/api/v1/events`, { headers: { "X-Klyro": "1" } });
    expect(events.status).toBe(401);
    await events.body?.cancel();
  });

  it.each(defaults)("signs in a passkey registered before only with a code, and records no device until then, with %s", async (_name, config) => {
    const s = await gated({ config });
    // The passkey is there before this start, as it is when an update restarts the inbox.
    await s.restart();
    expect((await s.api("/api/v1/identity")).body).toMatchObject({ signIn: true, passkey: true, signedIn: false });
    expect(await s.stored("devices")).toBe(0);
    expect(await s.signIn()).toMatchObject({ status: 403, body: { error: NEEDS_CODE } });
    expect(await s.stored("devices")).toBe(0);
    expect(await s.now(s.bearer(await s.token()))).toBe(200);
    expect(await s.stored("devices")).toBe(1);
  });

  it.each(defaults)("registers a first passkey only with a code, and signs it in, with %s", async (_name, config) => {
    const s = await gated({ config, passkey: false });
    expect(await s.api("/api/v1/passkey/options", {})).toMatchObject({ status: 403, body: { error: NEEDS_CODE } });
    const options = await s.api("/api/v1/passkey/options", { code: await s.code() });
    const registered = await s.api("/api/v1/passkey/register", { response: s.key.register(options.body as { challenge: string }) });
    expect(registered.status).toBe(200);
    expect(await s.now(s.bearer(registered.body.token as string))).toBe(200);
  });

  it("stays off while the config says false, and comes on within 5 seconds once that is gone", async () => {
    const changes: Array<(s: Awaited<ReturnType<typeof gated>>) => Promise<void>> = [(s) => rm(s.configFile), (s) => s.setConfig({})];
    for (const change of changes) {
      const s = await gated({ config: SIGN_IN_OFF });
      expect(await s.now()).toBe(200);
      await change(s);
      s.clock.advance(5_000);
      expect(await s.now()).toBe(401);
    }
  });
});

describe("sign-in on the localhost page: reading identity.signIn", () => {
  it("follows the config within 5 seconds, and at once when the clock went back", async () => {
    const s = await gated({ config: SIGN_IN_OFF });
    expect(await s.now()).toBe(200);
    await s.setConfig({ identity: { signIn: true } });
    s.clock.advance(4_999);
    expect(await s.now()).toBe(200);
    s.clock.advance(1);
    expect(await s.now()).toBe(401);
    await s.setConfig({ identity: { signIn: false } });
    s.clock.advance(5_000);
    expect(await s.now()).toBe(200);
    await s.setConfig({ identity: { signIn: true } });
    s.clock.advance(-1);
    expect(await s.now()).toBe(401);
  });

  it("reads the config once for requests that come together, and gives them all the new answer", async () => {
    const clock = new FakeClock();
    let signIn = false;
    let reads = 0;
    let release: () => void = () => {};
    let held: Promise<void> = Promise.resolve();
    const reader = signInConfig({ paths: { configFile: "/none" }, clock }, async () => {
      reads++;
      await held;
      return { config: parseConfig({ identity: { signIn } }), raw: {}, exists: true };
    });
    let asked = 0;
    const s = await gated({ signInConfig: { signInOn: () => (asked++, reader.signInOn()) } });
    expect(await s.now()).toBe(200);
    expect(reads).toBe(1);
    signIn = true;
    clock.advance(5_000);
    held = new Promise((resolve) => (release = resolve));
    asked = 0;
    const together = Promise.all([s.now(), s.now(), s.now()]);
    await vi.waitFor(() => expect(asked).toBe(3), { timeout: 10_000, interval: 5 });
    release();
    expect(await together).toEqual([401, 401, 401]);
    expect(reads).toBe(2);
  });

  it("stays on when the config is torn or deleted, and starts on when it never could be read", async () => {
    const torn = await gated();
    expect(await torn.now()).toBe(401);
    await writeFile(torn.configFile, "{");
    torn.clock.advance(5_000);
    expect(await torn.now()).toBe(401);
    const deleted = await gated();
    expect(await deleted.now()).toBe(401);
    await rm(deleted.configFile);
    deleted.clock.advance(5_000);
    expect(await deleted.now()).toBe(401);
    expect(await (await gated({ config: "{" })).now()).toBe(401);
    const rejects: SignInConfig = { signInOn: async () => Promise.reject(new Error("no")) };
    expect(await (await gated({ signInConfig: rejects })).now()).toBe(401);
    expect(await (await gated({ config: null })).now()).toBe(401);
  });

  it("does not turn off when a config that never read is deleted", async () => {
    const s = await gated({ config: "{" });
    expect(await s.now()).toBe(401);
    await rm(s.configFile);
    s.clock.advance(5_000);
    expect(await s.now()).toBe(401);
  });

  it("refuses a token once sessions.json does not parse", async () => {
    const s = await gated();
    const auth = s.bearer(await s.token());
    expect(await s.now(auth)).toBe(200);
    await writeFile(join(s.dir, "identity", "sessions.json"), "{");
    expect(await s.now(auth)).toBe(401);
  });
});

describe("klyro inbox serve with identity.signIn on", () => {
  /** Runs the real command in this process while `during` runs against its port. */
  async function serving(during: (at: { port: number; configFile: string; paths: Awaited<ReturnType<typeof tempPaths>>; clock: FakeClock; remote: Promise<number> }) => Promise<void>, prepare?: (paths: Awaited<ReturnType<typeof tempPaths>>) => Promise<void>) {
    const paths = await tempPaths();
    const clock = new FakeClock();
    await mkdir(paths.configDir, { recursive: true });
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(paths.configFile, SIGN_IN_ON);
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({ name: "klyro-worker-x", role: "worker", ref: "o/r#2", cwd: paths.stateDir, startedAt: "2026-12-10T10:00:00.000Z" });
    await prepare?.(paths);
    let out = "";
    let ran = false;
    // The port once the Tailscale listener serves; it rejects when the listener cannot start.
    const remote = new Promise<number>((resolve) => {
      listener.starting = resolve;
    });
    // Only the test that starts a Tailscale listener waits for it.
    remote.catch(() => {});
    const program = buildProgram({
      env: {},
      paths,
      clock,
      run: async (program, args) => (/tailscale$/i.test(program) && args[0] === "whois" ? { code: 0, stdout: WHOIS, stderr: "" } : { code: 1, stdout: "", stderr: "" }),
      out: (t) => {
        out += t;
      },
      fail: () => {},
      interactive: async () => 0,
      stdin: async () => "",
      untilStopped: async () => {
        await during({ port: Number(/localhost:(\d+)/.exec(out)?.[1]), configFile: paths.configFile, paths, clock, remote });
        ran = true;
      },
    });
    await program.parseAsync(["node", "klyro", "inbox", "serve", "--port", "0"]);
    expect(ran).toBe(true);
  }
  /** How a terminal whose first message has no token ends: its close code and what it was sent. */
  const terminalWithoutToken = async (port: number, headers: Record<string, string>) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/sessions/klyro-worker-x/terminal`, { headers });
    const messages: string[] = [];
    ws.on("message", (data) => messages.push(Buffer.from(data as Buffer).toString()));
    ws.on("open", () => ws.send(JSON.stringify({ cols: 80, rows: 24 })));
    const closed = await new Promise<number>((resolve, reject) => {
      ws.on("close", resolve);
      ws.on("error", reject);
    });
    return [closed, messages.map((m) => JSON.parse(m) as unknown)];
  };
  const REFUSED = [1008, [{ error: "not signed in, or no such session" }]];
  const nowStatus = async (port: number) => (await fetch(`http://localhost:${port}/api/v1/now`, { headers: { "X-Klyro": "1" } })).status;

  it("refuses the API and a session's terminal without a token", async () => {
    await serving(async ({ port }) => {
      expect(await nowStatus(port)).toBe(401);
      expect(await terminalWithoutToken(port, { Host: `localhost:${port}`, Origin: `http://localhost:${port}` })).toEqual(REFUSED);
    });
  });

  it("serves /mcp with its real services, to a client's live token only", async () => {
    await serving(async ({ port, paths, clock }) => {
      const origin = `http://localhost:${port}`;
      const call = (token?: string) =>
        fetch(`${origin}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tracks_list", arguments: {} } }),
        });
      const refused = await call();
      expect([refused.status, refused.headers.get("www-authenticate")]).toEqual([401, expect.stringContaining(`${origin}/.well-known/oauth-protected-resource/mcp`)]);
      const { clients } = new IdentityStore(paths.stateDir, clock);
      const client = await clients.register({ origin, redirectUris: ["http://127.0.0.1:4567/callback"] });
      if ("retryAfter" in client) throw new Error("no place for a client");
      await clients.confirm(client, { credentialId: "key", registered: async () => true, scopes: ["read"] });
      const tokens = await clients.startFamily(client.id, origin, { family: "fake-test-family", resource: `${origin}/mcp`, scopes: ["read"] });
      const answer = (await (await call(tokens?.accessToken)).json()) as { result: { structuredContent: unknown } };
      expect(answer.result.structuredContent).toEqual({ tracks: [] });
      await vi.waitFor(async () => expect((await clients.list())[0]?.lastSeenAt).toBeDefined());
    });
  });

  it("asks for a sign-in on both listeners with a config that does not name it, the full portal on, and still serves both pages' files", async () => {
    const device = { Host: `${HOST}:8443`, "X-Forwarded-For": "100.64.0.9", "Tailscale-User-Login": "owner@example.com", Origin: `https://${HOST}:8443` };
    const get = (port: number, path: string, headers: Record<string, string>) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.end();
      });
    try {
      await serving(
        async ({ port, remote }) => {
          const local = { Host: `localhost:${port}`, Origin: `http://localhost:${port}` };
          const remotePort = await remote;
          // One activity log for both.
          expect(activityOf.local).toBeInstanceOf(ActivityLog);
          expect(activityOf.remote).toBe(activityOf.local);
          for (const [at, headers] of [[port, local], [remotePort, device]] as const) {
            // /admin/config is served to a device only with the full portal on.
            for (const path of ["/api/v1/now", "/api/v1/admin/config"]) {
              expect(await get(at, path, { ...headers, "X-Klyro": "1" }), `${headers.Host} ${path}`).toEqual({ status: 401, body: expect.stringContaining("sign in first") });
            }
            expect(await terminalWithoutToken(at, headers), headers.Host).toEqual(REFUSED);
            expect(await get(at, "/board", headers), headers.Host).toEqual({ status: 200, body: "<!doctype html>app" });
            expect(await get(at, "/assets/app-1a2b.js", headers), headers.Host).toEqual({ status: 200, body: "console.log(1)" });
          }
        },
        async (paths) => {
          pages.uiDir = join(paths.stateDir, "ui");
          await mkdir(join(pages.uiDir, "assets"), { recursive: true });
          await writeFile(join(pages.uiDir, "index.html"), "<!doctype html>app");
          await writeFile(join(pages.uiDir, "assets", "app-1a2b.js"), "console.log(1)");
          await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", remote: { enabled: true, login: "owner@example.com", full: true } }));
          await writeFile(join(paths.stateDir, "remote-serve.json"), JSON.stringify({ host: HOST, port: 8443, backend: "http://127.0.0.1:0", adopted: false, addedAt: "2026-12-10T10:00:00.000Z" }));
        },
      );
    } finally {
      delete pages.uiDir;
    }
  });

  it("records no device at its start for a passkey registered before", async () => {
    await serving(
      async ({ port, paths }) => {
        const view = await fetch(`http://localhost:${port}/api/v1/identity`, { headers: { "X-Klyro": "1" } });
        expect(await view.json()).toMatchObject({ signIn: true, passkey: true, signedIn: false });
        await expect(readFile(join(paths.stateDir, "identity", "devices.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      },
      async (paths) => {
        await writeFile(paths.configFile, NO_IDENTITY);
        const origin = "http://localhost:6767";
        const signer = new Signer({ passkeys: new PasskeyStore(join(paths.stateDir, "passkey.json")), clock: new FakeClock(), origin });
        await signer.register(new SoftAuthenticator(origin).register(await signer.registrationOptions()) as never);
      },
    );
  });

  it("knows at its first start what was signed in or approved before, and tells of what comes after", async () => {
    const file = (paths: Awaited<ReturnType<typeof tempPaths>>) => new IdentityStore(paths.stateDir, new FakeClock()).notices;
    const { publicKey } = new SoftAuthenticator("http://localhost:6767");
    let known = "";
    await serving(
      async ({ paths }) => {
        expect(JSON.parse(await readFile(file(paths).file, "utf8"))).toEqual({ version: 1, settled: [known] });
        expect(await file(paths).open()).toEqual([]);
      },
      async (paths) => {
        known = `device:${(await new IdentityStore(paths.stateDir, new FakeClock()).addDevice({ kind: "remote-browser", label: "phone", credentialId: "fake-credential", publicKey })).id}`;
      },
    );
    await serving(
      async ({ port, paths }) => {
        expect(await nowStatus(port)).toBe(401);
        expect(await readFile(file(paths).file, "utf8")).toBe("{");
      },
      async (paths) => {
        await mkdir(join(paths.stateDir, "identity"), { recursive: true });
        await writeFile(file(paths).file, "{");
      },
    );
  });

  it("stays on when config.json is deleted before the first request", async () => {
    await serving(async ({ port, configFile }) => {
      await rm(configFile);
      expect(await nowStatus(port)).toBe(401);
    });
  });

  it("gates the Tailscale listener beside it, whose passkeys sign in only with a klyro identity code", async () => {
    let port = 0;
    const page = `https://${HOST}:8443`;
    const route = { host: HOST, port: 8443, backend: "http://127.0.0.1:0", adopted: false, addedAt: "2026-12-10T10:00:00.000Z" };
    const call = (path: string, init: { body?: unknown; token?: string } = {}) =>
      new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const data = init.body === undefined ? undefined : JSON.stringify(init.body);
        const headers = {
          Host: `${HOST}:8443`, "X-Forwarded-For": "100.64.0.9", "Tailscale-User-Login": "owner@example.com", "X-Klyro": "1", Origin: page, "Content-Type": "application/json",
          ...(init.token !== undefined ? { Authorization: `Bearer ${init.token}` } : {}),
        };
        const req = request({ host: "127.0.0.1", port, path, method: data === undefined ? "GET" : "POST", headers }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown> }));
        });
        req.on("error", reject);
        req.end(data);
      });
    await serving(
      async ({ paths, clock, remote }) => {
        port = await remote;
        expect((await call("/api/v1/now")).status).toBe(401);
        expect((await call("/mcp", { body: {} })).status).toBe(401);
        const signer = new Signer({ remoteKeys: remoteKeyStore({ paths, clock }), clock, origin: page });
        const phone = new SoftAuthenticator(page, HOST);
        await signer.register(phone.register(await signer.registrationOptions()) as never, { label: "phone" });
        const signIn = async (code: string) => call("/api/v1/signin", { body: { assertion: phone.sign((await call("/api/v1/signin/options", { body: {} })).body as { challenge: string }), code } });
        const enroll = (await enrollmentStore({ paths, clock }).issue()).code;
        expect((await signIn(enroll)).status).toBe(403);
        const signedIn = await signIn((await identityCodes({ paths, clock }).issue()).code);
        expect(signedIn.status).toBe(200);
        expect((await call("/api/v1/now", { token: signedIn.body.token as string })).status).toBe(200);
        const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
        expect((await call("/api/v1/meta")).status).toBe(401);
        expect(await call("/api/v1/meta", { token: signedIn.body.token as string })).toEqual({ status: 200, body: { version, apiVersion: "1", oldestAppApi: "1" } });
      },
      async (paths) => {
        await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: true }, remote: { enabled: true, login: "owner@example.com" } }));
        await writeFile(join(paths.stateDir, "remote-serve.json"), JSON.stringify(route));
      },
    );
  });
});

const post = (action: unknown, assertion?: unknown) => ({ action, ...(assertion !== undefined ? { assertion } : {}) });
const EVERYWHERE = { id: "sign-out-everywhere" };

/** A page with two browsers signed in: this one with the Mac's passkey, and another device with a session of its own. */
async function devicesRig(options: Parameters<typeof gated>[0] = {}) {
  const s = await gated({ feed: true, ...options });
  const mine = await s.token();
  const own = (await s.identity.devices())[0]!;
  const publicKey = (await s.passkeys.read())?.publicKey ?? "";
  const other = await s.identity.addDevice({ kind: "remote-browser", label: "<b>phone</b>", credentialId: "fake-credential", publicKey });
  const others = (await s.identity.startSession(other.id, s.origin)).token;
  const auth = s.bearer(mine);
  const sign = async (action: unknown) => s.key.sign((await s.api("/api/v1/admin/sign", { action: { kind: "admin", action } }, auth)).body as { challenge: string });
  const act = (action: unknown, assertion?: unknown) => s.api("/api/v1/admin/devices", post(action, assertion), auth);
  const log = async () => (await readFile(join(s.dir, "settings.log"), "utf8").catch(() => "")).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { by: string; command: string });
  const files = () => Promise.all(["devices", "sessions"].map((n) => readFile(join(s.dir, "identity", `${n}.json`), "utf8")));
  return { ...s, mine, own, other, others, auth, sign, act, log, files };
}

describe("the signed-in devices", () => {
  it("lists each with its live sessions, marks the caller's, and tells no secret", async () => {
    const s = await devicesRig();
    const list = await s.api("/api/v1/admin/devices", undefined, s.auth);
    const at = expect.any(String);
    expect(list).toMatchObject({ status: 200 });
    expect(list.body).toEqual({
      devices: [
        { id: s.own.id, kind: "local-browser", label: "localhost browser", enrolledAt: at, lastSeenAt: at, sessions: 1, current: true, keyKind: { algorithm: "ES256", quantumSafe: false } },
        { id: s.other.id, kind: "remote-browser", label: "<b>phone</b>", enrolledAt: at, lastSeenAt: at, sessions: 1, current: false, keyKind: { algorithm: "ES256", quantumSafe: false } },
      ],
      clients: [],
      keys: [],
    });
    const sessions = (JSON.parse((await s.files())[1] ?? "") as { sessions: Array<{ hash: string }> }).sessions;
    for (const secret of [s.mine, s.others, s.key.id, "fake-credential", ...sessions.map((x) => x.hash)]) expect(JSON.stringify(list.body)).not.toContain(secret);
    s.clock.advance(12 * 60 * 60_000);
    const again = (await s.signIn()).body.token as string;
    expect(((await s.api("/api/v1/admin/devices", undefined, s.bearer(again))).body.devices as Array<{ sessions: number }>).map((d) => d.sessions)).toEqual([1, 0]);
  });

  it("revokes another browser at once, which signs in again only with a code", async () => {
    const s = await devicesRig();
    expect(await s.now(s.bearer(s.others))).toBe(200);
    const revoke = { id: "device-revoke", device: s.other.id };
    const answer = await s.act(revoke, await s.sign(revoke));
    expect(answer.status).toBe(200);
    expect((answer.body.devices as Array<{ id: string }>).map((d) => d.id)).toEqual([s.own.id]);
    expect([await s.now(s.bearer(s.others)), await s.now(s.auth)]).toEqual([401, 200]);

    const self = { id: "device-revoke", device: s.own.id };
    const last = await s.act(self, await s.sign(self));
    expect(last).toMatchObject({ status: 200, body: { devices: [] } });
    expect(await s.now(s.auth)).toBe(401);
    expect(await s.signIn()).toMatchObject({ status: 403, body: { error: NEEDS_CODE } });
    expect((await s.signIn(await s.code())).status).toBe(200);
    expect(await s.log()).toEqual([
      expect.objectContaining({ by: "page", command: `the Access page: revoking device ${s.other.id.slice(0, 8)} (no CLI command)` }),
      expect.objectContaining({ by: "page", command: `the Access page: revoking device ${s.own.id.slice(0, 8)} (no CLI command)` }),
    ]);
  });

  it("signs out everywhere, the caller too, and the passkey signs in again with no code", async () => {
    const s = await devicesRig();
    const answer = await s.act(EVERYWHERE, await s.sign(EVERYWHERE));
    expect(answer.status).toBe(200);
    expect((answer.body.devices as Array<{ sessions: number; current: boolean }>).map((d) => [d.sessions, d.current])).toEqual([[0, false], [0, false]]);
    expect([await s.now(s.auth), await s.now(s.bearer(s.others))]).toEqual([401, 401]);
    expect((await s.signIn()).status).toBe(200);
    expect(await s.log()).toEqual([expect.objectContaining({ command: "the Access page: signing out everywhere (no CLI command)" })]);
  });

  it("says on stderr, with no log of its own, that settings.log took no line, and the revoke stands", async () => {
    const s = await devicesRig();
    await mkdir(join(s.dir, "settings.log"));
    const action = { id: "device-revoke", device: s.other.id };
    const assertion = await s.sign(action);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const answer = await s.act(action, assertion);
      expect(answer.status).toBe(200);
      expect(stderr.mock.calls.map(([line]) => String(line))).toContainEqual(expect.stringContaining("is done, but settings.log has no line for it: EISDIR"));
    } finally {
      stderr.mockRestore();
    }
    expect(await s.now(s.bearer(s.others))).toBe(401);
  });

  it("changes nothing without a signature over exactly the action, with one used before, or for an unknown id", async () => {
    const s = await devicesRig();
    const own = { id: "device-revoke", device: s.own.id };
    const other = { id: "device-revoke", device: s.other.id };
    const unknown = { id: "device-revoke", device: "00000000-0000-0000-0000-000000000000" };
    const before = await s.files();
    for (const action of [other, EVERYWHERE]) {
      expect((await s.act(action)).status).toBe(403);
      for (const signed of [own, action === other ? EVERYWHERE : other, { id: "remote-key-remove", key: s.own.id }]) expect((await s.act(action, await s.sign(signed))).status, JSON.stringify([action, signed])).toBe(403);
    }
    const missing = await s.act(unknown, await s.sign(unknown));
    expect([missing.status, missing.body.error]).toEqual([409, expect.stringContaining("no device has the id")]);
    expect((await s.act({ id: "remote-off" })).status).toBe(400);
    expect(await s.files()).toEqual(before);
    expect(await s.log()).toEqual([]);
    const once = await s.sign(EVERYWHERE);
    expect((await s.act(EVERYWHERE, once)).status).toBe(200);
    const back = (await s.signIn()).body.token as string;
    expect((await s.api("/api/v1/admin/devices", post(EVERYWHERE, once), s.bearer(back))).status).toBe(403);
    expect(await s.now(s.bearer(back))).toBe(200);
    expect(await s.log()).toHaveLength(1);
  });
});

describe("the approved clients", () => {
  const TAILSCALE = `https://${HOST}:8443`;
  const CALLBACK = "http://127.0.0.1:4567/callback";
  const APP = "sh.klyro.app:/oauth/callback";
  const NAME = "MARKER-client\u202e<b>";
  const UNREADABLE = "the OAuth clients could not be read, so nothing was revoked; Klyro's log has the reason";
  const revokeOf = (client: string) => ({ id: "client-revoke", client });
  const gone = (id: string) => `no approved client has the id ${id}; it may be revoked already`;

  /** Beside two browsers: an MCP client approved on the localhost page, the app on the Tailscale page, each with tokens, and a client that waits. */
  async function clientsRig() {
    const logged: string[] = [];
    const s = await devicesRig({ mcp: {}, log: (line) => void (line.includes("OAuth clients") && logged.push(line)) });
    const { clients } = s.identity;
    const register = async (origin: string, redirectUri: string, name?: string) => {
      const client = await clients.register({ origin, redirectUris: [redirectUri], name });
      if ("retryAfter" in client) throw new Error("no place for a client");
      return client;
    };
    const approved = async (origin: string, redirectUri: string, resource: string, scopes: ReadonlyArray<"read" | "records">, name?: string) => {
      const client = await register(origin, redirectUri, name);
      expect(await clients.confirm(client, { credentialId: s.key.id, registered: async () => true, scopes })).toBe("confirmed");
      const tokens = await clients.startFamily(client.id, origin, { family: `fake-family-${client.id}`, resource, scopes });
      if (tokens === undefined) throw new Error("no tokens");
      return { id: client.id, origin, resource, ...tokens };
    };
    const mcp = await approved(s.origin, CALLBACK, `${s.origin}/mcp`, ["read", "records"], NAME);
    const app = await approved(TAILSCALE, APP, `${TAILSCALE}/api/v1`, ["read"]);
    const waiting = await register(s.origin, CALLBACK, "waits");
    const file = join(s.dir, "identity", "oauth.json");
    const text = () => readFile(file, "utf8");
    const view = async () => s.api("/api/v1/admin/devices", undefined, s.auth);
    const mcpStatus = async (token: string) => (await s.send("POST", "/mcp", { ...s.bearer(token), "X-Klyro": undefined, Accept: "application/json, text/event-stream" }, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))).status;
    return { ...s, logged, clients, mcp, app, waiting, file, text, view, mcpStatus };
  }
  const idsIn = (body: Record<string, unknown>) => (body.clients as Array<{ id: string }>).map((c) => c.id);

  it("lists the approved ones of both pages beside the devices, and tells no secret", async () => {
    const s = await clientsRig();
    expect(await s.mcpStatus(s.mcp.accessToken)).toBe(200);
    await s.clients.idle();
    const answer = await s.view();
    const at = expect.any(String);
    expect(answer.status).toBe(200);
    expect(answer.body.devices).toHaveLength(2);
    expect(answer.body.clients).toEqual([
      { id: s.mcp.id, name: "MARKER-client\\u202e<b>", kind: "mcp", page: "localhost", redirectUris: [CALLBACK], scopes: ["read", "records"], approvedAt: at, lastSeenAt: at },
      { id: s.app.id, kind: "app", page: "tailscale", redirectUris: [APP], scopes: ["read"], approvedAt: at },
    ]);
    const body = JSON.stringify(answer.body);
    const stored = JSON.parse(await s.text()) as { clients: Array<{ origin: string; approval?: { credentialId: string }; family?: { name: string; refresh: string; access: Array<{ hash: string }> } }> };
    const secrets = stored.clients.flatMap((c) => [c.origin, c.approval?.credentialId, c.family?.name, c.family?.refresh, ...(c.family?.access ?? []).map((a) => a.hash)]).filter((x) => x !== undefined);
    expect(secrets.length).toBeGreaterThan(8);
    for (const secret of [...secrets, s.mcp.accessToken, s.mcp.refreshToken, s.app.accessToken, s.app.refreshToken, s.waiting.id]) expect(body).not.toContain(secret);
  });

  it("revokes one with its tokens, and leaves every other client, device and session", async () => {
    const s = await clientsRig();
    const before = await s.files();
    const [, app, waiting] = (JSON.parse(await s.text()) as { clients: unknown[] }).clients;
    expect(await s.mcpStatus(s.mcp.accessToken)).toBe(200);
    await s.clients.idle();
    const action = revokeOf(s.mcp.id);
    const answer = await s.act(action, await s.sign(action));
    expect(answer.status).toBe(200);
    expect(idsIn(answer.body)).toEqual([s.app.id]);
    expect(await s.mcpStatus(s.mcp.accessToken)).toBe(401);
    expect(await s.clients.refresh(s.mcp.id, s.mcp.origin, s.mcp.refreshToken, {})).toBe("invalid_client");
    expect((JSON.parse(await s.text()) as { clients: unknown[] }).clients).toEqual([app, waiting]);
    expect(await s.clients.check(s.app.accessToken, s.app.resource)).toMatchObject({ client: { id: s.app.id } });
    expect(await s.files()).toEqual(before);
    expect(await s.now(s.bearer(s.others))).toBe(200);
    const log = await s.log();
    expect(log).toEqual([expect.objectContaining({ by: "page", command: `the Access page: revoking client ${s.mcp.id.slice(0, 8)} (klyro identity clients revoke)` })]);
    expect(JSON.stringify([log, s.logged])).not.toContain("MARKER");
  });

  it("revokes the app with its signing key, and leaves another client's", async () => {
    const s = await clientsRig();
    await addKey(s.identity, s.app.id);
    const other = await addKey(s.identity, s.mcp.id);
    const action = revokeOf(s.app.id);
    expect((await s.act(action, await s.sign(action))).status).toBe(200);
    expect(await s.identity.appKeys.list()).toEqual([other]);
  });

  it("removes no key when the client's step fails", async () => {
    const s = await clientsRig();
    const key = await addKey(s.identity, s.app.id);
    const before = await s.text();
    const action = revokeOf(s.app.id);
    const signed = await s.sign(action);
    await hold(s.file);
    expect((await s.act(action, signed)).status).toBe(500);
    expect([await s.text(), await s.identity.appKeys.list(), await s.log()]).toEqual([before, [key], []]);
  });

  it.each(["held", "damaged"])("says that the client was revoked and what remains when the keys' file is %s", async (how) => {
    const s = await clientsRig();
    const key = await addKey(s.identity, s.app.id);
    const action = revokeOf(s.app.id);
    const signed = await s.sign(action);
    if (how === "held") await hold(s.identity.appKeys.file);
    else await writeFile(s.identity.appKeys.file, "{");
    const answer = await s.act(action, signed);
    expect(answer.status).toBe(500);
    const text = String(answer.body.error);
    expect(text).toMatch(/^The client was revoked/);
    if (how === "held") {
      expect(text).toContain(HELD);
      expect(text).toContain(`\`klyro remote keys remove ${key.id.slice(0, 12)}\``);
      expect(text).not.toMatch(/move it away|Restore/);
    } else expect(text).toContain(DAMAGED);
    expect(text).not.toContain(s.dir);
    expect((await s.clients.list()).map((c) => c.id)).toEqual([s.mcp.id, s.waiting.id]);
    expect(await s.log()).toEqual([expect.objectContaining({ by: "page", command: `the Access page: revoking client ${s.app.id.slice(0, 8)} (klyro identity clients revoke)` })]);
  });

  it("changes nothing without a signature over exactly this action, or with one used before", async () => {
    const s = await clientsRig();
    const action = revokeOf(s.mcp.id);
    const before = await s.text();
    expect((await s.act(action)).status).toBe(403);
    for (const signed of [revokeOf(s.app.id), { id: "device-revoke", device: s.mcp.id }]) expect((await s.act(action, await s.sign(signed))).status, JSON.stringify(signed)).toBe(403);
    expect(await s.text()).toBe(before);
    const once = await s.sign(action);
    expect((await s.act(action, once)).status).toBe(200);
    const after = await s.text();
    expect((await s.act(action, once)).status).toBe(403);
    expect(await s.text()).toBe(after);
    expect(await s.log()).toHaveLength(1);
  });

  it("answers 409 for an unknown or a waiting client, and 400 for the start of an id", async () => {
    const s = await clientsRig();
    const before = await s.text();
    for (const id of ["00000000-0000-4000-8000-000000000000", s.waiting.id]) {
      const answer = await s.act(revokeOf(id), await s.sign(revokeOf(id)));
      expect([answer.status, answer.body.error], id).toEqual([409, gone(id)]);
    }
    const signed = await s.sign(revokeOf(s.mcp.id));
    for (const length of [6, 8, 35]) expect((await s.act(revokeOf(s.mcp.id.slice(0, length)), signed)).status, String(length)).toBe(400);
    expect(await s.text()).toBe(before);
    expect(await s.log()).toEqual([]);
  });

  it("answers the same 409 when the client goes between the look and the removal", async () => {
    const s = await clientsRig();
    const action = revokeOf(s.mcp.id);
    const signed = await s.sign(action);
    vi.spyOn(s.clients, "remove").mockResolvedValueOnce({ matches: 0 });
    const answer = await s.act(action, signed);
    expect([answer.status, answer.body.error]).toEqual([409, gone(s.mcp.id)]);
    expect(await s.log()).toEqual([]);
  });

  it("still lists and revokes the devices when the clients' file does not parse, and says that no client was revoked", async () => {
    const s = await clientsRig();
    await writeFile(s.file, "{");
    const answer = await s.view();
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.body)).toEqual(["devices", "keys"]);
    expect(answer.body.devices).toHaveLength(2);
    expect(s.logged).toEqual([expect.stringContaining("the OAuth clients could not be read")]);

    const action = revokeOf(s.mcp.id);
    const failed = await s.act(action, await s.sign(action));
    expect([failed.status, failed.body]).toEqual([500, { error: UNREADABLE }]);
    expect(s.logged).toEqual([expect.any(String), expect.stringContaining(s.file)]);
    expect(await s.log()).toEqual([]);

    const device = { id: "device-revoke", device: s.other.id };
    const revoked = await s.act(device, await s.sign(device));
    expect([revoked.status, Object.keys(revoked.body)]).toEqual([200, ["devices", "keys"]]);
    expect(await s.now(s.bearer(s.others))).toBe(401);
    const everywhere = await s.act(EVERYWHERE, await s.sign(EVERYWHERE));
    expect(everywhere.status).toBe(200);
    expect(await s.now(s.auth)).toBe(401);
    expect(JSON.stringify([answer.body, failed.body, revoked.body, everywhere.body])).not.toContain(s.dir);
    expect(await s.text()).toBe("{");
  });

  it("says the same when the file breaks between the look and the removal", async () => {
    const s = await clientsRig();
    const action = revokeOf(s.mcp.id);
    const signed = await s.sign(action);
    const remove = s.clients.remove.bind(s.clients);
    vi.spyOn(s.clients, "remove").mockImplementationOnce(async (id) => (await writeFile(s.file, "{"), remove(id)));
    const failed = await s.act(action, signed);
    expect([failed.status, failed.body]).toEqual([500, { error: UNREADABLE }]);
    expect(await s.log()).toEqual([]);
  });

  it("lists no clients, and never fewer, when one of them cannot be shown", async () => {
    const s = await clientsRig();
    const file = JSON.parse(await s.text()) as { clients: Array<{ origin: string }> };
    file.clients[1]!.origin = "nowhere";
    await writeFile(s.file, JSON.stringify(file));
    const answer = await s.view();
    expect([answer.status, Object.keys(answer.body)]).toEqual([200, ["devices", "keys"]]);
    expect(answer.body.devices).toHaveLength(2);
    expect(s.logged).toHaveLength(1);
  });
});

describe("confirming a new device or client from the Inbox", () => {
  const NEW_DEVICE = "this device is new itself; confirm it on Klyro's Mac or from a device you confirmed before, or first revoke the devices you no longer use in Settings > Access";
  const GONE = "there is no such device or client to confirm; it may be revoked already";
  const settleOf = (notice: string) => ({ id: "settle-notice", notice });

  /** The two browsers of `devicesRig`, neither confirmed, and an approved client. */
  async function noticeRig() {
    const logged: string[] = [];
    const s = await devicesRig({ log: (line) => void logged.push(line) });
    const client = await s.identity.clients.register({ origin: s.origin, name: "MARKER", redirectUris: ["http://127.0.0.1:4567/callback"] });
    if ("retryAfter" in client) throw new Error("no place for a client");
    await s.identity.clients.confirm(client, { credentialId: s.key.id, registered: async () => true, scopes: ["read"] });
    const file = s.identity.notices.file;
    const text = () => readFile(file, "utf8").catch(() => undefined);
    const items = async (auth = s.auth) => ((await s.api("/api/v1/now", undefined, auth)).body.needsYou as Array<{ id: string; kind: string }>).filter((n) => n.kind === "access").map((n) => n.id);
    const ids = { own: `device:${s.own.id}`, other: `device:${s.other.id}`, client: `client:${client.id}` };
    return { ...s, logged, file, text, items, ids, client };
  }

  it("shows a browser that signed in with a code, or registered its passkey with one, once, and counts it", async () => {
    const seeded = async (s: Awaited<ReturnType<typeof gated>>) => s.identity.notices.seed(() => {});
    const access = async (s: Awaited<ReturnType<typeof gated>>, token: string) => {
      const now = (await s.api("/api/v1/now", undefined, s.bearer(token))).body.needsYou as Array<{ id: string; kind: string }>;
      expect((await s.api("/api/v1/now/waiting", undefined, s.bearer(token))).body.waiting).toBe(now.length);
      return now.filter((n) => n.kind === "access").map((n) => n.id);
    };
    const signedIn = await gated();
    await seeded(signedIn);
    const first = await signedIn.token();
    const id = `device:${(await signedIn.identity.devices())[0]?.id}`;
    expect(await access(signedIn, first)).toEqual([id]);
    expect(await access(signedIn, (await signedIn.signIn()).body.token as string)).toEqual([id]);

    const registers = await gated({ passkey: false });
    await seeded(registers);
    const options = await registers.api("/api/v1/passkey/options", { code: await registers.code() });
    const done = await registers.api("/api/v1/passkey/register", { response: registers.key.register(options.body as { challenge: string }) });
    expect(await access(registers, done.body.token as string)).toEqual([`device:${(await registers.identity.devices())[0]?.id}`]);
  });

  it("takes each item away with a signature, once, and leaves every device, client and session", async () => {
    const s = await noticeRig();
    const before = await s.files();
    expect(await s.items()).toEqual([s.ids.own, s.ids.other, s.ids.client]);
    for (const [i, id] of [s.ids.own, s.ids.other, s.ids.client].entries()) {
      const answer = await s.act(settleOf(id), await s.sign(settleOf(id)));
      expect(answer.status, id).toBe(200);
      expect([answer.body.devices, answer.body.clients].map((l) => (l as unknown[]).length)).toEqual([2, 1]);
      expect(await s.items()).toEqual([s.ids.own, s.ids.other, s.ids.client].slice(i + 1));
    }
    const once = await s.text();
    expect((await s.act(settleOf(s.ids.own), await s.sign(settleOf(s.ids.own)))).status).toBe(200);
    expect(await s.text()).toBe(once);
    expect(await s.files()).toEqual(before);
    const line = (what: string, id: string) => expect.objectContaining({ by: "page", command: `the Inbox: confirming ${what} ${id.slice(0, 8)} (no CLI command)` });
    expect(await s.log()).toEqual([line("device", s.own.id), line("device", s.other.id), line("client", s.client.id)]);
  });

  it("changes nothing without a signature over exactly this notice, or with one used before", async () => {
    const s = await noticeRig();
    const action = settleOf(s.ids.other);
    expect((await s.act(action)).status).toBe(403);
    for (const signed of [settleOf(s.ids.own), settleOf(s.ids.client), { id: "device-revoke", device: s.other.id }]) expect((await s.act(action, await s.sign(signed))).status, JSON.stringify(signed)).toBe(403);
    expect(await s.text()).toBeUndefined();
    const once = await s.sign(action);
    expect((await s.act(action, once)).status).toBe(200);
    const after = await s.text();
    expect((await s.act(action, once)).status).toBe(403);
    expect(await s.text()).toBe(after);
    expect(await s.log()).toHaveLength(1);
  });

  it("answers 409 for what is not there or waits, and 400 for a text of another form", async () => {
    const s = await noticeRig();
    const waiting = await s.identity.clients.register({ origin: s.origin, redirectUris: ["http://127.0.0.1:4567/callback"] });
    if ("retryAfter" in waiting) throw new Error("no place for a client");
    for (const id of ["device:00000000-0000-4000-8000-000000000000", `client:${waiting.id}`]) {
      const answer = await s.act(settleOf(id), await s.sign(settleOf(id)));
      expect([answer.status, answer.body.error], id).toEqual([409, GONE]);
    }
    for (const id of [s.own.id, `session:${s.own.id}`, `device:${s.own.id.slice(0, 8)}`]) expect((await s.act(settleOf(id))).status, id).toBe(400);
    expect([await s.text(), await s.log()]).toEqual([undefined, []]);
  });

  it("answers 409 while sign-in is off, and shows no item", async () => {
    const s = await noticeRig();
    await s.setConfig({ identity: { signIn: false } });
    s.clock.advance(5_000);
    expect(await s.items()).toEqual([]);
    const answer = await s.act(settleOf(s.ids.own), await s.sign(settleOf(s.ids.own)));
    expect([answer.status, answer.body.error]).toEqual([409, "sign-in is off, so there is nothing to confirm"]);
    expect(await s.text()).toBeUndefined();
  });

  it("refuses a new device beside the Mac's own browser", async () => {
    const s = await noticeRig();
    const action = settleOf(s.ids.other);
    const answer = await s.api("/api/v1/admin/devices", post(action, await s.sign(action)), s.bearer(s.others));
    expect([answer.status, answer.body.error]).toEqual([409, NEW_DEVICE]);
    expect([await s.text(), await s.log()]).toEqual([undefined, []]);
  });

  it("answers 403 when the session ends between the route's check and the settle", async () => {
    const s = await noticeRig();
    const action = settleOf(s.ids.own);
    const signed = await s.sign(action);
    const settle = s.identity.notices.settle.bind(s.identity.notices);
    vi.spyOn(s.identity.notices, "settle").mockImplementationOnce(async (id, caller) => (await s.identity.endAllSessions(), settle(id, caller)));
    expect((await s.act(action, signed)).status).toBe(403);
    expect([await s.text(), await s.log()]).toEqual([undefined, []]);
  });

  it("answers 500 with no path for a client while the clients cannot be read, and still confirms a device", async () => {
    const s = await noticeRig();
    await writeFile(s.identity.clients.file, "{");
    const failed = await s.act(settleOf(s.ids.client), await s.sign(settleOf(s.ids.client)));
    expect([failed.status, failed.body]).toEqual([500, { error: "the OAuth clients could not be read, so nothing was confirmed; Klyro's log has the reason" }]);
    expect(s.logged.filter((l) => l.includes(s.identity.clients.file))).toHaveLength(1);
    expect(await s.log()).toEqual([]);
    expect((await s.act(settleOf(s.ids.own), await s.sign(settleOf(s.ids.own)))).status).toBe(200);
  });
});

describe("an open event stream", () => {
  interface Stream {
    readonly status: number;
    /** Whether the server ended the answer; `cut` once the connection is gone. */
    readonly ended: () => boolean;
    readonly cut: Promise<void>;
    readonly leave: () => void;
  }
  /** Opens the stream; one that is `deaf` never reads what comes. */
  const listen = (port: number, token?: string, deaf = false) =>
    new Promise<Stream>((resolve, reject) => {
      const headers = { Host: `localhost:${port}`, "X-Klyro": "1", ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}) };
      // A connection of its own: a pooled one may be the one a stream before it was just ended on.
      const req = request({ host: "127.0.0.1", port, path: "/api/v1/events", headers, agent: false }, (res) => {
        let over = false;
        const cut = new Promise<void>((done) => res.socket.once("close", () => done()));
        res.on("end", () => (over = true));
        res.on("error", () => {});
        if (!deaf) res.resume();
        resolve({ status: res.statusCode ?? 0, ended: () => over, cut, leave: () => req.destroy() });
      });
      req.on("error", reject);
      req.end();
    });
  const settle = async (done: () => boolean) => {
    for (let i = 0; i < 2_000 && !done(); i++) await new Promise((r) => setImmediate(r));
  };

  type Rig = Awaited<ReturnType<typeof devicesRig>>;
  const outside = (s: Rig) => new IdentityStore(s.dir, s.clock);
  /** What ends this browser's session through the page's own server: at once. */
  const here: Array<[string, (s: Rig) => Promise<unknown>]> = [
    ["a sign-out", (s) => s.api("/api/v1/signout", {}, s.auth)],
    ["signing out everywhere", async (s) => s.act(EVERYWHERE, await s.sign(EVERYWHERE))],
    ["a revoke", async (s) => s.act({ id: "device-revoke", device: s.own.id }, await s.sign({ id: "device-revoke", device: s.own.id }))],
  ];
  /** The same by another process, by time, or by files nobody can read: at the next look. */
  const elsewhere: Array<[string, (s: Rig) => Promise<unknown>]> = [
    ["a sign-out by another process", (s) => outside(s).endSession(s.mine)],
    ["a revoke by another process", (s) => outside(s).revokeDevice(s.own.id)],
    ["the passkey's removal", async (s) => (await s.passkeys.remove(), await outside(s).removeForCredential(s.key.id))],
  ];
  /** These end every session. */
  const all: Array<[string, (s: Rig) => Promise<unknown>]> = [
    ["a reset", (s) => outside(s).reset()],
    ["12 hours without use", async (s) => s.clock.advance(12 * 60 * 60_000)],
    ["a sessions file that does not parse", (s) => writeFile(join(s.dir, "identity", "sessions.json"), "{")],
    ["a devices file that does not parse", (s) => writeFile(join(s.dir, "identity", "devices.json"), "{")],
  ];

  it.each(here)("ends at once after %s", async (name, cause) => {
    const s = await devicesRig();
    const [mine, others] = [await listen(s.server.port, s.mine), await listen(s.server.port, s.others)];
    expect([mine.status, others.status]).toEqual([200, 200]);
    await cause(s);
    // No look of the timer ran.
    await settle(mine.ended);
    expect(mine.ended()).toBe(true);
    await mine.cut;
    const everywhere = name === "signing out everywhere";
    if (everywhere) await settle(others.ended);
    expect(others.ended()).toBe(everywhere);
    others.leave();
  });

  it.each([...elsewhere, ...all])("ends at the next look after %s, with the feed's own poll held", async (name, cause) => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    const s = await devicesRig({ feedDeps: { registry: { list: async () => (await held, []) } } });
    const [mine, others] = [await listen(s.server.port, s.mine), await listen(s.server.port, s.others)];
    expect(s.open.timers()).toHaveLength(1);
    expect(s.open.timers()[0]).toBeLessThan(5_000);
    await s.open.turn();
    await settle(mine.ended);
    expect(mine.ended()).toBe(false);
    await cause(s);
    await s.open.turn();
    await settle(mine.ended);
    expect(mine.ended()).toBe(true);
    const every = all.some(([n]) => n === name);
    if (every) await settle(others.ended);
    expect(others.ended()).toBe(every);
    others.leave();
    await others.cut;
    await settle(() => s.open.timers().length === 0);
    expect(s.open.timers()).toEqual([]);
    release();
  });

  it("does not keep its session alive, and ends 7 days after the sign-in however much it is used", async () => {
    const s = await devicesRig();
    const mine = await listen(s.server.port, s.mine);
    for (let hour = 0; hour < 7 * 24; hour += 8) {
      expect(await s.now(s.auth), `${hour}`).toBe(200);
      await s.open.turn();
      expect(mine.ended()).toBe(false);
      s.clock.advance(8 * 60 * 60_000);
    }
    await s.open.turn();
    await settle(mine.ended);
    expect(mine.ended()).toBe(true);
  });

  it("stays open through a reset while sign-in is off, and ends within 10 seconds of sign-in turned on, or once nobody can say", async () => {
    const off = await gated({ feed: true, config: SIGN_IN_OFF });
    const stream = await listen(off.server.port);
    await off.identity.reset();
    await off.open.turn();
    await settle(stream.ended);
    expect(stream.ended()).toBe(false);
    await off.setConfig({ identity: { signIn: true } });
    off.clock.advance(4_000);
    await off.open.turn();
    off.clock.advance(4_000);
    await off.open.turn();
    await settle(stream.ended);
    expect(stream.ended()).toBe(true);

    let fails = false;
    const unsure = await gated({ feed: true, signInConfig: { signInOn: async () => { if (fails) throw new Error("no"); return false; } } });
    const open = await listen(unsure.server.port);
    await unsure.open.turn();
    fails = true;
    await unsure.open.turn();
    await settle(open.ended);
    expect(open.ended()).toBe(true);
  });

  it("frees its place at once, and is cut when its client reads nothing and keeps the connection", async () => {
    const cuts: Array<() => void> = [];
    const s = await devicesRig({ feedDeps: { after: (_ms, fn) => (cuts.push(fn), () => {}) } });
    const deaf = await Promise.all(Array.from({ length: MAX_LISTENERS }, () => listen(s.server.port, s.mine, true)));
    expect((await listen(s.server.port, s.others)).status).toBe(503);
    await s.api("/api/v1/signout", {}, s.auth);
    const next = await listen(s.server.port, s.others);
    expect(next.status).toBe(200);
    expect(cuts).toHaveLength(MAX_LISTENERS);
    for (const cut of cuts) cut();
    await Promise.all(deaf.map((d) => d.cut));
    expect(next.ended()).toBe(false);
    next.leave();
  });

  it("ends when the sessions cannot be asked about, and goes on looking after that", async () => {
    const s = await devicesRig();
    const mine = await listen(s.server.port, s.mine);
    await s.open.turn();
    vi.spyOn(s.identity, "live").mockRejectedValueOnce(new Error("no"));
    // The second look waits for the one that fails.
    await Promise.all([s.open.openSessions.look(), s.open.openSessions.look()]);
    await settle(mine.ended);
    expect(mine.ended()).toBe(true);
    const others = await listen(s.server.port, s.others);
    await s.open.turn();
    expect(others.ended()).toBe(false);
    await outside(s).endSession(s.others);
    await s.open.turn();
    await settle(others.ended);
    expect(others.ended()).toBe(true);
  });

  it("destroys the connection when what was sent never leaves", async () => {
    const cuts: Array<() => void> = [];
    const s = await devicesRig({ feedDeps: { after: (_ms, fn) => (cuts.push(fn), () => {}) } });
    // A full connection: the end is written and never finishes.
    const socket = Object.assign(new EventEmitter(), { destroyed: false, destroySoon: vi.fn(), destroy: vi.fn() });
    const res = Object.assign(new EventEmitter(), { socket, writeHead: vi.fn(), write: vi.fn(), end: vi.fn() });
    const req = Object.assign(new EventEmitter(), { headers: {} });
    let end: () => void = () => {};
    const served = s.feed?.serve(req as unknown as IncomingMessage, res as unknown as ServerResponse, (fn) => ((end = fn), { used: () => {}, release: () => {} }));
    end();
    await served;
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(socket.destroy).not.toHaveBeenCalled();
    expect(cuts).toHaveLength(1);
    cuts[0]?.();
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });
});

describe("registering the app's signing key", () => {
  const TAILSCALE = `https://${HOST}:8443`;
  const APP = "sh.klyro.app:/oauth/callback";
  const UNKNOWN = "00000000-0000-4000-8000-000000000000";
  type Action = { id: string; client: string; publicKey: string; proof: string; label: string };

  /** Two browsers, the app approved on the Tailscale page and a phone that holds its key. */
  async function keyRig(options: Parameters<typeof devicesRig>[0] = {}) {
    const logged: string[] = [];
    const s = await devicesRig({ log: (line) => void logged.push(line), ...options });
    const { clients, appKeys } = s.identity;
    const register = async (redirectUri = APP, origin = TAILSCALE) => {
      const client = await clients.register({ origin, redirectUris: [redirectUri], name: "MARKER-name" });
      if ("retryAfter" in client) throw new Error("no place for a client");
      return client;
    };
    const approved = async (redirectUri = APP, origin = TAILSCALE) => {
      const client = await register(redirectUri, origin);
      expect(await clients.confirm(client, { credentialId: s.key.id, registered: async () => true, scopes: ["read"] })).toBe("confirmed");
      return client.id;
    };
    const app = await approved();
    const phone = new SoftDevice();
    const actionOf = (client = app, device = phone, more: Partial<Action> = {}): Action => ({ id: "device-key-add", client, publicKey: device.publicKey, proof: device.proof(client, TAILSCALE), label: "My phone", ...more });
    const keysText = () => readFile(appKeys.file, "utf8").catch(() => undefined);
    const activity = async () => (await new ActivityLog({ stateDir: s.dir, clock: s.clock }).read(100)).reverse();
    return { ...s, logged, clients, appKeys, register, approved, app, phone, actionOf, keysText, activity };
  }
  const text = (answer: { body: Record<string, unknown> }) => String(answer.body.error);

  it("saves the key with the passkey's signature over exactly the action, lists it, and ends it with its client", async () => {
    const s = await keyRig();
    const action = s.actionOf();
    const done = await s.act(action, await s.sign(action));
    expect(done.status, text(done)).toBe(200);
    expect(await s.appKeys.list()).toEqual([{ id: s.phone.id, client: s.app, origin: TAILSCALE, label: "My phone", algorithm: "ES256", publicKey: s.phone.publicKey, registeredAt: expect.any(String), counter: 1 }]);
    const row = { id: s.phone.id, client: s.app, label: "My phone", registeredAt: expect.any(String), keyKind: { algorithm: "ES256", quantumSafe: false } };
    expect(done.body.keys).toEqual([row]);
    const view = await s.api("/api/v1/admin/devices", undefined, s.auth);
    expect(view.body.keys).toEqual([row]);
    for (const secret of [action.publicKey, action.proof, "counter"]) expect(JSON.stringify(view.body)).not.toContain(secret);
    expect(await s.log()).toEqual([expect.objectContaining({ by: "page", command: `the Access page: registering a signing key for client ${s.app.slice(0, 8)} (no CLI command)` })]);

    const listed = async () => {
      const lines: string[] = [];
      const { listKeys } = await import("../src/remote/keys.js");
      lines.push(...(await listKeys({ remoteKeys: { list: async () => [], remove: async () => undefined } as never, identity: s.identity })).lines);
      return lines.join("\n");
    };
    expect(await listed()).toContain(s.phone.id);
    const revoke = { id: "client-revoke", client: s.app };
    expect((await s.act(revoke, await s.sign(revoke))).body.keys).toEqual([]);
    expect(await listed()).not.toContain(s.phone.id);
  });

  it("answers 403 and saves nothing without a signature over exactly this action, or with one used before", async () => {
    const s = await keyRig();
    const action = s.actionOf();
    const other = await s.approved();
    const second = new SoftDevice();
    expect((await s.act(action)).status).toBe(403);
    const again = s.actionOf();
    expect(again.proof).not.toBe(action.proof);
    for (const [what, signed] of Object.entries({ label: { ...action, label: "Another" }, client: s.actionOf(other), key: s.actionOf(s.app, second), proof: again })) {
      expect((await s.act(action, await s.sign(signed))).status, what).toBe(403);
    }
    expect((await s.act(action, await s.sign(EVERYWHERE))).status).toBe(403);
    expect([await s.keysText(), await s.log()]).toEqual([undefined, []]);

    // A signature over exactly this action, whose challenge the first registration used up.
    const used = await s.sign(action);
    expect((await s.act(action, used)).status).toBe(200);
    await s.appKeys.remove(s.phone.id);
    const before = await s.keysText();
    const twice = await s.act(action, used);
    expect([twice.status, text(twice)]).toEqual([403, expect.stringContaining("already used")]);
    expect(await s.keysText()).toBe(before);
  });

  it("answers 409 for each thing wrong with the client, the key or the proof, and uses up no challenge", async () => {
    const s = await keyRig();
    const good = s.actionOf();
    const taken = await s.approved();
    const held = new SoftDevice();
    const first = s.actionOf(taken, held);
    expect((await s.act(first, await s.sign(first))).status).toBe(200);
    // Signed last: a passkey's counter only goes up.
    const once = await s.sign(good);
    const before = await s.keysText();
    const mcp = await s.approved("http://127.0.0.1:4567/callback");
    const near = await s.approved(APP, s.origin);
    const waiting = (await s.register()).id;
    const other = new SoftDevice();
    const cases: Record<string, [Action, string]> = {
      "an unknown client": [s.actionOf(UNKNOWN), "no such client"],
      "a waiting client": [s.actionOf(waiting), "waits for approval"],
      "an MCP client": [s.actionOf(mcp), "not the mobile app"],
      "an app of the localhost page": [s.actionOf(near), "did not sign in on the Tailscale page"],
      "a client that has a key": [s.actionOf(taken), "already has a key"],
      "a client that has a key, with a malformed one": [s.actionOf(taken, s.phone, { publicKey: "x" }), "already has a key"],
      "a malformed key": [{ ...good, publicKey: `${good.publicKey}==` }, "not a public key"],
      "a key of another client": [s.actionOf(s.app, held), "already registered"],
      "a proof for another client": [{ ...good, proof: s.phone.proof(taken, TAILSCALE) }, "the proof"],
      "a proof for another origin": [{ ...good, proof: s.phone.proof(s.app, s.origin) }, "the proof"],
      "a proof of another key": [{ ...good, proof: other.proof(s.app, TAILSCALE) }, "the proof"],
      "a malformed proof": [{ ...good, proof: "x" }, "the proof"],
    };
    const lines = (await s.log()).length;
    for (const [what, [action, why]] of Object.entries(cases)) {
      for (const assertion of [undefined, once]) {
        const refused = await s.act(action, assertion);
        expect([refused.status, text(refused)], what).toEqual([409, expect.stringContaining(why)]);
      }
    }
    expect(await s.keysText()).toBe(before);
    expect(await s.log()).toHaveLength(lines);
    // The one signature every refusal above was sent with still counts.
    expect((await s.act(good, once)).status).toBe(200);
  });

  it("refuses a sixth key, naming the command, and takes it with the same signature once one is removed", async () => {
    const s = await keyRig();
    const keys = [];
    for (let i = 0; i < 5; i++) keys.push(await addKey(s.identity, `gone-${i}`, { approved: async () => true }));
    const before = await s.keysText();
    const action = s.actionOf();
    const once = await s.sign(action);
    const full = await s.act(action, once);
    expect([full.status, text(full)]).toEqual([409, expect.stringContaining("`klyro remote keys`")]);
    expect(await s.keysText()).toBe(before);
    await s.appKeys.remove(keys[0]?.id ?? "");
    expect((await s.act(action, once)).status).toBe(200);
  });

  it.each([true, false])("answers 409 and saves nothing with no passkey on the Mac, or one that goes before the signature is checked (with an assertion: %s)", async (signed) => {
    const s = await keyRig();
    const action = s.actionOf();
    const assertion = signed ? await s.sign(action) : undefined;
    // The keys are read between the two looks at the passkey.
    const list = s.appKeys.list.bind(s.appKeys);
    vi.spyOn(s.appKeys, "list").mockImplementationOnce(async () => {
      await s.passkeys.remove();
      return list();
    });
    const gone = await s.act(action, assertion);
    expect([gone.status, text(gone)]).toEqual([409, expect.stringContaining("needs your passkey")]);
    // Now it was gone from the start, which is told before the client is looked at.
    const none = await s.act(s.actionOf(UNKNOWN), assertion);
    expect([none.status, text(none)]).toEqual([409, expect.stringContaining("register one under Passkey")]);
    expect([await s.keysText(), await s.log()]).toEqual([undefined, []]);
  });

  it("takes a label of 80 units, and answers 400 for one that is empty, too long, padded, unsafe or not Unicode", async () => {
    const s = await keyRig();
    const bad = ["", "x".repeat(81), "\u{1f600}".repeat(41), " a", "a ", "a\u0007", "a\u202eb", "a\u2066b", "a\u061cb", "a\ud83d", "\ude00a"];
    for (const label of bad) {
      const action = s.actionOf(s.app, s.phone, { label });
      expect((await s.act(action)).status, JSON.stringify(label)).toBe(400);
      expect((await s.api("/api/v1/admin/sign", { action: { kind: "admin", action } }, s.auth)).status, JSON.stringify(label)).toBe(400);
    }
    for (const more of [{ client: s.app.slice(0, 8) }, { publicKey: "" }, { proof: "x".repeat(201) }]) expect((await s.act({ ...s.actionOf(), ...more })).status).toBe(400);
    expect(await s.keysText()).toBeUndefined();
    const action = s.actionOf(s.app, s.phone, { label: "\u{1f600}".repeat(40) });
    expect((await s.act(action, await s.sign(action))).status).toBe(200);
  });

  it.each(["the keys", "the clients"])("answers 500 with no path when the file of %s is damaged, and uses up no challenge", async (which) => {
    const s = await keyRig();
    const action = s.actionOf();
    const once = await s.sign(action);
    const file = which === "the keys" ? s.appKeys.file : s.clients.file;
    const before = await readFile(file, "utf8").catch(() => undefined);
    await writeFile(file, "{");
    for (const assertion of [undefined, once]) {
      const failed = await s.act(action, assertion);
      expect(failed.status).toBe(500);
      expect(text(failed)).toBe(which === "the keys" ? `Nothing was registered. ${DAMAGED}` : "The OAuth clients could not be read (a sign-in file does not parse), so nothing was registered. Klyro's log has the reason.");
    }
    expect(await readFile(file, "utf8")).toBe("{");
    expect(await s.log()).toEqual([]);
    expect(s.logged.some((l) => l.includes(file))).toBe(true);
    if (before === undefined) await rm(file);
    else await writeFile(file, before);
    expect((await s.act(action, once)).status).toBe(200);
  });

  it.each(["read", "save"] as const)("answers 500 with no path when the passkey's file fails on a %s, and saves nothing", async (step) => {
    const s = await keyRig();
    const action = s.actionOf();
    const signed = await s.sign(action);
    const path = "/MARKER/passkey.json";
    const error = Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
    const failing = vi.spyOn(s.passkeys, step).mockRejectedValue(error);
    const failed = await s.act(action, signed);
    failing.mockRestore();
    expect([failed.status, text(failed)]).toEqual([500, "Klyro's passkey file could not be read or written (EACCES), so nothing was registered. Klyro's log has the reason."]);
    expect([await s.keysText(), await s.log()]).toEqual([undefined, []]);
    expect(s.logged.some((l) => l.includes(path))).toBe(true);
  });

  it("answers 500 while the keys' lock is held, and never says to move the file", async () => {
    const s = await keyRig();
    const action = s.actionOf();
    const signed = await s.sign(action);
    await hold(s.appKeys.file);
    const failed = await s.act(action, signed);
    expect([failed.status, text(failed)]).toEqual([500, `The app's signing keys could not be changed (${HELD}), so nothing was registered. Klyro's log has the reason.`]);
    expect([await s.keysText(), await s.log()]).toEqual([undefined, []]);
  });

  it("needs the signature with sign-in off too, and a session with it on", async () => {
    const s = await keyRig();
    const action = s.actionOf();
    const once = await s.sign(action);
    expect((await s.api("/api/v1/admin/devices", post(action, once))).status).toBe(401);
    await s.setConfig({ identity: { signIn: false } });
    s.clock.advance(5_000);
    expect((await s.api("/api/v1/admin/devices", post(action))).status).toBe(403);
    expect((await s.api("/api/v1/admin/devices", post(action, once))).status).toBe(200);
  });

  it.each(["before", "after"])("leaves no key that counts when the client is revoked just %s the key is saved", async (when) => {
    const s = await keyRig();
    const action = s.actionOf();
    const [signed, revoke] = [await s.sign(action), { id: "client-revoke", client: s.app }];
    const revokeSigned = await s.sign(revoke);
    const add = s.appKeys.add.bind(s.appKeys);
    let revoked: Promise<{ status: number }> | undefined;
    let saved = () => {};
    const isSaved = new Promise<void>((done) => (saved = done));
    const removeClients = s.appKeys.removeClients.bind(s.appKeys);
    vi.spyOn(s.appKeys, "add").mockImplementationOnce(async (key, approved) => {
      if (when === "before") {
        expect((await s.act(revoke, revokeSigned)).status).toBe(200);
        return add(key, approved);
      }
      // The client goes while the add holds the lock and was told that it is approved. The revoke's second step waits for
      // the lock, which the fake clock would give up on at once.
      vi.spyOn(s.appKeys, "removeClients").mockImplementationOnce(async (ids) => isSaved.then(() => removeClients(ids)));
      return add(key, async () => {
        const answer = await approved();
        revoked = s.act(revoke, revokeSigned);
        await vi.waitFor(async () => expect((await s.clients.list()).some((c) => c.id === s.app)).toBe(false));
        return answer;
      }).finally(saved);
    });
    const done = await s.act(action, signed);
    expect(done.status, text(done)).toBe(when === "before" ? 409 : 200);
    if (revoked !== undefined) expect((await revoked).status).toBe(200);
    expect(await s.appKeys.list()).toEqual([]);
  });

  it("answers the devices and clients without the keys when their file is damaged, and logs why once", async () => {
    const s = await keyRig();
    await writeFile(s.appKeys.file, "{");
    const view = await s.api("/api/v1/admin/devices", undefined, s.auth);
    expect([view.status, Object.keys(view.body)]).toEqual([200, ["devices", "clients"]]);
    expect(s.logged.filter((l) => l.includes("signing keys could not be read"))).toHaveLength(1);
  });
});
