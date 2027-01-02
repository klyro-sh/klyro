import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { type IncomingHttpHeaders, request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { z } from "zod";
import { loadConfig } from "../src/config.js";
import { Inbox, type SecretRequestGate } from "../src/decisions/inbox.js";
import { ownerKeyFile, PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { EnrollmentStore, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { signInConfig } from "../src/context.js";
import { IdentityStore } from "../src/identity/store.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { FindingStore, findingsFile } from "../src/findings.js";
import { obtainCredentials } from "../src/github/codehost.js";
import { githubSignIn } from "../src/github/sign-in.js";
import { FrictionLog } from "../src/friction.js";
import { MemoryStore, memoryFile } from "../src/memory.js";
import { remoteOwnerKeysFile } from "../src/paths.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { Refusal } from "../src/refusal.js";
import { dueRelease, releaseReminderFile } from "../src/release-reminder.js";
import { removeKey } from "../src/remote/keys.js";
import { ServeRecordStore } from "../src/remote/serve.js";
import type { Peer } from "../src/remote/tailscale.js";
import { type ChangeSource, SettingsService } from "../src/settings.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import type { PortalActions } from "../src/web/actions.js";
import { runtimeStatuses } from "../src/runtimes/status.js";
import { type AdminDeps, AdminService, configFields, type MemoryQuery } from "../src/web/admin.js";
import { API_ROUTES } from "../src/web/api.js";
import { LiveFeed } from "../src/web/feed.js";
import { checkAccessToken } from "../src/web/oauth.js";
import { ActivityLog } from "../src/activity-log.js";
import { type RunningRemoteServer, startRemoteServer } from "../src/web/remote.js";
import { buildProgram } from "../src/cli.js";
import { decisionStore } from "../src/context.js";
import { appleValue, type AppleCredential, PUSH_SECRETS } from "../src/push/credentials.js";
import { type PushQueue, PushQueueStore, queueText } from "../src/push/queue.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { APPLE_HOST, appleKey, IOS, pushWorld } from "./push-world.js";
import { type RunningInboxServer, SECURITY_HEADERS, type SignInConfig, startInboxServer } from "../src/web/server.js";
import { actionCommand } from "../src/web/shared-actions.js";
import { configCommand, REMOTE_SIGN_IN_RECOVERY, type RemoteKeyRow } from "../src/web/shared-admin.js";
import { WebViews } from "../src/web/views.js";
import { sampleDecision, sampleTrustDecision } from "./decision-fixtures.js";
import { FakeClock, tempDir } from "./helpers.js";
import { addKey, appClient, appWithKey, DAMAGED, hold } from "./app-keys.js";
import { SoftDevice } from "./soft-device.js";
import { mcpOver, watched } from "./serve-inbox.js";
import { rulingRequests, runCli, savedMemory } from "./ruling-helpers.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionTerminals } from "../src/web/terminal.js";
import { sbomsViewSchema, settingsHistorySchema } from "../src/web/schemas-admin.js";
import { SbomPages } from "../src/web/sboms-view.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

/** While `full`, the write of the phones' file fails. */
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("../src/fsutil.js", async (importOriginal) => (await import("./disk-fault.js")).failingPhoneWrites(disk, importOriginal));

const HOST = "mac.tail1234.ts.net";
const ORIGIN = `https://${HOST}:8443`;
const DEVICE = "100.64.0.9";
const NOT_SERVED = "not served over Tailscale; use the localhost page on Klyro's machine";
/** In the refusal of a change that stays on the Mac, and in that of a page with no passkey of its own. */
const ON_THE_MAC = "is done only on the localhost page on Klyro's machine";
const LINEAR_SEEN = { tracker: "github", linear: null, stops: [] };
const LINEAR_CONNECT = { id: "linear-connect", mapping: { workspace: "example", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "owner/app" }, seen: LINEAR_SEEN };
const LINEAR_DISCONNECT = { id: "linear-disconnect", seen: LINEAR_SEEN };
const ENROLL = "klyro remote enroll";
/** The routes `remote.full` opens, and those it never does. */
const LOCAL_ONLY = API_ROUTES.filter((r) => r.remote === "local-only");
const LOCAL_ALWAYS = API_ROUTES.filter((r) => r.remote === "local-always");

const servers: Array<RunningInboxServer | RunningRemoteServer> = [];
const stores: IdentityStore[] = [];
afterEach(async () => {
  disk.full = false;
  for (const s of servers.splice(0)) await s.close();
  for (const s of stores.splice(0)) await s.clients.idle();
});

/**
 * The localhost server and the Tailscale listener beside it, as `klyro inbox
 * serve` runs them; with `full`, the listener gets the localhost server's
 * handlers of the local-only routes, as with `remote.full` on.
 */
/** The id of the push `pushQueue` holds. */
const PUSH_ID = "-Fake_Push-Id_00000001";
const OLD_PUSH_ID = "fake-push-id-000000002";

/** A queue with a push of a minute ago, and one of more than 7 days ago. */
function pushQueue(now: number): PushQueue {
  const at = new Date(now - 60_000).toISOString();
  const event = { at, seen: now, track: "o/r#1", ticket: "o/r#2" };
  return {
    version: 1,
    lookedAt: now,
    decisions: [],
    logs: [],
    waiting: { items: [] },
    pushes: [
      { id: OLD_PUSH_ID, at: now - 7 * 24 * 60 * 60_000 - 1, items: [{ kind: "decision", at, seen: now, decision: "d-0" }], more: {}, clients: [] },
      {
        id: PUSH_ID,
        at: now - 60_000,
        items: [{ kind: "decision", at, seen: now, decision: "d-1" }, { kind: "question", ...event, event: 3, session: "klyro-worker-x" }, { kind: "failed-checks", ...event, event: 4, pr: "o/r#9" }],
        more: { question: 2, decision: 1 },
        clients: [],
      },
    ],
  };
}

async function serve(options: { secretRequests?: SecretRequestGate; full?: boolean; peer?: Peer; signIn?: boolean; signInConfig?: SignInConfig; httpsPort?: number; terminal?: boolean; activity?: false } = {}) {
  const dir = await tempDir();
  const uiDir = join(dir, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html>app");
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(parseTicketRef("o/r#1"), new Date(0));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"), ownerKeyFile(dir));
  const remoteKeys = new RemoteKeyStore(join(dir, "remote-keys.json"), clock, remoteOwnerKeysFile(dir));
  const enrollment = new EnrollmentStore(join(dir, "remote-enroll.json"), clock);
  const identity = new IdentityStore(dir, clock);
  stores.push(identity);
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
    passkeys,
    remoteKeys,
    appKeys: identity.appKeys,
    registry,
    events,
    ...(options.secretRequests !== undefined ? { secretRequests: options.secretRequests } : {}),
    blindPick: async () => ({ state: "failed", error: "off" }),
    url: "http://localhost/inbox",
    now: () => clock.now(),
  });
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: options.signIn === true } }));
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
    dueRelease: () => dueRelease({ stateDir: dir, clock, settings: { repo: "o/r", afterDays: 14, versionPullRequest: false } }),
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
    stopSession: (session: string) => answer("stopSession", [session], actionCommand({ kind: "session-stop", session, keepWorktree: false, force: false })),
    peekSession: (session: string) => answer("peekSession", [session], "klyro session peek"),
    approveMerge: (issue: string) => answer("approveMerge", [issue], actionCommand({ kind: "approve-merge", issue })),
    addTrack: (issue: string) => answer("addTrack", [issue], actionCommand({ kind: "track-add", issue })),
    // Not in `seen`: an empty body runs them.
    runRunner: async () => ({ command: "klyro runner", text: "ran" }),
    runClerk: async () => ({ command: "klyro clerk", text: "ran" }),
    setTicketStatus: (issue: string, status: string) => answer("setTicketStatus", [issue, status], actionCommand({ kind: "ticket-status", issue, status })),
  } as unknown as PortalActions;
  const adminCalls: string[] = [];
  // The real owner rulings, on the test state's memory.
  const rulings = new AdminService({ clock, stateDir: dir, memory: new MemoryStore({ stateDir: dir, clock }) } as unknown as AdminDeps);
  /** What the fake `klyro uninstall` answers; a test sets it to refused. */
  const uninstall = { ok: true };
  const admin = {
    // The real rows; no program is there.
    runtimes: async (force: boolean) => {
      const { config } = await loadConfig(configFile);
      const deps = { paths: { cacheDir: join(dir, "cache"), stateDir: dir }, run: async () => ({ code: 127, stdout: "", stderr: "" }), now: clock.now() };
      return { runtimes: await runtimeStatuses(deps, config, { force }) };
    },
    // The real judge; no `gh` is there.
    codeHost: async () => {
      const run = async () => ({ code: 127, stdout: "", stderr: "" });
      return { signIn: await githubSignIn({ env: {}, run, credentials: () => obtainCredentials({}, run, { outgoing: undefined }), after: () => () => {} }) };
    },
    health: async () => ({ checks: [] }),
    run: async (action: string) => {
      adminCalls.push(`run ${action}`);
      return {
        command: `klyro ${action}`,
        ok: action === "uninstall" ? uninstall.ok : true,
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
    forgetFact: (...args: Parameters<AdminService["forgetFact"]>) => rulings.forgetFact(...args),
    forgetChallenge: (...args: Parameters<AdminService["forgetChallenge"]>) => rulings.forgetChallenge(...args),
    rulingChallenge: (...args: Parameters<AdminService["rulingChallenge"]>) => rulings.rulingChallenge(...args),
    rule: (...args: Parameters<AdminService["rule"]>) => rulings.rule(...args),
    config: async (passkey: boolean) => {
      const { config, raw } = await loadConfig(configFile);
      return { configFile, stateDir: dir, fields: configFields(config, raw), file: JSON.stringify(raw, null, 2), passkey };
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
    // The real `klyro remote off` with no route recorded: it writes the config and the log line.
    remoteOff: async (by: ChangeSource) => {
      adminCalls.push("remoteOff");
      return new AdminService({ remote: { settings, records: new ServeRecordStore(join(dir, "remote-serve.json")) } } as unknown as AdminDeps).remoteOff(by);
    },
    // The real removal, but for the made-up key "abcdef".
    removeRemoteKey: async (key: string) => {
      if (key !== "abcdef") return new AdminService({ remoteKeys, identity: new IdentityStore(dir, clock) } as unknown as AdminDeps).removeRemoteKey(key);
      adminCalls.push(`removeRemoteKey ${key}`);
      return [];
    },
    enroll: async () => {
      adminCalls.push("enroll");
      return { code: "ABCDE-FGHJK", expires: "", url: "" };
    },
  } as unknown as AdminService;
  const roles = { view: async () => ({ roles: [], maxAdditions: 4000, passkey: false }) };
  const localLog: string[] = [];
  const codes = new EnrollmentStore(join(dir, "identity", "enroll.json"), clock);
  const signIn = options.signInConfig ?? signInConfig({ paths: { configFile }, clock });
  const feed = new LiveFeed({ store: inbox.store, registry, events, clock });
  const open = watched({ identity, signInConfig: signIn, clock });
  const { openSessions } = open;
  // One for both listeners, as in `klyro inbox serve`.
  const activity = new ActivityLog({ stateDir: dir, clock });
  const recording = options.activity === false ? {} : { activity };
  /** The commits "Not now" was given for; the fake reminder is about `aaaa…`. */
  const putOff: string[] = [];
  const releaseNotNow = async (commit: string) => {
    if (commit !== "a".repeat(40)) throw new Refusal("the reminder changed since the page showed it; look at it again");
    putOff.push(commit);
    return { until: "2026-12-17T12:00:00.000Z" };
  };
  const startLocal = () => startInboxServer({ ...recording, sboms: new SbomPages({ stateDir: dir, report: (line) => void localLog.push(line) }), pushes, releaseNotNow, openSessions, log: (line) => void localLog.push(line), inbox, passkeys, clock, port: 0, views, settings, roles, actions, admin, uiDir, identity, identityCodes: codes, signInConfig: signIn });
  const pushes = new PushQueueStore(join(dir, "identity", "push-queue.json"));
  if (options.terminal === true) await pushes.write(queueText(pushQueue(clock.now())));
  const local = await startLocal();
  servers.push(local);
  const updatesView = { channel: "branch" as const, behind: 0, available: [], installed: [], unlisted: 0, log: [], auto: { enabled: false, intervalMinutes: 30, skips: 0 } };
  const started: string[] = [];
  const remoteLog: string[] = [];
  // One for both listeners, as in `klyro inbox serve`.
  const mcp = mcpOver({ dir, clock, registry, inbox });
  const sessions = new SessionRegistry(join(dir, "sessions.json"));
  if (options.terminal === true) await sessions.put({ name: "klyro-worker-x", role: "worker", ref: "o/r#2", cwd: dir, startedAt: "2026-12-10T10:00:00.000Z" });
  const terminal = new SessionTerminals({ registry: sessions, run: async () => ({ code: 0, stdout: "$\n", stderr: "" }), env: {}, clock, signInOn: async () => true, authorize: async () => false, openSessions });
  const listenRemote = () => startRemoteServer({
    ...recording,
    pushes,
    ...(options.terminal === true ? { terminal } : {}),
    mcp,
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
    identity,
    identityCodes: codes,
    signInConfig: signIn,
    openSessions,
    feed,
    clock,
    port: 0,
    host: HOST,
    httpsPort: options.httpsPort ?? 8443,
    login: "owner@example.com",
    whois: async () => options.peer ?? { login: "Owner@Example.com", tagged: false },
    uiDir,
    log: (line) => remoteLog.push(line),
    ...(options.full === true ? { full: local.fullRemote, listedConfig: local.listedConfig } : {}),
  });
  let server = await listenRemote();
  servers.push(server);
  /** Stops the Tailscale listener and starts another from the same inbox server, as RemoteAccess does when a setting changes. */
  const restart = async () => {
    await server.close();
    server = await listenRemote();
    servers.push(server);
  };
  const call = (path: string, init: { body?: unknown; raw?: string; method?: string; headers?: Record<string, string | undefined>; port?: number } = {}) =>
    new Promise<{ status: number; body: string; headers: IncomingHttpHeaders; location: string | undefined; json: () => any }>((resolve, reject) => {
      const data = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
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
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers, location: res.headers.location, json: () => JSON.parse(body) }));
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
    return key;
  };
  /** Enrolls a device's passkey for the page at `origin`. */
  const registerPhone = async (label = "phone", origin = ORIGIN) => {
    const signer = new Signer({ remoteKeys, clock, origin, passkeys });
    const key = new SoftAuthenticator(origin, HOST);
    await signer.register(key.register(await signer.registrationOptions()) as never, { label });
    return key;
  };
  /** Asks the Tailscale page for a challenge over `action`. */
  const challenge = (action: unknown) => call("/api/v1/sign/challenge", { body: { action } });
  /** Every file a change could write, and what the fake services ran. */
  const state = async () => {
    const read = (name: string) => readFile(join(dir, name), "utf8").catch(() => "none");
    return [await read("config.json"), await read("settings.log"), await read("prompts/worker.md"), await read("remote-keys.json"), [...adminCalls]];
  };
  /** The settings log, oldest first. */
  const logged = async () => (await settings.recent()).reverse().map(({ by, command }) => ({ by, command }));
  const config = async () => JSON.parse(await readFile(configFile, "utf8")) as Record<string, any>;
  const log = async () => (await settings.recent())[0];
  return { dir, local, server, admin, call, inbox, seen, started, adminCalls, localLog, startLocal, registerLocal, registerPhone, challenge, state, logged, restart, remoteLog, uninstall, clock, remoteKeys, passkeys, config, log, configFile, enrollment, identity, codes, open, activity, putOff };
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
    for (const path of ["/now", "/board", "/health", "/system", "/updates", "/improve", "/shipped", "/memory", "/environments", "/settings", "/design", "/studio", "/studio?draft=dr-0a1b2c3d&step=approve"]) {
      const page = await r.call(path);
      expect([page.status, page.location], path).toEqual([404, undefined]);
    }
    // The scenario's step 4: the same send that full mode serves.
    const send = await r.call("/api/v1/sessions/send", { body: { session: "klyro-worker-x", text: "hi" } });
    expect([send.status, send.json().error]).toEqual([403, NOT_SERVED]);
    expect(r.seen).toEqual([]);
  });
});

