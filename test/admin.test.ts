import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_ROLES } from "../src/runtimes/choices.js";
import { runtimeStatuses } from "../src/runtimes/status.js";
import { loadConfig, parseConfig, PERMISSION_MODES, type RawConfig } from "../src/config.js";
import { Inbox } from "../src/decisions/inbox.js";
import { ownerKeyFile, PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { EnrollmentStore, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { obtainCredentials } from "../src/github/codehost.js";
import { githubSignIn } from "../src/github/sign-in.js";
import { FindingStore, findingsFile, type LoggedFinding } from "../src/findings.js";
import { FrictionLog } from "../src/friction.js";
import { MemoryStore, memoryFile } from "../src/memory.js";
import { DIGEST_COST, digestFile, memoryDigest } from "../src/memory-digest.js";
import { createAdminService } from "../src/commands/admin.js";
import { type ContextDeps, clerkStateStore, createInbox, createWebViews, settingsService } from "../src/context.js";
import { OpenSessions } from "../src/web/open-sessions.js";
import { IdentityStore } from "../src/identity/store.js";
import { ClerkStateStore, emptyState, type StallFix } from "../src/pipeline/state.js";
import { reportsDir } from "../src/scorecard.js";
import { LinearConnection } from "../src/linear/connect.js";
import { LinearKey } from "../src/linear/key.js";
import { ServeRecordStore } from "../src/remote/serve.js";
import { SettingsService } from "../src/settings.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { AdminService, configFields, type InProcessAction } from "../src/web/admin.js";
import { ADMIN_ROUTE_IDS, API_ROUTES } from "../src/web/api.js";
import { nowSchema } from "../src/web/schemas.js";
import { type Signal, signalsFile } from "../src/pipeline/signals.js";
import { codeHostViewSchema, configViewSchema, healthSchema, improveSchema, memoryDigestSchema, memoryViewSchema, remoteViewSchema, runtimesViewSchema, settingsHistorySchema } from "../src/web/schemas-admin.js";
import { type RunningInboxServer, startInboxServer } from "../src/web/server.js";
import { configChangeSigned, type DeviceRow, type HealthAction, switchChangeSigned } from "../src/web/shared-admin.js";
import { WebViews } from "../src/web/views.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { appWithKey } from "./app-keys.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { MINIMAL_ENTRIES } from "./runtime-names.js";

const HOST = "mac.tail1234.ts.net";
/** Assertions with no client data to read, and what each route answers to them. */
const MALFORMED = [{}, { response: {} }];
const UNREADABLE = "the passkey response cannot be read";
const servers: RunningInboxServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) await s.close();
});

