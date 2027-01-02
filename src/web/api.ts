import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { ACTIVITY_CLIENTS } from "../activity-log.js";
import { marksFor } from "../tracker/marks.js";
import { KLYRO_VERSION } from "../version.js";
import {
  answerBody,
  answerChallengeSchema,
  answeredSchema,
  batchAnswerBody,
  batchAnsweredSchema,
  batchChallengeBody,
  challengeBody,
  decisionsSchema,
  emptyBody,
  errorSchema,
  feedEventSchema,
  identitySchema,
  metaSchema,
  nowSchema,
  oauthAnswerBody,
  oauthQueryBody,
  oauthRedirectSchema,
  oauthRequestSchema,
  passkeyOptionsBody,
  pushPhoneBody,
  pushItemsSchema,
  pushPhoneResult,
  promptBody,
  promptChallengeBody,
  promptResult,
  registerBody,
  releaseNotNowBody,
  releaseNotNowSchema,
  registeredSchema,
  roleSetBody,
  roleSetResult,
  rolesSchema,
  sessionsSchema,
  settingsBody,
  settingsResult,
  settingsHelpSchema,
  settingsSchema,
  shippedDetailsSchema,
  shippedSchema,
  trackNamesSchema,
  summarySchema,
  waitingSchema,
  signChallengeBody,
  signedInSchema,
  signedOutSchema,
  signInBody,
  updateRunBody,
  updatesSchema,
  webauthnOptionsSchema,
} from "./schemas.js";
import { screenSchema, sessionSocket, signInSocket, type SocketText } from "./schemas-terminal.js";
import {
  actionResultSchema,
  awayBody,
  ticketPriorityBody,
  awayResultSchema,
  awaySchema,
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
import {
  activityViewSchema,
  adminActionBody,
  adminChallengeBody,
  adminResultSchema,
  codeHostSignInBody,
  codeHostViewSchema,
  configSetBody,
  configSetResult,
  configViewSchema,
  devicesBody,
  devicesSchema,
  enrollResultSchema,
  healthActionResultSchema,
  healthActionBody,
  healthSchema,
  improveSchema,
  jobsRunSchema,
  linearConnectionBody,
  linearConnectionResultSchema,
  linearKeyBody,
  linearKeyResultSchema,
  linearKeySchema,
  linearPlanBody,
  linearPlanSchema,
  linearTeamsSchema,
  memoryDigestSchema,
  memoryForgetBody,
  memoryForgetChallengeBody,
  memoryRetireChallengeSchema,
  memoryRulingBody,
  memoryRulingChallengeBody,
  memoryRulingChallengeSchema,
  memoryRulingResultSchema,
  memoryViewSchema,
  passkeyReplaceResult,
  remoteViewSchema,
  runtimeSignInBody,
  runtimeSignInResultSchema,
  runtimesViewSchema,
  sbomDocumentSchema,
  sbomsViewSchema,
  settingsHistorySchema,
  signedBody,
} from "./schemas-admin.js";
import { draftApproveBody, draftChallengeBody, draftChallengeSchema, draftChecksSchema, draftReturnBody, draftSettleBody, draftViewSchema } from "./schemas-drafts.js";
import { environmentChallengeBody, environmentChallengeSchema, environmentChangeBody, environmentSignBody, environmentsSchema, environmentValueBody } from "./schemas-environments.js";
import type { AppScope, MetaView, OAuthScopeName } from "./shared.js";
import { NOT_NOW_DAYS } from "./shared-actions.js";
import { SBOM_FORMATS } from "./shared-admin.js";

/**
 * Klyro's JSON API, version 1 (SPEC "API"). This table is the one list of
 * routes: both servers dispatch through it, and `api/openapi.json` is
 * generated from it, so the document cannot list a route the servers do not
 * answer, or miss one they do.
 *
 * Every path is served under /api/v1, and under /api for the web app that
 * predates the version. A request names the version in its path; a later
 * version gets its own prefix and both are served side by side.
 */
export const API_VERSION = "1";
export const API_PREFIX = `/api/v${API_VERSION}`;

/** What `GET /meta` answers. `oldestAppApi` rises only when an app built for an older version no longer works here. */
export const META: MetaView = { version: KLYRO_VERSION, apiVersion: API_VERSION, oldestAppApi: "1" };

/** Ends the refusals of a body of the two Linear connection routes. */
const LINEAR_WITHOUT_PAGE = "Without the page, use `klyro linear connect` or `klyro linear disconnect` in a terminal";

/**
 * What a route does over Tailscale (SPEC "Remote access"):
 * - read: answered as it is;
 * - allowed: answered; a decision answer that needs a signature still needs one, from a passkey bound to the Tailscale page;
 * - signed: refused unless the body carries a remote passkey's assertion for exactly this action;
 * - local-only: refused over Tailscale unless `remote.full` is on; then what the local passkey guards on
 *   the Mac needs the device's own passkey, and what stays on the Mac is refused (remoteMode in server.ts);
 * - local-always: refused over Tailscale, even with `remote.full` on (the local passkey and enrollment codes);
 * - remote-only: refused on the localhost page.
 */
export type RemotePolicy = "read" | "allowed" | "signed" | "local-only" | "local-always" | "remote-only";

interface RouteBase {
  readonly id: string;
  readonly method: "GET" | "POST";
  /** OpenAPI path template under API_PREFIX, e.g. /decisions/{id}/answer. */
  readonly path: string;
  readonly summary: string;
  readonly body?: z.ZodType;
  /** What a body that does not fit `body` is refused with, in place of the schema's own messages: for a body with a secret, which they could repeat. */
  readonly bodyRefusal?: string;
  readonly query?: Readonly<Record<string, string>>;
  /** The names in `query` a request must give; the handler refuses one without them. */
  readonly requiredQuery?: readonly string[];
  readonly status?: 200 | 202;
  readonly remote: RemotePolicy;
  /** What Tailscale serves, where the policy's default text would be wrong for this route. */
  readonly remoteNote?: string;
  /** The scope with which the mobile app's access token opens this route on the Tailscale page; absent, no access token does. */
  readonly appScope?: AppScope;
  /** What the parameter of the path may look like, where PARAM does not fit: the id of a push has capitals and can start with `-` or `_`. */
  readonly param?: RegExp;
}

/** With the JSON answer, "event-stream" for server-sent events, or "websocket" for a WebSocket upgrade and what the document says of it. */
export type ApiRoute = RouteBase & ({ readonly response: z.ZodType | "event-stream" } | { readonly response: "websocket"; readonly socket: SocketText });

/** What Tailscale serves on the local-only routes whose changes the Mac's passkey guards (remoteMode in server.ts). */
const PHONE_SIGNED = "Refused over Tailscale unless `remote.full` is on. Then, once a passkey is registered on the Mac, a change it guards there needs an `assertion` from a passkey of the Tailscale page over exactly it (see postSignChallenge), and one that stays on the Mac is refused.";

/** What Tailscale serves on the three routes of an OAuth client's authorization request. */
const OAUTH_NOTE = "Served over Tailscale to a signed-in browser of the Tailscale page, for a client that registered there; an approval that needs a signature takes one from a passkey of that page.";

/** What a body of an environment route that does not fit is refused with. */
const NO_ENVIRONMENT_CHANGE = "the body is not a change of an environment; nothing was changed";

/** What a body of the two routes of the app's phone that does not fit is refused with: it repeats nothing of it. */
const NO_PHONE = "the body is not what this address takes; nothing was changed";
/** What Tailscale serves on them. */
const PHONE_NOTE = "Served only over Tailscale, to the mobile app's access token alone: a signed-in browser gets 403, and so does every request while sign-in is off.";

/** What an answer that holds a draft's texts says of them. */
const DRAFT_TEXTS =
  "Refused over Tailscale unless `remote.full` is on. The texts of the draft are answered exactly as stored and are untrusted: whoever shows them makes control and invisible characters visible. " +
  "`approval` is absent when nothing was ever approved; without `changes` Klyro could not compute what changed since, and an empty list means that nothing did.";
/** The same for the two routes of an approval, which a phone cannot sign. */
const DRAFT_SIGNED = "Refused over Tailscale, with `remote.full` on too: only the Mac's passkey, on the localhost page, approves a draft.";

export const API_ROUTES: readonly ApiRoute[] = [
  { id: "getNow", method: "GET", path: "/now", summary: "What needs the owner, the tracks' boards, sessions and health checks", query: { refresh: "1 reads GitHub and the setup checks again now" }, response: nowSchema, remote: "read", appScope: "read" },
  { id: "getWaiting", method: "GET", path: "/now/waiting", summary: "How many things wait for the owner: the needsYou items of GET /now that name no decision. Tickets and setup checks may be up to ten minutes old", response: waitingSchema, remote: "read", appScope: "read" },
  { id: "getSummary", method: "GET", path: "/now/summary", summary: "How work is going, made without a model: what needs the owner, what slows work down, and each track's open tickets in groups", response: summarySchema, remote: "read", appScope: "read" },
  { id: "getShipped", method: "GET", path: "/shipped", summary: "Tickets merged in the last 7 days, by day", response: shippedSchema, remote: "read", appScope: "read" },
  { id: "getTrackNames", method: "GET", path: "/tracks/names", summary: "Each registered track's name, set by the owner or derived from its issue title, without calling GitHub", response: trackNamesSchema, remote: "read", appScope: "read" },
  { id: "getShippedDetails", method: "GET", path: "/shipped/details", summary: "One merge in a registered track: what changed, its review, checks and size, and what it unblocked", query: { pr: "The merged PR as owner/repo#number" }, requiredQuery: ["pr"], response: shippedDetailsSchema, remote: "read", appScope: "read" },
  { id: "getSettings", method: "GET", path: "/settings", summary: "Settings, track switches and the recent changes", response: settingsSchema, remote: "read", appScope: "read" },
  { id: "getSettingsHelp", method: "GET", path: "/settings/help", summary: "Help for every setting and track switch: what it does, its default, range, risk and when it takes effect", response: settingsHelpSchema, remote: "read", appScope: "read" },
  { id: "getUpdates", method: "GET", path: "/updates", summary: "What an update would bring, and the last update's status", response: updatesSchema, remote: "read", appScope: "read" },
  { id: "getDecisions", method: "GET", path: "/decisions", summary: "Open decisions and answers not acted on yet", query: { all: "1 lists the last 100 decisions" }, response: decisionsSchema, remote: "read", appScope: "read" },
  { id: "getSessions", method: "GET", path: "/sessions", summary: "Manager and worker sessions with what each is doing", response: sessionsSchema, remote: "read", appScope: "read" },
  { id: "getEvents", method: "GET", path: "/events", summary: "Live updates as server-sent events (FeedEvent): new or changed decisions, stuck or waiting workers, merges, tickets closed as already fixed", response: "event-stream", remote: "read" },
  { id: "getOpenApi", method: "GET", path: "/openapi.json", summary: "This document", response: z.record(z.string(), z.unknown()), remote: "read", appScope: "read" },
  { id: "getMeta", method: "GET", path: "/meta", summary: "Klyro's version, the API's version, and the oldest API version a mobile app may be built for", response: metaSchema, remote: "read", appScope: "read" },
  { id: "postDecisionChallenge", method: "POST", path: "/decisions/{id}/challenge", summary: "Passkey options to sign one answer; the mobile app signs their challenge with its own key", body: challengeBody, response: answerChallengeSchema, remote: "allowed", appScope: "answer" },
  { id: "postDecisionAnswer", method: "POST", path: "/decisions/{id}/answer", summary: "Answer a decision; one that needs a signature carries the passkey assertion, or the mobile app's signature", body: answerBody, response: answeredSchema, remote: "allowed", appScope: "answer" },
  { id: "postDecisionBatchChallenge", method: "POST", path: "/decision-batch/challenge", summary: "Passkey options to sign one answer to several trust decisions; the mobile app signs their challenge with its own key", body: batchChallengeBody, response: answerChallengeSchema, remote: "allowed", appScope: "answer" },
  { id: "postDecisionBatchAnswer", method: "POST", path: "/decision-batch/answer", summary: "Answer several trust decisions with one signature, of a passkey or the mobile app's key", body: batchAnswerBody, response: batchAnsweredSchema, remote: "allowed", appScope: "answer" },
  { id: "postSettings", method: "POST", path: "/settings", summary: "Change one setting or track switch; over Tailscale it must be signed", body: settingsBody, response: settingsResult, remote: "signed" },
  { id: "getRoles", method: "GET", path: "/roles", summary: "Each role's settings, shipped prompt and the owner's additions", response: rolesSchema, remote: "local-only" },
  { id: "postRoleSet", method: "POST", path: "/roles", summary: "Set a role's model, effort, auto-compact percentage or Remote Control", body: roleSetBody, response: roleSetResult, remote: "local-only" },
  { id: "postPromptChallenge", method: "POST", path: "/roles/prompt/challenge", summary: "Passkey options to sign one change of a role's prompt additions", body: promptChallengeBody, response: webauthnOptionsSchema, remote: "local-always" },
  { id: "postPrompt", method: "POST", path: "/roles/prompt", summary: "Set a role's prompt additions; once a passkey is registered it must be signed", body: promptBody, response: promptResult, remote: "local-only", remoteNote: PHONE_SIGNED },
  { id: "postUpdatesCheck", method: "POST", path: "/updates/check", summary: "Fetch what updates follow now: the tracked branch, and with `updates.channel` on `release` also the release tags", body: emptyBody, response: updatesSchema, remote: "local-only" },
  { id: "postUpdatesRun", method: "POST", path: "/updates/run", summary: "Start `klyro update`; over Tailscale it must be signed", body: updateRunBody, response: updatesSchema, status: 202, remote: "signed" },
  { id: "postReleaseNotNow", method: "POST", path: "/updates/release-not-now", summary: `Hide the Inbox item that a release is due for ${NOT_NOW_DAYS} days; 409 when nothing is due or the reminder has changed since the page showed it`, body: releaseNotNowBody, response: releaseNotNowSchema, remote: "local-only" },
  { id: "postSignChallenge", method: "POST", path: "/sign/challenge", summary: "Passkey options to sign one change over Tailscale: a settings change, away mode, a ticket's priority or an update; with `remote.full` on, also any config key, prompt or admin action a phone may sign, or approving a ticket's merge", body: signChallengeBody, response: webauthnOptionsSchema, remote: "remote-only" },
  { id: "postPasskeyOptions", method: "POST", path: "/passkey/options", summary: "Options to register a passkey on this page; over Tailscale it needs a one-time code from the local Settings page or `klyro remote enroll`, and on localhost while sign-in is on one from `klyro identity code`", body: passkeyOptionsBody, response: webauthnOptionsSchema, remote: "allowed" },
  { id: "postPasskeyRegister", method: "POST", path: "/passkey/register", summary: "Register the passkey the options were made for; while sign-in is on, one registered with a code is signed in at once", body: registerBody, response: registeredSchema, remote: "allowed", remoteNote: "Served over Tailscale without a token, only for options issued for a code. It records the device for sign-in, and while `identity.signIn` is on answers a session token too." },
  // Sign-in on both pages, each with its own passkeys and sessions (SPEC "Identity").
  { id: "getIdentity", method: "GET", path: "/identity", summary: "Whether sign-in is on, this page has a passkey registered and this browser is signed in, and how to get back in", response: identitySchema, remote: "allowed", remoteNote: "Served over Tailscale without a token: `passkey` and `signedIn` are about the Tailscale page, and `recovery` is its own." },
  { id: "postSignInOptions", method: "POST", path: "/signin/options", summary: "Passkey options to sign in on this page; 409 while sign-in is off", body: emptyBody, response: webauthnOptionsSchema, remote: "allowed", remoteNote: "Served over Tailscale without a token, for the passkeys registered on the Tailscale page." },
  { id: "postSignIn", method: "POST", path: "/signin", summary: "Sign in with the passkey, and with a code from `klyro identity code` for a passkey this page does not know; answers the session's token", body: signInBody, response: signedInSchema, remote: "allowed", remoteNote: "Served over Tailscale without a token, for a passkey registered on the Tailscale page. The token it answers counts only on that page and from the tailnet address that signed in. A code from `klyro remote enroll` does not count here." },
  { id: "postSignOut", method: "POST", path: "/signout", summary: "End the session of the request's bearer token", body: emptyBody, response: signedOutSchema, remote: "allowed", remoteNote: "Served over Tailscale; while `identity.signIn` is on it needs the token it ends." },
  // The owner's side of an OAuth client's authorization request (src/web/oauth.ts); the client's own endpoints are not under this prefix.
  { id: "postOAuthRequest", method: "POST", path: "/oauth/request", summary: "What an OAuth client asks for: the client, where the answer goes, the scopes, and whether approving needs a passkey signature; 409 while sign-in is off", body: oauthQueryBody, response: oauthRequestSchema, remote: "allowed", remoteNote: OAUTH_NOTE },
  { id: "postOAuthChallenge", method: "POST", path: "/oauth/challenge", summary: "Passkey options to approve an OAuth client for exactly this request; 409 for a client approved for these scopes already, and while sign-in is off", body: oauthQueryBody, response: webauthnOptionsSchema, remote: "allowed", remoteNote: OAUTH_NOTE },
  { id: "postOAuthAnswer", method: "POST", path: "/oauth/answer", summary: "Approve or deny an OAuth client's request; a new client, or a scope it was not approved for, needs the passkey assertion; 409 while sign-in is off", body: oauthAnswerBody, response: oauthRedirectSchema, remote: "allowed", remoteNote: OAUTH_NOTE },
  // The web terminal (src/web/terminal.ts).
  { id: "getSessionScreen", method: "GET", path: "/sessions/{name}/screen", summary: "A session's visible screen, read-only", query: { ansi: "1 keeps colours and styles as ANSI escapes" }, response: screenSchema, remote: "read", appScope: "read" },
  { id: "getSessionTerminal", method: "GET", path: "/sessions/{name}/terminal", summary: "A session's live terminal as a WebSocket: its output, and keys typed into it", response: "websocket", socket: sessionSocket, remote: "local-only" },
  // The owner's actions: each runs what its `klyro` command runs and answers with that command.
  { id: "postTrackAdd", method: "POST", path: "/tracks/add", summary: "Run a parent issue as a track (`klyro track add`)", body: trackIssueBody, response: actionResultSchema, remote: "local-only" },
  { id: "postTrackRemove", method: "POST", path: "/tracks/remove", summary: "Stop running a track here (`klyro track remove`)", body: trackIssueBody, response: actionResultSchema, remote: "local-only" },
  { id: "postTrackName", method: "POST", path: "/tracks/name", summary: "Set a track's short name; an empty one goes back to the name from its issue title (`klyro track name`)", body: trackNameBody, response: actionResultSchema, remote: "local-only" },
  { id: "postSessionStart", method: "POST", path: "/sessions/start", summary: "Start a track's manager or a ticket's worker (`klyro session start`)", body: sessionStartBody, response: actionResultSchema, remote: "local-only" },
  { id: "postSessionStop", method: "POST", path: "/sessions/stop", summary: "End a session (`klyro session stop`)", body: sessionStopBody, response: actionResultSchema, remote: "local-only" },
  { id: "postSessionSend", method: "POST", path: "/sessions/send", summary: "Type a message into a session whose input box is empty (`klyro session send`)", body: sessionSendBody, response: actionResultSchema, remote: "local-only" },
  { id: "postSessionChoose", method: "POST", path: "/sessions/choose", summary: "Pick an option of the menu a session shows (`klyro session choose`)", body: sessionChooseBody, response: actionResultSchema, remote: "local-only" },
  { id: "postSessionPeek", method: "POST", path: "/sessions/peek", summary: "The last lines of a session's screen (`klyro session peek`)", body: sessionPeekBody, response: actionResultSchema, remote: "local-only" },
  { id: "postTicketStatus", method: "POST", path: "/tickets/status", summary: "Set a ticket's status (`klyro ticket status`)", body: ticketStatusBody, response: actionResultSchema, remote: "local-only" },
  { id: "postTicketClaim", method: "POST", path: "/tickets/claim", summary: "Claim one ready ticket through the runner's checks and start its worker (`klyro runner --ticket`)", body: ticketIssueBody, response: actionResultSchema, remote: "local-only" },
  { id: "postTicketApproveMerge", method: "POST", path: "/tickets/approve-merge", summary: "Let the clerk merge a ticket's PR on a track without signatures (`klyro ticket approve-merge`); signed once the Mac has a passkey", body: ticketApproveMergeBody, response: actionResultSchema, remote: "local-only", remoteNote: PHONE_SIGNED },
  { id: "postTicketPriority", method: "POST", path: "/tickets/priority", summary: "Put a ticket ahead of the others, or take that back (`klyro ticket priority <issue> on|off`); over Tailscale it must be signed", body: ticketPriorityBody, response: actionResultSchema, remote: "signed" },
  { id: "postFindingPromote", method: "POST", path: "/findings/promote", summary: `Turn a finding, or several of one repo, into one ${marksFor("github").status("new")} ticket on a track of that repo (\`klyro finding promote\`)`, body: findingPromoteBody, response: actionResultSchema, remote: "local-only" },
  { id: "postFindingDismiss", method: "POST", path: "/findings/dismiss", summary: "Close a finding that needs no work, or several with one reason, all or none (`klyro finding dismiss`)", body: findingDismissBody, response: actionResultSchema, remote: "local-only" },
  { id: "postMisuseSettle", method: "POST", path: "/secrets/misuse/settle", summary: "Remove the misused secrets recorded of a session (`klyro secret misuse settle`); 409 when there are some its item did not show", body: misuseSettleBody, response: actionResultSchema, remote: "local-only" },
  { id: "postDecisionWithdraw", method: "POST", path: "/decisions/{id}/withdraw", summary: "Take back an open decision (`klyro decision withdraw`)", body: withdrawBody, response: actionResultSchema, remote: "allowed", appScope: "answer", remoteNote: "Served over Tailscale for a decision whose answer counts without a signature; one whose answer counts only when signed is withdrawn only on the localhost page. A trust-folder decision is withdrawn by no route: only Klyro's clerk closes it." },
  // Where the mobile app's phone takes pushes (src/push/phones.ts).
  { id: "postPushPhone", method: "POST", path: "/push/phone", summary: "Register the address at which the calling app's phone takes push notifications, in place of the one it registered before", body: pushPhoneBody, bodyRefusal: NO_PHONE, response: pushPhoneResult, remote: "remote-only", remoteNote: PHONE_NOTE, appScope: "read" },
  { id: "postPushPhoneRemove", method: "POST", path: "/push/phone/remove", summary: "Forget the calling app's phone; it succeeds too when there is none", body: emptyBody, bodyRefusal: NO_PHONE, response: pushPhoneResult, remote: "remote-only", remoteNote: PHONE_NOTE, appScope: "read" },
  { id: "getPushItems", method: "GET", path: "/push/items/{id}", summary: "What the id of a push notification stands for: its items, and how many more it only counted; 404 for an id that is unknown or older than 7 days", response: pushItemsSchema, remote: "read", appScope: "read", param: /^[A-Za-z0-9_-]{1,64}$/ },
  { id: "postRunner", method: "POST", path: "/jobs/runner", summary: "Run the runner now, or with peek show what it would claim (`klyro runner`)", body: runnerBody, response: actionResultSchema, remote: "local-only" },
  { id: "postClerk", method: "POST", path: "/jobs/clerk", summary: "Run the clerk now, or with dryRun show what it would do (`klyro clerk`)", body: clerkBody, response: actionResultSchema, remote: "local-only" },
  { id: "getAway", method: "GET", path: "/away", summary: "Whether away mode is on, and the away hours", response: awaySchema, remote: "read", appScope: "read" },
  { id: "postAway", method: "POST", path: "/away", summary: "Turn away mode on or off (`klyro away on|off`); over Tailscale it must be signed", body: awayBody, response: awayResultSchema, remote: "signed" },
  // The drafts of tracks that do not exist yet (src/drafts/service.ts).
  { id: "getDraft", method: "GET", path: "/drafts/{id}", summary: "One draft of a track: its state, its newest revision, and the last approval with whether it still counts and what changed since", response: draftViewSchema, remote: "local-only", remoteNote: DRAFT_TEXTS },
  { id: "getDraftChecks", method: "GET", path: "/drafts/{id}/checks", summary: "Run the checks on a draft's newest revision: its errors, the checks that could not run and its warnings", response: draftChecksSchema, remote: "local-only" },
  { id: "postDraftApproveChallenge", method: "POST", path: "/drafts/{id}/approve/challenge", summary: "Passkey options to approve a draft's newest revision, named by its hash, and the exact content signed; 409 without a passkey on the Mac", body: draftChallengeBody, response: draftChallengeSchema, remote: "local-only", remoteNote: DRAFT_SIGNED },
  { id: "postDraftApprove", method: "POST", path: "/drafts/{id}/approve", summary: "Approve a draft's newest revision, always with the passkey assertion over the content the challenge named", body: draftApproveBody, response: draftViewSchema, remote: "local-only", remoteNote: `${DRAFT_SIGNED} The answer is that of getDraft.` },
  { id: "postDraftReturn", method: "POST", path: "/drafts/{id}/return", summary: "Send a draft in review back to its author with a reason (`klyro draft return`)", body: draftReturnBody, response: draftViewSchema, remote: "local-only", remoteNote: DRAFT_TEXTS },
  { id: "postDraftChangeSettle", method: "POST", path: "/drafts/{id}/changes/settle", summary: "Settle a recorded edit of an approved section, so that the Inbox stops showing it (`klyro draft settle`); it approves nothing, and one settled before is a success", body: draftSettleBody, response: actionResultSchema, remote: "local-only" },
  // ---- admin: Health, Improve, Memory, Activity, and the config rows, the config file, Passkey and Remote access of Settings; local-only or local-always ----
  { id: "getHealth", method: "GET", path: "/health", summary: "Every setup check with its status, detail and fixes", query: { refresh: "1 runs the checks again now" }, response: healthSchema, remote: "local-only" },
  { id: "postHealthAction", method: "POST", path: "/health/run", summary: "Run one maintenance action: the same code as its klyro command; uninstall is signed once a passkey is registered", body: healthActionBody, response: healthActionResultSchema, remote: "local-only", remoteNote: PHONE_SIGNED },
  { id: "getHealthJobs", method: "GET", path: "/health/jobs", summary: "The last `klyro install` or `uninstall` the page started, and its output", response: jobsRunSchema, remote: "local-only" },
  { id: "getImprove", method: "GET", path: "/improve", summary: "The friction log, the triage's runs and cost, and the newest scorecard", response: improveSchema, remote: "local-only" },
  { id: "getMemoryDigest", method: "GET", path: "/improve/memory-digest", summary: "The newest daily memory digest, by repo", response: memoryDigestSchema, remote: "local-only" },
  {
    id: "getMemory",
    method: "GET",
    path: "/memory",
    summary: "One repo's facts from the repo memory, filtered as `klyro recall` filters them, and every repo with facts; counts no recall",
    query: { repo: "owner/repo; the first repo by name when absent", words: "show only facts holding every word, case-insensitive", all: "1 includes retired facts" },
    response: memoryViewSchema,
    remote: "local-only",
  },
  {
    id: "postMemoryForget",
    method: "POST",
    path: "/memory/forget",
    summary: "Retire a fact that is wrong or stale (`klyro forget`); an owner ruling only with the passkey's signature over its retire challenge",
    body: memoryForgetBody,
    response: actionResultSchema,
    remote: "local-only",
  },
  {
    id: "postMemoryForgetChallenge",
    method: "POST",
    path: "/memory/forget/challenge",
    summary: "Passkey options to retire one owner ruling, and the exact content signed; only for a fact whose ruling verifies",
    body: memoryForgetChallengeBody,
    response: memoryRetireChallengeSchema,
    remote: "local-only",
  },
  {
    id: "postMemoryRulingChallenge",
    method: "POST",
    path: "/memory/ruling/challenge",
    summary: "Passkey options to make a fact an owner ruling, and the exact content signed: a live fact the text repeats, or a new one",
    body: memoryRulingChallengeBody,
    response: memoryRulingChallengeSchema,
    remote: "local-only",
  },
  {
    id: "postMemoryRuling",
    method: "POST",
    path: "/memory/ruling",
    summary: "Store an owner ruling signed with a passkey of the page asking: the Mac's on localhost, a device's own over Tailscale; no CLI command writes one",
    body: memoryRulingBody,
    response: memoryRulingResultSchema,
    remote: "local-only",
  },
  {
    id: "getActivity",
    method: "GET",
    path: "/admin/activity",
    summary: "Who made each recent change in the web app or with a command in a terminal: the newest 200 lines of the activity log that match, newest first",
    query: { client: `only lines of this client: ${ACTIVITY_CLIENTS.join(", ")}`, device: "only lines of the device with this id, or none for lines with no device" },
    response: activityViewSchema,
    remote: "local-only",
  },
  {
    id: "getSboms",
    method: "GET",
    path: "/admin/sboms",
    summary: "The newest SBOM of each repo's default branch: its branch, commit, time, lockfiles with their number of packages, and the lockfiles it leaves out; no package, and no document",
    response: sbomsViewSchema,
    remote: "local-only",
  },
  {
    id: "getSbomDocument",
    method: "GET",
    path: "/admin/sboms/document",
    summary: "The stored SBOM of one lockfile in a repo's newest SBOM; 409 once Klyro made one of a newer commit",
    query: { repo: "owner/repo", commit: "the commit GET /admin/sboms names", lockfile: "the lockfile's place in that list, from 0", format: SBOM_FORMATS.join(" or ") },
    requiredQuery: ["repo", "commit", "lockfile", "format"],
    response: sbomDocumentSchema,
    remote: "local-only",
  },
  {
    id: "getSettingsHistory",
    method: "GET",
    path: "/admin/settings-history",
    summary: "What each recent change of a setting did, with its value before and after where the log holds them: the newest 1000 lines of settings.log, newest first",
    response: settingsHistorySchema,
    remote: "local-only",
  },
  { id: "getRuntimes", method: "GET", path: "/admin/runtimes", summary: "Every configured AI runtime: whether its program is found, its version, its sign-in and whether Klyro can use it, as `klyro runtime list` says", query: { refresh: "1 asks every program again, not an answer kept for up to 10 minutes" }, response: runtimesViewSchema, remote: "local-only" },
  { id: "getCodeHost", method: "GET", path: "/admin/code-host", summary: "The sign-in to GitHub: where Klyro's token comes from, whether GitHub takes it and for which account, and whether sessions have one; never the token", response: codeHostViewSchema, remote: "local-only" },
  { id: "getConfig", method: "GET", path: "/admin/config", summary: "Every config key with its type, value and default, the config file's own content, and where the config and state live", response: configViewSchema, remote: "local-only" },
  { id: "postConfig", method: "POST", path: "/admin/config", summary: "Set one config key, but not a parent such as sessions or runtimes; signed once a passkey is registered, and a key that weakens a safety check needs one registered first", body: configSetBody, response: configSetResult, remote: "local-only", remoteNote: PHONE_SIGNED },
  { id: "getRemote", method: "GET", path: "/admin/remote", summary: "Remote access, its addresses, the remote passkeys and the local passkey", response: remoteViewSchema, remote: "local-only" },
  { id: "postAdminChallenge", method: "POST", path: "/admin/sign", summary: "Passkey options to sign one admin action, config key, track switch or approval of a ticket's merge on this page", body: adminChallengeBody, response: webauthnOptionsSchema, remote: "local-always" },
  { id: "postAdminAction", method: "POST", path: "/admin/action", summary: "Set up or turn off remote access, or remove a remote passkey; signed once a passkey is registered", body: adminActionBody, response: adminResultSchema, remote: "local-only", remoteNote: PHONE_SIGNED },
  { id: "getDevices", method: "GET", path: "/admin/devices", summary: "The devices signed in to either page: when each was added and last seen, its live sessions, and which one asks; and the approved OAuth clients, left out when they cannot be read", response: devicesSchema, remote: "local-only" },
  { id: "postDevices", method: "POST", path: "/admin/devices", summary: "Revoke one device or one approved OAuth client, confirm a new one so that the Inbox stops showing it, sign out everywhere, or register the mobile app's signing key, and answer the new lists; signed once a passkey is registered, and a key needs one registered first; 409 for a device or a client that is not there, for a new device that may not confirm, and for a key that cannot be registered", body: devicesBody, response: devicesSchema, remote: "local-only", remoteNote: PHONE_SIGNED },
  { id: "postPasskeyReplace", method: "POST", path: "/admin/passkey/replace", summary: "Options to register a new passkey in place of the current one, which signs this first", body: signedBody, response: passkeyReplaceResult, remote: "local-always" },
  { id: "postRemoteEnroll", method: "POST", path: "/admin/remote/enroll", summary: "A one-time code that lets one device register a passkey on the Tailscale page; signed with the passkey", body: signedBody, response: enrollResultSchema, remote: "local-always" },
  { id: "getLinearKey", method: "GET", path: "/admin/linear-key", summary: "Whether a usable Linear API key is set or what is wrong with its file, the tracker, and the registered Linear tracks; never the key", response: linearKeySchema, remote: "local-always" },
  {
    id: "postLinearKey",
    method: "POST",
    path: "/admin/linear-key",
    summary: "Set or remove the Linear API key (`klyro linear key`); needs a passkey registered first and its signature, for a key over the key's SHA-256",
    body: linearKeyBody,
    bodyRefusal: "the body is not a change of the Linear API key; nothing was changed",
    response: linearKeyResultSchema,
    remote: "local-always",
  },
  { id: "getLinearTeams", method: "GET", path: "/admin/linear-teams", summary: "The Linear workspace and the teams the key can read, as `klyro linear teams` lists them, and the repos Klyro knows; asks Linear, changes nothing", response: linearTeamsSchema, remote: "local-always" },
  {
    id: "postLinearPlan",
    method: "POST",
    path: "/admin/linear-plan",
    summary: "Test a Linear team and a repo, or a disconnect, and answer what a save would change, replace and stop; changes nothing and needs no signature",
    body: linearPlanBody,
    bodyRefusal: `the body is not a Linear team and repo to test, or a disconnect; nothing was changed. ${LINEAR_WITHOUT_PAGE}`,
    response: linearPlanSchema,
    remote: "local-always",
  },
  {
    id: "postLinearConnection",
    method: "POST",
    path: "/admin/linear-connection",
    summary: "Connect the tested Linear team or disconnect Linear (`klyro linear connect`, `klyro linear disconnect`), in one write; needs a passkey registered first and its signature over the mapping and what the test answered, and is refused once either is another",
    body: linearConnectionBody,
    bodyRefusal: `the body is not a tested Linear connection or a disconnect; nothing was changed. ${LINEAR_WITHOUT_PAGE}`,
    response: linearConnectionResultSchema,
    remote: "local-always",
  },
  // A runtime's own sign-in, or the code host's (src/web/runtime-sign-ins.ts), shown by a terminal of its own.
  {
    id: "postRuntimeSignIn",
    method: "POST",
    path: "/admin/runtime-sign-in",
    summary: "Start one sign-in to a configured AI runtime (`klyro runtime sign-in`), which runs once its terminal opens; needs a passkey registered first and its signature; 409 while one of that runtime or to the same folder is open",
    body: runtimeSignInBody,
    response: runtimeSignInResultSchema,
    remote: "local-always",
  },
  {
    id: "postCodeHostSignIn",
    method: "POST",
    path: "/admin/code-host-sign-in",
    summary: "Start one sign-in to GitHub, as the command `GET /admin/code-host` names does, which runs once its terminal opens (`GET /admin/runtime-sign-in/{run}/terminal`); needs a passkey registered first and its signature; 409 while one is open or when no command would repair the sign-in",
    body: codeHostSignInBody,
    response: runtimeSignInResultSchema,
    remote: "local-always",
  },
  { id: "getRuntimeSignInTerminal", method: "GET", path: "/admin/runtime-sign-in/{run}/terminal", summary: "The terminal of one started sign-in as a WebSocket: what its program shows, and keys typed into it", response: "websocket", socket: signInSocket, remote: "local-always" },
  // The environments (src/environments/service.ts): who may use a secret is decided on the Mac alone.
  { id: "getEnvironments", method: "GET", path: "/environments", summary: "The environments with their secrets' entries, broker commands and bindings, each with whether it counts, the file's version, the Mac's passkey, and the names the secret store has; never a value", response: environmentsSchema, remote: "local-always" },
  {
    id: "postEnvironmentChallenge",
    method: "POST",
    path: "/environments/challenge",
    summary: "Passkey options to sign one change that gives a worker more, the exact content signed, and what stands now; 409 when the environments are not as the page read them",
    body: environmentChallengeBody,
    bodyRefusal: NO_ENVIRONMENT_CHANGE,
    response: environmentChallengeSchema,
    remote: "local-always",
  },
  {
    id: "postEnvironmentSign",
    method: "POST",
    path: "/environments/sign",
    summary: "Make one change signed with the Mac's passkey: a secret's entry, a broker command, a binding, or the removal of a track's binding while a repo has an environment; 403 once the environments changed since the challenge",
    body: environmentSignBody,
    bodyRefusal: NO_ENVIRONMENT_CHANGE,
    response: environmentsSchema,
    remote: "local-always",
  },
  {
    id: "postEnvironmentChange",
    method: "POST",
    path: "/environments/change",
    summary: "Make one change that needs no signature, as `klyro env` does: create or remove an environment, remove a secret or a broker command from one, give a track none on purpose, or remove a binding",
    body: environmentChangeBody,
    bodyRefusal: NO_ENVIRONMENT_CHANGE,
    response: environmentsSchema,
    remote: "local-always",
  },
  {
    id: "postEnvironmentValue",
    method: "POST",
    path: "/environments/value",
    summary: "Store a secret's value in the secret store, or replace it, as `klyro secret set` does; needs the Mac's passkey registered first and its signature over the name, the value's SHA-256 and `replace`; answers no value",
    body: environmentValueBody,
    bodyRefusal: "the body is not a value to store; nothing was changed",
    response: environmentsSchema,
    remote: "local-always",
  },
];

/** The routes each page answers without a session while sign-in is on: signing in, and registering a passkey. */
export const OPEN_ROUTE_IDS: readonly string[] = ["getIdentity", "postSignInOptions", "postSignIn", "postPasskeyOptions", "postPasskeyRegister"];

export type RouteParams = Readonly<Record<string, string>>;

/** The scope the mobile app's token needs for this request, or undefined where no access token counts: another method or path too. */
export function appScopeOf(method: string, pathname: string): AppScope | undefined {
  const path = apiPath(pathname);
  return path === undefined ? undefined : matchRoute(method, path).route?.appScope;
}

/** The path under the API prefix, or undefined when `pathname` is not an API path. */
export function apiPath(pathname: string): string | undefined {
  if (pathname.startsWith(`${API_PREFIX}/`)) return pathname.slice(API_PREFIX.length);
  if (pathname.startsWith("/api/")) return pathname.slice("/api".length);
  return undefined;
}

const PARAM = /^[a-z0-9][a-z0-9._-]{0,119}$/;

export type RouteMatch = { readonly route: ApiRoute; readonly params: RouteParams } | { readonly route?: undefined; readonly status: 404 | 405 };

export function matchRoute(method: string, path: string, routes: readonly ApiRoute[] = API_ROUTES): RouteMatch {
  let pathMatched = false;
  for (const route of routes) {
    const params = matchPath(route.path, path, route.param);
    if (params === undefined) continue;
    pathMatched = true;
    if (route.method === method) return { route, params };
  }
  return { status: pathMatched ? 405 : 404 };
}

function matchPath(template: string, path: string, param = PARAM): RouteParams | undefined {
  const want = template.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i] ?? "";
    const g = got[i] ?? "";
    if (w.startsWith("{") && w.endsWith("}")) {
      if (!param.test(g)) return undefined;
      params[w.slice(1, -1)] = g;
    } else if (w !== g) return undefined;
  }
  return params;
}

