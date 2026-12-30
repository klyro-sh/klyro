import { z } from "zod";
import { RESULT_MARKER } from "../tickets/brief.js";
import type { Blocker, Ticket, Track } from "../tickets/model.js";
import { formatTicketRef, type TicketRef } from "../refs.js";
import { STATUSES, type TicketStatus } from "../tickets/status.js";
import { ASK_BEFORE_MERGE_LABEL, KLYRO_LABELS, type LabelSpec, readStatus, statusLabel, TRACK_LABEL, TRIAGE_SPEC, URGENT_LABEL, URGENT_SPEC } from "./labels.js";
import { createLabel, hasLabel, labelNames as restLabelNames, labelOf } from "./repo-labels.js";
import { readIssues } from "./batch.js";
import type { GitHubClient } from "./client.js";
import { CONVERSATION_COMMENT_FIELDS, conversationCommentSchema, PER_PAGE, readEveryPage, toConversationComment, unexpectedShape } from "./comment-pages.js";
import { githubParts, refFromNameWithOwner, ticketFromParts } from "./refs.js";
import { blockedTheOtherWay, blocksItself, writeLink } from "../tracker/blockers.js";
import { NotSentError } from "../secret-store/outgoing.js";
import { type BodyEdit, type BodyEditor, type BodyHistory, type FollowUpOptions, type OpenedFollowUp, type ResultComment, type SetStatusOptions, StatusConflictError, type TicketConversation, TicketNotFoundError, type TicketWithParent, TicketWriteUnconfirmedError } from "../tracker/tracker.js";

/** GitHub allows 100 sub-issues per parent, so one page reads them all, in one consistent order. */
const SUB_ISSUES_PER_TRACK = 100;
const BLOCKERS_PER_ISSUE = 25;
const LABELS_PER_ISSUE = 100;

interface GqlError {
  type?: string;
  path?: Array<string | number>;
}

/**
 * GitHub answers a missing repo or issue with NOT_FOUND errors on the
 * `repository` or `repository.issue` path, not with a null result. Those
 * become TicketNotFoundError. Any other error, including one about a nested
 * node such as a blocker in a repo the token cannot read, passes through with
 * GitHub's own message.
 */
async function query<T>(client: GitHubClient, ref: TicketRef, text: string, variables: Record<string, unknown>): Promise<T> {
  try {
    return await client.graphql<T>(text, variables);
  } catch (error) {
    const errors = (error as { errors?: GqlError[] }).errors;
    const missing = (e: GqlError) =>
      e.type === "NOT_FOUND" &&
      Array.isArray(e.path) &&
      e.path[0] === "repository" &&
      (e.path.length === 1 || (e.path.length === 2 && e.path[1] === "issue"));
    if (Array.isArray(errors) && errors.length > 0 && errors.every(missing)) throw new TicketNotFoundError(ref);
    throw error;
  }
}

interface GqlLabels {
  totalCount: number;
  nodes: Array<{ name: string } | null> | null;
}

interface GqlTicket {
  number: number;
  title: string;
  url: string;
  state: string;
  repository: { nameWithOwner: string };
  labels: GqlLabels | null;
  blockedBy: {
    totalCount: number;
    nodes: Array<{ number: number; state: string; repository: { nameWithOwner: string } } | null> | null;
  } | null;
  issueDependenciesSummary: { totalBlockedBy: number } | null;
}

type GqlParent = Pick<GqlTicket, "number" | "title" | "url" | "state" | "labels"> & {
  subIssues: { pageInfo: { hasNextPage: boolean }; nodes: Array<GqlTicket | null> | null };
};

const LABEL_FIELDS = `labels(first: ${LABELS_PER_ISSUE}) { totalCount nodes { name } }`;

const TICKET_FIELDS = `
  number title url state
  repository { nameWithOwner }
  ${LABEL_FIELDS}
  blockedBy(first: ${BLOCKERS_PER_ISSUE}) { totalCount nodes { number state repository { nameWithOwner } } }
  issueDependenciesSummary { totalBlockedBy }
`;

