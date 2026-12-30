import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ConversationComment } from "../comments.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { retryingOnce } from "../once.js";
import { Refusal } from "../refusal.js";
import { formatTicketRef, type TicketRef, ticketShortId, ticketUrl } from "../refs.js";
import { RESULT_MARKER } from "../tickets/brief.js";
import type { Blocker, Ticket, Track } from "../tickets/model.js";
import { STATUSES, type TicketStatus } from "../tickets/status.js";
import { safeText } from "../text.js";
import { blockedTheOtherWay, blocksItself, writeLink } from "../tracker/blockers.js";
import { marksFor } from "../tracker/marks.js";
import { type BodyHistory, type ListedTicket, RateLimitedError, type ResultComment, type SetStatusOptions, StatusConflictError, type TicketBrief, type TicketConversation, TicketNotFoundError, type TicketText, type TicketWithParent, TicketWriteUnconfirmedError, type Tracker } from "../tracker/tracker.js";
import { LinearHttpError, type LinearOperation, linearQuery, readPages } from "./client.js";
import { NotSentError, onlyReads } from "../secret-store/outgoing.js";
import type { LinearSetup, Mapping } from "./config.js";
import { ISSUE_LABELS_PAGE, type IssueChange, type LinearConversationComment, type LinearIssue, type LinearIssueDetail, type LinearTicketIssue, operations, TEAM_LABELS_PAGE } from "./operations.js";
import { linearRef } from "./refs.js";

const marks = marksFor("linear");
/**
 * The status each workflow state means. Klyro writes the states that
 * src/tracker/marks.ts names. Held is a label there, and Linear can also end
 * an issue as Canceled or Duplicate.
 */
const STATUS_OF_STATE: ReadonlyMap<string, TicketStatus> = new Map<string, TicketStatus>([
  ...STATUSES.filter((status) => status !== "held").map((status) => [marks.status(status), status] as const),
  ["Canceled", "done"],
  ["Duplicate", "done"],
]);

/** The relations Linear may replace with a "blocks" one: they only say that two issues have to do with each other. */
const REPLACEABLE_RELATIONS: ReadonlySet<string> = new Set(["related", "similar"]);

/** What every request needs: which team, and the key to sign in with. */
interface LinearSettings {
  readonly mapping: Mapping;
  readonly key: string;
}

/** What a receipt file holds: the digest `revision` gives. */
const receiptSchema = z.string().regex(/^[a-f0-9]{64}$/);

/** The number that stands for a comment in ResultComment, which has no room for Linear's UUID. The comment's URL keeps the UUID. */
export function commentId(uuid: string): number {
  return Number.parseInt(createHash("sha256").update(uuid).digest("hex").slice(0, 13), 16);
}

/** Who wrote a comment. Someone outside the workspace is marked: their name may equal a workspace user's. */
function authorOf({ botActor, user, externalUser }: LinearConversationComment): string {
  if (botActor) return botActor.name ?? "";
  if (user) return user.displayName;
  return externalUser ? `${externalUser.displayName} (external)` : "";
}

function toConversationComment(comment: LinearConversationComment): ConversationComment {
  const { id, url, body, createdAt, botActor } = comment;
  return { id, author: authorOf(comment), bot: botActor !== null, at: createdAt, url: url.startsWith("https://") ? url : "", body, hidden: false };
}

/** The Linear tracker: a ticket is an issue of the mapped team, and a track is one with sub-issues. */
export class LinearTracker implements Tracker {
  readonly provider = "linear" as const;
  private settings: LinearSettings | undefined;
  private readonly viewer = retryingOnce(async () => (await this.api(operations.viewer, {})).viewer.id);

  constructor(
    private readonly setup: LinearSetup,
    private readonly request = fetch,
  ) {}

  /** The mapping and the key, read from disk together at the first use. A failure is not kept, so the next use reads them again. */
  private read(): LinearSettings {
    return (this.settings ??= { mapping: this.setup.mapping(), key: this.setup.key() });
  }

  private mapping(): Mapping {
    return this.read().mapping;
  }

  /** The ref of an issue of the mapped team; throws for one of another team. */
  private ref(issue: LinearIssue): TicketRef {
    if (issue.team.id !== this.mapping().team) throw new Error(`${issue.identifier} is not in the team of providers.linear`);
    return linearRef(this.mapping(), issue.identifier);
  }

