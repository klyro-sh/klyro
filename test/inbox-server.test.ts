import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { blindPrompt, parseBlindReply, runBlindPick } from "../src/decisions/blind.js";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { decisionSchema } from "../src/decisions/model.js";
import { identityCodes, signInConfig, trackRegistry } from "../src/context.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import type { RunOptions } from "../src/exec.js";
import { guardBash } from "../src/plugin/hooks.js";
import { parseChangeRef, parseTicketRef } from "../src/refs.js";
import { findingQuestion, findingQuestionId, type HeldFinding } from "../src/pipeline/held-findings.js";
import { DEFAULT_SWITCHES, TrackRegistry } from "../src/tracks/registry.js";
import { loadConfig, parseConfig } from "../src/config.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { SettingsService } from "../src/settings.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { rolesView } from "../src/roles.js";
import { WebViews } from "../src/web/views.js";
import { LiveFeed } from "../src/web/feed.js";
import { decisionsSchema, settingsHelpSchema, settingsSchema, shippedSchema } from "../src/web/schemas.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import { type RunningInboxServer, type SignInConfig, startInboxServer, withdraw } from "../src/web/server.js";
import { type AdminService, configFields } from "../src/web/admin.js";
import { API_ROUTES } from "../src/web/api.js";
import { SIGN_IN_RECOVERY, SIGN_IN_REMOTE_WARNING } from "../src/web/shared-admin.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { resolvePaths } from "../src/paths.js";
import { WebSocket } from "ws";
import { UpdateRefused, type UpdatesService } from "../src/updates.js";
import { sampleDecision, sampleTrustDecision } from "./decision-fixtures.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { IdentityStore } from "../src/identity/store.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";

/** Makes the nth write of a decision file fail with "disk full", once armed. */
const disk = vi.hoisted(() => ({ failOn: 0, writes: 0 }));
vi.mock("../src/fsutil.js", async (importOriginal) => (await import("./disk-fault.js")).failingDecisionWrites(disk, importOriginal));

const servers: RunningInboxServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

async function serve(options: { onAnswered?: (id: string) => void; ui?: boolean; updates?: UpdatesService; feed?: boolean; identity?: boolean; switches?: Record<string, string>; config?: string | null; signInConfig?: SignInConfig } = {}) {
  const dir = await tempDir();
  const uiDir = join(dir, "ui");
  if (options.ui !== false) {
    await mkdir(join(uiDir, "assets"), { recursive: true });
    await writeFile(join(uiDir, "index.html"), '<!doctype html><script type="module" src="/assets/app-1a2b.js"></script>');
    await writeFile(join(uiDir, "assets", "app-1a2b.js"), "console.log(1)");
    await writeFile(join(uiDir, "favicon.svg"), "<svg/>");
    // Beside the app's folder: a request must never reach it.
    await writeFile(join(dir, "secret.js"), "secret");
  }
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(parseTicketRef("o/r#1"), new Date(0));
  for (const [name, value] of Object.entries(options.switches ?? {})) await registry.setSwitch(parseTicketRef("o/r#1"), name, value);
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
    passkeys,
    registry,
    events,
    blindPick: async () => ({ state: "failed", error: "off" }),
    url: "http://localhost/inbox",
    now: () => clock.now(),
  });
  const configFile = join(dir, "config.json");
  if (options.config !== null) await writeFile(configFile, options.config ?? JSON.stringify({ timeZone: "UTC" }));
  const configDir = join(dir, "config");
  const settings = new SettingsService({ configFile, registry, logFile: join(dir, "settings.log"), clock, configDir, pluginDir: pluginDir() });
  const roles = {
    view: async () => rolesView({ pluginDir: pluginDir(), configDir, config: (await loadConfig(configFile)).config, passkey: (await passkeys.read()) !== undefined }),
  };
  const views = new WebViews({
    registry,
    tracks: async () => {
      throw new Error("not signed in to GitHub");
    },
    sessions: async () => ({ list: async () => [] }),
    store: inbox.store,
    settled: async () => false,
    events,
    doctor: async () => [{ name: "config", status: "ok", detail: "valid" }],
    config: async () => (await loadConfig(configFile)).config,
    settings,
    clock,
  });
  const feed = options.feed === true ? new LiveFeed({ store: inbox.store, registry, events, clock, every: () => () => {} }) : undefined;
  const identity = new IdentityStore(dir, clock);
  // Codes as `klyro identity code` makes them.
  const codes = identityCodes({ paths: { ...resolvePaths({}, dir), stateDir: dir }, clock });
  // The passkey replace route is an admin route that calls no admin service; the config routes call only this.
  const admin = {
    config: async (passkey: boolean) => {
      const { config, raw } = await loadConfig(configFile);
      return { configFile, stateDir: dir, fields: configFields(config, raw), passkey };
    },
  } as unknown as AdminService;
  const server = await startInboxServer({
    inbox,
    passkeys,
    clock,
    port: 0,
    views,
    settings,
    roles,
    uiDir,
    onAnswered: (d) => options.onAnswered?.(d.posted.id),
    ...(options.updates !== undefined ? { updates: options.updates } : {}),
    ...(feed !== undefined ? { feed } : {}),
    identity,
    identityCodes: codes,
    signInConfig: options.signInConfig ?? signInConfig({ paths: { configFile }, clock }),
    ...(options.identity === true ? { admin } : {}),
  });
  servers.push(server);
  const origin = `http://localhost:${server.port}`;
  const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Klyro": "1", Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown>, headers: response.headers };
  };
  return { server, origin, api, inbox, events, dir, configFile, configDir, passkeys, identity, clock, codes };
}

