import { readFile } from "node:fs/promises";
import { z } from "zod";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { RESULT_ACCEPTED_KEY, SKIPPABLE_GATES } from "../gates.js";
import { ACTIVITY_STATES } from "../sessions/activity-states.js";
import { SECRET_RESTART_FAILED_KEY } from "./secret-answers.js";
import { MISUSE_TOLD_KEY } from "./secret-misuse.js";

const headSince = z.strictObject({ head: z.string(), since: z.number() });

const escalationSchema = z.strictObject({
  /** The track it is about. A failure on `main` is on none and says `triage`; `ticket` names its issue. */
  track: z.string(),
  ticket: z.string().optional(),
  session: z.string(),
  /** The session's activity state and since when (epoch ms) when it was raised; the page shows it only while both still hold. */
  state: z.string(),
  since: z.number(),
  /** When the clerk raised it to the owner. */
  at: z.number(),
  text: z.string(),
  /** Why a merge question could not be posted (`errorReason`: one line, escaped, cut); the page shows it, so it never reads it back from `text`. */
  reason: z.string().optional(),
  /** "stall": raised by the stall watchdog (src/pipeline/watchdog.ts); the page shows its text alone. */
  kind: z.literal("stall").optional(),
});

/** Something the clerk raised: to the owner, or for the Health page when only a manager can act (see `forManager`). */
export type Escalation = z.infer<typeof escalationSchema>;

/** Starts the key of a stuck worker or a PR stuck in review that only its manager can help, or of a manager that did not brief a short track's tickets: the Health page names it, and the Inbox gives it no item. */
const MANAGER_KEY = "manager:";

export function managerKey(key: string): string {
  return `${MANAGER_KEY}${key}`;
}

/** Each escalation with its key in `escalated`, and whether it is its manager's to clear, not the owner's. */
export function escalationsOf(state: Pick<ClerkState, "escalated">): Array<Escalation & { readonly key: string; readonly forManager: boolean }> {
  return Object.entries(state.escalated).map(([key, e]) => ({ ...e, key, forManager: key.startsWith(MANAGER_KEY) }));
}

const trustEntrySchema = z.strictObject({
  /** When the clerk created the entry (epoch ms). */
  at: z.number(),
  /** The session instance the decision names, copied from its `trust`. */
  session: z.string(),
  startedAt: z.string(),
  /** When a key was sent for it, or, with `standing` at `gates.folderTrust`, when the clerk was about to send one: that record is saved before the key, so it does not prove a key went out. No second press follows either way. */
  sent: z.number().optional(),
  /** When a clerk run first saw that session instance not at the trust prompt; it ends the retry window. */
  left: z.number().optional(),
  /** The don't-trust steps, once done. */
  stopped: z.number().optional(),
  held: z.number().optional(),
  /** Under `standing-<trust id>`: the id of the standing approval the clerk pressed under, or tried to, or `gates.folderTrust`. */
  standing: z.string().optional(),
  /** When a standing press failed before any key was sent; one more try follows, then a per-folder question. */
  standingFailed: z.number().optional(),
});

/** Why a session that should be working is not (src/pipeline/watchdog.ts, SPEC "Stall watchdog"). */
export const STALL_CAUSES = [
  "folder-trust",
  "permission-prompt",
  "menu",
  "owner-error",
  "api-error",
  "usage-limit",
  "runtime-login",
  "gh-login",
  "passkey",
  "unsent-prompt",
  "review-finding",
  "ready-short",
  "unclassified",
] as const;
export type StallCause = (typeof STALL_CAUSES)[number];

/**
 * One stall the watchdog follows (src/pipeline/watchdog.ts), keyed
 * `session:<name>` or `track:<track>`, lowercased. Every threshold counts
 * from `since`; a new cause or `head` starts it over.
 */
const stallSchema = z.strictObject({
  cause: z.enum(STALL_CAUSES),
  ownerOnly: z.boolean(),
  track: z.string(),
  session: z.string().optional(),
  role: z.enum(["worker", "manager"]).optional(),
  ticket: z.string().optional(),
  /** The `activity.since` of the state last classified. */
  activitySince: z.number().optional(),
  /** The clerk run's `now` when this entry was made. */
  since: z.number(),
  /** What keeps it the same stall: an API error run, the tickets of a short track, or the PR's head. */
  head: z.string().optional(),
  /** On a review-finding entry: the session's automatic messages still pending in `stallFixes`, counted each run. */
  fixes: z.number().int().min(0).default(0),
  lastFixAt: z.number().optional(),
  /** When its "Needs you" item was first written. */
  raisedAt: z.number().optional(),
  /** The id of the decision posted for it. */
  decision: z.string().optional(),
  /**
   * When it became a health issue, and the session's activity state then. No screen text is kept: the
   * `stalls` check reads the screen when it runs. Not strict, so the `lines` an older file kept are dropped.
   */
  health: z.object({ at: z.number(), state: z.enum(ACTIVITY_STATES).optional() }).optional(),
});

