import { createHash } from "node:crypto";
import type { NewEvent } from "../events/bus.js";
import type { LinkedPull } from "../github/pulls.js";
import type { Inbox } from "../decisions/inbox.js";
import type { Decision } from "../decisions/model.js";
import type { Ticket } from "../tickets/model.js";
import { type Brief, RESULT_MARKER } from "../tickets/brief.js";
import { formatChangeRef, formatTicketRef, ticketIdentity, ticketShortId } from "../refs.js";
import { formatIssueRef, type IssueRef, toTicketRef } from "../tickets/ref.js";
import type { BriefReview, TrackService } from "../tracks/service.js";
import type { PullHost } from "./clerk.js";
import { githubParts } from "../github/refs.js";

/** What the acceptance flow needs from the clerk's services. */
export interface AcceptanceDeps {
  readonly tracks: Pick<TrackService, "readResult" | "setStatus">;
  readonly pulls: Pick<PullHost, "closeIssue">;
  readonly inbox?: Pick<Inbox, "post" | "viewOf" | "store" | "url">;
  readonly dryRun?: boolean;
}

/** What the acceptance flow shares with the clerk's run of one track. */
export interface AcceptanceRun {
  readonly track: IssueRef;
  /** The ticket's brief, read once per run and shared with the clerk's other checks. */
  readBrief(ref: IssueRef): ReturnType<TrackService["readBrief"]>;
  /** Queues an event unless one with this key was already sent or queued. */
  emit(key: string, event: NewEvent): void;
  /** Records an action the clerk took (or would take on a dry run). */
  act(line: string): void;
  /** Records a note for the run's report. */
  note(line: string): void;
  /** The ticket was moved to done: forget what the clerk kept about it, and stop its worker. */
  done(t: string): void;
}

/**
 * What to do with a `ships: none` ticket's acceptance question:
 * - `finish`: the owner accepted the result; close the ticket and move it to done.
 * - `hold`: the owner answered anything else; move the ticket to held.
 * - `ask`: ask the owner, or keep waiting on the open question.
 * - `ask-again`: post a fresh question; `foreign` when the id was taken by a decision the clerk did not ask.
 * - `none`: do nothing this run; `unsigned` when the answer is not settled.
 */
export type AcceptanceAction =
  | { readonly kind: "finish" }
  | { readonly kind: "hold"; readonly chosen: string }
  | { readonly kind: "ask" }
  | { readonly kind: "ask-again"; readonly foreign: boolean }
  | { readonly kind: "none"; readonly unsigned: boolean };

const NONE: AcceptanceAction = { kind: "none", unsigned: false };

/**
 * Resolves the decision stored under a result's question id to what the clerk
 * does with it. `finishOnly` is for a closed ticket that is not done yet: it
 * only finishes on an accept already given, and never asks. `settled` says
 * whether an answer counts (signed where it must be); it matters only for an
 * answered decision.
 */
export function resolveAcceptance(
  decision: Pick<Decision, "posted" | "status" | "answer" | "acted"> | undefined,
  at: { readonly finishOnly: boolean; readonly ticketClosed: boolean; readonly settled: boolean },
): AcceptanceAction {
  if (decision === undefined) return at.finishOnly ? NONE : { kind: "ask" };
  if (decision.status === "withdrawn") return at.finishOnly ? NONE : { kind: "ask-again", foreign: false };
  if (!isClerkAcceptQuestion(decision)) return at.finishOnly ? NONE : { kind: "ask-again", foreign: true };
  if (decision.status === "answered" && decision.answer !== undefined) {
    if (!at.settled) return { kind: "none", unsigned: true };
    const chosen = decision.answer.chosen;
    // An accept already acted on, on a ticket that is open again, was reopened after it closed: ask again.
    if (chosen === "accept" && (at.finishOnly || decision.acted === undefined || at.ticketClosed)) return { kind: "finish" };
    if (at.finishOnly) return NONE;
    if (decision.acted === undefined) return { kind: "hold", chosen };
    // The owner set a held ticket back to review, or reopened a ticket the accept closed: ask again.
    return { kind: "ask-again", foreign: false };
  }
  return at.finishOnly ? NONE : { kind: "ask" };
}

