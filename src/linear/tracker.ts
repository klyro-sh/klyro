import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ensurePrivateDir, writeFileAtomic } from "../fsutil.js";
import { join } from "node:path";
import { ticketUrl, type TicketRef } from "../refs.js";
import type { Ticket, Track } from "../tickets/model.js";
import type { TicketStatus } from "../tickets/status.js";
import { marksFor } from "../tracker/marks.js";
import { StatusConflictError, TicketNotFoundError, type Tracker, type SetStatusOptions } from "../tracker/tracker.js";
import { createHash } from "node:crypto";
import { RESULT_MARKER } from "../tickets/brief.js";
import { binding, linearRef } from "./refs.js";

const summary = z.object({
  id: z.string().regex(/^[A-Z][A-Z0-9]*-[1-9]\d*$/), title: z.string(), status: z.string(),
  parentId: z.string().nullable().optional(), updatedAt: z.string(),
});
type Row = z.infer<typeof summary>;
const snapshot = z.object({ at: z.iso.datetime(), issues: z.array(summary) });
const states: Record<string, TicketStatus> = {
  Backlog: "new", Todo: "ready", "In Progress": "working", "In Review": "review",
  Done: "done", Canceled: "done", Duplicate: "done",
};
const marks = marksFor("linear");

interface Node {
  id: string;
  identifier: string;
  title: string;
  updatedAt: string;
  state: { name: string };
  parent: { identifier: string } | null;
  team: { id: string };
}
interface Page<T> { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
interface Detail extends Node {
  description: string | null;
  labels: Page<{ id: string; name: string }>;
  inverseRelations: Page<{ type: string; issue: { identifier: string; state: { type: string } } }>;
}
const fields = "id identifier title updatedAt state { name } parent { identifier } team { id }";
const page = "pageInfo { hasNextPage endCursor }";
const details = fields + ' labels(first: 50) { nodes { id name } ' + page + ' } inverseRelations(first: 25) { nodes { type issue { identifier state { type } } } ' + page + ' }';
export const queries = {
  viewer: 'query Owner { viewer { id } }',
  children: 'query Children($id:String!, $after:String) { issue(id:$id) { children(first:25, after:$after) { nodes { ' + details + ' subIssueSortOrder } ' + page + ' } } }',
  labels: 'query Labels($id:String!) { team(id:$id) { labels(first:250) { nodes { id name } ' + page + ' } } }',
  label: 'mutation Label($input:IssueLabelCreateInput!) { issueLabelCreate(input:$input) { success issueLabel { id } } }',
  create: 'mutation Create($input:IssueCreateInput!) { issueCreate(input:$input) { success issue { ' + fields + ' } } }',
  comment: 'mutation Comment($input:CommentCreateInput!) { commentCreate(input:$input) { success comment { id url } } }',
  comments: 'query Results($id:String!, $after:String) { issue(id:$id) { comments(first:50, after:$after) { nodes { id url body createdAt user { id } } ' + page + ' } } }',
  open: 'query Open($filter:IssueFilter!, $after:String) { issues(first:100, filter:$filter, after:$after) { nodes { ' + fields + ' createdAt description } ' + page + ' } }',
  list: 'query List($team: ID!, $after: String) { issues(first: 100, after: $after, filter: { team: { id: { eq: $team } } }) { nodes { ' + fields + ' } ' + page + ' } }',
  detail: 'query Detail($id:String!) { issue(id:$id) { ' + details + ' description } }',
  states: 'query States($id: String!) { team(id: $id) { states(first: 50) { nodes { id name } } } }',
  update: 'mutation Update($id:String!, $input:IssueUpdateInput!) { issueUpdate(id:$id, input:$input) { success issue { ' + fields + ' description labels(first:50) { nodes { id name } ' + page + ' } } } }',
};

function row(n: Node): Row {
  if (n.team.id !== binding().team) throw new Error("Issue outside the configured team");
  linearRef(n.identifier);
  return summary.parse({ id: n.identifier, title: n.title, status: n.state.name, parentId: n.parent?.identifier, updatedAt: n.updatedAt });
}

export function asTicket(r: Row, detail?: Detail): Ticket {
  const ref = linearRef(r.id);
  let status = Object.hasOwn(states, r.status) ? states[r.status]! : "held";
  const labels = detail?.labels.nodes.map(l => l.name) ?? [];
  if (labels.includes(marks.status("held")) && status !== "done") status = "held";
  const blockedBy = [];
  let blockersUnread = detail?.inverseRelations.pageInfo.hasNextPage ? 1 : 0;
  for (const relation of detail?.inverseRelations.nodes ?? []) {
    if (relation.type !== "blocks") continue;
    const { identifier, state } = relation.issue;
    if (!identifier.startsWith(binding().prefix + "-")) { blockersUnread++; continue; }
    blockedBy.push({ ref: linearRef(identifier), closed: ["completed", "canceled", "duplicate"].includes(state.type) });
  }
  return { ref, url: ticketUrl(ref), title: r.title, labels, blockedBy, blockersUnread,
    status, closed: status === "done", askBeforeMerge: labels.includes(marks.askBeforeMerge),
    ...((!detail && status === "ready") || !Object.hasOwn(states, r.status) || detail?.labels.pageInfo.hasNextPage === true ? { statusProblem: "Incomplete or unknown Linear status" } : {}),
  };
}

export class LinearTracker implements Tracker {
  readonly provider = "linear";
  private readonly file: string;
  constructor(private readonly cache: string, private readonly key?: string, private readonly request = fetch) {
    this.file = join(cache, "linear-" + binding().team + ".json");
  }

