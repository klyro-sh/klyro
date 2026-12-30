import { createHash } from "node:crypto";
import type { FindingComment, FindingThread, FindingThreadsRead, LinkedPull } from "../codehost/codehost.js";
import type { KlyroConfig } from "../config.js";
import type { Inbox } from "../decisions/inbox.js";
import { type Decision, isClerkFindingQuestion, MAX_FACT } from "../decisions/model.js";
import type { NewEvent } from "../events/bus.js";
import { type ChangeRef, formatChangeRef, formatTicketRef, parseChangeRef, type TicketRef } from "../refs.js";
import type { SessionService } from "../sessions/service.js";
import { cut, safeText } from "../text.js";
import type { PullHost } from "./clerk.js";
import { errorReason } from "./errors.js";
import { askedAgainLead, askedWith, askFindingLead, type FindingKey, findingFact, findingOf, GATE_TAKES_BACK, isSigned, lostAskAgain, type LostQuestion, lostQuestion, newestAnswer, parseFindingQuestionId, questionsAbout, signedMention, standingOf, takenBackForGate } from "./finding-answers.js";
import { type FindingSeverity, type ReviewerState, reviewerStates, SAFE_PATH, SEVERITIES, sameLogin, type StateFinding, type StateStatus, time } from "./reviewer-state.js";
import { type ClerkState, SENT_RETENTION_MS } from "./state.js";

/**
 * Held review findings (SPEC "Held review findings"): a finding the AI
 * reviewer keeps on the PR after the worker contested it. With
 * `gates.upheldFindings` at `fix`, its default, the clerk has the worker fix
 * it, and from the third head on tells the manager, who may ask the owner
 * (`klyro decision ask-finding`). At `ask` the clerk asks the owner itself.
 * Only the owner can accept a finding, in the decision inbox. The clerk acts
 * on their signed answer: it posts the accept command from the owner's login,
 * or tells the worker to fix it. No session ever posts the accept. Only the newest
 * answer about a finding counts, and a signed "fix" stands on later heads:
 * finding-answers.ts holds both rules.
 *
 * A finding with a thread is held when the reviewer's newest reply there
 * upholds it and its change request is on the current head. The reviewer may
 * do neither on a new head, so its stored state is a second way: the
 * `upheld` status in the hidden `zuke-ai-state` block of its own PR comment,
 * which `reviewerStates` reads. The state names no commit; it counts for the
 * current head when its comment is newer than the head commit.
 *
 * A finding with no thread is contested by a PR comment that quotes its id.
 * The reviewer posts no outcome for it: that stored state is its only ruling.
 *
 * Review thread and PR comment text is GitHub text. It is read here as data
 * only: markers and state count only from a Bot, outcomes only from the
 * root's own login, a contest only from the PR author's login, and every
 * string shown to the owner is cut, escaped and JSON-quoted.
 */

/** The AI reviewer's finding root marker: `<hash>` and `<id>`, alone on the first line. */
const FINDING_MARKER = /^<!-- zuke-ai-finding:([0-9a-z]{1,16}):([0-9a-z]{1,16}) -->$/;
const OUTCOME_KINDS = ["fixed", "dismissed", "accepted", "upheld", "reopened", "refuted"] as const;
export type FindingOutcome = (typeof OUTCOME_KINDS)[number];
const OUTCOME_MARKER = /^<!-- zuke-ai-outcome:([0-9a-z]{1,16}):([0-9a-z]{1,16}):(fixed|dismissed|accepted|upheld|reopened|refuted) -->$/;
/** The accept command the root's last line names, as `` `<mention> accept <reason>` ``. */
const ACCEPT_LINE = /`(@[A-Za-z0-9][A-Za-z0-9-]{0,38}) accept <reason>`/;
/** Outcomes after which an accept or a fix is no longer needed. */
const SETTLED_OUTCOMES: ReadonlySet<string> = new Set(["accepted", "fixed", "dismissed"]);

export { parseFindingQuestionId, signedMention } from "./finding-answers.js";
export { type FindingSeverity, type ReviewerState, reviewerStates, type StateFinding, type StateStatus } from "./reviewer-state.js";

/** The heading the accept is recorded under in the PR body. */
export const RECORD_HEADING = "## Reviewed decisions and accepted edge cases";

export interface HeldFinding {
  readonly id: string;
  /** The finding's review thread; unset for one found through the reviewer's state. */
  readonly threadId?: string;
  readonly mention: string;
  readonly severity: FindingSeverity;
  readonly path?: string;
  readonly line?: number;
  readonly title: string;
  /** The contest's trimmed body: GitHub text, data only. */
  readonly reason: string;
  /** The first brief section or file:line the contest names. */
  readonly cites?: string;
  /** The contest comment's author. */
  readonly contestBy: string;
  readonly contestedAt: string;
  /**
   * Set when only the reviewer's stored state, in a comment newer than the
   * head commit, shows it held for this head: no `upheld` reply or change
   * request on the head is claimed for it.
   */
  readonly stateAfterHead?: true;
  /** The marker name of the reviewer whose state holds it upheld (no thread, or `stateAfterHead`). */
  readonly reviewer?: string;
  /** The login of that reviewer's state comment (no thread, or `stateAfterHead`). */
  readonly stateBy?: string;
  /** The reviewer's stored reason for keeping it: model text, data only (no thread, or `stateAfterHead`). */
  readonly rationale?: string;
}

/** What `findingThreadFor` gives: the finding's thread as the accept step needs it. */
export interface FindingThreadFacts {
  readonly mention: string;
  readonly severity: FindingSeverity;
  readonly path?: string;
  readonly line?: number;
  readonly newestOutcome?: FindingOutcome;
}

function lines(body: string): string[] {
  return body.split(/\r?\n/);
}

/** The newest of `items` by `at`; a later item in the list wins a tie. */
function newest<T extends { readonly at: string }>(items: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const item of items) if (best === undefined || time(item.at) >= time(best.at)) best = item;
  return best;
}

interface Root {
  readonly hash: string;
  readonly id: string;
  readonly author: string;
  readonly mention: string;
  readonly severity: FindingSeverity;
  readonly title: string;
}

/** The clerk escalation state of an accept the clerk could not finish; the Now page shows it. */
export const FINDING_ACTION_FAILED = "finding-action-failed";

/** Rules 1 and 2: a Bot root with the finding marker, and the accept line that names the mention. */
function rootOf(first: FindingComment | undefined): Root | undefined {
  if (first === undefined || !first.bot) return undefined;
  const text = lines(first.body);
  const marker = FINDING_MARKER.exec(text[0] ?? "");
  if (marker === null) return undefined;
  const last = [...text].reverse().find((l) => l.trim() !== "") ?? "";
  const mention = ACCEPT_LINE.exec(last)?.[1];
  if (mention === undefined) return undefined;
  const word = /\*\*([A-Za-z]+)\*\*\s*$/.exec(text[1] ?? "")?.[1];
  const severity = (SEVERITIES as readonly string[]).includes(word ?? "") ? (word as FindingSeverity) : "unknown";
  const title = text.slice(2).find((l) => l.trim() !== "")?.trim() ?? "";
  return { hash: marker[1] ?? "", id: marker[2] ?? "", author: first.author, mention, severity, title };
}

/** Rule 3: the root's own outcome replies, by the root's login, as a Bot, with the root's hash and id. */
function outcomesOf(root: Root, comments: readonly FindingComment[]): Array<{ kind: FindingOutcome; at: string }> {
  const out: Array<{ kind: FindingOutcome; at: string }> = [];
  for (const c of comments.slice(1)) {
    if (!c.bot || !sameLogin(c.author, root.author)) continue;
    const m = OUTCOME_MARKER.exec(lines(c.body)[0] ?? "");
    if (m === null || m[1] !== root.hash || m[2] !== root.id) continue;
    out.push({ kind: m[3] as FindingOutcome, at: c.at });
  }
  return out;
}