const TRACK_QUERY = `
query KlyroTrack($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      number title url state
      ${LABEL_FIELDS}
      subIssues(first: ${SUB_ISSUES_PER_TRACK}) {
        pageInfo { hasNextPage }
        nodes { ${TICKET_FIELDS} }
      }
    }
  }
}`;

const TICKET_QUERY = `
query KlyroTicket($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      ${TICKET_FIELDS}
      parent { number repository { nameWithOwner } }
    }
  }
}`;

/** Reads a track: the parent issue and every sub-issue, in GitHub's order. */
export async function fetchTrack(client: GitHubClient, ref: TicketRef, now: () => number): Promise<Track> {
  const data = await query<{ repository: { issue: GqlParent | null } | null }>(client, ref, TRACK_QUERY, {
    ...githubParts(ref),
  });
  const parent = data.repository?.issue;
  if (parent === null || parent === undefined) throw new TicketNotFoundError(ref);
  const tickets = (parent.subIssues.nodes ?? []).filter((n): n is GqlTicket => n !== null).map(toTicket);
  return {
    ref,
    title: parent.title,
    url: parent.url,
    closed: parent.state === "CLOSED",
    labelled: labelNames(parent.labels).some((name) => name.toLowerCase() === TRACK_LABEL),
    tickets,
    ticketsTruncated: parent.subIssues.pageInfo.hasNextPage,
    fetchedAt: new Date(now()).toISOString(),
  };
}

/** Reads one ticket and the track it belongs to, if any. */
export async function fetchTicket(client: GitHubClient, ref: TicketRef): Promise<TicketWithParent> {
  const data = await query<{
    repository: { issue: (GqlTicket & { parent: { number: number; repository: { nameWithOwner: string } } | null }) | null } | null;
  }>(client, ref, TICKET_QUERY, { ...githubParts(ref) });
  const issue = data.repository?.issue;
  if (issue === null || issue === undefined) throw new TicketNotFoundError(ref);
  const ticket = toTicket(issue);
  return issue.parent === null
    ? { ticket }
    : { ticket, parent: ticketFromParts(refFromNameWithOwner(issue.parent.repository.nameWithOwner, issue.parent.number)) };
}

function toTicket(node: GqlTicket): Ticket {
  const labels = labelNames(node.labels);
  const closed = node.state === "CLOSED";
  const read = readStatus(labels, closed);
  // A status label past the labels read could change the status, so say so.
  const labelProblem =
    (node.labels?.totalCount ?? 0) > labels.length
      ? `has more than ${labels.length} labels; its status may be one Klyro did not read`
      : undefined;
  const problem = [read.problem, labelProblem].filter((p) => p !== undefined).join("; ");
  const blockedBy: Blocker[] = (node.blockedBy?.nodes ?? [])
    .filter((b): b is NonNullable<typeof b> => b !== null)
    .map((b) => ({ ref: ticketFromParts(refFromNameWithOwner(b.repository.nameWithOwner, b.number)), closed: b.state === "CLOSED" }));
  // A blocker in a repo the token cannot read may be missing from the nodes;
  // the summary still counts it. Either count above what was read blocks the start.
  const knownBlockers = Math.max(node.blockedBy?.totalCount ?? 0, node.issueDependenciesSummary?.totalBlockedBy ?? 0);
  return {
    ref: ticketFromParts(refFromNameWithOwner(node.repository.nameWithOwner, node.number)),
    title: node.title,
    url: node.url,
    closed,
    status: read.status,
    ...(problem !== "" ? { statusProblem: problem } : {}),
    labels,
    blockedBy,
    blockersUnread: Math.max(0, knownBlockers - blockedBy.length),
    askBeforeMerge: labels.some((name) => name.toLowerCase() === ASK_BEFORE_MERGE_LABEL),
  };
}

