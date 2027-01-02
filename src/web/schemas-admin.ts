import { z } from "zod";
import { ACTIVITY_CLIENTS } from "../activity-log.js";
import { mappingSchema } from "../linear/config.js";
import { CODE_HOST_SIGN_IN_STATES, type CodeHostView, SESSIONS_SIGN_IN, SIGN_IN_SOURCES } from "../codehost/sign-in-row.js";
import { MAX_FACT, shortLength } from "../memory.js";
import { TRACKER_IDS } from "../refs.js";
import { RUNTIME_KINDS } from "../runtimes/choices.js";
import type { RuntimeVerdict } from "../runtimes/verdict.js";
import type { Mutable } from "./schema-checks.js";
import { keyLabelProblem, MAX_KEY_LABEL } from "./shared-key-label.js";
import { RUNTIME_STATES, type RuntimeState, type RuntimesView, SIGN_IN_STATES } from "./shared-runtime-status.js";
import { approveMergeAction } from "./schemas-actions.js";
import { clientRevokeAction, deviceRevokeAction, relatedLinkSchema, remoteKeyRemoveAction, remoteOffAction, settleNoticeAction, signOutEverywhereAction, uninstallAction, webauthnOptionsSchema } from "./schemas.js";
import {
  type ActionResult,
  type ActivityView,
  type ConfigView,
  type DevicesView,
  HEALTH_ACTIONS,
  type HealthView,
  type ImproveView,
  type JobsRun,
  type LinearConnectView,
  type LinearDisconnectView,
  type LinearTeamsView,
  MAX_LINEAR_STOPS,
  type MemoryDigestView,
  type MemoryFactRow,
  type MemoryRetireChallenge,
  type MemoryRulingChallenge,
  type MemoryRulingResult,
  type MemoryView,
  type PasskeyStatus,
  type RemoteView,
  type SbomsView,
  SIGNAL_ROWS,
  STALL_FIX_ACTIONS,
  STALL_FIX_CAUSES,
  STALL_FIX_OUTCOMES,
  STALL_FIX_ROWS,
  type SettingsHistoryView,
} from "./shared-admin.js";
import type { LinearKeyView } from "./shared-linear-key.js";
import { PUSH_PLATFORMS } from "./shared-push.js";
import { SECRET_NAME } from "../patterns.js";
import { SIGNAL_KINDS } from "../pipeline/signal-kinds.js";
import type { STALL_CAUSES, StallFix } from "../pipeline/state.js";

/**
 * Bodies and answers of the admin routes (Health, Improve, Activity, SBOMs, and the All
 * settings, Passkey and Remote access sections of Settings). None of these
 * routes is served over Tailscale unless `remote.full` is on, and the
 * local-always ones never are.
 */

const iso = z.string().describe("ISO 8601 time");
const webauthnResponse = z.record(z.string(), z.unknown());

export const checkFixSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("action"), action: z.enum(HEALTH_ACTIONS), label: z.string(), command: z.string() }),
    z.strictObject({ kind: z.literal("page"), page: z.enum(["/updates", "/settings"]), section: z.enum(["access"]).optional(), setting: z.string().optional(), label: z.string(), command: z.string() }),
    z.strictObject({ kind: z.literal("setting"), key: z.string(), value: z.string(), add: z.boolean().optional(), label: z.string(), command: z.string(), why: z.string() }),
    z.strictObject({ kind: z.literal("command"), command: z.string(), why: z.string() }),
  ])
  .meta({ id: "CheckFix" });
const healthCheck = z
  .strictObject({ name: z.string(), status: z.enum(["ok", "warn", "fail"]), detail: z.string(), fixes: z.array(checkFixSchema).optional() })
  .meta({ id: "HealthCheck" });
const stallFixRow = z
  .strictObject({
    at: iso,
    session: z.string(),
    track: z.string(),
    ticket: z.string().optional(),
    title: z.string().optional().meta({ description: "The ticket's title, where a kept read of its track has one." }),
    pr: z.string().optional(),
    head: z.string().optional().meta({ description: "The pull request's head commit when there is a pr; otherwise the time the stall began." }),
    cause: z.enum(STALL_FIX_CAUSES),
    action: z.enum(STALL_FIX_ACTIONS),
    what: z.string(),
    outcome: z.enum(STALL_FIX_OUTCOMES),
    count: z.number().int().min(1).optional().meta({ description: "On a raise: the messages or restarts before it." }),
  })
  .meta({ id: "StallFixRow" });
