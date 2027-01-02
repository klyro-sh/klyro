import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { Inbox } from "../src/decisions/inbox.js";
import { checkSignedAnswer, PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { EnrollmentStore, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { OpenSessions } from "../src/web/open-sessions.js";
import { ActivityLog } from "../src/activity-log.js";
import { keyFingerprint } from "../src/web/shared-admin.js";
import { IdentityStore } from "../src/identity/store.js";
import { Refusal } from "../src/refusal.js";
import { removeRemotePasskey } from "../src/remote/admin.js";
import { removeKey } from "../src/remote/keys.js";
import { checkAccessToken } from "../src/web/oauth.js";
import { addKey, APP_RESOURCE, appClient, appWithKey, commandsIn, DAMAGED, HELD, hold } from "./app-keys.js";
import { RemoteAccess, type RemoteSettings } from "../src/remote/access.js";
import type { ServeRecord } from "../src/remote/serve.js";
import { isTailnetAddress, type Peer, Tailscale } from "../src/remote/tailscale.js";
import { SettingsService } from "../src/settings.js";
import { parseTicketRef } from "../src/refs.js";
import { DEFAULT_SWITCHES, TrackRegistry } from "../src/tracks/registry.js";
import { WEB_CONFIG_KEYS } from "../src/web/shared.js";
import { type RunningRemoteServer, startRemoteServer } from "../src/web/remote.js";
import { STRICT_TRIAGE_MERGE_RULES, type TriageMergeRules } from "../src/config.js";
import { sampleDecision, sampleTriageDecision, sampleTrustDecision } from "./decision-fixtures.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const HOST = "mac.tail1234.ts.net";
const ORIGIN = `https://${HOST}:8443`;
const DEVICE = "100.64.0.9";

const servers: RunningRemoteServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

async function remote(peer: Peer | (() => Promise<Peer>) = { login: "Owner@Example.com", tagged: false }, rules: Partial<TriageMergeRules> = {}) {
  const dir = await tempDir();
  const uiDir = join(dir, "ui");
  await mkdir(join(uiDir, "assets"), { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html>app");
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(parseTicketRef("o/r#1"), new Date(0));
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const remoteKeys = new RemoteKeyStore(join(dir, "remote-keys.json"), clock);
  const enrollment = new EnrollmentStore(join(dir, "remote-enroll.json"), clock);
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
    passkeys,
    remoteKeys,
    triageMergeRules: async () => ({ ...STRICT_TRIAGE_MERGE_RULES, ...rules }),
    registry,
    events: new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} }),
    blindPick: async () => ({ state: "failed", error: "off" }),
    url: "http://localhost/inbox",
    now: () => clock.now(),
  });
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({ timeZone: "UTC" }));
  const settings = new SettingsService({ configFile, registry, logFile: join(dir, "settings.log"), clock });
  const CHOICES = { runtime: "claude-code", models: ["haiku", "sonnet", "opus", "fable"], acceptsOtherModels: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], autoCompact: true, remoteControl: true };
  const ROLE = { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES } as const;
  const settingsView = async () => ({ settings: { maxWorkingSessions: 2, timeZone: "UTC", awayHours: null, manager: ROLE, worker: { ...ROLE, small: { model: null, effort: null }, allowPreviewRuntime: false }, triage: ROLE, "track-author": ROLE, runtimes: { ids: ["claude-code"], sessionIds: ["claude-code"], roleIds: { manager: ["claude-code"], worker: ["claude-code"], triage: ["claude-code"], "track-author": ["claude-code"] }, helperIds: ["claude-code"], default: "claude-code", blindPick: null } },
    tracks: [],
    log: await settings.recent(),
    defaults: { config: Object.fromEntries(WEB_CONFIG_KEYS.map((key) => [key, "null"])) as Record<(typeof WEB_CONFIG_KEYS)[number], string>, switches: DEFAULT_SWITCHES },
  });
  const updatesStarted: string[] = [];
  const updatesView = { channel: "branch" as const, behind: 0, available: [], installed: [], unlisted: 0, log: [], auto: { enabled: false, intervalMinutes: 30, skips: 0 } };
  const whois: string[] = [];
  const server = await startRemoteServer({
    inbox,
    views: {
      now: async () => ({ at: "2026-12-10T12:00:00.000Z", needsYou: [], tracks: [], sessions: [], health: [] }),
      waiting: async () => ({ at: "2026-12-10T12:00:00.000Z", waiting: 3 }),
      summary: async () => ({ at: "2026-12-10T12:00:00.000Z", needsYou: [], slow: [], slowMore: 0, tracks: [] }),
      shipped: async () => ({ days: [], timeZone: "UTC", total: 0 }),
      trackNames: async () => ({ names: [{ ref: "o/r#1", name: "portal", set: false }] }),
      shippedDetails: async (pr) => ({ pr: pr ?? "", track: "o/r#1", mergedAt: "2026-12-10T11:00:00.000Z" }),
      settings: settingsView,
      sessionRows: async () => ({ rows: [{ name: "klyro-worker-x", role: "worker", ref: "o/r#2", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a", launchedWith: { runtime: "cx", model: null, effort: "high" }, helpers: [{ helper: "klyro-code-reviewer", runtime: "cx", runs: 2 }] }] }),
    },
    settings,
    updates: {
      view: async () => updatesView,
      start: async () => {
        updatesStarted.push("update");
        return updatesView;
      },
    },
    remoteKeys,
    enrollment,
    identity: new IdentityStore(dir, clock),
    identityCodes: new EnrollmentStore(join(dir, "identity", "enroll.json"), clock),
    signInConfig: { signInOn: async () => false },
    openSessions: new OpenSessions({ identity: new IdentityStore(dir, clock), signInConfig: { signInOn: async () => false }, clock }),
    clock,
    port: 0,
    host: HOST,
    httpsPort: 8443,
    login: "owner@example.com",
    whois: async (ip) => {
      whois.push(ip);
      return typeof peer === "function" ? peer() : peer;
    },
    uiDir,
  });
  servers.push(server);
  const call = async (path: string, init: { body?: unknown; headers?: Record<string, string | undefined> } = {}) =>
    new Promise<{ status: number; body: string; json: () => any }>((resolve, reject) => {
      const data = init.body === undefined ? undefined : JSON.stringify(init.body);
      const headers: Record<string, string> = {};
      const all: Record<string, string | undefined> = {
        Host: `${HOST}:8443`,
        "X-Forwarded-For": DEVICE,
        "Tailscale-User-Login": "owner@example.com",
        "X-Klyro": "1",
        ...(data === undefined ? {} : { "Content-Type": "application/json", Origin: ORIGIN }),
        ...init.headers,
      };
      for (const [k, v] of Object.entries(all)) if (v !== undefined) headers[k] = v;
      const req = request({ host: "127.0.0.1", port: server.port, path, method: data === undefined ? "GET" : "POST", headers }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, json: () => JSON.parse(body) }));
      });
      req.on("error", reject);
      req.end(data);
    });
  const phone = new SoftAuthenticator(ORIGIN, HOST);
  /** Registers `phone` with a fresh enrollment code. */
  const enroll = async (key = phone) => {
    const { code } = await enrollment.issue();
    const options = await call("/api/v1/passkey/options", { body: { code } });
    expect(options.status).toBe(200);
    const done = await call("/api/v1/passkey/register", { body: { response: key.register(options.json()), label: "phone" } });
    expect(done.status).toBe(200);
  };
  return { server, call, inbox, clock, whois, remoteKeys, enrollment, passkeys, settings, configFile, updatesStarted, phone, enroll, dir };
}