  get live() { return Boolean(this.key); }

  private async api<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    if (!this.key) throw new Error("Live Linear access requires LINEAR_API_KEY");
    const response = await this.request("https://api.linear.app/graphql", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
      headers: { Authorization: this.key, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw new Error("Linear HTTP " + response.status);
    const result = await response.json() as { errors?: unknown[]; data?: T };
    if (result.errors?.length || !result.data) throw new Error("Linear rejected the request or returned partial data");
    return result.data;
  }

  async list(now = Date.now) {
    if (!this.live) {
      const raw = await readFile(this.file, "utf8").catch(() => { throw new Error("No cached Linear issues. Set LINEAR_API_KEY and run klyro linear sync"); });
      return snapshot.parse(JSON.parse(raw));
    }
    const rows = new Map<string, Row>();
    const seen = new Set<string>();
    let after: string | null = null;
    for (;;) {
      const data: { issues: Page<Node> } = await this.api(queries.list, { team: binding().team, after });
      for (const n of data.issues.nodes) rows.set(n.identifier, row(n));
      if (!data.issues.pageInfo.hasNextPage) break;
      after = data.issues.pageInfo.endCursor;
      if (!after || seen.has(after)) throw new Error("Invalid Linear page cursor");
      seen.add(after);
    }
    const result = { at: new Date(now()).toISOString(), issues: [...rows.values()] };
    await ensurePrivateDir(this.cache);
    await writeFileAtomic(this.file, JSON.stringify(result));
    return result;
  }

  private async detail(ref: TicketRef) {
    const { issue } = await this.api<{ issue: Detail }>(queries.detail, { id: linearRef(ref.key).key });
    if (!issue || row(issue).id !== ref.key || ref.provider !== "linear") throw new TicketNotFoundError(ref);
    return issue;
  }

  async readTicket(ref: TicketRef) {
    const detail = this.live ? await this.detail(ref) : undefined;
    const r = detail ? row(detail) : (await this.list()).issues.find(t => t.id === ref.key);
    if (!r || ref.provider !== "linear") throw new TicketNotFoundError(ref);
    return { ticket: asTicket(r, detail), blockersAvailable: Boolean(detail), linearStatus: r.status, updatedAt: r.updatedAt,
      ...(r.parentId ? { parent: linearRef(r.parentId) } : {}) };
  }

  async readTrack(ref: TicketRef, now: () => number): Promise<Track> {
    if (this.live) {
      const parent = await this.detail(ref);
      const children = await this.pages<Detail & { subIssueSortOrder: number }>(async after => {
        const data = await this.api<{ issue: { children: Page<Detail & { subIssueSortOrder: number }> } }>(queries.children, { id: parent.id, after });
        return data.issue.children;
      });
      const tickets = children.sort((a,b) => a.subIssueSortOrder - b.subIssueSortOrder).map(child => {
        if (child.parent?.identifier !== ref.key) throw new Error("Linear parent changed during read");
        return asTicket(row(child), child);
      });
      return { ref, url: ticketUrl(ref), title: parent.title, closed: asTicket(row(parent), parent).closed,
        labelled: parent.labels.nodes.some(l => l.name === marks.track), tickets, ticketsTruncated: false, fetchedAt: new Date(now()).toISOString() };
    }
    const { at, issues } = await this.list(now);
    const parent = issues.find(r => r.id === ref.key);
    if (!parent || ref.provider !== "linear") throw new TicketNotFoundError(ref);
    return { ref, url: ticketUrl(ref), title: parent.title, closed: asTicket(parent).closed, labelled: false,
      tickets: issues.filter(r => r.parentId === ref.key).map(r => asTicket(r)), ticketsTruncated: false, fetchedAt: at };
  }

  async readText(ref: TicketRef) {
    const d = await this.detail(ref);
    const { title, closed, status } = asTicket(row(d), d);
    return { title, closed, body: d.description ?? "", status: { status } };
  }

  private async pages<T>(read: (after: string | null) => Promise<Page<T>>) {
    const results: T[] = [];
    const visited = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      const p: Page<T> = await read(cursor);
      results.push(...p.nodes);
      if (!p.pageInfo.hasNextPage) return results;
      cursor = p.pageInfo.endCursor;
      if (!cursor || visited.has(cursor)) throw new Error("Invalid Linear page cursor");
      visited.add(cursor);
    }
  }

