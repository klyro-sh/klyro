import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { z } from "zod";
import type { Clock } from "../clock.js";
import { appKeyOf, appMaySign } from "../decisions/device-answers.js";
import type { Inbox } from "../decisions/inbox.js";
import { isTrustDecision, type PublicDecision } from "../decisions/model.js";
import { assertionOf, type SignedAction, SignatureError, Signer } from "../decisions/passkey.js";
import { EnrollmentError, type EnrollmentStore, type RemoteKeyStore } from "../decisions/remote-keys.js";
import type { DeviceKey } from "../identity/device-keys.js";
import { serveOrigin } from "../remote/serve.js";
import { formatTicketRef, parseTicketRef } from "../refs.js";
import { checkAdditions } from "../roles.js";
import { isTailnetAddress, type Peer } from "../remote/tailscale.js";
import type { SettingsService } from "../settings.js";
import type { UpdatesService } from "../updates.js";
import type { PushQueueStore } from "../push/queue.js";
import { apiPath, type AppCaller, appScopeOf, assertHandlers, type Handlers, META, openApiText, STREAMED } from "./api.js";
import type { LiveFeed } from "./feed.js";
import { type answerBody, type batchAnswerBody, type batchChallengeBody, type challengeBody, type passkeyOptionsBody, type pushPhoneBody, type registerBody, type settingsBody, settingsChange, type signChallengeBody, type updateRunBody } from "./schemas.js";
import { type McpHttp, McpEndpoint } from "./mcp.js";
import { AuthorizationServer, checkAppRequest, loggedAddress } from "./oauth.js";
import { addBrowser, claimOf, claimWith, liveToken, openRoute, recordRegisteredBrowser, type SignInPage, signedIn, signInHandlers, signInNeeded, startBrowserSession } from "./signin.js";
import { type AppEntry, APP_ROUTES, close, DEFAULT_UI_DIR, dispatch, HttpError, type InboxServerDeps, listen, needListedKey, pagePolicy, parse, phoneMaySign, pushItems, recordingOf, redirect, refuseUpgrade, SECURITY_HEADERS, send, serveApp, shippedDetails, surviveReset, withdraw } from "./server.js";
import { LOCAL_ONLY_PAGES } from "./shared-local-pages.js";
import { movedPage } from "./pages.js";
import { toStandardError } from "../stderr.js";
import type { SessionTerminals } from "./terminal.js";
import type { awayBody, ticketPriorityBody, withdrawBody } from "./schemas-actions.js";
import type { AwayControl, TicketPriority } from "./actions.js";
import type { AppScope } from "./shared.js";
import { adminCommand, type ConfigView, deviceActionText, REMOTE_SIGN_IN_RECOVERY } from "./shared-admin.js";
import { actionCommand } from "./shared-actions.js";
import { SETTINGS_HELP } from "./shared-settings-help.js";
import { withDecisionRelated, withDecisionSettings, type WebViews } from "./views.js";

/** What a challenge is for, in a refusal's text. */
function signedWhat(action: SignedAction): string {
  switch (action.kind) {
    case "settings":
      return action.change.kind === "config" ? `changing ${String(action.change.key)}` : "a settings change";
    case "update":
      return "an update";
    case "away":
      return "turning away mode on or off";
    case "ticket-priority":
      return "changing a ticket's priority";
    case "approve-merge":
      return "approving a merge";
    case "prompt":
      return "changing a role's prompt";
    case "admin":
      if (action.action.id === "device-revoke" || action.action.id === "client-revoke" || action.action.id === "device-key-add" || action.action.id === "settle-notice" || action.action.id === "sign-out-everywhere") return deviceActionText(action.action);
      if (action.action.id === "code-host-sign-in") return "signing in to GitHub";
      return action.action.id === "passkey-replace" ? "replacing the passkey" : adminCommand(action.action);
  }
}