describe("remote server: who gets in", () => {
  it("lets in only the owner's login, from a tailnet address, through tailscale serve", async () => {
    const r = await remote();
    expect((await r.call("/inbox")).body).toBe("<!doctype html>app");
    expect((await r.call("/inbox", { headers: { "X-Forwarded-For": undefined } })).status).toBe(403);
    expect((await r.call("/inbox", { headers: { "X-Forwarded-For": "192.168.1.4" } })).status).toBe(403);
    expect((await r.call("/inbox", { headers: { "Tailscale-User-Login": undefined } })).status).toBe(403);
    expect((await r.call("/inbox", { headers: { "Tailscale-User-Login": "someone@else.com" } })).status).toBe(403);
    // tailscale serve sets the last address; anything a device sent in front of it is not believed.
    expect((await r.call("/inbox", { headers: { "X-Forwarded-For": `${DEVICE}, 192.168.1.4` } })).status).toBe(403);
    expect((await r.call("/inbox", { headers: { "X-Forwarded-For": `192.168.1.4, ${DEVICE}` } })).status).toBe(200);
    // One whois per address while the answer is fresh.
    expect(r.whois).toEqual([DEVICE]);
  });

  it("refuses another login or a tagged node by whois, and never caches a refusal", async () => {
    const other = await (await remote({ login: "someone@else.com", tagged: false })).call("/inbox");
    const tagged = await (await remote({ login: "owner@example.com", tagged: true })).call("/inbox");
    expect([other.status, tagged.status]).toEqual([403, 403]);
    // One answer for every refusal: whois tells an outsider nothing.
    expect(tagged.body).toBe(other.body);
    const failing = await remote(async () => {
      throw new Error("timeout");
    });
    expect((await failing.call("/inbox")).status).toBe(403);
    await failing.call("/inbox");
    expect(failing.whois.length).toBe(2);
  });

  it("refuses /more wherever it refuses /inbox", async () => {
    const r = await remote();
    expect((await r.call("/more")).body).toBe("<!doctype html>app");
    for (const headers of [{ "X-Forwarded-For": undefined }, { "X-Forwarded-For": "192.168.1.4" }, { "Tailscale-User-Login": undefined }, { "Tailscale-User-Login": "someone@else.com" }]) {
      expect((await r.call("/more", { headers })).status).toBe(403);
    }
    expect((await r.call("/more", { headers: { Host: "evil.example:8443" } })).status).toBe(421);
    for (const node of [{ login: "someone@else.com", tagged: false }, { login: "owner@example.com", tagged: true }]) {
      expect((await (await remote(node)).call("/more")).status).toBe(403);
    }
  });

  it("answers only as this machine's ts.net name, to its own https page, with the X-Klyro header", async () => {
    const r = await remote();
    expect((await r.call("/inbox", { headers: { Host: `evil.example:8443` } })).status).toBe(421);
    expect((await r.call("/inbox", { headers: { Host: `127.0.0.1:${r.server.port}`, "X-Forwarded-Host": `${HOST}:8443` } })).status).toBe(200);
    // A page that rebinds its own name to 127.0.0.1 can set every other header, but not Host.
    expect((await r.call("/api/v1/decisions", { headers: { Host: `evil.example:${r.server.port}`, "X-Forwarded-Host": `${HOST}:8443` } })).status).toBe(421);
    expect((await r.call("/api/v1/decisions", { headers: { Host: `localhost:${r.server.port}`, "X-Forwarded-Host": `${HOST}:8443` } })).status).toBe(421);
    expect((await r.call("/api/v1/decisions", { headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect((await r.call("/api/v1/decisions", { headers: { Origin: `http://${HOST}:8443` } })).status).toBe(403);
    expect((await r.call("/api/v1/decisions", { headers: { "X-Klyro": undefined } })).status).toBe(403);
    expect((await r.call("/api/v1/settings", { body: { kind: "config", key: "timeZone", value: "UTC" }, headers: { Origin: undefined } })).status).toBe(403);
    expect(r.server.url).toBe(`${ORIGIN}/inbox`);
  });

  it("shares one whois between requests that arrive together, and never sends error details off Klyro's machine", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const r = await remote(async () => {
      await gate;
      return { login: "owner@example.com", tagged: false };
    });
    const burst = Promise.all(["/inbox", "/api/sessions", "/api/decisions", "/sessions"].map((p) => r.call(p)));
    await new Promise((resolve) => setImmediate(resolve));
    release?.();
    expect((await burst).map((x) => x.status)).toEqual([200, 200, 200, 200]);
    expect(r.whois.length).toBe(1);
    r.inbox.store.list = async () => {
      throw new Error("EACCES: /Users/someone/.klyro/state/decisions");
    };
    const failed = await r.call("/api/decisions");
    expect(failed.status).toBe(500);
    expect(failed.body).not.toContain("/Users/");
  });
});

describe("remote server: what each route does", () => {
  it("serves Now, Shipped, Settings, Updates, Decisions and Sessions read-only, under /api/v1 and /api", async () => {
    const r = await remote();
    await r.inbox.post(sampleDecision({ id: "cache" }));
    for (const path of ["now", "now/waiting", "now/summary", "shipped", "tracks/names", "settings", "updates", "decisions", "sessions", "openapi.json"]) {
      expect((await r.call(`/api/v1/${path}`)).status, path).toBe(200);
    }
    expect((await r.call("/api/v1/now/waiting")).json()).toEqual({ at: "2026-12-10T12:00:00.000Z", waiting: 3 });
    expect((await r.call("/api/v1/shipped/details?pr=o/r%2310")).json()).toMatchObject({ pr: "o/r#10", track: "o/r#1" });
    expect((await r.call("/api/decisions")).json()).toMatchObject({ remote: true, passkey: false, decisions: [{ decision: { posted: { id: "cache" } } }] });
    // The whole row, so that nothing the views did not give gets out here.
    expect((await r.call("/api/v1/sessions")).json().sessions).toEqual([
      { name: "klyro-worker-x", role: "worker", ref: "o/r#2", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a", launchedWith: { runtime: "cx", model: null, effort: "high" }, helpers: [{ helper: "klyro-code-reviewer", runtime: "cx", runs: 2 }] },
    ]);
    expect((await r.call("/api/v1/updates/check", { body: {} })).status).toBe(403);
    // Roles and their prompts are the localhost page's only: a prompt reaches every later session.
    expect((await r.call("/api/v1/roles")).status).toBe(403);
    expect((await r.call("/api/v1/roles", { body: { kind: "set", role: "klyro-lookup", key: "model", value: "opus" } })).status).toBe(403);
    expect((await r.call("/api/v1/roles/prompt/challenge", { body: { role: "worker", text: "x" } })).status).toBe(403);
    expect((await r.call("/api/roles/prompt", { body: { role: "worker", text: "x" } })).status).toBe(403);
    expect((await r.call("/api/v1/nope")).status).toBe(404);
    expect((await r.call("/api/v1/now", { body: {} })).status).toBe(405);
  });

  it("serves no decision's settings, since this page has no Settings view", async () => {
    const r = await remote();
    await r.inbox.post(sampleTrustDecision(), { clerk: true });
    await r.inbox.post(sampleDecision({ id: "message", askFirst: "message-people" }));
    const { decisions } = (await r.call("/api/v1/decisions")).json() as { decisions: object[] };
    expect(decisions).toHaveLength(2);
    for (const d of decisions) expect(d).not.toHaveProperty("settings");
  });

  it("links each decision it serves to GitHub only, and never to a trust decision's folder", async () => {
    const r = await remote();
    await r.inbox.post(sampleTrustDecision(), { clerk: true });
    await r.inbox.post(sampleDecision({ id: "cache", pr: "o/r#9" }));
    const answer = await r.call("/api/v1/decisions");
    expect(answer.status).toBe(200);
    const decisions = answer.json().decisions as { decision: { posted: { id: string } }; related?: { kind: string; href?: string }[] }[];
    expect(decisions).toHaveLength(2);
    for (const d of decisions) expect(d.related).toBeDefined();
    const cache = decisions.find((d) => d.decision.posted.id === "cache");
    expect(cache?.related?.find((l) => l.kind === "change")).toEqual({ kind: "change", label: "o/r#9", href: "https://github.com/o/r/pull/9" });
    const lists = decisions.map((d) => d.related ?? []);
    for (const href of lists.flat().flatMap((l) => (l.href !== undefined ? [l.href] : []))) expect(href).toMatch(/^https:\/\/github\.com\//);
    expect(JSON.stringify(lists)).not.toContain("/work/");
  });

  it("refuses a settings change or an update without a remote signature", async () => {
    const r = await remote();
    const change = await r.call("/api/v1/settings", { body: { kind: "config", key: "timeZone", value: "Europe/Sofia" } });
    expect(change.status).toBe(403);
    expect(change.body).toContain("signature");
    expect((await r.call("/api/v1/updates/run", { body: {} })).status).toBe(403);
    expect(JSON.parse(await readFile(r.configFile, "utf8")).timeZone).toBe("UTC");
    expect(r.updatesStarted).toEqual([]);
  });

  it("does not know identity.signIn as a setting to change over Tailscale", async () => {
    const r = await remote();
    const before = await readFile(r.configFile, "utf8");
    for (const [key, value] of [["identity.signIn", "false"], ["identity", '{"signIn":false}']]) {
      expect((await r.call("/api/v1/settings", { body: { kind: "config", key, value } })).status, key).toBe(400);
    }
    expect(await readFile(r.configFile, "utf8")).toBe(before);
    expect(WEB_CONFIG_KEYS.filter((k) => k.startsWith("identity"))).toEqual([]);
  });

  it("refuses an unsigned sessions.worker.small change and makes a signed one", async () => {
    const r = await remote();
    const change = { kind: "config", key: "sessions.worker.small.model", value: "haiku" };
    const before = await readFile(r.configFile, "utf8");
    const unsigned = await r.call("/api/v1/settings", { body: change });
    expect(unsigned.status).toBe(403);
    expect(unsigned.body).toContain("signature");
    expect(await readFile(r.configFile, "utf8")).toBe(before);

    await r.enroll();
    const options = (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "settings", change } } })).json();
    const ok = await r.call("/api/v1/settings", { body: { ...change, assertion: r.phone.sign(options) } });
    expect(ok.status).toBe(200);
    expect(JSON.parse(await readFile(r.configFile, "utf8")).sessions.worker.small.model).toBe("haiku");
  });

  it("makes a settings change and starts an update signed by a remote passkey, for exactly what was signed", async () => {
    const r = await remote();
    await r.enroll();
    const change = { kind: "config", key: "timeZone", value: "Europe/Sofia" };
    const options = (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "settings", change } } })).json();
    const assertion = r.phone.sign(options);
    // Signed for one change, sent with another: refused, and the challenge is spent.
    const swapped = await r.call("/api/v1/settings", { body: { ...change, value: "UTC", assertion } });
    expect(swapped.status).toBe(403);
    const again = (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "settings", change } } })).json();
    const ok = await r.call("/api/v1/settings", { body: { ...change, assertion: r.phone.sign(again) } });
    expect(ok.status).toBe(200);
    expect(ok.json().settings.log[0]).toMatchObject({ by: "remote", command: "klyro config set timeZone Europe/Sofia" });
    expect(JSON.parse(await readFile(r.configFile, "utf8")).timeZone).toBe("Europe/Sofia");

    const update = (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "update" } } })).json();
    const settingsSigned = (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "settings", change } } })).json();
    expect((await r.call("/api/v1/updates/run", { body: { assertion: r.phone.sign(settingsSigned) } })).status).toBe(403);
    const started = await r.call("/api/v1/updates/run", { body: { assertion: r.phone.sign(update) } });
    expect(started.status).toBe(202);
    expect(r.updatesStarted).toEqual(["update"]);
  });

  it("answers a plain decision unsigned, and a passkey one only with a remote passkey's signature", async () => {
    const r = await remote();
    const plain = await r.inbox.post(sampleDecision({ id: "cache" }));
    expect((await r.call("/api/v1/decisions/cache/answer", { body: { chosen: "disk", note: "ok", digest: plain.decision.digest } })).status).toBe(200);
    expect((await r.inbox.store.get("cache")).answer).toMatchObject({ chosen: "disk", by: "remote" });

    const risky = await r.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const unsigned = await r.call("/api/v1/decisions/deploy/answer", { body: { chosen: "disk", digest: risky.decision.digest } });
    expect(unsigned.status).toBe(409);
    expect(unsigned.body).not.toContain("localhost");
    expect((await r.call("/api/v1/decisions/deploy/challenge", { body: { chosen: "disk" } })).status).toBe(403);

    await r.enroll();
    expect((await r.call("/api/v1/decisions")).json().passkey).toBe(true);
    const options = (await r.call("/api/v1/decisions/deploy/challenge", { body: { chosen: "disk", note: "go" } })).json();
    const signed = await r.call("/api/v1/decisions/deploy/answer", { body: { chosen: "disk", note: "go", digest: risky.decision.digest, assertion: r.phone.sign(options) } });
    expect(signed.status).toBe(200);
    expect(signed.json()).toMatchObject({ settled: true, gateSkipped: false, signature: { state: "signed" } });
    // `klyro decision verify` checks it again from the files.
    expect(await checkSignedAnswer(await r.inbox.store.get("deploy"), r.passkeys, r.remoteKeys)).toEqual({ state: "signed" });
    // Without the remote keys, the signature is not one Klyro knows.
    expect(await checkSignedAnswer(await r.inbox.store.get("deploy"), r.passkeys)).toMatchObject({ state: "invalid" });
  });

  it.each([true, false])("asks for the signature on a pull request of the triage and takes no unsigned answer, with selfImprovement.requireSignature %s", async (requireSignature) => {
    const r = await remote(undefined, { requireSignature });
    const { decision } = await r.inbox.post(sampleTriageDecision(), { clerk: true });
    const route = `/api/v1/decisions/${decision.posted.id}`;
    const body = { chosen: "merge", note: "", digest: decision.digest };
    const view = { needsSignature: requireSignature, signOnPage: true };
    expect((await r.call("/api/v1/decisions")).json().decisions).toMatchObject([view]);
    expect((await r.call(`${route}/answer`, { body })).status).toBeGreaterThanOrEqual(400);
    await r.enroll();
    expect((await r.call(`${route}/answer`, { body })).status).toBe(409);
    expect((await r.inbox.store.get(decision.posted.id)).status).toBe("open");
    const options = (await r.call(`${route}/challenge`, { body: { chosen: "merge", note: "" } })).json();
    const signed = await r.call(`${route}/answer`, { body: { ...body, assertion: r.phone.sign(options) } });
    expect(signed.status).toBe(200);
    expect(signed.json()).toMatchObject({ ...view, settled: true, gateSkipped: false, signature: { state: "signed" } });
  });

  it("answers several trust decisions with one remote signature, and refuses the local passkey's", async () => {
    const r = await remote();
    const post = async (id: string, n: number) =>
      (
        await r.inbox.post(
          sampleTrustDecision({ id, ticket: `o/r#${n}`, trust: { session: `klyro-worker-o-r-${n}-abcdef`, role: "worker", folder: `/work/o/r/${n}`, startedAt: "2026-12-10T11:00:00.000Z" } }),
          { clerk: true },
        )
      ).decision;
    const a = await post("trust-a", 2);
    const b = await post("trust-b", 3);
    const entries = [a, b].map((d) => ({ id: d.posted.id, digest: d.digest }));

    // The owner's local passkey signs a batch on the localhost page; the Tailscale route does not take it.
    const local = new Signer({ passkeys: r.passkeys, clock: r.clock, origin: "http://localhost:6767" });
    const laptop = new SoftAuthenticator("http://localhost:6767");
    await local.register(laptop.register(await local.registrationOptions()) as never);
    const localOptions = await local.batchOptions([a, b], "trust");
    const refused = await r.call("/api/v1/decision-batch/answer", { body: { entries, chosen: "trust", assertion: laptop.sign(localOptions) } });
    expect(refused.status).toBe(403);
    for (const id of ["trust-a", "trust-b"]) expect((await r.inbox.store.get(id)).status).toBe("open");

    await r.enroll();
    const challenge = await r.call("/api/v1/decision-batch/challenge", { body: { entries, chosen: "trust" } });
    expect(challenge.status).toBe(200);
    const answered = await r.call("/api/v1/decision-batch/answer", { body: { entries, chosen: "trust", assertion: r.phone.sign(challenge.json()) } });
    expect(answered.status).toBe(200);
    expect(answered.json()).toMatchObject({ told: true, decisions: [{ settled: true, signature: { state: "signed" } }, { settled: true, signature: { state: "signed" } }] });
    for (const id of ["trust-a", "trust-b"]) {
      const stored = await r.inbox.store.get(id);
      expect(stored.answer).toMatchObject({ chosen: "trust", note: "", by: "remote" });
      expect(await checkSignedAnswer(stored, r.passkeys, r.remoteKeys)).toEqual({ state: "signed" });
    }
  });

  it("withdraws a plain decision, and never one that needs a signed answer", async () => {
    const r = await remote();
    await r.inbox.post(sampleDecision({ id: "cache" }));
    expect((await r.call("/api/v1/decisions/cache/withdraw", { body: { reason: "not needed" } })).status).toBe(200);
    expect((await r.inbox.store.get("cache")).withdrawn?.reason).toBe("not needed");

    await r.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const refused = await r.call("/api/v1/decisions/deploy/withdraw", { body: { reason: "skip it" } });
    expect(refused.status).toBe(403);
    expect((await r.inbox.store.get("deploy")).withdrawn).toBeUndefined();

    await r.inbox.post(sampleTrustDecision(), { clerk: true });
    const trust = await r.call("/api/v1/decisions/trust-w-1/withdraw", { body: { reason: "skip it" } });
    expect(trust.status).toBe(403);
    expect(JSON.stringify(trust.body)).toContain("only Klyro's clerk closes it");
    expect((await r.inbox.store.get("trust-w-1")).status).toBe("open");
  });
});

