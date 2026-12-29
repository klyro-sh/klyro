import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { fileExists, hashToken, IDENTITY_LOCK, newToken, readStore, sameHash, TOKEN } from "./common.js";

/**
 * The OAuth clients the owner approved, the ones that wait, and their tokens
 * (SPEC "Identity"), in `<state>/identity/oauth.json`. A token is answered
 * once and stored only as its SHA-256. The file has its own lock, never held
 * together with the lock of `devices.json` or `sessions.json`.
 *
 * `IdentityStore` holds this store as `clients`, so a reset or a removed
 * passkey reaches both.
 */
/** What an MCP client may be granted: the MCP read tools, and the two that record a finding or a friction entry. */
export const MCP_SCOPES = ["read", "records"] as const;
export type McpScope = (typeof MCP_SCOPES)[number];
/**
 * Every scope the file may hold. For the mobile app `read` opens the API's read
 * routes and the two that register and remove its phone for push notifications,
 * and `answer` the five that answer and withdraw decisions. Only the app
 * can be granted `answer` (KIND_SCOPES in src/web/oauth.ts).
 */
export const CLIENT_SCOPES = [...MCP_SCOPES, "answer"] as const;
export type OAuthScope = (typeof CLIENT_SCOPES)[number];

export const ACCESS_TOKEN_MS = 60 * 60_000;
export const REFRESH_TOKEN_MS = 30 * 24 * 60 * 60_000;
/** Clients that wait for approval, per origin. */
export const MAX_WAITING = 20;
/** A waiting client gives its place to a new one only after this long. */
export const WAITING_KEEPS_PLACE_MS = 10 * 60_000;
export const WAITING_MAX_AGE_MS = 24 * 60 * 60_000;
/** Approved clients, both origins together. */
export const MAX_APPROVED = 20;
/** How old a client's last use must be before another one is written. */
export const SEEN_EVERY_MS = 60_000;
/** The fewest characters of an id that name a client to `remove`. */
export const MIN_ID_PREFIX = 6;
/** A family's newest access tokens that count. */
const LIVE_ACCESS_TOKENS = 2;

const time = z.iso.datetime();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const scopes = z.array(z.enum(CLIENT_SCOPES)).min(1);

const familySchema = z.strictObject({
  /** SHA-256 of the name every refresh token of the family carries. */
  name: hash,
  resource: z.string().min(1),
  scopes,
  /** SHA-256 of the current refresh token's secret; any other secret with this name was used before. */
  refresh: hash,
  refreshIssuedAt: time,
  access: z.array(z.strictObject({ hash, scopes, issuedAt: time })),
});
type Family = z.infer<typeof familySchema>;

const clientSchema = z.strictObject({
  id: z.string().min(1),
  /** The page's origin it registered on; it is unknown on any other. */
  origin: z.string().min(1),
  /** As the client gave it: escape it before showing it. */
  name: z.string().min(1).optional(),
  redirectUris: z.array(z.string().min(1)).min(1),
  registeredAt: time,
  /** Absent while the client waits. `credentialId` is the passkey that signed exactly these scopes. */
  approval: z.strictObject({ at: time, scopes, credentialId: z.string().min(1) }).optional(),
  family: familySchema.optional(),
  /** When the client last used an access token, at the MCP endpoint or as the mobile app at the API, written at most once a minute (`noteSeen`). */
  lastSeenAt: time.optional(),
});
export type OAuthClient = z.infer<typeof clientSchema>;

const clientsFile = z.strictObject({ version: z.literal(1), clients: z.array(clientSchema) });

export interface NewOAuthClient {
  readonly origin: string;
  readonly name?: string | undefined;
  readonly redirectUris: readonly string[];
}

export interface IssuedTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  /** What the access token holds. */
  readonly scopes: readonly OAuthScope[];
}

export type RefreshRefusal = "invalid_client" | "invalid_grant" | "invalid_target" | "invalid_scope";

export class OAuthClientStore {
  /** Changes from this process wait here for each other, and only then for the lock file. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The clients whose last use is being written. */
  private readonly noting = new Set<string>();

  constructor(
    readonly file: string,
    private readonly clock: Clock,
  ) {}

  /** The client `id` registered on `origin`, waiting or approved. */
  async find(id: string, origin: string): Promise<OAuthClient | undefined> {
    return (await this.read()).find((c) => c.id === id && c.origin === origin);
  }

