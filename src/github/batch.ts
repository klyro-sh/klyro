import type { Settled } from "../batch.js";
import type { TicketRef } from "../refs.js";
import { TicketNotFoundError } from "../tracker/tracker.js";
import type { GitHubClient } from "./client.js";
import { githubParts } from "./refs.js";

/**
 * How many issues one request reads. GitHub charges a query by the
 * connections it asks for, so 25 issues with a few small connections each
 * cost one point, as one issue does.
 */
export const ISSUES_PER_REQUEST = 25;

/** An issue read in a batch, and the login it was read with: the owner. */
export interface BatchedIssue<T> {
  readonly issue: T;
  readonly viewer: string;
}

/** One result per ref asked for, in order. */
export type BatchedIssues<T> = Settled<BatchedIssue<T>>;

interface GqlError {
  type?: string;
  message?: string;
  path?: Array<string | number>;
}

/** What a request that GitHub answered in part throws: the errors, with the data it could read. */
interface PartialAnswer {
  errors?: GqlError[];
  data?: BatchData | null;
}

type BatchData = Record<string, unknown> & { viewer?: { login: string } | null };

/**
 * Reads the same `fields` of many issues, ISSUES_PER_REQUEST to a request,
 * one request after another. Never rejects: each ref gets its own result, in
 * the order given, so one issue that cannot be read costs only itself. An
 * error GitHub does not tie to one issue (a rate limit, a failed request)
 * fails every issue of that request.
 */
export async function readIssues<T>(
  client: GitHubClient,
  operation: string,
  fields: string,
  refs: readonly TicketRef[],
): Promise<BatchedIssues<T>> {
  const results: BatchedIssues<T> = [];
  for (let start = 0; start < refs.length; start += ISSUES_PER_REQUEST) {
    results.push(...(await readChunk<T>(client, operation, fields, refs.slice(start, start + ISSUES_PER_REQUEST))));
  }
  return results;
}

async function readChunk<T>(client: GitHubClient, operation: string, fields: string, refs: readonly TicketRef[]): Promise<BatchedIssues<T>> {
  const variables: Record<string, string | number> = {};
  const declared: string[] = [];
  const selected: string[] = [];
  for (const [i, ref] of refs.entries()) {
    const { owner, repo, number } = githubParts(ref);
    Object.assign(variables, { [`owner${i}`]: owner, [`repo${i}`]: repo, [`number${i}`]: number });
    declared.push(`$owner${i}: String!, $repo${i}: String!, $number${i}: Int!`);
    selected.push(`  ${alias(i)}: repository(owner: $owner${i}, name: $repo${i}) { issue(number: $number${i}) { ${fields} } }`);
  }
  const text = `query ${operation}(${declared.join(", ")}) {\n  viewer { login }\n${selected.join("\n")}\n}`;

  let data: BatchData;
  let errors: GqlError[] = [];
  try {
    data = await client.graphql<BatchData>(text, variables);
  } catch (error) {
    const partial = error as PartialAnswer;
    const aliases = new Set(refs.map((_, i) => alias(i)));
    const tied = (e: GqlError) => typeof e.path?.[0] === "string" && aliases.has(e.path[0]);
    if (!Array.isArray(partial.errors) || partial.errors.length === 0 || !partial.errors.every(tied) || !partial.data) {
      return refs.map(() => ({ status: "rejected", reason: error }));
    }
    data = partial.data;
    errors = partial.errors;
  }

  return refs.map((ref, i) => {
    const own = errors.filter((e) => e.path?.[0] === alias(i));
    if (own.length > 0) return { status: "rejected", reason: own.every(isMissing) ? new TicketNotFoundError(ref) : new Error(own.map((e) => e.message ?? "unknown error").join("; ")) };
    const issue = (data[alias(i)] as { issue: T | null } | null | undefined)?.issue;
    if (issue === null || issue === undefined) return { status: "rejected", reason: new TicketNotFoundError(ref) };
    if (!data.viewer) return { status: "rejected", reason: new Error("GitHub did not say who is signed in") };
    return { status: "fulfilled", value: { issue, viewer: data.viewer.login } };
  });
}

function alias(i: number): string {
  return `t${i}`;
}

/** The repo or the issue itself is missing, not something the issue names. */
function isMissing(e: GqlError): boolean {
  return e.type === "NOT_FOUND" && (e.path?.length === 1 || (e.path?.length === 2 && e.path[1] === "issue"));
}