/** The only pages of the React app served over Tailscale with `remote.full` off. */
export const REMOTE_ROUTES: ReadonlySet<string> = new Set(["/inbox", "/sessions", "/more", "/oauth/authorize"]);
/** Its pages with `remote.full` on. */
export const FULL_ROUTES: ReadonlySet<string> = new Set([...APP_ROUTES].filter((path) => !LOCAL_ONLY_PAGES.has(path)));
const ALLOW_TTL_MS = 30_000;
const REFUSED = "this device is not let in: only the owner's Tailscale login, on an untagged device";
const MAX_WHOIS = 4;

export interface RemoteServerDeps {
  readonly inbox: Inbox;
  /** Called with each answer recorded on the page, after it is saved. */
  readonly onAnswered?: (decision: PublicDecision) => void;
  readonly views: Pick<WebViews, "now" | "waiting" | "summary" | "shipped" | "shippedDetails" | "trackNames" | "settings" | "sessionRows">;
  readonly settings: Pick<SettingsService, "setConfig" | "setSwitch">;
  /** The Updates view; absent, its routes answer 404. */
  readonly updates?: Pick<UpdatesService, "view" | "start">;
  /** What the ids of push notifications stand for; absent, their route answers 404. */
  readonly pushes?: Pick<PushQueueStore, "items">;
  readonly remoteKeys: RemoteKeyStore;
  /** Takes the codes `klyro remote enroll` makes: they register a passkey here, and sign none in. */
  readonly enrollment: Pick<EnrollmentStore, "take">;
  /** Sign-in devices and sessions, the localhost page's too. */
  readonly identity: InboxServerDeps["identity"];
  /** Takes the codes `klyro identity code` makes: they sign in a passkey with no device record, and register none here. */
  readonly identityCodes: InboxServerDeps["identityCodes"];
  /** Whether this page needs sign-in. Required, as the two above: missing wiring must not leave the page open. */
  readonly signInConfig: InboxServerDeps["signInConfig"];
  /** The streams and terminals open on both pages, the localhost page's too. */
  readonly openSessions: InboxServerDeps["openSessions"];
  /** The MCP endpoint's services and counts, one for the localhost and Tailscale listeners; absent, `/mcp` answers 404. */
  readonly mcp?: McpHttp;
  readonly feed?: LiveFeed;
  /** Sessions' screens, read-only; with `full`, also the terminal's WebSocket, after this listener's own checks. */
  readonly terminal?: Pick<SessionTerminals, "screen" | "attach">;
  /**
   * Makes the inbox server's handlers of the local-only routes (its
   * `fullRemote`) with this listener's signer and sign-in page, present only while
   * `remote.full` is on: the listener then serves every route but the
   * local-always ones, the whole app, and the terminal's WebSocket.
   */
  readonly full?: (signer: Signer, page: SignInPage) => Handlers;
  /** The inbox server's `listedConfig`: with `full`, a config key gets a challenge only from this list. Absent, it gets none. */
  readonly listedConfig?: () => Promise<Pick<ConfigView, "fields">>;
  /** Away mode; absent, its routes answer 404. */
  readonly away?: AwayControl;
  /** Sets a ticket's priority, the one ticket action served here without `full`; absent, its route answers 404. */
  readonly priority?: TicketPriority;
  readonly clock: Clock;
  /** The loopback port tailscale serve proxies to (`remote.port`); 0 picks one (tests). */
  readonly port: number;
  /** This machine's MagicDNS name, the page's host and the passkeys' relying party. */
  readonly host: string;
  /** The HTTPS port tailscale serve listens on. */
  readonly httpsPort: number;
  /** The one Tailscale login let in. */
  readonly login: string;
  readonly whois: (ip: string) => Promise<Peer>;
  /** Tests stand in for the tailnet range check. */
  readonly isTailnet?: (ip: string) => boolean;
  readonly uiDir?: string;
  /** Who made each change on the page, the localhost page's too; absent, no line is written. */
  readonly activity?: InboxServerDeps["activity"];
  /** Where failures are written on Klyro's machine. */
  readonly log?: (line: string) => void;
}

