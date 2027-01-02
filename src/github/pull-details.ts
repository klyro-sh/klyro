/**
 * What Klyro asks GitHub about a pull request, and the shape of the answer.
 * The schemas are the only description of it: the types are derived from them,
 * and test/pull-details.test.ts compares them with the queries.
 */
import { z } from "zod";
import { ROLLUP_CONTEXTS_FIELDS } from "./rollup.js";

/** How many of the App's suites, and latest runs per suite, are read; a run not read is not counted. */
const CHECK_SUITES_PER_HEAD = 10;
const CHECK_RUNS_PER_SUITE = 20;

/** The most reviews, and the most review threads, read of one pull request. */
export const REVIEWS_PAGE = 100;

/**
 * One pull request with its checks, reviews and threads. GitHub charges by
 * the connections a query could return, so the same fields asked for up to
 * PULLS_PER_TICKET pull requests of a ticket cost 12 points, even for a
 * ticket with none; for one pull request they cost one.
 */
export const PULL_DETAILS_QUERY = `
query KlyroPullDetails($owner: String!, $repo: String!, $number: Int!, $withChecks: Boolean!, $checksApp: Int) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number url state isDraft mergedAt headRefName headRefOid baseRefName mergeable mergeStateStatus reviewDecision
      author { login }
      repository { nameWithOwner defaultBranchRef { name } }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state ${ROLLUP_CONTEXTS_FIELDS} } status { contexts { context state description creator { login } } }
        checkSuites(first: ${CHECK_SUITES_PER_HEAD}, filterBy: {appId: $checksApp}) @include(if: $withChecks) {
          totalCount
          nodes { app { databaseId } checkRuns(first: ${CHECK_RUNS_PER_SUITE}, filterBy: {checkType: LATEST}) { totalCount nodes { databaseId name status conclusion } } }
        } } } }
      closingIssuesReferences(first: 1) { totalCount }
      latestOpinionatedReviews(first: ${REVIEWS_PAGE}, writersOnly: true) { pageInfo { hasNextPage } nodes { id submittedAt state author { __typename login } commit { oid } } }
      reviewThreads(first: ${REVIEWS_PAGE}) { pageInfo { hasNextPage } nodes { id isResolved comments(first: 1) { nodes { author { __typename login } } } } }
      timelineItems(last: 1, itemTypes: [READY_FOR_REVIEW_EVENT, REVIEW_DISMISSED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT, BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT, REOPENED_EVENT]) { nodes {
        ... on ReadyForReviewEvent { createdAt } ... on ReviewDismissedEvent { createdAt } ... on HeadRefForcePushedEvent { createdAt }
        ... on BaseRefChangedEvent { createdAt } ... on AutomaticBaseChangeSucceededEvent { createdAt } ... on ReopenedEvent { createdAt }
      } }
    }
  }
}`;

const pageInfoSchema = z.object({ hasNextPage: z.boolean() });
const appSchema = z.object({ databaseId: z.number().nullable() });
const actorSchema = z.object({ __typename: z.string(), login: z.string() });
const timeSchema = z.string().nullable();

