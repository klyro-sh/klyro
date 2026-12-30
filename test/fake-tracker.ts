/**
 * An in-memory tracker that passes the tracker contract (test/tracker-contract.ts),
 * for tests that need a `Tracker` without GitHub. It uses no network, file or
 * clock: every time it stamps is its `now` option.
 */
import { formatTicketRef, parseTicketRef, sameTicket, ticketIdentity, ticketRepoKey, ticketShortId, ticketUrl, type TicketRef } from "../src/refs.js";
import { RESULT_MARKER } from "../src/tickets/brief.js";
import type { Blocker, Ticket, Track } from "../src/tickets/model.js";
import { type ReadStatus, STATUSES, type TicketStatus } from "../src/tickets/status.js";
import { blockedTheOtherWay, blocksItself } from "../src/tracker/blockers.js";
import { marksFor } from "../src/tracker/marks.js";
import {
  type BodyEdit,
  type BodyHistory,
  type ListedTicket,
  type ResultComment,
  type SetStatusOptions,
  StatusConflictError,
  type TicketBrief,
  type TicketConversation,
  TicketNotFoundError,
  type TicketText,
  type TicketWithParent,
  type Tracker,
  type FollowUpOptions,
  type OpenedFollowUp,
} from "../src/tracker/tracker.js";
import type { SeedTicket } from "./tracker-contract.js";

export interface FakeComment {
  readonly id: number;
  readonly author: string;
  readonly url: string;
  body: string;
  /** Who last edited the body, when someone did. */
  editedBy?: string;
}

export interface FakeTicket {
  readonly ref: TicketRef;
  title: string;
  body: string;
  closed: boolean;
  /** The marks the ticket carries: status, track and ask-before-merge. */
  marks: string[];
  /** Sub-tickets, in the order they were added. */
  readonly subTickets: TicketRef[];
  readonly blockedBy: TicketRef[];
  readonly hiddenBlockers: number;
  readonly author: string;
  /** Who last edited the body; undefined until someone does. */
  editedBy: string | undefined;
  /** Each body with its editor, oldest first. */
  readonly edits: BodyEdit[];
  /** Oldest first. */
  readonly comments: FakeComment[];
  readonly createdAt: string;
  updatedAt: string;
}

const MARKS = marksFor("github");

export class FakeTracker implements Tracker {
  readonly provider = "github" as const;
  readonly ownerLogin: string;
  readonly now: string;
  /** Tickets keyed by `ticketIdentity`. */
  protected readonly tickets = new Map<string, FakeTicket>();
  private nextCommentId = 1;

  constructor(options: { owner?: string; now?: string } = {}) {
    this.ownerLogin = options.owner ?? "owner";
    this.now = options.now ?? "2026-12-10T12:00:00Z";
  }

  // Test hooks: what another account or an earlier run left in the tracker.

  seed(key: string, seed: SeedTicket = {}): TicketRef {
    const ref = parseTicketRef(key);
    const author = seed.author ?? this.ownerLogin;
    const body = seed.body ?? "";
    const { body: _body, ...first } = this.edit(author, "");
    const marks = (seed.statuses ?? []).map((status) => MARKS.status(status));
    if (seed.track === true) marks.push(MARKS.track);
    if (seed.askBeforeMerge === true) marks.push(MARKS.askBeforeMerge);
    this.put({
      ref,
      title: seed.title ?? `Issue ${key}`,
      body,
      closed: seed.closed ?? false,
      marks,
      subTickets: [],
      blockedBy: (seed.blockedBy ?? []).map(parseTicketRef),
      hiddenBlockers: seed.hiddenBlockers ?? 0,
      author,
      editedBy: seed.editedBy,
      edits: seed.editedBy === undefined ? [this.edit(author, body)] : [first, this.edit(seed.editedBy, body)],
      comments: [],
      createdAt: this.now,
      updatedAt: this.now,
    });
    return ref;
  }

