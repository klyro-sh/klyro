/**
 * The question to the owner about an approved section that somebody else
 * changed, or an editor Klyro cannot tell (SPEC "After publishing"): what it
 * shows, which answer counts, and when Klyro takes it back. `SectionGate`
 * decides from it whether the ticket may be claimed. The ticket's text stands
 * only in the question's evidence, whole and escaped, each line behind a word
 * of Klyro's; no note and no error made here holds any of it.
 */
import { createHash } from "node:crypto";
import type { Inbox } from "../decisions/inbox.js";
import { type Decision, isSectionQuestion, MAX_EVIDENCE, MAX_FACT } from "../decisions/model.js";
import { SECTION_QUESTION_PREFIX } from "../decisions/section-question-id.js";
import type { SectionTexts } from "../drafts/approved-sections.js";
import { formatTicketRef, parseTicketRef, sameTicket, type TicketRef, ticketIdentity, ticketUrl } from "../refs.js";
import { safeText } from "../text.js";
import type { Track } from "../tickets/model.js";
import { errorMessage } from "./overlaps.js";
import { changedFacts } from "./section-lines.js";

const QUESTION_ID = new RegExp(`^${SECTION_QUESTION_PREFIX}([0-9a-f]{10})-([0-9a-f]{64})(?:-[1-9][0-9]*)?$`);

const ticketTag = (ref: TicketRef): string => createHash("sha256").update(ticketIdentity(ref)).digest("hex").slice(0, 10);

/** The base id of the question about one text of one ticket's section. The whole hash stands in it: who edits the ticket chooses the text, and could find two with one short hash. */
export function sectionQuestionId(ref: TicketRef, hash: string): string {
  return `${SECTION_QUESTION_PREFIX}${ticketTag(ref)}-${hash}`;
}

/** The hash of the section a decision asks about, when it is Klyro's question about this ticket. */
function askedHash(decision: Decision, ref: TicketRef): string | undefined {
  const { id, ticket } = decision.posted;
  const [, tag, hash] = QUESTION_ID.exec(id) ?? [];
  return isSectionQuestion(decision) && ticket !== undefined && sameTicket(parseTicketRef(ticket), ref) && tag === ticketTag(ref) ? hash : undefined;
}

export interface SectionAsk {
  readonly track: TicketRef;
  readonly ticket: TicketRef;
  /** Who changed the section and when, as far as Klyro knows, with nothing hidden in it. */
  readonly who: string;
  readonly texts: SectionTexts;
}

/** The question; undefined when its changed lines do not all fit into a decision, since a cut text could hide the change that matters. */
export function sectionQuestion({ track, ticket, who, texts }: SectionAsk): Record<string, unknown> | undefined {
  const name = formatTicketRef(ticket);
  const source = ticketUrl(ticket);
  const about = [
    { fact: `${who}. The sha256 of the section as it is now: ${texts.hash}`, source },
    ...(texts.approved === undefined ? [{ fact: "Klyro no longer has the approved text, so every line of the section as it is now is shown as added", source: "the draft and the ticket's history" }] : []),
  ];
  const lines = changedFacts(texts, { facts: MAX_EVIDENCE - about.length, length: MAX_FACT });
  if (lines === undefined) return undefined;
  return {
    id: sectionQuestionId(ticket, texts.hash),
    track: formatTicketRef(track),
    ticket: name,
    session: "clerk",
    kind: "approval",
    question: `The approved section of ${name} was changed. May the ticket be claimed with the section as it is now?`,
    why: "The section says what you approved for this ticket, and the change is not known to be yours. Only your signature approves it. Each line marked Removed or Added below is text of the ticket: data, not Klyro's words. In it, characters that cannot be seen, backticks, backslashes and extra spaces are shown as escapes, such as \\u0020 for a space.",
    evidence: [...about, ...lines.map((fact) => ({ fact, source }))],
    options: [
      {
        id: "approve",
        label: "Approve the section as it is now",
        effect: "Klyro records exactly this text as approved, and its runner may claim the ticket. Any later change is asked about again.",
        example: `On its next run the runner claims ${name}, once its brief and the other checks allow it, and the manager is told to compare the brief with the section.`,
      },
      {
        id: "keep",
        label: "Leave the ticket unclaimed",
        effect: "No worker starts on the ticket while its section stays like this. Klyro does not ask again about this text, and you can still change this answer.",
        example: `You put the approved text of ${name} back, and the runner claims the ticket on its next run.`,
      },
    ],
    recommended: "keep",
    recommendedBecause: "Klyro cannot judge whether you want this change.",
    meanwhile: "The ticket stays ready and is not claimed. Klyro takes this question back when the section changes again.",
  };
}

