import { z } from "zod";
import type { ConversationComment, ThreadComment } from "../codehost/codehost.js";

/**
 * GitHub's comments as GraphQL gives them, and the loop that reads a list page
 * by page: what the reads of a pull request (pulls.ts) and of an issue
 * (issues.ts) share. It imports neither of them.
 */

/** How many review threads, conversation comments or reviews one page of a read takes. */
export const PER_PAGE = 100;

/** The fields of a conversation comment, as `conversationCommentSchema` checks them. */
export const CONVERSATION_COMMENT_FIELDS = "fullDatabaseId author { __typename login } createdAt url body isMinimized";

export const threadCommentSchema = z.object({
  fullDatabaseId: z.string().nullable(),
  author: z.object({ __typename: z.string(), login: z.string() }).nullable(),
  createdAt: z.string(),
  url: z.string(),
  body: z.string(),
});

export const conversationCommentSchema = threadCommentSchema.extend({ isMinimized: z.boolean() });

/** A comment's number as REST takes it. */
const COMMENT_ID = /^[1-9][0-9]{0,18}$/;

export function toComment(node: z.infer<typeof threadCommentSchema>): ThreadComment {
  return {
    id: node.fullDatabaseId !== null && COMMENT_ID.test(node.fullDatabaseId) ? node.fullDatabaseId : "",
    author: node.author?.login ?? "",
    bot: node.author?.__typename === "Bot",
    at: node.createdAt,
    url: httpsUrl(node.url),
    body: node.body,
  };
}

export const toConversationComment = (node: z.infer<typeof conversationCommentSchema>): ConversationComment => ({ ...toComment(node), hidden: node.isMinimized });

/** Other people can pick a link GitHub gives, as whoever reports a check does, so only an https one is kept. */
export function httpsUrl(url: string | null): string {
  return url?.startsWith("https://") === true ? url : "";
}

/** The error for an answer of another shape. `what` is the list, `of` the pull request or issue. */
export const unexpectedShape = (what: string, of: string) => new Error(`GitHub answered the ${what} read of ${of} in an unexpected shape; run the same command again`);

/** A list that is read page by page. */
interface PagedList<Holder, Node extends z.ZodType> {
  /** Reads the pull request or issue that holds the list, with the page of it after the cursor. */
  readonly read: (after: string | null) => Promise<Holder>;
  /** The field of the holder that is the list. */
  readonly field: keyof Holder;
  readonly node: Node;
  /** The error for a page of another shape. */
  readonly unexpected: () => Error;
}

/**
 * The holder, as the last page gives it, and every node of its list. A page
 * that fails or has another shape, a missing node included, fails the read: a
 * part must not look like the whole.
 */
export async function readEveryPage<Holder, Node extends z.ZodType>({ read, field, node, unexpected }: PagedList<Holder, Node>): Promise<{ holder: Holder; nodes: z.infer<Node>[] }> {
  const pageSchema = z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(node) });
  const nodes: z.infer<Node>[] = [];
  let after: string | null = null;
  for (;;) {
    const holder = await read(after);
    const page = pageSchema.safeParse(holder[field]);
    if (!page.success) throw unexpected();
    nodes.push(...page.data.nodes);
    const { hasNextPage, endCursor }: { hasNextPage: boolean; endCursor: string | null } = page.data.pageInfo;
    if (!hasNextPage) return { holder, nodes };
    // Without a new cursor the next read would give the same page for ever.
    if (endCursor === null || endCursor === after) throw unexpected();
    after = endCursor;
  }
}