describe("remote passkeys: enrollment and binding", () => {
  it("registers a passkey only with a one-time code from `klyro remote enroll`", async () => {
    const r = await remote();
    expect((await r.call("/api/v1/passkey/options", { body: {} })).status).toBe(403);
    expect((await r.call("/api/v1/passkey/options", { body: { code: "AAAAA-AAAAA" } })).status).toBe(403);
    const { code } = await r.enrollment.issue();
    for (let i = 0; i < 4; i++) expect((await r.call("/api/v1/passkey/options", { body: { code: "WRONG-CODE1" } })).status).toBe(403);
    const lastTry = await r.call("/api/v1/passkey/options", { body: { code: "WRONG-CODE1" } });
    expect(lastTry.body).toContain("thrown away");
    // Five wrong guesses killed the right code too.
    expect((await r.call("/api/v1/passkey/options", { body: { code } })).status).toBe(403);
    // A register without options issued here is refused.
    expect((await r.call("/api/v1/passkey/register", { body: { response: r.phone.register({ challenge: "AAAA" }) } })).status).toBe(403);
    const fresh = await r.enrollment.issue();
    expect((await r.call("/api/v1/passkey/options", { body: { code: fresh.code.toLowerCase().replace("-", " ") } })).status).toBe(200);
    // Used once.
    expect((await r.call("/api/v1/passkey/options", { body: { code: fresh.code } })).status).toBe(403);
  });

  it("never lets a remote key take the local passkey's id", async () => {
    const r = await remote();
    await r.passkeys.save({ id: r.phone.id, publicKey: "x", counter: 0, registeredAt: "2026-12-10T12:00:00.000Z" });
    const { code } = await r.enrollment.issue();
    const options = (await r.call("/api/v1/passkey/options", { body: { code } })).json();
    const refused = await r.call("/api/v1/passkey/register", { body: { response: r.phone.register(options) } });
    expect(refused.status).toBe(403);
    expect(await r.remoteKeys.list()).toEqual([]);
  });

  it("lets a code expire after ten minutes", async () => {
    const r = await remote();
    const { code } = await r.enrollment.issue();
    r.clock.advance(10 * 60_000);
    expect((await r.call("/api/v1/passkey/options", { body: { code } })).status).toBe(403);
  });

  it("signs in and signs an answer as before beside an app signing key, which no passkey option or file names", async () => {
    const r = await remote();
    await r.enroll();
    const identity = new IdentityStore(r.dir, r.clock);
    const app = await appClient(identity, r.phone.id);
    const key = await addKey(identity, app.id);
    const risky = await r.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const options = await r.call("/api/v1/decisions/deploy/challenge", { body: { chosen: "disk" } });
    const answered = await r.call("/api/v1/decisions/deploy/answer", { body: { chosen: "disk", note: "", digest: risky.decision.digest, assertion: r.phone.sign(options.json()) } });
    expect(answered.status, answered.body).toBe(200);
    let out = "";
    let failed = false;
    const program = buildProgram({
      env: {},
      paths: { ...(await tempPaths()), stateDir: r.dir },
      clock: r.clock,
      run: fakeRunner(() => undefined).run,
      out: (t) => void (out += t),
      fail: () => void (failed = true),
      interactive: async () => 0,
      stdin: async () => "",
    });
    await program.parseAsync(["node", "klyro", "decision", "verify", "deploy"]);
    expect([out, failed]).toEqual([expect.stringMatching(/^SIGNED "disk"/), false]);
    for (const text of [await readFile(r.remoteKeys.file, "utf8"), options.body]) for (const part of [key.id, key.publicKey, app.id]) expect(text).not.toContain(part);
  });

  it("binds each passkey to its relying party and origin", async () => {
    const r = await remote();
    await r.enroll();
    const risky = await r.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const answer = async (assertion: unknown) =>
      r.call("/api/v1/decisions/deploy/answer", { body: { chosen: "disk", note: "", digest: risky.decision.digest, assertion } });
    const options = async () => (await r.call("/api/v1/decisions/deploy/challenge", { body: { chosen: "disk" } })).json();

    // The localhost passkey (relying party "localhost") does not sign here.
    const local = new SoftAuthenticator("http://localhost:6767", "localhost");
    expect((await answer(local.sign(await options()))).status).toBe(403);
    // The phone's own key, but the page origin claimed is localhost or another port.
    expect((await answer(r.phone.sign(await options(), { origin: "http://localhost:6767" }))).status).toBe(403);
    expect((await answer(r.phone.sign(await options(), { origin: `https://${HOST}` }))).status).toBe(403);
    // A key made for another machine's name.
    const other = new SoftAuthenticator(ORIGIN, "other.tail1234.ts.net");
    Object.defineProperty(other, "credentialId", { value: r.phone.credentialId });
    expect((await answer(other.sign(await options()))).status).toBe(403);
    expect((await r.inbox.store.get("deploy")).answer).toBeUndefined();
    expect((await answer(r.phone.sign(await options()))).status).toBe(200);
  });

  it("refuses a signing page that is not localhost or a ts.net name, and checks stored origins", async () => {
    const clock = new FakeClock();
    const dir = await tempDir();
    const remoteKeys = new RemoteKeyStore(join(dir, "k.json"), clock);
    expect(() => new Signer({ clock, origin: "https://mac.example.com", remoteKeys })).toThrow("ts.net");
    expect(() => new Signer({ clock, origin: "http://mac.tail1234.ts.net:8443", remoteKeys })).toThrow();
    expect(() => new Signer({ clock, origin: ORIGIN })).toThrow("remote key store");
    expect(new Signer({ clock, origin: ORIGIN, remoteKeys }).rpId).toBe(HOST);
    expect(new Signer({ clock, origin: "https://mac.tail1234.ts.net", remoteKeys }).rpId).toBe(HOST);
  });

  it("keeps at most five remote passkeys, and removes one by its id's start", async () => {
    const r = await remote();
    const keys = Array.from({ length: 5 }, () => new SoftAuthenticator(ORIGIN, HOST));
    for (const k of keys) await r.enroll(k);
    const { code } = await r.enrollment.issue();
    const sixth = await r.call("/api/v1/passkey/options", { body: { code } });
    expect(sixth.status).toBe(403);
    expect(sixth.body).toContain("at most 5");
    expect((await r.remoteKeys.remove(keys[0]?.id.slice(0, 8) ?? ""))?.id).toBe(keys[0]?.id);
    expect(await r.remoteKeys.list()).toHaveLength(4);
  });
});

