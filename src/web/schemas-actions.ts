import { z } from "zod";
import { isMisuseSeen, WORKER_SESSION } from "../egress/misuse.js";
import { MAX_MESSAGE } from "./shared.js";
import { MAX_DISMISSED_FINDINGS, MAX_TICKET_FINDINGS, NEED_ACTIONS } from "./shared-actions.js";
import type { AwayResult, AwayView, CommandResult } from "./shared-actions.js";
import type { Assert, Matches } from "./schema-checks.js";

/**
 * Bodies and answers of the owner's action routes (tracks, sessions, tickets,
 * findings, withdrawing a decision, running the runner and the clerk, away
 * mode). Kept apart from schemas.ts; the route table in api.ts uses both.
 */

const iso = z.string().describe("ISO 8601 time");
/** `owner/repo#n` or an issue URL, as `klyro` takes it. */
const issue = z.string().trim().min(1).max(300);
/** A session's name, as `klyro session list` shows it. */
const session = z.string().trim().min(1).max(120);

export const ownerActionSchema = z
  .strictObject({ id: z.enum(NEED_ACTIONS), label: z.string(), session: z.string().optional(), role: z.string().optional(), issue: z.string().optional(), track: z.string().optional(), status: z.string().optional(), notice: z.string().optional(), commit: z.string().optional(), seen: z.string().optional(), draft: z.string().optional(), number: z.number().int().min(1).optional() })
  .meta({ id: "OwnerAction" });

export const actionResultSchema = z
  .strictObject({ command: z.string(), text: z.string(), lines: z.array(z.string()).optional(), screen: z.string().optional(), session: z.string().optional() })
  .meta({ id: "ActionResult" });

export const trackIssueBody = z.strictObject({ issue }).meta({ id: "TrackIssueRequest" });
/** `name` is only bounded here: `checkTrackName` (src/tracks/name.ts) has the rule and says why it refuses one. */
export const trackNameBody = z.strictObject({ issue, name: z.string().max(1000) }).meta({ id: "TrackNameRequest" });
/** `track`, for a worker only, as in the CLI: the track its ticket belongs to, so its questions reach that track's manager. */
export const sessionStartBody = z
  .strictObject({ role: z.enum(["manager", "worker"]), issue, track: issue.optional() })
  .refine((b) => b.role === "worker" || b.track === undefined, { message: "only a worker takes a track", path: ["track"] })
  .meta({ id: "SessionStartRequest" });
export const sessionStopBody = z
  .strictObject({ session, keepWorktree: z.boolean().default(false), force: z.boolean().default(false) })
  .meta({ id: "SessionStopRequest" });
export const sessionSendBody = z.strictObject({ session, text: z.string().trim().min(1).max(MAX_MESSAGE) }).meta({ id: "SessionSendRequest" });
export const sessionChooseBody = z.strictObject({ session, option: z.number().int().min(1).max(9) }).meta({ id: "SessionChooseRequest" });
export const sessionPeekBody = z.strictObject({ session, lines: z.number().int().min(1).max(500).default(40) }).meta({ id: "SessionPeekRequest" });
export const ticketStatusBody = z.strictObject({ issue, status: z.string().max(20) }).meta({ id: "TicketStatusRequest" });
export const ticketIssueBody = z.strictObject({ issue }).meta({ id: "TicketIssueRequest" });
export const withdrawBody = z.strictObject({ reason: z.string().trim().min(1).max(500) }).meta({ id: "WithdrawRequest" });
/** A finding's id, as `klyro finding list` shows it. */
const findingId = z.string().regex(/^N-[0-9a-f]{6}$/);
/** Further findings for the same action, at most `most` with the first one. */
const otherFindings = (most: number) => z.array(findingId).max(most - 1).optional();
export const findingPromoteBody = z.strictObject({ id: findingId, others: otherFindings(MAX_TICKET_FINDINGS), track: issue }).meta({ id: "FindingPromoteRequest" });
export const findingDismissBody = z.strictObject({ id: findingId, others: otherFindings(MAX_DISMISSED_FINDINGS), reason: z.string().trim().min(1).max(500) }).meta({ id: "FindingDismissRequest" });
/** `seen` is the text the item's button carries. */
export const misuseSettleBody = z
  .strictObject({ session: z.string().regex(WORKER_SESSION, "must be a worker's session"), seen: z.string().max(100).refine(isMisuseSeen, "must be the text the item gave") })
  .meta({ id: "MisuseSettleRequest" });
export const runnerBody = z.strictObject({ peek: z.boolean().default(false) }).meta({ id: "RunnerRequest" });
export const clerkBody = z.strictObject({ dryRun: z.boolean().default(false) }).meta({ id: "ClerkRequest" });

/** What a remote device signs to turn away mode on or off. */
export const awayAction = z.strictObject({ kind: z.literal("away"), on: z.boolean() });
/** Turning away mode on or off; over Tailscale it carries an assertion signing `{ "kind": "away", "on": … }`. */
export const awayBody = z
  .strictObject({ on: z.boolean(), assertion: z.record(z.string(), z.unknown()).describe("A WebAuthn assertion, as JSON").optional() })
  .meta({ id: "AwayRequest" });

/** What a remote device signs to put a ticket ahead of the others or take that back. */
export const ticketPriorityAction = z.strictObject({ kind: z.literal("ticket-priority"), issue, on: z.boolean() });
/** Over Tailscale it carries an assertion signing `{ "kind": "ticket-priority", "issue": …, "on": … }`, the issue as `owner/repo#n`. */
export const ticketPriorityBody = z
  .strictObject({ issue, on: z.boolean(), assertion: z.record(z.string(), z.unknown()).describe("A WebAuthn assertion, as JSON").optional() })
  .meta({ id: "TicketPriorityRequest" });

/** What a passkey signs to approve the merge of a ticket's PR. */
export const approveMergeAction = z.strictObject({ kind: z.literal("approve-merge"), issue });
/** Once the Mac has a passkey it carries an assertion signing `{ "kind": "approve-merge", "issue": … }`, the issue as `owner/repo#n`. */
export const ticketApproveMergeBody = z
  .strictObject({ issue, assertion: z.record(z.string(), z.unknown()).describe("A WebAuthn assertion, as JSON").optional() })
  .meta({ id: "TicketApproveMergeRequest" });

export const awaySchema = z
  .strictObject({
    away: z.boolean(),
    why: z.enum(["flag", "hours"]).optional(),
    since: iso.optional(),
    hours: z.strictObject({ start: z.string(), end: z.string() }).nullable(),
    timeZone: z.string(),
  })
  .meta({ id: "AwayView" });
export const awayResultSchema = z.strictObject({ command: z.string(), away: awaySchema }).meta({ id: "AwayResult" });

// Compile-time checks (schema-checks.ts): each answer schema describes the type the page reads.
export type ActionSchemaChecks = [
  Assert<Matches<z.infer<typeof actionResultSchema>, CommandResult>>,
  Assert<Matches<z.infer<typeof awaySchema>, AwayView>>,
  Assert<Matches<z.infer<typeof awayResultSchema>, AwayResult>>,
];
