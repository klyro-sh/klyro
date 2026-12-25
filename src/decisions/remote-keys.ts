import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { lstat, readFile, rm } from "node:fs/promises";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";

/**
 * Keys that sign from the owner's other devices over Tailscale (SPEC
 * "Remote signing"). Each is bound to the origin it was registered on, so a
 * signature made for one origin never counts for another.
 *
 * The only kind is a WebAuthn passkey bound to the machine's ts.net name. The
 * mobile app's signing keys are not kept here but in `identity/device-keys.json`
 * (src/identity/device-keys.ts): this file's schema is strict, so with another
 * kind of key in it an older Klyro could read none of the owner's passkeys.
 */
export const MAX_REMOTE_KEYS = 5;

/** The exact page origin a key signs for, e.g. https://mac.tail1234.ts.net:8443. */
const keyOrigin = z.string().regex(/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/);

const webauthnKey = z.strictObject({
  kind: z.literal("webauthn"),
  id: z.string().min(1),
  /** COSE public key, base64url. */
  publicKey: z.string(),
  counter: z.number().int().min(0),
  transports: z.array(z.string()).optional(),
  /** The relying party: the machine's ts.net name. */
  rpId: z.string().min(1),
  origin: keyOrigin,
  label: z.string().max(80),
  registeredAt: z.iso.datetime(),
});
export type RemoteKey = z.infer<typeof webauthnKey>;

const fileSchema = z.strictObject({ keys: z.array(webauthnKey).max(MAX_REMOTE_KEYS) });

/** A device's passkey as an owner ruling is checked against: what the public copy holds of it, and nothing else. */
const ownerKeySchema = z.strictObject({
  id: z.string().min(1),
  /** COSE public key, base64url. */
  publicKey: z.string().min(1),
  rpId: z.string().min(1),
  origin: keyOrigin,
});
export type RemoteOwnerKey = z.infer<typeof ownerKeySchema>;

const copySchema = z.strictObject({ version: z.literal(1), keys: z.array(ownerKeySchema).max(MAX_REMOTE_KEYS) });

const ownerKeyOf = ({ id, publicKey, rpId, origin }: RemoteKey): RemoteOwnerKey => ({ id, publicKey, rpId, origin });

async function readCopy(file: string): Promise<RemoteOwnerKey[] | undefined> {
  try {
    return copySchema.parse(JSON.parse(await readFile(file, "utf8"))).keys;
  } catch {
    return undefined;
  }
}

/**
 * The devices' passkeys for checking rulings, or undefined when they cannot be
 * read. `remote-keys.json` first; where it cannot be read for permission (a
 * session's deny rules, a worker's sandbox), the public copy. No
 * `remote-keys.json` means no keys, even with a copy left behind.
 */
export async function readRemoteOwnerKeys(file: string, copyFile: string): Promise<readonly RemoteOwnerKey[] | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return [];
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM" || code === "EACCES" ? readCopy(copyFile) : undefined;
  }
  try {
    return fileSchema.parse(JSON.parse(text)).keys.map(ownerKeyOf);
  } catch {
    return undefined;
  }
}

/**
 * A public copy that could not be brought in line with a removal, and why.
 * `deleted`: it is gone, so no device's ruling counts where only it is read.
 * `stale`: it is still there and may hold the removed key.
 */
export interface CopyTrouble {
  readonly copy: "deleted" | "stale";
  readonly error: unknown;
}

/** A removed key; `trouble` only when its public copy could not be rewritten. */
export type RemovedKey = RemoteKey & { readonly trouble?: CopyTrouble };

/**
 * `<state>/remote-keys.json`: public keys and sign counters only. With
 * `copyFile`, it also keeps the public copy owner rulings are checked against
 * (`remoteOwnerKeysFile`): read, compared and written only under the lock that
 * covers the key file's change, from the list read under it. The lock is not
 * re-entrant, and nothing takes `memory.lock` while holding it.
 */
export class RemoteKeyStore {
  constructor(
    readonly file: string,
    private readonly clock: Clock,
    private readonly copyFile?: string,
  ) {}