  /** The ticket an issue stands for: its status from the workflow state and the held label, and what blocks it. */
  private ticket(issue: LinearTicketIssue): Ticket {
    const ref = this.ref(issue);
    const state = issue.state.name;
    const known = STATUS_OF_STATE.get(state);
    let status = known ?? "held";
    const labels = issue.labels.nodes.map((label) => label.name);
    if (labels.includes(marks.status("held")) && status !== "done") status = "held";
    const other = labels.find((label) => label !== marks.status("held") && label !== state && STATUS_OF_STATE.has(label));
    let statusProblem: string | undefined;
    if (known === undefined) {
      statusProblem = `Klyro does not use the Linear state "${state}"; move the issue to one of ${[...STATUS_OF_STATE.keys()].join(", ")}`;
    } else if (other !== undefined) {
      statusProblem = `the label "${other}" names another state than "${state}"; remove it`;
    } else if (issue.labels.pageInfo.hasNextPage) {
      statusProblem = `the issue has more than ${ISSUE_LABELS_PAGE} labels, too many to read its status; remove some`;
    }
    const blockedBy: Blocker[] = [];
    let blockersUnread = issue.inverseRelations.pageInfo.hasNextPage ? 1 : 0;
    for (const relation of issue.inverseRelations.nodes) {
      if (relation.type !== "blocks") continue;
      const { identifier, state: { type } } = relation.issue;
      if (!identifier.startsWith(`${this.mapping().prefix}-`)) {
        blockersUnread++;
        continue;
      }
      blockedBy.push({ ref: linearRef(this.mapping(), identifier), closed: ["completed", "canceled", "duplicate"].includes(type) });
    }
    return {
      ref,
      url: ticketUrl(ref),
      title: issue.title,
      labels,
      blockedBy,
      blockersUnread,
      status,
      closed: status === "done",
      askBeforeMerge: labels.includes(marks.askBeforeMerge),
      ...(statusProblem === undefined ? {} : { statusProblem }),
    };
  }

  /** Every operation goes through here: one that writes is first checked for stored secrets. */
  private async api<T, V>(operation: LinearOperation<T, V>, variables: V): Promise<T> {
    if (!onlyReads(operation.query)) await this.setup.outgoing?.check("Linear", { document: operation.query, variables });
    return linearQuery(this.read().key, operation, variables, this.request);
  }

  /** The whole issue behind `ref`; TicketNotFoundError when it is missing, moved to another team or not in the mapped repository. */
  private async detail(ref: TicketRef): Promise<LinearIssueDetail> {
    if (ref.provider !== "linear" || linearRef(this.mapping(), ticketShortId(ref)).key !== ref.key) throw new TicketNotFoundError(ref);
    const { issue } = await this.api(operations.detail, { id: ticketShortId(ref) });
    if (!issue || this.ref(issue).key !== ref.key) throw new TicketNotFoundError(ref);
    return issue;
  }

  async readTicket(ref: TicketRef): Promise<TicketWithParent> {
    const issue = await this.detail(ref);
    return {
      ticket: this.ticket(issue),
      ...(issue.parent ? { parent: linearRef(this.mapping(), issue.parent.identifier) } : {}),
    };
  }

  async readTrack(ref: TicketRef, now: () => number): Promise<Track> {
    const parent = await this.detail(ref);
    const children = await readPages(async (after) => (await this.api(operations.children, { id: parent.id, after })).issue.children);
    const tickets = children.sort((a, b) => a.subIssueSortOrder - b.subIssueSortOrder).map((child) => {
      if (child.parent?.identifier !== ticketShortId(ref)) {
        throw new Error(`${child.identifier} moved to another parent while the track was read; read it again`);
      }
      return this.ticket(child);
    });
    return {
      ref,
      url: ticketUrl(ref),
      title: parent.title,
      closed: this.ticket(parent).closed,
      labelled: parent.labels.nodes.some((label) => label.name === marks.track),
      tickets,
      ticketsTruncated: false,
      fetchedAt: new Date(now()).toISOString(),
    };
  }

  async readText(ref: TicketRef): Promise<TicketText> {
    const issue = await this.detail(ref);
    const { title, closed, status, statusProblem } = this.ticket(issue);
    return { title, closed, body: issue.description ?? "", status: { status, ...(statusProblem ? { problem: statusProblem } : {}) } };
  }

  async readConversation(ref: TicketRef): Promise<TicketConversation> {
    const issue = await this.detail(ref);
    const newestFirst = await readPages(async (after) => (await this.api(operations.conversation, { id: issue.id, after })).issue.comments);
    // Reversed before the stable sort, so that comments of one time stay oldest first too.
    const comments = newestFirst.reverse().sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return { title: issue.title, body: issue.description ?? "", closed: this.ticket(issue).closed, comments: comments.map(toConversationComment) };
  }