/** The fields every read of a pull request asks for. */
const listedSchema = z.object({
  number: z.number().int().positive(),
  url: z.url(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  mergedAt: timeSchema,
  headRefName: z.string(),
  headRefOid: z.string().min(1),
  baseRefName: z.string(),
  author: z.object({ login: z.string() }).nullable(),
  repository: z.object({ nameWithOwner: z.string(), defaultBranchRef: z.object({ name: z.string() }).nullable() }),
});

/** One pull request attached to a ticket GitHub does not hold, without its checks and reviews. */
export const ASSOCIATED_PULL_QUERY = `
query KlyroAssociatedPull($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number url state isDraft mergedAt headRefName headRefOid baseRefName title body isCrossRepository
      author { login }
      repository { nameWithOwner defaultBranchRef { name } }
      closingIssuesReferences(first: 1) { totalCount }
    }
  }
}`;

/** A pull request attached to a ticket GitHub does not hold, with what says whether it closes the ticket. */
export const associatedPullSchema = listedSchema.extend({
  title: z.string(),
  body: z.string(),
  isCrossRepository: z.boolean(),
  closingIssuesReferences: z.object({ totalCount: z.number() }),
});

const checkRunContextSchema = z.object({
  __typename: z.literal("CheckRun"),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  startedAt: timeSchema,
  completedAt: timeSchema,
  checkSuite: z
    .object({
      app: appSchema.nullable(),
      workflowRun: z.object({ event: z.string(), workflow: z.object({ databaseId: z.number().nullable() }) }).nullable(),
    })
    .nullable(),
});
const statusContextSchema = z.object({ __typename: z.literal("StatusContext"), context: z.string(), state: z.string(), createdAt: timeSchema });
const rollupSchema = z.object({
  state: z.string(),
  contexts: z.object({
    pageInfo: pageInfoSchema,
    nodes: z.array(z.discriminatedUnion("__typename", [checkRunContextSchema, statusContextSchema]).nullable()),
  }),
});

const commitStatusSchema = z.object({
  context: z.string(),
  state: z.string(),
  description: z.string().nullable(),
  creator: z.object({ login: z.string() }).nullable(),
});
const checkRunSchema = z.object({
  databaseId: z.number().nullable(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
});
const checkSuiteSchema = z.object({
  app: appSchema.nullable(),
  checkRuns: z.object({ totalCount: z.number(), nodes: z.array(checkRunSchema) }),
});
const checkSuitesSchema = z.object({ totalCount: z.number(), nodes: z.array(checkSuiteSchema) });
const commitSchema = z.object({
  oid: z.string(),
  statusCheckRollup: rollupSchema.nullable(),
  status: z.object({ contexts: z.array(commitStatusSchema) }).nullable(),
  /** Asked for only with a checks App. */
  checkSuites: checkSuitesSchema.optional(),
});

const reviewSchema = z.object({
  id: z.string(),
  submittedAt: timeSchema,
  state: z.string(),
  author: actorSchema.nullable(),
  commit: z.object({ oid: z.string() }).nullable(),
});
const threadSchema = z.object({
  id: z.string(),
  isResolved: z.boolean(),
  comments: z.object({ nodes: z.array(z.object({ author: actorSchema.nullable() })) }),
});

/** The whole answer to PULL_DETAILS_QUERY. zod drops a key not named here. */
export const pullDetailsSchema = listedSchema.extend({
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  reviewDecision: z.string().nullable(),
  commits: z.object({ nodes: z.array(z.object({ commit: commitSchema })) }),
  closingIssuesReferences: z.object({ totalCount: z.number() }),
  latestOpinionatedReviews: z.object({ pageInfo: pageInfoSchema, nodes: z.array(reviewSchema) }),
  reviewThreads: z.object({ pageInfo: pageInfoSchema, nodes: z.array(threadSchema) }),
  /** The newest event that can make a pull request ready while its checks and reviews stay as old as they were. */
  timelineItems: z.object({ nodes: z.array(z.object({ createdAt: z.string().nullable().default(null) }).nullable()) }),
});

/** An open pull request of a ticket GitHub does not hold: read in full, and closing no GitHub issue. */
export const associatedDetailsSchema = pullDetailsSchema.extend({ closingIssuesReferences: z.object({ totalCount: z.literal(0) }) });

/**
 * `T` as GitHub may send it when it could not read a part: any object, list or
 * list item may be null. A plain value is as the schema says.
 */
type MaybeUnread<T> = T extends ReadonlyArray<infer Item>
  ? Array<MaybeUnread<Item> | null>
  : T extends object
    ? { [Key in keyof T]: NonNullable<T[Key]> extends object ? MaybeUnread<T[Key]> | null : T[Key] }
    : T;

/** A pull request with the fields every read asks for. */
export type GqlListed = z.infer<typeof listedSchema>;
/** An open pull request with its checks, reviews and threads, any of which GitHub may have left out. */
export type GqlPull = GqlListed & MaybeUnread<Omit<z.infer<typeof pullDetailsSchema>, keyof GqlListed>>;
export type GqlCheckSuites = MaybeUnread<z.infer<typeof checkSuitesSchema>>;
export type GqlCheckSuite = MaybeUnread<z.infer<typeof checkSuiteSchema>>;
export type GqlReview = MaybeUnread<z.infer<typeof reviewSchema>> | null;
