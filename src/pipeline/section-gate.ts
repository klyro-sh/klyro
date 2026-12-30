/**
 * Whether a ticket that Klyro published from a draft may be claimed (SPEC
 * "After publishing"): only while its approved section says what the owner
 * approved. An edit of the section by the owner's login counts as approved
 * and is recorded; any other change holds the ticket, and its manager hears
 * once per change. No event, note or refusal holds a text of the ticket.
 */
import { createHash } from "node:crypto";
import type { SectionChange } from "../drafts/approved-sections.js";
import type { PublishedTicket, PublishedTickets } from "../drafts/store.js";
import type { EventBus, KlyroEvent, NewEvent } from "../events/bus.js";
import { formatTicketRef, parseTicketRef, sameTicket, type TicketRef, ticketIdentity } from "../refs.js";
import { safeText } from "../text.js";
import { traitsFor } from "../tracker/traits.js";
import { errorMessage } from "./overlaps.js";

/** What the runner asks about the tickets published from drafts. */
export interface PublishedSections {
  /** Every published ticket, and the drafts that could not be read. */
  readonly published: () => Promise<PublishedTickets>;
  /** Whether its section still is the approved one, and else who changed it. One request. */
  readonly check: (ticket: PublishedTicket) => Promise<SectionChange>;
  /** Records the section the owner's login wrote as approved. */
  readonly recordOwnerEdit: (ticket: PublishedTicket, edit: { readonly hash: string; readonly editedAt: string }) => Promise<void>;
}

export interface SectionGateDeps {
  readonly sections: PublishedSections;
  readonly events: Pick<EventBus, "append" | "read">;
}

type Changed = Extract<SectionChange, { kind: "changed" }>;

/** The published tickets as one run read them; `failure` when nothing could be read, so that any ticket may be published. */
type PublishedRead = PublishedTickets & { readonly failure?: string };

/** A mark at the end of an event's detail, by which a later run finds it again. */
function markOf(...fields: readonly string[]): string {
  return `[section ${createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 16)}]`;
}

/** The mark of one change of a ticket's section. */
function changeMark(ref: TicketRef, { section, by, login, at }: Changed): string {
  return markOf(ref.provider, ticketIdentity(ref), section.kind, section.kind === "found" ? section.hash : "", by, login ?? "", at ?? "");
}

const STATES: Readonly<Record<Changed["section"]["kind"], string>> = {
  found: "is not the text the owner approved",
  none: "is missing",
  unclear: "is unreadable",
};

/** Why a changed ticket is held: the state of its section, who changed it and when. */
function changeText({ section, by, login, at }: Changed): string {
  const when = at === undefined ? "" : ` at ${safeText(at)}`;
  const who =
    by === "unknown" || login === undefined
      ? `Klyro cannot tell who changed it${when === "" ? "" : `; the edit was made${when}`}`
      : `${by === "owner" ? "the owner's login" : "the login"} ${safeText(login)} changed it${when}`;
  return `its approved section ${STATES[section.kind]}: ${who}`;
}

/** What releases a held ticket. */
function releaseText(ref: TicketRef, { section }: Changed): string {
  if (!traitsFor(ref.provider).keepsBodyHistory) return "Only putting the approved text back releases it: this tracker does not say who made an edit, and Klyro has no signed approval of a changed section yet (klyro-sh/klyro#1195)";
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

  constructor(
    private readonly deps: SectionGateDeps,
    private readonly options: { readonly write: boolean },
  ) {}

  /** Why the ticket may not be claimed, or undefined when its section does not stand against it. */
  async problem(track: TicketRef, ref: TicketRef): Promise<string | undefined> {
    const read = await (this.read ??= this.readPublished());
    const ticket = read.tickets.find(({ key }) => sameTicket(parseTicketRef(key), ref));
    if (ticket === undefined) return this.unlisted(track, ref, read);
    let change: SectionChange;
    try {
      change = await this.deps.sections.check(ticket);
    } catch (error) {
      return `the history of its approved section could not be read (${safeText(errorMessage(error))})`;
    }
    if (change.kind === "unchanged") return undefined;
    // The record keeps the time of the edit, so an owner's edit without one is nobody's Klyro can tell.
    const { section, at } = change;
    const known: Changed = change.by === "owner" && at === undefined ? { ...change, by: "unknown" } : change;
    if (known.by === "owner" && section.kind === "found" && at !== undefined) return this.approve(track, ref, ticket, known, { hash: section.hash, editedAt: at });
    const why = changeText(known);
    return this.held(track, ref, why, `${releaseText(ref, known)}.`, changeMark(ref, known));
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
    const detail = `the owner's login ${safeText(change.login ?? "")} changed the approved section of ${name} at ${safeText(edit.editedAt)}, so the change counts as approved. Its brief was perhaps written for the text before: compare it with the section as it is now, and revise it, or tell the worker when one has begun. ${mark}`;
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