  /** Every client, waiting or approved, of both origins, in the order they registered. */
  async list(): Promise<readonly OAuthClient[]> {
    return this.read();
  }

  /**
   * Forgets the one client whose id is or starts with `id`, waiting or
   * approved, with its tokens. Otherwise it changes nothing and answers how
   * many match; fewer than `MIN_ID_PREFIX` characters match none.
   */
  async remove(id: string): Promise<OAuthClient | { readonly matches: number }> {
    if (id.length < MIN_ID_PREFIX || !(await fileExists(this.file))) return { matches: 0 };
    return this.change(async (clients) => {
      const found = clients.filter((c) => c.id.startsWith(id));
      const [client] = found;
      if (client === undefined || found.length > 1) return { matches: found.length };
      await this.write(clients.filter((c) => c !== client));
      return client;
    });
  }

  /**
   * Forgets the client with exactly this id and answers it; none when it is gone.
   * Ids are never used again, so one the file does not hold needs no lock.
   */
  async removeExactly(id: string): Promise<readonly OAuthClient[]> {
    if (!(await this.read()).some((c) => c.id === id)) return [];
    return this.removeWhere((c) => c.id === id);
  }

  /**
   * Records that the client `id` used a token, when `lastSeenAt`, as the caller
   * read it, is a minute old. It never throws, and a request does not wait for
   * it: the lock can take seconds. One write per client waits at a time, and
   * under the lock the client is read again, so a removed one does not come
   * back and a time another process just wrote stays.
   */
  async noteSeen(id: string, lastSeenAt: string | undefined): Promise<void> {
    const due = (at: string | undefined) => at === undefined || Math.abs(this.clock.now() - Date.parse(at)) >= SEEN_EVERY_MS;
    if (this.noting.has(id) || !due(lastSeenAt)) return;
    this.noting.add(id);
    try {
      await this.change(async (clients) => {
        const client = clients.find((c) => c.id === id);
        if (client === undefined || !due(client.lastSeenAt)) return;
        await this.write(clients.map((c) => (c === client ? { ...client, lastSeenAt: iso(this.clock.now()) } : c)));
      });
    } catch {
      // The time is only shown to the owner; the next use tries again.
    } finally {
      this.noting.delete(id);
    }
  }

  /** Resolves once every change asked for so far has ended, `noteSeen`'s too, which no request waits for. */
  async idle(): Promise<void> {
    await this.queue;
  }

  /** Records a client that waits for approval, or answers in how many seconds a place may be free. */
  async register(input: NewOAuthClient): Promise<OAuthClient | { readonly retryAfter: number }> {
    return this.change(async (clients) => {
      const now = this.clock.now();
      const waiting = clients.filter((c) => c.origin === input.origin && c.approval === undefined).sort((a, b) => Date.parse(a.registeredAt) - Date.parse(b.registeredAt));
      let kept = clients;
      const oldest = waiting[0];
      if (oldest !== undefined && waiting.length >= MAX_WAITING) {
        const left = Date.parse(oldest.registeredAt) + WAITING_KEEPS_PLACE_MS - now;
        if (left > 0) return { retryAfter: Math.ceil(left / 1000) };
        kept = clients.filter((c) => c !== oldest);
      }
      const client: OAuthClient = {
        id: randomUUID(),
        origin: input.origin,
        ...(input.name !== undefined ? { name: input.name } : {}),
        redirectUris: [...input.redirectUris],
        registeredAt: iso(now),
      };
      await this.write([...kept, client]);
      return client;
    });
  }

  /**
   * The last step of an Approve, under the lock: `seen` is the client as the
   * answer checked it. With `signer`, the passkey that signed must still be
   * registered; with `scopes` too, they and that passkey become the client's
   * approval. Every removal of a passkey deletes it first and then takes this
   * lock, so an approval it signed is either refused here or removed there.
   */
  async confirm(
    seen: OAuthClient,
    signed?: { readonly credentialId: string; readonly registered: () => Promise<boolean>; readonly scopes?: readonly OAuthScope[] | undefined },
  ): Promise<"confirmed" | "changed" | "passkey-gone" | "full"> {
    return this.change(async (clients) => {
      const client = clients.find((c) => c.id === seen.id && c.origin === seen.origin);
      if (client === undefined || signedParts(client) !== signedParts(seen)) return "changed";
      if (signed === undefined) return "confirmed";
      if (signed.scopes !== undefined && client.approval === undefined && clients.filter((c) => c.approval !== undefined).length >= MAX_APPROVED) return "full";
      if (!(await signed.registered())) return "passkey-gone";
      if (signed.scopes === undefined) return "confirmed";
      const approval = { at: iso(this.clock.now()), scopes: [...signed.scopes], credentialId: signed.credentialId };
      await this.write(clients.map((c) => (c === client ? { ...client, approval } : c)));
      return "confirmed";
    });
  }

