import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { fileExists, IDENTITY_LOCK, sameHash } from "../identity/common.js";
import type { OAuthClient, OAuthClientStore } from "../identity/oauth.js";
import { withLock } from "../lock.js";
import type { PushPlatform, ShownPhone } from "../web/shared-push.js";

/**
 * Where the phones of the mobile app take pushes (SPEC "Push notifications"),
 * in `<state>/identity/push-phones.json`. `src/push/send.ts` sends them.
 *
 * A record belongs to one sign-in of one OAuth client: `family` is the name
 * hash of the token family it was registered under, which a refresh keeps. It
 * counts only while the client has that family, and `counting` is the one
 * reader that decides it. Dropping a record from the file only tidies up.
 *
 * No error, log line or answer made here holds a push token.
 */

/** What a push token may look like, per platform: the one place that says it. */
export const PUSH_TOKENS = {
  /** 64 to 200 lower-case hexadecimal characters, an even number. */
  ios: /^(?:[0-9a-f]{2}){32,100}$/,
  android: /^[A-Za-z0-9_:-]{1,4096}$/,
} as const satisfies Record<PushPlatform, RegExp>;

const iosAddress = { platform: z.literal("ios"), token: z.string().regex(PUSH_TOKENS.ios), environment: z.enum(["sandbox", "production"]) };
const androidAddress = { platform: z.literal("android"), token: z.string().regex(PUSH_TOKENS.android) };

/** The address a phone takes pushes at, as the app sends it. */
export const phoneAddress = z.discriminatedUnion("platform", [z.strictObject(iosAddress), z.strictObject(androidAddress)]);
export type PhoneAddress = z.infer<typeof phoneAddress>;

const owned = {
  /** The id of the OAuth client that registered it. */
  client: z.string().min(1),
  family: z.string().regex(/^[0-9a-f]{64}$/),
  registeredAt: z.iso.datetime(),
};
const phoneSchema = z.discriminatedUnion("platform", [z.strictObject({ ...owned, ...iosAddress }), z.strictObject({ ...owned, ...androidAddress })]);
export type PushPhone = z.infer<typeof phoneSchema>;

const unique = (values: readonly string[]) => new Set(values).size === values.length;
const fileSchema = z.strictObject({
  version: z.literal(1),
  phones: z.array(phoneSchema).refine((phones) => unique(phones.map((p) => p.client)) && unique(phones.map((p) => p.token))),
});

/** The file is there but does not hold what it should, so no phone in it counts. A missing file means no phones. */
export class PushPhonesUnreadableError extends Error {
  constructor(file: string) {
    super(`${file} is damaged, so no phone in it counts; move the file away, and each app registers its phone again`);
    this.name = "PushPhonesUnreadableError";
  }
}

/** The records that count, or why nobody can say which do. */
export type CountingPhones = { readonly phones: readonly PushPhone[] } | { readonly unreadable: unknown };

/** Who registers: the client and the token family its access token is of. */
export interface PhoneOwner {
  readonly client: string;
  readonly family: string;
}

/** How long `drop` waits for the lock: a push that is being sent waits for it. */
const DROP_LOCK_MS = 4_000;

export class PushPhoneStore {
  constructor(
    readonly file: string,
    private readonly clock: Clock,
    private readonly clients: Pick<OAuthClientStore, "list">,
  ) {}

  /**
   * The one reader for all that sends to a phone or shows one: the records
   * whose client is approved and has now the token family the record names.
   * `signInOn` says whether sign-in is on; while it is off none counts.
   */
  async counting(signInOn: () => Promise<boolean>): Promise<CountingPhones> {
    try {
      if (!(await signInOn())) return { phones: [] };
      // The phones first: a client that ends between the two reads then takes its phone with it.
      const phones = await this.read();
      // The list leaves out a family whose refresh token expired.
      const clients = await this.clients.list();
      return { phones: phones.filter((p) => mayRegister(clients, p)) };
    } catch (error) {
      return { unreadable: error };
    }
  }

  /**
   * What the page and `klyro identity clients` show, by client id: the phones
   * that count. When nobody can say which do, it is empty and `report` gets one line.
   */
  async shown(signInOn: () => Promise<boolean>, report: (line: string) => void): Promise<ReadonlyMap<string, ShownPhone>> {
    const read = await this.counting(signInOn);
    if ("unreadable" in read) {
      const { unreadable } = read;
      report(`the app's phones for push notifications could not be read, so none is shown: ${unreadable instanceof Error ? unreadable.message : String(unreadable)}`);
      return new Map();
    }
    return new Map(read.phones.map(({ client, platform, registeredAt }) => [client, { platform, registeredAt }]));
  }