describe("track names over Tailscale", () => {
  const rename = { issue: "o/r#1", name: "Portal" };

  it("are read, and not set, with remote.full off", async () => {
    const r = await serve();
    const refused = await r.call("/api/v1/tracks/name", { body: rename });
    expect([refused.status, refused.json().error]).toEqual([403, NOT_SERVED]);
    const names = await r.call("/api/v1/tracks/names");
    expect([names.status, names.json()]).toEqual([200, { names: [{ ref: "o/r#1", name: "o/r#1", set: false }] }]);
    expect(await r.logged()).toEqual([]);
  });

  it("are set with remote.full on, logged as remote", async () => {
    const r = await serve({ full: true });
    const set = await r.call("/api/v1/tracks/name", { body: rename });
    expect([set.status, set.json().command]).toEqual([200, "klyro track name o/r#1 Portal"]);
    expect((await r.call("/api/v1/tracks/names")).json()).toEqual({ names: [{ ref: "o/r#1", name: "Portal", set: true }] });
    expect(await r.logged()).toEqual([{ by: "remote", command: "klyro track name o/r#1 Portal" }]);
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

describe("the form of the app's signing key, sent without the app's token", () => {
  /** The app's client with a registered key, two decisions, and a well-formed signature of that key. */
  async function withKey() {
    const r = await serve({ full: true });
    const laptop = await r.registerLocal();
    const phone = await r.registerPhone();
    const device = new SoftDevice();
    const { id: client } = await appClient(r.identity, phone.id);
    await addKey(r.identity, client, { device });
    const { decision } = await r.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const trust = (await r.inbox.post(sampleTrustDecision({ id: "trust-a" }), { clerk: true })).decision;
    const entries = [{ id: "trust-a", digest: trust.digest }];
    /** Over the very challenge the page issued, so only the form is wrong. */
    const signed = (origin: string, options: { challenge: string }) => ({ kind: "device", keyId: device.id, counter: 2, signature: device.sign({ origin, challenge: options.challenge, counter: 2 }) });
    const nothingChanged = async () => {
      for (const id of ["deploy", "trust-a"]) {
        const stored = await r.inbox.store.get(id);
        expect([stored.status, stored.answer], id).toEqual(["open", undefined]);
      }
      expect(r.started).toEqual([]);
      expect(await r.logged()).toEqual([]);
      expect((await r.identity.appKeys.list()).map((k) => k.counter)).toEqual([1]);
    };
    return { ...r, laptop, phone, decision, entries, signed, nothingChanged };
  }

  it("is refused over Tailscale for an answer, a trust batch, a settings change and away mode", async () => {
    const r = await withKey();
    const cases = [
      ["/api/v1/decisions/deploy/challenge", { chosen: "disk", note: "" }, "/api/v1/decisions/deploy/answer", { chosen: "disk", note: "", digest: r.decision.digest }],
      ["/api/v1/decision-batch/challenge", { entries: r.entries, chosen: "trust" }, "/api/v1/decision-batch/answer", { entries: r.entries, chosen: "trust" }],
      ["/api/v1/sign/challenge", { action: { kind: "settings", change: { kind: "config", key: "timeZone", value: "Europe/Sofia" } } }, "/api/v1/settings", { kind: "config", key: "timeZone", value: "Europe/Sofia" }],
      ["/api/v1/sign/challenge", { action: { kind: "away", on: true } }, "/api/v1/away", { on: true }],
    ] as const;
    for (const [ask, about, path, body] of cases) {
      const options = await r.call(ask, { body: about });
      expect(options.status, path).toBe(200);
      const refused = await r.call(path, { body: { ...body, assertion: r.signed(ORIGIN, options.json()) } });
      expect([refused.status, refused.json()], path).toEqual([403, { error: "the passkey response cannot be read" }]);
    }
    await r.nothingChanged();
  });

  it("is refused on localhost for an answer, a trust batch and turning signatures off", async () => {
    const r = await withKey();
    const off = { kind: "switch", track: "o/r#1", name: "requireSignature", value: "false" };
    const cases = [
      ["/api/v1/decisions/deploy/challenge", { chosen: "disk", note: "" }, "/api/v1/decisions/deploy/answer", { chosen: "disk", note: "", digest: r.decision.digest }],
      ["/api/v1/decision-batch/challenge", { entries: r.entries, chosen: "trust" }, "/api/v1/decision-batch/answer", { entries: r.entries, chosen: "trust" }],
      ["/api/v1/admin/sign", { action: off }, "/api/v1/settings", off],
    ] as const;
    const port = r.local.port;
    for (const [ask, about, path, body] of cases) {
      const options = await r.call(ask, { body: about, port });
      expect(options.status, path).toBe(200);
      const refused = await r.call(path, { body: { ...body, assertion: r.signed(`http://localhost:${port}`, options.json()) }, port });
      expect([refused.status, refused.json()], path).toEqual([403, { error: "the passkey response cannot be read" }]);
    }
    await r.nothingChanged();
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

  it("serves a decision's settings as the localhost page does", async () => {
    const on = await serve({ full: true });
    await on.inbox.post(sampleTrustDecision(), { clerk: true });
    await on.inbox.post(sampleDecision({ id: "message", askFirst: "message-people" }));
    const settings = async (options?: { port: number }) => {
      const { decisions } = (await on.call("/api/v1/decisions", options)).json() as { decisions: { decision: { posted: { id: string } }; settings?: unknown }[] };
      return Object.fromEntries(decisions.map((d) => [d.decision.posted.id, d.settings]));
    };
    const remote = await settings();
    expect(remote).toMatchObject({ "trust-w-1": [{ key: "gates.folderTrust" }], message: [{ key: "gates.messagePeople" }] });
    expect(await settings({ port: on.local.port })).toEqual(remote);
  });

  it("answers full on the localhost GET /admin/remote from the config's remote.full", async () => {
    const r = await serve();
    expect((await r.call("/api/v1/admin/remote", { port: r.local.port })).json().full).toBe(false);
    await writeFile(r.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: false }, remote: { full: true } }));
    const view = await r.call("/api/v1/admin/remote", { port: r.local.port });
    expect([view.status, view.json().full]).toEqual([200, true]);
  });
});

describe("old addresses over Tailscale", () => {
  it("lead only to Decisions with remote.full off, which serves Decisions, Sessions, More and the approval page alone", async () => {
    const r = await serve();
    for (const path of ["/inbox", "/sessions", "/more", "/oauth/authorize?client_id=c1"]) expect((await r.call(path)).body, path).toBe("<!doctype html>app");
    for (const [from, to] of [["/", "/inbox"], ["/decisions?id=x", "/inbox?id=x"]] as const) {
      const page = await r.call(from);
      expect([page.status, page.location], from).toEqual([302, to]);
    }
  });

  it("each lead to the new one with remote.full on", async () => {
    const r = await serve({ full: true });
    for (const [from, to] of [
      ["/", "/inbox"],
      ["/decisions?id=a%26b", "/inbox?id=a%26b"],
      ["/now", "/board"],
      ["/improve?finding=N-1&tab=x", "/system?tab=improve&finding=N-1"],
      ["/health", "/system?tab=health"],
      ["/updates", "/system?tab=updates"],
    ] as const) {
      const page = await r.call(from);
      expect([page.status, page.location], from).toEqual([302, to]);
    }
    for (const [from, start] of [["/decisions?//evil.example", "/inbox?"], ["/decisions?%0d%0aX:%20y", "/inbox?"], ["/health?tab=//evil.example", "/system?tab=health"]] as const) {
      const { location } = await r.call(from);
      expect(location?.startsWith(start), `${from} to ${location}`).toBe(true);
      expect(location).not.toMatch(/[\r\n]/);
    }
    expect((await r.call("//evil.example/decisions")).location ?? "").not.toContain("evil.example");
    expect((await r.call("/decisions/")).status).toBe(404);
  });

  it.each([false, true])("answer a refused device as any page does, not with a redirect (remote.full %s)", async (full) => {
    const r = await serve({ full });
    for (const headers of [{ "Tailscale-User-Login": "someone@else.com" }, { "X-Forwarded-For": undefined }, { Host: "evil.example:8443" }]) {
      const old = await r.call("/decisions", { headers });
      const page = await r.call("/inbox", { headers });
      expect([403, 421]).toContain(old.status);
      expect([old.status, old.body, old.location]).toEqual([page.status, page.body, undefined]);
      const more = await r.call("/more", { headers });
      expect([more.status, more.body]).toEqual([page.status, page.body]);
      const authorize = await r.call("/oauth/authorize?client_id=c1", { headers });
      expect([authorize.status, authorize.body]).toEqual([page.status, page.body]);
    }
  });
});

describe("the item that a release is due", () => {
  it.each([false, true])("has its details over Tailscale (remote.full %s)", async (full) => {
    const r = await serve({ full });
    const at = "2026-12-01T00:00:00.000Z";
    const entries = [{ type: "fix", security: true, by: "#7", text: "A fix." }];
    const details = { version: "1.2.4", onMain: true, entries, more: 2 };
    const record = { version: 1, repo: "o/r", commit: "a".repeat(40), release: { tag: "v1.2.3", at }, due: { since: at, why: "security", changes: 3, fixes: ["#7"], details } };
    const release = async (stored: unknown) => {
      await writeFile(releaseReminderFile(r.dir), JSON.stringify(stored));
      const { needsYou } = (await r.call("/api/v1/now")).json();
      return needsYou.find((n: { kind: string }) => n.kind === "release")?.release;
    };
    expect(await release(record)).toEqual({ version: "1.2.4", sentences: ["package.json on main has version 1.2.4 already.", "The commit to tag is not known yet."], sinceRelease: true, entries, more: 2 });
    const toTag = { found: "commit", commit: "b".repeat(40), later: 0, laterSecurity: false, newerTag: false };
    const named = await release({ ...record, due: { ...record.due, details: { ...details, toTag } } });
    expect(named).toMatchObject({ version: "1.2.4", entries, more: 2 });
    expect(named.sentences[1]).toBe("The commit to tag is bbbbbbb.");
    expect(named.commands.map(({ title }: { title: string }) => title)).toEqual(["Get main", "Sign the tag", "Check the tag", "Push that one tag"]);
  });
});

describe("the pages that sign in to a runtime and to GitHub", () => {
  it.each([false, true])("are not served over Tailscale (remote.full %s)", async (full) => {
    const r = await serve({ full });
    for (const path of ["/runtime-sign-in", "/runtime-sign-in?runtime=codex&sessions=1", "/code-host-sign-in"]) expect((await r.call(path)).status, path).toBe(404);
  });
});

describe("remote.full on", () => {
  it("serves the app's pages, the design tokens page among them", async () => {
    const r = await serve({ full: true });
    for (const path of ["/inbox", "/board", "/sessions", "/shipped", "/memory", "/system", "/system?tab=updates", "/settings", "/design", "/more", "/studio?draft=dr-0a1b2c3d&step=approve", "/oauth/authorize?client_id=c1"]) {
      const page = await r.call(path);
      expect([path, page.status, page.body]).toEqual([path, 200, "<!doctype html>app"]);
    }
  });

  it("does not serve the Environments page, which only the localhost page has", async () => {
    const r = await serve({ full: true });
    expect((await r.call("/environments")).status).toBe(404);
  });

  it("answers a shipped item's details as it does with remote.full off", async () => {
    for (const full of [false, true]) {
      const r = await serve({ full });
      // No merge is in the event log, so it is the views' own 404 and not the listener's 403.
      const answer = await r.call("/api/v1/shipped/details?pr=o/r%2310");
      expect([answer.status, answer.json().error]).toEqual([404, "no registered track merged this pull request"]);
    }
  });

  it("hands over exactly the 50 local-only routes' handlers", async () => {
    const r = await serve({ full: true });
    const handlers = r.local.fullRemote(new Signer({ remoteKeys: r.remoteKeys, clock: r.clock, origin: ORIGIN }), { origin: ORIGIN, onHost: () => true, peer: () => DEVICE, kind: "remote-browser", passkey: async () => undefined, recovery: "" });
    expect(new Set(Object.keys(handlers))).toEqual(new Set(LOCAL_ONLY.map((x) => x.id)));
    expect(Object.keys(handlers)).toHaveLength(50);
    expect(LOCAL_ALWAYS.map((x) => x.id).sort()).toEqual(["getEnvironments", "getLinearKey", "getLinearTeams", "getRuntimeSignInTerminal", "postAdminChallenge", "postCodeHostSignIn", "postEnvironmentChallenge", "postEnvironmentChange", "postEnvironmentSign", "postEnvironmentValue", "postLinearConnection", "postLinearKey", "postLinearPlan", "postPasskeyReplace", "postPromptChallenge", "postRemoteEnroll", "postRuntimeSignIn"]);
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
    expect((await r.call("/api/v1/admin/runtimes?refresh=1")).json().runtimes).toMatchObject([{ id: "claude-code", state: "missing" }]);
    expect((await r.call("/api/v1/admin/code-host")).json().signIn).toMatchObject({ provider: "github", state: "missing", sessions: "no" });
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

  it("refuses GitHub's sign-in and a secret's value to a signed-in device", async () => {
    const r = await signInRig({ full: true });
    const headers = r.bearer(await r.tokenOf(await r.registerPhone()));
    expect((await r.call("/api/v1/admin/code-host", { headers })).status).toBe(200);
    const far = await r.call("/api/v1/admin/code-host-sign-in", { headers, body: { provider: "github" } });
    expect([far.status, far.json().error]).toEqual([403, NOT_SERVED]);
    const value = await r.call("/api/v1/environments/value", { headers, body: { secret: "openai", value: "fixture-value-1", replace: false } });
    expect([value.status, value.json().error]).toEqual([403, NOT_SERVED]);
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
    for (const body of [undefined, { action: "linear-key-set", value: "fixture-value" }, { action: "linear-key-remove" }]) {
      const far = await r.call("/api/v1/admin/linear-key", { method: body === undefined ? "GET" : "POST", body });
      expect([far.status, far.json().error]).toEqual([403, NOT_SERVED]);
    }
    for (const [path, body] of [["linear-teams", undefined], ["linear-plan", { action: "linear-disconnect" }], ["linear-connection", { action: LINEAR_DISCONNECT }], ["linear-connection", { action: LINEAR_CONNECT }]] as const) {
      const far = await r.call(`/api/v1/admin/${path}`, { method: body === undefined ? "GET" : "POST", body });
      expect([far.status, far.json().error], path).toEqual([403, NOT_SERVED]);
    }
    for (const [path, method] of [["", "GET"], ["/challenge", "POST"], ["/sign", "POST"], ["/change", "POST"], ["/value", "POST"]] as const) {
      const far = await r.call(`/api/v1/environments${path}`, { method, ...(method === "POST" ? { body: {} } : {}) });
      expect([far.status, far.json().error], path).toEqual([403, NOT_SERVED]);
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
      expect(refused.json().error).toContain(action.id === "remote-setup" ? ON_THE_MAC : ENROLL);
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
    for (const [path, body, text] of [
      ["/api/v1/admin/config", { key: "inbox.port", value: "6790" }, ENROLL],
      ["/api/v1/admin/config", { key: "remote.enabled", value: "false" }, ON_THE_MAC],
      ["/api/v1/health/run", { action: "uninstall" }, ENROLL],
      ["/api/v1/roles/prompt", { role: "worker", text: "Be brief." }, ENROLL],
    ] as const) {
      const refused = await r.call(path, { body });
      expect(refused.status, `${path}: ${refused.body}`).toBe(403);
      expect(refused.json().error).toContain(text);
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
      { kind: "finding", label: "N-aaaaaa", href: "/system?tab=improve&finding=N-aaaaaa" },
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

/** One change a phone signs: the action signed, the request that makes it, and another action of the same kind. */
interface PhoneChange {
  readonly action: Record<string, unknown>;
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly other: Record<string, unknown>;
  /** The line it writes to settings.log. */
  readonly command: string;
}

const configChange = (key: string, value: string, other: string): PhoneChange => ({
  action: { kind: "settings", change: { kind: "config", key, value } },
  path: "/api/v1/admin/config",
  body: { key, value },
  other: { kind: "settings", change: { kind: "config", key, value: other } },
  command: configCommand(key, value),
});

/** Each change of the ticket's table; `tablet` is the id of the key that `remote-key-remove` removes. */
const PHONE_CHANGES: Readonly<Record<string, (tablet: string) => PhoneChange>> = {
  "a check": () => configChange("qualityGate.requiredScanners", "[]", '["gitleaks"]'),
  "a gate": () => configChange("gates.requireSignature", "false", "true"),
  "a plain key": () => configChange("inbox.port", "6790", "6791"),
  "the blind pick's model": () => configChange("inbox.blindPickModel", "opus", "sonnet"),
  "a prompt": () => ({
    action: { kind: "prompt", role: "worker", text: "Be brief." },
    path: "/api/v1/roles/prompt",
    body: { role: "worker", text: "Be brief." },
    other: { kind: "prompt", role: "worker", text: "Be long." },
    command: "klyro role prompt worker --file <file>",
  }),
  uninstall: () => ({
    action: { kind: "admin", action: { id: "uninstall" } },
    path: "/api/v1/health/run",
    body: { action: "uninstall" },
    other: { kind: "admin", action: { id: "remote-off" } },
    command: "klyro uninstall",
  }),
  "remote-off": () => ({
    action: { kind: "admin", action: { id: "remote-off" } },
    path: "/api/v1/admin/action",
    body: { action: { id: "remote-off" } },
    other: { kind: "admin", action: { id: "uninstall" } },
    command: "klyro config set remote.enabled false",
  }),
  "remote-key-remove": (tablet) => ({
    action: { kind: "admin", action: { id: "remote-key-remove", key: tablet } },
    path: "/api/v1/admin/action",
    body: { action: { id: "remote-key-remove", key: tablet } },
    other: { kind: "admin", action: { id: "remote-key-remove", key: `${tablet}x` } },
    command: `klyro remote keys remove ${tablet}`,
  }),
};

/** The full portal with a passkey on the Mac, and a phone and a tablet enrolled. */
async function signingRig() {
  const r = await serve({ full: true });
  const mac = await r.registerLocal();
  const phone = await r.registerPhone();
  const tablet = await r.registerPhone("tablet");
  /** Options for exactly `action`, issued by the Tailscale listener. */
  const issue = async (action: unknown): Promise<{ challenge: string }> => {
    const options = await r.challenge(action);
    expect(options.status, options.body).toBe(200);
    return options.json();
  };
  const send = (change: PhoneChange, assertion?: unknown) => r.call(change.path, { body: { ...change.body, ...(assertion !== undefined ? { assertion } : {}) } });
  return { ...r, mac, phone, tablet, issue, send };
}

describe("a change signed from a phone", () => {
  it.each(Object.keys(PHONE_CHANGES))("makes %s with the phone's own passkey, once, and logs it as remote", async (name) => {
    const r = await signingRig();
    const change = PHONE_CHANGES[name]!(r.tablet.id);
    const assertion = r.phone.sign(await r.issue(change.action));
    const done = await r.send(change, assertion);
    expect(done.status, done.body).toBe(200);
    expect(await r.logged()).toEqual([{ by: "remote", command: change.command }]);
    const config = await r.config();
    if (name === "a check") expect(config.qualityGate.requiredScanners).toEqual([]);
    if (name === "a gate") expect(config.gates.requireSignature).toBe(false);
    if (name === "a plain key") expect(config.inbox.port).toBe(6790);
    if (name === "the blind pick's model") expect(config.inbox.blindPickModel).toBe("opus");
    if (name === "a prompt") expect(await readFile(join(r.dir, "prompts", "worker.md"), "utf8")).toBe("Be brief.\n");
    if (name === "remote-off") expect(config.remote.enabled).toBe(false);
    expect(r.adminCalls).toEqual(name === "uninstall" ? ["run uninstall"] : name === "remote-off" ? ["remoteOff"] : []);
    expect((await r.remoteKeys.list()).map((k) => k.label)).toEqual(name === "remote-key-remove" ? ["phone"] : ["phone", "tablet"]);
    // The same assertion again: used up.
    const before = await r.state();
    const again = await r.send(change, assertion);
    expect([again.status, again.json().error]).toEqual([403, expect.stringContaining("already used")]);
    expect(await r.state()).toEqual(before);
  });

  it.each(Object.keys(PHONE_CHANGES))("refuses %s with no assertion, or one that is not for exactly it, late, or by another key", async (name) => {
    const r = await signingRig();
    const change = PHONE_CHANGES[name]!(r.tablet.id);
    const elsewhere = await r.registerPhone("elsewhere", `https://${HOST}`);
    const gone = await r.registerPhone("gone");
    const before = await r.state();
    const texts: string[] = [];
    const refused = async (why: string, assertion?: { response: { clientDataJSON: string; signature: string } }) => {
      const answer = await r.send(change, assertion);
      expect(answer.status, `${why}: ${answer.body}`).toBe(403);
      expect(await r.state(), why).toEqual(before);
      if (assertion === undefined) return;
      const { challenge } = JSON.parse(Buffer.from(assertion.response.clientDataJSON, "base64url").toString("utf8")) as { challenge: string };
      texts.push(assertion.response.clientDataJSON, assertion.response.signature, challenge);
      for (const text of texts) expect(answer.body, why).not.toContain(text);
    };
    await refused("no assertion");
    await refused("another change of its kind", r.phone.sign(await r.issue(change.other)));
    const late = r.phone.sign(await r.issue(change.action));
    r.clock.advance(2 * 60_000 + 1);
    await refused("older than two minutes", late);
    // Only the key is wrong in these: a live challenge for exactly this change, and this page's origin.
    await refused("the Mac's passkey", r.mac.sign(await r.issue(change.action), { origin: ORIGIN }));
    await refused("a passkey of another origin", elsewhere.sign(await r.issue(change.action), { origin: ORIGIN }));
    // A challenge the localhost page issued for the same change.
    const near =
      change.action.kind === "prompt"
        ? await r.call("/api/v1/roles/prompt/challenge", { port: r.local.port, body: change.body })
        : await r.call("/api/v1/admin/sign", { port: r.local.port, body: { action: change.action.kind === "settings" ? change.action.change : change.action } });
    expect(near.status, near.body).toBe(200);
    await refused("a challenge of the localhost page", r.phone.sign(near.json()));
    // Removed after its challenge was made; the phone and the tablet stay enrolled.
    const removed = gone.sign(await r.issue(change.action));
    await r.remoteKeys.remove(gone.id);
    before.splice(0, before.length, ...(await r.state()));
    await refused("a removed passkey", removed);
    const written = `${await readFile(join(r.dir, "settings.log"), "utf8").catch(() => "")}\n${r.remoteLog.join("\n")}`;
    for (const text of texts) expect(written).not.toContain(text);
  });

  it("refuses an assertion made for another kind of change", async () => {
    const r = await signingRig();
    const change = (name: string) => PHONE_CHANGES[name]!(r.tablet.id);
    const before = await r.state();
    for (const name of ["a prompt", "uninstall", "remote-off", "remote-key-remove"]) {
      const refused = await r.send(change(name), r.phone.sign(await r.issue(change("a plain key").action)));
      expect([refused.status, refused.json().error], name).toEqual([403, "the signature is for another change"]);
    }
    const refused = await r.send(change("a plain key"), r.phone.sign(await r.issue(change("a prompt").action)));
    expect([refused.status, refused.json().error]).toEqual([403, "the signature is for another change"]);
    expect(await r.state()).toEqual(before);
  });

  it("stores a prompt sent with CRLF line ends and a trailing newline normalized", async () => {
    const r = await signingRig();
    const text = "Be brief.\r\nBe kind.\r\n";
    const assertion = r.phone.sign(await r.issue({ kind: "prompt", role: "worker", text }));
    const done = await r.call("/api/v1/roles/prompt", { body: { role: "worker", text, assertion } });
    expect(done.status, done.body).toBe(200);
    expect(await readFile(join(r.dir, "prompts", "worker.md"), "utf8")).toBe("Be brief.\nBe kind.\n");
  });

  it("signs with a new challenge after the listener restarts, and refuses one from before", async () => {
    const r = await signingRig();
    const change = PHONE_CHANGES["a plain key"]!("");
    const old = r.phone.sign(await r.issue(change.action));
    await r.restart();
    const before = await r.state();
    const refused = await r.send(change, old);
    expect([refused.status, refused.json().error]).toEqual([403, expect.stringContaining("not issued here")]);
    expect(await r.state()).toEqual(before);
    expect((await r.send(change, r.phone.sign(await r.issue(change.action)))).status).toBe(200);
    expect((await r.config()).inbox.port).toBe(6790);
  });

  it("answers each change, and its challenge, with how to enroll while the page has no passkey", async () => {
    const r = await serve({ full: true });
    await r.registerLocal();
    // One for another origin does not count.
    await r.registerPhone("elsewhere", `https://${HOST}`);
    const before = await r.state();
    for (const [name, make] of Object.entries(PHONE_CHANGES)) {
      const change = make("abcdef");
      for (const answer of [await r.call(change.path, { body: change.body }), await r.challenge(change.action)]) {
        expect([answer.status, answer.json().error], name).toEqual([403, expect.stringContaining(ENROLL)]);
        // The refusal names the admin action, by the command it stands for.
        if (change.action.kind === "admin") expect(answer.json().error, name).toContain(make("abcdef").command.replace("config set remote.enabled false", "remote off"));
      }
    }
    expect(await r.state()).toEqual(before);
  });
});

describe("approving a merge over Tailscale", () => {
  const PATH = "/api/v1/tickets/approve-merge";
  const action = (issue: string) => ({ kind: "approve-merge", issue });

  it("takes the phone's own passkey over exactly that ticket, once, and nothing else", async () => {
    const r = await signingRig();
    const refused = async (assertion?: unknown) => {
      const answer = await r.call(PATH, { body: { issue: "o/r#2", ...(assertion !== undefined ? { assertion } : {}) } });
      expect(answer.status, answer.body).toBe(403);
      expect(r.seen).toEqual([]);
    };
    await refused();
    await refused(r.phone.sign(await r.issue(action("o/r#3"))));
    await refused(r.phone.sign(await r.issue({ kind: "ticket-priority", issue: "o/r#2", on: true })));
    const late = r.phone.sign(await r.issue(action("o/r#2")));
    r.clock.advance(2 * 60_000 + 1);
    await refused(late);
    await refused(r.mac.sign(await r.issue(action("o/r#2")), { origin: ORIGIN }));

    // Asked with the issue's URL, sent with its ref.
    const assertion = r.phone.sign(await r.issue(action("https://github.com/o/r/issues/2")));
    expect((await r.call(PATH, { body: { issue: "o/r#2", assertion } })).status).toBe(200);
    expect((await r.call(PATH, { body: { issue: "o/r#2", assertion } })).status).toBe(403);
    expect(r.seen).toEqual([["approveMerge", "o/r#2"]]);
  });

  it("says how to enroll where the page has no passkey, and needs none while the Mac has none", async () => {
    const r = await serve({ full: true });
    expect((await r.call(PATH, { body: { issue: "o/r#2" } })).status).toBe(200);
    expect(r.seen).toEqual([["approveMerge", "o/r#2"]]);
    await r.registerLocal();
    for (const answer of [await r.call(PATH, { body: { issue: "o/r#2" } }), await r.challenge(action("o/r#2"))]) {
      expect([answer.status, answer.json().error]).toEqual([403, expect.stringContaining(ENROLL)]);
    }
    expect(r.seen).toHaveLength(1);
  });

  it("is refused, and its challenge too, with remote.full off", async () => {
    const r = await serve();
    await r.registerLocal();
    await r.registerPhone();
    expect((await r.challenge(action("o/r#2"))).status).toBe(400);
    const refused = await r.call(PATH, { body: { issue: "o/r#2" } });
    expect([refused.status, refused.json().error]).toEqual([403, NOT_SERVED]);
    expect(r.seen).toEqual([]);
  });
});

describe("what stays on the Mac", () => {
  const KEYS = [
    ["remote.enabled", "false"],
    ["remote.port", "6781"],
    ["remote.login", "x@example.com"],
    ["remote.httpsPort", "8444"],
    ["remote.full", "false"],
    ["identity.signIn", "false"],
    ["sessions.sandbox.enabled", "false"],
    ["sessions.sandbox.whenUnavailable", "run"],
    ["sessions.sandbox.writable", "[]"],
    ["sessions.network.allow", '["example.com"]'],
    ["sessions.network.egressProxy", "true"],
    ["runtimes.claude-code", '{"kind":"claude-code"}'],
    ["runtimes.new", '{"kind":"codex"}'],
    ["runtimes.new", "null"],
    ["runtimes.claude-code.plugin", "false"],
    ["runtimes.claude-code.permissionMode", "plan"],
    ["runtimes.claude-code.command", "/opt/claude"],
    ["defaultRuntime", "claude-code"],
    ["sessions.manager.runtime", "claude-code"],
    ["sessions.worker.runtime", "claude-code"],
    ["sessions.triage.runtime", "claude-code"],
    ["sessions.track-author.runtime", "claude-code"],
    ["sessions.agentRuntimes.klyro-code-reviewer", "claude-code"],
    ["inbox.blindPickRuntime", "claude-code"],
  ] as const;

  it("refuses to add, change and remove a configured second runtime, assertion or not", async () => {
    const r = await signingRig();
    const raw = JSON.parse(await readFile(r.configFile, "utf8")) as Record<string, unknown>;
    await writeFile(r.configFile, JSON.stringify({ ...raw, runtimes: { second: { kind: "claude-code" } } }));
    const before = await r.state();
    for (const [key, value] of [["runtimes.third", '{"kind":"claude-code"}'], ["runtimes.second", "null"], ["runtimes.second.plugin", "false"], ["runtimes.second.command", "/opt/claude"]] as const) {
      const asked = await r.challenge({ kind: "settings", change: { kind: "config", key, value } });
      expect([asked.status, asked.json().error], key).toEqual([403, expect.stringContaining(ON_THE_MAC)]);
      for (const assertion of [undefined, r.phone.sign({ challenge: "abc" })]) {
        const refused = await r.call("/api/v1/admin/config", { body: { key, value, ...(assertion !== undefined ? { assertion } : {}) } });
        expect([refused.status, refused.json().error], key).toEqual([403, expect.stringContaining(ON_THE_MAC)]);
      }
    }
    expect(await r.state()).toEqual(before);
  });

  it("is refused once the Mac has a passkey, assertion or not, and gets no challenge", async () => {
    const r = await signingRig();
    const before = await r.state();
    for (const [key, value] of KEYS) {
      const asked = await r.challenge({ kind: "settings", change: { kind: "config", key, value } });
      expect([asked.status, asked.json().error], key).toEqual([403, expect.stringContaining(ON_THE_MAC)]);
      for (const assertion of [undefined, r.phone.sign({ challenge: "abc" })]) {
        const refused = await r.call("/api/v1/admin/config", { body: { key, value, ...(assertion !== undefined ? { assertion } : {}) } });
        expect([refused.status, refused.json().error], key).toEqual([403, expect.stringContaining(ON_THE_MAC)]);
      }
    }
    for (const assertion of [undefined, r.phone.sign({ challenge: "abc" })]) {
      const refused = await r.call("/api/v1/admin/action", { body: { action: { id: "remote-setup" }, ...(assertion !== undefined ? { assertion } : {}) } });
      expect([refused.status, refused.json().error]).toEqual([403, expect.stringContaining(ON_THE_MAC)]);
    }
    for (const id of ["remote-setup", "passkey-replace", "remote-enroll", "linear-key-remove"]) expect((await r.challenge({ kind: "admin", action: { id } })).status, id).toBe(400);
    expect((await r.challenge({ kind: "admin", action: { id: "linear-key-set", digest: "a".repeat(64) } })).status).toBe(400);
    expect((await r.challenge({ kind: "admin", action: { id: "secret-value-set", name: "openai", digest: "a".repeat(64), replace: false } })).status).toBe(400);
    for (const action of [LINEAR_CONNECT, LINEAR_DISCONNECT]) expect((await r.challenge({ kind: "admin", action })).status, action.id).toBe(400);
    expect(await r.state()).toEqual(before);
  });

  it("never sets runtimes whole, and shows the same config file as the Mac's page", async () => {
    const r = await signingRig();
    const raw = JSON.parse(await readFile(r.configFile, "utf8")) as Record<string, unknown>;
    await writeFile(r.configFile, JSON.stringify({ ...raw, runtimes: { second: { kind: "claude-code" } } }));
    const before = await r.state();
    const change = { key: "runtimes", value: "{}" };
    expect((await r.challenge({ kind: "settings", change: { kind: "config", ...change } })).status).toBe(400);
    for (const assertion of [undefined, r.phone.sign({ challenge: "abc" })]) {
      expect((await r.call("/api/v1/admin/config", { body: { ...change, ...(assertion !== undefined ? { assertion } : {}) } })).status).toBe(400);
    }
    expect(await r.state()).toEqual(before);
    const phone = (await r.call("/api/v1/admin/config")).json().file;
    expect(JSON.parse(phone)).toEqual({ ...raw, runtimes: { second: { kind: "claude-code" } } });
    expect((await r.call("/api/v1/admin/config", { port: r.local.port })).json().file).toBe(phone);
  });

  it("answers 400 for a parent key on both routes, and writes nothing", async () => {
    const r = await signingRig();
    const before = await r.state();
    for (const key of ["remote", "identity", "gates", "sessions", "sessions.sandbox", "sessions.network", "sessions.agents", "sessions.agentRuntimes", "runtimes.claude-code.kind", "runtimes.second.plugin"]) {
      const asked = await r.challenge({ kind: "settings", change: { kind: "config", key, value: "{}" } });
      expect(asked.status, `${key}: ${asked.body}`).toBe(400);
      const refused = await r.call("/api/v1/admin/config", { body: { key, value: "{}", assertion: r.phone.sign({ challenge: "abc" }) } });
      expect(refused.status, `${key}: ${refused.body}`).toBe(400);
    }
    expect(await r.state()).toEqual(before);
  });

  it("uses up no challenge", async () => {
    const r = await signingRig();
    const change = PHONE_CHANGES["a plain key"]!("");
    const assertion = r.phone.sign(await r.issue(change.action));
    for (const [path, body] of [
      ["/api/v1/admin/config", { key: "remote.port", value: "6781" }],
      ["/api/v1/admin/action", { action: { id: "remote-setup" } }],
    ] as const) {
      const refused = await r.call(path, { body: { ...body, assertion } });
      expect([refused.status, refused.json().error], path).toEqual([403, expect.stringContaining(ON_THE_MAC)]);
    }
    expect((await r.send(change, assertion)).status).toBe(200);
    expect((await r.send(change, assertion)).status).toBe(403);
    expect((await r.config()).inbox.port).toBe(6790);
  });

  it("keeps a role's runtime off POST /roles", async () => {
    const r = await signingRig();
    const before = await r.state();
    expect((await r.call("/api/v1/roles", { body: { kind: "set", role: "worker", key: "runtime", value: "claude-code" } })).status).toBe(400);
    expect(await r.state()).toEqual(before);
  });
});

describe("owner rulings over Tailscale", () => {
  const MEMORY = "/api/v1/memory";
  /** Signs a ruling with `key` on the page `port` serves, or on the Tailscale page. */
  async function add(r: Awaited<ReturnType<typeof serve>>, key: SoftAuthenticator, text: string, port?: number) {
    const at = port !== undefined ? { port } : {};
    const issued = await r.call(`${MEMORY}/ruling/challenge`, { body: { repo: "o/r", text }, ...at });
    expect(issued.status, issued.body).toBe(200);
    const { options, ruling } = issued.json();
    const stored = await r.call(`${MEMORY}/ruling`, { body: { ...ruling, assertion: key.sign(options) }, ...at });
    expect(stored.status, stored.body).toBe(200);
    return String(ruling.id);
  }
  /** What `klyro recall` prints for the test state. */
  const recall = async (dir: string) =>
    (await runCli({ configDir: dir, configFile: join(dir, "config.json"), stateDir: dir, logsDir: join(dir, "logs"), cacheDir: join(dir, "cache") }, new FakeClock(), ["recall", "o/r"])).out;

  it("adds a ruling, makes a fact one and retires one with the phone's passkey, and klyro recall prints them so", async () => {
    const r = await signingRig();
    const { fact } = await new MemoryStore({ stateDir: r.dir, clock: r.clock }).remember("o/r", "Docs live in docs/", "w1");
    const added = await add(r, r.phone, "Run ./zuke, never npm scripts");
    expect(await add(r, r.phone, fact.text)).toBe(fact.id);
    const gone = await add(r, r.phone, "Gone soon");
    const issued = await r.call(`${MEMORY}/forget/challenge`, { body: { repo: "o/r", id: gone, reason: "stale" } });
    const { options, retire } = issued.json();
    const assertion = r.phone.sign(options);
    expect((await r.call(`${MEMORY}/forget`, { body: { ...retire, assertion } })).status).toBe(200);
    const lines = (await recall(r.dir)).split("\n");
    for (const id of [added, fact.id]) expect(lines.some((l) => l.startsWith(`ruling  ${id}  `)), id).toBe(true);
    expect(lines.join()).not.toContain(gone);
    // Used up: the same assertion retires nothing else.
    const again = await r.call(`${MEMORY}/forget`, { body: { ...retire, id: added, assertion } });
    expect([again.status, again.json().error]).toEqual([409, expect.stringContaining("already used")]);
  });

  it("lets each page retire the other's ruling, and takes no assertion over the other's challenge", async () => {
    const r = await signingRig();
    const port = r.local.port;
    const ids = { phone: await add(r, r.phone, "By the phone"), mac: await add(r, r.mac, "By the Mac", port) };
    for (const [id, key, at, elsewhere] of [
      [ids.phone, r.mac, { port }, {}],
      [ids.mac, r.phone, {}, { port }],
    ] as const) {
      const other = await r.call(`${MEMORY}/forget/challenge`, { body: { repo: "o/r", id, reason: "stale" }, ...elsewhere });
      const refused = await r.call(`${MEMORY}/forget`, { body: { ...other.json().retire, assertion: key.sign(other.json().options) }, ...at });
      expect([refused.status, refused.json().error]).toEqual([409, expect.stringContaining("not issued here")]);
      const issued = await r.call(`${MEMORY}/forget/challenge`, { body: { repo: "o/r", id, reason: "stale" }, ...at });
      const done = await r.call(`${MEMORY}/forget`, { body: { ...issued.json().retire, assertion: key.sign(issued.json().options) }, ...at });
      expect(done.status, done.body).toBe(200);
    }
    expect(await recall(r.dir)).not.toContain("By the");
  });

  it("answers 409 to all four with how to get a passkey, on the Mac and on this page, and writes nothing", async () => {
    const enrolled = await signingRig();
    const id = await add(enrolled, enrolled.phone, "By the phone");
    await enrolled.passkeys.remove();
    const bare = await serve({ full: true });
    const mac = await bare.registerLocal();
    const local = await add(bare, mac, "By the Mac", bare.local.port);
    for (const [r, ruling, text] of [
      [enrolled, id, "needs a passkey on the Mac too; register one there first"],
      [bare, local, ENROLL],
    ] as const) {
      const before = await savedMemory(r.dir);
      for (const { path, body } of rulingRequests(ruling, mac.sign({ challenge: "abc" }))) {
        const refused = await r.call(path, { body });
        expect([refused.status, refused.json().error], path).toEqual([409, expect.stringContaining(text)]);
      }
      expect(await savedMemory(r.dir)).toBe(before);
    }
    // Signed while the Mac had a passkey: it still counts.
    expect(await recall(enrolled.dir)).toContain(`ruling  ${id}  `);
  });

  it("answers 409 to both challenges and a ruling while passkey.json is broken, and retires an ordinary fact with no passkey", async () => {
    const r = await signingRig();
    const id = await add(r, r.phone, "By the phone");
    await writeFile(join(r.dir, "passkey.json"), "{");
    const before = await savedMemory(r.dir);
    for (const { path, body } of rulingRequests(id, r.phone.sign({ challenge: "abc" }))) {
      const refused = await r.call(path, { body });
      expect([refused.status, refused.json().error], path).toEqual([409, expect.stringContaining("the Mac's passkey cannot be read")]);
    }
    expect(await savedMemory(r.dir)).toBe(before);
    const none = await serve({ full: true });
    const { fact } = await new MemoryStore({ stateDir: none.dir, clock: none.clock }).remember("o/r", "plain", "w1");
    expect((await none.call(`${MEMORY}/forget`, { body: { repo: "o/r", id: fact.id, reason: "stale" } })).status).toBe(200);
  });

  it("serves none of the four with remote.full off", async () => {
    const r = await serve();
    for (const { path, body } of rulingRequests("M-00000a", { id: "x" })) {
      const refused = await r.call(path, { body });
      expect([refused.status, refused.json().error], path).toEqual([403, NOT_SERVED]);
    }
  });

  it("removes a device's key with a 200 when its public copy can be neither rewritten nor deleted, and says which file to delete, on both pages", async () => {
    const r = await signingRig();
    const copy = remoteOwnerKeysFile(r.dir);
    // A folder that is not empty: no file is renamed over it, and it is not removed as one.
    await rm(copy);
    await mkdir(join(copy, "x"), { recursive: true });
    const phoneAction = { kind: "admin", action: { id: "remote-key-remove", key: r.tablet.id } };
    const near = r.phone.sign(await r.issue(phoneAction));
    const overTailscale = await r.call("/api/v1/admin/action", { body: { action: phoneAction.action, assertion: near } });
    const macAction = { id: "remote-key-remove", key: r.phone.id };
    const options = await r.call("/api/v1/admin/sign", { body: { action: { kind: "admin", action: macAction } }, port: r.local.port });
    const here = await r.call("/api/v1/admin/action", { body: { action: macAction, assertion: r.mac.sign(options.json()) }, port: r.local.port });
    for (const answer of [overTailscale, here]) {
      expect(answer.status, answer.body).toBe(200);
      expect(answer.json().lines).toEqual([expect.stringMatching(/^Removed /), expect.stringContaining("Delete memory/remote-owner-keys.json from Klyro's state folder")]);
      expect(answer.json().lines.join()).not.toContain(r.dir);
    }
    expect(await r.remoteKeys.list()).toEqual([]);
    expect(await r.logged()).toEqual([{ by: "remote", command: `klyro remote keys remove ${r.tablet.id}` }]);
  });

  it("brings the public copy in line when the inbox server starts, logging one line for each change", async () => {
    const r = await signingRig();
    const copy = remoteOwnerKeysFile(r.dir);
    const good = await readFile(copy, "utf8");
    const start = async () => {
      r.localLog.length = 0;
      servers.push(await r.startLocal());
      return [...r.localLog];
    };
    expect(await start()).toEqual([]);
    await rm(copy);
    expect(await start()).toEqual([expect.stringMatching(/^Rewrote .*remote-owner-keys\.json/)]);
    await writeFile(copy, JSON.stringify({ version: 1, keys: [] }));
    expect(await start()).toEqual([expect.stringMatching(/^Rewrote .*remote-owner-keys\.json/)]);
    expect(await readFile(copy, "utf8")).toBe(good);
    await rm(join(r.dir, "remote-keys.json"));
    expect(await start()).toEqual([expect.stringMatching(/^Removed .*remote-owner-keys\.json/)]);
    await expect(readFile(copy, "utf8")).rejects.toThrow("ENOENT");
  });
});

describe("the wider challenge", () => {
  it("accepts and refuses the same config keys and prompts as the routes it signs for", async () => {
    const r = await signingRig();
    const config = (key: string, value: string) => ({ action: { kind: "settings", change: { kind: "config", key, value } }, path: "/api/v1/admin/config", body: { key, value } });
    const prompt = (text: string) => ({ action: { kind: "prompt", role: "worker", text }, path: "/api/v1/roles/prompt", body: { role: "worker", text } });
    for (const [name, { action, path, body }, status] of [
      ["a listed key", config("inbox.port", "6790"), 200],
      ["an unknown key", config("no.such", "1"), 400],
      ["a parent key", config("sessions", "{}"), 400],
      ["a read-only key", config("sessions.agents", "{}"), 400],
      ["a value that is too long", config("timeZone", "x".repeat(4001)), 400],
      ["a prompt", prompt("Be brief."), 200],
      ["a prompt to normalize", prompt("\r\n Be brief.\rBe kind.\r\n\r\n"), 200],
      ["an empty prompt", prompt(""), 200],
      ["a prompt with a hidden character", prompt("a\u200bb"), 400],
      ["a prompt that is too long", prompt("x".repeat(4001)), 400],
    ] as const) {
      const asked = await r.challenge(action);
      expect(asked.status, `${name}: ${asked.body}`).toBe(status);
      const assertion = r.phone.sign(asked.status === 200 ? asked.json() : { challenge: "abc" });
      const answer = await r.call(path, { body: { ...body, assertion } });
      expect(answer.status, `${name}: ${answer.body}`).toBe(status);
    }
  });

  it("does not widen POST /settings", async () => {
    const r = await signingRig();
    const before = await r.state();
    for (const [key, value] of [["gates.autoMerge", "true"], ["inbox.port", "6790"], ["sessions.sandbox.enabled", "false"], ["identity.signIn", "false"]] as const) {
      const change = { kind: "config", key, value };
      // The last two get no challenge at all, so any assertion stands in.
      const options = await r.challenge({ kind: "settings", change });
      const assertion = r.phone.sign(options.status === 200 ? options.json() : { challenge: "abc" });
      expect((await r.call("/api/v1/settings", { body: { ...change, assertion } })).status, key).toBe(400);
    }
    expect(await r.state()).toEqual(before);
  });

  it("takes only today's actions while remote.full is off", async () => {
    const r = await serve();
    await r.registerLocal();
    await r.registerPhone();
    for (const make of Object.values(PHONE_CHANGES)) {
      const change = make("abcdef");
      expect((await r.challenge(change.action)).status, JSON.stringify(change.action)).toBe(400);
      const refused = await r.call(change.path, { body: change.body });
      expect([refused.status, refused.json().error], change.path).toEqual([403, NOT_SERVED]);
    }
    expect((await r.challenge({ kind: "settings", change: { kind: "config", key: "timeZone", value: "x".repeat(201) } })).status).toBe(400);
    for (const action of TODAY) expect((await r.challenge(action)).status, JSON.stringify(action)).toBe(200);
  });

  const TODAY = [
    { kind: "update" },
    { kind: "away", on: true },
    { kind: "ticket-priority", issue: "o/r#2", on: true },
    { kind: "settings", change: { kind: "config", key: "timeZone", value: "Europe/Sofia" } },
    { kind: "settings", change: { kind: "switch", track: "o/r#1", name: "autoMerge", value: "true" } },
  ];

  it.each([false, true])("still makes today's challenges with no passkey on the Mac (remote.full %s)", async (full) => {
    const r = await serve({ full });
    await r.registerPhone();
    for (const action of TODAY) expect((await r.challenge(action)).status, JSON.stringify(action)).toBe(200);
  });
});

describe("with no passkey on the Mac", () => {
  it("refuses a gate with 409, also when a device has a passkey", async () => {
    const r = await serve({ full: true });
    const phone = await r.registerPhone();
    const before = await r.state();
    const change = { kind: "config", key: "gates.autoMerge", value: "true" };
    const body = { key: change.key, value: change.value };
    expect((await r.call("/api/v1/admin/config", { body })).status).toBe(409);
    const assertion = phone.sign((await r.challenge({ kind: "settings", change })).json());
    expect((await r.call("/api/v1/admin/config", { body: { ...body, assertion } })).status).toBe(409);
    expect(await r.state()).toEqual(before);
  });

  it("logs an unsigned uninstall and key removal from a phone as remote", async () => {
    const r = await serve({ full: true });
    const phone = await r.registerPhone();
    expect((await r.call("/api/v1/health/run", { body: { action: "uninstall" } })).status).toBe(200);
    expect((await r.call("/api/v1/admin/action", { body: { action: { id: "remote-key-remove", key: phone.id } } })).status).toBe(200);
    expect(await r.logged()).toEqual([
      { by: "remote", command: "klyro uninstall" },
      { by: "remote", command: `klyro remote keys remove ${phone.id}` },
    ]);
  });
});

describe("the settings log", () => {
  it("gets no line for an uninstall refused as busy, or an unknown key", async () => {
    const r = await signingRig();
    r.uninstall.ok = false;
    const uninstall = PHONE_CHANGES.uninstall!("");
    const busy = await r.send(uninstall, r.phone.sign(await r.issue(uninstall.action)));
    expect([busy.status, busy.json().ok]).toEqual([200, false]);
    const unknown = PHONE_CHANGES["remote-key-remove"]!("no-such-key");
    expect((await r.send(unknown, r.phone.sign(await r.issue(unknown.action)))).status).toBe(409);
    expect(await r.logged()).toEqual([]);
  });

  it("keeps the localhost page as it was: remote-off as page, uninstall and key removal not at all", async () => {
    const r = await serve({ full: true });
    const phone = await r.registerPhone();
    const near = (path: string, body: unknown) => r.call(path, { body, port: r.local.port });
    expect((await near("/api/v1/health/run", { action: "uninstall" })).status).toBe(200);
    expect((await near("/api/v1/admin/action", { action: { id: "remote-key-remove", key: phone.id } })).status).toBe(200);
    expect((await near("/api/v1/admin/action", { action: { id: "remote-off" } })).status).toBe(200);
    expect(await r.logged()).toEqual([{ by: "page", command: "klyro config set remote.enabled false" }]);
  });
});

/** The Tailscale page with sign-in on (or off, with `signIn: false`), and what a device does there. */
async function signInRig(options: Parameters<typeof serve>[0] = {}) {
  const r = await serve({ signIn: true, ...options });
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const assertion = async (key: SoftAuthenticator) => {
    const issued = await r.call("/api/v1/signin/options", { body: {} });
    expect(issued.status, issued.body).toBe(200);
    return key.sign(issued.json());
  };
  const signIn = async (key: SoftAuthenticator, code?: string) => r.call("/api/v1/signin", { body: { assertion: await assertion(key), ...(code !== undefined ? { code } : {}) } });
  const identityCode = async () => (await r.codes.issue()).code;
  /** Signs in a passkey with no device record, and returns its token. */
  const tokenOf = async (key: SoftAuthenticator) => {
    const answer = await signIn(key, await identityCode());
    expect(answer.status, answer.body).toBe(200);
    return answer.json().token as string;
  };
  const now = async (token?: string, headers: Record<string, string> = {}) => (await r.call("/api/v1/now", { headers: { ...(token !== undefined ? bearer(token) : {}), ...headers } })).status;
  /** Registers a new passkey with a code from `klyro remote enroll`. */
  const register = async (key = new SoftAuthenticator(ORIGIN, HOST)) => {
    const issued = await r.call("/api/v1/passkey/options", { body: { code: (await r.enrollment.issue()).code } });
    expect(issued.status, issued.body).toBe(200);
    return { key, answer: await r.call("/api/v1/passkey/register", { body: { response: key.register(issued.json()), label: "phone" } }) };
  };
  const sessions = async () => (JSON.parse(await readFile(join(r.dir, "identity", "sessions.json"), "utf8").catch(() => '{"sessions":[]}')) as { sessions: unknown[] }).sessions.length;
  /** What `klyro remote keys remove` does. */
  const removeKey = async (id: string) => {
    await r.remoteKeys.remove(id);
    await r.identity.removeForCredential(id);
  };
  /** Runs `before` once, just before the next device is written. */
  const beforeDevice = (before: () => Promise<void>) => {
    const add = r.identity.addDevice.bind(r.identity);
    vi.spyOn(r.identity, "addDevice").mockImplementationOnce(async (input) => {
      await before();
      return add(input);
    });
  };
  return { ...r, bearer, assertion, signIn, identityCode, tokenOf, now, register, sessions, removeKey, beforeDevice };
}
const OPEN_ROUTES = ["getIdentity", "postPasskeyOptions", "postPasskeyRegister", "postSignIn", "postSignInOptions"];

describe("sign-in over Tailscale: the gate", () => {
  it("writes a key's removal that failed while a phone signed in to this page's log, and not in the answer", async () => {
    const r = await signInRig();
    const key = await r.registerPhone();
    const app = await appWithKey(r.identity, key.id);
    r.beforeDevice(async () => {
      await r.remoteKeys.remove(key.id);
      await writeFile(r.identity.appKeys.file, "{");
    });
    const refused = await r.signIn(key, await r.identityCode());
    expect(refused.status).toBe(403);
    expect(refused.body).not.toContain("device-keys");
    expect((await r.identity.clients.list()).map((c) => c.id)).not.toContain(app.client);
    expect(r.remoteLog.filter((line) => line.includes("device-keys.json"))).toHaveLength(1);
  });

  it.each([false, true])("answers the count of what waits with X-Klyro and a token, and nothing but the time and the number (remote.full %s)", async (full) => {
    const r = await signInRig({ full });
    const token = await r.tokenOf((await r.register()).key);
    const path = "/api/v1/now/waiting";
    expect((await r.call(path)).status).toBe(401);
    expect((await r.call(path, { headers: { ...r.bearer(token), "X-Klyro": undefined } })).status).toBe(403);
    const answer = await r.call(path, { headers: r.bearer(token) });
    expect([answer.status, answer.json()]).toEqual([200, { at: expect.any(String), waiting: expect.any(Number) }]);
  });

  it.each([false, true])("answers 401 without a token on every route but the five open ones (remote.full %s)", async (full) => {
    const r = await signInRig({ full });
    for (const route of API_ROUTES) {
      const c = callFor(route);
      const answer = await r.call(c.path, { method: c.method, body: c.body });
      if (OPEN_ROUTES.includes(route.id)) expect(answer.status, route.id).not.toBe(401);
      else expect([answer.status, answer.json()], route.id).toEqual([401, { error: "sign in first" }]);
    }
    for (const [method, path] of [["POST", "/api/v1/nope"], ["GET", "/api/v1/nope"], ["POST", "/now"], ["POST", "/board"], ["HEAD", "/api/v1/now"], ["GET", "/api/v1/signin"]] as const) {
      expect((await r.call(path, { method })).status, `${method} ${path}`).toBe(401);
    }
    expect((await r.call("/api/v1/away", { body: {}, headers: { "Content-Type": "text/plain" } })).status).toBe(401);
    expect((await r.call("/api/v1/away", { raw: "{" })).status).toBe(401);
    expect((await r.call("/inbox")).status).toBe(200);
    // This listener's own checks come first, whatever the route.
    for (const path of ["/api/v1/now", "/api/v1/identity", "/inbox"]) {
      expect((await r.call(path, { headers: { "Tailscale-User-Login": "someone@else.com" } })).status, path).toBe(403);
      expect((await r.call(path, { headers: { Host: "evil.example:8443" } })).status, path).toBe(421);
    }
    expect((await r.call("/api/v1/now", { headers: { "X-Klyro": undefined } })).status).toBe(403);
    expect((await r.call("/api/v1/now", { headers: { Origin: "https://evil.example" } })).status).toBe(403);
  });

  it("asks for no token while sign-in is off, and has no sign-in to offer", async () => {
    const r = await signInRig({ signIn: false });
    expect(await r.now()).toBe(200);
    const { decision } = await r.inbox.post(sampleDecision({ id: "plain" }));
    expect((await r.call("/api/v1/decisions/plain/answer", { body: { chosen: "disk", note: "", digest: decision.digest } })).status).toBe(200);
    for (const [path, body] of [["/api/v1/signin/options", {}], ["/api/v1/signin", { assertion: {} }]] as const) expect((await r.call(path, { body })).status, path).toBe(409);
  });

  it("takes a token only on this page, from its own address, until sign-out or its key's removal", async () => {
    const r = await signInRig();
    const phone = await r.registerPhone();
    const first = await r.tokenOf(phone);
    expect(await r.now(first)).toBe(200);
    expect((await r.call("/api/v1/identity", { headers: r.bearer(first) })).json()).toMatchObject({ signIn: true, passkey: true, signedIn: true });
    const stream = await new Promise<{ status: number | undefined; type: string | undefined }>((resolve, reject) => {
      const headers = { Host: `${HOST}:8443`, "X-Forwarded-For": DEVICE, "Tailscale-User-Login": "owner@example.com", "X-Klyro": "1", ...r.bearer(first) };
      const req = request({ host: "127.0.0.1", port: r.server.port, path: "/api/v1/events", headers }, (res) => {
        resolve({ status: res.statusCode, type: res.headers["content-type"] });
        res.destroy();
      });
      req.on("error", reject);
      req.end();
    });
    expect(stream).toEqual({ status: 200, type: expect.stringContaining("text/event-stream") });
    expect(await r.now(first, { "X-Forwarded-For": "100.64.0.10" })).toBe(401);
    // Only the last entry, the one tailscaled sets, names the device.
    expect(await r.now(first, { "X-Forwarded-For": `${DEVICE}, 100.64.0.10` })).toBe(401);
    expect((await r.call("/api/v1/now", { port: r.local.port, headers: r.bearer(first) })).status).toBe(401);
    expect((await r.call("/api/v1/signout", { body: {}, headers: r.bearer(first) })).json()).toEqual({ signedOut: true });
    expect(await r.now(first)).toBe(401);
    const second = (await r.signIn(phone)).json().token as string;
    expect(await r.now(second)).toBe(200);
    await r.removeKey(phone.id);
    expect(await r.now(second)).toBe(401);

    const mac = await r.registerLocal();
    const near = (path: string, body: unknown) => r.call(path, { port: r.local.port, body });
    const options = await near("/api/v1/signin/options", {});
    const local = (await near("/api/v1/signin", { assertion: mac.sign(options.json()), code: await r.identityCode() })).json().token as string;
    expect((await r.call("/api/v1/now", { port: r.local.port, headers: r.bearer(local) })).status).toBe(200);
    expect(await r.now(local)).toBe(401);
  });

  it("answers GET /identity without a token, about this page", async () => {
    const r = await signInRig();
    const ask = async () => r.call("/api/v1/identity");
    // The Mac's passkey is not this page's.
    await r.registerLocal();
    await writeFile(r.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: true }, remote: { enabled: true } }));
    r.clock.advance(5_000);
    const answer = await ask();
    expect([answer.status, answer.json()]).toEqual([200, { signIn: true, passkey: false, signedIn: false, recovery: REMOTE_SIGN_IN_RECOVERY }]);
    for (const command of ["klyro remote enroll", "klyro identity code", "klyro identity reset"]) expect(REMOTE_SIGN_IN_RECOVERY).toContain(command);
    await r.registerPhone();
    expect((await ask()).json().passkey).toBe(true);
    await writeFile(join(r.dir, "remote-keys.json"), "{");
    const broken = await ask();
    expect([broken.status, broken.json().passkey]).toEqual([200, false]);
  });

  it("follows identity.signIn within 5 seconds, and stays on when the config is torn or deleted or cannot be asked", async () => {
    for (const spoil of [(file: string) => writeFile(file, "{"), (file: string) => rm(file)]) {
      const r = await signInRig({ signIn: false });
      expect(await r.now()).toBe(200);
      await writeFile(r.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: true } }));
      r.clock.advance(5_000);
      expect(await r.now()).toBe(401);
      await spoil(r.configFile);
      r.clock.advance(5_000);
      expect(await r.now()).toBe(401);
    }
    const no = async () => Promise.reject(new Error("no"));
    expect(await (await signInRig({ signInConfig: { signInOn: no } })).now()).toBe(401);
  });
});

describe("sign-in over Tailscale: signing in and registering", () => {
  it("signs in a passkey with no device record only with a code from klyro identity code, once", async () => {
    const r = await signInRig();
    const phone = await r.registerPhone();
    const none = await r.signIn(phone);
    expect([none.status, none.json().error]).toEqual([403, "run `klyro identity code` in a terminal and enter the code"]);
    const enroll = (await r.enrollment.issue()).code;
    expect((await r.signIn(phone, enroll)).status).toBe(403);
    const code = await r.identityCode();
    for (const wrong of ["AAAAA-AAAAA", enroll]) expect((await r.signIn(phone, wrong)).status).toBe(403);
    // More tries than a code survives, none signed by the passkey: the code is not looked at.
    const forged = async () => ({ ...(await r.assertion(new SoftAuthenticator(ORIGIN, HOST))), id: phone.id, rawId: phone.id });
    for (let i = 0; i < 6; i++) expect((await r.call("/api/v1/signin", { body: { assertion: await forged(), code } })).status).toBe(403);
    expect((await r.call("/api/v1/signin", { body: { assertion: {}, code } })).status).toBe(403);
    expect([await r.identity.devices(), await r.sessions()]).toEqual([[], 0]);
    const answer = await r.signIn(phone, code);
    expect([answer.status, answer.json()]).toEqual([200, { token: expect.any(String), expiresAt: expect.any(String) }]);
    expect(await r.identity.devices()).toMatchObject([{ kind: "remote-browser", label: "phone", credentialId: phone.id }]);
    await r.identity.reset();
    expect((await r.signIn(phone, code)).status).toBe(403);
    // The code to register was not used up by signing in.
    await expect(r.enrollment.take(enroll)).resolves.toBeUndefined();
  });

  it("registers a device with a code: signed in at once while sign-in is on, recorded for later while it is off", async () => {
    const on = await signInRig();
    const { key, answer } = await on.register();
    expect([answer.status, answer.json()]).toEqual([200, { registered: true, token: expect.any(String), expiresAt: expect.any(String) }]);
    expect(await on.now(answer.json().token)).toBe(200);
    expect(await on.identity.devices()).toMatchObject([{ kind: "remote-browser", label: "phone", credentialId: key.id }]);
    expect((await on.call("/api/v1/passkey/options", { body: { code: await on.identityCode() } })).status).toBe(403);

    const off = await signInRig({ signIn: false });
    const later = await off.register();
    expect([later.answer.status, later.answer.json()]).toEqual([200, { registered: true }]);
    expect(await off.identity.devices()).toMatchObject([{ kind: "remote-browser", credentialId: later.key.id }]);
    expect(await off.sessions()).toBe(0);
    await writeFile(off.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: true } }));
    off.clock.advance(5_000);
    const signedIn = await off.signIn(later.key);
    expect(signedIn.status, signedIn.body).toBe(200);
    expect(await off.now(signedIn.json().token)).toBe(200);
  });

  it("takes an ML-DSA-44 passkey from the code to a signed answer, and names each device passkey's algorithm", async () => {
    const r = await signInRig({ full: true });
    await r.registerPhone("tablet");
    const { key, answer: registered } = await r.register(new SoftAuthenticator(ORIGIN, HOST, "ML-DSA-44"));
    expect(registered.status, registered.body).toBe(200);
    const first = registered.json().token as string;
    expect((await r.call("/api/v1/signout", { body: {}, headers: r.bearer(first) })).status).toBe(200);
    expect(await r.now(first)).toBe(401);
    const again = await r.signIn(key);
    expect(again.status, again.body).toBe(200);
    const headers = r.bearer(again.json().token);

    const { decision } = await r.inbox.store.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const answer = { chosen: "disk", note: "" };
    expect((await r.call("/api/v1/decisions/deploy/answer", { body: { ...answer, digest: decision.digest }, headers })).status).toBe(409);
    const challenge = await r.call("/api/v1/decisions/deploy/challenge", { body: answer, headers });
    const signed = await r.call("/api/v1/decisions/deploy/answer", { body: { ...answer, digest: decision.digest, assertion: key.sign(challenge.json()) }, headers });
    expect(signed.status, signed.body).toBe(200);

    const view = await r.call("/api/v1/admin/remote", { headers });
    expect((view.json().keys as RemoteKeyRow[]).map((k) => [k.label, k.keyKind?.algorithm, k.keyKind?.quantumSafe])).toEqual([["tablet", "ES256", false], ["phone", "ML-DSA-44", true]]);
    const devices = await r.call("/api/v1/admin/devices", { headers });
    expect(devices.json().devices).toMatchObject([{ label: "phone", keyKind: { algorithm: "ML-DSA-44", quantumSafe: true } }]);
  });

  it.each([true, false])("keeps the passkey when the device cannot be recorded, and fails only while sign-in is on (%s)", async (signIn) => {
    const r = await signInRig({ signIn });
    await mkdir(join(r.dir, "identity"), { recursive: true });
    await writeFile(join(r.dir, "identity", "devices.json"), "{");
    const { key, answer } = await r.register();
    if (signIn) {
      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect(answer.json().token).toBeUndefined();
      expect(answer.body).not.toContain(r.dir);
    } else {
      expect([answer.status, answer.json()]).toEqual([200, { registered: true }]);
      expect(r.remoteLog).toEqual([expect.stringContaining("its sign-in device was not recorded")]);
    }
    expect((await r.remoteKeys.list()).map((k) => k.id)).toEqual([key.id]);
  });

  it.each([true, false])("leaves no device and no session for a passkey removed while it registers (sign-in %s)", async (signIn) => {
    const r = await signInRig({ signIn });
    const key = new SoftAuthenticator(ORIGIN, HOST);
    r.beforeDevice(() => r.removeKey(key.id));
    expect((await r.register(key)).answer.status).toBe(403);
    expect([await r.identity.devices(), await r.sessions()]).toEqual([[], 0]);
  });

  it("answers 403 for a passkey removed while its device could not be recorded either", async () => {
    const r = await signInRig({ signIn: false });
    const key = new SoftAuthenticator(ORIGIN, HOST);
    r.beforeDevice(async () => {
      await r.remoteKeys.remove(key.id);
      throw new Error("disk full");
    });
    expect((await r.register(key)).answer.status).toBe(403);
  });

  it("keeps a registration whose device and passkey cannot be read back, and logs it", async () => {
    const r = await signInRig({ signIn: false });
    r.beforeDevice(async () => {
      await writeFile(join(r.dir, "remote-keys.json"), "{");
      throw new Error("disk full");
    });
    const { answer } = await r.register();
    expect([answer.status, answer.json()]).toEqual([200, { registered: true }]);
    expect(r.remoteLog).toEqual([expect.stringContaining("its sign-in device was not recorded")]);
  });

  it("leaves no device and no live session for a passkey removed while it signs in", async () => {
    const r = await signInRig();
    const phone = await r.registerPhone();
    r.beforeDevice(() => r.removeKey(phone.id));
    expect((await r.signIn(phone, await r.identityCode())).status).toBe(403);
    expect([await r.identity.devices(), await r.sessions()]).toEqual([[], 0]);

    const known = await r.registerPhone("known");
    await r.tokenOf(known);
    const start = r.identity.startSession.bind(r.identity);
    vi.spyOn(r.identity, "startSession").mockImplementationOnce(async (...args) => {
      await r.removeKey(known.id);
      return start(...args);
    });
    const answer = await r.signIn(known);
    expect(answer.json().token).toBeUndefined();
    expect([await r.identity.devices(), await r.sessions()]).toEqual([[], 0]);
  });
});

describe("sign-in over Tailscale: the token and a signature", () => {
  const change = PHONE_CHANGES["a plain key"]!("");

  it("needs both for a change the Mac's passkey guards, and takes neither for the other", async () => {
    const r = await signInRig({ full: true });
    const mac = await r.registerLocal();
    const phone = await r.registerPhone();
    const tablet = await r.registerPhone("tablet");
    const auth = r.bearer(await r.tokenOf(phone));
    const issue = async () => {
      const options = await r.call("/api/v1/sign/challenge", { body: { action: change.action }, headers: auth });
      expect(options.status, options.body).toBe(200);
      return options.json();
    };
    const send = (assertion: unknown, headers: Record<string, string> = {}) => r.call(change.path, { body: { ...change.body, ...(assertion !== undefined ? { assertion } : {}) }, headers });
    expect((await send(undefined, auth)).status).toBe(403);
    expect((await send(await r.assertion(phone), auth)).status).toBe(403);
    expect((await send(mac.sign(await issue(), { origin: ORIGIN }), auth)).status).toBe(403);
    expect((await r.call("/api/v1/signin", { body: { assertion: phone.sign(await issue()) } })).status).toBe(403);
    expect((await r.config()).inbox).toBeUndefined();
    expect((await send(phone.sign(await issue()), auth)).status).toBe(200);
    expect((await send(tablet.sign(await issue()), auth)).status).toBe(200);
    expect((await r.config()).inbox.port).toBe(6790);
  });

  it("uses up no challenge when it refuses a signed change for its token", async () => {
    const r = await signInRig({ full: true });
    await r.registerLocal();
    const phone = await r.registerPhone();
    const auth = r.bearer(await r.tokenOf(phone));
    const options = await r.call("/api/v1/sign/challenge", { body: { action: change.action }, headers: auth });
    const body = { ...change.body, assertion: phone.sign(options.json()) };
    expect((await r.call(change.path, { body })).status).toBe(401);
    expect((await r.call(change.path, { body, headers: auth })).status).toBe(200);
  });

  it("keeps identity.signIn on the Mac for a signed-in phone too", async () => {
    const r = await signInRig({ full: true });
    await r.registerLocal();
    const phone = await r.registerPhone();
    const auth = r.bearer(await r.tokenOf(phone));
    const before = await readFile(r.configFile, "utf8");
    const refused = await r.call("/api/v1/admin/config", { body: { key: "identity.signIn", value: "false", assertion: phone.sign({ challenge: "abc" }) }, headers: auth });
    expect([refused.status, refused.json().error]).toEqual([403, expect.stringContaining(ON_THE_MAC)]);
    expect(await readFile(r.configFile, "utf8")).toBe(before);
  });

  it("needs only the token while the Mac has no passkey", async () => {
    const r = await signInRig({ full: true });
    const auth = r.bearer(await r.tokenOf(await r.registerPhone()));
    for (const [path, body] of [
      ["/api/v1/sessions/send", { session: "klyro-worker-x", text: "hi" }],
      ["/api/v1/admin/config", { key: "timeZone", value: "Europe/Sofia" }],
    ] as const) {
      expect((await r.call(path, { body })).status, path).toBe(401);
      expect((await r.call(path, { body, headers: auth })).status, path).toBe(200);
    }
  });
});

/** The Tailscale page with sign-in on and two phones, the first signed in, and an OAuth client's side of it. */
async function oauthRig(options: Parameters<typeof serve>[0] = {}) {
  const r = await signInRig(options);
  const [first, second] = [await r.registerPhone("first"), await r.registerPhone("second")];
  const callback = "http://127.0.0.1:4567/callback";
  const verifier = "fake-test-verifier".padEnd(43, "x");
  const resource = `${ORIGIN}/mcp`;
  let session = await r.tokenOf(first);
  const local = { port: r.local.port, headers: { "X-Klyro": undefined } };
  /** A client's own call: no X-Klyro and no Origin. */
  const send = (path: string, type: string, raw: string, init: Parameters<typeof r.call>[1] = {}) => r.call(path, { ...init, raw, headers: { "X-Klyro": undefined, Origin: undefined, "Content-Type": type, ...init.headers } });
  const register = (metadata: unknown, init: Parameters<typeof r.call>[1] = {}) => send("/oauth/register", "application/json", JSON.stringify(metadata), init);
  const post = (path: string, fields: Record<string, string>, init: Parameters<typeof r.call>[1] = {}) => send(path, "application/x-www-form-urlencoded", new URLSearchParams(fields).toString(), init);
  const page = (path: string, body: unknown) => r.call(`/api/v1/oauth/${path}`, { body, headers: r.bearer(session) });
  const client = async () => (await register({ client_name: "Test client", redirect_uris: [callback] })).json().client_id as string;
  const query = (id: string, scope = "read records") =>
    new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: callback, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", scope }).toString();
  const assertion = async (key: SoftAuthenticator, q: string) => {
    const options = await page("challenge", { query: q });
    expect(options.status, options.body).toBe(200);
    return key.sign(options.json());
  };
  const approve = async (key: SoftAuthenticator, q: string) => page("answer", { query: q, approve: true, assertion: await assertion(key, q) });
  /** The tokens of an approved answer. */
  const tokens = async (id: string, answer: { json: () => any }) => {
    const code = new URL(answer.json().redirect).searchParams.get("code") ?? "";
    const given = await post("/oauth/token", { grant_type: "authorization_code", client_id: id, code, code_verifier: verifier, resource });
    expect(given.status, given.body).toBe(200);
    return given.json();
  };
  const check = (token: string, wanted = resource) => checkAccessToken({ identity: r.identity, signInConfig: signInConfig({ paths: { configFile: r.configFile }, clock: r.clock }) }, token, wanted);
  const file = join(r.dir, "identity", "oauth.json");
  const approvals = async () => (JSON.parse(await readFile(file, "utf8")).clients as Array<{ approval?: { scopes: string[]; credentialId: string } }>).map((c) => c.approval && [c.approval.scopes, c.approval.credentialId]);
  return { ...r, first, second, local, send, register, post, page, client, query, assertion, approve, tokens, check, file, resource, approvals, signInWith: async (key: SoftAuthenticator) => void (session = await r.tokenOf(key)) };
}

describe("the MCP endpoint over Tailscale", () => {
  const ACCEPT = { Accept: "application/json, text/event-stream" };
  /** A client the store holds as approved on `origin`, and a call of its. */
  async function mcpRig(full: boolean) {
    const r = await oauthRig({ full });
    const approved = async (origin = ORIGIN) => {
      const client = await r.identity.clients.register({ origin, redirectUris: ["http://127.0.0.1:4567/callback"] });
      if ("retryAfter" in client) throw new Error("no place for a client");
      await r.identity.clients.confirm(client, { credentialId: r.first.id, registered: async () => true, scopes: ["read", "records"] });
      const tokens = await r.identity.clients.startFamily(client.id, origin, { family: "fake-test-family", resource: `${origin}/mcp`, scopes: ["read", "records"] });
      return tokens?.accessToken ?? "";
    };
    const mcp = (token: string, method: string, params: unknown = {}, headers: Record<string, string | undefined> = {}) =>
      r.send("/mcp", "application/json", JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), { headers: { ...ACCEPT, ...r.bearer(token), ...headers } });
    return { ...r, approved, mcp };
  }

  it.each([false, true])("serves an approved client of this page behind the listener's own checks (remote.full %s)", async (full) => {
    const r = await mcpRig(full);
    const token = await r.approved();
    const listed = await r.mcp(token, "tools/list");
    expect([listed.status, listed.json().result.tools.length]).toEqual([200, 7]);
    const metadata = await r.call("/.well-known/oauth-protected-resource/mcp", { headers: { "X-Klyro": undefined } });
    expect(metadata.json()).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN], scopes_supported: ["read", "records"] });
    expect((await r.mcp(token, "tools/list", {}, { "Tailscale-User-Login": "other@example.com" })).status).toBe(403);
    expect((await r.mcp(token, "tools/list", {}, { "X-Forwarded-For": undefined })).status).toBe(403);
    expect((await r.mcp(token, "tools/list", {}, { Host: "evil.example" })).status).toBe(421);
    expect((await r.mcp(token, "tools/list", {}, { Origin: "https://evil.example" })).status).toBe(403);
    const elsewhere = await r.mcp(await r.approved(`http://localhost:${r.local.port}`), "tools/list");
    expect([elsewhere.status, elsewhere.headers["www-authenticate"]]).toEqual([401, expect.stringContaining(`resource_metadata="${ORIGIN}/`)]);
    expect(elsewhere.headers["www-authenticate"]).toContain('scope="read records"');
  });

  it("keeps a client's count of writes when the listener starts anew", async () => {
    const r = await mcpRig(false);
    const token = await r.approved();
    const write = async (what: string) => (await r.mcp(token, "tools/call", { name: "friction_add", arguments: { what } })).json().result;
    for (let i = 0; i < 30; i++) expect((await write(`slow ${i}`)).isError).toBeUndefined();
    await r.restart();
    const over = await write("slow again");
    expect([over.isError, over.content[0].text]).toEqual([true, expect.stringContaining("rate_limited")]);
  });
});