async function serve(options: { stateName?: string; rulings?: boolean; signInOn?: boolean } = {}) {
  const dir = await tempDir();
  const stateDir = join(dir, options.stateName ?? "state");
  await mkdir(stateDir, { recursive: true });
  const logged: string[] = [];
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(parseTicketRef("o/r#1"), new Date(0));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  // With rulings, the passkey lives in the state folder as Klyro keeps it, with its public copy for repo memory.
  const passkeys = options.rulings === true ? new PasskeyStore(join(stateDir, "passkey.json"), ownerKeyFile(stateDir)) : new PasskeyStore(join(dir, "passkey.json"));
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
  await writeFile(configFile, JSON.stringify({ timeZone: "UTC" }));
  const settings = new SettingsService({ configFile, registry, logFile: join(stateDir, "settings.log"), clock, configDir: dir, pluginDir: pluginDir() });
  const views = new WebViews({
    registry,
    tracks: async () => {
      throw new Error("not signed in to GitHub");
    },
    sessions: async () => ({ list: async () => [] }),
    store: inbox.store,
    settled: async () => false,
    events,
    doctor: async () => [
      { name: "config", status: "ok", detail: "valid" },
      { name: "jobs", status: "warn", detail: "runner not scheduled", fixes: [{ kind: "action", action: "install", label: "Install the scheduled jobs", command: "klyro install" }] },
    ],
    config: async () => (await loadConfig(configFile)).config,
    settings,
    clock,
  });
  const ran: string[] = [];
  const launched: Array<{ args: readonly string[]; log: string }> = [];
  const launch = { error: undefined as string | undefined };
  const serveCalls: string[] = [];
  const records = new ServeRecordStore(join(stateDir, "remote-serve.json"));
  const remoteKeys = new RemoteKeyStore(join(stateDir, "remote-keys.json"), clock);
  const enrollment = new EnrollmentStore(join(stateDir, "remote-enroll.json"), clock);
  const action = (name: InProcessAction) => async () => {
    ran.push(name);
    if (name === "snapshot") throw new Error("snapshots.dir is inside Klyro's state");
    return [`${name} done`];
  };
  /** The reads the track cache keeps, by key, and the keys the page asked for. */
  const kept = new Map<string, unknown>();
  const peeked: string[] = [];
  const cache = {
    peek: async <T>(key: string) => {
      peeked.push(key);
      const value = kept.get(key);
      if (value instanceof Error) throw value;
      return value as T | undefined;
    },
  };
  /** Each program the runtimes' check started, with its arguments; each prints an email. */
  const probed: string[] = [];
  const probeRun = async (name: string, args: readonly string[]) => {
    probed.push([name, ...args].join(" "));
    return { code: 0, stdout: args[0] === "--version" ? "2.1.350" : JSON.stringify({ loggedIn: true, email: "owner@example.com" }), stderr: "owner@example.com" };
  };
  /** The page's read of the sign-in to GitHub: what `gh` answers, its starts, and the requests GitHub got. */
  const signIn = { gh: { code: 0, stdout: "fixture-from-gh", stderr: "fixture-in-stderr" }, starts: [] as string[], requests: 0, gate: undefined as Promise<void> | undefined };
  const ghRun = async (name: string, args: readonly string[]) => {
    signIn.starts.push([name, ...args].join(" "));
    const answer = signIn.gh;
    await signIn.gate;
    return answer;
  };
  const viewerFetch = (async () => {
    signIn.requests += 1;
    return Response.json({ data: { viewer: { login: "octo-owner" }, rateLimit: { remaining: 1, limit: 1, resetAt: "" } } });
  }) as typeof fetch;
  const admin = new AdminService({
    clock,
    codeHost: () => githubSignIn({ env: {}, run: ghRun, credentials: () => obtainCredentials({}, ghRun, { fetch: viewerFetch, throttle: false, onWarn: () => {}, outgoing: undefined }), after: () => () => {} }),
    runtimes: (config, force) => runtimeStatuses({ paths: { cacheDir: join(dir, "cache"), stateDir }, run: probeRun, now: clock.now() }, config, { force }),
    configFile,
    stateDir,
    health: (refresh) => views.checks(refresh),
    actions: {
      "janitor-run": action("janitor-run"),
      "janitor-dry-run": action("janitor-dry-run"),
      "janitor-status": action("janitor-status"),
      snapshot: action("snapshot"),
      triage: action("triage"),
      "triage-resume": action("triage-resume"),
      scorecard: action("scorecard"),
    },
    launch: async (args, log) => {
      if (launch.error !== undefined) throw new Error(launch.error);
      launched.push({ args, log });
      await writeFile(log, "installed runner: every 15 minutes (launchd)\n", { flag: "a" });
    },
    friction: () => new FrictionLog({ stateDir, clock }).read(),
    clerkState: () => clerkStateStore({ paths: { stateDir } }).read(),
    findings: new FindingStore({ stateDir, clock }),
    registry,
    triage: async () => ({ runs: [{ startedAt: clock.now() - 60_000, pending: 2, handled: { fixed: 1, pr: 0, issue: 0, duplicate: 0, declined: 1 }, acted: 1 }], paused: false, idleRuns: 0 }),
    remote: {
      tailscale: {
        self: async () => ({ ipv4: "100.101.1.2", dnsName: HOST, login: "owner@example.com" }),
        serveStatus: async () => (serveCalls.includes("add 8443") ? { TCP: { "8443": { HTTPS: true } }, Web: { [`${HOST}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:6780" } } } } } : {}),
        serveAdd: async (port) => {
          serveCalls.push(`add ${port}`);
        },
        serveRemove: async (port) => {
          serveCalls.push(`remove ${port}`);
        },
      },
      records,
      settings,
      config: async () => (await loadConfig(configFile)).config,
      clock,
    },
    remoteKeys,
    identity: new IdentityStore(stateDir, clock),
    enrollment,
    linearKey: new LinearKey({ paths: { configDir: dir, configFile }, tracks: async () => [], settings }),
    linearConnection: new LinearConnection({ paths: { configDir: dir, configFile }, run: probeRun, tracks: async () => [], settings }),
    linearTracks: async () => [],
    passkeys,
    cache,
    memory: new MemoryStore({ stateDir, clock }),
  });
  const serverDeps = {
    inbox, passkeys, clock, port: 0, views, settings, admin, uiDir: join(dir, "ui"), log: (line: string) => void logged.push(line),
    identity: new IdentityStore(stateDir, clock),
    identityCodes: new EnrollmentStore(join(stateDir, "identity", "enroll.json"), clock),
    // Off whatever the config holds: some tests here break the file on purpose, which turns the real reader on.
    signInConfig: { signInOn: async () => options.signInOn === true },
    openSessions: new OpenSessions({ identity: new IdentityStore(dir, clock), signInConfig: { signInOn: async () => false }, clock }),
  };
  const server = await startInboxServer(serverDeps);
  servers.push(server);
  const origin = `http://localhost:${server.port}`;
  const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Klyro": "1", Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  };
  /** Registers a passkey on the page, as the owner does once. */
  const register = async () => {
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    expect((await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) })).status).toBe(200);
    return key;
  };
  /** Signs one change with `key`, as the page does before it sends it. */
  const sign = async (key: SoftAuthenticator, action: unknown) => {
    const options = await api("/api/admin/sign", { action });
    expect(options.status).toBe(200);
    return key.sign(options.body as { challenge: string });
  };
  return { api, origin, register, sign, dir, stateDir, configFile, passkeys, records, remoteKeys, ran, launched, launch, clock, serveCalls, registry, logged, probed, signIn, kept, peeked, startAgain: () => startInboxServer(serverDeps).then((again) => (servers.push(again), again)) };
}

describe("admin routes", () => {
  it("are all local-only or local-always: none is served over Tailscale without remote.full", () => {
    const admin = ["getHealth", "postHealthAction", "getHealthJobs", "getImprove", "getMemoryDigest", "getMemory", "postMemoryForget", "postMemoryForgetChallenge", "postMemoryRulingChallenge", "postMemoryRuling", "getConfig", "postConfig", "getRemote", "postAdminChallenge", "postAdminAction", "postPasskeyReplace", "postRemoteEnroll", "getLinearKey", "postLinearKey", "getLinearTeams", "postLinearPlan", "postLinearConnection", "getDevices", "postDevices", "getActivity", "getSboms", "getSbomDocument", "getSettingsHistory", "getRuntimes", "getCodeHost", "postRuntimeSignIn", "postCodeHostSignIn", "getRuntimeSignInTerminal"];
    expect([...ADMIN_ROUTE_IDS].sort()).toEqual([...admin].sort());
    for (const id of admin) expect(["local-only", "local-always"], id).toContain(API_ROUTES.find((r) => r.id === id)?.remote);
  });

  it("refuse a request from another page or without the X-Klyro header", async () => {
    const s = await serve();
    expect((await s.api("/api/health/run", { action: "triage" }, { Origin: "http://evil.example" })).status).toBe(403);
    expect((await s.api("/api/admin/config", { key: "maxWorkingSessions", value: "4" }, { "X-Klyro": "0" })).status).toBe(403);
    expect(s.ran).toEqual([]);
  });
});

describe("GET /admin/runtimes", () => {
  const PATH = "/api/admin/runtimes";

  it("answers every configured runtime, and nothing in the request but refresh changes what starts", async () => {
    const s = await serve();
    await writeFile(s.configFile, JSON.stringify({ timeZone: "UTC", runtimes: { cx: { kind: "codex", command: "cx-cli" } } }));
    const answer = await s.api(`${PATH}?refresh=1`);
    expect(answer.status).toBe(200);
    expect(runtimesViewSchema.parse(answer.body).runtimes.map((r) => r.id)).toEqual(["claude-code", "cx"]);
    expect(JSON.stringify(answer.body)).not.toContain("owner@example.com");
    const plain = s.probed.splice(0).sort();
    expect(plain).toContain("cx-cli --version");
    for (const more of ["id=cx", "command=/bin/evil", "args=--evil", "program=evil&force=1"]) {
      expect((await s.api(`${PATH}?refresh=1&${more}`)).body, more).toEqual(answer.body);
      expect(s.probed.splice(0).sort(), more).toEqual(plain);
    }
    // Only 1 forces: an ok answer is kept, so nothing starts.
    await s.api(`${PATH}?refresh=true`);
    expect(s.probed.filter((line) => line.startsWith("claude"))).toEqual([]);
  });

  it("answers as GET /admin/config does on a config that is not JSON, and starts nothing", async () => {
    const s = await serve();
    await writeFile(s.configFile, "{ not json");
    const config = await s.api("/api/admin/config");
    expect(config.status).toBe(400);
    expect(await s.api(PATH)).toEqual(config);
    expect(s.probed).toEqual([]);
  });
});

describe("GET /admin/code-host", () => {
  const PATH = "/api/v1/admin/code-host";
  const read = async (s: Awaited<ReturnType<typeof serve>>, query = "") => {
    const answer = await s.api(`${PATH}${query}`);
    expect(answer.status).toBe(200);
    return codeHostViewSchema.parse(answer.body).signIn;
  };

  it("shows a sign-in made in a terminal at the next read, and shares a read that runs", async () => {
    const s = await serve();
    const signedIn = s.signIn.gh;
    s.signIn.gh = { code: 1, stdout: "", stderr: "not logged in" };
    let release = () => {};
    s.signIn.gate = new Promise((resolve) => {
      release = resolve;
    });
    const service = vi.spyOn(AdminService.prototype, "codeHost");
    const both = Promise.all([read(s), read(s)]);
    await vi.waitFor(() => expect(service).toHaveBeenCalledTimes(2));
    release();
    const [first, second] = await both;
    expect(first.state).toBe("signed-out");
    expect(second).toEqual(first);
    expect(s.signIn.starts.splice(0)).toEqual(["gh auth token"]);
    expect(s.signIn.requests).toBe(0);

    s.signIn.gh = signedIn;
    expect(await read(s)).toMatchObject({ uses: "gh-cli", state: "ok", account: "octo-owner", sessions: "yes" });
    expect(s.signIn.starts).toEqual(["gh auth token", "gh auth token"]);
    expect(s.signIn.requests).toBe(1);
    expect(s.logged.join("\n")).not.toContain("fixture-");
  });

  it("takes nothing from the request", async () => {
    const s = await serve();
    const plain = await read(s);
    const starts = s.signIn.starts.splice(0);
    expect(await read(s, "?command=x&provider=y")).toEqual(plain);
    expect(s.signIn.starts).toEqual(starts);
  });
});

describe("POST /admin/code-host-sign-in", () => {
  // The rest of the route is in code-host-sign-in-route.test.ts, without a port and so without this gate.
  it("needs a session token while sign-in is on, and starts no gh without one", async () => {
    const post = async (signInOn: boolean) => {
      const s = await serve({ signInOn });
      const answer = await s.api("/api/v1/admin/code-host-sign-in", { provider: "github", assertion: {} });
      return { ...answer, starts: s.signIn.starts };
    };
    expect(await post(true)).toEqual({ status: 401, body: { error: "sign in first" }, starts: [] });
    // Past the gate: this server has no sign-ins.
    expect(await post(false)).toEqual({ status: 404, body: { error: "not found" }, starts: [] });
  });
});

describe("Settings > History", () => {
  it("answers the newest 1000 lines of a longer log, and says that it has more", async () => {
    const s = await serve();
    const lines = Array.from({ length: 1001 }, (_, i) => JSON.stringify({ at: "2026-12-10T12:00:00.000Z", by: "cli", command: `klyro x ${i}` }));
    await writeFile(join(s.stateDir, "settings.log"), `${lines.join("\n")}\n`);
    const { status, body } = await s.api("/api/admin/settings-history");
    expect(status).toBe(200);
    const { entries, more } = settingsHistorySchema.parse(body);
    expect([entries.length, more, entries[0]?.command, entries.at(-1)?.command]).toEqual([1000, true, "klyro x 1000", "klyro x 1"]);
  });
});

describe("Health", () => {
  it("lists every check with its fixes, and runs an action with the command it stands for", async () => {
    const s = await serve();
    const health = await s.api("/api/health");
    expect(healthSchema.parse(health.body).checks.find((c) => c.name === "jobs")?.fixes?.[0]).toMatchObject({ kind: "action", action: "install" });
    const ran = await s.api("/api/health/run", { action: "triage" });
    expect(ran.body).toEqual({ command: "klyro triage", ok: true, lines: ["triage done"] });
    // A failure is reported with what to fix, not as a server error.
    const failed = await s.api("/api/health/run", { action: "snapshot" });
    expect(failed.body).toEqual({ command: "klyro snapshot", ok: false, lines: ["snapshots.dir is inside Klyro's state"] });
    expect((await s.api("/api/health/run", { action: "rm -rf" })).status).toBe(400);
  });

  describe("the stall watchdog's fixes", () => {
    const fix = (s: { clock: FakeClock }, minutesAgo: number, over: Partial<StallFix> = {}): StallFix => ({
      at: s.clock.now() - minutesAgo * 60_000,
      session: "klyro-worker-o-r-2",
      track: "o/r#1",
      ticket: "o/r#2",
      cause: "review-finding",
      action: "message",
      what: `fix ${minutesAgo}`,
      outcome: "pending",
      ...over,
    });
    const keep = async (s: { stateDir: string; clock: FakeClock }, ...fixes: StallFix[]) => {
      const state = emptyState();
      state.stallFixes.push(...fixes);
      await new ClerkStateStore(join(s.stateDir, "clerk.json")).write(state, s.clock.now());
    };
    const read = async (s: Awaited<ReturnType<typeof serve>>) => healthSchema.parse((await s.api("/api/health?refresh=1")).body);

    it("are the log's last 100, newest first, each with what the log has of it", async () => {
      const s = await serve();
      const head = "c".repeat(40);
      await keep(s, ...Array.from({ length: 105 }, (_, i) => fix(s, 110 - i)), fix(s, 2, { pr: "o/r#9", head }), fix(s, 1, { pr: "o/r#9", head, action: "raise", outcome: "raised", count: 2 }));
      const { fixes, fixesUnread } = await read(s);
      expect(fixesUnread).toBeUndefined();
      expect(fixes).toHaveLength(100);
      const row = { session: "klyro-worker-o-r-2", track: "o/r#1", ticket: "o/r#2", cause: "review-finding" };
      const at = (minutesAgo: number) => new Date(s.clock.now() - minutesAgo * 60_000).toISOString();
      expect(fixes.slice(0, 3)).toEqual([
        { ...row, at: at(1), pr: "o/r#9", head, action: "raise", what: "fix 1", outcome: "raised", count: 2 },
        { ...row, at: at(2), pr: "o/r#9", head, action: "message", what: "fix 2", outcome: "pending" },
        { ...row, at: at(6), action: "message", what: "fix 6", outcome: "pending" },
      ]);
      expect(fixes.map((f) => Date.parse(f.at))).toEqual(fixes.map((f) => Date.parse(f.at)).sort((a, b) => b - a));
    });

    it("have the title a kept read of their track holds, each track read once and nothing asked of GitHub", async () => {
      const s = await serve();
      s.kept.set("track:o/r#1", {
        tickets: [
          { ref: { owner: "o", repo: "r", number: 2 }, title: "<b>Fix</b> the build" },
          { ref: { owner: "o", repo: "r", number: 3 }, title: "  " },
        ],
      });
      const managers: Partial<StallFix> = { session: "klyro-manager-o-r-1", cause: "ready-short", action: "report", outcome: "reported" };
      const { ticket: _, ...noTicket } = fix(s, 1, managers);
      await keep(
        s,
        fix(s, 7),
        fix(s, 6, { ticket: "O/R#2", track: "O/R#1" }),
        fix(s, 5, { ticket: "o/r#3" }),
        fix(s, 4, { track: "o/other#1", ticket: "o/other#2" }),
        fix(s, 3, { ticket: "not a ref" }),
        fix(s, 2, { track: "not a ref" }),
        noTicket,
      );
      const { fixes } = await read(s);
      expect(fixes.map((f) => [f.what, f.title])).toEqual([
        ["fix 1", undefined],
        ["fix 2", undefined],
        ["fix 3", undefined],
        ["fix 4", undefined],
        ["fix 5", undefined],
        ["fix 6", "<b>Fix</b> the build"],
        ["fix 7", "<b>Fix</b> the build"],
      ]);
      // The cache is asked with `peek` alone, which calls no tracker, and the views' own track reads throw here.
      expect(s.peeked.sort()).toEqual(["track:o/other#1", "track:o/r#1"]);
    });

    it("are there with no title when the kept read cannot be opened, and so are the checks", async () => {
      const s = await serve();
      s.kept.set("track:o/r#1", new Error("EACCES"));
      await keep(s, fix(s, 1));
      const { fixes, checks } = await read(s);
      expect(fixes.map((f) => [f.what, f.title])).toEqual([["fix 1", undefined]]);
      expect(checks.length).toBeGreaterThan(0);
    });

    it("are none with no clerk.json, and say so when it is there and cannot be opened", async () => {
      const s = await serve();
      const none = await read(s);
      expect(none.fixes).toEqual([]);
      expect(none).not.toHaveProperty("fixesUnread");
      // A folder where the file should be: the read throws, and the page still answers.
      await mkdir(join(s.stateDir, "clerk.json"));
      const unread = await read(s);
      expect([unread.fixes, unread.fixesUnread]).toEqual([[], true]);
      expect(unread.checks.map((c) => c.name)).toEqual(none.checks.map((c) => c.name));
      expect(unread.checks.length).toBeGreaterThan(0);
    });
  });

  describe("the signals", () => {
    const HOUR = 60 * 60_000;
    const read = async (s: Awaited<ReturnType<typeof serve>>) => healthSchema.parse((await s.api("/api/health?refresh=1")).body);
    const keep = (s: { stateDir: string }, signals: readonly unknown[], version = 1) => writeFile(signalsFile(s.stateDir), JSON.stringify({ version, signals }));
    const conflicts = (n: number, raisedAt: number, over: Partial<Signal> = {}): Signal => ({ kind: "conflicted-often", ticket: `o/r#${n}`, track: "o/r#1", pr: `o/r#${n + 1000}`, count: 3, level: 3, since: raisedAt, raisedAt, ...over });

    it("come with the newest change first, a title from the kept read of their track, and one sentence", async () => {
      const s = await serve();
      s.kept.set("track:o/r#1", { tickets: [{ ref: { owner: "o", repo: "r", number: 2 }, title: "<b>Fix</b> the build" }] });
      const now = s.clock.now();
      const at = (hours: number) => new Date(now - hours * HOUR).toISOString();
      await keep(s, [
        conflicts(3, now - 5 * HOUR),
        conflicts(2, now - 9 * HOUR, { count: 5, level: 5, worseAt: now - HOUR }),
        { kind: "holds-up-many", ticket: "o/other#7", count: 4, level: 4, since: now - 27 * HOUR, raisedAt: now - 3 * HOUR },
        // Not raised yet: it waits for its 24 hours.
        { kind: "holds-up-many", ticket: "o/r#8", track: "o/r#1", count: 6, since: now - HOUR },
        { kind: "many-review-rounds", ticket: "o/r#4", track: "o/r#1", pr: "o/r#1004", count: 6, level: 5, since: now - 4 * HOUR, raisedAt: now - 4 * HOUR },
      ]);
      const { signals, signalsUnread } = await read(s);
      expect(signalsUnread).toBeUndefined();
      expect(signals).toEqual([
        { kind: "conflicted-often", ticket: "o/r#2", title: "<b>Fix</b> the build", track: "o/r#1", pr: "o/r#1002", count: 5, since: at(9), worseAt: at(1), text: "o/r#1002 had merge conflicts on 5 different commits" },
        { kind: "holds-up-many", ticket: "o/other#7", count: 4, since: at(27), text: "4 open tickets wait on o/other#7" },
        { kind: "many-review-rounds", ticket: "o/r#4", track: "o/r#1", pr: "o/r#1004", count: 6, since: at(4), text: "Reviewers asked for changes 6 times on o/r#1004" },
        { kind: "conflicted-often", ticket: "o/r#3", track: "o/r#1", pr: "o/r#1003", count: 3, since: at(5), text: "o/r#1003 had merge conflicts on 3 different commits" },
      ]);
    });

    it("show an approved pull request that does not merge with the reason, and none before it is raised", async () => {
      const s = await serve();
      const now = s.clock.now();
      const waits = (n: number, over: Partial<Signal>): Signal => ({ kind: "approved-not-merged", ticket: `o/r#${n}`, track: "o/r#1", pr: `o/r#${n + 1000}`, why: "quality-gate", count: 2, since: now - 2 * HOUR, ...over });
      await keep(s, [waits(2, {}), waits(3, { count: 4, level: 3, since: now - 4 * HOUR, raisedAt: now - HOUR })]);
      expect((await read(s)).signals).toEqual([
        {
          kind: "approved-not-merged",
          ticket: "o/r#3",
          track: "o/r#1",
          pr: "o/r#1003",
          count: 4,
          since: new Date(now - 4 * HOUR).toISOString(),
          text: "o/r#1003 has been approved for at least 4 hours and has not merged: the quality gate has not passed",
        },
      ]);
    });

    it("show one about the computer with no ticket, title, track or pull request", async () => {
      const s = await serve();
      const now = s.clock.now();
      await keep(s, [{ kind: "overloaded", process: "node", count: 4, level: 3, since: now - 4 * HOUR, raisedAt: now - HOUR }]);
      expect((await read(s)).signals).toEqual([
        { kind: "overloaded", count: 4, since: new Date(now - 4 * HOUR).toISOString(), text: "This computer has been overloaded for at least 4 hours; node uses the most CPU time" },
      ]);
    });

    it("show one about a runtime's weekly usage with the runtime, and without a ticket or the percentage as a field", async () => {
      const s = await serve();
      const now = s.clock.now();
      await keep(s, [{ kind: "usage-running-out", runtime: "codex", used: 60, count: 120, level: 120, since: now - HOUR, raisedAt: now - HOUR }]);
      expect((await read(s)).signals).toEqual([
        { kind: "usage-running-out", runtime: "codex", count: 120, since: new Date(now - HOUR).toISOString(), text: "Codex CLI has used 60% of its weekly usage; at this pace it runs out before the reset" },
      ]);
    });

    it("are the 100 with the newest change", async () => {
      const s = await serve();
      const now = s.clock.now();
      await keep(s, Array.from({ length: 101 }, (_, i) => conflicts(i + 2, now - (101 - i) * HOUR)));
      const { signals } = await read(s);
      expect(signals).toHaveLength(100);
      expect([signals[0]?.ticket, signals[99]?.ticket]).toEqual(["o/r#102", "o/r#3"]);
    });

    it("are none with no file, and say so when the file is there and cannot be used", async () => {
      const s = await serve();
      const none = await read(s);
      expect(none.signals).toEqual([]);
      expect(none).not.toHaveProperty("signalsUnread");
      await writeFile(signalsFile(s.stateDir), "not json");
      expect(await read(s)).toMatchObject({ signals: [], signalsUnread: true });
      await keep(s, [conflicts(2, s.clock.now())], 2);
      const other = await read(s);
      expect(other).toMatchObject({ signals: [], signalsUnread: true });
      expect(other.checks.length).toBeGreaterThan(0);
    });
  });

  it("starts install apart from the server and shows its output", async () => {
    const s = await serve();
    const started = await s.api("/api/health/run", { action: "install" satisfies HealthAction });
    expect(started.body).toMatchObject({ command: "klyro install", ok: true, started: true });
    expect(s.launched.map((l) => l.args)).toEqual([["install"]]);
    expect(s.launched[0]?.log).toBe(join(s.stateDir, "admin", "jobs.log"));
    expect((await s.api("/api/health/jobs")).body).toMatchObject({ run: { command: "klyro install", lines: ["installed runner: every 15 minutes (launchd)"] } });
    expect((started.body.lines as string[]).join(" ")).toContain(`${join(s.stateDir, "admin", "jobs.log")}. If this page does not come back, run \`klyro install\``);
  });

  it("refuses a second install or uninstall within 2 minutes of the last one", async () => {
    const s = await serve();
    expect((await s.api("/api/health/run", { action: "install" })).body).toMatchObject({ ok: true });
    s.clock.advance(60_000);
    const again = await s.api("/api/health/run", { action: "uninstall" });
    expect(again.body).toMatchObject({ ok: false, lines: [expect.stringContaining("started less than 2 minutes ago")] });
    expect(s.launched).toHaveLength(1);
    s.clock.advance(61_000);
    expect((await s.api("/api/health/run", { action: "uninstall" })).body).toMatchObject({ ok: true, started: true });
    expect(s.launched.map((l) => l.args)).toEqual([["install"], ["uninstall"]]);
  });

  it("starts only one of two installs sent at once", async () => {
    const s = await serve();
    const both = await Promise.all([s.api("/api/health/run", { action: "install" }), s.api("/api/health/run", { action: "uninstall" })]);
    expect(both.map((r) => (r.body as { ok: boolean }).ok).sort()).toEqual([false, true]);
    expect(s.launched).toHaveLength(1);
  });

  it("reports a launch that fails, and leaves no started record", async () => {
    const s = await serve();
    s.launch.error = "systemd-run: not found";
    const failed = await s.api("/api/health/run", { action: "install" });
    expect(failed.body).toMatchObject({ ok: false, lines: ["`klyro install` did not start: systemd-run: not found"] });
    expect(failed.body).not.toHaveProperty("started");
    expect((await s.api("/api/health/jobs")).body).toEqual({});
    // Nothing started, so a retry is not held back.
    s.launch.error = undefined;
    expect((await s.api("/api/health/run", { action: "install" })).body).toMatchObject({ ok: true, started: true });
  });
});

describe("Improve", () => {
  it("shows the friction log with outcomes, the triage runs and the newest scorecard", async () => {
    const s = await serve();
    const log = new FrictionLog({ stateDir: s.stateDir, clock: new FakeClock() });
    const open = await log.add({ session: "klyro-worker-o-r-2", what: "npm ci was slow", status: "open" });
    const fixed = await log.add({ session: "klyro-worker-o-r-3", what: "gh pr view failed", status: "worked-around" });
    await log.handle(fixed, "pr", "https://github.com/o/klyro/pull/9", "klyro-triage");
    await mkdir(join(s.stateDir, "reports"), { recursive: true });
    await writeFile(join(s.stateDir, "reports", "scorecard-2026-12-01.md"), "# old\n");
    await writeFile(join(s.stateDir, "reports", "scorecard-2026-12-08.md"), "# Scorecard\n- 3 merged\n");
    const view = improveSchema.parse((await s.api("/api/improve")).body);
    expect(view.pending).toBe(1);
    expect(view.friction.map((f) => [f.id, f.handled?.outcome])).toEqual([
      [fixed, "pr"],
      [open, undefined],
    ]);
    expect(view.runs[0]).toMatchObject({ pending: 2, acted: 1 });
    expect(view.scorecard?.text).toBe("# Scorecard\n- 3 merged\n");
  });
});

describe("Improve: findings", () => {
  const AT = "2026-12-10T12:00:00.000Z";
  const finding = (id: string, extra: Partial<LoggedFinding> = {}): LoggedFinding => ({
    id,
    repo: "o/r",
    priority: "low",
    file: "src/a.ts",
    line: 12,
    what: "the comment about retries is stale",
    seen: [
      { at: AT, session: "w1" },
      { at: "2026-12-11T12:00:00.000Z", session: "w2" },
    ],
    ...extra,
  });
  const promoted = { track: "o/r#1", by: "m1", startedAt: AT, body: "b", bodyHash: "0".repeat(64) };
  const store = (stateDir: string, findings: LoggedFinding[]) => writeFile(findingsFile(stateDir), JSON.stringify({ version: 1, findings }));

  it("lists only the open findings, each with the tracks of its own repo, and calls no GitHub", async () => {
    const s = await serve();
    await s.registry.add(parseTicketRef("o/other#5"), new Date(0));
    await s.registry.add(parseTicketRef("O/R#7"), new Date(0));
    await store(s.stateDir, [
      finding("N-aaaaaa"),
      finding("N-bbbbbb", { dismissed: { at: AT, by: "owner", reason: "fine" } }),
      finding("N-cccccc", { promoted: { ...promoted, issue: "o/r#8", url: "u", at: AT } }),
    ]);
    const view = improveSchema.parse((await s.api("/api/improve")).body);
    expect(view.findingsError).toBeUndefined();
    expect(view.findings).toEqual([
      {
        id: "N-aaaaaa",
        repo: "o/r",
        priority: "low",
        where: "src/a.ts:12",
        what: "the comment about retries is stale",
        seen: 2,
        firstSeen: AT,
        lastSeen: "2026-12-11T12:00:00.000Z",
        tracks: ["o/r#1", "O/R#7"],
        related: [
          { kind: "finding", label: "N-aaaaaa", href: "/system?tab=improve&finding=N-aaaaaa" },
          { kind: "ticket", label: "Ticket", missing: "not promoted" },
        ],
      },
    ]);
    for (const f of view.findings) for (const l of f.related ?? []) if (l.href !== undefined) expect(l.href).toMatch(/^(\/system\?tab=improve&finding=N-[0-9a-f]{6}$|https:\/\/github\.com\/)/);
  });

  it("shows a finding a ticket took in with its ticket and no track, and leaves a fixed one out", async () => {
    const s = await serve();
    await s.registry.add(parseTicketRef("O/R#7"), new Date(0));
    await store(s.stateDir, [
      finding("N-aaaaaa", { taken: { ticket: "o/r#2", by: "m1", at: AT } }),
      finding("N-bbbbbb", { fixed: { ticket: "o/r#2", pr: "o/r#9", at: AT } }),
    ]);
    const { findings } = improveSchema.parse((await s.api("/api/improve")).body);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ id: "N-aaaaaa", taken: { ticket: "o/r#2" }, tracks: [] });
    expect(findings[0]?.related).toEqual([
      { kind: "finding", label: "N-aaaaaa", href: "/system?tab=improve&finding=N-aaaaaa" },
      { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" },
    ]);
  });

  it("counts the findings that expired in the last 30 days, and lists none of them", async () => {
    const s = await serve();
    const expired = (id: string, daysAgo: number) =>
      finding(id, { seen: [{ at: "2026-10-01T12:00:00.000Z", session: "w1" }], expired: { at: new Date(new FakeClock().now() - daysAgo * 24 * 60 * 60_000).toISOString(), days: 30 } });
    const view = async (findings: LoggedFinding[]) => {
      await store(s.stateDir, findings);
      return improveSchema.parse((await s.api("/api/improve")).body);
    };
    expect(await view([finding("N-aaaaaa"), expired("N-bbbbbb", 31)])).not.toHaveProperty("expired");
    expect((await view([expired("N-bbbbbb", 30)])).expired).toEqual({ count: 1 });
    const several = await view([finding("N-aaaaaa"), expired("N-bbbbbb", 1), expired("N-cccccc", 2)]);
    expect(several.expired).toEqual({ count: 2 });
    expect(several.findings.map((f) => f.id)).toEqual(["N-aaaaaa"]);
    await writeFile(findingsFile(s.stateDir), "{ broken");
    const broken = improveSchema.parse((await s.api("/api/improve")).body);
    expect(broken.findingsError).toBeDefined();
    expect(broken).not.toHaveProperty("expired");
  });

  it("writes a hidden or bidi character in a finding as its escape", async () => {
    const s = await serve();
    await store(s.stateDir, [finding("N-aaaaaa", { what: "safe \u202e txt.exe" })]);
    const view = improveSchema.parse((await s.api("/api/improve")).body);
    expect(view.findings[0]?.what).toBe("safe \\u202e txt.exe");
    for (const f of view.findings) for (const l of f.related ?? []) if (l.href !== undefined) expect(l.href).toMatch(/^(\/system\?tab=improve&finding=N-[0-9a-f]{6}$|https:\/\/github\.com\/)/);
  });

  it("offers only its own track to an unfinished promotion that has an issue", async () => {
    const s = await serve();
    await s.registry.add(parseTicketRef("o/r#3"), new Date(0));
    await store(s.stateDir, [finding("N-aaaaaa", { promoted: { ...promoted, track: "o/r#3", issue: "o/r#9" } }), finding("N-bbbbbb", { promoted })]);
    const view = improveSchema.parse((await s.api("/api/improve")).body);
    expect(view.findings.map((f) => [f.id, f.promotion, f.tracks])).toEqual([
      ["N-aaaaaa", { track: "o/r#3", issue: "o/r#9" }, ["o/r#3"]],
      // No issue yet: any track of its repo will do.
      ["N-bbbbbb", { track: "o/r#1" }, ["o/r#1", "o/r#3"]],
    ]);
    for (const f of view.findings) for (const l of f.related ?? []) if (l.href !== undefined) expect(l.href).toMatch(/^(\/system\?tab=improve&finding=N-[0-9a-f]{6}$|https:\/\/github\.com\/)/);
  });

  it("still answers with the rest of the page when findings.json cannot be read", async () => {
    const s = await serve();
    const entry = await new FrictionLog({ stateDir: s.stateDir, clock: new FakeClock() }).add({ session: "klyro-worker-o-r-2", what: "npm ci was slow", status: "open" });
    await writeFile(findingsFile(s.stateDir), "not json");
    const answer = await s.api("/api/improve");
    expect(answer.status).toBe(200);
    const view = improveSchema.parse(answer.body);
    expect(view.findings).toEqual([]);
    expect(view.findingsError).toContain("findings.json");
    expect(view.runs).toHaveLength(1);
    expect(view.friction.map((f) => f.id)).toEqual([entry]);
  });

  it("lists the findings with no tracks offered when tracks.json cannot be read", async () => {
    const s = await serve();
    await store(s.stateDir, [finding("N-aaaaaa")]);
    await writeFile(join(s.dir, "tracks.json"), "not json");
    const registryError = await s.registry.list().then(
      () => "",
      (e: Error) => e.message,
    );
    expect(registryError).not.toBe("");
    const answer = await s.api("/api/improve");
    expect(answer.status).toBe(200);
    const view = improveSchema.parse(answer.body);
    expect(view.findings.map((f) => [f.id, f.tracks])).toEqual([["N-aaaaaa", []]]);
    expect(view.findingsError).toBe(registryError);
    // Both unreadable: the findings.json message only.
    await writeFile(findingsFile(s.stateDir), "not json");
    const both = improveSchema.parse((await s.api("/api/improve")).body);
    expect(both.findingsError).toContain("findings.json");
    expect(both.findingsError).not.toBe(registryError);
    for (const f of view.findings) for (const l of f.related ?? []) if (l.href !== undefined) expect(l.href).toMatch(/^(\/system\?tab=improve&finding=N-[0-9a-f]{6}$|https:\/\/github\.com\/)/);
  });

  it("links each finding to its row, and an unfinished promotion to its track and issue", async () => {
    const s = await serve();
    await s.registry.add(parseTicketRef("o/r#3"), new Date(0));
    await store(s.stateDir, [finding("N-aaaaaa", { promoted: { ...promoted, track: "o/r#3", issue: "o/r#9" } }), finding("N-bbbbbb", { promoted })]);
    const view = improveSchema.parse((await s.api("/api/improve")).body);
    expect(view.findings.map((f) => [f.id, f.related])).toEqual([
      [
        "N-aaaaaa",
        [
          { kind: "finding", label: "N-aaaaaa", href: "/system?tab=improve&finding=N-aaaaaa" },
          { kind: "track", label: "o/r#3", href: "https://github.com/o/r/issues/3" },
          { kind: "ticket", label: "o/r#9", href: "https://github.com/o/r/issues/9" },
        ],
      ],
      [
        "N-bbbbbb",
        [
          { kind: "finding", label: "N-bbbbbb", href: "/system?tab=improve&finding=N-bbbbbb" },
          { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
          { kind: "ticket", label: "Ticket", missing: "promoted; no issue made yet" },
        ],
      ],
    ]);
    for (const f of view.findings) for (const l of f.related ?? []) if (l.href !== undefined) expect(l.href).toMatch(/^(\/system\?tab=improve&finding=N-[0-9a-f]{6}$|https:\/\/github\.com\/)/);
  });

  it("never turns a stored promotion that is not a ticket ref into a link", async () => {
    const s = await serve();
    await store(s.stateDir, [finding("N-aaaaaa", { promoted: { ...promoted, track: "javascript:alert(1)", issue: "/Users/someone/.local/state/klyro/findings.json" } })]);
    const view = improveSchema.parse((await s.api("/api/improve")).body);
    expect(view.findings.map((f) => f.related)).toEqual([
      [
        { kind: "finding", label: "N-aaaaaa", href: "/system?tab=improve&finding=N-aaaaaa" },
        { kind: "track", label: "Track", missing: "not a ticket ref" },
        { kind: "ticket", label: "Ticket", missing: "not a ticket ref" },
      ],
    ]);
    for (const f of view.findings) for (const l of f.related ?? []) if (l.href !== undefined) expect(l.href).toMatch(/^(\/system\?tab=improve&finding=N-[0-9a-f]{6}$|https:\/\/github\.com\/)/);
  });
});

describe("the config keys", () => {
  it("covers every key in the config schema, with its type", () => {
    const fields = configFields(parseConfig({ timeZone: "UTC" }), { timeZone: "UTC" });
    const keys = fields.map((f) => f.key);
    const leaves = (value: unknown, path: string[]): string[] =>
      typeof value === "object" && value !== null && !Array.isArray(value) && path.join(".") !== "sessions.agents" && path.join(".") !== "providers.repoCodeHosts" && path.join(".") !== "runtimes" && path.join(".") !== "awayHours"
        ? Object.entries(value).flatMap(([k, v]) => leaves(v, [...path, k]))
        : [path.join(".")];
    // The claude-code runtime's settings lie under the `runtimes` record, so the config's own leaves do not name them.
    const claudeCode = ["runtimes.claude-code.command", "runtimes.claude-code.permissionMode", "runtimes.claude-code.plugin"];
    expect(keys.sort()).toEqual([...leaves(parseConfig({}), []).filter((k) => k !== "version"), ...claudeCode].sort());
    const byKey = new Map(fields.map((f) => [f.key, f]));
    expect(byKey.get("maxWorkingSessions")).toMatchObject({ type: "integer", min: 1, max: 20, group: "general", set: false, value: "3" });
    expect(byKey.get("timeZone")).toMatchObject({ type: "string", set: true, value: '"UTC"' });
    expect(byKey.get("runtimes")).toMatchObject({ type: "object", default: "{}", signed: true, readOnly: "Change a runtime under Safety in Settings." });
    expect(byKey.get("defaultRuntime")).toMatchObject({ type: "string", default: '"claude-code"', signed: true });
    expect(byKey.get("sessions.worker.runtime")).toMatchObject({ type: "string", nullable: true, signed: true });
    // The old keys are still read but the page never sets them: runtimes.claude-code does.
    for (const old of ["sessions.claude", "sessions.permissionMode", "sessions.plugin"]) expect(byKey.has(old), old).toBe(false);
    expect(byKey.get("qualityGate.requiredScanners")).toMatchObject({ type: "list", choices: ["gitleaks", "osv-scanner", "semgrep", "cve-lite"], signed: true });
    expect(byKey.get("awayHours")).toMatchObject({ type: "object", nullable: true, signed: false });
    expect(byKey.get("sessions.agents")?.readOnly).toBeDefined();
    // Each effort is a select of its role's runtime's levels, as it was while the schema held them as an enum.
    for (const key of ["sessions.manager.effort", "sessions.worker.effort", "sessions.worker.small.effort", "sessions.triage.effort", "sessions.track-author.effort"]) {
      expect(byKey.get(key), key).toMatchObject({ type: "enum", nullable: true, choices: ["low", "medium", "high", "xhigh", "max"] });
    }
    // A runtime that takes only listed models makes each of its models a select too; claude-code keeps the effort levels.
    const fake = configFields(parseConfig({ timeZone: "UTC" }), { timeZone: "UTC" }, (id) =>
      id === "claude-code"
        ? { catalog: { models: ["m1"], acceptsOtherModels: false, effortLevels: [] }, capabilities: new Set(), sessionRoles: SESSION_ROLES }
        : { catalog: { models: [], acceptsOtherModels: true, effortLevels: [] }, capabilities: new Set(), sessionRoles: SESSION_ROLES },
    );
    const fakeKey = new Map(fake.map((f) => [f.key, f]));
    for (const key of ["sessions.manager.model", "sessions.worker.small.model", "inbox.blindPickModel"]) expect(fakeKey.get(key), key).toMatchObject({ type: "enum", choices: ["m1"] });
    expect(fakeKey.get("sessions.worker.effort")).toMatchObject({ type: "enum", choices: [], readOnly: "This role's runtime has no effort setting." });
    expect(byKey.get("sessions.worker.effort")?.readOnly).toBeUndefined();
    // claude-code takes any model id, so each model stays free text.
    for (const key of ["sessions.manager.model", "sessions.worker.model", "sessions.worker.small.model", "sessions.triage.model", "sessions.track-author.model", "inbox.blindPickModel"]) {
      expect(byKey.get(key), key).toMatchObject({ type: "string", nullable: true });
    }
    expect(byKey.get("janitor.warnGb")).toMatchObject({ type: "number", group: "janitor" });
    expect(byKey.get("watchdog.autoFix")).toMatchObject({ type: "boolean", set: false, value: "true" });
    expect(byKey.get("watchdog.capPerHour")).toMatchObject({ type: "integer", min: 1, max: 6, set: false, value: "1" });
    expect(byKey.get("watchdog.stopAfter")).toMatchObject({ type: "integer", min: 1, max: 10, set: false, value: "2" });
    expect(byKey.get("updates.channel")).toMatchObject({ type: "enum", group: "updates", choices: ["branch", "release"], default: '"release"', signed: true });
    expect(byKey.get("updates.auto")).toMatchObject({ type: "boolean", group: "updates", signed: true });
    expect(byKey.get("updates.intervalMinutes")).toMatchObject({ type: "integer", group: "updates", signed: false });
    const defaults = new Map(configFields(parseConfig({}), {}).map((f) => [f.key, f]));
    expect(defaults.get("providers.tracker")).toMatchObject({ type: "enum", choices: ["github", "linear"], signed: true });
    expect(defaults.get("providers.codeHost")).toMatchObject({ type: "enum", choices: ["github"], signed: true });
    expect(defaults.get("providers.repoCodeHosts")).toMatchObject({ type: "object", default: "{}", signed: true });
  });

  it("marks a gate looser than its default, and no other field", () => {
    const looser = (raw: RawConfig) => configFields(parseConfig(raw), raw).filter((f) => "looser" in f).map((f) => [f.key, f.looser]);
    expect(looser({ gates: { autoMerge: true, requireSignature: false } }).sort()).toEqual([["gates.autoMerge", true], ["gates.requireSignature", true]]);
    expect(looser({ gates: { acceptResults: "auto" } })).toEqual([["gates.acceptResults", true]]);
    expect(looser({ gates: { acceptResults: "ask" } })).toEqual([]);
    expect(looser({ gates: { sensitiveExcept: ["build.ts"] } })).toEqual([["gates.sensitiveExcept", true]]);
    expect(looser({ gates: { sensitiveExcept: [] } })).toEqual([]);
    expect(looser({ gates: { folderTrust: ["o/r"] } })).toEqual([["gates.folderTrust", true]]);
    expect(looser({ gates: { folderTrust: [] } })).toEqual([]);
    for (const name of ["messagePeople", "breakingChanges"]) {
      expect(looser({ gates: { [name]: "decide" } })).toEqual([[`gates.${name}`, true]]);
      expect(looser({ gates: { [name]: "ask" } })).toEqual([]);
    }
    expect(looser({ selfImprovement: { autoMerge: true } })).toEqual([["selfImprovement.autoMerge", true]]);
    expect(looser({ selfImprovement: { requireSignature: false } })).toEqual([["selfImprovement.requireSignature", true]]);
    expect(looser({ selfImprovement: { requireSignature: true } })).toEqual([]);
    expect(looser({ selfImprovement: { qualityGate: false } })).toEqual([["selfImprovement.qualityGate", true]]);
    expect(looser({ selfImprovement: { qualityGate: true } })).toEqual([]);
    expect(looser({})).toEqual([]);
    expect(looser({ gates: { autoMerge: false, requireSignature: true } })).toEqual([]);
  });

  describe("the claude-code runtime's settings", () => {
    const COMMAND = "runtimes.claude-code.command";
    const MODE = "runtimes.claude-code.permissionMode";
    const PLUGIN = "runtimes.claude-code.plugin";
    const fieldsOf = (raw: RawConfig) => configFields(parseConfig(raw), raw);
    const shown = (raw: RawConfig) =>
      Object.fromEntries(
        fieldsOf(raw)
          .filter((f) => f.key.startsWith("runtimes."))
          .map((f) => [f.key, [f.value, f.default, f.set]]),
      );

    it("are listed straight after runtimes, at their defaults", () => {
      const fields = fieldsOf({});
      const at = fields.findIndex((f) => f.key === "runtimes");
      const common = { group: "runtimes", set: false, signed: true };
      expect(fields.slice(at + 1, at + 4)).toEqual([
        { ...common, key: COMMAND, type: "string", nullable: false, value: '"claude"', default: '"claude"' },
        { ...common, key: MODE, type: "enum", nullable: true, choices: [...PERMISSION_MODES], value: "null", default: "null" },
        { ...common, key: PLUGIN, type: "boolean", nullable: false, value: "true", default: "true" },
      ]);
      expect(PERMISSION_MODES).toHaveLength(6);
      expect(fields.filter((f) => f.key.startsWith("runtimes."))).toHaveLength(3);
    });

    it("show the value in use, whichever key sets it, and an old one only for the id claude-code", () => {
      const wanted = {
        [COMMAND]: ['"/opt/claude"', '"claude"', true],
        [MODE]: ['"plan"', "null", true],
        [PLUGIN]: ["false", "true", true],
      };
      const settings = { command: "/opt/claude", permissionMode: "plan", plugin: false };
      const old = { sessions: { claude: "/opt/claude", permissionMode: "plan", plugin: false } };
      expect(shown(old)).toEqual(wanted);
      expect(fieldsOf(old).find((f) => f.key === "runtimes")).toMatchObject({ value: "{}", set: false });
      for (const key of ["sessions.claude", "sessions.permissionMode", "sessions.plugin"]) expect(fieldsOf(old).some((f) => f.key === key), key).toBe(false);
      expect(shown({ runtimes: { "claude-code": { kind: "claude-code", ...settings } } })).toEqual(wanted);
      // Another runtime's settings are not taken for claude-code's, nor an old key for another runtime's.
      expect(shown({ runtimes: { second: { kind: "claude-code", ...settings } } })).toMatchObject(shown({}));
      expect(shown({ ...old, runtimes: { second: { kind: "claude-code" } } })["runtimes.second.command"]).toEqual(['"claude"', '"claude"', false]);
    });

    it("show a null permission mode as set, from the new key and from the old one", () => {
      for (const raw of [{ runtimes: { "claude-code": { kind: "claude-code", permissionMode: null } } }, { sessions: { permissionMode: null } }]) {
        expect(shown(raw)[MODE], JSON.stringify(raw)).toEqual(["null", "null", true]);
      }
    });

    it("are read from old keys without changing the file, and a signed write replaces only its own old key", async () => {
      const s = await serve();
      const before = JSON.stringify({ timeZone: "UTC", maxWorkingSessions: 4, sessions: { claude: "/opt/claude", plugin: false, worker: { model: "opus" } } });
      await writeFile(s.configFile, before);
      const valueOf = (body: unknown, key: string) => configViewSchema.parse(body).fields.find((f) => f.key === key)?.value;
      expect(valueOf((await s.api("/api/admin/config")).body, PLUGIN)).toBe("false");
      expect(await readFile(s.configFile, "utf8")).toBe(before);
      const key = await s.register();
      const change = { key: PLUGIN, value: "true" };
      const answer = await s.api("/api/admin/config", { ...change, assertion: await s.sign(key, { kind: "config", ...change }) });
      expect(answer.status).toBe(200);
      expect(valueOf(answer.body.config, PLUGIN)).toBe("true");
      expect(JSON.parse(await readFile(s.configFile, "utf8"))).toEqual({
        timeZone: "UTC",
        maxWorkingSessions: 4,
        sessions: { claude: "/opt/claude", worker: { model: "opus" } },
        runtimes: { "claude-code": { kind: "claude-code", plugin: true } },
      });
    });

    it.each([
      [COMMAND, "/opt/claude", "claude-next", "/opt/claude", MODE],
      [MODE, "plan", "bypassPermissions", "plan", PLUGIN],
      [PLUGIN, "false", "true", false, COMMAND],
    ] as const)("change %s only with a passkey and a single-use signature over exactly it", async (name, value, otherValue, stored, otherKey) => {
      const s = await serve();
      const before = await readFile(s.configFile, "utf8");
      const change = { key: name, value };
      const post = (assertion?: unknown) => s.api("/api/admin/config", { ...change, ...(assertion === undefined ? {} : { assertion }) });
      expect((await post()).status).toBe(409);
      const key = await s.register();
      expect((await post()).status).toBe(403);
      for (const signed of [
        { key: name, value: otherValue },
        { key: otherKey, value },
        { key: "runtimes", value },
      ]) {
        expect((await post(await s.sign(key, { kind: "config", ...signed }))).status, JSON.stringify(signed)).toBe(403);
      }
      expect(await readFile(s.configFile, "utf8")).toBe(before);
      const assertion = await s.sign(key, { kind: "config", ...change });
      expect((await post(assertion)).status).toBe(200);
      const after = await readFile(s.configFile, "utf8");
      expect(JSON.parse(after).runtimes).toEqual({ "claude-code": { kind: "claude-code", [name.slice("runtimes.claude-code.".length)]: stored } });
      expect((await post(assertion)).status).toBe(403);
      expect(await readFile(s.configFile, "utf8")).toBe(after);
    });

    it("open no neighbour key, parent or bad value, signed or not", async () => {
      const s = await serve();
      await writeFile(s.configFile, JSON.stringify({ timeZone: "UTC", runtimes: { second: { kind: "claude-code" } } }));
      const before = await readFile(s.configFile, "utf8");
      const key = await s.register();
      const signed = async (change: { key: string; value: string }) => s.api("/api/admin/config", { ...change, assertion: await s.sign(key, { kind: "config", ...change }) });
      const unlisted: Record<string, string> = {
        "runtimes.claude-code.kind": "claude-code",
        "runtimes.second.kind": "codex",
        "runtimes.second.nope": "1",
        "runtimes.second.local": '{"server":"rec","model":"flint"}',
        "runtimes.second.plugin.x": "false",
        "runtimes.Second": '{"kind":"codex"}',
        "runtimes.other.plugin": "false",
        "sessions.plugin": "false",
        "sessions.permissionMode": "plan",
        "sessions.claude": "/opt/claude",
      };
      for (const [name, value] of Object.entries(unlisted)) {
        expect((await s.api("/api/admin/config", { key: name, value })).status, name).toBe(400);
        expect((await signed({ key: name, value })).status, name).toBe(400);
      }
      expect((await signed({ key: MODE, value: "yolo" })).status).toBe(400);
      expect((await signed({ key: COMMAND, value: '""' })).status).toBe(400);
      expect(await readFile(s.configFile, "utf8")).toBe(before);
    });
  });

  describe("the other runtimes", () => {
    const LOCAL = { server: "openai-compatible", model: "m", baseUrl: "http://127.0.0.1:8080/v1" };
    const RUNTIMES = { second: { kind: "claude-code", permissionMode: "plan" }, cx: { kind: "codex", command: "/opt/codex" }, desk: { kind: "local-pi", local: LOCAL }, oc: MINIMAL_ENTRIES.opencode };
    /** The server with these runtimes and a passkey; `post` sends a change with a signature over `over`, its own by default. */
    async function rig() {
      const s = await serve();
      await writeFile(s.configFile, JSON.stringify({ timeZone: "UTC", runtimes: RUNTIMES }));
      const key = await s.register();
      const sign = (change: { key: string; value: string }) => s.sign(key, { kind: "config", ...change });
      const post = async (change: { key: string; value: string }, over = change) => s.api("/api/admin/config", { ...change, assertion: await sign(over) });
      const file = () => readFile(s.configFile, "utf8");
      const log = async () => (await readFile(join(s.stateDir, "settings.log"), "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
      return { s, sign, post, file, log, runtimes: async () => JSON.parse(await file()).runtimes as Record<string, unknown> };
    }
    const ADD = { key: "runtimes.new", value: '{"kind":"codex"}' };
    const REMOVE = { key: "runtimes.second", value: "null" };

    it("have each their own settings listed after claude-code's, in the config's order", () => {
      const raw = { runtimes: RUNTIMES };
      const fields = configFields(parseConfig(raw), raw);
      const at = fields.findIndex((f) => f.key === "runtimes");
      expect(fields.slice(at + 4, at + 11).map((f) => [f.key, f.type, f.value, f.default, f.set])).toEqual([
        ["runtimes.second.command", "string", '"claude"', '"claude"', false],
        ["runtimes.second.permissionMode", "enum", '"plan"', "null", true],
        ["runtimes.second.plugin", "boolean", "true", "true", false],
        ["runtimes.cx.command", "string", '"/opt/codex"', '"codex"', true],
        ["runtimes.desk.local", "object", JSON.stringify(LOCAL), undefined, true],
        ["runtimes.oc.command", "string", '"opencode"', '"opencode"', false],
        ["runtimes.oc.provider", "object", JSON.stringify(RUNTIMES.oc.provider), undefined, true],
      ]);
      expect(fields.filter((f) => f.key.startsWith("runtimes."))).toHaveLength(10);
      expect(fields.filter((f) => f.key.startsWith("runtimes.")).every((f) => f.signed)).toBe(true);
    });

    it.each([
      ADD,
      REMOVE,
      { key: "runtimes.second.command", value: "/opt/claude" },
      { key: "runtimes.second.permissionMode", value: "null" },
      { key: "runtimes.second.plugin", value: "false" },
      { key: "runtimes.cx.command", value: "codex-next" },
      { key: "runtimes.desk.local", value: '{"server":"rec","model":"flint"}' },
    ])("change $key to $value only with a single-use signature over exactly it", async (change) => {
      const { s, sign, post, file, log } = await rig();
      const before = await file();
      expect((await s.api("/api/admin/config", change)).status).toBe(403);
      expect((await post(change, { key: "runtimes.last", value: change.value })).status).toBe(403);
      expect((await post(change, { key: change.key, value: '{"kind":"claude-code"}' })).status).toBe(403);
      expect(await file()).toBe(before);
      expect(await log()).toEqual([]);
      const assertion = await sign(change);
      const done = await s.api("/api/admin/config", { ...change, assertion });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      const after = await file();
      expect(after).not.toBe(before);
      expect(await log()).toHaveLength(1);
      expect((await s.api("/api/admin/config", { ...change, assertion })).status).toBe(403);
      expect(await file()).toBe(after);
    });

    it("are not changed while no passkey exists", async () => {
      const s = await serve();
      const before = JSON.stringify({ timeZone: "UTC", runtimes: RUNTIMES });
      await writeFile(s.configFile, before);
      for (const change of [ADD, REMOVE, { key: "runtimes.second.plugin", value: "false" }]) expect((await s.api("/api/admin/config", change)).status, change.key).toBe(409);
      expect(await readFile(s.configFile, "utf8")).toBe(before);
    });

    it("refuse an entry for an id that is there, and a bad one, signed, and leave the file as it was", async () => {
      const { post, file, log } = await rig();
      const before = await file();
      const refused: [string, string, number][] = [
        ["runtimes.claude-code", '{"kind":"claude-code","plugin":false}', 409],
        ["runtimes.claude-code", "null", 400],
        ["runtimes.second", '{"kind":"claude-code","plugin":false}', 409],
        ["runtimes.new", "null", 400],
        ["runtimes.new", '{"kind":"nope"}', 400],
        ["runtimes.new", '{"kind":"codex","plugin":false}', 400],
        ["runtimes.new", '{"kind":"codex","nope":1}', 400],
        ["runtimes.new", "5", 400],
        ["runtimes.constructor", '{"kind":"codex"}', 400],
      ];
      for (const [key, value, status] of refused) expect((await post({ key, value })).status, `${key} ${value}`).toBe(status);
      expect((await post({ key: "runtimes.second", value: '{"kind":"codex"}' })).body.error).toContain("configured already");
      expect(await file()).toBe(before);
      expect(await log()).toEqual([]);
    });

    it.each([ADD, REMOVE])("keep a change of another setting made since the page read ($key)", async (change) => {
      const { s, post, file } = await rig();
      await s.api("/api/admin/config");
      const between = JSON.parse(await file()) as { runtimes: Record<string, object> };
      await writeFile(s.configFile, JSON.stringify({ ...between, maxWorkingSessions: 7, runtimes: { ...between.runtimes, cx: { kind: "codex", command: "/new/codex" } } }));
      expect((await post(change)).status).toBe(200);
      expect(JSON.parse(await file())).toMatchObject({ maxWorkingSessions: 7, runtimes: { cx: { kind: "codex", command: "/new/codex" } } });
    });

    it("are never set whole from a page, signed, unsigned or with no passkey", async () => {
      const { s, post, file, log } = await rig();
      const whole = { key: "runtimes", value: '{"cx":{"kind":"codex"}}' };
      const before = await file();
      const refused = { status: 400, body: { error: "runtimes: Change a runtime under Safety in Settings." } };
      expect(await s.api("/api/admin/config", whole)).toMatchObject(refused);
      expect(await post(whole)).toMatchObject(refused);
      expect(await file()).toBe(before);
      expect(await log()).toEqual([]);
      const view = configViewSchema.parse((await s.api("/api/admin/config")).body);
      expect(view.fields.find((f) => f.key === "runtimes")?.value).toBe(JSON.stringify(RUNTIMES));
      const fresh = await serve();
      const untouched = await readFile(fresh.configFile, "utf8");
      expect(await fresh.api("/api/admin/config", whole)).toMatchObject(refused);
      expect(await readFile(fresh.configFile, "utf8")).toBe(untouched);
    });

    it("take only the first of two signed adds of one id", async () => {
      const { s, sign, runtimes } = await rig();
      const other = { key: ADD.key, value: '{"kind":"codex","command":"/opt/other"}' };
      const signatures = [await sign(ADD), await sign(other)];
      const answers = await Promise.all([ADD, other].map((change, i) => s.api("/api/admin/config", { ...change, assertion: signatures[i] })));
      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      const won = answers[0]?.status === 200 ? ADD : other;
      expect((await runtimes()).new).toEqual(JSON.parse(won.value));
    });
  });

  it("are added once by a page and replaced only in a terminal", async () => {
    const paths = await tempPaths();
    const settings = new SettingsService({ configFile: paths.configFile, logFile: join(paths.stateDir, "settings.log"), clock: new FakeClock(0), registry: undefined as never });
    const entries = ['{"kind":"codex"}', '{"kind":"codex","command":"/opt/codex"}'];
    const both = await Promise.allSettled(entries.map((entry) => settings.setConfig("runtimes.new", entry, "page")));
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const stored = async () => (JSON.parse(await readFile(paths.configFile, "utf8")) as { runtimes: { new: unknown } }).runtimes.new;
    expect(JSON.stringify(await stored())).toBe(entries[both.findIndex((r) => r.status === "fulfilled")]);
    expect(await settings.setConfig("runtimes.new", '{"kind":"claude-code"}', "cli")).toMatchObject({ removed: false });
    expect(await stored()).toEqual({ kind: "claude-code" });
    expect(await settings.setConfig("runtimes.new", "null", "page")).toEqual({ value: undefined, command: "klyro config set runtimes.new null", removed: true });
  });

  it("are changed at once without a wait at the lock, whose limit a slow disk could pass", async () => {
    const paths = await tempPaths();
    const clock = new FakeClock();
    const settings = new SettingsService({ configFile: paths.configFile, logFile: join(paths.stateDir, "settings.log"), clock, registry: undefined as never });
    await Promise.all([settings.setConfig("maxWorkingSessions", "7", "page"), settings.setConfig("runner.intervalMinutes", "20", "page")]);
    expect(clock.sleeps).toEqual([]);
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toMatchObject({ maxWorkingSessions: 7, runner: { intervalMinutes: 20 } });
  });

  it("marks the keys that weaken a safety check", () => {
    for (const key of [
      "remote.enabled",
      "remote.login",
      "sessions.sandbox.enabled",
      "sessions.sandbox.writable",
      "sessions.network.allow",
      "qualityGate.semgrepConfig",
      "sessions.permissionMode",
      "sessions.plugin",
      "sessions.claude",
      "runtimes",
      "runtimes.claude-code.command",
      "defaultRuntime",
      "sessions.manager.runtime",
      "sessions.worker.runtime",
      "sessions.worker.allowPreviewRuntime",
      "sessions.triage.runtime",
      "sessions.track-author.runtime",
      "inbox.blindPickRuntime",
      "janitor.disposableIgnored",
      "selfImprovement.repo",
      "selfImprovement.fixes",
      "selfImprovement.autoMerge",
      "selfImprovement.requireSignature",
      "selfImprovement.qualityGate",
      "github.acceptedBypass",
      "github.checksApp",
      "github.checksApp.id",
      "releaseReminder",
      "releaseReminder.versionPullRequest",
      "providers.tracker",
      "providers.linear",
      "providers.codeHost",
      "providers.repoCodeHosts",
      "sensitivePaths",
      "gates",
      "gates.autoMerge",
      "gates.holdNewDependencies",
      "gates.requireSignature",
      "gates.acceptResults",
      "gates.upheldFindings",
      "gates.sensitiveExcept",
      "gates.messagePeople",
      "gates.breakingChanges",
      "gates.folderTrust",
      // A parent holds signed keys: setting it whole would replace them.
      "sessions",
      "sessions.sandbox",
      "sessions.network",
      "remote",
      "qualityGate",
      "janitor",
      "selfImprovement",
      "github",
      "providers",
    ]) {
      expect(configChangeSigned(key), key).toBe(true);
    }
    for (const key of ["identity.signIn", "identity"]) expect(configChangeSigned(key), key).toBe(true);
    for (const key of ["maxWorkingSessions", "janitor.enabled", "sessions.manager.model", "sessions.pluginX", "sessions.sandboxX", "remoteX", "github.searchSpacingMs", "sensitivePathsX", "gatesX"]) expect(configChangeSigned(key), key).toBe(false);
    // Every signed key is a key the page lists.
    const keys = new Set(configFields(parseConfig({}), {}).map((f) => f.key));
    // Another kind's setting is not a field of the built-in runtime.
    expect([...keys].filter((key) => key.startsWith("runtimes.")).sort()).toEqual(["runtimes.claude-code.command", "runtimes.claude-code.permissionMode", "runtimes.claude-code.plugin"]);
    for (const key of ["janitor.disposableIgnored", "selfImprovement.repo", "github.acceptedBypass", "github.checksApp.id", "runtimes", "defaultRuntime", "sessions.worker.runtime", "sessions.track-author.runtime", "inbox.blindPickRuntime"]) expect(keys.has(key), key).toBe(true);
  });

  it("refuses identity.signIn while no passkey exists, and the identity group whole, and changes nothing", async () => {
    const s = await serve();
    const before = await readFile(s.configFile, "utf8");
    expect((await s.api("/api/admin/config", { key: "identity.signIn", value: "true" })).status).toBe(409);
    expect((await s.api("/api/admin/config", { key: "identity", value: '{"signIn":true}' })).status).toBe(400);
    const key = await s.register();
    expect((await s.api("/api/admin/config", { key: "identity.signIn", value: "true" })).status).toBe(403);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
    const change = { kind: "config", key: "identity.signIn", value: "true" };
    expect((await s.api("/api/admin/config", { key: change.key, value: change.value, assertion: await s.sign(key, change) })).status).toBe(200);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).identity).toEqual({ signIn: true });
  });

  it("changes any key through the settings service, and shows where config and state live", async () => {
    const s = await serve();
    const view = configViewSchema.parse((await s.api("/api/admin/config")).body);
    expect(view).toMatchObject({ configFile: s.configFile, passkey: false });
    const changed = await s.api("/api/admin/config", { key: "janitor.intervalMinutes", value: "120" });
    expect(changed.body).toMatchObject({ command: "klyro config set janitor.intervalMinutes 120" });
    expect(JSON.parse(await readFile(s.configFile, "utf8")).janitor).toEqual({ intervalMinutes: 120 });
    expect(await readFile(join(s.stateDir, "settings.log"), "utf8")).toContain('"by":"page","command":"klyro config set janitor.intervalMinutes 120"');
    expect((await s.api("/api/admin/config", { key: "janitor.intervalMinutes", value: "1" })).status).toBe(400);
    // remote.full is not signed: it is set with no passkey registered.
    expect((await s.api("/api/admin/config", { key: "remote.full", value: "true" })).status).toBe(200);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).remote).toEqual({ full: true });
    expect((await s.api("/api/admin/config", { key: "nope", value: "1" })).status).toBe(400);
    // Roles edits the agents; this page does not.
    expect((await s.api("/api/admin/config", { key: "sessions.agents", value: "{}" })).status).toBe(400);
  });

  it.each<[string, RawConfig]>([
    ["old keys and a version", { version: 1, sessions: { claude: "/opt/claude", plugin: false }, timeZone: "UTC" }],
    [
      "keys of every group, in its own order, and an empty one",
      {
        watchdog: { capPerHour: 2 }, gates: {}, janitor: { docker: false }, updates: { auto: true }, snapshots: { keepDays: 7 }, memoryDigest: { at: "08:00" }, selfImprovement: { fixes: "prs" }, github: { acceptedBypass: ["o/r"] },
        qualityGate: { semgrepConfig: "p/x" }, remote: { port: 6781 }, inbox: { port: 6790 }, identity: { signIn: false }, runner: { intervalMinutes: 10 }, sessions: { sandbox: { writable: ["/a"] } }, runtimes: { cx: { kind: "codex" } },
        providers: { linear: { workspace: "acme", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "O/r" } }, sensitivePaths: ["x"], timeZone: "UTC",
      },
    ],
  ])("sends the config file's own content for %s, also in the answer to a change", async (_, raw) => {
    const s = await serve();
    await writeFile(s.configFile, JSON.stringify(raw));
    await writeFile(join(s.dir, "linear.key"), "fake-test-token", { mode: 0o600 });
    const before = (await s.api("/api/admin/config")).body;
    expect(configViewSchema.parse(before).file).toBe(JSON.stringify(raw, null, 2));
    expect(JSON.stringify(before)).not.toContain("fake-test-token");
    const changed = await s.api("/api/admin/config", { key: "maxWorkingSessions", value: "5" });
    expect(changed.status).toBe(200);
    const { file } = configViewSchema.parse(changed.body.config);
    expect(JSON.parse(file)).toEqual({ ...raw, maxWorkingSessions: 5 });
    expect(JSON.parse(file)).toEqual(JSON.parse(await readFile(s.configFile, "utf8")));
  });

  it("sends {} as the content of no config file", async () => {
    const s = await serve();
    await rm(s.configFile);
    expect((await s.api("/api/admin/config")).body.file).toBe("{}");
  });

  it.each([
    ["is not JSON", "{ nope"],
    ["has an unknown key", '{"nope":"fake-test-token"}'],
    ["does not load", '{"defaultRuntime":"nope"}'],
  ])("answers the error and no content for a config file that %s", async (_, text) => {
    const s = await serve();
    await writeFile(s.configFile, text);
    const { status, body } = await s.api("/api/admin/config");
    expect(status).toBeGreaterThanOrEqual(400);
    expect(Object.keys(body)).toEqual(["error"]);
    expect(body.error).not.toContain("fake-test-token");
  });

  it("refuses a parent key, signed or not, so a whole object cannot replace a signed key under it", async () => {
    const s = await serve();
    const key = await s.register();
    const values: Record<string, string> = {
      sessions: '{"sandbox":{"enabled":false}}',
      "sessions.sandbox": '{"enabled":false}',
      "sessions.network": '{"allow":["*"]}',
      remote: '{"enabled":true}',
      qualityGate: '{"requiredScanners":[]}',
    };
    for (const [name, value] of Object.entries(values)) {
      expect((await s.api("/api/admin/config", { key: name, value })).status, name).toBe(400);
      const assertion = await s.sign(key, { kind: "config", key: name, value });
      expect((await s.api("/api/admin/config", { key: name, value, assertion })).status, name).toBe(400);
    }
    expect(JSON.parse(await readFile(s.configFile, "utf8"))).not.toHaveProperty("sessions");
  });

  it("signs turning auto update on or off, but not its interval", async () => {
    const s = await serve();
    // No passkey yet: the signed key is refused, its parent is not a key the page lists, and the interval goes through.
    expect((await s.api("/api/admin/config", { key: "updates.auto", value: "true" })).status).toBe(409);
    expect((await s.api("/api/admin/config", { key: "updates", value: '{"auto":true}' })).status).toBe(400);
    expect(await readFile(s.configFile, "utf8").catch(() => "{}")).not.toContain("auto");
    expect((await s.api("/api/admin/config", { key: "updates.intervalMinutes", value: "60" })).status).toBe(200);
    const key = await s.register();
    // Once a passkey exists every write from this page is signed, the interval too, as for maxWorkingSessions.
    expect((await s.api("/api/admin/config", { key: "updates.intervalMinutes", value: "60" })).status).toBe(403);
    expect((await s.api("/api/admin/config", { key: "updates.auto", value: "true" })).status).toBe(403);
    const assertion = await s.sign(key, { kind: "config", key: "updates.auto", value: "true" });
    expect((await s.api("/api/admin/config", { key: "updates.auto", value: "true", assertion })).status).toBe(200);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).updates).toEqual({ intervalMinutes: 60, auto: true });
  });

  it("signs a change of what updates follow", async () => {
    const s = await serve();
    const change = { key: "updates.channel", value: "release" };
    expect((await s.api("/api/admin/config", change)).status).toBe(409);
    const key = await s.register();
    expect((await s.api("/api/admin/config", change)).status).toBe(403);
    const assertion = await s.sign(key, { kind: "config", ...change });
    expect((await s.api("/api/admin/config", { ...change, assertion })).status).toBe(200);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).updates).toEqual({ channel: "release" });
  });

  it("signs changing a provider key", async () => {
    const s = await serve();
    const body = { key: "providers.codeHost", value: "github" };
    // No passkey yet: the page refuses the key and writes nothing.
    expect((await s.api("/api/admin/config", body)).status).toBe(409);
    expect(await readFile(s.configFile, "utf8").catch(() => "{}")).not.toContain("providers");
    // A parent is not a key the page lists.
    expect((await s.api("/api/admin/config", { key: "providers", value: "{}" })).status).toBe(400);
    const key = await s.register();
    expect((await s.api("/api/admin/config", body)).status).toBe(403);
    // A signature over another providers key does not carry over.
    const other = await s.sign(key, { kind: "config", key: "providers.tracker", value: "github" });
    expect((await s.api("/api/admin/config", { ...body, assertion: other })).status).toBe(403);
    const assertion = await s.sign(key, { kind: "config", key: "providers.codeHost", value: "github" });
    expect((await s.api("/api/admin/config", { ...body, assertion })).status).toBe(200);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).providers).toEqual({ codeHost: "github" });
  });

  it("refuses the track author's runtime while no passkey exists, and takes it only signed once one does", async () => {
    const s = await serve();
    const body = { key: "sessions.track-author.runtime", value: "claude-code" };
    const before = await readFile(s.configFile, "utf8").catch(() => "none");
    expect((await s.api("/api/admin/config", body)).status).toBe(409);
    const key = await s.register();
    expect((await s.api("/api/admin/config", body)).status).toBe(403);
    expect(await readFile(s.configFile, "utf8").catch(() => "none")).toBe(before);
    const assertion = await s.sign(key, { kind: "config", ...body });
    expect((await s.api("/api/admin/config", { ...body, assertion })).status).toBe(200);
  });

  it("signs the newly signed keys once a passkey exists", async () => {
    const s = await serve();
    await s.register();
    expect((await s.api("/api/admin/config", { key: "janitor.disposableIgnored", value: '["*"]' })).status).toBe(403);
    expect((await s.api("/api/admin/config", { key: "selfImprovement.repo", value: '"o/other"' })).status).toBe(403);
    expect((await s.api("/api/admin/config", { key: "selfImprovement.autoMerge", value: "true" })).status).toBe(403);
    expect((await s.api("/api/admin/config", { key: "selfImprovement.requireSignature", value: "false" })).status).toBe(403);
    expect((await s.api("/api/admin/config", { key: "selfImprovement.qualityGate", value: "false" })).status).toBe(403);
    for (const [key, value] of [["defaultRuntime", '"claude-code"'], ["sessions.worker.runtime", '"claude-code"'], ["sessions.track-author.runtime", '"claude-code"'], ["inbox.blindPickRuntime", '"claude-code"']]) {
      expect((await s.api("/api/admin/config", { key, value })).status, key).toBe(403);
    }
  });

  it("refuses the triage's track, a setting that is gone, before a signature is checked, and keeps the file", async () => {
    const s = await serve();
    await writeFile(s.configFile, JSON.stringify({ selfImprovement: { track: "o/r#1" } }));
    const before = await readFile(s.configFile, "utf8");
    const refused = async () => {
      for (const [key, value] of [["selfImprovement.track", "o/r#2"], ["selfImprovement.track", "null"], ["selfImprovement", '{"track":"o/r#2"}']]) {
        const answer = await s.api("/api/admin/config", { key, value });
        expect(answer.status, key).toBe(400);
        expect(JSON.stringify(answer.body)).toContain(`${key} is not a setting this page changes`);
      }
      expect(await readFile(s.configFile, "utf8")).toBe(before);
    };
    await refused();
    // With a passkey an unsigned change of a listed key is a 403: this one is refused first.
    await s.register();
    await refused();
    const view = configViewSchema.parse((await s.api("/api/admin/config")).body);
    expect(view.fields.map((f) => f.key)).not.toContain("selfImprovement.track");
  });

  it("changes a role's runtime only through the signed config path", async () => {
    const s = await serve();
    await writeFile(s.configFile, JSON.stringify({ timeZone: "UTC", runtimes: { second: { kind: "claude-code" } } }));
    const before = await readFile(s.configFile, "utf8");
    const body = { key: "sessions.manager.runtime", value: "second" };
    // Not a key the Settings page's own route takes.
    expect((await s.api("/api/settings", { kind: "config", ...body })).status).toBe(400);
    // No passkey yet: refused, as for every signed key.
    expect((await s.api("/api/admin/config", body)).status).toBe(409);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
    // With a passkey: refused without its signature, written with it.
    const key = await s.register();
    expect((await s.api("/api/admin/config", body)).status).toBe(403);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
    const assertion = await s.sign(key, { kind: "config", ...body });
    expect((await s.api("/api/admin/config", { ...body, assertion })).status).toBe(200);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).sessions).toEqual({ manager: { runtime: "second" } });
  });

  it("signs every config write and uninstalling the jobs once a passkey exists", async () => {
    const s = await serve();
    expect(healthSchema.parse((await s.api("/api/health")).body).passkey).toBe(false);
    const key = await s.register();
    expect(healthSchema.parse((await s.api("/api/health")).body).passkey).toBe(true);
    expect((await s.api("/api/admin/config", { key: "maxWorkingSessions", value: "5" })).status).toBe(403);
    const assertion = await s.sign(key, { kind: "config", key: "maxWorkingSessions", value: "5" });
    expect((await s.api("/api/admin/config", { key: "maxWorkingSessions", value: "5", assertion })).status).toBe(200);
    const unsigned = await s.api("/api/health/run", { action: "uninstall" });
    expect(unsigned.status).toBe(403);
    expect(unsigned.body.error).toContain("needs your passkey");
    // Each has its own route, so this one's schema does not list it.
    for (const id of ["uninstall", "passkey-replace", "remote-enroll"]) expect((await s.api("/api/admin/action", { action: { id } })).status, id).toBe(400);
    const signed = await s.sign(key, { kind: "admin", action: { id: "uninstall" } });
    expect((await s.api("/api/health/run", { action: "uninstall", assertion: signed })).body).toMatchObject({ ok: true, started: true });
  });

  it("refuses a key that weakens a safety check unsigned once a passkey exists, and takes it signed for that exact value", async () => {
    const s = await serve();
    // Before a passkey exists a signed key is refused: nothing on this machine changes it with nothing asked.
    const early = await s.api("/api/admin/config", { key: "sessions.network.allow", value: '["a.example"]' });
    expect(early.status).toBe(409);
    expect(JSON.stringify(early.body)).toContain("register one under Passkey in Settings first");
    expect((await s.api("/api/admin/action", { action: { id: "remote-setup", httpsPort: 8443 } })).status).toBe(409);
    expect(s.serveCalls).toEqual([]);
    // A key that weakens nothing needs no passkey.
    expect((await s.api("/api/admin/config", { key: "maxWorkingSessions", value: "5" })).status).toBe(200);
    const key = await s.register();
    const unsigned = await s.api("/api/admin/config", { key: "sessions.sandbox.enabled", value: "false" });
    expect(unsigned.status).toBe(403);
    expect(unsigned.body.error).toContain("needs your passkey");
    const other = await s.sign(key, { kind: "config", key: "sessions.sandbox.enabled", value: "true" });
    expect((await s.api("/api/admin/config", { key: "sessions.sandbox.enabled", value: "false", assertion: other })).status).toBe(403);
    const assertion = await s.sign(key, { kind: "config", key: "sessions.sandbox.enabled", value: "false" });
    expect((await s.api("/api/admin/config", { key: "sessions.sandbox.enabled", value: "false", assertion })).status).toBe(200);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).sessions.sandbox).toEqual({ enabled: false });
    // A challenge is good once.
    expect((await s.api("/api/admin/config", { key: "sessions.sandbox.enabled", value: "false", assertion })).status).toBe(403);
    // Once a passkey exists, a key that weakens nothing is signed too.
    expect((await s.api("/api/admin/config", { key: "maxWorkingSessions", value: "5" })).status).toBe(403);
  });

  it.each([
    ["gates.autoMerge", "true", { autoMerge: true }],
    ["gates.acceptResults", "auto", { acceptResults: "auto" }],
    ["gates.upheldFindings", "ask", { upheldFindings: "ask" }],
    ["gates.messagePeople", "decide", { messagePeople: "decide" }],
    ["gates.breakingChanges", "decide", { breakingChanges: "decide" }],
    ["gates.folderTrust", '["o/r"]', { folderTrust: ["o/r"] }],
  ])("changes %s only with a registered passkey's signature over that exact change", async (name, value, saved) => {
    const s = await serve();
    const change = { key: name, value };
    const before = await readFile(s.configFile, "utf8");
    expect((await s.api("/api/admin/config", change)).status).toBe(409);
    const key = await s.register();
    expect((await s.api("/api/admin/config", change)).status).toBe(403);
    const other = await s.sign(key, { kind: "config", key: "gates.requireSignature", value: "true" });
    expect((await s.api("/api/admin/config", { ...change, assertion: other })).status).toBe(403);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
    const assertion = await s.sign(key, { kind: "config", ...change });
    expect((await s.api("/api/admin/config", { ...change, assertion })).status).toBe(200);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).gates).toEqual(saved);
  });

  it("never sets a signed or parent config key through the older settings route", async () => {
    const s = await serve();
    await s.register();
    for (const key of ["sessions.sandbox.enabled", "sessions", "remote.enabled"]) {
      expect((await s.api("/api/settings", { kind: "config", key, value: "false" })).status, key).toBe(400);
    }
    expect(JSON.parse(await readFile(s.configFile, "utf8").catch(() => "{}")).sessions?.sandbox).toBeUndefined();
  });

  it("signs a track switch that loosens a safety check once a passkey exists", async () => {
    const s = await serve();
    const key = await s.register();
    const off = { kind: "switch", track: "o/r#1", name: "requireSignature", value: "false" };
    expect((await s.api("/api/settings", off)).status).toBe(403);
    for (const name of ["qualityGate", "scenarioBeforeMerge", "requireBriefReview", "holdNewDependencies"]) {
      expect((await s.api("/api/settings", { ...off, name })).status, name).toBe(403);
      expect((await s.api("/api/settings", { ...off, name, value: "true" })).status, name).toBe(200);
    }
    // Merging without asking loosens a check when it is turned on.
    expect((await s.api("/api/settings", { ...off, name: "autoMerge", value: "true" })).status).toBe(403);
    expect((await s.api("/api/settings", { ...off, name: "autoMerge" })).status).toBe(200);
    expect((await s.api("/api/settings", { ...off, assertion: await s.sign(key, off) })).status).toBe(200);
    // Text that parses to false, as the registry parses it, is the same change.
    for (const value of [" false", "false\n", "\tfalse "]) {
      expect((await s.api("/api/settings", { ...off, value })).status, JSON.stringify(value)).toBe(403);
      expect((await s.api("/api/settings", { ...off, name: "qualityGate", value })).status, JSON.stringify(value)).toBe(403);
    }
    expect(switchChangeSigned("requireSignature", " false")).toBe(true);
    expect(switchChangeSigned("requireSignature", '"false"')).toBe(false);
    expect(switchChangeSigned("paused", "false")).toBe(false);
    // Turning it back on, or another switch, needs nothing.
    expect((await s.api("/api/settings", { ...off, value: "true" })).status).toBe(200);
    expect((await s.api("/api/settings", { ...off, name: "paused", value: "true" })).status).toBe(200);
  });
});

