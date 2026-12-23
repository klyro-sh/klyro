import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { EnrollmentStore, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { signInConfig } from "../src/context.js";
import { IdentityStore } from "../src/identity/store.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { FindingStore, findingsFile } from "../src/findings.js";
import { FrictionLog } from "../src/friction.js";
import { MemoryStore, memoryFile } from "../src/memory.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { Refusal } from "../src/refusal.js";
import { ServeRecordStore } from "../src/remote/serve.js";
import type { Peer } from "../src/remote/tailscale.js";
import { SettingsService } from "../src/settings.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import type { PortalActions } from "../src/web/actions.js";
import { type AdminDeps, AdminService, configFields, type MemoryQuery } from "../src/web/admin.js";
import { API_ROUTES } from "../src/web/api.js";
import { type RunningRemoteServer, startRemoteServer } from "../src/web/remote.js";
import { type RunningInboxServer, startInboxServer } from "../src/web/server.js";
import { actionCommand } from "../src/web/shared-actions.js";
import { WebViews } from "../src/web/views.js";
import { sampleDecision, sampleTrustDecision } from "./decision-fixtures.js";
import { FakeClock, tempDir } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const HOST = "mac.tail1234.ts.net";
const ORIGIN = `https://${HOST}:8443`;
const DEVICE = "100.64.0.9";
const NOT_SERVED = "not served over Tailscale; use the localhost page on Klyro's machine";
/** The routes `remote.full` opens, and those it never does. */
const LOCAL_ONLY = API_ROUTES.filter((r) => r.remote === "local-only");
const LOCAL_ALWAYS = API_ROUTES.filter((r) => r.remote === "local-always");

const servers: Array<RunningInboxServer | RunningRemoteServer> = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

/**
 * The localhost server and the Tailscale listener beside it, as `klyro inbox
 * serve` runs them; with `full`, the listener gets the localhost server's
 * handlers of the local-only routes, as with `remote.full` on.
 */
async function serve(options: { full?: boolean; peer?: Peer } = {}) {
  const dir = await tempDir();
  const uiDir = join(dir, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html>app");
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(parseTicketRef("o/r#1"), new Date(0));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const remoteKeys = new RemoteKeyStore(join(dir, "remote-keys.json"), clock);
  const enrollment = new EnrollmentStore(join(dir, "remote-enroll.json"), clock);
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
    passkeys,
    remoteKeys,
    registry,
    events,
    blindPick: async () => ({ state: "failed", error: "off" }),
    url: "http://localhost/inbox",
    now: () => clock.now(),
  });
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({ timeZone: "UTC" }));
  const settings = new SettingsService({ configFile, registry, logFile: join(dir, "settings.log"), clock, configDir: dir, pluginDir: pluginDir() });
  const views = new WebViews({
    registry,
    tracks: async () => {
      throw new Error("not signed in to GitHub");
    },
    sessions: async () => ({ list: async () => [] }),
    store: inbox.store,
    settled: async () => false,
    events,
    doctor: async () => [],
    config: async () => (await loadConfig(configFile)).config,
    settings,
    clock,
  });
  const seen: unknown[][] = [];
  const answer = (name: string, args: unknown[], command: string) => {
    seen.push([name, ...args]);
    return Promise.resolve({ command, text: `${name} done` });
  };
  const actions = {
    sendSession: async (session: string, text: string) => {
      if (session === "pathy") throw new Refusal("cannot read /Users/someone/.local/state/klyro/sessions.json");
      return answer("sendSession", [session, text], actionCommand({ kind: "session-send", session, text }));
    },
    setTicketStatus: (issue: string, status: string) => answer("setTicketStatus", [issue, status], actionCommand({ kind: "ticket-status", issue, status })),
  } as unknown as PortalActions;
  const adminCalls: string[] = [];
  const admin = {
    health: async () => ({ checks: [] }),
    run: async (action: string) => {
      adminCalls.push(`run ${action}`);
      return {
        command: `klyro ${action}`,
        ok: true,
        lines: [
          `Its output goes to ${join(dir, "admin", "jobs.log")}. If this page does not come back, run \`klyro install\` in a terminal.`,
          `\`klyro install\` started less than 2 minutes ago; wait for it, or read ${join(dir, "admin", "jobs.log")}.`,
        ],
      };
    },
    // The real jobs run, read from the test state.
    jobs: () => new AdminService({ clock, stateDir: dir } as unknown as AdminDeps).jobs(),
    // The real Improve view, read from the test state.
    improve: () =>
      new AdminService({
        clock,
        configFile,
        stateDir: dir,
        friction: () => new FrictionLog({ stateDir: dir, clock }).read(),
        triage: async () => ({ runs: [], paused: false, idleRuns: 0 }),
        findings: new FindingStore({ stateDir: dir, clock }),
        registry,
      } as unknown as AdminDeps).improve(),
    // The real Memory view, read from the test state.
    memory: (query: MemoryQuery) => new AdminService({ stateDir: dir, memory: new MemoryStore({ stateDir: dir, clock }) } as unknown as AdminDeps).memory(query),
    config: async (passkey: boolean) => {
      const { config, raw } = await loadConfig(configFile);
      return { configFile, stateDir: dir, fields: configFields(config, raw), passkey };
    },
    // The real Remote access view, read from the test config.
    remote: (localUrl: string) =>
      new AdminService({
        remote: { config: async () => (await loadConfig(configFile)).config, records: new ServeRecordStore(join(dir, "remote-serve.json")) },
        remoteKeys,
        passkeys,
      } as unknown as AdminDeps).remote(localUrl),
    remoteSetup: async () => {
      adminCalls.push("remoteSetup");
      return [];
    },
    remoteOff: async () => {
      adminCalls.push("remoteOff");
      return ["Remote access is off."];
    },
    removeRemoteKey: async (key: string) => {
      adminCalls.push(`removeRemoteKey ${key}`);
      return [];
    },
    enroll: async () => {
      adminCalls.push("enroll");
      return { code: "ABCDE-FGHJK", expires: "", url: "" };
    },
  } as unknown as AdminService;
  const roles = { view: async () => ({ roles: [], maxAdditions: 4000, passkey: false }) };
  const local = await startInboxServer({ inbox, passkeys, clock, port: 0, views, settings, roles, actions, admin, uiDir, identity: new IdentityStore(dir, clock), identityCodes: new EnrollmentStore(join(dir, "identity", "enroll.json"), clock), signInConfig: signInConfig({ paths: { configFile }, clock }) });
  servers.push(local);
  const updatesView = { behind: 0, available: [], installed: [], unlisted: 0, log: [], auto: { enabled: false, intervalMinutes: 30, skips: 0 } };
  const started: string[] = [];
  const server = await startRemoteServer({
    inbox,
    views,
    settings,
    updates: {
      view: async () => updatesView,
      start: async () => {
        started.push("update");
        return updatesView;
      },
    },
    away: {
      view: async () => ({ away: false, hours: null, timeZone: "UTC" }),
      set: async (on) => {
        started.push(`away ${on}`);
        return { away: on, hours: null, timeZone: "UTC" };
      },
    },
    remoteKeys,
    enrollment,
    clock,
    port: 0,
    host: HOST,
    httpsPort: 8443,
    login: "owner@example.com",
    whois: async () => options.peer ?? { login: "Owner@Example.com", tagged: false },
    uiDir,
    ...(options.full === true ? { full: local.fullRemote } : {}),
  });
  servers.push(server);
  const call = (path: string, init: { body?: unknown; method?: string; headers?: Record<string, string | undefined>; port?: number } = {}) =>
    new Promise<{ status: number; body: string; json: () => any }>((resolve, reject) => {
      const data = init.body === undefined ? undefined : JSON.stringify(init.body);
      const toLocal = init.port !== undefined;
      const all: Record<string, string | undefined> = {
        ...(toLocal
          ? { Host: `localhost:${init.port}`, ...(data === undefined ? {} : { Origin: `http://localhost:${init.port}` }) }
          : { Host: `${HOST}:8443`, "X-Forwarded-For": DEVICE, "Tailscale-User-Login": "owner@example.com", ...(data === undefined ? {} : { Origin: ORIGIN }) }),
        "X-Klyro": "1",
        ...(data === undefined ? {} : { "Content-Type": "application/json" }),
        ...init.headers,
      };
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(all)) if (v !== undefined) headers[k] = v;
      const method = init.method ?? (data === undefined ? "GET" : "POST");
      const req = request({ host: "127.0.0.1", port: init.port ?? server.port, path, method, headers }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, json: () => JSON.parse(body) }));
      });
      req.on("error", reject);
      req.end(data);
    });
  /** Registers the local passkey, as the localhost page's Passkey section does. */
  const registerLocal = async () => {
    const signer = new Signer({ passkeys, clock, origin: `http://localhost:${local.port}` });
    const key = new SoftAuthenticator(`http://localhost:${local.port}`, "localhost");
    await signer.register(key.register(await signer.registrationOptions()) as never);
    expect(await signer.registered()).toBe(true);
  };
  const config = async () => JSON.parse(await readFile(configFile, "utf8")) as Record<string, any>;
  const log = async () => (await settings.recent())[0];
  return { dir, local, server, call, inbox, seen, started, adminCalls, registerLocal, config, log, configFile, enrollment };
}