describe("the OAuth flow over Tailscale", () => {
  it.each([[false, false], [false, true], [true, false], [true, true]])("serves the approval page with the strict policy (remote.full %s, sign-in %s)", async (full, signIn) => {
    const r = await serve({ full, signIn });
    const page = await r.call("/oauth/authorize?client_id=c1&state=a%2Fb");
    expect([page.status, page.body]).toEqual([200, "<!doctype html>app"]);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(page.headers[name.toLowerCase()], name).toBe(value);
    expect([page.headers["x-frame-options"], page.headers["cache-control"]]).toEqual(["DENY", "no-store"]);
  });

  it.each([false, true])("works with a device's passkey (remote.full %s)", async (full) => {
    const r = await oauthRig({ full });
    const metadata = await r.call("/.well-known/oauth-authorization-server", { headers: { "X-Klyro": undefined } });
    expect(metadata.json()).toMatchObject({ issuer: ORIGIN, authorization_endpoint: `${ORIGIN}/oauth/authorize` });
    const id = await r.client();
    const query = r.query(id);
    expect((await r.page("request", { query })).json()).toMatchObject({ client: { id }, needsSignature: true });
    expect((await r.page("answer", { query, approve: true })).status).toBe(403);
    const answer = await r.approve(r.first, query);
    expect(new URL(answer.json().redirect).searchParams.get("iss")).toBe(ORIGIN);
    const { access_token: access, refresh_token: refresh } = await r.tokens(id, answer);
    expect(await r.check(access)).toMatchObject({ id, scopes: ["read", "records"] });
    // The localhost page's resource and client table are its own.
    expect(await r.check(access, `http://localhost:${r.local.port}/mcp`)).toBeUndefined();
    const elsewhere = await r.post("/oauth/token", { grant_type: "refresh_token", client_id: id, refresh_token: refresh }, r.local);
    expect([elsewhere.status, elsewhere.json().error]).toEqual([401, "invalid_client"]);
    expect((await r.post("/oauth/token", { grant_type: "refresh_token", client_id: id, refresh_token: refresh })).status).toBe(200);
  });

  it("refuses a redirect to the page itself, however it is written, and takes the localhost page's port", async () => {
    const r = await oauthRig();
    for (const uri of [`${ORIGIN}/cb`, `${ORIGIN.toUpperCase()}/cb`, `https://${HOST}:08443/cb`, `https://${HOST}.:8443/cb`]) {
      const answer = await r.register({ redirect_uris: [uri] });
      expect([answer.status, answer.json().error], uri).toEqual([400, "invalid_redirect_uri"]);
    }
    for (const uri of [`https://${HOST}/cb`, `http://localhost:${r.local.port}/cb`]) expect((await r.register({ redirect_uris: [uri] })).status, uri).toBe(201);
  });

  it("refuses the default port written out when the page is on it", async () => {
    const r = await serve({ signIn: true, httpsPort: 443 });
    const headers = { "X-Klyro": undefined, Origin: undefined, Host: HOST, "Content-Type": "application/json" };
    for (const uri of [`https://${HOST}/cb`, `https://${HOST}:443/cb`, `https://${HOST}:0443/cb`, `HTTPS://${HOST.toUpperCase()}/cb`]) {
      const answer = await r.call("/oauth/register", { raw: JSON.stringify({ redirect_uris: [uri] }), headers });
      expect([answer.status, answer.json().error], uri).toEqual([400, "invalid_redirect_uri"]);
    }
  });

  it("signs every scope the client will hold, and the last passkey that signed is the one that counts", async () => {
    const r = await oauthRig();
    const id = await r.client();
    await r.approve(r.first, r.query(id, "read"));
    expect(await r.approvals()).toEqual([[["read"], r.first.id]]);
    expect((await r.approve(r.second, r.query(id, "records"))).status).toBe(200);
    expect(await r.approvals()).toEqual([[["read", "records"], r.second.id]]);
    await r.removeKey(r.first.id);
    expect(await r.approvals()).toEqual([[["read", "records"], r.second.id]]);
    await r.removeKey(r.second.id);
    expect(await r.approvals()).toEqual([]);
  });

  it("gives no code when the passkey that signed is removed before the save, and keeps an earlier approval", async () => {
    const r = await oauthRig();
    const id = await r.client();
    const { clients } = r.identity;
    const confirm = clients.confirm.bind(clients);
    /** Removes the second phone's passkey while its answer waits to be saved. */
    const removedMeanwhile = async (query: string) => {
      const assertion = await r.assertion(r.second, query);
      vi.spyOn(clients, "confirm").mockImplementationOnce(async (...args) => {
        await r.remoteKeys.remove(r.second.id);
        return confirm(...args);
      });
      const answer = await r.page("answer", { query, approve: true, assertion });
      expect([answer.status, Object.keys(answer.json())]).toEqual([403, ["error"]]);
    };
    await removedMeanwhile(r.query(id));
    expect(await r.approvals()).toEqual([undefined]);
    await r.approve(r.first, r.query(id, "read"));
    const third = await r.registerPhone("third");
    Object.assign(r, { second: third });
    await removedMeanwhile(r.query(id, "records"));
    expect(await r.approvals()).toEqual([[["read"], r.first.id]]);
  });

  it("answers 401 or 400 when the passkey or the client goes between the challenge and the answer", async () => {
    const r = await oauthRig();
    const query = r.query(await r.client());
    const assertion = await r.assertion(r.second, query);
    await r.identity.clients.clear();
    expect((await r.page("answer", { query, approve: true, assertion })).status).toBe(400);
    const next = r.query(await r.client());
    const signed = await r.assertion(r.second, next);
    await r.removeKey(r.first.id);
    expect((await r.page("answer", { query: next, approve: true, assertion: signed })).status).toBe(401);
    expect(await r.approvals()).toEqual([undefined]);
  });

  it("is refused to whom the listener refuses, before anything else", async () => {
    const r = await oauthRig();
    for (const [headers, status] of [[{ "Tailscale-User-Login": "someone@else.com" }, 403], [{ "X-Forwarded-For": undefined }, 403], [{ Host: "evil.example:8443" }, 421], [{ Origin: "https://evil.example" }, 403]] as const) {
      expect((await r.call("/.well-known/oauth-authorization-server", { headers })).status).toBe(status);
      expect((await r.register({ redirect_uris: ["https://app.example/cb"] }, { headers })).status).toBe(status);
    }
    await expect(readFile(r.file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("answers 500 with no path when the store does not parse, and logs no query", async () => {
    const r = await oauthRig();
    const id = await r.client();
    await writeFile(r.file, "{");
    const query = r.query(id);
    const answers = [
      await r.register({ redirect_uris: ["https://app.example/cb"] }),
      await r.post("/oauth/token", { grant_type: "refresh_token", client_id: id, refresh_token: "x" }),
      await r.post("/oauth/revoke", { client_id: id, token: "x" }),
      await r.page("request?marker=1", { query }),
      await r.page("challenge?marker=1", { query }),
      await r.page("answer?marker=1", { query, approve: true }),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(500);
      expect(answer.body).not.toContain(r.dir);
    }
    expect(r.remoteLog).toHaveLength(6);
    // A failure outside the OAuth code is logged by the listener itself.
    vi.spyOn(r.identity, "check").mockRejectedValueOnce(new Error("no answer"));
    expect((await r.page("request?marker=1", { query })).status).toBe(500);
    expect(r.remoteLog).toHaveLength(7);
    expect(r.remoteLog.join("\n")).not.toContain("marker");
  });
});

const APP = "sh.klyro.app:/oauth/callback";
const API = `${ORIGIN}/api/v1`;
/** The routes the mobile app's token opens. A new route belongs to this list, to APP_ANSWERS, to APP_PHONE, to CLOSED_TO_APP or to OPEN_ROUTES, and someone decides which. */
const APP_READS: Readonly<Record<string, string>> = {
  getNow: "/now", getWaiting: "/now/waiting", getSummary: "/now/summary", getShipped: "/shipped", getShippedDetails: "/shipped/details?pr=o/r%239", getTrackNames: "/tracks/names", getSettings: "/settings", getSettingsHelp: "/settings/help",
  getUpdates: "/updates", getDecisions: "/decisions", getSessions: "/sessions", getSessionScreen: "/sessions/klyro-worker-x/screen", getAway: "/away", getOpenApi: "/openapi.json", getMeta: "/meta",
  getPushItems: `/push/items/${PUSH_ID}`,
};
/** The routes it opens with the scope `answer` and the client's signing key. */
const APP_ANSWERS = ["postDecisionChallenge", "postDecisionAnswer", "postDecisionBatchChallenge", "postDecisionBatchAnswer", "postDecisionWithdraw"];
/** The two POST routes it opens with the scope `read`: its own phone for push notifications. */
const APP_PHONE = ["postPushPhone", "postPushPhoneRemove"];
const CLOSED_TO_APP = [
  "getEvents", "postSettings", "getRoles", "postRoleSet", "postPromptChallenge", "postPrompt",
  "postUpdatesCheck", "postUpdatesRun", "postReleaseNotNow", "postSignChallenge", "postSignOut", "postOAuthRequest", "postOAuthChallenge", "postOAuthAnswer", "getSessionTerminal", "postTrackAdd", "postTrackRemove", "postTrackName",
  "postSessionStart", "postSessionStop", "postSessionSend", "postSessionChoose", "postSessionPeek", "postTicketStatus", "postTicketClaim", "postTicketApproveMerge", "postTicketPriority", "postFindingPromote", "postFindingDismiss", "postMisuseSettle",
  "postRunner", "postClerk", "postAway", "getHealth", "postHealthAction", "getHealthJobs", "getImprove", "getMemoryDigest", "getMemory", "postMemoryForget", "postMemoryForgetChallenge", "postMemoryRulingChallenge", "postMemoryRuling",
  "getConfig", "postConfig", "getRemote", "postAdminChallenge", "postAdminAction", "getDevices", "postDevices", "getActivity", "getSboms", "getSbomDocument", "getSettingsHistory", "getRuntimes", "getCodeHost", "postPasskeyReplace", "postRemoteEnroll", "getDraft", "getDraftChecks", "postDraftApproveChallenge", "postDraftApprove", "postDraftReturn", "postDraftChangeSettle", "getLinearKey", "postLinearKey", "getLinearTeams", "postLinearPlan", "postLinearConnection",
  "getEnvironments", "postEnvironmentChallenge", "postEnvironmentSign", "postEnvironmentChange", "postEnvironmentValue",
  "postRuntimeSignIn", "postCodeHostSignIn", "getRuntimeSignInTerminal",
];
const NOT_FOR_APP = { error: "the app's access token does not open this address" };
const SIGN_IN_FIRST = { error: "sign in first" };

/** The Tailscale page with a phone signed in, and the mobile app's side of its sign-in. */
async function appRig(options: Parameters<typeof serve>[0] = {}) {
  const r = await oauthRig({ terminal: true, ...options });
  const verifier = "fake-test-verifier".padEnd(43, "x");
  type Fields = Record<string, string | undefined>;
  const given = (fields: Fields) => Object.fromEntries(Object.entries(fields).filter((e): e is [string, string] => e[1] !== undefined));
  const appClient = async (metadata: Record<string, unknown> = {}) => {
    const answer = await r.register({ client_name: "Klyro", redirect_uris: [APP], ...metadata });
    expect(answer.status, answer.body).toBe(201);
    return answer.json().client_id as string;
  };
  const appQuery = (id: string, changes: Fields = {}) =>
    new URLSearchParams(given({ response_type: "code", client_id: id, redirect_uri: APP, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: API, scope: "read", ...changes })).toString();
  const codeOf = (answer: { status: number; body: string; json: () => any }) => {
    expect(answer.status, answer.body).toBe(200);
    const { redirect } = answer.json() as { redirect: string };
    return { redirect, code: new URL(redirect).searchParams.get("code") ?? "" };
  };
  const exchange = (id: string, code: string, changes: Fields = {}) => r.post("/oauth/token", given({ grant_type: "authorization_code", client_id: id, code, code_verifier: verifier, redirect_uri: APP, resource: API, ...changes }));
  const refresh = (id: string, token: string, changes: Fields = {}) => r.post("/oauth/token", given({ grant_type: "refresh_token", client_id: id, refresh_token: token, ...changes }));
  /** The app, approved with the first phone's passkey, and its first tokens. */
  const granted = async (changes: Fields = {}) => {
    const id = await appClient();
    const { code } = codeOf(await r.approve(r.first, appQuery(id, changes)));
    const answer = await exchange(id, code);
    expect(answer.status, answer.body).toBe(200);
    const { access_token: access, refresh_token: refreshToken, scope } = answer.json() as Record<string, string>;
    return { id, access: access ?? "", refresh: refreshToken ?? "", scope };
  };
  /** A client the store holds as approved, with a token for `resource`. */
  const stored = async (origin: string, redirectUris: string[], resource: string, scopes: readonly ("read" | "answer")[] = ["read"]) => {
    const client = await r.identity.clients.register({ origin, redirectUris });
    if ("retryAfter" in client) throw new Error("no place for a client");
    await r.identity.clients.confirm(client, { credentialId: r.first.id, registered: async () => true, scopes });
    return (await r.identity.clients.startFamily(client.id, origin, { family: `fake-test-family-${client.id}`, resource, scopes }))?.accessToken ?? "";
  };
  const read = (path: string, token?: string, headers: Record<string, string | undefined> = {}) => r.call(path, { headers: { ...(token !== undefined ? r.bearer(token) : {}), ...headers } });
  const session = await r.tokenOf(r.second);
  const seen = async () => {
    await r.identity.clients.idle();
    return (JSON.parse(await readFile(r.file, "utf8")).clients as Array<{ id: string; lastSeenAt?: string }>).map((c) => c.lastSeenAt);
  };
  return { ...r, appClient, appQuery, codeOf, exchange, refresh, granted, stored, read, session, seenAt: seen };
}

describe("the mobile app over Tailscale: signing in", () => {
  it.each([false, true])("registers, is approved with this page's passkey, reads every route it may as a browser does, refreshes and reads again (remote.full %s)", async (full) => {
    const r = await appRig({ full });
    const id = await r.appClient();
    const query = r.appQuery(id, { state: "s 1/&" });
    expect((await r.page("request", { query })).json()).toMatchObject({ kind: "app", client: { id, redirectUris: [APP] }, redirectUri: APP, redirectHost: "", loopback: false, scopes: ["read"], needsSignature: true });
    expect((await r.page("answer", { query, approve: true })).status).toBe(403);
    const denied = (await r.page("answer", { query, approve: false })).json().redirect as string;
    expect(denied.startsWith(`${APP}?error=access_denied&`)).toBe(true);
    const { redirect, code } = r.codeOf(await r.approve(r.first, query));
    expect(redirect.startsWith(`${APP}?code=`)).toBe(true);
    expect([new URL(redirect).searchParams.get("state"), new URL(redirect).searchParams.get("iss")]).toEqual(["s 1/&", ORIGIN]);
    const first = (await r.exchange(id, code)).json();
    expect(first).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read" });
    const readsAll = async (token: string) => {
      for (const [route, path] of Object.entries(APP_READS)) {
        const [app, browser] = [await r.read(`/api/v1${path}`, token), await r.read(`/api/v1${path}`, r.session)];
        // `passkey` says there whether the one who asks can sign, and this app cannot.
        const shown = ({ body, json }: typeof app) => (route === "getDecisions" ? { ...json(), passkey: undefined } : body);
        expect([app.status, shown(app)], route).toEqual([browser.status, shown(browser)]);
        expect(app.status, route).toBe(route === "getShippedDetails" ? 404 : 200);
      }
    };
    await readsAll(first.access_token);
    const next = await r.refresh(id, first.refresh_token);
    expect([next.status, next.json().scope]).toEqual([200, "read"]);
    await readsAll(next.json().access_token);
    // Known now, it needs Approve and no signature.
    expect((await r.page("request", { query })).json()).toMatchObject({ needsSignature: false, client: { scopes: ["read"] } });
    expect((await r.page("answer", { query, approve: true })).status).toBe(200);
  });

  it("takes the app's address only alone and as exactly this text", async () => {
    const r = await appRig();
    const id = await r.appClient();
    const others = [
      `${APP}?x=1`, `${APP}?`, `${APP}#x`, `${APP}#`, `${APP}/`, "sh.klyro.app://oauth/callback", "sh.klyro.app://host/oauth/callback", "sh.klyro.app:///oauth/callback", "sh.klyro.app:oauth/callback", "sh.klyro.app:/oauth/other", "sh.klyro.app:/",
      "SH.klyro.app:/oauth/callback", "sh.klyro.app:/OAuth/callback", "sh.klyro.app:/oauth/%63allback", "sh.klyro.app:/oauth/./callback", ` ${APP}`, "sh.klyro.app2:/oauth/callback", "app.klyro.sh:/oauth/callback", "myapp://cb", "myapp:/oauth/callback",
    ];
    for (const redirect_uris of [...others.map((uri) => [uri]), [APP, "http://127.0.0.1:4567/callback"], ["https://app.example/cb", APP], [APP, APP]]) {
      const answer = await r.register({ redirect_uris });
      expect([answer.status, answer.json().error], redirect_uris.join(" ")).toEqual([400, "invalid_redirect_uri"]);
    }
    // A request names it as exactly too.
    for (const redirect_uri of [...others, "http://127.0.0.1:4567/callback"]) expect((await r.page("request", { query: r.appQuery(id, { redirect_uri }) })).status, redirect_uri).toBe(400);
  });

  it("is told by its address alone, whatever else a client sends, and nothing new is stored for it", async () => {
    const r = await appRig();
    const claims = { kind: "app", client_kind: "app", type: "mobile", scope: "read answer act admin", software_id: "sh.klyro.app", application_type: "native" };
    const mcp = (await r.register({ client_name: "Klyro mobile app", redirect_uris: ["http://127.0.0.1:4567/callback"], ...claims })).json().client_id as string;
    const app = await r.appClient({ client_name: "Test MCP client", ...claims, kind: "mcp" });
    expect((await r.page("request", { query: r.query(mcp) })).json()).toMatchObject({ kind: "mcp", scopes: ["read", "records"] });
    const query = r.appQuery(app, { scope: undefined });
    expect((await r.page("request", { query })).json()).toMatchObject({ kind: "app", scopes: ["read"] });
    expect((await r.exchange(app, r.codeOf(await r.approve(r.first, query)).code)).status).toBe(200);
    // The schema of the release before the app: that code reads the same file.
    const [time, hash, scopes] = [z.iso.datetime(), z.string().regex(/^[0-9a-f]{64}$/), z.array(z.enum(["read", "records"])).min(1)];
    const family = z.strictObject({ name: hash, resource: z.string().min(1), scopes, refresh: hash, refreshIssuedAt: time, access: z.array(z.strictObject({ hash, scopes, issuedAt: time })) });
    const approval = z.strictObject({ at: time, scopes, credentialId: z.string().min(1) });
    const client = z.strictObject({ id: z.string().min(1), origin: z.string().min(1), name: z.string().min(1).optional(), redirectUris: z.array(z.string().min(1)).min(1), registeredAt: time, approval: approval.optional(), family: family.optional(), lastSeenAt: time.optional() });
    const before = z.strictObject({ version: z.literal(1), clients: z.array(client) }).parse(JSON.parse(await readFile(r.file, "utf8")));
    expect(before.clients.find((c) => c.id === app)).toMatchObject({ redirectUris: [APP], approval: { scopes: ["read"] }, family: { resource: API, scopes: ["read"] } });
  });

  it("gets its own kind's resource only, in the request and in the exchange", async () => {
    const r = await appRig();
    const [app, mcp] = [await r.appClient(), await r.client()];
    const callback = "http://127.0.0.1:4567/callback";
    const cases = [[app, APP, API, r.resource], [mcp, callback, r.resource, API]] as const;
    for (const [id, redirect_uri, own, other] of cases) {
      for (const resource of [other, `${own}/`, ORIGIN]) {
        const refused = await r.page("request", { query: r.appQuery(id, { redirect_uri, resource }) });
        expect([refused.status, refused.json().error], `${id} ${resource}`).toEqual([400, expect.stringContaining(`its resource must be ${own}`)]);
      }
      // Without a resource it means its own.
      const query = r.appQuery(id, { redirect_uri, resource: undefined });
      const wrong = await r.exchange(id, r.codeOf(await r.approve(r.first, query)).code, { redirect_uri, resource: other });
      expect([wrong.status, wrong.json().error]).toEqual([400, "invalid_target"]);
      const right = await r.exchange(id, r.codeOf(await r.page("answer", { query, approve: true })).code, { redirect_uri, resource: undefined });
      expect(right.status, right.body).toBe(200);
      expect([await r.check(right.json().access_token, own), await r.check(right.json().access_token, other)]).toEqual([expect.objectContaining({ id }), undefined]);
    }
  });

  it("gets read and answer at most, answer only when it names it, and is refused when it does not ask for read", async () => {
    const r = await appRig();
    expect(await r.granted({ scope: "read answer act" })).toMatchObject({ scope: "read answer" });
    expect(await r.granted({ scope: undefined })).toMatchObject({ scope: "read" });
    const id = await r.appClient();
    for (const scope of ["records", "answer act", "answer", "admin"]) {
      const refused = await r.page("request", { query: r.appQuery(id, { scope }) });
      expect([refused.status, refused.json().error], scope).toEqual([400, expect.stringContaining("the app must ask for the scope read too")]);
    }
    for (const [scope, scopes] of [["read records", ["read"]], ["answer read", ["read", "answer"]], ["", ["read"]]] as const) {
      expect((await r.page("request", { query: r.appQuery(id, { scope }) })).json().scopes, scope).toEqual(scopes);
    }
    expect((await r.approvals()).map((a) => a?.[0])).toEqual([["read", "answer"], ["read"], undefined]);
  });

  it("gets answer only with a signature over a request for it, also when it is approved for read already", async () => {
    const r = await appRig();
    const id = await r.appClient();
    const [narrow, wide] = [r.appQuery(id), r.appQuery(id, { scope: "read answer" })];
    expect((await r.page("answer", { query: wide, approve: true })).status).toBe(403);
    expect((await r.page("answer", { query: wide, approve: true, assertion: await r.assertion(r.first, narrow) })).status).toBe(403);
    expect(await r.approvals()).toEqual([undefined]);

    const first = (await r.exchange(id, r.codeOf(await r.approve(r.first, narrow)).code)).json();
    expect((await r.page("request", { query: wide })).json()).toMatchObject({ client: { scopes: ["read"] }, scopes: ["read", "answer"], needsSignature: true });
    expect((await r.page("answer", { query: wide, approve: true })).status).toBe(403);
    expect((await r.approvals()).map((a) => a?.[0])).toEqual([["read"]]);

    // Approved for more, its tokens from before stay what they were, refreshed ones too.
    await addKey(r.identity, id);
    const { code } = r.codeOf(await r.approve(r.first, wide));
    expect((await r.approvals()).map((a) => a?.[0])).toEqual([["read", "answer"]]);
    const wider = await r.refresh(id, first.refresh_token, { scope: "read answer" });
    expect([wider.status, wider.json().error]).toEqual([400, "invalid_scope"]);
    const next = (await r.refresh(id, first.refresh_token)).json();
    expect(next.scope).toBe("read");
    for (const token of [first.access_token, next.access_token]) {
      expect((await r.read("/api/v1/now", token)).status).toBe(200);
      for (const route of API_ROUTES.filter((x) => APP_ANSWERS.includes(x.id))) {
        const { path, method, body } = callFor(route);
        const refused = await r.call(path, { method, body, headers: r.bearer(token) });
        expect([refused.status, refused.json()], route.id).toEqual([403, NOT_FOR_APP]);
      }
    }
    expect((await r.exchange(id, code)).json().scope).toBe("read answer");
    await r.identity.clients.idle();
  });

  it("is told of the scope answer in the authorization server's metadata, and an MCP client never gets it", async () => {
    const r = await appRig();
    const metadata = await r.call("/.well-known/oauth-authorization-server", { headers: { "X-Klyro": undefined } });
    expect(metadata.json().scopes_supported).toEqual(["read", "records", "answer"]);
    const id = await r.client();
    expect((await r.page("request", { query: r.query(id, "read answer") })).json()).toMatchObject({ kind: "mcp", scopes: ["read"] });
    expect((await r.page("request", { query: r.query(id, "answer") })).status).toBe(400);
  });

  it("is approved only by a signature made for this client, address and request", async () => {
    const r = await appRig();
    const [one, two, mcp] = [await r.appClient(), await r.appClient(), await r.client()];
    const query = r.appQuery(one);
    for (const other of [r.appQuery(two), r.query(mcp), r.appQuery(one, { resource: undefined }), r.appQuery(one, { state: "other" })]) {
      expect((await r.page("answer", { query, approve: true, assertion: await r.assertion(r.first, other) })).status, other).toBe(403);
    }
    expect((await r.page("answer", { query: r.query(mcp), approve: true, assertion: await r.assertion(r.first, query) })).status).toBe(403);
    expect(await r.approvals()).toEqual([undefined, undefined, undefined]);
  });

  it("keeps its refresh token when it names the other resource or a wider scope", async () => {
    const r = await appRig();
    const { id, refresh } = await r.granted();
    let token = refresh;
    for (const [changes, error] of [[{ resource: r.resource }, "invalid_target"], [{ scope: "read answer" }, "invalid_scope"]] as const) {
      const refused = await r.refresh(id, token, changes);
      expect([refused.status, refused.json().error]).toEqual([400, error]);
      const next = await r.refresh(id, token);
      expect(next.status, next.body).toBe(200);
      token = next.json().refresh_token;
    }
  });
});

describe("the mobile app over Tailscale: its token at the API", () => {
  it.each([false, true])("answers 403 on every other route, before a body is read or a handler runs (remote.full %s)", async (full) => {
    const r = await appRig({ full });
    expect(API_ROUTES.map((route) => route.id).sort()).toEqual([...Object.keys(APP_READS), ...APP_ANSWERS, ...APP_PHONE, ...CLOSED_TO_APP, ...OPEN_ROUTES].sort());
    const { access } = await r.granted();
    const wider = await r.stored(ORIGIN, [APP], API, ["read", "answer"]);
    const everything = async () => [await r.state(), await readFile(r.file, "utf8"), await readFile(join(r.dir, "identity", "sessions.json"), "utf8"), [...r.seen], [...r.started], await r.inbox.store.list()];
    const before = await everything();
    for (const route of API_ROUTES.filter((x) => CLOSED_TO_APP.includes(x.id) || APP_ANSWERS.includes(x.id))) {
      const { path, method } = callFor(route);
      for (const token of APP_ANSWERS.includes(route.id) ? [access] : [access, wider]) {
        // A body no route takes: reading it would answer 400.
        const answer = await r.call(path, { method, headers: r.bearer(token), ...(method === "POST" ? { raw: "{" } : {}) });
        expect([answer.status, answer.json()], route.id).toEqual([403, NOT_FOR_APP]);
      }
    }
    for (const [method, path] of [["POST", "/api/v1/now"], ["POST", "/api/v1/meta"], ["GET", "/api/v1/nope"], ["GET", "/api/v1/now/"], ["GET", "/api/v1/sessions/x/screen/y"], ["DELETE", "/api/v1/now"]] as const) {
      expect((await r.call(path, { method, headers: r.bearer(access) })).status, `${method} ${path}`).toBe(403);
    }
    await r.identity.clients.idle();
    expect(await everything()).toEqual(before);
    // The open five answer as they do with no token.
    for (const route of API_ROUTES.filter((x) => OPEN_ROUTES.includes(x.id))) {
      const { path, method, body } = callFor(route);
      const [with_, without] = [await r.call(path, { method, body, headers: r.bearer(access) }), await r.call(path, { method, body })];
      expect(with_.status, route.id).toBe(without.status);
      if (route.id !== "postSignInOptions") expect(with_.body, route.id).toBe(without.body);
    }
  });

  it("counts the same under /api", async () => {
    const r = await appRig();
    const { access } = await r.granted();
    expect((await r.read("/api/sessions", access)).status).toBe(200);
    expect((await r.read("/api/events", access)).json()).toEqual(NOT_FOR_APP);
    expect((await r.call("/api/away", { raw: "{", headers: r.bearer(access) })).status).toBe(403);
  });

  it("answers 401 to every other token, and with a store that cannot be read", async () => {
    const r = await appRig({ full: true });
    const mcp = await r.stored(ORIGIN, ["http://127.0.0.1:4567/callback"], r.resource);
    for (const route of API_ROUTES.filter((x) => !OPEN_ROUTES.includes(x.id))) {
      const { path, method, body } = callFor(route);
      const answer = await r.call(path, { method, body, headers: r.bearer(mcp) });
      expect([answer.status, answer.json()], route.id).toEqual([401, SIGN_IN_FIRST]);
    }
    const local = `http://localhost:${r.local.port}`;
    const { id, access, refresh } = await r.granted();
    expect((await r.read("/api/v1/now", access)).status).toBe(200);
    for (const token of [await r.stored(local, ["http://127.0.0.1:4567/callback"], `${local}/mcp`), await r.stored(local, [APP], `${local}/api/v1`), "fake-test-token".padEnd(43, "x"), refresh, ""]) {
      expect((await r.read("/api/v1/now", token)).json(), token.slice(0, 15)).toEqual(SIGN_IN_FIRST);
    }
    for (const path of [`/api/v1/now?access_token=${access}`, `/api/v1/now?token=${access}`]) expect((await r.read(path)).status).toBe(401);
    for (const header of [access, `Basic ${access}`, `Bearer ${access} x`]) expect((await r.read("/api/v1/now", undefined, { Authorization: header })).status).toBe(401);
    // The localhost page takes none.
    expect((await r.call("/api/v1/now", { port: r.local.port, headers: r.bearer(access) })).status).toBe(401);
    const kept = await readFile(r.file, "utf8");
    await writeFile(r.file, "{");
    expect((await r.read("/api/v1/now", access)).json()).toEqual(SIGN_IN_FIRST);
    expect((await r.read("/api/v1/now", r.session)).status).toBe(200);
    await writeFile(r.file, kept);
    r.clock.advance(60 * 60_000 - 1);
    expect((await r.read("/api/v1/now", access)).status).toBe(200);
    r.clock.advance(1);
    expect((await r.read("/api/v1/now", access)).status).toBe(401);
    const next = (await r.refresh(id, refresh)).json();
    expect((await r.read("/api/v1/now", next.access_token)).status).toBe(200);
    expect((await r.post("/oauth/revoke", { client_id: id, token: next.refresh_token })).status).toBe(200);
    expect((await r.read("/api/v1/now", next.access_token)).status).toBe(401);
  });

  it("passes the listener's own checks first, as every request does", async () => {
    const r = await appRig();
    const { access } = await r.granted();
    for (const [headers, status] of [[{ "Tailscale-User-Login": "someone@else.com" }, 403], [{ "X-Forwarded-For": undefined }, 403], [{ Host: "evil.example:8443" }, 421], [{ "X-Klyro": undefined }, 403], [{ Origin: "https://evil.example" }, 403], [{ Origin: "null" }, 403]] as const) {
      const [with_, without] = [await r.read("/api/v1/now", access, headers), await r.read("/api/v1/now", undefined, headers)];
      expect([with_.status, with_.body], JSON.stringify(headers)).toEqual([status, without.body]);
    }
    expect((await r.read("/api/v1/now", access, { Origin: ORIGIN })).status).toBe(200);
    // Another of the owner's devices, or this one after its address changed.
    expect((await r.read("/api/v1/now", access, { "X-Forwarded-For": "100.64.0.10" })).status).toBe(200);
  });

  it("signs nobody in: not at /mcp, in the web terminal, on GET /identity or on the approval page's routes", async () => {
    const r = await appRig({ full: true });
    const { id, access } = await r.granted();
    const mcp = (token: string) => r.send("/mcp", "application/json", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), { headers: { Accept: "application/json, text/event-stream", ...r.bearer(token) } });
    const [own, foreign] = [await mcp(access), await mcp("fake-test-token".padEnd(43, "x"))];
    expect([own.status, own.body, own.headers["www-authenticate"]]).toEqual([401, foreign.body, foreign.headers["www-authenticate"]]);
    expect((await r.read("/api/v1/identity", access)).json()).toMatchObject({ signIn: true, signedIn: false });
    const query = r.appQuery(id);
    for (const [path, body] of [["request", { query }], ["challenge", { query }], ["answer", { query, approve: true }]] as const) expect((await r.call(`/api/v1/oauth/${path}`, { body, headers: r.bearer(access) })).json(), path).toEqual(NOT_FOR_APP);
    const terminal = (token: string) =>
      new Promise<[number, string[]]>((resolve, reject) => {
        const headers = { Host: `${HOST}:8443`, "X-Forwarded-For": DEVICE, "Tailscale-User-Login": "owner@example.com", Origin: ORIGIN, ...r.bearer(token) };
        const ws = new WebSocket(`ws://127.0.0.1:${r.server.port}/api/v1/sessions/klyro-worker-x/terminal`, { headers });
        const messages: string[] = [];
        ws.on("message", (data) => messages.push(Buffer.from(data as Buffer).toString()));
        ws.on("open", () => ws.send(JSON.stringify({ cols: 80, rows: 24, token })));
        ws.on("close", (code) => resolve([code, messages]));
        ws.on("error", reject);
      });
    expect(await terminal(access)).toEqual([1008, [JSON.stringify({ error: "not signed in, or no such session" })]]);
  });

  it("ends with a revoke in the terminal, and with the passkey that approved it", async () => {
    const r = await appRig();
    const [one, two] = [await r.granted(), await r.granted()];
    for (const { access } of [one, two]) expect((await r.read("/api/v1/now", access)).status).toBe(200);
    // The reads above still write when each client was last seen; on the fake clock the second store would not wait for that lock.
    await r.identity.clients.idle();
    // What `klyro identity clients revoke` does (test/identity.test.ts), from another process.
    expect(await new IdentityStore(r.dir, r.clock).clients.remove(one.id)).toMatchObject({ id: one.id });
    expect((await r.read("/api/v1/now", one.access)).status).toBe(401);
    expect((await r.read("/api/v1/now", two.access)).status).toBe(200);
    await r.removeKey(r.first.id);
    expect((await r.read("/api/v1/now", two.access)).status).toBe(401);
  });

  it("changes nothing while sign-in is off, with a token, a wrong one or none", async () => {
    const r = await appRig();
    const { id, access, refresh } = await r.granted();
    await writeFile(r.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: false } }));
    r.clock.advance(5_000);
    const before = await readFile(r.file, "utf8");
    for (const [path, status] of [["/api/v1/now", 200], ["/api/v1/meta", 200], ["/api/v1/roles", 403], ["/api/v1/nope", 404]] as const) {
      const answers = [];
      for (const token of [access, "fake-test-token", undefined]) answers.push(await r.read(path, token));
      expect(answers.map((a) => a.status), path).toEqual([status, status, status]);
      expect(new Set(answers.map((a) => a.body)).size, path).toBe(1);
      expect(answers[0]?.body, path).not.toContain("access token");
    }
    expect((await r.register({ redirect_uris: [APP] })).status).toBe(404);
    expect((await r.refresh(id, refresh)).status).toBe(404);
    await r.identity.clients.idle();
    expect(await readFile(r.file, "utf8")).toBe(before);
  });

  it("writes when it was last seen, at most once a minute, and waits for no lock", async () => {
    const r = await appRig();
    const { id, access } = await r.granted();
    const start = r.clock.now();
    const times = [];
    for (const wait of [0, 59_999, 1]) {
      r.clock.advance(wait);
      expect((await r.read("/api/v1/now", access)).status).toBe(200);
      times.push((await r.seenAt())[0]);
    }
    expect(times).toEqual([start, start, start + 60_000].map((at) => new Date(at).toISOString()));
    // Keeps the store's lock until it is let go.
    const client = await r.identity.clients.find(id, ORIGIN);
    if (client === undefined) throw new Error("no such client");
    let release = () => {};
    const released = new Promise<boolean>((resolve) => (release = () => resolve(true)));
    let held = () => {};
    const holding = new Promise<void>((resolve) => (held = resolve));
    const done = r.identity.clients.confirm(client, { credentialId: r.first.id, registered: () => (held(), released) });
    await holding;
    r.clock.advance(60_000);
    for (let i = 0; i < 3; i++) expect((await r.read("/api/v1/now", access)).status).toBe(200);
    expect(JSON.parse(await readFile(r.file, "utf8")).clients[0].lastSeenAt).toBe(times[2]);
    release();
    await done;
    expect(await r.seenAt()).toEqual([new Date(r.clock.now()).toISOString()]);
  });
});

