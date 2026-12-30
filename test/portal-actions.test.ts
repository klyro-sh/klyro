import { request } from "node:http";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { EnrollmentStore, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { DecisionStore } from "../src/decisions/store.js";
import { misuseFile } from "../src/egress/misuse.js";
import { EventBus } from "../src/events/bus.js";
import { SessionError, SessionService, type SessionView, type StartedWorker } from "../src/sessions/service.js";
import { InvalidRequest, Refusal } from "../src/refusal.js";
import { RoleError } from "../src/role-error.js";
import { parseBrief, withBrief } from "../src/tickets/brief.js";
import { SettingsService } from "../src/settings.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { TrackService } from "../src/tracks/service.js";
import { StatusConflictError } from "../src/tracker/tracker.js";
import { awayControl, type AwayControl, type PortalActions, portalActions, ticketPriority, type TicketPriority } from "../src/web/actions.js";
import { API_ROUTES, matchRoute, type RouteContext } from "../src/web/api.js";
import { actionResultSchema, awayResultSchema, awaySchema } from "../src/web/schemas-actions.js";
import { startRemoteServer, type RunningRemoteServer } from "../src/web/remote.js";
import { type AdminDeps, AdminService } from "../src/web/admin.js";
import { actionHandlers, parse, type RunningInboxServer, startInboxServer } from "../src/web/server.js";
import { actionCommand } from "../src/web/shared-actions.js";
import type { AwayView } from "../src/web/shared-actions.js";
import { WebViews } from "../src/web/views.js";
import { loadConfig } from "../src/config.js";
import { buildProgram } from "../src/cli.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { FakeGitHub } from "./fake-github.js";
import { createTrackService, findingStore, klyroFiles, trackRegistry } from "../src/context.js";
import { OpenSessions } from "../src/web/open-sessions.js";
import { IdentityStore } from "../src/identity/store.js";
import { findingsFile, type LoggedFinding } from "../src/findings.js";
import { promotedBody, sha256 } from "../src/findings-promote.js";
import { buildOpenApi } from "../src/web/api.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { pageActions } from "./page-actions.js";
import { TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";

const closing: Array<RunningInboxServer | RunningRemoteServer> = [];
afterEach(async () => {
  for (const s of closing.splice(0)) await s.close();
});

/** Records each call and answers with the command it stands for, as the real actions do. */
function fakeActions() {
  const seen: unknown[][] = [];
  const answer = (name: string, args: unknown[], command: string) => {
    seen.push([name, ...args]);
    return Promise.resolve({ command, text: `${name} done` });
  };
  const actions: PortalActions = {
    addTrack: (issue) => answer("addTrack", [issue], actionCommand({ kind: "track-add", issue })),
    removeTrack: (issue) => answer("removeTrack", [issue], actionCommand({ kind: "track-remove", issue })),
    startSession: (role, issue, track) =>
      answer("startSession", [role, issue, track], actionCommand({ kind: "session-start", role, issue, ...(track !== undefined ? { track } : {}) })),
    claimTicket: (issue) => answer("claimTicket", [issue], actionCommand({ kind: "ticket-claim", issue })),
    stopSession: (session, o) => answer("stopSession", [session, o], actionCommand({ kind: "session-stop", session, ...o })),
    sendSession: async (session, text) => {
      if (session === "busy") throw new Refusal("busy shows a Claude Code menu waiting for a choice");
      return answer("sendSession", [session, text], actionCommand({ kind: "session-send", session, text }));
    },
    chooseSession: (session, option) => answer("chooseSession", [session, option], actionCommand({ kind: "session-choose", session, option })),
    peekSession: async (session, lines) => ({ ...(await answer("peekSession", [session, lines], actionCommand({ kind: "session-peek", session, lines }))), screen: "> 1. Yes" }),
    setTicketStatus: (issue, status) => answer("setTicketStatus", [issue, status], actionCommand({ kind: "ticket-status", issue, status })),
    approveMerge: (issue) => answer("approveMerge", [issue], actionCommand({ kind: "approve-merge", issue })),
    runRunner: async (peek) => ({ ...(await answer("runRunner", [peek], actionCommand({ kind: "runner", peek }))), lines: ["NOTHING READY"] }),
    runClerk: async (dryRun) => ({ ...(await answer("runClerk", [dryRun], actionCommand({ kind: "clerk", dryRun }))), lines: ["0 events would be written."] }),
    promoteFinding: (id, track, others) => answer("promoteFinding", [id, track, ...(others !== undefined ? [others] : [])], actionCommand({ kind: "finding-promote", id, track, ...(others !== undefined ? { others } : {}) })),
    dismissFinding: (id, reason, others) => answer("dismissFinding", [id, reason, ...(others !== undefined ? [others] : [])], actionCommand({ kind: "finding-dismiss", id, reason, ...(others !== undefined ? { others } : {}) })),
    settleMisuse: (session, seen) => answer("settleMisuse", [session, seen], actionCommand({ kind: "settle-misuse", session, seen })),
  };
  return { actions, seen };
}

function fakeAway() {
  const view: { on: boolean } = { on: false };
  const set: boolean[] = [];
  const read = (): AwayView => ({ away: view.on, ...(view.on ? { why: "flag" as const, since: "2026-12-10T12:00:00.000Z" } : {}), hours: null, timeZone: "UTC" });
  const away: AwayControl = {
    view: async () => read(),
    set: async (on) => {
      set.push(on);
      view.on = on;
      return read();
    },
  };
  return { away, set };
}

async function base() {
  const dir = await tempDir();
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(parseTicketRef("o/r#1"), new Date(0));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const remoteKeys = new RemoteKeyStore(join(dir, "remote-keys.json"), clock);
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
  const settings = new SettingsService({ configFile, registry, logFile: join(dir, "settings.log"), clock });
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
  return { dir, clock, inbox, passkeys, remoteKeys, settings, views };
}

/** Replaces the views and gives the priority action, for a test on a fake GitHub. */
interface PriorityWorld {
  readonly views: WebViews;
  readonly priority: TicketPriority;
}

async function local(options: { actions?: boolean; real?: PortalActions; world?: PriorityWorld; admin?: AdminService } = {}) {
  const b = { ...(await base()), ...options.world };
  const fake = fakeActions();
  const actions = options.real ?? fake.actions;
  const seen = fake.seen;
  const { away, set } = fakeAway();
  const server = await startInboxServer({
    inbox: b.inbox,
    passkeys: b.passkeys,
    clock: b.clock,
    port: 0,
    views: b.views,
    settings: b.settings,
    identity: new IdentityStore(b.dir, b.clock),
    identityCodes: new EnrollmentStore(join(b.dir, "identity", "enroll.json"), b.clock),
    signInConfig: { signInOn: async () => false },
    openSessions: new OpenSessions({ identity: new IdentityStore(b.dir, b.clock), signInConfig: { signInOn: async () => false }, clock: b.clock }),
    ...(options.actions !== false ? { actions, away } : {}),
    ...(options.world !== undefined ? { priority: options.world.priority } : {}),
    ...(options.admin !== undefined ? { admin: options.admin } : {}),
  });
  closing.push(server);
  const origin = `http://localhost:${server.port}`;
  const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Klyro": "1", Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  };
  return { ...b, server, api, seen, set };
}

describe("owner actions on the localhost page", () => {
  it("runs each action through its service and answers with the command it stands for", async () => {
    // The handlers alone: the server's header, origin and JSON rules have their own tests below.
    const { actions, seen } = fakeActions();
    const none = async () => {
      throw new Error("no handler");
    };
    const handlers = actionHandlers(actions, none, async () => true);
    const call = async (path: string, body: unknown) => {
      const match = matchRoute("POST", path.replace(/^\/api(\/v1)?/, ""));
      const route = match.route;
      if (route === undefined) throw new Error(`no route ${path}`);
      const handler = handlers[route.id];
      if (handler === undefined) throw new Error(`no handler for ${route.id}`);
      return handler({ body: parse(route.body as never, body) } as unknown as RouteContext);
    };
    const cases: Array<[string, unknown, unknown[], string]> = [
      ["/api/v1/tracks/add", { issue: "o/r#9" }, ["addTrack", "o/r#9"], "klyro track add o/r#9"],
      ["/api/tracks/remove", { issue: "o/r#9" }, ["removeTrack", "o/r#9"], "klyro track remove o/r#9"],
      ["/api/sessions/start", { role: "manager", issue: "o/r#1" }, ["startSession", "manager", "o/r#1", undefined], "klyro session start manager o/r#1"],
      ["/api/sessions/start", { role: "worker", issue: "o/r#2", track: "o/r#1" }, ["startSession", "worker", "o/r#2", "o/r#1"], "klyro session start worker o/r#2 --track o/r#1"],
      ["/api/tickets/claim", { issue: "o/r#2" }, ["claimTicket", "o/r#2"], "klyro runner --ticket o/r#2"],
      ["/api/sessions/stop", { session: "w-1", keepWorktree: true }, ["stopSession", "w-1", { keepWorktree: true, force: false }], "klyro session stop w-1 --keep-worktree"],
      ["/api/sessions/send", { session: "w-1", text: "go on" }, ["sendSession", "w-1", "go on"], "klyro session send w-1 'go on'"],
      ["/api/sessions/choose", { session: "w-1", option: 2 }, ["chooseSession", "w-1", 2], "klyro session choose w-1 2"],
      ["/api/sessions/peek", { session: "w-1" }, ["peekSession", "w-1", 40], "klyro session peek w-1 --lines 40"],
      ["/api/tickets/status", { issue: "o/r#2", status: "held" }, ["setTicketStatus", "o/r#2", "held"], "klyro ticket status o/r#2 held"],
      ["/api/tickets/approve-merge", { issue: "o/r#2" }, ["approveMerge", "o/r#2"], "klyro ticket approve-merge o/r#2"],
      ["/api/jobs/runner", { peek: true }, ["runRunner", true], "klyro runner --peek"],
      ["/api/jobs/clerk", {}, ["runClerk", false], "klyro clerk"],
      ["/api/findings/promote", { id: "N-abc123", track: "o/r#1" }, ["promoteFinding", "N-abc123", "o/r#1"], "klyro finding promote N-abc123 --track o/r#1"],
      ["/api/v1/findings/dismiss", { id: "N-abc123", reason: " dup " }, ["dismissFinding", "N-abc123", "dup"], "klyro finding dismiss N-abc123 --reason dup"],
      ["/api/v1/secrets/misuse/settle", { session: "klyro-worker-o-r-2-0a1b2c", seen: "2026-12-10T12:00:00.000Z 2" }, ["settleMisuse", "klyro-worker-o-r-2-0a1b2c", "2026-12-10T12:00:00.000Z 2"], "klyro secret misuse settle klyro-worker-o-r-2-0a1b2c"],
    ];
    for (const [path, body, expected, command] of cases) {
      expect(actionResultSchema.parse(await call(path, body)).command, path).toBe(command);
      expect(seen.at(-1), path).toEqual(expected);
    }
  });

  it("takes at most 20 findings for a ticket and 500 for a dismiss, and only finding ids", async () => {
    const s = await local();
    const ids = (count: number) => Array.from({ length: count }, (_, i) => `N-${(i + 1).toString(16).padStart(6, "0")}`);
    const promote = (others: unknown) => s.api("/api/findings/promote", { id: "N-abc123", others, track: "o/r#1" });
    const dismiss = (others: unknown) => s.api("/api/findings/dismiss", { id: "N-abc123", others, reason: "dup" });
    for (const refused of [await promote(ids(20)), await dismiss(ids(500)), await promote(["N-zz"]), await dismiss(["--all"]), await dismiss("N-00000b")]) expect(refused.status).toBe(400);
    expect(s.seen).toEqual([]);
    expect((await promote(ids(19))).status).toBe(200);
    expect(s.seen.at(-1)).toEqual(["promoteFinding", "N-abc123", "o/r#1", ids(19)]);
    expect((await dismiss(ids(499))).status).toBe(200);
    expect(s.seen.at(-1)).toEqual(["dismissFinding", "N-abc123", "dup", ids(499)]);
  });

  it("refuses a body its schema does not allow, and says why a session refused", async () => {
    const s = await local();
    expect((await s.api("/api/sessions/choose", { session: "w-1", option: 12 })).status).toBe(400);
    expect((await s.api("/api/sessions/send", { session: "w-1", text: "   " })).status).toBe(400);
    expect((await s.api("/api/sessions/start", { role: "triage", issue: "o/r#1" })).status).toBe(400);
    // Only a worker takes a track; a manager's is refused, not dropped.
    const managed = await s.api("/api/sessions/start", { role: "manager", issue: "o/r#1", track: "o/r#1" });
    expect(managed.status).toBe(400);
    expect(JSON.stringify(managed.body)).toContain("only a worker takes a track");
    expect((await s.api("/api/jobs/runner", { peek: true, extra: 1 })).status).toBe(400);
    const busy = await s.api("/api/sessions/send", { session: "busy", text: "hi" });
    expect(busy).toEqual({ status: 409, body: { error: "busy shows a Claude Code menu waiting for a choice" } });
    expect(s.seen).toEqual([]);
  });

  it("refuses every action without its header, from another page, without an origin, or not in JSON", async () => {
    const s = await local();
    const posts = API_ROUTES.filter((r) => r.method === "POST" && ["/tracks/", "/sessions/", "/tickets/", "/findings/", "/jobs/", "/away"].some((p) => r.path.startsWith(p)));
    expect(posts.length).toBe(17);
    for (const route of posts) {
      const path = `/api/v1${route.path}`;
      expect((await s.api(path, {}, { "X-Klyro": "0" })).status, path).toBe(403);
      expect((await s.api(path, {}, { Origin: "http://evil.example" })).status, path).toBe(403);
      expect((await s.api(path, "{}", { "Content-Type": "text/plain" })).status, path).toBe(415);
    }
    // fetch always sends an Origin for a POST; a raw request can leave it out.
    const noOrigin = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: s.server.port, path: "/api/jobs/runner", method: "POST", headers: { Host: `localhost:${s.server.port}`, "X-Klyro": "1", "Content-Type": "application/json" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end("{}");
    });
    expect(noOrigin).toBe(403);
    expect(s.seen).toEqual([]);
    expect(s.set).toEqual([]);
  });

  it("answers 404 for the actions when the server has none", async () => {
    const s = await local({ actions: false });
    expect((await s.api("/api/jobs/runner", {})).status).toBe(404);
    expect((await s.api("/api/away")).status).toBe(404);
    expect((await s.api("/api/tickets/priority", { issue: "o/r#2", on: true })).status).toBe(404);
  });

  it("withdraws an open decision and turns away mode on and off", async () => {
    const s = await local();
    await s.inbox.post(sampleDecision({ id: "cache" }));
    const withdrawn = await s.api("/api/decisions/cache/withdraw", { reason: "not needed" });
    expect(withdrawn).toEqual({ status: 200, body: { command: "klyro decision withdraw cache --reason 'not needed'", text: "Withdrew cache." } });
    expect((await s.inbox.store.get("cache")).status).toBe("withdrawn");
    expect((await s.api("/api/decisions/nope/withdraw", { reason: "x" })).status).toBe(409);

    expect(awaySchema.parse((await s.api("/api/away")).body).away).toBe(false);
    const on = await s.api("/api/away", { on: true });
    expect(awayResultSchema.parse(on.body)).toMatchObject({ command: "klyro away on", away: { away: true, why: "flag" } });
    expect(s.set).toEqual([true]);
  });
});

describe("away mode", () => {
  it("reads and sets the flag `klyro away` uses, with the away hours", async () => {
    const paths = await tempPaths();
    const clock = new FakeClock(Date.parse("2026-12-10T12:00:00Z"));
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "Europe/Sofia", awayHours: { start: "23:00", end: "07:00" } }));
    const control = awayControl({ paths, clock });
    expect(await control.view()).toEqual({ away: false, hours: { start: "23:00", end: "07:00" }, timeZone: "Europe/Sofia" });
    expect(await control.set(true)).toMatchObject({ away: true, why: "flag", since: "2026-12-10T12:00:00.000Z" });
    expect((await control.set(false)).away).toBe(false);
  });
});