  async owner() {
    return (await this.api<{ viewer: { id: string } }>(queries.viewer, {})).viewer.id;
  }

  private async update(d: Detail, input: Record<string, unknown>) {
    const { issueUpdate } = await this.api<{ issueUpdate: { success: boolean; issue: Detail } }>(queries.update, { id: d.id, input });
    if (!issueUpdate.success || issueUpdate.issue?.id !== d.id || row(issueUpdate.issue).id !== d.identifier)
      throw new Error("Linear update unconfirmed. Check Linear before retrying");
    return issueUpdate.issue;
  }

  private async label(name: string) {
    const teamId = binding().team;
    const { team } = await this.api<{ team: { labels: Detail["labels"] } }>(queries.labels, { id: teamId });
    const found = team.labels.nodes.find(l => l.name === name);
    if (found) return found.id;
    if (team.labels.pageInfo.hasNextPage) throw new Error("Incomplete Linear label list");
    const { issueLabelCreate: result } = await this.api<{ issueLabelCreate: { success: boolean; issueLabel: { id: string } } }>(
      queries.label, { input: { teamId, name, color: "#5865F2" } });
    if (!result.success) throw new Error("Could not create " + name);
    return result.issueLabel.id;
  }

  async markTrack(ref: TicketRef) {
    const d = await this.detail(ref);
    await this.update(d, { addedLabelIds: [await this.label(marks.track)] });
  }

  async unmarkTrack(ref: TicketRef) {
    const d = await this.detail(ref);
    const label = d.labels.nodes.find(l => l.name === marks.track);
    if (label) await this.update(d, { removedLabelIds: [label.id] });
  }

  async setStatus(ref: TicketRef, status: TicketStatus, options: SetStatusOptions = {}) {
    const input: Record<string, unknown> = {};
    if (status === "held") input.addedLabelIds = [await this.label(marks.status("held"))];
    else input.stateId = await this.stateId(marks.status(status));
    const d = await this.detail(ref);
    const current = asTicket(row(d), d);
    if (current.statusProblem || (options.from && !options.from.includes(current.status))) throw new StatusConflictError("Linear state changed");
    if (current.status === status) return;
    if (current.closed || (options.from && status === "working" && current.status === "ready" &&
        (current.blockersUnread || current.blockedBy.some(b => !b.closed)))) throw new StatusConflictError("Linear issue closed or blocked");
    const held = d.labels.nodes.find(l => l.name === marks.status("held"));
    if (held) input.removedLabelIds = [held.id];
    const updated = await this.update(d, input);
    if (asTicket(row(updated), { ...d, ...updated }).status !== status) throw new Error("Linear status did not persist");
  }

  private async stateId(name: string) {
    const data = await this.api<{ team: { states: { nodes: { id: string; name: string }[] } } }>(queries.states, { id: binding().team });
    const matches = data.team.states.nodes.filter(s => s.name === name);
    if (matches.length !== 1) throw new Error("Missing or ambiguous Linear workflow state " + name);
    return matches[0]!.id;
  }

