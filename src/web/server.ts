import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import type { Clock } from "../clock.js";
import { algorithmKind } from "../crypto/passkey-algorithm.js";
import type { Inbox } from "../decisions/inbox.js";
import { isClerkCloseQuestion, isClerkFindingQuestion, isSectionQuestion, isTriageQuestion, isTrustDecision, type PublicDecision } from "../decisions/model.js";
import { assertionOf, needsEnrolledPasskey, PASSKEY_REGISTERED, PasskeyMissingError, type PasskeyStore, RULING_NEEDS_MAC_PASSKEY, RULING_PASSKEY_UNREADABLE, SignatureError, type SignedAction, Signer } from "../decisions/passkey.js";
import { IdentityStoreError } from "../identity/common.js";
import { clientPage, type OAuthClient } from "../identity/oauth.js";
import { IdentityRemovalError, keysRemain } from "../identity/removal.js";
import type { IdentityStore } from "../identity/store.js";
import type { PushItems, PushQueueStore } from "../push/queue.js";
import { DecisionError } from "../decisions/store.js";
import { ConfigError } from "../config.js";
import { isNotFound } from "../fsutil.js";
import { githubSignInPlan } from "../github/sign-in.js";
import type { ChangeSource, SettingsService } from "../settings.js";
import { safeText, withoutPaths } from "../text.js";
import { RegistryError } from "../tracks/registry.js";
import { ChangeRefError, formatTicketRef, parseTicketRef, TicketRefError } from "../refs.js";
import { checkAdditions, RoleError } from "../roles.js";
import { clientKind, type RolesView, type ShippedDetails } from "./shared.js";
import { ADMIN_ROUTE_IDS, API_ROUTES, apiPath, type AppCaller, assertHandlers, type Handlers, HttpError, matchRoute, META, openApiText, type RouteContext, type RouteHandler, SECURITY_HEADERS, type ServerSide, servesRoute, STREAMED } from "./api.js";
import type { DraftsService } from "../drafts/service.js";
import { settledText } from "../drafts/section-edits.js";
import { DraftError, DraftIdError, DraftNotFoundError } from "../drafts/store.js";
import type { LiveFeed } from "./feed.js";
import { type McpHttp, McpEndpoint } from "./mcp.js";
import { AuthorizationServer } from "./oauth.js";
import type { OpenSessions } from "./open-sessions.js";
import { movedPage } from "./pages.js";
import { answerBody, batchAnswerBody, batchChallengeBody, challengeBody, emptyBody, passkeyOptionsBody, promptBody, promptChallengeBody, registerBody, type releaseNotNowBody, roleSetBody, settingsBody } from "./schemas.js";
import { toStandardError } from "../stderr.js";
import { withDecisionRelated, withDecisionSettings, type WebViews } from "./views.js";
import { GITHUB_TARGET, type RuntimeSignIns } from "./runtime-sign-ins.js";
import { TERMINAL_PAGES } from "./shared-terminal-pages.js";
import type { SessionTerminals } from "./terminal.js";
import { UpdateRefused, type UpdatesService } from "../updates.js";
import { IncompleteChange, InvalidRequest, Refusal } from "../refusal.js";
import { linearKeyDigest } from "../linear/key.js";
import { TailscaleError } from "../remote/tailscale.js";
import { EnrollmentError, type EnrollmentStore } from "../decisions/remote-keys.js";
import { RUNTIME_ID } from "../patterns.js";
import { ServeConfigError } from "../remote/serve.js";
import type { ActivityLog } from "../activity-log.js";
import { type EnvironmentsService, ReadAfterChangeError, ValueUnclearError } from "../environments/service.js";
import { type Recording, recorded } from "./activity.js";
import { activityFilter, activityView } from "./activity-view.js";
import type { AwayControl, PortalActions, TicketPriority } from "./actions.js";
import type {
  awayBody,
  ticketPriorityBody,
  clerkBody,
  findingDismissBody,
  misuseSettleBody,
  findingPromoteBody,
  runnerBody,
  sessionChooseBody,
  sessionPeekBody,
  sessionSendBody,
  sessionStartBody,
  sessionStopBody,
  ticketApproveMergeBody,
  ticketIssueBody,
  ticketStatusBody,
  trackIssueBody,
  trackNameBody,
  withdrawBody,
} from "./schemas-actions.js";
import type { draftApproveBody, draftChallengeBody, draftReturnBody, draftSettleBody } from "./schemas-drafts.js";
import { actionCommand, type CommandResult } from "./shared-actions.js";
import type { AdminService, RulingSigner } from "./admin.js";
import type {
  adminActionBody,
  adminChallengeBody,
  codeHostSignInBody,
  configSetBody,
  devicesBody,
  healthActionBody,
  linearConnectionBody,
  linearKeyBody,
  linearPlanBody,
  memoryForgetBody,
  memoryForgetChallengeBody,
  memoryRulingBody,
  memoryRulingChallengeBody,
  runtimeSignInBody,
  signedBody,
} from "./schemas-admin.js";
import type { environmentChallengeBody, environmentChangeBody, environmentSignBody, environmentValueBody } from "./schemas-environments.js";
import type { SbomPages } from "./sboms-view.js";
import { adminCommand, type ClientRow, configChangeSigned, configStaysOnMac, type ConfigView, type DeviceAction, deviceActionText, type DevicesView, type ImproveView, NEEDS_CODE, SETTINGS_HISTORY_READ, SIGN_IN_RECOVERY, switchChangeSigned } from "./shared-admin.js";
import { readLinearKey } from "./shared-linear-key.js";
import type { ShownPhone } from "./shared-push.js";
import { SETTINGS_HELP } from "./shared-settings-help.js";
import { checkRegistration, notRegistered, saveRegistration, signingKeyRows } from "./signing-keys.js";
import { addBrowser, claimOf, needPageHost, openRoute, type SignInConfig, type SignInPage, signedIn, signInHandlers, signInNeeded, startBrowserSession } from "./signin.js";

export { HttpError, SECURITY_HEADERS, type SignInConfig };

/** Where Vite writes the web app: dist/ui beside the compiled dist/web/server.js. */
export const DEFAULT_UI_DIR = fileURLToPath(new URL("../ui/", import.meta.url));

/** Paths the web app handles itself; each serves its index.html. */
export const APP_ROUTES: ReadonlySet<string> = new Set(["/inbox", "/board", "/sessions", "/shipped", "/memory", "/environments", "/system", "/settings", "/design", "/more", "/studio", "/runtime-sign-in", "/code-host-sign-in", "/oauth/authorize"]);

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

/** Requests larger than this are refused; an answer with its signature is a few KB. */
export const MAX_BODY = 256 * 1024;

export interface InboxServerDeps {
  readonly inbox: Inbox;
  /** Called with each answer recorded on the page, after it is saved. */
  readonly onAnswered?: (decision: PublicDecision) => void;
  readonly passkeys: PasskeyStore;
  readonly clock: Clock;
  readonly views: WebViews;
  readonly settings: SettingsService;
  /** The Roles section of the Settings view; absent, its routes answer 404. */
  readonly roles?: { view(): Promise<RolesView> };
  /** The Updates view; absent, its routes answer 404. */
  readonly updates?: UpdatesService;
  /** The owner's "Not now" on the release reminder; absent, its route answers 404. */
  readonly releaseNotNow?: (commit: string) => Promise<{ readonly until: string }>;
  /** Live updates for /api/v1/events; absent, the stream answers 404. */
  readonly feed?: LiveFeed;
  /** The web terminal: sessions' screens and their WebSocket; absent, its routes answer 404. */
  readonly terminal?: Pick<SessionTerminals, "screen" | "upgrade" | "close">;
  /** The sign-ins to AI runtimes and the code host, the same object the terminal has; absent, their routes answer 404. */
  readonly signIns?: RuntimeSignIns;
  /** The owner's actions (tracks, sessions, tickets, jobs); absent, their routes answer 404. */
  readonly actions?: PortalActions;
  /** Away mode; absent, its routes answer 404. */
  readonly away?: AwayControl;
  /** Sets a ticket's priority; absent, its route answers 404. */
  readonly priority?: TicketPriority;
  /** Health, Improve and the admin sections of Settings; absent, their routes answer 404. */
  readonly admin?: AdminService;
  /** The drafts of tracks; absent, their routes answer 404. */
  readonly drafts?: DraftsService;
  /** The environments; absent, their routes answer 404. */
  readonly environments?: EnvironmentsService;
  /** What the ids of push notifications stand for; absent, their route answers 404. */
  readonly pushes?: Pick<PushQueueStore, "items">;
  /** Sign-in devices and sessions. */
  readonly identity: IdentityStore;
  /** Takes the codes `klyro identity code` makes. */
  readonly identityCodes: Pick<EnrollmentStore, "take">;
  /** Whether the page needs sign-in. Required, as the two above: missing wiring must not leave the page open. */
  readonly signInConfig: SignInConfig;
  /** The streams and terminals open on both pages, which end with their session. One for both listeners. */
  readonly openSessions: OpenSessions;
  /** The MCP endpoint's services and counts, one for the localhost and Tailscale listeners; absent, `/mcp` answers 404. */
  readonly mcp?: McpHttp;
  /** Who made each change on the page, one for both listeners; absent, no line is written and the Activity tab's route answers 404. */
  readonly activity?: Pick<ActivityLog, "append" | "read">;
  /** The SBOMs of the default branches, one for both listeners; absent, their routes answer 404. */
  readonly sboms?: Pick<SbomPages, "list" | "document">;
  /** Where the server reports what it could not do after a change succeeded; absent, standard error. */
  readonly log?: (line: string) => void;
  /** 0 picks a free port (tests). */
  readonly port: number;
  /** The built web app; tests pass their own. */
  readonly uiDir?: string;
}