/** A request each route accepts far enough to show whether the listener served it. */
function callFor(route: (typeof API_ROUTES)[number]): { path: string; method: string; body?: unknown } {
  const path = `/api/v1${route.path.replace(/\{[a-z]+\}/g, "x")}`;
  return route.method === "POST" ? { path, method: "POST", body: {} } : { path, method: "GET" };
}

describe("remote.full off", () => {
  it("refuses every local-only and local-always route, the terminal socket's address, and the other pages, as before", async () => {
    const r = await serve();
    for (const route of [...LOCAL_ONLY, ...LOCAL_ALWAYS]) {
      const c = callFor(route);
      const answer = await r.call(c.path, { method: c.method, body: c.body });
      expect([answer.status, answer.json().error], route.id).toEqual([403, NOT_SERVED]);
    }
    expect((await r.call("/now")).status).toBe(404);
    expect((await r.call("/design")).status).toBe(404);
    // The scenario's step 4: the same send that full mode serves.
    const send = await r.call("/api/v1/sessions/send", { body: { session: "klyro-worker-x", text: "hi" } });
    expect([send.status, send.json().error]).toEqual([403, NOT_SERVED]);
    expect(r.seen).toEqual([]);
  });
});

describe("an assertion that cannot be read, over Tailscale", () => {
  it.each([false, true])("is refused as a wrong signature is, and changes, starts, answers and registers nothing (remote.full %s)", async (full) => {
    const r = await serve({ full });
    const phone = new SoftAuthenticator(ORIGIN, HOST);
    const options = await r.call("/api/v1/passkey/options", { body: { code: (await r.enrollment.issue()).code } });
    expect(options.status).toBe(200);
    expect((await r.call("/api/v1/passkey/register", { body: { response: phone.register(options.json()), label: "phone" } })).status).toBe(200);
    const { decision } = await r.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const trust = (await r.inbox.post(sampleTrustDecision({ id: "trust-a" }), { clerk: true })).decision;
    const state = async () => [await readFile(r.configFile, "utf8"), await readFile(join(r.dir, "remote-keys.json"), "utf8")];
    const before = await state();
    for (const malformed of [{}, { response: {} }]) {
      for (const [path, body] of [
        ["/api/v1/settings", { kind: "config", key: "timeZone", value: "Europe/Sofia", assertion: malformed }],
        ["/api/v1/updates/run", { assertion: malformed }],
        ["/api/v1/away", { on: true, assertion: malformed }],
        ["/api/v1/decisions/deploy/answer", { chosen: "disk", note: "", digest: decision.digest, assertion: malformed }],
        ["/api/v1/decision-batch/answer", { entries: [{ id: "trust-a", digest: trust.digest }], chosen: "trust", assertion: malformed }],
        ["/api/v1/passkey/register", { response: malformed, label: "tablet" }],
      ] as const) {
        const refused = await r.call(path, { body });
        expect([refused.status, refused.json()], `${path} ${JSON.stringify(malformed)}`).toEqual([403, { error: "the passkey response cannot be read" }]);
      }
    }
    expect(await state()).toEqual(before);
    expect(r.started).toEqual([]);
    for (const id of ["deploy", "trust-a"]) {
      const stored = await r.inbox.store.get(id);
      expect([stored.status, stored.answer], id).toEqual(["open", undefined]);
    }
  });
});

