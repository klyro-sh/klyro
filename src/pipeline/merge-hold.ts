import { createHash } from "node:crypto";
import type { LinkedPull } from "../codehost/codehost.js";
import type { Inbox } from "../decisions/inbox.js";
import { type Decision, isTriageQuestion, TRIAGE_QUESTION_PREFIX } from "../decisions/model.js";
import { DecisionNotFoundError } from "../decisions/store.js";
import { type ChangeRef, changeIdentity, changeShortId, formatChangeRef, formatTicketRef } from "../refs.js";
import type { Ticket } from "../tickets/model.js";
import type { TrackService } from "../tracks/service.js";
import { errorReason } from "./errors.js";
import { type ClerkState, type MergeHold, mergeQuestionKey } from "./state.js";

export interface MergeHoldDeps {
  readonly tracks: Pick<TrackService, "setStatus">;
  readonly inbox?: Pick<Inbox, "store">;
  readonly dryRun?: boolean;
}

/** What the hold shares with the clerk's run. */
export interface MergeHoldRun {
  readonly state: ClerkState;
  readonly act: (line: string) => void;
  readonly note: (line: string) => void;
  readonly save: () => Promise<void>;
}

/**
 * The clerk's own hold on a ticket whose merge waits for the owner: which
 * question it is about, when it ends, and the "Hold it" that keeps it
 * (SPEC.md "Pipeline"). The clerk makes the hold and asks the question.
 */
export class MergeHoldKeeper {
  constructor(
    private readonly deps: MergeHoldDeps,
    private readonly run: MergeHoldRun,
  ) {}

  private get dry(): boolean {
    return this.deps.dryRun === true;
  }

  /**
   * Ends the clerk's own hold once the PR is stale: a head the owner was not
   * asked about, a conflict, or requested changes. The ticket goes back to
   * review, where the clerk asks again when the PR is ready. A "Hold it" in
   * this hold keeps it, and so does a question that cannot be read. True when
   * the hold ended, or would in a dry run.
   */
  async end(ticket: Ticket, pull: LinkedPull): Promise<boolean> {
    const t = formatTicketRef(ticket.ref);
    const hold = this.run.state.heldForMerge[t.toLowerCase()];
    if (ticket.status !== "held" || hold === undefined) return false;
    const cause = this.staleCause(hold, pull);
    if (cause === undefined) return false;
    const why = `${formatChangeRef(pull.ref)} ${cause}`;
    const stays = (what: string, error: unknown): false => {
      this.run.note(`${t}: stays held this run, though ${why}: ${what} (${errorReason(error)}); tried again next run`);
      return false;
    };
    let questions: Decision[];
    try {
      questions = await this.questions(pull);
      if (await this.saidHold(hold, questions)) return false;
    } catch (error) {
      return stays("its merge question could not be read", error);
    }
    for (const { status, posted } of questions) {
      if (status !== "open" || !asksAboutHead(posted.id, pull)) continue;
      if (!this.dry) {
        try {
          // Only while unanswered: an answer given since the read is the owner's word on this hold, and the next run reads it.
          await this.deps.inbox?.store.withdraw(posted.id, why, { answerAt: undefined, by: "clerk" });
        } catch (error) {
          return stays(`${posted.id} was not withdrawn`, error);
        }
      }
      this.run.act(`withdraw ${posted.id}: ${why}`);
    }
    if (!this.dry) {
      try {
        // Before the record goes: a held ticket without one would read as the owner's hold.
        await this.deps.tracks.setStatus(ticket.ref, "review", { from: ["held"] });
      } catch (error) {
        return stays("it could not be moved back to review", error);
      }
      delete this.run.state.heldForMerge[t.toLowerCase()];
      await this.run.save();
    }
    this.run.act(`move ${t} back to review (${why})`);
    return true;
  }

  /** Why this hold no longer stands for a merge of the PR as it is now, worded to follow its ref; undefined while it does. */
  private staleCause(hold: MergeHold, pull: LinkedPull): string | undefined {
    const asked =
      hold.question !== undefined ? asksAboutHead(hold.question, pull) : this.run.state.sent[mergeQuestionKey(formatChangeRef(pull.ref), pull.headSha)] !== undefined;
    if (!asked) return `has a new head, ${pull.headSha.slice(0, 7)}`;
    if (pull.mergeState === "dirty" || (pull.conflicting && !isMergeable(pull))) return "has conflicts";
    if (pull.reviewDecision === "changes_requested") return "has changes requested";
    return undefined;
  }