export interface RunningInboxServer {
  readonly port: number;
  readonly url: string;
  /** Makes the handlers of the local-only routes for a Tailscale listener while `remote.full` is on (fullRemoteHandlers), with that listener's own signer and sign-in page. */
  readonly fullRemote: (remote: Signer, page: SignInPage) => Handlers;
  /** The config keys `POST /admin/config` takes, for the Tailscale listener's challenges. */
  readonly listedConfig: () => Promise<Pick<ConfigView, "fields">>;
  close(): Promise<void>;
}

/**
 * Serves the inbox page and its JSON API on the loopback addresses only,
 * never on a LAN or public address. The page is always used as
 * http://localhost:<port>, the origin passkeys are bound to.
 */
export async function startInboxServer(deps: InboxServerDeps): Promise<RunningInboxServer> {
  let port = deps.port;
  let signer: Signer | undefined;
  let authServer: AuthorizationServer | undefined;
  let mcpEndpoint: McpEndpoint | undefined;
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    if (signer === undefined || authServer === undefined || mcpEndpoint === undefined) return send(res, 503, { error: "starting" });
    handle(req, res, { ...deps, port, signer, page: localPage({ ...deps, port }), authServer, mcpEndpoint }).catch((error: unknown) => {
      if (!res.headersSent) send(res, 500, { error: (error as Error).message });
    });
  };
  // A WebSocket upgrade is only ever a terminal's; terminal.ts checks the rest.
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (deps.terminal === undefined) return refuseUpgrade(socket, 404, "not found");
    deps.terminal.upgrade(req, socket, head, port).catch(() => socket.destroy());
  };
  const v4 = createServer(handler);
  v4.on("upgrade", upgrade);
  await listen(v4, port, "127.0.0.1");
  port = (v4.address() as { port: number }).port;
  // Browsers may reach "localhost" over IPv6 first; a machine without it just uses IPv4.
  const v6 = createServer(handler);
  v6.on("upgrade", upgrade);
  const hasV6 = await listen(v6, port, "::1").then(
    () => true,
    async (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT") return false;
      // Someone else on [::1]:port would get the browser's "localhost" requests, and the owner's passkey prompts.
      await close(v4);
      throw new Error(`cannot serve on [::1]:${port}: ${error.message}`);
    },
  );
  // Not awaited: the sign-in routes wait for it, and no other.
  deps.signIns?.begin();
  const local = new Signer({ passkeys: deps.passkeys, clock: deps.clock, origin: `http://localhost:${port}` });
  const page = localPage({ ...deps, port });
  signer = local;
  authServer = new AuthorizationServer(deps, local, page);
  mcpEndpoint = new McpEndpoint(deps, page);
  // Passkeys registered before owner rulings used them get their public copies here; a stale or orphan copy is fixed.
  await syncOwnerKeys(deps);
  return {
    port,
    url: `http://localhost:${port}/inbox`,
    fullRemote: (remote, page) => fullRemoteHandlers({ ...deps, port, signer: local, page }, remote),
    listedConfig: async () => {
      if (deps.admin === undefined) throw new HttpError(404, "not found");
      return deps.admin.config(false);
    },
    close: async () => {
      deps.terminal?.close();
      await deps.signIns?.close();
      await close(v4);
      if (hasV6) await close(v6);
    },
  };
}

export function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

/**
 * Brings `memory/owner-key.json` in line with `passkey.json`, and
 * `memory/remote-owner-keys.json` with `remote-keys.json`, and logs one line
 * for each it changed. A failure is logged, not thrown, and does not stop the
 * other: owner rulings then verify against whatever keys recall can read.
 */
async function syncOwnerKeys(deps: Pick<InboxServerDeps, "passkeys" | "inbox" | "log">): Promise<void> {
  const log = deps.log ?? toStandardError;
  const sync = async (what: string, run: () => Promise<string | undefined>) => {
    try {
      const line = await run();
      if (line !== undefined) log(line);
    } catch (error) {
      log(`${what} could not be checked: ${(error as Error).message}`);
    }
  };
  await sync("The owner's public key copy", () => deps.passkeys.syncOwnerKey());
  await sync("The public copy of the devices' keys", async () => deps.inbox.remoteKeys?.syncOwnerKeys());
}

export interface Handling extends InboxServerDeps {
  readonly signer: Signer;
  /** The sign-in page of the listener these handlers answer on: the list of devices knows by it the one that asks. */
  readonly page: SignInPage;
}

interface LocalHandling extends Handling {
  /** This page's OAuth endpoints and routes. One for the server's life: it holds the codes. */
  readonly authServer: AuthorizationServer;
  readonly mcpEndpoint: McpEndpoint;
}

/** Sign-in on the localhost page: its passkey is the local one, and its sessions are bound to no address. */
function localPage(deps: Pick<Handling, "port" | "passkeys">): SignInPage {
  const host = `localhost:${deps.port}`;
  return {
    origin: `http://${host}`,
    // Passkeys, and so sessions, belong to the name "localhost": a request to 127.0.0.1 or [::1] is never signed in.
    onHost: (req) => (req.headers.host ?? "").toLowerCase() === host,
    peer: () => undefined,
    kind: "local-browser",
    passkey: async (credentialId) => {
      const record = await deps.passkeys.read();
      return record?.id === credentialId ? { publicKey: record.publicKey, label: "localhost browser" } : undefined;
    },
    recovery: SIGN_IN_RECOVERY,
  };
}