  /** The id of the key's user. */
  owner(): Promise<string> {
    return this.viewer();
  }

  /** Changes the issue and returns it as Linear then has it; throws unless Linear confirms it changed that issue. */
  private async update(issue: LinearIssueDetail, input: IssueChange): Promise<LinearIssueDetail> {
    const { issueUpdate } = await this.api(operations.updateIssue, { id: issue.id, input });
    if (issueUpdate.issue.id !== issue.id || ticketShortId(this.ref(issueUpdate.issue)) !== issue.identifier) {
      throw new Error("Linear update unconfirmed. Check Linear before retrying");
    }
    return issueUpdate.issue;
  }

  /** The id of the team label `matches` accepts, `name` itself by default, created as `name` when the team has none. */
  private async label(name: string, matches = (label: string): boolean => label === name): Promise<string> {
    const teamId = this.mapping().team;
    const { team } = await this.api(operations.labels, { id: teamId });
    const found = team.labels.nodes.find((label) => matches(label.name));
    if (found) return found.id;
    if (team.labels.pageInfo.hasNextPage) {
      throw new Error(`The Linear team has more than ${TEAM_LABELS_PAGE} labels and ${name} is not among those read; add it to the issue in Linear`);
    }
    const { issueLabelCreate: result } = await this.api(operations.createLabel, { input: { teamId, name, color: "#5865F2" } });
    return result.issueLabel.id;
  }

  async markTrack(ref: TicketRef): Promise<void> {
    const issue = await this.detail(ref);
    await this.update(issue, { addedLabelIds: [await this.label(marks.track)] });
  }

  async unmarkTrack(ref: TicketRef): Promise<void> {
    const issue = await this.detail(ref);
    const label = issue.labels.nodes.find((label) => label.name === marks.track);
    if (label) await this.update(issue, { removedLabelIds: [label.id] });
  }

  async setUrgent({ ref }: Pick<Ticket, "ref">, on: boolean): Promise<void> {
    const matches = (label: string): boolean => label.toLowerCase() === marks.urgent;
    const issue = await this.detail(ref);
    if (on) {
      await this.update(issue, { addedLabelIds: [await this.label(marks.urgent, matches)] });
      return;
    }
    const removedLabelIds = issue.labels.nodes.filter((label) => matches(label.name)).map((label) => label.id);
    if (removedLabelIds.length > 0) await this.update(issue, { removedLabelIds });
  }

  async setStatus(ref: TicketRef, status: TicketStatus, options: SetStatusOptions = {}): Promise<void> {
    const input: IssueChange = {};
    if (status === "held") input.addedLabelIds = [await this.label(marks.status("held"))];
    else input.stateId = await this.stateId(marks.status(status));
    const issue = await this.detail(ref);
    const current = this.ticket(issue);
    if (current.statusProblem !== undefined) throw new StatusConflictError(current.statusProblem);
    if (options.from && !options.from.includes(current.status)) {
      throw new StatusConflictError(`Linear issue is ${current.status}, not ${options.from.join(", ")}`);
    }
    if (current.status === status) return;
    const blocked = current.blockersUnread > 0 || current.blockedBy.some((blocker) => !blocker.closed);
    const claims = options.from !== undefined && status === "working" && current.status === "ready";
    if (current.closed || (claims && blocked)) throw new StatusConflictError("Linear issue is closed or blocked");
    const held = issue.labels.nodes.find((label) => label.name === marks.status("held"));
    if (held) input.removedLabelIds = [held.id];
    const updated = await this.update(issue, input);
    if (this.ticket(updated).status !== status) {
      throw new Error(`Linear did not move ${updated.identifier} to ${marks.status(status)}; check its state there and try again`);
    }
  }

  /** The id of the one workflow state with that name in the team. */
  private async stateId(name: string): Promise<string> {
    const data = await this.api(operations.states, { id: this.mapping().team });
    const [match, ...others] = data.team.states.nodes.filter((state) => state.name === name);
    if (match === undefined || others.length > 0) {
      const count = match === undefined ? 0 : others.length + 1;
      throw new Error(`The Linear team needs exactly one workflow state named "${name}"; it has ${count}`);
    }
    return match.id;
  }

  closeTicket(ref: TicketRef): Promise<void> {
    return this.setStatus(ref, "done");
  }

  /**
   * The file that records a brief the owner reviewed here. Its name holds the
   * mapping, the owner and the issue's own id, so it counts for nothing else.
   */
  private receipt(issue: LinearIssueDetail, viewer: string): string {
    const hash = createHash("sha256").update(JSON.stringify([this.mapping(), viewer, issue.id])).digest("hex");
    return join(this.setup.cacheDir, "linear-reviews", hash);
  }