const HOST = "mac.tail1234.ts.net";
const ORIGIN = `https://${HOST}:8443`;

async function remote(options: { world?: PriorityWorld; full?: boolean } = {}) {
  const b = { ...(await base()), ...options.world };
  const opened = options.full === true ? (await local(options.world !== undefined ? { world: options.world } : {})).server : undefined;
  const { away, set } = fakeAway();
  const enrollment = new EnrollmentStore(join(b.dir, "remote-enroll.json"), b.clock);
  const server = await startRemoteServer({
    inbox: b.inbox,
    views: b.views,
    settings: b.settings,
    remoteKeys: b.remoteKeys,
    enrollment,
    identity: new IdentityStore(b.dir, b.clock),
    identityCodes: new EnrollmentStore(join(b.dir, "identity", "enroll.json"), b.clock),
    signInConfig: { signInOn: async () => false },
    openSessions: new OpenSessions({ identity: new IdentityStore(b.dir, b.clock), signInConfig: { signInOn: async () => false }, clock: b.clock }),
    away,
    ...(options.world !== undefined ? { priority: options.world.priority } : {}),
    ...(opened !== undefined ? { full: opened.fullRemote, listedConfig: opened.listedConfig } : {}),
    clock: b.clock,
    port: 0,
    host: HOST,
    httpsPort: 8443,
    login: "owner@example.com",
    whois: async () => ({ login: "owner@example.com", tagged: false }),
    isTailnet: () => true,
  });
  closing.push(server);
  const call = (path: string, body?: unknown) =>
    new Promise<{ status: number; json: () => any }>((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          host: "127.0.0.1",
          port: server.port,
          path,
          method: data === undefined ? "GET" : "POST",
          headers: {
            Host: `${HOST}:8443`,
            "X-Forwarded-For": "100.64.0.9",
            "Tailscale-User-Login": "owner@example.com",
            "X-Klyro": "1",
            ...(data === undefined ? {} : { "Content-Type": "application/json", Origin: ORIGIN }),
          },
        },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: () => JSON.parse(text) }));
        },
      );
      req.on("error", reject);
      req.end(data);
    });
  const phone = new SoftAuthenticator(ORIGIN, HOST);
  const enroll = async () => {
    const { code } = await enrollment.issue();
    const options = await call("/api/v1/passkey/options", { code });
    expect((await call("/api/v1/passkey/register", { response: phone.register(options.json()), label: "phone" })).status).toBe(200);
  };
  return { ...b, call, set, phone, enroll };
}

