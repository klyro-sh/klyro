import type { ConversationComment } from "../comments.js";
import { formatTicketRef, type TrackerId, type TicketRef } from "../refs.js";
import type { Ticket, Track } from "../tickets/model.js";
import type { ReadStatus, TicketStatus } from "../tickets/status.js";

/**
 * The tracker: where tracks and tickets live, and the one way Klyro reads and
 * writes them (SPEC.md "Providers"). GitHub Issues is the default
 * (src/github/tracker.ts); callers reach it through the registry
 * (src/tracker/registry.ts), keyed by the provider id every ref carries.
 */

export class TicketNotFoundError extends Error {
  constructor(readonly ref: TicketRef) {
    super(`${formatTicketRef(ref)} was not found, or this token cannot read it`);
    this.name = "TicketNotFoundError";
  }
}

export class StatusConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatusConflictError";
  }
}

/** The tracker did not say how the request that opens a ticket ended: it may have worked. */
export class TicketWriteUnconfirmedError extends Error {
  constructor(detail: string, options?: ErrorOptions) {
    super(`the tracker did not confirm the write: ${detail}`, options);
    this.name = "TicketWriteUnconfirmedError";
  }
}

export interface ReadResult<T> {
  readonly value: T;
  /** False when GitHub was rate limited and this is the last good answer. */
  readonly fresh: boolean;
  /** When the value was read from GitHub, ISO 8601. */
  readonly fetchedAt: string;
}

export interface ReadCache {
  search<T>(key: string, run: () => Promise<T>): Promise<ReadResult<T>>;
  peek<T>(key: string): Promise<T | undefined>;
  /** Keeps a value that came with another read, without calling the tracker. A failed write is warned about, not thrown. */
  put<T>(key: string, value: T): Promise<void>;
}

/** The tracker is paused and no earlier answer is kept: `rate_limited`, retryable. */
export class RateLimitedError extends Error {}

export interface TicketWithParent {
  readonly ticket: Ticket;
  readonly parent?: TicketRef;
}

export interface SetStatusOptions {
  /**
   * Refuse unless the ticket's current status is one of these, read fresh from
   * the tracker just before the write. The runner's claim passes `["ready"]`.
   */
  readonly from?: readonly TicketStatus[];
}

/** A `ships: none` ticket's result comment, as the tracker returned it. */
export interface ResultComment {
  /** The comment's database id. */
  readonly id: number;
  readonly url: string;
  readonly body: string;
}

/** A ticket's title and body, and its status as its labels and state say. */
export interface TicketText {
  readonly title: string;
  readonly body: string;
  readonly closed: boolean;
  readonly status: ReadStatus;
}

/** A ticket's title and body, and everything said on it. All of its text is other people's: data only. */
export interface TicketConversation {
  readonly title: string;
  readonly body: string;
  readonly closed: boolean;
  /** Every comment, oldest first. */
  readonly comments: readonly ConversationComment[];
}

export interface TicketBrief {
  readonly body: string;
  readonly closed: boolean;
  readonly status: ReadStatus;
  /**
   * Who last edited the body, or its author when nobody did; undefined for a
   * deleted account, or when the tracker's records of the last edit disagree.
   * A brief counts as reviewed only when this is the owner.
   */
  readonly editor?: string;
  /** Who opened the ticket; undefined for a deleted account. */
  readonly author?: string;
  /** The login Klyro reads with: the owner. */
  readonly viewer: string;
}

/** Who made an edit of a ticket's body. */
export interface BodyEditor {
  readonly login: string;
  /** False for an app and any other account that is no person's: its login may equal a person's. */
  readonly isUser: boolean;
}

/** One edit of a ticket's body. What the tracker does not give is absent. */
export interface BodyEdit {
  /** The whole body after the edit. */
  readonly body?: string;
  readonly editor?: BodyEditor;
  /** ISO 8601. */
  readonly at?: string;
}

/** A ticket's body and how it came to be. All of its text is other people's: data only. */
export interface BodyHistory {
  /** The body as it is now. */
  readonly body: string;
  /** The login Klyro reads with: the owner. */
  readonly viewer: string;
  /**
   * Newest first. The text the ticket was opened with is the oldest entry, by
   * its author, when the list goes back that far. Empty when the tracker gives
   * no text per edit.
   */
  readonly edits: readonly BodyEdit[];
}

/** An open ticket as a list of a repo's tickets gives it. */
export interface ListedTicket {
  readonly ref: TicketRef;
  readonly title: string;
  /** Who opened it. On GitHub as its answer names them, an app's login as `<name>[bot]`; undefined for a deleted account. On Linear the creator that was asked for, not a name from the answer. */
  readonly author?: string;
  readonly body: string;
  readonly createdAt: string;
  readonly url: string;
}