const signalRow = z
  .strictObject({
    kind: z.enum(SIGNAL_KINDS),
    ticket: z.string().optional().meta({ description: "The ticket it is about; none for a signal about the computer Klyro runs on." }),
    title: z.string().optional().meta({ description: "The ticket's title, where a kept read of its track has one." }),
    track: z.string().optional().meta({ description: "The registered track the ticket is on; none for a ticket on no track." }),
    pr: z.string().optional(),
    count: z.number().int().min(1),
    since: iso,
    worseAt: iso.optional(),
    text: z.string().meta({ description: "What is slow, in one sentence." }),
  })
  .meta({ id: "SignalRow" });
export const healthSchema = z
  .strictObject({
    at: iso,
    checks: z.array(healthCheck),
    passkey: z.boolean(),
    fixes: z.array(stallFixRow).max(STALL_FIX_ROWS),
    fixesUnread: z.literal(true).optional().meta({ description: "The clerk's state is there and could not be opened, so fixes is empty." }),
    signals: z.array(signalRow).max(SIGNAL_ROWS).meta({ description: "What slows work down, the one that was raised or got worse last first." }),
    signalsUnread: z.literal(true).optional().meta({ description: "The clerk's record of signals is there and could not be read, so signals is empty." }),
  })
  .meta({ id: "HealthView" });

/** One Health action; uninstalling the jobs carries an assertion once a passkey is registered. */
export const healthActionBody = z.strictObject({ action: z.enum(HEALTH_ACTIONS), assertion: webauthnResponse.optional() }).meta({ id: "HealthActionRequest" });
export const healthActionResultSchema = z
  .strictObject({ command: z.string(), ok: z.boolean(), lines: z.array(z.string()), started: z.boolean().optional() })
  .meta({ id: "HealthActionResult" });
export const jobsRunSchema = z
  .strictObject({ run: z.strictObject({ command: z.string(), startedAt: iso, lines: z.array(z.string()) }).optional() })
  .meta({ id: "JobsRunResponse" });

const frictionRow = z
  .strictObject({
    id: z.string(),
    at: z.string(),
    session: z.string(),
    what: z.string(),
    workaround: z.string(),
    cause: z.string(),
    status: z.string(),
    detail: z.string(),
    handled: z.strictObject({ outcome: z.string(), detail: z.string(), at: z.string(), by: z.string() }).optional(),
  })
  .meta({ id: "FrictionRow" });
const triageRun = z
  .strictObject({
    startedAt: iso,
    pending: z.number().int(),
    handled: z.record(z.string(), z.number().int()),
    acted: z.number().int(),
    usage: z.strictObject({ requests: z.number().int(), inputTokens: z.number().int(), outputTokens: z.number().int() }).optional(),
  })
  .meta({ id: "TriageRunRow" });
const findingRow = z
  .strictObject({
    id: z.string(),
    repo: z.string(),
    priority: z.string(),
    where: z.string(),
    what: z.string(),
    seen: z.number().int(),
    firstSeen: iso,
    lastSeen: iso,
    promotion: z.strictObject({ track: z.string(), issue: z.string().optional() }).optional(),
    taken: z.strictObject({ ticket: z.string() }).optional(),
    tracks: z.array(z.string()),
    related: z.array(relatedLinkSchema).optional(),
  })
  .meta({ id: "FindingRow" });
export const improveSchema = z
  .strictObject({
    enabled: z.boolean(),
    friction: z.array(frictionRow),
    pending: z.number().int(),
    runs: z.array(triageRun),
    triage: z.strictObject({ paused: z.boolean(), idleRuns: z.number().int(), stopAfter: z.number().int() }),
    scorecard: z.strictObject({ file: z.string(), text: z.string() }).optional(),
    findings: z.array(findingRow),
    findingsError: z.string().optional(),
    expired: z.strictObject({ count: z.number().int().min(1) }).optional(),
  })
  .meta({ id: "ImproveView" });

const count = z.number().int().min(0);
const memoryDigestRepo = z
  .strictObject({
    repo: z.string(),
    since: z.string(),
    added: count,
    retired: count,
    recalls: count,
    lines: z.array(z.string()),
    moreAdded: count,
    moreRetired: count,
  })
  .meta({ id: "MemoryDigestRepo" });
export const memoryDigestSchema = z
  .strictObject({
    enabled: z.boolean(),
    at: z.string(),
    digest: z.strictObject({ file: z.string(), date: z.string(), repos: z.array(memoryDigestRepo) }).optional(),
    error: z.string().optional(),
  })
  .meta({ id: "MemoryDigestView" });