describe("owner actions over Tailscale", () => {
  it("refuses every local-only action, and lets a decision be withdrawn", async () => {
    const r = await remote();
    for (const route of API_ROUTES.filter((x) => x.remote === "local-only" && x.method === "POST" && ["/tracks/", "/sessions/", "/tickets/", "/findings/", "/jobs/"].some((p) => x.path.startsWith(p)))) {
      expect((await r.call(`/api/v1${route.path}`, {})).status, route.path).toBe(403);
    }
    await r.inbox.post(sampleDecision({ id: "cache" }));
    expect((await r.call("/api/v1/decisions/cache/withdraw", { reason: "asked twice" })).status).toBe(200);
    expect((await r.inbox.store.get("cache")).withdrawn?.reason).toBe("asked twice");
  });

  it("reads away mode, and changes it only signed by a remote passkey for exactly that change", async () => {
    const r = await remote();
    expect((await r.call("/api/v1/away")).status).toBe(200);
    const unsigned = await r.call("/api/v1/away", { on: true });
    expect(unsigned.status).toBe(403);
    expect(r.set).toEqual([]);
    await r.enroll();
    const off = (await r.call("/api/v1/sign/challenge", { action: { kind: "away", on: false } })).json();
    // Signed for off, sent as on: refused.
    expect((await r.call("/api/v1/away", { on: true, assertion: r.phone.sign(off) })).status).toBe(403);
    const onOptions = (await r.call("/api/v1/sign/challenge", { action: { kind: "away", on: true } })).json();
    const signed = await r.call("/api/v1/away", { on: true, assertion: r.phone.sign(onOptions) });
    expect(signed.status).toBe(200);
    expect(signed.json()).toMatchObject({ command: "klyro away on", away: { away: true } });
    expect(r.set).toEqual([true]);
  });
});