export type StallEntry = z.infer<typeof stallSchema>;

/** The watchdog entries marked as a health issue: a stalled session with nothing the watchdog could name. The doctor and the Now page both list these. */
export function healthStalls(watchdog: Readonly<Record<string, StallEntry>>): StallEntry[] {
  return Object.values(watchdog).filter((e) => e.health !== undefined && e.session !== undefined);
}

/** One automatic fix or report of the stall watchdog, in `stallFixes` (src/pipeline/watchdog.ts). Holds Klyro-made names, refs and SHAs only. */
const stallFixSchema = z.strictObject({
  /** The clerk run's `now`. */
  at: z.number(),
  session: z.string(),
  track: z.string(),
  ticket: z.string().optional(),
  pr: z.string().optional(),
  head: z.string().optional(),
  cause: z.enum(STALL_CAUSES),
  action: z.enum(["message", "report", "raise", "restart"]),
  /** One of the watchdog's fixed texts. */
  what: z.string(),
  outcome: z.enum(["pending", "cleared", "not-cleared", "raised", "ended", "reported"]),
  outcomeAt: z.number().optional(),
  /** On a `raise` entry: the number of messages that did not clear, or of restarts. */
  count: z.number().int().min(1).optional(),
});

export type StallFix = z.infer<typeof stallFixSchema>;

/**
 * Settled fix log entries older than this are dropped, and at most
 * STALL_FIXES_KEPT entries are kept, the newest settled ones after the open
 * ones. An open entry (a pending message or a raise) stays until the watchdog
 * settles it, since it counts toward the stop rule and the next nudge; there
 * are at most a few per live session.
 */
export const STALL_FIX_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const STALL_FIXES_KEPT = 100;

const reviewSeenSchema = z.strictObject({
  /** When this entry was last updated. */
  at: z.number(),
  /** Id and submittedAt of the newest writer changes-requested review seen ("" for none). */
  review: z.string(),
  reviewAt: z.string(),
  /** Every review thread id seen on this PR. */
  threads: z.array(z.string()),
  /** Thread ids seen resolved and not reopened since. */
  resolved: z.array(z.string()),
  /** When the clerk last saw a new review, a new thread or a reopen on this PR; 0 for never. */
  markAt: z.number(),
});

const mergeHoldSchema = z.strictObject({
  /** When the clerk held the ticket (epoch ms). */
  at: z.number(),
  /** The id of the merge question the clerk posted for this hold; the Now page trusts only this id. */
  question: z.string().optional(),
});

/** A ticket the clerk holds for the owner's merge approval. */
export type MergeHold = z.infer<typeof mergeHoldSchema>;

const gateRecordSchema = z.strictObject({
  /** When the clerk stored it, right before its merge call (epoch ms). */
  at: z.number(),
  track: z.string(),
  ticket: z.string(),
  pr: z.string(),
  /** The head the clerk merges; a PR merged at another one is not this merge. */
  head: z.string(),
  /** The gate that let the merge go ahead. */
  gate: z.enum(SKIPPABLE_GATES),
  /** The comment to post on the PR (src/gates.ts). */
  line: z.string(),
  /** GitHub has the PR merged at `head`: only then is the record written. */
  confirmed: z.boolean(),
});

/** A merge that skipped a gate, waiting for its comment on the PR. */
export type GateRecord = z.infer<typeof gateRecordSchema>;

