import { createHash } from "node:crypto";
import type { FindingComment, FindingThreadsRead, LinkedPull } from "../codehost/codehost.js";
import type { Inbox } from "../decisions/inbox.js";
import { type Decision, isClerkFindingQuestion, MAX_FACT } from "../decisions/model.js";
import { type ChangeRef, formatChangeRef, formatTicketRef, parseChangeRef, type TicketRef } from "../refs.js";
import type { SessionService } from "../sessions/service.js";
import { cut, safeText } from "../text.js";
import type { PullHost } from "./clerk.js";
import { errorReason } from "./errors.js";
import { type ClerkState, SENT_RETENTION_MS } from "./state.js";

/**
 * Held review findings (SPEC "Held review findings"): a finding the AI
 * reviewer upheld on the PR's current head after the worker contested it in
 * its thread. Only the owner can accept one, so the clerk asks them in the
 * decision inbox, once per finding id and head, and acts on their signed
 * answer: it posts the accept command from the owner's login, or tells the
 * worker to fix it. No session ever posts the accept.
 *
 * A finding with no thread is contested by a PR comment that quotes its id.
 * The reviewer posts no outcome for it: its only ruling is the `upheld`
 * status in the hidden `zuke-ai-state` block of its own PR comment, which
 * `reviewerStates` reads.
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
const SEVERITIES = ["none", "low", "medium", "high", "critical"] as const;
export type FindingSeverity = (typeof SEVERITIES)[number] | "unknown";
const SAFE_PATH = /^[A-Za-z0-9._/-]{1,300}$/;
/** Outcomes after which an accept or a fix is no longer needed. */
const SETTLED_OUTCOMES: ReadonlySet<string> = new Set(["accepted", "fixed", "dismissed"]);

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
  /** The marker name of the reviewer whose state holds it upheld (no thread only). */
  readonly reviewer?: string;
  /** The login of that reviewer's state comment (no thread only). */
  readonly stateBy?: string;
  /** The reviewer's stored reason for keeping it: model text, data only (no thread only). */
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

function sameLogin(a: string, b: string): boolean {
  return a !== "" && a.toLowerCase() === b.toLowerCase();
}