  /** The clerk's merge questions about this PR for its ticket, at any head and in any status; the triage's question about it is none of them. */
  async questions(pull: LinkedPull): Promise<Decision[]> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return [];
    return (await inbox.store.list({ pr: formatChangeRef(pull.ref) })).filter(isTicketMergeQuestion);
  }

  /**
   * The question about this head whose "Hold it" waits for the clerk to act on
   * it. Any of the PR's questions counts, not the newest alone: any session can
   * post one under the next id, and that must not hide the owner's answer.
   */
  async holdDue(pull: LinkedPull): Promise<Decision | undefined> {
    return (await this.questions(pull)).find((d) => d.status === "answered" && d.answer?.chosen === "hold" && d.acted === undefined && asksAboutHead(d.posted.id, pull));
  }

  /**
   * Whether the owner answered "Hold it" in this hold: on the question it
   * records, or on any of the PR's merge `questions` since it began. The
   * status does not matter: a new head withdraws an answer not acted on yet.
   * Throws when the recorded question exists and cannot be read.
   */
  async saidHold(hold: MergeHold, questions: readonly Decision[]): Promise<boolean> {
    if (questions.some((d) => d.answer?.chosen === "hold" && Date.parse(d.answer.at) >= hold.at)) return true;
    if (hold.question === undefined || this.deps.inbox === undefined) return false;
    try {
      return (await this.deps.inbox.store.get(hold.question)).answer?.chosen === "hold";
    } catch (error) {
      if (error instanceof DecisionNotFoundError) return false;
      throw error;
    }
  }
}

/** Whether the clerk asked this decision: may a PR merge? Any PR, one of the triage too: a ticket's approval, hold or settings are read with `isTicketMergeQuestion`. */
export function isAnyClerkMergeQuestion(decision: Pick<Decision, "posted">): boolean {
  return decision.posted.session === "clerk" && decision.posted.kind === "approval" && decision.posted.id.startsWith("merge-");
}

/** Whether the clerk asked this decision about the PR of a ticket: the only merge questions whose answer approves or holds a ticket's merge. */
export function isTicketMergeQuestion(decision: Pick<Decision, "posted">): boolean {
  return isAnyClerkMergeQuestion(decision) && !isTriageQuestion(decision);
}

/** Whether GitHub's merge state lets the clerk merge this PR. */
export function isMergeable(pull: LinkedPull): boolean {
  // GitHub calls a head "unstable" while a check it counts failed. That is fine only when the one such check is a cancelled run another run took over.
  return pull.mergeState === "clean" || pull.mergeState === "has_hooks" || (pull.mergeState === "unstable" && pull.checks === "success" && pull.cancelledRunSetAside === true);
}

/** Whether a merge question's id is about this PR's current head: the base id, or one asked again under a suffix. */
export function asksAboutHead(id: string, pull: LinkedPull): boolean {
  const current = mergeQuestionId(pull);
  return id === current || id.startsWith(`${current}-`);
}

/** The base id of the clerk's merge question for one PR at one head. */
export function mergeQuestionId(pull: Pick<LinkedPull, "ref" | "headSha">): string {
  return questionId("merge-", pull);
}

/** The same for a PR of the triage, whose question is never a ticket's. */
export function triageQuestionId(pull: Pick<LinkedPull, "ref" | "headSha">): string {
  return questionId(TRIAGE_QUESTION_PREFIX, pull);
}

function questionId(prefix: string, pull: Pick<LinkedPull, "ref" | "headSha">): string {
  // A hash of the repo keeps the id short whatever its name; the PR number keeps it readable.
  const change: ChangeRef = pull.ref;
  const repo = createHash("sha256").update(changeIdentity(change)).digest("hex").slice(0, 10);
  return `${prefix}${changeShortId(change)}-${repo}-${pull.headSha.slice(0, 12).toLowerCase()}`;
}