describe("a worker's request for a secret over Tailscale", () => {
  it("takes \"added\" from the page and from the app only once nothing is missing", async () => {
    let missing = ["the secret store has no value for openai"];
    const r = await appRig({ secretRequests: { missing: async () => missing, note: async () => "clean" } });
    const client = await r.identity.clients.register({ origin: ORIGIN, name: "Klyro", redirectUris: [APP] });
    if ("retryAfter" in client) throw new Error("no place for a client");
    await r.identity.clients.confirm(client, { credentialId: r.first.id, registered: async () => true, scopes: ["read", "answer"] });
    const tokens = await r.identity.clients.startFamily(client.id, ORIGIN, { family: "fake-family", resource: API, scopes: ["read", "answer"] });
    await addKey(r.identity, client.id, { device: new SoftDevice(), label: "Owner's phone" });
    const app = { ...r.bearer(tokens?.accessToken ?? ""), Origin: undefined };
    const page = r.bearer(await r.tokenOf(r.first));
    const options = [{ id: "added", label: "I added it", effect: "x", example: "x" }, { id: "decline", label: "Do not give it", effect: "x", example: "x" }];
    for (const [id, headers] of [["secret-request-1", app], ["secret-request-2", page]] as const) {
      missing = ["the secret store has no value for openai"];
      const { decision } = await r.inbox.post(sampleDecision({ id, track: "o/r#1", ticket: "o/r#2", secretRequest: { secret: "openai", host: "api.example.com" }, options, recommended: "decline" }), { secretRequest: true });
      const answer = () => r.call(`/api/v1/decisions/${id}/answer`, { body: { chosen: "added", note: "", digest: decision.digest }, headers });
      const refused = await answer();
      expect([refused.status, refused.body]).toEqual([409, expect.stringContaining("the secret store has no value for openai")]);
      expect((await r.inbox.store.get(id)).status).toBe("open");
      missing = [];
      expect((await answer()).status, id).toBe(200);
    }
  });
});

