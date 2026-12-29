import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { coseAlgorithm } from "../crypto/passkey-algorithm.js";
import { writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { fileExists, hashToken, IDENTITY_LOCK, IdentityStoreError, newToken, readStore, sameHash, TOKEN } from "./common.js";
import { type DeviceKey, DeviceKeyStore } from "./device-keys.js";
import { NoticeStore } from "./notices.js";
import { type OAuthClient, OAuthClientStore } from "./oauth.js";
import { PushPhoneStore } from "../push/phones.js";
import { IdentityRemovalError, messagesOf, type Removed } from "./removal.js";

export { IdentityStoreError };

/**
 * Sign-in state for the web app (SPEC "Identity"): the devices that signed in
 * with the owner's passkey, and the sessions they hold.
 *
 * Both files live in `<state>/identity/`, owner-only, and change only under
 * their own lock. A session token is shown once and stored only as its
 * SHA-256. `check` reads both files on every call, so a reset or a removed
 * passkey takes effect in every process at once.
 *
 * `clients` holds the OAuth clients and their tokens in a file and under a
 * lock of its own (oauth.ts). A reset and a removed or replaced passkey reach
 * it too.
 *
 * `appKeys` holds the mobile app's signing keys, also in a file and under a
 * lock of its own (device-keys.ts). A key ends with its client: every removal
 * here takes the clients first and then the keys of exactly those clients, so
 * a registration at the same time, which asks for its client under the keys'
 * lock, leaves no key that counts. Only a reset leaves the keys: they stay to
 * check older signatures, and sign nothing without their client.
 *
 * `phones` holds where the app's phones take pushes, in a file and under a lock
 * of its own too (src/push/phones.ts). Its reader alone decides which count, so
 * dropping one after a removal here only tidies up, and a failure of that is
 * told in the log and changes nothing the removal reports.
 *
 * `notices` says which devices and clients the owner knows of, in a third file
 * with its own lock (notices.ts). Nothing here changes it: ids are random and
 * never used again.
 */
export const SESSION_IDLE_MS = 12 * 60 * 60_000;
export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** The most sessions kept; a new one past this drops the oldest. */
export const MAX_SESSIONS = 20;
/** `check` records `lastSeenAt` at most this often. */
export const TOUCH_EVERY_MS = 60_000;

export const DEVICE_SCOPES = ["read", "answer", "act", "admin"] as const;

/** Where a device signed in: the localhost page or the Tailscale page. */
const DEVICE_KINDS = ["local-browser", "remote-browser"] as const;

const deviceSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(DEVICE_KINDS),
  label: z.string().max(80),
  credentialId: z.string().min(1),
  /** The COSE algorithm of the passkey that enrolled the device. */
  alg: z.number().int(),
  scopes: z.array(z.enum(DEVICE_SCOPES)),
  enrolledAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
});
export type Device = z.infer<typeof deviceSchema>;

const sessionSchema = z.strictObject({
  /** Hex SHA-256 of the token. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  device: z.string().min(1),
  origin: z.string().min(1),
  /** The tailnet address the session was issued to; absent, it is bound to none. Only the Tailscale page sets it. */
  peer: z.string().min(1).optional(),
  createdAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
});
export type IdentitySessionRecord = z.infer<typeof sessionSchema>;
/** A session `check` accepted, with when it now ends. */
export type IdentitySession = IdentitySessionRecord & { readonly expiresAt: string };

/** What a request shows to be let in: its token, its page's origin and, on a page that binds one, its address. Never log the token. */
export interface SessionClaim {
  readonly token: string;
  readonly origin: string;
  readonly peer?: string | undefined;
}

/** A device as the owner sees it: `lastSeenAt` counts its sessions too. */
export interface DeviceUse {
  readonly device: Device;
  /** How many live sessions it has. */
  readonly sessions: number;
  /** Whether the caller's own live session is one of them. */
  readonly current: boolean;
}