const memoryFactRow = z
  .strictObject({
    id: z.string(),
    text: z.string(),
    savedAt: iso,
    savedBy: z.string(),
    lastSeenAt: iso,
    lastSeenBy: z.string(),
    seen: count,
    recalled: z.strictObject({ count, at: iso }).optional(),
    retired: z.strictObject({ at: iso, by: z.string(), reason: z.string() }).optional(),
    ruling: z.strictObject({ at: iso }).optional().meta({ description: "Set only on a live owner ruling whose passkey signature verifies." }),
    rulingProblem: z.string().optional().meta({ description: "Why a stored owner ruling does not verify; the fact counts as an ordinary one." }),
  })
  .meta({ id: "MemoryFactRow" });
const memoryRepoRow = z
  .union([z.strictObject({ repo: z.string(), live: count, retired: count }), z.strictObject({ repo: z.string(), error: z.string() })])
  .meta({ id: "MemoryRepoRow" });
export const memoryViewSchema = z
  .strictObject({
    repos: z.array(memoryRepoRow),
    repo: z.string().optional(),
    facts: z.array(memoryFactRow),
    error: z.string().optional(),
  })
  .meta({ id: "MemoryView" });
const factId = z.string().regex(/^M-[0-9a-f]{6}$/);
const memoryRepo = z.string().trim().min(1).max(200);
const shortText = (name: string) =>
  z
    .string()
    .trim()
    .min(1)
    .refine((text) => shortLength(text) <= MAX_FACT, { error: (issue) => `the ${name} has ${shortLength(String(issue.input))} characters; keep it to ${MAX_FACT}` })
    .meta({ description: `At most ${MAX_FACT} characters once runs of whitespace are one space, counted as \`klyro ${name === "fact" ? "remember" : "forget"}\` counts them.` });
export const memoryForgetBody = z
  .strictObject({
    repo: memoryRepo,
    id: factId,
    reason: shortText("reason"),
    at: iso.optional().meta({ description: "For an owner ruling: the time the retire challenge named." }),
    assertion: webauthnResponse.optional().meta({ description: "For an owner ruling: the passkey's assertion over the retire challenge." }),
  })
  .meta({ id: "MemoryForgetRequest" });
export const memoryForgetChallengeBody = z.strictObject({ repo: memoryRepo, id: factId, reason: shortText("reason") }).meta({ id: "MemoryForgetChallengeRequest" });
export const memoryRulingChallengeBody = z.strictObject({ repo: memoryRepo, text: shortText("fact") }).meta({ id: "MemoryRulingChallengeRequest" });
/** Exactly the content the challenge named, as it named it, with the assertion over it. */
export const memoryRulingBody = z
  .strictObject({ repo: z.string().min(1).max(200), id: factId, text: z.string().min(1).max(4 * MAX_FACT), at: iso, assertion: webauthnResponse })
  .meta({ id: "MemoryRulingRequest" });
const rulingContent = z.strictObject({ repo: z.string(), id: z.string(), text: z.string(), at: iso }).meta({ id: "MemoryRulingContent" });
const retireContent = z.strictObject({ repo: z.string(), id: z.string(), reason: z.string(), at: iso }).meta({ id: "MemoryRetireContent" });
export const memoryRulingChallengeSchema = z.strictObject({ options: webauthnOptionsSchema, ruling: rulingContent }).meta({ id: "MemoryRulingChallenge" });
export const memoryRetireChallengeSchema = z.strictObject({ options: webauthnOptionsSchema, retire: retireContent }).meta({ id: "MemoryRetireChallenge" });
export const memoryRulingResultSchema = z.strictObject({ id: z.string(), text: z.string() }).meta({ id: "MemoryRulingResult" });

const activityClient = z.enum(ACTIVITY_CLIENTS);
const activityRow = z
  .strictObject({
    at: iso,
    client: activityClient,
    device: z.string().optional(),
    signed: z.boolean(),
    action: z.string().meta({ description: "A route's id, or a command's names for `cli`; a line of another version may hold any name." }),
    subject: z.string().optional(),
    ok: z.boolean().meta({ description: "False when the action failed or may be incomplete." }),
  })
  .meta({ id: "ActivityRow" });
const activityDevice = z
  .strictObject({ id: z.string(), label: z.string().optional().meta({ description: "Its label now; absent for a device that is no longer registered." }) })
  .meta({ id: "ActivityDevice" });
