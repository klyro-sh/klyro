import type { AdminAction, ConfigField, ConfigView } from "../../src/web/shared-admin";
import { configCommand } from "../../src/web/shared-admin";
import { api } from "./api";
import { signWithPasskey } from "./passkey";

/** What the local page asks the passkey to sign. */
export type SignRequest =
  | { readonly kind: "admin"; readonly action: AdminAction }
  | { readonly kind: "config"; readonly key: string; readonly value: string }
  | { readonly kind: "switch"; readonly track: string; readonly name: string; readonly value: string };

/** Signs one change with the passkey (Touch ID on a Mac); the server checks the signature covers exactly it. */
export async function signChange(request: SignRequest): Promise<unknown> {
  return signWithPasskey(await api("/api/admin/sign", { action: request }));
}

/** Changes one config key as `klyro config set` does. */
export async function saveConfig(field: Pick<ConfigField, "key" | "signed">, value: string, passkey: boolean): Promise<{ command: string; config: ConfigView }> {
  // The server refuses a signed key until a passkey exists, so nothing on this machine changes it unasked.
  if (field.signed && !passkey) {
    throw new Error(`${field.key} needs your passkey; register one under Passkey in Settings first, or run ${configCommand(field.key, value)} in a terminal.`);
  }
  // Once a passkey exists every change is signed, so a local process cannot change settings unasked.
  const assertion = passkey ? await signChange({ kind: "config", key: field.key, value }) : undefined;
  return api("/api/admin/config", { key: field.key, value, ...(assertion !== undefined ? { assertion } : {}) });
}