describe("the page's full-mode signal", () => {
  it("answers full on the remote GET /decisions, and no full key on localhost", async () => {
    const on = await serve({ full: true });
    const remoteOn = (await on.call("/api/v1/decisions")).json();
    expect([remoteOn.remote, remoteOn.full]).toEqual([true, true]);
    const localOn = (await on.call("/api/v1/decisions", { port: on.local.port })).json();
    expect("full" in localOn).toBe(false);
    const off = await serve();
    const remoteOff = (await off.call("/api/v1/decisions")).json();
    expect([remoteOff.remote, remoteOff.full]).toEqual([true, false]);
    expect("full" in (await off.call("/api/v1/decisions", { port: off.local.port })).json()).toBe(false);
  });

  it("answers full on the localhost GET /admin/remote from the config's remote.full", async () => {
    const r = await serve();
    expect((await r.call("/api/v1/admin/remote", { port: r.local.port })).json().full).toBe(false);
    await writeFile(r.configFile, JSON.stringify({ timeZone: "UTC", remote: { full: true } }));
    const view = await r.call("/api/v1/admin/remote", { port: r.local.port });
    expect([view.status, view.json().full]).toEqual([200, true]);
  });
});

describe("remote.full on", () => {
  it("serves the app's pages, the design tokens page among them", async () => {
    const r = await serve({ full: true });
    for (const path of ["/now", "/design"]) {
      const page = await r.call(path);
      expect([path, page.status, page.body]).toEqual([path, 200, "<!doctype html>app"]);
    }
  });

  it("hands over exactly the 33 local-only routes' handlers", async () => {
    const r = await serve({ full: true });
    expect(new Set(Object.keys(r.local.fullRemote))).toEqual(new Set(LOCAL_ONLY.map((x) => x.id)));
    expect(Object.keys(r.local.fullRemote)).toHaveLength(33);
    expect(LOCAL_ALWAYS.map((x) => x.id).sort()).toEqual(["getIdentity", "postAdminChallenge", "postPasskeyReplace", "postPromptChallenge", "postRemoteEnroll", "postSignIn", "postSignInOptions", "postSignOut"]);
  });

  it("serves every local-only route to the owner", async () => {
    const r = await serve({ full: true });
    for (const route of LOCAL_ONLY) {
      const c = callFor(route);
      const answer = await r.call(c.path, { method: c.method, body: c.body });
      expect(answer.status === 403 && answer.body.includes(NOT_SERVED), `${route.id}: ${answer.status} ${answer.body}`).toBe(false);
    }
    expect((await r.call("/api/v1/health")).status).toBe(200);
    expect((await r.call("/api/v1/admin/config")).status).toBe(200);
    expect((await r.call("/api/v1/roles")).status).toBe(200);
    const sent = await r.call("/api/v1/sessions/send", { body: { session: "klyro-worker-x", text: "hi" } });
    expect(sent.status).toBe(200);
    expect(r.seen).toEqual([["sendSession", "klyro-worker-x", "hi"]]);
    expect((await r.call("/api/v1/tickets/status", { body: { issue: "o/r#2", status: "ready" } })).status).toBe(200);
  });

  it("replaces local paths in the Memory page's errors over Tailscale, and keeps them on localhost", async () => {
    const r = await serve({ full: true });
    const file = memoryFile(r.dir, "o/r");
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "not json");
    const far = await r.call("/api/v1/memory");
    expect(far.status).toBe(200);
    const view = far.json();
    expect(view.repos).toEqual([{ repo: "o/r", error: expect.stringContaining("<path>") }]);
    expect(view.error).toContain("<path> cannot be read as Klyro's memory");
    expect(far.body).not.toContain(r.dir);
    const near = (await r.call("/api/v1/memory", { port: r.local.port })).json();
    expect(near.error).toContain(file);
    expect(near.repos[0].error).toContain(file);
  });

  it("refuses the opened routes when any one gate fails", async () => {
    const r = await serve({ full: true });
    const send = { session: "klyro-worker-x", text: "hi" };
    const refusals = [
      { headers: { "Tailscale-User-Login": "someone@else.com" }, status: 403 },
      { headers: { Host: "evil.example" }, status: 421 },
      { headers: { "X-Klyro": undefined }, status: 403 },
      { headers: { Origin: "https://evil.example" }, status: 403 },
      { headers: { "X-Forwarded-For": "192.168.1.4" }, status: 403 },
    ];
    for (const { headers, status } of refusals) {
      expect((await r.call("/api/v1/sessions/send", { body: send, headers })).status, JSON.stringify(headers)).toBe(status);
      expect((await r.call("/api/v1/health", { headers })).status, JSON.stringify(headers)).toBe(status);
    }
    expect(r.seen).toEqual([]);
    for (const peer of [{ login: "someone@else.com", tagged: false }, { login: "owner@example.com", tagged: true }]) {
      const other = await serve({ full: true, peer });
      expect((await other.call("/api/v1/sessions/send", { body: send })).status).toBe(403);
      expect((await other.call("/api/v1/health")).status).toBe(403);
      expect(other.seen).toEqual([]);
    }
  });

  it("refuses to change identity.signIn, with and without a registered passkey", async () => {
    const r = await serve({ full: true });
    const before = await r.config();
    const change = () => r.call("/api/v1/admin/config", { body: { key: "identity.signIn", value: "true" } });
    expect((await change()).status).toBe(409);
    await r.registerLocal();
    expect((await change()).status).toBe(403);
    expect(await r.config()).toEqual(before);
  });

  it("keeps the local-always routes off the listener, and the localhost page still serves them", async () => {
    const r = await serve({ full: true });
    for (const path of ["/api/v1/admin/passkey/replace", "/api/v1/admin/remote/enroll", "/api/v1/admin/sign", "/api/v1/roles/prompt/challenge"]) {
      const body = path === "/api/v1/admin/sign" ? { action: { kind: "admin", action: { id: "remote-off" } } } : path.endsWith("challenge") ? { role: "worker", text: "x" } : {};
      const far = await r.call(path, { body });
      expect([far.status, far.json().error], path).toEqual([403, NOT_SERVED]);
      const near = await r.call(path, { body, port: r.local.port });
      expect(near.body.includes(NOT_SERVED), path).toBe(false);
      expect(near.status, `${path}: ${near.body}`).not.toBe(404);
    }
    expect(r.adminCalls).not.toContain("enroll");
  });

  it("keeps the routes the listener already handled as they were", async () => {
    const r = await serve({ full: true });
    await r.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    expect((await r.call("/api/v1/decisions/deploy/withdraw", { body: { reason: "skip" } })).status).toBe(403);
    expect((await r.call("/api/v1/passkey/options", { body: {} })).status).toBe(403);
    const plain = await r.inbox.post(sampleDecision({ id: "cache" }));
    expect((await r.call("/api/v1/decisions/cache/answer", { body: { chosen: "disk", note: "ok", digest: plain.decision.digest } })).status).toBe(200);
    expect((await r.inbox.store.get("cache")).answer).toMatchObject({ chosen: "disk", by: "remote" });
    // Signed stays signed: a remote passkey's assertion, as without remote.full.
    for (const [path, body] of [
      ["/api/v1/settings", { kind: "config", key: "timeZone", value: "Europe/Sofia" }],
      ["/api/v1/updates/run", {}],
      ["/api/v1/away", { on: true }],
    ] as const) {
      expect((await r.call(path, { body })).status, path).toBe(403);
    }
    expect((await r.config()).timeZone).toBe("UTC");
    expect(r.started).toEqual([]);
  });

  it("refuses remote-setup always, and runs remote-off and removing a key only while no passkey is registered", async () => {
    const r = await serve({ full: true });
    const act = (action: Record<string, unknown>) => r.call("/api/v1/admin/action", { body: { action } });
    expect((await act({ id: "remote-setup" })).status).toBe(409);
    expect((await act({ id: "remote-off" })).status).toBe(200);
    expect((await act({ id: "remote-key-remove", key: "abcdef" })).status).toBe(200);
    expect(r.adminCalls).toEqual(["remoteOff", "removeRemoteKey abcdef"]);
    await r.registerLocal();
    for (const action of [{ id: "remote-setup" }, { id: "remote-off" }, { id: "remote-key-remove", key: "abcdef" }]) {
      const refused = await act(action);
      expect(refused.status, action.id).toBe(403);
      expect(refused.json().error).toContain("localhost page");
    }
    expect(r.adminCalls).toEqual(["remoteOff", "removeRemoteKey abcdef"]);
  });

  it("writes a role setting and an unsigned config key as remote while no passkey is registered", async () => {
    const r = await serve({ full: true });
    const role = await r.call("/api/v1/roles", { body: { kind: "set", role: "worker", key: "model", value: "opus" } });
    expect(role.status, role.body).toBe(200);
    expect((await r.config()).sessions.worker.model).toBe("opus");
    expect(await r.log()).toMatchObject({ by: "remote" });
    const port = await r.call("/api/v1/admin/config", { body: { key: "inbox.port", value: "6790" } });
    expect(port.status, port.body).toBe(200);
    expect((await r.config()).inbox.port).toBe(6790);
    expect(await r.log()).toMatchObject({ by: "remote", command: "klyro config set inbox.port 6790" });
    // A key that weakens a safety check needs a passkey to exist first.
    const before = await readFile(r.configFile, "utf8");
    expect((await r.call("/api/v1/admin/config", { body: { key: "remote.enabled", value: "false" } })).status).toBe(409);
    expect(await readFile(r.configFile, "utf8")).toBe(before);
  });

  it("refuses what the local passkey guards once one is registered, and writes nothing", async () => {
    const r = await serve({ full: true });
    await r.registerLocal();
    const before = await readFile(r.configFile, "utf8");
    for (const [path, body] of [
      ["/api/v1/admin/config", { key: "inbox.port", value: "6790" }],
      ["/api/v1/admin/config", { key: "remote.enabled", value: "false" }],
      ["/api/v1/health/run", { action: "uninstall" }],
      ["/api/v1/roles/prompt", { role: "worker", text: "Be brief." }],
    ] as const) {
      const refused = await r.call(path, { body });
      expect(refused.status, `${path}: ${refused.body}`).toBe(403);
      expect(refused.json().error).toContain("localhost page");
    }
    expect(await readFile(r.configFile, "utf8")).toBe(before);
    expect(r.adminCalls).toEqual([]);
    await expect(stat(join(r.dir, "prompts", "worker.md"))).rejects.toThrow();
  });

  it("refuses a role's runtime over Tailscale with no passkey and with one, and writes nothing", async () => {
    const r = await serve({ full: true });
    const before = await readFile(r.configFile, "utf8");
    const body = { key: "sessions.manager.runtime", value: "claude-code" };
    expect((await r.call("/api/v1/admin/config", { body })).status).toBe(409);
    expect(await readFile(r.configFile, "utf8")).toBe(before);
    await r.registerLocal();
    const refused = await r.call("/api/v1/admin/config", { body });
    expect(refused.status).toBe(403);
    expect(await readFile(r.configFile, "utf8")).toBe(before);
  });

  it.each([
    ["runtimes.claude-code.plugin", "false"],
    ["runtimes.claude-code.permissionMode", "plan"],
    ["runtimes.claude-code.command", "/opt/claude"],
  ])("refuses %s over Tailscale with no passkey and with one, and writes nothing", async (key, value) => {
    const r = await serve({ full: true });
    const before = await readFile(r.configFile, "utf8");
    expect((await r.call("/api/v1/admin/config", { body: { key, value } })).status).toBe(409);
    expect(await readFile(r.configFile, "utf8")).toBe(before);
    await r.registerLocal();
    const refused = await r.call("/api/v1/admin/config", { body: { key, value } });
    expect(refused.status).toBe(403);
    expect(refused.json().error).toContain("localhost page");
    expect(await readFile(r.configFile, "utf8")).toBe(before);
  });

  it("sends no path on Klyro's machine in an error", async () => {
    const r = await serve({ full: true });
    const failed = await r.call("/api/v1/sessions/send", { body: { session: "pathy", text: "hi" } });
    expect(failed.status).toBe(409);
    expect(failed.body).not.toContain("/Users/");
    expect(failed.json().error).toContain("<path>");
  });

  it("replaces local paths in the Improve page over Tailscale, and keeps them on localhost", async () => {
    const r = await serve({ full: true });
    await writeFile(
      findingsFile(r.dir),
      JSON.stringify({
        version: 1,
        findings: [
          {
            id: "N-aaaaaa",
            repo: "o/r",
            priority: "low",
            file: "src/a.ts",
            what: "stale note in /Users/someone/.local/state/klyro/a.json",
            seen: [{ at: "2026-12-10T12:00:00.000Z", session: "w1" }],
            promoted: { track: "/Users/someone/x#1", by: "m1", startedAt: "2026-12-10T12:00:00.000Z", body: "b", bodyHash: "0".repeat(64), issue: "o/r#9" },
          },
        ],
      }),
    );
    await mkdir(join(r.dir, "reports"), { recursive: true });
    await writeFile(join(r.dir, "reports", "scorecard-2026-12-10.md"), "score");
    const log = new FrictionLog({ stateDir: r.dir, clock: new FakeClock() });
    const id = await log.add({
      session: "w1",
      what: "read /Users/someone/.local/state/klyro/a.json",
      workaround: "used /Users/someone/b",
      cause: "/Users/someone/c",
      status: "open",
      detail: "see /Users/someone/.local/state/klyro/sessions.json",
    });
    await log.handle(id, "declined", "fixed in /Users/someone/d", "triage");
    const far = await r.call("/api/v1/improve");
    expect(far.status).toBe(200);
    const view = far.json();
    expect(view.findings[0].related).toEqual([
      { kind: "finding", label: "N-aaaaaa", href: "/improve?finding=N-aaaaaa" },
      { kind: "track", label: "Track", missing: "not a ticket ref" },
      { kind: "ticket", label: "o/r#9", href: "https://github.com/o/r/issues/9" },
    ]);
    expect(view.findings[0].promotion.track).toContain("<path>");
    expect(view.findings[0].what).toContain("<path>");
    expect(view.friction[0].detail).toContain("<path>");
    expect(view.friction[0].handled.detail).toContain("<path>");
    expect(far.body).not.toContain("/Users/");
    expect(far.body).not.toContain(r.dir);
    const near = (await r.call("/api/v1/improve", { port: r.local.port })).json();
    expect(near.findings[0].promotion.track).toBe("/Users/someone/x#1");
    expect(near.findings[0].what).toBe("stale note in /Users/someone/.local/state/klyro/a.json");
    expect(near.scorecard.file).toBe(join(r.dir, "reports", "scorecard-2026-12-10.md"));
  });

  it("replaces the local path in an unreadable findings.json's error over Tailscale, and keeps it on localhost", async () => {
    const r = await serve({ full: true });
    await writeFile(findingsFile(r.dir), "not json");
    const far = await r.call("/api/v1/improve");
    expect(far.status).toBe(200);
    const view = far.json();
    expect(view.findings).toEqual([]);
    expect(view.findingsError).toContain("<path>");
    expect(far.body).not.toContain("/Users/");
    expect(far.body).not.toContain(r.dir);
    const near = (await r.call("/api/v1/improve", { port: r.local.port })).json();
    expect(near.findingsError).toContain(findingsFile(r.dir));
  });

  it("replaces local paths in the jobs run over Tailscale, and keeps them on localhost", async () => {
    const r = await serve({ full: true });
    await mkdir(join(r.dir, "admin"), { recursive: true });
    await writeFile(join(r.dir, "admin", "jobs.json"), JSON.stringify({ command: "klyro install /Users/someone/x", startedAt: "2026-12-10T12:00:00.000Z" }));
    await writeFile(
      join(r.dir, "admin", "jobs.log"),
      "installed runner: every 15 minutes (launchd)\nlogs in /Users/someone/Library/Logs/klyro\nwrote /Users/someone/Library/LaunchAgents/x.plist\n",
    );
    const far = await r.call("/api/v1/health/jobs");
    expect(far.status).toBe(200);
    expect(far.json().run.command).toBe("klyro install <path>");
    expect(far.json().run.lines).toEqual(["installed runner: every 15 minutes (launchd)", "logs in <path>", "wrote <path>"]);
    expect(far.body).not.toContain("/Users/");
    expect(far.body).not.toContain(r.dir);
    const near = (await r.call("/api/v1/health/jobs", { port: r.local.port })).json();
    expect(near.run.command).toBe("klyro install /Users/someone/x");
    expect(near.run.lines).toEqual([
      "installed runner: every 15 minutes (launchd)",
      "logs in /Users/someone/Library/Logs/klyro",
      "wrote /Users/someone/Library/LaunchAgents/x.plist",
    ]);
  });

  it("replaces local paths in every Health action's answer over Tailscale, and keeps it on localhost", async () => {
    const r = await serve({ full: true });
    const far = await r.call("/api/v1/health/run", { body: { action: "install" } });
    expect(far.status).toBe(200);
    expect(far.json().lines).toEqual([
      "Its output goes to <path> If this page does not come back, run `klyro install` in a terminal.",
      "`klyro install` started less than 2 minutes ago; wait for it, or read <path>",
    ]);
    expect(far.body).not.toContain(r.dir);
    const near = await r.call("/api/v1/health/run", { body: { action: "install" }, port: r.local.port });
    expect(near.status).toBe(200);
    const lines = near.json().lines;
    expect(lines[0]).toContain(join(r.dir, "admin", "jobs.log"));
    expect(lines[1]).toContain(join(r.dir, "admin", "jobs.log"));
    const snapshot = await r.call("/api/v1/health/run", { body: { action: "snapshot" } });
    expect(snapshot.status).toBe(200);
    expect(snapshot.json().lines).toEqual([
      "Its output goes to <path> If this page does not come back, run `klyro install` in a terminal.",
      "`klyro install` started less than 2 minutes ago; wait for it, or read <path>",
    ]);
    expect(snapshot.body).not.toContain(r.dir);
    expect(r.adminCalls).toEqual(["run install", "run install", "run snapshot"]);
  });

  it("still listens on 127.0.0.1 only", async () => {
    const r = await serve({ full: true });
    expect(r.server.address).toBe("127.0.0.1");
  });
});