function placeOf(thread: { readonly path?: string; readonly line?: number }): { path?: string; line?: number } {
  return {
    ...(thread.path !== undefined && SAFE_PATH.test(thread.path) ? { path: thread.path } : {}),
    ...(thread.line !== undefined && Number.isInteger(thread.line) && thread.line > 0 ? { line: thread.line } : {}),
  };
}

function citesOf(reason: string): string | undefined {
  return /## [A-Za-z][A-Za-z ]{1,40}/.exec(reason)?.[0] ?? /[A-Za-z0-9_./-]+:[0-9]+/.exec(reason)?.[0];
}

/** Whether `login`, as a Bot, has a changes-requested review on the PR, on any head. */
function requestedChanges(read: FindingThreadsRead, login: string): boolean {
  return read.changesReviews.some((r) => r.bot && sameLogin(r.author, login));
}

/**
 * Whether a state comment is newer than the head commit, by the date whoever
 * made that commit gave it: an old date can only raise a question for the
 * owner. False when the date is missing or is not a date.
 */
export function afterHead(read: FindingThreadsRead, state: ReviewerState): boolean {
  const head = Date.parse(read.headCommittedAt ?? "");
  return !Number.isNaN(head) && time(state.at) > head;
}

/** The newest state by the root's own login that stores the root's finding. */
function rootState(states: readonly ReviewerState[], root: Root): { state: ReviewerState; stored: StateFinding } | undefined {
  return stateOf(states.filter((s) => sameLogin(s.by, root.author)), root.id);
}

/** The finding a thread is about, as the newest state by its root's login stores it; undefined for any other thread. Pure. */
export function storedFindingOf(states: readonly ReviewerState[], thread: Pick<FindingThread, "comments">): StateFinding | undefined {
  const root = rootOf(thread.comments[0]);
  return root === undefined ? undefined : rootState(states, root)?.stored;
}

/** That state, when it stores the finding upheld. */
function rootUpheldState(states: readonly ReviewerState[], root: Root): { state: ReviewerState; stored: StateFinding } | undefined {
  const picked = rootState(states, root);
  return picked?.stored.status === "upheld" ? picked : undefined;
}

/**
 * Whether a thread's newest outcome still settles the finding although `state`
 * stores it upheld. The reviewer keeps an accept or a dismissal in its state,
 * so an `upheld` stored after one is a stale copy; a fixed finding can come
 * back, so a `fixed` counts only when the state's comment is not newer.
 */
function settledDespite(outcome: { readonly kind: FindingOutcome; readonly at: string } | undefined, state: ReviewerState): boolean {
  if (outcome === undefined || !SETTLED_OUTCOMES.has(outcome.kind)) return false;
  return outcome.kind !== "fixed" || !(time(state.at) > time(outcome.at));
}

/**
 * The reviewer's stored state that holds a finding with a thread when rules 3
 * to 5 do not: the newest state by the root's login stores it upheld, in a
 * comment newer than the contest and the head commit, the root's Bot requested
 * changes on some head, and the thread's newest outcome does not settle it.
 */
function heldByState(
  read: FindingThreadsRead,
  states: readonly ReviewerState[],
  root: Root,
  contest: FindingComment,
  outcome: { readonly kind: FindingOutcome; readonly at: string } | undefined,
): { state: ReviewerState; stored: StateFinding } | undefined {
  const picked = rootUpheldState(states, root);
  if (picked === undefined) return undefined;
  const { state } = picked;
  if (!(time(contest.at) < time(state.at)) || !afterHead(read, state) || !requestedChanges(read, root.author)) return undefined;
  return settledDespite(outcome, state) ? undefined : picked;
}

/**
 * The findings the AI reviewer keeps on the PR after the PR's author (the
 * worker, from the owner's login) contested them: upheld on the current head,
 * or stored as upheld in a state comment newer than the head commit. Pure.
 */
export function heldFindings(read: FindingThreadsRead): HeldFinding[] {
  const held: HeldFinding[] = [];
  const states = reviewerStates(read);
  const threaded = new Set<string>();
  for (const thread of read.threads) {
    const root = rootOf(thread.comments[0]);
    if (root !== undefined) threaded.add(root.id);
  }
  for (const thread of read.threads) {
    const root = rootOf(thread.comments[0]);
    if (root === undefined) continue;
    const contests = thread.comments.slice(1).filter((c) => {
      if (c.bot || !sameLogin(c.author, read.author)) return false;
      const body = c.body.trim();
      return !body.startsWith("<!-- zuke-ai-") && !body.startsWith(`${root.mention} accept`);
    });
    const contest = newest(contests);
    if (contest === undefined) continue;
    // Rules 3 to 5: the newest outcome is upheld, after the contest, with the root's change request on the head.
    const outcome = newest(outcomesOf(root, thread.comments));
    const upheldOnHead =
      outcome?.kind === "upheld" &&
      time(contest.at) < time(outcome.at) &&
      read.changesReviews.some((r) => r.bot && sameLogin(r.author, root.author) && r.commit === read.headSha);
    // Or else the reviewer's stored state.
    const byState = upheldOnHead ? undefined : heldByState(read, states, root, contest, outcome);
    if (!upheldOnHead && byState === undefined) continue;
    const reason = contest.body.trim();
    const cites = citesOf(reason);
    held.push({
      id: root.id,
      threadId: thread.id,
      mention: root.mention,
      severity: root.severity,
      ...placeOf(thread),
      title: root.title,
      reason,
      ...(cites !== undefined ? { cites } : {}),
      contestBy: contest.author,
      contestedAt: contest.at,
      ...(byState !== undefined ? { stateAfterHead: true as const, ...stateFacts(byState.state, byState.stored) } : {}),
    });
  }
  const ids = new Set(states.flatMap((s) => s.findings.map((f) => f.id)));
  for (const id of ids) {
    // Rule 1: a finding with a thread follows the thread rules alone.
    if (threaded.has(id)) continue;
    // Rule 2: the newest state with a mention that stores it upheld.
    const picked = stateOf(states, id);
    if (picked === undefined || picked.stored.status !== "upheld") continue;
    const { state, stored } = picked;
    // Rule 3: the PR author's newest comment quoting the id, before the state.
    const contests = read.comments.filter((c) => {
      if (c.bot || !sameLogin(c.author, read.author) || !quotesId(c.body, id)) return false;
      const body = c.body.trim().toLowerCase();
      return !body.startsWith("<!-- zuke-ai-") && !body.startsWith(`${state.mention.toLowerCase()} accept`);
    });
    const contest = newest(contests);
    if (contest === undefined || !(time(contest.at) < time(state.at))) continue;
    // Rule 4: the state's own Bot requested changes on the head, before the state comment,
    // or on any head when the state comment is newer than the head commit.
    const onHead = read.changesReviews.some((r) => r.bot && sameLogin(r.author, state.by) && r.commit === read.headSha && !(time(r.at) > time(state.at)));
    if (!onHead && !(requestedChanges(read, state.by) && afterHead(read, state))) continue;
    const reason = contest.body.trim();
    const cites = citesOf(reason);
    held.push({
      id,
      mention: state.mention,
      severity: stored.severity,
      ...(stored.path !== undefined ? { path: stored.path } : {}),
      title: stored.title,
      reason,
      ...(cites !== undefined ? { cites } : {}),
      contestBy: contest.author,
      contestedAt: contest.at,
      ...(onHead ? {} : { stateAfterHead: true as const }),
      ...stateFacts(state, stored),
    });
  }
  return held;
}

/** What a finding held through the reviewer's stored state names of it. */
function stateFacts(state: ReviewerState, stored: StateFinding): Pick<HeldFinding, "reviewer" | "stateBy" | "rationale"> {
  return { reviewer: state.reviewer, stateBy: state.by, ...(stored.rationale !== undefined ? { rationale: stored.rationale } : {}) };
}

