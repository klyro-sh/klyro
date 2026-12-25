import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { identityCodes, NO_SIGN_IN_CODE } from "../src/context.js";
import { PasskeyStore, type RegistrationChallenge, SignatureError, Signer } from "../src/decisions/passkey.js";
import { EnrollmentError, EnrollmentStore } from "../src/decisions/remote-keys.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import { IdentityStore, IdentityStoreError } from "../src/identity/store.js";
import { guardBash, guardFile } from "../src/plugin/hooks.js";
import { Refusal } from "../src/refusal.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";
import { addKey, appClient, appWithKey, commandsIn, DAMAGED, HELD, hold } from "./app-keys.js";

const ORIGIN = "http://localhost:6767";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** A state dir with a registered local passkey and one enrolled device. */
async function world() {
  const stateDir = await tempDir();
  const clock = new FakeClock();
  const passkeys = new PasskeyStore(join(stateDir, "passkey.json"));
  const signer = new Signer({ passkeys, clock, origin: ORIGIN });
  const key = new SoftAuthenticator(ORIGIN);
  await signer.register(key.register(await signer.registrationOptions()) as never);
  const record = await passkeys.read();
  if (record === undefined) throw new Error("no passkey");
  const store = new IdentityStore(stateDir, clock);
  const device = await store.addDevice({ kind: "local-browser", label: "Safari", credentialId: record.id, publicKey: record.publicKey });
  const devicesFile = join(stateDir, "identity", "devices.json");
  const sessionsFile = join(stateDir, "identity", "sessions.json");
  return { stateDir, clock, passkeys, signer, key, record, store, device, devicesFile, sessionsFile };
}