describe("the mobile app over Tailscale: answering decisions", () => {
  const NO_KEY = { error: "the app answers decisions here only with its own signing key: register it in Settings > Access on Klyro's Mac" };
  type App = { id: string; access: string; device: SoftDevice };
  type Options = { challenge: string; device?: { keyId: string; counter: number } };

  /** The page with two phones, and apps the store holds as approved. */
  async function answerRig(options: Parameters<typeof serve>[0] = {}) {
    const r = await appRig(options);
    /** An approved app with a token that holds `scopes`, and unless `key` is false a signing key. */
    const app = async (scopes: readonly ("read" | "answer")[] = ["read", "answer"], key = true): Promise<App> => {
      const client = await r.identity.clients.register({ origin: ORIGIN, name: "Klyro", redirectUris: [APP] });
      if ("retryAfter" in client) throw new Error("no place for a client");
      await r.identity.clients.confirm(client, { credentialId: r.first.id, registered: async () => true, scopes });
      const tokens = await r.identity.clients.startFamily(client.id, ORIGIN, { family: `fake-family-${client.id}`, resource: API, scopes });
      const device = new SoftDevice();
      if (key) await addKey(r.identity, client.id, { device, label: "Owner's phone" });
      return { id: client.id, access: tokens?.accessToken ?? "", device };
    };
    /** A request as the app sends it: with its token and no Origin. */
    const post = (from: App, path: string, body: unknown, headers: Record<string, string | undefined> = {}) => r.call(`/api/v1${path}`, { body, headers: { ...r.bearer(from.access), Origin: undefined, ...headers } });
    const signed = ({ device }: App, { challenge }: Options, counter: number) => ({ kind: "device", keyId: device.id, counter, signature: device.sign({ origin: ORIGIN, challenge, counter }) });
    const decision = async (id: string, more: Record<string, unknown> = {}) => (await r.inbox.post(sampleDecision({ id, ...more }))).decision;
    const trust = async (id: string) => (await r.inbox.post(sampleTrustDecision({ id }), { clerk: true })).decision;
    const challenge = async (from: App, id: string): Promise<Options> => {
      const issued = await post(from, `/decisions/${id}/challenge`, { chosen: "disk", note: "" });
      expect(issued.status, issued.body).toBe(200);
      return issued.json();
    };
    const body = async (id: string, assertion?: unknown) => ({ chosen: "disk", note: "", digest: (await r.inbox.store.get(id)).digest, ...(assertion !== undefined ? { assertion } : {}) });
    const statusOf = async (id: string) => (await r.inbox.store.get(id)).status;
    const lines = async () => (await r.activity.read(1_000)).reverse().map(({ at: _at, ...rest }) => rest);
    const requireSignature = (on: boolean) => new TrackRegistry(join(r.dir, "tracks.json")).setSwitch(parseTicketRef("o/r#1"), "requireSignature", String(on));
    const damageKeys = () => writeFile(r.identity.appKeys.file, "{");
    /** The five routes, each with a body it takes. */
    const five = async (): Promise<Array<[string, unknown]>> => {
      const entries = [{ id: "trust-a", digest: (await r.inbox.store.get("trust-a")).digest }];
      return [
        ["/decisions/cache/challenge", { chosen: "disk", note: "" }],
        ["/decisions/cache/answer", await body("cache")],
        ["/decision-batch/challenge", { entries, chosen: "trust" }],
        ["/decision-batch/answer", { entries, chosen: "trust", assertion: {} }],
        ["/decisions/cache/withdraw", { reason: "not needed" }],
      ];
    };
    /** Sends an app's request up to the middle of its body, once the first checks passed; `finish` sends the rest. */
    const halfSent = async (from: App, path: string, sent: unknown) => {
      const keys = vi.spyOn(r.identity.appKeys, "list");
      const text = JSON.stringify(sent);
      const headers = { Host: `${HOST}:8443`, "X-Forwarded-For": DEVICE, "Tailscale-User-Login": "owner@example.com", "X-Klyro": "1", "Content-Type": "application/json", "Content-Length": String(text.length), ...r.bearer(from.access) };
      let req!: ReturnType<typeof request>;
      const answer = new Promise<{ status: number; body: string }>((resolve, reject) => {
        req = request({ host: "127.0.0.1", port: r.server.port, path: `/api/v1${path}`, method: "POST", headers }, (res) => {
          let got = "";
          res.on("data", (c) => (got += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: got }));
        });
        req.on("error", reject);
      });
      req.write(text.slice(0, 10));
      await vi.waitFor(() => expect(keys).toHaveBeenCalled());
      await Promise.all(keys.mock.results.map((result) => result.value as Promise<unknown>));
      await r.identity.clients.idle();
      keys.mockRestore();
      return { finish: () => (req.end(text.slice(10)), answer) };
    };
    return { ...r, app, post, signed, decision, trust, challenge, body, statusOf, lines, requireSignature, damageKeys, five, halfSent };
  }

  it("signs in for read answer with the page's passkey, and signs an answer once its key is registered, after a refresh too", async () => {
    const r = await answerRig();
    const { id, access, refresh, scope } = await r.granted({ scope: "read answer" });
    expect(scope).toBe("read answer");
    const app: App = { id, access, device: new SoftDevice() };
    for (const decision of ["deploy", "again"]) await r.decision(decision, { askFirst: "production" });
    const early = await r.post(app, "/decisions/deploy/challenge", { chosen: "disk", note: "" });
    expect([early.status, early.json()]).toEqual([403, NO_KEY]);
    await addKey(r.identity, id, { device: app.device });
    const answer = async (from: App, decision: string, counter: number) => r.post(from, `/decisions/${decision}/answer`, await r.body(decision, r.signed(from, await r.challenge(from, decision), counter)));
    const first = await answer(app, "deploy", 2);
    expect([first.status, first.json().settled], first.body).toEqual([200, true]);
    const next = (await r.refresh(id, refresh)).json();
    expect(next.scope).toBe("read answer");
    const second = await answer({ ...app, access: next.access_token }, "again", 3);
    expect([second.status, second.json().settled], second.body).toEqual([200, true]);
  });

  it.each([false, true])("signs an answer and a trust batch with its own key and no Origin (remote.full %s)", async (full) => {
    const r = await answerRig({ full });
    const app = await r.app();
    await r.decision("deploy", { askFirst: "production" });
    const options = await r.challenge(app, "deploy");
    expect(options.device).toEqual({ keyId: app.device.id, counter: 1 });
    const done = await r.post(app, "/decisions/deploy/answer", await r.body("deploy", r.signed(app, options, 2)));
    expect([done.status, done.json().settled, done.json().decision.answer.by], done.body).toEqual([200, true, "remote"]);
    const entries = [];
    for (const id of ["trust-a", "trust-b"]) entries.push({ id, digest: (await r.trust(id)).digest });
    const batch = (await r.post(app, "/decision-batch/challenge", { entries, chosen: "trust" })).json() as Options;
    // The counter the answer before used.
    expect(batch.device).toEqual({ keyId: app.device.id, counter: 2 });
    const all = await r.post(app, "/decision-batch/answer", { entries, chosen: "trust", assertion: r.signed(app, batch, 3) });
    expect([all.status, all.json().decisions.map((d: { settled: boolean }) => d.settled)], all.body).toEqual([200, [true, true]]);
    const device = { client: "mobile", device: app.id };
    expect(await r.lines()).toEqual([
      { actor: device, signed: true, action: "postDecisionAnswer", subject: "deploy", ok: true },
      { actor: device, signed: true, action: "postDecisionBatchAnswer", subject: "trust-a trust-b", ok: true },
    ]);
  });

  it.each([false, true])("signs a merge question while the Mac has a passkey and the page has none (remote.full %s)", async (full) => {
    const r = await answerRig({ full });
    const app = await r.app();
    await r.registerLocal();
    for (const key of [r.first, r.second]) await r.remoteKeys.remove(key.id);
    await r.requireSignature(false);
    await r.decision("merge-x", { askFirst: "merge" });
    expect((await r.post(app, "/decisions/merge-x/answer", await r.body("merge-x"))).json().error).toContain("sign the answer in the app");
    const options = await r.challenge(app, "merge-x");
    const done = await r.post(app, "/decisions/merge-x/answer", await r.body("merge-x", r.signed(app, options, 2)));
    expect([done.status, done.json().settled], done.body).toEqual([200, true]);
  });

  it("answers what needs no signature without one, and withdraws only what a browser may", async () => {
    const r = await answerRig();
    const app = await r.app();
    for (const id of ["cache", "other"]) await r.decision(id);
    await r.decision("deploy", { askFirst: "production" });
    await r.trust("trust-a");
    expect((await r.post(app, "/decisions/cache/answer", await r.body("cache"))).status).toBe(200);
    const gone = await r.post(app, "/decisions/other/withdraw", { reason: "not needed" });
    expect(gone.status, gone.body).toBe(200);
    for (const id of ["deploy", "trust-a"]) {
      const [own, browser] = [await r.post(app, `/decisions/${id}/withdraw`, { reason: "x" }), await r.call(`/api/v1/decisions/${id}/withdraw`, { body: { reason: "x" }, headers: r.bearer(r.session) })];
      expect([own.status, own.body], id).toEqual([403, browser.body]);
    }
    expect([await r.statusOf("cache"), await r.statusOf("other"), await r.statusOf("deploy"), await r.statusOf("trust-a")]).toEqual(["answered", "withdrawn", "open", "open"]);
    const line = (action: string, subject: string) => ({ actor: { client: "mobile", device: app.id }, signed: false, action, subject, ok: true });
    expect(await r.lines()).toEqual([line("postDecisionAnswer", "cache"), line("postDecisionWithdraw", "other")]);
  });

  it("opens none of the five without the scope, or without a key, before a body is read", async () => {
    const r = await answerRig();
    await r.decision("cache");
    await r.trust("trust-a");
    const [reader, keyless] = [await r.app(["read"]), await r.app(["read", "answer"], false)];
    for (const [path, body] of await r.five()) {
      const refused = await r.post(reader, path, body);
      expect([refused.status, refused.json()], path).toEqual([403, NOT_FOR_APP]);
      const without = await r.post(keyless, path, body);
      expect([without.status, without.json()], path).toEqual([403, NO_KEY]);
      const torn = await r.call(`/api/v1${path}`, { raw: "{", headers: { ...r.bearer(keyless.access), Origin: undefined } });
      expect([torn.status, torn.json()], path).toEqual([403, NO_KEY]);
    }
    expect([await r.statusOf("cache"), await r.statusOf("trust-a"), await r.lines()]).toEqual(["open", "open", []]);
  });

  it("refuses another client's key, a passkey, a used counter, another page's Origin and no X-Klyro", async () => {
    const r = await answerRig();
    const [app, other] = [await r.app(), await r.app()];
    await r.decision("deploy", { askFirst: "production" });
    await r.decision("later", { askFirst: "production" });
    await r.decision("cache");
    const answer = async (id: string, assertion: unknown, headers = {}) => (await r.post(app, `/decisions/${id}/answer`, await r.body(id, assertion), headers)).status;
    const options = await r.challenge(app, "deploy");
    expect(await answer("deploy", r.signed(other, options, 2))).toBe(403);
    // Over the page's own challenge, with a passkey that signs there for a browser.
    const browser = await r.call("/api/v1/decisions/deploy/challenge", { body: { chosen: "disk", note: "" }, headers: r.bearer(r.session) });
    expect(browser.json()).not.toHaveProperty("device");
    expect(await answer("deploy", r.second.sign(browser.json()))).toBe(403);
    for (const headers of [{ Origin: "https://evil.example" }, { Origin: "null" }, { "X-Klyro": undefined }]) expect((await r.post(app, "/decisions/cache/answer", await r.body("cache"), headers)).status, JSON.stringify(headers)).toBe(403);
    expect((await r.post(app, "/decisions/cache/answer", await r.body("cache"), { "Content-Type": "text/plain" })).status).toBe(415);
    expect(await r.lines()).toEqual([]);
    expect(await answer("deploy", r.signed(app, options, 2), { Origin: ORIGIN })).toBe(200);
    expect(await answer("later", r.signed(app, await r.challenge(app, "later"), 2))).toBe(403);
    expect([await r.statusOf("later"), await r.statusOf("cache")]).toEqual(["open", "open"]);
    expect(await r.lines()).toHaveLength(1);
  });

  it("knows a client by its token alone: not by a body, a query or another's challenge", async () => {
    const r = await answerRig();
    const [a, b] = [await r.app(), await r.app()];
    await r.decision("deploy", { askFirst: "production" });
    const issued = await r.challenge(a, "deploy");
    const own = r.signed(b, issued, 2);
    expect((await r.post(b, "/decisions/deploy/answer", await r.body("deploy", own))).status).toBe(403);
    expect((await r.post(b, `/decisions/deploy/answer?client=${a.id}`, await r.body("deploy", own))).status).toBe(403);
    expect((await r.post(b, "/decisions/deploy/answer", { ...(await r.body("deploy", own)), client: a.id })).status).toBe(400);
    expect((await r.post(b, `/decisions/deploy/challenge?client=${a.id}`, { chosen: "disk", note: "" })).json().device.keyId).toBe(b.device.id);
    expect(await r.statusOf("deploy")).toBe("open");
    const done = await r.post(a, `/decisions/deploy/answer?client=${b.id}`, await r.body("deploy", r.signed(a, issued, 2)));
    expect(done.status, done.body).toBe(200);
    expect((await r.lines()).map((l) => l.actor.device)).toEqual([a.id]);
  });

  it.each([
    ["answer", "a revoked client", 401],
    ["withdraw", "a revoked client", 401],
    ["answer", "a removed key", 403],
    ["withdraw", "a removed key", 403],
    ["answer", "a damaged keys file", 500],
    ["withdraw", "a damaged keys file", 500],
  ])("asks again once the body of an unsigned %s is read: %s answers %i", async (route, what, status) => {
    const r = await answerRig();
    const app = await r.app();
    await r.decision("cache");
    const sending = await r.halfSent(app, `/decisions/cache/${route}`, route === "answer" ? await r.body("cache") : { reason: "not needed" });
    if (what === "a revoked client") await new IdentityStore(r.dir, r.clock).clients.remove(app.id);
    else if (what === "a removed key") await new IdentityStore(r.dir, r.clock).appKeys.remove(app.device.id);
    else await r.damageKeys();
    const answer = await sending.finish();
    expect(answer.status, answer.body).toBe(status);
    expect(answer.body).not.toContain(r.dir);
    expect([await r.statusOf("cache"), await r.lines()]).toEqual(["open", []]);
  });

  it("changes nothing for a browser's session and for the open routes", async () => {
    const r = await answerRig();
    const app = await r.app();
    await r.decision("deploy", { askFirst: "production" });
    await r.decision("cache");
    const auth = r.bearer(r.session);
    const bare = await r.call("/api/v1/decisions/cache/answer", { body: await r.body("cache"), headers: { ...auth, Origin: undefined } });
    expect([bare.status, bare.json()]).toEqual([403, { error: "missing Origin" }]);
    const options = (await r.call("/api/v1/decisions/deploy/challenge", { body: { chosen: "disk", note: "" }, headers: auth })).json();
    expect((await r.call("/api/v1/decisions/deploy/answer", { body: await r.body("deploy", r.signed(app, options, 2)), headers: auth })).status).toBe(403);
    const open = await r.post(app, "/signin/options", {});
    expect([open.status, open.json()]).toEqual([403, { error: "missing Origin" }]);
    expect([await r.statusOf("deploy"), await r.statusOf("cache")]).toEqual(["open", "open"]);
  });

  it("is a request like any without a token while sign-in is off", async () => {
    const r = await answerRig();
    const app = await r.app();
    await r.decision("cache");
    await r.decision("deploy", { askFirst: "production" });
    await r.trust("trust-a");
    await writeFile(r.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: false } }));
    r.clock.advance(5_000);
    for (const [path, body] of await r.five()) expect((await r.post(app, path, body)).json(), path).toEqual({ error: "missing Origin" });
    const asked = await r.post(app, "/decisions/deploy/challenge", { chosen: "disk", note: "" }, { Origin: ORIGIN });
    expect(asked.json()).not.toHaveProperty("device");
    expect((await r.post(app, "/decisions/deploy/answer", await r.body("deploy", r.signed(app, asked.json(), 2)), { Origin: ORIGIN })).status).toBe(403);
    expect((await r.post(app, "/decisions/cache/answer", await r.body("cache"), { Origin: ORIGIN })).status).toBe(200);
    expect(await r.statusOf("deploy")).toBe("open");
    expect(await r.lines()).toEqual([{ actor: { client: "remote-browser", device: null }, signed: false, action: "postDecisionAnswer", subject: "cache", ok: true }]);
  });

  it("answers 401 on the localhost page, and here once the client is revoked or its key removed in the terminal", async () => {
    const r = await answerRig();
    const [one, two] = [await r.app(), await r.app()];
    await r.decision("cache");
    await r.trust("trust-a");
    const port = r.local.port;
    for (const [path, body] of await r.five()) expect((await r.call(`/api/v1${path}`, { port, body, headers: r.bearer(one.access) })).status, path).toBe(401);
    await new IdentityStore(r.dir, r.clock).clients.remove(one.id);
    expect((await removeKey({ remoteKeys: r.remoteKeys, identity: r.identity }, two.device.id, () => {})).complete).toBe(true);
    for (const app of [one, two]) for (const [path, body] of await r.five()) expect((await r.post(app, path, body)).status, path).toBe(401);
    expect(await r.statusOf("cache")).toBe("open");
  });

  it("says in GET /decisions whether the client could answer now, always with the list", async () => {
    const r = await answerRig();
    const [app, reader, keyless] = [await r.app(), await r.app(["read"]), await r.app(["read", "answer"], false)];
    await r.decision("cache");
    const list = async (token: string) => {
      const answer = await r.read("/api/v1/decisions", token);
      expect(answer.status, answer.body).toBe(200);
      const { passkey, ...rest } = answer.json();
      expect(rest.decisions).toHaveLength(1);
      return { passkey, rest };
    };
    const browser = await list(r.session);
    expect(browser.passkey).toBe(true);
    for (const [from, passkey] of [[app, true], [reader, false], [keyless, false]] as const) expect(await list(from.access)).toEqual({ passkey, rest: browser.rest });
    await r.damageKeys();
    expect(await list(app.access)).toEqual({ passkey: false, rest: browser.rest });
  });

  it("answers 500 with no path to the five while the keys file is damaged, and changes nothing", async () => {
    const r = await answerRig();
    const app = await r.app();
    await r.decision("cache");
    await r.trust("trust-a");
    const requests = await r.five();
    await r.damageKeys();
    for (const [path, body] of requests) {
      const failed = await r.post(app, path, body);
      expect(failed.status, path).toBe(500);
      expect(failed.body, path).not.toContain(r.dir);
      expect(failed.body, path).not.toContain("device-keys");
    }
    expect(r.remoteLog.join("\n")).not.toContain(app.access);
    expect([await r.statusOf("cache"), await r.statusOf("trust-a"), await r.lines()]).toEqual(["open", "open", []]);
  });

  it("shows its lines in the Activity view under the key's label, and by the bare id once the key is gone or unread", async () => {
    const r = await answerRig({ full: true });
    const app = await r.app();
    await r.decision("cache");
    expect((await r.post(app, "/decisions/cache/answer", await r.body("cache"))).status).toBe(200);
    const devices = async () => {
      const answer = (await r.read("/api/v1/admin/activity", r.session)).json();
      expect(answer.entries).toMatchObject([{ client: "mobile", device: app.id }]);
      return answer.devices;
    };
    expect(await devices()).toEqual([{ id: app.id, label: "Owner's phone" }]);
    const kept = await readFile(r.identity.appKeys.file, "utf8");
    await r.damageKeys();
    expect(await devices()).toEqual([{ id: app.id }]);
    await writeFile(r.identity.appKeys.file, kept);
    await r.identity.appKeys.remove(app.device.id);
    expect(await devices()).toEqual([{ id: app.id }]);
  });
});