  async list(): Promise<RemoteKey[]> {
    return (await this.read()) ?? [];
  }

  /** The keys, or undefined when there is no file. */
  private async read(): Promise<RemoteKey[] | undefined> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    return fileSchema.parse(JSON.parse(text)).keys;
  }

  /** Keys bound to one origin: the ones that may sign on that page. */
  async forOrigin(origin: string): Promise<RemoteKey[]> {
    return (await this.list()).filter((k) => k.origin === origin);
  }

  async add(key: RemoteKey): Promise<void> {
    await this.locked(async () => {
      const keys = await this.list();
      if (keys.some((k) => k.id === key.id)) throw new Error("that passkey is already registered");
      if (keys.length >= MAX_REMOTE_KEYS) throw new Error(`at most ${MAX_REMOTE_KEYS} remote passkeys; remove one with \`klyro remote keys remove <id>\``);
      const next = [...keys, key];
      await this.write(next);
      // The key is enrolled: a copy that cannot be written must not undo that. `syncOwnerKeys` writes it later.
      await this.writeCopy(next).catch(() => false);
    });
  }

  async setCounter(id: string, counter: number): Promise<void> {
    // The copy holds no counter, so it is left alone.
    await this.locked(async () => this.write((await this.list()).map((k) => (k.id === id ? { ...k, counter } : k))));
  }

  /**
   * Removes one key, by id or by a prefix of at least 6 characters; undefined,
   * with nothing written, when none matches. The key file goes first: trouble
   * with the public copy is returned, never thrown, so it cannot keep a lost
   * device's key.
   */
  async remove(idOrPrefix: string): Promise<RemovedKey | undefined> {
    return this.locked(async () => {
      const keys = await this.list();
      const matches = keys.filter((k) => k.id === idOrPrefix || (idOrPrefix.length >= 6 && k.id.startsWith(idOrPrefix)));
      if (matches.length > 1) throw new Error(`"${idOrPrefix}" names more than one key; give more of its id`);
      const removed = matches[0];
      if (removed === undefined) return undefined;
      const next = keys.filter((k) => k !== removed);
      await this.write(next);
      const trouble = await this.rewriteOrDeleteCopy(next);
      return trouble === undefined ? removed : { ...removed, trouble };
    });
  }

  /**
   * Brings the public copy in line with `remote-keys.json`: rewritten when it
   * is missing or differs, deleted when there is no `remote-keys.json`. Returns
   * a line saying what changed, or undefined when nothing did. A
   * `remote-keys.json` that cannot be read leaves the copy as it is.
   */
  async syncOwnerKeys(): Promise<string | undefined> {
    const copy = this.copyFile;
    if (copy === undefined) return undefined;
    return this.locked(async () => {
      let keys: RemoteKey[] | undefined;
      try {
        keys = await this.read();
      } catch {
        return undefined;
      }
      if (keys !== undefined) return (await this.writeCopy(keys)) ? `Rewrote ${copy} from ${this.file}: it was missing or held other keys.` : undefined;
      if (!(await exists(copy))) return undefined;
      await rm(copy, { force: true });
      return `Removed ${copy}: no device's passkey is registered.`;
    });
  }

  /** Writes the public copy when it does not hold exactly these keys; true when it wrote. Only under the lock. */
  private async writeCopy(keys: readonly RemoteKey[]): Promise<boolean> {
    if (this.copyFile === undefined) return false;
    const wanted = keys.map(ownerKeyOf);
    // Both sides have their fields in the schema's order.
    if (JSON.stringify(await readCopy(this.copyFile)) === JSON.stringify(wanted)) return false;
    await writeFileAtomic(this.copyFile, `${JSON.stringify({ version: 1, keys: wanted }, null, 2)}\n`);
    return true;
  }

  /** After a removal: a missing copy reads as unreadable, so with none nothing counts and nothing retires unsigned. */
  private async rewriteOrDeleteCopy(keys: readonly RemoteKey[]): Promise<CopyTrouble | undefined> {
    if (this.copyFile === undefined) return undefined;
    try {
      await this.writeCopy(keys);
      return undefined;
    } catch (error) {
      try {
        if (await exists(this.copyFile)) await rm(this.copyFile, { force: true });
        return { copy: "deleted", error };
      } catch (stuck) {
        return { copy: "stale", error: stuck };
      }
    }
  }

  private async write(keys: readonly RemoteKey[]): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify({ keys }, null, 2)}\n`);
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`${this.file}.lock`, { clock: this.clock, waitMs: 10_000, retryMs: 50 }, fn);
  }
}

/** Whether `file` is there; a folder on its way that is a file means it is not. Any other error is thrown. */
async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (isNotFound(error) || (error as NodeJS.ErrnoException | undefined)?.code === "ENOTDIR") return false;
    throw error;
  }
}

/** How long a code from `klyro remote enroll` stays good. */
export const ENROLL_TTL_MS = 10 * 60_000;
/** Wrong codes before the outstanding one is thrown away. */
export const ENROLL_MAX_TRIES = 5;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 10;

const enrollSchema = z.strictObject({
  /** sha256 of the code; the code itself is shown once and never stored. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  expires: z.number().int(),
  tries: z.number().int().min(0),
});

export class EnrollmentError extends Error {}

/**
 * One-time codes that let a phone register a remote passkey. The owner makes
 * one on Klyro's local Settings page (signed with the local passkey) or with
 * `klyro remote enroll` in a terminal on Klyro's machine, so a
 * device that only holds the owner's Tailscale login cannot add a key of its
 * own. A code is good for one registration, for ten minutes, and dies after
 * five wrong guesses.
 */
export class EnrollmentStore {
  constructor(
    readonly file: string,
    private readonly clock: Clock,
    /** What `take` says when no code is waiting: where the owner makes one. */
    private readonly noCodeText = "no enrollment code is waiting; generate one on Klyro's local Settings page",
  ) {}

  /** Makes a new code, replacing any outstanding one. */
  async issue(): Promise<{ code: string; expires: number }> {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    const expires = this.clock.now() + ENROLL_TTL_MS;
    await withLock(`${this.file}.lock`, { clock: this.clock, waitMs: 10_000, retryMs: 50 }, () =>
      writeFileAtomic(this.file, `${JSON.stringify({ hash: hashCode(code), expires, tries: 0 })}\n`),
    );
    return { code: `${code.slice(0, 5)}-${code.slice(5)}`, expires };
  }

  /** Takes the code: true once for the right code, before it expires; a wrong one counts against it. */
  async take(code: string): Promise<void> {
    await withLock(`${this.file}.lock`, { clock: this.clock, waitMs: 10_000, retryMs: 50 }, async () => {
      const current = await this.read();
      if (current === undefined || current.expires <= this.clock.now()) {
        await rm(this.file, { force: true });
        throw new EnrollmentError(this.noCodeText);
      }
      const given = Buffer.from(hashCode(normalizeCode(code)), "hex");
      if (!timingSafeEqual(given, Buffer.from(current.hash, "hex"))) {
        const tries = current.tries + 1;
        if (tries >= ENROLL_MAX_TRIES) await rm(this.file, { force: true });
        else await writeFileAtomic(this.file, `${JSON.stringify({ ...current, tries })}\n`);
        throw new EnrollmentError(tries >= ENROLL_MAX_TRIES ? "wrong code; too many tries, so the code was thrown away" : "wrong code");
      }
      await rm(this.file, { force: true });
    });
  }

  private async read(): Promise<z.infer<typeof enrollSchema> | undefined> {
    try {
      return enrollSchema.parse(JSON.parse(await readFile(this.file, "utf8")));
    } catch {
      // Missing, or torn by a crash: either way no code waits.
      return undefined;
    }
  }
}

function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function hashCode(code: string): string {
  return createHash("sha256").update(`klyro-enroll\0${code}`).digest("hex");
}