describe("IdentityStore", () => {
  it("starts a session whose token checks, stored only as its SHA-256 in an owner-only file", async () => {
    const w = await world();
    expect(w.device).toMatchObject({ kind: "local-browser", credentialId: w.record.id, alg: -7, scopes: ["read", "answer", "act", "admin"] });
    const { token, expiresAt } = await w.store.startSession(w.device.id, ORIGIN);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toBe(new Date(w.clock.now() + 12 * HOUR).toISOString());
    expect(await w.store.check(token, ORIGIN)).toMatchObject({ device: w.device.id, origin: ORIGIN });
    const text = await readFile(w.sessionsFile, "utf8");
    expect(text).not.toContain(token);
    expect(text).toContain(createHash("sha256").update(token).digest("hex"));
    expect((await stat(w.sessionsFile)).mode & 0o777).toBe(0o600);
    expect((await stat(w.devicesFile)).mode & 0o777).toBe(0o600);
  });

  it("binds a session to the address it was issued to, and one issued to none to none", async () => {
    const w = await world();
    const device = await w.store.addDevice({ kind: "remote-browser", label: "phone", credentialId: "phone-key", publicKey: w.record.publicKey });
    expect((await w.store.devices()).map((d) => d.kind)).toEqual(["local-browser", "remote-browser"]);
    const bound = await w.store.startSession(device.id, ORIGIN, "100.64.0.7");
    const free = await w.store.startSession(w.device.id, ORIGIN);
    // Before and after the time a check records lastSeenAt, which writes the row again.
    for (const wait of [0, 2 * 60_000, 2 * 60_000]) {
      w.clock.advance(wait);
      expect(await w.store.check(bound.token, ORIGIN, "100.64.0.8")).toBeUndefined();
      expect(await w.store.check(bound.token, ORIGIN)).toBeUndefined();
      expect(await w.store.check(bound.token, ORIGIN, "100.64.0.7")).toMatchObject({ device: device.id, peer: "100.64.0.7" });
      expect(await w.store.check(free.token, ORIGIN, "100.64.0.7")).toBeUndefined();
      expect(await w.store.check(free.token, ORIGIN)).toMatchObject({ device: w.device.id });
    }
    expect(JSON.parse(await readFile(w.sessionsFile, "utf8")).sessions.map((s: { peer?: string }) => s.peer)).toEqual(["100.64.0.7", undefined]);
  });

  it("refuses an empty address, and keeps the sessions there are", async () => {
    const w = await world();
    const { token } = await w.store.startSession(w.device.id, ORIGIN);
    await expect(w.store.startSession(w.device.id, ORIGIN, "")).rejects.toBeInstanceOf(IdentityStoreError);
    expect(await w.store.check(token, ORIGIN)).toBeDefined();
  });

  it("reads files written before a session had an address and a device could be remote", async () => {
    const w = await world();
    const at = new Date(w.clock.now()).toISOString();
    const token = "fake-test-token".padEnd(43, "x");
    const device = { id: "d1", kind: "local-browser", label: "localhost browser", credentialId: "key", alg: -7, scopes: ["read", "answer", "act", "admin"], enrolledAt: at, lastSeenAt: at };
    const session = { hash: createHash("sha256").update(token).digest("hex"), device: "d1", origin: ORIGIN, createdAt: at, lastSeenAt: at };
    await writeFile(w.devicesFile, JSON.stringify({ version: 1, devices: [device] }));
    await writeFile(w.sessionsFile, JSON.stringify({ version: 1, sessions: [session] }));
    expect(await w.store.devices()).toEqual([device]);
    expect(await w.store.check(token, ORIGIN)).toMatchObject(session);
  });

  it("fails a session 12 h 1 min idle", async () => {
    const w = await world();
    const { token } = await w.store.startSession(w.device.id, ORIGIN);
    w.clock.advance(12 * HOUR + 60_000);
    expect(await w.store.check(token, ORIGIN)).toBeUndefined();
  });

  it("fails a session 7 days after it started, even checked every few hours, and ends it at createdAt + 7 d near the end", async () => {
    const w = await world();
    const started = w.clock.now();
    const { token } = await w.store.startSession(w.device.id, ORIGIN);
    // Any gap under the 12 h idle limit keeps the session in use. Each check takes the lock and rewrites the sessions
    // file, so 44 checks (every 4 h, then hourly over the last 3 h) instead of 167 keep a loaded machine under 5 s.
    const hours = [...Array.from({ length: 41 }, (_, i) => 4 * (i + 1)), 165, 166, 167];
    // The hour whose expiry the loop checks must stay in the list.
    expect(hours).toContain(6 * 24 + 20);
    let at = 0;
    for (const hour of hours) {
      w.clock.advance((hour - at) * HOUR);
      at = hour;
      const session = await w.store.check(token, ORIGIN);
      expect(session, `hour ${hour}`).toBeDefined();
      if (hour === 6 * 24 + 20) expect(session?.expiresAt).toBe(new Date(started + 7 * DAY).toISOString());
    }
    expect(at).toBe(7 * 24 - 1);
    w.clock.advance(HOUR);
    expect(await w.store.check(token, ORIGIN)).toBeUndefined();
  });

  it("fails after endSession and on another origin", async () => {
    const w = await world();
    const { token } = await w.store.startSession(w.device.id, ORIGIN);
    expect(await w.store.check(token, "http://localhost:6768")).toBeUndefined();
    expect(await w.store.check(token, ORIGIN)).toBeDefined();
    await w.store.endSession(token);
    expect(await w.store.check(token, ORIGIN)).toBeUndefined();
  });

  it("answers undefined, without throwing, for a token of the wrong shape", async () => {
    const w = await world();
    await w.store.startSession(w.device.id, ORIGIN);
    const tokens = ["", "x", "a".repeat(44)];
    // A row for each of them, so only the shape check can refuse them.
    const sessions = JSON.parse(await readFile(w.sessionsFile, "utf8")) as { version: 1; sessions: Array<Record<string, string>> };
    const row = sessions.sessions[0] ?? {};
    for (const token of tokens) sessions.sessions.push({ ...row, hash: createHash("sha256").update(token).digest("hex") });
    await writeFile(w.sessionsFile, JSON.stringify(sessions));
    for (const token of tokens) expect(await w.store.check(token, ORIGIN), JSON.stringify(token)).toBeUndefined();
  });

  it("sees another instance's reset and removal at once, with no in-memory copy", async () => {
    for (const change of [(s: IdentityStore) => s.reset(), (s: IdentityStore, id: string) => s.removeForCredential(id)]) {
      const w = await world();
      const { token } = await w.store.startSession(w.device.id, ORIGIN);
      expect(await w.store.check(token, ORIGIN)).toBeDefined();
      await change(new IdentityStore(w.stateDir, w.clock), w.record.id);
      expect(await w.store.check(token, ORIGIN)).toBeUndefined();
    }
  });

  it("fails a session whose device record is gone, even when the session row is kept", async () => {
    const w = await world();
    const { token } = await w.store.startSession(w.device.id, ORIGIN);
    await writeFile(w.devicesFile, JSON.stringify({ version: 1, devices: [] }));
    expect(JSON.parse(await readFile(w.sessionsFile, "utf8")).sessions).toHaveLength(1);
    expect(await w.store.check(token, ORIGIN)).toBeUndefined();
  });

  it("never writes back a session a reset removed while a check waited to record lastSeenAt", async () => {
    const w = await world();
    const { token } = await w.store.startSession(w.device.id, ORIGIN);
    const other = new IdentityStore(w.stateDir, w.clock);
    let held = false;
    const checking = new IdentityStore(w.stateDir, w.clock, {
      beforeTouch: async () => {
        held = true;
        await other.reset();
      },
    });
    w.clock.advance(2 * 60_000);
    expect(await checking.check(token, ORIGIN)).toBeUndefined();
    expect(held).toBe(true);
    expect(JSON.parse(await readFile(w.sessionsFile, "utf8"))).toEqual({ version: 1, sessions: [] });
    expect(await w.store.check(token, ORIGIN)).toBeUndefined();
  });

  it("refuses a store that does not parse, and never rewrites it; reset replaces both", async () => {
    for (const which of ["devices", "sessions"] as const) {
      const w = await world();
      const { token } = await w.store.startSession(w.device.id, ORIGIN);
      const file = which === "devices" ? w.devicesFile : w.sessionsFile;
      await writeFile(file, "{");
      expect(await w.store.check(token, ORIGIN)).toBeUndefined();
      expect(await readFile(file, "utf8")).toBe("{");
      await expect(w.store.removeForCredential(w.record.id)).rejects.toBeInstanceOf(IdentityStoreError);
      expect(await readFile(file, "utf8")).toBe("{");
      await expect(w.store.moveCredential(w.record.id, "new-id")).rejects.toBeInstanceOf(IdentityStoreError);
      expect(await readFile(file, "utf8")).toBe("{");
      await w.store.reset();
      expect(JSON.parse(await readFile(w.devicesFile, "utf8"))).toEqual({ version: 1, devices: [] });
      expect(JSON.parse(await readFile(w.sessionsFile, "utf8"))).toEqual({ version: 1, sessions: [] });
    }
  });

  it("creates no identity folder when there is nothing to remove or move", async () => {
    const stateDir = await tempDir();
    const store = new IdentityStore(stateDir, new FakeClock());
    await store.removeForCredential("abc");
    await store.moveCredential("abc", "def");
    await expect(stat(join(stateDir, "identity"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("moves a device to a replaced passkey's id, and removes it with its sessions", async () => {
    const w = await world();
    const { token } = await w.store.startSession(w.device.id, ORIGIN);
    await w.store.moveCredential(w.record.id, "new-id");
    expect((await w.store.devices()).map((d) => d.credentialId)).toEqual(["new-id"]);
    expect(await w.store.check(token, ORIGIN)).toBeDefined();
    await w.store.removeForCredential("new-id");
    expect(await w.store.devices()).toEqual([]);
    expect(JSON.parse(await readFile(w.sessionsFile, "utf8")).sessions).toEqual([]);
  });

  it("records the new passkey's algorithm on a moved device, and keeps it when no key is given", async () => {
    const w = await world();
    const devices = JSON.parse(await readFile(w.devicesFile, "utf8")) as { version: 1; devices: Array<Record<string, unknown>> };
    for (const d of devices.devices) d.alg = -257;
    await writeFile(w.devicesFile, JSON.stringify(devices));
    await w.store.moveCredential(w.record.id, "kept");
    expect((await w.store.devices()).map((d) => d.alg)).toEqual([-257]);
    await w.store.moveCredential("kept", "new-id", w.record.publicKey);
    expect((await w.store.devices()).map((d) => [d.credentialId, d.alg])).toEqual([["new-id", -7]]);
  });

  it("refuses a key that does not decode, for a new device and for a moved one, and changes nothing", async () => {
    const w = await world();
    const before = await readFile(w.devicesFile, "utf8");
    const broken = "AAAA";
    for (const refused of [
      () => w.store.addDevice({ kind: "remote-browser", label: "phone", credentialId: "phone-key", publicKey: broken }),
      () => w.store.moveCredential(w.record.id, "new-id", broken),
    ]) {
      const error = await refused().then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(IdentityStoreError);
      expect((error as Error).message).toMatch(/the passkey's public key (does not decode|names no algorithm)/);
      expect(await readFile(w.devicesFile, "utf8")).toBe(before);
    }
  });

  it("ends only the session its token names", async () => {
    const w = await world();
    const first = await w.store.startSession(w.device.id, ORIGIN);
    const second = await w.store.startSession(w.device.id, ORIGIN);
    await w.store.endSession(first.token);
    expect(await w.store.check(first.token, ORIGIN)).toBeUndefined();
    expect(await w.store.check(second.token, ORIGIN)).toBeDefined();
  });

  it("keeps at most 20 sessions: the 21st drops the oldest", async () => {
    const w = await world();
    const tokens: string[] = [];
    for (let i = 0; i < 21; i++) {
      tokens.push((await w.store.startSession(w.device.id, ORIGIN)).token);
      w.clock.advance(1000);
    }
    expect(JSON.parse(await readFile(w.sessionsFile, "utf8")).sessions).toHaveLength(20);
    expect(await w.store.check(tokens[0] ?? "", ORIGIN)).toBeUndefined();
    expect(await w.store.check(tokens[1] ?? "", ORIGIN)).toBeDefined();
    expect(await w.store.check(tokens[20] ?? "", ORIGIN)).toBeDefined();
  });
});

describe("IdentityStore, revoking and signing out everywhere", () => {
  const MINUTE = 60_000;
  /** Two records of one passkey and one of another, each with a session, and an approved client of the first. */
  async function two() {
    const w = await world();
    const twin = await w.store.addDevice({ kind: "local-browser", label: "Safari again", credentialId: w.record.id, publicKey: w.record.publicKey });
    const other = await w.store.addDevice({ kind: "remote-browser", label: "phone", credentialId: "phone-key", publicKey: w.record.publicKey });
    const mine = (await w.store.startSession(w.device.id, ORIGIN)).token;
    const twins = (await w.store.startSession(twin.id, ORIGIN)).token;
    const others = (await w.store.startSession(other.id, "https://phone", "100.64.0.7")).token;
    const clientsFile = join(w.stateDir, "identity", "oauth.json");
    await writeFile(clientsFile, '{"kept":"as it is"}');
    const bytes = () => Promise.all([w.devicesFile, w.sessionsFile, clientsFile, join(w.stateDir, "passkey.json")].map((f) => readFile(f, "utf8")));
    return { ...w, twin, other, mine, twins, others, bytes, lastSeen: async (id: string) => (await w.store.deviceUse()).find((d) => d.device.id === id)?.device.lastSeenAt };
  }
  const iso = (ms: number) => new Date(ms).toISOString();

  it("revokes a device with every record of its passkey and their sessions, and nothing of another device", async () => {
    const w = await two();
    const [, , clients, passkey] = await w.bytes();
    const before = new IdentityStore(w.stateDir, w.clock);
    expect(await w.store.revokeDevice(w.device.id)).toBe(true);
    expect((await w.store.devices()).map((d) => d.id)).toEqual([w.other.id]);
    for (const store of [w.store, before]) {
      expect(await store.check(w.mine, ORIGIN)).toBeUndefined();
      expect(await store.check(w.twins, ORIGIN)).toBeUndefined();
      expect(await store.check(w.others, "https://phone", "100.64.0.7")).toBeDefined();
    }
    expect(JSON.parse(await readFile(w.sessionsFile, "utf8")).sessions).toHaveLength(1);
    expect((await w.bytes()).slice(2)).toEqual([clients, passkey]);
    await expect(w.store.startSession(w.device.id, ORIGIN)).rejects.toThrow("no such device");
  });

  it("changes no byte for an id no device has, a short one included, and makes no folder", async () => {
    const w = await two();
    const before = await w.bytes();
    for (const id of ["nope", w.device.id.slice(0, 8), ""]) expect(await w.store.revokeDevice(id)).toBe(false);
    expect(await w.bytes()).toEqual(before);
    const empty = await tempDir();
    const store = new IdentityStore(empty, w.clock);
    expect(await store.revokeDevice("nope")).toBe(false);
    await store.endAllSessions();
    expect(await readdir(empty)).toEqual([]);
  });

  it("signs out both pages everywhere, keeps devices and clients, and takes a sign-in that ends just after", async () => {
    const w = await two();
    const [, , clients] = await w.bytes();
    await w.store.endAllSessions();
    expect(await w.store.live([{ token: w.mine, origin: ORIGIN }, { token: w.others, origin: "https://phone", peer: "100.64.0.7" }])).toEqual([undefined, undefined]);
    expect(JSON.parse(await readFile(w.sessionsFile, "utf8")).sessions).toEqual([]);
    expect(await w.store.devices()).toHaveLength(3);
    expect((await w.bytes())[2]).toBe(clients);
    const { token } = await w.store.startSession(w.device.id, ORIGIN);
    expect(await w.store.check(token, ORIGIN)).toBeDefined();
  });

  it("knows when a device was last seen to a minute, also after its session ended in any way", async () => {
    const ends: Array<[string, (w: Awaited<ReturnType<typeof two>>) => Promise<void>]> = [
      ["still open", async () => {}],
      ["signed out", (w) => w.store.endSession(w.mine)],
      ["signed out everywhere", (w) => w.store.endAllSessions()],
      ["dropped by the 21st", async (w) => {
        for (let i = 0; i < 20; i++) await w.store.startSession(w.other.id, ORIGIN);
        expect(await w.store.check(w.mine, ORIGIN)).toBeUndefined();
      }],
    ];
    for (const [name, end] of ends) {
      const w = await two();
      let used = 0;
      for (const step of [50_000, 30_000, 59_000]) {
        w.clock.advance(step);
        used = w.clock.now();
        expect(await w.store.check(w.mine, ORIGIN)).toBeDefined();
      }
      w.clock.advance(HOUR);
      await end(w);
      const seen = Date.parse((await w.lastSeen(w.device.id)) ?? "");
      expect(used - seen, name).toBeLessThan(MINUTE);
      expect(used - seen, name).toBeGreaterThanOrEqual(0);
      expect(seen, name).toBeGreaterThan(Date.parse(w.device.enrolledAt));
      expect(await w.lastSeen(w.twin.id), name).toBe(iso(Date.parse(w.device.enrolledAt)));
    }
  });

  it("signs out though the devices cannot be read", async () => {
    const w = await two();
    await writeFile(w.devicesFile, "{");
    await w.store.endSession(w.mine);
    expect(JSON.parse(await readFile(w.sessionsFile, "utf8")).sessions).toHaveLength(2);
    expect(await readFile(w.devicesFile, "utf8")).toBe("{");
  });

  it("asks whether sessions live without a write and without lengthening them, and lets nobody in when a file does not parse", async () => {
    const w = await two();
    const claims = [{ token: w.mine, origin: ORIGIN }, { token: w.mine, origin: "http://other" }, { token: w.others, origin: "https://phone", peer: "100.64.0.8" }, { token: "short", origin: ORIGIN }];
    const before = await w.bytes();
    for (let i = 0; i < 12; i++) {
      expect((await w.store.live(claims)).map((s) => s?.device)).toEqual([w.device.id, undefined, undefined, undefined]);
      w.clock.advance(HOUR);
    }
    expect((await w.store.live(claims))[0]).toBeUndefined();
    expect(await w.bytes()).toEqual(before);
    for (const file of ["devicesFile", "sessionsFile"] as const) {
      const v = await two();
      await writeFile(v[file], "{");
      expect(await v.store.live([{ token: v.mine, origin: ORIGIN }]), file).toEqual([undefined]);
    }
  });

  it("lists each device with its live sessions and marks the caller's", async () => {
    const w = await two();
    await w.store.startSession(w.device.id, ORIGIN);
    const rows = async (caller?: Parameters<IdentityStore["deviceUse"]>[0]) => (await w.store.deviceUse(caller)).map((d) => [d.device.id, d.sessions, d.current]);
    expect(await rows({ token: w.mine, origin: ORIGIN })).toEqual([[w.device.id, 2, true], [w.twin.id, 1, false], [w.other.id, 1, false]]);
    expect((await rows({ token: w.mine, origin: "http://other" })).some((r) => r[2])).toBe(false);
    w.clock.advance(12 * HOUR);
    expect((await rows()).map((r) => r[1])).toEqual([0, 0, 0]);
  });
});

describe("IdentityStore, the OAuth clients", () => {
  /** A client on the page at ORIGIN that `credentialId` approved, with its tokens. */
  async function granted(store: IdentityStore, credentialId: string) {
    const client = await store.clients.register({ origin: ORIGIN, name: "Test client", redirectUris: ["http://127.0.0.1:4567/callback"] });
    if (!("id" in client)) throw new Error("no place for a client");
    expect(await store.clients.confirm(client, { credentialId, registered: async () => true, scopes: ["read"] })).toBe("confirmed");
    const tokens = await store.clients.startFamily(client.id, ORIGIN, { family: "fake-test-family".padEnd(43, "x"), resource: RESOURCE, scopes: ["read"] });
    if (tokens === undefined) throw new Error("no tokens");
    return { id: client.id, access: tokens.accessToken };
  }
  const RESOURCE = `${ORIGIN}/mcp`;
  const ids = async (store: IdentityStore) => (JSON.parse(await readFile(store.clients.file, "utf8")) as { clients: Array<{ id: string }> }).clients.map((c) => c.id);

  it("go with the passkey that approved them, and follow the one that replaced it, with or without devices", async () => {
    for (const devices of [true, false]) {
      const w = await world();
      if (!devices) await rm(w.devicesFile);
      const own = await granted(w.store, w.record.id);
      const other = await granted(w.store, "other-key");
      const outside = new IdentityStore(w.stateDir, w.clock);
      await outside.moveCredential(w.record.id, "new-id", w.record.publicKey);
      expect(await w.store.clients.check(own.access, RESOURCE)).toMatchObject({ client: { id: own.id, approval: { credentialId: "new-id" } } });
      await outside.removeForCredential(w.record.id);
      expect(await ids(w.store)).toEqual([own.id, other.id]);
      await outside.removeForCredential("new-id");
      expect(await ids(w.store)).toEqual([other.id]);
      expect(await w.store.clients.check(own.access, RESOURCE)).toBeUndefined();
      expect(await w.store.clients.check(other.access, RESOURCE)).toBeDefined();
      await outside.forgetAll();
      expect(await ids(w.store)).toEqual([]);
    }
  });

  it("are handled when the devices cannot be read, and the devices when they cannot; the failure is still reported", async () => {
    const w = await world();
    const { token } = await w.store.startSession(w.device.id, ORIGIN);
    await granted(w.store, w.record.id);
    await writeFile(w.store.clients.file, "{");
    await expect(w.store.moveCredential(w.record.id, "new-id")).rejects.toThrow(/oauth\.json is not valid JSON/);
    expect((await w.store.devices()).map((d) => d.credentialId)).toEqual(["new-id"]);
    await expect(w.store.removeForCredential("new-id")).rejects.toBeInstanceOf(IdentityStoreError);
    expect(await w.store.devices()).toEqual([]);
    expect(await w.store.check(token, ORIGIN)).toBeUndefined();
    const v = await world();
    await granted(v.store, v.record.id);
    await writeFile(v.devicesFile, "{");
    await expect(v.store.removeForCredential(v.record.id)).rejects.toThrow(/devices\.json is not valid JSON/);
    expect(await ids(v.store)).toEqual([]);
    // With both unreadable, the older file's failure is the one reported.
    await writeFile(v.store.clients.file, "{");
    await expect(v.store.removeForCredential(v.record.id)).rejects.toThrow(/devices\.json/);
  });

  it("make no folder and no file when there are none", async () => {
    const stateDir = await tempDir();
    const store = new IdentityStore(stateDir, new FakeClock());
    await store.removeForCredential("abc");
    await store.moveCredential("abc", "def");
    await store.forgetAll();
    await expect(stat(join(stateDir, "identity"))).rejects.toMatchObject({ code: "ENOENT" });
    await store.reset();
    expect((await readdir(join(stateDir, "identity"))).sort()).toEqual(["devices.json", "sessions.json"]);
  });
});

describe("IdentityStore, the app's signing keys", () => {
  it("leaves no key when an add meets a revoke of its client, in either order", async () => {
    const { store, stateDir } = await world();
    // The revoke waits for the keys' lock until the add let it go, however long the disk takes.
    let adding: Promise<unknown> | undefined;
    const waiting = new FakeClock();
    waiting.sleep = async () => void (await adding);
    const other = new IdentityStore(stateDir, waiting);
    const first = await appClient(store, "key");
    let revoking: Promise<unknown> | undefined;
    // The client is still approved when the add asks, and goes before the key is written.
    adding = addKey(store, first.id, {
      approved: async () => {
        const approved = (await store.clients.list()).some((c) => c.id === first.id);
        revoking = other.removeClient(first.id);
        while ((await store.clients.list()).some((c) => c.id === first.id)) await new Promise((done) => setImmediate(done));
        return approved;
      },
    });
    await adding;
    await revoking;
    expect(await store.appKeys.list()).toEqual([]);

    const second = await appClient(store, "key");
    await other.removeClient(second.id);
    await expect(addKey(store, second.id)).rejects.toThrow("not approved");
    expect(await store.appKeys.list()).toEqual([]);
  });

  it("tells both failures of a reset", async () => {
    const { store, devicesFile } = await world();
    await appClient(store, "key");
    await hold(devicesFile);
    await hold(store.clients.file);
    await expect(store.reset()).rejects.toThrow(/devices\.json\.lock.*oauth\.json\.lock/);
  });
});

describe("sign-in codes", () => {
  it("say to run klyro identity code when none waits; the remote store keeps its text", async () => {
    const dir = await tempDir();
    const clock = new FakeClock();
    const codes = identityCodes({ paths: { stateDir: dir } as never, clock });
    await expect(codes.take("ABCDE-FGHJK")).rejects.toThrow(NO_SIGN_IN_CODE);
    expect(NO_SIGN_IN_CODE).toContain("klyro identity code");
    expect(codes.file).toBe(join(dir, "identity", "enroll.json"));
    const remote = new EnrollmentStore(join(dir, "remote-enroll.json"), clock);
    await expect(remote.take("ABCDE-FGHJK")).rejects.toThrow(new EnrollmentError("no enrollment code is waiting; generate one on Klyro's local Settings page"));
    const { code } = await codes.issue();
    await expect(codes.take(code)).resolves.toBeUndefined();
  });
});

describe("klyro identity", () => {
  async function cli(options: { env?: Record<string, string>; terminal?: boolean; onOut?: (configFile: string) => void } = {}) {
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
    let out = "";
    const run = async (...args: string[]) => {
      out = "";
      const program = buildProgram({
        env: options.env ?? {},
        isTerminal: () => options.terminal ?? true,
        paths,
        clock: new FakeClock(),
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
        out: (t) => {
          out += t;
          options.onOut?.(paths.configFile);
        },
        fail: () => {},
        interactive: async () => 0,
        stdin: async () => "",
      });
      program.exitOverride();
      for (const command of program.commands) command.exitOverride();
      await program.parseAsync(["node", "klyro", ...args]);
      return out;
    };
    return { run, paths };
  }

  it("refuses inside a session, even with an empty variable, and without a terminal", async () => {
    for (const options of [{ env: { KLYRO_ROLE: "" } }, { env: { KLYRO_SESSION: "x" } }, { terminal: false }]) {
      const k = await cli(options);
      for (const command of [["code"], ["reset"], ["clients"], ["clients", "revoke", "abcdef"]]) {
        await expect(k.run("identity", ...command), `${JSON.stringify(options)} ${command.join(" ")}`).rejects.toBeInstanceOf(Refusal);
      }
      await expect(stat(join(k.paths.stateDir, "identity"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("changes identity settings only outside a session, and says when a change takes effect", async () => {
    for (const env of [{ KLYRO_ROLE: "" }, { KLYRO_SESSION: "x" }]) {
      const k = await cli({ env });
      const before = await readFile(k.paths.configFile, "utf8");
      await expect(k.run("config", "set", "identity.signIn", "false")).rejects.toBeInstanceOf(Refusal);
      await expect(k.run("config", "set", "identity", '{"signIn":false}')).rejects.toBeInstanceOf(Refusal);
      expect(await readFile(k.paths.configFile, "utf8")).toBe(before);
      // Every other key still goes through.
      await k.run("config", "set", "maxWorkingSessions", "3");
    }
    const k = await cli();
    await k.run("config", "set", "identity", '{"signIn":false}');
    const on = await k.run("config", "set", "identity.signIn", "true");
    expect(on.split("\n")).toEqual([
      "identity.signIn = true",
      "Takes effect within 5 seconds.",
      "Sign-in is now turned on. Check that the registered passkey is yours: klyro passkey status says since when one is registered.",
      "If none is registered, register the first one on the page with a code from klyro identity code.",
      "Only if the registered one is not yours, turn sign-in off again: klyro config set identity.signIn false. Then remove that passkey: klyro passkey remove.",
      "Streams and terminals already open without a sign-in end within seconds.",
      "",
    ]);
    expect(on).not.toContain("Before turning sign-in on");
    expect(on).not.toMatch(/restart|klyro inbox serve/);
    // The question the page asks before the same change.
    const question = SETTINGS_HELP["identity.signIn"]?.confirm?.text;
    expect(question).toContain("streams and terminals already open without a sign-in end within seconds");
    expect(question).not.toMatch(/restart|klyro inbox serve/);
    expect(await k.run("config", "set", "identity.signIn", "false")).toBe("identity.signIn = false\nTakes effect within 5 seconds.\n");
  });

  it("prints the same lines for identity.signIn with remote access on and off", async () => {
    const k = await cli();
    const without = await k.run("config", "set", "identity.signIn", "true");
    await writeFile(k.paths.configFile, JSON.stringify({ timeZone: "UTC", remote: { enabled: true } }));
    expect(await k.run("config", "set", "identity.signIn", "true")).toBe(without);
    expect(await k.run("config", "explain", "identity.signIn")).toMatch(/Tailscale page a device needs a code for its first sign-in/);
  });

  it.each(["code", "reset"])("%s names the Tailscale page and the enrollment command only while remote access is on", async (command) => {
    const k = await cli();
    expect(await k.run("identity", command)).not.toMatch(/Tailscale|remote enroll/);
    await writeFile(k.paths.configFile, JSON.stringify({ timeZone: "UTC", remote: { enabled: true } }));
    const out = await k.run("identity", command);
    expect(out).toContain("On the Tailscale page it signs in a passkey that has no device record yet.");
    expect(out).toContain("klyro remote enroll");
  });

  it("prints a code and the local page, and says when it works", async () => {
    const k = await cli();
    await k.run("config", "set", "identity.signIn", "false");
    const out = await k.run("identity", "code");
    expect(out).toMatch(/^Code: [A-Z2-9]{5}-[A-Z2-9]{5}$/m);
    expect(out).toContain("http://localhost:6767/inbox");
    expect(out).toContain("sign-in screen");
    expect(out).not.toMatch(/#\d/);
    expect(out).toContain("only once");
    await k.run("config", "set", "identity.signIn", "true");
    const on = await k.run("identity", "code");
    expect(on).toContain("sign-in screen");
    expect(on).not.toMatch(/#\d/);
    expect(on).not.toContain("only once");
  });

  it("reset empties both stores, leaves the passkey alone, and prints a new code", async () => {
    const k = await cli();
    const w = await world();
    const passkeyFile = join(k.paths.stateDir, "passkey.json");
    await mkdir(k.paths.stateDir, { recursive: true });
    await writeFile(passkeyFile, await readFile(join(w.stateDir, "passkey.json")));
    const before = await readFile(passkeyFile);
    const store = new IdentityStore(k.paths.stateDir, new FakeClock());
    const device = await store.addDevice({ kind: "local-browser", label: "Safari", credentialId: w.record.id, publicKey: w.record.publicKey });
    await store.startSession(device.id, ORIGIN);
    const out = await k.run("identity", "reset");
    expect(out).toMatch(/^Code: /m);
    expect(JSON.parse(await readFile(join(k.paths.stateDir, "identity", "devices.json"), "utf8"))).toEqual({ version: 1, devices: [] });
    expect(JSON.parse(await readFile(join(k.paths.stateDir, "identity", "sessions.json"), "utf8"))).toEqual({ version: 1, sessions: [] });
    expect((await readFile(passkeyFile)).equals(before)).toBe(true);
  });

  it("reset forgets the OAuth clients too, also from a file that does not parse, and says so", async () => {
    const k = await cli();
    const store = new IdentityStore(k.paths.stateDir, new FakeClock());
    const client = await store.clients.register({ origin: ORIGIN, redirectUris: ["http://127.0.0.1:4567/callback"] });
    if (!("id" in client)) throw new Error("no place for a client");
    await store.clients.confirm(client, { credentialId: "key", registered: async () => true, scopes: ["read"] });
    const tokens = await store.clients.startFamily(client.id, ORIGIN, { family: "fake-test-family".padEnd(43, "x"), resource: `${ORIGIN}/mcp`, scopes: ["read"] });
    expect(await store.clients.check(tokens?.accessToken ?? "", `${ORIGIN}/mcp`)).toBeDefined();
    expect(await k.run("identity", "reset")).toContain("OAuth client");
    expect(await store.clients.check(tokens?.accessToken ?? "", `${ORIGIN}/mcp`)).toBeUndefined();
    expect(await store.clients.find(client.id, ORIGIN)).toBeUndefined();
    await writeFile(store.clients.file, "{");
    await k.run("identity", "reset");
    expect(JSON.parse(await readFile(store.clients.file, "utf8"))).toEqual({ version: 1, clients: [] });
  });

  it("reset leaves the app's signing keys byte for byte, damaged ones too, and one left can then be removed", async () => {
    const k = await cli();
    const store = new IdentityStore(k.paths.stateDir, new FakeClock());
    const { key } = await appWithKey(store, "key");
    const before = await readFile(store.appKeys.file, "utf8");
    await k.run("identity", "reset");
    expect(await readFile(store.appKeys.file, "utf8")).toBe(before);
    expect(await k.run("remote", "keys")).toMatch(new RegExp(`^${key.id}  .*so it signs nothing`, "m"));
    await k.run("remote", "keys", "remove", key.id);
    expect(await store.appKeys.list()).toEqual([]);
    await writeFile(store.appKeys.file, "{ damaged");
    await k.run("identity", "reset");
    expect(await readFile(store.appKeys.file, "utf8")).toBe("{ damaged");
  });
});

describe("klyro identity clients", () => {
  const LOCAL = "http://localhost:6767";
  const TAILSCALE = "https://mac.tail1234.ts.net";
  const URIS = ["http://127.0.0.1:4567/callback"];

  async function rig(signIn = true) {
    const paths = await tempPaths();
    const clock = new FakeClock();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn } }));
    const identity = new IdentityStore(paths.stateDir, clock);
    const store = identity.clients;
    let failed = false;
    const klyro = async (...args: string[]) => {
      let out = "";
      failed = false;
      const program = buildProgram({ env: {}, isTerminal: () => true, paths, clock, run: async () => ({ code: 0, stdout: "", stderr: "" }), out: (t) => (out += t), fail: () => void (failed = true), interactive: async () => 0, stdin: async () => "" });
      await program.parseAsync(["node", "klyro", ...args]);
      return out;
    };
    const run = (...args: string[]) => klyro("identity", "clients", ...args);
    const register = async (origin = LOCAL, name?: string, redirectUris = URIS) => {
      const client = await store.register({ origin, name, redirectUris });
      if ("retryAfter" in client) throw new Error("no place for a client");
      return client;
    };
    const approve = async (origin = LOCAL, name?: string) => {
      const client = await register(origin, name);
      await store.confirm(client, { credentialId: "key", registered: async () => true, scopes: ["read", "records"] });
      const tokens = await store.startFamily(client.id, origin, { family: "fake-test-family".padEnd(43, "x"), resource: `${origin}/mcp`, scopes: ["read"] });
      if (tokens === undefined) throw new Error("no tokens");
      return { ...client, tokens };
    };
    const text = () => readFile(store.file, "utf8");
    return { store, identity, clock, run, klyro, failed: () => failed, register, approve, text, paths };
  }

  it("lists the approved clients of both pages, then the waiting ones, with unseen characters escaped and no token", async () => {
    const r = await rig();
    expect(await r.run()).toBe("No approved clients.\n");
    await expect(stat(join(r.paths.stateDir, "identity"))).rejects.toMatchObject({ code: "ENOENT" });
    const at = new Date(r.clock.now()).toISOString();
    const one = await r.approve(LOCAL, "a\u001b[2J\u202eb");
    const two = await r.approve(TAILSCALE);
    const waiting = await r.register(LOCAL, "Waits");
    r.clock.advance(5 * 60_000);
    await r.store.noteSeen(one.id, undefined);
    const out = await r.run();
    expect(out.split("\n")).toEqual([
      "Approved clients:",
      `  ${one.id}  "a\\u001b[2J\\u202eb"  MCP client  ${LOCAL}  read records  approved ${at}  last seen ${new Date(r.clock.now()).toISOString()}`,
      `  ${two.id}  (no name)  MCP client  ${TAILSCALE}  read records  approved ${at}  never seen`,
      "Waiting for your approval:",
      `  ${waiting.id}  "Waits"  MCP client  ${LOCAL}  registered ${at}`,
      "",
    ]);
    expect(await r.text()).toMatch(/[0-9a-f]{64}/);
    for (const secret of [one.tokens.accessToken, one.tokens.refreshToken, ...((await r.text()).match(/[0-9a-f]{64}/g) ?? [])]) expect(out).not.toContain(secret);
  });

  it("reads a file written before the scope answer as before, and writes and reads a client that has it, in the same version", async () => {
    const r = await rig();
    const at = new Date(r.clock.now()).toISOString();
    const old = { id: "11111111-1111-4222-8333-444455556666", origin: LOCAL, redirectUris: URIS, registeredAt: at, approval: { at, scopes: ["read", "records"], credentialId: "key" } };
    await mkdir(join(r.paths.stateDir, "identity"), { recursive: true });
    await writeFile(r.store.file, JSON.stringify({ version: 1, clients: [old] }));
    expect(await r.store.list()).toEqual([old]);
    const app = await r.register(TAILSCALE, "Klyro", ["sh.klyro.app:/oauth/callback"]);
    await r.store.confirm(app, { credentialId: "key", registered: async () => true, scopes: ["read", "answer"] });
    const written = JSON.parse(await r.text());
    expect([written.version, written.clients[0], written.clients[1].approval.scopes]).toEqual([1, old, ["read", "answer"]]);
    expect((await r.store.list()).map((c) => c.approval?.scopes)).toEqual([["read", "records"], ["read", "answer"]]);
    expect(await r.run()).toContain(`  ${app.id}  "Klyro"  mobile app  ${TAILSCALE}  read answer  approved ${at}`);
  });

  it("names each client's kind by its address, whatever it calls itself", async () => {
    const r = await rig();
    const app = ["sh.klyro.app:/oauth/callback"];
    const approved = await r.register(TAILSCALE, "MCP client", app);
    await r.store.confirm(approved, { credentialId: "key", registered: async () => true, scopes: ["read"] });
    const mcp = await r.approve(TAILSCALE, "mobile app");
    const waiting = [await r.register(TAILSCALE, undefined, app), await r.register(TAILSCALE, "Klyro")];
    const lines = (await r.run()).split("\n");
    const line = (id: string) => lines.find((l) => l.includes(id));
    expect(line(approved.id)).toContain(`"MCP client"  mobile app  ${TAILSCALE}  read  approved`);
    expect(line(mcp.id)).toContain(`"mobile app"  MCP client  ${TAILSCALE}`);
    expect(waiting.map((c) => line(c.id))).toEqual([expect.stringContaining("(no name)  mobile app  "), expect.stringContaining('"Klyro"  MCP client  ')]);
    expect(await r.run("revoke", approved.id)).toContain(`the client ${approved.id}`);
    expect((await r.store.list()).map((c) => c.id)).not.toContain(approved.id);
  });

  it("says when sign-in is off", async () => {
    const r = await rig(false);
    expect(await r.run()).toContain("Sign-in is off");
    expect(await r.run("revoke", (await r.register()).id)).toContain("Sign-in is off");
  });

  it("revoke removes exactly the client named, at once for a store opened before", async () => {
    const r = await rig();
    const [one, two, waiting] = [await r.approve(LOCAL, "One"), await r.approve(TAILSCALE), await r.register()];
    expect(await r.store.check(one.tokens.accessToken, `${LOCAL}/mcp`)).toBeDefined();
    const out = await r.run("revoke", one.id);
    expect(out).toContain(`the client ${one.id}  "One"`);
    expect(await r.store.check(one.tokens.accessToken, `${LOCAL}/mcp`)).toBeUndefined();
    expect((await r.store.list()).map((c) => c.id)).toEqual([two.id, waiting.id]);
    expect(await r.run("revoke", waiting.id.slice(0, 6))).toContain(`the waiting client ${waiting.id}`);
    expect((await r.store.list()).map((c) => c.id)).toEqual([two.id]);
    expect(await r.store.check(two.tokens.accessToken, `${TAILSCALE}/mcp`)).toBeDefined();
  });

  it("revoke changes nothing for a short, shared or unknown id, and fails", async () => {
    const r = await rig();
    const { id } = await r.approve();
    await r.register();
    const file = JSON.parse(await r.text()) as { clients: Array<{ id: string }> };
    const twin = `${id.slice(0, 8)}-twin`;
    if (file.clients[1] !== undefined) file.clients[1].id = twin;
    await writeFile(r.store.file, JSON.stringify(file));
    const before = await r.text();
    for (const [given, why] of [[id.slice(0, 5), "at least its first 6"], [id.slice(0, 8), "2 clients have"], ["zzzzzzzz", "no client has"], ["", "at least its first 6"]] as const) {
      // The CLI prints a Refusal and exits 1.
      const failed = r.run("revoke", given);
      await expect(failed, given).rejects.toBeInstanceOf(Refusal);
      await expect(failed, given).rejects.toThrow(why);
    }
    expect(await r.text()).toBe(before);
    expect(await r.run("revoke", twin)).toContain(twin);
  });

  it("revoke removes the client's signing key too, and another client's stays", async () => {
    const r = await rig();
    const [one, two] = [await appWithKey(r.identity, "key"), await appWithKey(r.identity, "key")];
    expect(await r.run("revoke", one.client)).toContain("with its tokens and its app signing key.");
    expect(r.failed()).toBe(false);
    expect((await r.store.list()).map((c) => c.id)).toEqual([two.client]);
    expect(await r.identity.appKeys.list()).toEqual([two.key]);
  });

  it("revoke changes nothing when the clients' step fails", async () => {
    const r = await rig();
    const { client, key } = await appWithKey(r.identity, "key");
    await hold(r.store.file);
    await expect(r.run("revoke", client)).rejects.toThrow();
    expect((await r.store.list()).map((c) => c.id)).toEqual([client]);
    expect(await r.identity.appKeys.list()).toEqual([key]);
  });

  it("revoke says what remains, with no path, and fails when only the key's step does; the command it names ends it", async () => {
    const r = await rig();
    const { client, key } = await appWithKey(r.identity, "key");
    const release = await hold(r.identity.appKeys.file);
    const out = await r.run("revoke", client);
    expect(r.failed()).toBe(true);
    expect(out).toContain(`Removed the client ${client}`);
    expect(out).toContain(HELD);
    expect(out).not.toMatch(/move it away|Restore/);
    expect(out).not.toContain(r.paths.stateDir);
    expect([await r.store.list(), await r.identity.appKeys.list()]).toEqual([[], [key]]);
    await release();
    const commands = commandsIn(out);
    expect(commands).toEqual([["remote", "keys", "remove", key.id.slice(0, 12)]]);
    for (const command of commands) await r.klyro(...command);
    expect(r.failed()).toBe(false);
    expect(await r.identity.appKeys.list()).toEqual([]);

    const next = await appWithKey(r.identity, "key");
    await writeFile(r.identity.appKeys.file, "{");
    const damaged = await r.run("revoke", next.client);
    expect(r.failed()).toBe(true);
    expect(damaged).toContain(DAMAGED);
    expect(damaged).not.toContain(r.paths.stateDir);
    expect(await r.store.list()).toEqual([]);
  });

  it("revoke of a waiting client gives its place to the next one at once", async () => {
    const r = await rig();
    const first = await r.register();
    for (let i = 1; i < 20; i++) await r.register();
    expect(await r.store.register({ origin: LOCAL, redirectUris: URIS })).toHaveProperty("retryAfter");
    await r.run("revoke", first.id);
    expect(await r.store.register({ origin: LOCAL, redirectUris: URIS })).toHaveProperty("id");
  });
});

describe("Signer sign-in", () => {
  it("verifies a sign-in assertion once", async () => {
    const w = await world();
    const assertion = w.key.sign(await w.signer.signInOptions());
    expect(await w.signer.verifySignIn(assertion as never)).toEqual({ credentialId: w.record.id });
    await expect(w.signer.verifySignIn(assertion as never)).rejects.toBeInstanceOf(SignatureError);
  });

  it("refuses an assertion made without user verification", async () => {
    const w = await world();
    w.key.userVerified = false;
    await expect(w.signer.verifySignIn(w.key.sign(await w.signer.signInOptions()) as never)).rejects.toBeInstanceOf(SignatureError);
  });

  it("never takes an action signature as a sign-in, nor a sign-in as an action", async () => {
    const w = await world();
    const action = { kind: "update" } as const;
    await expect(w.signer.verifySignIn(w.key.sign(await w.signer.actionOptions(action)) as never)).rejects.toBeInstanceOf(SignatureError);
    await expect(w.signer.verifyAction(action, w.key.sign(await w.signer.signInOptions()) as never)).rejects.toBeInstanceOf(SignatureError);
  });

  it("has no sign-in options without a passkey", async () => {
    const dir = await tempDir();
    const signer = new Signer({ passkeys: new PasskeyStore(join(dir, "passkey.json")), clock: new FakeClock(), origin: ORIGIN });
    await expect(signer.signInOptions()).rejects.toBeInstanceOf(SignatureError);
  });

  it("says whether a registration's options were issued after a code was taken", async () => {
    for (const codeTaken of [true, false]) {
      const dir = await tempDir();
      const signer = new Signer({ passkeys: new PasskeyStore(join(dir, "passkey.json")), clock: new FakeClock(), origin: ORIGIN });
      const options = await signer.registrationOptions(codeTaken ? { codeTaken: true } : {});
      const result = await signer.register(new SoftAuthenticator(ORIGIN).register(options) as never);
      expect(result.codeTaken).toBe(codeTaken);
      expect(result.replaced).toBeUndefined();
    }
  });
});

describe("Signer.register, replacing a passkey", () => {
  it("refuses a replacement once the passkey that signed for it was removed, or another was registered", async () => {
    for (const another of [false, true]) {
      const w = await world();
      const response = new SoftAuthenticator(ORIGIN).register(await w.signer.replaceOptions()) as never;
      await w.passkeys.remove();
      const owner = new SoftAuthenticator(ORIGIN);
      if (another) await w.signer.register(owner.register(await w.signer.registrationOptions({ codeTaken: true })) as never);
      await expect(w.signer.register(response, { only: ["code", "replacement"] }), String(another)).rejects.toBeInstanceOf(SignatureError);
      expect((await w.passkeys.read())?.id).toBe(another ? owner.id : undefined);
    }
  });
});

describe("Signer.register, restricted to kinds of challenge", () => {
  const kinds = ["plain", "code", "replacement"] as const;

  /** A signer and a new passkey's answer to a challenge of `kind`; only a replacement has a passkey to start with. */
  async function answering(kind: (typeof kinds)[number]) {
    const file = join(await tempDir(), "passkey.json");
    const signer = new Signer({ passkeys: new PasskeyStore(file), clock: new FakeClock(), origin: ORIGIN });
    if (kind === "replacement") await signer.register(new SoftAuthenticator(ORIGIN).register(await signer.registrationOptions()) as never);
    const options = kind === "replacement" ? await signer.replaceOptions() : await signer.registrationOptions(kind === "code" ? { codeTaken: true } : {});
    const response = new SoftAuthenticator(ORIGIN).register(options) as never;
    const saved = () => readFile(file, "utf8").catch(() => undefined);
    return { signer, response, saved };
  }

  it.each<{ only: readonly RegistrationChallenge[] | undefined }>([{ only: ["code"] }, { only: ["replacement"] }, { only: ["code", "replacement"] }, { only: undefined }])("takes only what $only names", async ({ only }) => {
    for (const kind of kinds) {
      const { signer, response, saved } = await answering(kind);
      const before = await saved();
      expect(before === undefined, kind).toBe(kind !== "replacement");
      const registering = signer.register(response, only !== undefined ? { only } : {});
      if (only === undefined || (kind !== "plain" && only.includes(kind))) {
        const { id, codeTaken, replaced } = await registering;
        expect(JSON.parse((await saved()) ?? "{}"), kind).toMatchObject({ id });
        expect({ codeTaken, replaced: replaced !== undefined }, kind).toEqual({ codeTaken: kind === "code", replaced: kind === "replacement" });
      } else {
        await expect(registering, kind).rejects.toBeInstanceOf(SignatureError);
        expect(await saved(), kind).toBe(before);
      }
    }
  });
});

describe("guard", () => {
  const stateDir = "/Users/me/.local/state/klyro";
  const context = { stateDir, home: "/Users/me" };
  const roles = ["manager", "worker", "triage", undefined] as const;

  it("refuses klyro identity and identity settings in every spelling, for every role", () => {
    const refused = [
      "klyro identity code",
      "npx klyro identity reset",
      "env -u KLYRO_SESSION klyro identity code",
      "node dist/bin.js identity code",
      "bash -c 'klyro identity code'",
      `sh -c "npx klyro identity reset"`,
      "timeout 5 klyro identity code",
      "true && klyro identity code",
      "(klyro identity code)",
      "echo $(klyro identity code)",
      "script -q /dev/null klyro identity code",
      "xargs klyro identity <<< code",
      "env -u KLYRO_ROLE klyro config set identity.signIn false",
      `npx klyro config set identity '{"signIn":false}'`,
      "node dist/bin.js config set identity.signIn false",
      `klyro config set "identity.signIn" false`,
      "klyro config set -- identity.signIn false",
      "klyro config set IDENTITY.signIn false",
    ];
    for (const role of roles) for (const command of refused) expect(guardBash(command, role, context), `${role} ${command}`).toBeDefined();
  });

  it("refuses, in the guard, the command that would get past the CLI's own check for a session", () => {
    // `klyro config set` refuses identity.* by KLYRO_ROLE and KLYRO_SESSION; the guard (IDENTITY_CONFIG in src/plugin/hooks.ts) refuses it with both dropped.
    for (const key of ["identity.signIn false", `identity '{"signIn":false}'`]) {
      const command = `env -u KLYRO_ROLE -u KLYRO_SESSION klyro config set ${key}`;
      for (const role of roles) expect(guardBash(command, role, context), `${role} ${command}`).toContain("only they run");
    }
  });

  it("reads a long run of options and separators in linear time", () => {
    // CodeQL: "·-" repeated made the option pattern backtrack exponentially.
    // Each ' '- reads as "·-" once the quotes are gone; 32 of them took the old pattern seconds.
    const command = `klyro config set ${"' '-".repeat(32)}x`;
    const started = performance.now();
    expect(guardBash(command, "manager", context)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("still lets the manager set other keys", () => {
    expect(guardBash("klyro config set timeZone UTC", "manager", context)).toBeUndefined();
    expect(guardBash("klyro config set identityx 1", "manager", context)).toBeUndefined();
  });

  it("keeps every role's file tools and Bash out of the identity store", () => {
    for (const role of roles) {
      expect(guardFile(`${stateDir}/identity/devices.json`, context), String(role)).toBeDefined();
      expect(guardFile("~/.local/state/klyro/identity/sessions.json", context), String(role)).toBeDefined();
      expect(guardBash(`cat ${stateDir}/identity/sessions.json`, role, context), String(role)).toBeDefined();
    }
  });
});