describe("the mobile app over Tailscale: its phone for push notifications", () => {
  const ADD = "/api/v1/push/phone";
  const REMOVE = `${ADD}/remove`;
  const TOKEN = "fake-test-token";
  const IOS = { platform: "ios", token: "ab".repeat(32), environment: "production" };
  const ANDROID = { platform: "android", token: `${TOKEN}:android` };
  /** Each route with a body it takes. */
  const BOTH = [[ADD, IOS], [REMOVE, {}]] as const;

  async function phoneRig(options: Parameters<typeof serve>[0] = {}) {
    const r = await appRig(options);
    const app = await r.granted();
    const { file } = r.identity.phones;
    const text = () => readFile(file, "utf8").catch(() => "none");
    const phones = async () => (JSON.parse(await text()).phones as Array<Record<string, string>>).map(({ client, platform, token }) => [client, platform, token]);
    /** As the app sends it: with no Origin. */
    const send = (path: string, body: unknown, token: string | undefined = app.access, headers: Record<string, string | undefined> = {}) =>
      r.call(path, { body, headers: { Origin: undefined, ...(token !== "" ? r.bearer(token) : {}), ...headers } });
    return { ...r, app, file, text, phones, send };
  }

  it.each([false, true])("registers an address in place of the one before, and removes it, twice too, with read alone and no signing key (remote.full %s)", async (full) => {
    const r = await phoneRig({ full });
    const sent = [];
    for (const body of [IOS, ANDROID]) {
      sent.push(await r.send(ADD, body));
      expect(await r.phones()).toEqual([[r.app.id, body.platform, body.token]]);
    }
    for (let i = 0; i < 2; i++) sent.push(await r.send(REMOVE, {}));
    expect(sent.map((answer) => [answer.status, answer.json()])).toEqual([true, true, false, false].map((registered) => [200, { registered }]));
    expect(await r.phones()).toEqual([]);
  });

  it("refuses whoever is not the app, and writes nothing", async () => {
    const r = await phoneRig();
    const mcp = await r.stored(ORIGIN, ["http://127.0.0.1:4567/callback"], r.resource);
    const port = r.local.port as number;
    // Signed in on the localhost page, so that the answer there is the route table's.
    const [device] = await r.identity.devices();
    const { token: onLocalhost } = await r.identity.startSession(device?.id ?? "", `http://localhost:${port}`);
    for (const [path, body] of BOTH) {
      expect((await r.send(path, body, "")).status).toBe(401);
      expect((await r.send(path, body, mcp)).status).toBe(401);
      // The page's own Origin, so the answer is the handler's.
      const browser = await r.send(path, body, r.session, { Origin: ORIGIN });
      expect([browser.status, browser.json().error]).toEqual([403, expect.stringContaining("only the Klyro app")]);
      expect((await r.send(path, body, r.app.access, { Origin: "https://evil.example" })).status).toBe(403);
      expect((await r.send(path, body, r.app.access, { "X-Klyro": undefined })).status).toBe(403);
      const local = await r.call(path, { port, body, headers: r.bearer(onLocalhost) });
      expect(local.status).toBe(404);
    }
    r.clock.advance(60 * 60_000);
    for (const [path, body] of BOTH) expect((await r.send(path, body)).status).toBe(401);
    expect(await r.text()).toBe("none");
  });

  it("refuses every request while sign-in is off, the app's too", async () => {
    const r = await phoneRig();
    await writeFile(r.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: false } }));
    r.clock.advance(5_000);
    for (const [path, body] of BOTH) {
      for (const token of [r.app.access, ""]) {
        const answer = await r.send(path, body, token, { Origin: ORIGIN });
        expect([answer.status, answer.json().error]).toEqual([403, expect.stringContaining("only the Klyro app")]);
      }
    }
    expect(await r.text()).toBe("none");
  });

  it("answers a body that breaks a rule with one text that repeats nothing of it", async () => {
    const r = await phoneRig();
    const bodies: Array<[string, unknown]> = [
      [ADD, { ...IOS, client: r.app.id }],
      [ADD, { ...ANDROID, [`${TOKEN}-field`]: 1 }],
      [ADD, { ...ANDROID, environment: "sandbox" }],
      [ADD, { platform: "ios", token: IOS.token }],
      [ADD, { ...IOS, token: IOS.token.toUpperCase() }],
      [ADD, { ...IOS, token: `${IOS.token}a` }],
      [ADD, { ...IOS, token: "ab".repeat(31) }],
      [ADD, { ...IOS, token: "ab".repeat(101) }],
      [ADD, { platform: "android", token: `${TOKEN}/` }],
      [ADD, { platform: "android", token: "" }],
      [ADD, { platform: "android", token: "a".repeat(4097) }],
      [REMOVE, { [TOKEN]: 1 }],
      [REMOVE, { client: r.app.id }],
    ];
    for (const [path, body] of bodies) {
      const answer = await r.send(path, body);
      expect([answer.status, answer.json()], JSON.stringify(body).slice(0, 80)).toEqual([400, { error: "the body is not what this address takes; nothing was changed" }]);
    }
    expect(await r.text()).toBe("none");
  });

  it("changes the caller's own record alone, and keeps the bytes for the same address", async () => {
    const r = await phoneRig();
    await r.send(ADD, IOS);
    const before = await r.text();
    r.clock.advance(1000);
    expect((await r.send(ADD, IOS)).status).toBe(200);
    expect(await r.text()).toBe(before);
    const other = await r.granted();
    await r.send(ADD, ANDROID, other.access);
    expect(await r.phones()).toEqual([[r.app.id, "ios", IOS.token], [other.id, "android", ANDROID.token]]);
    await r.send(REMOVE, {}, other.access);
    expect(await r.text()).toBe(before);
  });

  it("registers nothing for an app revoked, or signed in anew, after its token was checked for the second time", async () => {
    for (const what of ["revoked", "signed in anew"]) {
      const r = await phoneRig();
      r.clock.standStill();
      const release = await hold(r.file);
      const asked = r.clock.sleeps.length;
      const answer = r.send(ADD, IOS);
      // It waits for the store's lock, which comes after both checks.
      await vi.waitFor(() => expect(r.clock.sleeps.length).toBeGreaterThan(asked));
      if (what === "revoked") await r.identity.clients.removeExactly(r.app.id);
      else await r.identity.clients.startFamily(r.app.id, ORIGIN, { family: "fake-test-family-new", resource: API, scopes: ["read"] });
      await release();
      expect((await answer).status, what).toBe(403);
      expect(await r.text()).toBe("none");
    }
  });

  it.each(["damaged", "held", "not writable"])("answers 500 with a fixed text while the file is %s, and changes nothing", async (how) => {
    const r = await phoneRig();
    await r.send(ADD, ANDROID);
    if (how === "damaged") await writeFile(r.file, `{${TOKEN}`);
    if (how === "held") await hold(r.file);
    if (how === "not writable") disk.full = true;
    const before = await r.text();
    const logged = r.remoteLog.length;
    for (const [path, body] of BOTH) {
      const answer = await r.send(path, body);
      expect([answer.status, answer.json()]).toEqual([500, { error: "the phone could not be saved or removed, so nothing was changed; Klyro's log has the reason" }]);
    }
    expect(await r.text()).toBe(before);
    const lines = r.remoteLog.slice(logged);
    expect(lines).toHaveLength(2);
    if (how === "damaged") expect(lines[0]).toContain("move the file away");
    expect(lines.join()).not.toMatch(new RegExp(`${TOKEN}|identity reset`));
  });

  it("shows the owner the platform and the time while it counts, and the push token nowhere", async () => {
    const r = await phoneRig({ full: true });
    await r.send(ADD, ANDROID);
    const devices = async () => r.read("/api/v1/admin/devices", r.session);
    const pushOf = async () => ((await devices()).json().clients as Array<{ id: string; push?: unknown }>).find((c) => c.id === r.app.id)?.push;
    expect(await pushOf()).toEqual({ platform: "android", registeredAt: expect.any(String) });
    const shown = [await devices(), await r.read("/api/v1/now", r.session), await r.read("/api/v1/settings", r.session), await r.read("/api/v1/admin/activity", r.session)];
    for (const answer of shown) expect([answer.status, answer.body.includes(TOKEN)]).toEqual([200, false]);
    const log = await readFile(join(r.dir, "activity-log.jsonl"), "utf8");
    const line = log.trim().split("\n").map((l) => JSON.parse(l)).find((l) => l.action === "postPushPhone");
    expect(line).toMatchObject({ actor: { client: "mobile", device: r.app.id }, ok: true });
    expect(line).not.toHaveProperty("subject");
    expect([log, ...r.remoteLog].join()).not.toContain(TOKEN);
    await writeFile(r.file, "{");
    expect([(await devices()).status, await pushOf()]).toEqual([200, undefined]);
    await r.identity.phones.clear();
    await r.send(ADD, ANDROID);
    await r.identity.clients.revoke(r.app.id, ORIGIN, r.app.refresh);
    expect(await pushOf()).toBeUndefined();
  });
});