/** The newest of `states` with a mention, `mention` when given, that stores `id`, with that stored finding. */
function stateOf(states: readonly ReviewerState[], id: string, mention?: string): { state: ReviewerState & { mention: string }; stored: StateFinding } | undefined {
  const state = newest(states.filter((s) => s.mention !== undefined && (mention === undefined || s.mention === mention) && s.findings.some((f) => f.id === id)));
  const stored = state?.findings.find((f) => f.id === id);
  if (state?.mention === undefined || stored === undefined) return undefined;
  return { state: { ...state, mention: state.mention }, stored };
}

/** The id quoted as a whole token, not inside a longer run of id characters. */
function quotesId(body: string, id: string): boolean {
  return new RegExp(`(?<![0-9a-z])${id}(?![0-9a-z])`).test(body);
}

/** What `findingStateFor` gives: the newest reviewer state of one finding, as the act steps need it. */
export interface FindingStateFacts {
  readonly mention: string;
  readonly severity: FindingSeverity;
  readonly path?: string;
  readonly newestOutcome: StateStatus;
}

/**
 * The finding as the newest reviewer state with a mention stores it, among
 * states whose Bot has a changes-requested review on the PR (on any head: an
 * accept answered on an older head still acts), or undefined. With `mention`,
 * only that reviewer's. Pure.
 */
export function findingStateFor(read: FindingThreadsRead, findingId: string, mention?: string): FindingStateFacts | undefined {
  const reviewers = reviewerStates(read).filter((s) => requestedChanges(read, s.by));
  const picked = stateOf(reviewers, findingId, mention);
  if (picked === undefined) return undefined;
  const { state, stored } = picked;
  return { mention: state.mention, severity: stored.severity, ...(stored.path !== undefined ? { path: stored.path } : {}), newestOutcome: stored.status };
}

/**
 * The finding's thread, or else its newest reviewer state: what the act steps
 * read. Two reviewers can use one id, so the one of `mention` comes first;
 * another's counts only when that reviewer has none, as when the thread names
 * another reviewer since. Pure.
 */
export function findingLookup(read: FindingThreadsRead, findingId: string, mention?: string): FindingThreadFacts | FindingStateFacts | undefined {
  const own = findingThreadFor(read, findingId, mention) ?? findingStateFor(read, findingId, mention);
  return own ?? (mention !== undefined ? findingLookup(read, findingId) : undefined);
}

/**
 * The thread of one finding, by rules 1 and 2 only: the accept step reads it
 * when the finding may no longer be held. A `fixed` outcome no longer counts
 * once the newest state by the root's login, in a newer comment, stores the
 * finding upheld: the newest outcome is then `upheld`. With `mention`, only
 * that reviewer's thread. Pure; undefined when no thread has it.
 */
export function findingThreadFor(read: FindingThreadsRead, findingId: string, mention?: string): FindingThreadFacts | undefined {
  for (const thread of read.threads) {
    const root = rootOf(thread.comments[0]);
    if (root === undefined || root.id !== findingId || (mention !== undefined && root.mention !== mention)) continue;
    const outcome = newest(outcomesOf(root, thread.comments));
    const upheld = outcome?.kind === "fixed" ? rootUpheldState(reviewerStates(read), root) : undefined;
    const cameBack = upheld !== undefined && !settledDespite(outcome, upheld.state);
    return {
      mention: root.mention,
      severity: root.severity,
      ...placeOf(thread),
      ...(outcome !== undefined ? { newestOutcome: cameBack ? "upheld" : outcome.kind } : {}),
    };
  }
  return undefined;
}

/** A short tag for the PR's head: the first 10 hex characters of sha256(`<pr in lower case>\0<head>`). */
export function findingHeadTag(pr: string, head: string): string {
  return createHash("sha256").update(`${pr.toLowerCase()}\0${head}`).digest("hex").slice(0, 10);
}

/** Whether a question about a held finding is about the PR's current head. */
function onHead(decision: Decision, pull: Pick<LinkedPull, "ref" | "headSha">): boolean {
  return parseFindingQuestionId(decision.posted.id)?.headTag === findingHeadTag(formatChangeRef(pull.ref), pull.headSha);
}

/** The base id of the clerk's question about one finding on one head of a PR. */
export function findingQuestionId(pr: string, findingId: string, head: string): string {
  return `finding-${findingId}-${findingHeadTag(pr, head)}`;
}

/**
 * GitHub text for an evidence fact: cut to at most `max`, escaped and
 * JSON-quoted, and cut further while the fact would pass MAX_FACT, so a text
 * of quotes or control characters still posts.
 */
function quotedFact(lead: string, text: string, max: number): string {
  for (let n = max; n > 0; n = Math.floor(n * 0.8)) {
    const fact = `${lead}${JSON.stringify(safeText(cut(text, n)))}`;
    if (fact.length <= MAX_FACT) return fact;
  }
  return `${lead}""`;
}

/** The evidence fact of a question asked again with `klyro decision ask-again`: the decision it follows and the reason, as quoted data. */
export function askedAgainFact(decisionId: string, reason: string): string {
  return quotedFact(askedAgainLead(decisionId), reason, MAX_ASK_AGAIN_REASON);
}

/** The evidence fact of a question asked with `klyro decision ask-finding`: who asks, and the reason as quoted data. */
export function askFindingFact(reason: string): string {
  return quotedFact(askFindingLead(), reason, MAX_ASK_AGAIN_REASON);
}

/** Whether two reviewers hold a finding with this id: a command that names the id alone cannot tell which is meant. */
export function heldByTwo(held: readonly HeldFinding[], findingId: string): boolean {
  return new Set(held.filter((f) => f.id === findingId).map((f) => f.mention)).size > 1;
}

/** The longest reason `klyro decision ask-again` and `ask-finding` take, in UTF-16 code units. */
export const MAX_ASK_AGAIN_REASON = 600;

function placeText(f: { readonly path?: string; readonly line?: number }): string {
  if (f.path === undefined) return "(no file named)";
  return f.line !== undefined ? `at ${f.path}:${f.line}` : `at ${f.path}`;
}

/** The evidence of how a finding is held: only what the rule that found it, and the clerk before it (the PR is at changes requested), checked. */
function heldFacts(f: HeldFinding, sha7: string): string[] {
  if (f.threadId !== undefined && f.stateAfterHead !== true) {
    return [`The reviewer's newest reply in thread ${f.threadId} marks it upheld, after the worker's reply; its changes-requested review is on ${sha7}.`];
  }
  const reviewer = `reviewer ${JSON.stringify(safeText(cut(f.reviewer ?? "", 80)))} by ${safeText(f.stateBy ?? "")}`;
  return [
    f.stateAfterHead === true
      ? `The newest summary comment of ${reviewer} stores it as upheld. That comment is newer than the worker's contest and the head commit ${sha7}, by the date that commit gives itself. The reviewer has requested changes on this PR, and the PR is still at changes requested.`
      : `The newest comment of ${reviewer} stores it as upheld, after the contest; its changes-requested review on ${sha7} came before that comment.`,
    ...(f.rationale !== undefined ? [quotedFact("The reviewer's reason for keeping it (GitHub text, shown as data): ", f.rationale, 600)] : []),
  ];
}

/**
 * The question that asks the owner to accept a held finding or have the worker fix it. GitHub text goes in only as
 * quoted data. `again` is the fact that says why it is asked again, or that the track's manager asks.
 */
