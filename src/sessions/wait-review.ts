import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import type { CodeHost, HeadChecks, ReviewerComment, ReviewSnapshot, SeenReview } from "../codehost/codehost.js";
import { readBudget } from "../github/budget.js";
import { budgetLow, guardLogLine, noteOnce, resetTime } from "../github/budget-guard.js";
import { getLinked } from "../github/linked-cache.js";
import { type ChangeRef, changeRepoKey, formatChangeRef, formatTicketRef, parseTicketRef, sameTicket, ticketRepoKey } from "../refs.js";
import { Refusal } from "../refusal.js";
import { sessionDir } from "./activity.js";
import { SessionRegistry } from "./registry.js";

export type { HeadChecks, ReviewerComment, ReviewSnapshot, SeenReview } from "../codehost/codehost.js";

/**
 * `klyro worker wait-review`: a worker waits, in code, for the review of its
 * PR's head, so it picks the review up within one poll of it landing instead
 * of waiting for the clerk's next run (SPEC "Waiting for a review").
 *
 * It spends no model tokens: the worker runs it as a background shell and
 * Claude Code wakes the session when it exits. While it waits it makes one
 * small GraphQL read per poll: every minute for its first 10 minutes, then
 * every 2 minutes, since every Klyro job shares the owner's one API budget.
 * It stops when a review lands, an approval stands or a reviewer posts only a
 * comment and the head's checks are done, when the PR is merged or closed, or
 * at its timeout.
 */

/** Time between reads of the PR, for the first WAIT_SLOW_AFTER_MS of a wait. */
export const WAIT_POLL_MS = 60_000;
/** Time between reads once a wait has run WAIT_SLOW_AFTER_MS. */
export const WAIT_SLOW_POLL_MS = 120_000;
/** How long a wait reads every WAIT_POLL_MS before it slows to WAIT_SLOW_POLL_MS. */
export const WAIT_SLOW_AFTER_MS = 10 * 60_000;
/** How long a wait lasts by default before it gives up. */
export const WAIT_TIMEOUT_MS = 30 * 60_000;
/** The longest wait a worker may ask for: a background shell should not outlive the review by hours. */
export const WAIT_TIMEOUT_MAX_MS = 120 * 60_000;
/** Once a review or a reviewer's comment landed, or an approval showed on the head, how long to wait more for the head's checks before saying they still run. */
export const CHECKS_GRACE_MS = 10 * 60_000;
/** Failed reads in a row a wait rides out (a 502, a rate-limit answer) before it gives up. */
export const MAX_READ_FAILURES = 5;

export type WaitOutcome =
  | { readonly kind: "reviewed"; readonly snapshot: ReviewSnapshot; readonly fresh: readonly SeenReview[] }
  | { readonly kind: "approved"; readonly snapshot: ReviewSnapshot }
  /** A reviewer posted a comment and no review; never an approval. */
  | { readonly kind: "commented"; readonly snapshot: ReviewSnapshot; readonly comments: readonly ReviewerComment[] }
  | { readonly kind: "merged" | "closed"; readonly snapshot: ReviewSnapshot }
  | { readonly kind: "timeout"; readonly snapshot: ReviewSnapshot };

export interface WaitDeps {
  readonly read: () => Promise<ReviewSnapshot>;
  readonly clock: Clock;
  readonly timeoutMs?: number;
  /**
   * The budget guard: the owner's GitHub budget below its share, with its
   * reset in epoch seconds, or undefined. Asked before every read; a low
   * answer sleeps until BUDGET_RESET_SLACK_MS past the reset, never past the timeout.
   */
  readonly budget?: () => BudgetAnswer | Promise<BudgetAnswer>;
  /**
   * The ids of the changes-requested reviews an earlier wait of this session
   * already printed. A changes-requested review on the head that is not among
   * them counts as new even though it was there when the wait began.
   */
  readonly told?: ReadonlySet<string>;
  /**
   * The wait follows a review request with nothing to push: a changes-requested
   * review already on the head counts as new only when it was submitted at or
   * after the PR author's newest comment, which is that request or came after it.
   * A reviewer's comment newer than that one counts as new too.
   */
  readonly afterRequest?: boolean;
}

type BudgetAnswer = { readonly resource: string; readonly reset: number } | undefined;

/** How long after a low budget's reset a wait reads again. */
export const BUDGET_RESET_SLACK_MS = 10_000;

/**
 * The budget guard as `klyro worker wait-review` asks it: reads the budget
 * record before each PR read. On the first low answer of a budget window it
 * logs once with noteOnce and writes one line through `write` (stderr).
 */