  closeTicket(ref: TicketRef) { return this.setStatus(ref, "done"); }

  // Linear does not expose a single reliable last editor. Trust only an exact
  // body acknowledged by the API for this local owner and immutable issue ID.
  private receipt(d: Detail, viewer: string) {
    const hash = createHash("sha256").update(JSON.stringify([binding(), viewer, d.id, d.description])).digest("hex");
    return join(this.cache, "linear-reviews", hash);
  }

  async writeBody(ref: TicketRef, body: string) {
    const viewer = await this.owner();
    const d = await this.detail(ref);
    const updated = await this.update(d, { description: body });
    if (updated.description !== body) throw new Error("Linear changed the brief formatting. Review it again");
    await ensurePrivateDir(join(this.cache, "linear-reviews"));
    await writeFileAtomic(this.receipt(updated, viewer), "verified");
  }

  async readBrief(ref: TicketRef) {
    const viewer = await this.owner();
    const d = await this.detail(ref);
    const known = await readFile(this.receipt(d, viewer), "utf8").catch(() => "");
    const { closed, status } = asTicket(row(d), d);
    return { body: d.description ?? "", closed, status: { status }, viewer, ...(known === "verified" ? { editor: viewer } : {}) };
  }

  async comment(ref: TicketRef, body: string) {
    const issueId = (await this.detail(ref)).id;
    const { commentCreate } = await this.api<{ commentCreate: { success: boolean; comment: { id: string; url: string } } }>(
      queries.comment, { input: { issueId, body } });
    if (!commentCreate.success) throw new Error("Linear comment failed");
    return commentCreate.comment;
  }

  async readResult(ref: TicketRef) {
    type Comment = { id: string; url: string; body: string; createdAt: string; user: { id: string } | null };
    const viewer = await this.owner();
    const id = (await this.detail(ref)).id;
    const comments = await this.pages<Comment>(async after =>
      (await this.api<{ issue: { comments: Page<Comment> } }>(queries.comments, { id, after })).issue.comments);
    return comments.filter(c => c.user?.id === viewer && c.body.split("\n")[0] === RESULT_MARKER)
      .sort((a,b) => b.createdAt.localeCompare(a.createdAt))[0];
  }

  private checkRepo(repo: { owner: string; repo: string }) {
    if ((repo.owner + "/" + repo.repo).toLowerCase() !== binding().repo) throw new Error("Repository outside Linear mapping");
  }

  private async create(repo: { owner: string; repo: string }, title: string, description: string, parentId?: string) {
    this.checkRepo(repo);
    const input = { teamId: binding().team, stateId: await this.stateId("Backlog"), title, description, parentId };
    const { issueCreate } = await this.api<{ issueCreate: { success: boolean; issue: Node } }>(queries.create, { input });
    if (!issueCreate.success) throw new Error("Linear creation failed");
    return linearRef(row(issueCreate.issue).id);
  }

  async createTicket(track: TicketRef, repo: { owner: string; repo: string }, title: string, body: string) {
    return this.create(repo, title, body, (await this.detail(track)).id);
  }

  async createUnlinked(repo: { owner: string; repo: string }, title: string, body: string) {
    const ref = await this.create(repo, title, body);
    return { ref, url: ticketUrl(ref) };
  }

  async linkTicket(track: TicketRef, ticket: TicketRef) {
    const parentId = (await this.detail(track)).id;
    const child = await this.detail(ticket);
    if (child.parent && child.parent.identifier !== track.key) throw new Error("Already linked to another parent");
    if (!child.parent) await this.update(child, { parentId });
  }

  async listOpenBy(repo: { owner: string; repo: string }, creator: string, since: string) {
    this.checkRepo(repo);
    type Item = Node & { createdAt: string; description: string | null };
    const filter = { team: { id: { eq: binding().team } }, creator: { id: { eq: creator } }, createdAt: { gte: since } };
    const issues = await this.pages<Item>(async after =>
      (await this.api<{ issues: Page<Item> }>(queries.open, { filter, after })).issues);
    return issues.filter(n => !asTicket(row(n)).closed).map(n => {
      const ref = linearRef(n.identifier);
      return { ref, url: ticketUrl(ref), body: n.description ?? "", createdAt: n.createdAt };
    });
  }
}
