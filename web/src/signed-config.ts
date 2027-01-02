import type { AdminAction, ConfigField, ConfigView } from "../../src/web/shared-admin";
import { configCommand } from "../../src/web/shared-admin";
import { api } from "./api";
import { signWithPasskey } from "./passkey";

/** One change the page asks a passkey to sign. */
export type SignRequest =
  | { readonly kind: "admin"; readonly action: AdminAction }
  | { readonly kind: "config"; readonly key: string; readonly value: string }
  | { readonly kind: "switch"; readonly track: string; readonly name: string; readonly value: string }
  | { readonly kind: "approve-merge"; readonly issue: string }
  | { readonly kind: "prompt"; readonly role: string; readonly text: string };

/** Whether this browser can work out the digest that stands for a key or a value in what the passkey signs. */
export const canDigest = (): boolean => globalThis.crypto?.subtle !== undefined;

/** The digest the passkey signs in the place of a key or a secret's value: its SHA-256 in lowercase hex. */
export async function digestOf(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Asks the server for the challenge over one change: the localhost page's own routes, or the one route a phone has. */
function challenge(request: SignRequest, remote: boolean): Promise<unknown> {
  if (remote) return api("/api/sign/challenge", { action: request.kind === "config" || request.kind === "switch" ? { kind: "settings", change: request } : request });
  if (request.kind === "prompt") return api("/api/roles/prompt/challenge", { role: request.role, text: request.text });
  return api("/api/admin/sign", { action: request });
}

/**
 * Signs one change with this page's own passkey: the Mac's on the localhost page (Touch ID), this device's on the
 * Tailscale page (`remote`). The server checks the signature covers exactly that change.
 */
export async function signChange(request: SignRequest, remote: boolean): Promise<unknown> {
  return signWithPasskey(await challenge(request, remote));
}

/**
 * Whether the Mac has a passkey, on either page: `passkey` of the decisions and of the identity is this page's own.
 * An answer without it is an error, never "no passkey".
 */
export async function macPasskey(): Promise<boolean> {
  const { passkey } = await api<Partial<ConfigView>>("/api/admin/config");
  if (typeof passkey !== "boolean") throw new Error("the answer was not Klyro's");
  return passkey;
}

/** Changes one config key as `klyro config set` does. `passkey` is whether the Mac has one, on either page. */
export async function saveConfig(field: Pick<ConfigField, "key" | "signed">, value: string, passkey: boolean, remote: boolean): Promise<{ command: string; config: ConfigView }> {
  // The server refuses a signed key until a passkey exists, so nothing on this machine changes it unasked.
  if (field.signed && !passkey) {
    throw new Error(
      remote
        ? `${field.key} needs a passkey; register one on Klyro's Mac first.`
        : `${field.key} needs your passkey; register one under Passkey in Settings first, or run ${configCommand(field.key, value)} in a terminal.`,
    );
  }
  // Once a passkey exists every change is signed, so a local process cannot change settings unasked.
  const assertion = passkey ? await signChange({ kind: "config", key: field.key, value }, remote) : undefined;
  return api("/api/admin/config", { key: field.key, value, ...(assertion !== undefined ? { assertion } : {}) });
}