  /**
   * Saves where `owner`'s phone takes pushes, in place of what it registered
   * before, and takes the push token from any other client's record. False, and
   * nothing written, when the client is not approved or that sign-in ended:
   * asked under the lock, right before the write, so a client that is removed
   * first leaves no phone behind. The same address under the same sign-in
   * writes nothing.
   */
  async register(owner: PhoneOwner, address: PhoneAddress): Promise<boolean> {
    return this.locked(async () => {
      const phones = await this.read();
      const clients = await this.clients.list();
      if (!mayRegister(clients, owner)) return false;
      const own = phones.find((p) => p.client === owner.client);
      if (own !== undefined && own.family === owner.family && sameAddress(own, address)) return true;
      const others = phones.filter((p) => p !== own && p.token !== address.token);
      await this.write([...live(others, clients), { client: owner.client, family: owner.family, ...address, registeredAt: new Date(this.clock.now()).toISOString() }]);
      return true;
    });
  }

  /** Forgets the phone of exactly this client; nothing to forget is no error. */
  async remove(client: string): Promise<void> {
    await this.ifFolder(async () => {
      const phones = await this.read();
      const kept = phones.filter((p) => p.client !== client);
      if (kept.length < phones.length) await this.write(live(kept, await this.readableClients()));
    });
  }

  /**
   * Removes exactly this record, whose address Apple or Google says is dead,
   * and no other: one that its client registered meanwhile stays. It waits
   * for the lock 4 seconds at most.
   */
  async drop(phone: PushPhone): Promise<void> {
    await this.ifFolder(async () => {
      const phones = await this.read();
      const kept = phones.filter((p) => !samePhone(p, phone));
      if (kept.length < phones.length) await this.write(kept);
    }, DROP_LOCK_MS);
  }

  /** Drops the records whose client is gone or no longer has their token family. While the clients cannot be read, it drops none. */
  async tidy(): Promise<void> {
    await this.ifFolder(async () => {
      const phones = await this.read();
      if (phones.length === 0) return;
      const kept = live(phones, await this.readableClients());
      if (kept.length < phones.length) await this.write(kept);
    });
  }

  /** Forgets every phone without reading the file, so a damaged one is emptied too. Creates no file. */
  async clear(): Promise<void> {
    await this.ifFolder(async () => {
      if (await fileExists(this.file)) await this.write([]);
    });
  }

  private async readableClients(): Promise<readonly OAuthClient[] | undefined> {
    return this.clients.list().catch(() => undefined);
  }

  /**
   * Runs `fn` under the lock, or does nothing when the store's folder is not
   * there, as taking the lock would create it. Only the folder is looked for
   * without the lock: a registration that holds it may be about to create the file.
   */
  private async ifFolder(fn: () => Promise<void>, waitMs?: number): Promise<void> {
    if (await fileExists(dirname(this.file))) await this.locked(fn, waitMs);
  }

  private async read(): Promise<readonly PushPhone[]> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    try {
      return fileSchema.parse(JSON.parse(text)).phones;
    } catch {
      // Not the parser's own error: it can repeat a part of the file.
      throw new PushPhonesUnreadableError(this.file);
    }
  }

  private async write(phones: readonly PushPhone[]): Promise<void> {
    // Through the schema, whose order of fields a read gives too: a record nobody changed keeps its bytes.
    await writeFileAtomic(this.file, `${JSON.stringify(fileSchema.parse({ version: 1, phones }), null, 2)}\n`);
  }

  private locked<T>(fn: () => Promise<T>, waitMs: number = IDENTITY_LOCK.waitMs): Promise<T> {
    return withLock(`${this.file}.lock`, { clock: this.clock, ...IDENTITY_LOCK, waitMs }, fn);
  }
}

/** Whether the client is the owner's and has the owner's token family now. */
function holds(client: OAuthClient, owner: PhoneOwner): boolean {
  return client.id === owner.client && client.family !== undefined && sameHash(client.family.name, owner.family);
}

/** Whether the owner's client is approved and has that token family now: what a registration needs, and a record to count. */
function mayRegister(clients: readonly OAuthClient[], owner: PhoneOwner): boolean {
  return clients.some((c) => c.approval !== undefined && holds(c, owner));
}

/** The records whose client still has their family; all of them when the clients could not be read. */
function live(phones: readonly PushPhone[], clients: readonly OAuthClient[] | undefined): readonly PushPhone[] {
  return clients === undefined ? phones : phones.filter((p) => clients.some((c) => holds(c, p)));
}

/** Whether both records are of the same client, sign-in and address. */
export function samePhone(a: PushPhone, b: PushPhone): boolean {
  return a.client === b.client && a.family === b.family && sameAddress(a, b);
}

function sameAddress(phone: PushPhone, address: PhoneAddress): boolean {
  if (phone.token !== address.token) return false;
  if (phone.platform === "ios") return address.platform === "ios" && phone.environment === address.environment;
  return address.platform === "android";
}