const stateSchema = z.strictObject({
  version: z.literal(1),
  /** Dedupe keys of events already written, with when, so each is sent once. */
  sent: z.record(z.string(), z.number()).default({}),
  /** Per PR: since when it has been ready to merge on this head. */
  readySince: z.record(z.string(), headSince).default({}),
  /** Per PR: since when GitHub has blocked an approved, green PR on this head. */
  blockedSince: z.record(z.string(), headSince).default({}),
  /** Per PR: since when its head has been green without passing the quality gate or, under `<pr>#scenario`, the scenario, or, under `<pr>#review`, since when it has waited in review with no approval on its head. */
  gateMissingSince: z.record(z.string(), headSince).default({}),
  /** Tickets the clerk moved to held to ask the owner about a merge. An older file holds only the time, as a plain number. */
  heldForMerge: z.record(z.string(), z.union([mergeHoldSchema, z.number().transform((at): MergeHold => ({ at }))])).default({}),
  /** Per working ticket: when the clerk first saw it without a live worker or a PR. */
  workerMissing: z.record(z.string(), z.number()).default({}),
  /** Events that could not be written yet, per track; written first on the next run. */
  outbox: z
    .array(z.strictObject({ track: z.string(), event: z.record(z.string(), z.unknown()) }))
    .default([]),
  /** Owner merge approvals, keyed `<pr>@<head sha>`: a push makes them stale. */
  approvals: z.record(z.string(), z.number()).default({}),
  /**
   * Merges that skipped a gate the owner loosened, keyed by the lowercased PR,
   * until their comment is posted. The key is there only while one waits, so a
   * Klyro from before it still reads the file of a track with the default switches.
   */
  gateRecords: z.record(z.string(), gateRecordSchema).optional(),
  /** Stuck sessions and PRs, keyed by cause (with `managerKey` when it is the manager's to clear); rebuilt on each run. */
  escalated: z.record(z.string(), escalationSchema).default({}),
  /**
   * Each ticket as last read from GitHub, keyed by its lowercased ref, so the
   * session watch runs on local inputs even when GitHub cannot be reached.
   */
  tickets: z
    .record(
      z.string(),
      z.strictObject({
        track: z.string(),
        status: z.string(),
        closed: z.boolean(),
        /** It has an open PR whose checks are still running: a worker that waits on them is not idle. */
        ciPending: z.boolean(),
        /** Its open PR as this clerk run read it; a run that could not reach GitHub keeps the last one. */
        pull: z.strictObject({ pr: z.string(), head: z.string(), approved: z.boolean(), changesRequested: z.boolean() }).optional(),
      }),
    )
    .default({}),
  /** Per PR: the dependencies its head adds or changes, read once per push. */
  dependencies: z.record(z.string(), z.strictObject({ head: z.string(), at: z.number(), changes: z.array(z.string()) })).default({}),
  /**
   * Per PR: the names of its head's files, read once per push, with whether
   * the list reached GitHub's cap. The sensitive-path gate matches them
   * against the current list on every run, so a new glob applies at once.
   */
  pullFiles: z.record(z.string(), z.strictObject({ head: z.string(), at: z.number(), names: z.array(z.string()), capped: z.boolean() })).default({}),
  /**
   * Per PR: the digest of its brief's scenario ("" for none) as last read
   * while the owner was the brief's last editor, so a waiting PR does not
   * check it on every run. Before a merge it is checked against that run's
   * fresh read of the brief.
   */
  scenarios: z.record(z.string(), z.strictObject({ head: z.string(), at: z.number(), digest: z.string() })).default({}),
  /** Per PR: the last cause sent as `scenario-missing` on this head, so one that goes away is told again if it comes back. */
  scenarioTold: z.record(z.string(), z.strictObject({ head: z.string(), at: z.number(), cause: z.string() })).default({}),
  /**
   * Per ticket, keyed by its lowercased ref: the head commits of the owner's
   * PRs for it as last read. The janitor counts a branch as pushed when its
   * tip is one of them, after GitHub deleted the merged branch.
   */
  pullHeads: z.record(z.string(), z.strictObject({ at: z.number(), heads: z.array(z.string()) })).default({}),
  /** Per trust decision id: what the clerk did about it (src/pipeline/trust.ts). */
  trust: z.record(z.string(), trustEntrySchema).default({}),
  /** The stall watchdog's entries (src/pipeline/watchdog.ts). */
  watchdog: z.record(z.string(), stallSchema).default({}),
  /** The stall watchdog's fix log, oldest first: messages, reports and raises, with how each turned out. */
  stallFixes: z.array(stallFixSchema).default([]),
  /**
   * Per PR, keyed by its lowercased ref: the review activity seen last run,
   * so a new changes-requested review, a new review thread or a reopened one
   * on the same head wakes the worker. Ids only, never review text.
   */
  reviewSeen: z.record(z.string(), reviewSeenSchema).default({}),
});

export type ReviewSeen = z.infer<typeof reviewSeenSchema>;

export type ClerkState = z.infer<typeof stateSchema>;

/** Each clerk hold by lowercased ticket ref: the open PR last read for the ticket, the merge question recorded on the hold, and whether `approve-merge` was given on that PR's current head. */
export type MergeHolds = ReadonlyMap<string, { readonly pr?: string; readonly question?: string; readonly approved?: true }>;

/** What the Now page reads of the clerk's holds. */
export function mergeHolds(state: Pick<ClerkState, "heldForMerge" | "tickets" | "approvals">): MergeHolds {
  return new Map(
    Object.entries(state.heldForMerge).map(([key, { question }]) => {
      const pull = state.tickets[key]?.pull;
      const approved = pull !== undefined && state.approvals[approvalKey(pull.pr, pull.head)] !== undefined;
      return [key.toLowerCase(), { ...(pull !== undefined ? { pr: pull.pr } : {}), ...(question !== undefined ? { question } : {}), ...(approved ? { approved } : {}) }];
    }),
  );
}

