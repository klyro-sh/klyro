import { z } from "zod";
import { GATE_NAMES } from "../config.js";
import { FIRST_COUNTER } from "../crypto/device-signature.js";
import { deviceForm } from "../decisions/device-answers.js";
import { COMMIT_ID } from "../patterns.js";
import { ASK_FIRST, BATCH_MAX } from "../decisions/model.js";
import { CLIENT_SCOPES } from "../identity/oauth.js";
import { phoneAddress } from "../push/phones.js";
import type { PushItems } from "../push/queue.js";
import { PUSH_KINDS } from "../push/title.js";
import {
  AUTO_OUTCOMES,
  CHANGE_TYPES,
  type DecisionsResponse,
  type DecisionViewJson,
  FEED_CHANGES,
  FETCH_PROBLEMS,
  type MetaView,
  type NowView,
  type OAuthRequestView,
  REMOTE_CONTROL,
  ROLE_KEYS,
  type RolesView,
  type SessionsResponse,
  type SettingsView,
  type ShippedDetails,
  type ShippedView,
  type TrackNamesView,
  SWITCHES,
  SUMMARY_GROUPS,
  type SummaryView,
  TICKET_STATUSES,
  TRIAGE_STANDINGS,
  UPDATE_CHANNELS,
  type UpdatesView,
  type WaitingView,
  WEB_CONFIG_KEYS,
} from "./shared.js";
import { approveMergeAction, awayAction, ownerActionSchema, ticketPriorityAction } from "./schemas-actions.js";
import type { Assert, Matches, Mutable } from "./schema-checks.js";
import type { IdentityView } from "./shared-admin.js";
import type { SettingHelp } from "./shared-settings-help.js";

/**
 * The API's bodies and answers as zod schemas: the server parses requests
 * with them, and `api/openapi.json` is generated from them (src/web/api.ts),
 * so a Dart client generated from that file matches the server. The answer
 * schemas are checked against the TypeScript types in shared.ts at compile
 * time (the `Matches` checks below) and against real answers in the tests.
 */

const iso = z.string().describe("ISO 8601 time");

export const errorSchema = z.strictObject({ error: z.string() }).meta({ id: "Error" });

const activity = z.strictObject({ state: z.string(), since: iso.optional(), detail: z.string().optional() }).meta({ id: "Activity" });
const related = z
  .strictObject({
    kind: z.enum(["track", "ticket", "worker-session", "manager-session", "change", "decision", "finding", "ci-run", "commit"]),
    label: z.string(),
    href: z.string().optional(),
    missing: z.string().optional(),
  })
  .meta({ id: "RelatedLink" });
/** The RelatedLink schema, for the admin schemas. */
export const relatedLinkSchema = related;
const launchedWith = z
  .strictObject({
    runtime: z.string().describe("The runtime's id"),
    model: z.string().nullable().optional().describe("null when the start named none; absent, as effort is, when Klyro cannot tell"),
    effort: z.string().nullable().optional().describe("null when the start named none; absent, as model is, when Klyro cannot tell"),
  })
  .meta({ id: "LaunchedWith" });
const helperCount = z
  .strictObject({ helper: z.string(), runtime: z.string().describe("The id of the runtime the helper ran on"), runs: z.number().int() })
  .meta({ id: "HelperCount" });
const sessionRow = z
  .strictObject({
    name: z.string(),
    role: z.string(),
    ref: z.string(),
    state: z.string(),
    startedAt: iso,
    attach: z.string(),
    activity: activity.optional(),
    track: z.string().optional(),
    related: z.array(related).optional(),
    title: z.string().optional().describe("A worker's ticket title, as Klyro last read it; only GET /sessions sets it"),
    launchedWith: launchedWith.optional().describe("What the session started with, for display only; only GET /sessions sets it, and only when the session's launch record can be read"),
    helpers: z.array(helperCount).optional().describe("The ended runs of klyro helper since the session's start, without the refused ones; only GET /sessions sets it, and only when there are some"),
  })
  .meta({ id: "SessionRow" });
const health = z
  .strictObject({ name: z.string(), status: z.enum(["ok", "warn", "fail"]), detail: z.string(), actions: z.array(ownerActionSchema).optional() })
  .meta({ id: "HealthItem" });
const needParts = z.strictObject({ before: z.string(), ref: z.string(), after: z.string(), reason: z.array(z.string()) }).meta({ id: "NeedParts" });
const needRelease = z
  .strictObject({
    version: z.string().describe("The version to use, without the v"),
    sentences: z.array(z.string()).describe("What to know about that version"),
    commands: z
      .array(z.strictObject({ title: z.string(), command: z.string().describe("What the owner copies into a terminal, on one or more lines") }))
      .optional()
      .describe("The commands to sign, check and push the tag, in this order; absent when there is no commit to tag"),
    sinceRelease: z.boolean().describe("Whether there is a valid last release, which the entries came after"),
    entries: z
      .array(
        z.strictObject({
          type: z.enum(CHANGE_TYPES),
          security: z.boolean(),
          by: z.string().describe("Its pull request, such as #12, or a direct push's short commit id"),
          text: z.string().describe("The changelog entry's text on one line, escaped and cut"),
        }),
      )
      .describe("Security fixes first, then newest first; at most 20"),
    more: z.number().int().describe("How many entries are not among them"),
  })
  .meta({ id: "NeedRelease" });