const devicesFile = z.strictObject({ version: z.literal(1), devices: z.array(deviceSchema) });
const sessionsFile = z.strictObject({ version: z.literal(1), sessions: z.array(sessionSchema) });

export interface IdentityStoreHooks {
  /** Tests: runs in `check` after its read and before it takes the lock to write `lastSeenAt`. */
  readonly beforeTouch?: () => Promise<void>;
  /** Where a phone that could not be dropped after a removal is told of; absent, standard error. */
  readonly report?: ((line: string) => void) | undefined;
}

/** What `addDevice` takes: `publicKey` is the passkey's COSE key, base64url, as `passkey.json` stores it. */
export interface NewDevice {
  readonly kind: Device["kind"];
  readonly label: string;
  readonly credentialId: string;
  readonly publicKey: string;
}

export class IdentityStore {
  readonly devicesFile: string;
  readonly sessionsFile: string;
  /** The OAuth clients and their tokens (`oauth.json`). */
  readonly clients: OAuthClientStore;
  /** The mobile app's signing keys (`device-keys.json`). */
  readonly appKeys: DeviceKeyStore;
  /** Where the mobile app's phones take pushes (`push-phones.json`). */
  readonly phones: PushPhoneStore;
  /** The devices and approved clients the owner has not confirmed yet (`notices.json`). */
  readonly notices: NoticeStore;

  constructor(
    stateDir: string,
    private readonly clock: Clock,
    private readonly hooks: IdentityStoreHooks = {},
  ) {
    this.devicesFile = join(stateDir, "identity", "devices.json");
    this.sessionsFile = join(stateDir, "identity", "sessions.json");
    this.clients = new OAuthClientStore(join(stateDir, "identity", "oauth.json"), clock);
    this.appKeys = new DeviceKeyStore(join(stateDir, "identity", "device-keys.json"), clock);
    this.phones = new PushPhoneStore(join(stateDir, "identity", "push-phones.json"), clock, this.clients);
    this.notices = new NoticeStore(join(stateDir, "identity", "notices.json"), clock, { devices: () => this.devices(), clients: () => this.clients.list() });
  }

  async devices(): Promise<Device[]> {
    return (await this.readDevices()) ?? [];
  }

  async addDevice(input: NewDevice): Promise<Device> {
    const alg = keyAlgorithm(input.publicKey);
    const at = this.iso(this.clock.now());
    const device: Device = {
      id: randomUUID(),
      kind: input.kind,
      label: input.label.slice(0, 80),
      credentialId: input.credentialId,
      alg,
      scopes: [...DEVICE_SCOPES],
      enrolledAt: at,
      lastSeenAt: at,
    };
    await this.lockDevices(async () => {
      const devices = (await this.readDevices()) ?? [];
      await this.writeDevices([...devices, device]);
    });
    return device;
  }

  /**
   * Deletes the devices the passkey `credentialId` enrolled and their sessions,
   * and the OAuth clients it approved with their signing keys. Delete the
   * passkey itself first: an approval looks for it under the clients' lock,
   * which this takes afterwards. A step that fails stops no other, but for the
   * keys: without the removed clients none is known to go. Then it throws an
   * `IdentityRemovalError` that names every step that failed.
   */
  async removeForCredential(credentialId: string): Promise<Removed> {
    const devices = await settled(() => this.dropDevices(() => credentialId));
    const clients = await settled(() => this.clients.removeForCredential(credentialId));
    const keys = "error" in clients ? NO_KEYS : await settled(() => this.keysOf(clients.value));
    await this.endPhones(() => this.phones.tidy());
    return finished(devices, clients, keys);
  }

  /**
   * Removes the one client whose id is or starts with `id`, then its signing
   * key. As `clients.remove`, it changes nothing and answers how many match
   * when that is not one. A client that could not be removed throws as it came;
   * a key that could not, after its client went, an `IdentityRemovalError`.
   */
  async removeClient(id: string): Promise<Removed | { readonly matches: number }> {
    const client = await this.clients.remove(id);
    if ("matches" in client) return client;
    const keys = await settled(() => this.keysOf([client]));
    await this.endPhones(() => this.phones.tidy());
    return finished(NOTHING, { value: [client] }, keys);
  }