describe("a ticket's priority, on a fake GitHub with the real views", () => {
  async function priorityWorld() {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#1", { title: "Track", labels: ["klyro:track"], subIssues: ["o/r#2", "o/r#3"] });
    gh.addIssue("o/r#2", { title: "Two", labels: ["klyro:new"] });
    gh.addIssue("o/r#3", { title: "Three", labels: ["klyro:new"] });
    const paths = await tempPaths();
    const clock = new FakeClock();
    const deps = { env: { GITHUB_TOKEN: "t" }, paths, run: fakeRunner(() => undefined).run, clock, github: { fetch: gh.fetch, throttle: false } };
    const registry = trackRegistry(paths);
    await registry.add(parseTicketRef("o/r#1"), new Date(0));
    const views = new WebViews({
      registry,
      tracks: () => createTrackService(deps),
      sessions: async () => ({ list: async () => [] }),
      store: new DecisionStore({ dir: join(paths.stateDir, "decisions"), clock }),
      settled: async () => false,
      events: new EventBus({ dir: join(paths.stateDir, "events"), clock, waitForChange: async () => {} }),
      doctor: async () => [],
      config: async () => (await loadConfig(paths.configFile)).config,
      settings: new SettingsService({ configFile: paths.configFile, registry, logFile: join(paths.stateDir, "settings.log"), clock }),
      clock,
    });
    return { gh, world: { views, priority: ticketPriority(deps, views) } };
  }
  const urgentOf = (now: any): boolean => now.tracks[0].columns.new.find((c: { ref: string }) => c.ref === "o/r#2").urgent;
  const PATH = "/api/v1/tickets/priority";

  it("sets it on the localhost page with no assertion, and the next view shows it", async () => {
    const { gh, world } = await priorityWorld();
    const s = await local({ world });
    expect(urgentOf((await s.api("/api/now")).body)).toBe(false);
    const on = await s.api("/api/tickets/priority", { issue: "https://github.com/o/r/issues/2", on: true });
    expect(on).toEqual({ status: 200, body: { command: "klyro ticket priority o/r#2 on", text: "o/r#2 is prioritized." } });
    expect(gh.issue("o/r#2").labels).toEqual(["klyro:new", "klyro:urgent"]);
    expect(urgentOf((await s.api("/api/now")).body)).toBe(true);
    expect((await s.api(PATH, { issue: "o/r#2", on: false })).body.text).toBe("o/r#2 is no longer prioritized.");
    expect(urgentOf((await s.api("/api/now")).body)).toBe(false);
    expect((await s.api(PATH, { issue: "o/r#1", on: true })).status).toBe(409);
    expect((await s.api(PATH, { issue: "two", on: true })).status).toBe(400);
  });

  it.each([false, true])("over Tailscale needs a fresh signature over that ticket and that value (remote.full %s)", async (full) => {
    const { gh, world } = await priorityWorld();
    const r = await remote({ world, full });
    const challenge = (issue: string, on: boolean) => r.call("/api/v1/sign/challenge", { action: { kind: "ticket-priority", issue, on } });
    const unenrolled = await challenge("o/r#2", true);
    const away = await r.call("/api/v1/sign/challenge", { action: { kind: "away", on: true } });
    expect([unenrolled.status, unenrolled.json().error]).toEqual([403, away.json().error.replace("turning away mode on or off", "changing a ticket's priority")]);
    await r.enroll();

    const refused = async (body: Record<string, unknown>) => {
      const requests = gh.requests.length;
      expect((await r.call(PATH, body)).status).toBe(403);
      expect(gh.requests.length).toBe(requests);
    };
    await refused({ issue: "o/r#2", on: true });
    await refused({ issue: "o/r#2", on: true, assertion: r.phone.sign((await challenge("o/r#3", true)).json()) });
    await refused({ issue: "o/r#2", on: true, assertion: r.phone.sign((await challenge("o/r#2", false)).json()) });
    expect(gh.issue("o/r#2").labels).toEqual(["klyro:new"]);

    expect(urgentOf((await r.call("/api/v1/now")).json())).toBe(false);
    // Asked with the issue's URL, sent with its ref.
    const assertion = r.phone.sign((await challenge("https://github.com/o/r/issues/2", true)).json());
    const signed = await r.call(PATH, { issue: "o/r#2", on: true, assertion });
    expect([signed.status, signed.json()]).toEqual([200, { command: "klyro ticket priority o/r#2 on", text: "o/r#2 is prioritized." }]);
    expect(gh.issue("o/r#2").labels).toEqual(["klyro:new", "klyro:urgent"]);
    expect(urgentOf((await r.call("/api/v1/now")).json())).toBe(true);
    await refused({ issue: "o/r#2", on: true, assertion });
  });

  it("answers 404 over Tailscale when the listener has no such action", async () => {
    const r = await remote();
    expect((await r.call(PATH, { issue: "o/r#2", on: true })).status).toBe(404);
  });
});