describe("tailscale", () => {
  it("knows the tailnet ranges", () => {
    expect(isTailnetAddress("100.64.0.1")).toBe(true);
    expect(isTailnetAddress("::ffff:100.127.255.1")).toBe(true);
    expect(isTailnetAddress("100.128.0.1")).toBe(false);
    expect(isTailnetAddress("192.168.1.5")).toBe(false);
    expect(isTailnetAddress("fd7a:115c:a1e0::1")).toBe(true);
    expect(isTailnetAddress("::1")).toBe(false);
  });

  it("reads this machine from the Mac app's CLI when none is on PATH", async () => {
    const status = {
      BackendState: "Running",
      Self: { TailscaleIPs: ["100.101.1.2", "fd7a:115c:a1e0::2"], DNSName: "Mac.tail1234.ts.net.", UserID: 7 },
      User: { "7": { LoginName: "owner@example.com" } },
    };
    const runner = fakeRunner((program, args) => (program === "tailscale" ? undefined : args[0] === "status" ? { stdout: JSON.stringify(status) } : { stdout: JSON.stringify({ UserProfile: { LoginName: "x@y" }, Node: { Tags: ["tag:server"] } }) }));
    const ts = new Tailscale(runner.run);
    expect(await ts.self()).toEqual({ ipv4: "100.101.1.2", dnsName: "mac.tail1234.ts.net", login: "owner@example.com" });
    expect(await ts.whois("100.101.1.3")).toEqual({ login: "x@y", tagged: true });
    expect(runner.calls.map((c) => c.program)).toEqual(["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]);
  });

  it("fails clearly when Tailscale is stopped", async () => {
    const ts = new Tailscale(fakeRunner(() => ({ stdout: JSON.stringify({ BackendState: "Stopped" }) })).run);
    await expect(ts.self()).rejects.toThrow("Tailscale is Stopped");
  });
});

describe("RemoteAccess", () => {
  const rec = (port: number, backend = "http://127.0.0.1:6780"): ServeRecord => ({ host: HOST, port, backend, adopted: false, addedAt: "2026-12-10T12:00:00.000Z" });

  it("follows the settings and the serve record without a restart, and logs each problem once", async () => {
    let settings: RemoteSettings = { enabled: false, login: null, port: 6780, httpsPort: 8443, full: false };
    let record: ServeRecord | undefined;
    const started: string[] = [];
    const closed: string[] = [];
    const log: string[] = [];
    const access = new RemoteAccess({
      settings: async () => settings,
      record: async () => record,
      start: async (r, login) => {
        const id = `${login}:${r.port}:${r.backend}`;
        started.push(id);
        return { port: 6780, address: "127.0.0.1", url: `https://${r.host}:${r.port}/inbox`, close: async () => void closed.push(id) };
      },
      log: (l) => log.push(l),
    });
    await access.tick();
    settings = { ...settings, enabled: true, login: "o" };
    await access.tick();
    await access.tick();
    expect(log.filter((l) => l.includes("klyro remote setup"))).toHaveLength(1);
    record = rec(443);
    await access.tick();
    await access.tick();
    settings = { ...settings, login: "p" };
    await access.tick();
    record = rec(8443, "http://127.0.0.1:6781");
    await access.tick();
    settings = { ...settings, enabled: false };
    await access.tick();
    expect(started).toEqual(["o:443:http://127.0.0.1:6780", "p:443:http://127.0.0.1:6780", "p:8443:http://127.0.0.1:6781"]);
    expect(closed).toEqual(started);
    expect(log.at(-1)).toContain("Remote access is off");
  });

  it("restarts the listener when remote.full is turned on or off, and passes the new value", async () => {
    let settings: RemoteSettings = { enabled: true, login: "o", port: 6780, httpsPort: 8443, full: false };
    const started: boolean[] = [];
    let closed = 0;
    const access = new RemoteAccess({
      settings: async () => settings,
      record: async () => rec(8443),
      start: async (r, _login, full) => {
        started.push(full);
        return { port: 6780, address: "127.0.0.1", url: `https://${r.host}:${r.port}/inbox`, close: async () => void closed++ };
      },
      log: () => {},
    });
    await access.tick();
    await access.tick();
    expect([started, closed]).toEqual([[false], 0]);
    settings = { ...settings, full: true };
    await access.tick();
    await access.tick();
    expect([started, closed]).toEqual([[false, true], 1]);
    settings = { ...settings, full: false };
    await access.tick();
    expect([started, closed]).toEqual([[false, true, false], 2]);
    await access.stop();
  });
});

describe("klyro remote", () => {
  async function cli(serve: () => unknown, options: { env?: Record<string, string>; terminal?: boolean; recorded?: boolean } = {}) {
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
    const status = {
      BackendState: "Running",
      Self: { TailscaleIPs: ["100.101.1.2"], DNSName: `${HOST}.`, UserID: 7 },
      User: { "7": { LoginName: "owner@example.com" } },
    };
    const runner = fakeRunner((_p, args) => {
      if (args[0] === "status") return { stdout: JSON.stringify(status) };
      if (args[0] === "serve" && args[1] === "status") return { stdout: JSON.stringify(serve()) };
      if (args[0] === "serve") return { stdout: "" };
      return undefined;
    });
    let out = "";
    let failed = false;
    const run = async (...args: string[]) => {
      out = "";
      failed = false;
      await buildProgram({
        env: options.env ?? {},
        isTerminal: () => options.terminal ?? true,
        ...(options.recorded === true ? { atTerminal: () => true } : {}),
        paths,
        clock: new FakeClock(),
        run: runner.run,
        out: (t) => {
          out += t;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        stdin: async () => "",
      }).parseAsync(["node", "klyro", ...args]);
      return out;
    };
    const changes = () => runner.calls.filter((c) => c.args[0] === "serve" && c.args[1] !== "status").map((c) => c.args.join(" "));
    return { run, paths, changes, failed: () => failed };
  }

  const owners = { TCP: { "443": { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } };
  const withKlyro = (config: Record<string, Record<string, unknown>>) => ({
    TCP: { ...config.TCP, "8443": { HTTPS: true } },
    Web: { ...config.Web, [`${HOST}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:6780" } } } },
  });

  it("sets up beside the owner's own route and removes only its own", async () => {
    // The add command runs before the second status read, so serve the route from then on.
    let reads = 0;
    const kk = await cli(() => (reads++ === 0 ? owners : withKlyro(owners as never)));
    const out = await kk.run("remote", "setup");
    expect(out).toContain(`https://${HOST}:8443 → http://127.0.0.1:6780`);
    expect(out).toContain(`open https://${HOST}:8443/inbox on a device signed in to Tailscale`);
    expect(await kk.run("remote", "enroll")).toContain(`Open https://${HOST}:8443/inbox on your device within 10 minutes`);
    expect(kk.changes()).toEqual(["serve --bg --https=8443 http://127.0.0.1:6780"]);
    expect(JSON.parse(await readFile(join(kk.paths.stateDir, "remote-serve.json"), "utf8"))).toMatchObject({ host: HOST, port: 8443, adopted: false });
    expect(JSON.parse(await readFile(kk.paths.configFile, "utf8")).remote).toMatchObject({ enabled: true, login: "owner@example.com" });
    const off = await kk.run("remote", "off");
    expect(off).toContain("rest of your serve config is unchanged");
    expect(kk.changes()).toEqual(["serve --bg --https=8443 http://127.0.0.1:6780", "serve --https=8443 off"]);
  });

  it("stops and changes nothing when every port it may use is taken", async () => {
    const busy = { ...owners, AllowFunnel: { [`${HOST}:8443`]: true } };
    const k = await cli(() => busy);
    await expect(k.run("remote", "setup")).rejects.toThrow("--https-port");
    expect(k.changes()).toEqual([]);
    expect(JSON.parse(await readFile(k.paths.configFile, "utf8")).remote).toBeUndefined();
  });

  it("leaves a route someone changed after setup", async () => {
    let reads = 0;
    const changed = { TCP: { "8443": { HTTPS: true } }, Web: { [`${HOST}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9000" } } } } };
    const k = await cli(() => (reads++ === 0 ? {} : reads === 2 ? withKlyro({ TCP: {}, Web: {} }) : changed));
    await k.run("remote", "setup", "--https-port", "8443");
    const off = await k.run("remote", "off");
    expect(off).toContain("left as it is");
    expect(k.changes()).toEqual(["serve --bg --https=8443 http://127.0.0.1:6780"]);
  });

  it("keeps a route it added on record even when the check after adding fails, so off still removes it", async () => {
    let reads = 0;
    const k = await cli(() => (reads++ === 0 ? {} : reads === 2 ? { TCP: { "443": { HTTPS: true } } } : withKlyro({ TCP: {}, Web: {} })));
    await expect(k.run("remote", "setup", "--https-port", "8443")).rejects.toThrow("as expected");
    expect(JSON.parse(await readFile(join(k.paths.stateDir, "remote-serve.json"), "utf8"))).toMatchObject({ port: 8443, adopted: false });
    await k.run("remote", "off");
    expect(k.changes()).toEqual(["serve --bg --https=8443 http://127.0.0.1:6780", "serve --https=8443 off"]);
  });

  it("prints an enrollment code only to the owner in a terminal, never to a session or a script", async () => {
    const serve = () => withKlyro({ TCP: {}, Web: {} });
    const setup = await cli(serve);
    await setup.run("remote", "setup", "--https-port", "8443");
    const asSession = await cli(serve, { env: { KLYRO_SESSION: "klyro-manager-o-r-1" } });
    await expect(asSession.run("remote", "enroll")).rejects.toThrow("yourself");
    const piped = await cli(serve, { terminal: false });
    await expect(piped.run("remote", "enroll")).rejects.toThrow("yourself");
    await writeFile(piped.paths.configFile, await readFile(setup.paths.configFile, "utf8"));
    const owner = await cli(serve);
    await writeFile(owner.paths.configFile, await readFile(setup.paths.configFile, "utf8"));
    await mkdir(owner.paths.stateDir, { recursive: true });
    await writeFile(join(owner.paths.stateDir, "remote-serve.json"), await readFile(join(setup.paths.stateDir, "remote-serve.json"), "utf8"));
    expect(await owner.run("remote", "enroll")).toMatch(/Code: [A-Z2-9]{5}-[A-Z2-9]{5}/);
  });

  it.each([{ KLYRO_ROLE: "" }, { KLYRO_SESSION: "" }, { KLYRO_ROLE: "manager" }])("makes no enrollment code with %o set, though remote access is on", async (env: Record<string, string>) => {
    const k = await cli(() => withKlyro({ TCP: {}, Web: {} }), { env });
    await k.run("remote", "setup", "--https-port", "8443");
    await expect(k.run("remote", "enroll")).rejects.toThrow("run `klyro remote enroll` yourself, in a terminal");
    await expect(stat(join(k.paths.stateDir, "remote-enroll.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  /** Two remote keys; with `identity`, each has a sign-in device and its session, as has the localhost page. */
  async function keysWorld(options: { identity?: boolean } & Parameters<typeof cli>[1] = {}) {
    const k = await cli(() => ({}), options);
    const clock = new FakeClock();
    const origin = `https://${HOST}:8443`;
    const passkeys = new PasskeyStore(join(k.paths.stateDir, "passkey.json"));
    const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
    await signer.register(new SoftAuthenticator("http://localhost:6767").register(await signer.registrationOptions()) as never);
    const local = await passkeys.read();
    if (local === undefined) throw new Error("no passkey");
    const keys = new RemoteKeyStore(join(k.paths.stateDir, "remote-keys.json"), clock);
    for (const label of ["phone", "tablet"]) {
      await keys.add({ kind: "webauthn", id: `${label}-key-123456`, publicKey: local.publicKey, counter: 0, rpId: HOST, origin, label, registeredAt: new Date(0).toISOString() });
    }
    const identity = new IdentityStore(k.paths.stateDir, clock);
    const signIn = async (kind: "local-browser" | "remote-browser", credentialId: string) =>
      (await identity.startSession((await identity.addDevice({ kind, label: credentialId, credentialId, publicKey: local.publicKey })).id, origin)).token;
    const tokens =
      options.identity === false
        ? undefined
        : { phone: await signIn("remote-browser", "phone-key-123456"), tablet: await signIn("remote-browser", "tablet-key-123456"), page: await signIn("local-browser", local.id) };
    return { ...k, keys, identity, origin, tokens, localId: local.id, devicesFile: join(k.paths.stateDir, "identity", "devices.json") };
  }

  it("removes a key's sign-in device and session with it, and leaves every other device's", async () => {
    const w = await keysWorld();
    expect(await w.run("remote", "keys", "remove", "phone-")).toBe("Removed phone (phone-key-12).\n");
    expect(w.failed()).toBe(false);
    expect((await w.keys.list()).map((k) => k.label)).toEqual(["tablet"]);
    expect((await w.identity.devices()).map((d) => d.credentialId)).toEqual(["tablet-key-123456", w.localId]);
    expect(await w.identity.check(w.tokens?.phone ?? "", w.origin)).toBeUndefined();
    expect(await w.identity.check(w.tokens?.tablet ?? "", w.origin)).toBeDefined();
    expect(await w.identity.check(w.tokens?.page ?? "", w.origin)).toBeDefined();
    expect(JSON.parse(await readFile(join(w.paths.stateDir, "identity", "sessions.json"), "utf8")).sessions).toHaveLength(2);
  });

  // Ids are random base64url, so one in 64 starts with a dash, as an option does.
  it.each([
    ["a dash", "-1h_RLq9oAewyujTtrDwNQ"],
    ["the letter of --help", "-hLq9oAewyujTtrDwNQ1_R"],
    ["the letter of --version", "-VLq9oAewyujTtrDwNQ1_R"],
    ["two dashes", "--h_RLq9oAewyujTtrDwNQ"],
  ])("removes a key whose id starts with %s", async (_name, id) => {
    const w = await keysWorld();
    const [phone] = await w.keys.list();
    await w.keys.add({ ...phone!, id, label: "laptop" });
    expect(await w.run("remote", "keys", "remove", id)).toBe(`Removed laptop (${id.slice(0, 12)}).\n`);
    expect((await w.keys.list()).map((k) => k.label)).toEqual(["phone", "tablet"]);
  });

  it("refuses an option it does not have after the id, and removes nothing", async () => {
    const w = await keysWorld();
    await expect(w.run("remote", "keys", "remove", "phone-key-123456", "--forse")).rejects.toThrow();
    expect((await w.keys.list()).map((k) => k.label)).toEqual(["phone", "tablet"]);
  });

  it("removes the key, fails and names the way out when its device cannot be removed", async () => {
    const w = await keysWorld();
    await writeFile(w.devicesFile, "{");
    const out = await w.run("remote", "keys", "remove", "phone-key-123456");
    expect(out).toMatch(/^Removed phone \(phone-key-12\)\.\n.*a sign-in file does not parse.*sign-in may remain.*`klyro identity reset`/);
    expect(out).not.toContain(w.paths.stateDir);
    expect(w.failed()).toBe(true);
    expect((await w.keys.list()).map((k) => k.label)).toEqual(["tablet"]);
    expect(await readFile(w.devicesFile, "utf8")).toBe("{");
  });

  it("names the cause, without a path, when a sign-in file cannot be read at all", async () => {
    const w = await keysWorld();
    // A folder where the sessions file should be: reading it fails with EISDIR.
    const sessions = join(w.paths.stateDir, "identity", "sessions.json");
    await rm(sessions);
    await mkdir(sessions);
    const out = await w.run("remote", "keys", "remove", "phone-key-123456");
    expect(out).toMatch(/\(EISDIR\).*sign-in may remain.*`klyro identity reset`/);
    expect(out).not.toContain(w.paths.stateDir);
    expect(w.failed()).toBe(true);
    expect((await w.keys.list()).map((k) => k.label)).toEqual(["tablet"]);
  });

  it("makes no identity folder where none was", async () => {
    const w = await keysWorld({ identity: false });
    expect(await w.run("remote", "keys", "remove", "phone-key-123456")).toBe("Removed phone (phone-key-12).\n");
    expect(w.failed()).toBe(false);
    await expect(stat(join(w.paths.stateDir, "identity"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  const PHONE = "phone-key-123456";
  const TABLET = "tablet-key-123456";

  /** `keysWorld` with an app and its key approved by each device's passkey, and a key whose client is gone. */
  async function appWorld(options: Parameters<typeof keysWorld>[0] = {}) {
    const w = await keysWorld(options);
    const phone = await appWithKey(w.identity, PHONE, "Phone app");
    const tablet = await appWithKey(w.identity, TABLET, "Tablet app");
    const lone = await addKey(w.identity, "gone-client", { label: "Lone", approved: async () => true });
    const keysFile = w.identity.appKeys.file;
    const clientsFile = w.identity.clients.file;
    const passkeysFile = w.keys.file;
    const left = async () => ({
      passkeys: (await w.keys.list()).map((k) => k.label),
      clients: (await w.identity.clients.list()).map((c) => c.id),
      keys: (await w.identity.appKeys.list()).map((k) => k.label),
    });
    const texts = () => Promise.all([keysFile, clientsFile, passkeysFile].map((f) => readFile(f, "utf8")));
    const remove = (id: string) => w.run("remote", "keys", "remove", id);
    /** Whether the client's token is let in while sign-in is on; without it a request answers 401. */
    const letIn = async (token: string) => (await checkAccessToken({ identity: w.identity, signInConfig: { signInOn: async () => true } }, token, APP_RESOURCE)) !== undefined;
    /** Runs every command the text names. */
    const follow = async (text: string) => {
      const commands = commandsIn(text);
      for (const command of commands) await w.run(...command);
      return commands.map((c) => c.join(" "));
    };
    return { ...w, phone, tablet, lone, keysFile, clientsFile, passkeysFile, left, texts, remove, letIn, follow };
  }
  type AppWorld = Awaited<ReturnType<typeof appWorld>>;
  const all = (w: AppWorld) => ({ passkeys: ["phone", "tablet"], clients: [w.phone.client, w.tablet.client], keys: ["Phone app", "Tablet app", "Lone"] });

  /** The removal as the command runs it, and as the page's `remote-key-remove` does. */
  const ways: Array<[string, (w: AppWorld) => Promise<{ text: string; complete: boolean }>]> = [
    ["the command", async (w) => ({ text: await w.remove(PHONE), complete: !w.failed() })],
    [
      "the page's path",
      async (w) => {
        const answer = await removeRemotePasskey({ remoteKeys: w.keys, identity: w.identity }, PHONE);
        return { text: `${answer?.lines.join("\n")}\n`, complete: answer?.complete === true };
      },
    ],
  ];

  describe.each(ways)("a device's passkey removed by %s", (_name, removal) => {
    it("takes the clients it approved and their keys, and no other key", async () => {
      const w = await appWorld();
      const { text, complete } = await removal(w);
      expect(text).toBe("Removed phone (phone-key-12).\nRemoved with it: 1 OAuth client it approved and 1 app signing key.\n");
      expect(complete).toBe(true);
      expect(await w.left()).toEqual({ passkeys: ["tablet"], clients: [w.tablet.client], keys: ["Tablet app", "Lone"] });
      expect([await w.letIn(w.phone.token), await w.letIn(w.tablet.token)]).toEqual([false, true]);
    });

    it("takes no key when the clients' step fails on a held lock, and names each client it approved and no other", async () => {
      const w = await appWorld();
      const second = await appWithKey(w.identity, PHONE, "Second app");
      const release = await hold(w.clientsFile);
      const { text, complete } = await removal(w);
      expect(complete).toBe(false);
      expect(text).toContain(HELD);
      expect(text).toContain(`\`klyro identity clients revoke ${w.phone.client}\``);
      expect(text).toContain(`\`klyro identity clients revoke ${second.client}\``);
      expect(text).not.toContain(w.tablet.client);
      expect(text).not.toContain(w.paths.stateDir);
      expect((await w.left()).keys).toEqual(["Phone app", "Tablet app", "Lone", "Second app"]);
      await release();
      await w.follow(text);
      expect(await w.left()).toEqual({ passkeys: ["tablet"], clients: [w.tablet.client], keys: ["Tablet app", "Lone"] });
    });

    it("gives the reset when the clients cannot be read, and takes no key", async () => {
      const w = await appWorld();
      await writeFile(w.clientsFile, "{");
      const { text, complete } = await removal(w);
      expect(complete).toBe(false);
      expect(text).toMatch(/clients that passkey approved could not be removed.*`klyro identity reset`.*then `klyro remote keys remove <id>` for each app signing key/);
      expect(text).not.toContain(w.paths.stateDir);
      expect((await w.identity.appKeys.list()).map((k) => k.label)).toEqual(["Phone app", "Tablet app", "Lone"]);
      expect((await w.keys.list()).map((k) => k.label)).toEqual(["tablet"]);
    });

    it("still takes the clients and their keys when the devices' step fails", async () => {
      const w = await appWorld();
      await writeFile(w.devicesFile, "{");
      const { text, complete } = await removal(w);
      expect(complete).toBe(false);
      expect(text).toContain("Removed with it: 1 OAuth client it approved and 1 app signing key.");
      expect(text).toMatch(/Could not forget the devices.*`klyro identity reset`/);
      expect(await w.left()).toEqual({ passkeys: ["tablet"], clients: [w.tablet.client], keys: ["Tablet app", "Lone"] });
    });

    it("names both when the devices' and the clients' steps fail, and takes no key", async () => {
      const w = await appWorld();
      await writeFile(w.devicesFile, "{");
      await hold(w.clientsFile);
      const { text, complete } = await removal(w);
      expect(complete).toBe(false);
      expect(text).toContain("The OAuth clients that passkey approved could not be removed");
      expect(text).toContain("Could not forget the devices");
      expect(text).not.toContain(w.paths.stateDir);
      expect(await w.left()).toEqual({ ...all(w), passkeys: ["tablet"] });
    });

    it("names the key that stays when only its step fails, and the command that ends it", async () => {
      const w = await appWorld();
      const release = await hold(w.keysFile);
      const { text, complete } = await removal(w);
      expect(complete).toBe(false);
      expect(text).toContain(HELD);
      expect(text).not.toMatch(/move it away|Restore/);
      expect(text).not.toContain(w.paths.stateDir);
      expect((await w.left()).clients).toEqual([w.tablet.client]);
      await release();
      expect(await w.follow(text)).toEqual([`remote keys remove ${w.phone.key.id.slice(0, 12)}`]);
      expect(w.failed()).toBe(false);
      expect((await w.left()).keys).toEqual(["Tablet app", "Lone"]);
    });

    it("says that the signing keys are damaged, once and with no path", async () => {
      const w = await appWorld();
      await writeFile(w.keysFile, "{");
      const { text, complete } = await removal(w);
      expect(complete).toBe(false);
      expect(text.split(DAMAGED)).toHaveLength(2);
      expect(text).not.toContain(w.paths.stateDir);
      expect((await w.identity.clients.list()).map((c) => c.id)).toEqual([w.tablet.client]);
      expect(await readFile(w.keysFile, "utf8")).toBe("{");
    });
  });

  describe("the list of keys", () => {
    it("shows both kinds, with a signing key's fingerprint and client, labels escaped and no public key", async () => {
      const w = await appWorld();
      const odd = await appWithKey(w.identity, TABLET, "a\u001b[2J\u202eb");
      const out = await w.run("remote", "keys");
      expect(w.failed()).toBe(false);
      const line = (key: typeof w.lone, label: string, state: string) => `${key.id}  app signing key  ${keyFingerprint(key.id)}  "${label}"  ${key.origin}  client ${key.client}  ${state}  registered ${key.registeredAt}`;
      expect(out.split("\n")).toEqual([
        `phone-key-12  phone  ${w.origin}  registered 1970-01-01T00:00:00.000Z`,
        `tablet-key-1  tablet  ${w.origin}  registered 1970-01-01T00:00:00.000Z`,
        line(w.phone.key, "Phone app", "its client is approved"),
        line(w.tablet.key, "Tablet app", "its client is approved"),
        line(w.lone, "Lone", "its client is not approved any more, so it signs nothing"),
        line(odd.key, "a\\u001b[2J\\u202eb", "its client is approved"),
        "",
      ]);
      expect(out).not.toContain(w.phone.key.publicKey);
      expect(keyFingerprint("0123456789abcdef".repeat(4))).toBe("0123 4567 89ab cdef 0123 4567 89ab cdef");
      // Reading takes no lock.
      await hold(w.keysFile);
      expect(await w.run("remote", "keys")).toBe(out);
      expect(w.failed()).toBe(false);
    });

    it("says there are none, and makes no folder", async () => {
      const k = await cli(() => ({}));
      expect(await k.run("remote", "keys")).toBe("No remote passkeys.\n");
      expect(k.failed()).toBe(false);
      await expect(stat(join(k.paths.stateDir, "identity"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("still lists the other kind when one file cannot be read, and fails", async () => {
      const w = await appWorld();
      const before = await readFile(w.keysFile, "utf8");
      await writeFile(w.keysFile, "{");
      const passkeysOnly = await w.run("remote", "keys");
      expect(w.failed()).toBe(true);
      expect(passkeysOnly).toContain("phone-key-12  phone");
      expect(passkeysOnly).toContain(DAMAGED);
      await writeFile(w.keysFile, before);
      await writeFile(w.passkeysFile, "{");
      const keysOnly = await w.run("remote", "keys");
      expect(w.failed()).toBe(true);
      expect(keysOnly).toContain("The devices' passkeys could not be read (the file does not parse).");
      expect(keysOnly).not.toContain("No remote passkeys");
      expect(keysOnly).toContain(w.phone.key.id);
      for (const out of [passkeysOnly, keysOnly]) expect(out).not.toContain(w.paths.stateDir);
    });

    it("calls no key one that signs nothing when the clients cannot be read, and fails", async () => {
      const w = await appWorld();
      await writeFile(w.clientsFile, "{");
      const out = await w.run("remote", "keys");
      expect(w.failed()).toBe(true);
      for (const key of [w.phone.key, w.tablet.key, w.lone]) expect(out).toContain(key.id);
      expect(out).toContain("it is not known whether the clients of the app's signing keys are approved");
      expect(out).not.toContain("signs nothing");
      expect(out).not.toContain(w.paths.stateDir);
    });

    it("counts no signing key as a passkey, and changes neither of the passkeys' files", async () => {
      const w = await appWorld();
      const copy = join(w.paths.stateDir, "memory", "remote-owner-keys.json");
      // A store as Klyro builds it, which keeps the public copy.
      await new RemoteKeyStore(w.passkeysFile, new FakeClock(), copy).syncOwnerKeys();
      const files = () => Promise.all([w.passkeysFile, copy].map((f) => readFile(f, "utf8")));
      const before = await files();
      const added = await appWithKey(w.identity, TABLET);
      await w.run("remote", "keys");
      expect(await files()).toEqual(before);
      for (const text of before) for (const part of [added.key.id, added.key.publicKey, w.lone.id]) expect(text).not.toContain(part);

      let reads = 0;
      const k = await cli(() => (reads++ === 0 ? {} : withKlyro({ TCP: {}, Web: {} })));
      await k.run("remote", "setup", "--https-port", "8443");
      await addKey(new IdentityStore(k.paths.stateDir, new FakeClock()), "client", { approved: async () => true });
      expect(await k.run("remote", "status")).toContain("No remote passkey yet");
    });
  });

  describe("removing a signing key", () => {
    it.each([64, 6])("removes it and its client by the first %i characters of its id", async (length) => {
      const w = await appWorld();
      expect(await w.letIn(w.phone.token)).toBe(true);
      const out = await w.remove(w.phone.key.id.slice(0, length));
      expect(out).toBe(`Removed the app signing key "Phone app" (${w.phone.key.id.slice(0, 12)}) and its client ${w.phone.client}, with its tokens.\n`);
      expect(w.failed()).toBe(false);
      expect(await w.letIn(w.phone.token)).toBe(false);
      expect(await w.left()).toEqual({ passkeys: ["phone", "tablet"], clients: [w.tablet.client], keys: ["Tablet app", "Lone"] });
    });

    it("removes one whose client is gone, also while the clients' lock is held", async () => {
      const w = await appWorld();
      await hold(w.clientsFile);
      expect(await w.remove(w.lone.id)).toContain("its client was gone already");
      expect(w.failed()).toBe(false);
      expect((await w.left()).keys).toEqual(["Phone app", "Tablet app"]);
    });

    it("removes no client whose id only starts with the key's client id", async () => {
      const w = await appWorld();
      const short = await addKey(w.identity, w.phone.client.slice(0, 8), { label: "Short", approved: async () => true });
      await w.remove(short.id);
      expect(await w.left()).toEqual(all(w));
    });

    it("changes nothing for a start that is too short or fits nothing, or that fits a passkey and a key", async () => {
      const w = await appWorld();
      const [phone] = await w.keys.list();
      await w.keys.add({ ...phone!, id: `${w.phone.key.id.slice(0, 10)}-passkey`, label: "alike" });
      const before = await w.texts();
      await expect(w.remove(w.phone.key.id.slice(0, 8))).rejects.toThrow("names more than one key, so nothing changed");
      for (const id of [w.phone.key.id.slice(0, 5), "zzzzzzzz"]) expect(await w.remove(id)).toBe(`No remote passkey or app signing key matches ${id}.\n`);
      expect(await w.texts()).toEqual(before);
    });

    it("changes nothing for a start that fits two signing keys", async () => {
      const w = await appWorld();
      const before = await w.texts();
      // An id is a hash, so two that start alike are made here, in what the store answers.
      const alike = (await w.identity.appKeys.list()).map((k) => ({ ...k, id: `abcdef${k.id.slice(6)}` }));
      vi.spyOn(w.identity.appKeys, "list").mockResolvedValue(alike);
      await expect(removeKey({ remoteKeys: w.keys, identity: w.identity }, "abcdef", () => {})).rejects.toThrow("names more than one key, so nothing changed");
      expect(await w.texts()).toEqual(before);
    });

    it("still removes the key when its client cannot be, and names the command that ends the client", async () => {
      const w = await appWorld();
      const release = await hold(w.clientsFile);
      const out = await w.remove(w.phone.key.id);
      expect(w.failed()).toBe(true);
      expect(out).toMatch(/^Removed the app signing key "Phone app"/);
      expect(out).toContain(HELD);
      expect(out).not.toContain(w.paths.stateDir);
      expect(await w.left()).toEqual({ ...all(w), keys: ["Tablet app", "Lone"] });
      await release();
      expect(await w.follow(out)).toEqual([`identity clients revoke ${w.phone.client}`]);
      expect((await w.left()).clients).toEqual([w.tablet.client]);

      await writeFile(w.clientsFile, "{");
      const unread = await w.remove(w.tablet.key.id);
      expect(w.failed()).toBe(true);
      expect(commandsIn(unread)).toEqual([["identity", "reset"]]);
      expect((await w.identity.appKeys.list()).map((k) => k.label)).toEqual(["Lone"]);
    });

    it("removes the client when the key cannot be, names the command, and its activity line says it failed", async () => {
      const w = await appWorld({ recorded: true });
      const release = await hold(w.keysFile);
      const out = await w.remove(w.phone.key.id.slice(0, 20));
      expect(w.failed()).toBe(true);
      expect(out).toContain(`Removed the client ${w.phone.client}`);
      expect(out).toContain(HELD);
      expect(out).not.toMatch(/move it away|Restore/);
      expect(out).not.toContain(w.paths.stateDir);
      expect(await w.left()).toEqual({ ...all(w), clients: [w.tablet.client] });
      const lines = await new ActivityLog({ stateDir: w.paths.stateDir, clock: new FakeClock() }).read(10);
      expect(lines).toMatchObject([{ action: "remote keys remove", ok: false }]);
      await release();
      expect(await w.follow(out)).toEqual([`remote keys remove ${w.phone.key.id.slice(0, 12)}`]);
      expect((await w.left()).keys).toEqual(["Tablet app", "Lone"]);
    });

    it.each([{ env: { KLYRO_ROLE: "" } }, { env: { KLYRO_SESSION: "" } }, { env: { KLYRO_ROLE: "manager", KLYRO_SESSION: "x" } }, { terminal: false }])(
      "is refused with %o, and a passkey's removal is not",
      async (options: { env?: Record<string, string>; terminal?: boolean }) => {
        const w = await appWorld(options);
        const before = await w.texts();
        for (const id of [w.phone.key.id, w.lone.id.slice(0, 8)]) await expect(w.remove(id)).rejects.toThrow("remove an app signing key yourself, in a terminal");
        expect(await w.texts()).toEqual(before);
        expect(await w.remove(PHONE)).toContain("Removed phone (phone-key-12).");
        expect(w.failed()).toBe(false);
      },
    );

    it.each([PHONE, "phone-"])("leaves a passkey removable by %s while the keys' file is damaged, and says so", async (id) => {
      const w = await appWorld();
      await writeFile(w.keysFile, "{");
      const out = await w.remove(id);
      expect(out).toContain("Removed phone (phone-key-12).");
      expect(out.split(DAMAGED)).toHaveLength(2);
      expect(out).not.toContain(w.paths.stateDir);
      expect(w.failed()).toBe(true);
      expect((await w.keys.list()).map((k) => k.label)).toEqual(["tablet"]);
      const none = await w.remove(w.phone.key.id);
      expect(none).toContain("No remote passkey matches");
      expect(none).toContain(DAMAGED);
      expect(w.failed()).toBe(true);
    });

    it("takes only a whole id while the passkeys' file is damaged", async () => {
      const w = await appWorld();
      await writeFile(w.passkeysFile, "{");
      const before = await w.texts();
      for (const given of [w.phone.key.id.slice(0, 20), PHONE]) {
        const refused = w.remove(given);
        await expect(refused).rejects.toBeInstanceOf(Refusal);
        await expect(refused).rejects.toThrow("give the whole id of an app signing key");
      }
      expect(await w.texts()).toEqual(before);
      const out = await w.remove(w.phone.key.id);
      expect(out).toContain('Removed the app signing key "Phone app"');
      expect(out).toContain("The devices' passkeys could not be read (the file does not parse).");
      expect(out).not.toContain(w.paths.stateDir);
      expect(w.failed()).toBe(true);
      expect((await w.identity.appKeys.list()).map((k) => k.label)).toEqual(["Tablet app", "Lone"]);
      expect(await readFile(w.passkeysFile, "utf8")).toBe("{");
    });
  });
});

describe("errors sent over Tailscale", () => {
  it("name no path on Klyro's machine", async () => {
    const { withoutPaths } = await import("../src/text.js");
    expect(withoutPaths("cannot read /Users/someone/.config/klyro/tracks.json: EACCES")).toBe("cannot read <path>: EACCES");
    expect(withoutPaths("in ~/.local/state/klyro, and /home/x/y")).toBe("in <path>, and <path>");
    expect(withoutPaths("o/r#1 is not a track")).toBe("o/r#1 is not a track");
  });
});