export const activityViewSchema = z
  .strictObject({
    entries: z.array(activityRow),
    more: z.boolean().meta({ description: "Whether an older line matches too." }),
    clients: z.array(activityClient).meta({ description: "The clients any line has, whatever the filter." }),
    devices: z.array(activityDevice).meta({ description: "The devices any line has, whatever the filter, in the order of their newest lines." }),
    devicesUnread: z.literal(true).optional().meta({ description: "The devices' labels could not be read." }),
  })
  .meta({ id: "ActivityView" });

const sbomLockfile = z
  .union([
    z.strictObject({
      file: z.string(),
      packages: z.number().int().nonnegative().meta({ description: "How many packages it has." }),
      incomplete: z.array(z.string()).optional().meta({ description: "There when the tool could not look at all of it: its reasons, which may be none." }),
    }),
    z.strictObject({ file: z.string(), problem: z.string().meta({ description: "Why it has no SBOM." }) }),
  ])
  .meta({ id: "SbomLockfile" });
const sbomRepo = z
  .union([
    z.strictObject({
      repo: z.string(),
      state: z.literal("made"),
      branch: z.string(),
      commit: z.string(),
      at: iso,
      lockfiles: z.array(sbomLockfile).meta({ description: "In the SBOM's order: a download names one by its place, from 0." }),
      leftOut: z.array(z.string()).meta({ description: "The lockfiles that are not in it." }),
      leftOutMore: z.number().int().positive().optional().meta({ description: "How many more there are than leftOut names." }),
    }),
    z.strictObject({ repo: z.string(), state: z.enum(["none", "unread"]).meta({ description: "There is no SBOM yet, or its files could not be read." }) }),
  ])
  .meta({ id: "SbomRepo" });
export const sbomsViewSchema = z.strictObject({ repos: z.array(sbomRepo) }).meta({ id: "SbomsView" });
export const sbomDocumentSchema = z.record(z.string(), z.unknown()).meta({ id: "SbomDocument", description: "The CycloneDX or SPDX document as it is stored." });

const loggedChange = z
  .strictObject({
    setting: z.string().meta({ description: "The config key, or `track.<switch>` or `track.name` with `track`." }),
    track: z.string().optional(),
    before: z.unknown().optional().meta({ description: "Absent when the setting had no value; null is a value." }),
    after: z.unknown().optional().meta({ description: "Absent when the setting has no value now; null is a value." }),
  })
  .meta({ id: "LoggedChange" });
const settingsHistoryEntry = z
  .strictObject({
    at: iso,
    by: z.enum(["page", "cli", "remote"]),
    command: z.string(),
    note: z.string().optional(),
    change: loggedChange.optional().meta({ description: "Absent for a line that holds none, such as one from an older Klyro or of a prompt." }),
  })
  .meta({ id: "SettingsHistoryEntry" });
export const settingsHistorySchema = z
  .strictObject({ entries: z.array(settingsHistoryEntry), more: z.boolean().meta({ description: "Whether the log has an older line." }) })
  .meta({ id: "SettingsHistoryView" });

const configField = z
  .strictObject({
    key: z.string(),
    group: z.string(),
    type: z.enum(["boolean", "integer", "number", "string", "enum", "list", "object"]),
    nullable: z.boolean(),
    choices: z.array(z.string()).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    value: z.string(),
    default: z.string().optional(),
    set: z.boolean(),
    signed: z.boolean(),
    looser: z.literal(true).optional(),
    readOnly: z.string().optional(),
  })
  .meta({ id: "ConfigField" });
export const configViewSchema = z
  .strictObject({ configFile: z.string(), stateDir: z.string(), fields: z.array(configField), file: z.string().meta({ description: "The config file as the server parsed it, as formatted JSON; {} with no file." }), passkey: z.boolean() })
  .meta({ id: "ConfigView" });

const runtimeStatusRow = z
  .strictObject({
    id: z.string(),
    kind: z.enum(RUNTIME_KINDS),
    displayName: z.string(),
    program: z.string().meta({ description: "The program Klyro runs, as the config names it." }),
    version: z.string().nullable(),
    used: z.boolean().meta({ description: "Whether a role, the blind pick or a helper agent uses it." }),
    state: z.enum(RUNTIME_STATES),
    sentence: z.string(),
    installHint: z.string().optional().meta({ description: "Where to get the program; only when it is missing." }),
    signIn: z.enum(SIGN_IN_STATES),
    sessions: z.strictObject({ signIn: z.enum(SIGN_IN_STATES), used: z.boolean() }).optional().meta({ description: "Only for a runtime whose sessions have a sign-in of their own." }),
  })
  .meta({ id: "RuntimeStatus" });
