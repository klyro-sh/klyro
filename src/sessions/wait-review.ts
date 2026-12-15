import { join } from "node:path";
import type { Clock } from "../clock.js";
import { fetchViewer, type GitHubClient } from "../github/client.js";
import { fetchLinkedPulls } from "../github/pulls.js";
import { githubParts } from "../github/refs.js";
import { type ChangeRef, formatChangeRef } from "../refs.js";
import { Refusal } from "../refusal.js";
import { formatIssueRef, parseIssueRef, toTicketRef } from "../tickets/ref.js";
import { SessionRegistry } from "./registry.js";

/**
 * `klyro worker wait-review`: a worker waits, in code, for the review of its
 * PR's head, so it picks the review up within one poll of it landing instead
 * of waiting for the clerk's next run (SPEC "Waiting for a review").
 *
 * It spends no model tokens: the worker runs it as a background shell and
 * Claude Code wakes the session when it exits. While it waits it makes one
 * small GraphQL read per poll, and it stops when a review lands and the
 * head's checks are done, when the PR is merged or closed, or at its timeout.
 */

/** Time between reads of the PR. */
export const WAIT_POLL_MS = 30_000;
/** How long a wait lasts by default before it gives up. */
export const WAIT_TIMEOUT_MS = 30 * 60_000;
/** The longest wait a worker may ask for: a background shell should not outlive the review by hours. */
export const WAIT_TIMEOUT_MAX_MS = 120 * 60_000;
/** Once a review landed, how long to wait more for the head's checks before saying they still run. */
export const CHECKS_GRACE_MS = 10 * 60_000;
/** Failed reads in a row a wait rides out (a 502, a rate-limit answer) before it gives up. */
export const MAX_READ_FAILURES = 5;

export type HeadChecks = "success" | "failure" | "pending" | "none";

/** A review on the PR, by anyone but its author. */
export interface SeenReview {
  /** GitHub's node id: a new review has an id not seen before. */
  readonly id: string;
  /** GitHub's state, such as `COMMENTED`, `CHANGES_REQUESTED` or `APPROVED`. */
  readonly state: string;
  /** The reviewer's login. */
  readonly author: string;
  /** The commit the review is on. */
  readonly commit: string;
}

/** What one read of the PR returns. */
export interface ReviewSnapshot {
  readonly state: "open" | "closed" | "merged";
  readonly headSha: string;
  /** GitHub's review decision, lowercased; `none` when it has none. */
  readonly decision: string;
  /** The head commit's combined checks. */
  readonly checks: HeadChecks;
  /** Reviews on the PR by anyone but its author, oldest first. */
  readonly reviews: readonly SeenReview[];
}

export type WaitOutcome =
  | { readonly kind: "reviewed"; readonly snapshot: ReviewSnapshot; readonly fresh: readonly SeenReview[] }
  | { readonly kind: "approved"; readonly snapshot: ReviewSnapshot }
  | { readonly kind: "merged" | "closed"; readonly snapshot: ReviewSnapshot }
  | { readonly kind: "timeout"; readonly snapshot: ReviewSnapshot };

export interface WaitDeps {
  readonly read: () => Promise<ReviewSnapshot>;
  readonly clock: Clock;
  readonly pollMs?: number;
  readonly timeoutMs?: number;
}

/**
 * Waits until a review that was not there when the wait began lands on the
 * PR's current head and the head's checks are done. A review counts once two
 * reads in a row show the same reviews, since a reviewer may post several at
 * once. A new head while waiting starts the count again for that head. A PR
 * already approved on its head ends the wait at once.
 */
export async function waitForReview(deps: WaitDeps): Promise<WaitOutcome> {
  const pollMs = deps.pollMs ?? WAIT_POLL_MS;
  const timeoutMs = deps.timeoutMs ?? WAIT_TIMEOUT_MS;
  const start = deps.clock.now();
  let snapshot = await deps.read();
  if (snapshot.state !== "open") return { kind: snapshot.state, snapshot };
  if (approvedOnHead(snapshot)) return { kind: "approved", snapshot };
  // Reviews there before the wait began never count; a reviewer's later ones on the same head do.
  const before = new Set(snapshot.reviews.map((r) => r.id));
  let previous: string | undefined;
  let landedAt: number | undefined;
  let failures = 0;
  for (;;) {
    if (deps.clock.now() - start >= timeoutMs) return { kind: "timeout", snapshot };
    await deps.clock.sleep(pollMs);
    try {
      snapshot = await deps.read();
      failures = 0;
    } catch (error) {
      // One bad read is no reason to wake the worker; keep polling, up to a few in a row.
      if (++failures >= MAX_READ_FAILURES) throw error;
      continue;
    }
    if (snapshot.state !== "open") return { kind: snapshot.state, snapshot };
    const fresh = snapshot.reviews.filter((r) => !before.has(r.id) && r.commit === snapshot.headSha);
    if (fresh.length === 0) {
      previous = undefined;
      landedAt = undefined;
      continue;
    }
    landedAt ??= deps.clock.now();
    const key = `${snapshot.headSha}:${fresh.map((r) => r.id).join(",")}`;
    const settled = key === previous;
    previous = key;
    if (!settled) continue;
    if (snapshot.checks === "pending" && deps.clock.now() - landedAt < CHECKS_GRACE_MS) continue;
    return { kind: "reviewed", snapshot, fresh };
  }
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
      return `${where} is approved on its head (checks: ${snapshot.checks}). Nothing is left to settle unless a check fails.`;
    case "timeout":
      return `No new review landed on ${where} before the wait ended (review decision: ${snapshot.decision}, checks: ${snapshot.checks}). Do not wait again: end your turn. Klyro's clerk and stall watchdog tell you when the review lands.`;
    case "reviewed": {
      const reviews = outcome.fresh.map((r) => `${safeIdentifier(r.author)} ${safeIdentifier(r.state)}`).join(", ");
      const next =
        snapshot.decision === "approved"
          ? "It is approved. Nothing is left to settle unless a check fails."
          : `Read every finding in the review's summary comment and its threads (\`gh pr view ${githubParts(pr).number} --comments\`) and settle each one now.`;
      return `A review landed on ${where}: ${reviews}. Review decision: ${snapshot.decision}; checks: ${snapshot.checks}. ${next}`;
    }
  }
}