export function findingQuestion(track: string, ticket: string, pull: Pick<LinkedPull, "ref" | "url" | "headSha">, f: HeldFinding, again?: string): Record<string, unknown> {
  const pr = formatChangeRef(pull.ref);
  const sha7 = pull.headSha.slice(0, 7);
  const source = pull.url;
  const contestBy = safeText(f.contestBy);
  return {
    id: findingQuestionId(pr, f.id, pull.headSha),
    track,
    ticket,
    pr,
    session: "clerk",
    kind: "approval",
    question: `Accept AI review finding \`${f.id}\` on ${pr} as intended?`,
    why: `${f.stateAfterHead === true ? `The AI review keeps finding ${f.id} on ${pr}` : `The AI review upheld finding ${f.id} on ${pr} at ${sha7}`} after the worker contested it. Only you can accept a finding; until you decide, the PR stays at changes requested.`,
    evidence: [
      { fact: findingFact(f.id, f.severity, placeText(f)), source },
      ...(again !== undefined ? [{ fact: again, source }] : []),
      { fact: quotedFact("Title (GitHub text, shown as data): ", f.title, 200), source },
      { fact: quotedFact(`The contest by ${contestBy} (GitHub text, shown as data): `, f.reason, 600), source },
      {
        fact: f.cites === undefined ? "It cites no brief section or file:line" : quotedFact("It cites (GitHub text, shown as data): ", f.cites, 120),
        source,
      },
      ...heldFacts(f, sha7).map((fact) => ({ fact, source })),
    ],
    options: [
      {
        id: "accept",
        label: "Accept as intended",
        effect: `After your signed answer, Klyro's clerk posts \`${f.mention} accept ${f.id} ...\` on ${pr} from your GitHub login, and records it under ${RECORD_HEADING} in the PR body. The AI reviewer then lifts its request for changes, but it does not approve a PR with an accepted finding, on this head or a later one, and Klyro merges only a PR someone other than its author approved.`,
        example: `The reviewer marks ${f.id} accepted on its next run, and ${pr} then waits for you: have another account with write access approve its head, and Klyro merges it once its other checks pass, or merge it yourself on GitHub. You cannot approve it from your own login, since that login opened it.`,
      },
      {
        id: "fix",
        label: "Have the worker fix it",
        effect: `Klyro's clerk sends the ticket's worker a message to fix finding ${f.id} and push. Nothing is posted on GitHub.`,
        example: `The worker changes the code for ${f.id}, pushes, and the next review checks the fix.`,
      },
    ],
    recommended: "fix",
    recommendedBecause:
      `${f.stateAfterHead === true ? "The reviewer still keeps the finding." : "The reviewer weighed the contest and kept the finding."} Accept only when the worker's reason matches your brief or an earlier decision of yours.`,
    meanwhile: "The PR stays at changes requested. The stall watchdog sends the worker no review-finding message while this question is open.",
    askFirst: "merge",
  };
}

/** The PR body line that records an accept: only Klyro's words, the finding id, a severity from a closed set and a checked path. */
export function acceptedFindingLine(findingId: string, severity: FindingSeverity, place: { readonly path?: string; readonly line?: number }, decisionId: string): string {
  const where = place.path === undefined ? "" : `, \`${place.line !== undefined ? `${place.path}:${place.line}` : place.path}\``;
  return `- \`${findingId}\` (${severity}${where}): accepted as intended by the owner in Klyro decision \`${decisionId}\`.`;
}

/**
 * The PR body with `line` at the end of its `## Reviewed decisions and
 * accepted edge cases` section, or with that section added. Unchanged when
 * the body already names the decision. Pure.
 */
export function recordAcceptedFinding(body: string, line: string, decisionId: string): string {
  if (body.includes(`\`${decisionId}\``)) return body;
  const all = body.split("\n");
  const start = all.findIndex((l) => l.trim() === RECORD_HEADING);
  if (start < 0) return body.trimEnd() === "" ? `${RECORD_HEADING}\n\n${line}\n` : `${body.trimEnd()}\n\n${RECORD_HEADING}\n\n${line}\n`;
  let end = all.findIndex((l, i) => i > start && l.startsWith("## "));
  if (end < 0) end = all.length;
  const section = all.slice(start + 1, end);
  while (section.length > 0 && (section.at(-1) ?? "").trim() === "") section.pop();
  const next = [...(section.length === 0 ? [""] : section), line, ...(end < all.length ? [""] : [])];
  return [...all.slice(0, start + 1), ...next, ...all.slice(end)].join("\n");
}

/** The text of the clerk's escalation for an accept it could not finish. It starts with the PR, which `findingStuckPull` reads back. */
export function findingStuckText(pr: string, decisionId: string, findingId: string): string {
  return `${pr}: Klyro could not finish acting on your "accept" answer to ${decisionId} for finding ${findingId}; post the accept and add a line naming \`${decisionId}\` under ${RECORD_HEADING}`;
}

/** The PR a `findingStuckText` names, or undefined for any other text. */
export function findingStuckPull(text: string): ChangeRef | undefined {
  const head = /^([^\s:]+): Klyro could not finish acting on your /.exec(text)?.[1];
  if (head === undefined) return undefined;
  try {
    return parseChangeRef(head);
  } catch {
    return undefined;
  }
}

/** The fixed message a worker gets when the owner wants a held finding fixed. */
export function findingFixText(findingId: string, pr: string, decisionId: string): string {
  return `Klyro: the owner wants AI review finding ${findingId} on ${pr} fixed, not accepted (decision ${decisionId}). Fix it and push; do not contest it again.`;
}

/** The fixed message a worker gets when the review still keeps, on a new head, a finding the owner wants fixed. */
export function findingStandsText(findingId: string, pr: string, sha7: string, decisionId: string): string {
  return `Klyro: the AI review still keeps finding ${findingId} on ${pr} at ${sha7}. The owner's answer stands (decision ${decisionId}): fix it and push; do not contest it again. If it cannot be fixed as asked, tell your manager with klyro worker ask.`;
}

/** In `sent` once the worker heard, on this head, that the owner wants the finding fixed. */
function standsWorkerKey(decisionId: string, head: string): string {
  return `finding-stands-worker:${decisionId}:${head}`;
}

/** Whether the worker heard that the owner's "fix" stands on this head. */
type WorkerTold = "told" | "no-worker" | "not-sent";

const WORKER_TOLD: Readonly<Record<WorkerTold, string>> = {
  told: "Klyro told the worker to fix it.",
  "no-worker": "No live worker was found to tell; Klyro tries again on its next run.",
  "not-sent": "The message to the worker could not be sent; Klyro tries again on its next run.",
};

/** The detail of a `finding-stands` event: Klyro's words, refs, a short SHA and ids only. `lost` is a question asked again that a new head took back. */
export function findingStandsDetail(at: { findingId: string; pr: string; sha7: string; decisionId: string; worker: WorkerTold; lost?: string | undefined }): string {
  const command = `\`klyro decision ask-again ${at.decisionId} --reason "<why>"\``;
  const lost = at.lost === undefined ? "" : ` The question ${at.lost}, asked again, was withdrawn unanswered because of a new head: ask again if the finding still cannot be fixed as asked.`;
  return `${at.pr}: the AI review still keeps finding ${at.findingId} at ${at.sha7}. The owner's "fix" stands (decision ${at.decisionId}), so Klyro does not ask them again. ${WORKER_TOLD[at.worker]} If it cannot be fixed as asked: ${command}.${lost}`;
}

/** On how many other heads a worker must have been told to fix a finding before it goes to the manager. */
const TRIES_BEFORE_MANAGER = 2;

/** The fixed message a worker gets when the review keeps a finding and nobody asks the owner. `earlier`: the other heads on which it was told to fix it. */
export function findingKeptText(findingId: string, pr: string, sha7: string, earlier: number): string {
  if (earlier < TRIES_BEFORE_MANAGER) {
    return `Klyro: the AI review keeps finding ${findingId} on ${pr} at ${sha7}. Fix it and push; do not contest it again. Its reason stands in klyro change comments ${pr}. If a fix would break something, or go against your brief or an owner decision, leave this finding, and tell your manager why with klyro worker ask.`;
  }
  return `Klyro: the AI review still keeps finding ${findingId} on ${pr} at ${sha7}, after you were told to fix it on ${earlier} earlier heads. Do not try to fix this finding again on your own; go on with the others. Tell your manager with klyro worker ask what you tried and why the review keeps it.`;
}

/** What starts the `sent` key of every `finding-kept` event; the PR and the head end it, so `keptOnHead` finds it. */
const KEPT_EVENT = "finding-kept:";