describe("passkey", () => {
  it("is not removed from the page: `klyro passkey remove` in a terminal is the way back", async () => {
    const s = await serve();
    const key = await s.register();
    const forOff = await s.sign(key, { kind: "admin", action: { id: "remote-off" } });
    expect((await s.api("/api/admin/action", { action: { id: "passkey-remove" }, assertion: forOff })).status).toBe(400);
    expect(await s.passkeys.read()).toBeDefined();
  });

  it("is replaced by signing with the current one, then registering the new one", async () => {
    const s = await serve();
    const old = await s.register();
    // Registering a second one without the signed replacement is refused.
    expect((await s.api("/api/passkey/options", {})).status).toBe(403);
    expect((await s.api("/api/admin/passkey/replace", {})).status).toBe(403);
    const assertion = await s.sign(old, { kind: "admin", action: { id: "passkey-replace" } });
    const replace = await s.api("/api/admin/passkey/replace", { assertion });
    expect(replace.status).toBe(200);
    const next = new SoftAuthenticator(old.origin);
    const registered = await s.api("/api/passkey/register", { response: next.register((replace.body.options as { challenge: string })) });
    expect(registered.status).toBe(200);
    expect((await s.passkeys.read())?.id).toBe(next.id);
    // The old key no longer signs.
    const options = await s.api("/api/admin/sign", { action: { kind: "admin", action: { id: "remote-off" } } });
    expect((await s.api("/api/admin/action", { action: { id: "remote-off" }, assertion: old.sign(options.body as { challenge: string }) })).status).toBe(403);
  });
});

