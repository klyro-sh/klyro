import { api } from "./api";

/**
 * WebAuthn from the JSON the server sends. Uses the browser's own
 * PublicKeyCredential.parse*FromJSON and toJSON, so no library is needed.
 */
interface JsonCredentialStatics {
  parseCreationOptionsFromJSON(options: unknown): PublicKeyCredentialCreationOptions;
  parseRequestOptionsFromJSON(options: unknown): PublicKeyCredentialRequestOptions;
}

interface JsonCredential {
  toJSON(): unknown;
}

function statics(): JsonCredentialStatics | undefined {
  const pkc = (globalThis as { PublicKeyCredential?: Partial<JsonCredentialStatics> }).PublicKeyCredential;
  if (pkc === undefined || typeof pkc.parseCreationOptionsFromJSON !== "function" || typeof pkc.parseRequestOptionsFromJSON !== "function") {
    return undefined;
  }
  return pkc as JsonCredentialStatics;
}

export function passkeysSupported(): boolean {
  return statics() !== undefined;
}

export const UNSUPPORTED = "this browser cannot use passkeys from this page; use a current Safari, Chrome or Firefox";

/** The browser's passkey prompt gave nothing: cancelled, timed out or failed. The message is the browser's. */
export class PromptError extends Error {
  /** The owner closed the prompt or let it time out; browsers do not tell the two apart. */
  readonly dismissed: boolean;
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.dismissed = cause.name === "NotAllowedError" || cause.name === "AbortError";
  }
}

async function prompted(ask: () => Promise<unknown>, nothing: string): Promise<unknown> {
  try {
    const credential = (await ask()) as JsonCredential | null;
    if (credential === null) throw new Error(nothing);
    return credential.toJSON();
  } catch (e) {
    throw new PromptError(e as Error);
  }
}

export async function createPasskey(options: unknown): Promise<unknown> {
  const s = statics();
  if (s === undefined) throw new Error(UNSUPPORTED);
  return prompted(async () => navigator.credentials.create({ publicKey: s.parseCreationOptionsFromJSON(options) }), "no passkey was created");
}

export async function signWithPasskey(options: unknown): Promise<unknown> {
  const s = statics();
  if (s === undefined) throw new Error(UNSUPPORTED);
  return prompted(async () => navigator.credentials.get({ publicKey: s.parseRequestOptionsFromJSON(options) }), "nothing was signed");
}

/** What `/api/passkey/register` answers: a `token` when the registration also signs this browser in. */
export interface Registered {
  readonly registered: true;
  readonly token?: string;
  readonly expiresAt?: string;
}

/** Registers a passkey, with a one-time `code` where the server asks for one. `onOptions` runs once the server gave the options, which is when the code is spent. */
export async function registerPasskey({ code, onOptions }: { code?: string | undefined; onOptions?: () => void } = {}): Promise<Registered> {
  const options = await api("/api/passkey/options", code !== undefined ? { code } : {});
  onOptions?.();
  return api<Registered>("/api/passkey/register", { response: await createPasskey(options) });
}