/** The REST parameters that name an issue. */
function issueParams(ref: TicketRef): { owner: string; repo: string; issue_number: number } {
  const { owner, repo, number } = githubParts(ref);
  return { owner, repo, issue_number: number };
}

function labelNames(labels: GqlLabels | null): string[] {
  return (labels?.nodes ?? []).filter((n): n is { name: string } => n !== null).map((n) => n.name);
}

/** Repos whose labels this client already made sure of, so status moves cost no extra calls. */
const ensuredRepos = new WeakMap<GitHubClient, Set<string>>();

/**
 * Creates any of Klyro's labels the repo lacks. Existing labels are left as
 * they are, so an owner's own colours survive. Checked once per repo per
 * client.
 */
export async function ensureKlyroLabels(client: GitHubClient, owner: string, repo: string): Promise<string[]> {
  const key = `${owner}/${repo}`.toLowerCase();
  let ensured = ensuredRepos.get(client);
  if (ensured === undefined) {
    ensured = new Set();
    ensuredRepos.set(client, ensured);
  }
  if (ensured.has(key)) return [];
  const existing = await client.paginate(client.rest.issues.listLabelsForRepo, { owner, repo, per_page: 100 });
  const have = new Set(existing.map((label) => label.name.toLowerCase()));
  const created: string[] = [];
  for (const spec of KLYRO_LABELS) {
    if (have.has(spec.name)) continue;
    if (await createLabel(client, owner, repo, spec)) created.push(spec.name);
  }
  ensured.add(key);
  return created;
}

/**
 * Gives a ticket exactly one status label: adds the new one, then removes
 * every other `klyro:<status>` label. A failure between the two leaves both,
 * which reads as the more advanced status with a problem flag, and such a
 * ticket is never started. Only labels change; the issue is never opened or
 * closed, and a closed issue only accepts `done`.
 *
 * Labels have no compare-and-swap, so `from` narrows a race but cannot close
 * it; the runner's claim adds its own lock (phase 4).
 */
export async function setTicketStatus(
  client: GitHubClient,
  ref: TicketRef,
  status: TicketStatus,
  options: SetStatusOptions = {},
): Promise<void> {
  const { data: issue } = await client.rest.issues.get({ ...issueParams(ref) });
  if (issue.pull_request !== undefined) throw new StatusConflictError(`${formatTicketRef(ref)} is a pull request, not an issue`);
  const names = issue.labels.map((label) => (typeof label === "string" ? label : (label.name ?? "")));
  const closed = issue.state === "closed";
  if (closed && status !== "done") {
    throw new StatusConflictError(`${formatTicketRef(ref)} is closed; reopen it before setting it to ${status}`);
  }
  if (options.from !== undefined) {
    const current = readStatus(names, closed);
    if (!options.from.includes(current.status) || current.problem !== undefined) {
      throw new StatusConflictError(
        `${formatTicketRef(ref)} is ${current.status}${current.problem ? ` (${current.problem})` : ""}, not ${options.from.join(" or ")}`,
      );
    }
  }
  const { owner, repo } = githubParts(ref);
  await ensureKlyroLabels(client, owner, repo);
  const target = statusLabel(status);
  if (!names.some((name) => name.toLowerCase() === target)) {
    await client.rest.issues.addLabels({ ...issueParams(ref), labels: [target] });
  }
  const others = STATUSES.map(statusLabel).filter((name) => name !== target);
  for (const name of names) {
    if (others.includes(name.toLowerCase())) await removeLabel(client, ref, name);
  }
}

const isUrgentName = (name: string): boolean => name.toLowerCase() === URGENT_LABEL;

/** Adds or removes the urgent label, and no other; `labels` are the issue's, as the caller just read them. */
export async function setUrgentLabel(client: GitHubClient, { ref, labels }: Pick<Ticket, "ref" | "labels">, on: boolean): Promise<void> {
  if (on) await client.rest.issues.addLabels({ ...issueParams(ref), labels: [await labelOf(client, githubParts(ref), URGENT_SPEC)] });
  else for (const name of labels.filter(isUrgentName)) await removeLabel(client, ref, name);
}