describe("the real owner actions, on a fake GitHub", () => {
  /** A track o/r#1 with ticket o/r#2, a new ticket whose brief is complete but not reviewed. */
  async function real() {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#1", { title: "Track", subIssues: ["o/r#2"] });
    const brief = parseBrief(
      "## Goal\n\nG\n\n## Acceptance\n\n- `klyro x` prints y\n\n## Security\n\nNone: the change only rewords a help line.\n\n## Out of scope\n\nNone.\n\n## Accepted edge cases\n\nNone.",
      "write",
    );
    gh.addIssue("o/r#2", { title: "Ticket", labels: ["klyro:new"], body: withBrief("", brief) });
    const paths = await tempPaths();
    // No tmux server runs: no session is live.
    const runner = fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running on /tmp/tmux-501/default" } : undefined));
    const actions = portalActions({ env: { GITHUB_TOKEN: "t" }, paths, run: runner.run, clock: new FakeClock(), github: { fetch: gh.fetch, throttle: false } });
    await actions.addTrack("o/r#1");
    return { gh, actions, runner, paths };
  }

  it("answers 409 to a message for a session with a typed line in its input box, and types nothing", async () => {
    const { actions, typed } = await pageActions(TYPED_SCREEN);
    const s = await local({ real: actions });
    expect(await s.api("/api/sessions/send", { session: "w", text: "go on" })).toEqual({
      status: 409,
      body: { error: "w has text typed in its input box that was not sent; nothing was typed. Send or clear that line in its terminal first." },
    });
    expect(typed()).toEqual([]);
  });

  it("refuses to approve a merge on a track that requires signed approvals", async () => {
    const { actions, gh } = await real();
    await expect(actions.approveMerge("o/r#2")).rejects.toThrow(Refusal);
    await expect(actions.approveMerge("o/r#2")).rejects.toThrow(/requires signed merge approvals/);
    expect(gh.merges).toEqual([]);
  });

  describe("approving a merge on the localhost page", () => {
    const PATH = "/api/v1/tickets/approve-merge";
    const URL_OF_2 = "https://github.com/o/r/issues/2";

    /** The real action behind the page, on a ticket in review with an open PR; its track requires signatures or not. */
    async function approving(requireSignature: "true" | "false") {
      const w = await real();
      w.gh.issue("o/r#2").labels = ["klyro:review"];
      w.gh.addPull("o/r#10", { closes: ["o/r#2"] });
      await trackRegistry(w.paths).setSwitch(parseTicketRef("o/r#1"), "requireSignature", requireSignature);
      // POST /admin/sign is there only with an admin service, and asks nothing of it.
      const s = await local({ real: w.actions, admin: new AdminService({} as unknown as AdminDeps) });
      const mac = new SoftAuthenticator(`http://localhost:${s.server.port}`);
      const register = async () => {
        const options = await s.api("/api/v1/passkey/options", {});
        expect((await s.api("/api/v1/passkey/register", { response: mac.register(options.body as never) })).status).toBe(200);
      };
      const sign = async (action: unknown) => {
        const asked = await s.api("/api/v1/admin/sign", { action });
        expect(asked.status).toBe(200);
        return mac.sign(asked.body as never);
      };
      const approvals = async () => Object.keys((JSON.parse(await readFile(join(w.paths.stateDir, "clerk.json"), "utf8").catch(() => "{}")) as { approvals?: object }).approvals ?? {});
      return { ...w, ...s, register, sign, approvals };
    }
    const action = (issue: string) => ({ kind: "approve-merge", issue });

    it("takes none, one over something else, an old one and a used one for nothing, and approves on the right one", async () => {
      const w = await approving("false");
      await w.register();
      const requests = w.gh.requests.length;
      const refused = async (assertion?: unknown) => {
        expect((await w.api(PATH, { issue: "o/r#2", ...(assertion !== undefined ? { assertion } : {}) })).status).toBe(403);
        expect(await w.approvals()).toEqual([]);
        expect(w.gh.requests.length).toBe(requests);
      };
      await refused();
      await refused(await w.sign(action("o/r#3")));
      await refused(await w.sign({ kind: "admin", action: { id: "remote-off" } }));
      const old = await w.sign(action("o/r#2"));
      w.clock.advance(120_001);
      await refused(old);

      // Asked with the issue's URL, sent with its ref.
      const assertion = await w.sign(action(URL_OF_2));
      expect(await w.api(PATH, { issue: "o/r#2", assertion })).toMatchObject({ status: 200, body: { command: "klyro ticket approve-merge o/r#2" } });
      const approved = await w.approvals();
      expect(approved).toHaveLength(1);
      expect((await w.api(PATH, { issue: "o/r#2", assertion })).status).toBe(403);
      expect(await w.approvals()).toEqual(approved);
    });

    it("needs no signature while the Mac has no passkey", async () => {
      const w = await approving("false");
      expect((await w.api(PATH, { issue: "o/r#2" })).status).toBe(200);
      expect(await w.approvals()).toHaveLength(1);
    });

    it("is refused with a right signature too on a track that requires signatures", async () => {
      const w = await approving("true");
      await w.register();
      const answer = await w.api(PATH, { issue: "o/r#2", assertion: await w.sign(action("o/r#2")) });
      expect([answer.status, answer.body.error]).toEqual([409, expect.stringContaining("requires signed merge approvals")]);
      expect(await w.approvals()).toEqual([]);
    });
  });

  it("refuses to set an unreviewed ticket ready, and a status that does not exist", async () => {
    const { actions, gh } = await real();
    await expect(actions.setTicketStatus("o/r#2", "ready")).rejects.toThrow(Refusal);
    await expect(actions.setTicketStatus("o/r#2", "ready")).rejects.toThrow(/brief is not reviewed/);
    await expect(actions.setTicketStatus("o/r#2", "sideways")).rejects.toThrow(InvalidRequest);
    expect(gh.issue("o/r#2").labels).toEqual(["klyro:new"]);
  });

  it("refuses to claim a ticket that is not ready, before it starts anything", async () => {
    const { actions, runner } = await real();
    await expect(actions.claimTicket("o/r#2")).rejects.toThrow(Refusal);
    await expect(actions.claimTicket("o/r#2")).rejects.toThrow(/cannot start/);
    expect(runner.calls.filter((c) => c.program === "tmux" && c.args.includes("new-session"))).toEqual([]);
  });

  it("turns a session's own refusal into a Refusal, so only the action routes answer it with 409", async () => {
    const { actions } = await real();
    const send = vi.spyOn(SessionService.prototype, "send").mockRejectedValue(new SessionError("w-1 shows a Claude Code menu waiting for a choice"));
    try {
      await expect(actions.sendSession("w-1", "hi")).rejects.toThrow(Refusal);
      await expect(actions.sendSession("w-1", "hi")).rejects.toThrow(/menu waiting/);
    } finally {
      send.mockRestore();
    }
  });

  it("passes keep worktree and force through to the session service", async () => {
    const { actions } = await real();
    const stop = vi.spyOn(SessionService.prototype, "stop").mockResolvedValue({ record: { name: "w-1" } } as SessionView);
    try {
      await actions.stopSession("w-1", { keepWorktree: true, force: false });
      await actions.stopSession("w-1", { keepWorktree: false, force: true });
      expect(stop.mock.calls).toEqual([
        ["w-1", { keepWorktree: true, force: false }],
        ["w-1", { keepWorktree: false, force: true }],
      ]);
    } finally {
      stop.mockRestore();
    }
  });
});

