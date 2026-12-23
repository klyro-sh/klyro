import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import { z } from "zod";
import type { Clock } from "../clock.js";
import type { RemoteKeyStore } from "../decisions/remote-keys.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { LockTimeoutError, withLock } from "../lock.js";

/**
 * Sign-in state for the web app (SPEC "Identity"): the devices that signed in
 * with the owner's passkey, and the sessions they hold.
 *
 * Both files live in `<state>/identity/`, owner-only, and change only under
 * their own lock. A session token is shown once and stored only as its
 * SHA-256. `check` reads both files on every call, so a reset or a removed
 * passkey takes effect in every process at once.
 */
export const SESSION_IDLE_MS = 12 * 60 * 60_000;
export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** The most sessions kept; a new one past this drops the oldest. */
export const MAX_SESSIONS = 20;
/** `check` records `lastSeenAt` at most this often. */
const TOUCH_EVERY_MS = 60_000;
const LOCK = { waitMs: 10_000, retryMs: 50 } as const;
/** 32 random bytes as base64url, without padding. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const DEVICE_SCOPES = ["read", "answer", "act", "admin"] as const;

/** Where a device signed in: the localhost page or the Tailscale page. Only klyro-sh/klyro#206 records a `remote-browser`. */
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
  /** The tailnet address the session was issued to; absent, it is bound to none. Only klyro-sh/klyro#206 sets it. */
  peer: z.string().min(1).optional(),
  createdAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
});
export type IdentitySessionRecord = z.infer<typeof sessionSchema>;
/** A session `check` accepted, with when it now ends. */
export type IdentitySession = IdentitySessionRecord & { readonly expiresAt: string };

const devicesFile = z.strictObject({ version: z.literal(1), devices: z.array(deviceSchema) });
const sessionsFile = z.strictObject({ version: z.literal(1), sessions: z.array(sessionSchema) });

export class IdentityStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityStoreError";
  }
}

export interface IdentityStoreHooks {
  /** Tests: runs in `check` after its read and before it takes the lock to write `lastSeenAt`. */
  readonly beforeTouch?: () => Promise<void>;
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

  constructor(
    stateDir: string,
    private readonly clock: Clock,
    private readonly hooks: IdentityStoreHooks = {},
  ) {
    this.devicesFile = join(stateDir, "identity", "devices.json");
    this.sessionsFile = join(stateDir, "identity", "sessions.json");
  }

  async devices(): Promise<Device[]> {
    return (await this.readDevices()) ?? [];
  }