export const runtimesViewSchema = z.strictObject({ runtimes: z.array(runtimeStatusRow) }).meta({ id: "RuntimesView" });
const codeHostSignIn = z
  .strictObject({
    provider: z.literal("github"),
    uses: z.enum(SIGN_IN_SOURCES).nullable().meta({ description: "Where Klyro's own token comes from; never its value." }),
    state: z.enum(CODE_HOST_SIGN_IN_STATES).meta({ description: "Klyro's own sign-in; refused when GitHub answers 401." }),
    account: z.string().nullable().meta({ description: "The login GitHub names; only with ok." }),
    sessions: z.enum(SESSIONS_SIGN_IN).meta({ description: "Whether a session has a sign-in: only ever that of gh, never a variable." }),
    command: z.string().nullable().meta({ description: "What to type in a terminal to repair it." }),
    sentence: z.string(),
    installHint: z.string().nullable().meta({ description: "Where to get gh; only when it is not installed." }),
  })
  .meta({ id: "CodeHostSignIn" });
export const codeHostViewSchema = z.strictObject({ signIn: codeHostSignIn }).meta({ id: "CodeHostView" });
/** One config key; a key that weakens a safety check carries an assertion once a passkey is registered. */
export const configSetBody = z
  .strictObject({ key: z.string().min(1).max(100), value: z.string().max(4000), assertion: webauthnResponse.optional() })
  .meta({ id: "ConfigSetRequest" });
export const configSetResult = z.strictObject({ command: z.string(), config: configViewSchema }).meta({ id: "ConfigSetResult" });

const keyKind = z
  .strictObject({
    algorithm: z.string().describe("The algorithm of the passkey's key, by its name in Klyro's crypto inventory"),
    quantumSafe: z.boolean().describe("Whether that algorithm is quantum-safe; false is a classical key"),
  })
  .optional()
  .describe("The kind of the passkey's key; left out when its algorithm is not known");
const passkeyStatus = z.strictObject({ registered: z.boolean(), registeredAt: iso.optional(), keyKind }).meta({ id: "PasskeyStatus" });
export const remoteViewSchema = z
  .strictObject({
    enabled: z.boolean(),
    login: z.string().nullable(),
    localUrl: z.string(),
    remoteUrl: z.string().optional(),
    route: z.strictObject({ ok: z.boolean(), detail: z.string() }).optional(),
    httpsPort: z.number().int(),
    keys: z.array(z.strictObject({ id: z.string(), label: z.string(), origin: z.string(), registeredAt: iso, keyKind })),
    passkey: passkeyStatus,
    full: z.boolean(),
  })
  .meta({ id: "RemoteView" });