describe("a worker started by hand, on a fake GitHub", () => {
  /** Track o/r#1 with ticket o/r#2 in `status`; the session service's start is faked, so no worktree or tmux runs. */
  async function hand(status: string, startError?: unknown, notes: readonly string[] = []) {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#1", { title: "Track", subIssues: ["o/r#2"] });
    gh.addIssue("o/r#2", { title: "Ticket", labels: [`klyro:${status}`] });
    gh.addIssue("o/r#3", { title: "Loose" });
    const paths = await tempPaths();
    const runner = fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running on /tmp/tmux-501/default" } : undefined));
    const deps = { env: { GITHUB_TOKEN: "t" }, paths, run: runner.run, clock: new FakeClock(), github: { fetch: gh.fetch, throttle: false } };
    const actions = portalActions(deps);
    await actions.addTrack("o/r#1");
    const start = vi.spyOn(SessionService.prototype, "startWorker").mockImplementation(async (ref) => {
      if (startError !== undefined) throw startError;
      return { record: { name: `klyro-worker-${ref.key.replace(/[^a-z0-9]/gi, "-")}` }, notes } as unknown as StartedWorker;
    });
    const events = () => new EventBus({ dir: join(paths.stateDir, "events"), clock: deps.clock }).read(parseTicketRef("o/r#1"));
    return { gh, actions, start, events, deps };
  }

  afterEach(() => vi.restoreAllMocks());

  it("names the ticket's parent track and moves a ready ticket to working, telling the track it was claimed", async () => {
    const { gh, actions, start, events } = await hand("ready");
    const started = await actions.startSession("worker", "o/r#2");
    expect(started.lines).toEqual(["Moved o/r#2 from ready to working, so the clerk follows its PR.", "Its track is o/r#1."]);
    expect(start.mock.calls.map(([ref, options]) => [ref.key, options?.track?.key])).toEqual([["o/r#2", "o/r#1"]]);
    expect(gh.issue("o/r#2").labels).toEqual(["klyro:working"]);
    expect((await events()).map((e) => [e.type, e.ticket, e.detail])).toEqual([["claimed", "o/r#2", "worker klyro-worker-o-r-2 started by hand on o/r#2"]]);
  });

  it("shows what the start said of the worker's secrets, and ends the event's detail with it", async () => {
    const { actions, events } = await hand("ready", undefined, ["first note", "second note"]);
    expect((await actions.startSession("worker", "o/r#2")).lines?.slice(2)).toEqual(["  first note", "  second note"]);
    expect((await events()).map((e) => e.detail)).toEqual(["worker klyro-worker-o-r-2 started by hand on o/r#2; secrets: first note; second note"]);
  });

  it("leaves a working ticket's status alone and sends no event, and keeps a named track", async () => {
    const { gh, actions, start, events } = await hand("working");
    await actions.startSession("worker", "o/r#2", "o/r#1");
    expect(start.mock.calls.map(([ref, options]) => [ref.key, options?.track?.key])).toEqual([["o/r#2", "o/r#1"]]);
    expect(gh.issue("o/r#2").labels).toEqual(["klyro:working"]);
    expect(await events()).toEqual([]);
  });

  it("gives a ready ticket back when its worker does not start", async () => {
    const { gh, actions, events } = await hand("ready", new SessionError("3 workers are running, the most maxWorkingSessions allows (3)"));
    await expect(actions.startSession("worker", "o/r#2")).rejects.toThrow("the most maxWorkingSessions allows (3); o/r#2 is ready again");
    expect(gh.issue("o/r#2").labels).toEqual(["klyro:ready"]);
    expect(await events()).toEqual([]);
  });

  it("gives a ready ticket back when the start fails with something other than an Error", async () => {
    const { gh, actions } = await hand("ready", "no Error");
    await expect(actions.startSession("worker", "o/r#2")).rejects.toBe("no Error");
    expect(gh.issue("o/r#2").labels).toEqual(["klyro:ready"]);
  });

  it("starts no worker when a ready ticket cannot be moved to working", async () => {
    const { gh, actions, start, events } = await hand("ready");
    vi.spyOn(TrackService.prototype, "setStatus").mockRejectedValue(new StatusConflictError("o/r#2 is working, not ready"));
    const refused = actions.startSession("worker", "o/r#2");
    await expect(refused).rejects.toThrow("o/r#2 could not be moved from ready to working (o/r#2 is working, not ready); no worker was started, so try again");
    await expect(refused).rejects.toBeInstanceOf(Refusal);
    expect(start).not.toHaveBeenCalled();
    expect(gh.issue("o/r#2").labels).toEqual(["klyro:ready"]);
    expect(await events()).toEqual([]);
  });

  it("starts a worker on an issue with no track, with no track, and says its questions reach no manager", async () => {
    const { actions, start } = await hand("ready");
    const started = await actions.startSession("worker", "o/r#3");
    expect(started.lines).toEqual(["  no track: `klyro worker ask` in this worker reaches no manager; name one with --track <track>"]);
    expect(start.mock.calls.map(([ref, options]) => [ref.key, options?.track])).toEqual([["o/r#3", undefined]]);
  });

  it("leaves a ready ticket ready when no track registered here can follow it", async () => {
    const { gh, actions, start, events } = await hand("ready");
    gh.addIssue("o/r#8", { title: "Not a track here", subIssues: ["o/r#9"] });
    gh.addIssue("o/r#9", { title: "Ticket", labels: ["klyro:ready"] });
    const stays = "  o/r#9 stays ready: the clerk follows only the PRs of tracks registered here";
    expect((await actions.startSession("worker", "o/r#9")).lines).toEqual([
      "  its parent o/r#8 is not a track here",
      "  no track: `klyro worker ask` in this worker reaches no manager; name one with --track <track>",
      stays,
    ]);
    // A named track that is not registered here does not follow it either.
    expect((await actions.startSession("worker", "o/r#9", "o/r#8")).lines).toEqual(["Its track is o/r#8.", "  its parent o/r#8 is not a track here", stays]);
    expect(start).toHaveBeenCalledTimes(2);
    expect(gh.issue("o/r#9").labels).toEqual(["klyro:ready"]);
    expect(await events()).toEqual([]);
  });

  it("leaves a ready ticket ready, and tells no track, when the named track is not its parent", async () => {
    const { gh, actions, events, deps } = await hand("ready");
    gh.addIssue("o/r#8", { title: "Another track", subIssues: [] });
    await actions.addTrack("o/r#8");
    expect((await actions.startSession("worker", "o/r#2", "o/r#8")).lines).toEqual([
      "Its track is o/r#8.",
      "  o/r#2 stays ready: its track is o/r#1, not the one named; stop this worker and start it again without --track",
    ]);
    expect(gh.issue("o/r#2").labels).toEqual(["klyro:ready"]);
    expect(await events()).toEqual([]);
    expect(await new EventBus({ dir: join(deps.paths.stateDir, "events"), clock: deps.clock }).read(parseTicketRef("o/r#8"))).toEqual([]);
  });

  it("says where the ticket is left in a new error, and leaves the start's own error as it was", async () => {
    const slots = new SessionError("no slot");
    const refused = (await hand("ready", slots)).actions.startSession("worker", "o/r#2");
    await expect(refused).rejects.toMatchObject({ message: "no slot; o/r#2 is ready again" });
    await expect(refused).rejects.toBeInstanceOf(Refusal);
    expect(slots.message).toBe("no slot");
    vi.restoreAllMocks();
    // A role's bad settings are a reason too, not a server error.
    await expect((await hand("ready", new RoleError("bad model"))).actions.startSession("worker", "o/r#2")).rejects.toBeInstanceOf(Refusal);
    vi.restoreAllMocks();
    // An unexpected failure is no refusal: the page answers it as a failure of its own.
    const broken = new TypeError("x is not a function");
    const failed = (await hand("ready", broken)).actions.startSession("worker", "o/r#2");
    await expect(failed).rejects.toMatchObject({ message: "x is not a function; o/r#2 is ready again", cause: broken });
    await expect(failed).rejects.not.toBeInstanceOf(Refusal);
    expect(broken.message).toBe("x is not a function");
  });


  it("lets `klyro worker ask` in a worker started without a track find it from the ticket's parent", async () => {
    const { deps, events } = await hand("working");
    const program = buildProgram({
      ...deps,
      env: { ...deps.env, KLYRO_SESSION: "klyro-worker-a", KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2" },
      out: () => {},
      fail: () => {},
      interactive: async () => 0,
      stdin: async () => "",
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "worker", "ask", "Which cache?"]);
    expect((await events()).map((e) => [e.type, e.ticket])).toEqual([["worker-question", "o/r#2"]]);
  });
});

describe("settling a misuse on the localhost page", () => {
  const SESSION = "klyro-worker-o-r-2-0a1b2c";
  const FIRST = "2026-12-10T12:00:00.000Z";
  const PATH = "/api/secrets/misuse/settle";

  it("removes what was shown, answers 409 for what was not, and 400 for anything but the item's own words", async () => {
    const paths = await tempPaths();
    const s = await local({ real: portalActions({ env: {}, paths, run: fakeRunner(() => undefined).run, clock: new FakeClock() }) });
    const file = misuseFile(paths.stateDir);
    const record = JSON.stringify({ version: 1, sessions: [{ session: SESSION, track: "o/r#1", first: FIRST, last: FIRST, secrets: [{ secret: "openai", places: [{ place: "host", host: "x.example.com", count: 1 }, { place: "body", host: "x.example.com", count: 1 }] }] }] });
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(file, record);
    expect(await s.api(PATH, { session: SESSION, seen: `${FIRST} 1` })).toEqual({ status: 409, body: { error: `There are new misuses of ${SESSION}; look again.` } });
    const key = "sk-FAKEKEY0123456789";
    for (const body of [{ session: key, seen: `${FIRST} 2` }, { session: SESSION, seen: key }, { session: SESSION }, { session: SESSION, seen: `${FIRST} 2`, force: true }]) {
      const answer = await s.api(PATH, body);
      expect(answer.status).toBe(400);
      expect(JSON.stringify(answer.body)).not.toContain(key);
    }
    expect((await s.api(PATH, { session: SESSION, seen: `${FIRST} 2` }, { Origin: "http://evil.example" })).status).toBe(403);
    expect(await readFile(file, "utf8")).toBe(record);
    const settled = { status: 200, body: { command: `klyro secret misuse settle ${SESSION}`, text: `The misuses of ${SESSION} are settled.` } };
    expect(await s.api(PATH, { session: SESSION, seen: `${FIRST} 2` })).toEqual(settled);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, sessions: [] });
    expect(await s.api(PATH, { session: SESSION, seen: `${FIRST} 2` })).toEqual(settled);
  });
});