export interface RouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly params: RouteParams;
  readonly query: URLSearchParams;
  /** The parsed body, for a POST. */
  readonly body: unknown;
  /** The mobile app whose access token let the request in. Only the Tailscale listener's token check sets it; absent for a browser and while sign-in is off. */
  readonly app?: AppCaller;
}

/** The mobile app's OAuth client as the check of its access token found it, never as a request names it. */
export interface AppCaller {
  readonly id: string;
  /** What the token holds. */
  readonly scopes: readonly OAuthScopeName[];
  /** The name hash of the token's family, which one sign-in of the app keeps. */
  readonly family: string;
}

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

/** What a handler throws to answer with this status and message. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A handler answers JSON, or "streamed" when it wrote the response itself (server-sent events). */
export type RouteHandler = (ctx: RouteContext) => Promise<unknown>;
export const STREAMED: unique symbol = Symbol("streamed");
export type Handlers = Readonly<Partial<Record<string, RouteHandler>>>;

/** The admin routes (Health, Improve, Memory, Activity, and Settings' admin sections): a server without the admin service answers each with 404. */
export const ADMIN_ROUTE_IDS: readonly string[] = API_ROUTES.filter((r) => /^\/(health|improve|admin|memory)(\/|$)/.test(r.path)).map((r) => r.id);