export function waitBudget(stateDir: string, clock: Clock, percent: number, write: (line: string) => void): () => Promise<BudgetAnswer> {
  const told = new Set<string>();
  return async () => {
    // At 0 the guard is off and reads no budget record.
    if (percent === 0) return undefined;
    const now = clock.now();
    const low = budgetLow(await readBudget(stateDir, now), now, percent);
    if (low === undefined) return undefined;
    const key = `${low.resource}-${low.reset}`;
    if (!told.has(key)) {
      told.add(key);
      noteOnce(stateDir, "wait-review", low.resource, low.reset, guardLogLine(now, "wait-review", low, percent, "wait-review sleeps until the reset"));
      write(`GitHub's ${low.resource} budget is below ${percent}%; waiting until ${resetTime(low.reset)} UTC before reading\n`);
    }
    return low;
  };
}

/**
 * Waits until a review that was not there when the wait began lands on the
 * PR's current head and the head's checks are done. A review counts once two
 * reads in a row show the same reviews, since a reviewer may post several at
 * once. A new head while waiting starts the count again for that head. A
 * changes-requested review already on the head that no earlier wait printed
 * (`told`) counts as new: the reviewer can answer a push before the worker
 * starts its wait. After a review request (`afterRequest`) it does not when
 * it is older than the request.
 *
 * An approval that is not a new review ends the wait only once the head's
 * checks are settled, since GitHub moves an approval to a new head while that
 * head's own review still runs. A new review goes before it.
 *
 * A reviewer that keeps an open finding and has nothing new to say on a line
 * posts only its summary comment, and no review. Such a comment ends the wait
 * too, under the rules of CommentHold, when there is no new review and no
 * approval on the head.
 */
export async function waitForReview(deps: WaitDeps): Promise<WaitOutcome> {
  const timeoutMs = deps.timeoutMs ?? WAIT_TIMEOUT_MS;
  const start = deps.clock.now();
  // A low budget before the first read: sleep to the reset; at the timeout, read once and end on what it shows.
  const ended = await sleptPastTimeout(deps, start, timeoutMs);
  let snapshot = await deps.read();
  if (snapshot.state !== "open") return { kind: snapshot.state, snapshot };
  const approvedAtStart = approvedOnHead(snapshot);
  if (ended) return { kind: approvedAtStart ? "approved" : "timeout", snapshot };
  // Reviews there before the wait began never count, except a changes-requested one on the head that no
  // earlier wait printed; a reviewer's later ones on the same head do.
  // An approval already on the head answers every review of the first read, so none of them counts.
  const told = deps.told ?? new Set<string>();
  const requestedAt = snapshot.authorCommentedAt;
  const answered = (r: SeenReview) => told.has(r.id) || (deps.afterRequest === true && beforeRequest(r, requestedAt));
  const standing = (r: SeenReview) => r.state === "CHANGES_REQUESTED" && r.commit === snapshot.headSha && !answered(r);
  const before = new Set(snapshot.reviews.filter((r) => approvedAtStart || !standing(r)).map((r) => r.id));
  const first = freshOnHead(snapshot, before);
  // The first read counts as the first of the two reads that settle a standing review.
  let previous: string | undefined = first.length > 0 ? reviewsKey(snapshot.headSha, first) : undefined;
  let landedAt: number | undefined = first.length > 0 ? start : undefined;
  let failures = 0;
  const approval = new ApprovalHold();
  const comments = new CommentHold(
    snapshot,
    start,
    (c) => deps.afterRequest === true && !approvedAtStart && Date.parse(c.at) > Date.parse(requestedAt ?? ""),
  );
  if (approvedAtStart && approval.settled(snapshot, deps.clock.now())) return { kind: "approved", snapshot };
  // At the timeout an approval on the head ends the wait as approved, unless a new review goes before it.
  const atTimeout = (): WaitOutcome => ({ kind: approvedOnHead(snapshot) && freshOnHead(snapshot, before).length === 0 ? "approved" : "timeout", snapshot });
  for (;;) {
    const elapsed = deps.clock.now() - start;
    if (elapsed >= timeoutMs) return atTimeout();
    // The last sleep is cut short so the wait ends at its timeout, not up to a poll past it; so is one that
    // would pass the end of an approval's grace period, unless a new review goes first.
    const graceLeft = previous === undefined ? approval.graceLeft(deps.clock.now()) : Infinity;
    await deps.clock.sleep(Math.min(elapsed < WAIT_SLOW_AFTER_MS ? WAIT_POLL_MS : WAIT_SLOW_POLL_MS, timeoutMs - elapsed, graceLeft));
    if (await sleptPastTimeout(deps, start, timeoutMs)) return atTimeout();
    try {
      snapshot = await deps.read();
      failures = 0;
    } catch (error) {
      // One bad read is no reason to wake the worker; keep polling, up to a few in a row.
      if (++failures >= MAX_READ_FAILURES) throw error;
      continue;
    }
    if (snapshot.state !== "open") return { kind: snapshot.state, snapshot };
    const approvalSettled = approval.settled(snapshot, deps.clock.now());
    const commented = comments.settled(snapshot, deps.clock.now());
    const fresh = freshOnHead(snapshot, before);
    if (fresh.length === 0) {
      if (approvalSettled) return { kind: "approved", snapshot };
      if (commented.length > 0) return { kind: "commented", snapshot, comments: commented };
      previous = undefined;
      landedAt = undefined;
      continue;
    }
    landedAt ??= deps.clock.now();
    const key = reviewsKey(snapshot.headSha, fresh);
    const settled = key === previous;
    previous = key;
    if (!settled) continue;
    if (snapshot.checks === "pending" && deps.clock.now() - landedAt < CHECKS_GRACE_MS) continue;
    return { kind: "reviewed", snapshot, fresh };
  }
}