export async function markTrack(client: GitHubClient, ref: TicketRef): Promise<void> {
  const { owner, repo } = githubParts(ref);
  await ensureKlyroLabels(client, owner, repo);
  await client.rest.issues.addLabels({ ...issueParams(ref), labels: [TRACK_LABEL] });
}

export async function unmarkTrack(client: GitHubClient, ref: TicketRef): Promise<void> {
  await removeLabel(client, ref, TRACK_LABEL);
}

async function removeLabel(client: GitHubClient, ref: TicketRef, name: string): Promise<void> {
  try {
    await client.rest.issues.removeLabel({ ...issueParams(ref), name });
  } catch (error) {
    // 404: the label is already gone, which is the outcome we want.
    if ((error as { status?: number }).status !== 404) throw error;
  }
}

export interface IssueText {
  readonly title: string;
  readonly body: string;
  readonly closed: boolean;
  readonly labels: readonly string[];
}

/** An issue as REST gives it; a missing one and a pull request each get their own error. */
async function getIssue(client: GitHubClient, ref: TicketRef) {
  try {
    const { data } = await client.rest.issues.get({ ...issueParams(ref) });
    if (data.pull_request !== undefined) throw new StatusConflictError(`${formatTicketRef(ref)} is a pull request, not an issue`);
    return data;
  } catch (error) {
    if ((error as { status?: number }).status === 404) throw new TicketNotFoundError(ref);
    throw error;
  }
}

/** Reads an issue's title, body and labels. */
export async function fetchIssueText(client: GitHubClient, ref: TicketRef): Promise<IssueText> {
  const data = await getIssue(client, ref);
  return {
    title: data.title,
    body: data.body ?? "",
    closed: data.state === "closed",
    labels: data.labels.map((label) => (typeof label === "string" ? label : (label.name ?? ""))),
  };
}

const ISSUE_CONVERSATION_QUERY = `
query KlyroIssueConversation($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      title body state
      comments(first: ${PER_PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { ${CONVERSATION_COMMENT_FIELDS} }
      }
    }
  }
}`;

const issueAnswerSchema = z.object({
  repository: z.object({ issue: z.looseObject({ title: z.string(), body: z.string(), state: z.enum(["OPEN", "CLOSED"]) }).nullable() }).nullable(),
});

/** An issue's title, body and state, as the last page gives them, and all its comments, oldest first. A pull request's number is not found. */
export async function fetchIssueConversation(client: GitHubClient, ref: TicketRef): Promise<TicketConversation> {
  const unexpected = () => unexpectedShape("comments", formatTicketRef(ref));
  const read = async (after: string | null) => {
    const answer = issueAnswerSchema.safeParse(await query<unknown>(client, ref, ISSUE_CONVERSATION_QUERY, { ...githubParts(ref), after }));
    if (!answer.success) throw unexpected();
    const issue = answer.data.repository?.issue;
    if (issue === null || issue === undefined) throw new TicketNotFoundError(ref);
    return issue;
  };
  const { holder, nodes } = await readEveryPage({ read, field: "comments", node: conversationCommentSchema, unexpected });
  return { title: holder.title, body: holder.body, closed: holder.state === "CLOSED", comments: nodes.map(toConversationComment) };
}

export interface IssueBrief extends Omit<IssueText, "title"> {
  /**
   * Who last edited the issue body, or its author when nobody did; undefined
   * for a deleted account, or when GitHub's two records of the last edit
   * disagree. A brief counts as reviewed only when this is the owner, whose
   * token Klyro writes with.
   */
  readonly editor?: string;
  /** Who opened the issue; undefined for a deleted account. */
  readonly author?: string;
  /** The login of the token Klyro reads with: the owner. */
  readonly viewer: string;
}

