import type { IncomingMessage } from "node:http";
import type { z } from "zod";
import { SignatureError, type Signer } from "../decisions/passkey.js";
import type { Device, IdentityStore, SessionClaim } from "../identity/store.js";
import { remainsOfPasskey } from "../identity/removal.js";
import { Refusal } from "../refusal.js";
import { apiPath, type Handlers, HttpError, matchRoute, OPEN_ROUTE_IDS } from "./api.js";
import type { OpenSessions } from "./open-sessions.js";
import type { signInBody } from "./schemas.js";
import type { InboxServerDeps } from "./server.js";
import { NEEDS_CODE } from "./shared-admin.js";

/** What the server asks the config on each request (`signInConfig` in src/context.ts). */
export interface SignInConfig {
  /** `identity.signIn`; a failure counts as true. */
  signInOn(): Promise<boolean>;
}

/**
 * What differs between the pages that sign in: the localhost page's is built in
 * server.ts, the Tailscale page's in remote.ts.
 */
export interface SignInPage {
  /** The page's origin, which its passkeys and sessions are bound to. */
  readonly origin: string;
  /** Whether the request names the page's own host. */
  readonly onHost: (req: IncomingMessage) => boolean;
  /** The address a token is bound to, read from the request; undefined on a page that binds none. */
  readonly peer: (req: IncomingMessage) => string | undefined;
  /** What a browser that signs in here is recorded as. */
  readonly kind: Device["kind"];
  /** A registered passkey of this page by its credential id: its public key, and the label its device gets. */
  readonly passkey: (credentialId: string) => Promise<{ readonly publicKey: string; readonly label: string } | undefined>;
  /** How the owner gets back in. */
  readonly recovery: string;
}

/** What sign-in uses, whichever server the page is on. */
export interface SignInDeps {
  readonly identity: Pick<IdentityStore, "devices" | "addDevice" | "removeForCredential" | "clients" | "appKeys" | "startSession" | "check" | "endSession">;
  readonly identityCodes: InboxServerDeps["identityCodes"];
  readonly signInConfig: SignInConfig;
  /** What is open on both pages: a sign-out ends its session's at once. */
  readonly openSessions: Pick<OpenSessions, "look">;
  readonly signer: Pick<Signer, "registered" | "signInOptions" | "verifySignIn">;
  /** Klyro's log; standard error when absent. */
  readonly log?: ((line: string) => void) | undefined;
}

export function toStandardError(line: string): void {
  process.stderr.write(`${line}\n`);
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

/** The token of the request's `Authorization` header, the only place one is read from. */
export function bearerToken(req: IncomingMessage): string | undefined {
  return /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];
}

/** What asking about a session takes. */
type SessionCheck = { readonly identity: Pick<IdentityStore, "check"> };

/** Whether the request carries a live session's token for this page. */
export async function signedIn(req: IncomingMessage, deps: SessionCheck, page: SignInPage): Promise<boolean> {
  const token = bearerToken(req);
  return token !== undefined && (await liveToken(token, req, deps, page));
}

/** What the request shows to be let in on this page; undefined without a token, or on another host, where no token counts. */
export function claimOf(req: IncomingMessage, page: SignInPage): SessionClaim | undefined {
  const token = bearerToken(req);
  return token === undefined ? undefined : claimWith(token, req, page);
}

/** The same for a token that came another way: a terminal's first message. */
export function claimWith(token: string, req: IncomingMessage, page: SignInPage): SessionClaim | undefined {
  return page.onHost(req) ? { token, origin: page.origin, peer: page.peer(req) } : undefined;
}

/** Whether `token` is a live session of this page, used from the address it was issued to. Never log the token. */
export async function liveToken(token: string, req: IncomingMessage, deps: SessionCheck, page: SignInPage): Promise<boolean> {
  return page.onHost(req) && (await deps.identity.check(token, page.origin, page.peer(req))) !== undefined;
}

export function needPageHost(req: IncomingMessage, page: SignInPage): void {
  if (!page.onHost(req)) throw new HttpError(403, `passkeys work only at ${page.origin}`);
}