/** Whether a `finding-kept` event about this PR's head went to the manager. The watchdog then sends the worker no message to fix or contest. */
export function keptOnHead(sent: ClerkState["sent"], pr: string, head: string): boolean {
  const end = `:${pr}:${head}`.toLowerCase();
  return Object.keys(sent).some((key) => key.startsWith(KEPT_EVENT) && key.toLowerCase().endsWith(end));
}

const KEPT_WORKER_TOLD: Readonly<Record<WorkerTold, string>> = { ...WORKER_TOLD, told: "Klyro told the worker to leave it and to write to you." };
const TOOK_BACK: Readonly<Record<LostQuestion["by"], string>> = { clerk: "Klyro's clerk withdrew it unanswered, as after a new head", owner: "the owner withdrew it" };

/** The detail of a `finding-kept` event: Klyro's words, refs, a short SHA and ids only. `lost` is a question of the manager's that was taken back; the worker is then not told. */
export function findingKeptDetail(at: {
  findingId: string;
  ticket: string;
  pr: string;
  sha7: string;
  earlier: number;
  twoReviewers: boolean;
  worker?: WorkerTold;
  lost?: { readonly id: string; readonly by: LostQuestion["by"] };
}): string {
  const lost = at.lost === undefined ? "" : ` Your question ${at.lost.id} has no answer: ${TOOK_BACK[at.lost.by]}.`;
  const told = at.worker === undefined ? "Klyro sent the worker no message with this event." : KEPT_WORKER_TOLD[at.worker];
  const ask = at.twoReviewers
    ? "two reviewers hold a finding with this id, so ask the owner with an ordinary decision (`klyro decision post`)"
    : `ask the owner with \`klyro decision ask-finding ${at.ticket} ${at.findingId} --reason "<why>"\``;
  return `${at.pr}: the AI review still keeps finding ${at.findingId} at ${at.sha7}. The worker was told to fix it on ${at.earlier} earlier ${at.earlier === 1 ? "head" : "heads"}.${lost} ${told} When neither a fix nor a correction of the brief settles it: ${ask}.`;
}

/** What the held-finding flow needs from the clerk's services. */
export interface HeldFindingsDeps {
  readonly pulls: Pick<PullHost, "body" | "findingThreads" | "comment" | "writeBody">;
  readonly sessions: Pick<SessionService, "send">;
  readonly inbox?: Pick<Inbox, "post" | "viewOf" | "store">;
  /** `gates.upheldFindings` as this run read it; missing means `fix`, its default. */
  readonly gates?: Partial<Pick<KlyroConfig["gates"], "upheldFindings">>;
  readonly dryRun?: boolean;
}

/** What the held-finding flow shares with the clerk's run of one track. */
export interface HeldFindingsRun {
  readonly track: TicketRef;
  readonly state: ClerkState;
  /** Queues an event unless one with this key was already sent or queued; true when it was queued now. */
  emit(key: string, event: NewEvent): boolean;
  /** The clerk's clock, in ms. */
  now(): number;
  /** Records an action the clerk took (or would take on a dry run). */
  act(line: string): void;
  /** Records a note for the run's report. */
  note(line: string): void;
  /** Writes the clerk's state now, right after a change on GitHub it must not forget. */
  save(): Promise<void>;
  /** The session name the clerk raises its own escalations under. */
  readonly clerkSession: string;
}

/**
 * The clerk's held-finding flow for one run of one track: has the worker fix
 * a finding or asks the owner, acts on a signed answer, and withdraws
 * questions that no longer apply.
 * Without `findingThreads`, `comment` and `writeBody` on the pull host, it
 * asks and acts on nothing.
 */
export class HeldFindings {
  /** Whether each answer read this run may be acted on, by decision and when it was answered. */
  private readonly signatures = new Map<string, Promise<boolean>>();

  constructor(
    private readonly deps: HeldFindingsDeps,
    private readonly run: HeldFindingsRun,
  ) {}

  private get dry(): boolean {
    return this.deps.dryRun === true;
  }