describe("the kind of each passkey", () => {
  const ORIGIN = `https://${HOST}:8443`;
  const at = new Date(0).toISOString();
  /** A COSE key {1: 2, 3: -35}: it decodes, and names an algorithm the inventory does not. */
  const ES384 = Buffer.from([0xa2, 0x01, 0x02, 0x03, 0x38, 0x22]).toString("base64url");
  const local = (publicKey: string) => JSON.stringify({ id: "mackey123456", publicKey, counter: 0, registeredAt: at });
  const device = (id: string, publicKey: string) => ({ kind: "webauthn", id, publicKey, counter: 0, rpId: HOST, origin: ORIGIN, label: id, registeredAt: at });
  const NONE = [undefined, undefined];
  const kinds = async (s: Awaited<ReturnType<typeof serve>>) => {
    const answer = await s.api("/api/admin/remote");
    expect(answer.status).toBe(200);
    const view = remoteViewSchema.parse(answer.body);
    return { mac: [view.passkey.keyKind?.algorithm, view.passkey.keyKind?.quantumSafe], keys: view.keys.map((k) => [k.id, k.keyKind?.algorithm, k.keyKind?.quantumSafe]), text: JSON.stringify(answer.body) };
  };

  it("comes from the stored keys, without the fields for one that is not known, and changes no file", async () => {
    const s = await serve();
    const [es256, mlDsa] = [new SoftAuthenticator(ORIGIN, HOST).publicKey, new SoftAuthenticator(ORIGIN, HOST, "ML-DSA-44").publicKey];
    const identity = new IdentityStore(s.stateDir, s.clock);
    await identity.addDevice({ kind: "remote-browser", label: "known", credentialId: "known", publicKey: mlDsa });
    await identity.addDevice({ kind: "remote-browser", label: "unknown", credentialId: "unknown", publicKey: ES384 });
    const files = [join(s.dir, "passkey.json"), join(s.stateDir, "remote-keys.json"), join(s.stateDir, "identity", "devices.json")] as const;
    const bytes = () => Promise.all(files.map((f) => readFile(f, "utf8")));
    await writeFile(files[0], local(es256));
    await writeFile(files[1], JSON.stringify({ keys: [device("classical", es256), device("broken", "x"), device("unnamed", ES384), device("safe", mlDsa)] }));
    const before = await bytes();

    const view = await kinds(s);
    expect(view.mac).toEqual(["ES256", false]);
    expect(view.keys).toEqual([["classical", "ES256", false], ["broken", ...NONE], ["unnamed", ...NONE], ["safe", "ML-DSA-44", true]]);
    for (const hidden of [es256, mlDsa, ES384, "mackey123456", "publicKey"]) expect(view.text).not.toContain(hidden);
    const devices = (await s.api("/api/admin/devices")).body.devices as DeviceRow[];
    expect(devices.map((d) => [d.label, d.keyKind?.algorithm, d.keyKind?.quantumSafe])).toEqual([["known", "ML-DSA-44", true], ["unknown", ...NONE]]);
    expect(await bytes()).toEqual(before);

    for (const unknown of ["x", ES384]) {
      await writeFile(files[0], local(unknown));
      const again = await kinds(s);
      expect([again.mac, again.keys]).toEqual([NONE, view.keys]);
    }
  });

  it("is the new key's after a replacement, for the passkey and its device, with no new field in a file", async () => {
    const s = await serve();
    const old = await s.register();
    const identity = new IdentityStore(s.stateDir, s.clock);
    await identity.addDevice({ kind: "local-browser", label: "Safari", credentialId: old.id, publicKey: old.publicKey });
    expect((await kinds(s)).mac).toEqual(["ES256", false]);
    const replace = await s.api("/api/admin/passkey/replace", { assertion: await s.sign(old, { kind: "admin", action: { id: "passkey-replace" } }) });
    const next = new SoftAuthenticator(s.origin, "localhost", "ML-DSA-44");
    expect((await s.api("/api/passkey/register", { response: next.register(replace.body.options as { challenge: string }) })).status).toBe(200);
    expect((await kinds(s)).mac).toEqual(["ML-DSA-44", true]);
    expect((await s.api("/api/admin/devices")).body.devices).toMatchObject([{ label: "Safari", keyKind: { algorithm: "ML-DSA-44", quantumSafe: true } }]);
    const record = JSON.parse(await readFile(join(s.dir, "passkey.json"), "utf8")) as Record<string, unknown>;
    expect(Object.keys(record).sort()).toEqual(["counter", "id", "publicKey", "registeredAt", "transports"]);
    const [row] = (JSON.parse(await readFile(identity.devicesFile, "utf8")) as { devices: Array<Record<string, unknown>> }).devices;
    expect(Object.keys(row ?? {}).sort()).toEqual(["alg", "credentialId", "enrolledAt", "id", "kind", "label", "lastSeenAt", "scopes"]);

    const phone = new SoftAuthenticator(ORIGIN, HOST, "ML-DSA-44");
    const signer = new Signer({ remoteKeys: s.remoteKeys, passkeys: s.passkeys, clock: s.clock, origin: ORIGIN });
    await signer.register(phone.register(await signer.registrationOptions()) as never);
    const [key] = (JSON.parse(await readFile(join(s.stateDir, "remote-keys.json"), "utf8")) as { keys: Array<Record<string, unknown>> }).keys;
    expect(Object.keys(key ?? {}).sort()).toEqual(["counter", "id", "kind", "label", "origin", "publicKey", "registeredAt", "rpId", "transports"]);
  });
});