/** A raw request, for headers fetch will not let a page set. */
function raw(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; location?: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, ...(res.headers.location !== undefined ? { location: res.headers.location } : {}) });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("inbox server", () => {
  it("serves the web app as localhost only, with a strict CSP", async () => {
    const { server, origin } = await serve();
    for (const path of ["/now", "/decisions", "/shipped", "/settings", "/updates", "/inbox", "/memory", "/design"]) {
      const page = await fetch(`${origin}${path}`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("/assets/app-1a2b.js");
      expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(page.headers.get("x-frame-options")).toBe("DENY");
    }
    const script = await fetch(`${origin}/assets/app-1a2b.js`);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect(script.headers.get("cache-control")).toContain("immutable");
    expect((await fetch(`${origin}/favicon.svg`)).headers.get("content-type")).toBe("image/svg+xml");
    expect((await raw(server.port, "/", { Host: `localhost:${server.port}` })).location).toBe("/now");
    // Nothing outside the app's folder, and only the file types it builds.
    for (const path of ["/../secret.js", "/assets/..%2f..%2fsecret.js", "/assets/%2e%2e/%2e%2e/secret.js", "/..%2fsecret.js", "/assets/../../config.json", "/assets/%2e%2e/config.json", "/config.json", "/index.html.bak", "/elsewhere"]) {
      expect((await raw(server.port, path, { Host: `localhost:${server.port}` })).status).toBe(404);
    }
    expect(await raw(server.port, "/inbox", { Host: `127.0.0.1:${server.port}` })).toEqual({
      status: 302,
      location: `http://localhost:${server.port}/inbox`,
    });
    // DNS rebinding: another name pointed at this machine.
    expect((await raw(server.port, "/inbox", { Host: `evil.example:${server.port}` })).status).toBe(421);
  });

  it("refuses API calls without its header, from other pages, without an origin, or not in JSON", async () => {
    const { api, origin } = await serve();
    expect((await api("/api/decisions", undefined, { "X-Klyro": "0" })).status).toBe(403);
    expect((await api("/api/decisions", undefined, { Origin: "http://evil.example" })).status).toBe(403);
    const noOrigin = await fetch(`${origin}/api/passkey/options`, { method: "POST", headers: { "X-Klyro": "1", "Content-Type": "application/json" }, body: "{}" });
    expect(noOrigin.status).toBe(403);
    expect((await api("/api/passkey/options", {}, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await api("/api/passkey/options", { pad: "x".repeat(300_000) })).status).toBe(413);
  });

  it("moves the sign-in devices to the new passkey when the passkey is replaced", async () => {
    const { api, origin, passkeys, identity, dir } = await serve({ identity: true });
    const old = new SoftAuthenticator(origin);
    const first = await api("/api/passkey/options", {});
    expect((await api("/api/passkey/register", { response: old.register(first.body as { challenge: string }) })).body).toEqual({ registered: true });
    const record = await passkeys.read();
    if (record === undefined) throw new Error("no passkey");
    await identity.addDevice({ kind: "local-browser", label: "Safari", credentialId: record.id, publicKey: record.publicKey });
    // Another algorithm on record, so only the new key's own can put -7 back.
    const devicesFile = join(dir, "identity", "devices.json");
    const stored = JSON.parse(await readFile(devicesFile, "utf8")) as { version: 1; devices: Array<Record<string, unknown>> };
    for (const d of stored.devices) d.alg = -257;
    await writeFile(devicesFile, JSON.stringify(stored));
    const action = { kind: "admin", action: { id: "passkey-replace" } };
    const challenge = await api("/api/admin/sign", { action });
    expect(challenge.status).toBe(200);
    const replace = await api("/api/admin/passkey/replace", { assertion: old.sign(challenge.body as { challenge: string }) });
    expect(replace.status).toBe(200);
    const next = new SoftAuthenticator(origin);
    const registered = await api("/api/passkey/register", { response: next.register(replace.body.options as { challenge: string }) });
    expect(registered).toMatchObject({ status: 200, body: { registered: true } });
    expect((await passkeys.read())?.id).toBe(next.id);
    expect((await identity.devices()).map((d) => [d.credentialId, d.alg])).toEqual([[next.id, -7]]);
  });

  it("still reports a replaced passkey as registered when the sign-in devices cannot be moved", async () => {
    const { api, origin, passkeys, identity, dir } = await serve({ identity: true });
    const old = new SoftAuthenticator(origin);
    const first = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: old.register(first.body as { challenge: string }) });
    const record = await passkeys.read();
    if (record === undefined) throw new Error("no passkey");
    await identity.addDevice({ kind: "local-browser", label: "Safari", credentialId: record.id, publicKey: record.publicKey });
    // A folder where the sessions file should be: moving the devices fails with EISDIR, not an IdentityStoreError.
    await mkdir(join(dir, "identity", "sessions.json"));
    const challenge = await api("/api/admin/sign", { action: { kind: "admin", action: { id: "passkey-replace" } } });
    const replace = await api("/api/admin/passkey/replace", { assertion: old.sign(challenge.body as { challenge: string }) });
    const next = new SoftAuthenticator(origin);
    const registered = await api("/api/passkey/register", { response: next.register(replace.body.options as { challenge: string }) });
    expect(registered).toMatchObject({ status: 200, body: { registered: true } });
    expect((await passkeys.read())?.id).toBe(next.id);
    expect((await identity.devices()).map((d) => d.credentialId)).toEqual([record.id]);
  });

  it("returns gateSkipped for an unsigned ask-first answer on a track with requireSignature off", async () => {
    const { api, inbox, events } = await serve({ switches: { requireSignature: "false" } });
    const { decision } = await inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const answered = await api("/api/v1/decisions/deploy/answer", { chosen: "disk", note: "", digest: decision.digest });
    expect(answered).toMatchObject({ status: 200, body: { settled: true, told: true, gateSkipped: true, signature: { state: "unsigned" } } });
    expect((await events.read(parseTicketRef("o/r#1"))).map((e) => e.type)).toEqual(["decision-answered", "gate-skipped"]);
  });

  it("registers a passkey, signs an ask-first answer, and tells the track's manager", async () => {
    const recorded: string[] = [];
    const { api, origin, inbox, events } = await serve({ onAnswered: (id) => recorded.push(id) });
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    expect((await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) })).body).toEqual({ registered: true });

    const { decision } = await inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const listed = await api("/api/decisions");
    expect(listed.body).toMatchObject({ passkey: true, decisions: [{ needsSignature: true, decision: { posted: { id: "deploy" } } }] });

    const unsigned = await api("/api/decisions/deploy/answer", { chosen: "disk", note: "", digest: decision.digest });
    expect(unsigned.status).toBe(409);

    const challenge = await api("/api/decisions/deploy/challenge", { chosen: "disk", note: "go" });
    const answered = await api("/api/decisions/deploy/answer", {
      chosen: "disk",
      note: "go",
      digest: decision.digest,
      assertion: key.sign(challenge.body as { challenge: string }),
    });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ settled: true, told: true, gateSkipped: false, signature: { state: "signed" } });
    expect((await events.read(parseTicketRef("o/r#1"))).map((e) => e.type)).toEqual(["decision-answered"]);

    // A stale page, or a signature for another option, is refused.
    const again = await api("/api/decisions/deploy/challenge", { chosen: "none", note: "" });
    const mismatched = await api("/api/decisions/deploy/answer", {
      chosen: "disk",
      note: "",
      digest: decision.digest,
      assertion: key.sign(again.body as { challenge: string }),
    });
    expect(mismatched.status).toBe(403);
    expect((await api("/api/decisions/deploy/answer", { chosen: "disk", note: "", digest: "stale" })).status).toBe(409);
    expect((await api("/api/passkey/options", {})).status).toBe(403);
    // Only the answer that was recorded is passed on (it starts the clerk for a merge).
    expect(recorded).toEqual(["deploy"]);
  });
});