// ---- OpenAPI ----

const REMOTE_TEXT: Record<RemotePolicy, string> = {
  read: "Served over Tailscale.",
  allowed: "Served over Tailscale; an answer that needs a signature is signed with a passkey registered on the Tailscale page, or by the mobile app with its own signing key.",
  signed: "Over Tailscale, refused unless `assertion` signs exactly this action (see postSignChallenge).",
  "local-only": "Refused over Tailscale unless `remote.full` is on.",
  "local-always": "Refused over Tailscale, even with `remote.full` on.",
  "remote-only": "Served only over Tailscale.",
};

/**
 * The OpenAPI 3.1 document for API_ROUTES, generated from the zod schemas.
 * `./zuke openapi` writes it to api/openapi.json; the servers serve it at
 * /api/v1/openapi.json; a test fails when the committed file is stale.
 */
export function buildOpenApi(routes: readonly ApiRoute[] = API_ROUTES): Record<string, unknown> {
  const output = componentSchemas("output");
  const input = componentSchemas("input");
  const components: Record<string, unknown> = { ...output };
  const ref = (schema: z.ZodType, io: "input" | "output"): Record<string, unknown> => {
    const id = z.globalRegistry.get(schema)?.id;
    if (id !== undefined) {
      if (io === "input") components[id] = input[id];
      return { $ref: `#/components/schemas/${id}` };
    }
    return clean(z.toJSONSchema(schema, { target: "draft-2020-12", io, unrepresentable: "any" }));
  };
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    const parameters = [
      ...[...route.path.matchAll(/\{([a-z]+)\}/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string", pattern: (route.param ?? PARAM).source } })),
      ...Object.entries(route.query ?? {}).map(([name, description]) => ({ name, in: "query", required: route.requiredQuery?.includes(name) === true, description, schema: { type: "string" } })),
      ...(route.response === "websocket"
        ? [
            { name: "Upgrade", in: "header", required: true, schema: { type: "string", enum: ["websocket"] } },
            { name: "Origin", in: "header", required: true, description: route.socket.origin, schema: { type: "string" } },
          ]
        : []),
    ];
    const success =
      route.response === "event-stream"
        ? { description: "A stream of server-sent events; each `data:` line is one FeedEvent as JSON, `id:` resumes with Last-Event-ID", content: { "text/event-stream": { schema: { $ref: "#/components/schemas/FeedEvent" } } } }
        : route.response === "websocket"
          ? { description: `Switching Protocols. ${route.socket.text}` }
          : { description: "OK", content: { "application/json": { schema: ref(route.response, "output") } } };
    paths[route.path] ??= {};
    (paths[route.path] as Record<string, unknown>)[route.method.toLowerCase()] = {
      operationId: route.id,
      summary: route.summary,
      description: route.remoteNote ?? REMOTE_TEXT[route.remote],
      "x-klyro-remote": route.remote,
      ...(route.appScope !== undefined ? { "x-klyro-app-scope": route.appScope } : {}),
      // A browser cannot send X-Klyro on a WebSocket; the Origin check stands in for it.
      ...(route.response === "websocket" ? { security: [] } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(route.body !== undefined ? { requestBody: { required: true, content: { "application/json": { schema: ref(route.body, "input") } } } } : {}),
      responses: {
        [String(route.response === "websocket" ? 101 : (route.status ?? 200))]: success,
        default: { description: "An error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
      },
    };
  }
  components.Error = output.Error;
  components.FeedEvent = output.FeedEvent;
  return {
    openapi: "3.1.0",
    info: {
      title: "Klyro API",
      version: API_VERSION,
      description:
        "The API of Klyro's web server, on http://localhost:<inbox.port> and, with remote access on, on https://<machine>.ts.net[:port] through tailscale serve. " +
        "Every request sends `X-Klyro: 1`; every POST sends JSON and the page's own Origin, which only a POST let in by the mobile app's access token may leave out. Over Tailscale only the owner's Tailscale login gets in. " +
        "On both pages, while `identity.signIn` is on, every call but " +
        `${OPEN_ROUTE_IDS.join(", ")} also needs \`Authorization: Bearer <token>\` with the token postSignIn or postPasskeyRegister answered. ` +
        "A token counts only on the page that issued it: on localhost with Host `localhost:<inbox.port>`, over Tailscale from the tailnet address it was issued to. " +
        "It never stands in for a passkey's signature, nor a signature for it. " +
        "Over Tailscale the mobile app's OAuth access token, sent the same way, opens the operations with `x-klyro-app-scope` when it holds that scope, and answers 403 on any other but those five. " +
        "The operations with the scope answer also need a signing key of the app, which the owner registers in Settings > Access on Klyro's Mac, and answer 403 without one. " +
        "`x-klyro-remote` on each operation says what it does over Tailscale.",
    },
    servers: [{ url: API_PREFIX }],
    security: [{ klyroHeader: [] }],
    paths,
    components: {
      securitySchemes: { klyroHeader: { type: "apiKey", in: "header", name: "X-Klyro", description: "Always `1`; a plain link or form cannot send it." } },
      schemas: Object.fromEntries(Object.entries(components).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    },
  };
}

function componentSchemas(io: "input" | "output"): Record<string, unknown> {
  // Importing the schemas above registered every schema with an id.
  void [errorSchema, feedEventSchema];
  const generated = z.toJSONSchema(z.globalRegistry, { target: "draft-2020-12", io, unrepresentable: "any", uri: (id) => `#/components/schemas/${id}` }) as {
    schemas: Record<string, unknown>;
  };
  return Object.fromEntries(Object.entries(generated.schemas).map(([id, schema]) => [id, clean(schema)]));
}

/** Drops the per-schema `$schema`, `$id` and `id` keys OpenAPI does not want inside components. */
function clean(schema: unknown): Record<string, unknown> {
  const { $schema: _s, $id: _d, id: _i, ...rest } = schema as Record<string, unknown>;
  return rest;
}

/** The document as written to api/openapi.json. */
export function openApiText(): string {
  return `${JSON.stringify(buildOpenApi(), null, 2)}\n`;
}

/** Which routes a server serves: the localhost page, the Tailscale page, or the Tailscale page with `remote.full` on. */
export type ServerSide = "local" | "remote" | "remote-full";

/** Whether `side` serves `route`. */
export function servesRoute(side: ServerSide, route: ApiRoute): boolean {
  if (side === "local") return route.remote !== "remote-only";
  if (side === "remote") return route.remote !== "local-only" && route.remote !== "local-always";
  return route.remote !== "local-always";
}

/** Throws when a server lacks a handler for a route it must serve, or has one the table does not list. */
export function assertHandlers(handlers: Handlers, side: ServerSide): void {
  const ids = new Set(API_ROUTES.map((r) => r.id));
  for (const id of Object.keys(handlers)) if (!ids.has(id)) throw new Error(`${side} server handles ${id}, which API_ROUTES does not list`);
  for (const route of API_ROUTES) {
    const serves = servesRoute(side, route);
    if (serves && handlers[route.id] === undefined) throw new Error(`${side} server has no handler for ${route.id}`);
    if (!serves && handlers[route.id] !== undefined) throw new Error(`${side} server must not handle ${route.id}`);
  }
}

export { errorSchema };