  /**
   * Gives an approved client its first tokens for a code, in place of any
   * family it had. `family` is the new family's name, so the caller can end
   * exactly it later (`endFamily`). Undefined when the client is not approved.
   */
  async startFamily(id: string, origin: string, grant: { readonly family: string; readonly resource: string; readonly scopes: readonly OAuthScope[] }): Promise<IssuedTokens | undefined> {
    return this.change(async (clients) => {
      const client = approved(clients, id, origin);
      if (client === undefined) return undefined;
      return this.issue(clients, client, { name: hashToken(grant.family), resource: grant.resource, scopes: [...grant.scopes], access: [] }, grant.family, grant.scopes);
    });
  }

  /** Ends the family `family` names, and no other. */
  async endFamily(family: string): Promise<void> {
    await this.change(async (clients) => {
      const client = clients.find((c) => c.family !== undefined && sameHash(c.family.name, hashToken(family)));
      if (client !== undefined) await this.end(clients, client);
    });
  }

  /**
   * New tokens for a refresh token, which is used up. One used before ends its
   * family; a wrong resource or scope is looked at only after that and changes nothing.
   */
  async refresh(id: string, origin: string, token: string, want: { readonly resource?: string | undefined; readonly scopes?: readonly string[] | undefined }): Promise<IssuedTokens | RefreshRefusal> {
    return this.change(async (clients) => {
      const client = approved(clients, id, origin);
      if (client === undefined) return "invalid_client";
      const { family } = client;
      const parts = refreshParts(token);
      if (family === undefined || parts === undefined || !sameHash(family.name, hashToken(parts.name))) return "invalid_grant";
      if (!sameHash(family.refresh, hashToken(parts.secret))) {
        await this.end(clients, client);
        return "invalid_grant";
      }
      if (want.resource !== undefined && want.resource !== family.resource) return "invalid_target";
      if (want.scopes !== undefined && !want.scopes.every((s) => (family.scopes as readonly string[]).includes(s))) return "invalid_scope";
      const granted = want.scopes === undefined ? family.scopes : family.scopes.filter((s) => want.scopes?.includes(s));
      return this.issue(clients, client, family, parts.name, granted);
    });
  }

  /** Ends the client's family for one of its refresh tokens, used ones too, or an access token that still counts. False for an unknown client. */
  async revoke(id: string, origin: string, token: string): Promise<boolean> {
    return this.change(async (clients) => {
      const client = clients.find((c) => c.id === id && c.origin === origin);
      if (client === undefined) return false;
      const { family } = client;
      if (family === undefined) return true;
      const parts = refreshParts(token);
      const own = parts !== undefined ? sameHash(family.name, hashToken(parts.name)) : liveAccess(family, token) !== undefined;
      if (own) await this.end(clients, client);
      return true;
    });
  }

  /**
   * The client an access token belongs to, the name hash of the token's family and its scopes, for exactly
   * `resource`. Reads the file on every call; it throws when the file cannot be
   * read. Only `checkAccessToken` in src/web/oauth.ts calls it: that also asks whether sign-in is on.
   */
  async check(token: string, resource: string): Promise<{ readonly client: OAuthClient; readonly family: string; readonly scopes: readonly OAuthScope[] } | undefined> {
    for (const client of await this.read()) {
      if (client.approval === undefined || client.family?.resource !== resource) continue;
      const found = liveAccess(client.family, token);
      if (found !== undefined) return { client, family: client.family.name, scopes: found.scopes };
    }
    return undefined;
  }

  /** Forgets every client and token without reading the file. Creates no file. */
  async clear(): Promise<void> {
    if (!(await fileExists(this.file))) return;
    await this.locked(() => this.write([]));
  }