/**
 * A ticket whose brief says `ships: none` finishes without a PR: the owner
 * accepts its result comment in the inbox, and the clerk closes it. One
 * instance serves one run of one track.
 */
export class Acceptance {
  /** The clerk's acceptance questions on this track, listed from the store at most once per run. */
  private questions: Promise<Decision[]> | undefined;

  constructor(
    private readonly deps: AcceptanceDeps,
    private readonly run: AcceptanceRun,
  ) {}

  private get dry(): boolean {
    return this.deps.dryRun === true;
  }

  /**
   * Called for an open ticket in review with no open PR, and, with
   * `finishOnly`, for a closed ticket with no linked PR that is not done yet:
   * that one is only finished on an accept answer already given, never asked
   * about.
   */
  async check(ticket: Ticket, linked: readonly LinkedPull[], finishOnly: boolean): Promise<void> {
    const t = formatTicketRef(ticket.ref);
    let read;
    try {
      read = await this.run.readBrief(githubParts(ticket.ref));
    } catch (error) {
      this.run.note(`${t}: could not read its brief to check its ships: line (${(error as Error).message}); followed next run`);
      return;
    }
    const brief = read.brief;
    if (brief?.ships !== "none") return;
    if (read.review === "untrusted") {
      if (!finishOnly) {
        this.run.emit(`result-blocked:untrusted:${t.toLowerCase()}`, {
          type: "result-blocked",
          ticket: t,
          detail: `${t} is in review with no PR and its brief says ships: none, but someone other than the owner last edited the issue; check the brief and save the issue body yourself to affirm it, then the owner is asked`,
        });
      }
      return;
    }
    const first = linked[0];
    if (first !== undefined) {
      if (!finishOnly) {
        this.run.emit(`result-blocked:linked-pr:${t.toLowerCase()}`, {
          type: "result-blocked",
          ticket: t,
          detail: `${t} has a linked PR (${formatChangeRef(first.ref)}) but its brief says ships: none; Klyro accepts a result only for a ticket with no linked PR. Remove the link, or remove the line with klyro brief write`,
        });
      }
      return;
    }
    const inbox = this.deps.inbox;
    // Acceptance is only the owner's answer in the inbox; without one nothing accepts.
    if (inbox === undefined) return;
    let result;
    try {
      result = await this.deps.tracks.readResult(ticket.ref);
    } catch (error) {
      this.run.note(`${t}: could not read its result (${(error as Error).message}); followed next run`);
      return;
    }
    if (result === undefined) {
      if (!finishOnly) {
        this.run.emit(`result-blocked:missing:${t.toLowerCase()}`, {
          type: "result-blocked",
          ticket: t,
          detail: `${t} is in review with no PR and no result from your login (one someone else last edited does not count until you save it again); post one as a comment whose first line is ${RESULT_MARKER}`,
        });
      }
      return;
    }
    const id = acceptQuestionId(githubParts(ticket.ref), result);
    if (!finishOnly) await this.withdraw(ticket, id, `${t} has a newer result`);
    let decision = await inbox.store.latest(id);
    // Only the clerk's own answered question is read for its signature.
    const answered = decision !== undefined && decision.status === "answered" && decision.answer !== undefined && isClerkAcceptQuestion(decision);
    const view = answered && decision !== undefined ? await inbox.viewOf(decision) : undefined;
    const action = resolveAcceptance(decision, { finishOnly, ticketClosed: ticket.closed, settled: view?.settled === true });
    switch (action.kind) {
      case "none":
        if (action.unsigned && decision !== undefined && view !== undefined) {
          this.run.note(
            `${t}: the answer to ${decision.posted.id} is not signed (${view.signature.state === "invalid" ? view.signature.why : "no signature"}); answer it again on the inbox page`,
          );
        }
        return;
      case "finish":
        if (decision !== undefined) await this.finish(ticket, decision);
        return;
      case "hold":
        if (decision === undefined) return;
        this.run.act(`hold ${t}: you answered ${decision.posted.id} with "${action.chosen}"`);
        if (!this.dry) {
          // Held first: a failed label move leaves the answer unacted, so the next run tries again.
          await this.deps.tracks.setStatus(ticket.ref, "held", { from: ["review"] });
          await inbox.store.acted(decision.posted.id, action.chosen);
        }
        return;
      case "ask":
      case "ask-again": {
        const again = action.kind === "ask-again";
        if (again && action.foreign && decision !== undefined) this.run.note(`${t}: ${decision.posted.id} was not asked by the clerk; asked again`);
        if (decision === undefined || again) {
          this.run.act(`ask in the inbox whether to accept ${t}'s result`);
          if (this.dry) return;
          decision = (await inbox.post(this.question(ticket, brief, read.review, result, id), { clerk: true, ...(again ? { fresh: true } : {}) })).decision;
        }
        this.run.emit(`result-asked:${decision.posted.id}`, {
          type: "result-needs-acceptance",
          ticket: t,
          detail: `${t} reported its result (${result.url}) and waits for the owner's answer to ${decision.posted.id} at ${inbox.url}; read it against the brief's acceptance, and if it falls short set ${t} back to working and tell its worker`,
        });
        return;
      }
    }
  }