  /** Removes a signing key the owner named, after its client. A client that cannot be removed does not keep the key. */
  async removeAppKey(key: DeviceKey): Promise<Removed> {
    const clients = await settled(() => this.clients.removeExactly(key.client));
    const keys = await settled(async () => [(await this.appKeys.remove(key.id)) ?? key]);
    await this.endPhones(() => this.phones.tidy());
    return finished(NOTHING, clients, keys);
  }

  /** Drops phones after the steps of a removal. It never throws: none of them counts any more, whatever the file still holds. */
  private async endPhones(drop: () => Promise<void>): Promise<void> {
    try {
      await drop();
    } catch (error) {
      const report = this.hooks.report ?? ((line: string) => void process.stderr.write(`${line}\n`));
      report(`the app's phones for push notifications could not be changed after a removal; none whose app lost its access gets a push: ${(error as Error).message}`);
    }
  }

  /** Removes the signing keys of clients that just went. With none it still reads the file, so that a damaged one is told of. */
  private async keysOf(clients: readonly OAuthClient[]): Promise<readonly DeviceKey[]> {
    if (clients.length > 0) return this.appKeys.removeClients(clients.map((c) => c.id));
    await this.appKeys.list();
    return [];
  }

  /**
   * Revokes a device by its whole id: every record of its passkey goes, with
   * their sessions. The passkey stays registered and the OAuth clients it
   * approved stay; it signs in again only with a code. False, and nothing
   * changed, for an id no device has.
   */
  async revokeDevice(id: string): Promise<boolean> {
    return this.dropDevices((devices) => devices.find((d) => d.id === id)?.credentialId);
  }

  /** Removes the devices of the passkey `credentialOf` names, and their sessions; false when there are none. */
  private async dropDevices(credentialOf: (devices: readonly Device[]) => string | undefined): Promise<boolean> {
    // Nothing was ever enrolled: no file, and no folder made for one.
    if ((await this.readDevices()) === undefined) return false;
    return this.lockBoth(async () => {
      const devices = (await this.readDevices()) ?? [];
      const sessions = (await this.readSessions()) ?? [];
      const credentialId = credentialOf(devices);
      const gone = new Set(devices.filter((d) => d.credentialId === credentialId).map((d) => d.id));
      if (gone.size === 0) return false;
      await this.writeDevices(devices.filter((d) => !gone.has(d.id)));
      if (sessions.some((s) => gone.has(s.device))) await this.writeSessions(sessions.filter((s) => !gone.has(s.device)));
      return true;
    });
  }

  /** Ends every session of both pages. Devices, passkeys and OAuth clients stay, so a browser signs in again with its passkey and no code. */
  async endAllSessions(): Promise<void> {
    if ((await this.readSessions()) === undefined) return;
    await this.lockBoth(async () => {
      const sessions = (await this.readSessions()) ?? [];
      if (sessions.length === 0) return;
      await this.keepLastSeen(sessions);
      await this.writeSessions([]);
    });
  }

  /** The devices with when each was last seen and its live sessions; `caller` marks the device the question came from. */
  async deviceUse(caller?: SessionClaim): Promise<DeviceUse[]> {
    const sessions = (await this.readSessions()) ?? [];
    const devices = (await this.readDevices()) ?? [];
    const now = this.clock.now();
    const own = caller === undefined ? undefined : liveSession(caller, sessions, devices, now)?.device;
    return withLastSeen(devices, sessions).map((device) => ({
      device,
      sessions: sessions.filter((s) => s.device === device.id && now < expiresAt(s)).length,
      current: device.id === own,
    }));
  }