export interface RunningRemoteServer {
  readonly port: number;
  /** The address it listens on: always 127.0.0.1, behind tailscale serve. */
  readonly address: string;
  /** The page as a phone opens it: https://<machine>.ts.net[:port]/inbox. */
  readonly url: string;
  close(): Promise<void>;
}

/**
 * Klyro for the owner's other devices, behind `tailscale serve` (SPEC
 * "Remote access"). It listens on 127.0.0.1 only; tailscale serve gives it
 * HTTPS on this machine's ts.net name and tells it who connected:
 * `X-Forwarded-For` (the device's tailnet address) and `Tailscale-User-Login`
 * (headers tailscaled sets itself, removing any the device sent). Each
 * request must come from a tailnet address whose `tailscale whois` login is
 * the one recorded at setup, on a device with no tags, with that login in
 * the header, and name this machine in its Host header. API calls need the
 * `X-Klyro` header; POSTs need the page's own https Origin. While
 * `identity.signIn` is on, every request but the page's files and the open
 * routes also needs a live session of this page, from the address it was
 * issued to (SPEC "Identity"); a signature never stands in for it. On the API
 * routes that declare an `appScope` the mobile app's access token does, and it
 * needs no Origin there; those that answer decisions also need the app's signing key.
 *
 * What each API route does here is API_ROUTES' `remote` policy: reads are
 * served, settings changes and updates need a remote passkey's signature
 * over exactly that action, as do, with `remote.full` on, the changes the
 * local passkey guards on the Mac (remoteMode in server.ts), and an answer that needs a signature is signed
 * with a passkey registered on this origin, or by the app with its own key.
 */