interface GqlIssueBrief {
  body: string;
  state: string;
  labels: GqlLabels | null;
  author: { login: string } | null;
  lastEditedAt: string | null;
  editor: { login: string } | null;
  userContentEdits: { nodes: Array<{ editor: { login: string } | null } | null> | null } | null;
}

/**
 * GitHub's Issue has no `lastEditedBy`. `editor` is who made the last body
 * edit and `lastEditedAt` when (null when the body was never edited; a title
 * change moves neither). `userContentEdits` lists body edits newest first,
 * so `first: 1` is the last one; both must name the same editor.
 */
const ISSUE_BRIEF_FIELDS = `
      body state
      ${LABEL_FIELDS}
      author { login }
      lastEditedAt
      editor { login }
      userContentEdits(first: 1) { nodes { editor { login } } }`;

export const ISSUE_BRIEF_QUERY = `
query KlyroIssueBrief($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {${ISSUE_BRIEF_FIELDS}
    }
  }
}`;

/** Reads an issue's body, labels and last editor, and the owner's login, in one GraphQL request. */
export async function fetchIssueBrief(client: GitHubClient, ref: TicketRef): Promise<IssueBrief> {
  const data = await query<{ viewer: { login: string }; repository: { issue: GqlIssueBrief | null } | null }>(client, ref, ISSUE_BRIEF_QUERY, { ...githubParts(ref) });
  const issue = data.repository?.issue;
  if (issue === null || issue === undefined) throw new TicketNotFoundError(ref);
  return toIssueBrief(issue, data.viewer.login);
}

/** `fetchIssueBrief` for many issues at once; each ref gets its own result, in the order given. */
export async function fetchIssueBriefs(client: GitHubClient, refs: readonly TicketRef[]): Promise<Array<PromiseSettledResult<IssueBrief>>> {
  const read = await readIssues<GqlIssueBrief>(client, "KlyroIssueBriefs", ISSUE_BRIEF_FIELDS, refs);
  return read.map((r) => (r.status === "fulfilled" ? { status: "fulfilled", value: toIssueBrief(r.value.issue, r.value.viewer) } : r));
}

function toIssueBrief(issue: GqlIssueBrief, viewer: string): IssueBrief {
  const editor = lastBodyEditor(issue);
  return {
    body: issue.body,
    closed: issue.state === "CLOSED",
    labels: labelNames(issue.labels),
    ...(editor !== undefined ? { editor } : {}),
    ...(issue.author !== null ? { author: issue.author.login } : {}),
    viewer,
  };
}

/** How many of the newest edits of a body are read. */
const BODY_EDITS = 50;

const BODY_HISTORY_QUERY = `
query KlyroBodyHistory($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      body createdAt lastEditedAt
      author { __typename login }
      userContentEdits(first: ${BODY_EDITS}) { nodes { editedAt deletedAt diff editor { __typename login } } }
    }
  }
}`;

const actorSchema = z.object({ __typename: z.string(), login: z.string() }).nullable();
const bodyEditSchema = z.object({ editedAt: z.string(), deletedAt: z.string().nullable(), diff: z.string().nullable(), editor: actorSchema });
const bodyHistorySchema = z.object({
  viewer: z.object({ login: z.string() }),
  repository: z
    .object({
      issue: z
        .object({
          body: z.string(),
          createdAt: z.string(),
          lastEditedAt: z.string().nullable(),
          author: actorSchema,
          userContentEdits: z.object({ nodes: z.array(bodyEditSchema.nullable()).nullable() }).nullable(),
        })
        .nullable(),
    })
    .nullable(),
});

/**
 * An issue's body and its newest edits, in one GraphQL request. `diff` holds
 * the whole body after the edit, not a difference, and the first text of an
 * edited issue is an entry too. An issue never edited has no entries, so its
 * one entry is made here. No entry is left out: one without its text keeps its
 * place, so that nobody takes the edits around it for neighbours.
 */