async function handle(req: IncomingMessage, res: ServerResponse, deps: LocalHandling): Promise<void> {
  const { port } = deps;
  // A page on another site that resolves its own name to 127.0.0.1 (DNS rebinding) sends its own Host: refused.
  const host = (req.headers.host ?? "").toLowerCase();
  const localhost = `localhost:${port}`;
  if (host !== localhost && host !== `127.0.0.1:${port}` && host !== `[::1]:${port}`) {
    return send(res, 421, { error: "this server answers only as localhost" });
  }
  const url = new URL(req.url ?? "/", `http://${localhost}`);
  const method = req.method ?? "GET";

  // Before the pages and the API: an OAuth client sends no X-Klyro and has no session.
  if (await deps.authServer.handle(req, res, url.pathname)) return;
  if (await deps.mcpEndpoint.handle(req, res)) return;
  if (method === "GET" && apiPath(url.pathname) === undefined) {
    const moved = movedPage(url.pathname, url.search);
    // Passkeys are bound to the name "localhost", never to an address.
    if (host !== localhost) return redirect(res, `http://${localhost}${moved ?? `${url.pathname}${url.search}`}`);
    if (moved !== undefined) return redirect(res, moved);
    // Without a runtime it is the Inbox (`viewFor` in web/src/App.tsx), which needs no terminal's policy.
    if (url.pathname === "/runtime-sign-in" && !url.searchParams.get("runtime")) return redirect(res, "/inbox");
    return serveApp(res, url.pathname, deps.uiDir ?? DEFAULT_UI_DIR, APP_ROUTES, pagePolicy(url.pathname));
  }

  // The API is for the page only: same origin, and a header a plain form or link cannot send.
  if (req.headers["x-klyro"] !== "1") return send(res, 403, { error: "missing X-Klyro header" });
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${localhost}`) return send(res, 403, { error: "requests from other pages are refused" });
  if ((await signInNeeded(deps)) && !openRoute(method, url.pathname) && !(await signedIn(req, deps, deps.page))) return send(res, 401, { error: "sign in first" });
  try {
    return await dispatch(req, res, url, { ...localhostHandlers(deps), ...deps.authServer.handlers() }, "local", recordingOf(deps, deps.page));
  } catch (error) {
    if (error instanceof EnrollmentError) return send(res, 403, { error: error.message });
    throw error;
  }
}

/** What a push's id stands for, for both pages. Neither answer says more than its fixed text. */
export async function pushItems({ pushes, clock }: Pick<InboxServerDeps, "pushes" | "clock">, id = ""): Promise<PushItems> {
  const found = await pushes?.items(id, clock.now()).catch(() => {
    throw new HttpError(500, "what this push notification stands for could not be read; the Inbox shows what waits for you");
  });
  if (found === undefined) throw new HttpError(404, "no push notification of the last 7 days has this id");
  return found;
}

/** How the mobile app's access token let a request in. */
export interface AppEntry {
  readonly caller: AppCaller;
  /** Makes the same checks once more: the caller, or the `HttpError` of what no longer holds. */
  readonly again: () => Promise<AppCaller>;
}

/** What `dispatch` records a listener's changes with. */
export function recordingOf(deps: Pick<InboxServerDeps, "identity" | "signInConfig" | "log"> & { readonly activity?: InboxServerDeps["activity"] | undefined }, page: SignInPage): Recording {
  return { log: deps.activity, page, identity: deps.identity, signInConfig: deps.signInConfig, report: deps.log ?? toStandardError };
}

/**
 * Runs one API request through the route table: the route's method, its
 * Origin and JSON rules for a POST, its body schema, then its handler.
 * Both servers use it, with their own handlers. A remote side refuses the
 * routes it does not serve (servesRoute) before anything else. It is the one
 * place that writes the web app's lines in the activity log (`recorded` in
 * activity.ts); those of terminal commands are written in terminal-activity.ts.
 * `entry` is there only for a request the mobile app's access token let in.
 */
export async function dispatch(req: IncomingMessage, res: ServerResponse, url: URL, handlers: Handlers, side: ServerSide, recording: Recording, entry?: AppEntry): Promise<void> {
  const method = req.method ?? "GET";
  const path = apiPath(url.pathname);
  const match = path === undefined ? ({ status: 404 } as const) : matchRoute(method, path);
  const handler = match.route !== undefined ? handlers[match.route.id] : undefined;
  if (side !== "local" && match.route !== undefined && !servesRoute(side, match.route)) return send(res, 403, { error: "not served over Tailscale; use the localhost page on Klyro's machine" });
  if (match.route === undefined || handler === undefined) {
    return send(res, match.route === undefined && match.status === 405 ? 405 : 404, { error: match.route === undefined && match.status === 405 ? "method not allowed" : "not found" });
  }
  const route = match.route;
  try {
    let body: unknown;
    let app = entry?.caller;
    if (route.method === "POST") {
      // The app is no page and has no Origin; its token, which no browser sends by itself, stands in for it.
      if (entry === undefined && req.headers.origin === undefined) return send(res, 403, { error: "missing Origin" });
      if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: "send JSON" });
      body = parse(route.body as z.ZodType, await readJson(req), route.bodyRefusal);
      // The body can take long: asked again, and before a line is written for a request this stops.
      if (entry !== undefined) app = await entry.again();
    }
    const context: RouteContext = { req, res, params: match.params, query: url.searchParams, body, ...(app !== undefined ? { app } : {}) };
    // An error answered with a status below 500 is a refusal: nothing was changed.
    const result = await recorded(recording, route.id, context, () => handler(context), (error) => (errorAnswer(error)?.status ?? 500) < 500);
    if (result === STREAMED) return;
    return send(res, route.status ?? 200, result);
  } catch (error) {
    const answer = errorAnswer(error);
    if (answer === undefined) throw error;
    return send(res, answer.status, { error: side !== "local" ? withoutPaths(answer.message) : answer.message });
  }
}

/**
 * How `dispatch` answers an error it knows; any other is the listener's to
 * answer. A status below 500 is a refusal, for the activity log's lines of
 * terminal commands too (terminal-activity.ts).
 */
export function errorAnswer(error: unknown): { readonly status: number; readonly message: string } | undefined {
  if (error instanceof HttpError) return { status: error.status, message: error.message };
  // Before Refusal, whose subclass it is: the change was made, so the activity log keeps it.
  if (error instanceof IncompleteChange) return { status: 500, message: error.message };
  if (error instanceof DraftNotFoundError || error instanceof DraftIdError) return { status: 404, message: error.message };
  // Before SignatureError, whose subclass it is: no signature was wrong, and the owner has something to do first.
  if (error instanceof PasskeyMissingError || error instanceof DraftError) return { status: 409, message: error.message };
  if (error instanceof SignatureError) return { status: 403, message: error.message };
  if (error instanceof DecisionError || error instanceof UpdateRefused || error instanceof Refusal) return { status: 409, message: error.message };
  if (error instanceof InvalidRequest) return { status: 400, message: error.message };
  // No refusal: the change was made, or may have been, and the environments' service has logged why.
  if (error instanceof ReadAfterChangeError || error instanceof ValueUnclearError) return { status: 500, message: error.message };
  if (error instanceof ConfigError || error instanceof RegistryError || error instanceof TicketRefError || error instanceof ChangeRefError || error instanceof RoleError) {
    return { status: 400, message: error.message.replace(/^[^:]*config: /, "") };
  }
  return undefined;
}

/** A WebAuthn assertion as the request bodies' schemas give it. */
type Assertion = Readonly<Record<string, unknown>>;

/**
 * How the localhost handlers check and record a change: on the localhost
 * page (localMode), or over Tailscale with `remote.full` on (remoteMode).
 */
interface HandlerMode {
  /** Who the settings log records. */
  readonly by: ChangeSource;
  /** Checks, once a passkey is registered, that an assertion signs exactly the action. */
  readonly signed: SignedCheck;
  /** Refuses an action this page never does, before anything it names is looked at. */
  readonly offered: (action: SignedAction, what: string) => Promise<void>;
  /** The same for a change of a role's prompt additions. */
  readonly promptSigned: (role: string, text: string, assertion: Assertion | undefined) => Promise<void>;
  /** Signs owner rulings with this page's own passkeys. */
  readonly rulings: RulingSigner;
  /** This page's own signer, for a draft's approval: the Tailscale page's refuses every one. */
  readonly draftSigner: Signer;
}

/** The localhost page: signed with the local passkey once one is registered. */
function localMode(deps: Handling): HandlerMode {
  return {
    by: "page",
    rulings: deps.signer,
    draftSigner: deps.signer,
    offered: async () => {},
    signed: async (action, assertion, what) => {
      if (!(await deps.signer.registered())) return false;
      if (assertion === undefined) throw new SignatureError(`${what} needs your passkey`);
      await deps.signer.verifyAction(action, assertionOf(assertion));
      return true;
    },
    promptSigned: async (role, text, assertion) => {
      if (!(await deps.signer.registered())) return;
      if (assertion === undefined) throw new SignatureError("changing a role's prompt needs your passkey");
      await deps.signer.verifyPrompt(role, text, assertionOf(assertion));
    },
  };
}

/** The admin actions a phone may sign: each only takes access away or stops something, but for `settle-notice`, which takes none away and gives none either. */
const PHONE_ACTIONS: ReadonlySet<string> = new Set(["remote-off", "remote-key-remove", "uninstall", "device-revoke", "client-revoke", "settle-notice", "sign-out-everywhere"]);

/** Whether an action is made only on the localhost page once the Mac has a passkey, whatever signs it (SPEC "Remote signing"). */
function staysOnMac(action: SignedAction): boolean {
  if (action.kind === "admin") return !PHONE_ACTIONS.has(action.action.id);
  return action.kind === "settings" && action.change.kind === "config" && configStaysOnMac(String(action.change.key));
}

/**
 * What a phone's change and its challenge both need: that it may be made from
 * a phone, and that the page has a passkey of its own to sign it with.
 */
export async function phoneMaySign(remote: Signer, action: SignedAction, what: string): Promise<void> {
  if (staysOnMac(action)) throw new SignatureError(`${what} is done only on the localhost page on Klyro's machine`);
  if (!(await remote.registered())) {
    throw new SignatureError(needsEnrolledPasskey(what));
  }
}

/**
 * Over Tailscale with `remote.full` on (SPEC "Remote signing"): with no
 * passkey on the Mac nothing is needed, as on the localhost page. Once it has
 * one, what it guards there is signed here with a passkey of the Tailscale
 * page, checked by that listener's own signer (`remote`); the local signer
 * only says whether the Mac has a passkey. A change that stays on the Mac is
 * refused before the assertion is read, so it uses up no challenge.
 */
function remoteMode(deps: Handling, remote: Signer): HandlerMode {
  const signed: SignedCheck = async (action, assertion, what) => {
    if (!(await deps.signer.registered())) return false;
    await phoneMaySign(remote, action, what);
    if (assertion === undefined) throw new SignatureError(`over Tailscale, ${what} needs your passkey's signature`);
    await remote.verifyAction(action, assertionOf(assertion));
    return true;
  };
  return {
    by: "remote",
    signed,
    offered: (action, what) => phoneMaySign(remote, action, what),
    rulings: remoteRulings(deps.signer, remote),
    draftSigner: remote,
    promptSigned: async (role, text, assertion) => void (await signed({ kind: "prompt", role, text }, assertion, "changing a role's prompt")),
  };
}

/**
 * Owner rulings over Tailscale: signed and checked by that listener's own
 * signer (`remote`), and only while the Mac has a passkey (`mac`). Without one
 * a local process could remove the device's key unsigned, or register its own
 * key as the Mac's, and undo what the device signed.
 */
function remoteRulings(mac: Signer, remote: Signer): RulingSigner {
  return {
    rulingReady: async () => {
      const registered = await mac.registered().catch(() => {
        throw new SignatureError(RULING_PASSKEY_UNREADABLE);
      });
      if (!registered) throw new SignatureError(RULING_NEEDS_MAC_PASSKEY);
      await remote.rulingReady();
    },
    rulingOptions: (content) => remote.rulingOptions(content),
    verifyRuling: (content, assertion) => remote.verifyRuling(content, assertion),
    rulingRetireOptions: (content) => remote.rulingRetireOptions(content),
    verifyRulingRetire: (content, assertion) => remote.verifyRulingRetire(content, assertion),
  };
}

