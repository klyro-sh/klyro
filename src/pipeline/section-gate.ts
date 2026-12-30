/**
 * Whether a ticket that Klyro published from a draft may be claimed (SPEC
 * "After publishing"): only while its approved section says what the owner
 * approved. An edit of the section by the owner's login counts as approved
 * and is recorded; any other change holds the ticket until the owner approves
 * it with a signed answer to Klyro's question (section-question.ts), and its
 * manager hears once per change. No event, note or refusal holds a text of the ticket.
 */
import { createHash } from "node:crypto";
import type { Inbox } from "../decisions/inbox.js";
import type { SectionChange, SectionTexts } from "../drafts/approved-sections.js";
import type { PublishedTicket, PublishedTickets } from "../drafts/store.js";
import type { EventBus, KlyroEvent, NewEvent } from "../events/bus.js";
import { unmistakable } from "../drafts/visible-line.js";
import { formatTicketRef, parseTicketRef, sameTicket, type TicketRef, ticketIdentity } from "../refs.js";
import { safeText } from "../text.js";
import type { Track } from "../tickets/model.js";
import { traitsFor } from "../tracker/traits.js";
import { errorMessage } from "./overlaps.js";
import { SectionQuestions, type Standing } from "./section-question.js";

/** What the runner asks about the tickets published from drafts. */
export interface PublishedSections {
  /** Every published ticket, and the drafts that could not be read. */
  readonly published: () => Promise<PublishedTickets>;
  /** Whether its section still is the approved one, and else who changed it. One request. */
  readonly check: (ticket: PublishedTicket) => Promise<SectionChange>;
  /** Records the section the owner's login wrote as approved. */
  readonly recordOwnerEdit: (ticket: PublishedTicket, edit: { readonly hash: string; readonly editedAt: string }) => Promise<void>;
  /** The section's text as it is now and as approved, read afresh; undefined when there is none to read. One request. */
  readonly texts: (ticket: PublishedTicket) => Promise<SectionTexts | undefined>;
  /** Records the section the owner approved with a signed answer. It refuses a decision that is on record already. */
  readonly recordSigned: (ticket: PublishedTicket, answer: { readonly hash: string; readonly decision: string; readonly answeredAt: string }) => Promise<void>;
}

export interface SectionGateDeps {
  readonly sections: PublishedSections;
  readonly events: Pick<EventBus, "append" | "read">;
  readonly inbox: Pick<Inbox, "post" | "viewOf" | "store">;
}

type Changed = Extract<SectionChange, { kind: "changed" }>;

/** The published tickets as one run read them; `failure` when nothing could be read, so that any ticket may be published. */
type PublishedRead = PublishedTickets & { readonly failure?: string };

/** A mark at the end of an event's detail, by which a later run finds it again. */
function markOf(...fields: readonly string[]): string {
  return `[section ${createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 16)}]`;
}

/** The mark of one change of a ticket's section, and of what Klyro did about it. */
function changeMark(ref: TicketRef, { section, by, login, at }: Changed, ...outcome: readonly string[]): string {
  return markOf(ref.provider, ticketIdentity(ref), section.kind, section.kind === "found" ? section.hash : "", by, login ?? "", at ?? "", ...outcome);
}

const STATES: Readonly<Record<Changed["section"]["kind"], string>> = {
  found: "is not the text the owner approved",
  none: "is missing",
  unclear: "is unreadable",
};

/** Who changed a section and when, as far as Klyro knows. */
function whoText({ by, login, at }: Changed, escape: (text: string) => string): string {
  const when = at === undefined ? "" : ` at ${escape(at)}`;
  return by === "unknown" || login === undefined
    ? `Klyro cannot tell who changed it${when === "" ? "" : `; the edit was made${when}`}`
    : `${by === "owner" ? "the owner's login" : "the login"} ${escape(login)} changed it${when}`;
}

/** Why a changed ticket is held: the state of its section, who changed it and when. */
const changeText = (change: Changed): string => `its approved section ${STATES[change.section.kind]}: ${whoText(change, safeText)}`;

/** What the manager does about a change that counts as approved. */
const COMPARE = "Its brief was perhaps written for the text before: compare it with the section as it is now, and revise it, or tell the worker when one has begun.";

/** What releases a held ticket without an answer of the owner's. */
function releaseText(ref: TicketRef, { section }: Changed): string {
  if (!traitsFor(ref.provider).keepsBodyHistory) return "It is released once the approved text is put back: this tracker does not say who made an edit, so the owner's own edit does not release it";
  if (section.kind === "found") return "It is released once the owner edits the section's text, or once the approved text is put back";
  return "It is released once the approved text is put back between its two marks. For another text, the owner first makes the section readable and saves, and then edits its text in a second edit";
}

/**
 * The check for one run of the runner, or one claim by hand. It reads the
 * published tickets once, when the first ticket is looked at, and each track's
 * event log at most once. Without `write` it says the same and writes nothing.
 */