export async function fetchBodyHistory(client: GitHubClient, ref: TicketRef): Promise<BodyHistory> {
  const answer = bodyHistorySchema.safeParse(await query<unknown>(client, ref, BODY_HISTORY_QUERY, { ...githubParts(ref) }));
  if (!answer.success) throw unexpectedShape("body history", formatTicketRef(ref));
  const { viewer, repository } = answer.data;
  const issue = repository?.issue;
  if (issue === null || issue === undefined) throw new TicketNotFoundError(ref);
  const nodes = issue.userContentEdits?.nodes ?? [];
  const neverEdited = issue.lastEditedAt === null && nodes.length === 0;
  const edits = neverEdited ? [{ body: issue.body, at: issue.createdAt, ...byActor(issue.author) }] : nodes.map(toBodyEdit);
  return { body: issue.body, viewer: viewer.login, edits };
}

function toBodyEdit(node: z.infer<typeof bodyEditSchema> | null): BodyEdit {
  if (node === null) return {};
  const { editedAt, deletedAt, diff, editor } = node;
  return { at: editedAt, ...byActor(editor), ...(deletedAt === null && diff !== null ? { body: diff } : {}) };
}

/** Nobody for a deleted account. */
function byActor(actor: z.infer<typeof actorSchema>): { editor?: BodyEditor } {
  return actor === null ? {} : { editor: { login: actor.login, isUser: actor.__typename === "User" } };
}

/** How many of an issue's newest comments are searched for a result. */
const RESULT_COMMENTS = 100;

/**
 * One request: the owner's login and the issue's newest comments, oldest
 * first, so the result is the last one that matches.
 */
export const RESULT_COMMENT_QUERY = `
query KlyroResultComment($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      comments(last: ${RESULT_COMMENTS}) {
        nodes { databaseId url body author { login } lastEditedAt editor { login } userContentEdits(first: 1) { nodes { editor { login } } } }
      }
    }
  }
}`;

/**
 * The ticket's result: its newest comment whose first line is exactly
 * RESULT_MARKER and whose author is the signed-in login (the owner). A
 * comment by any other login is ignored, and so is a result older than the
 * newest RESULT_COMMENTS comments. Undefined when there is none, and when
 * someone other than the owner last edited the newest one (as for a brief,
 * lastBodyEditor): an older result does not stand in for it.
 */
export async function fetchResultComment(client: GitHubClient, ref: TicketRef): Promise<ResultComment | undefined> {
  const data = await query<{
    viewer: { login: string };
    repository: {
      issue: {
        comments: {
          nodes: Array<
            | ({ databaseId: number | null; url: string; body: string } & Parameters<typeof lastBodyEditor>[0])
            | null
          > | null;
        } | null;
      } | null;
    } | null;
  }>(client, ref, RESULT_COMMENT_QUERY, { ...githubParts(ref) });
  const issue = data.repository?.issue;
  if (issue === null || issue === undefined) throw new TicketNotFoundError(ref);
  const owner = data.viewer.login.toLowerCase();
  const nodes = issue.comments?.nodes ?? [];
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (node === null || node === undefined || node.databaseId === null) continue;
    if (owner === "" || node.author?.login.toLowerCase() !== owner) continue;
    if (node.body.split(/\r?\n/)[0] !== RESULT_MARKER) continue;
    if (lastBodyEditor(node)?.toLowerCase() !== owner) return undefined;
    return { id: node.databaseId, url: node.url, body: node.body };
  }
  return undefined;
}

export function lastBodyEditor(issue: {
  author: { login: string } | null;
  lastEditedAt: string | null;
  editor: { login: string } | null;
  userContentEdits: { nodes: Array<{ editor: { login: string } | null } | null> | null } | null;
}): string | undefined {
  if (issue.lastEditedAt === null) return issue.author?.login;
  const editor = issue.editor?.login;
  const newest = issue.userContentEdits?.nodes?.[0]?.editor?.login;
  if (editor === undefined || newest === undefined || editor.toLowerCase() !== newest.toLowerCase()) return undefined;
  return editor;
}