/** The route ids the Tailscale listener serves only with `remote.full` on. */
const FULL_REMOTE_IDS: readonly string[] = API_ROUTES.filter((r) => r.remote === "local-only").map((r) => r.id);

/**
 * The handlers of exactly the local-only routes, built for the Tailscale
 * listener with `remote.full` on: changes are recorded `by: "remote"`, and
 * once the Mac has a passkey, what it guards needs one signed with `remote`,
 * that listener's signer, or stays on the Mac (remoteMode). Every other route
 * keeps the Tailscale listener's own handler. `deps.page` is that listener's
 * sign-in page.
 */
export function fullRemoteHandlers(deps: Handling, remote: Signer): Handlers {
  const all = localHandlers(deps, remoteMode(deps, remote));
  return Object.fromEntries(FULL_REMOTE_IDS.map((id) => [id, all[id]]));
}

/** A shipped item's details for both listeners: 404 for a PR no registered track merged. */
export async function shippedDetails(views: Pick<WebViews, "shippedDetails">, query: URLSearchParams): Promise<ShippedDetails> {
  const details = await views.shippedDetails(query.get("pr"));
  if (details === undefined) throw new HttpError(404, "no registered track merged this pull request");
  return details;
}

/** The localhost page's own handlers, but for its OAuth routes. */
export function localhostHandlers(deps: Handling): Handlers {
  return localHandlers(deps, localMode(deps));
}

function localHandlers(deps: Handling, mode: HandlerMode): Handlers {
  const page = localPage(deps);
  const updates = deps.updates;
  const roles = deps.roles;
  const none: RouteHandler = async () => {
    throw new HttpError(404, "not found");
  };
  const signed = mode.signed;
  const handlers: Handlers = {
    getNow: async ({ query }) => deps.views.now({ refresh: query.get("refresh") === "1" }),
    getWaiting: async () => deps.views.waiting(),
    getSummary: async () => deps.views.summary(),
    getShipped: async () => deps.views.shipped(),
    getTrackNames: async () => deps.views.trackNames(),
    getShippedDetails: async ({ query }) => shippedDetails(deps.views, query),
    getSettings: async () => deps.views.settings(),
    getSettingsHelp: async () => SETTINGS_HELP,
    getUpdates: updates !== undefined ? async () => updates.view() : none,
    getDecisions: async ({ query }) => {
      const all = query.get("all") === "1";
      const decisions = await deps.inbox.store.list();
      const shown = all ? decisions.slice(-100) : decisions.filter((d) => d.status === "open" || (d.status === "answered" && d.acted === undefined));
      const views = await deps.inbox.viewsOf(shown);
      return { decisions: withDecisionSettings(withDecisionRelated(views.reverse())), passkey: await deps.signer.registered() };
    },
    getSessions: async () => {
      const { rows, ...rest } = await deps.views.sessionRows();
      return { sessions: rows, ...rest };
    },
    getEvents: async ({ req, res }) => {
      if (deps.feed === undefined) throw new HttpError(404, "not found");
      await deps.feed.serve(req, res, (end) => deps.openSessions.open(claimOf(req, page), end));
      return STREAMED;
    },
    getMeta: async () => META,
    getOpenApi: async ({ res }) => {
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
      res.end(openApiText());
      return STREAMED;
    },
    getSessionScreen: async ({ params, query }) => {
      if (deps.terminal === undefined) throw new HttpError(404, "not found");
      return deps.terminal.screen(params.name ?? "", query.get("ansi") === "1");
    },
    getSessionTerminal: async () => {
      throw new HttpError(426, "open this address as a WebSocket");
    },
    postDecisionChallenge: async ({ params, body }) => {
      const input = body as z.infer<typeof challengeBody>;
      const decision = await deps.inbox.store.get(params.id ?? "");
      return deps.signer.answerOptions(decision, input.chosen, input.note.trim());
    },
    postDecisionAnswer: async ({ params, body }) => {
      const input = body as z.infer<typeof answerBody>;
      const result = await deps.inbox.answer(
        params.id ?? "",
        { chosen: input.chosen, note: input.note, digest: input.digest, by: "page", ...(input.assertion !== undefined ? { assertion: input.assertion as never } : {}) },
        deps.signer,
      );
      deps.onAnswered?.(result.view.decision);
      return { ...result.view, told: result.told, gateSkipped: result.gateSkipped };
    },
    postDecisionBatchChallenge: async ({ body }) => {
      const input = body as z.infer<typeof batchChallengeBody>;
      return deps.signer.batchOptions(await deps.inbox.batchDecisions(input.entries), input.chosen);
    },
    postDecisionBatchAnswer: async ({ body }) => {
      const input = body as z.infer<typeof batchAnswerBody>;
      const result = await deps.inbox.answerBatch({ entries: input.entries, chosen: input.chosen, by: "page", assertion: input.assertion as never }, deps.signer);
      for (const view of result.views) deps.onAnswered?.(view.decision);
      return { decisions: result.views, told: result.told };
    },
    postSettings: async ({ body }) => {
      const { assertion, ...change } = body as z.infer<typeof settingsBody>;
      // A track switch set to a value that loosens a safety check is signed once a passkey is registered.
      if (change.kind === "switch" && switchChangeSigned(change.name, change.value)) {
        await signed({ kind: "settings", change }, assertion, `setting ${change.name} to ${change.value.trim()}`);
      }
      // The schema allows only the page's own keys, none of them signed; the same check as /admin/config stands guard should that list grow.
      if (change.kind === "config" && configChangeSigned(change.key)) await signed({ kind: "settings", change }, assertion, `changing ${change.key}`);
      const result =
        change.kind === "config"
          ? await deps.settings.setConfig(change.key, change.value, mode.by)
          : await deps.settings.setSwitch(change.track, change.name, change.value, mode.by);
      return { command: result.command, settings: await deps.views.settings() };
    },
    // Here, not in PortalActions, which does not know where a change comes from (mode.by). Unsigned, as adding and removing a track are.
    postTrackName: async ({ body }): Promise<CommandResult> => {
      const input = body as z.infer<typeof trackNameBody>;
      const { name, command } = await deps.settings.setTrackName(input.issue, input.name, mode.by);
      const track = formatTicketRef(parseTicketRef(input.issue));
      return { command, text: name !== undefined ? `${track} is now named "${name}".` : `${track} takes its name from its issue title again.` };
    },
    getRoles: roles !== undefined ? async () => roles.view() : none,
    postRoleSet:
      roles !== undefined
        ? async ({ body }) => {
            const change = body as z.infer<typeof roleSetBody>;
            const result = await deps.settings.setRole(change.role, change.key, change.value, mode.by);
            return { command: result.command, roles: await roles.view() };
          }
        : none,
    postPromptChallenge:
      roles !== undefined
        ? async ({ body }) => {
            const input = body as z.infer<typeof promptChallengeBody>;
            return deps.signer.promptOptions(input.role, checkAdditions(input.text));
          }
        : none,
    // A prompt change is signed with the passkey once one is registered: the
    // owner's additions reach every later session of that role.
    postPrompt:
      roles !== undefined
        ? async ({ body }) => {
            const input = body as z.infer<typeof promptBody>;
            const text = checkAdditions(input.text);
            await mode.promptSigned(input.role, text, input.assertion);
            const result = await deps.settings.setPrompt(input.role, text, mode.by);
            return { command: result.command, added: result.added, removed: result.removed, roles: await roles.view() };
          }
        : none,
    postUpdatesCheck: updates !== undefined ? async () => updates.check() : none,
    postUpdatesRun:
      updates !== undefined
        ? async () => {
            await updates.start();
            return updates.view();
          }
        : none,
    postReleaseNotNow: async ({ body }) => {
      if (deps.releaseNotNow === undefined) throw new HttpError(404, "not found");
      return deps.releaseNotNow((body as z.infer<typeof releaseNotNowBody>).commit);
    },
    ...actionHandlers(deps.actions, none, signed),
    postDecisionWithdraw: async ({ params, body }) => withdraw(deps.inbox, params.id ?? "", (body as z.infer<typeof withdrawBody>).reason),
    getPushItems: async ({ params }) => pushItems(deps, params.id),
    getAway: async () => {
      if (deps.away === undefined) throw new HttpError(404, "not found");
      return deps.away.view();
    },
    postAway: async ({ body }) => {
      if (deps.away === undefined) throw new HttpError(404, "not found");
      const { on } = body as z.infer<typeof awayBody>;
      return { command: actionCommand({ kind: "away", on }), away: await deps.away.set(on) };
    },
    postTicketPriority: async ({ body }) => {
      if (deps.priority === undefined) throw new HttpError(404, "not found");
      const { issue, on } = body as z.infer<typeof ticketPriorityBody>;
      return deps.priority(parseTicketRef(issue), on);
    },
    ...draftHandlers(deps.drafts, none, mode.draftSigner),
    ...signInHandlers(deps, page),
    postPasskeyOptions: async ({ req, body }) => {
      const { code } = body as z.infer<typeof passkeyOptionsBody>;
      if (!(await signInNeeded(deps))) {
        if (code !== undefined) throw new HttpError(400, "the localhost page registers its passkey without a code while sign-in is off");
        return deps.signer.registrationOptions();
      }
      needPageHost(req, page);
      // Before the code is taken: a passkey that exists, or a file that cannot be read, must not cost the owner the code.
      if (await deps.signer.registered()) throw new SignatureError(PASSKEY_REGISTERED);
      if (code === undefined) throw new HttpError(403, NEEDS_CODE);
      await deps.identityCodes.take(code);
      return deps.signer.registrationOptions({ codeTaken: true });
    },
    postPasskeyRegister: async ({ req, body }) => {
      const gated = await signInNeeded(deps);
      if (gated) needPageHost(req, page);
      // Options issued while sign-in was off took no code, so they register nothing now.
      const result = await deps.signer.register((body as z.infer<typeof registerBody>).response as never, gated ? { only: ["code", "replacement"] } : {});
      if (gated && result.codeTaken) return { registered: true, ...(await startBrowserSession(deps, page, req, await addBrowser(deps, page, result.id))) };
      if (result.replaced !== undefined) {
        // The devices the old passkey signed in follow the new one; the replacement stands if this fails.
        try {
          await deps.identity.moveCredential(result.replaced, result.id, (await deps.passkeys.read())?.publicKey);
        } catch (error) {
          // A store that does not parse, a held lock or a failed write alike: the passkey is replaced already.
          deps.log?.(`The passkey was replaced, but its sign-in devices were not moved to it: ${(error as Error).message}`);
        }
      }
      return { registered: true };
    },
    ...environmentHandlers(deps, none, strictChecks(deps.signer, mode.signed).signedStrictly),
    ...adminHandlers(deps, mode),
  };
  return handlers;
}