/** Dedupe keys older than this are dropped, so the file stays small; the keys of results accepted under `gates.acceptResults` stay. */
export const SENT_RETENTION_MS = 30 * 24 * 60 * 60_000;

export function emptyState(): ClerkState {
  return { version: 1, sent: {}, readySince: {}, blockedSince: {}, gateMissingSince: {}, heldForMerge: {}, workerMissing: {}, outbox: [], approvals: {}, escalated: {}, tickets: {}, dependencies: {}, pullFiles: {}, scenarios: {}, scenarioTold: {}, pullHeads: {}, trust: {}, watchdog: {}, stallFixes: [], reviewSeen: {} };
}

/**
 * The clerk's memory between runs, in `<state>/clerk.json`. Losing it sends
 * some events again and restarts settle windows. A ticket the clerk held for
 * a merge approval then reads as an owner's hold and stays held until the
 * owner sets it back to review.
 */
export class ClerkStateStore {
  constructor(private readonly file: string) {}

  async read(): Promise<ClerkState> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return emptyState();
      throw error;
    }
    try {
      const parsed = stateSchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through: a broken file starts over
    }
    return emptyState();
  }

  async write(state: ClerkState, now: number): Promise<void> {
    for (const [key, at] of Object.entries(state.sent)) {
      // Kept for good: it is what stops Klyro from accepting the same result again after a reopen.
      if (key.startsWith(RESULT_ACCEPTED_KEY)) continue;
      // `misuseEvents` removes these with their entry. A save before it runs, after a month without a run, would send old events again.
      if (key.startsWith(MISUSE_TOLD_KEY)) continue;
      // The step removes these once the decision is settled. Without one, a restart that failed would be tried again.
      if (key.startsWith(SECRET_RESTART_FAILED_KEY)) continue;
      if (now - at > SENT_RETENTION_MS) delete state.sent[key];
    }
    for (const map of [state.approvals, state.workerMissing]) {
      for (const [key, at] of Object.entries(map)) if (now - at > SENT_RETENTION_MS) delete map[key];
    }
    // Timers of PRs that closed or merged elsewhere.
    for (const map of [state.readySince, state.blockedSince, state.gateMissingSince]) {
      for (const [key, entry] of Object.entries(map)) if (now - entry.since > SENT_RETENTION_MS) delete map[key];
    }
    for (const [key, entry] of Object.entries(state.dependencies)) if (now - entry.at > SENT_RETENTION_MS) delete state.dependencies[key];
    for (const [key, entry] of Object.entries(state.pullFiles)) if (now - entry.at > SENT_RETENTION_MS) delete state.pullFiles[key];
    for (const map of [state.scenarios, state.scenarioTold]) {
      for (const [key, entry] of Object.entries(map)) if (now - entry.at > SENT_RETENTION_MS) delete map[key];
    }
    for (const [key, entry] of Object.entries(state.pullHeads)) if (now - entry.at > SENT_RETENTION_MS) delete state.pullHeads[key];
    for (const [key, entry] of Object.entries(state.trust)) if (now - entry.at > SENT_RETENTION_MS) delete state.trust[key];
    const open = (f: StallFix): boolean => f.outcome === "pending" || f.outcome === "raised";
    const openCount = state.stallFixes.filter(open).length;
    const settled = state.stallFixes.filter((f) => !open(f) && now - f.at <= STALL_FIX_RETENTION_MS);
    const kept = new Set(openCount >= STALL_FIXES_KEPT ? [] : settled.slice(-(STALL_FIXES_KEPT - openCount)));
    state.stallFixes = state.stallFixes.filter((f) => open(f) || kept.has(f));
    for (const [key, entry] of Object.entries(state.reviewSeen)) if (now - entry.at > SENT_RETENTION_MS) delete state.reviewSeen[key];
    if (state.gateRecords !== undefined && Object.keys(state.gateRecords).length === 0) delete state.gateRecords;
    await writeFileAtomic(this.file, `${JSON.stringify(state, null, 2)}\n`);
  }
}

export function approvalKey(pull: string, headSha: string): string {
  return `${pull.toLowerCase()}@${headSha}`;
}

/** The sent key of the question whether to merge this PR at this head: the owner was asked once it is there. */
export function mergeQuestionKey(pull: string, headSha: string): string {
  return `merge-needs-approval:${pull.toLowerCase()}:${headSha}`;
}