  /**
   * Points the devices of passkey `oldId` at `newId`, after the passkey was
   * replaced. With the new passkey's `publicKey` (base64url COSE, as
   * `passkey.json` stores it), each moved device records the new key's algorithm.
   * The OAuth clients the old passkey approved move too.
   */
  async moveCredential(oldId: string, newId: string, publicKey?: string): Promise<void> {
    await bothSides(
      () => this.moveDevices(oldId, newId, publicKey),
      () => this.clients.moveCredential(oldId, newId),
    );
  }

  private async moveDevices(oldId: string, newId: string, publicKey: string | undefined): Promise<void> {
    if ((await this.readDevices()) === undefined) return;
    const alg = publicKey === undefined ? undefined : keyAlgorithm(publicKey);
    await this.lockBoth(async () => {
      const devices = (await this.readDevices()) ?? [];
      // Read to refuse a store that does not parse, as removeForCredential does; it is not changed.
      await this.readSessions();
      if (!devices.some((d) => d.credentialId === oldId)) return;
      await this.writeDevices(devices.map((d) => (d.credentialId === oldId ? { ...d, credentialId: newId, ...(alg !== undefined ? { alg } : {}) } : d)));
    });
  }

  /**
   * Starts a session for a device on one origin and, with `peer`, for one
   * tailnet address. The token is returned once and stored only as its hash.
   */
  async startSession(deviceId: string, origin: string, peer?: string): Promise<{ token: string; expiresAt: string }> {
    // Refused before it is written: a row with an empty address would make the whole file unreadable.
    if (peer === "") throw new IdentityStoreError("a session's address cannot be empty");
    const devices = (await this.readDevices()) ?? [];
    if (!devices.some((d) => d.id === deviceId)) throw new IdentityStoreError("no such device");
    const token = newToken();
    const now = this.clock.now();
    const record: IdentitySessionRecord = { hash: hashToken(token), device: deviceId, origin, ...(peer !== undefined ? { peer } : {}), createdAt: this.iso(now), lastSeenAt: this.iso(now) };
    await this.lockBoth(async () => {
      // Revoked since the read above: a session of it would never be let in.
      if (!((await this.readDevices()) ?? []).some((d) => d.id === deviceId)) throw new IdentityStoreError("no such device");
      const sessions = [...((await this.readSessions()) ?? []), record];
      await this.keepLastSeen(sessions.slice(0, -MAX_SESSIONS));
      await this.writeSessions(sessions.slice(-MAX_SESSIONS));
    });
    return { token, expiresAt: this.iso(expiresAt(record)) };
  }

  /**
   * The session `token` opens on `origin`, or undefined. Reads both files on
   * every call and never throws: a malformed token, another origin, another
   * address, a removed device, an expired session or a file that does not parse
   * all answer undefined. A session bound to an address needs that `peer`, and
   * one bound to none needs a call without one.
   */
  async check(token: string, origin: string, peer?: string): Promise<IdentitySession | undefined> {
    try {
      if (!TOKEN.test(token)) return undefined;
      const sessions = (await this.readSessions()) ?? [];
      const devices = (await this.readDevices()) ?? [];
      const now = this.clock.now();
      const found = liveSession({ token, origin, peer }, sessions, devices, now);
      if (found === undefined) return undefined;
      if (now - Date.parse(found.lastSeenAt) < TOUCH_EVERY_MS) return { ...found, expiresAt: this.iso(expiresAt(found)) };
      await this.hooks.beforeTouch?.();
      return await this.lockSessions(async () => {
        // Read again under the lock: a reset or sign-out since the read above wins.
        const current = (await this.readSessions()) ?? [];
        const row = current.find((s) => sameHash(s.hash, found.hash));
        if (row === undefined) return undefined;
        const touched = { ...row, lastSeenAt: this.iso(now) };
        if (now >= expiresAt(touched)) return undefined;
        await this.writeSessions(current.map((s) => (s === row ? touched : s)));
        return { ...touched, expiresAt: this.iso(expiresAt(touched)) };
      });
    } catch {
      return undefined;
    }
  }