/** GitHub logins and enum states are plain identifiers; anything else is cut to them. */
function safeIdentifier(text: string): string {
  return text.replace(/[^A-Za-z0-9_[\].-]/g, "").slice(0, 60);
}

const REVIEW_QUERY = `
query KlyroWaitReview($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state headRefOid reviewDecision
      author { login }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
      reviews(last: 50) { nodes { id state author { login } commit { oid } } }
    }
  }
}`;

interface GqlWait {
  repository: {
    pullRequest: {
      state: "OPEN" | "CLOSED" | "MERGED";
      headRefOid: string;
      reviewDecision: string | null;
      author: { login: string } | null;
      commits: { nodes: Array<{ commit: { oid: string; statusCheckRollup: { state: string } | null } } | null> | null };
      reviews: { nodes: Array<{ id: string; state: string; author: { login: string } | null; commit: { oid: string } | null } | null> | null };
    } | null;
  } | null;
}

/** One read of the PR: its head, decision, head checks and reviews by anyone but its author. */
export async function readReviewSnapshot(client: GitHubClient, pr: ChangeRef): Promise<ReviewSnapshot> {
  const data = await client.graphql<GqlWait>(REVIEW_QUERY, { ...githubParts(pr) });
  const pull = data.repository?.pullRequest;
  if (pull === null || pull === undefined) throw new Error(`GitHub has no pull request ${formatChangeRef(pr)}`);
  const author = (pull.author?.login ?? "").toLowerCase();
  const head = pull.commits.nodes?.at(-1)?.commit;
  return {
    state: pull.state === "MERGED" ? "merged" : pull.state === "CLOSED" ? "closed" : "open",
    headSha: pull.headRefOid,
    decision: (pull.reviewDecision ?? "none").toLowerCase(),
    // Checks on another commit than the head say nothing about the head.
    checks: head?.oid === pull.headRefOid ? headChecks(head.statusCheckRollup?.state) : "pending",
    reviews: (pull.reviews.nodes ?? [])
      .filter((r): r is NonNullable<typeof r> => r !== null && r.author !== null && r.author.login.toLowerCase() !== author)
      .map((r) => ({ id: r.id, state: r.state, author: r.author?.login ?? "", commit: r.commit?.oid ?? "" })),
  };
}

function headChecks(state: string | undefined): HeadChecks {
  switch (state) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "none";
  }
}

export interface WorkerPullDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stateDir: string;
}

/**
 * The open PR of this worker's ticket: the owner's own PR from the session's
 * branch, never one another account opened to close the same ticket. The
 * ticket and branch come from the session's record, never from the model;
 * `KLYRO_REF`, when set, must name the same ticket.
 */
export async function workerOpenPull(deps: WorkerPullDeps, client: GitHubClient): Promise<ChangeRef> {
  const session = deps.env.KLYRO_SESSION;
  if (deps.env.KLYRO_ROLE !== "worker" || session === undefined || session === "") {
    throw new Refusal("`klyro worker wait-review` runs only inside a Klyro worker session");
  }
  const record = await new SessionRegistry(join(deps.stateDir, "sessions.json")).get(session);
  if (record === undefined || record.role !== "worker") throw new Refusal(`Klyro has no worker on record for ${session}`);
  const ticket = parseIssueRef(record.ref);
  const claimed = deps.env.KLYRO_REF;
  if (claimed !== undefined && claimed !== "" && formatIssueRef(parseIssueRef(claimed)).toLowerCase() !== formatIssueRef(ticket).toLowerCase()) {
    throw new Refusal(`KLYRO_REF (${claimed}) is not this session's ticket (${formatIssueRef(ticket)})`);
  }
  const branch = record.worktree?.branch;
  if (branch === undefined || branch === "") throw new Refusal(`Klyro has no branch on record for ${session}`);
  // Anyone can open a PR that closes the ticket; only the owner's PR from this session's branch is the worker's.
  const owner = (await fetchViewer(client)).login.toLowerCase();
  const mine = (await fetchLinkedPulls(client, toTicketRef(ticket))).filter(
    (p) => p.state === "open" && p.author.toLowerCase() === owner && p.headRef === branch,
  );
  const pull = mine[0];
  if (pull === undefined) throw new Refusal(`${formatIssueRef(ticket)} has no open PR of yours from ${branch} that closes it; open the PR first`);
  if (mine.length > 1) throw new Refusal(`more than one open PR from ${branch} closes ${formatIssueRef(ticket)}; close the extra ones or ask your manager with \`klyro worker ask\``);
  return pull.ref;
}