/**
 * The environment routes, which only the localhost page serves, with that
 * page's own signer. The service refuses to sign while no passkey is
 * registered. When the environments cannot be read after a change, the service
 * has logged the reason (`ReadAfterChangeError`) and the server only answers.
 */
function environmentHandlers({ environments, signer }: Handling, none: RouteHandler, signedStrictly: StrictCheck): Handlers {
  if (environments === undefined) return { getEnvironments: none, postEnvironmentChallenge: none, postEnvironmentSign: none, postEnvironmentChange: none, postEnvironmentValue: none };
  return {
    getEnvironments: async () => environments.view(),
    postEnvironmentChallenge: async ({ body }) => {
      const { change, version } = body as z.infer<typeof environmentChallengeBody>;
      return environments.challenge(change, version, signer);
    },
    postEnvironmentSign: async ({ body }) => {
      const { content, assertion } = body as z.infer<typeof environmentSignBody>;
      return environments.sign(content, assertion !== undefined ? assertionOf(assertion) : undefined, signer);
    },
    postEnvironmentChange: async ({ body }) => environments.change((body as z.infer<typeof environmentChangeBody>).change),
    postEnvironmentValue: async ({ body }) => {
      const { assertion, ...typed } = body as z.infer<typeof environmentValueBody>;
      const { secret: name, replace } = typed;
      return environments.storeValue(typed, (digest) => signedStrictly({ kind: "admin", action: { id: "secret-value-set", name, digest, replace } }, assertion, "storing a secret's value"));
    },
  };
}

/** The handlers of the localhost-only action routes, each calling the same service its `klyro` command does. Only approving a merge is `signed`. */
export function actionHandlers(actions: PortalActions | undefined, none: RouteHandler, signed: SignedCheck): Handlers {
  const ids = ["postTrackAdd", "postTrackRemove", "postSessionStart", "postSessionStop", "postSessionSend", "postSessionChoose", "postSessionPeek", "postTicketStatus", "postTicketClaim", "postTicketApproveMerge", "postRunner", "postClerk", "postFindingPromote", "postFindingDismiss", "postMisuseSettle"];
  if (actions === undefined) return Object.fromEntries(ids.map((id) => [id, none]));
  return {
    postTrackAdd: async ({ body }) => actions.addTrack((body as z.infer<typeof trackIssueBody>).issue),
    postTrackRemove: async ({ body }) => actions.removeTrack((body as z.infer<typeof trackIssueBody>).issue),
    postSessionStart: async ({ body }) => {
      const input = body as z.infer<typeof sessionStartBody>;
      return actions.startSession(input.role, input.issue, input.track);
    },
    postSessionStop: async ({ body }) => {
      const input = body as z.infer<typeof sessionStopBody>;
      return actions.stopSession(input.session, { keepWorktree: input.keepWorktree, force: input.force });
    },
    postSessionSend: async ({ body }) => {
      const input = body as z.infer<typeof sessionSendBody>;
      return actions.sendSession(input.session, input.text);
    },
    postSessionChoose: async ({ body }) => {
      const input = body as z.infer<typeof sessionChooseBody>;
      return actions.chooseSession(input.session, input.option);
    },
    postSessionPeek: async ({ body }) => {
      const input = body as z.infer<typeof sessionPeekBody>;
      return actions.peekSession(input.session, input.lines);
    },
    postTicketStatus: async ({ body }) => {
      const input = body as z.infer<typeof ticketStatusBody>;
      return actions.setTicketStatus(input.issue, input.status);
    },
    postTicketClaim: async ({ body }) => actions.claimTicket((body as z.infer<typeof ticketIssueBody>).issue),
    postTicketApproveMerge: async ({ body }) => {
      const { issue, assertion } = body as z.infer<typeof ticketApproveMergeBody>;
      const ref = formatTicketRef(parseTicketRef(issue));
      // Before the tracker is read or the clerk's lock is taken.
      await signed({ kind: "approve-merge", issue: ref }, assertion, "approving a merge");
      return actions.approveMerge(ref);
    },
    postRunner: async ({ body }) => actions.runRunner((body as z.infer<typeof runnerBody>).peek),
    postClerk: async ({ body }) => actions.runClerk((body as z.infer<typeof clerkBody>).dryRun),
    postFindingPromote: async ({ body }) => {
      const input = body as z.infer<typeof findingPromoteBody>;
      return actions.promoteFinding(input.id, input.track, input.others);
    },
    postFindingDismiss: async ({ body }) => {
      const input = body as z.infer<typeof findingDismissBody>;
      return actions.dismissFinding(input.id, input.reason, input.others);
    },
    postMisuseSettle: async ({ body }) => {
      const input = body as z.infer<typeof misuseSettleBody>;
      return actions.settleMisuse(input.session, input.seen);
    },
  };
}

/** The handlers of the draft routes. `signer` is the page's own. */
function draftHandlers(drafts: DraftsService | undefined, none: RouteHandler, signer: Signer): Handlers {
  if (drafts === undefined) return Object.fromEntries(API_ROUTES.filter((route) => /^\/drafts(\/|$)/.test(route.path)).map((route) => [route.id, none]));
  return {
    getDraft: async ({ params }) => drafts.view(params.id ?? ""),
    getDraftChecks: async ({ params }) => drafts.checks(params.id ?? ""),
    postDraftApproveChallenge: async ({ params, body }) => drafts.approvalOptions(params.id ?? "", (body as z.infer<typeof draftChallengeBody>).hash, signer),
    postDraftApprove: async ({ params, body }) => {
      const { assertion, ...signed } = body as z.infer<typeof draftApproveBody>;
      // The signer refuses a missing assertion as one it cannot read, after it looked for its passkey.
      return drafts.approve({ draft: params.id ?? "", ...signed }, assertionOf(assertion ?? {}), signer);
    },
    postDraftReturn: async ({ params, body }) => drafts.sendBack(params.id ?? "", body as z.infer<typeof draftReturnBody>),
    postDraftChangeSettle: async ({ params, body }) => {
      const { number } = body as z.infer<typeof draftSettleBody>;
      const settled = await drafts.settleEdit(params.id ?? "", number);
      return { command: actionCommand({ kind: "settle-section-edit", draft: settled.edit.draft, number }), text: settledText(settled) } satisfies CommandResult;
    },
  };
}

/** Why the CLI and the pages refuse to mark acted on or withdraw a trust-folder decision. */
export const TRUST_ONLY_CLERK = (id: string): string =>
  `${id} asks to trust a folder; only Klyro's clerk acts on it or closes it, so it is not marked acted on or withdrawn here`;

/**
 * Takes back an open decision, as `klyro decision withdraw` does; both servers
 * and the CLI use it. A trust-folder decision is refused: only the clerk closes one.
 * So is a standing folder-trust approval the owner answered "ask-each-time".
 */
export async function withdraw(inbox: Pick<Inbox, "store">, id: string, reason: string): Promise<{ command: string; text: string }> {
  if (isTrustDecision(await inbox.store.get(id))) throw new Refusal(TRUST_ONLY_CLERK(id));
  // The store checks under its lock that the owner did not answer "ask-each-time", so a late answer cannot slip past.
  const decision = await inbox.store.withdraw(id, reason, { keepDeclined: true });
  // The CLI refuses to withdraw these four, so the page names no command line for them.
  let command = actionCommand({ kind: "decision-withdraw", id, reason });
  if (isClerkFindingQuestion(decision)) command = "Withdraw in the Inbox (no CLI command: klyro refuses to withdraw a held-finding question)";
  if (isClerkCloseQuestion(decision)) command = "Withdraw in the Inbox (no CLI command: klyro refuses to withdraw the question to close a finished track)";
  if (isSectionQuestion(decision)) command = "Withdraw in the Inbox (no CLI command: klyro refuses to withdraw the question about a changed approved section)";
  if (isTriageQuestion(decision)) command = "Withdraw in the Inbox (no CLI command: klyro refuses to withdraw the question to merge a pull request of the triage)";
  return { command, text: `Withdrew ${id}.` };
}

