import { rm, writeFile } from "node:fs/promises";
import type { DeviceKey } from "../src/identity/device-keys.js";
import type { IdentityStore } from "../src/identity/store.js";
import { SoftDevice } from "./soft-device.js";

/** What every command and page says of a damaged keys file. */
export const DAMAGED =
  "The app's signing keys could not be read, so none of them counts. Restore `identity/device-keys.json` in Klyro's state folder on Klyro's machine from a copy, or move it away, which ends every key in it.";
/** The cause a held lock is given as. */
export const HELD = "another process holds the sign-in files";

export const APP_ORIGIN = "https://mac.tail1234.ts.net:8443";
export const APP_RESOURCE = `${APP_ORIGIN}/api/v1`;

/** Saves a signing key for `client` as a registration will: only while the client is approved, unless `approved` says otherwise. */
export async function addKey(store: IdentityStore, client: string, options: { label?: string; approved?: () => Promise<boolean>; device?: SoftDevice } = {}): Promise<DeviceKey> {
  const device = options.device ?? new SoftDevice();
  const approved = options.approved ?? (async () => (await store.clients.list()).some((c) => c.id === client && c.approval !== undefined));
  return store.appKeys.add({ id: device.id, client, origin: APP_ORIGIN, label: options.label ?? "Phone", publicKey: device.publicKey }, approved);
}

/** The app as a client that passkey `credentialId` approved, with an access token. */
export async function appClient(store: IdentityStore, credentialId: string): Promise<{ id: string; token: string }> {
  const client = await store.clients.register({ origin: APP_ORIGIN, name: "Klyro", redirectUris: ["sh.klyro.app:/oauth/callback"] });
  if ("retryAfter" in client) throw new Error("no place for a client");
  await store.clients.confirm(client, { credentialId, registered: async () => true, scopes: ["read"] });
  const tokens = await store.clients.startFamily(client.id, APP_ORIGIN, { family: `fake-family-${client.id}`, resource: APP_RESOURCE, scopes: ["read"] });
  if (tokens === undefined) throw new Error("no tokens");
  return { id: client.id, token: tokens.accessToken };
}

/** The same, with a signing key. */
export async function appWithKey(store: IdentityStore, credentialId: string, label?: string) {
  const client = await appClient(store, credentialId);
  return { client: client.id, token: client.token, key: await addKey(store, client.id, label === undefined ? {} : { label }) };
}

/** Holds the lock of `file` as another live process does; the answer lets it go. */
export async function hold(file: string): Promise<() => Promise<void>> {
  await writeFile(`${file}.lock`, `${process.pid}\n`);
  return () => rm(`${file}.lock`);
}

/** The arguments of each `klyro` command a text gives in backticks, but for those with a placeholder. */
export function commandsIn(text: string): string[][] {
  return [...text.matchAll(/`klyro ([^`<]+)`/g)].map((m) => (m[1] ?? "").split(" "));
}