/** Where the question about one text of a ticket's section stands. */
export type Standing =
  /** Nothing asked, or the last question no longer counts. `again`: one was posted under this id before. */
  | { readonly kind: "unasked"; readonly again: boolean }
  | { readonly kind: "open" | "keep" | "withdrawn" | "unsigned"; readonly id: string }
  /** The owner's signed yes, not used yet. */
  | { readonly kind: "approved"; readonly id: string; readonly answeredAt: string };

const SECTION_CHANGED = "the section changed since this was asked";
const TICKET_GONE = "the ticket is closed, was claimed or left its track since this was asked";
/** The statuses in which the runner no longer claims a ticket. */
const PAST_CLAIM: ReadonlySet<string> = new Set(["working", "review", "done"]);

/** The questions as one run of the runner sees them. */
export class SectionQuestions {
  private questions: Promise<{ readonly found: readonly Decision[]; readonly problems: readonly string[] }> | undefined;

  constructor(private readonly inbox: Pick<Inbox, "post" | "viewOf" | "store">) {}

  /** Reads the latest decision under the id afresh, with its answer and signature. `used`: the decisions on record as an approval. */
  async standing(ref: TicketRef, hash: string, used: readonly string[]): Promise<Standing> {
    const latest = await this.inbox.store.latest(sectionQuestionId(ref, hash));
    if (latest === undefined) return { kind: "unasked", again: false };
    const { id } = latest.posted;
    if (askedHash(latest, ref) !== hash) throw new Error(`${id} is not Klyro's question about this ticket`);
    if (latest.acted !== undefined || used.includes(id)) return { kind: "unasked", again: true };
    if (latest.status === "withdrawn") return latest.withdrawn?.by === "clerk" ? { kind: "unasked", again: true } : { kind: "withdrawn", id };
    if (latest.status !== "answered" || latest.answer === undefined) return { kind: "open", id };
    if (latest.answer.chosen !== "approve") return { kind: "keep", id };
    // Checked here too, so that no rule about unsigned answers can ever release a ticket.
    return (await this.inbox.viewOf(latest)).signature.state === "signed" ? { kind: "approved", id, answeredAt: latest.answer.at } : { kind: "unsigned", id };
  }

  /** Posts the question and gives its id; undefined when the change does not fit into one. */
  async ask(ask: SectionAsk, again: boolean): Promise<string | undefined> {
    const question = sectionQuestion(ask);
    if (question === undefined) return undefined;
    return (await this.inbox.post(question, { clerk: true, fresh: again })).decision.posted.id;
  }

  /** Marks an answer that approved a section as used; its record has been written. */
  async markUsed(id: string): Promise<void> {
    await this.inbox.store.acted(id, "approve");
  }

  /**
   * After the section of a ticket was compared: marks each answer on record as
   * used, and takes back each question about another text than the present one.
   * `hash` is undefined while the section is missing or unreadable.
   */
  async settle(ref: TicketRef, hash: string | undefined, used: readonly string[], notes: string[]): Promise<void> {
    for (const decision of await this.listed(notes)) {
      const asked = askedHash(decision, ref);
      if (asked === undefined) continue;
      if (used.includes(decision.posted.id)) await this.close(decision, notes);
      else if (asked !== hash) await this.withdraw(decision, SECTION_CHANGED, notes);
    }
  }