/**
 * Refuses (400) a config key the config view does not list, a parent such as `sessions` included, or shows read-only.
 * `runtimes` whole is read-only there, since setting it would replace every runtime in one write.
 * `runtimes.<id>` passes for any valid id: the settings service only adds a new runtime or removes one through it.
 */
export function needListedKey(view: Pick<ConfigView, "fields">, key: string): void {
  const [group, id = "", ...rest] = key.split(".");
  if (group === "runtimes" && rest.length === 0 && RUNTIME_ID.test(id)) return;
  const field = view.fields.find((f) => f.key === key);
  if (field === undefined) throw new HttpError(400, `${key} is not a setting this page changes; pick one from the list`);
  if (field.readOnly !== undefined) throw new HttpError(400, `${key}: ${field.readOnly}`);
}

/** An approved client as the Access page shows it; none for one that waits. Field by field: the stored client holds hashes and a credential id. */
function clientRow(client: OAuthClient, phones: ReadonlyMap<string, ShownPhone>): ClientRow[] {
  const { id, name, redirectUris, approval, lastSeenAt } = client;
  if (approval === undefined) return [];
  const phone = phones.get(id);
  return [
    {
      id,
      ...(name !== undefined ? { name: safeText(name) } : {}),
      kind: clientKind(client),
      page: clientPage(client),
      redirectUris: redirectUris.map(safeText),
      scopes: approval.scopes,
      approvedAt: approval.at,
      ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
      ...(phone !== undefined ? { push: phone } : {}),
    },
  ];
}

/** Checks, once a passkey is registered, that `assertion` signs exactly `action`; with none registered, nothing is needed, and it answers that nothing was checked. */
type SignedCheck = (action: SignedAction, assertion: Assertion | undefined, what: string) => Promise<boolean>;

/** Checks that `assertion` signs exactly `action`, and refuses while no passkey is registered. */
type StrictCheck = (action: SignedAction, assertion: Assertion | undefined, what: string) => Promise<void>;

/** The checks of a key or action that weakens a safety check: it needs a passkey to exist first, since until then a local process could change it with nothing asked. */
function strictChecks(signer: Signer, signed: SignedCheck): { readonly needPasskey: (what: string) => Promise<void>; readonly signedAdmin: SignedCheck; readonly signedStrictly: StrictCheck } {
  const needPasskey = async (what: string): Promise<void> => {
    if (!(await signer.registered())) throw new Refusal(`${what} needs your passkey; register one under Passkey in Settings first`);
  };
  const signedAdmin: SignedCheck = async (action, assertion, what) => {
    await needPasskey(what);
    return signed(action, assertion, what);
  };
  return {
    needPasskey,
    signedAdmin,
    // Refused too when the passkey went after the first look, so that nothing was checked.
    signedStrictly: async (action, assertion, what) => {
      if (!(await signedAdmin(action, assertion, what))) throw new Refusal(`${what} needs your passkey, and it is gone; register one under Passkey in Settings first`);
    },
  };
}

/**
 * The admin routes: Health, Improve, Activity, SBOMs, and the config rows, the config file, Passkey
 * and Remote access of Settings. All are local-only or local-always.
 * Each change that weakens a safety check is signed once a passkey is
 * registered: with it on the localhost page, with the device's own over Tailscale.
 */
