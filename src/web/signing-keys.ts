import { checkRegistrationProof, readDevicePublicKey } from "../crypto/device-signature.js";
import { namedKind } from "../crypto/passkey-algorithm.js";
import { APP_KEY_REFUSALS, type DeviceKey, DeviceKeysUnreadableError, MAX_DEVICE_KEYS, type NewDeviceKey } from "../identity/device-keys.js";
import { clientPage, type OAuthClient } from "../identity/oauth.js";
import { APP_KEYS_DAMAGED, causeWithoutPath } from "../identity/removal.js";
import type { IdentityStore } from "../identity/store.js";
import { Refusal } from "../refusal.js";
import { safeText } from "../text.js";
import { HttpError } from "./api.js";
import { clientKind } from "./shared.js";
import type { DeviceAction, SigningKeyRow } from "./shared-admin.js";

/**
 * Registering the mobile app's signing key on the localhost page (SPEC "Native
 * app keys"), but for the passkey's signature, which `postDevices` in server.ts
 * checks between `checkRegistration` and `saveRegistration`. No answer here
 * holds a path or an error's own message, and no log line the key, its proof
 * or its label.
 */
type KeyAction = Extract<DeviceAction, { id: "device-key-add" }>;
type Log = (line: string) => void;
type Stores = Pick<IdentityStore, "clients" | "appKeys">;

/** The clients could not be read while the keys' lock was held; it tells this apart from a failure of the keys' own file. */
class ClientsUnread extends Error {
  constructor(readonly reason: unknown) {
    super(reasonOf(reason));
  }
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Nothing was registered because a file failed: the cause goes to the page, the reason only to Klyro's log. */
export function notRegistered(what: string, error: unknown, client: string, log: Log): HttpError {
  log(`no signing key was registered for client ${client.slice(0, 8)}: ${reasonOf(error)}`);
  if (error instanceof DeviceKeysUnreadableError) return new HttpError(500, `Nothing was registered. ${APP_KEYS_DAMAGED}`);
  return new HttpError(500, `${what} (${causeWithoutPath(error)}), so nothing was registered. Klyro's log has the reason.`);
}

const CLIENTS_UNREAD = "The OAuth clients could not be read";

/** Why a client gets no key, or undefined when it may have one: the one rule for it, before the signature and again under the keys' lock. */
function whyNoKey(client: OAuthClient): string | undefined {
  if (client.approval === undefined) return "that client waits for approval, so it gets no signing key";
  if (clientKind(client) !== "app") return "that client is not the mobile app, so it gets no signing key";
  // A key is bound to the Tailscale page's address, which is where the app signs in.
  if (clientPage(client) !== "tailscale") return "that app did not sign in on the Tailscale page, so it gets no signing key; sign in with the app there";
  return undefined;
}

/** The client `id`, or a `Refusal` that says why it gets no key. */
function appClient(clients: readonly OAuthClient[], id: string): OAuthClient {
  const client = clients.find((c) => c.id === id);
  if (client === undefined) throw new Refusal("there is no such client; it may be revoked already");
  const why = whyNoKey(client);
  if (why !== undefined) throw new Refusal(why);
  return client;
}

/**
 * Checks everything about a registration that needs no signature, in the order
 * SPEC gives, and answers the key to save. It changes nothing: a `Refusal`
 * here, or a file that cannot be read, uses up no challenge.
 */
export async function checkRegistration({ clients, appKeys }: Stores, action: KeyAction, log: Log): Promise<NewDeviceKey> {
  const all = await clients.list().catch((error: unknown) => {
    throw notRegistered(CLIENTS_UNREAD, error, action.client, log);
  });
  const client = appClient(all, action.client);
  const keys = await appKeys.list().catch((error: unknown) => {
    throw notRegistered("The app's signing keys could not be read", error, action.client, log);
  });
  if (keys.some((k) => k.client === client.id)) throw new Refusal(APP_KEY_REFUSALS.clientHasOne);
  const read = readDevicePublicKey(action.publicKey);
  if (read === undefined) throw new Refusal("that is not a public key the app makes; copy the whole line from the app again");
  if (keys.some((k) => k.id === read.id)) throw new Refusal(APP_KEY_REFUSALS.registered);
  if (keys.length >= MAX_DEVICE_KEYS) throw new Refusal(APP_KEY_REFUSALS.full);
  const { origin } = client;
  if (!checkRegistrationProof({ client: client.id, origin, publicKey: action.publicKey, proof: action.proof })) {
    throw new Refusal("the proof is not this key's for this client; copy the whole line from the app again");
  }
  return { id: read.id, client: client.id, origin, label: action.label, publicKey: action.publicKey };
}

/** Saves the key, once the signature was checked. The store asks for the client again under the keys' lock, so a revoke at the same time leaves no key that counts. */
export async function saveRegistration({ clients, appKeys }: Stores, key: NewDeviceKey, log: Log): Promise<void> {
  const approved = async (): Promise<boolean> => {
    const all = await clients.list().catch((error: unknown) => {
      throw new ClientsUnread(error);
    });
    return all.some((c) => c.id === key.client && whyNoKey(c) === undefined);
  };
  try {
    await appKeys.add(key, approved);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    if (error instanceof ClientsUnread) throw notRegistered(CLIENTS_UNREAD, error.reason, key.client, log);
    throw notRegistered("The app's signing keys could not be changed", error, key.client, log);
  }
}

/** The keys for the Access page, or undefined when they could not be read. */
export async function signingKeyRows({ appKeys }: Pick<Stores, "appKeys">, log: Log): Promise<SigningKeyRow[] | undefined> {
  try {
    return (await appKeys.list()).map(signingKeyRow);
  } catch (error) {
    log(`the app's signing keys could not be read, so the Access page does not list them: ${reasonOf(error)}`);
    return undefined;
  }
}

/** Built field by field: never the public key or the counter. */
function signingKeyRow({ id, client, label, registeredAt, algorithm }: DeviceKey): SigningKeyRow {
  return { id, client, label: safeText(label), registeredAt, ...namedKind(algorithm) };
}