  commentAs(ref: TicketRef, login: string, body: string): { id: number } {
    return { id: this.addComment(this.get(ref), login, body).id };
  }

  /** Changes the body as another account would; the same body again is no edit, so its editor stays. */
  editBodyAs(ref: TicketRef, login: string, body: string): void {
    const ticket = this.get(ref);
    if (ticket.body !== body) {
      ticket.editedBy = login;
      ticket.edits.push(this.edit(login, body));
    }
    ticket.body = body;
    this.touch(ticket);
  }

  editCommentAs(ref: TicketRef, id: number, login: string, body: string): void {
    const comment = this.get(ref).comments.find((c) => c.id === id);
    if (comment === undefined) throw new Error(`fake tracker: no comment ${id} on ${formatTicketRef(ref)}`);
    comment.body = body;
    comment.editedBy = login;
    this.touch(this.get(ref));
  }

  // The Tracker interface.

  async owner(): Promise<string> {
    return this.ownerLogin;
  }

  async readTrack(ref: TicketRef, now: () => number): Promise<Track> {
    const track = this.get(ref);
    return {
      ref: track.ref,
      title: track.title,
      url: ticketUrl(track.ref),
      closed: track.closed,
      labelled: track.marks.includes(MARKS.track),
      tickets: track.subTickets.map((sub) => this.toTicket(this.get(sub))),
      ticketsTruncated: false,
      fetchedAt: new Date(now()).toISOString(),
    };
  }

  async readTicket(ref: TicketRef): Promise<TicketWithParent> {
    const ticket = this.toTicket(this.get(ref));
    const parent = [...this.tickets.values()].find((t) => t.subTickets.some((sub) => sameTicket(sub, ref)));
    return parent === undefined ? { ticket } : { ticket, parent: parent.ref };
  }

  async markTrack(ref: TicketRef): Promise<void> {
    const ticket = this.get(ref);
    if (!ticket.marks.includes(MARKS.track)) ticket.marks.push(MARKS.track);
    this.touch(ticket);
  }

  async unmarkTrack(ref: TicketRef): Promise<void> {
    const ticket = this.get(ref);
    ticket.marks = ticket.marks.filter((mark) => mark !== MARKS.track);
    this.touch(ticket);
  }

  async readText(ref: TicketRef): Promise<TicketText> {
    const ticket = this.get(ref);
    return { title: ticket.title, body: ticket.body, closed: ticket.closed, status: this.status(ticket) };
  }

  async readConversation(ref: TicketRef): Promise<TicketConversation> {
    const { title, body, closed, comments } = this.get(ref);
    return {
      title,
      body,
      closed,
      comments: comments.map((c) => ({ id: String(c.id), author: c.author, bot: false, at: this.now, url: c.url, body: c.body, hidden: false })),
    };
  }

  async readBrief(ref: TicketRef): Promise<TicketBrief> {
    const ticket = this.get(ref);
    return {
      body: ticket.body,
      closed: ticket.closed,
      status: this.status(ticket),
      editor: ticket.editedBy ?? ticket.author,
      author: ticket.author,
      viewer: this.ownerLogin,
    };
  }

  readBriefs(refs: readonly TicketRef[]): Promise<Array<PromiseSettledResult<TicketBrief>>> {
    return Promise.allSettled(refs.map((ref) => this.readBrief(ref)));
  }

  async writeBody(ref: TicketRef, body: string): Promise<void> {
    this.editBodyAs(ref, this.ownerLogin, body);
  }

  async readBodyHistory(ref: TicketRef): Promise<BodyHistory> {
    const { body, edits } = this.get(ref);
    return { body, viewer: this.ownerLogin, edits: [...edits].reverse() };
  }