describe("trust-folder decisions on the page", () => {
  it("refuses an unsigned answer, an answer with no passkey, and any withdraw; shows no rawPosted", async () => {
    const { api, inbox, origin, dir } = await serve();
    const { decision } = await inbox.post(sampleTrustDecision(), { clerk: true });
    const unsigned = await api("/api/v1/decisions/trust-w-1/answer", { chosen: "trust", note: "", digest: decision.digest });
    expect(unsigned.status).toBe(409);
    expect(JSON.stringify(unsigned.body)).toContain("answer it on the inbox page");
    // A real challenge, signed by the key that was registered, counts for nothing once no passkey is registered.
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    const challenge = await api("/api/v1/decisions/trust-w-1/challenge", { chosen: "trust", note: "" });
    expect(challenge.status).toBe(200);
    await rm(join(dir, "passkey.json"));
    const noKey = await api("/api/v1/decisions/trust-w-1/answer", { chosen: "trust", note: "", digest: decision.digest, assertion: key.sign(challenge.body as { challenge: string }) });
    expect(noKey.status).toBe(403);
    expect(JSON.stringify(noKey.body)).toContain("no passkey is registered");
    const withdrawn = await api("/api/v1/decisions/trust-w-1/withdraw", { reason: "x" });
    expect(withdrawn.status).toBe(409);
    expect((await inbox.store.get("trust-w-1")).status).toBe("open");
    const listed = await api("/api/v1/decisions");
    expect(JSON.stringify(listed.body)).not.toContain("rawPosted");
    expect(listed.body).toMatchObject({ decisions: [{ needsSignature: true, decision: { posted: { askFirst: "trust-folder", trust: { folder: "/work/o/r/2" } } } }] });
  });

  it("tells the manager that the clerk acts on a signed answer", async () => {
    const { api, inbox, origin, events } = await serve();
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    const { decision } = await inbox.post(sampleTrustDecision(), { clerk: true });
    const challenge = await api("/api/v1/decisions/trust-w-1/challenge", { chosen: "trust", note: "" });
    const answered = await api("/api/v1/decisions/trust-w-1/answer", {
      chosen: "trust",
      note: "",
      digest: decision.digest,
      assertion: key.sign(challenge.body as { challenge: string }),
    });
    expect(answered.body).toMatchObject({ settled: true, signature: { state: "signed" } });
    expect(JSON.stringify(answered.body)).not.toContain("rawPosted");
    const [event] = await events.read(parseTicketRef("o/r#1"));
    expect(event?.detail).toBe('trust-w-1: the owner chose "trust" (Trust this folder); Klyro\'s clerk acts on it; do nothing.');
    expect(event?.detail).not.toContain("klyro decision acted");
  });
});

/** The clerk's held-finding question on o/r#9 (src/pipeline/held-findings.ts), as the clerk posts it. */
function heldFindingQuestion(): Record<string, unknown> {
  const finding: HeldFinding = { id: "abc", threadId: "PRRT_1", mention: "@klyro-worker-bee", severity: "low", title: "T", reason: "R", contestBy: "owner", contestedAt: "2026-12-10T12:00:00Z" };
  return findingQuestion("o/r#1", "o/r#2", { ref: parseChangeRef("o/r#9"), url: "https://github.com/o/r/pull/9", headSha: "c".repeat(40) }, finding);
}
const HELD_ID = findingQuestionId("o/r#9", "abc", "c".repeat(40));

describe("held-finding questions on the page", () => {
  it("tells the manager the clerk acts on a signed answer, and the page withdraws one with no CLI command", async () => {
    const { api, inbox, origin, events } = await serve();
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    const { decision } = await inbox.post(heldFindingQuestion(), { clerk: true });
    const challenge = await api(`/api/v1/decisions/${HELD_ID}/challenge`, { chosen: "fix", note: "" });
    const answered = await api(`/api/v1/decisions/${HELD_ID}/answer`, { chosen: "fix", note: "", digest: decision.digest, assertion: key.sign(challenge.body as { challenge: string }) });
    expect(answered.body).toMatchObject({ settled: true, signature: { state: "signed" } });
    const [event] = await events.read(parseTicketRef("o/r#1"));
    expect(event?.detail).toContain("Klyro's clerk acts on it; nothing to do");

    await inbox.post({ ...heldFindingQuestion(), id: `${HELD_ID.slice(0, -10)}0123456789` }, { clerk: true });
    const withdrawn = await api(`/api/v1/decisions/${HELD_ID.slice(0, -10)}0123456789/withdraw`, { reason: "x" });
    expect(withdrawn.status).toBe(200);
    expect((await inbox.store.get(`${HELD_ID.slice(0, -10)}0123456789`)).status).toBe("withdrawn");
  });

  it("names no CLI command in the shared withdraw for one, and still withdraws it", async () => {
    const dir = await tempDir();
    const store = new DecisionStore({ dir, clock: new FakeClock() });
    await store.post(heldFindingQuestion());
    const result = await withdraw({ store }, HELD_ID, "x");
    expect(result.command).not.toContain("klyro decision withdraw");
    expect((await store.get(HELD_ID)).status).toBe("withdrawn");
  });
});

describe("web app API", () => {
  it("says how to build the app when it is missing", async () => {
    const { origin } = await serve({ ui: false });
    const page = await fetch(`${origin}/now`);
    expect(page.status).toBe(503);
    expect(await page.text()).toContain("./zuke");
  });

  it("shows now, shipped and settings, keeping a GitHub failure on the page", async () => {
    const { api, events } = await serve();
    await events.append(parseTicketRef("o/r#1"), [{ type: "merged", ticket: "o/r#2", pr: "o/r#9", detail: "o/r#9 merged; o/r#2 is done" }]);
    const now = await api("/api/now");
    expect(now.status).toBe(200);
    expect(now.body).toMatchObject({ tracks: [{ ref: "o/r#1", error: "not signed in to GitHub" }], sessions: [] });
    expect(JSON.stringify(now.body.needsYou)).toContain("could not be read: not signed in to GitHub");
    expect((await api("/api/shipped")).body).toMatchObject({ total: 1, timeZone: "UTC", days: [{ items: [{ ticket: "o/r#2", pr: "o/r#9" }] }] });
    const settings = await api("/api/settings");
    const { defaults } = settingsSchema.parse(settings.body);
    expect(settings.body).toMatchObject({ settings: { timeZone: "UTC", awayHours: null }, tracks: [{ ref: "o/r#1" }], log: [] });
    expect(defaults.config).toMatchObject({
      maxWorkingSessions: "3",
      awayHours: "null",
      "sessions.manager.autoCompactPercent": "50",
      "sessions.manager.remoteControl": "owner",
      "sessions.worker.remoteControl": "off",
      "sessions.worker.model": "null",
    });
    expect(defaults.switches).toEqual(DEFAULT_SWITCHES);
  });

  it("changes settings and switches, shows the command it ran, and logs it", async () => {
    const { api, configFile, dir } = await serve();
    const changed = await api("/api/settings", { kind: "config", key: "awayHours", value: '{"start":"23:00","end":"07:00"}' });
    expect(changed.status).toBe(200);
    expect(changed.body.command).toBe(`klyro config set awayHours '{"start":"23:00","end":"07:00"}'`);
    expect(JSON.parse(await readFile(configFile, "utf8"))).toEqual({ timeZone: "UTC", awayHours: { start: "23:00", end: "07:00" } });

    const flipped = await api("/api/settings", { kind: "switch", track: "o/r#1", name: "requireSignature", value: "false" });
    expect(flipped.body.command).toBe("klyro track set o/r#1 requireSignature false");
    expect(flipped.body.settings).toMatchObject({ tracks: [{ ref: "o/r#1", switches: { requireSignature: false } }] });
    expect((flipped.body.settings as { log: unknown[] }).log).toMatchObject([
      { by: "page", command: "klyro track set o/r#1 requireSignature false" },
      { by: "page", command: changed.body.command },
    ]);
    expect((await readFile(join(dir, "settings.log"), "utf8")).trim().split("\n")).toHaveLength(2);

    // Only the settings the page shows, each checked as the CLI checks it.
    expect((await api("/api/settings", { kind: "config", key: "sessions.claude", value: "/tmp/x" })).status).toBe(400);
    const bad = await api("/api/settings", { kind: "config", key: "maxWorkingSessions", value: "99" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain("maxWorkingSessions");
    expect((await api("/api/settings", { kind: "switch", track: "o/r#7", name: "paused", value: "true" })).status).toBe(400);
    expect((await api("/api/settings", { kind: "switch", track: "not a ref", name: "paused", value: "true" })).status).toBe(400);
    expect((await api("/api/settings", { kind: "config", key: "timeZone", value: "UTC" }, { Origin: "http://evil.example" })).status).toBe(403);
  });

  it("refuses a switch on text that is no ref with 400 and the ref parser's message", async () => {
    const { api } = await serve();
    const refused = await api("/api/settings", { kind: "switch", track: "not a ref", name: "paused", value: "true" });
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: '"not a ref" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link' });
  });

  it("shows and changes each session role's auto-compact percentage and Remote Control", async () => {
    const { api, configFile } = await serve();
    expect((await api("/api/settings")).body).toMatchObject({
      settings: {
        manager: { autoCompactPercent: 50, remoteControl: "owner" },
        worker: { autoCompactPercent: null, remoteControl: "off" },
        triage: { autoCompactPercent: null, remoteControl: "off" },
      },
    });
    const set = (key: string, value: string) => api("/api/settings", { kind: "config", key, value });
    const changed = await set("sessions.worker.remoteControl", "owner");
    expect(changed).toMatchObject({ status: 200, body: { command: "klyro config set sessions.worker.remoteControl owner", settings: { settings: { worker: { remoteControl: "owner" } } } } });
    expect((await set("sessions.triage.autoCompactPercent", "null")).status).toBe(200);
    expect(JSON.parse(await readFile(configFile, "utf8")).sessions).toEqual({ worker: { remoteControl: "owner" }, triage: { autoCompactPercent: null } });
    const role = await api("/api/roles", { kind: "set", role: "worker", key: "remoteControl", value: "owner" });
    expect(role.body.command).toBe("klyro role set worker remoteControl owner");

    const before = await readFile(configFile, "utf8");
    expect((await set("sessions.worker.remoteControl", "on")).status).toBe(400);
    expect((await set("sessions.manager.autoCompactPercent", "0")).status).toBe(400);
    expect((await set("sessions.claude", "/tmp/x")).status).toBe(400);
    expect((await api("/api/roles", { kind: "set", role: "worker", key: "remoteControl", value: "on" })).status).toBe(400);
    expect(await readFile(configFile, "utf8")).toBe(before);
  });
});