export async function startRemoteServer(deps: RemoteServerDeps): Promise<RunningRemoteServer> {
  const origin = serveOrigin(deps.host, deps.httpsPort);
  const { clients, appKeys } = deps.identity;
  const signer = new Signer({ clock: deps.clock, origin, remoteKeys: deps.remoteKeys, passkeys: deps.inbox.passkeys, clients, appKeys });
  const page = remotePage(deps, origin);
  const opened = deps.full?.(signer, page);
  const full = opened !== undefined;
  const side = full ? "remote-full" : "remote";
  const authServer = new AuthorizationServer(deps, signer, page);
  const mcpEndpoint = new McpEndpoint(deps, page);
  const handlers = { ...remoteHandlers(deps, signer, opened, page), ...authServer.handlers(), ...opened };
  assertHandlers(handlers, side);
  const allowed = new Map<string, number>();
  // One whois per device at a time: requests that arrive together share it.
  const asking = new Map<string, Promise<string | undefined>>();

  const ask = async (ip: string): Promise<string | undefined> => {
    try {
      const peer = await deps.whois(ip);
      // One answer for every refusal, so it says nothing about other devices or logins.
      if (peer.tagged || peer.login.toLowerCase() !== deps.login.toLowerCase()) return REFUSED;
      allowed.set(ip, deps.clock.now() + ALLOW_TTL_MS);
      return undefined;
    } catch {
      return REFUSED;
    }
  };

  const admit = async (req: IncomingMessage): Promise<string | undefined> => {
    // Only tailscale serve on this machine connects here; it names the device.
    const ip = lastForwarded(req.headers["x-forwarded-for"]);
    if (ip === undefined || !(deps.isTailnet ?? isTailnetAddress)(ip)) return REFUSED;
    const login = req.headers["tailscale-user-login"];
    if (typeof login !== "string" || login.toLowerCase() !== deps.login.toLowerCase()) return REFUSED;
    const until = allowed.get(ip);
    if (until !== undefined && until > deps.clock.now()) return undefined;
    const running = asking.get(ip);
    if (running !== undefined) return running;
    if (asking.size >= MAX_WHOIS) return "busy; try again";
    const answer = ask(ip).finally(() => asking.delete(ip));
    asking.set(ip, answer);
    return answer;
  };

  const hosts = new Set([deps.httpsPort === 443 ? deps.host : `${deps.host}:${deps.httpsPort}`, `${deps.host}:${deps.httpsPort}`].map((h) => h.toLowerCase()));
  const server: Server = createServer((req, res) => {
    handle(req, res, { deps, admit, hosts, origin, handlers, side, page, authServer, mcpEndpoint }).catch((error: unknown) => {
      // The details stay in Klyro's log, but for the address's query; the other device hears only that it failed.
      deps.log?.(`remote request ${req.method ?? "?"} ${loggedAddress(req.url)} failed: ${(error as Error).message}`);
      if (!res.headersSent) send(res, 500, { error: "something went wrong on Klyro's machine; its inbox log has the details" });
    });
  });
  // Remote terminal sockets: closing this listener ends each, and leaves the localhost page's terminals open.
  const terminals = new Set<Duplex>();
  let closed = false;
  const upgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    surviveReset(socket);
    // Kept from the start, so an upgrade still waiting on whois when the listener closes is ended too.
    terminals.add(socket);
    socket.once("close", () => terminals.delete(socket));
    const refused = await gate(req, { admit, hosts });
    if (closed) {
      socket.destroy();
      return;
    }
    if (refused !== undefined) return refuseUpgrade(socket, refused.status, refused.error);
    if (req.headers.origin !== origin) return refuseUpgrade(socket, 403, "a terminal opens only from Klyro's own page");
    if (deps.terminal === undefined) return refuseUpgrade(socket, 404, "not found");
    const gated = await signInNeeded(deps);
    await deps.terminal.attach(req, socket, head, origin, {
      gate: gated ? (token) => liveToken(token, req, deps, page) : undefined,
      claim: (token) => claimWith(token, req, page),
    });
  };
  if (full) {
    // The same checks as every request, then the ts.net page's own Origin (a browser cannot send X-Klyro on a WebSocket).
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      upgrade(req, socket, head).catch((error: unknown) => {
        // The details stay in Klyro's log, as for a failed request.
        deps.log?.(`remote terminal ${loggedAddress(req.url)} failed: ${(error as Error).message}`);
        socket.destroy();
      });
    });
  } else {
    // No WebSocket over Tailscale without remote.full: typing into a session is for the localhost page only.
    server.on("upgrade", (_req, socket) => refuseUpgrade(socket, 403, "not served over Tailscale; use the localhost page on Klyro's machine"));
  }
  await listen(server, deps.port, "127.0.0.1");
  const { port, address } = server.address() as { port: number; address: string };
  return {
    port,
    address,
    url: `${origin}/inbox`,
    close: async () => {
      closed = true;
      for (const socket of terminals) socket.destroy();
      terminals.clear();
      await close(server);
    },
  };
}

/**
 * Who may reach this listener, checked for every request and WebSocket
 * upgrade: the connection is tailscale serve's on the loopback, the device is
 * the owner's (admit), and the Host names this machine. Undefined when let in.
 */
async function gate(
  req: IncomingMessage,
  h: { readonly admit: (req: IncomingMessage) => Promise<string | undefined>; readonly hosts: ReadonlySet<string> },
): Promise<{ status: 403 | 421; error: string } | undefined> {
  const local = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  if (local !== "127.0.0.1") return { status: 403, error: "only tailscale serve on this machine connects here" };
  const refused = await h.admit(req);
  if (refused !== undefined) return { status: 403, error: refused };
  const host = (req.headers.host ?? "").toLowerCase();
  // tailscaled keeps the device's Host. Should a version send its backend address instead, only that exact
  // address counts, with the name in X-Forwarded-Host: a page that rebinds its own name to 127.0.0.1 sends
  // its own name as Host and is refused.
  const forwardedHost = typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"].toLowerCase() : "";
  const backendHost = `127.0.0.1:${req.socket.localPort ?? 0}`;
  if (!h.hosts.has(host) && !(host === backendHost && h.hosts.has(forwardedHost))) {
    return { status: 421, error: "this server answers only as this machine's Tailscale name" };
  }
  return undefined;
}