const need = z
  .strictObject({
    kind: z.enum(["decision", "held", "session", "ticket", "health", "access", "release"]),
    text: z.string(),
    link: z.string().optional(),
    command: z.string().optional(),
    actions: z.array(ownerActionSchema).optional(),
    parts: needParts.optional(),
    related: z.array(related).optional(),
    id: z.string().optional().describe("Unique within one answer, and the same in the next while the thing stands. Items that would share one get ~2, ~3 after it by their order, so those can shift when an earlier one goes away"),
    label: z.string().optional().describe("The kind in words"),
    title: z.string().optional().describe("One plain sentence"),
    track: z.string().optional().describe("The registered track it is about, as owner/repo#n"),
    ticket: z.string().optional().describe("The ticket it is about"),
    since: iso.optional().describe("When it began, as an ISO 8601 time, only where Klyro knows it"),
    decision: z.string().optional().describe("The id of the decision that asks the owner the same thing, only while it waits for them"),
    release: needRelease.optional().describe("On an item of kind release only: what the release would bring; absent while Klyro does not know it"),
  })
  .meta({ id: "NeedItem" });
const card = z
  .strictObject({
    ref: z.string(),
    title: z.string(),
    url: z.string(),
    problem: z.string().optional(),
    askBeforeMerge: z.boolean(),
    blocked: z.boolean(),
    urgent: z.boolean(),
    closed: z.literal(true).optional(),
    blockers: z.strictObject({ open: z.array(z.string()), unread: z.number().int() }).optional(),
    activity: activity.optional(),
    heldReason: z.string().optional(),
    hold: z
      .strictObject({ reason: z.string().optional(), until: iso.optional() })
      .refine((hold) => hold.reason !== undefined || hold.until !== undefined, { message: "a hold has a reason, a time or both" })
      .optional()
      .describe("What the manager said of a held ticket's hold, at least one of the two, and never beside heldReason. The time only informs: no hold ends by itself"),
    readyPull: z.literal(true).optional().describe("Set on a held ticket whose pull request is open and not a draft, as Klyro last saw it: it does not look at the pull request during a hold"),
    related: z.array(related).optional(),
  })
  .refine((c) => c.hold === undefined || c.heldReason === undefined, { message: "a card has a hold or a heldReason, never both", path: ["hold"] })
  .meta({ id: "TicketCard" });
const board = z
  .strictObject({
    ref: z.string(),
    title: z.string(),
    url: z.string(),
    paused: z.boolean(),
    requireSignature: z.boolean(),
    fresh: z.boolean(),
    fetchedAt: iso.optional(),
    error: z.string().optional(),
    columns: z.strictObject(Object.fromEntries(TICKET_STATUSES.map((s) => [s, z.array(card)])) as Record<(typeof TICKET_STATUSES)[number], z.ZodArray<typeof card>>),
  })
  .meta({ id: "TrackBoard" });

const triagePull = z
  .strictObject({
    ref: z.string(),
    url: z.string(),
    title: z.string().optional().describe("Absent while Klyro knows none, and on one it does not follow"),
    standing: z.enum(TRIAGE_STANDINGS).optional().describe("What the clerk's last run saw; absent before one looked at this head"),
    needsYou: z.literal(true).optional().describe("A merge question about it waits for the owner, or the Inbox says that it stands still"),
  })
  .meta({ id: "TriagePull" });

export const nowSchema = z
  .strictObject({
    at: iso,
    needsYou: z.array(need),
    tracks: z.array(board),
    sessions: z.array(sessionRow),
    sessionsError: z.string().optional(),
    health: z.array(health),
    jobs: z
      .strictObject({ runnerMinutes: z.number().int().positive(), clerkMinutes: z.number().int().positive() })
      .optional()
      .describe("How often the runner and the clerk run by themselves; absent when the config could not be read"),
    triage: z
      .strictObject({
        pulls: z.array(triagePull),
        error: z.string().optional().describe("The triage's record cannot be read; pulls is then empty"),
        standingError: z.string().optional().describe("Where they stand cannot be read; pulls is complete, without title and standing. Never with error"),
      })
      .optional()
      .describe("The pull requests the daily triage opened, those that need the owner first; absent when there is none"),
  })
  .meta({ id: "NowView" });

const shippedItem = z
  .strictObject({ track: z.string(), ticket: z.string().optional(), title: z.string().optional(), pr: z.string().optional(), at: iso, detail: z.string(), closed: z.literal(true).optional(), related: z.array(related).optional() })
  .meta({ id: "ShippedItem" });
export const shippedSchema = z
  .strictObject({
    days: z.array(z.strictObject({ date: z.string(), items: z.array(shippedItem) })),
    timeZone: z.string(),
    total: z.number().int(),
    unread: z.array(z.string()).optional(),
  })
  .meta({ id: "ShippedView" });
