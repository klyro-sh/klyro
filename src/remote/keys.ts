import type { RemoteKeyStore } from "../decisions/remote-keys.js";
import { type DeviceKey, DeviceKeysUnreadableError } from "../identity/device-keys.js";
import { APP_KEYS_DAMAGED, causeWithoutPath, IdentityRemovalError, keysRemain, keyStart } from "../identity/removal.js";
import type { IdentityStore } from "../identity/store.js";
import { Refusal } from "../refusal.js";
import { safeText } from "../text.js";
import { keyFingerprint } from "../web/shared-admin.js";
import { removeRemotePasskey } from "./admin.js";

/**
 * `klyro remote keys` and `klyro remote keys remove`: the devices' passkeys
 * (`remote-keys.json`) and the mobile app's signing keys
 * (`identity/device-keys.json`) side by side. Either file may be unreadable
 * without keeping the owner from the other one's keys. The page's
 * `remote-key-remove` is not here: it takes passkeys only.
 */
export interface KeysDeps {
  readonly remoteKeys: Pick<RemoteKeyStore, "list" | "remove">;
  readonly identity: Pick<IdentityStore, "removeForCredential" | "removeAppKey" | "clients" | "appKeys">;
}

/** What a command prints; `complete` is false when it could not do or read all of it. */
export interface KeysAnswer {
  readonly lines: readonly string[];
  readonly complete: boolean;
}

/** The fewest characters that name a key by the start of its id, as `RemoteKeyStore.remove` has it. */
const MIN_START = 6;

type Read<T> = { readonly list: readonly T[] } | { readonly error: unknown };

const read = <T>(list: () => Promise<readonly T[]>): Promise<Read<T>> =>
  list().then(
    (all) => ({ list: all }),
    (error: unknown) => ({ error }),
  );

const passkeysUnread = (error: unknown): string => `The devices' passkeys could not be read (${causeWithoutPath(error)}).`;
const appKeysUnread = (error: unknown): string =>
  error instanceof DeviceKeysUnreadableError
    ? APP_KEYS_DAMAGED
    : `The app's signing keys could not be read (${causeWithoutPath(error)}). \`klyro remote keys\` lists them once they can be.`;

export async function listKeys({ remoteKeys, identity }: KeysDeps): Promise<KeysAnswer> {
  const passkeys = await read(() => remoteKeys.list());
  const appKeys = await read(() => identity.appKeys.list());
  const lines: string[] = [];
  let complete = true;
  if ("error" in passkeys) {
    complete = false;
    lines.push(passkeysUnread(passkeys.error));
  } else {
    for (const k of passkeys.list) lines.push(`${k.id.slice(0, 12)}  ${safeText(k.label)}  ${k.origin}  registered ${k.registeredAt}`);
    if (passkeys.list.length === 0) lines.push("No remote passkeys.");
  }
  if ("error" in appKeys) {
    complete = false;
    lines.push(appKeysUnread(appKeys.error));
  } else if (appKeys.list.length > 0) {
    const clients = await read(() => identity.clients.list());
    const stateOf = (key: DeviceKey): string => {
      if ("error" in clients) return "not known whether its client is approved";
      return clients.list.some((c) => c.id === key.client && c.approval !== undefined) ? "its client is approved" : "its client is not approved any more, so it signs nothing";
    };
    for (const k of appKeys.list) {
      lines.push(`${k.id}  app signing key  ${keyFingerprint(k.id)}  "${safeText(k.label)}"  ${k.origin}  client ${safeText(k.client)}  ${stateOf(k)}  registered ${k.registeredAt}`);
    }
    if ("error" in clients) {
      complete = false;
      lines.push(`The OAuth clients could not be read (${causeWithoutPath(clients.error)}), so it is not known whether the clients of the app's signing keys are approved.`);
    }
  }
  return { lines, complete };
}

/**
 * Removes the passkey or the signing key that `given` names: a whole id, or
 * its first 6 or more characters. `ownerOnly` throws unless the owner types
 * the command; it is asked before a signing key goes, and not for a passkey.
 */
export async function removeKey(deps: KeysDeps, given: string, ownerOnly: () => void): Promise<KeysAnswer> {
  const passkeys = await read(() => deps.remoteKeys.list());
  const appKeys = await read(() => deps.identity.appKeys.list());
  const ids = [...("error" in passkeys ? [] : passkeys.list), ...("error" in appKeys ? [] : appKeys.list)].map((k) => k.id);
  const whole = ids.filter((id) => id === given);
  const [id, ...more] = whole.length > 0 ? whole : ids.filter((other) => given.length >= MIN_START && other.startsWith(given));
  if ("error" in passkeys && id !== given) {
    const also = "error" in appKeys ? ` ${appKeysUnread(appKeys.error)}` : "";
    throw new Refusal(`${passkeysUnread(passkeys.error)} What you gave may be the start of a passkey's id, so nothing changed: give the whole id of an app signing key.${also}`);
  }
  if (more.length > 0) throw new Refusal(`"${safeText(given)}" names more than one key, so nothing changed; give more of its id`);

  const key = "error" in appKeys ? undefined : appKeys.list.find((k) => k.id === id);
  if (key !== undefined) {
    ownerOnly();
    const done = await removeAppKey(deps, key);
    return "error" in passkeys ? { lines: [...done.lines, passkeysUnread(passkeys.error)], complete: false } : done;
  }
  const removed = id === undefined ? undefined : await removeRemotePasskey(deps, id);
  const done = removed ?? { lines: [`No remote passkey${"error" in appKeys ? "" : " or app signing key"} matches ${safeText(given)}.`], complete: true };
  if (!("error" in appKeys)) return done;
  // The removal of the passkey's clients may have said the same already.
  return { lines: [...new Set([...done.lines, appKeysUnread(appKeys.error)])], complete: false };
}

async function removeAppKey({ identity }: KeysDeps, key: DeviceKey): Promise<KeysAnswer> {
  const name = `the app signing key "${safeText(key.label)}" (${keyStart(key.id)})`;
  const client = safeText(key.client);
  try {
    const { clients } = await identity.removeAppKey(key);
    return { lines: [`Removed ${name}${clients.length > 0 ? ` and its client ${client}, with its tokens` : "; its client was gone already"}.`], complete: true };
  } catch (error) {
    if (!(error instanceof IdentityRemovalError)) throw error;
    const { failed, removed } = error;
    const lines: string[] = [];
    if (failed.keys === undefined) lines.push(`Removed ${name}.`);
    else if (removed.clients.length > 0) lines.push(`Removed the client ${client} of ${name}, with its tokens.`);
    if (failed.clients !== undefined) {
      // `clients revoke` reads the clients too, so where they cannot be read only a reset ends this one.
      const readable = !("error" in (await read(() => identity.clients.list())));
      lines.push(
        `Its client ${client} could not be removed (${causeWithoutPath(failed.clients.error)}), so it keeps its access. In a terminal, ${readable ? `\`klyro identity clients revoke ${client}\` ends it` : "`klyro identity reset` ends every client, this one too"}.`,
      );
    }
    if (failed.keys !== undefined) lines.push(await keysRemain(failed.keys.error, identity, [key.client]));
    return { lines, complete: false };
  }
}