/** The device's address: tailscale serve sets X-Forwarded-For; anything a device sent before it comes first. */
function lastForwarded(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[header.length - 1] : header;
  const last = value?.split(",").pop()?.trim();
  return last === undefined || last === "" ? undefined : last;
}

/** Sign-in on the Tailscale page: its passkeys are the ones registered on its origin, and a session is bound to the device's tailnet address. */
function remotePage(deps: Pick<RemoteServerDeps, "remoteKeys">, origin: string): SignInPage {
  return {
    origin,
    // The listener's own check (gate) refused every other name before anything asks.
    onHost: () => true,
    // The address admit checked.
    peer: (req) => lastForwarded(req.headers["x-forwarded-for"]),
    kind: "remote-browser",
    passkey: async (credentialId) => {
      const key = (await deps.remoteKeys.forOrigin(origin)).find((k) => k.id === credentialId);
      return key === undefined ? undefined : { publicKey: key.publicKey, label: key.label };
    },
    recovery: REMOTE_SIGN_IN_RECOVERY,
  };
}

interface Handling {
  readonly deps: RemoteServerDeps;
  readonly admit: (req: IncomingMessage) => Promise<string | undefined>;
  readonly hosts: ReadonlySet<string>;
  readonly origin: string;
  readonly handlers: Handlers;
  readonly side: "remote" | "remote-full";
  readonly page: SignInPage;
  readonly authServer: AuthorizationServer;
  readonly mcpEndpoint: McpEndpoint;
}

/** The app's signing key for this page, or undefined when the client may not answer here. Throws when a file cannot be read. */
async function answerKey({ clients, appKeys }: Pick<RemoteServerDeps["identity"], "clients" | "appKeys">, client: string, origin: string): Promise<DeviceKey | undefined> {
  return (await appMaySign(clients, client, origin)) ? appKeyOf(await appKeys.list(), client, origin) : undefined;
}

/** What a client without a key is told. */
const NO_ANSWER_KEY = "the app answers decisions here only with its own signing key: register it in Settings > Access on Klyro's Mac";

/** Lets a request in by the mobile app's access token, or throws the `HttpError` that refuses it. Any other error is a file that cannot be read. */
async function admitApp(req: IncomingMessage, scope: AppScope | undefined, h: Pick<Handling, "deps" | "page">): Promise<AppCaller & { readonly lastSeenAt?: string }> {
  const app = await checkAppRequest(req, h.deps, h.page);
  if (app === undefined) throw new HttpError(401, "sign in first");
  if (scope === undefined || !app.scopes.includes(scope)) throw new HttpError(403, "the app's access token does not open this address");
  if (scope === "answer" && (await answerKey(h.deps.identity, app.id, h.page.origin)) === undefined) throw new HttpError(403, NO_ANSWER_KEY);
  return { id: app.id, scopes: app.scopes, family: app.family, ...(app.lastSeenAt !== undefined ? { lastSeenAt: app.lastSeenAt } : {}) };
}