/**
 * Opens an issue in `repo` as a new ticket (`klyro:new`) and makes it a
 * sub-issue of the track. When linking fails the issue stays open, and the
 * error names it so the owner can link or close it.
 */
export async function createTicket(client: GitHubClient, track: TicketRef, repo: { owner: string; repo: string }, title: string, body: string): Promise<TicketRef> {
  await ensureKlyroLabels(client, repo.owner, repo.repo);
  const { data } = await client.rest.issues.create({ owner: repo.owner, repo: repo.repo, title, body, labels: [statusLabel("new")] });
  const ref = ticketFromParts({ owner: repo.owner, repo: repo.repo, number: data.number });
  try {
    await client.rest.issues.addSubIssue({ ...issueParams(track), sub_issue_id: Number(data.id) });
  } catch (error) {
    throw new Error(`opened ${formatTicketRef(ref)} but could not add it to ${formatTicketRef(track)} (${(error as Error).message}); add it as a sub-issue by hand, or close it`, { cause: error });
  }
  return ref;
}

export interface ListedIssue {
  readonly number: number;
  readonly title: string;
  /** Undefined for a deleted account. */
  readonly author?: string;
  readonly body: string;
  readonly createdAt: string;
  readonly url: string;
}

/**
 * The repo's open issues `creator` opened, updated since `since`, pull
 * requests left out. A list, not search: GitHub's search index lags behind a
 * create.
 */
export async function listOpenIssuesBy(client: GitHubClient, repo: { owner: string; repo: string }, creator: string, since: string): Promise<ListedIssue[]> {
  const items = await client.paginate(client.rest.issues.listForRepo, { owner: repo.owner, repo: repo.repo, creator, state: "open", since, per_page: 100 });
  return items
    .filter((item) => item.pull_request === undefined || item.pull_request === null)
    .map((item) => ({
      number: item.number,
      title: item.title,
      ...(item.user ? { author: item.user.login } : {}),
      body: item.body ?? "",
      createdAt: item.created_at,
      url: item.html_url,
    }));
}

/** Opens an issue as a new ticket (`klyro:new`), without linking it to a track. */
export async function createNewIssue(client: GitHubClient, repo: { owner: string; repo: string }, title: string, body: string): Promise<{ ref: TicketRef; url: string }> {
  await ensureKlyroLabels(client, repo.owner, repo.repo);
  const { ref, url } = await createIssueOnce(client, { ...repo, title, body, labels: [statusLabel("new")] });
  return { ref, url };
}

/**
 * Opens an issue with no parent and no label, or with `triage` the triage's
 * label. A label that cannot be found or created does not stop the issue. What
 * is said of the label follows GitHub's answer: it leaves out the labels of a
 * sign-in that cannot push to the repo, without an error.
 */
export async function createFollowUpIssue(client: GitHubClient, repo: { owner: string; repo: string }, title: string, body: string, options: FollowUpOptions = {}): Promise<OpenedFollowUp> {
  if (options.triage !== true) {
    const { ref, url } = await createIssueOnce(client, { ...repo, title, body });
    return { ref, url };
  }
  let label: string | undefined;
  let why = "GitHub opened the issue without it; your sign-in may not be allowed to push to the repository";
  try {
    label = await labelOf(client, repo, TRIAGE_SPEC);
  } catch (error) {
    why = error instanceof Error ? error.message : String(error);
  }
  const { ref, url, labels } = await createIssueOnce(client, { ...repo, title, body, ...(label !== undefined ? { labels: [label] } : {}) });
  return { ref, url, triage: hasLabel(labels, TRIAGE_SPEC) ? { marked: true } : { marked: false, why } };
}

/** Opens an issue labelled as a track, with no status and no parent. */
export async function createTrackIssue(client: GitHubClient, repo: { owner: string; repo: string }, title: string, body: string): Promise<{ ref: TicketRef; url: string }> {
  await ensureKlyroLabels(client, repo.owner, repo.repo);
  const { ref, url } = await createIssueOnce(client, { ...repo, title, body, labels: [TRACK_LABEL] });
  return { ref, url };
}