describe("findings on the localhost page, on a fake GitHub", () => {
  const TOKEN = "ghp_findingsPageTestToken0123456789";

  /** Track o/r#1 registered here and open on GitHub, and one open finding of o/r, served by the real actions. */
  async function findings() {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#1", { labels: ["klyro:track"] });
    gh.addIssue("o/other#1", { labels: ["klyro:track"] });
    const paths = await tempPaths();
    const clock = new FakeClock();
    await new TrackRegistry(klyroFiles.tracks(paths.configDir)).add(parseTicketRef("o/r#1"), new Date(clock.now()));
    const deps = { env: { GITHUB_TOKEN: TOKEN }, paths, run: fakeRunner(() => undefined).run, clock, github: { fetch: gh.fetch, throttle: false } };
    const store = findingStore(deps);
    const { finding } = await store.add({ repo: "o/r", priority: "low", file: "src/a.ts", line: 12, what: "the comment about retries is stale", session: "w1" });
    const s = await local({ real: portalActions(deps) });
    const findingsPath = findingsFile(paths.stateDir);
    const file = async () => readFile(findingsPath, "utf8");
    const stored = async () => (JSON.parse(await file()) as { findings: LoggedFinding[] }).findings.find((f) => f.id === finding.id);
    /** Two more open findings of o/r, or of another repo. */
    const more = async (repo = "o/r") => {
      const added = [];
      for (const what of ["an empty list is read twice", "no test for a closed track"]) added.push((await store.add({ repo, priority: "low", file: "src/b.ts", line: 3, what, session: "w1" })).finding);
      return added;
    };
    const all = async () => (JSON.parse(await file()) as { findings: LoggedFinding[] }).findings;
    return { ...s, gh, id: finding.id, finding, stored, file, findingsPath, more, all };
  }

  it("dismisses three at once as the owner, each once, with one reason", async () => {
    const s = await findings();
    const [b, c] = (await s.more()).map((f) => f.id) as [string, string];
    expect(await s.api("/api/findings/dismiss", { id: s.id, others: [b, s.id, c, b], reason: "not worth it" })).toEqual({
      status: 200,
      body: { command: `klyro finding dismiss ${s.id} ${b} ${c} --reason 'not worth it'`, text: `Dismissed ${s.id}, ${b}, ${c}.` },
    });
    expect((await s.all()).map((f) => [f.id, f.dismissed?.by, f.dismissed?.reason])).toEqual([s.id, b, c].map((id) => [id, "owner", "not worth it"]));
  });

  it("dismisses none of three when one is dismissed already, and names it", async () => {
    const s = await findings();
    const [b, c] = (await s.more()).map((f) => f.id) as [string, string];
    expect((await s.api("/api/findings/dismiss", { id: c, reason: "dup" })).status).toBe(200);
    const before = await s.file();
    expect(await s.api("/api/findings/dismiss", { id: s.id, others: [b, c], reason: "no" })).toEqual({ status: 409, body: { error: `${c} is already dismissed: dup; nothing was changed` } });
    expect(await s.file()).toBe(before);
  });

  it("makes one ticket of three: the first is promoted, the others are in it", async () => {
    const s = await findings();
    const [b, c] = (await s.more()) as unknown as [LoggedFinding, LoggedFinding];
    const made = await s.api("/api/findings/promote", { id: s.id, others: [b.id, c.id, b.id, s.id], track: "o/r#1" });
    expect(made.status).toBe(200);
    expect(made.body.command).toBe(`klyro finding promote ${s.id} ${b.id} ${c.id} --track o/r#1`);
    const issue = (await s.stored())?.promoted?.issue ?? "";
    expect(made.body.lines).toEqual([`Linked ${b.id}, ${c.id} to ${issue}.`]);
    expect(s.gh.issue(issue).body).toBe(promotedBody(s.finding, [b, c]));
    expect(s.gh.issue("o/r#1").subIssues).toEqual([issue]);
    expect((await s.stored())?.promoted).toMatchObject({ by: "owner", at: expect.any(String) });
    expect((await s.all()).slice(1).map((f) => [f.id, f.taken?.ticket, f.taken?.by])).toEqual([b.id, c.id].map((id) => [id, issue, "owner"]));
  });

  it("makes no ticket when one of the others is of another repo", async () => {
    const s = await findings();
    const [b] = (await s.more("o/other")).map((f) => f.id) as [string];
    const before = await s.file();
    const refused = await s.api("/api/findings/promote", { id: s.id, others: [b], track: "o/r#1" });
    expect(refused.status).toBe(409);
    expect(String(refused.body.error)).toContain(b);
    expect(String(refused.body.error)).toMatch(/nothing was changed$/);
    expect(s.gh.requests).toEqual([]);
    expect(await s.file()).toBe(before);
  });

  it("promotes a finding as the owner: a klyro:new issue on the track, with the command it stands for", async () => {
    const s = await findings();
    const promoted = await s.api("/api/findings/promote", { id: s.id, track: "o/r#1" });
    expect(promoted.status).toBe(200);
    expect(promoted.body.command).toBe(`klyro finding promote ${s.id} --track o/r#1`);
    expect(String(promoted.body.text)).toMatch(new RegExp(`^Promoted ${s.id} to o/r#`));
    const issue = (await s.stored())?.promoted?.issue ?? "";
    const made = s.gh.issue(issue);
    expect(made.labels).toEqual(["klyro:new"]);
    expect(made.body).toBe(promotedBody(s.finding));
    expect(s.gh.issue("o/r#1").subIssues).toEqual([issue]);
    expect((await s.stored())?.promoted).toMatchObject({ by: "owner", at: expect.any(String) });
  });

  it("finishes a promotion of three by its first id, and answers what became of the others", async () => {
    const s = await findings();
    const all = JSON.parse(await s.file()) as { version: 1; findings: LoggedFinding[] };
    const [first] = all.findings;
    if (first === undefined) throw new Error("no finding");
    const others = ["N-00000b", "N-00000c"].map((id) => ({ ...first, id, what: `thing ${id}` }));
    const body = promotedBody(first, others);
    first.promoted = { track: "o/r#1", by: "m1", startedAt: "2026-12-10T12:00:00.000Z", body, bodyHash: sha256(body) };
    all.findings.push({ ...others[0], dismissed: { at: "2026-12-10T12:00:00.000Z", by: "m1", reason: "dup" } } as LoggedFinding, others[1] as LoggedFinding);
    await writeFile(s.findingsPath, JSON.stringify(all));
    const promoted = await s.api("/api/findings/promote", { id: s.id, track: "o/r#1" });
    const issue = (await s.stored())?.promoted?.issue ?? "";
    expect(promoted.status).toBe(200);
    expect(promoted.body.lines).toEqual([`Linked N-00000c to ${issue}.`, `N-00000b was left as it is; ${issue} still names it.`]);
  });

  it("refuses a track of another repo with promote's own text, before any GitHub call", async () => {
    const s = await findings();
    const refused = await s.api("/api/findings/promote", { id: s.id, track: "o/other#1" });
    expect(refused).toEqual({ status: 409, body: { error: "o/other#1 is not a track of o/r; pick one of: o/r#1" } });
    expect(s.gh.requests).toEqual([]);
  });

  it("refuses a finding dismissed meanwhile, its reason written safe", async () => {
    const s = await findings();
    const all = JSON.parse(await s.file()) as { version: 1; findings: LoggedFinding[] };
    // Stored by hand: dismiss itself would keep the reason as typed, and an older file may hold anything.
    for (const f of all.findings) f.dismissed = { at: "2026-12-10T12:00:00.000Z", by: "m1", reason: "dup \u202e gpj.exe" };
    await writeFile(s.findingsPath, JSON.stringify(all));
    const refused = await s.api("/api/findings/promote", { id: s.id, track: "o/r#1" });
    expect(refused).toEqual({ status: 409, body: { error: `${s.id} is dismissed: dup \\u202e gpj.exe` } });
    expect(JSON.stringify(refused.body)).not.toContain("\u202e");
  });

  it("says to run again when GitHub fails, and never shows the token", async () => {
    const s = await findings();
    s.gh.rateLimitedUntilEpochSeconds = 4_000_000_000;
    const failed = await s.api("/api/findings/promote", { id: s.id, track: "o/r#1" });
    expect(failed.status).toBe(409);
    expect(String(failed.body.error)).toMatch(new RegExp(`run klyro finding promote ${s.id} --track o/r#1 again$`));
    expect(JSON.stringify(failed.body)).not.toContain(TOKEN);
    expect(await s.file()).not.toContain(TOKEN);
  });

  it("dismisses a finding as the owner, and refuses an unknown id or a body its schema does not allow", async () => {
    const s = await findings();
    expect(await s.api("/api/findings/dismiss", { id: s.id, reason: "dup" })).toEqual({
      status: 200,
      body: { command: `klyro finding dismiss ${s.id} --reason dup`, text: `Dismissed ${s.id}.` },
    });
    expect((await s.stored())?.dismissed).toMatchObject({ by: "owner", reason: "dup" });
    expect((await s.api("/api/findings/dismiss", { id: "N-000000", reason: "dup" })).status).toBe(409);
    expect((await s.api("/api/findings/dismiss", { id: "N-zz", reason: "dup" })).status).toBe(400);
    expect((await s.api("/api/findings/dismiss", { id: s.id, reason: "  " })).status).toBe(400);
    expect((await s.api("/api/findings/dismiss", { id: s.id, reason: "dup", by: "m1" })).status).toBe(400);
  });

  it("refuses a dismiss without an origin, from another page, or without X-Klyro, and leaves the finding open", async () => {
    const s = await findings();
    expect((await s.api("/api/findings/dismiss", { id: s.id, reason: "dup" }, { Origin: "http://evil.example" })).status).toBe(403);
    expect((await s.api("/api/findings/dismiss", { id: s.id, reason: "dup" }, { "X-Klyro": "0" })).status).toBe(403);
    const noOrigin = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: s.server.port, path: "/api/findings/dismiss", method: "POST", headers: { Host: `localhost:${s.server.port}`, "X-Klyro": "1", "Content-Type": "application/json" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ id: s.id, reason: "dup" }));
    });
    expect(noOrigin).toBe(403);
    expect((await s.stored())?.dismissed).toBeUndefined();
  });

  it("are local-only in the OpenAPI document", () => {
    const doc = buildOpenApi() as { paths: Record<string, Record<string, Record<string, unknown>>> };
    expect(doc.paths["/findings/promote"]?.post?.["x-klyro-remote"]).toBe("local-only");
    expect(doc.paths["/findings/dismiss"]?.post?.["x-klyro-remote"]).toBe("local-only");
  });
});