async function handle(req: IncomingMessage, res: ServerResponse, h: Handling): Promise<void> {
  const refused = await gate(req, h);
  if (refused !== undefined) return send(res, refused.status, { error: refused.error });
  const url = new URL(req.url ?? "/", h.origin);
  const method = req.method ?? "GET";

  // Before the pages and the API: an OAuth client sends no X-Klyro and has no session.
  if (await h.authServer.handle(req, res, url.pathname)) return;
  if (await h.mcpEndpoint.handle(req, res)) return;
  if (method === "GET" && apiPath(url.pathname) === undefined) {
    const full = h.side === "remote-full";
    const moved = movedPage(url.pathname, url.search);
    // An old address leads only to a page this listener serves; any other is not found.
    if (moved !== undefined && (full || REMOTE_ROUTES.has(moved.split("?", 1)[0] ?? ""))) return redirect(res, moved);
    // With remote.full on, the whole app but its localhost-only pages, and the Sessions page's terminal policy as on the localhost page.
    if (full) return serveApp(res, url.pathname, h.deps.uiDir ?? DEFAULT_UI_DIR, FULL_ROUTES, pagePolicy(url.pathname));
    return serveApp(res, url.pathname, h.deps.uiDir ?? DEFAULT_UI_DIR, REMOTE_ROUTES);
  }
  if (req.headers["x-klyro"] !== "1") return send(res, 403, { error: "missing X-Klyro header" });
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== h.origin) return send(res, 403, { error: "requests from other pages are refused" });
  try {
    let entry: AppEntry | undefined;
    if ((await signInNeeded(h.deps)) && !openRoute(method, url.pathname) && !(await signedIn(req, h.deps, h.page))) {
      const again = () => admitApp(req, appScopeOf(method, url.pathname), h);
      const caller = await again();
      // Not waited for: it needs the store's lock, and it never throws.
      void h.deps.identity.clients.noteSeen(caller.id, caller.lastSeenAt);
      entry = { caller, again };
    }
    return await dispatch(req, res, url, h.handlers, h.side, recordingOf(h.deps, h.page), entry);
  } catch (error) {
    if (error instanceof HttpError) return send(res, error.status, { error: error.message });
    if (error instanceof EnrollmentError) return send(res, 403, { error: error.message });
    throw error;
  }
}

/**
 * The two routes of the app's phone for push notifications. The client and its
 * token family come from the access token alone; a request no app's token let
 * in is refused. Every answer is a fixed text, and no log line holds the push token.
 */
function phoneHandlers({ identity, log = toStandardError }: Pick<RemoteServerDeps, "identity" | "log">): Handlers {
  const caller = (app: AppCaller | undefined): AppCaller => {
    if (app === undefined) throw new HttpError(403, "only the Klyro app registers or removes its phone, with its own access token");
    return app;
  };
  const failed = (error: unknown): never => {
    log(`a phone for push notifications was not registered or removed: ${(error as Error).message}`);
    throw new HttpError(500, "the phone could not be saved or removed, so nothing was changed; Klyro's log has the reason");
  };
  return {
    postPushPhone: async ({ app, body }) => {
      const { id, family } = caller(app);
      if (!(await identity.phones.register({ client: id, family }, body as z.infer<typeof pushPhoneBody>).catch(failed))) {
        throw new HttpError(403, "the app's access ended, so its phone was not registered; sign in again");
      }
      return { registered: true };
    },
    postPushPhoneRemove: async ({ app }) => {
      await identity.phones.remove(caller(app).id).catch(failed);
      return { registered: false };
    },
  };
}