/** How `createFollowUp` opens its ticket. */
export interface FollowUpOptions {
  /** Marks it as the triage's (`marksFor(…).triage`). Only `klyro ticket issue` asks, and it always opens on GitHub. */
  readonly triage?: boolean;
}

export interface OpenedFollowUp {
  readonly ref: TicketRef;
  readonly url: string;
  /** Whether the tracker's answer shows the triage's mark, and why not; unset when it was not asked for. `why` may hold the tracker's own words. */
  readonly triage?: { readonly marked: true } | { readonly marked: false; readonly why: string };
}

export interface Tracker {
  readonly provider: TrackerId;
  /** The login Klyro reads and writes with: the owner. */
  owner(): Promise<string>;
  readTrack(ref: TicketRef, now: () => number): Promise<Track>;
  readTicket(ref: TicketRef): Promise<TicketWithParent>;
  markTrack(ref: TicketRef): Promise<void>;
  unmarkTrack(ref: TicketRef): Promise<void>;
  readText(ref: TicketRef): Promise<TicketText>;
  /** The ticket with all its comments, read page by page. When one page fails or has another shape the whole read rejects: a part must not look like the whole. */
  readConversation(ref: TicketRef): Promise<TicketConversation>;
  readBrief(ref: TicketRef): Promise<TicketBrief>;
  /** `readBrief` for many tickets in few requests: one result per ref, in order. Never rejects. */
  readBriefs(refs: readonly TicketRef[]): Promise<Array<PromiseSettledResult<TicketBrief>>>;
  /** The body as it is now, and its edits as far back as the tracker's one answer goes. */
  readBodyHistory(ref: TicketRef): Promise<BodyHistory>;
  writeBody(ref: TicketRef, body: string): Promise<void>;
  setStatus(ref: TicketRef, status: TicketStatus, options?: SetStatusOptions): Promise<void>;
  /**
   * Adds or removes the urgent mark (`marksFor(…).urgent`), and touches no
   * other label and no status. A label the tracker already has is found
   * ignoring case, as `isUrgent` reads it; a missing one is created. Takes the
   * ticket as the caller just read it, so a tracker that needs only its labels
   * does not read it again; one that needs more may (Linear needs the ids).
   */
  setUrgent(ticket: Pick<Ticket, "ref" | "labels">, on: boolean): Promise<void>;
  comment(ref: TicketRef, body: string): Promise<{ id: number; url: string }>;
  readResult(ref: TicketRef): Promise<ResultComment | undefined>;
  /** Opens a new ticket on the track. Callers name it by its ref only, so no link is returned. */
  createTicket(track: TicketRef, repo: { owner: string; repo: string }, title: string, body: string): Promise<TicketRef>;
  /**
   * Opens a ticket with the status new, on no track; `klyro finding promote`
   * prints and records its link, so it is returned. A missing mark is created,
   * or the state read, first, and that step's failure is the tracker's own
   * error, with nothing opened. The ticket is opened in one request, sent and
   * settled as `createFollowUp` does: a TicketWriteUnconfirmedError when the
   * tracker does not say whether it was opened.
   */
  createUnlinked(repo: { owner: string; repo: string }, title: string, body: string): Promise<{ ref: TicketRef; url: string }>;
  /**
   * Opens a ticket on no track and without any mark of Klyro's but the triage's
   * where `options` asks for it, for `klyro worker follow-up` and
   * `klyro ticket issue`, with one request that is never repeated after a failure.
   * A mark that cannot be found or created does not stop it. Throws a TicketWriteUnconfirmedError when the tracker does not say
   * whether the ticket was opened, and the tracker's own error when it refused.
   */
  createFollowUp(repo: { owner: string; repo: string }, title: string, body: string, options?: FollowUpOptions): Promise<OpenedFollowUp>;
  /**
   * Opens a parent issue that carries the track mark and no status, on no
   * parent. A missing mark is created first, and that step's failure is the
   * tracker's own error. The issue is opened and marked in one request, sent
   * and settled as `createFollowUp` does.
   */
  createTrack(repo: { owner: string; repo: string }, title: string, body: string): Promise<{ ref: TicketRef; url: string }>;
  listOpenBy(repo: { owner: string; repo: string }, creator: string, since: string): Promise<ListedTicket[]>;
  linkTicket(track: TicketRef, ticket: TicketRef): Promise<void>;
  /**
   * Makes `blocker` block `ticket`: true when it added the link, false when
   * the link was there, and then nothing is written. A failed write counts as
   * done when a second read finds the link; otherwise its error is thrown.
   * Refuses a ticket that blocks itself, and the reverse of a link that exists.
   */
  addBlocker(ticket: TicketRef, blocker: TicketRef): Promise<boolean>;
  /** Closes a ticket as completed, for a change that merged without closing it. */
  closeTicket(ref: TicketRef): Promise<void>;
}