  /** Forgets the clients the passkey `credentialId` approved and answers them. Always under the lock, so an approval being saved is seen. */
  async removeForCredential(credentialId: string): Promise<readonly OAuthClient[]> {
    if (!(await fileExists(this.file))) return [];
    return this.removeWhere((c) => c.approval?.credentialId === credentialId);
  }

  private removeWhere(matches: (client: OAuthClient) => boolean): Promise<readonly OAuthClient[]> {
    return this.change(async (clients) => {
      const removed = clients.filter(matches);
      if (removed.length > 0) await this.write(clients.filter((c) => !matches(c)));
      return removed;
    });
  }

  /** Points the clients passkey `oldId` approved at the passkey that replaced it. */
  async moveCredential(oldId: string, newId: string): Promise<void> {
    if (!(await fileExists(this.file))) return;
    await this.change(async (clients) => {
      if (!clients.some((c) => c.approval?.credentialId === oldId)) return;
      await this.write(clients.map((c) => (c.approval?.credentialId === oldId ? { ...c, approval: { ...c.approval, credentialId: newId } } : c)));
    });
  }

  private async issue(clients: readonly OAuthClient[], client: OAuthClient, family: Omit<Family, "refresh" | "refreshIssuedAt">, name: string, granted: readonly OAuthScope[]): Promise<IssuedTokens> {
    const accessToken = newToken();
    const secret = newToken();
    const issuedAt = iso(this.clock.now());
    const access = [...family.access, { hash: hashToken(accessToken), scopes: [...granted], issuedAt }].slice(-LIVE_ACCESS_TOKENS);
    const next: Family = { ...family, refresh: hashToken(secret), refreshIssuedAt: issuedAt, access };
    await this.write(clients.map((c) => (c === client ? { ...client, family: next } : c)));
    return { accessToken, refreshToken: `${name}.${secret}`, scopes: granted };
  }

  private async end(clients: readonly OAuthClient[], client: OAuthClient): Promise<void> {
    const { family: _ended, ...kept } = client;
    await this.write(clients.map((c) => (c === client ? kept : c)));
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(() => withLock(`${this.file}.lock`, { clock: this.clock, ...IDENTITY_LOCK }, fn));
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Runs `fn` under the lock with the clients as the file holds them now. */
  private change<T>(fn: (clients: readonly OAuthClient[]) => Promise<T>): Promise<T> {
    return this.locked(async () => fn(await this.read()));
  }

  /** What still counts: the next write leaves out every row this leaves out. */
  private async read(): Promise<OAuthClient[]> {
    const now = this.clock.now();
    const within = (at: string, ms: number) => now < Date.parse(at) + ms;
    const clients = (await readStore(this.file, clientsFile))?.clients ?? [];
    return clients
      .filter((c) => c.approval !== undefined || within(c.registeredAt, WAITING_MAX_AGE_MS))
      .map((c) => {
        const { family, ...rest } = c;
        if (family === undefined || !within(family.refreshIssuedAt, REFRESH_TOKEN_MS)) return rest;
        return { ...rest, family: { ...family, access: family.access.filter((a) => within(a.issuedAt, ACCESS_TOKEN_MS)) } };
      });
  }

  private async write(clients: readonly OAuthClient[]): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify({ version: 1, clients }, null, 2)}\n`);
  }
}

/** The page a client registered on, and so the one it was approved on. */
export function clientPage({ origin }: Pick<OAuthClient, "origin">): "localhost" | "tailscale" {
  return new URL(origin).hostname === "localhost" ? "localhost" : "tailscale";
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function approved(clients: readonly OAuthClient[], id: string, origin: string): OAuthClient | undefined {
  return clients.find((c) => c.id === id && c.origin === origin && c.approval !== undefined);
}

/** What must not change between an answer's check and its save. */
function signedParts(client: OAuthClient): string {
  return JSON.stringify([client.name ?? null, client.redirectUris, client.approval?.scopes ?? null]);
}

/** A refresh token is its family's name and its own secret, each 256 random bits. */
function refreshParts(token: string): { readonly name: string; readonly secret: string } | undefined {
  const [name = "", secret = "", ...rest] = token.split(".");
  return rest.length === 0 && TOKEN.test(name) && TOKEN.test(secret) ? { name, secret } : undefined;
}

function liveAccess(family: Family, token: string): Family["access"][number] | undefined {
  if (!TOKEN.test(token)) return undefined;
  const wanted = hashToken(token);
  return family.access.find((a) => sameHash(a.hash, wanted));
}