  /**
   * For each claim the session `check` would accept now, or undefined, without
   * counting as use: nothing is written and no session lives longer. However
   * many claims there are, it reads each file once. Like `check` it never
   * throws: what cannot be read lets nobody in.
   */
  async live(claims: readonly SessionClaim[]): Promise<Array<IdentitySession | undefined>> {
    try {
      const sessions = (await this.readSessions()) ?? [];
      const devices = (await this.readDevices()) ?? [];
      const now = this.clock.now();
      return claims.map((claim) => {
        const found = liveSession(claim, sessions, devices, now);
        return found === undefined ? undefined : { ...found, expiresAt: this.iso(expiresAt(found)) };
      });
    } catch {
      return claims.map(() => undefined);
    }
  }

  /** Signs one session out. */
  async endSession(token: string): Promise<void> {
    if (!TOKEN.test(token) || (await this.readSessions()) === undefined) return;
    const hash = hashToken(token);
    await this.lockBoth(async () => {
      const sessions = (await this.readSessions()) ?? [];
      const ended = sessions.filter((s) => sameHash(s.hash, hash));
      if (ended.length === 0) return;
      await this.keepLastSeen(ended);
      await this.writeSessions(sessions.filter((s) => !ended.includes(s)));
    });
  }

  /**
   * Records on the devices when `ending` were last used, before those rows go.
   * Under both locks. A devices file that fails must not keep a session alive,
   * so the session then ends without it.
   */
  private async keepLastSeen(ending: readonly IdentitySessionRecord[]): Promise<void> {
    if (ending.length === 0) return;
    try {
      const devices = (await this.readDevices()) ?? [];
      const seen = withLastSeen(devices, ending);
      if (seen.some((d, i) => d !== devices[i])) await this.writeDevices(seen);
    } catch {
      // Only the time last seen is lost.
    }
  }

  /**
   * Forgets every device, session, OAuth client, signing key and phone, after a passkey
   * whose record could not be read was removed: with no credential id to match,
   * all of them go. Like `reset`, it rewrites the files without reading them, so a
   * file that does not parse cannot keep a device. A step that fails stops no
   * other; an `IdentityRemovalError` then names each. Nothing was ever enrolled: it creates no file or folder.
   */
  async forgetAll(): Promise<void> {
    const devices = await settled(async () => {
      if (await fileExists(this.devicesFile)) await this.emptyDevices();
    });
    const clients = await settled(() => this.clients.clear());
    const keys = await settled(() => this.appKeys.clear());
    await this.endPhones(() => this.phones.clear());
    finished(devices, "error" in clients ? clients : { value: [] }, "error" in keys ? keys : NO_KEYS);
  }

  /**
   * Forgets every device, session, OAuth client and phone, without reading the files: a
   * torn or hand-edited store is replaced too. The signing keys' file is neither
   * read nor changed, as the passkeys' are not.
   */
  async reset(): Promise<void> {
    try {
      await bothSides(
        () => this.emptyDevices(),
        () => this.clients.clear(),
      );
    } finally {
      await this.endPhones(() => this.phones.clear());
    }
  }

  private async emptyDevices(): Promise<void> {
    await this.lockBoth(async () => {
      await this.writeDevices([]);
      await this.writeSessions([]);
    });
  }

  private iso(ms: number): string {
    return new Date(ms).toISOString();
  }