describe("an assertion that cannot be read", () => {
  it("is refused as a wrong signature is on every signed route, and changes and runs nothing", async () => {
    const s = await serve();
    await s.register();
    const state = async () => ({ config: await readFile(s.configFile, "utf8"), tracks: await readFile(join(s.dir, "tracks.json"), "utf8"), passkey: await s.passkeys.read() });
    const before = await state();
    for (const [path, body] of [
      ["/api/v1/health/run", { action: "uninstall" }],
      ["/api/v1/admin/config", { key: "maxWorkingSessions", value: "5" }],
      ["/api/v1/settings", { kind: "switch", track: "o/r#1", name: "requireSignature", value: "false" }],
      ["/api/v1/admin/action", { action: { id: "remote-setup", httpsPort: 8443 } }],
      ["/api/v1/admin/passkey/replace", {}],
      ["/api/v1/admin/remote/enroll", {}],
    ] as const) {
      for (const assertion of MALFORMED) {
        expect(await s.api(path, { ...body, assertion }), `${path} ${JSON.stringify(assertion)}`).toEqual({ status: 403, body: { error: UNREADABLE } });
      }
    }
    expect(await state()).toEqual(before);
    expect([s.ran, s.launched, s.serveCalls]).toEqual([[], [], []]);
    await expect(readFile(join(s.stateDir, "remote-enroll.json"), "utf8")).rejects.toThrow("ENOENT");
  });
});