  /**
   * The clerk's acceptance questions for one ticket, from one listing of the
   * track's decisions per run. A question this run withdrew may still show as
   * open; withdrawing it again changes nothing.
   */
  private async questionsOf(ticket: Ticket): Promise<Decision[]> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return [];
    this.questions ??= inbox.store.list({ track: formatIssueRef(this.run.track) }).then((all) => all.filter(isClerkAcceptQuestion));
    const t = formatTicketRef(ticket.ref).toLowerCase();
    return (await this.questions).filter((d) => d.posted.ticket?.toLowerCase() === t);
  }

  /**
   * Whether the inbox holds an "accept" answer to one of the clerk's
   * acceptance questions for this ticket. Read locally, so a ticket closed by
   * hand costs no GitHub read on each run; only such an answer can finish it.
   */
  async hasAcceptAnswer(ticket: Ticket): Promise<boolean> {
    if (this.deps.inbox === undefined) return false;
    return (await this.questionsOf(ticket)).some((d) => d.status === "answered" && d.answer?.chosen === "accept");
  }

  /**
   * Withdraws the clerk's open acceptance questions for this ticket, except
   * those under `keep` (`keep` and `keep-<n>`). An acted one stays, and with
   * `unansweredOnly` so does an answered one.
   */
  async withdraw(ticket: Ticket, keep: string | undefined, reason: string, unansweredOnly = false): Promise<void> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return;
    for (const decision of await this.questionsOf(ticket)) {
      if (decision.status === "withdrawn" || decision.acted !== undefined) continue;
      if (unansweredOnly && decision.status !== "open") continue;
      const id = decision.posted.id;
      if (keep !== undefined && (id === keep || (id.startsWith(`${keep}-`) && /^\d+$/.test(id.slice(keep.length + 1))))) continue;
      this.run.act(`withdraw ${id}: ${reason}`);
      if (!this.dry) await inbox.store.withdraw(id, reason);
    }
  }

  /** The owner accepted the result: close the ticket, move it to done, and tell the manager. */
  private async finish(ticket: Ticket, decision: Decision): Promise<void> {
    const t = formatTicketRef(ticket.ref);
    const inbox = this.deps.inbox;
    if (!ticket.closed) {
      this.run.act(`close ${t} (you accepted its result in ${decision.posted.id})`);
      if (!this.dry) await this.deps.pulls.closeIssue(githubParts(ticket.ref));
    }
    // Marked only once the ticket is closed: an acted accept on an open ticket means it was reopened.
    if (!this.dry && inbox !== undefined && decision.acted === undefined) await inbox.store.acted(decision.posted.id, "accept");
    this.run.act(`move ${t} to done`);
    if (!this.dry) await this.deps.tracks.setStatus(ticket.ref, "done");
    this.run.done(t);
    this.run.emit(`result-accepted:${t.toLowerCase()}`, { type: "result-accepted", ticket: t, detail: `${t}'s result was accepted; ${t} is done` });
  }

  /** The question that asks the owner to accept a result. Only fixed words, refs, ids, URLs and a risk level go in: no comment or brief text. */
  private question(ticket: Ticket, brief: Brief, review: BriefReview | undefined, result: { id: number; url: string }, id: string): Record<string, unknown> {
    const t = formatTicketRef(ticket.ref);
    const riskTag = brief.risk === undefined ? "" : ` (risk: ${brief.risk})`;
    return {
      id,
      track: formatIssueRef(this.run.track),
      ticket: t,
      session: "clerk",
      kind: "approval",
      question: `Accept the result reported on ${t}${riskTag} and close it?`,
      why: `${t}'s brief says ships: none, so no PR is reviewed or merged; Klyro closes it only with your go-ahead.`,
      evidence: [
        { fact: `Result comment ${result.id} on ${t}, posted from your login by a worker with klyro worker report or by you; read it before you accept`, source: result.url },
        { fact: "The brief's acceptance lists what the result must show", source: ticket.url },
        ...(brief.risk !== undefined
          ? [{ fact: `The brief marks this change risk: ${brief.risk}; it opens no PR, so no ## Rollback section is checked`, source: ticket.url }]
          : []),
        ...(review !== "current" ? [{ fact: `The brief's ships: none line was not reviewed (review: ${review ?? "missing"})`, source: ticket.url }] : []),
      ],
      options: [
        {
          id: "accept",
          label: "Accept and close",
          effect: `The clerk closes ${t} and moves it to done on its next run.`,
          example: `${t} moves to done within about ten minutes.`,
        },
        {
          id: "hold",
          label: "Hold it",
          effect: `${t} stays held until you set it back to review.`,
          example: "You read the result yourself first, then set the ticket back to klyro:review to be asked again.",
        },
      ],
      recommended: "hold",
      recommendedBecause:
        "A worker or you posted this result from your login, so the login says nothing about who wrote it; read the comment against the brief's acceptance, then answer accept if it shows everything listed.",
      meanwhile: `${t} stays in review. A new or edited result withdraws this question and asks again.`,
      askFirst: "merge",
    };
  }
}

/**
 * Whether the clerk asked this decision: may a `ships: none` ticket's result
 * be accepted? `Inbox.post` refuses the prefix from anyone but the clerk; the
 * session and kind are checked too, for a decision put in the store by hand.
 */
export function isClerkAcceptQuestion(decision: Pick<Decision, "posted">): boolean {
  return decision.posted.session === "clerk" && decision.posted.kind === "approval" && decision.posted.id.toLowerCase().startsWith("accept-");
}

/**
 * The base id of the clerk's question to accept one result of one ticket. Any
 * edit to the comment, or a newer result, gives another id, so an answer
 * always refers to the exact text the clerk read.
 */
export function acceptQuestionId(ticket: IssueRef, result: { id: number; sha256: string }): string {
  const ref = toTicketRef(ticket);
  const repo = createHash("sha256").update(ticketIdentity(ref)).digest("hex").slice(0, 10);
  return `accept-${ticketShortId(ref)}-${repo}-${result.id}-${result.sha256.slice(0, 12).toLowerCase()}`;
}