describe("GET /meta over Tailscale", () => {
  it.each([false, true])("answers the versions to a signed-in browser only, and no other field (remote.full %s)", async (full) => {
    const r = await signInRig({ full });
    const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect((await r.call("/api/v1/meta")).status).toBe(401);
    const answer = await r.call("/api/v1/meta", { headers: r.bearer(await r.tokenOf(await r.registerPhone())) });
    expect([answer.status, answer.json()]).toEqual([200, { version, apiVersion: "1", oldestAppApi: "1" }]);
  });
});

describe("the signed-in devices over Tailscale", () => {
  const DEVICES = "/api/v1/admin/devices";

  it("lists them on a phone and revokes with the phone's own signature, never the Mac's", async () => {
    const r = await signInRig({ full: true });
    const { key, answer } = await r.register();
    expect(answer.status, answer.body).toBe(200);
    const token = await r.tokenOf(key);
    const auth = r.bearer(token);
    const mac = await r.registerLocal();
    const passkey = await r.passkeys.read();
    if (passkey === undefined) throw new Error("no passkey");
    const other = await r.identity.addDevice({ kind: "local-browser", label: "Safari", credentialId: passkey.id, publicKey: passkey.publicKey });
    await r.identity.startSession(other.id, `http://localhost:${r.local.port}`);

    const list = await r.call(DEVICES, { headers: auth });
    expect(list.status).toBe(200);
    expect(list.body).not.toContain(DEVICE);
    const rows = list.json().devices as Array<{ id: string; current: boolean; sessions: number }>;
    expect(rows.filter((d) => d.current)).toHaveLength(1);
    expect(rows.find((d) => d.id === other.id)).toMatchObject({ current: false, sessions: 1 });

    const action = { id: "device-revoke", device: other.id };
    const issued = async () => (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "admin", action } }, headers: auth })).json();
    for (const assertion of [undefined, mac.sign(await issued())]) {
      expect((await r.call(DEVICES, { body: { action, ...(assertion !== undefined ? { assertion } : {}) }, headers: auth })).status).toBe(403);
    }
    expect(await r.identity.devices()).toHaveLength(rows.length);
    const done = await r.call(DEVICES, { body: { action, assertion: key.sign(await issued()) }, headers: auth });
    expect(done.status, done.body).toBe(200);
    expect(done.json().devices.map((d: { id: string }) => d.id)).not.toContain(other.id);
    expect(await r.logged()).toContainEqual({ by: "remote", command: `the Access page: revoking device ${other.id.slice(0, 8)} (no CLI command)` });
  });

  it("lists the approved clients on a phone and revokes one of either page with the phone's own signature, never the Mac's", async () => {
    const r = await appRig({ full: true });
    const app = await r.granted({ scope: "read answer" });
    await r.stored(`http://localhost:${r.local.port}`, ["http://127.0.0.1:4567/callback"], `http://localhost:${r.local.port}/mcp`);
    const mac = await r.registerLocal();
    const auth = r.bearer(r.session);
    const list = await r.call(DEVICES, { headers: auth });
    expect(list.status, list.body).toBe(200);
    const clients = list.json().clients as Array<{ id: string; kind: string; page: string; scopes: string[] }>;
    expect(clients.map((c) => [c.kind, c.page, c.scopes])).toEqual([["app", "tailscale", ["read", "answer"]], ["mcp", "localhost", ["read"]]]);
    expect(clients[0]?.id).toBe(app.id);
    expect((await r.read("/api/v1/now", app.access)).status).toBe(200);
    await r.identity.clients.idle();

    for (const [i, { id }] of clients.entries()) {
      const action = { id: "client-revoke", client: id };
      const issued = async () => (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "admin", action } }, headers: auth })).json();
      const before = await readFile(r.file, "utf8");
      for (const assertion of [undefined, mac.sign(await issued())]) {
        expect((await r.call(DEVICES, { body: { action, ...(assertion !== undefined ? { assertion } : {}) }, headers: auth })).status).toBe(403);
      }
      expect(await readFile(r.file, "utf8")).toBe(before);
      const done = await r.call(DEVICES, { body: { action, assertion: r.second.sign(await issued()) }, headers: auth });
      expect(done.status, done.body).toBe(200);
      expect(done.json().clients.map((c: { id: string }) => c.id)).toEqual(clients.slice(i + 1).map((c) => c.id));
      expect((await r.logged()).at(-1)).toEqual({ by: "remote", command: `the Access page: revoking client ${id.slice(0, 8)} (klyro identity clients revoke)` });
    }
    expect((await r.read("/api/v1/now", app.access)).status).toBe(401);
    expect((await r.refresh(app.id, app.refresh)).status).not.toBe(200);
    expect((await r.call(DEVICES, { headers: auth })).json().devices).toHaveLength(list.json().devices.length);
  });

  it("confirms with the phone's own signature, never the Mac's, and refuses a phone that is new itself", async () => {
    const r = await signInRig({ full: true });
    const { key, answer } = await r.register();
    const auth = r.bearer(answer.json().token);
    const [phone] = await r.identity.devices();
    const mac = await r.registerLocal();
    const other = await r.identity.addDevice({ kind: "remote-browser", label: "tablet", credentialId: "fake-credential", publicKey: key.publicKey });
    const act = async (id: string, by?: SoftAuthenticator) => {
      const action = { id: "settle-notice", notice: `device:${id}` };
      const issued = (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "admin", action } }, headers: auth })).json();
      return r.call(DEVICES, { body: { action, ...(by !== undefined ? { assertion: by.sign(issued) } : {}) }, headers: auth });
    };
    const text = () => readFile(r.identity.notices.file, "utf8").catch(() => undefined);
    for (const by of [undefined, mac]) expect((await act(other.id, by)).status).toBe(403);
    expect(await text()).toBeUndefined();
    // Another device is confirmed, so this one may not speak for the owner.
    const known = JSON.stringify({ version: 1, settled: [`device:${other.id}`] });
    await writeFile(r.identity.notices.file, known);
    const refused = await act(phone?.id ?? "", key);
    expect([refused.status, refused.json().error]).toEqual([409, expect.stringContaining("this device is new itself")]);
    expect([await text(), await r.logged()]).toEqual([known, []]);
    // With none confirmed and no browser on the Mac, the first phone does.
    await rm(r.identity.notices.file);
    const done = await act(other.id, key);
    expect(done.status, done.body).toBe(200);
    expect(JSON.parse((await text()) ?? "").settled).toEqual([`device:${other.id}`, `device:${phone?.id}`]);
    expect(await r.logged()).toEqual([{ by: "remote", command: `the Inbox: confirming device ${other.id.slice(0, 8)} (no CLI command)` }]);
  });

  it.each([true, false])("lets a new browser on the Mac confirm itself while a phone is confirmed (remote.full %s)", async (full) => {
    const r = await signInRig({ full });
    await r.register();
    const [phone] = await r.identity.devices();
    await writeFile(r.identity.notices.file, JSON.stringify({ version: 1, settled: [`device:${phone?.id}`] }));
    const port = r.local.port;
    const mac = await r.registerLocal();
    const issued = (await r.call("/api/v1/signin/options", { port, body: {} })).json();
    const token = (await r.call("/api/v1/signin", { port, body: { assertion: mac.sign(issued), code: await r.identityCode() } })).json().token;
    const own = (await r.identity.devices()).find((d) => d.kind === "local-browser");
    const action = { id: "settle-notice", notice: `device:${own?.id}` };
    const challenge = (await r.call("/api/v1/admin/sign", { port, body: { action: { kind: "admin", action } }, headers: r.bearer(token) })).json();
    const done = await r.call(DEVICES, { port, body: { action, assertion: mac.sign(challenge) }, headers: r.bearer(token) });
    expect(done.status, done.body).toBe(200);
    expect(await r.identity.notices.open()).toEqual([]);
  });

  it("answers the app's token 401 once `klyro remote keys remove` removed its signing key", async () => {
    const r = await appRig({ full: true });
    const { id, access } = await r.granted();
    const key = await addKey(r.identity, id);
    expect((await r.read("/api/v1/now", access)).status).toBe(200);
    await r.identity.clients.idle();
    // Beside the key a passkey signs in as before, and its options do not name the key.
    expect(await r.tokenOf(r.first)).toEqual(expect.any(String));
    expect((await r.call("/api/v1/signin/options", { body: {} })).body).not.toContain(key.id);
    expect((await removeKey({ remoteKeys: r.remoteKeys, identity: r.identity }, key.id, () => {})).complete).toBe(true);
    expect((await r.read("/api/v1/now", access)).status).toBe(401);
  });

  it("tells a phone no path when the clients' file cannot be read", async () => {
    const r = await appRig({ full: true });
    const { id } = await r.granted();
    await r.registerLocal();
    const auth = r.bearer(r.session);
    const action = { id: "client-revoke", client: id };
    const issued = (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "admin", action } }, headers: auth })).json();
    await writeFile(r.file, "{");
    const list = await r.call(DEVICES, { headers: auth });
    expect([list.status, Object.keys(list.json())]).toEqual([200, ["devices", "keys"]]);
    const failed = await r.call(DEVICES, { body: { action, assertion: r.second.sign(issued) }, headers: auth });
    expect([failed.status, failed.json()]).toEqual([500, { error: "the OAuth clients could not be read, so nothing was revoked; Klyro's log has the reason" }]);
    expect(r.localLog.filter((l) => l.includes("the OAuth clients could not be read"))).toHaveLength(2);
    expect(await readFile(r.file, "utf8")).toBe("{");
    expect(await r.logged()).toEqual([]);
  });

  it("refuses both routes with remote.full off", async () => {
    const r = await signInRig({ full: false });
    const auth = r.bearer(await r.tokenOf((await r.register()).key));
    for (const init of [{}, { body: { action: { id: "sign-out-everywhere" } } }, { body: { action: { id: "settle-notice", notice: "device:00000000-0000-4000-8000-000000000000" } } }, { body: { action: { id: "client-revoke", client: "00000000-0000-4000-8000-000000000000" } } }]) {
      const refused = await r.call(DEVICES, { ...init, headers: auth });
      expect([refused.status, refused.json().error]).toEqual([403, NOT_SERVED]);
    }
  });

  it("ends the stream at once when its passkey is removed on the page, with no look of the timer", async () => {
    const r = await signInRig({ full: true });
    const { key } = await r.register();
    const auth = r.bearer(await r.tokenOf(key));
    const stream = r.call("/api/v1/events", { headers: auth });
    while (r.open.openSessions.size === 0) await new Promise((done) => setImmediate(done));
    await r.open.openSessions.look();
    expect(r.open.openSessions.size).toBe(1);
    const removed = await r.call("/api/v1/admin/action", { body: { action: { id: "remote-key-remove", key: key.id } }, headers: auth });
    expect(removed.status, removed.body).toBe(200);
    expect(r.open.openSessions.size).toBe(0);
    expect((await stream).status).toBe(200);
  });

  it.each([false, true])("ends the Tailscale page's stream when its passkey is removed on the Mac (remote.full %s)", async (full) => {
    const r = await signInRig({ full });
    const { key } = await r.register();
    const token = await r.tokenOf(key);
    // Answers only once the stream has ended.
    const stream = r.call("/api/v1/events", { headers: r.bearer(token) });
    while (r.open.openSessions.size === 0) await new Promise((done) => setImmediate(done));
    await r.open.turn();
    expect(r.open.openSessions.size).toBe(1);
    await r.removeKey(key.id);
    await r.open.turn();
    expect((await stream).status).toBe(200);
    expect(r.open.timers()).toEqual([]);
  });
});