export class SectionGate {
  private read: Promise<PublishedRead> | undefined;
  private readonly logs = new Map<string, Promise<readonly KlyroEvent[]>>();
  private readonly questions: SectionQuestions;

  constructor(
    private readonly deps: SectionGateDeps,
    private readonly options: { readonly write: boolean },
  ) {
    this.questions = new SectionQuestions(deps.inbox);
  }

  /** From a fresh read of a track: closes the questions about its tickets that the runner no longer claims. */
  async sweep(track: Pick<Track, "ref" | "tickets" | "ticketsTruncated">, notes: string[]): Promise<void> {
    if (!this.options.write) return;
    const used = async () => {
      const { tickets, problems, failure } = await this.published();
      return failure !== undefined || problems.length > 0 ? undefined : tickets.flatMap(({ usedDecisions = [] }) => usedDecisions);
    };
    await this.questions.sweep(track, used, notes);
  }

  /** Why the ticket may not be claimed, or undefined when its section does not stand against it. `notes` gets what went wrong beside that. */
  async problem(track: TicketRef, ref: TicketRef, notes: string[]): Promise<string | undefined> {
    const read = await this.published();
    const ticket = read.tickets.find(({ key }) => sameTicket(parseTicketRef(key), ref));
    if (ticket === undefined) return this.unlisted(track, ref, read);
    let change: SectionChange;
    try {
      change = await this.deps.sections.check(ticket);
    } catch (error) {
      return `the history of its approved section could not be read (${safeText(errorMessage(error))})`;
    }
    if (this.options.write) {
      const now = change.kind === "unchanged" ? ticket.approvedHash : change.section.kind === "found" ? change.section.hash : undefined;
      await this.questions.settle(ref, now, ticket.usedDecisions ?? [], notes);
    }
    if (change.kind === "unchanged") return undefined;
    // The record keeps the time of the edit, so an owner's edit without one is nobody's Klyro can tell.
    const { section, at } = change;
    const known: Changed = change.by === "owner" && at === undefined ? { ...change, by: "unknown" } : change;
    if (known.by === "owner" && section.kind === "found" && at !== undefined) return this.approve(track, ref, ticket, known, { hash: section.hash, editedAt: at });
    if (section.kind === "found") return this.asked(track, ref, ticket, known, section.hash, notes);
    return this.held(track, ref, changeText(known), `Klyro asks the owner nothing, since there is no text to approve. ${releaseText(ref, known)}.`, changeMark(ref, known, section.kind));
  }

  private published(): Promise<PublishedRead> {
    return (this.read ??= this.readPublished());
  }

  /** A section that somebody else changed: claimable with the owner's signed yes to this text, else held, and asked about once. */
  private async asked(track: TicketRef, ref: TicketRef, ticket: PublishedTicket, change: Changed, hash: string, notes: string[]): Promise<string | undefined> {
    const why = changeText(change);
    const other = `${releaseText(ref, change)}.`;
    let standing: Standing;
    try {
      standing = await this.questions.standing(ref, hash, ticket.usedDecisions ?? []);
      if (standing.kind === "approved") return this.options.write ? await this.release(track, ref, ticket, hash, standing, notes) : undefined;
      if (standing.kind === "unasked") {
        if (!this.options.write) return why;
        const texts = await this.deps.sections.texts(ticket);
        // The id names one text, and the question shows that one or none.
        if (texts?.hash !== hash) return `${why}; it changed again while Klyro read it, so the owner was not asked; the next run tries again`;
        const id = await this.questions.ask({ track, ticket: ref, who: whoText(change, unmistakable), texts }, standing.again);
        if (id === undefined) {
          return await this.held(track, ref, `${why}; Klyro asks the owner nothing, since too much changed to show it whole in a decision`, other, changeMark(ref, change, "too-large"));
        }
        standing = { kind: "open", id };
      }
    } catch (error) {
      const held = await this.held(track, ref, `${why}; Klyro could not ask the owner about it`, `The next run tries again. ${other}`, changeMark(ref, change, "not-asked"));
      return `${held} (${safeText(errorMessage(error))}); the next run tries again`;
    }
    const { kind, id } = standing;
    const mark = changeMark(ref, change, id);
    if (kind === "open") return this.held(track, ref, `${why}; the owner was asked in the decision inbox, ${id}`, `The owner's signed "approve" to ${id} releases it for exactly this text. ${other}`, mark);
    const [state, release] = {
      keep: [`the owner was asked with ${id} and chose to leave it unclaimed`, `The owner can still change that answer to "approve" in the Inbox. ${other}`],
      unsigned: [`the owner was asked with ${id}, and the "approve" there is not signed`, `The owner answers ${id} again on the inbox page, where the passkey signs it. ${other}`],
      withdrawn: [`the owner was asked with ${id} and withdrew it, so Klyro does not ask again about this text`, other],
    }[kind] as [string, string];
    return `${await this.held(track, ref, `${why}; ${state}`, release, mark)}. ${release}`;
  }

