import type { LinkedPull } from "../codehost/codehost.js";
import type { Decision } from "../decisions/model.js";
import { formatChangeRef } from "../refs.js";
import { errorReason } from "./errors.js";
import { type FindingKey, type LostQuestion, lostQuestion, questionsAbout } from "./finding-answers.js";
import type { HeldFinding, HeldFindingsDeps, HeldFindingsRun } from "./held-findings.js";
import { type ClerkState, SENT_RETENTION_MS } from "./state.js";

/**
 * What the clerk does with a finding the AI review keeps when nobody asks the
 * owner (SPEC "Held review findings"): it tells the worker to fix it, and
 * from the third head on tells the manager. `HeldFindings` decides when.
 * The `sent` keys of this flow are built and read here only.
 */

/** Whether the worker heard on this head what to do with the finding. */
export type WorkerTold = "told" | "no-worker" | "not-sent";

export const WORKER_TOLD: Readonly<Record<WorkerTold, string>> = {
  told: "Klyro told the worker to fix it.",
  "no-worker": "No live worker was found to tell; Klyro tries again on its next run.",
  "not-sent": "The message to the worker could not be sent; Klyro tries again on its next run.",
};

/** On how many other heads a worker must have been told to fix a finding before it goes to the manager. */
const TRIES_BEFORE_MANAGER = 2;

/** A finding the review keeps; `saidFixed` when the worker's newest reply marks it as fixed. */
type KeptFinding = FindingKey & Pick<HeldFinding, "saidFixed">;

/** The fixed message a worker gets when the review keeps a finding and nobody asks the owner. `earlier`: the other heads on which it was told to fix it. */
export function findingKeptText({ findingId, saidFixed }: KeptFinding, pr: string, sha7: string, earlier: number): string {
  if (earlier < TRIES_BEFORE_MANAGER) {
    if (saidFixed === true) {
      return `Klyro: the AI review keeps finding ${findingId} on ${pr} at ${sha7}: your fix was not enough. The reason stands in klyro change comments ${pr}. Fix what is left and push; do not contest it. If a fix would break something, or go against your brief or an owner decision, leave this finding, and tell your manager why with klyro worker ask.`;
    }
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

/** The clerk's messages and events about kept findings, for one run of one track. */
export class KeptFindings {
  constructor(
    private readonly deps: Pick<HeldFindingsDeps, "sessions" | "dryRun">,
    private readonly run: HeldFindingsRun,
  ) {}

  private get dry(): boolean {
    return this.deps.dryRun === true;
  }

  /** Nobody asks the owner about this finding: the worker is told to fix it, and from the third head on to leave it to the manager, who gets an event. */
  async keepFixing(ticket: string, pull: LinkedPull, finding: KeptFinding, questions: readonly Decision[], workerName: string | undefined, twoReviewers: boolean): Promise<void> {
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

  private async tellKept(pull: LinkedPull, finding: KeptFinding, earlier: number, workerName: string | undefined): Promise<WorkerTold> {
    const { sent } = this.run.state;
    const key = `${this.keptWorkerKeys(pull, finding)}${pull.headSha}`;
    if (sent[key] !== undefined) return "told";
    if (workerName === undefined) return "no-worker";
    const pr = formatChangeRef(pull.ref);
    this.run.act(`tell ${workerName} to ${earlier < TRIES_BEFORE_MANAGER ? "fix" : "leave to its manager"} finding ${finding.findingId} on ${pr}, which the AI review keeps`);
    if (this.dry) return "not-sent";
    try {
      await this.deps.sessions.send(workerName, findingKeptText(finding, pr, pull.headSha.slice(0, 7), earlier));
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
  lostGoesOut(pull: LinkedPull, lost: LostQuestion): boolean {
    const keys = `${KEPT_EVENT}${lost.decision.posted.id}`;
    const told = Object.keys(this.run.state.sent).filter((key) => key.startsWith(`${keys}:`));
    if (told.length > 0) return told.includes(`${keys}:${formatChangeRef(pull.ref)}:${pull.headSha}`);
    return this.run.now() - Date.parse(lost.decision.withdrawn?.at ?? "") <= SENT_RETENTION_MS;
  }

  /** Tells the manager that its question was taken back without an answer that counts. */
  tellLost(ticket: string, pull: LinkedPull, finding: FindingKey, lost: LostQuestion, twoReviewers: boolean): void {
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
}