/**
 * Opens an issue with one request, sent without the client's retries. Only a
 * 4xx says GitHub refused it; the client gives a lost connection the status 500.
 * `labels` are those of its answer.
 */
async function createIssueOnce(client: GitHubClient, issue: { owner: string; repo: string; title: string; body: string; labels?: string[] }): Promise<{ ref: TicketRef; url: string; labels: string[] }> {
  let made: { number?: unknown; html_url?: unknown; labels?: unknown } | undefined;
  try {
    made = (await client.rest.issues.create({ ...issue, request: { retries: 0 } })).data;
  } catch (error) {
    const { status, message } = error as { status?: number; message?: string };
    if (error instanceof NotSentError || (status !== undefined && status >= 400 && status < 500)) throw error;
    throw new TicketWriteUnconfirmedError(message ?? "no answer", { cause: error });
  }
  const { number, html_url: url } = made ?? {};
  if (!Number.isSafeInteger(number) || typeof url !== "string" || url === "") throw new TicketWriteUnconfirmedError("the answer was cut short");
  return { ref: ticketFromParts({ owner: issue.owner, repo: issue.repo, number: number as number }), url, labels: restLabelNames(made?.labels) };
}

/** Makes an issue a sub-issue of the track. The REST `id` it needs is not the issue number, so it is read first. */
export async function linkSubIssue(client: GitHubClient, track: TicketRef, issue: TicketRef): Promise<void> {
  const { data } = await client.rest.issues.get({ ...issueParams(issue) });
  await client.rest.issues.addSubIssue({ ...issueParams(track), sub_issue_id: Number(data.id) });
}

/** The REST ids of every issue that blocks `ref`, those past the 25 that `fetchTicket` reads too. */
async function blockerIds(client: GitHubClient, ref: TicketRef): Promise<Set<number>> {
  const blockers = await client.paginate(client.rest.issues.listDependenciesBlockedBy, { ...issueParams(ref), per_page: 100 });
  return new Set(blockers.map((blocker) => Number(blocker.id)));
}

/**
 * Makes one issue block another; false when it already does. GitHub does not
 * document what a repeated link answers, so the links are read before the
 * write, and again when it fails. The write is sent without the client's retries.
 */
export async function addIssueBlocker(client: GitHubClient, ticket: TicketRef, blocker: TicketRef): Promise<boolean> {
  const ticketId = Number((await getIssue(client, ticket)).id);
  const blockerId = Number((await getIssue(client, blocker)).id);
  if (ticketId === blockerId) throw blocksItself(ticket);
  const linked = async () => (await blockerIds(client, ticket)).has(blockerId);
  if (await linked()) return false;
  if ((await blockerIds(client, blocker)).has(ticketId)) throw blockedTheOtherWay(ticket, blocker);
  await writeLink(() => client.rest.issues.addBlockedByDependency({ ...issueParams(ticket), issue_id: blockerId, request: { retries: 0 } }), linked);
  return true;
}

export async function updateIssueBody(client: GitHubClient, ref: TicketRef, body: string): Promise<void> {
  await client.rest.issues.update({ ...issueParams(ref), body });
}

/** Posts a comment on an issue and returns its id and link. */
export async function commentOnIssue(client: GitHubClient, ref: TicketRef, body: string): Promise<{ id: number; url: string }> {
  const { data } = await client.rest.issues.createComment({ ...issueParams(ref), body });
  return { id: Number(data.id), url: data.html_url };
}

/** Closes a ticket as completed, for a PR that merged without closing it. */
export async function closeIssue(client: GitHubClient, ref: TicketRef): Promise<void> {
  const { owner, repo, number } = githubParts(ref);
  await client.rest.issues.update({
    owner,
    repo,
    issue_number: number,
    state: "closed",
    state_reason: "completed",
  });
}