describe("remote access", () => {
  it("sets up and turns off through the same code as `klyro remote`, signed once a passkey exists", async () => {
    const s = await serve();
    const key = await s.register();
    expect((await s.api("/api/admin/action", { action: { id: "remote-setup", httpsPort: 8443 } })).status).toBe(403);
    expect(s.serveCalls).toEqual([]);
    const setup = { id: "remote-setup", httpsPort: 8443 };
    const on = await s.api("/api/admin/action", { action: setup, assertion: await s.sign(key, { kind: "admin", action: setup }) });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ command: "klyro remote setup --https-port 8443" });
    const view = remoteViewSchema.parse(on.body.remote);
    expect(view).toMatchObject({ enabled: true, login: "owner@example.com", remoteUrl: `https://${HOST}:8443/inbox`, route: { ok: true } });
    expect(view.localUrl).toMatch(/^http:\/\/localhost:\d+\/inbox$/);
    expect(await readFile(join(s.stateDir, "settings.log"), "utf8")).toContain('"by":"page","command":"klyro config set remote.enabled true"');
    expect((await s.api("/api/admin/action", { action: { id: "remote-off" } })).status).toBe(403);
    const off = await s.api("/api/admin/action", { action: { id: "remote-off" }, assertion: await s.sign(key, { kind: "admin", action: { id: "remote-off" } }) });
    expect(off.body).toMatchObject({ command: "klyro remote off", remote: { enabled: false } });
    expect(s.serveCalls).toEqual(["add 8443", "remove 8443"]);
  });

  it("gives an enrollment code only signed with the local passkey, and removes a device key only signed", async () => {
    const s = await serve();
    await s.records.save({ host: HOST, port: 8443, backend: "http://127.0.0.1:6780", adopted: false, addedAt: new Date(0).toISOString() });
    await writeFile(s.configFile, JSON.stringify({ timeZone: "UTC", remote: { enabled: true, login: "owner@example.com" } }));
    // With no passkey, a session that reaches the page still cannot make a code.
    // 409 like the other signed admin routes: register a passkey first.
    const none = await s.api("/api/admin/remote/enroll", {});
    expect(none.status).toBe(409);
    expect(none.body.error).toContain("passkey");
    const key = await s.register();
    expect((await s.api("/api/admin/remote/enroll", {})).status).toBe(403);
    const code = await s.api("/api/admin/remote/enroll", { assertion: await s.sign(key, { kind: "admin", action: { id: "remote-enroll" } }) });
    expect(code.status).toBe(200);
    expect(code.body).toMatchObject({ command: "klyro remote enroll", url: `https://${HOST}:8443/inbox` });
    expect(code.body.code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    // Only its hash is kept.
    expect(await readFile(join(s.stateDir, "remote-enroll.json"), "utf8")).not.toContain(String(code.body.code).replace("-", ""));

    await writeFile(join(s.stateDir, "remote-keys.json"), JSON.stringify({ keys: [{ kind: "webauthn", id: "phonekey123456", publicKey: "x", counter: 0, rpId: HOST, origin: `https://${HOST}:8443`, label: "phone", registeredAt: new Date(0).toISOString() }] }));
    const remove = { id: "remote-key-remove", key: "phonekey123456" };
    expect((await s.api("/api/admin/action", { action: remove })).status).toBe(403);
    const removed = await s.api("/api/admin/action", { action: remove, assertion: await s.sign(key, { kind: "admin", action: remove }) });
    expect(removed.body).toMatchObject({ command: "klyro remote keys remove phonekey123456", lines: ["Removed phone (phonekey1234)."] });
    expect(await s.remoteKeys.list()).toEqual([]);
  });

  /** Two device keys, each with a sign-in device and its session, and the localhost page's own. */
  async function signedInDevices(s: Awaited<ReturnType<typeof serve>>) {
    const key = await s.register();
    const local = await s.passkeys.read();
    if (local === undefined) throw new Error("no passkey");
    const origin = `https://${HOST}:8443`;
    const identity = new IdentityStore(s.stateDir, new FakeClock());
    const signIn = async (kind: "local-browser" | "remote-browser", credentialId: string) =>
      identity.startSession((await identity.addDevice({ kind, label: credentialId, credentialId, publicKey: local.publicKey })).id, origin);
    for (const id of ["phonekey123456", "tabletkey12345"]) {
      await s.remoteKeys.add({ kind: "webauthn", id, publicKey: "x", counter: 0, rpId: HOST, origin, label: id.slice(0, -8), registeredAt: new Date(0).toISOString() });
    }
    const phone = await signIn("remote-browser", "phonekey123456");
    const tablet = await signIn("remote-browser", "tabletkey12345");
    const page = await signIn("local-browser", local.id);
    const remove = async (start: string) => {
      const action = { id: "remote-key-remove", key: start };
      return s.api("/api/admin/action", { action, assertion: await s.sign(key, { kind: "admin", action }) });
    };
    return { key, identity, origin, phone, tablet, page, localId: local.id, remove };
  }

  it("signs a device's revoke, a client's and signing out everywhere, each for itself only", async () => {
    const s = await serve();
    const d = await signedInDevices(s);
    const key = d.key;
    const device = (await d.identity.devices())[0]?.id ?? "";
    const client = await d.identity.clients.register({ origin: d.origin, redirectUris: ["http://127.0.0.1:4567/callback"] });
    if ("retryAfter" in client) throw new Error("no place for a client");
    await d.identity.clients.confirm(client, { credentialId: "tabletkey12345", registered: async () => true, scopes: ["read"] });
    const actions = [{ id: "device-revoke", device }, { id: "client-revoke", client: client.id }, { id: "sign-out-everywhere" }];
    const others = [{ id: "remote-key-remove", key: device }, { id: "remote-key-remove", key: "phonekey123456" }];
    for (const action of actions) {
      for (const signed of [...others, ...actions.filter((a) => a !== action)]) {
        const refused = await s.api("/api/admin/devices", { action, assertion: await s.sign(key, { kind: "admin", action: signed }) });
        expect(refused.status, JSON.stringify([action, signed])).toBe(403);
      }
    }
    expect(await d.identity.devices()).toHaveLength(3);
    expect(await d.identity.clients.list()).toHaveLength(1);
    for (const action of actions) {
      const done = await s.api("/api/admin/devices", { action, assertion: await s.sign(key, { kind: "admin", action }) });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
    }
    expect((await d.identity.devices()).map((x) => x.credentialId)).toEqual(["tabletkey12345", d.localId]);
    expect(await d.identity.check(d.tablet.token, d.origin)).toBeUndefined();
    expect(await d.identity.clients.list()).toEqual([]);
  });

  it("removes a device key's sign-in with it, and leaves every other device's", async () => {
    const s = await serve();
    const d = await signedInDevices(s);
    const removed = await d.remove("phonekey");
    expect(removed.status).toBe(200);
    expect(removed.body.lines).toEqual(["Removed phonek (phonekey1234)."]);
    expect((await d.identity.devices()).map((x) => x.credentialId)).toEqual(["tabletkey12345", d.localId]);
    expect(await d.identity.check(d.phone.token, d.origin)).toBeUndefined();
    expect(await d.identity.check(d.tablet.token, d.origin)).toBeDefined();
    expect(await d.identity.check(d.page.token, d.origin)).toBeDefined();
    expect(JSON.parse(await readFile(join(s.stateDir, "identity", "sessions.json"), "utf8")).sessions).toHaveLength(2);
  });

  it("answers an app signing key's id as an unknown one, and changes nothing", async () => {
    const s = await serve();
    const d = await signedInDevices(s);
    const { client, key } = await appWithKey(d.identity, "phonekey123456");
    for (const id of [key.id, key.id.slice(0, 12), "no-such-key"]) {
      const answer = await d.remove(id);
      expect([answer.status, answer.body.error], id).toEqual([409, `no remote passkey matches ${id}`]);
    }
    expect((await d.identity.clients.list()).map((c) => c.id)).toEqual([client]);
    expect(await d.identity.appKeys.list()).toEqual([key]);
    expect(await s.remoteKeys.list()).toHaveLength(2);
  });

  it("removes a device key and says its sign-in may remain when the devices cannot be read", async () => {
    const s = await serve();
    const d = await signedInDevices(s);
    const devices = join(s.stateDir, "identity", "devices.json");
    await writeFile(devices, "{");
    const removed = await d.remove("phonekey123456");
    expect(removed.status).toBe(200);
    expect(removed.body.lines).toEqual(["Removed phonek (phonekey1234).", expect.stringMatching(/a sign-in file does not parse.*sign-in may remain.*`klyro identity reset`/)]);
    expect(String(removed.body.lines)).not.toContain(s.stateDir);
    expect((await s.remoteKeys.list()).map((k) => k.id)).toEqual(["tabletkey12345"]);
    expect(await readFile(devices, "utf8")).toBe("{");
  });
});