export const shippedDetailsSchema = z
  .strictObject({
    pr: z.string(),
    track: z.string(),
    mergedAt: iso,
    ticket: z.string().optional(),
    change: z.strictObject({ type: z.enum(CHANGE_TYPES).optional(), text: z.string() }).optional().describe("The PR's changelog entry; without a type, the ticket's title, else the PR's"),
    builtMs: z.number().int().optional().describe("Milliseconds from the ticket's first claim to the merge"),
    review: z.strictObject({ verdict: z.enum(["approved", "changes-requested"]), rounds: z.number().int() }).optional(),
    checks: z.enum(["success", "failure", "pending"]).optional(),
    size: z.strictObject({ files: z.number().int(), added: z.number().int(), removed: z.number().int() }).optional(),
    owner: z.strictObject({ approvedAt: iso }).optional().describe("The owner's answer to the clerk's merge question; absent when Klyro knows of none"),
    next: z
      .strictObject({ items: z.array(z.strictObject({ ref: z.string(), title: z.string() })), more: z.number().int() })
      .optional()
      .describe("Open tickets this one was blocking"),
    related: z.array(related).optional(),
    limited: z.literal(true).optional().describe("GitHub is rate limited, and fields are missing for that reason"),
  })
  .meta({ id: "ShippedDetails" });

export const waitingSchema = z
  .strictObject({ at: iso, waiting: z.number().int().describe("The needsYou items of GET /now that name no decision") })
  .meta({ id: "WaitingView" });

const summaryLink = z.strictObject({ ref: z.string(), url: z.string() }).meta({ id: "SummaryLink" });
const summaryTicket = z
  .strictObject({
    ref: z.string(),
    url: z.string(),
    pr: summaryLink.optional(),
    waitsFor: z
      .strictObject({ open: z.array(summaryLink), unread: z.number().int().describe("How many blockers Klyro cannot read") })
      .optional()
      .describe("In the group waits only: its open blockers"),
  })
  .meta({ id: "SummaryTicket" });
const summaryGroup = z
  .strictObject({ id: z.enum(SUMMARY_GROUPS), text: z.string().describe("The count in words, such as 2 being built"), tickets: z.array(summaryTicket) })
  .meta({ id: "SummaryGroup" });
const summaryTrack = z
  .strictObject({
    ref: z.string(),
    name: z.string(),
    url: z.string(),
    paused: z.boolean(),
    fresh: z.boolean(),
    fetchedAt: iso.optional(),
    error: z.string().optional().describe("Why the track could not be read; the groups are then those of the last good copy, or none"),
    groups: z.array(summaryGroup).describe("Each open ticket is in one of them; a group without tickets is left out"),
  })
  .meta({ id: "SummaryTrack" });
const summarySlow = z
  .strictObject({ text: z.string(), ticket: summaryLink.optional(), pr: summaryLink.optional(), since: iso.describe("When the signal was raised") })
  .meta({ id: "SummarySlow" });

export const summarySchema = z
  .strictObject({
    at: iso,
    needsYou: z.array(need).describe("The needsYou items of GET /now"),
    slow: z.array(summarySlow).describe("The raised signals, the one that was raised or got worse last first, without those of usage-running-out; at most 5"),
    slowMore: z.number().int().describe("How many raised signals are not in slow, without those of usage-running-out"),
    slowUnread: z.literal(true).optional().describe("The record of signals is there and cannot be used"),
    tracks: z.array(summaryTrack),
    sessionsError: z.string().optional().describe("Why the sessions could not be listed; no ticket is then in the group stuck"),
  })
  .meta({ id: "SummaryView" });

export const trackNamesSchema = z
  .strictObject({ names: z.array(z.strictObject({ ref: z.string(), name: z.string(), set: z.boolean().describe("Whether the owner set the name") })) })
  .meta({ id: "TrackNamesView" });

const switches = z
  .strictObject({
    autoMerge: z.boolean(),
    requireSignature: z.boolean(),
    scenarioBeforeMerge: z.boolean(),
    requireBriefReview: z.boolean(),
    paused: z.boolean(),
    readyFloor: z.number().int(),
    qualityGate: z.boolean(),
    holdNewDependencies: z.boolean(),
  })
  .meta({ id: "SwitchValues" });
/** The same bounds as the config schema (src/config.ts). */
const autoCompactPercent = z.number().int().min(1).max(100).nullable();
const remoteControl = z.enum(REMOTE_CONTROL);
const roleChoices = z
  .strictObject({
    runtime: z.string(),
    models: z.array(z.string()).readonly(),
    acceptsOtherModels: z.boolean(),
    effortLevels: z.array(z.string()).readonly(),
    autoCompact: z.boolean(),
    remoteControl: z.boolean(),
  })
  .meta({ id: "RoleChoices" });
const role = z
  .strictObject({ runtime: z.string().nullable(), model: z.string().nullable(), effort: z.string().nullable(), autoCompactPercent, remoteControl, choices: roleChoices })
  .meta({ id: "RoleValues" });
/** The worker's settings, the model and effort of a worker on a `size: small` brief (null uses the worker's), and whether one may run on a preview runtime. */
const workerRole = z
  .strictObject({
    runtime: z.string().nullable(),
    model: z.string().nullable(),
    effort: z.string().nullable(),
    autoCompactPercent,
    remoteControl,
    choices: roleChoices,
    small: z.strictObject({ model: z.string().nullable(), effort: z.string().nullable() }).meta({ id: "SmallWorkerValues" }),
    allowPreviewRuntime: z.boolean(),
  })
  .meta({ id: "WorkerValues" });