function adminHandlers(deps: Handling, mode: HandlerMode): Handlers {
  const signed = mode.signed;
  const admin = deps.admin;
  if (admin === undefined) {
    const none: RouteHandler = async () => {
      throw new HttpError(404, "not found");
    };
    return Object.fromEntries(
      ADMIN_ROUTE_IDS.map((id) => [id, none]),
    );
  }
  const localUrl = `http://localhost:${deps.port}/inbox`;
  // Tailscale, its serve config or an enrollment code refusing is the owner's to read (409); any other error stays a server error.
  const refused = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof TailscaleError || error instanceof ServeConfigError || error instanceof EnrollmentError) throw new Refusal(error.message);
      throw error;
    }
  };
  const { needPasskey, signedAdmin, signedStrictly } = strictChecks(deps.signer, signed);
  const log = deps.log ?? toStandardError;
  // Undefined when the file cannot be read or a stored client cannot be shown: the devices must stay in reach without it.
  const clientRows = async (): Promise<ClientRow[] | undefined> => {
    try {
      const all = await deps.identity.clients.list();
      const phones = await deps.identity.phones.shown(() => signInNeeded(deps), log);
      return all.flatMap((client) => clientRow(client, phones));
    } catch (error) {
      log(`the OAuth clients could not be read, so the Access page does not list them: ${(error as Error).message}`);
      return undefined;
    }
  };
  /** Undefined once the client and its signing key are gone; what remains when only the client is. */
  const revokeClient = async (id: string): Promise<string | undefined> => {
    // Only this text leaves the machine; the reason names a local path.
    const unreadable = (error: unknown): HttpError => {
      log(`the OAuth clients could not be read, so client ${id.slice(0, 8)} was not revoked: ${(error as Error).message}`);
      return new HttpError(500, "the OAuth clients could not be read, so nothing was revoked; Klyro's log has the reason");
    };
    const gone = () => new Refusal(`no approved client has the id ${id}; it may be revoked already`);
    const { clients } = deps.identity;
    let all: Awaited<ReturnType<typeof clients.list>>;
    try {
      all = await clients.list();
    } catch (error) {
      throw unreadable(error);
    }
    if (!all.some((c) => c.id === id && c.approval !== undefined)) throw gone();
    let removed: Awaited<ReturnType<typeof deps.identity.removeClient>>;
    try {
      // It reads the file again under its lock: a client that went in between matches nothing.
      removed = await deps.identity.removeClient(id);
    } catch (error) {
      if (error instanceof IdentityRemovalError) {
        log(`client ${id.slice(0, 8)} was revoked, but its signing key could not be removed: ${error.message}`);
        return keysRemain(error.failed.keys?.error, deps.identity, [id]);
      }
      // Any other error, such as a failed write, does not mean that the file could not be read.
      if (error instanceof IdentityStoreError) throw unreadable(error);
      throw error;
    }
    if ("matches" in removed) throw gone();
    return undefined;
  };
  /** Whether it changed anything; false for a notice settled before. */
  const settleNotice = async (req: IncomingMessage, notice: string): Promise<boolean> => {
    if (!(await signInNeeded(deps))) throw new Refusal("sign-in is off, so there is nothing to confirm");
    // Asked again here: the session may have ended since the request was let in.
    const caller = async () => {
      const claim = claimOf(req, deps.page);
      return claim === undefined ? undefined : (await deps.identity.live([claim]))[0]?.device;
    };
    const result = await deps.identity.notices.settle(notice, caller);
    switch (result.state) {
      case "settled":
        return result.changed;
      case "gone":
        throw new Refusal("there is no such device or client to confirm; it may be revoked already");
      case "new-device":
        throw new Refusal("this device is new itself; confirm it on Klyro's Mac or from a device you confirmed before, or first revoke the devices you no longer use in Settings > Access");
      case "no-device":
        throw new HttpError(403, "your sign-in ended, so nothing was confirmed; sign in again");
      case "clients-unreadable":
        // Only this text leaves the machine; the reason names a local path.
        log(`the OAuth clients could not be read, so ${deviceActionText({ id: "settle-notice", notice })} was not done: ${result.error.message}`);
        throw new HttpError(500, "the OAuth clients could not be read, so nothing was confirmed; Klyro's log has the reason");
    }
  };
  const deviceRows = (req: IncomingMessage) => deps.identity.deviceUse(claimOf(req, deps.page));
  const devicesView = async (req: IncomingMessage, read?: Awaited<ReturnType<typeof deviceRows>>): Promise<DevicesView> => {
    const rows = read ?? (await deviceRows(req));
    // The clients first: a key goes after its client, so a revoke between the two reads shows no key without its client.
    const clients = await clientRows();
    const keys = await signingKeyRows(deps.identity, log);
    return {
      devices: rows.map(({ device, sessions, current }) => ({ id: device.id, kind: device.kind, label: device.label, enrolledAt: device.enrolledAt, lastSeenAt: device.lastSeenAt, sessions, current, ...algorithmKind(device.alg) })),
      ...(clients !== undefined ? { clients } : {}),
      ...(keys !== undefined ? { keys } : {}),
    };
  };
  // It is done: a log that cannot be written must not read as a refusal.
  const recordDone = (page: string, what: string, command: string) =>
    deps.settings.record(mode.by, `${page}: ${what} (${command})`).catch((error: unknown) => log(`${what} is done, but settings.log has no line for it: ${(error as Error).message}`));
  /** Registers the app's signing key; each step answers before the next one looks at anything (SPEC "Native app keys"). */
  const registerKey = async (req: IncomingMessage, action: Extract<DeviceAction, { id: "device-key-add" }>, assertion: Assertion | undefined): Promise<DevicesView> => {
    const what = deviceActionText(action);
    const signs: SignedAction = { kind: "admin", action };
    // A refusal goes on as it is; anything else is the passkey's file, whose error may name its path.
    const passkeyFailed = (error: unknown): never => {
      throw errorAnswer(error) !== undefined ? error : notRegistered("Klyro's passkey file could not be read or written", error, action.client, log);
    };
    await needPasskey(what).catch(passkeyFailed);
    await mode.offered(signs, what);
    const key = await checkRegistration(deps.identity, action, log);
    // Read before the key is saved: after that, nothing the answer needs may fail.
    const devices = await deviceRows(req).catch((error: unknown) => {
      throw notRegistered("The signed-in devices could not be read", error, action.client, log);
    });
    let checked: boolean;
    try {
      checked = await signed(signs, assertion, what);
    } catch (error) {
      // The passkey went after the first look: that, and not the signature, is what to tell.
      if (error instanceof SignatureError) await needPasskey(what).catch(passkeyFailed);
      return passkeyFailed(error);
    }
    // Without a passkey the localhost page asks for no signature, and a key is never saved without one.
    if (!checked) throw new Refusal(`${what} needs your passkey, and it is gone; register one under Passkey in Settings first`);
    await saveRegistration(deps.identity, key, log);
    await recordDone("the Access page", what, "no CLI command");
    return devicesView(req, devices);
  };
  return {
    getDevices: async ({ req }) => devicesView(req),
    // Each action but device-key-add only takes access away, or confirms a new device or client, so it is signed as removing a device's passkey is.
    postDevices: async ({ req, body }) => {
      const { action, assertion } = body as z.infer<typeof devicesBody>;
      if (action.id === "device-key-add") return registerKey(req, action, assertion);
      const what = deviceActionText(action);
      await signed({ kind: "admin", action }, assertion, what);
      let remains: string | undefined;
      if (action.id === "settle-notice") {
        if (!(await settleNotice(req, action.notice))) return devicesView(req);
      } else {
        try {
          if (action.id === "sign-out-everywhere") await deps.identity.endAllSessions();
          else if (action.id === "client-revoke") remains = await revokeClient(action.client);
          else if (!(await deps.identity.revokeDevice(action.device))) throw new Refusal(`no device has the id ${action.device}; it may be revoked already`);
        } finally {
          await deps.openSessions.look();
        }
      }
      const page = action.id === "settle-notice" ? "the Inbox" : "the Access page";
      const command = action.id === "client-revoke" ? "klyro identity clients revoke" : "no CLI command";
      await recordDone(page, what, command);
      if (remains !== undefined) throw new HttpError(500, `The client was revoked and its access ended. ${remains}`);
      return devicesView(req);
    },
    getHealth: async ({ query }) => admin.health(query.get("refresh") === "1"),
    postHealthAction: async ({ body }) => {
      const { action, assertion } = body as z.infer<typeof healthActionBody>;
      // Uninstalling stops every job and this page: once a passkey exists, a local process cannot do it unasked.
      if (action === "uninstall") await signed({ kind: "admin", action: { id: "uninstall" } }, assertion, "klyro uninstall");
      const result = await admin.run(action);
      // Which changes came from a phone is the owner's to see; the localhost page logs none for this.
      if (action === "uninstall" && result.ok && mode.by === "remote") await deps.settings.record(mode.by, result.command);
      // Over Tailscale no local path leaves the machine, as for Improve.
      return mode.by === "remote" ? { ...result, lines: result.lines.map(withoutPaths) } : result;
    },
    getHealthJobs: async () => {
      const run = await admin.jobs();
      if (run === undefined) return {};
      // Over Tailscale no local path leaves the machine, as for Improve.
      return { run: mode.by === "remote" ? { ...run, command: withoutPaths(run.command), lines: run.lines.map(withoutPaths) } : run };
    },
    getImprove: async () => {
      const view = await admin.improve();
      if (mode.by !== "remote") return view;
      // Over Tailscale no local path leaves the machine, as for Memory.
      return {
        ...view,
        friction: view.friction.map((r) => ({
          ...r,
          what: withoutPaths(r.what),
          workaround: withoutPaths(r.workaround),
          cause: withoutPaths(r.cause),
          detail: withoutPaths(r.detail),
          ...(r.handled !== undefined ? { handled: { ...r.handled, detail: withoutPaths(r.handled.detail) } } : {}),
        })),
        findings: view.findings.map((f) => ({
          ...f,
          what: withoutPaths(f.what),
          tracks: f.tracks.map(withoutPaths),
          ...(f.promotion !== undefined ? { promotion: { track: withoutPaths(f.promotion.track), ...(f.promotion.issue !== undefined ? { issue: withoutPaths(f.promotion.issue) } : {}) } } : {}),
        })),
        ...(view.findingsError !== undefined ? { findingsError: withoutPaths(view.findingsError) } : {}),
        ...(view.scorecard !== undefined ? { scorecard: { ...view.scorecard, file: withoutPaths(view.scorecard.file) } } : {}),
      } satisfies ImproveView;
    },
    getActivity: async ({ query }) => {
      if (deps.activity === undefined) throw new HttpError(404, "not found");
      return activityView({ log: deps.activity, identity: deps.identity, report: deps.log ?? toStandardError }, activityFilter(query), mode.by === "remote");
    },
    getSboms: async () => {
      if (deps.sboms === undefined) throw new HttpError(404, "not found");
      return deps.sboms.list();
    },
    getSbomDocument: async ({ query }) => {
      if (deps.sboms === undefined) throw new HttpError(404, "not found");
      return deps.sboms.document(query);
    },
    getSettingsHistory: async () => {
      try {
        return await deps.settings.history(SETTINGS_HISTORY_READ);
      } catch (error) {
        // The reason names a local path, so it goes to Klyro's log only.
        (deps.log ?? toStandardError)(`The settings log could not be read: ${(error as Error).message}`);
        throw new HttpError(500, "the settings log could not be read; Klyro's log has the reason");
      }
    },
    getMemoryDigest: async () => admin.memoryDigest(),
    getMemory: async ({ query }) => {
      const repo = query.get("repo");
      const words = query.get("words");
      const view = await admin.memory({ ...(repo !== null ? { repo } : {}), ...(words !== null ? { words } : {}), all: query.get("all") === "1" });
      if (mode.by !== "remote") return view;
      // Over Tailscale no local path leaves the machine; refusals get the same from dispatch.
      return {
        ...view,
        repos: view.repos.map((r) => ("error" in r ? { ...r, error: withoutPaths(r.error) } : r)),
        ...(view.error !== undefined ? { error: withoutPaths(view.error) } : {}),
      };
    },
    postMemoryForget: async ({ body }) => {
      const { repo, id, reason, at, assertion } = body as z.infer<typeof memoryForgetBody>;
      return admin.forgetFact(repo, id, reason, { at, assertion }, mode.rulings);
    },
    postMemoryForgetChallenge: async ({ body }) => {
      const { repo, id, reason } = body as z.infer<typeof memoryForgetChallengeBody>;
      await syncOwnerKeys(deps);
      return admin.forgetChallenge(repo, id, reason, mode.rulings);
    },
    postMemoryRulingChallenge: async ({ body }) => {
      const { repo, text } = body as z.infer<typeof memoryRulingChallengeBody>;
      await syncOwnerKeys(deps);
      return admin.rulingChallenge(repo, text, mode.rulings);
    },
    postMemoryRuling: async ({ body }) => {
      const { repo, id, text, at, assertion } = body as z.infer<typeof memoryRulingBody>;
      return admin.rule({ repo, id, text, at }, assertion, mode.rulings);
    },
    getRuntimes: async ({ query }) => admin.runtimes(query.get("refresh") === "1"),
    getCodeHost: async () => admin.codeHost(),
    getConfig: async () => admin.config(await deps.signer.registered()),
    postConfig: async ({ body }) => {
      const { key, value, assertion } = body as z.infer<typeof configSetBody>;
      // Only a key the page lists: a parent such as `sessions` would replace signed keys under it in one write.
      needListedKey(await admin.config(false), key);
      // Every write is signed once a passkey exists; a key that weakens a safety check also needs one to exist.
      await (configChangeSigned(key) ? signedAdmin : signed)({ kind: "settings", change: { kind: "config", key, value } }, assertion, `changing ${key}`);
      const result = await deps.settings.setConfig(key, value, mode.by);
      return { command: result.command, config: await admin.config(await deps.signer.registered()) };
    },
    getRemote: async () => admin.remote(localUrl),
    postAdminChallenge: async ({ body }) => {
      const { action } = body as z.infer<typeof adminChallengeBody>;
      if (action.kind === "admin") return deps.signer.actionOptions({ kind: "admin", action: action.action });
      // The ref /tickets/approve-merge checks the signature against, also when the issue came as a URL.
      if (action.kind === "approve-merge") return deps.signer.actionOptions({ kind: "approve-merge", issue: formatTicketRef(parseTicketRef(action.issue)) });
      // Signed as it came: it must equal the change the config or settings route checks the assertion against.
      return deps.signer.actionOptions({ kind: "settings", change: action });
    },
    postAdminAction: async ({ body }) => {
      const { action, assertion } = body as z.infer<typeof adminActionBody>;
      const command = adminCommand(action);
      // Turning remote access on opens a way in; turning it off or removing a key only closes one.
      await (action.id === "remote-setup" ? signedAdmin : signed)({ kind: "admin", action }, assertion, command);
      let lines: string[];
      if (action.id === "remote-setup") lines = await refused(() => admin.remoteSetup(action.httpsPort));
      else if (action.id === "remote-off") lines = await refused(() => admin.remoteOff(mode.by));
      else {
        // Also when it failed: the passkey may be gone while a file beside it could not be changed.
        lines = await refused(() => admin.removeRemoteKey(action.key)).finally(() => deps.openSessions.look());
        if (mode.by === "remote") await deps.settings.record(mode.by, command);
      }
      return { command, lines, remote: await admin.remote(localUrl) };
    },
    // Sign with the current passkey, then register the new one with the options this returns.
    postPasskeyReplace: async ({ body }) => {
      const { assertion } = body as z.infer<typeof signedBody>;
      if (!(await deps.signer.registered())) throw new Refusal("no passkey is registered; register one under Passkey in Settings");
      await signed({ kind: "admin", action: { id: "passkey-replace" } }, assertion, "replacing the passkey");
      return { options: await deps.signer.replaceOptions() };
    },
    // A code lets a device sign as the owner, so it is always signed: a session that reaches this page cannot make one.
    postRemoteEnroll: async ({ body }) => {
      const { assertion } = body as z.infer<typeof signedBody>;
      await signedAdmin({ kind: "admin", action: { id: "remote-enroll" } }, assertion, "an enrollment code");
      const enrolled = await refused(() => admin.enroll());
      return { command: adminCommand({ id: "remote-enroll" }), ...enrolled, remote: await admin.remote(localUrl) };
    },
    getLinearKey: async () => admin.linearKey(),
    postLinearKey: async ({ body }) => {
      const input = body as z.infer<typeof linearKeyBody>;
      let key: string | undefined;
      if (input.action === "linear-key-set") {
        // Before the signature: a refused value uses up no challenge.
        const read = readLinearKey(input.value);
        if ("refusal" in read) throw new InvalidRequest(read.refusal);
        key = read.key;
      }
      // The digest is worked out here, from the value that is stored: a signature for one key stores no other.
      const action = key === undefined ? ({ id: "linear-key-remove" } as const) : ({ id: "linear-key-set", digest: linearKeyDigest(key) } as const);
      await signedStrictly({ kind: "admin", action }, input.assertion, "changing the Linear API key");
      const { warning } = await admin.changeLinearKey(key, mode.by);
      return { command: adminCommand(action), status: (await admin.linearKey()).status, ...(warning !== undefined ? { warning } : {}) };
    },
    getLinearTeams: async () => admin.linearTeams(),
    postLinearPlan: async ({ body }) => {
      const input = body as z.infer<typeof linearPlanBody>;
      return input.action === "linear-connect" ? admin.planLinearConnect(input.team, input.repo) : admin.planLinearDisconnect();
    },
    postLinearConnection: async ({ body }) => {
      const { action, assertion } = body as z.infer<typeof linearConnectionBody>;
      await signedStrictly({ kind: "admin", action }, assertion, action.id === "linear-connect" ? "connecting Linear" : "disconnecting Linear");
      const { warning } = await admin.saveLinearConnection(action, mode.by);
      return { command: adminCommand(action), ...(warning !== undefined ? { warning } : {}) };
    },
    postRuntimeSignIn: async ({ body }) => {
      const { signIns } = deps;
      if (signIns === undefined) throw new HttpError(404, "not found");
      await signIns.ready;
      const { assertion, ...request } = body as z.infer<typeof runtimeSignInBody>;
      const what = "signing in to an AI runtime";
      // Every refusal but the signature's own comes before it, so none uses up a challenge; and no program starts for a request with no assertion.
      await needPasskey(what);
      if (assertion === undefined) throw new SignatureError(`${what} needs your passkey`);
      const target = { kind: "runtime", id: request.runtime } as const;
      signIns.refuseOpen(target);
      const plan = await signIns.plan(request);
      const action = { id: "runtime-sign-in", ...request } as const;
      // As for the Linear key: false means that the passkey went after the first look.
      if (!(await signedAdmin({ kind: "admin", action }, assertion, what))) throw new Refusal(`${what} needs your passkey, and it is gone; register one under Passkey in Settings first`);
      return { run: signIns.keep(target, plan), command: adminCommand(action), sentence: plan.sentence };
    },
    postCodeHostSignIn: async ({ body }) => {
      const { signIns } = deps;
      if (signIns === undefined) throw new HttpError(404, "not found");
      await signIns.ready;
      const { assertion, provider } = body as z.infer<typeof codeHostSignInBody>;
      const what = "signing in to GitHub";
      // In the order of postRuntimeSignIn, for its reasons; here GitHub too is asked nothing without an assertion.
      await needPasskey(what);
      if (assertion === undefined) throw new SignatureError(`${what} needs your passkey`);
      signIns.refuseOpen(GITHUB_TARGET);
      const { signIn } = await admin.codeHost();
      const { plan, command } = githubSignInPlan(signIn);
      await signedStrictly({ kind: "admin", action: { id: "code-host-sign-in", provider } }, assertion, what);
      return { run: signIns.keep(GITHUB_TARGET, plan), command, sentence: plan.sentence };
    },
    getRuntimeSignInTerminal: async () => {
      if (deps.signIns === undefined) throw new HttpError(404, "not found");
      throw new HttpError(426, "open this address as a WebSocket");
    },
  };
}