  async writeBody(ref: TicketRef, body: string): Promise<void> {
    const viewer = await this.owner();
    const issue = await this.detail(ref);
    const updated = await this.update(issue, { description: body });
    if (updated.description !== body) throw new Error("Linear changed the brief formatting. Review it again");
    await ensurePrivateDir(join(this.setup.cacheDir, "linear-reviews"));
    await writeFileAtomic(this.receipt(updated, viewer), this.revision(updated));
  }

  /** A digest of the brief and its document revision, so any later edit gives another one. */
  private revision(issue: LinearIssueDetail): string {
    return createHash("sha256").update(JSON.stringify([issue.description, issue.documentContent ?? issue.updatedAt])).digest("hex");
  }

  async readBrief(ref: TicketRef): Promise<TicketBrief> {
    const viewer = await this.owner();
    const issue = await this.detail(ref);
    const known = await readFile(this.receipt(issue, viewer), "utf8").then(
      (digest) => {
        if (!receiptSchema.safeParse(digest).success) {
          throw new Error("Invalid Linear review receipt. Review and save the brief again.");
        }
        return digest;
      },
      (error: unknown) => {
        if (!isNotFound(error)) throw error;
        return undefined;
      },
    );
    const { closed, status } = this.ticket(issue);
    const editors = issue.history.nodes.find((entry) => entry.descriptionUpdatedBy?.length)?.descriptionUpdatedBy;
    let last: string | undefined;
    if (editors) last = editors.length === 1 ? editors[0]?.id : undefined;
    else if (!issue.history.pageInfo.hasNextPage) last = issue.creator?.id;
    // Linear has no reliable last editor, and this answer decides whether a
    // brief counts as the owner's. So the owner is named only when the receipt
    // matches this exact revision. Otherwise `last` is the one person the history
    // shows, or the creator of a brief never edited; when that is the owner, or
    // the history does not settle it, the editor stays unknown.
    const reviewed = known === this.revision(issue);
    const editor = reviewed ? viewer : last === viewer ? undefined : last;
    return {
      body: issue.description ?? "",
      closed,
      status: { status },
      viewer,
      ...(editor ? { editor } : {}),
      ...(issue.creator ? { author: issue.creator.id } : {}),
    };
  }

  /** Linear gives no text per edit, so nothing here says who wrote what. */
  async readBodyHistory(ref: TicketRef): Promise<BodyHistory> {
    const viewer = await this.owner();
    return { body: (await this.detail(ref)).description ?? "", viewer, edits: [] };
  }

  /** One request per ticket: an install has one Linear team, and its board is small. */
  readBriefs(refs: readonly TicketRef[]): Promise<Array<PromiseSettledResult<TicketBrief>>> {
    return Promise.allSettled(refs.map((ref) => this.readBrief(ref)));
  }

  async comment(ref: TicketRef, body: string): Promise<{ id: number; url: string }> {
    const issueId = (await this.detail(ref)).id;
    const { commentCreate } = await this.api(operations.createComment, { input: { issueId, body } });
    return { id: commentId(commentCreate.comment.id), url: commentCreate.comment.url };
  }