export const settingsSchema = z
  .strictObject({
    settings: z.strictObject({
      maxWorkingSessions: z.number().int(),
      timeZone: z.string(),
      awayHours: z.strictObject({ start: z.string(), end: z.string() }).nullable(),
      manager: role,
      worker: workerRole,
      triage: role,
      "track-author": role,
      runtimes: z.strictObject({ ids: z.array(z.string()).readonly(), sessionIds: z.array(z.string()).readonly(), roleIds: z.strictObject({ manager: z.array(z.string()).readonly(), worker: z.array(z.string()).readonly(), triage: z.array(z.string()).readonly(), "track-author": z.array(z.string()).readonly() }), helperIds: z.array(z.string()).readonly(), default: z.string(), blindPick: z.string().nullable() }).meta({ id: "RuntimeValues" }),
    }),
    tracks: z.array(z.strictObject({ ref: z.string(), switches, looser: z.array(z.strictObject({ name: z.enum(GATE_NAMES), from: z.enum(["track", "gates"]) })) })),
    log: z.array(z.strictObject({ at: iso, by: z.enum(["page", "cli", "remote"]), command: z.string(), note: z.string().optional() })),
    defaults: z.strictObject({
      config: z.strictObject(Object.fromEntries(WEB_CONFIG_KEYS.map((key) => [key, z.string()])) as Record<(typeof WEB_CONFIG_KEYS)[number], z.ZodString>),
      switches,
    }),
  })
  .meta({ id: "SettingsView" });

const roleView = z
  .strictObject({
    name: z.string(),
    kind: z.enum(["session", "agent"]),
    model: z.string().nullable(),
    effort: z.string().nullable().optional(),
    autoCompactPercent: autoCompactPercent.optional(),
    remoteControl: remoteControl.optional(),
    runtime: z.string().nullable().optional(),
    shippedModel: z.string().optional(),
    tools: z.string().optional(),
    choices: roleChoices,
    shipped: z.string(),
    additions: z.string(),
  })
  .meta({ id: "RoleView" });
export const rolesSchema = z
  .strictObject({ roles: z.array(roleView), maxAdditions: z.number().int(), passkey: z.boolean() })
  .meta({ id: "RolesView" });

const changeEntry = z
  .strictObject({
    type: z.enum(CHANGE_TYPES),
    text: z.string(),
    file: z.string(),
    commit: z.string(),
    date: iso,
    pr: z.number().int().optional(),
    prUrl: z.string().startsWith("https://").optional(),
    related: z.array(related).optional(),
    security: z.literal(true).optional().describe("The entry says that it fixes a security problem"),
  })
  .meta({ id: "ChangeEntry" });
const updateStatus = z
  .strictObject({
    state: z.enum(["running", "succeeded", "failed", "interrupted"]),
    startedAt: iso,
    finishedAt: iso.optional(),
    by: z.enum(["cli", "page", "auto"]),
    pid: z.number().int(),
    from: z.string().optional(),
    to: z.string().optional(),
    tag: z.string().optional(),
    message: z.string().optional(),
  })
  .meta({ id: "UpdateStatus" });
export const updatesSchema = z
  .strictObject({
    channel: z.enum(UPDATE_CHANNELS),
    target: z.union([z.strictObject({ commit: z.string() }), z.strictObject({ commit: z.string(), tag: z.string(), principal: z.string(), fingerprint: z.string() })]).optional(),
    noRelease: z.string().optional(),
    commit: z.string().optional(),
    built: z.string().optional(),
    upstream: z.string().optional(),
    behind: z.number().int(),
    fetchedAt: iso.optional(),
    available: z.array(changeEntry),
    installed: z.array(changeEntry),
    unlisted: z.number().int(),
    blocked: z.string().optional(),
    update: updateStatus.optional(),
    fetchFailed: z.boolean().optional(),
    fetchProblem: z.strictObject({ kind: z.enum(FETCH_PROBLEMS), message: z.string() }).optional(),
    log: z.array(z.string()),
    auto: z
      .strictObject({
        enabled: z.boolean(),
        intervalMinutes: z.number().int().min(10).max(24 * 60),
        lastCheckAt: z.string().optional(),
        nextCheckAt: z.string().optional(),
        last: z.strictObject({ outcome: z.enum(AUTO_OUTCOMES), message: z.string() }).optional(),
        skips: z.number().int().min(0),
        failed: z.strictObject({ commit: z.string(), at: z.string(), message: z.string() }).optional(),
      })
      .meta({ id: "AutoUpdateView" }),
  })
  .meta({ id: "UpdatesView" });

/** Where SPEC.md says how a client may format a decision's texts. */
const FORMATTING = 'SPEC.md, "The formatting of a decision\'s text"';
/** A text of a decision, as it was posted. */
const decisionText = () => z.string().meta({ description: `As it was posted, and untrusted. A client that formats it keeps the rules of ${FORMATTING}.` });
const decisionLine = () => z.string().meta({ description: `As it was posted, and untrusted. A client that formats it keeps the rules of ${FORMATTING}: on one line, with inline code and links only.` });
const decisionLabel = () => z.string().meta({ description: `Plain text: ${FORMATTING}, does not apply to it.` });