/** The actions `POST /admin/action` runs. */
const remoteActions = [
  z.strictObject({ id: z.literal("remote-setup"), httpsPort: z.number().int().min(1).max(65535).optional() }),
  remoteOffAction,
  remoteKeyRemoveAction,
] as const;
/** Only the localhost page signs and sends it, so `POST /sign/challenge` does not take it. That a key or proof is malformed is the handler's to say. */
const deviceKeyAddAction = z.strictObject({
  id: z.literal("device-key-add"),
  client: z.uuid(),
  publicKey: z.string().min(1).max(200),
  proof: z.string().min(1).max(200),
  label: z
    .string()
    .min(1)
    .max(MAX_KEY_LABEL)
    .superRefine((label, context) => {
      const problem = keyLabelProblem(label);
      if (problem !== undefined) context.addIssue({ code: "custom", message: problem });
    })
    .describe("What the owner calls the phone: 1 to 80 UTF-16 units, with no white space around it, no control character and no hidden mark"),
});
/** Only the localhost page signs these two, and `POST /admin/linear-key` alone runs them. */
const linearKeyActions = [
  z.strictObject({ id: z.literal("linear-key-set"), digest: z.string().regex(/^[0-9a-f]{64}$/, "must be a SHA-256 in lowercase hex").describe("The SHA-256 of the key in lowercase hex, never the key") }),
  z.strictObject({ id: z.literal("linear-key-remove") }),
] as const;
/** Only the localhost page signs it, and `POST /environments/value` alone runs it. The name may be the value typed in its place, so a refusal does not repeat it. */
const secretValueSetAction = z.strictObject({
  id: z.literal("secret-value-set"),
  name: z.string().regex(SECRET_NAME, "must be a secret's name").describe("The name the value is stored under"),
  digest: z.string().regex(/^[0-9a-f]{64}$/, "must be a SHA-256 in lowercase hex").describe("The SHA-256 of the value in lowercase hex, never the value"),
  replace: z.boolean().describe("Whether it replaces the value that is stored under the name"),
});
const seenProviders = { tracker: z.enum(TRACKER_IDS), linear: mappingSchema.nullable() };
const signedSeen = z.strictObject({ ...seenProviders, stops: z.array(z.string().max(300)).max(MAX_LINEAR_STOPS).nullable() }).describe("What the owner was shown, as `POST /admin/linear-plan` answered it");
/** Only the localhost page signs these two, and `POST /admin/linear-connection` alone runs them. */
const linearConnectionActions = [
  z.strictObject({ id: z.literal("linear-connect"), mapping: mappingSchema, seen: signedSeen }),
  z.strictObject({ id: z.literal("linear-disconnect"), seen: signedSeen }),
] as const;
const runtimeSignIn = {
  runtime: z.string().min(1).max(100).describe("The id of a configured runtime"),
  sessions: z.boolean().describe("true: the sign-in of Klyro's own sessions on it, where they have one of their own"),
};
const codeHostTarget = { provider: z.literal("github").describe("The code host to sign in to") };
/** An admin action to sign on the local page: those, and the ones with a route of their own. */
export const adminActionSchema = z
  .discriminatedUnion("id", [
    ...remoteActions,
    z.strictObject({ id: z.literal("passkey-replace") }),
    z.strictObject({ id: z.literal("remote-enroll") }),
    uninstallAction,
    deviceRevokeAction,
    clientRevokeAction,
    settleNoticeAction,
    signOutEverywhereAction,
    deviceKeyAddAction,
    ...linearKeyActions,
    secretValueSetAction,
    ...linearConnectionActions,
    z.strictObject({ id: z.literal("runtime-sign-in"), ...runtimeSignIn }),
    z.strictObject({ id: z.literal("code-host-sign-in"), ...codeHostTarget }),
  ])
  .meta({ id: "AdminAction" });
/** What the local page asks to sign: an admin action, a config key, a track switch, or the approval of a ticket's merge. */
export const adminChallengeBody = z
  .strictObject({
    action: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("admin"), action: adminActionSchema }),
      z.strictObject({ kind: z.literal("config"), key: z.string().min(1).max(100), value: z.string().max(4000) }),
      approveMergeAction,
      z.strictObject({ kind: z.literal("switch"), track: z.string().max(300), name: z.string().max(40), value: z.string().max(20) }),
    ]),
  })
  .meta({ id: "AdminChallengeRequest" });
/** A remote access action, with the passkey's assertion over exactly it once a passkey is registered. */
export const adminActionBody = z
  .strictObject({ action: z.discriminatedUnion("id", remoteActions), assertion: webauthnResponse.optional() })
  .meta({ id: "AdminActionRequest" });
export const adminResultSchema = z
  .strictObject({ command: z.string(), lines: z.array(z.string()), remote: remoteViewSchema })
  .meta({ id: "AdminResult" });
/** The devices signed in to either page, and the OAuth clients the owner approved. No token, hash, credential id, public key, network address or client's origin is in it. */
export const devicesSchema = z
  .strictObject({
    devices: z.array(
      z.strictObject({
        id: z.string(),
        kind: z.enum(["local-browser", "remote-browser"]).describe("The page it is for: the localhost page or the Tailscale page"),
        label: z.string(),
        enrolledAt: iso,
        lastSeenAt: iso,
        sessions: z.number().int().describe("How many live sessions it has"),
        current: z.boolean().describe("Whether this request came from it"),
        keyKind,
      }),
    ),
    clients: z
      .array(
        z.strictObject({
          id: z.string(),
          name: z.string().optional().describe("As the client gave it, escaped; Klyro did not check it. Left out when it gave none"),
          kind: z.enum(["app", "mcp"]).describe("The mobile app, by its address, or an MCP client"),
          page: z.enum(["localhost", "tailscale"]).describe("The page it was approved on"),
          redirectUris: z.array(z.string()),
          scopes: z.array(z.enum(["read", "records", "answer"])),
          approvedAt: iso,
          lastSeenAt: iso.optional().describe("Left out when it was never seen"),
          push: z
            .strictObject({ platform: z.enum(PUSH_PLATFORMS), registeredAt: iso })
            .optional()
            .describe("The app's phone for push notifications; left out when it registered none that counts, and when they could not be read"),
        }),
      )
      .optional()
      .describe("The approved OAuth clients; left out when they could not be read"),
    keys: z
      .array(
        z.strictObject({
          id: z.string(),
          client: z.string().describe("The id of the client whose key it is; a key whose client is gone signs nothing"),
          label: z.string().describe("What the owner calls the phone, escaped"),
          registeredAt: iso,
          keyKind,
        }),
      )
      .optional()
      .describe("The mobile app's signing keys; left out when they could not be read"),
  })
  .meta({ id: "Devices" });