  async setStatus(ref: TicketRef, status: TicketStatus, options: SetStatusOptions = {}): Promise<void> {
    const ticket = this.get(ref);
    const name = formatTicketRef(ref);
    if (ticket.closed && status !== "done") throw new StatusConflictError(`${name} is closed; reopen it before setting it to ${status}`);
    if (options.from !== undefined) {
      const current = this.status(ticket);
      if (!options.from.includes(current.status) || current.problem !== undefined) {
        throw new StatusConflictError(`${name} is ${current.status}${current.problem ? ` (${current.problem})` : ""}, not ${options.from.join(" or ")}`);
      }
    }
    const statusMarks = new Set(STATUSES.map((s) => MARKS.status(s)));
    ticket.marks = [...ticket.marks.filter((mark) => !statusMarks.has(mark)), MARKS.status(status)];
    this.touch(ticket);
  }

  async setUrgent({ ref }: Pick<Ticket, "ref">, on: boolean): Promise<void> {
    const ticket = this.get(ref);
    const others = ticket.marks.filter((mark) => mark.toLowerCase() !== MARKS.urgent);
    ticket.marks = on ? [...others, MARKS.urgent] : others;
    this.touch(ticket);
  }

  async comment(ref: TicketRef, body: string): Promise<{ id: number; url: string }> {
    const comment = this.addComment(this.get(ref), this.ownerLogin, body);
    return { id: comment.id, url: comment.url };
  }

  async readResult(ref: TicketRef): Promise<ResultComment | undefined> {
    const ticket = this.get(ref);
    const owner = this.ownerLogin.toLowerCase();
    for (const comment of [...ticket.comments].reverse()) {
      if (comment.author.toLowerCase() !== owner) continue;
      if (comment.body.split(/\r?\n/)[0] !== RESULT_MARKER) continue;
      // A result someone else last edited does not count, and an older one does not stand in for it.
      if ((comment.editedBy ?? comment.author).toLowerCase() !== owner) return undefined;
      return { id: comment.id, url: comment.url, body: comment.body };
    }
    return undefined;
  }

  async createTicket(track: TicketRef, repo: { owner: string; repo: string }, title: string, body: string): Promise<TicketRef> {
    const parent = this.get(track);
    const ref = this.create(repo, title, body);
    parent.subTickets.push(ref);
    this.touch(parent);
    return ref;
  }

  async createUnlinked(repo: { owner: string; repo: string }, title: string, body: string): Promise<{ ref: TicketRef; url: string }> {
    const ref = this.create(repo, title, body);
    return { ref, url: ticketUrl(ref) };
  }

  async createFollowUp(repo: { owner: string; repo: string }, title: string, body: string, options: FollowUpOptions = {}): Promise<OpenedFollowUp> {
    const ref = this.create(repo, title, body, options.triage === true ? [MARKS.triage] : []);
    return { ref, url: ticketUrl(ref), ...(options.triage === true ? { triage: { marked: true } } : {}) };
  }

  async createTrack(repo: { owner: string; repo: string }, title: string, body: string): Promise<{ ref: TicketRef; url: string }> {
    const ref = this.create(repo, title, body, [MARKS.track]);
    return { ref, url: ticketUrl(ref) };
  }

  async listOpenBy(repo: { owner: string; repo: string }, creator: string, since: string): Promise<ListedTicket[]> {
    const repoKey = `${repo.owner}/${repo.repo}`.toLowerCase();
    return [...this.tickets.values()]
      .filter(
        (t) =>
          ticketRepoKey(t.ref) === repoKey &&
          !t.closed &&
          t.author.toLowerCase() === creator.toLowerCase() &&
          Date.parse(t.updatedAt) >= Date.parse(since),
      )
      .map((t) => ({ ref: t.ref, title: t.title, author: t.author, body: t.body, createdAt: t.createdAt, url: ticketUrl(t.ref) }));
  }

  async linkTicket(track: TicketRef, ticket: TicketRef): Promise<void> {
    const parent = this.get(track);
    this.get(ticket);
    if (!parent.subTickets.some((sub) => sameTicket(sub, ticket))) parent.subTickets.push(ticket);
    this.touch(parent);
  }

