import type { FindingThreadsRead, LinkedPull } from "../codehost/codehost.js";
import type { Inbox } from "../decisions/inbox.js";
import type { Decision } from "../decisions/model.js";
import { type ChangeRef, formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, sameChange, type TicketRef } from "../refs.js";
import { Refusal } from "../refusal.js";
import { type FindingKey, findingOf, isSigned, newestAnswer, questionsAbout } from "./finding-answers.js";
import { askedAgainFact, askFindingFact, findingQuestion, heldByTwo, type HeldFinding, heldFindings, MAX_ASK_AGAIN_REASON } from "./held-findings.js";

/** What `klyro decision ask-again` and `ask-finding` read and post with. */
export interface AskAgainDeps {
  readonly inbox: Pick<Inbox, "post" | "viewOf" | "store">;
  linked(ticket: TicketRef): Promise<LinkedPull[]>;
  findingThreads(change: ChangeRef): Promise<FindingThreadsRead>;
}

/**
 * Asks the owner once more about a held finding they answered with "fix",
 * because it cannot be fixed as asked (SPEC "Held review findings"). It posts
 * the clerk's own question for the PR's current head, with the reason as
 * quoted data, and returns it. It answers, withdraws and marks nothing.
 * Throws a `Refusal`, with nothing posted, when that answer does not stand or
 * the finding is not held now. The caller checks who asks.
 */
export async function askAgain(deps: AskAgainDeps, decision: Decision, reason: string): Promise<Decision> {
  const words = checkedReason(reason);
  const { finding, ticket, pr } = findingAsked(decision);
  await requireStanding(deps, decision, finding);
  const { pull, held } = await heldNow(deps, finding, ticket, pr);
  // Again, right before the post: the reads above take a while, and the owner or the clerk may have moved on.
  await requireStanding(deps, await deps.inbox.store.get(decision.posted.id), finding);
  return postQuestion(deps, decision.posted.track, ticket, pull, held, askedAgainFact(decision.posted.id, words));
}

async function postQuestion(deps: AskAgainDeps, track: string, ticket: string, pull: LinkedPull, held: HeldFinding, why: string): Promise<Decision> {
  return (await deps.inbox.post(findingQuestion(track, ticket, pull, held, why), { clerk: true, fresh: true })).decision;
}

/** The finding id as the AI reviewer writes it. The refusal never repeats what was given. */
export function checkedFindingId(text: string): string {
  if (!/^[0-9a-z]{1,16}$/.test(text)) throw new Refusal("that is not a finding id: one has 1 to 16 lowercase letters and digits, as `klyro change comments` shows it");
  return text;
}

/**
 * Asks the owner about a finding the AI review holds on the head of the
 * ticket's open PR, for the track's manager (SPEC "Held review findings"). It
 * posts the clerk's own question, with the reason as quoted data, and returns
 * it. After a signed "fix" it does what `askAgain` does. Throws a `Refusal`,
 * with nothing posted, when the finding is not held now, is asked about
 * already or was accepted. The caller checks who asks, and that the ticket is
 * on `track`.
 */
export async function askFinding(deps: AskAgainDeps, about: { readonly track: TicketRef; readonly ticket: TicketRef; readonly findingId: string }, reason: string): Promise<Decision> {
  const words = checkedReason(reason);
  const findingId = checkedFindingId(about.findingId);
  const ticket = formatTicketRef(about.ticket);
  const open = (await deps.linked(about.ticket)).filter((p) => p.state === "open");
  const [pull] = open;
  if (pull === undefined) throw new Refusal(`${ticket} has no open pull request that closes it`);
  if (open.length > 1) throw new Refusal(`${ticket} has ${open.length} open pull requests; close all but one first`);
  const held = await heldOnHead(deps, pull);
  const { mention } = heldOne(held, pull, (f) => f.id === findingId, findingId);
  if (heldByTwo(held, findingId)) throw new Refusal(`two reviewers hold a finding ${findingId}; ask the owner with an ordinary decision (\`klyro decision post\`)`);
  const finding: FindingKey = { findingId, mention };
  const fixed = await requireAskable(deps, pull, finding);
  if (fixed !== undefined) return askAgain(deps, fixed, words);
  const now = await heldNow(deps, finding, ticket, pull.ref);
  // Again, right before the post, as `askAgain` does.
  const since = await requireAskable(deps, pull, finding);
  if (since !== undefined) throw new Refusal(`the owner just answered "fix" in ${since.posted.id}; run the command again if it still cannot be fixed`);
  return postQuestion(deps, formatTicketRef(about.track), ticket, now.pull, now.held, askFindingFact(words));
}