/** A decision as the API sends it; the server may add fields, so it is open. */
const decision = z
  .looseObject({
    status: z.enum(["open", "answered", "withdrawn"]),
    postedAt: iso,
    digest: z.string(),
    posted: z.looseObject({
      id: z.string(),
      track: z.string(),
      ticket: z.string().optional(),
      pr: z.string().optional(),
      session: z.string(),
      question: decisionLine(),
      why: decisionText(),
      evidence: z.array(z.strictObject({ fact: decisionText(), source: decisionLine() })),
      options: z.array(z.strictObject({ id: z.string(), label: decisionLabel(), effect: decisionText(), example: decisionText() })),
      recommended: z.string(),
      recommendedBecause: decisionText(),
      meanwhile: decisionText(),
      askFirst: z.enum(ASK_FIRST).optional(),
      important: z.boolean(),
      triage: z.literal(true).optional().meta({ description: "Set on the merge question for a pull request of the triage, which is on no track: track is then the pull request's ref." }),
      secretRequest: z.strictObject({ secret: z.string(), host: z.string() }).optional().meta({ description: "Set on a worker's request for a secret, which the track's manager acts on: the secret's name and the host it is for, never a value. The answer added takes no note, and is refused until the secret is ready." }),
    }),
    blindPick: z
      .discriminatedUnion("state", [
        z.strictObject({ state: z.literal("pending") }),
        z.strictObject({ state: z.literal("done"), picked: z.string(), reason: decisionText() }),
        z.strictObject({ state: z.literal("failed"), error: z.string() }),
      ])
      .optional(),
    answer: z.looseObject({ chosen: z.string(), note: z.string(), at: iso, by: z.string() }).optional(),
    acted: z.strictObject({ chosen: z.string(), at: iso }).optional(),
    withdrawn: z.strictObject({ reason: decisionText(), at: iso, by: z.literal("clerk").optional() }).optional(),
  })
  .meta({ id: "Decision" });
export const decisionViewSchema = z
  .strictObject({
    decision,
    needsSignature: z.boolean().meta({ description: "Whether an answer counts only with the owner's passkey signature." }),
    signOnPage: z.boolean().meta({ description: "Whether an answer from a page must be signed now: wherever needsSignature is true, for a merge question once the Mac has a passkey, and over Tailscale and in the app always for a merge question about a pull request of the triage." }),
    signature: z.strictObject({ state: z.enum(["signed", "unsigned", "invalid"]), why: z.string().optional() }),
    settled: z.boolean(),
    related: z
      .array(related)
      .optional()
      .meta({ description: "What this decision links to. GET /decisions always sets it; the answer routes leave it out." }),
    settings: z
      .array(z.strictObject({ key: z.string(), track: z.string().optional() }))
      .optional()
      .meta({ description: "The settings that can change when Klyro asks this, each with its track for a track's switch. Only GET /decisions sets it, for a decision that has any; over Tailscale only while remote.full is on." }),
  })
  .meta({ id: "DecisionView" });
export const answeredSchema = decisionViewSchema
  .extend({
    told: z.boolean(),
    gateSkipped: z.boolean().meta({ description: "The answer counts without a passkey signature only because requireSignature is off: on the track, in the config's gates, or in selfImprovement for a pull request of the triage." }),
  })
  .meta({ id: "AnsweredDecision" });
export const batchAnsweredSchema = z.strictObject({ decisions: z.array(decisionViewSchema), told: z.boolean() }).meta({ id: "BatchAnsweredDecisions" });
export const decisionsSchema = z
  .strictObject({
    decisions: z.array(decisionViewSchema),
    passkey: z
      .boolean()
      .describe("For a browser, whether a passkey that signs on this page is registered. For the mobile app's access token, whether the app could answer now: the token holds the scope answer, and the client has a signing key registered for this page; false too when that cannot be read"),
    remote: z.boolean().optional(),
    /** Served over Tailscale: whether `remote.full` is on, so the page shows every view. */
    full: z.boolean().optional(),
  })
  .meta({ id: "DecisionsResponse" });
const workerCount = z
  .strictObject({ taken: z.number().int(), limit: z.number().int(), asleep: z.number().int() })
  .describe("Working slots taken, the most there are, and the workers that sleep without taking one")
  .meta({ id: "WorkerCount" });
export const sessionsSchema = z.strictObject({ sessions: z.array(sessionRow), workers: workerCount.optional(), error: z.string().optional() }).meta({ id: "SessionsResponse" });

/** WebAuthn options as @simplewebauthn builds them, passed straight to the platform's passkey API. */
export const webauthnOptionsSchema = z.record(z.string(), z.unknown()).meta({ id: "WebAuthnOptions", description: "PublicKeyCredentialCreationOptionsJSON or PublicKeyCredentialRequestOptionsJSON" });
/** A WebAuthn response (registration or assertion) as JSON. */
const webauthnResponse = z.record(z.string(), z.unknown()).meta({ id: "WebAuthnResponse" });
/**
 * What signs an answer. The first form takes any object, so the second only
 * describes the app's: one that is malformed still reaches the signer, which refuses it.
 */
const answerAssertion = z.union([
  webauthnResponse,
  deviceForm.meta({ id: "DeviceAssertion", description: "The mobile app's signature with its own signing key, over the challenge issued to it. It counts only with the app's access token" }),
]);
/** What the two challenge routes of decision answers answer. */
export const answerChallengeSchema = z
  .looseObject({
    device: z
      .strictObject({ keyId: z.string().describe("The id of the client's signing key"), counter: z.int().min(FIRST_COUNTER).describe("The highest counter accepted from that key; sign with a higher one") })
      .optional()
      .describe("Only for the mobile app's access token, which signs challenge with its own key"),
  })
  .meta({ id: "AnswerChallenge", description: "PublicKeyCredentialRequestOptionsJSON, and for the mobile app what its signing key needs" });