describe("GET /api/improve/memory-digest", () => {
  const DATE = "2026-12-10";
  /** Writes o/a's memory and runs the digest as the daily job does. */
  async function written(s: Awaited<ReturnType<typeof serve>>) {
    const file = memoryFile(s.stateDir, "o/a");
    await mkdir(join(file, ".."), { recursive: true });
    const facts = [1, 2, 3].map((n) => ({ id: `M-00000${n}`, text: `fact ${n}`, seen: [{ at: "2026-12-10T10:00:00.000Z", by: "w1" }] }));
    await writeFile(file, `${JSON.stringify({ version: 1, repo: "o/a", facts }, null, 2)}\n`);
    const clock = new FakeClock(Date.parse("2026-12-10T12:00:00Z"));
    const { config } = await loadConfig(s.configFile);
    await memoryDigest({ stateDir: s.stateDir, clock, config, store: new MemoryStore({ stateDir: s.stateDir, clock }) }, { ifDue: false });
    return digestFile(s.stateDir, DATE);
  }
  const head = [`# Klyro memory digest, ${DATE}`, "", DIGEST_COST, ""];
  /** A digest file written by hand, as a hand-edit could leave it. */
  async function handWritten(s: Awaited<ReturnType<typeof serve>>, lines: readonly string[], date = DATE) {
    await mkdir(reportsDir(s.stateDir), { recursive: true });
    const file = digestFile(s.stateDir, date);
    await writeFile(file, `${lines.join("\n")}\n`);
    return file;
  }
  const noControl = (text: string) => {
    expect(text).not.toContain(String.fromCharCode(27));
    expect(text).not.toContain(String.fromCharCode(0x202e));
  };

  it("answers the newest digest, parsed, and writes nothing", async () => {
    const s = await serve();
    const file = await written(s);
    const before = await snapshot(s.stateDir);
    const res = await s.api("/api/improve/memory-digest");
    expect(res.status).toBe(200);
    const body = memoryDigestSchema.parse(res.body);
    expect(body).toMatchObject({ enabled: true, at: "09:00", digest: { file, date: DATE } });
    expect(body.digest?.repos).toEqual([
      expect.objectContaining({ repo: "o/a", since: "the first fact", added: 3, retired: 0, recalls: 0, moreAdded: 0, moreRetired: 0 }),
    ]);
    expect(body.digest?.repos[0]?.lines).toHaveLength(3);
    expect(await snapshot(s.stateDir)).toEqual(before);
  });

  it("answers only the settings when there is no digest", async () => {
    const s = await serve();
    const res = await s.api("/api/improve/memory-digest");
    expect(res).toEqual({ status: 200, body: { enabled: true, at: "09:00" } });
    expect(await readdir(s.stateDir)).not.toContain("reports");
  });

  it("still shows the digest when the digest is off", async () => {
    const s = await serve();
    await written(s);
    await writeFile(s.configFile, JSON.stringify({ timeZone: "UTC", memoryDigest: { enabled: false } }));
    const body = memoryDigestSchema.parse((await s.api("/api/improve/memory-digest")).body);
    expect(body.enabled).toBe(false);
    expect(body.digest?.repos.map((r) => r.repo)).toEqual(["o/a"]);
  });

  it("answers an error, not a digest, for a broken, large, linked or special newest file", async () => {
    const s = await serve();
    const check = async (file: string) => {
      const res = await s.api("/api/improve/memory-digest");
      expect(res.status).toBe(200);
      const body = memoryDigestSchema.parse(res.body);
      expect(body.digest).toBeUndefined();
      expect(body.error?.startsWith(`${file} could not be shown: `), body.error).toBe(true);
      return body.error as string;
    };
    const valid = [...head, "## o/a", "", "Since the first fact: 1 added, 0 retired, 0 recalls.", "", "No facts to list."];
    // A stray line.
    expect(await check(await handWritten(s, [...valid, "", "hello"]))).toContain("line 11: ");
    // Over 1 MiB.
    await handWritten(s, [...valid, "", "x".repeat(1_048_577)], "2026-12-11");
    await check(digestFile(s.stateDir, "2026-12-11"));
    // A symlink to a valid digest elsewhere.
    const elsewhere = join(s.dir, "elsewhere.md");
    await writeFile(elsewhere, `${valid.join("\n").replace(DATE, "2026-12-12")}\n`);
    await symlink(elsewhere, digestFile(s.stateDir, "2026-12-12"));
    await check(digestFile(s.stateDir, "2026-12-12"));
  });

  it.skipIf(!hasMkfifo())("answers an error, without blocking, for a FIFO", async () => {
    const s = await serve();
    await mkdir(reportsDir(s.stateDir), { recursive: true });
    const fifo = digestFile(s.stateDir, DATE);
    execFileSync("mkfifo", [fifo]);
    const body = memoryDigestSchema.parse((await s.api("/api/improve/memory-digest")).body);
    expect(body.digest).toBeUndefined();
    expect(body.error).toContain(`${fifo} could not be shown: `);
  });

  it("answers an error when reports cannot be listed", async () => {
    const s = await serve();
    await writeFile(reportsDir(s.stateDir), "not a folder");
    const res = await s.api("/api/improve/memory-digest");
    expect(res.status).toBe(200);
    const body = memoryDigestSchema.parse(res.body);
    expect(body.digest).toBeUndefined();
    expect(body.error?.startsWith(`${reportsDir(s.stateDir)} could not be listed:`)).toBe(true);
  });

  it("fails as GET /api/improve does on a config that is not JSON", async () => {
    const s = await serve();
    await writeFile(s.configFile, "{ not json");
    expect((await s.api("/api/improve")).status).toBe(400);
    expect((await s.api("/api/improve/memory-digest")).status).toBe(400);
  });

  it("escapes control and bidi characters in since, lines and error", async () => {
    const s = await serve();
    const esc = String.fromCharCode(27);
    await handWritten(s, [...head, "## o/a", "", `Since a${esc}b: 1 added, 0 retired, 0 recalls.`, "", "```text", `a${esc}[2J${String.fromCharCode(0x202e)}b`, "```"]);
    const res = await fetchText(s, "/api/improve/memory-digest");
    noControl(res);
    const body = memoryDigestSchema.parse(JSON.parse(res));
    expect(body.digest?.repos[0]?.since).toBe("a\\u001bb");
    expect(body.digest?.repos[0]?.lines).toEqual(["a\\u001b[2J\\u202eb"]);

    // An error built from a broken first line holds no control character either.
    await handWritten(s, [`# Klyro memory digest, ${esc}`], "2026-12-11");
    const broken = await fetchText(s, "/api/improve/memory-digest");
    noControl(broken);
    expect(memoryDigestSchema.parse(JSON.parse(broken)).error).toContain("could not be shown");
  });

  it("escapes a control character that reaches the error and the file through the state path", async () => {
    const esc = String.fromCharCode(27);
    const s = await serve({ stateName: `state${esc}` });
    const valid = [...head, "## o/a", "", "Since the first fact: 1 added, 0 retired, 0 recalls.", "", "No facts to list."];
    await handWritten(s, valid);
    const good = await fetchText(s, "/api/improve/memory-digest");
    noControl(good);
    expect(memoryDigestSchema.parse(JSON.parse(good)).digest?.file).toContain("state\\u001b");
    await handWritten(s, [...valid, "", "hello"], "2026-12-11");
    const bad = await fetchText(s, "/api/improve/memory-digest");
    noControl(bad);
    expect(memoryDigestSchema.parse(JSON.parse(bad)).error).toContain("state\\u001b");
  });
});