  /** The event comes first, then the record, by which the answer is used up, and then the mark on the decision, which a later run makes up for. */
  private async release(track: TicketRef, ref: TicketRef, ticket: PublishedTicket, hash: string, { id, answeredAt }: Extract<Standing, { kind: "approved" }>, notes: string[]): Promise<string | undefined> {
    const name = formatTicketRef(ref);
    const mark = markOf("signed-approval", ref.provider, ticketIdentity(ref), id);
    const detail = `the owner approved the changed section of ${name} with a signed answer to ${id} at ${answeredAt}, so the change counts as approved. ${COMPARE} ${mark}`;
    try {
      await this.tellOnce(track, { type: "section-changed", ticket: name, detail }, mark);
    } catch (error) {
      return `the owner approved its changed section, and the event for its manager could not be written (${safeText(errorMessage(error))}); the next run tries again`;
    }
    try {
      await this.deps.sections.recordSigned(ticket, { hash, decision: id, answeredAt });
    } catch (error) {
      return `the owner approved its changed section, and that could not be recorded (${safeText(errorMessage(error))}); the next run tries again`;
    }
    try {
      await this.questions.markUsed(id);
    } catch (error) {
      notes.push(`${name}: the owner's answer to ${id} is recorded and could not be marked as used (${safeText(errorMessage(error))}); a later run marks it`);
    }
    return undefined;
  }

  private async readPublished(): Promise<PublishedRead> {
    try {
      return await this.deps.sections.published();
    } catch (error) {
      return { tickets: [], problems: [], failure: `the drafts could not be read: ${errorMessage(error)}` };
    }
  }

  /** The event comes first: a run that stops before the record finds it by its mark, and records then. */
  private async approve(track: TicketRef, ref: TicketRef, ticket: PublishedTicket, change: Changed, edit: { readonly hash: string; readonly editedAt: string }): Promise<string | undefined> {
    if (!this.options.write) return undefined;
    const name = formatTicketRef(ref);
    const mark = changeMark(ref, change);
    const detail = `the owner's login ${safeText(change.login ?? "")} changed the approved section of ${name} at ${safeText(edit.editedAt)}, so the change counts as approved. ${COMPARE} ${mark}`;
    try {
      await this.tellOnce(track, { type: "section-changed", ticket: name, detail }, mark);
    } catch (error) {
      return `the owner changed its approved section, and the event for its manager could not be written (${safeText(errorMessage(error))}); the next run tries again`;
    }
    try {
      await this.deps.sections.recordOwnerEdit(ticket, edit);
    } catch (error) {
      return `the owner changed its approved section, and that could not be recorded (${safeText(errorMessage(error))}); the next run tries again`;
    }
    return undefined;
  }

  /** A ticket that is on no record that could be read: held when its track was published from a draft that could not be. */
  private async unlisted(track: TicketRef, ref: TicketRef, { problems, failure }: PublishedRead): Promise<string | undefined> {
    if (failure === undefined && problems.length === 0) return undefined;
    let published: readonly KlyroEvent[];
    try {
      published = (await this.log(track)).filter(({ type }) => type === "track-published");
    } catch (error) {
      return `a draft could not be read, and neither could the event log that says whether this track is that draft's (${safeText(errorMessage(error))})`;
    }
    const lines =
      failure === undefined
        ? problems.filter(({ draft }) => published.some(({ detail }) => detail.includes(draft))).map(({ problem }) => problem)
        : published.length > 0 ? [failure] : [];
    if (lines.length === 0) return undefined;
    const sorted = [...lines].sort();
    const why = `Klyro cannot tell whether its approved section changed, since a draft of its track cannot be read: ${sorted.map(safeText).join("; ")}`;
    return this.held(track, ref, why, "It is released once that can be read again: tell the owner.", markOf("draft", ref.provider, ticketIdentity(ref), ...sorted));
  }

  /** Tells the manager once why the ticket is held. The ticket stays held when that fails, and the next run tries again. */
  private async held(track: TicketRef, ref: TicketRef, why: string, release: string, mark: string): Promise<string> {
    if (!this.options.write) return why;
    const name = formatTicketRef(ref);
    try {
      await this.tellOnce(track, { type: "section-changed", ticket: name, detail: `${name} is ready but not claimed: ${why}. ${release} ${mark}` }, mark);
      return why;
    } catch (error) {
      return `${why}; its manager could not be told (${safeText(errorMessage(error))})`;
    }
  }

  /** Writes the event unless the track's log has one with its mark. It throws when the log cannot be read or written. */
  private async tellOnce(track: TicketRef, event: NewEvent, mark: string): Promise<void> {
    if ((await this.log(track)).some(({ type, detail }) => type === event.type && detail.endsWith(mark))) return;
    await this.deps.events.append(track, [event]);
  }

  private log(track: TicketRef): Promise<readonly KlyroEvent[]> {
    const key = formatTicketRef(track);
    const kept = this.logs.get(key) ?? this.deps.events.read(track);
    this.logs.set(key, kept);
    return kept;
  }
}
