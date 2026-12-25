import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { FIRST_COUNTER, readDevicePublicKey } from "../crypto/device-signature.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { Refusal } from "../refusal.js";
import { fileExists, IDENTITY_LOCK } from "./common.js";

/**
 * The mobile app's signing keys (SPEC "Remote signing", Native app keys), in
 * `<state>/identity/device-keys.json`: public keys and counters only. They are
 * not in `remote-keys.json`, whose strict schema knows only passkeys: with
 * another kind of key in it, an older Klyro could read none of them.
 *
 * `IdentityStore` holds this store as `appKeys` and removes a key with its
 * client; `klyro remote keys` lists the keys and removes one. The Access page
 * on the localhost page adds one (src/web/signing-keys.ts).
 */
export const MAX_DEVICE_KEYS = 5;

/** Why a new key is refused for the keys that are there: the registration says the same before it asks for a signature. */
export const APP_KEY_REFUSALS = {
  registered: "that app key is already registered",
  clientHasOne: "that app already has a key, which ends when you revoke the app",
  full: `at most ${MAX_DEVICE_KEYS} app keys; \`klyro remote keys\` in a terminal lists them, and \`klyro remote keys remove <id>\` removes one`,
} as const;

/** The exact page origin a key signs for, as `remote-keys.json` writes it. */
const keyOrigin = z.string().regex(/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/);

const keySchema = z
  .strictObject({
    /** Lower-case hex SHA-256 of the public key's DER bytes. */
    id: z.string(),
    /** The id of the OAuth client whose key it is. */
    client: z.string().min(1),
    origin: keyOrigin,
    /** 1 to 80 characters as JavaScript's `length` counts; zod's `max` counts an emoji as one. */
    label: z.string().refine((label) => label.length >= 1 && label.length <= 80),
    /** ECDSA on P-256 with SHA-256. Recorded so that another algorithm can replace it. */
    algorithm: z.literal("ES256"),
    /** SPKI, base64url; `readDevicePublicKey` has the exact form. */
    publicKey: z.string().refine((publicKey) => readDevicePublicKey(publicKey) !== undefined, { abort: true }),
    registeredAt: z.iso.datetime(),
    /** The highest counter a signature of this key was accepted with. */
    counter: z.int().min(FIRST_COUNTER),
  })
  .refine((key) => readDevicePublicKey(key.publicKey)?.id === key.id, { path: ["id"] });
export type DeviceKey = z.infer<typeof keySchema>;

const unique = (values: readonly string[]) => new Set(values).size === values.length;

const fileSchema = z.strictObject({
  version: z.literal(1),
  keys: z
    .array(keySchema)
    .max(MAX_DEVICE_KEYS)
    .refine((keys) => unique(keys.map((k) => k.id)) && unique(keys.map((k) => k.client))),
});

/** The file is there but does not hold what it should, so no key in it counts. A missing file is no error: it means no keys. */
export class DeviceKeysUnreadableError extends Error {
  constructor(file: string) {
    super(`${file} is damaged, so no app key in it counts; restore it, or move it away to start with no app keys`);
    this.name = "DeviceKeysUnreadableError";
  }
}

export interface NewDeviceKey {
  readonly id: string;
  readonly client: string;
  readonly origin: string;
  readonly label: string;
  readonly publicKey: string;
}

/** What became of a counter: saved, or why not. `client-ended`: the client can no longer sign. */
export type CounterUse = "saved" | "no-key" | "client-ended" | "used";

export class DeviceKeyStore {
  constructor(
    readonly file: string,
    private readonly clock: Clock,
  ) {}

  /** Every key, one whose client is gone too: only a removal drops a key. */
  async list(): Promise<readonly DeviceKey[]> {
    return (await this.read()) ?? [];
  }

