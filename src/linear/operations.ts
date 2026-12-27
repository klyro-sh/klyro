/** Every GraphQL operation Klyro sends to Linear, each with the variables it takes and the shape of its answer. */
import { z } from "zod";
import { UUID } from "../patterns.js";
import { type LinearOperation, pageOf } from "./client.js";

const nonEmpty = z.string().min(1);
const withId = z.object({ id: nonEmpty });
const withName = withId.extend({ name: nonEmpty });
const issueSchema = withId.extend({
  identifier: nonEmpty,
  title: z.string(),
  state: z.object({ name: nonEmpty }),
  team: withId,
  parent: z.object({ identifier: nonEmpty }).nullable(),
  updatedAt: z.iso.datetime(),
});
const relationSchema = z.object({
  type: nonEmpty,
  issue: z.object({ identifier: nonEmpty, state: z.object({ type: nonEmpty }) }),
});
const ticketIssueSchema = issueSchema.extend({ labels: pageOf(withName), inverseRelations: pageOf(relationSchema) });
const issueDetailSchema = ticketIssueSchema.extend({
  description: z.string().nullable(),
  creator: withId.nullable(),
  documentContent: withId.extend({ updatedAt: z.iso.datetime() }).nullable(),
  history: pageOf(z.object({ descriptionUpdatedBy: z.array(withId).nullable() })),
});
const commentSchema = withId.extend({
  url: z.url(),
  body: z.string(),
  createdAt: z.iso.datetime(),
  editedAt: z.iso.datetime().nullable(),
  user: withId.nullable(),
});
/** A comment with its author's name: a bot's, a workspace user's or that of someone outside, such as in a synced Slack thread. */
const conversationCommentSchema = withId.extend({
  url: z.string(),
  body: z.string(),
  createdAt: z.iso.datetime(),
  user: z.object({ displayName: z.string() }).nullable(),
  botActor: z.object({ name: z.string().nullable() }).nullable(),
  externalUser: z.object({ displayName: z.string() }).nullable(),
});

const viewerSchema = z.object({ organization: z.object({ urlKey: z.string() }) });
/** An issue as the reads of its attachments name it. */
const issueNameSchema = z.object({ identifier: z.string(), team: z.object({ id: z.string() }) });
const attachmentSchema = z.object({ url: z.string(), sourceType: z.string().nullable() });

/** An issue with the fields every answer about one holds. */
export type LinearIssue = z.infer<typeof issueSchema>;
/** An issue with what its ticket's status and blockers are read from. */
export type LinearTicketIssue = z.infer<typeof ticketIssueSchema>;
/** An issue with its brief and who wrote it. */
export type LinearIssueDetail = z.infer<typeof issueDetailSchema>;

/** A comment with its author, as the read of a whole conversation gives it. */
export type LinearConversationComment = z.infer<typeof conversationCommentSchema>;

/** What an update may change on an issue. */
export interface IssueChange {
  stateId?: string;
  parentId?: string;
  description?: string;
  addedLabelIds?: string[];
  removedLabelIds?: string[];
}

interface ById {
  readonly id: string;
}
interface PageById extends ById {
  readonly after: string | null;
}
interface Input<Fields> {
  readonly input: Fields;
}

/** The most labels read of one issue. */
export const ISSUE_LABELS_PAGE = 50;
/** The most labels read of the team. */
export const TEAM_LABELS_PAGE = 250;

const PAGE_INFO = "pageInfo { hasNextPage endCursor }";
const ISSUE_FIELDS = "id identifier title updatedAt state { name } parent { identifier } team { id }";
const TICKET_FIELDS = `${ISSUE_FIELDS}
  labels(first: ${ISSUE_LABELS_PAGE}) { nodes { id name } ${PAGE_INFO} }
  inverseRelations(first: 25) { nodes { type issue { identifier state { type } } } ${PAGE_INFO} }`;
const DETAIL_FIELDS = `${TICKET_FIELDS}
  description creator { id } documentContent { id updatedAt }
  history(first: 50) { nodes { descriptionUpdatedBy { id } } ${PAGE_INFO} }`;

/** An operation that takes the variables `V`; the answer's type comes from its schema. */
const operation = <V>() => <T>(schema: z.ZodType<T>, query: string): LinearOperation<T, V> => ({ query, schema });

