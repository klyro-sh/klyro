import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach } from "vitest";
import { Inbox, type SecretRequestGate } from "../src/decisions/inbox.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { mcpWriteServices } from "../src/commands/mcp.js";
import { type ContextDeps, identityCodes, signInConfig } from "../src/context.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { gatesReader, loadConfig } from "../src/config.js";
import { SettingsService } from "../src/settings.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { rolesView } from "../src/roles.js";
import { WebViews } from "../src/web/views.js";
import { LiveFeed, type LiveFeedDeps } from "../src/web/feed.js";
import { type InboxServerDeps, type RunningInboxServer, type SignInConfig, startInboxServer } from "../src/web/server.js";
import { OpenSessions, type OpenSessionsDeps } from "../src/web/open-sessions.js";
import { McpHttp } from "../src/web/mcp.js";
import type { McpServices } from "../src/mcp/server.js";
import { type AdminService, configFields } from "../src/web/admin.js";
import { resolvePaths } from "../src/paths.js";
import type { UpdatesService } from "../src/updates.js";
import { IdentityStore } from "../src/identity/store.js";
import { FakeClock, tempDir } from "./helpers.js";

const servers: RunningInboxServer[] = [];
const stores: IdentityStore[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  // So that no write of a client's last use runs once the test's folder is gone.
  for (const s of stores.splice(0)) await s.clients.idle();
});

/** The MCP endpoint's services over a test's folder: the real writes, and reads that sign in to nothing. `overrides` stand in for any of them. */
export function mcpOver(at: { readonly dir: string; readonly clock: FakeClock; readonly registry: TrackRegistry; readonly inbox: Inbox }, overrides: Partial<McpServices> = {}): McpHttp {
  const deps = { env: {}, paths: { ...resolvePaths({}, at.dir), stateDir: at.dir }, clock: at.clock } as unknown as ContextDeps;
  const tracks = async () => {
    throw new Error("not signed in to GitHub");
  };
  return new McpHttp({
    reads: { registry: at.registry, tracks, inbox: async () => at.inbox, ...overrides },
    writes: (session) => ({ ...mcpWriteServices(deps, session), ...overrides }),
    clock: at.clock,
  });
}

/** What watches the open streams and terminals, with a timer the test turns: `turn` runs it once and waits, `timers` counts those running. */
export function watched(deps: Omit<OpenSessionsDeps, "every">) {
  const running = new Map<() => void, number>();
  const openSessions = new OpenSessions({
    ...deps,
    every: (ms, fn) => {
      running.set(fn, ms);
      return () => void running.delete(fn);
    },
  });
  const turn = async () => {
    for (const fn of [...running.keys()]) fn();
    await openSessions.look();
  };
  return { openSessions, turn, timers: () => [...running.values()] };
}

/** The localhost page's server over a folder of its own, closed after the test. */
export async function serve(options: { secretRequests?: SecretRequestGate; onAnswered?: (id: string) => void; ui?: boolean; updates?: UpdatesService; feed?: boolean; admin?: boolean; switches?: Record<string, string>; config?: string | null; signInConfig?: SignInConfig; mcp?: Partial<McpServices>; terminal?: (open: OpenSessions) => NonNullable<InboxServerDeps["terminal"]>; feedDeps?: Partial<LiveFeedDeps>; log?: (line: string) => void } = {}) {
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
  const configFile = join(dir, "config.json");
  if (options.config !== null) await writeFile(configFile, options.config ?? JSON.stringify({ timeZone: "UTC", identity: { signIn: false } }));
  const registry = new TrackRegistry(join(dir, "tracks.json"), clock, gatesReader(configFile));
  await registry.add(parseTicketRef("o/r#1"), new Date(0));
  for (const [name, value] of Object.entries(options.switches ?? {})) await registry.setSwitch(parseTicketRef("o/r#1"), name, value);
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
    passkeys,
    registry,
    events,
    ...(options.secretRequests !== undefined ? { secretRequests: options.secretRequests } : {}),
    blindPick: async () => ({ state: "failed", error: "off" }),
    url: "http://localhost/inbox",
    now: () => clock.now(),
  });
  const configDir = join(dir, "config");
  const settings = new SettingsService({ configFile, registry, logFile: join(dir, "settings.log"), clock, configDir, pluginDir: pluginDir() });
  const roles = {
    view: async () => rolesView({ pluginDir: pluginDir(), configDir, config: (await loadConfig(configFile)).config, passkey: (await passkeys.read()) !== undefined }),
  };
  const identity = new IdentityStore(dir, clock);
  stores.push(identity);
  const signIn = options.signInConfig ?? signInConfig({ paths: { configFile }, clock });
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
    notices: async () => ((await signIn.signInOn()) ? identity.notices.open() : []),
  });
  const feed = options.feed === true ? new LiveFeed({ store: inbox.store, registry, events, clock, every: () => () => {}, ...options.feedDeps }) : undefined;
  const mcp = options.mcp === undefined ? undefined : mcpOver({ dir, clock, registry, inbox }, options.mcp);
  // Codes as `klyro identity code` makes them.
  const codes = identityCodes({ paths: { ...resolvePaths({}, dir), stateDir: dir }, clock });
  // The passkey replace route is an admin route that calls no admin service; the config routes call only this.
  const admin = {
    config: async (passkey: boolean) => {
      const { config, raw } = await loadConfig(configFile);
      return { configFile, stateDir: dir, fields: configFields(config, raw), passkey };
    },
  } as unknown as AdminService;
  const open = watched({ identity, signInConfig: signIn, clock });
  const start = (port: number) => startInboxServer({
    openSessions: open.openSessions,
    ...(options.terminal !== undefined ? { terminal: options.terminal(open.openSessions) } : {}),
    inbox,
    passkeys,
    clock,
    port,
    views,
    settings,
    roles,
    uiDir,
    onAnswered: (d) => options.onAnswered?.(d.posted.id),
    ...(options.updates !== undefined ? { updates: options.updates } : {}),
    ...(feed !== undefined ? { feed } : {}),
    identity,
    identityCodes: codes,
    signInConfig: signIn,
    ...(mcp !== undefined ? { mcp } : {}),
    ...(options.admin === true ? { admin } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  });
  const server = await start(0);
  servers.push(server);
  /** Ends the server and starts another over the same state and port, as a restart of `klyro inbox serve` does. */
  const restart = async () => {
    for (const running of servers.splice(0)) await running.close();
    servers.push(await start(server.port));
  };
  const origin = `http://localhost:${server.port}`;
  const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Klyro": "1", Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown>, headers: response.headers };
  };
  return { server, restart, origin, api, inbox, events, dir, configFile, configDir, passkeys, identity, clock, codes, feed, open };
}
