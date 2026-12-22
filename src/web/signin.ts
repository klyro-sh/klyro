import type { IncomingMessage } from "node:http";
import type { z } from "zod";
import { SignatureError } from "../decisions/passkey.js";
import type { Device } from "../identity/store.js";
import { Refusal } from "../refusal.js";
import { apiPath, type Handlers, matchRoute, OPEN_ROUTE_IDS } from "./api.js";
import type { signInBody } from "./schemas.js";
import { type Handling, HttpError, type InboxServerDeps } from "./server.js";
import { SIGN_IN_RECOVERY, SIGN_IN_REMOTE_WARNING } from "./shared-admin.js";

/** What the server asks the config on each request (`signInConfig` in src/context.ts). */
export interface SignInConfig {
  /** `identity.signIn`; a failure counts as true. */
  signInOn(): Promise<boolean>;
  /** `remote.enabled`, for the warning that remote access is a way around sign-in. */
  remoteOn(): Promise<boolean>;
}

/** Fails closed: when nobody can say whether sign-in is on, the page needs it. */
export async function signInNeeded(deps: Pick<InboxServerDeps, "signInConfig">): Promise<boolean> {
  try {
    return await deps.signInConfig.signInOn();
  } catch {
    return true;
  }
}

/** Whether a request is for a route that signs in or registers a passkey; its method must match too. */
export function openRoute(method: string, pathname: string): boolean {
  const path = apiPath(pathname);
  const route = path === undefined ? undefined : matchRoute(method, path).route;
  return route !== undefined && OPEN_ROUTE_IDS.includes(route.id);
}

/** Passkeys, and so sessions, belong to the name "localhost": a request to 127.0.0.1 or [::1] is never signed in. */
function onLocalhost(req: IncomingMessage, port: number): boolean {
  return (req.headers.host ?? "").toLowerCase() === `localhost:${port}`;
}

function bearerToken(req: IncomingMessage): string | undefined {
  return /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];
}

/** Whether the request carries a live session's token for this page. */
export async function signedIn(req: IncomingMessage, deps: Pick<Handling, "identity" | "port">): Promise<boolean> {
  const token = bearerToken(req);
  return token !== undefined && onLocalhost(req, deps.port) && (await deps.identity.check(token, `http://localhost:${deps.port}`)) !== undefined;
}

export const NEEDS_CODE = "run `klyro identity code` in a terminal and enter the code";

export function needLocalhost(req: IncomingMessage, port: number): void {
  if (!onLocalhost(req, port)) throw new HttpError(403, `passkeys work only at http://localhost:${port}`);
}

/** Records this browser as a device of the local passkey `credentialId`, which just signed or was just registered. */
export async function addBrowser(deps: Handling, credentialId: string): Promise<Device> {
  const record = await deps.passkeys.read();
  if (record?.id !== credentialId) throw new SignatureError(PASSKEY_GONE);
  const device = await deps.identity.addDevice({ kind: "local-browser", label: "localhost browser", credentialId, publicKey: record.publicKey });
  // `klyro passkey remove` deletes the passkey, then its devices: one added in between would outlive it.
  if ((await deps.passkeys.read())?.id !== credentialId) {
    await deps.identity.removeForCredential(credentialId);
    throw new SignatureError(PASSKEY_GONE);
  }
  return device;
}
const PASSKEY_GONE = "that passkey is no longer registered; start again";

export function startBrowserSession(deps: Handling, device: Device): Promise<{ token: string; expiresAt: string }> {
  return deps.identity.startSession(device.id, `http://localhost:${deps.port}`);
}

/** Sign-in on the localhost page (SPEC "Identity"). */
export function signInHandlers(deps: Handling): Handlers {
  const needOn = async (): Promise<void> => {
    if (!(await signInNeeded(deps))) throw new Refusal("sign-in is off (`identity.signIn`)");
  };
  return {
    getIdentity: async ({ req }) => {
      const signIn = await signInNeeded(deps);
      return {
        signIn,
        // An unreadable passkey.json is no passkey here, so the page can still show how to recover; signing with it fails.
        passkey: await deps.signer.registered().catch(() => false),
        signedIn: await signedIn(req, deps),
        recovery: SIGN_IN_RECOVERY,
        ...(signIn && (await deps.signInConfig.remoteOn().catch(() => false)) ? { warning: SIGN_IN_REMOTE_WARNING } : {}),
      };
    },
    postSignInOptions: async () => {
      await needOn();
      return deps.signer.signInOptions();
    },
    postSignIn: async ({ req, body }) => {
      const { assertion, code } = body as z.infer<typeof signInBody>;
      await needOn();
      needLocalhost(req, deps.port);
      // The passkey signs before a code is looked at, so nobody without it can guess or use up a code here.
      const { credentialId } = await deps.signer.verifySignIn(assertion as never);
      let device = (await deps.identity.devices()).find((d) => d.credentialId === credentialId);
      if (device === undefined) {
        if (code === undefined) throw new HttpError(403, NEEDS_CODE);
        await deps.identityCodes.take(code);
        device = await addBrowser(deps, credentialId);
      }
      return startBrowserSession(deps, device);
    },
    postSignOut: async ({ req }) => {
      const token = bearerToken(req);
      if (token !== undefined) await deps.identity.endSession(token);
      return { signedOut: true };
    },
  };
}