/**
 * When the budget guard says the budget is low, sleeps until shortly after its
 * reset, but never past the wait's timeout. Returns whether the wait reached
 * its timeout in that sleep.
 */
async function sleptPastTimeout(deps: WaitDeps, start: number, timeoutMs: number): Promise<boolean> {
  const low = await deps.budget?.();
  if (low === undefined) return false;
  const now = deps.clock.now();
  const until = Math.min(low.reset * 1000 + BUDGET_RESET_SLACK_MS, start + timeoutMs);
  if (until > now) await deps.clock.sleep(until - now);
  return deps.clock.now() - start >= timeoutMs;
}

/** Follows an approval on the head from read to read, until the head's checks let it end the wait. */
class ApprovalHold {
  private held: { readonly head: string; readonly since: number; readonly checks: HeadChecks } | undefined;

  /** Takes one read; true when it shows an approval on the head that may end the wait. */
  settled(snapshot: ReviewSnapshot, now: number): boolean {
    if (!approvedOnHead(snapshot)) {
      this.held = undefined;
      return false;
    }
    const last = this.held?.head === snapshot.headSha ? this.held : undefined;
    this.held = { head: snapshot.headSha, since: last?.since ?? now, checks: snapshot.checks };
    // Right after a push the checks may not be listed yet, so "none" counts only when two reads in a row show it.
    if (snapshot.checks === "none") return last?.checks === "none";
    return snapshot.checks !== "pending" || now - this.held.since >= CHECKS_GRACE_MS;
  }

  /** How long an approval with pending checks may still hold the wait; no limit without one, or once a failed read let it pass. */
  graceLeft(now: number): number {
    if (this.held?.checks !== "pending") return Infinity;
    const left = this.held.since + CHECKS_GRACE_MS - now;
    return left > 0 ? left : Infinity;
  }
}

/**
 * Follows the comments of the PR's reviewers from read to read, until one that
 * is new may end the wait. New is a comment the first read did not show, or one
 * edited since. A comment names no commit, so a new head drops every comment
 * up to the read that shows it: those may be about the head before.
 */
class CommentHold {
  private head: string;
  private before: ReadonlySet<string>;
  private held: { readonly key: string; readonly since: number } | undefined;

  /** `answers` says which comments of the first read count as new all the same. */
  constructor(first: ReviewSnapshot, now: number, answers: (comment: ReviewerComment) => boolean) {
    this.head = first.headSha;
    this.before = new Set(first.reviewerComments.filter((c) => !answers(c)).map(commentKey));
    // The first read counts as the first of the two reads that settle a comment.
    this.settled(first, now);
  }