// ---- request bodies ----

export const challengeBody = z.strictObject({ chosen: z.string().min(1).max(40), note: z.string().max(4000).default("") }).meta({ id: "AnswerChallengeRequest" });
export const answerBody = z
  .strictObject({
    chosen: z.string().min(1).max(40),
    note: z.string().max(4000).default(""),
    digest: z.string().max(100),
    /** A signature over the challenge issued for this answer; needed when the answer must be signed. */
    assertion: answerAssertion.optional(),
  })
  .meta({ id: "AnswerRequest" });

/** Several trust decisions answered with one option: each with the digest the owner saw. */
const batchEntries = z.array(z.strictObject({ id: z.string().max(120), digest: z.string().max(100) })).min(1).max(BATCH_MAX);
export const batchChallengeBody = z.strictObject({ entries: batchEntries, chosen: z.string().min(1).max(40) }).meta({ id: "BatchChallengeRequest" });
export const batchAnswerBody = z
  .strictObject({
    entries: batchEntries,
    chosen: z.string().min(1).max(40),
    /** A signature over the batch challenge issued for this list. */
    assertion: answerAssertion,
  })
  .meta({ id: "BatchAnswerRequest" });

const switchChange = z.strictObject({ kind: z.literal("switch"), track: z.string().max(300), name: z.enum(SWITCHES), value: z.string().max(20) });
export const settingsChange = z
  .discriminatedUnion("kind", [z.strictObject({ kind: z.literal("config"), key: z.enum(WEB_CONFIG_KEYS), value: z.string().max(200) }), switchChange])
  .meta({ id: "SettingsChange" });
/** A settings change; over Tailscale it carries an assertion signing exactly this change. */
export const settingsBody = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("config"), key: z.enum(WEB_CONFIG_KEYS), value: z.string().max(200), assertion: webauthnResponse.optional() }),
    z.strictObject({ kind: z.literal("switch"), track: z.string().max(300), name: z.enum(SWITCHES), value: z.string().max(20), assertion: webauthnResponse.optional() }),
  ])
  .meta({ id: "SettingsRequest" });
export const settingsResult = z.strictObject({ command: z.string(), settings: settingsSchema }).meta({ id: "SettingsResult" });
export const emptyBody = z.strictObject({}).meta({ id: "Empty" });
/** Starting an update; over Tailscale it carries an assertion signing `{ "kind": "update" }`. */
export const updateRunBody = z.strictObject({ assertion: webauthnResponse.optional() }).meta({ id: "UpdateRunRequest" });
/** "Not now" on the release reminder: the commit the page showed it for. */
export const releaseNotNowBody = z.strictObject({ commit: z.string().regex(COMMIT_ID, "must be a full commit id") }).meta({ id: "ReleaseNotNowRequest" });
export const releaseNotNowSchema = z.strictObject({ until: iso.describe("When the item shows again, unless a security fix brings it back earlier") }).meta({ id: "ReleaseNotNowResult" });
/** A role's prompt additions to sign ("" clears them). */
const promptFields = { role: z.string().max(80), text: z.string().max(16_000) };
/** The admin actions a phone may sign; `POST /admin/action` takes the first two, `POST /health/run` the third, `POST /admin/devices` the last four, and one more that only the localhost page signs. */
export const remoteOffAction = z.strictObject({ id: z.literal("remote-off") });
export const remoteKeyRemoveAction = z.strictObject({ id: z.literal("remote-key-remove"), key: z.string().min(6).max(200) });
export const uninstallAction = z.strictObject({ id: z.literal("uninstall") });
export const deviceRevokeAction = z.strictObject({ id: z.literal("device-revoke"), device: z.string().min(1).max(100) });
/** The whole id only: the store takes the start of one too, which could name another client. */
export const clientRevokeAction = z.strictObject({ id: z.literal("client-revoke"), client: z.uuid() });
/** The owner says that a new device or client is theirs: its text, as the Inbox item has it. */
export const settleNoticeAction = z.strictObject({ id: z.literal("settle-notice"), notice: z.string().regex(/^(?:device|client):[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/) });
export const signOutEverywhereAction = z.strictObject({ id: z.literal("sign-out-everywhere") });
/** A settings change to sign: any one config key, as `POST /admin/config` takes it, or a track switch. */
const signableChange = z
  .discriminatedUnion("kind", [z.strictObject({ kind: z.literal("config"), key: z.string().min(1).max(100), value: z.string().max(4000) }), switchChange])
  .meta({ id: "SignableChange" });
/**
 * What a remote device asks to sign before a signed change. With `remote.full`
 * off the server takes only a SettingsChange, an update, away mode or a
 * ticket's priority.
 */
export const signChallengeBody = z
  .strictObject({
    action: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("settings"), change: signableChange }),
      z.strictObject({ kind: z.literal("update") }),
      awayAction,
      ticketPriorityAction,
      approveMergeAction,
      z.strictObject({ kind: z.literal("admin"), action: z.discriminatedUnion("id", [remoteOffAction, remoteKeyRemoveAction, uninstallAction, deviceRevokeAction, clientRevokeAction, settleNoticeAction, signOutEverywhereAction]) }),
      z.strictObject({ kind: z.literal("prompt"), ...promptFields }),
    ]),
  })
  .meta({ id: "SignChallengeRequest" });