  private async questions(pull: ChangeRef): Promise<Decision[]> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return [];
    return (await inbox.store.list({ pr: formatChangeRef(pull) })).filter(isClerkFindingQuestion);
  }

  /** Whether an answer is settled and signed. `act` and `check` of one run share the check of one answer. */
  private signed(decision: Decision): Promise<boolean> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return Promise.resolve(false);
    const key = `${decision.posted.id} ${decision.answer?.at ?? ""}`;
    let signed = this.signatures.get(key);
    if (signed === undefined) {
      signed = inbox.viewOf(decision).then(isSigned);
      this.signatures.set(key, signed);
    }
    return signed;
  }

  /**
   * Whether the owner accepted each of these findings: the newest answer about
   * it, on any head, is a signed "accept". False when the decisions cannot be read.
   */
  async acceptedByOwner(pull: ChangeRef, findings: readonly FindingKey[]): Promise<boolean> {
    try {
      const questions = await this.questions(pull);
      for (const finding of findings) {
        const newest = finding.mention === undefined ? undefined : newestAnswer(questions, finding);
        if (newest?.answer?.chosen !== "accept" || !(await this.signed(newest))) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Acts on the newest answer about each finding of this PR, and settles the older ones. */
  async act(ticket: string, pull: LinkedPull, workerName: string | undefined): Promise<void> {
    const { findingThreads, comment, writeBody } = this.deps.pulls;
    if (this.deps.inbox === undefined || findingThreads === undefined || comment === undefined || writeBody === undefined) return;
    const questions = await this.questions(pull.ref);
    for (const decision of questions) {
      if (decision.status !== "answered" || decision.answer === undefined) continue;
      const finding = findingOf(decision);
      if (finding === undefined) continue;
      const newest = newestAnswer(questions, finding) ?? decision;
      if (newest.posted.id !== decision.posted.id) await this.settleOlder(pull, decision, finding, newest);
      else if (decision.acted !== undefined) await this.finish(ticket, pull, decision, finding, decision.acted, workerName);
      else await this.actOnNewest(ticket, pull, decision, finding, decision.answer.chosen, workerName);
    }
  }

  /** An answer a newer one replaced: nothing is posted or sent for it. One not acted on is withdrawn once the newer one is signed. */
  private async settleOlder(pull: LinkedPull, decision: Decision, finding: FindingKey, newest: Decision): Promise<void> {
    const id = decision.posted.id;
    if (decision.acted !== undefined) {
      if (decision.acted.chosen === "accept") await this.recordPosted(pull, id, finding);
      return;
    }
    if (!(await this.signed(newest))) {
      this.run.note(`${id}: a newer answer, ${newest.posted.id}, is not signed; Klyro acts on neither`);
      return;
    }
    const reason = `${newest.posted.id} answers it`;
    this.run.act(`withdraw ${id}: ${reason}`);
    if (this.dry) return;
    try {
      await this.deps.inbox?.store.withdraw(id, reason, { answerAt: decision.answer?.at, by: "clerk" });
    } catch (error) {
      this.run.note(`${id}: not withdrawn (${errorReason(error)}); tried next run`);
    }
  }

  /** Finishes what an answer acted on still owes. */
  private async finish(ticket: string, pull: LinkedPull, decision: Decision, finding: FindingKey, acted: NonNullable<Decision["acted"]>, workerName: string | undefined): Promise<void> {
    const actedAt = Date.parse(acted.at);
    if (acted.chosen === "accept") await this.accept(ticket, pull, decision, finding, actedAt);
    else if (acted.chosen === "fix") await this.retryFix(ticket, pull, decision, finding.findingId, actedAt, workerName);
  }

  /** Acts on the newest answer about a finding, once, when it is signed. */
  private async actOnNewest(ticket: string, pull: LinkedPull, decision: Decision, finding: FindingKey, chosen: string, workerName: string | undefined): Promise<void> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return;
    const id = decision.posted.id;
    if (!(await this.signed(decision))) {
      const { signature } = await inbox.viewOf(decision);
      const why = signature.state === "invalid" ? signature.why : "no signature";
      this.run.note(`${id}: the answer is not signed (${why}); Klyro does not act on it`);
      return;
    }
    if (chosen === "accept") {
      this.run.act(`accept finding ${finding.findingId} on ${formatChangeRef(pull.ref)}: you answered ${id} with "accept"`);
      if (this.dry) return;
      await inbox.store.acted(id, "accept");
      await this.accept(ticket, pull, decision, finding, this.run.now());
    } else if (chosen === "fix") {
      await this.firstFix(ticket, pull, id, finding, workerName);
    } else {
      this.run.note(`${id}: the answer "${safeText(chosen)}" is not one Klyro acts on`);
    }
  }

  /** The accept's two steps, each once: post the accept command, then record it in the PR body. */
  private async accept(ticket: string, pull: LinkedPull, decision: Decision, finding: FindingKey, actedAt: number): Promise<void> {
    const state = this.run.state;
    const id = decision.posted.id;
    const { findingId } = finding;
    const acceptKey = `finding-accept:${id}`;
    if (state.sent[acceptKey] !== undefined && state.sent[`finding-record:${id}`] !== undefined) return;
    if (this.run.now() - actedAt > SENT_RETENTION_MS) return this.acceptRetentionOver(ticket, pull, id, finding, actedAt);
    if (state.sent[acceptKey] !== undefined) return this.recordPosted(pull, id, finding);
    if (this.dry) return;
    if (!(await this.signed(decision))) {
      this.run.note(`${id}: the signature of the "accept" no longer verifies; nothing posted`);
      return;
    }
    const pr = formatChangeRef(pull.ref);
    const read = await this.lookup(pull, finding, `the accept for ${id}`);
    const comment = this.deps.pulls.comment;
    if (read === undefined || comment === undefined) return;
    const { thread } = read;
    if (thread === undefined) {
      this.run.note(`${id}: finding ${findingId} is in no thread or review state on ${pr}; the accept is tried next run`);
      return;
    }
    if (thread.newestOutcome !== undefined && SETTLED_OUTCOMES.has(thread.newestOutcome)) {
      this.run.note(`${id}: finding ${findingId} is already ${thread.newestOutcome}; nothing posted`);
    } else if (thread.mention !== finding.mention) {
      // The command goes only to the reviewer the owner signed for, never to one the thread names since.
      this.run.note(`${id}: finding ${findingId}'s thread names ${thread.mention}, not the ${finding.mention ?? "reviewer"} you signed for; nothing posted`);
      return;
    } else {
      this.run.act(`post the accept for finding ${findingId} on ${pr} (${id})`);
      try {
        await comment(pull.ref, `${thread.mention} accept ${findingId} accepted as intended by the owner in Klyro decision ${id}`);
      } catch (error) {
        this.run.note(`${pr}: the accept for ${id} could not be posted (${errorReason(error)}); tried next run`);
        return;
      }
    }
    state.sent[acceptKey] = this.run.now();
    await this.run.save();
    await this.record(pull, id, findingId, thread);
  }

  /** The finding as the PR's review threads and states have it now; undefined, with a note, when they cannot be read. */
  private async lookup(pull: LinkedPull, finding: FindingKey, what: string): Promise<{ thread: ReturnType<typeof findingLookup> } | undefined> {
    const findingThreads = this.deps.pulls.findingThreads;
    if (findingThreads === undefined) return undefined;
    try {
      return { thread: findingLookup(await findingThreads(pull.ref), finding.findingId, finding.mention) };
    } catch (error) {
      this.run.note(`${formatChangeRef(pull.ref)}: review threads could not be read (${errorReason(error)}); ${what} is tried next run`);
      return undefined;
    }
  }

  /** Records in the PR body an accept already posted, also one a newer answer replaced since. Posts nothing. */
  private async recordPosted(pull: LinkedPull, id: string, finding: FindingKey): Promise<void> {
    const { sent } = this.run.state;
    if (this.dry || sent[`finding-accept:${id}`] === undefined || sent[`finding-record:${id}`] !== undefined) return;
    const read = await this.lookup(pull, finding, `the accept for ${id}`);
    if (read !== undefined) await this.record(pull, id, finding.findingId, read.thread);
  }

  /** Writes the accept's line in the PR body, once. */
  private async record(pull: LinkedPull, id: string, findingId: string, thread: ReturnType<typeof findingLookup>): Promise<void> {
    const pr = formatChangeRef(pull.ref);
    const { body, writeBody } = this.deps.pulls;
    if (writeBody === undefined) return;
    try {
      const current = await body(pull.ref);
      // A thread gone since the accept was posted still gets its record, without a severity or place.
      const next = recordAcceptedFinding(current, acceptedFindingLine(findingId, thread?.severity ?? "unknown", thread ?? {}, id), id);
      if (next !== current) {
        this.run.act(`record the accept of ${findingId} in ${pr}'s body`);
        await writeBody(pull.ref, next);
      }
    } catch (error) {
      this.run.note(`${pr}: the accept for ${id} could not be recorded in its body (${errorReason(error)}); tried next run`);
      return;
    }
    this.run.state.sent[`finding-record:${id}`] = this.run.now();
    await this.run.save();
  }

  /**
   * Past SENT_RETENTION_MS, a missing sent key proves nothing: the clerk
   * decides from the PR body and the thread alone, and raises the accept to
   * the owner when either shows it unfinished.
   */
  private async acceptRetentionOver(ticket: string, pull: LinkedPull, id: string, finding: FindingKey, actedAt: number): Promise<void> {
    const pr = formatChangeRef(pull.ref);
    const { findingThreads, body } = this.deps.pulls;
    if (findingThreads === undefined) return;
    let current;
    let thread;
    try {
      current = await body(pull.ref);
      thread = findingLookup(await findingThreads(pull.ref), finding.findingId, finding.mention);
    } catch (error) {
      this.run.note(`${pr}: could not check the accept for ${id} (${errorReason(error)}); checked next run`);
      return;
    }
    const recorded = current.includes(`\`${id}\``);
    const settled = thread?.newestOutcome !== undefined && SETTLED_OUTCOMES.has(thread.newestOutcome);
    if (recorded && settled) return;
    const now = this.run.now();
    this.run.state.escalated[`finding-stuck:${id}`] = {
      track: formatTicketRef(this.run.track),
      ticket,
      session: this.run.clerkSession,
      state: FINDING_ACTION_FAILED,
      since: actedAt,
      at: now,
      text: findingStuckText(pr, id, finding.findingId),
    };
  }

  /** A signed "fix" not yet acted on: mark it and message the worker, unless the finding is already settled. */
  private async firstFix(ticket: string, pull: LinkedPull, id: string, finding: FindingKey, workerName: string | undefined): Promise<void> {
    const { findingId } = finding;
    const inbox = this.deps.inbox;
    if (inbox === undefined) return;
    const pr = formatChangeRef(pull.ref);
    const read = await this.lookup(pull, finding, `the fix for ${id}`);
    if (read === undefined) return;
    const { thread } = read;
    const fixKey = `finding-fix:${id}`;
    if (thread?.newestOutcome !== undefined && SETTLED_OUTCOMES.has(thread.newestOutcome)) {
      this.run.note(`${id}: finding ${findingId} is already ${thread.newestOutcome}; no message sent`);
      if (this.dry) return;
      await inbox.store.acted(id, "fix");
      this.run.state.sent[fixKey] = this.run.now();
      await this.run.save();
      return;
    }
    if (workerName === undefined) {
      this.run.note(`${id}: no live worker for ${ticket}; the fix message waits for the next run`);
      return;
    }
    this.run.act(`tell ${workerName} to fix finding ${findingId} on ${pr}: you answered ${id} with "fix"`);
    if (this.dry) return;
    await inbox.store.acted(id, "fix");
    await this.sendFix(workerName, pull, id, findingId);
  }

  /** Whether the message of a "fix" acted on is still owed: its key is missing, within SENT_RETENTION_MS. */
  private fixOwed(id: string, actedAt: number): boolean {
    return this.run.state.sent[`finding-fix:${id}`] === undefined && this.run.now() - actedAt <= SENT_RETENTION_MS;
  }

  /** A "fix" acted on whose message did not go out: sent again while it is owed. Never raised. */
  private async retryFix(ticket: string, pull: LinkedPull, decision: Decision, findingId: string, actedAt: number, workerName: string | undefined): Promise<void> {
    const id = decision.posted.id;
    if (!this.fixOwed(id, actedAt)) return;
    if (!(await this.signed(decision))) {
      this.run.note(`${id}: the signature of the "fix" no longer verifies; no message sent`);
      return;
    }
    if (workerName === undefined) {
      this.run.note(`${id}: no live worker for ${ticket}; the fix message waits for the next run`);
      return;
    }
    this.run.act(`tell ${workerName} to fix finding ${findingId} on ${formatChangeRef(pull.ref)} (${id})`);
    if (this.dry) return;
    await this.sendFix(workerName, pull, id, findingId);
  }

  private async sendFix(workerName: string, pull: LinkedPull, id: string, findingId: string): Promise<void> {
    const pr = formatChangeRef(pull.ref);
    try {
      await this.deps.sessions.send(workerName, findingFixText(findingId, pr, id));
    } catch (error) {
      this.run.note(`${workerName}: the fix message for ${id} was not sent (${errorReason(error)}); tried next run`);
      return;
    }
    this.run.state.sent[`finding-fix:${id}`] = this.run.now();
    // It says all that the message about a standing answer would say on this head.
    this.run.state.sent[standsWorkerKey(id, pull.headSha)] = this.run.now();
    await this.run.save();
  }

  /**
   * Withdraws open questions asked about another head, then, while the PR has
   * changes requested, looks at each finding held on this head (`checkFinding`).
   */
  async check(ticket: string, pull: LinkedPull, workerName: string | undefined): Promise<void> {
    if (this.deps.inbox === undefined) return;
    await this.withdrawOtherHeads(pull);
    const { findingThreads, comment, writeBody } = this.deps.pulls;
    if (findingThreads === undefined || comment === undefined || writeBody === undefined) return;
    if (pull.reviewDecision !== "changes_requested") return;
    let read;
    try {
      read = await findingThreads(pull.ref);
    } catch (error) {
      this.run.note(`${formatChangeRef(pull.ref)}: review threads could not be read (${errorReason(error)}); held findings are checked next run`);
      return;
    }
    // A push between the two reads: the next run reads the new head.
    if (read.headSha !== pull.headSha) return;
    const questions = (await this.questions(pull.ref)).map((d) => (this.dry ? this.asWithdrawn(d, pull) : d));
    const held = heldFindings(read);
    for (const finding of held) await this.checkFinding(ticket, pull, finding, questions, workerName, heldByTwo(held, finding.id));
  }

  /** On a dry run, an open question about another head as `withdrawOtherHeads` would have left it. */
  private asWithdrawn(decision: Decision, pull: LinkedPull): Decision {
    if (decision.status !== "open" || onHead(decision, pull)) return decision;
    return this.withdrawnByClerk(decision, "a new head");
  }

  private withdrawnByClerk(decision: Decision, reason: string): Decision {
    return { ...decision, status: "withdrawn", withdrawn: { reason, at: new Date(this.run.now()).toISOString(), by: "clerk" } };
  }

  /** Withdraws each open question about another head than the PR has now. */
  private async withdrawOtherHeads(pull: LinkedPull): Promise<void> {
    const pr = formatChangeRef(pull.ref);
    const reason = `${pr} has a new head, ${pull.headSha.slice(0, 7)}`;
    for (const decision of await this.questions(pull.ref)) {
      if (decision.status !== "open" || onHead(decision, pull)) continue;
      this.run.act(`withdraw ${decision.posted.id}: ${reason}`);
      if (this.dry) continue;
      try {
        // Only while it is still unanswered: a signed answer given since the list is acted on next run.
        await this.deps.inbox?.store.withdraw(decision.posted.id, reason, { answerAt: undefined, by: "clerk" });
      } catch (error) {
        this.run.note(`${decision.posted.id}: not withdrawn (${errorReason(error)}); its answer is acted on next run`);
      }
    }
  }

  /**
   * One finding held on this head. A question about it here ends the matter,
   * but for one the clerk took back for `gates.upheldFindings`. Else a signed
   * "fix" that stands is told to the worker and the manager. Anything else is
   * asked at `ask` or after a signed "accept", in a question that is added to
   * `questions`, and at `fix` the worker is told to fix it.
   */
  private async checkFinding(ticket: string, pull: LinkedPull, finding: HeldFinding, questions: Decision[], workerName: string | undefined, twoReviewers: boolean): Promise<void> {
    if (this.deps.inbox === undefined) return;
    const about: FindingKey = { findingId: finding.id, mention: finding.mention };
    const newest = newestAnswer(questions, about);
    const signed = newest !== undefined && (await this.signed(newest));
    const asks = this.deps.gates?.upheldFindings === "ask" || (signed && newest.answer?.chosen === "accept");

    if (!asks) await this.takeBackOpen(questions, about, pull);
    const ending = questionsAbout(questions, about).filter((d) => onHead(d, pull) && !takenBackForGate(d));
    if (ending.length > 0) return this.tellTakenBackHere(ticket, pull, about, questions, twoReviewers);

    const standing = standingOf(newest, signed, finding.severity);
    if (standing.kind === "stands") return this.stands(ticket, pull, about, standing.decision, questions, workerName);
    if (!asks) return this.keepFixing(ticket, pull, about, questions, workerName, twoReviewers);
    return this.ask(ticket, pull, finding, questions, standing.again);
  }

  /** Posts the clerk's question about a finding and adds it to `questions`. */
  private async ask(ticket: string, pull: LinkedPull, finding: HeldFinding, questions: Decision[], again: string | undefined): Promise<void> {
    const pr = formatChangeRef(pull.ref);
    this.run.act(`ask in the inbox whether to accept finding ${finding.id} on ${pr}`);
    if (this.dry || this.deps.inbox === undefined) return;
    // Another reviewer's finding with the same id may have the base id on this head: this one then takes the next number.
    const fresh = questions.some((d) => onHead(d, pull) && findingOf(d)?.findingId === finding.id);
    try {
      const { decision } = await this.deps.inbox.post(findingQuestion(formatTicketRef(this.run.track), ticket, pull, finding, again), { clerk: true, fresh });
      questions.push(decision);
    } catch (error) {
      this.run.note(`${pr}: the question about finding ${finding.id} could not be posted (${errorReason(error)}); asked again next run`);
    }
  }

  /** Withdraws the open questions about a finding on this head that the clerk asked itself, for the gate, and puts what became of each in `questions`. */
  private async takeBackOpen(questions: Decision[], finding: FindingKey, pull: LinkedPull): Promise<void> {
    for (const question of questionsAbout(questions, finding)) {
      if (question.status !== "open" || !onHead(question, pull) || askedWith(question) !== undefined) continue;
      questions[questions.indexOf(question)] = await this.takeBackForGate(question);
    }
  }

  /** The manager's own question about a finding was taken back on this very head: only the manager hears of it. */
  private tellTakenBackHere(ticket: string, pull: LinkedPull, finding: FindingKey, questions: readonly Decision[], twoReviewers: boolean): void {
    const lost = lostQuestion(questions, finding);
    if (lost === undefined || askedWith(lost.decision) !== "ask-finding" || !onHead(lost.decision, pull)) return;
    if (this.lostGoesOut(pull, lost)) this.tellLost(ticket, pull, finding, lost, twoReviewers);
  }

  /**
   * Withdraws one open question, since `gates.upheldFindings` is `fix`, and
   * returns it as the store then has it: the owner may have answered or
   * withdrawn it since it was read. After an error it is returned as it was.
   */
  private async takeBackForGate(decision: Decision): Promise<Decision> {
    const id = decision.posted.id;
    this.run.act(`withdraw ${id}: ${GATE_TAKES_BACK}`);
    if (this.dry || this.deps.inbox === undefined) return this.withdrawnByClerk(decision, GATE_TAKES_BACK);
    try {
      return await this.deps.inbox.store.withdraw(id, GATE_TAKES_BACK, { answerAt: undefined, by: "clerk" });
    } catch (error) {
      this.run.note(`${id}: not withdrawn (${errorReason(error)}); looked at again next run`);
      return decision;
    }
  }

  /** Nobody asks the owner about this finding: the worker is told to fix it, and from the third head on to leave it to the manager, who gets an event. */
  private async keepFixing(ticket: string, pull: LinkedPull, finding: FindingKey, questions: readonly Decision[], workerName: string | undefined, twoReviewers: boolean): Promise<void> {
    // A question about another head that could not be withdrawn: the next run reads it again.
    if (questionsAbout(questions, finding).some((d) => d.status === "open")) return;
    const lost = lostQuestion(questions, finding);
    if (lost !== undefined && this.lostGoesOut(pull, lost)) return this.tellLost(ticket, pull, finding, lost, twoReviewers);
    const earlier = this.toldElsewhere(pull, finding);
    const worker = await this.tellKept(pull, finding, earlier, workerName);
    if (earlier < TRIES_BEFORE_MANAGER) return;
    this.emitKept(`${KEPT_EVENT}${finding.mention ?? ""}:${finding.findingId}`, ticket, pull, finding, { earlier, twoReviewers, worker });
  }

  private keptWorkerKeys(pull: LinkedPull, finding: FindingKey): string {
    return `finding-kept-worker:${finding.mention ?? ""}:${finding.findingId}:${formatChangeRef(pull.ref)}:`;
  }

  /** On how many other heads the worker was told to fix this finding without an answer of the owner. */
  private toldElsewhere(pull: LinkedPull, finding: FindingKey): number {
    const keys = this.keptWorkerKeys(pull, finding);
    return Object.keys(this.run.state.sent).filter((key) => key.startsWith(keys) && key !== `${keys}${pull.headSha}`).length;
  }

  private async tellKept(pull: LinkedPull, finding: FindingKey, earlier: number, workerName: string | undefined): Promise<WorkerTold> {
    const { sent } = this.run.state;
    const key = `${this.keptWorkerKeys(pull, finding)}${pull.headSha}`;
    if (sent[key] !== undefined) return "told";
    if (workerName === undefined) return "no-worker";
    const pr = formatChangeRef(pull.ref);
    this.run.act(`tell ${workerName} to ${earlier < TRIES_BEFORE_MANAGER ? "fix" : "leave to its manager"} finding ${finding.findingId} on ${pr}, which the AI review keeps`);
    if (this.dry) return "not-sent";
    try {
      await this.deps.sessions.send(workerName, findingKeptText(finding.findingId, pr, pull.headSha.slice(0, 7), earlier));
    } catch (error) {
      this.run.note(`${workerName}: the message about finding ${finding.findingId} on ${pr} was not sent (${errorReason(error)}); tried next run`);
      return "not-sent";
    }
    sent[key] = this.run.now();
    await this.run.save();
    return "told";
  }

  /**
   * Whether the event about a taken back question goes out, or went out, on
   * this head: the worker then hears nothing about the finding here. It goes
   * out once per question, and one taken back longer ago than the sent keys
   * last counts as told.
   */
  private lostGoesOut(pull: LinkedPull, lost: LostQuestion): boolean {
    const keys = `${KEPT_EVENT}${lost.decision.posted.id}`;
    const told = Object.keys(this.run.state.sent).filter((key) => key.startsWith(`${keys}:`));
    if (told.length > 0) return told.includes(`${keys}:${formatChangeRef(pull.ref)}:${pull.headSha}`);
    return this.run.now() - Date.parse(lost.decision.withdrawn?.at ?? "") <= SENT_RETENTION_MS;
  }

  /** Tells the manager that its question was taken back without an answer that counts. */
  private tellLost(ticket: string, pull: LinkedPull, finding: FindingKey, lost: LostQuestion, twoReviewers: boolean): void {
    const { id } = lost.decision.posted;
    this.emitKept(`${KEPT_EVENT}${id}`, ticket, pull, finding, { earlier: this.toldElsewhere(pull, finding), twoReviewers, lost: { id, by: lost.by } });
  }

  /** Queues a `finding-kept` event, once per `key`, PR and head. */
  private emitKept(key: string, ticket: string, pull: LinkedPull, finding: FindingKey, about: Pick<Parameters<typeof findingKeptDetail>[0], "earlier" | "twoReviewers" | "worker" | "lost">): void {
    const { findingId } = finding;
    const pr = formatChangeRef(pull.ref);
    const full = `${key}:${pr}:${pull.headSha}`;
    if (this.run.state.sent[full] !== undefined) return;
    const line = `tell the track's manager that the AI review keeps finding ${findingId} on ${pr}`;
    if (this.dry) return this.run.act(line);
    const detail = findingKeptDetail({ findingId, ticket, pr, sha7: pull.headSha.slice(0, 7), ...about });
    if (this.run.emit(full, { type: "finding-kept", ticket, pr, detail })) this.run.act(line);
  }

  /** The owner's "fix" stands on this head: tells the worker and the manager, each once per decision and head, once the answer was acted on. */
  private async stands(ticket: string, pull: LinkedPull, finding: FindingKey, decision: Decision, questions: readonly Decision[], workerName: string | undefined): Promise<void> {
    if (decision.acted === undefined) return;
    const decisionId = decision.posted.id;
    const pr = formatChangeRef(pull.ref);
    const sha7 = pull.headSha.slice(0, 7);
    const worker = await this.tellStands(pull, finding.findingId, decisionId, Date.parse(decision.acted.at), workerName);
    if (this.dry) return;
    const lost = lostAskAgain(questions, finding, decision)?.posted.id;
    this.run.emit(`finding-stands:${decisionId}:${pull.headSha}`, {
      type: "finding-stands",
      ticket,
      pr,
      detail: findingStandsDetail({ findingId: finding.findingId, pr, sha7, decisionId, worker, lost }),
    });
  }

  private async tellStands(pull: LinkedPull, findingId: string, decisionId: string, actedAt: number, workerName: string | undefined): Promise<WorkerTold> {
    const key = standsWorkerKey(decisionId, pull.headSha);
    if (this.run.state.sent[key] !== undefined) return "told";
    if (workerName === undefined) return "no-worker";
    // The decision's own fix message failed this run: it is the one to send again, and it stands for this one.
    if (this.fixOwed(decisionId, actedAt)) return "not-sent";
    const pr = formatChangeRef(pull.ref);
    this.run.act(`tell ${workerName} that your "fix" of finding ${findingId} on ${pr} stands (${decisionId})`);
    if (this.dry) return "not-sent";
    try {
      await this.deps.sessions.send(workerName, findingStandsText(findingId, pr, pull.headSha.slice(0, 7), decisionId));
    } catch (error) {
      this.run.note(`${workerName}: the message that ${decisionId} stands was not sent (${errorReason(error)}); tried next run`);
      return "not-sent";
    }
    this.run.state.sent[key] = this.run.now();
    await this.run.save();
    return "told";
  }

  /** Withdraws every held-finding question for the PR that is not withdrawn and not acted on: it merged or closed. */
  async withdraw(pull: ChangeRef, reason: string): Promise<void> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return;
    for (const decision of await this.questions(pull)) {
      if (decision.status === "withdrawn" || decision.acted !== undefined) continue;
      this.run.act(`withdraw ${decision.posted.id}: ${reason}`);
      if (this.dry) continue;
      try {
        await inbox.store.withdraw(decision.posted.id, reason, { by: "clerk" });
      } catch (error) {
        // A failed withdraw never keeps the merge or close handling from running. The clerk does not
        // look at a finished ticket again, so the owner withdraws the question.
        this.run.note(`${decision.posted.id}: not withdrawn (${errorReason(error)}); withdraw it in the Inbox`);
      }
    }
  }
}
