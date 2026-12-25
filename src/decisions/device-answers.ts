import { z } from "zod";
import { FIRST_COUNTER } from "../crypto/device-signature.js";
import type { DeviceKey, DeviceKeyStore } from "../identity/device-keys.js";
import type { OAuthClient, OAuthClientStore } from "../identity/oauth.js";
import { clientKind } from "../web/shared.js";
import { canonicalJson } from "./model.js";

/**
 * The parts of a decision answer signed with the mobile app's key (SPEC
 * "Native app keys") that need no signer: the two forms its signature has,
 * and the challenges issued to the app. `Signer` in passkey.ts checks a new
 * signature and `checkSignedAnswer` there a stored one.
 */

/** What marks a stored `assertion` as an app key's; a passkey's has no such field. */
export const DEVICE_SCHEME = "device-key";
/** The most challenges one client holds at once. */
export const MAX_CLIENT_CHALLENGES = 8;

const counter = z.int().min(FIRST_COUNTER);
const signature = z.string().min(1).max(200);

/** Exported for the API's document (src/web/schemas.ts); `readDeviceAssertion` is what checks one. */
export const deviceForm = z.strictObject({ kind: z.literal("device"), keyId: z.string().regex(/^[0-9a-f]{64}$/), counter, signature });
/** What the app sends where a page sends a WebAuthn assertion. */
export type DeviceAssertion = z.infer<typeof deviceForm>;

const storedForm = z.strictObject({ scheme: z.literal(DEVICE_SCHEME), counter, signature });
/** What an answer signed with an app key stores as its `assertion`. */
export type StoredDeviceAssertion = z.infer<typeof storedForm>;

/** The app's signature as a request sent it, or undefined for anything else. */
export function readDeviceAssertion(value: unknown): DeviceAssertion | undefined {
  return deviceForm.safeParse(value).data;
}

/** An app key's stored signature, or undefined for one with a missing, wrong or extra field. */
export function readStoredDeviceAssertion(value: unknown): StoredDeviceAssertion | undefined {
  return storedForm.safeParse(value).data;
}

/** The identity stores an app's signature is checked with. */
export interface AppStores {
  readonly clients: Pick<OAuthClientStore, "list">;
  readonly appKeys: Pick<DeviceKeyStore, "list" | "useCounter">;
}

/** Whether `id` is an approved client that is the app and signed in on the page at `origin`. Asked before a challenge is issued, and again under the keys' lock. */
export async function appMaySign(clients: AppStores["clients"], id: string, origin: string): Promise<boolean> {
  return (await clients.list()).some((c: OAuthClient) => c.id === id && c.approval !== undefined && clientKind(c) === "app" && c.origin === origin);
}

/** The client's key, if it has one for the page at `origin`. */
export function appKeyOf(keys: readonly DeviceKey[], client: string, origin: string): DeviceKey | undefined {
  return keys.find((k) => k.client === client && k.origin === origin);
}

/** A challenge issued to a client. */
export interface ClientChallenge {
  /** Base64url, as the app signs it. */
  readonly challenge: string;
  readonly nonce: string;
  readonly expires: number;
  /** What the decisions were when it was issued: the digest, or the batch's list with its digests. */
  readonly covers: string;
}

/**
 * The challenges issued to the app's clients, in memory. The app does not say
 * which challenge it signed, so each is kept under its client and the answer
 * it is for, one per answer. A client reaches only its own, and only its own
 * give way when it asks for many.
 */
export class ClientChallenges {
  private readonly clients = new Map<string, Map<string, ClientChallenge>>();

  /** Keeps `issued` as the client's one challenge for `answer`, in place of an earlier one. */
  remember(client: string, answer: string, issued: ClientChallenge, now: number): void {
    for (const [id, held] of this.clients) {
      for (const [key, { expires }] of held) if (expires <= now) held.delete(key);
      if (held.size === 0) this.clients.delete(id);
    }
    const own = this.clients.get(client) ?? new Map<string, ClientChallenge>();
    // Deleted first, so that the new one is the newest in the map's order.
    own.delete(answer);
    for (const oldest of own.keys()) {
      if (own.size < MAX_CLIENT_CHALLENGES) break;
      own.delete(oldest);
    }
    own.set(answer, issued);
    this.clients.set(client, own);
  }

  /** Takes the client's challenge for `answer`, expired or not: it serves once. */
  take(client: string, answer: string): ClientChallenge | undefined {
    const own = this.clients.get(client);
    const issued = own?.get(answer);
    own?.delete(answer);
    return issued;
  }
}

/** The name `ClientChallenges` keeps a single answer's challenge under. */
export function singleAnswer(id: string, chosen: string, note: string): string {
  return canonicalJson({ kind: "answer", id, chosen, note });
}

/** The same for one answer to several trust decisions, in any order. */
export function batchAnswer(ids: readonly string[], chosen: string): string {
  return canonicalJson({ kind: "batch", ids: [...ids].sort(), chosen });
}