/** Revoke or confirm one device or one approved client, sign out everywhere, or register the app's signing key, with the passkey's assertion over exactly it once a passkey is registered. */
export const devicesBody = z
  .strictObject({ action: z.discriminatedUnion("id", [deviceRevokeAction, clientRevokeAction, settleNoticeAction, signOutEverywhereAction, deviceKeyAddAction]), assertion: webauthnResponse.optional() })
  .meta({ id: "DevicesRequest" });
export const enrollResultSchema = z
  .strictObject({ command: z.string(), code: z.string(), expires: iso, url: z.string(), remote: remoteViewSchema })
  .meta({ id: "EnrollResult" });
export const linearKeyStatusSchema = z
  .discriminatedUnion("state", [
    z.strictObject({ state: z.literal("set") }),
    z.strictObject({ state: z.literal("none") }),
    z.strictObject({ state: z.literal("problem"), message: z.string().describe("What is wrong with the key file, never its content") }),
  ])
  .meta({ id: "LinearKeyStatus" });
export const linearKeySchema = z
  .strictObject({
    status: linearKeyStatusSchema,
    tracker: z.string().nullable().describe("providers.tracker; null when the config cannot be read"),
    tracks: z.array(z.string()).nullable().describe("The registered Linear tracks; null when they cannot be read"),
  })
  .meta({ id: "LinearKey" });
/** Sets or removes the Linear API key, with the passkey's assertion over the action: for a key, over its digest. */
export const linearKeyBody = z
  .discriminatedUnion("action", [
    z.strictObject({ action: z.literal("linear-key-set"), value: z.string().describe("The key: 1 to 512 characters from ! to ~. Spaces, tabs and one line end around it are dropped"), assertion: webauthnResponse.optional() }),
    z.strictObject({ action: z.literal("linear-key-remove"), assertion: webauthnResponse.optional() }),
  ])
  .meta({ id: "LinearKeyRequest" });
export const linearKeyResultSchema = z
  .strictObject({ command: z.string(), status: linearKeyStatusSchema, warning: z.string().optional().describe("The change is made, but settings.log has no line for it") })
  .meta({ id: "LinearKeyResult" });
export const linearTeamsSchema = z
  .strictObject({
    workspace: z.string().describe("The workspace's URL name"),
    teams: z.array(z.strictObject({ id: z.string(), prefix: z.string(), name: z.string() })).describe("Every team the key can read, sorted by prefix"),
    repos: z.array(z.string()).describe("The repos of the registered tracks and of the saved mapping, in lower case, sorted; without those of a file that cannot be read"),
  })
  .meta({ id: "LinearTeams" });
/** A team or a repo as typed; no answer repeats one that does not fit, since it may be the key. */
const typed = z.string().min(1).max(300);
/** Tests a team and a repo, or a disconnect. */
export const linearPlanBody = z
  .discriminatedUnion("action", [
    z.strictObject({ action: z.literal("linear-connect"), team: typed.describe("The team's prefix or id"), repo: typed.describe("owner/repo") }),
    z.strictObject({ action: z.literal("linear-disconnect") }),
  ])
  .meta({ id: "LinearPlanRequest" });
const disconnectPlan = z.strictObject({
  changes: z.boolean().describe("Whether a save would change a setting"),
  seen: z
    .strictObject({ ...seenProviders, stops: z.array(z.string()).nullable().describe("The registered Linear tracks a save stops; null when the tracks cannot be read") })
    .describe("The settings now and what a save stops, to sign with the action"),
});
const connectPlan = disconnectPlan.extend({
  mapping: mappingSchema,
  teamName: z.string(),
  replaces: z.boolean().describe("Whether it takes the place of another mapping"),
  note: z.string().optional().describe("Set when Klyro could not check that the owner may push to the repo"),
});
export const linearPlanSchema = z.union([connectPlan, disconnectPlan]).meta({ id: "LinearPlan" });
/** Saves what was tested, with the passkey's assertion over the action. */
export const linearConnectionBody = z
  .strictObject({ action: z.discriminatedUnion("id", linearConnectionActions), assertion: webauthnResponse.optional() })
  .meta({ id: "LinearConnectionRequest" });