/** Refuses while a question about the finding is open, or once its newest answer is a signed "accept". Returns that answer when it is a signed "fix". */
async function requireAskable(deps: AskAgainDeps, pull: LinkedPull, finding: FindingKey): Promise<Decision | undefined> {
  const about = questionsAbout(await deps.inbox.store.list({ pr: formatChangeRef(pull.ref) }), finding);
  refuseWhileOpen(about);
  const newest = newestAnswer(about, finding);
  if (newest === undefined || !isSigned(await deps.inbox.viewOf(newest))) return undefined;
  if (newest.answer?.chosen === "accept") throw new Refusal(`the owner accepted this finding in ${newest.posted.id}; Klyro's clerk acts on that answer`);
  return newest.answer?.chosen === "fix" ? newest : undefined;
}

function refuseWhileOpen(about: readonly Decision[]): void {
  const open = about.find((d) => d.status === "open");
  if (open !== undefined) throw new Refusal(`${open.posted.id} already asks the owner about this finding; wait for its answer`);
}

function checkedReason(reason: string): string {
  const words = reason.trim();
  if (words === "") throw new Refusal("the reason is empty; say why the finding cannot be fixed as asked");
  if (words.length > MAX_ASK_AGAIN_REASON) throw new Refusal(`the reason has ${words.length} characters; keep it to ${MAX_ASK_AGAIN_REASON}`);
  return words;
}

/** The finding, ticket and PR the decision asks about. */
function findingAsked(decision: Decision): { finding: FindingKey; ticket: string; pr: ChangeRef } {
  const finding = findingOf(decision);
  const { ticket, pr, id } = decision.posted;
  if (finding === undefined || ticket === undefined || pr === undefined) throw new Refusal(`${id} is not the clerk's question about a held review finding`);
  return { finding, ticket, pr: parseChangeRef(pr) };
}

/** Refuses unless `decision` is the newest answer about the finding, a signed "fix" the clerk acted on, with no question open. */
async function requireStanding(deps: AskAgainDeps, decision: Decision, finding: FindingKey): Promise<void> {
  const id = decision.posted.id;
  const about = questionsAbout(await deps.inbox.store.list({ pr: decision.posted.pr ?? "" }), finding);
  refuseWhileOpen(about);
  if (decision.status !== "answered" || decision.answer?.chosen !== "fix") throw new Refusal(`${id} has no "fix" answer to ask again about`);
  const newest = newestAnswer(about, finding);
  if (newest !== undefined && newest.posted.id !== id) throw new Refusal(`${newest.posted.id} holds a newer answer about this finding than ${id}`);
  if (!isSigned(await deps.inbox.viewOf(decision))) throw new Refusal(`the "fix" answer to ${id} is not signed by the owner`);
  if (decision.acted === undefined) throw new Refusal(`Klyro's clerk has not acted on the "fix" answer to ${id} yet; try again after its next run`);
}

/** The PR as it is now, and the finding held on its head. */
async function heldNow(deps: AskAgainDeps, finding: FindingKey, ticket: string, pr: ChangeRef): Promise<{ pull: LinkedPull; held: HeldFinding }> {
  const name = formatChangeRef(pr);
  const pull = (await deps.linked(parseTicketRef(ticket))).find((p) => sameChange(p.ref, pr));
  if (pull === undefined) throw new Refusal(`${name} is no longer linked to ${ticket}`);
  if (pull.state !== "open") throw new Refusal(`${name} is ${pull.state}, not open`);
  const held = await heldOnHead(deps, pull);
  return { pull, held: heldOne(held, pull, (f) => f.id === finding.findingId && f.mention === finding.mention, finding.findingId) };
}

/** The findings held on the PR's head; refuses when the head moved since the PR was read. */
async function heldOnHead(deps: AskAgainDeps, pull: LinkedPull): Promise<HeldFinding[]> {
  const read = await deps.findingThreads(pull.ref);
  if (read.headSha !== pull.headSha) throw new Refusal(`${formatChangeRef(pull.ref)} got a new head just now; run the command again`);
  return heldFindings(read);
}

function heldOne(held: readonly HeldFinding[], pull: LinkedPull, is: (finding: HeldFinding) => boolean, findingId: string): HeldFinding {
  const found = held.find(is);
  // The question says that the PR is at changes requested, as the clerk checks before it asks.
  if (found === undefined || pull.reviewDecision !== "changes_requested") {
    throw new Refusal(`the AI review does not hold finding ${findingId} on ${formatChangeRef(pull.ref)} at ${pull.headSha.slice(0, 7)}`);
  }
  return found;
}
