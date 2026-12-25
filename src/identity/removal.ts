import { z } from "zod";
import { LockTimeoutError } from "../lock.js";
import { IdentityStoreError } from "./common.js";
import { type DeviceKey, DeviceKeysUnreadableError } from "./device-keys.js";
import type { OAuthClient } from "./oauth.js";
import type { IdentityStore } from "./store.js";

/**
 * What a removal in the sign-in stores leaves when a step of it fails, and the
 * texts that say so (SPEC "Identity", Removal). No text here holds a path of
 * the machine or an error's own message: the pages send them to a phone.
 */

/** What a removal took away. */
export interface Removed {
  readonly clients: readonly OAuthClient[];
  readonly keys: readonly DeviceKey[];
}

/** The steps of a removal, in the order they run. */
const STEPS = ["devices", "clients", "keys"] as const;

/** Whether every step of a removal failed, so nothing went. */
export function allFailed(failed: FailedSteps): boolean {
  return STEPS.every((step) => failed[step] !== undefined);
}
type Step = (typeof STEPS)[number];
export type FailedSteps = Readonly<Partial<Record<Step, { readonly error: unknown }>>>;

/** A removal that did only a part: `failed` holds each step that failed, and `removed` what the others took away. The message is the failures' own, for Klyro's log only. */
export class IdentityRemovalError extends IdentityStoreError {
  constructor(
    readonly failed: FailedSteps,
    readonly removed: Removed = { clients: [], keys: [] },
  ) {
    super(messagesOf(STEPS.flatMap((step) => failed[step] ?? [])));
    this.name = "IdentityRemovalError";
  }
}

export function messagesOf(failures: ReadonlyArray<{ readonly error: unknown }>): string {
  return failures.map(({ error }) => (error instanceof Error ? error.message : String(error))).join("; ");
}

/** What every command and page says of a damaged keys file. The name is relative to the state folder; the error's own message holds the whole path. */
export const APP_KEYS_DAMAGED =
  "The app's signing keys could not be read, so none of them counts. Restore `identity/device-keys.json` in Klyro's state folder on Klyro's machine from a copy, or move it away, which ends every key in it.";

/** Why a step failed, never in the error's own words: they can hold a path. */
export function causeWithoutPath(error: unknown): string {
  if (error instanceof IdentityStoreError) return "a sign-in file does not parse";
  if (error instanceof LockTimeoutError) return "another process holds the sign-in files";
  if (error instanceof SyntaxError || error instanceof z.ZodError) return "the file does not parse";
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "unexpected error";
}

/** The start of a key's id that commands are given with. */
export const keyStart = (id: string): string => id.slice(0, 12);

const commands = (all: readonly string[]): string => all.map((command) => `\`${command}\``).join(", ");

type Stores = Pick<IdentityStore, "clients" | "appKeys">;

/** What a passkey's removal took with it, in one line; none when it approved no client. */
export function removedLines({ clients, keys }: Removed): string[] {
  if (clients.length === 0) return [];
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  return [`Removed with it: ${count(clients.length, "OAuth client")} it approved${keys.length > 0 ? ` and ${count(keys.length, "app signing key")}` : ""}.`];
}

/**
 * What remains after a passkey was removed and `removeForCredential` or
 * `forgetAll` failed with `error`, and the commands that end it, in the order
 * to run them. `passkey` is the removed passkey's id; undefined when its
 * file could not be read, so that everything was to go.
 */
export async function remainsOfPasskey(error: unknown, stores: Stores, passkey: string | undefined): Promise<string[]> {
  const failed: FailedSteps = error instanceof IdentityRemovalError ? error.failed : { devices: { error } };
  const removed = error instanceof IdentityRemovalError ? error.removed : undefined;
  const lines: string[] = [];
  if (failed.clients !== undefined) lines.push(await clientsRemain(failed.clients.error, stores, passkey));
  if (failed.keys !== undefined) lines.push(await keysRemain(failed.keys.error, stores, passkey === undefined ? undefined : removed?.clients.map((c) => c.id)));
  if (failed.devices !== undefined) {
    lines.push(`Could not forget the devices it signed in: the change failed (${causeWithoutPath(failed.devices.error)}), so that sign-in may remain. Run \`klyro identity reset\` in a terminal to end it.`);
  }
  return lines;
}

async function clientsRemain(error: unknown, stores: Stores, passkey: string | undefined): Promise<string> {
  const cause = causeWithoutPath(error);
  const reset = "Run `klyro identity reset` in a terminal to end every client, then `klyro remote keys remove <id>` for each app signing key that `klyro remote keys` still lists.";
  if (passkey === undefined) return `The OAuth clients could not be removed (${cause}), so all of them may remain. ${reset}`;
  const start = `The OAuth clients that passkey approved could not be removed (${cause}), so they and their app signing keys may remain.`;
  // No list names the passkey that approved a client, so the ids are given here.
  const left = await stores.clients.list().then(
    (all) => all.filter((c) => c.approval?.credentialId === passkey),
    () => undefined,
  );
  if (left === undefined) return `${start} ${reset}`;
  if (left.length === 0) return `${start} None shows now; \`klyro identity clients\` in a terminal lists every client, and \`klyro identity clients revoke <id>\` ends one with its key.`;
  return `${start} In a terminal, end each with its key: ${commands(left.map((c) => `klyro identity clients revoke ${c.id}`))}.`;
}

/** What remains when the keys of `clients`, which are gone, could not be removed; of every client when undefined. */
export async function keysRemain(error: unknown, stores: Pick<Stores, "appKeys">, clients: readonly string[] | undefined): Promise<string> {
  if (error instanceof DeviceKeysUnreadableError) return APP_KEYS_DAMAGED;
  // Reading takes no lock, so a held one still lets the ids be named.
  const left = await stores.appKeys.list().then(
    (all) => all.filter((k) => clients === undefined || clients.includes(k.client)),
    () => [],
  );
  const cause = causeWithoutPath(error);
  if (left.length === 0) {
    return `The app's signing keys could not be changed (${cause}), so one may remain. In a terminal, \`klyro remote keys\` lists them, and \`klyro remote keys remove <id>\` removes one.`;
  }
  return `The app's signing key could not be removed (${cause}), so it remains. In a terminal, remove it: ${commands(left.map((k) => `klyro remote keys remove ${keyStart(k.id)}`))}.`;
}