export const linearConnectionResultSchema = z
  .strictObject({ command: z.string(), warning: z.string().optional().describe("The change is made, but settings.log has no line for it") })
  .meta({ id: "LinearConnectionResult" });
/** Starts one sign-in to an AI runtime, with the passkey's assertion over both fields. It names no program, argument, variable or folder. */
export const runtimeSignInBody = z.strictObject({ ...runtimeSignIn, assertion: webauthnResponse.optional() }).meta({ id: "RuntimeSignInRequest" });
export const runtimeSignInResultSchema = z
  .strictObject({
    run: z.string().describe("Opens the sign-in's terminal, once and within 30 seconds"),
    command: z.string().describe("The command that does the same in a terminal"),
    sentence: z.string().describe("What is signed in, for the owner"),
  })
  .meta({ id: "RuntimeSignInResult" });
/** Starts one sign-in to the code host, with the passkey's assertion over the provider. It names no program, argument, variable or host. */
export const codeHostSignInBody = z.strictObject({ ...codeHostTarget, assertion: webauthnResponse.optional() }).meta({ id: "CodeHostSignInRequest" });
/** A request whose only content is the passkey's assertion over it. */
export const signedBody = z.strictObject({ assertion: webauthnResponse.optional() }).meta({ id: "SignedRequest" });
export const passkeyReplaceResult = z
  .strictObject({ options: webauthnOptionsSchema })
  .meta({ id: "PasskeyReplaceResult" });

type Matches<S, T> = [Mutable<S>] extends [Mutable<T>] ? ([Mutable<T>] extends [Mutable<S>] ? true : false) : false;
type Assert<T extends true> = T;
export type AdminSchemaChecks = [
  Assert<Matches<z.infer<typeof settingsHistorySchema>, SettingsHistoryView>>,
  Assert<Matches<z.infer<typeof healthSchema>, HealthView>>,
  Assert<Matches<z.infer<typeof linearKeySchema>, LinearKeyView>>,
  Assert<Matches<z.infer<typeof linearTeamsSchema>, LinearTeamsView>>,
  Assert<Matches<z.infer<typeof connectPlan>, LinearConnectView>>,
  Assert<Matches<z.infer<typeof disconnectPlan>, LinearDisconnectView>>,
  Assert<Matches<z.infer<typeof healthActionResultSchema>, ActionResult>>,
  Assert<Matches<NonNullable<z.infer<typeof jobsRunSchema>["run"]>, JobsRun>>,
  Assert<Matches<z.infer<typeof improveSchema>, ImproveView>>,
  Assert<Matches<z.infer<typeof memoryDigestSchema>, MemoryDigestView>>,
  Assert<Matches<z.infer<typeof memoryViewSchema>, MemoryView>>,
  Assert<Matches<z.infer<typeof memoryFactRow>, MemoryFactRow>>,
  Assert<Matches<z.infer<typeof memoryRulingChallengeSchema>, MemoryRulingChallenge>>,
  Assert<Matches<z.infer<typeof memoryRetireChallengeSchema>, MemoryRetireChallenge>>,
  Assert<Matches<z.infer<typeof memoryRulingResultSchema>, MemoryRulingResult>>,
  Assert<Matches<z.infer<typeof activityViewSchema>, ActivityView>>,
  Assert<Matches<z.infer<typeof sbomsViewSchema>, SbomsView>>,
  Assert<Matches<z.infer<typeof configViewSchema>, ConfigView>>,
  Assert<Matches<z.infer<typeof runtimesViewSchema>, RuntimesView>>,
  Assert<Matches<z.infer<typeof codeHostViewSchema>, CodeHostView>>,
  Assert<Matches<z.infer<typeof remoteViewSchema>, RemoteView>>,
  Assert<Matches<z.infer<typeof passkeyStatus>, PasskeyStatus>>,
  Assert<Matches<z.infer<typeof devicesSchema>, DevicesView>>,
  // The Health page's lists of causes and actions are the clerk's own.
  Assert<Matches<(typeof STALL_FIX_CAUSES)[number], (typeof STALL_CAUSES)[number]>>,
  Assert<Matches<(typeof STALL_FIX_ACTIONS)[number], StallFix["action"]>>,
  // A runtime's states are the probe's verdicts and the two that src/runtimes/status.ts adds.
  Assert<Matches<Exclude<RuntimeState, "failed" | "unusable">, RuntimeVerdict["kind"]>>,
];