describe("naming a track on the localhost page", () => {
  it("sets the name, logs it as the page's, and answers with the command as stored", async () => {
    // Without the action service: naming goes through the settings service.
    const s = await local({ actions: false });
    expect(await s.api("/api/v1/tracks/names")).toEqual({ status: 200, body: { names: [{ ref: "o/r#1", name: "o/r#1", set: false }] } });
    const set = await s.api("/api/v1/tracks/name", { issue: "https://github.com/o/r/issues/1", name: " My  portal " });
    expect(set).toEqual({ status: 200, body: { command: "klyro track name o/r#1 'My portal'", text: 'o/r#1 is now named "My portal".' } });
    expect((await s.api("/api/v1/tracks/names")).body).toEqual({ names: [{ ref: "o/r#1", name: "My portal", set: true }] });
    const cleared = await s.api("/api/v1/tracks/name", { issue: "o/r#1", name: "" });
    expect(cleared.body).toEqual({ command: "klyro track name o/r#1 ''", text: "o/r#1 takes its name from its issue title again." });
    expect((await s.settings.recent()).map(({ by, command }) => [by, command])).toEqual([
      ["page", "klyro track name o/r#1 ''"],
      ["page", "klyro track name o/r#1 'My portal'"],
    ]);
  });

  it("answers 400 with why for a refused name or an unknown track, and changes nothing", async () => {
    const s = await local();
    const before = await readFile(join(s.dir, "tracks.json"), "utf8");
    expect(await s.api("/api/v1/tracks/name", { issue: "o/r#1", name: "a\tb" })).toEqual({
      status: 400,
      body: { error: "a track name holds no tab, newline, control character or hidden direction mark" },
    });
    expect(await s.api("/api/v1/tracks/name", { issue: "o/r#7", name: "x" })).toEqual({ status: 400, body: { error: "o/r#7 is not a track here; add it first" } });
    expect(await readFile(join(s.dir, "tracks.json"), "utf8")).toBe(before);
    expect(await s.settings.recent()).toEqual([]);
  });
});

describe("removing a track on the localhost page", () => {
  async function removal(own: Record<string, string>, config: object = {}) {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#1", { labels: ["klyro:track"] });
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify(config));
    const registry = trackRegistry(paths);
    await registry.add(parseTicketRef("o/r#1"), new Date(0));
    for (const [name, value] of Object.entries(own)) await registry.setSwitch(parseTicketRef("o/r#1"), name, value);
    const actions = portalActions({ env: { GITHUB_TOKEN: "t" }, paths, run: fakeRunner(() => undefined).run, clock: new FakeClock(), github: { fetch: gh.fetch, throttle: false } });
    const s = await local({ real: actions });
    const tracks = () => readFile(klyroFiles.tracks(paths.configDir), "utf8");
    return { gh, tracks, remove: () => s.api("/api/v1/tracks/remove", { issue: "o/r#1" }) };
  }

  it.each([{ gates: { autoMerge: true } }, {}])("refuses one whose own gate is not looser than its default, with the config %j", async (config) => {
    const w = await removal({ requireSignature: "true", autoMerge: "false" }, config);
    const before = await w.tracks();
    expect(await w.remove()).toEqual({
      status: 409,
      body: { error: "o/r#1 has its own autoMerge setting, which removing the track would drop; remove it in a terminal with klyro track remove o/r#1" },
    });
    expect(await w.tracks()).toBe(before);
    expect(w.gh.requests).toEqual([]);
  });

  it.each<Record<string, string>>([{}, { autoMerge: "true" }, { paused: "true" }])("removes one whose own switches are %j", async (own) => {
    const w = await removal(own, { gates: { autoMerge: true } });
    expect((await w.remove()).status).toBe(200);
    expect(JSON.parse(await w.tracks()).tracks).toEqual([]);
  });
});