  async addBlocker(ticket: TicketRef, blocker: TicketRef): Promise<boolean> {
    const blocked = this.get(ticket);
    const by = this.get(blocker);
    if (blocked === by) throw blocksItself(ticket);
    if (blocked.blockedBy.some((ref) => sameTicket(ref, blocker))) return false;
    if (by.blockedBy.some((ref) => sameTicket(ref, ticket))) throw blockedTheOtherWay(ticket, blocker);
    blocked.blockedBy.push(by.ref);
    this.touch(blocked);
    return true;
  }

  async closeTicket(ref: TicketRef): Promise<void> {
    const ticket = this.get(ref);
    ticket.closed = true;
    this.touch(ticket);
  }

  // Internals.

  /** The ticket, or TicketNotFoundError. */
  protected get(ref: TicketRef): FakeTicket {
    const ticket = this.tickets.get(ticketIdentity(ref));
    if (ticket === undefined) throw new TicketNotFoundError(ref);
    return ticket;
  }

  /** The status as the ticket's marks and state say: closed is done, no mark is new, several marks are a problem. */
  protected status(ticket: FakeTicket): ReadStatus {
    if (ticket.closed) return { status: "done" };
    const found = STATUSES.filter((status) => ticket.marks.includes(MARKS.status(status)));
    const status = found.at(-1);
    if (status === undefined) return { status: "new" };
    if (found.length === 1) return { status };
    return { status, problem: `has ${found.length} status marks (${found.join(", ")}); reading it as ${status}` };
  }

  private toTicket(ticket: FakeTicket): Ticket {
    const read = this.status(ticket);
    const blockedBy: Blocker[] = ticket.blockedBy.map((ref) => ({ ref, closed: this.get(ref).closed }));
    return {
      ref: ticket.ref,
      title: ticket.title,
      url: ticketUrl(ticket.ref),
      closed: ticket.closed,
      status: read.status,
      ...(read.problem !== undefined ? { statusProblem: read.problem } : {}),
      labels: [...ticket.marks],
      blockedBy,
      blockersUnread: ticket.hiddenBlockers,
      askBeforeMerge: ticket.marks.includes(MARKS.askBeforeMerge),
    };
  }

  private create(repo: { owner: string; repo: string }, title: string, body: string, marks = [MARKS.status("new")]): TicketRef {
    const repoKey = `${repo.owner}/${repo.repo}`.toLowerCase();
    const numbers = [...this.tickets.values()].filter((t) => ticketRepoKey(t.ref) === repoKey).map((t) => Number(ticketShortId(t.ref)));
    const ref = parseTicketRef(`${repo.owner}/${repo.repo}#${Math.max(0, ...numbers) + 1}`);
    this.put({
      ref,
      title,
      body,
      closed: false,
      marks,
      subTickets: [],
      blockedBy: [],
      hiddenBlockers: 0,
      author: this.ownerLogin,
      editedBy: undefined,
      edits: [this.edit(this.ownerLogin, body)],
      comments: [],
      createdAt: this.now,
      updatedAt: this.now,
    });
    return ref;
  }

  private edit(login: string, body: string): BodyEdit {
    return { body, editor: { login, isUser: true }, at: this.now };
  }

  private put(ticket: FakeTicket): void {
    this.tickets.set(ticketIdentity(ticket.ref), ticket);
  }

  private addComment(ticket: FakeTicket, author: string, body: string): FakeComment {
    const id = this.nextCommentId++;
    const comment: FakeComment = { id, author, url: `${ticketUrl(ticket.ref)}#issuecomment-${id}`, body };
    ticket.comments.push(comment);
    this.touch(ticket);
    return comment;
  }

  /** A write moves the ticket's update time to `now`, as any change on GitHub does. */
  private touch(ticket: FakeTicket): void {
    ticket.updatedAt = this.now;
  }
}