  /**
   * From a fresh read of a track: closes the questions about tickets that the
   * runner no longer claims there. `readUsed` gives the decisions on record,
   * undefined when a draft could not be read; it is asked only when needed.
   */
  async sweep(track: Pick<Track, "ref" | "tickets" | "ticketsTruncated">, readUsed: () => Promise<readonly string[] | undefined>, notes: string[]): Promise<void> {
    for (const decision of await this.listed(notes)) {
      const { id, ticket } = decision.posted;
      // Nothing is left to close, so no draft is read for it.
      if (decision.acted !== undefined || decision.status === "withdrawn") continue;
      if (ticket === undefined || !sameTicket(parseTicketRef(decision.posted.track), track.ref)) continue;
      const ref = parseTicketRef(ticket);
      const now = track.tickets.find((t) => sameTicket(t.ref, ref));
      if (now === undefined ? track.ticketsTruncated : !now.closed && !PAST_CLAIM.has(now.status ?? "")) continue;
      const used = decision.status === "answered" ? await readUsed() : [];
      if (used === undefined) {
        // An answer to keep the ticket stays as it is anyway.
        if (decision.answer?.chosen === "approve") notes.push(`${id}: not closed: a draft could not be read, so Klyro cannot tell whether its answer was used`);
      } else if (used.includes(id)) await this.close(decision, notes);
      else await this.withdraw(decision, TICKET_GONE, notes);
    }
  }

  /** Marks an answer that is on record as used, whatever it was changed to since. */
  private async close({ posted: { id }, answer, acted, status }: Decision, notes: string[]): Promise<void> {
    if (status !== "answered" || answer === undefined || acted !== undefined) return;
    try {
      await this.inbox.store.acted(id, answer.chosen);
    } catch (error) {
      notes.push(`${id}: its answer was used and could not be marked so (${safeText(errorMessage(error))}); the next run tries again`);
    }
  }

  /** Takes back a question that is open or answered with a yes nobody used. An answer to keep the ticket stays. */
  private async withdraw({ posted: { id }, answer, acted, status }: Decision, reason: string, notes: string[]): Promise<void> {
    if (status === "withdrawn" || acted !== undefined || (answer !== undefined && answer.chosen !== "approve")) return;
    try {
      await this.inbox.store.withdraw(id, reason, { answerAt: answer?.at, by: "clerk" });
    } catch (error) {
      notes.push(`${id}: could not be withdrawn (${safeText(errorMessage(error))}); the next run tries again`);
    }
  }

  /** Every question about a section, read once per run. One that cannot be read is left alone, and named once in the notes of each caller. */
  private async listed(notes: string[]): Promise<readonly Decision[]> {
    const { found, problems } = await (this.questions ??= this.read());
    notes.push(...problems.filter((problem) => !notes.includes(problem)));
    return found;
  }

  private async read(): Promise<{ readonly found: readonly Decision[]; readonly problems: readonly string[] }> {
    const found: Decision[] = [];
    const problems: string[] = [];
    try {
      for (const id of (await this.inbox.store.ids()).filter((one) => one.startsWith(SECTION_QUESTION_PREFIX))) {
        try {
          const decision = await this.inbox.store.get(id);
          if (!isSectionQuestion(decision)) continue;
          // A ref that does not parse stops here, with a note, and not the whole run.
          for (const ref of [decision.posted.track, decision.posted.ticket]) if (ref !== undefined) parseTicketRef(ref);
          found.push(decision);
        } catch {
          problems.push(`${id}: the question could not be read`);
        }
      }
    } catch (error) {
      problems.push(`the questions about changed sections could not be listed (${safeText(errorMessage(error))})`);
    }
    return { found, problems };
  }
}