describe("blind pick", () => {
  async function decision() {
    const dir = await tempDir();
    const store = new DecisionStore({ dir, clock: new FakeClock() });
    return (await store.post(sampleDecision({ important: true, recommendedBecause: "SECRET-REASON", meanwhile: "SECRET-MEANWHILE" }))).decision;
  }

  it("never shows the recommendation, its reason, or what the asker does meanwhile", async () => {
    const d = await decision();
    const prompt = blindPrompt(d);
    expect(prompt).toContain(d.posted.question);
    expect(prompt).toContain("Cache on disk");
    expect(prompt).not.toMatch(/SECRET|recommend/i);
    // Options in id order, not the asker's.
    expect(prompt.indexOf("id: disk")).toBeLessThan(prompt.indexOf("id: none"));
  });

  it("reads PICK and REASON lines, and fails on anything else", async () => {
    const d = await decision();
    expect(parseBlindReply("PICK: none\nREASON: Fresh data matters more.", d)).toEqual({ state: "done", picked: "none", reason: "Fresh data matters more." });
    expect(parseBlindReply("PICK: zip\nREASON: x", d)).toMatchObject({ state: "failed" });
    expect(parseBlindReply("I would go with disk.", d)).toMatchObject({ state: "failed" });
  });

  it("runs claude with no tools and no session, outside the Klyro session's environment", async () => {
    const d = await decision();
    let seen: { program: string; args: readonly string[]; options?: RunOptions } | undefined;
    const pick = await runBlindPick(d, {
      run: async (program, args, options) => {
        seen = { program, args, ...(options !== undefined ? { options } : {}) };
        return { code: 0, stdout: "PICK: disk\nREASON: Offline use matters.\n", stderr: "" };
      },
      env: { PATH: "/bin", KLYRO_SESSION: "s", KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1", HOME: "/h" },
      runtime: resolveRuntime(parseConfig({}), "claude-code"),
      model: "sonnet",
    });
    expect(pick).toEqual({ state: "done", picked: "disk", reason: "Offline use matters." });
    expect(seen?.args.slice(0, 9)).toEqual(["-p", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--model", "sonnet", "--"]);
    expect(seen?.options?.env).toEqual({ PATH: "/bin", HOME: "/h" });
    expect(seen?.options?.input).toBe("");
  });

  it("fails with the command, its exit code and stderr's last line when the runtime's ask exits non-zero", async () => {
    const d = await decision();
    const pick = await runBlindPick(d, {
      run: async () => ({ code: 2, stdout: "", stderr: "starting\nnot signed in\n" }),
      env: { PATH: "/bin", SECRET_TOKEN: "abc123" },
      runtime: resolveRuntime(parseConfig({}), "claude-code"),
      model: null,
    });
    expect(pick).toEqual({ state: "failed", error: "claude exited 2: not signed in" });
  });
});

describe("decision CLI", () => {
  async function cli() {
    const paths = await tempPaths();
    let output = "";
    let failed = false;
    let input = "";
    const runs: string[] = [];
    const klyro = async (...argv: string[]) => {
      output = "";
      failed = false;
      const program = buildProgram({
        env: {},
        paths,
        run: async (program) => {
          runs.push(program);
          return { code: 0, stdout: "PICK: none\nREASON: Fresh beats offline here.", stderr: "" };
        },
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        clock: new FakeClock(),
        stdin: async () => input,
        untilStopped: async () => {},
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
      return failed ? `${output}[failed]` : output;
    };
    return { klyro, runs, paths, setInput: (text: string) => (input = text) };
  }

  it("posts with a blind pick, answers from the terminal, verifies and records the action", async () => {
    const { klyro, setInput, runs } = await cli();
    setInput(JSON.stringify(sampleDecision({ id: "cache", important: true })));
    const posted = await klyro("decision", "post", "--file", "-");
    expect(posted).toContain("cache\nPosted.");
    expect(posted).toContain("Second, blind pick: none (disagrees): Fresh beats offline here.");
    expect(runs).toEqual(["claude"]);
    expect(await klyro("decision", "list")).toBe("cache  [open]  Which cache should the CLI use?\n");
    expect(await klyro("decision", "verify", "cache")).toBe("OPEN: no answer yet\n[failed]");
    await expect(klyro("decision", "acted", "cache", "disk")).rejects.toThrow(/no answer you may act on/);

    expect(await klyro("decision", "answer", "cache", "disk", "--note", "offline matters")).toBe("Answered cache: disk (Cache on disk).\n");
    expect(await klyro("decision", "verify", "cache")).toBe('ANSWERED "disk" (Cache on disk), note: offline matters\n');
    expect(await klyro("decision", "wait", "cache", "--timeout-minutes", "1")).toContain('ANSWERED "disk"');
    expect(await klyro("decision", "acted", "cache", "disk")).toBe("Recorded: cache acted on with disk.\n");
    expect(await klyro("decision", "list")).toBe("No decisions.\n");
  });

  it("refuses a terminal answer to an ask-first question, and reports bad JSON", async () => {
    const { klyro, setInput } = await cli();
    setInput(JSON.stringify(sampleDecision({ id: "deploy", askFirst: "production" })));
    await klyro("decision", "post", "--file", "-");
    await expect(klyro("decision", "answer", "deploy", "disk")).rejects.toThrow(/answer it on the inbox page/);
    setInput("{nope");
    await expect(klyro("decision", "post", "--file", "-")).rejects.toThrow(/not JSON/);
    expect(await klyro("passkey", "status")).toContain("No passkey is registered");
  });
});

describe("trust-folder decisions from the terminal", () => {
  async function cli() {
    const paths = await tempPaths();
    let output = "";
    let failed = false;
    let input = "";
    const klyro = async (...argv: string[]) => {
      output = "";
      failed = false;
      const program = buildProgram({
        env: {},
        paths,
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        clock: new FakeClock(),
        stdin: async () => input,
        untilStopped: async () => {},
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
      return failed ? `${output}[failed]` : output;
    };
    const clock = new FakeClock();
    const dir = join(paths.stateDir, "decisions");
    const store = new DecisionStore({ dir, clock });
    const passkeys = new PasskeyStore(join(paths.stateDir, "passkey.json"));
    const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
    const key = new SoftAuthenticator("http://localhost:6767");
    await signer.register(key.register(await signer.registrationOptions()) as never);
    /** Posts as the clerk would, and answers with the owner's signature. */
    const signedTrust = async (overrides: Record<string, unknown> = {}) => {
      const { decision } = await store.post(sampleTrustDecision(overrides));
      const options = await signer.answerOptions(decision, "trust", "");
      const signature = await signer.verifyAnswer(decision, "trust", "", key.sign(options) as never);
      return store.answer(decision.posted.id, { chosen: "trust", by: "page", signature });
    };
    const file = (id: string) => join(dir, `${id}.json`);
    return { klyro, paths, store, signedTrust, file, setInput: (text: string) => (input = text) };
  }

  it("refuses to post one, and creates nothing", async () => {
    const { klyro, setInput, paths } = await cli();
    setInput(JSON.stringify(sampleTrustDecision()));
    await expect(klyro("decision", "post", "--file", "-")).rejects.toThrow(/only Klyro's clerk/);
    await expect(readdir(join(paths.stateDir, "decisions"))).rejects.toThrow(/ENOENT/);
  });

  it("refuses to mark one acted on or withdraw it", async () => {
    const { klyro, store, signedTrust } = await cli();
    await signedTrust();
    expect(await klyro("decision", "verify", "trust-w-1")).toBe('SIGNED "trust" (Trust this folder)\n');
    await expect(klyro("decision", "acted", "trust-w-1", "trust")).rejects.toThrow(/only Klyro's clerk/);
    await expect(klyro("decision", "withdraw", "trust-w-1", "--reason", "x")).rejects.toThrow(/only Klyro's clerk/);
    const after = await store.get("trust-w-1");
    expect(after.acted).toBeUndefined();
    expect(after.status).toBe("answered");
  });

  it("refuses to mark a held-finding question acted on or withdraw it", async () => {
    const { klyro, store } = await cli();
    await store.post({ ...heldFindingQuestion(), id: "finding-x-0123456789" });
    await store.answer("finding-x-0123456789", { chosen: "accept", by: "page" });
    await expect(klyro("decision", "acted", "finding-x-0123456789", "accept")).rejects.toThrow("only Klyro's clerk acts on it");
    await expect(klyro("decision", "withdraw", "finding-x-0123456789", "--reason", "x")).rejects.toThrow("only the owner on the Decisions page, or Klyro's clerk, withdraws it");
    const after = await store.get("finding-x-0123456789");
    expect(after.acted).toBeUndefined();
    expect(after.status).toBe("answered");
  });

  it("refuses an answer from the terminal, even on a track that turned signatures off", async () => {
    const { klyro, store, paths } = await cli();
    const tracks = trackRegistry(paths);
    await tracks.add(parseTicketRef("o/r#1"), new Date(0));
    await tracks.setSwitch(parseTicketRef("o/r#1"), "requireSignature", "false");
    await store.post(sampleTrustDecision());
    await expect(klyro("decision", "answer", "trust-w-1", "trust")).rejects.toThrow(/answer it on the inbox page/);
    expect((await store.get("trust-w-1")).status).toBe("open");
    // The same switch leaves a merge question unsigned.
    await store.post(sampleDecision({ id: "merge-y", askFirst: "merge" }));
    expect(await klyro("decision", "answer", "merge-y", "disk")).toContain("Answered merge-y");
  });

  it("prints NOT SIGNED for a file edited after signing, and SIGNED for one left alone", async () => {
    const { klyro, signedTrust, file, store } = await cli();
    await signedTrust();
    const original = JSON.parse(await readFile(file("trust-w-1"), "utf8"));
    for (const change of [{ folder: "/elsewhere" }, { session: "klyro-worker-other" }, { startedAt: "2026-12-10T11:30:00.000Z" }]) {
      await writeFile(file("trust-w-1"), JSON.stringify({ ...original, posted: { ...original.posted, trust: { ...original.posted.trust, ...change } } }));
      expect(await klyro("decision", "verify", "trust-w-1")).toMatch(/^NOT SIGNED .*the decision changed after signing; do not act on it\n\[failed\]$/);
    }
    await writeFile(file("trust-w-1"), JSON.stringify(original));
    expect(await klyro("decision", "verify", "trust-w-1")).toBe('SIGNED "trust" (Trust this folder)\n');
    // A replayed answer: another session's decision with this one's signed answer.
    await store.post(sampleTrustDecision({ id: "trust-w-2", trust: { ...original.posted.trust, session: "klyro-worker-o-r-3-123456" } }));
    const copy = JSON.parse(await readFile(file("trust-w-2"), "utf8"));
    await writeFile(file("trust-w-2"), JSON.stringify({ ...copy, status: "answered", answer: original.answer }));
    expect(await klyro("decision", "verify", "trust-w-2")).toMatch(/^NOT SIGNED /);
  });

  it("never prints or stores rawPosted", async () => {
    const { klyro, signedTrust, file } = await cli();
    await signedTrust();
    const shown = await klyro("decision", "show", "trust-w-1", "--json");
    expect(shown).not.toContain("rawPosted");
    expect(JSON.parse(shown)).toMatchObject({ decision: { posted: { trust: { folder: "/work/o/r/2" } } } });
    const onDisk = JSON.parse(await readFile(file("trust-w-1"), "utf8"));
    expect(onDisk).not.toHaveProperty("rawPosted");
    expect(decisionSchema.safeParse(onDisk).success).toBe(true);
  });
});

describe("batch answers to trust decisions on the page", () => {
  async function batchServer() {
    const recorded: string[] = [];
    const s = await serve({ onAnswered: (id) => recorded.push(id) });
    const key = new SoftAuthenticator(s.origin);
    const options = await s.api("/api/passkey/options", {});
    await s.api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    const post = async (id: string, n: number) =>
      (
        await s.inbox.post(
          sampleTrustDecision({ id, ticket: `o/r#${n}`, trust: { session: `klyro-worker-o-r-${n}-abcdef`, role: "worker", folder: `/work/o/r/${n}`, startedAt: "2026-12-10T11:00:00.000Z" } }),
          { clerk: true },
        )
      ).decision;
    const a = await post("trust-a", 2);
    const b = await post("trust-b", 3);
    const entries = [a, b].map((d) => ({ id: d.posted.id, digest: d.digest }));
    return { ...s, key, recorded, entries };
  }

  it("answers two trust decisions with one signature and passes each on", async () => {
    const s = await batchServer();
    const challenge = await s.api("/api/v1/decision-batch/challenge", { entries: s.entries, chosen: "trust" });
    expect(challenge.status).toBe(200);
    const unsigned = await s.api("/api/v1/decision-batch/answer", { entries: s.entries, chosen: "trust" });
    expect(unsigned.status).toBe(400);
    for (const id of ["trust-a", "trust-b"]) expect((await s.inbox.store.get(id)).status).toBe("open");

    const answered = await s.api("/api/v1/decision-batch/answer", { entries: s.entries, chosen: "trust", assertion: s.key.sign(challenge.body as { challenge: string }) });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({
      told: true,
      decisions: [
        { decision: { posted: { id: "trust-a" } }, settled: true, signature: { state: "signed" } },
        { decision: { posted: { id: "trust-b" } }, settled: true, signature: { state: "signed" } },
      ],
    });
    expect(JSON.stringify(answered.body)).not.toContain("rawPosted");
    expect(s.recorded).toEqual(["trust-a", "trust-b"]);
    expect((await s.events.read(parseTicketRef("o/r#1"))).map((e) => e.type)).toEqual(["decision-answered", "decision-answered"]);
  });

  it("refuses an empty or too long list, and an id outside the decisions folder, before issuing a challenge", async () => {
    const s = await batchServer();
    const batchOptions = vi.spyOn(Signer.prototype, "batchOptions");
    try {
      const many = Array.from({ length: 21 }, (_, i) => ({ id: `trust-${i}`, digest: "d" }));
      expect((await s.api("/api/v1/decision-batch/challenge", { entries: many, chosen: "trust" })).status).toBe(400);
      expect((await s.api("/api/v1/decision-batch/challenge", { entries: [], chosen: "trust" })).status).toBe(400);
      const escape = [{ id: "../passkey", digest: "d" }, ...s.entries];
      const challenge = await s.api("/api/v1/decision-batch/challenge", { entries: escape, chosen: "trust" });
      expect(challenge).toMatchObject({ status: 409, body: { error: '"../passkey" is not a decision id' } });
      expect(batchOptions).not.toHaveBeenCalled();
      const answer = await s.api("/api/v1/decision-batch/answer", { entries: escape, chosen: "trust", assertion: { id: "x" } });
      expect(answer).toMatchObject({ status: 409, body: { error: '"../passkey" is not a decision id' } });
      for (const id of ["trust-a", "trust-b"]) expect((await s.inbox.store.get(id)).status).toBe("open");
      expect(s.recorded).toEqual([]);
    } finally {
      batchOptions.mockRestore();
    }
  });

  it("passes on no answer when a write fails partway", async () => {
    const s = await batchServer();
    const challenge = await s.api("/api/v1/decision-batch/challenge", { entries: s.entries, chosen: "trust" });
    Object.assign(disk, { failOn: 2, writes: 0 });
    let answer;
    try {
      answer = await s.api("/api/v1/decision-batch/answer", { entries: s.entries, chosen: "trust", assertion: s.key.sign(challenge.body as { challenge: string }) });
    } finally {
      Object.assign(disk, { failOn: 0, writes: 0 });
    }
    expect(answer.status).toBe(500);
    expect(s.recorded).toEqual([]);
    expect(await s.events.read(parseTicketRef("o/r#1"))).toEqual([]);
    expect((await s.inbox.store.get("trust-a")).status).toBe("answered");
    expect((await s.inbox.store.get("trust-b")).status).toBe("open");
  });
});

describe("guard for decisions", () => {
  it.each([
    ["klyro decision answer cache disk", "manager"],
    ["klyro passkey remove", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/decisions/cache/answer -d '{}'", "manager"],
    ["curl http://localhost:6767/api/passkey/options", "worker"],
    ["klyro decision post --file d.json", "worker"],
    // A worker asks its manager; decisions are the manager's.
    ["klyro decision wait cache", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' -H 'Origin: http://localhost:6767' http://localhost:6767/api/settings -d '{}'", "manager"],
    // The Health page and the admin sections of Settings are the owner's too.
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/config -d '{\"key\":\"sessions.sandbox.enabled\",\"value\":\"false\"}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/action -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/sign -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/passkey/replace -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/remote/enroll -d '{}'", "worker"],
    ["xh POST localhost:6767/api/health/run action=uninstall X-Klyro:1", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/v1/health/run -d '{\"action\":\"install\"}'", "triage"],
    // The owner's actions on the page are the owner's too.
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tracks/add -d '{\"issue\":\"o/r#1\"}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/v1/tracks/remove -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/start -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/stop -d '{}'", "worker"],
    ["xh POST localhost:6767/api/sessions/send session=w text=hi X-Klyro:1", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/choose -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/peek -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tickets/status -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tickets/claim -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tickets/approve-merge -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/decisions/cache/withdraw -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/jobs/runner -d '{}'", "manager"],
    ["wget --post-data '{}' http://localhost:6767/api/jobs/clerk", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/away -d '{\"on\":true}'", "triage"],
    // A shell separator straight after the URL still names the route.
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/v1/sessions/send|cat", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/sessions/choose;echo", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/away&&echo", "triage"],
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/sessions/peek>out", "worker"],
  ])("refuses %s (%s)", (command, role) => {
    expect(guardBash(command, role)).toBeDefined();
  });

  it.each(["worker", "manager", "triage"])("refuses a %s promoting or dismissing a finding through the page's routes", (role) => {
    for (const command of [
      "curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/findings/promote -d '{}'",
      "wget --post-data '{}' http://localhost:6767/api/v1/findings/dismiss",
    ]) {
      expect(guardBash(command, role), command).toContain("tickets, findings, jobs and away mode");
    }
  });

  it.each(["worker", "manager", "triage"])("refuses a %s retiring a memory fact through the page's route, and lets it read the list", (role) => {
    for (const command of [
      "curl -X POST -H 'X-Klyro: 1' -H 'Origin: http://localhost:6767' http://localhost:6767/api/memory/forget -d '{}'",
      "wget --post-data '{}' http://localhost:6767/api/v1/memory/forget",
      "curl -X POST -d '{}' localhost:6767/api/memory/forget;echo",
    ]) {
      expect(guardBash(command, role), command).toContain("retires repo memory facts");
    }
    expect(guardBash("curl -s http://localhost:6767/api/memory -H 'X-Klyro: 1'", role)).toBeUndefined();
  });

  it.each([
    ["klyro decision post --file d.json", "manager"],
    ["klyro decision wait cache", "manager"],
    ["klyro decision acted cache disk", "manager"],
    ["curl -s http://localhost:6767/api/decisions -H 'X-Klyro: 1'", "manager"],
    ["curl -s http://localhost:6767/api/health", "manager"],
    ["curl -s http://localhost:6767/api/sessions -H 'X-Klyro: 1'", "manager"],
    ["curl -s http://localhost:6767/api/sessions/stop-1/screen -H 'X-Klyro: 1'", "manager"],
    ["curl -s 'http://localhost:6767/api/v1/sessions/away/screen?ansi=1' -H 'X-Klyro: 1'", "worker"],
  ])("allows %s (%s)", (command, role) => {
    expect(guardBash(command, role)).toBeUndefined();
  });

  it("serves the Updates view and starts an update, refusing one the service refuses", async () => {
    const view = { behind: 1, available: [], installed: [], unlisted: 1, log: [] };
    let starts = 0;
    let refuse = false;
    const updates = {
      view: async () => view,
      check: async () => ({ ...view, fetchedAt: "2026-12-10T12:00:00.000Z" }),
      start: async () => {
        if (refuse) throw new UpdateRefused("an update is already running");
        starts += 1;
        return view;
      },
    } as unknown as UpdatesService;
    const { api } = await serve({ updates });
    expect(await api("/api/updates")).toMatchObject({ status: 200, body: view });
    expect(await api("/api/updates/check", {})).toMatchObject({ status: 200, body: { fetchedAt: "2026-12-10T12:00:00.000Z" } });
    expect((await api("/api/updates/run", {})).status).toBe(202);
    expect(starts).toBe(1);
    refuse = true;
    expect(await api("/api/updates/run", {})).toMatchObject({ status: 409, body: { error: "an update is already running" } });
    expect((await api("/api/updates/run", { force: true })).status).toBe(400);
    expect(starts).toBe(1);
  });

  it("has no memory digest route when the server has no admin service", async () => {
    const { api } = await serve();
    expect((await api("/api/improve/memory-digest")).status).toBe(404);
  });

  it("has no Memory routes when the server has no admin service", async () => {
    const { api } = await serve();
    expect((await api("/api/v1/memory")).status).toBe(404);
    expect((await api("/api/v1/memory/forget", { repo: "o/r", id: "M-000001", reason: "gone" })).status).toBe(404);
  });

  it("has no Updates routes when the server has no updates service", async () => {
    const { api } = await serve();
    expect((await api("/api/updates")).status).toBe(404);
  });

  it("shows each role, sets a helper agent's model, and needs the passkey for a prompt change once one is registered", async () => {
    const { api, origin, configFile, configDir, dir } = await serve();
    const listed = await api("/api/roles");
    const names = (listed.body.roles as Array<{ name: string; kind: string }>).map((r) => r.name);
    expect(names.slice(0, 3)).toEqual(["manager", "worker", "triage"]);
    expect(names).toContain("klyro-lookup");
    expect(listed.body).toMatchObject({ maxAdditions: 4000, passkey: false });

    const set = await api("/api/roles", { kind: "set", role: "klyro-lookup", key: "model", value: "sonnet" });
    expect(set.body.command).toBe("klyro role set klyro-lookup model sonnet");
    expect(JSON.parse(await readFile(configFile, "utf8"))).toMatchObject({ sessions: { agents: { "klyro-lookup": "sonnet" } } });
    expect((await api("/api/roles", { kind: "set", role: "klyro-lookup", key: "model", value: "gpt" })).status).toBe(400);
    expect((await api("/api/roles", { kind: "set", role: "../../etc", key: "model", value: "opus" })).status).toBe(400);

    // No passkey yet: the page's own confirmation is the check.
    const saved = await api("/api/roles/prompt", { role: "worker", text: "Prefer small commits." });
    expect(saved.body).toMatchObject({ command: "klyro role prompt worker --file <file>", added: 21, removed: 0 });
    expect(await readFile(join(configDir, "prompts", "worker.md"), "utf8")).toBe("Prefer small commits.\n");
    expect((await api("/api/roles/prompt", { role: "worker", text: "x\u0007" })).status).toBe(400);
    expect((await api("/api/roles/prompt", { role: "worker", text: "x".repeat(4001) })).status).toBe(400);
    // The log keeps the size of the change, never the text.
    const log = await readFile(join(dir, "settings.log"), "utf8");
    expect(log).toContain("+21/-0 characters");
    expect(log).not.toContain("small commits");

    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    expect((await api("/api/roles/prompt", { role: "worker", text: "Prefer large commits." })).status).toBe(403);
    const other = await api("/api/roles/prompt/challenge", { role: "manager", text: "Prefer large commits." });
    expect((await api("/api/roles/prompt", { role: "worker", text: "Prefer large commits.", assertion: key.sign(other.body as { challenge: string }) })).status).toBe(403);
    const challenge = await api("/api/roles/prompt/challenge", { role: "worker", text: "" });
    const assertion = key.sign(challenge.body as { challenge: string });
    const cleared = await api("/api/roles/prompt", { role: "worker", text: "", assertion });
    expect(cleared.body).toMatchObject({ command: "klyro role prompt worker --clear", added: 0, removed: 21 });
    // A signature is good for one change only.
    expect((await api("/api/roles/prompt", { role: "worker", text: "", assertion })).status).toBe(403);
  });
});

describe("API v1 on the localhost page", () => {
  it("answers under /api/v1 as under /api, in the shapes the OpenAPI document gives", async () => {
    const { api, inbox } = await serve();
    await inbox.post(sampleDecision({ id: "cache" }));
    const decisions = await api("/api/v1/decisions");
    expect(decisions.status).toBe(200);
    expect(decisionsSchema.parse(decisions.body)).toEqual((await api("/api/decisions")).body);
    const related = [
      { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
      { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" },
      { kind: "change", label: "PR", missing: "no PR named" },
    ];
    expect(decisionsSchema.parse(decisions.body).decisions[0]?.related).toEqual(related);
    await inbox.store.withdraw("cache", "no longer needed");
    const all = await api("/api/v1/decisions?all=1");
    expect(decisionsSchema.parse(all.body).decisions.find((d) => d.decision.posted.id === "cache")?.related).toEqual(related);
    settingsSchema.parse((await api("/api/v1/settings")).body);
    shippedSchema.parse((await api("/api/v1/shipped")).body);
    const doc = await api("/api/v1/openapi.json");
    expect(doc.body).toMatchObject({ openapi: "3.1.0" });
    // Signing an action is for the Tailscale page; the localhost page changes settings as it always did.
    expect((await api("/api/v1/sign/challenge", { action: { kind: "update" } })).status).toBe(404);
    expect((await api("/api/v1/passkey/options", { code: "ABCDE-FGHJK" })).status).toBe(400);
    expect((await api("/api/v1/events")).status).toBe(404);
  });

  it("answers the settings help catalogue with X-Klyro: 1, and refuses a call without it", async () => {
    const { api } = await serve();
    const help = await api("/api/v1/settings/help");
    expect(help.status).toBe(200);
    expect(settingsHelpSchema.parse(help.body)).toEqual(SETTINGS_HELP);
    expect(help.body["track.autoMerge"]).toMatchObject({ risk: "high", confirm: { value: true } });
    expect((await api("/api/v1/settings/help", undefined, { "X-Klyro": "" })).status).toBe(403);
  });

  it("shows sessions.worker.small in the worker's settings", async () => {
    const { api, configFile } = await serve();
    await writeFile(configFile, JSON.stringify({ timeZone: "UTC", sessions: { worker: { model: "opus", small: { model: "haiku" } } } }));
    const body = settingsSchema.parse((await api("/api/v1/settings")).body);
    expect(body.settings.worker).toEqual({
      runtime: null,
      model: "opus",
      effort: null,
      autoCompactPercent: null,
      remoteControl: "off",
      choices: { runtime: "claude-code", models: ["haiku", "sonnet", "opus", "fable"], acceptsOtherModels: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], autoCompact: true, remoteControl: true },
      small: { model: "haiku", effort: null },
    });
  });

  it("sets and clears sessions.worker.small's model and effort, and only those", async () => {
    const { api, configFile, dir } = await serve();
    const set = (key: string, value: string) => api("/api/settings", { kind: "config", key, value });
    const changed = await set("sessions.worker.small.model", "haiku");
    expect(changed).toMatchObject({ status: 200, body: { command: "klyro config set sessions.worker.small.model haiku", settings: { settings: { worker: { small: { model: "haiku" } } } } } });
    expect((await set("sessions.worker.small.autoCompactPercent", "40")).status).toBe(400);

    const log = join(dir, "settings.log");
    const before = [await readFile(configFile, "utf8"), await readFile(log, "utf8")];
    expect((await set("sessions.worker.small.effort", "bogus")).status).toBe(400);
    expect([await readFile(configFile, "utf8"), await readFile(log, "utf8")]).toEqual(before);

    await writeFile(configFile, JSON.stringify({ timeZone: "UTC", sessions: { worker: { model: "opus", small: { model: "haiku" } } } }));
    const cleared = await set("sessions.worker.small.model", "null");
    expect(cleared.status).toBe(200);
    const view = settingsSchema.parse(cleared.body.settings);
    expect(view.settings.worker.small.model).toBeNull();
    expect(view.settings.worker.model).toBe("opus");
  });

  it("streams live events as text/event-stream", async () => {
    const { server } = await serve({ feed: true });
    const first = await new Promise<{ status: number; type: string; text: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: server.port, path: "/api/v1/events", headers: { Host: `localhost:${server.port}`, "X-Klyro": "1" } }, (res) => {
        res.setEncoding("utf8");
        res.once("data", (chunk: string) => {
          resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), text: chunk });
          req.destroy();
        });
      });
      req.on("error", (error) => ((error as NodeJS.ErrnoException).code === "ECONNRESET" ? undefined : reject(error)));
      req.end();
    });
    expect(first).toEqual({ status: 200, type: "text/event-stream; charset=utf-8", text: "retry: 5000\n\n" });
  });
});


const SIGN_IN_ON = JSON.stringify({ timeZone: "UTC", identity: { signIn: true } });

/** The server with sign-in on; `passkey` registers one as if it was there before, with no device record. */
async function gated(options: Parameters<typeof serve>[0] & { passkey?: boolean } = {}) {
  const s = await serve({ identity: true, config: SIGN_IN_ON, ...options });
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
    for (const [method, path] of [["POST", "/api/v1/nope"], ["GET", "/api/v1/nope"], ["POST", "/nope.json"], ["POST", "/now"], ["HEAD", "/api/v1/now"], ["GET", "/api/v1/signin"]] as const) {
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
    const s = await gated({ config: JSON.stringify({ timeZone: "UTC" }) });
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

  it("warns that remote access is a way around sign-in only while both are on", async () => {
    const s = await gated();
    const warning = async (signIn: boolean, enabled: boolean) => {
      await s.setConfig({ identity: { signIn }, remote: { enabled } });
      s.clock.advance(5_000);
      return (await s.api("/api/v1/identity")).body.warning;
    };
    expect(await warning(true, true)).toBe(SIGN_IN_REMOTE_WARNING);
    expect(await warning(true, false)).toBeUndefined();
    expect(await warning(false, true)).toBeUndefined();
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
    const s = await gated({ passkey: false, config: JSON.stringify({ timeZone: "UTC" }) });
    const options = await s.api("/api/v1/passkey/options", {});
    expect(options.status).toBe(200);
    await s.setConfig({ identity: { signIn: true } });
    s.clock.advance(5_000);
    expect((await s.api("/api/v1/passkey/register", { response: s.key.register(options.body as { challenge: string }) })).status).toBe(403);
    expect([await s.passkeyFile(), await s.stored("devices"), await s.stored("sessions")]).toEqual([undefined, 0, 0]);
  });

  it("refuses a response with nothing in it, with sign-in on and off", async () => {
    for (const config of [SIGN_IN_ON, JSON.stringify({ timeZone: "UTC" })]) {
      const s = await gated({ passkey: false, config });
      expect((await s.api("/api/v1/passkey/register", { response: {} })).status, config).toBe(403);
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

describe("sign-in on the localhost page: reading identity.signIn", () => {
  it("follows the config within 5 seconds, and at once when the clock went back", async () => {
    const s = await gated({ config: JSON.stringify({ timeZone: "UTC" }) });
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
    const s = await gated({ signInConfig: { signInOn: () => (asked++, reader.signInOn()), remoteOn: reader.remoteOn } });
    expect(await s.now()).toBe(200);
    expect(reads).toBe(1);
    signIn = true;
    clock.advance(5_000);
    held = new Promise((resolve) => (release = resolve));
    asked = 0;
    const together = Promise.all([s.now(), s.now(), s.now()]);
    while (asked < 3) await new Promise((resolve) => setImmediate(resolve));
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
    const rejects: SignInConfig = { signInOn: async () => Promise.reject(new Error("no")), remoteOn: async () => Promise.reject(new Error("no")) };
    expect(await (await gated({ signInConfig: rejects })).now()).toBe(401);
    expect(await (await gated({ config: null })).now()).toBe(200);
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
  async function serving(during: (at: { port: number; configFile: string }) => Promise<void>) {
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(paths.configFile, SIGN_IN_ON);
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({ name: "klyro-worker-x", role: "worker", ref: "o/r#2", cwd: paths.stateDir, startedAt: "2026-12-10T10:00:00.000Z" });
    let out = "";
    let ran = false;
    const program = buildProgram({
      env: {},
      paths,
      clock: new FakeClock(),
      run: async () => ({ code: 1, stdout: "", stderr: "" }),
      out: (t) => {
        out += t;
      },
      fail: () => {},
      interactive: async () => 0,
      stdin: async () => "",
      untilStopped: async () => {
        await during({ port: Number(/localhost:(\d+)/.exec(out)?.[1]), configFile: paths.configFile });
        ran = true;
      },
    });
    await program.parseAsync(["node", "klyro", "inbox", "serve", "--port", "0"]);
    expect(ran).toBe(true);
  }
  const nowStatus = async (port: number) => (await fetch(`http://localhost:${port}/api/v1/now`, { headers: { "X-Klyro": "1" } })).status;

  it("refuses the API and a session's terminal without a token", async () => {
    await serving(async ({ port }) => {
      expect(await nowStatus(port)).toBe(401);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/sessions/klyro-worker-x/terminal`, { headers: { Host: `localhost:${port}`, Origin: `http://localhost:${port}` } });
      const messages: string[] = [];
      ws.on("message", (data) => messages.push(Buffer.from(data as Buffer).toString()));
      ws.on("open", () => ws.send(JSON.stringify({ cols: 80, rows: 24 })));
      const closed = await new Promise<number>((resolve, reject) => {
        ws.on("close", resolve);
        ws.on("error", reject);
      });
      expect([closed, messages.map((m) => JSON.parse(m) as unknown)]).toEqual([1008, [{ error: "not signed in, or no such session" }]]);
    });
  });

  it("stays on when config.json is deleted before the first request", async () => {
    await serving(async ({ port, configFile }) => {
      await rm(configFile);
      expect(await nowStatus(port)).toBe(401);
    });
  });
});