/** `opened`: the handlers `remote.full` adds, while it is on. */
function remoteHandlers(deps: RemoteServerDeps, signer: Signer, opened: Handlers | undefined, page: SignInPage): Handlers {
  const updates = deps.updates;
  const requireAssertion = (body: { assertion?: Record<string, unknown> | undefined }, what: string) => {
    if (body.assertion === undefined) throw new SignatureError(`over Tailscale, ${what} needs your passkey's signature`);
    return assertionOf(body.assertion);
  };
  /** Whether the app that asks could answer a decision now; a file that cannot be read hides only that. */
  const canAnswer = async (app: AppCaller): Promise<boolean> => app.scopes.includes("answer") && (await answerKey(deps.identity, app.id, page.origin).catch(() => undefined)) !== undefined;
  /** A challenge's options, for the app with what its key needs to sign them. */
  const optionsFor = async (app: AppCaller | undefined, options: object): Promise<object> => {
    if (app === undefined) return options;
    const key = await answerKey(deps.identity, app.id, page.origin);
    if (key === undefined) throw new HttpError(403, NO_ANSWER_KEY);
    return { ...options, device: { keyId: key.id, counter: key.counter } };
  };
  return {
    getNow: async ({ query }) => deps.views.now({ refresh: query.get("refresh") === "1" }),
    getWaiting: async () => deps.views.waiting(),
    getSummary: async () => deps.views.summary(),
    getShipped: async () => deps.views.shipped(),
    getTrackNames: async () => deps.views.trackNames(),
    getShippedDetails: async ({ query }) => shippedDetails(deps.views, query),
    getSettings: async () => deps.views.settings(),
    getSettingsHelp: async () => SETTINGS_HELP,
    getUpdates: async () => {
      if (updates === undefined) throw new HttpError(404, "not found");
      return updates.view();
    },
    getDecisions: async ({ query, app }) => {
      const all = query.get("all") === "1";
      const decisions = await deps.inbox.store.list();
      const shown = all ? decisions.slice(-100) : decisions.filter((d) => d.status === "open" || (d.status === "answered" && d.acted === undefined));
      const views = await deps.inbox.viewsOf(shown, "remote");
      const related = withDecisionRelated(views.reverse());
      // Without the full portal this page is served no Settings view to link to.
      return { decisions: deps.full === undefined ? related : withDecisionSettings(related), passkey: app === undefined ? await signer.registered() : await canAnswer(app), remote: true, full: deps.full !== undefined };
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
    postDecisionChallenge: async ({ params, body, app }) => {
      const input = body as z.infer<typeof challengeBody>;
      return optionsFor(app, await signer.answerOptions(await deps.inbox.store.get(params.id ?? ""), input.chosen, input.note.trim(), app?.id));
    },
    postDecisionAnswer: async ({ params, body, app }) => {
      const input = body as z.infer<typeof answerBody>;
      // An answer that needs a signature is checked against a passkey registered on this origin, or for the app against its own key.
      const result = await deps.inbox.answer(
        params.id ?? "",
        { chosen: input.chosen, note: input.note, digest: input.digest, by: "remote", ...(input.assertion !== undefined ? { assertion: input.assertion as never } : {}) },
        signer,
        app?.id,
      );
      deps.onAnswered?.(result.view.decision);
      return { ...result.view, told: result.told, gateSkipped: result.gateSkipped };
    },
    postDecisionBatchChallenge: async ({ body, app }) => {
      const input = body as z.infer<typeof batchChallengeBody>;
      return optionsFor(app, await signer.batchOptions(await deps.inbox.batchDecisions(input.entries), input.chosen, app?.id));
    },
    postDecisionBatchAnswer: async ({ body, app }) => {
      const input = body as z.infer<typeof batchAnswerBody>;
      // Signed with a passkey registered on this origin, or by the app with its own key.
      const result = await deps.inbox.answerBatch({ entries: input.entries, chosen: input.chosen, by: "remote", assertion: input.assertion as never }, signer, app?.id);
      for (const view of result.views) deps.onAnswered?.(view.decision);
      return { decisions: result.views, told: result.told };
    },
    postSettings: async ({ body }) => {
      const { assertion, ...change } = body as z.infer<typeof settingsBody>;
      await signer.verifyAction({ kind: "settings", change }, requireAssertion({ assertion }, "a settings change"));
      const result =
        change.kind === "config"
          ? await deps.settings.setConfig(change.key, change.value, "remote")
          : await deps.settings.setSwitch(change.track, change.name, change.value, "remote");
      return { command: result.command, settings: await deps.views.settings() };
    },
    postUpdatesRun: async ({ body }) => {
      if (updates === undefined) throw new HttpError(404, "not found");
      await signer.verifyAction({ kind: "update" }, requireAssertion(body as z.infer<typeof updateRunBody>, "an update"));
      await updates.start();
      return updates.view();
    },
    postDecisionWithdraw: async ({ params, body }) => {
      const id = params.id ?? "";
      // A decision whose answer needs a passkey is the owner's signed checkpoint; over Tailscale it is not withdrawn unsigned.
      const view = await deps.inbox.view(id);
      if (isTrustDecision(view.decision)) throw new HttpError(403, `${id} asks to trust a folder; no page withdraws it, only Klyro's clerk closes it`);
      if (view.needsSignature) throw new HttpError(403, `${id} needs a signed answer; withdraw it on the localhost page on Klyro's machine`);
      return withdraw(deps.inbox, id, (body as z.infer<typeof withdrawBody>).reason);
    },
    ...phoneHandlers(deps),
    getPushItems: async ({ params }) => pushItems(deps, params.id),
    getAway: async () => {
      if (deps.away === undefined) throw new HttpError(404, "not found");
      return deps.away.view();
    },
    postAway: async ({ body }) => {
      if (deps.away === undefined) throw new HttpError(404, "not found");
      const { on, assertion } = body as z.infer<typeof awayBody>;
      await signer.verifyAction({ kind: "away", on }, requireAssertion({ assertion }, "turning away mode on or off"));
      return { command: actionCommand({ kind: "away", on }), away: await deps.away.set(on) };
    },
    postTicketPriority: async ({ body }) => {
      if (deps.priority === undefined) throw new HttpError(404, "not found");
      const { issue, on, assertion } = body as z.infer<typeof ticketPriorityBody>;
      const ref = parseTicketRef(issue);
      // Before the tracker or the registry is read.
      await signer.verifyAction({ kind: "ticket-priority", issue: formatTicketRef(ref), on }, requireAssertion({ assertion }, "changing a ticket's priority"));
      return deps.priority(ref, on);
    },
    postSignChallenge: async ({ body }) => {
      let { action } = body as z.infer<typeof signChallengeBody>;
      if (opened === undefined) {
        // Only what this page signs with remote.full off: the body's schema takes more.
        if (action.kind === "admin" || action.kind === "prompt" || action.kind === "approve-merge") throw new HttpError(400, "this page signs that only with remote.full on");
        if (action.kind === "settings") parse(settingsChange, action.change);
      } else if (action.kind === "settings" && action.change.kind === "config") {
        // The list POST /admin/config checks, so a challenge is made only for a key it takes.
        if (deps.listedConfig === undefined) throw new HttpError(404, "not found");
        needListedKey(await deps.listedConfig(), action.change.key);
      }
      // The text /roles/prompt checks the signature against: line ends changed and trimmed.
      if (action.kind === "prompt") action = { ...action, text: checkAdditions(action.text) };
      // The ref /tickets/priority and /tickets/approve-merge check the signature against, also when the issue came as a URL.
      if (action.kind === "ticket-priority" || action.kind === "approve-merge") action = { ...action, issue: formatTicketRef(parseTicketRef(action.issue)) };
      await phoneMaySign(signer, action, signedWhat(action));
      return signer.actionOptions(action);
    },
    postPasskeyOptions: async ({ body }) => {
      const code = (body as z.infer<typeof passkeyOptionsBody>).code;
      if (code === undefined) throw new EnrollmentError("registering a passkey over Tailscale needs a code: generate one on Klyro's local Settings page");
      await deps.enrollment.take(code);
      return signer.registrationOptions({ codeTaken: true });
    },
    postPasskeyRegister: async ({ req, body }) => {
      const input = body as z.infer<typeof registerBody>;
      const gated = await signInNeeded(deps);
      const { id } = await signer.register(input.response as never, { only: ["code"], ...(input.label !== undefined ? { label: input.label } : {}) });
      // The code came from the Mac, so the device is recorded with sign-in on or off.
      if (gated) return { registered: true, ...(await startBrowserSession(deps, page, req, await addBrowser(deps, page, id))) };
      await recordRegisteredBrowser(deps, page, id);
      return { registered: true };
    },
    ...signInHandlers({ identity: deps.identity, identityCodes: deps.identityCodes, signInConfig: deps.signInConfig, openSessions: deps.openSessions, signer, ...(deps.log !== undefined ? { log: deps.log } : {}) }, page),
  };
}