describe("the activity log", () => {
  /** Both pages signed in, with a passkey on the Mac and a phone's: `mac` and `phone` post on their page with their token. */
  async function activityRig(options: { macPasskey?: boolean } = {}) {
    const r = await signInRig({ full: true });
    const phoneKey = await r.registerPhone();
    const phoneAuth = r.bearer(await r.tokenOf(phoneKey));
    const port = r.local.port;
    // The localhost page's session starts with its passkey; without `macPasskey` that passkey is then removed, and the session kept.
    const macKey = await r.registerLocal();
    const options_ = await r.call("/api/v1/signin/options", { port, body: {} });
    const signedIn = await r.call("/api/v1/signin", { port, body: { assertion: macKey.sign(options_.json()), code: await r.identityCode() } });
    expect(signedIn.status, signedIn.body).toBe(200);
    const macAuth = r.bearer(signedIn.json().token);
    if (options.macPasskey === false) await r.passkeys.remove();
    const devices = await r.identity.devices();
    const macDevice = devices.find((d) => d.kind === "local-browser")?.id;
    const phoneDevice = devices.find((d) => d.kind === "remote-browser")?.id;
    expect([typeof macDevice, typeof phoneDevice]).toEqual(["string", "string"]);
    const mac = (path: string, body: unknown) => r.call(`/api/v1${path}`, { port, body, headers: macAuth });
    const phone = (path: string, body: unknown) => r.call(`/api/v1${path}`, { body, headers: phoneAuth });
    /** The phone's assertion over `action`. */
    const phoneSigns = async (action: unknown) => {
      const issued = await phone("/sign/challenge", { action });
      expect(issued.status, issued.body).toBe(200);
      return phoneKey.sign(issued.json());
    };
    /** The Mac's assertion over an admin action or a config change. */
    const macSigns = async (action: unknown) => {
      const issued = await mac("/admin/sign", { action });
      expect(issued.status, issued.body).toBe(200);
      return macKey.sign(issued.json());
    };
    /** The lines since the last call, oldest first, without their time. */
    let read = 0;
    const lines = async () => {
      const all = (await r.activity.read(1_000)).reverse().map(({ at: _at, ...rest }) => rest);
      return all.splice(read, (read = all.length));
    };
    const macLine = (action: string, subject: string | undefined, signed: boolean, ok = true) => ({ actor: { client: "local-browser", device: macDevice }, signed, action, ...(subject !== undefined ? { subject } : {}), ok });
    const phoneLine = (action: string, subject: string | undefined, signed: boolean, ok = true) => ({ actor: { client: "remote-browser", device: phoneDevice }, signed, action, ...(subject !== undefined ? { subject } : {}), ok });
    return { ...r, macKey, phoneKey, mac, phone, phoneSigns, macSigns, lines, macLine, phoneLine, macDevice, phoneDevice, macAuth, phoneAuth };
  }
  type Rig = Awaited<ReturnType<typeof activityRig>>;
  const ASK_FIRST = { askFirst: "production", kind: "approval" };
  const digestOf = async (r: Rig, id: string) => (await r.inbox.store.get(id)).digest;

  it("answers the Activity tab on both pages, to a session only, and leaves no line for reading it", async () => {
    const r = await activityRig({ macPasskey: false });
    expect((await r.mac("/sessions/stop", { session: "klyro-worker-x" })).status).toBe(200);
    await r.activity.append({ actor: { client: "cli", device: null }, signed: false, action: "track set", subject: "/Users/someone/x", ok: true });
    const before = await readFile(r.activity.file, "utf8");
    const near = await r.call("/api/v1/admin/activity", { port: r.local.port, headers: r.macAuth });
    expect(near.status, near.body).toBe(200);
    expect(near.json()).toMatchObject({
      entries: [{ client: "cli", subject: "/Users/someone/x" }, { client: "local-browser", device: r.macDevice, subject: "klyro-worker-x" }],
      devices: [{ id: r.macDevice, label: "localhost browser" }],
    });
    const far = await r.call("/api/v1/admin/activity?client=cli", { headers: r.phoneAuth });
    expect([far.status, far.json().entries.map((e: { subject: string }) => e.subject)]).toEqual([200, ["<path>"]]);
    for (const query of ["client=robot", "device=", `device=${"d".repeat(101)}`]) expect((await r.call(`/api/v1/admin/activity?${query}`, { headers: r.phoneAuth })).status, query).toBe(400);
    for (const init of [{}, { port: r.local.port }]) {
      const out = await r.call("/api/v1/admin/activity", init);
      expect([out.status, out.json()]).toEqual([401, SIGN_IN_FIRST]);
    }
    expect(await readFile(r.activity.file, "utf8")).toBe(before);
  });

  it("answers the SBOMs tab on both pages, to a session only, and to no phone without remote.full", async () => {
    const r = await activityRig({ macPasskey: false });
    const commit = "a".repeat(40);
    const folder = join(r.dir, "sboms", "o__r");
    const document = { bomFormat: "CycloneDX", components: [{ name: "private-thing" }] };
    await mkdir(folder, { recursive: true });
    const at = "2026-12-10T12:00:00.000Z";
    await writeFile(join(folder, "default.json"), JSON.stringify({ version: 1, repo: "o/r", at, branch: "main", seen: commit, commit }));
    const lockfiles = [{ file: "package-lock.json", packages: [{ name: "private-thing", version: "1.0.0", purl: "pkg:npm/private-thing@1.0.0" }], cyclonedx: document, spdx: {} }];
    await writeFile(join(folder, `${commit}.json`), JSON.stringify({ version: 1, repo: "o/r", commit, at, tool: "1.51.0", lockfiles, leftOut: [] }));
    const list = "/api/v1/admin/sboms";
    const one = `${list}/document?repo=o%2Fr&commit=${commit}&lockfile=0&format=cyclonedx`;
    const pages = [{ port: r.local.port, headers: r.macAuth }, { headers: r.phoneAuth }];
    for (const init of pages) {
      const listed = await r.call(list, init);
      expect([listed.status, sbomsViewSchema.parse(listed.json())]).toEqual([200, { repos: [{ repo: "o/r", state: "made", branch: "main", commit, at, lockfiles: [{ file: "package-lock.json", packages: 1 }], leftOut: [] }] }]);
      expect(listed.body).not.toContain("private-thing");
      const given = await r.call(one, init);
      expect([given.status, given.json()]).toEqual([200, document]);
    }
    const phone = await serve();
    for (const path of [list, one]) {
      for (const init of [{}, { port: r.local.port }]) expect((await r.call(path, init)).status, path).toBe(401);
      const refused = await phone.call(path);
      expect([refused.status, refused.json().error]).toEqual([403, NOT_SERVED]);
    }
    for (const name of [`${commit}.json`, "default.json"]) {
      await writeFile(join(folder, name), "{");
      for (const init of pages) {
        const broken = await r.call(one, init);
        expect([broken.status, broken.json()], name).toEqual([500, { error: "The SBOM could not be read; Klyro's log has the reason" }]);
      }
      expect(r.localLog.filter((l) => l.includes(join(folder, name))), name).toHaveLength(2);
    }
  });

  it("answers Settings > History on both pages, to a session only, and to no phone without remote.full", async () => {
    const path = "/api/v1/admin/settings-history";
    const r = await activityRig({ macPasskey: false });
    expect((await r.mac("/settings", { kind: "config", key: "maxWorkingSessions", value: "8" })).status).toBe(200);
    const expected = { entries: [{ by: "page", command: "klyro config set maxWorkingSessions 8", change: { setting: "maxWorkingSessions", before: 3, after: 8 } }], more: false };
    for (const init of [{ port: r.local.port, headers: r.macAuth }, { headers: r.phoneAuth }]) {
      const answer = await r.call(path, init);
      expect(answer.status, answer.body).toBe(200);
      expect(settingsHistorySchema.parse(answer.json())).toMatchObject(expected);
      const settings = (await r.call("/api/v1/settings", init)).json();
      expect(settings.log).toHaveLength(1);
      expect(settings.log[0]).not.toHaveProperty("change");
    }
    for (const init of [{}, { port: r.local.port }]) {
      const out = await r.call(path, init);
      expect([out.status, out.json()]).toEqual([401, SIGN_IN_FIRST]);
    }
    const phone = await serve();
    const refused = await phone.call(path);
    expect(refused.status).toBe(403);
    expect(refused.body).toContain(NOT_SERVED);
  });

  it.each([
    ["a folder", (file: string) => mkdir(file)],
    // Its error names the path, which a folder's does not.
    ["a link to itself", (file: string) => symlink(file, file)],
  ])("answers Settings > History with 500 and no path on both pages when settings.log is %s", async (_what, breakLog) => {
    const r = await activityRig({ macPasskey: false });
    await breakLog(join(r.dir, "settings.log"));
    for (const init of [{ port: r.local.port, headers: r.macAuth }, { headers: r.phoneAuth }]) {
      const broken = await r.call("/api/v1/admin/settings-history", init);
      expect([broken.status, broken.json()]).toEqual([500, { error: "the settings log could not be read; Klyro's log has the reason" }]);
      expect(broken.body).not.toContain(r.dir);
    }
    // The localhost server makes the handlers of both pages, so its log has both reasons.
    expect(r.localLog.filter((l) => l.startsWith("The settings log could not be read: "))).toHaveLength(2);
  });

  it("answers the Activity tab with 500 and no path for a log it cannot read, and with 404 on a server with no log", async () => {
    const r = await serve();
    await symlink(join(r.dir, "elsewhere"), r.activity.file);
    const broken = await r.call("/api/v1/admin/activity", { port: r.local.port });
    expect([broken.status, broken.json()]).toEqual([500, { error: "the activity log could not be read; Klyro's log has the reason" }]);
    expect(r.localLog.filter((l) => l.startsWith("The activity log could not be read: "))).toHaveLength(1);
    const none = await serve({ activity: false });
    expect((await none.call("/api/v1/admin/activity", { port: none.local.port })).status).toBe(404);
  });

  it("names the browser and the device of each action on the localhost page", async () => {
    const r = await activityRig({ macPasskey: false });
    await r.inbox.post(sampleDecision({ id: "cache" }));
    const steps: Array<[string, unknown, string, string]> = [
      ["/sessions/stop", { session: "klyro-worker-x" }, "postSessionStop", "klyro-worker-x"],
      ["/tickets/status", { issue: "https://github.com/o/r/issues/2?x=1", status: "held" }, "postTicketStatus", "o/r#2"],
      ["/tracks/add", { issue: "o/r#9" }, "postTrackAdd", "o/r#9"],
      ["/admin/config", { key: "inbox.blindPickModel", value: "opus" }, "postConfig", "inbox.blindPickModel"],
      ["/decisions/cache/answer", { chosen: "disk", note: "", digest: await digestOf(r, "cache") }, "postDecisionAnswer", "cache"],
    ];
    for (const [path, body, action, subject] of steps) {
      const done = await r.mac(path, body);
      expect(done.status, done.body).toBe(200);
      expect(await r.lines(), path).toEqual([r.macLine(action, subject, false)]);
    }
  });

  it("names each decision of a batch, signed, on the localhost page", async () => {
    const r = await activityRig();
    const entries = [];
    for (const id of ["trust-w-1", "trust-w-2"]) {
      await r.inbox.post(sampleTrustDecision({ id }), { clerk: true });
      entries.push({ id, digest: await digestOf(r, id) });
    }
    const issued = await r.mac("/decision-batch/challenge", { entries, chosen: "trust" });
    expect(issued.status, issued.body).toBe(200);
    const done = await r.mac("/decision-batch/answer", { entries, chosen: "trust", assertion: r.macKey.sign(issued.json()) });
    expect(done.status, done.body).toBe(200);
    expect(await r.lines()).toEqual([r.macLine("postDecisionBatchAnswer", "trust-w-1 trust-w-2", true)]);
  });

  it("names the phone over Tailscale, and takes no device from a body", async () => {
    const r = await activityRig();
    expect((await r.phone("/sessions/stop", { session: "klyro-worker-x" })).status).toBe(200);
    expect(await r.lines()).toEqual([r.phoneLine("postSessionStop", "klyro-worker-x", false)]);
    expect((await r.phone("/sessions/stop", { session: "klyro-worker-x", device: r.macDevice })).status).toBe(400);
    expect(await r.lines()).toEqual([]);
    // The one body that may name a device: it is the subject, and the caller stays the caller.
    const action = { id: "device-revoke", device: r.macDevice };
    expect((await r.phone("/admin/devices", { action, assertion: await r.phoneSigns({ kind: "admin", action }) })).status).toBe(200);
    expect(await r.lines()).toEqual([r.phoneLine("postDevices", `device-revoke ${r.macDevice}`, true)]);
  });

  it("names a revoked client by its id alone, unsigned with no passkey on the Mac, on both pages", async () => {
    const r = await activityRig({ macPasskey: false });
    for (const [post, line] of [[r.mac, r.macLine], [r.phone, r.phoneLine]] as const) {
      const client = await r.identity.clients.register({ origin: ORIGIN, name: "MARKER", redirectUris: ["http://127.0.0.1:4567/callback"] });
      if ("retryAfter" in client) throw new Error("no place for a client");
      await r.identity.clients.confirm(client, { credentialId: r.phoneKey.id, registered: async () => true, scopes: ["read"] });
      const done = await post("/admin/devices", { action: { id: "client-revoke", client: client.id } });
      expect(done.status, done.body).toBe(200);
      expect(done.json().clients).toEqual([]);
      expect(await r.lines()).toEqual([line("postDevices", `client-revoke ${client.id}`, false)]);
    }
    expect(JSON.stringify(await r.logged())).not.toContain("MARKER");
  });

  it("revokes a client with its signing key on both pages, and marks one whose key stayed as failed", async () => {
    const r = await activityRig({ macPasskey: false });
    const other = await appWithKey(r.identity, r.phoneKey.id);
    const { file } = r.identity.appKeys;
    for (const [post, line, by] of [[r.mac, r.macLine, "page"], [r.phone, r.phoneLine, "remote"]] as const) {
      const revoke = async (client: string) => post("/admin/devices", { action: { id: "client-revoke", client } });
      const whole = await appWithKey(r.identity, r.phoneKey.id);
      const done = await revoke(whole.client);
      expect(done.status, done.body).toBe(200);
      expect(await r.identity.appKeys.list()).toEqual([other.key]);
      expect(await r.lines()).toEqual([line("postDevices", `client-revoke ${whole.client}`, false)]);

      // With the clients' step failing, nothing changes.
      const kept = await appWithKey(r.identity, r.phoneKey.id);
      const releaseClients = await hold(r.identity.clients.file);
      const logged = (await r.logged()).length;
      expect((await revoke(kept.client)).status).toBe(500);
      await releaseClients();
      expect((await r.identity.clients.list()).map((c) => c.id)).toEqual([other.client, kept.client]);
      expect(await r.identity.appKeys.list()).toEqual([other.key, kept.key]);
      expect(await r.logged()).toHaveLength(logged);
      await r.lines();

      // With only the key's step failing, the client is gone and all three say so.
      const release = await hold(file);
      const half = await revoke(kept.client);
      await release();
      expect(half.status).toBe(500);
      expect(half.json().error).toMatch(/^The client was revoked/);
      expect(half.json().error).toContain(`\`klyro remote keys remove ${kept.key.id.slice(0, 12)}\``);
      expect(half.body).not.toContain(r.dir);
      expect(await r.lines()).toEqual([line("postDevices", `client-revoke ${kept.client}`, false, false)]);
      expect((await r.logged()).at(-1)).toEqual({ by, command: `the Access page: revoking client ${kept.client.slice(0, 8)} (klyro identity clients revoke)` });
      expect((await r.identity.clients.list()).map((c) => c.id)).toEqual([other.client]);
      await r.identity.appKeys.remove(kept.key.id);

      const last = await appWithKey(r.identity, r.phoneKey.id);
      const before = await readFile(file, "utf8");
      await writeFile(file, "{");
      const damaged = await revoke(last.client);
      expect([damaged.status, damaged.json().error]).toEqual([500, `The client was revoked and its access ended. ${DAMAGED}`]);
      await writeFile(file, before);
      await r.identity.appKeys.remove(last.key.id);
      await r.lines();
    }
  });

  describe("registering the app's signing key", () => {
    const actionOf = (client: string, more: Record<string, string> = {}, device = new SoftDevice()) => ({ id: "device-key-add", client, publicKey: device.publicKey, proof: device.proof(client, ORIGIN), label: "MARKER-label", ...more });

    it("is refused over Tailscale before the client, the key or the proof is looked at, and uses up no challenge", async () => {
      const r = await activityRig();
      const [free, taken] = [await appClient(r.identity, r.phoneKey.id), await appWithKey(r.identity, r.phoneKey.id)];
      const before = await readFile(r.identity.appKeys.file, "utf8");
      const good = actionOf(free.id);
      const revoke = { id: "client-revoke", client: free.id };
      const phoneOnce = await r.phoneSigns({ kind: "admin", action: revoke });
      const macOnce = await r.macSigns({ kind: "admin", action: good });
      for (const action of [good, { ...good, proof: "x" }, actionOf("00000000-0000-4000-8000-000000000000"), actionOf(taken.client)]) {
        for (const assertion of [undefined, phoneOnce, macOnce]) {
          const refused = await r.phone("/admin/devices", { action, ...(assertion !== undefined ? { assertion } : {}) });
          expect([refused.status, refused.json()]).toEqual([403, { error: `registering a signing key for client ${action.client.slice(0, 8)} is done only on the localhost page on Klyro's machine` }]);
        }
      }
      expect((await r.phone("/admin/devices", { action: { ...good, label: "" } })).status).toBe(400);
      expect((await r.phone("/sign/challenge", { action: { kind: "admin", action: good } })).status).toBe(400);
      expect([await readFile(r.identity.appKeys.file, "utf8"), await r.lines()]).toEqual([before, []]);
      // Both signatures still count, each on its own page.
      expect((await r.mac("/admin/devices", { action: good, assertion: macOnce })).status).toBe(200);
      expect((await r.phone("/admin/devices", { action: revoke, assertion: phoneOnce })).status).toBe(200);
      await r.passkeys.remove();
      for (const action of [good, actionOf(taken.client)]) expect((await r.phone("/admin/devices", { action })).status).toBe(409);
    });

    it("is opened by no token of the app, whatever it was granted", async () => {
      const r = await appRig({ full: true });
      await r.registerLocal();
      const app = await r.granted({ scope: "read answer" });
      expect(app.scope).toBe("read answer");
      const action = actionOf(app.id);
      const headers = r.bearer(app.access);
      expect((await r.call("/api/v1/admin/devices", { headers, body: { action } })).status).toBe(403);
      expect((await r.call("/api/v1/admin/sign", { headers, body: { action: { kind: "admin", action } } })).status).toBe(403);
      await r.identity.clients.idle();
    });

    it("leaves one line with the client's id, one marked failed after a 500 and none after a refusal, and no log holds the label, key or proof", async () => {
      const r = await activityRig();
      const app = await appClient(r.identity, r.phoneKey.id);
      const action = actionOf(app.id);
      const send = async () => (await r.mac("/admin/devices", { action, assertion: await r.macSigns({ kind: "admin", action }) })).status;
      await writeFile(r.identity.appKeys.file, "{");
      expect(await send()).toBe(500);
      expect(await r.lines()).toEqual([r.macLine("postDevices", `device-key-add ${app.id}`, false, false)]);
      expect(await r.logged()).toEqual([]);
      await rm(r.identity.appKeys.file);
      expect((await r.mac("/admin/devices", { action })).status).toBe(403);
      expect(await r.lines()).toEqual([]);
      expect(await send()).toBe(200);
      expect(await r.lines()).toEqual([r.macLine("postDevices", `device-key-add ${app.id}`, true)]);
      expect(await send()).toBe(409);
      expect(await r.lines()).toEqual([]);
      expect(await r.logged()).toEqual([{ by: "page", command: `the Access page: registering a signing key for client ${app.id.slice(0, 8)} (no CLI command)` }]);
      const logs = JSON.stringify([await r.logged(), r.localLog, await readFile(r.activity.file, "utf8")]);
      expect(r.localLog.some((l) => l.includes(app.id.slice(0, 8)))).toBe(true);
      for (const secret of ["MARKER", action.publicKey, action.proof]) expect(logs).not.toContain(secret);
    });
  });

  it("names a confirmed device by its id alone, unsigned with no passkey on the Mac, on both pages", async () => {
    const r = await activityRig({ macPasskey: false });
    const notice = (id: string | undefined) => ({ action: { id: "settle-notice", notice: `device:${id}` } });
    expect((await r.mac("/admin/devices", notice(r.phoneDevice))).status).toBe(200);
    expect(await r.lines()).toEqual([r.macLine("postDevices", `settle-notice device:${r.phoneDevice}`, false)]);
    expect((await r.phone("/admin/devices", notice(r.macDevice))).status).toBe(200);
    expect(await r.lines()).toEqual([r.phoneLine("postDevices", `settle-notice device:${r.macDevice}`, false)]);
  });

  it("puts off the release reminder unsigned on both pages, once per item, with one line for each that worked", async () => {
    const r = await activityRig();
    const commit = "a".repeat(40);
    const path = "/updates/release-not-now";
    for (const body of [{ commit: "main" }, { commit: "a".repeat(39) }, {}, { commit, more: 1 }]) expect((await r.phone(path, body)).status).toBe(400);
    expect((await r.phone(path, { commit: "b".repeat(40) })).status).toBe(409);
    for (const port of [r.local.port, undefined]) expect((await r.call(`/api/v1${path}`, { ...(port !== undefined ? { port } : {}), body: { commit } })).status).toBe(401);
    expect([r.putOff, await r.lines()]).toEqual([[], []]);
    expect((await r.phone(path, { commit })).json()).toEqual({ until: "2026-12-17T12:00:00.000Z" });
    expect(await r.lines()).toEqual([r.phoneLine("postReleaseNotNow", undefined, false)]);
    expect((await r.mac(path, { commit })).status).toBe(200);
    expect(await r.lines()).toEqual([r.macLine("postReleaseNotNow", undefined, false)]);
    expect(r.putOff).toEqual([commit, commit]);
  });

  it("refuses to put off the release reminder over Tailscale with remote.full off", async () => {
    const r = await signInRig({ full: false });
    const { answer } = await r.register();
    const headers = r.bearer(answer.json().token);
    expect((await r.call("/api/v1/updates/release-not-now", { headers, body: { commit: "a".repeat(40) } })).status).toBe(403);
    expect(r.putOff).toEqual([]);
  });

  it("names no device while sign-in is off, whatever token the request carries", async () => {
    const r = await activityRig();
    await writeFile(r.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: false } }));
    r.clock.advance(5_000);
    expect((await r.mac("/sessions/stop", { session: "w" })).status).toBe(200);
    expect((await r.phone("/sessions/stop", { session: "w" })).status).toBe(200);
    expect((await r.lines()).map((l) => l.actor)).toEqual([
      { client: "local-browser", device: null },
      { client: "remote-browser", device: null },
    ]);
  });

  it.each(["device-revoke", "sign-out-everywhere"])("still names the caller's device for its own %s", async (id) => {
    const r = await activityRig();
    const action = id === "device-revoke" ? { id, device: r.macDevice } : { id };
    const done = await r.mac("/admin/devices", { action, assertion: await r.macSigns({ kind: "admin", action }) });
    expect(done.status, done.body).toBe(200);
    expect((await r.mac("/sessions/stop", { session: "w" })).status).toBe(401);
    expect(await r.lines()).toEqual([r.macLine("postDevices", id === "device-revoke" ? `${id} ${r.macDevice}` : id, true)]);
  });

  it("says signed for each kind of change a passkey signed", async () => {
    const r = await activityRig();
    const signed = async (path: string, body: object, assertion: unknown, action: string, subject: string) => {
      const done = await r.phone(path, { ...body, assertion });
      expect(done.status, done.body).toBe(200);
      expect(await r.lines(), action).toEqual([r.phoneLine(action, subject, true)]);
    };
    const change = { kind: "switch", track: "o/r#1", name: "readyFloor", value: "3" };
    await signed("/settings", change, await r.phoneSigns({ kind: "settings", change }), "postSettings", "o/r#1 readyFloor");
    await signed("/roles/prompt", { role: "worker", text: "Be brief." }, await r.phoneSigns({ kind: "prompt", role: "worker", text: "Be brief." }), "postPrompt", "worker");

    await r.inbox.post(sampleDecision({ id: "prod", ...ASK_FIRST }));
    const answer = { chosen: "disk", note: "" };
    const asked = await r.phone("/decisions/prod/challenge", answer);
    await signed("/decisions/prod/answer", { ...answer, digest: await digestOf(r, "prod") }, r.phoneKey.sign(asked.json()), "postDecisionAnswer", "prod");

    await r.inbox.post(sampleTrustDecision({ id: "trust-w-1" }), { clerk: true });
    const batch = { entries: [{ id: "trust-w-1", digest: await digestOf(r, "trust-w-1") }], chosen: "trust" };
    const together = await r.phone("/decision-batch/challenge", batch);
    await signed("/decision-batch/answer", batch, r.phoneKey.sign(together.json()), "postDecisionBatchAnswer", "trust-w-1");

    const ruling = (await r.phone("/memory/ruling/challenge", { repo: "o/r", text: "Run ./zuke" })).json();
    await signed("/memory/ruling", ruling.ruling, r.phoneKey.sign(ruling.options), "postMemoryRuling", `o/r ${ruling.ruling.id}`);
    const retire = (await r.phone("/memory/forget/challenge", { repo: "o/r", id: ruling.ruling.id, reason: "stale" })).json();
    await signed("/memory/forget", retire.retire, r.phoneKey.sign(retire.options), "postMemoryForget", `o/r ${ruling.ruling.id}`);

    // The localhost page's own prompt check is another one.
    const prompt = { role: "worker", text: "Be kind." };
    const local = await r.mac("/roles/prompt/challenge", prompt);
    expect((await r.mac("/roles/prompt", { ...prompt, assertion: r.macKey.sign(local.json()) })).status).toBe(200);
    expect(await r.lines()).toEqual([r.macLine("postPrompt", "worker", true)]);
  });

  it("says signed for an OAuth client's approval, names the client alone, and leaves no line for a denial", async () => {
    const w = await oauthRig();
    const id = await w.client();
    const q = `${w.query(id)}&state=secret-state`;
    expect((await w.page("answer", { query: q, approve: false })).status).toBe(200);
    expect(await w.activity.read(10)).toEqual([]);
    expect((await w.approve(w.first, q)).status).toBe(200);
    expect(await w.activity.read(10)).toMatchObject([{ actor: { client: "remote-browser" }, signed: true, action: "postOAuthAnswer", subject: id, ok: true }]);
    expect(await readFile(w.activity.file, "utf8")).not.toContain("secret-state");
  });

  it("says unsigned where nobody checked the assertion, and keeps two requests at once apart", async () => {
    const r = await activityRig();
    for (const id of ["plain", "plain-2"]) await r.inbox.post(sampleDecision({ id }));
    await r.inbox.post(sampleDecision({ id: "prod", ...ASK_FIRST }));
    const answer = { chosen: "disk", note: "" };
    const assertionFor = async (id: string) => r.phoneKey.sign((await r.phone(`/decisions/${id}/challenge`, answer)).json());
    // This answer needs no signature, so the one sent is not looked at.
    expect((await r.phone("/decisions/plain/answer", { ...answer, digest: await digestOf(r, "plain"), assertion: await assertionFor("plain") })).status).toBe(200);
    expect(await r.lines()).toEqual([r.phoneLine("postDecisionAnswer", "plain", false)]);

    const assertion = await assertionFor("prod");
    const digests = [await digestOf(r, "prod"), await digestOf(r, "plain-2")];
    // Two answers may wait for one lock of the decision store: a sleep must not use up its limit.
    r.clock.standStill();
    const both = await Promise.all([
      r.phone("/decisions/prod/answer", { ...answer, digest: digests[0], assertion }),
      r.phone("/decisions/plain-2/answer", { ...answer, digest: digests[1] }),
      r.phone("/sessions/stop", { session: "w" }),
    ]);
    expect(both.map((b) => b.status)).toEqual([200, 200, 200]);
    const lines = await r.lines();
    expect(lines.length).toBe(3);
    expect(lines).toEqual(expect.arrayContaining([r.phoneLine("postDecisionAnswer", "prod", true), r.phoneLine("postDecisionAnswer", "plain-2", false), r.phoneLine("postSessionStop", "w", false)]));
  });

  it("says unsigned for a settings change on the localhost page with no passkey, sent with an assertion or not", async () => {
    const r = await activityRig({ macPasskey: false });
    const change = { kind: "switch", track: "o/r#1", name: "readyFloor", value: "3" };
    expect((await r.mac("/settings", change)).status).toBe(200);
    expect((await r.mac("/settings", { ...change, assertion: { id: "x" } })).status).toBe(200);
    expect(await r.lines()).toEqual([r.macLine("postSettings", "o/r#1 readyFloor", false), r.macLine("postSettings", "o/r#1 readyFloor", false)]);
  });

  it("writes no line for a refusal, or for a request that changes nothing", async () => {
    const r = await activityRig();
    const refused: Array<[string, unknown, number]> = [
      ["/admin/config", { key: "gates.autoMerge", value: "true" }, 403],
      ["/admin/config", { key: "gates.autoMerge", value: "true", assertion: await r.macSigns({ kind: "config", key: "gates.autoMerge", value: "false" }) }, 403],
      ["/sessions/stop", {}, 400],
      ["/admin/config", { key: "sessions", value: "{}" }, 400],
      ["/sessions/send", { session: "pathy", text: "hi" }, 409],
      ["/decisions/nope/withdraw", { reason: "x" }, 409],
    ];
    for (const [path, body, status] of refused) expect((await r.mac(path, body)).status, path).toBe(status);
    for (const [path, body] of [["/sessions/peek", { session: "w" }], ["/jobs/runner", { peek: true }], ["/jobs/clerk", { dryRun: true }]] as const) {
      expect((await r.mac(path, body)).status, path).toBe(200);
    }
    expect(await r.lines()).toEqual([]);
    expect((await r.mac("/jobs/runner", {})).status).toBe(200);
    expect(await r.lines()).toEqual([r.macLine("postRunner", undefined, false)]);
  });

  it("writes ok false for a health action that failed, and for a change saved before its answer failed", async () => {
    const r = await activityRig({ macPasskey: false });
    r.uninstall.ok = false;
    const failed = await r.mac("/health/run", { action: "uninstall" });
    expect([failed.status, failed.json().ok]).toEqual([200, false]);
    expect(await r.lines()).toEqual([r.macLine("postHealthAction", "uninstall", false, false)]);

    const config = r.admin.config.bind(r.admin);
    vi.spyOn(r.admin, "config").mockImplementationOnce(config).mockRejectedValueOnce(new Error("the view failed"));
    const saved = await r.mac("/admin/config", { key: "inbox.blindPickModel", value: "opus" });
    expect([saved.status, saved.json()]).toEqual([500, { error: "the view failed" }]);
    expect((await r.config()).inbox.blindPickModel).toBe("opus");
    expect(await r.lines()).toEqual([r.macLine("postConfig", "inbox.blindPickModel", false, false)]);
  });

  it.each(["a file that cannot be written", "a lock another process holds"])("changes no answer with %s, and says so once in Klyro's log", async (why) => {
    const r = await activityRig();
    const normal = await r.mac("/sessions/send", { session: "w", text: "private words" });
    const written = (await r.activity.read(10)).length;
    if (why.startsWith("a lock")) await writeFile(`${r.activity.file}.lock`, "1\n");
    else {
      await rm(r.activity.file);
      await mkdir(r.activity.file);
    }
    const [mac, phone] = [await r.mac("/sessions/send", { session: "w", text: "private words" }), await r.phone("/sessions/send", { session: "w", text: "private words" })];
    for (const answer of [mac, phone]) expect([answer.status, answer.body]).toEqual([200, normal.body]);
    expect(r.seen.length).toBe(3);
    for (const log of [r.localLog, r.remoteLog]) {
      const about = log.filter((line) => line.startsWith("The activity log has no line for one change made in the web app: "));
      expect(about.length).toBe(1);
      expect(log.join("\n")).not.toContain("private words");
    }
    if (why.startsWith("a lock")) expect((await r.activity.read(10)).length).toBe(written);
  });

  it("leaves settings.log and a decision's file as they were", async () => {
    const run = async (activity: { activity?: false }) => {
      const r = await serve({ full: true, ...activity });
      const port = r.local.port;
      await r.inbox.post(sampleDecision({ id: "cache" }));
      const { digest } = await r.inbox.store.get("cache");
      expect((await r.call("/api/v1/decisions/cache/answer", { port, body: { chosen: "disk", note: "yes", digest } })).status).toBe(200);
      expect((await r.call("/api/v1/admin/config", { port, body: { key: "inbox.blindPickModel", value: "opus" } })).status).toBe(200);
      expect((await r.activity.read(10)).length).toBe(activity.activity === false ? 0 : 2);
      return [JSON.parse(await readFile(join(r.dir, "settings.log"), "utf8")), JSON.parse(await readFile(join(r.dir, "decisions", "cache.json"), "utf8"))];
    };
    const [settings, decision] = await run({});
    expect([settings, decision]).toEqual(await run({ activity: false }));
    expect(settings).toEqual({ at: expect.any(String), by: "page", command: "klyro config set inbox.blindPickModel opus", change: { setting: "inbox.blindPickModel", before: null, after: "opus" } });
    expect(decision.answer).toEqual({ at: expect.any(String), by: "page", chosen: "disk", note: "yes" });
  });
});

describe("what a push notification's id stands for", () => {
  const PATH = "/api/v1/push/items";

  it.each([false, true])("is answered on both pages: refs and times, and how many more were only counted (remote.full %s)", async (full) => {
    const r = await serve({ full, terminal: true });
    const at = new Date(r.clock.now() - 60_000).toISOString();
    for (const port of [undefined, r.local.port]) {
      const answer = await r.call(`${PATH}/${PUSH_ID}`, port === undefined ? {} : { port });
      expect(answer.status, answer.body).toBe(200);
      expect(answer.json()).toEqual({
        items: [
          { kind: "decision", at, decision: "d-1" },
          { kind: "question", at, track: "o/r#1", ticket: "o/r#2", session: "klyro-worker-x" },
          { kind: "failed-checks", at, track: "o/r#1", ticket: "o/r#2", pr: "o/r#9" },
        ],
        more: 3,
      });
    }
  });

  it("is not found for an unknown id, the test push's and one of more than 7 days ago, nor without a file", async () => {
    const r = await serve({ terminal: true });
    const statuses = async () => {
      const all = [];
      for (const id of ["fake-unknown-id", "test", OLD_PUSH_ID]) for (const port of [undefined, r.local.port]) all.push((await r.call(`${PATH}/${id}`, port === undefined ? {} : { port })).status);
      return all;
    };
    expect(await statuses()).toEqual(Array(6).fill(404));
    await rm(join(r.dir, "identity", "push-queue.json"));
    expect(await statuses()).toEqual(Array(6).fill(404));
  });

  it("answers a damaged file with 500 and a fixed text without a path", async () => {
    const r = await serve({ terminal: true });
    await writeFile(join(r.dir, "identity", "push-queue.json"), '{"version":1,"marker":"text"}');
    for (const port of [undefined, r.local.port]) {
      const answer = await r.call(`${PATH}/${PUSH_ID}`, port === undefined ? {} : { port });
      expect([answer.status, answer.json()]).toEqual([500, { error: "what this push notification stands for could not be read; the Inbox shows what waits for you" }]);
    }
  });

  it("is refused without a sign-in as the list of decisions is", async () => {
    const r = await serve({ terminal: true, signIn: true });
    for (const port of [undefined, r.local.port]) {
      const [items, decisions] = [await r.call(`${PATH}/${PUSH_ID}`, port === undefined ? {} : { port }), await r.call("/api/v1/decisions", port === undefined ? {} : { port })];
      expect([items.status, items.body]).toEqual([decisions.status, decisions.body]);
      expect(items.status).toBe(401);
    }
  });
});

describe("klyro inbox serve and push notifications", () => {
  const get = (port: number, path: string, token: string) =>
    new Promise<number>((resolve, reject) => {
      request({ host: "127.0.0.1", port, path, headers: { Host: `localhost:${port}`, "X-Klyro": "1", Authorization: `Bearer ${token}` } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      })
        .on("error", reject)
        .end();
    });

  it("sends a push for a decision that another process posted, answers while the send hangs, and leaves no connection when it stops", async () => {
    const w = await pushWorld();
    await mkdir(w.paths.configDir, { recursive: true });
    const secretStore = new FakeSecretStore();
    await secretStore.write(PUSH_SECRETS.production, appleValue(appleKey() as AppleCredential));
    await w.phone(IOS());
    await w.signIn(true);
    let out = "";
    let ran = false;
    /** Lets the timer go off that is due after `ms`. */
    const fire = async (ms: number) => {
      const [key, { fn }] = await vi.waitFor(() => [...w.services.timers].find(([, t]) => t.ms === ms) ?? expect.fail(`no timer of ${ms} ms`));
      w.services.timers.delete(key);
      fn();
    };
    const program = buildProgram({
      env: {},
      paths: w.paths,
      clock: w.clock,
      pushNetwork: w.services.network,
      secretStore,
      run: async () => ({ code: 1, stdout: "", stderr: "" }),
      out: (text) => void (out += text),
      fail: () => {},
      interactive: async () => 0,
      stdin: async () => "",
      untilStopped: async () => {
        const port = Number(/http:\/\/localhost:(\d+)/.exec(out)?.[1]);
        w.services.answer(APPLE_HOST, "hang");
        // The first pass notes what is there; the next ones see the decision and send it.
        await vi.waitFor(() => expect([...w.services.timers.values()].map((t) => t.ms)).toContain(5_000));
        const option = { label: "A", effect: "e", example: "x" };
        await decisionStore({ paths: w.paths, clock: w.clock }).post({
          id: "d-1", track: "o/r#1", session: "klyro-manager-o-r-1", question: "Which port?", why: "w", evidence: [{ fact: "f", source: "s" }],
          options: [{ id: "a", ...option }, { id: "b", ...option }], recommended: "a", recommendedBecause: "b", meanwhile: "m",
        });
        await fire(5_000);
        await vi.waitFor(() => expect([...w.services.timers.values()].map((t) => t.ms)).toContain(5_000));
        w.clock.advance(60_000);
        await fire(5_000);
        await vi.waitFor(() => expect(w.services.to(APPLE_HOST)).toHaveLength(1));
        expect(JSON.parse(w.services.to(APPLE_HOST)[0]?.body ?? "")).toMatchObject({ aps: { alert: { title: "Which port?" } } });
        const origin = `http://localhost:${port}`;
        const passkey = new SoftAuthenticator(origin, "localhost");
        const browser = await w.identity.addDevice({ kind: "local-browser", label: "Test browser", credentialId: passkey.id, publicKey: passkey.publicKey });
        const { token } = await w.identity.startSession(browser.id, origin);
        expect(await get(port, "/api/v1/meta", token)).toBe(200);
        expect(await get(port, "/api/v1/decisions", token)).toBe(200);
        void fire(3_000);
        ran = true;
      },
    });
    await program.parseAsync(["node", "klyro", "inbox", "serve", "--port", "0"]);
    expect(ran).toBe(true);
    await vi.waitFor(() => expect(w.services.open).toBe(0));
  });
});