describe("Memory", () => {
  const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;
  const facts = [
    { id: "M-000001", text: "Run the tests with ./zuke test", seen: [{ at: at(1), by: "w1" }, { at: at(5), by: "w2" }] },
    { id: "M-000002", text: "Docs live in docs/", seen: [{ at: at(3), by: "w3" }] },
    { id: "M-000003", text: "Old: run tests with npm test", seen: [{ at: at(2), by: "w1" }], retired: { at: at(6), by: "m1", reason: "moved to zuke" } },
    { id: "M-000004", text: "Test with RUN=1 set", seen: [{ at: at(4), by: "w4" }] },
  ];
  /** Writes one repo's memory file as the store writes it. */
  async function memoryOf(s: Awaited<ReturnType<typeof serve>>, repo: string, content: unknown) {
    const file = memoryFile(s.stateDir, repo);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
    return file;
  }
  const ids = (body: Record<string, unknown>) => memoryViewSchema.parse(body).facts.map((f) => f.id);

  it("lists every repo with its counts, and the first repo's live facts, newest first", async () => {
    const s = await serve();
    await memoryOf(s, "o/r", { version: 1, repo: "o/r", facts });
    await memoryOf(s, "a/b", { version: 1, repo: "a/b", facts: [{ id: "M-00000a", text: "only fact", seen: [{ at: at(1), by: "w1" }] }] });
    const res = await s.api("/api/v1/memory");
    expect(res.status).toBe(200);
    const view = memoryViewSchema.parse(res.body);
    expect(view.repos).toEqual([
      { repo: "a/b", live: 1, retired: 0 },
      { repo: "o/r", live: 3, retired: 1 },
    ]);
    expect(view.repo).toBe("a/b");
    expect(ids(res.body)).toEqual(["M-00000a"]);
    expect(ids((await s.api("/api/v1/memory?repo=o/r")).body)).toEqual(["M-000001", "M-000004", "M-000002"]);
  });

  it("matches every word, case ignored, and leaves the file byte for byte", async () => {
    const s = await serve();
    const file = await memoryOf(s, "o/r", { version: 1, repo: "o/r", facts });
    const before = await readFile(file);
    const res = await s.api("/api/v1/memory?repo=o/r&words=test%20RUN");
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(["M-000001", "M-000004"]);
    expect(await readFile(file)).toEqual(before);
    expect(await readdir(s.stateDir)).not.toContain("memory.lock");
  });

  it("includes retired facts only with all=1, each with its retirement", async () => {
    const s = await serve();
    await memoryOf(s, "o/r", { version: 1, repo: "o/r", facts });
    const all = memoryViewSchema.parse((await s.api("/api/v1/memory?repo=o/r&all=1")).body);
    expect(all.facts.map((f) => f.id)).toEqual(["M-000001", "M-000004", "M-000002", "M-000003"]);
    expect(all.facts[3]?.retired).toEqual({ at: at(6), by: "m1", reason: "moved to zuke" });
    expect(ids((await s.api("/api/v1/memory?repo=o/r")).body)).not.toContain("M-000003");
    expect(ids((await s.api("/api/v1/memory?repo=o/r&all=yes")).body)).toEqual(["M-000001", "M-000004", "M-000002"]);
  });

  it("shows when a fact was saved and last seen, and by whom", async () => {
    const s = await serve();
    await memoryOf(s, "o/r", { version: 1, repo: "o/r", facts });
    const row = memoryViewSchema.parse((await s.api("/api/v1/memory?repo=o/r")).body).facts[0];
    expect(row).toEqual({ id: "M-000001", text: "Run the tests with ./zuke test", savedAt: at(1), savedBy: "w1", lastSeenAt: at(5), lastSeenBy: "w2", seen: 2 });
  });

  it("refuses a repo that is not one, and words with a hidden character or over 200 characters", async () => {
    const s = await serve();
    expect((await s.api("/api/v1/memory?repo=../x")).status).toBe(400);
    expect((await s.api(`/api/v1/memory?repo=o/r&words=${encodeURIComponent("a\u202eb")}`)).status).toBe(400);
    expect((await s.api(`/api/v1/memory?repo=o/r&words=${"a".repeat(201)}`)).status).toBe(400);
    expect((await s.api(`/api/v1/memory?repo=o/r&words=${"a".repeat(200)}`)).status).toBe(200);
  });

  it("answers an error, not a failure, when memory/ cannot be listed", async () => {
    const s = await serve();
    await writeFile(join(s.stateDir, "memory"), "a file");
    const res = await s.api("/api/v1/memory");
    expect(res.status).toBe(200);
    const view = memoryViewSchema.parse(res.body);
    expect(view).toMatchObject({ repos: [], facts: [] });
    expect(view.error).toContain("could not be listed");
  });

  it("lists a repo whose file is broken with its error, and still lists the others", async () => {
    const s = await serve();
    await memoryOf(s, "o/r", { version: 1, repo: "o/r", facts });
    await memoryOf(s, "a/b", "not json");
    const view = memoryViewSchema.parse((await s.api("/api/v1/memory")).body);
    expect(view.repos[0]).toMatchObject({ repo: "a/b", error: expect.stringContaining("cannot be read as Klyro's memory") });
    expect(view.repos[1]).toEqual({ repo: "o/r", live: 3, retired: 1 });
    expect(view).toMatchObject({ repo: "a/b", facts: [], error: expect.stringContaining("cannot be read as Klyro's memory") });
    expect(ids((await s.api("/api/v1/memory?repo=o/r")).body)).toHaveLength(3);
  });

  it("retires a fact for the owner, with the klyro forget command it runs", async () => {
    const s = await serve();
    const file = await memoryOf(s, "o/r", { version: 1, repo: "o/r", facts });
    const res = await s.api("/api/v1/memory/forget", { repo: "o/r", id: "M-000002", reason: "moved to vitest" });
    expect(res).toEqual({ status: 200, body: { command: "klyro forget o/r M-000002 --reason 'moved to vitest'", text: "Retired M-000002 for o/r." } });
    const stored = JSON.parse(await readFile(file, "utf8")) as { facts: Array<{ id: string; retired?: { by: string; reason: string } }> };
    expect(stored.facts.find((f) => f.id === "M-000002")?.retired).toMatchObject({ by: "owner", reason: "moved to vitest" });
    expect(ids((await s.api("/api/v1/memory?repo=o/r")).body)).not.toContain("M-000002");
  });

  it("says a fact is already retired and leaves the file as it was", async () => {
    const s = await serve();
    const file = await memoryOf(s, "o/r", { version: 1, repo: "o/r", facts });
    const before = await readFile(file);
    const res = await s.api("/api/v1/memory/forget", { repo: "o/r", id: "M-000003", reason: "again" });
    expect(res).toMatchObject({ status: 200, body: { text: "M-000003 is already retired, since 2026-12-06." } });
    expect(await readFile(file)).toEqual(before);
  });

  it("refuses a path-escaping repo with a 409 and creates nothing", async () => {
    const s = await serve();
    await memoryOf(s, "o/r", { version: 1, repo: "o/r", facts });
    const before = await snapshot(s.dir);
    for (const repo of ["../x", "o/r/../../x"]) {
      const res = await s.api("/api/v1/memory/forget", { repo, id: "M-000001", reason: "gone" });
      expect(res.status, repo).toBe(409);
      expect(res.body.error).toContain("is not a repository: use owner/repo");
    }
    expect(await snapshot(s.dir)).toEqual(before);
  });

  it("refuses an unknown id or a hidden character with a 409, and a reason over 240 characters or an extra key with a 400", async () => {
    const s = await serve();
    const file = await memoryOf(s, "o/r", { version: 1, repo: "o/r", facts });
    const before = await readFile(file);
    expect(await s.api("/api/v1/memory/forget", { repo: "o/r", id: "M-0000ff", reason: "gone" })).toEqual({ status: 409, body: { error: "no fact M-0000ff for o/r" } });
    expect((await s.api("/api/v1/memory/forget", { repo: "o/r", id: "M-000001", reason: "x".repeat(241) })).status).toBe(400);
    expect((await s.api("/api/v1/memory/forget", { repo: "o/r", id: "M-000001", reason: "bell\u0007" })).status).toBe(409);
    expect((await s.api("/api/v1/memory/forget", { repo: "o/r", id: "M-000001", reason: "gone", by: "w1" })).status).toBe(400);
    expect(await readFile(file)).toEqual(before);
  });

  it("refuses a retire from another page or without the X-Klyro header", async () => {
    const s = await serve();
    const file = await memoryOf(s, "o/r", { version: 1, repo: "o/r", facts });
    const before = await readFile(file);
    const body = { repo: "o/r", id: "M-000001", reason: "gone" };
    expect((await s.api("/api/v1/memory/forget", body, { "X-Klyro": "0" })).status).toBe(403);
    expect((await s.api("/api/v1/memory/forget", body, { Origin: "http://evil.example" })).status).toBe(403);
    expect(await readFile(file)).toEqual(before);
  });
});

/** Every file under `dir`, by path, with its bytes. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    out[path] = (await readFile(path)).toString("base64");
  }
  return out;
}

/** The raw response text, to check what the wire holds. */
async function fetchText(s: Awaited<ReturnType<typeof serve>>, path: string): Promise<string> {
  const res = await fetch(`${s.origin}${path}`, { headers: { "X-Klyro": "1" } });
  expect(res.status).toBe(200);
  return res.text();
}

function hasMkfifo(): boolean {
  try {
    execFileSync("which", ["mkfifo"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("owner ruling routes", () => {
  /** A served page with the owner's passkey registered in the state folder, as Klyro keeps it. */
  async function ruled() {
    const s = await serve({ rulings: true });
    const key = await s.register();
    const file = memoryFile(s.stateDir, "o/r");
    const copy = ownerKeyFile(s.stateDir);
    /** Asks for a ruling's challenge and signs it, as the page does. */
    const challenge = async (text: string) => {
      const res = await s.api("/api/memory/ruling/challenge", { repo: "o/r", text });
      expect(res.status).toBe(200);
      return res.body as { options: { challenge: string }; ruling: { repo: string; id: string; text: string; at: string } };
    };
    return { ...s, key, file, copy, challenge };
  }

  it("answers new content for new text and the stored fact for a repeat, and stores a ruling with a valid assertion", async () => {
    const s = await ruled();
    const fresh = await s.challenge("Run ./zuke, never npm scripts");
    expect(fresh.ruling).toMatchObject({ repo: "o/r", id: expect.stringMatching(/^M-[0-9a-f]{6}$/), text: "Run ./zuke, never npm scripts" });
    const res = await s.api("/api/memory/ruling", { ...fresh.ruling, assertion: s.key.sign(fresh.options) });
    expect(res).toEqual({ status: 200, body: { id: fresh.ruling.id, text: `${fresh.ruling.id} is an owner ruling for o/r.` } });
    const view = memoryViewSchema.parse((await s.api("/api/memory?repo=o/r")).body);
    expect(view.facts[0]).toMatchObject({ id: fresh.ruling.id, ruling: { at: fresh.ruling.at } });
    const repeat = await s.challenge("run ./zuke, never npm scripts.");
    expect(repeat.ruling).toMatchObject({ id: fresh.ruling.id, text: "Run ./zuke, never npm scripts" });
  });

  it("refuses an assertion over other content, or none, and writes nothing", async () => {
    const s = await ruled();
    const c = await s.challenge("A ruling");
    expect((await s.api("/api/memory/ruling", { ...c.ruling, text: "Another ruling", assertion: s.key.sign(c.options) })).status).toBe(409);
    expect((await s.api("/api/memory/ruling", { ...c.ruling })).status).toBe(400);
    await expect(readFile(s.file, "utf8")).rejects.toThrow("ENOENT");
  });

  it("refuses an assertion that cannot be read with a 409 and one text, and leaves the memory file as it was", async () => {
    const s = await ruled();
    const c = await s.challenge("A ruling");
    expect((await s.api("/api/v1/memory/ruling", { ...c.ruling, assertion: s.key.sign(c.options) })).status).toBe(200);
    const before = await readFile(s.file, "utf8");
    const next = await s.challenge("Another ruling");
    const retire = await s.api("/api/v1/memory/forget/challenge", { repo: "o/r", id: c.ruling.id, reason: "stale" });
    expect(retire.status).toBe(200);
    for (const assertion of MALFORMED) {
      const refused = { status: 409, body: { error: UNREADABLE } };
      expect(await s.api("/api/v1/memory/ruling", { ...next.ruling, assertion }), JSON.stringify(assertion)).toEqual(refused);
      expect(await s.api("/api/v1/memory/forget", { ...(retire.body.retire as object), assertion }), JSON.stringify(assertion)).toEqual(refused);
    }
    expect(await readFile(s.file, "utf8")).toBe(before);
  });

  it("retires a verified ruling only with a signed retire challenge, and an ordinary fact without one", async () => {
    const s = await ruled();
    const c = await s.challenge("A ruling");
    expect((await s.api("/api/memory/ruling", { ...c.ruling, assertion: s.key.sign(c.options) })).status).toBe(200);
    expect(await s.api("/api/memory/forget", { repo: "o/r", id: c.ruling.id, reason: "stale" })).toEqual({ status: 409, body: { error: "retiring an owner ruling needs your passkey" } });
    const retire = await s.api("/api/memory/forget/challenge", { repo: "o/r", id: c.ruling.id, reason: "stale" });
    expect(retire.status).toBe(200);
    const body = retire.body as { options: { challenge: string }; retire: { repo: string; id: string; reason: string; at: string } };
    expect((await s.api("/api/memory/forget", { ...body.retire, assertion: s.key.sign(body.options) })).status).toBe(200);
    const stored = JSON.parse(await readFile(s.file, "utf8")) as { facts: Array<{ id: string; retired?: { signature?: { credentialId: string } } }> };
    expect(stored.facts.find((f) => f.id === c.ruling.id)?.retired?.signature?.credentialId).toBe(s.key.id);
    await new MemoryStore({ stateDir: s.stateDir, clock: s.clock }).remember("o/r", "plain fact", "w1");
    const plain = JSON.parse(await readFile(s.file, "utf8")) as { facts: Array<{ id: string; text: string }> };
    const id = plain.facts.find((f) => f.text === "plain fact")?.id ?? "";
    expect(await s.api("/api/memory/forget/challenge", { repo: "o/r", id, reason: "stale" })).toEqual({ status: 409, body: { error: `${id} is not an owner ruling; retire it without a passkey` } });
    expect((await s.api("/api/memory/forget", { repo: "o/r", id, reason: "stale" })).status).toBe(200);
  });

  it("rewrites a copy of the owner's key that differs from passkey.json, at start and before a challenge, and logs it", async () => {
    const s = await ruled();
    const record = JSON.parse(await readFile(join(s.stateDir, "passkey.json"), "utf8")) as { id: string };
    const forged = JSON.stringify({ version: 1, id: "another", publicKey: "AAAA" });
    await writeFile(s.copy, forged);
    s.logged.length = 0;
    await s.challenge("A ruling");
    expect(JSON.parse(await readFile(s.copy, "utf8")).id).toBe(record.id);
    expect(s.logged).toEqual([expect.stringMatching(/^Rewrote .*owner-key\.json/)]);
    await writeFile(s.copy, forged);
    s.logged.length = 0;
    await s.startAgain();
    expect(JSON.parse(await readFile(s.copy, "utf8")).id).toBe(record.id);
    expect(s.logged).toEqual([expect.stringMatching(/^Rewrote .*owner-key\.json/)]);
  });

  it("deletes a copy of the owner's key with no passkey.json, at start and before a challenge", async () => {
    const s = await serve({ rulings: true });
    const copy = ownerKeyFile(s.stateDir);
    await mkdir(join(copy, ".."), { recursive: true });
    await writeFile(copy, JSON.stringify({ version: 1, id: "x", publicKey: "AAAA" }));
    await s.startAgain();
    await expect(readFile(copy, "utf8")).rejects.toThrow("ENOENT");
    expect(s.logged).toEqual([expect.stringMatching(/^Removed .*owner-key\.json: no passkey is registered/)]);
    await writeFile(copy, JSON.stringify({ version: 1, id: "x", publicKey: "AAAA" }));
    expect((await s.api("/api/memory/ruling/challenge", { repo: "o/r", text: "A ruling" })).status).toBe(409);
    await expect(readFile(copy, "utf8")).rejects.toThrow("ENOENT");
  });
});

it("shows a failed klyro verify of its own clone on Health and under what needs the owner", async () => {
  const paths = await tempPaths();
  const root = await tempDir();
  const lock = "{}\n";
  await writeFile(join(root, "package-lock.json"), lock);
  const build = { commit: "a".repeat(40), dirty: false };
  await mkdir(join(root, "dist"));
  await writeFile(join(root, "dist", "build.json"), JSON.stringify(build));
  await mkdir(paths.stateDir, { recursive: true });
  const checks = [{ name: "dependencies", status: "fail", detail: "x" }, { name: "signatures", status: "pass", detail: "x" }];
  await writeFile(join(paths.stateDir, "verify.json"), JSON.stringify({ at: "2026-12-26T09:30:00.000Z", root, lock: createHash("sha512").update(lock).digest("hex"), build, checks }));
  const clock = new FakeClock();
  const { run, calls } = fakeRunner(() => undefined);
  const deps: ContextDeps = { env: {}, paths, run, root, clock, localFetch: async () => Promise.reject(new Error("off")) };
  const { inbox, passkeys } = await createInbox(deps);
  const views = createWebViews(deps, inbox);
  const identity = new IdentityStore(paths.stateDir, clock);
  const signInConfig = { signInOn: async () => false };
  const server = await startInboxServer({
    inbox, passkeys, clock, port: 0, views, settings: settingsService(deps), admin: createAdminService(deps, views, passkeys), log: () => {},
    identity, signInConfig,
    identityCodes: new EnrollmentStore(join(paths.stateDir, "identity", "enroll.json"), clock),
    openSessions: new OpenSessions({ identity, signInConfig, clock }),
  });
  servers.push(server);
  const get = async (path: string): Promise<unknown> => (await fetch(`http://localhost:${server.port}/api${path}`, { headers: { "X-Klyro": "1" } })).json();
  const health = healthSchema.parse(await get("/health"));
  const detail = "the run at 2026-12-26T09:30:00.000Z failed: dependencies";
  expect(health.checks.find((check) => check.name === "verify")).toMatchObject({ status: "fail", detail, fixes: [{ kind: "command", command: "klyro verify" }] });
  expect(health.checks.map((check) => check.name).filter((name) => name.startsWith("klyro"))).toEqual([]);
  expect(nowSchema.parse(await get("/now")).needsYou).toContainEqual(expect.objectContaining({ kind: "health", text: `verify: ${detail}` }));
  expect(calls.filter((call) => call.program === "npm" || call.args.includes("fetch"))).toEqual([]);
});