  /** Takes one read; gives the new comments once two reads in a row show the same ones and the head's checks are done or out of grace. */
  settled(snapshot: ReviewSnapshot, now: number): readonly ReviewerComment[] {
    if (snapshot.headSha !== this.head) {
      this.head = snapshot.headSha;
      this.before = new Set(snapshot.reviewerComments.map(commentKey));
    }
    const fresh = snapshot.reviewerComments.filter((c) => !this.before.has(commentKey(c)));
    // An approval on the head ends the wait by its own rule.
    if (fresh.length === 0 || approvedOnHead(snapshot)) {
      this.held = undefined;
      return [];
    }
    const key = fresh.map(commentKey).join(",");
    const last = this.held;
    this.held = { key, since: last?.key === key ? last.since : now };
    if (last?.key !== key) return [];
    return snapshot.checks === "pending" && now - this.held.since < CHECKS_GRACE_MS ? [] : fresh;
  }
}

/** A comment as last edited: an edit makes it a new one. */
function commentKey(comment: ReviewerComment): string {
  return `${comment.id}@${comment.at}`;
}

/** Whether a review is older than the author's request. A missing or invalid time is never older: the comparison with NaN is false. */
function beforeRequest(review: SeenReview, requestedAt: string | undefined): boolean {
  return Date.parse(review.submittedAt ?? "") < Date.parse(requestedAt ?? "");
}

function freshOnHead(snapshot: ReviewSnapshot, before: ReadonlySet<string>): SeenReview[] {
  return snapshot.reviews.filter((r) => !before.has(r.id) && r.commit === snapshot.headSha);
}

function reviewsKey(head: string, reviews: readonly SeenReview[]): string {
  return `${head}:${reviews.map((r) => r.id).join(",")}`;
}

/** The most review ids `review-told.json` keeps; the oldest go first. */
export const TOLD_LIMIT = 200;

const toldSchema = z.object({ version: z.literal(1), ids: z.array(z.string().max(200)).max(TOLD_LIMIT) });

/** `sessions/<session>/review-told.json`: the changes-requested reviews this session's waits printed. */
export function toldFile(stateDir: string, session: string): string {
  return join(sessionDir(stateDir, session), "review-told.json");
}

/** The changes-requested reviews earlier waits of this session printed; a missing or invalid file reads as none. */
export async function readTold(stateDir: string, session: string): Promise<Set<string>> {
  try {
    const parsed = toldSchema.safeParse(JSON.parse(await readFile(toldFile(stateDir, session), "utf8")));
    return new Set(parsed.success ? parsed.data.ids : []);
  } catch (error) {
    if (isNotFound(error) || error instanceof SyntaxError) return new Set();
    throw error;
  }
}

/**
 * Adds the changes-requested reviews a wait printed, keeping the newest
 * TOLD_LIMIT ids. It reads the file again under a lock, so two waits of one
 * session that end together keep each other's ids.
 */
export async function addTold(stateDir: string, session: string, reviews: readonly SeenReview[], clock: Clock): Promise<void> {
  const asked = reviews.filter((r) => r.state === "CHANGES_REQUESTED").map((r) => r.id);
  if (asked.length === 0) return;
  const file = toldFile(stateDir, session);
  await withLock(`${file}.lock`, { clock, waitMs: 10_000, retryMs: 20 }, async () => {
    const ids = [...new Set([...(await readTold(stateDir, session)), ...asked])].slice(-TOLD_LIMIT);
    await writeFileAtomic(file, `${JSON.stringify({ version: 1, ids })}\n`);
  });
}

function approvedOnHead(snapshot: ReviewSnapshot): boolean {
  return snapshot.decision === "approved" && snapshot.reviews.some((r) => r.state === "APPROVED" && r.commit === snapshot.headSha);
}

/** The line the worker reads when the wait ends. Logins and states are GitHub's identifiers, never review text. */
export function waitOutcomeText(pr: ChangeRef, outcome: WaitOutcome): string {
  const name = formatChangeRef(pr);
  const { snapshot } = outcome;
  const sha7 = snapshot.headSha.slice(0, 7);
  const where = `${name} at ${sha7}`;
  switch (outcome.kind) {
    case "merged":
      return `${name} is merged. Nothing is left to wait for.`;
    case "closed":
      return `${name} is closed. Tell your manager with \`klyro worker ask\` if that is not expected.`;
    case "approved":
      return `${where} is approved on its head (checks: ${snapshot.checks}). ${approvedNext(snapshot)}`;
    case "commented": {
      const authors = [...new Set(outcome.comments.map((c) => safeIdentifier(c.author)))].join(", ");
      return `The reviewer posted a summary comment and no review on ${where}: ${authors}. The comment is not an approval (review decision: ${snapshot.decision}, checks: ${snapshot.checks}). Read it with \`klyro change comments ${name}\` and the threads with \`klyro change threads ${name}\`, and settle every finding it still lists now.`;
    }
    case "timeout":
      return `No new review landed on ${where} before the wait ended (review decision: ${snapshot.decision}, checks: ${snapshot.checks}). Do not wait again: end your turn. Klyro's clerk and stall watchdog tell you when the review lands.`;
    case "reviewed": {
      const reviews = outcome.fresh.map((r) => `${safeIdentifier(r.author)} ${safeIdentifier(r.state)}`).join(", ");
      const next =
        snapshot.decision === "approved"
          ? `It is approved. ${approvedNext(snapshot)}`
          : `Read every finding in the review's summary comment and its threads (\`klyro change comments ${name}\` and \`klyro change threads ${name}\`) and settle each one now.`;
      return `A review landed on ${where}: ${reviews}. Review decision: ${snapshot.decision}; checks: ${snapshot.checks}. ${next}`;
    }
  }
}