/** Registering a passkey; over Tailscale, `code` is the one-time code from the local Settings page. */
export const passkeyOptionsBody = z.strictObject({ code: z.string().max(40).optional() }).meta({ id: "PasskeyOptionsRequest" });
export const registerBody = z
  .strictObject({ response: webauthnResponse, label: z.string().max(80).optional() })
  .meta({ id: "PasskeyRegisterRequest" });
/** One of a role's settings; "default" returns to Klyro's default. */
export const roleSetBody = z
  .strictObject({ kind: z.literal("set"), role: z.string().max(80), key: z.enum(ROLE_KEYS), value: z.string().max(200) })
  .meta({ id: "RoleSetRequest" });
export const roleSetResult = z.strictObject({ command: z.string(), roles: rolesSchema }).meta({ id: "RoleSetResult" });
export const promptChallengeBody = z.strictObject(promptFields).meta({ id: "PromptChallengeRequest" });
/** A role's prompt additions; once a passkey is registered it carries an assertion signing this role and text. */
export const promptBody = z
  .strictObject({ role: z.string().max(80), text: z.string().max(16_000), assertion: webauthnResponse.optional() })
  .meta({ id: "PromptRequest" });
export const promptResult = z
  .strictObject({ command: z.string(), added: z.number().int(), removed: z.number().int(), roles: rolesSchema })
  .meta({ id: "PromptResult" });
/** While sign-in is on, a passkey registered with a code is signed in at once, on either page: `token` and `expiresAt`. */
export const registeredSchema = z
  .strictObject({ registered: z.literal(true), token: z.string().optional(), expiresAt: iso.optional() })
  .meta({ id: "PasskeyRegistered" });

// ---- sign-in, on the localhost page and the Tailscale page (SPEC "Identity") ----

export const identitySchema = z
  .strictObject({
    /** Whether both pages need sign-in (`identity.signIn`). */
    signIn: z.boolean(),
    /** Whether this page has a passkey registered, the Mac's or a device's own; false too when its file cannot be read. */
    passkey: z.boolean(),
    /** Whether this request's bearer token is a live session. */
    signedIn: z.boolean(),
    recovery: z.string().describe("How to get back in without a passkey this page knows"),
  })
  .meta({ id: "Identity" });
/** `code` is the one-time code from `klyro identity code`, for a passkey with no device record. */
export const signInBody = z.strictObject({ assertion: webauthnResponse, code: z.string().max(40).optional() }).meta({ id: "SignInRequest" });
export const signedInSchema = z
  .strictObject({ token: z.string().describe("Sent as `Authorization: Bearer <token>`; shown once"), expiresAt: iso })
  .meta({ id: "SignedIn" });
/** The rules of a push token are in src/push/phones.ts. */
export const pushPhoneBody = phoneAddress.meta({ id: "PushPhoneRequest" });
/** What is so after the request: whether the calling app has a phone registered. */
export const pushPhoneResult = z.strictObject({ registered: z.boolean() }).meta({ id: "PushPhoneResult" });

const pushItem = z.strictObject({
  kind: z.enum(PUSH_KINDS),
  at: iso,
  decision: z.string().optional().describe("The id in GET /decisions"),
  track: z.string().optional(),
  ticket: z.string().optional(),
  pr: z.string().optional(),
  session: z.string().optional(),
});
export const pushItemsSchema = z
  .strictObject({ items: z.array(pushItem), more: z.int().min(1).optional().describe("How many further items the push only counted; absent when there are none") })
  .meta({ id: "PushItems" });

export const signedOutSchema = z.strictObject({ signedOut: z.literal(true) }).meta({ id: "SignedOut" });

/** The query of the authorization URL a client opened, as the browser has it; the server checks it anew each time. */
const authorizationQuery = z.string().max(8000).describe("The query of the authorization URL, exactly as the browser has it");
export const oauthQueryBody = z.strictObject({ query: authorizationQuery }).meta({ id: "OAuthQueryRequest" });
export const oauthRequestSchema = z
  .strictObject({
    kind: z.enum(["app", "mcp"]).describe("app for a client that registered the Klyro mobile app's address, mcp for any other; the server works it out from that address, and it does not prove who asks"),
    client: z.strictObject({
      id: z.string(),
      name: z.string().optional().describe("The name the client gave itself, control characters escaped; it proves nothing. Absent when it gave none"),
      registeredAt: iso,
      redirectUris: z.array(z.string()),
      scopes: z.array(z.enum(CLIENT_SCOPES)).describe("The scopes the owner approved it for already; empty for a client not approved yet"),
    }),
    redirectUri: z.string().describe("Where this request's answer goes"),
    redirectHost: z.string().describe("Its host, and its port where it names one; empty for the mobile app's address, which has none"),
    loopback: z.boolean().describe("Whether that host is this machine"),
    scopes: z.array(z.enum(CLIENT_SCOPES)).describe("The scopes this request asks for"),
    needsSignature: z.boolean().describe("Whether approving needs a passkey signature: for a new client, or a scope it was not approved for"),
  })
  .meta({ id: "OAuthRequest" });