function time(at: string): number {
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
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

/** The mention the accept option of a signed question names: the reviewer the owner signed the accept for. */
export function signedMention(posted: { readonly options: readonly { readonly id: string; readonly effect?: string | undefined }[] }): string | undefined {
  const effect = posted.options.find((o) => o.id === "accept")?.effect;
  return effect === undefined ? undefined : SIGNED_MENTION.exec(effect)?.[1];
}

const SIGNED_MENTION = /posts `(@[A-Za-z0-9][A-Za-z0-9-]{0,38}) accept /;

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

/**
 * The findings the AI reviewer upheld on the PR's current head after the
 * PR's author (the worker, from the owner's login) contested them in their
 * thread. Pure.
 */
export function heldFindings(read: FindingThreadsRead): HeldFinding[] {
  const held: HeldFinding[] = [];
  const threaded = new Set<string>();
  for (const thread of read.threads) {
    const root = rootOf(thread.comments[0]);
    if (root !== undefined) threaded.add(root.id);
  }
  for (const thread of read.threads) {
    const root = rootOf(thread.comments[0]);
    if (root === undefined) continue;
    const upheld = newest(outcomesOf(root, thread.comments));
    if (upheld?.kind !== "upheld") continue;
    const contests = thread.comments.slice(1).filter((c) => {
      if (c.bot || !sameLogin(c.author, read.author)) return false;
      const body = c.body.trim();
      return !body.startsWith("<!-- zuke-ai-") && !body.startsWith(`${root.mention} accept`);
    });
    const contest = newest(contests);
    if (contest === undefined || !(time(contest.at) < time(upheld.at))) continue;
    if (!read.changesReviews.some((r) => r.bot && sameLogin(r.author, root.author) && r.commit === read.headSha)) continue;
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
    });
  }
  const states = reviewerStates(read);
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
    // Rule 4: the state's own Bot requested changes on the head, before the state comment.
    if (!read.changesReviews.some((r) => r.bot && sameLogin(r.author, state.by) && r.commit === read.headSha && !(time(r.at) > time(state.at)))) continue;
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
      reviewer: state.reviewer,
      stateBy: state.by,
      ...(stored.rationale !== undefined ? { rationale: stored.rationale } : {}),
    });
  }
  return held;
}

const STATE_STATUSES = ["open", "upheld", "dismissed", "accepted", "fixed", "refuted"] as const;
export type StateStatus = (typeof STATE_STATUSES)[number];

/** One finding as a reviewer's state block stores it, after validation. */
export interface StateFinding {
  readonly id: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly status: StateStatus;
  readonly path?: string;
  /** The reviewer's reason for its verdict: model text, data only. */
  readonly rationale?: string;
}

/** The newest state one AI reviewer stored in its PR comment. */
export interface ReviewerState {
  /** The name the comment's marker gives. */
  readonly reviewer: string;
  /** The comment's author: a Bot login. */
  readonly by: string;
  /** The comment's time: when it was last edited, or else posted. */
  readonly at: string;
  /** The accept command's mention, from the comment's last Commands block. */
  readonly mention?: string;
  readonly findings: readonly StateFinding[];
}

/** The reviewer comment's marker, the whole first line (hosts/types.js:64-80 of `@zuke/ai`). */
const REVIEW_MARKER = /^<!-- zuke-ai-review:([^\n]{1,100}) -->$/;
/** A state block, untagged or tagged with base64 of a reviewer's name (state.js:111-114 of `@zuke/ai`). */
const STATE_BLOCK = /<!-- zuke-ai-state(?:@([A-Za-z0-9+\/=]+))?:([A-Za-z0-9+\/=]+) -->/g;
const COMMANDS_START = "<details><summary>Commands</summary>";
const COMMANDS_END = "</details>";
/** The Commands table's accept row, anchored to the row's start so a finding title in another table cannot plant one. */
const COMMANDS_ACCEPT = /^\| `(@[A-Za-z0-9][A-Za-z0-9-]{0,38}) accept <id> <reason>` \|/;
const STATE_ID = /^[0-9a-z]{1,16}$/;

/** The body's lines, split on "\n" only, each without one trailing "\r". */
function rawLines(body: string): string[] {
  return body.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** The name a block's tag decodes to, only when the tag is that name's canonical base64; else undefined. */
function tagName(tag: string): string | undefined {
  try {
    const name = utf8(Buffer.from(tag, "base64"));
    return Buffer.from(name, "utf8").toString("base64") === tag ? name : undefined;
  } catch {
    return undefined;
  }
}

/** The mention in the last Commands block's accept row, or undefined. */
function commandsMention(text: readonly string[]): string | undefined {
  const start = text.lastIndexOf(COMMANDS_START);
  if (start < 0) return undefined;
  const end = text.indexOf(COMMANDS_END, start + 1);
  if (end < 0) return undefined;
  let mention: string | undefined;
  for (const line of text.slice(start + 1, end)) mention = COMMANDS_ACCEPT.exec(line)?.[1] ?? mention;
  return mention;
}

/** The findings of one state block, validated field by field; undefined when the block does not decode. */
function stateFindings(block: string): StateFinding[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8(Buffer.from(block, "base64")));
  } catch {
    return undefined;
  }
  const list = (parsed as { findings?: unknown } | null)?.findings;
  if (!Array.isArray(list)) return undefined;
  const out: StateFinding[] = [];
  for (const item of list as unknown[]) {
    if (item === null || typeof item !== "object") continue;
    const f = item as Record<string, unknown>;
    if (typeof f["id"] !== "string" || !STATE_ID.test(f["id"]) || typeof f["title"] !== "string") continue;
    const status = f["status"];
    if (typeof status !== "string" || !(STATE_STATUSES as readonly string[]).includes(status)) continue;
    const severity = f["severity"];
    const file = f["file"];
    const rationale = f["rationale"];
    out.push({
      id: f["id"],
      title: f["title"],
      severity: typeof severity === "string" && (SEVERITIES as readonly string[]).includes(severity) ? (severity as FindingSeverity) : "unknown",
      status: status as StateStatus,
      ...(typeof file === "string" && SAFE_PATH.test(file) ? { path: file } : {}),
      ...(typeof rationale === "string" ? { rationale } : {}),
    });
  }
  return out;
}

/** A panel's marker name: `panel:` and its members' names, joined by ` + ` (panel.js `panelHas` of `@zuke/ai`). */
const PANEL_PREFIX = "panel:";
const PANEL_SEPARATOR = " + ";

/** Whether no one but its own Bot author edited the comment; an edit whose editor GitHub does not name counts as someone else's. */
function editedOnlyByAuthor(comment: FindingComment): boolean {
  if (comment.editedAt === undefined && comment.editedBy === undefined) return true;
  return comment.editedBy !== undefined && comment.editedByBot === true && sameLogin(comment.editedBy, comment.author);
}

/**
 * The newest stored state of each AI reviewer on the PR, from the newest Bot
 * comment that opens with each marker. A newest comment someone else edited
 * gives no state. A single reviewer's state is the last block that is
 * untagged or tagged with the marker's name. A panel's comment
 * (`panel:<a> + <b>`) holds one state per member: the last block tagged with
 * that member's name, as that member's state. Anything that does not validate
 * is left out. Pure.
 */
export function reviewerStates(read: FindingThreadsRead): ReviewerState[] {
  // One newest comment per reviewer name, across its own marker and any panel it sits on: a newer panel
  // comment without a member's block means that member has no state, not a reason to look further back.
  const newestByReviewer = new Map<string, { comment: FindingComment; at: string; panel: boolean }>();
  for (const comment of read.comments) {
    if (!comment.bot) continue;
    const name = REVIEW_MARKER.exec(rawLines(comment.body)[0] ?? "")?.[1];
    if (name === undefined) continue;
    const panel = name.startsWith(PANEL_PREFIX);
    const at = comment.editedAt ?? comment.at;
    for (const reviewer of panel ? name.slice(PANEL_PREFIX.length).split(PANEL_SEPARATOR) : [name]) {
      if (reviewer === "") continue;
      const seen = newestByReviewer.get(reviewer);
      if (seen === undefined || time(at) >= time(seen.at)) newestByReviewer.set(reviewer, { comment, at, panel });
    }
  }
  const states: ReviewerState[] = [];
  for (const [reviewer, { comment, at, panel }] of newestByReviewer) {
    // A newest comment someone else edited gives no state: falling back to an older one could revive a stale ruling.
    if (!editedOnlyByAuthor(comment)) continue;
    const block = [...comment.body.matchAll(STATE_BLOCK)].filter((m) => (m[1] === undefined ? !panel : tagName(m[1]) === reviewer)).at(-1);
    const findings = block === undefined ? undefined : stateFindings(block[2] ?? "");
    if (findings === undefined) continue;
    const mention = commandsMention(rawLines(comment.body));
    states.push({ reviewer, by: comment.author, at, ...(mention !== undefined ? { mention } : {}), findings });
  }
  return states;
}

/** The newest of `states` with a mention that stores `id`, with that stored finding. */
function stateOf(states: readonly ReviewerState[], id: string): { state: ReviewerState & { mention: string }; stored: StateFinding } | undefined {
  const state = newest(states.filter((s) => s.mention !== undefined && s.findings.some((f) => f.id === id)));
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
 * accept answered on an older head still acts), or undefined. Pure.
 */
export function findingStateFor(read: FindingThreadsRead, findingId: string): FindingStateFacts | undefined {
  const reviewers = reviewerStates(read).filter((s) => read.changesReviews.some((r) => r.bot && sameLogin(r.author, s.by)));
  const picked = stateOf(reviewers, findingId);
  if (picked === undefined) return undefined;
  const { state, stored } = picked;
  return { mention: state.mention, severity: stored.severity, ...(stored.path !== undefined ? { path: stored.path } : {}), newestOutcome: stored.status };
}

/** The finding's thread, or else its newest reviewer state: what the act steps read. Pure. */
export function findingLookup(read: FindingThreadsRead, findingId: string): FindingThreadFacts | FindingStateFacts | undefined {
  return findingThreadFor(read, findingId) ?? findingStateFor(read, findingId);
}

/**
 * The thread of one finding, by rules 1 and 2 only: the accept step reads it
 * when the finding may no longer be held. Pure; undefined when no thread has it.
 */
export function findingThreadFor(read: FindingThreadsRead, findingId: string): FindingThreadFacts | undefined {
  for (const thread of read.threads) {
    const root = rootOf(thread.comments[0]);
    if (root === undefined || root.id !== findingId) continue;
    const outcome = newest(outcomesOf(root, thread.comments));
    return {
      mention: root.mention,
      severity: root.severity,
      ...placeOf(thread),
      ...(outcome !== undefined ? { newestOutcome: outcome.kind } : {}),
    };
  }
  return undefined;
}

/** A short tag for the PR's head: the first 10 hex characters of sha256(`<pr in lower case>\0<head>`). */
export function findingHeadTag(pr: string, head: string): string {
  return createHash("sha256").update(`${pr.toLowerCase()}\0${head}`).digest("hex").slice(0, 10);
}

/** The base id of the clerk's question about one finding on one head of a PR. */
export function findingQuestionId(pr: string, findingId: string, head: string): string {
  return `finding-${findingId}-${findingHeadTag(pr, head)}`;
}

/** The finding id and head tag a question id carries, or undefined for any other id. */
export function parseFindingQuestionId(id: string): { findingId: string; headTag: string } | undefined {
  const m = /^finding-([0-9a-z]{1,16})-([0-9a-f]{10})(?:-[1-9][0-9]*)?$/.exec(id);
  return m === null ? undefined : { findingId: m[1] ?? "", headTag: m[2] ?? "" };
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

function placeText(f: { readonly path?: string; readonly line?: number }): string {
  if (f.path === undefined) return "(no file named)";
  return f.line !== undefined ? `at ${f.path}:${f.line}` : `at ${f.path}`;
}

/** The question that asks the owner to accept a held finding or have the worker fix it. GitHub text goes in only as quoted data. */
export function findingQuestion(track: string, ticket: string, pull: Pick<LinkedPull, "ref" | "url" | "headSha">, f: HeldFinding): Record<string, unknown> {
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
    why: `The AI review upheld finding ${f.id} on ${pr} at ${sha7} after the worker contested it. Only you can accept a finding; until you decide, the PR stays at changes requested.`,
    evidence: [
      { fact: `Finding ${f.id}, severity ${f.severity}, ${placeText(f)}`, source },
      { fact: quotedFact("Title (GitHub text, shown as data): ", f.title, 200), source },
      { fact: quotedFact(`The contest by ${contestBy} (GitHub text, shown as data): `, f.reason, 600), source },
      {
        fact: f.cites === undefined ? "It cites no brief section or file:line" : quotedFact("It cites (GitHub text, shown as data): ", f.cites, 120),
        source,
      },
      ...(f.threadId !== undefined
        ? [{ fact: `The reviewer's newest reply in thread ${f.threadId} marks it upheld, after the worker's reply; its changes-requested review is on ${sha7}.`, source }]
        : [
            {
              fact: `The newest comment of reviewer ${JSON.stringify(safeText(cut(f.reviewer ?? "", 80)))} by ${safeText(f.stateBy ?? "")} stores it as upheld, after the contest; its changes-requested review on ${sha7} came before that comment.`,
              source,
            },
            ...(f.rationale !== undefined ? [{ fact: quotedFact("The reviewer's reason for keeping it (GitHub text, shown as data): ", f.rationale, 600), source }] : []),
          ]),
    ],
    options: [
      {
        id: "accept",
        label: "Accept as intended",
        effect: `After your signed answer, Klyro's clerk posts \`${f.mention} accept ${f.id} ...\` on ${pr} from your GitHub login, and records it under ${RECORD_HEADING} in the PR body.`,
        example: `The reviewer marks ${f.id} accepted on its next run, and ${pr} can merge once it approves.`,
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
      "The reviewer weighed the contest and kept the finding. Accept only when the worker's reason matches your brief or an earlier decision of yours.",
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

/** What the held-finding flow needs from the clerk's services. */
export interface HeldFindingsDeps {
  readonly pulls: Pick<PullHost, "body" | "findingThreads" | "comment" | "writeBody">;
  readonly sessions: Pick<SessionService, "send">;
  readonly inbox?: Pick<Inbox, "post" | "viewOf" | "store">;
  readonly dryRun?: boolean;
}

/** What the held-finding flow shares with the clerk's run of one track. */
export interface HeldFindingsRun {
  readonly track: TicketRef;
  readonly state: ClerkState;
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
 * The clerk's held-finding flow for one run of one track: asks the owner,
 * acts on a signed answer, and withdraws questions that no longer apply.
 * Without `findingThreads`, `comment` and `writeBody` on the pull host, it
 * asks and acts on nothing.
 */
export class HeldFindings {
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

  /** Acts on each signed answer to a held-finding question for this PR. */
  async act(ticket: string, pull: LinkedPull, workerName: string | undefined): Promise<void> {
    const inbox = this.deps.inbox;
    const { findingThreads, comment, writeBody } = this.deps.pulls;
    if (inbox === undefined || findingThreads === undefined || comment === undefined || writeBody === undefined) return;
    for (const decision of await this.questions(pull.ref)) {
      if (decision.status !== "answered" || decision.answer === undefined) continue;
      const id = decision.posted.id;
      const parsed = parseFindingQuestionId(id);
      if (parsed === undefined) continue;
      if (decision.acted !== undefined) {
        const actedAt = Date.parse(decision.acted.at);
        if (decision.acted.chosen === "accept") await this.accept(ticket, pull, id, parsed.findingId, actedAt, signedMention(decision.posted));
        else if (decision.acted.chosen === "fix") await this.retryFix(ticket, pull, id, parsed.findingId, actedAt, workerName);
        continue;
      }
      const view = await inbox.viewOf(decision);
      if (!view.settled || view.signature.state !== "signed") {
        const why = view.signature.state === "invalid" ? view.signature.why : "no signature";
        this.run.note(`${id}: the answer is not signed (${why}); Klyro does not act on it`);
        continue;
      }
      const chosen = decision.answer.chosen;
      if (chosen === "accept") {
        this.run.act(`accept finding ${parsed.findingId} on ${formatChangeRef(pull.ref)}: you answered ${id} with "accept"`);
        if (this.dry) continue;
        await inbox.store.acted(id, "accept");
        await this.accept(ticket, pull, id, parsed.findingId, this.run.now(), signedMention(decision.posted));
      } else if (chosen === "fix") {
        await this.firstFix(ticket, pull, id, parsed.findingId, workerName);
      } else {
        this.run.note(`${id}: the answer "${safeText(chosen)}" is not one Klyro acts on`);
      }
    }
  }

  /** The accept's two steps, each once: post the accept command, then record it in the PR body. */
  private async accept(ticket: string, pull: LinkedPull, id: string, findingId: string, actedAt: number, signed: string | undefined): Promise<void> {
    const state = this.run.state;
    const acceptKey = `finding-accept:${id}`;
    const recordKey = `finding-record:${id}`;
    if (state.sent[acceptKey] !== undefined && state.sent[recordKey] !== undefined) return;
    const now = this.run.now();
    if (now - actedAt > SENT_RETENTION_MS) return this.acceptRetentionOver(ticket, pull, id, findingId, actedAt);
    if (this.dry) return;
    const pr = formatChangeRef(pull.ref);
    const { findingThreads, comment, writeBody, body } = this.deps.pulls;
    if (findingThreads === undefined || comment === undefined || writeBody === undefined) return;
    let thread;
    try {
      thread = findingLookup(await findingThreads(pull.ref), findingId);
    } catch (error) {
      this.run.note(`${pr}: review threads could not be read (${errorReason(error)}); the accept for ${id} is tried next run`);
      return;
    }
    if (state.sent[acceptKey] === undefined) {
      if (thread === undefined) {
        this.run.note(`${id}: finding ${findingId} is in no thread or review state on ${pr}; the accept is tried next run`);
        return;
      }
      if (thread.newestOutcome !== undefined && SETTLED_OUTCOMES.has(thread.newestOutcome)) {
        this.run.note(`${id}: finding ${findingId} is already ${thread.newestOutcome}; nothing posted`);
      } else if (thread.mention !== signed) {
        // The command goes only to the reviewer the owner signed for, never to one the thread names since.
        this.run.note(`${id}: finding ${findingId}'s thread names ${thread.mention}, not the ${signed ?? "reviewer"} you signed for; nothing posted`);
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
    }
    if (state.sent[recordKey] === undefined) {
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
      state.sent[recordKey] = this.run.now();
      await this.run.save();
    }
  }

  /**
   * Past SENT_RETENTION_MS, a missing sent key proves nothing: the clerk
   * decides from the PR body and the thread alone, and raises the accept to
   * the owner when either shows it unfinished.
   */
  private async acceptRetentionOver(ticket: string, pull: LinkedPull, id: string, findingId: string, actedAt: number): Promise<void> {
    const pr = formatChangeRef(pull.ref);
    const { findingThreads, body } = this.deps.pulls;
    if (findingThreads === undefined) return;
    let current;
    let thread;
    try {
      current = await body(pull.ref);
      thread = findingLookup(await findingThreads(pull.ref), findingId);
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
      text: findingStuckText(pr, id, findingId),
    };
  }

  /** A signed "fix" not yet acted on: mark it and message the worker, unless the finding is already settled. */
  private async firstFix(ticket: string, pull: LinkedPull, id: string, findingId: string, workerName: string | undefined): Promise<void> {
    const inbox = this.deps.inbox;
    const findingThreads = this.deps.pulls.findingThreads;
    if (inbox === undefined || findingThreads === undefined) return;
    const pr = formatChangeRef(pull.ref);
    let thread;
    try {
      thread = findingLookup(await findingThreads(pull.ref), findingId);
    } catch (error) {
      this.run.note(`${pr}: review threads could not be read (${errorReason(error)}); the fix for ${id} is tried next run`);
      return;
    }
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

  /** A "fix" acted on whose message did not go out: sent again while its key is missing, within SENT_RETENTION_MS. Never raised. */
  private async retryFix(ticket: string, pull: LinkedPull, id: string, findingId: string, actedAt: number, workerName: string | undefined): Promise<void> {
    if (this.run.state.sent[`finding-fix:${id}`] !== undefined || this.run.now() - actedAt > SENT_RETENTION_MS) return;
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
    await this.run.save();
  }

  /**
   * Withdraws open questions asked about another head, then, while the PR has
   * changes requested, asks once per held finding
   * on this head. The decision store is the dedupe: a base id that exists,
   * even withdrawn, is never asked again.
   */
  async check(ticket: string, pull: LinkedPull): Promise<void> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return;
    const pr = formatChangeRef(pull.ref);
    const tag = findingHeadTag(pr, pull.headSha);
    const sha7 = pull.headSha.slice(0, 7);
    for (const decision of await this.questions(pull.ref)) {
      if (decision.status !== "open" || parseFindingQuestionId(decision.posted.id)?.headTag === tag) continue;
      this.run.act(`withdraw ${decision.posted.id}: ${pr} has a new head, ${sha7}`);
      if (this.dry) continue;
      try {
        // Only while it is still unanswered: a signed answer given since the list is acted on next run.
        await inbox.store.withdraw(decision.posted.id, `${pr} has a new head, ${sha7}`, { answerAt: undefined });
      } catch (error) {
        this.run.note(`${decision.posted.id}: not withdrawn (${errorReason(error)}); its answer is acted on next run`);
      }
    }
    const findingThreads = this.deps.pulls.findingThreads;
    if (findingThreads === undefined || this.deps.pulls.comment === undefined || this.deps.pulls.writeBody === undefined) return;
    if (pull.reviewDecision !== "changes_requested") return;
    let read;
    try {
      read = await findingThreads(pull.ref);
    } catch (error) {
      this.run.note(`${pr}: review threads could not be read (${errorReason(error)}); held findings are checked next run`);
      return;
    }
    // A push between the two reads: the next run reads the new head.
    if (read.headSha !== pull.headSha) return;
    for (const finding of heldFindings(read)) {
      const base = findingQuestionId(pr, finding.id, pull.headSha);
      if ((await inbox.store.latest(base)) !== undefined) continue;
      this.run.act(`ask in the inbox whether to accept finding ${finding.id} on ${pr}`);
      if (this.dry) continue;
      try {
        await inbox.post(findingQuestion(formatTicketRef(this.run.track), ticket, pull, finding), { clerk: true });
      } catch (error) {
        this.run.note(`${pr}: the question about finding ${finding.id} could not be posted (${errorReason(error)}); asked again next run`);
      }
    }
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
        await inbox.store.withdraw(decision.posted.id, reason);
      } catch (error) {
        // A failed withdraw never keeps the merge or close handling from running. The clerk does not
        // look at a finished ticket again, so the owner withdraws the question.
        this.run.note(`${decision.posted.id}: not withdrawn (${errorReason(error)}); withdraw it on the Decisions page`);
      }
    }
  }
}