  async addDevice(input: NewDevice): Promise<Device> {
    const alg = coseAlgorithm(input.publicKey);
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

  /** Deletes the devices the passkey `credentialId` enrolled, and their sessions. */
  async removeForCredential(credentialId: string): Promise<void> {
    // Nothing was ever enrolled: no file, and no folder made for one.
    if ((await this.readDevices()) === undefined) return;
    await this.lockBoth(async () => {
      const devices = (await this.readDevices()) ?? [];
      const sessions = (await this.readSessions()) ?? [];
      const gone = new Set(devices.filter((d) => d.credentialId === credentialId).map((d) => d.id));
      if (gone.size === 0) return;
      await this.writeDevices(devices.filter((d) => !gone.has(d.id)));
      if (sessions.some((s) => gone.has(s.device))) await this.writeSessions(sessions.filter((s) => !gone.has(s.device)));
    });
  }

  /**
   * Points the devices of passkey `oldId` at `newId`, after the passkey was
   * replaced. With the new passkey's `publicKey` (base64url COSE, as
   * `passkey.json` stores it), each moved device records the new key's algorithm.
   */
  async moveCredential(oldId: string, newId: string, publicKey?: string): Promise<void> {
    if ((await this.readDevices()) === undefined) return;
    const alg = publicKey === undefined ? undefined : coseAlgorithm(publicKey);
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
    const token = randomBytes(32).toString("base64url");
    const now = this.clock.now();
    const record: IdentitySessionRecord = { hash: hashToken(token), device: deviceId, origin, ...(peer !== undefined ? { peer } : {}), createdAt: this.iso(now), lastSeenAt: this.iso(now) };
    await this.lockSessions(async () => {
      const sessions = (await this.readSessions()) ?? [];
      await this.writeSessions([...sessions, record].slice(-MAX_SESSIONS));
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
      const hash = hashToken(token);
      const sessions = (await this.readSessions()) ?? [];
      const devices = (await this.readDevices()) ?? [];
      const found = sessions.find((s) => sameHash(s.hash, hash));
      if (found === undefined || found.origin !== origin || found.peer !== peer) return undefined;
      if (!devices.some((d) => d.id === found.device)) return undefined;
      const now = this.clock.now();
      if (now >= expiresAt(found)) return undefined;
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

  /** Signs one session out. */
  async endSession(token: string): Promise<void> {
    if (!TOKEN.test(token) || (await this.readSessions()) === undefined) return;
    const hash = hashToken(token);
    await this.lockSessions(async () => {
      const sessions = (await this.readSessions()) ?? [];
      if (sessions.some((s) => sameHash(s.hash, hash))) await this.writeSessions(sessions.filter((s) => !sameHash(s.hash, hash)));
    });
  }

  /**
   * Forgets every device and session, after a passkey whose record could not be
   * read was removed: with no credential id to match, every device goes. Like
   * `reset`, it rewrites both files without reading them, so a file that does not
   * parse cannot keep a device. Nothing was ever enrolled: it creates no file or folder.
   */
  async forgetAll(): Promise<void> {
    try {
      await access(this.devicesFile);
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    await this.reset();
  }

  /** Forgets every device and session, without reading the files: a torn or hand-edited store is replaced too. */
  async reset(): Promise<void> {
    await this.lockBoth(async () => {
      await this.writeDevices([]);
      await this.writeSessions([]);
    });
  }

  private iso(ms: number): string {
    return new Date(ms).toISOString();
  }

  private lockDevices<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`${this.devicesFile}.lock`, { clock: this.clock, ...LOCK }, fn);
  }

  private lockSessions<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`${this.sessionsFile}.lock`, { clock: this.clock, ...LOCK }, fn);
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

/**
 * Removes a remote passkey, then the devices it signed in and their sessions,
 * for the page and `klyro remote keys remove`. The key goes first and stays
 * removed when the second step fails; `complete` is false then, and the lines
 * say why. Undefined when no key matches.
 */
export async function removeRemotePasskey(
  deps: { readonly remoteKeys: Pick<RemoteKeyStore, "remove">; readonly identity: Pick<IdentityStore, "removeForCredential"> },
  id: string,
): Promise<{ readonly lines: string[]; readonly complete: boolean } | undefined> {
  const removed = await deps.remoteKeys.remove(id);
  if (removed === undefined) return undefined;
  const lines = [`Removed ${removed.label} (${removed.id.slice(0, 12)}).`];
  try {
    // By the key's full id: `id` may be only its start.
    await deps.identity.removeForCredential(removed.id);
    return { lines, complete: true };
  } catch (error) {
    lines.push(`The passkey is removed, but forgetting its device failed (${causeWithoutPath(error)}), so that device's sign-in may remain. Run \`klyro identity reset\` in a terminal to end it.`);
    return { lines, complete: false };
  }
}

/** Why a change to the store failed, never in the error's own words: they can hold a path, and the page may be read on another device. */
function causeWithoutPath(error: unknown): string {
  if (error instanceof IdentityStoreError) return "a sign-in file does not parse";
  if (error instanceof LockTimeoutError) return "another process holds the sign-in files";
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "unexpected error";
}

/** The file's contents, undefined when it is missing; IdentityStoreError when it does not parse. */
async function readStore<T>(file: string, schema: z.ZodType<T>): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new IdentityStoreError(`${file} is not valid JSON; run \`klyro identity reset\` to start over`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new IdentityStoreError(`${file} does not match its schema; run \`klyro identity reset\` to start over`);
  return parsed.data;
}

/** Compares two hex SHA-256 hashes in constant time, as the crypto policy asks for every token hash. */
function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** When a session ends: 12 hours after it was last seen, and never later than 7 days after it started. */
function expiresAt(session: Pick<IdentitySessionRecord, "createdAt" | "lastSeenAt">): number {
  return Math.min(Date.parse(session.createdAt) + SESSION_MAX_AGE_MS, Date.parse(session.lastSeenAt) + SESSION_IDLE_MS);
}

/** The COSE algorithm (`alg`, label 3) of a base64url COSE public key. */
function coseAlgorithm(publicKey: string): number {
  let alg: unknown;
  try {
    alg = decodeCredentialPublicKey(new Uint8Array(Buffer.from(publicKey, "base64url"))).get(3);
  } catch {
    throw new IdentityStoreError("the passkey's public key does not decode");
  }
  if (typeof alg !== "number" || !Number.isInteger(alg)) throw new IdentityStoreError("the passkey's public key names no algorithm");
  return alg;
}
