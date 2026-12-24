import type { FindingThreadsRead, LinkedPull } from "../codehost/codehost.js";
import type { Inbox } from "../decisions/inbox.js";
import type { Decision } from "../decisions/model.js";
import { type ChangeRef, formatChangeRef, parseChangeRef, parseTicketRef, sameChange, type TicketRef } from "../refs.js";
import { Refusal } from "../refusal.js";
import { type FindingKey, findingOf, isSigned, newestAnswer, questionsAbout } from "./finding-answers.js";
import { askedAgainFact, findingQuestion, type HeldFinding, heldFindings, MAX_ASK_AGAIN_REASON } from "./held-findings.js";

/** What `klyro decision ask-again` reads and posts with. */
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
  const question = findingQuestion(decision.posted.track, ticket, pull, held, askedAgainFact(decision.posted.id, words));
  return (await deps.inbox.post(question, { clerk: true, fresh: true })).decision;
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
  const open = about.find((d) => d.status === "open");
  if (open !== undefined) throw new Refusal(`${open.posted.id} already asks the owner about this finding; wait for its answer`);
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
  const read = await deps.findingThreads(pull.ref);
  if (read.headSha !== pull.headSha) throw new Refusal(`${name} got a new head just now; run the command again`);
  const held = heldFindings(read).find((f) => f.id === finding.findingId && f.mention === finding.mention);
  // The question says that the PR is at changes requested, as the clerk checks before it asks.
  if (held === undefined || pull.reviewDecision !== "changes_requested") {
    throw new Refusal(`the AI review does not hold finding ${finding.findingId} on ${name} at ${pull.headSha.slice(0, 7)}`);
  }
  return { pull, held };
}