  private lockDevices<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`${this.devicesFile}.lock`, { clock: this.clock, ...IDENTITY_LOCK }, fn);
  }

  private lockSessions<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`${this.sessionsFile}.lock`, { clock: this.clock, ...IDENTITY_LOCK }, fn);
  }

  /** Devices first, then sessions: every method that holds both takes them in this order. */
  private lockBoth<T>(fn: () => Promise<T>): Promise<T> {
    return this.lockDevices(() => this.lockSessions(fn));
  }

  private async readDevices(): Promise<Device[] | undefined> {
    const data = await readStore(this.devicesFile, devicesFile);
    return data?.devices;
  }

  private async readSessions(): Promise<IdentitySessionRecord[] | undefined> {
    const data = await readStore(this.sessionsFile, sessionsFile);
    return data?.sessions;
  }

  private async writeDevices(devices: readonly Device[]): Promise<void> {
    await writeFileAtomic(this.devicesFile, `${JSON.stringify({ version: 1, devices }, null, 2)}\n`);
  }

  private async writeSessions(sessions: readonly IdentitySessionRecord[]): Promise<void> {
    await writeFileAtomic(this.sessionsFile, `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`);
  }
}

/** Runs the change to the devices and sessions, then the one to the OAuth clients, whatever the first did. One failure is thrown as it came, two as one error that tells both. */
async function bothSides(devices: () => Promise<void>, clients: () => Promise<void>): Promise<void> {
  const failed = [await settled(devices), await settled(clients)].filter((step) => "error" in step);
  if (failed.length > 1) throw new IdentityStoreError(messagesOf(failed));
  if (failed[0] !== undefined) throw failed[0].error;
}

type Settled<T> = { readonly value: T } | { readonly error: unknown };
const NOTHING: Settled<unknown> = { value: undefined };
const NO_KEYS: Settled<readonly DeviceKey[]> = { value: [] };

async function settled<T>(run: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { value: await run() };
  } catch (error) {
    return { error };
  }
}

/** What a removal's steps took away; throws an `IdentityRemovalError` with that and every failure when one failed. */
function finished(devices: Settled<unknown>, clients: Settled<readonly OAuthClient[]>, keys: Settled<readonly DeviceKey[]>): Removed {
  const removed = { clients: "error" in clients ? [] : clients.value, keys: "error" in keys ? [] : keys.value };
  const failed = {
    ...("error" in devices ? { devices } : {}),
    ...("error" in clients ? { clients } : {}),
    ...("error" in keys ? { keys } : {}),
  };
  if (Object.keys(failed).length > 0) throw new IdentityRemovalError(failed, removed);
  return removed;
}

/** The session `claim` opens at `now`: the right token on the right origin and address, of a device that is still there, not expired. */
function liveSession(claim: SessionClaim, sessions: readonly IdentitySessionRecord[], devices: readonly Device[], now: number): IdentitySessionRecord | undefined {
  if (!TOKEN.test(claim.token)) return undefined;
  const hash = hashToken(claim.token);
  const found = sessions.find((s) => sameHash(s.hash, hash));
  if (found === undefined || found.origin !== claim.origin || found.peer !== claim.peer) return undefined;
  if (!devices.some((d) => d.id === found.device) || now >= expiresAt(found)) return undefined;
  return found;
}

/** The devices, each last seen no earlier than its `sessions` were; one they do not change stays the same object. */
function withLastSeen(devices: readonly Device[], sessions: readonly IdentitySessionRecord[]): Device[] {
  return devices.map((d) => {
    const at = Math.max(Date.parse(d.lastSeenAt), ...sessions.filter((s) => s.device === d.id).map((s) => Date.parse(s.lastSeenAt)));
    return at > Date.parse(d.lastSeenAt) ? { ...d, lastSeenAt: new Date(at).toISOString() } : d;
  });
}

/** When a session ends: 12 hours after it was last seen, and never later than 7 days after it started. */
function expiresAt(session: Pick<IdentitySessionRecord, "createdAt" | "lastSeenAt">): number {
  return Math.min(Date.parse(session.createdAt) + SESSION_MAX_AGE_MS, Date.parse(session.lastSeenAt) + SESSION_IDLE_MS);
}

/** The COSE algorithm a device's record keeps; a key that names none is refused. */
function keyAlgorithm(publicKey: string): number {
  try {
    return coseAlgorithm(publicKey);
  } catch (error) {
    throw new IdentityStoreError((error as Error).message);
  }
}