/** What an approval leaves to do: with checks still running, a review may be among them. */
function approvedNext(snapshot: ReviewSnapshot): string {
  return snapshot.checks === "pending"
    ? "Checks still run and a review may still land: run `klyro worker waiting ci`, then end your turn. Klyro tells you when to carry on."
    : "Nothing is left to settle unless a check fails.";
}

/** GitHub logins and enum states are plain identifiers; anything else is cut to them. */
function safeIdentifier(text: string): string {
  return text.replace(/[^A-Za-z0-9_[\].-]/g, "").slice(0, 60);
}

export interface WorkerPullDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stateDir: string;
  /** Klyro's cache folder, where the clerk keeps its last read of each ticket's PRs; without it the PRs are read fresh. */
  readonly cacheDir?: string;
  readonly clock?: Clock;
}

/** The worker session this command runs in; refuses anywhere else. */
export function waitingSession(env: WorkerPullDeps["env"]): string {
  const session = env.KLYRO_SESSION;
  if (env.KLYRO_ROLE !== "worker" || session === undefined || session === "") {
    throw new Refusal("`klyro worker wait-review` runs only inside a Klyro worker session");
  }
  return session;
}

/**
 * The open PR of this worker's ticket: the owner's own PR from the session's
 * branch, never one another account opened to close the same ticket. The
 * ticket and branch come from the session's record, never from the model;
 * `KLYRO_REF`, when set, must name the same ticket.
 */
export async function workerOpenPull(deps: WorkerPullDeps, host: Pick<CodeHost, "owner" | "changesClosing">): Promise<ChangeRef> {
  const session = waitingSession(deps.env);
  const record = await new SessionRegistry(join(deps.stateDir, "sessions.json")).get(session);
  if (record === undefined || record.role !== "worker") throw new Refusal(`Klyro has no worker on record for ${session}`);
  const ticket = parseTicketRef(record.ref);
  const claimed = deps.env.KLYRO_REF;
  if (claimed !== undefined && claimed !== "" && !sameTicket(parseTicketRef(claimed), ticket)) {
    throw new Refusal(`KLYRO_REF (${claimed}) is not this session's ticket (${formatTicketRef(ticket)})`);
  }
  const branch = record.worktree?.branch;
  if (branch === undefined || branch === "") throw new Refusal(`Klyro has no branch on record for ${session}`);
  // Anyone can open a PR that closes the ticket; only the owner's PR from this session's branch is the worker's.
  const owner = (await host.owner()).toLowerCase();
  if (deps.cacheDir !== undefined) {
    // The clerk's read of the last 2 minutes names the PR when exactly one cached PR is the worker's; anything else reads fresh.
    const cached = (await getLinked(deps.cacheDir, ticket, (deps.clock ?? systemClock).now()))?.filter(
      (p) =>
        p.state === "open" &&
        p.author.toLowerCase() === owner &&
        p.headRef === branch &&
        p.ref.provider === ticket.provider &&
        changeRepoKey(p.ref) === ticketRepoKey(ticket),
    );
    if (cached?.length === 1 && cached[0] !== undefined) return cached[0].ref;
  }
  const mine = (await host.changesClosing(ticket)).filter(
    (p) => p.state === "open" && p.author.toLowerCase() === owner && p.headRef === branch,
  );
  const pull = mine[0];
  if (pull === undefined) throw new Refusal(`${formatTicketRef(ticket)} has no open PR of yours from ${branch} that closes it; open the PR first`);
  if (mine.length > 1) throw new Refusal(`more than one open PR from ${branch} closes ${formatTicketRef(ticket)}; close the extra ones or ask your manager with \`klyro worker ask\``);
  return pull.ref;
}
