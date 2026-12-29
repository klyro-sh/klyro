import type { DecisionView } from "../decisions/inbox.js";
import { type Decision, isClerkFindingQuestion } from "../decisions/model.js";
import { type FindingSeverity, SEVERITIES } from "./reviewer-state.js";

/**
 * Which of the owner's answers about a held review finding counts, and
 * whether it still stands on a later head (SPEC "Held review findings").
 * Everything here is pure: held-findings.ts and ask-again.ts read the store
 * and act.
 */

/** The end of every advice that offers a worker to contest a finding. */
export const FIX_IS_FIXED = 'A finding the owner answered with "fix" is fixed, not contested again.';

/** One finding of one reviewer, on any head of its PR. */
export interface FindingKey {
  readonly findingId: string;
  /** The reviewer's mention, as its signed question names it; undefined when that question names none. */
  readonly mention: string | undefined;
}

const SIGNED_MENTION = /posts `(@[A-Za-z0-9][A-Za-z0-9-]{0,38}) accept /;

/** The mention the accept option of a signed question names: the reviewer the owner signed the accept for. */
export function signedMention(posted: { readonly options: readonly { readonly id: string; readonly effect?: string | undefined }[] }): string | undefined {
  const effect = posted.options.find((o) => o.id === "accept")?.effect;
  return effect === undefined ? undefined : SIGNED_MENTION.exec(effect)?.[1];
}

/** The finding id and head tag a question id carries, or undefined for any other id. */
export function parseFindingQuestionId(id: string): { findingId: string; headTag: string } | undefined {
  const m = /^finding-([0-9a-z]{1,16})-([0-9a-f]{10})(?:-[1-9][0-9]*)?$/.exec(id);
  return m === null ? undefined : { findingId: m[1] ?? "", headTag: m[2] ?? "" };
}

/** The finding a decision of the clerk asks about, or undefined for any other decision. */
export function findingOf(decision: Pick<Decision, "posted">): FindingKey | undefined {
  const parsed = isClerkFindingQuestion(decision) ? parseFindingQuestionId(decision.posted.id) : undefined;
  return parsed === undefined ? undefined : { findingId: parsed.findingId, mention: signedMention(decision.posted) };
}

/** The questions among `decisions` about one finding, on any head. */
export function questionsAbout<T extends Pick<Decision, "posted">>(decisions: readonly T[], finding: FindingKey): T[] {
  return decisions.filter((d) => {
    const about = findingOf(d);
    return about !== undefined && about.findingId === finding.findingId && about.mention === finding.mention;
  });
}

/**
 * The newest answer about one finding among one PR's decisions: the latest
 * `answer.at`, and at a tie the later posted. Withdrawn questions do not
 * count; an answer that is not signed does, so the caller must check it.
 */
export function newestAnswer(decisions: readonly Decision[], finding: FindingKey): Decision | undefined {
  let best: Decision | undefined;
  for (const d of questionsAbout(decisions, finding)) {
    if (d.status !== "answered" || d.answer === undefined) continue;
    if (best?.answer === undefined) {
      best = d;
      continue;
    }
    const later = Date.parse(d.answer.at) - Date.parse(best.answer.at) || Date.parse(d.postedAt) - Date.parse(best.postedAt);
    // Alike in both: the later one of the list, which the store sorts by when each was posted.
    if (later >= 0) best = d;
  }
  return best;
}

/** Whether an answer may be acted on: it is settled and its passkey signature verifies. */
export function isSigned(view: Pick<DecisionView, "settled" | "signature">): boolean {
  return view.settled && view.signature.state === "signed";
}

/** The first evidence fact of every question about a held finding. `askedSeverity` reads the severity back from it, so the two change together. */
export function findingFact(findingId: string, severity: FindingSeverity, place: string): string {
  return `Finding ${findingId}, severity ${severity}, ${place}`;
}

/** The severity a question showed the owner, from its first evidence fact (`findingFact`); undefined when it cannot be read. */
export function askedSeverity(decision: Pick<Decision, "posted">): FindingSeverity | undefined {
  const word = /^Finding [0-9a-z]{1,16}, severity ([a-z]+), /.exec(decision.posted.evidence[0]?.fact ?? "")?.[1];
  return word === "unknown" ? word : SEVERITIES.find((s) => s === word);
}

/** Whether a severity rose since the owner saw it. Any doubt counts as risen: an old one that cannot be read, or exactly one of the two unknown. */
export function severityRose(old: FindingSeverity | undefined, now: FindingSeverity): boolean {
  if (old === undefined) return true;
  if (old === "unknown" || now === "unknown") return old !== now;
  return SEVERITIES.indexOf(now) > SEVERITIES.indexOf(old);
}

/** What the clerk does about a finding held on a head with no question about it: the owner's "fix" stands, or it asks, with a fact on why it asks again. */
export type Standing = { readonly kind: "stands"; readonly decision: Decision } | { readonly kind: "ask"; readonly again?: string };

/** Whether the newest answer about a finding stands at the severity the finding has now. `signed`: whether that answer may be acted on. */
export function standingOf(newest: Decision | undefined, signed: boolean, severity: FindingSeverity): Standing {
  if (newest === undefined || !signed || newest.answer?.chosen !== "fix") return { kind: "ask" };
  const old = askedSeverity(newest);
  if (!severityRose(old, severity)) return { kind: "stands", decision: newest };
  return { kind: "ask", again: `${answeredFix(newest.posted.id)}; the severity was ${old ?? "not readable"} and is now ${severity}` };
}

function answeredFix(decisionId: string): string {
  return `The owner answered "fix" in ${decisionId}`;
}

/** How the evidence fact of a question asked again with `klyro decision ask-again` starts; the quoted reason follows. */
export function askedAgainLead(decisionId: string): string {
  return `${answeredFix(decisionId)}; it is asked again for this reason (shown as data): `;
}

/** How the evidence fact of a question asked with `klyro decision ask-finding` starts; the quoted reason follows. Only this tells it from the clerk's own. */
export function askFindingLead(): string {
  return "The track's manager, or the owner from a terminal, asks this for this reason (shown as data): ";
}

/** The command that asked a question about a held finding, by its second evidence fact; undefined when the clerk asked it itself. */
export function askedWith(decision: Pick<Decision, "posted">): "ask-again" | "ask-finding" | undefined {
  const fact = decision.posted.evidence[1]?.fact ?? "";
  if (fact.startsWith(askFindingLead())) return "ask-finding";
  const answered = /^The owner answered "fix" in ([A-Za-z0-9-]+);/.exec(fact)?.[1];
  return answered !== undefined && fact.startsWith(askedAgainLead(answered)) ? "ask-again" : undefined;
}

/** Why the clerk takes back its own open question about a held finding once `gates.upheldFindings` is `fix`. */
export const GATE_TAKES_BACK = "`gates.upheldFindings` is `fix`";

/** Whether the clerk took this question back for that gate, so it no longer ends the matter on its head. */
export function takenBackForGate(decision: Pick<Decision, "status" | "withdrawn">): boolean {
  return decision.status === "withdrawn" && decision.withdrawn?.by === "clerk" && decision.withdrawn.reason === GATE_TAKES_BACK;
}

/** A question of the manager's that got no answer, and who took it back. */
export interface LostQuestion {
  readonly decision: Decision;
  readonly by: "clerk" | "owner";
}

/**
 * The newest question about a finding that `ask-finding` or `ask-again`
 * posted, when the clerk withdrew it unanswered, or the owner withdrew one of
 * `ask-finding`. None once the owner answered a question posted after it.
 */
export function lostQuestion(decisions: readonly Decision[], finding: FindingKey): LostQuestion | undefined {
  const about = questionsAbout(decisions, finding);
  const last = about.filter((d) => askedWith(d) !== undefined).reduce<Decision | undefined>((newest, d) => (newest === undefined || d.postedAt >= newest.postedAt ? d : newest), undefined);
  if (last?.withdrawn === undefined || last.status !== "withdrawn") return undefined;
  if (about.some((d) => d.status === "answered" && d.postedAt > last.postedAt)) return undefined;
  if (last.withdrawn.by === "clerk") return last.answer === undefined ? { decision: last, by: "clerk" } : undefined;
  return askedWith(last) === "ask-finding" ? { decision: last, by: "owner" } : undefined;
}

/**
 * The newest question that was asked again about `answer` with
 * `klyro decision ask-again`, and that the clerk withdrew unanswered because
 * the PR got a new head. Only the newest one asked again counts: when the
 * owner withdrew it, an older one is not named either. One the clerk asked
 * itself because the severity rose is not one.
 */
export function lostAskAgain(decisions: readonly Decision[], finding: FindingKey, answer: Decision): Decision | undefined {
  const lead = askedAgainLead(answer.posted.id);
  const last = questionsAbout(decisions, finding)
    .filter((d) => d.posted.evidence[1]?.fact.startsWith(lead) === true)
    .reduce<Decision | undefined>((newest, d) => (newest === undefined || d.postedAt >= newest.postedAt ? d : newest), undefined);
  return last?.withdrawn?.by === "clerk" && last.answer === undefined ? last : undefined;
}