  async readResult(ref: TicketRef): Promise<ResultComment | undefined> {
    const viewer = await this.owner();
    const id = (await this.detail(ref)).id;
    const comments = await readPages(async (after) => (await this.api(operations.comments, { id, after })).issue.comments);
    const latest = comments
      .filter((comment) => comment.user?.id === viewer && comment.body.split("\n")[0] === RESULT_MARKER)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!latest || latest.editedAt) return undefined;
    return { id: commentId(latest.id), url: latest.url, body: latest.body };
  }

  /** Refuses a repository other than the one the team is mapped to. */
  private checkRepo(repo: { owner: string; repo: string }): void {
    const name = `${repo.owner}/${repo.repo}`;
    if (name.toLowerCase() === this.mapping().repo) return;
    throw new Error(`Linear tickets here belong to ${this.mapping().repo} (providers.linear.repo), not ${name}`);
  }

  private async create(repo: { owner: string; repo: string }, title: string, description: string, parentId?: string): Promise<TicketRef> {
    this.checkRepo(repo);
    const stateId = await this.stateId(marks.status("new"));
    const input = { teamId: this.mapping().team, stateId, title, description, ...(parentId === undefined ? {} : { parentId }) };
    const { issueCreate } = await this.api(operations.createIssue, { input });
    return this.ref(issueCreate.issue);
  }

  async createTicket(track: TicketRef, repo: { owner: string; repo: string }, title: string, body: string): Promise<TicketRef> {
    return this.create(repo, title, body, (await this.detail(track)).id);
  }

  async createUnlinked(repo: { owner: string; repo: string }, title: string, body: string): Promise<{ ref: TicketRef; url: string }> {
    this.checkRepo(repo);
    // Read before `createOnce`, so that a failed read is no unconfirmed write.
    const stateId = await this.stateId(marks.status("new"));
    return this.createOnce({ title, description: body, stateId });
  }

  async createFollowUp(repo: { owner: string; repo: string }, title: string, body: string): Promise<{ ref: TicketRef; url: string }> {
    this.checkRepo(repo);
    return this.createOnce({ title, description: body });
  }

  async createTrack(repo: { owner: string; repo: string }, title: string, body: string): Promise<{ ref: TicketRef; url: string }> {
    this.checkRepo(repo);
    return this.createOnce({ title, description: body, labelIds: [await this.label(marks.track)] });
  }

  /** Opens an issue in the state the caller names, or else in the team's own default state, with one request: the client never repeats one. */
  private async createOnce(fields: { title: string; description: string; stateId?: string; labelIds?: string[] }): Promise<{ ref: TicketRef; url: string }> {
    const input = { teamId: this.mapping().team, ...fields };
    try {
      const { issueCreate } = await this.api(operations.createIssue, { input });
      const ref = this.ref(issueCreate.issue);
      return { ref, url: ticketUrl(ref) };
    } catch (error) {
      if (error instanceof NotSentError || error instanceof RateLimitedError || (error instanceof LinearHttpError && error.status >= 400 && error.status < 500)) throw error;
      throw new TicketWriteUnconfirmedError(error instanceof Error ? error.message : String(error), { cause: error });
    }
  }

  async linkTicket(track: TicketRef, ticket: TicketRef): Promise<void> {
    const parentId = (await this.detail(track)).id;
    const child = await this.detail(ticket);
    if (child.parent && child.parent.identifier !== ticketShortId(track)) {
      throw new Error(`${child.identifier} already has the parent ${child.parent.identifier}; remove it in Linear first`);
    }
    if (!child.parent) await this.update(child, { parentId });
  }

  async addBlocker(ticket: TicketRef, blocker: TicketRef): Promise<boolean> {
    const { id } = await this.detail(ticket);
    const { id: blockerId } = await this.detail(blocker);
    if (id === blockerId) throw blocksItself(ticket);
    const fromBlocker = async () => {
      const relations = await readPages(async (after) => (await this.api(operations.relationsTo, { id, after })).issue.inverseRelations);
      return relations.filter(({ issue }) => issue.id === blockerId).map(({ type }) => type);
    };
    const incoming = await fromBlocker();
    if (incoming.includes("blocks")) return false;
    const relations = await readPages(async (after) => (await this.api(operations.relationsFrom, { id, after })).issue.relations);
    const outgoing = relations.filter(({ relatedIssue }) => relatedIssue.id === blockerId).map(({ type }) => type);
    if (outgoing.includes("blocks")) throw blockedTheOtherWay(ticket, blocker);
    const kept = [...incoming, ...outgoing].find((type) => !REPLACEABLE_RELATIONS.has(type));
    if (kept !== undefined) {
      throw new Refusal(`${formatTicketRef(ticket)} and ${formatTicketRef(blocker)} have the relation "${safeText(kept)}" in Linear, which a "blocked by" link would replace; remove it there first if it is wrong`);
    }
    await writeLink(() => this.api(operations.createRelation, { input: { type: "blocks", issueId: blockerId, relatedIssueId: id } }), async () => (await fromBlocker()).includes("blocks"));
    return true;
  }

  async listOpenBy(repo: { owner: string; repo: string }, creator: string, since: string): Promise<ListedTicket[]> {
    this.checkRepo(repo);
    const filter = { team: { id: { eq: this.mapping().team } }, creator: { id: { eq: creator } }, createdAt: { gte: since } };
    const issues = await readPages(async (after) => (await this.api(operations.issuesSince, { filter, after })).issues);
    return issues.filter((issue) => STATUS_OF_STATE.get(issue.state.name) !== "done").map((issue) => {
      const ref = this.ref(issue);
      // The filter asks for this creator alone.
      return { ref, url: ticketUrl(ref), title: issue.title, author: creator, body: issue.description ?? "", createdAt: issue.createdAt };
    });
  }
}