  /**
   * Saves a new key, or throws a `Refusal` and changes nothing. `approved`
   * says whether the key's client is approved. It is asked under this store's
   * lock, just before the write, so a client removed first and its key after
   * it never leaves a key behind. It must not call a method of this store that takes the lock.
   */
  async add(input: NewDeviceKey, approved: () => Promise<boolean>): Promise<DeviceKey> {
    return this.locked(async () => {
      const keys = await this.list();
      if (keys.some((k) => k.id === input.id)) throw new Refusal(APP_KEY_REFUSALS.registered);
      if (keys.some((k) => k.client === input.client)) throw new Refusal(APP_KEY_REFUSALS.clientHasOne);
      if (keys.length >= MAX_DEVICE_KEYS) throw new Refusal(APP_KEY_REFUSALS.full);
      const key: DeviceKey = {
        id: input.id,
        client: input.client,
        origin: input.origin,
        label: input.label,
        algorithm: "ES256",
        publicKey: input.publicKey,
        registeredAt: new Date(this.clock.now()).toISOString(),
        counter: FIRST_COUNTER,
      };
      const text = fileText([...keys, key]);
      if (parse(text) === undefined) throw new Refusal(`that app key cannot be saved; not valid: ${wrongFields(key)}`);
      if (!(await approved())) throw new Refusal("that app is not approved");
      await writeFileAtomic(this.file, text);
      return key;
    });
  }

  /**
   * Uses up `counter` for exactly this key, in one step under the lock: saved
   * only when it is above the stored one, so of two uses of one counter one is
   * refused. `maySign` says whether the key's client can still sign; it is
   * asked as `add` asks `approved`, under the same rule.
   *
   * It does NOT check a signature. Its one caller, `Signer` in
   * src/decisions/passkey.ts, has checked one over this counter: without that,
   * anybody could move a counter out of the phone's reach.
   */
  async useCounter(key: Pick<DeviceKey, "id" | "client" | "origin">, counter: number, maySign: () => Promise<boolean>): Promise<CounterUse> {
    return this.ifFolder<CounterUse>("no-key", async () => {
      const keys = await this.list();
      const stored = keys.find((k) => k.id === key.id && k.client === key.client && k.origin === key.origin);
      if (stored === undefined) return "no-key";
      if (!(await maySign())) return "client-ended";
      if (!(counter > stored.counter)) return "used";
      await writeFileAtomic(this.file, fileText(keys.map((k) => (k === stored ? { ...stored, counter } : k))));
      return "saved";
    });
  }

  /** Removes the key with exactly this id; undefined when there is none. */
  async remove(id: string): Promise<DeviceKey | undefined> {
    return (await this.removeWhere((k) => k.id === id))[0];
  }

  /** Removes the keys of these clients and answers them. */
  async removeClients(clients: readonly string[]): Promise<readonly DeviceKey[]> {
    return this.removeWhere((k) => clients.includes(k.client));
  }

  /** Removes every key without reading the file, so a damaged one is emptied too. False when there was no file. */
  async clear(): Promise<boolean> {
    return this.ifFolder(false, async () => {
      if (!(await fileExists(this.file))) return false;
      await writeFileAtomic(this.file, fileText([]));
      return true;
    });
  }

  private removeWhere(matches: (key: DeviceKey) => boolean): Promise<readonly DeviceKey[]> {
    return this.ifFolder<readonly DeviceKey[]>([], async () => {
      const keys = await this.list();
      const removed = keys.filter(matches);
      if (removed.length > 0) await writeFileAtomic(this.file, fileText(keys.filter((k) => !matches(k))));
      return removed;
    });
  }

  /**
   * Runs `fn` under the lock, or answers `none` when the store's folder is not
   * there, as taking the lock would create it. Only the folder is looked for
   * without the lock: an add that holds it may be about to create the file.
   */
  private async ifFolder<T>(none: T, fn: () => Promise<T>): Promise<T> {
    return (await fileExists(dirname(this.file))) ? this.locked(fn) : none;
  }

  /** The keys, or undefined when there is no file. */
  private async read(): Promise<readonly DeviceKey[] | undefined> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    const keys = parse(text);
    if (keys === undefined) throw new DeviceKeysUnreadableError(this.file);
    return keys;
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`${this.file}.lock`, { clock: this.clock, ...IDENTITY_LOCK }, fn);
  }
}

function fileText(keys: readonly DeviceKey[]): string {
  return `${JSON.stringify({ version: 1, keys }, null, 2)}\n`;
}

/** The names of the fields that keep a key from being saved, for the owner. */
function wrongFields(key: DeviceKey): string {
  const names = keySchema.safeParse(key).error?.issues.map((issue) => String(issue.path[0])) ?? [];
  return [...new Set(names)].join(", ") || "the file as a whole";
}

/** The file's keys, or undefined when any part of it is not as it should be. */
function parse(text: string): readonly DeviceKey[] | undefined {
  try {
    return fileSchema.parse(JSON.parse(text)).keys;
  } catch {
    return undefined;
  }
}