// Fails at startup, not on a request, if the table and the handlers ever disagree.
assertHandlers(
  Object.fromEntries(API_ROUTES.filter((r) => r.remote !== "remote-only").map((r) => [r.id, async () => undefined])),
  "local",
);
void emptyBody;

/** `refusal` stands in for the schema's messages, which can repeat a part of the body. */
export function parse<T>(schema: z.ZodType<T>, body: unknown, refusal?: string): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success && refusal !== undefined) throw new HttpError(400, refusal);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return parsed.data;
}

export async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "request too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "the body is not JSON");
  }
}

/**
 * The policy of the pages that show a terminal (`pagePolicy`). The web terminal (xterm.js) sizes its cells
 * with <style> elements and colours 24-bit text with style attributes it writes
 * itself, so inline styles are allowed there; scripts still come only from this
 * origin. Every other page and answer keeps SECURITY_HEADERS.
 */
export const LOCAL_PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The policy a page is served with in place of the one in SECURITY_HEADERS: only the Sessions page and the sign-ins to a runtime and to GitHub show a terminal. */
export const pagePolicy = (path: string): string | undefined => (TERMINAL_PAGES.has(path) ? LOCAL_PAGE_CSP : undefined);

export function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/**
 * Serves the built web app: index.html for each of its routes, and the files
 * Vite wrote. File names are checked against a strict pattern, so a request
 * never reaches outside the app's folder.
 */
export async function serveApp(res: ServerResponse, path: string, uiDir: string, routes: ReadonlySet<string> = APP_ROUTES, pageCsp?: string): Promise<void> {
  let file: string;
  let type: string;
  let immutable = false;
  if (routes.has(path)) {
    file = join(uiDir, "index.html");
    type = "text/html; charset=utf-8";
  } else {
    const match = /^\/(assets\/)?([A-Za-z0-9_-][A-Za-z0-9_.-]*)$/.exec(path);
    const ext = match === null ? "" : extname(match[2] ?? "");
    const known = TYPES[ext];
    if (match === null || known === undefined) return send(res, 404, { error: "not found" });
    file = join(uiDir, match[1] ?? "", match[2] ?? "");
    type = known;
    // Vite puts a content hash in every name under assets/.
    immutable = match[1] !== undefined;
  }
  let body: Buffer;
  try {
    body = await readFile(file);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    if (type.startsWith("text/html")) {
      res.writeHead(503, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end("The Klyro web app is not built. Run ./zuke in the klyro checkout, then reload.\n");
      return;
    }
    return send(res, 404, { error: "not found" });
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    ...(pageCsp !== undefined && type.startsWith("text/html") ? { "Content-Security-Policy": pageCsp } : {}),
    "Content-Type": type,
    ...(immutable ? { "Cache-Control": "public, max-age=31536000, immutable" } : {}),
  });
  res.end(body);
}

export function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { ...SECURITY_HEADERS, Location: location });
  res.end();
}

const STATUS_TEXT: Readonly<Record<number, string>> = { 403: "Forbidden", 404: "Not Found", 421: "Misdirected Request", 503: "Service Unavailable" };

function ignoreError(): void {}

/** Keeps a connection reset from ending the process while an upgrade waits, until the WebSocket takes the socket over. Called again, it still leaves one listener. */
export function surviveReset(socket: Duplex): void {
  socket.off("error", ignoreError).on("error", ignoreError);
}

/** Answers an upgrade request with a plain HTTP error and closes the connection. */
export function refuseUpgrade(socket: Duplex, status: 403 | 404 | 421 | 503, error: string): void {
  surviveReset(socket);
  const body = JSON.stringify({ error });
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? ""}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
  socket.once("finish", () => socket.destroy());
}