/** Records this browser as a device of the page's passkey `credentialId`, which just signed or was just registered. */
export async function addBrowser(deps: Pick<SignInDeps, "identity" | "log">, page: SignInPage, credentialId: string): Promise<Device> {
  const record = await page.passkey(credentialId);
  if (record === undefined) throw new SignatureError(PASSKEY_GONE);
  const device = await deps.identity.addDevice({ kind: page.kind, label: record.label, credentialId, publicKey: record.publicKey });
  // `klyro passkey remove` and `klyro remote keys remove` delete the passkey, then its devices: one added in between would outlive it.
  if ((await page.passkey(credentialId)) === undefined) {
    try {
      await deps.identity.removeForCredential(credentialId);
    } catch (error) {
      // The browser is refused either way; the reason can name a local path, so it stays in the log.
      const left = await remainsOfPasskey(error, deps.identity, credentialId);
      (deps.log ?? toStandardError)(`a passkey was removed while its browser was being recorded, and not all it left could be removed: ${(error as Error).message}. ${left.join(" ")}`);
    }
    throw new SignatureError(PASSKEY_GONE);
  }
  return device;
}
const PASSKEY_GONE = "that passkey is no longer registered; start again";

/**
 * Records this browser for a passkey just registered while sign-in is off.
 * The passkey is registered already, so a store that fails is only logged: the
 * first sign-in then needs a code. A passkey that is gone is still refused.
 */
export async function recordRegisteredBrowser(deps: Pick<SignInDeps, "identity" | "log">, page: SignInPage, credentialId: string): Promise<void> {
  try {
    await addBrowser(deps, page, credentialId);
  } catch (error) {
    if (error instanceof SignatureError) throw error;
    // Passkeys that cannot be read now do not say that this one is gone: that is the store failing too.
    const gone = await page.passkey(credentialId).then((record) => record === undefined, () => false);
    if (gone) throw new SignatureError(PASSKEY_GONE);
    deps.log?.(`The passkey was registered, but its sign-in device was not recorded, so its first sign-in needs a code from \`klyro identity code\`: ${(error as Error).message}`);
  }
}

/** Starts a session on this page for the device, bound to the address the request came from where the page has one. */
export async function startBrowserSession(deps: Pick<SignInDeps, "identity">, page: SignInPage, req: IncomingMessage, device: Device): Promise<{ token: string; expiresAt: string }> {
  return deps.identity.startSession(device.id, page.origin, page.peer(req));
}

/** The sign-in routes of one page (SPEC "Identity"). */
export function signInHandlers(deps: SignInDeps, page: SignInPage): Handlers {
  const needOn = async (): Promise<void> => {
    if (!(await signInNeeded(deps))) throw new Refusal("sign-in is off (`identity.signIn`)");
  };
  return {
    getIdentity: async ({ req }) => {
      return {
        signIn: await signInNeeded(deps),
        // An unreadable passkey.json is no passkey here, so the page can still show how to recover; signing with it fails.
        passkey: await deps.signer.registered().catch(() => false),
        signedIn: await signedIn(req, deps, page),
        recovery: page.recovery,
      };
    },
    postSignInOptions: async () => {
      await needOn();
      return deps.signer.signInOptions();
    },
    postSignIn: async ({ req, body }) => {
      const { assertion, code } = body as z.infer<typeof signInBody>;
      await needOn();
      needPageHost(req, page);
      // The passkey signs before a code is looked at, so nobody without it can guess or use up a code here.
      const { credentialId } = await deps.signer.verifySignIn(assertion as never);
      let device = (await deps.identity.devices()).find((d) => d.credentialId === credentialId);
      if (device === undefined) {
        if (code === undefined) throw new HttpError(403, NEEDS_CODE);
        await deps.identityCodes.take(code);
        device = await addBrowser(deps, page, credentialId);
      }
      return startBrowserSession(deps, page, req, device);
    },
    postSignOut: async ({ req }) => {
      const token = bearerToken(req);
      if (token !== undefined) await deps.identity.endSession(token);
      await deps.openSessions.look();
      return { signedOut: true };
    },
  };
}