export const oauthAnswerBody = z.strictObject({ query: authorizationQuery, approve: z.boolean(), assertion: webauthnResponse.optional() }).meta({ id: "OAuthAnswerRequest" });
export const oauthRedirectSchema = z.strictObject({ redirect: z.string().describe("Where the browser goes next: the client's redirect URI with a code, or with an error after Deny") }).meta({ id: "OAuthRedirect" });

export const metaSchema = z
  .strictObject({
    version: z.string().describe("Klyro's version, as `klyro --version` prints it"),
    apiVersion: z.string().describe("The API version this server serves"),
    oldestAppApi: z.string().describe("The oldest API version a mobile app may be built for"),
  })
  .meta({ id: "Meta" });

/** One setting's help (src/web/shared-settings-help.ts). */
const settingHelpSchema = z
  .strictObject({
    title: z.string(),
    what: z.string(),
    when: z.string(),
    default: z.string(),
    units: z.string().optional(),
    range: z.strictObject({ min: z.number().optional(), max: z.number().optional() }).optional(),
    options: z.array(z.strictObject({ value: z.string(), text: z.string() })).optional(),
    risk: z.enum(["low", "high"]),
    confirm: z.strictObject({ value: z.boolean().optional(), text: z.string() }).optional(),
    takesEffect: z.enum(["now", "next-session", "restart", "remote-setup"]),
    source: z.string(),
    related: z.array(z.string()),
  })
  .meta({ id: "SettingHelp" });
/** Help for every config key and every track switch (`track.<name>`), keyed as `klyro config explain` takes them. */
export const settingsHelpSchema = z.record(z.string(), settingHelpSchema).meta({ id: "SettingsHelp" });


// ---- compile-time checks: each answer schema describes the type the server sends ----

export type SchemaChecks = [
  Assert<Matches<z.infer<typeof nowSchema>, NowView>>,
  Assert<Matches<z.infer<typeof waitingSchema>, WaitingView>>,
  Assert<Matches<z.infer<typeof summarySchema>, SummaryView>>,
  Assert<Matches<z.infer<typeof shippedSchema>, ShippedView>>,
  Assert<Matches<z.infer<typeof trackNamesSchema>, TrackNamesView>>,
  Assert<Matches<z.infer<typeof shippedDetailsSchema>, ShippedDetails>>,
  Assert<Matches<z.infer<typeof settingsSchema>, SettingsView>>,
  Assert<Matches<z.infer<typeof updatesSchema>, UpdatesView>>,
  Assert<Matches<z.infer<typeof sessionsSchema>, SessionsResponse>>,
  Assert<Matches<z.infer<typeof rolesSchema>, RolesView>>,
  Assert<Matches<z.infer<typeof settingHelpSchema>, SettingHelp>>,
  Assert<Matches<z.infer<typeof identitySchema>, IdentityView>>,
  Assert<Matches<z.infer<typeof oauthRequestSchema>, OAuthRequestView>>,
  Assert<Matches<z.infer<typeof metaSchema>, MetaView>>,
  Assert<Matches<z.infer<typeof pushItemsSchema>, PushItems>>,
  // Decisions are open objects: only the schema's side must fit the type.
  Assert<[Mutable<z.infer<typeof decisionsSchema>>] extends [Mutable<DecisionsResponse>] ? true : false>,
  Assert<[Mutable<z.infer<typeof decisionViewSchema>>] extends [Mutable<DecisionViewJson>] ? true : false>,
];

// ---- the live event stream (GET /api/v1/events) ----

/** One server-sent event's data; the SSE `event:` field repeats `type`. */
export const feedEventSchema = z
  .discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("decision"),
      /** "posted" for a new open decision; "answered", "acted" (the asker acted on the answer) or "withdrawn" when it changes. */
      change: z.enum(["posted", "answered", "acted", "withdrawn"]),
      id: z.string(),
      track: z.string(),
      question: z.string(),
      askFirst: z.string().optional(),
      at: iso,
    }),
    z.strictObject({
      type: z.literal("session"),
      /** The clerk's session-watch event: a worker that asks, waits on a prompt, ended its turn, went quiet, or stalled on an API error. */
      change: z.enum(["worker-question", "worker-waiting", "worker-idle", "worker-quiet", "worker-stalled"]),
      track: z.string(),
      ticket: z.string().optional(),
      session: z.string().optional(),
      detail: z.string(),
      at: iso,
    }),
    z.strictObject({ type: z.literal("merged"), track: z.string(), ticket: z.string().optional(), pr: z.string().optional(), detail: z.string(), at: iso }),
    /** `klyro ticket close` closed a ticket as already fixed. */
    z.strictObject({ type: z.literal("ticket-closed"), track: z.string(), ticket: z.string().optional(), detail: z.string(), at: iso }),
    z.strictObject({
      type: z.literal("changed"),
      /**
       * What a view shows changed on disk, with no event of its own: `tracks` (a track's other events, clerk.json, holds.json),
       * `switches` (tracks.json: the tracks and their switches), `sessions` (sessions.json), `config` (config, prompts, passkeys, remote access), `away`, `updates`, `improve` (friction, triage, scorecard), `drafts` (any draft of a track).
       */
      what: z.enum(FEED_CHANGES),
      at: iso,
    }),
  ])
  .meta({ id: "FeedEvent" });
export type FeedEvent = z.infer<typeof feedEventSchema>;