export const operations = {
  viewer: operation<Record<string, never>>()(z.object({ viewer: withId }), "query Owner { viewer { id } }"),
  children: operation<PageById>()(
    z.object({ issue: z.object({ children: pageOf(ticketIssueSchema.extend({ subIssueSortOrder: z.number() })) }) }),
    `query Children($id: String!, $after: String) {
      issue(id: $id) { children(first: 25, after: $after) { nodes { ${TICKET_FIELDS} subIssueSortOrder } ${PAGE_INFO} } }
    }`,
  ),
  labels: operation<ById>()(
    z.object({ team: z.object({ labels: pageOf(withName) }) }),
    `query Labels($id: String!) { team(id: $id) { labels(first: ${TEAM_LABELS_PAGE}) { nodes { id name } ${PAGE_INFO} } } }`,
  ),
  createLabel: operation<Input<{ teamId: string; name: string; color: string }>>()(
    z.object({ issueLabelCreate: z.object({ success: z.literal(true), issueLabel: withId }) }),
    "mutation Label($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id } } }",
  ),
  createIssue: operation<Input<{ teamId: string; stateId?: string; title: string; description: string; parentId?: string; labelIds?: string[] }>>()(
    z.object({ issueCreate: z.object({ success: z.literal(true), issue: issueSchema }) }),
    `mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
  ),
  /** What this issue does to others: it blocks them, or is a duplicate of them. */
  relationsFrom: operation<PageById>()(
    z.object({ issue: z.object({ relations: pageOf(z.object({ type: nonEmpty, relatedIssue: withId })) }) }),
    `query RelationsFrom($id: String!, $after: String) {
      issue(id: $id) { relations(first: 50, after: $after) { nodes { type relatedIssue { id } } ${PAGE_INFO} } }
    }`,
  ),
  /** What others do to this issue: they block it, or are duplicates of it. */
  relationsTo: operation<PageById>()(
    z.object({ issue: z.object({ inverseRelations: pageOf(z.object({ type: nonEmpty, issue: withId })) }) }),
    `query RelationsTo($id: String!, $after: String) {
      issue(id: $id) { inverseRelations(first: 50, after: $after) { nodes { type issue { id } } ${PAGE_INFO} } }
    }`,
  ),
  /** With the type `blocks`, `issueId` blocks `relatedIssueId`. Linear replaces a conflicting relation between the two. */
  createRelation: operation<Input<{ type: "blocks"; issueId: string; relatedIssueId: string }>>()(
    z.object({ issueRelationCreate: z.object({ success: z.literal(true) }) }),
    "mutation Relate($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }",
  ),
  createComment: operation<Input<{ issueId: string; body: string }>>()(
    z.object({ commentCreate: z.object({ success: z.literal(true), comment: withId.extend({ url: z.url() }) }) }),
    "mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url } } }",
  ),
  comments: operation<PageById>()(
    z.object({ issue: z.object({ comments: pageOf(commentSchema) }) }),
    `query Results($id: String!, $after: String) {
      issue(id: $id) { comments(first: 50, after: $after) { nodes { id url body createdAt editedAt user { id } } ${PAGE_INFO} } }
    }`,
  ),
  /** Newest first, as Linear lists them. */
  conversation: operation<PageById>()(
    z.object({ issue: z.object({ comments: pageOf(conversationCommentSchema) }) }),
    `query Conversation($id: String!, $after: String) {
      issue(id: $id) {
        comments(first: 50, after: $after) {
          nodes { id url body createdAt user { displayName } botActor { name } externalUser { displayName } } ${PAGE_INFO}
        }
      }
    }`,
  ),
  issuesSince: operation<{ filter: object; after: string | null }>()(
    z.object({ issues: pageOf(issueSchema.extend({ createdAt: z.iso.datetime(), description: z.string().nullable() })) }),
    `query Open($filter: IssueFilter!, $after: String) {
      issues(first: 100, filter: $filter, after: $after) { nodes { ${ISSUE_FIELDS} createdAt description } ${PAGE_INFO} }
    }`,
  ),
  detail: operation<ById>()(
    z.object({ issue: issueDetailSchema.nullable() }),
    `query Detail($id: String!) { issue(id: $id) { ${DETAIL_FIELDS} } }`,
  ),
  states: operation<ById>()(
    z.object({ team: z.object({ states: z.object({ nodes: z.array(withName) }) }) }),
    "query States($id: String!) { team(id: $id) { states(first: 50) { nodes { id name } } } }",
  ),
  attachments: operation<PageById>()(
    z.object({ viewer: viewerSchema, issue: issueNameSchema.extend({ attachments: pageOf(attachmentSchema) }) }),
    `query KlyroAttachments($id: String!, $after: String) {
      viewer { organization { urlKey } }
      issue(id: $id) { identifier team { id } attachments(first: 50, after: $after) { nodes { url sourceType } ${PAGE_INFO} } }
    }`,
  ),
  attachmentIssues: operation<{ url: string }>()(
    z.object({ attachmentsForURL: pageOf(z.object({ issue: issueNameSchema })) }),
    `query KlyroAttachmentIssues($url: String!) {
      attachmentsForURL(url: $url, first: 2) { nodes { issue { identifier team { id } } } ${PAGE_INFO} }
    }`,
  ),
  workspaceTeam: operation<ById>()(
    z.object({ viewer: viewerSchema, team: z.object({ id: z.string(), key: z.string() }) }),
    "query KlyroLinearDoctor($id: String!) { viewer { organization { urlKey } } team(id: $id) { id key } }",
  ),
  /** The teams the key can read. */
  teams: operation<{ readonly after: string | null }>()(
    z.object({ viewer: viewerSchema, teams: pageOf(z.object({ id: z.string().regex(UUID), key: nonEmpty, name: z.string() })) }),
    `query KlyroTeams($after: String) {
      viewer { organization { urlKey } }
      teams(first: 100, after: $after) { nodes { id key name } ${PAGE_INFO} }
    }`,
  ),
  updateIssue: operation<ById & Input<IssueChange>>()(
    z.object({ issueUpdate: z.object({ success: z.literal(true), issue: issueDetailSchema }) }),
    `mutation Update($id: String!, $input: IssueUpdateInput!) {
      issueUpdate(id: $id, input: $input) { success issue { ${DETAIL_FIELDS} } }
    }`,
  ),
};
