/**
 * What GitHub knows about one merged pull request, read when the owner opens
 * it on the Shipped page: its changelog entry, the AI review, the checks, the
 * size, and the open issues its ticket was blocking.
 *
 * Every text here comes from GitHub, where other people can write, so it is
 * data: each part is parsed on its own, titles go through `shown` and the
 * changelog text through `safeText` with a size cap, a login only groups
 * reviews, and a file path reaches GitHub as a variable, never in a query.
 */
import { z } from "zod";
import { CHANGE_TYPES, type ChangeType, isEntryFile, MAX_CHANGE_TEXT, parseChange } from "../changelog.js";
import type { Clock } from "../clock.js";
import { changeIdentity, formatTicketRef, parseTicketRef, ticketIdentity, type ChangeRef, type TicketRef } from "../refs.js";
import { cut, safeText } from "../text.js";
import { RateLimitedError, type ReadCache } from "../tracker/tracker.js";
import type { GitHubClient } from "./codehost.js";
import { githubParts } from "./refs.js";
import { shown } from "./review-panel.js";

/** What GitHub gave about one merged pull request, its texts display-ready; a part that could not be read is left out. */
export interface ShippedGitHub {
  /** The changelog entry, or with no `type` the ticket's title, else the pull request's. */
  readonly change?: { readonly type?: ChangeType; readonly text: string };
  readonly review?: { readonly verdict: "approved" | "changes-requested"; readonly rounds: number };
  readonly checks?: "success" | "failure" | "pending";
  readonly size?: { readonly files: number; readonly added: number; readonly removed: number };
  /** Open issues the ticket was blocking; `more` counts those GitHub did not return. */
  readonly next?: { readonly items: ReadonlyArray<{ readonly ref: string; readonly title: string }>; readonly more: number };
  /** GitHub is rate limited, and parts are missing for that reason. */
  readonly limited?: true;
}

export interface ShippedReaderDeps {
  /** Signs in to GitHub on first use. */
  readonly client: () => Promise<GitHubClient>;
  readonly cache: ReadCache;
  readonly clock: Clock;
  /** How long the ticket's issue is reused; the pull request, once merged, does not change. */
  readonly issueTtlMs: number;
}

/** The largest changelog file read as an entry, in bytes. */
const MAX_ENTRY_BYTES = 8 * 1024;

/** The files of a pull request looked at for its changelog entry; GitHub returns at most 100 at once. */
const FILES_READ = 100;

const PULL_FIELDS = `
  pull: repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      title changedFiles additions deletions
      mergeCommit { oid }
      files(first: ${FILES_READ}) { nodes { path changeType } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      reviews(last: 100) { nodes { state submittedAt author { __typename login } } }
    }
  }`;
const ISSUE_FIELDS = `
  ticket: repository(owner: $ticketOwner, name: $ticketRepo) {
    issue(number: $ticketNumber) {
      title
      blocking(first: 20) { totalCount nodes { number title state repository { nameWithOwner } } }
    }
  }`;
const PULL_VARIABLES = "$owner: String!, $repo: String!, $number: Int!";
const ISSUE_VARIABLES = "$ticketOwner: String!, $ticketRepo: String!, $ticketNumber: Int!";
const PULL_QUERY = `query KlyroShippedPull(${PULL_VARIABLES}) {${PULL_FIELDS}\n}`;
const PULL_AND_ISSUE_QUERY = `query KlyroShippedPullAndTicket(${PULL_VARIABLES}, ${ISSUE_VARIABLES}) {${PULL_FIELDS}${ISSUE_FIELDS}\n}`;
const ISSUE_QUERY = `query KlyroShippedTicket(${ISSUE_VARIABLES}) {${ISSUE_FIELDS}\n}`;
const ENTRY_QUERY = `query KlyroShippedEntry($owner: String!, $repo: String!, $expression: String!) {
  repository(owner: $owner, name: $repo) { object(expression: $expression) { __typename ... on Blob { byteSize text } } }
}`;

const count = z.number().int().nonnegative();
const reviewSchema = z.object({ verdict: z.enum(["approved", "changes-requested"]), rounds: count });
const checksSchema = z.enum(["success", "failure", "pending"]);
const sizeSchema = z.object({ files: count, added: count, removed: count });

/** A pull request's changelog entry: read, "none" when it has none that reads as one, or "unseen" when it may be past the files read. */
const entrySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("entry"), type: z.enum(CHANGE_TYPES), text: z.string() }),
  z.object({ kind: z.literal("none") }),
  z.object({ kind: z.literal("unseen") }),
]);
/** The entry as one read gave it; "unread" is one that could not be read, which the read cache's schema refuses. */
type EntryRead = z.infer<typeof entrySchema> | { readonly kind: "unread" };

/** A complete read of a merged pull request, as the read cache keeps it; its texts are display-ready. */
const keptPullSchema = z.object({
  title: z.string(),
  entry: entrySchema,
  review: reviewSchema.optional(),
  checks: checksSchema.optional(),
  size: sizeSchema,
});
type KeptPull = z.infer<typeof keptPullSchema>;
/** What one read gave of a pull request; an absent part could not be read. */
type PullParts = { [K in Exclude<keyof KeptPull, "entry">]?: KeptPull[K] | undefined } & { readonly entry: EntryRead };

/** A ticket's issue as the read cache keeps it, with its own read time; without a title and `next`, GitHub has no such issue. */
const keptIssueSchema = z.object({
  at: z.number(),
  title: z.string().optional(),
  next: z.object({ items: z.array(z.object({ ref: z.string(), title: z.string() })), more: count }).optional(),
});
type KeptIssue = z.infer<typeof keptIssueSchema>;

const objectSchema = z.record(z.string(), z.unknown());
const filesSchema = z.object({ nodes: z.array(z.object({ path: z.string(), changeType: z.string() }).nullable()) });
const mergeCommitSchema = z.object({ oid: z.string().regex(/^[0-9a-f]{40,64}$/) }).nullable();
const commitsSchema = z.object({
  nodes: z.array(
    z.object({
      commit: z.object({
        statusCheckRollup: z.object({ state: z.enum(["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"]) }).nullable(),
      }),
    }),
  ),
});
const reviewsSchema = z.object({
  nodes: z.array(
    z.object({ state: z.string(), submittedAt: z.string().nullable(), author: z.object({ __typename: z.string(), login: z.string() }).nullable() }).nullable(),
  ),
});
const blockingSchema = z.object({
  totalCount: count,
  nodes: z.array(z.object({ number: z.number().int(), title: z.string(), state: z.string(), repository: z.object({ nameWithOwner: z.string() }) }).nullable()),
});
const blobSchema = z.object({ __typename: z.literal("Blob"), byteSize: count, text: z.string().nullable() });
const CHECKS = { SUCCESS: "success", FAILURE: "failure", ERROR: "failure", PENDING: "pending", EXPECTED: "pending" } as const;

const gqlErrorSchema = z.object({ type: z.string().optional().catch(undefined), path: z.array(z.union([z.string(), z.number()])).optional().catch(undefined) }).catch({});
type GqlError = z.infer<typeof gqlErrorSchema>;

/** A ticket's issue as one request gave it; `complete` is false when a part could not be read, so it is not kept. */
interface IssueRead {
  readonly issue: KeptIssue;
  readonly complete: boolean;
}

/** What one read gave: `whole` when every part was read, so it may be kept, else the `failure` that stopped it, if one did. */
interface Got<T> {
  readonly whole?: T | undefined;
  readonly failure?: unknown;
}

/** Thrown inside a cache read so an answer with parts missing is not kept. */
class IncompleteRead extends Error {}

/**
 * One GraphQL request. When GitHub answers errors with partial data, both come
 * back; a rate limit and any other failure are thrown, so the read cache sees
 * the error and pauses.
 */
async function ask(client: GitHubClient, query: string, variables: Record<string, string | number>): Promise<{ data: Record<string, unknown>; errors: GqlError[] }> {
  try {
    return { data: objectSchema.catch({}).parse(await client.graphql<unknown>(query, variables)), errors: [] };
  } catch (error) {
    const partial = z.object({ data: objectSchema, errors: z.array(gqlErrorSchema).min(1) }).safeParse(error);
    if (!partial.success || partial.data.errors.some((e) => e.type === "RATE_LIMITED")) throw error;
    return partial.data;
  }
}

/** The object `name` holds inside the repository answered as `alias`, or undefined. */
function inRepository(data: Record<string, unknown>, alias: string, name: string): Record<string, unknown> | undefined {
  return objectSchema.safeParse(objectSchema.safeParse(data[alias]).data?.[name]).data;
}

/** The newest reviewing bot's rounds and its newest verdict that stands; undefined when there is none. */
function reviewOf(nodes: z.infer<typeof reviewsSchema>["nodes"]): z.infer<typeof reviewSchema> | undefined {
  const rounds = nodes
    .flatMap((r) => (r?.author?.__typename === "Bot" && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state) ? [{ state: r.state, at: r.submittedAt ?? "", login: r.author.login.toLowerCase() }] : []))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const own = rounds.filter((r) => r.login === rounds.at(-1)?.login);
  const standing = own.findLast((r) => r.state !== "DISMISSED");
  return standing === undefined ? undefined : { verdict: standing.state === "APPROVED" ? "approved" : "changes-requested", rounds: own.length };
}

/**
 * The pull request's parts, each parsed on its own. `entryAt` names its
 * changelog file at the merge commit, still to be read. `complete` is false
 * when a part was missing or had an unexpected shape.
 */
function pullOf(data: Record<string, unknown>, errors: readonly GqlError[]): { parts: PullParts; entryAt?: string; complete: boolean } {
  let complete = !errors.some((e) => e.path?.[0] !== "ticket");
  const raw = inRepository(data, "pull", "pullRequest");
  if (raw === undefined) return { parts: { entry: { kind: "unread" } }, complete: false };
  const part = <T>(schema: z.ZodType<T>, value: unknown): T | undefined => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) complete = false;
    return parsed.data;
  };
  const title = part(z.string(), raw["title"]);
  const size = part(sizeSchema, { files: raw["changedFiles"], added: raw["additions"], removed: raw["deletions"] });
  const reviews = part(reviewsSchema, raw["reviews"]);
  const rollup = part(commitsSchema, raw["commits"])?.nodes.at(-1)?.commit.statusCheckRollup;
  const merge = part(mergeCommitSchema, raw["mergeCommit"]);
  const files = part(filesSchema, raw["files"]);
  const file = files?.nodes.find((f) => f?.changeType === "ADDED" && isEntryFile(f.path))?.path;
  if (file !== undefined && !merge) complete = false;
  const parts: PullParts = {
    title: title === undefined ? undefined : shown(title),
    entry: files === undefined || file !== undefined ? { kind: "unread" } : withoutEntry(files.nodes.length, raw["changedFiles"]),
    review: reviews === undefined ? undefined : reviewOf(reviews.nodes),
    checks: rollup ? CHECKS[rollup.state] : undefined,
    size,
  };
  return { parts, ...(file !== undefined && merge ? { entryAt: `${merge.oid}:${file}` } : {}), complete };
}

/** The entry of a pull request with none among the `seen` files. With files left unread, that does not prove there is none; another read would see the same files. */
function withoutEntry(seen: number, changedFiles: unknown): EntryRead {
  return { kind: seen < FILES_READ || changedFiles === FILES_READ ? "none" : "unseen" };
}

/** What the details show as the change: the entry, or `title` when there is none. One that is unread or unseen is not told by a title: that would hide it. */
function changeText(entry: EntryRead, title: string | undefined): ShippedGitHub["change"] {
  if (entry.kind === "entry") return { type: entry.type, text: entry.text };
  return entry.kind === "none" && title !== undefined ? { text: title } : undefined;
}

/** The changelog entry at `expression`; a file that does not read as one is no entry. */
async function readEntry(client: GitHubClient, pr: ChangeRef, expression: string): Promise<EntryRead> {
  const { owner, repo } = githubParts(pr);
  const { data, errors } = await ask(client, ENTRY_QUERY, { owner, repo, expression });
  const blob = blobSchema.safeParse(inRepository(data, "repository", "object"));
  if (errors.length > 0 || !blob.success) return { kind: "unread" };
  const { byteSize, text } = blob.data;
  if (text === null || byteSize > MAX_ENTRY_BYTES || Buffer.byteLength(text) > MAX_ENTRY_BYTES) return { kind: "none" };
  try {
    const change = parseChange(text);
    return { kind: "entry", type: change.type, text: cut(safeText(change.text), MAX_CHANGE_TEXT) };
  } catch {
    return { kind: "none" };
  }
}

function issueOf(data: Record<string, unknown>, errors: readonly GqlError[], at: number): IssueRead {
  const own = errors.filter((e) => e.path?.[0] !== "pull");
  const raw = inRepository(data, "ticket", "issue");
  if (raw === undefined) {
    // The repository or the issue itself is gone, not something the issue names.
    const missing = own.length > 0 && own.every((e) => e.type === "NOT_FOUND" && e.path?.[0] === "ticket" && e.path.length <= 2);
    return { issue: { at }, complete: missing };
  }
  const title = z.string().safeParse(raw["title"]);
  const next = nextOf(raw["blocking"]);
  return {
    issue: { at, ...(title.success ? { title: shown(title.data) } : {}), ...(next !== undefined ? { next } : {}) },
    complete: own.length === 0 && title.success && next !== undefined,
  };
}

/** The issue just read, else the kept one; the kept title still stands in for one this read lost. */
function withKeptTitle(read: IssueRead | undefined, kept: KeptIssue | undefined): KeptIssue | undefined {
  if (read === undefined) return kept;
  const lost = !read.complete && read.issue.title === undefined && kept?.title !== undefined;
  return lost ? { ...read.issue, title: kept.title } : read.issue;
}

/** The open issues in `blocking`, and how many GitHub counts beyond those it returned; undefined for an unexpected shape. */
function nextOf(blocking: unknown): KeptIssue["next"] {
  const parsed = blockingSchema.safeParse(blocking);
  if (!parsed.success) return undefined;
  const { nodes, totalCount } = parsed.data;
  try {
    const items = nodes.flatMap((n) => (n?.state === "OPEN" ? [{ ref: formatTicketRef(parseTicketRef(`${n.repository.nameWithOwner}#${n.number}`)), title: shown(n.title) }] : []));
    return { items, more: Math.max(0, totalCount - nodes.length) };
  } catch {
    return undefined;
  }
}

/**
 * Reads shipped items, at most two GraphQL requests each. A complete read of a
 * pull request is kept for good, its ticket's issue for `issueTtlMs`, both in
 * the read cache. Requests for one item at the same time share one read.
 */
export class ShippedReader {
  private readonly reading = new Map<string, Promise<ShippedGitHub>>();

  constructor(private readonly deps: ShippedReaderDeps) {}

  /** Reads `pr` and, when GitHub holds `ticket`, its issue; a ticket of another tracker has none to read. */
  read(pr: ChangeRef, shippedFor: TicketRef | undefined): Promise<ShippedGitHub> {
    const ticket = shippedFor?.provider === "github" ? shippedFor : undefined;
    const key = `${changeIdentity(pr)} ${ticket === undefined ? "" : ticketIdentity(ticket)}`;
    const running = this.reading.get(key);
    if (running !== undefined) return running;
    const started = this.readItem(pr, ticket).finally(() => this.reading.delete(key));
    this.reading.set(key, started);
    return started;
  }

  private async readItem(pr: ChangeRef, ticket: TicketRef | undefined): Promise<ShippedGitHub> {
    const pullKey = `shipped-pull:${changeIdentity(pr)}`;
    const issueKey = ticket === undefined ? undefined : `shipped-ticket:${ticketIdentity(ticket)}`;
    const kept = await this.peek(pullKey, keptPullSchema);
    const keptIssue = issueKey === undefined ? undefined : await this.peek(issueKey, keptIssueSchema);
    /** The ticket whose issue this read asks for: none while the kept one is current. */
    const due = keptIssue !== undefined && this.current(keptIssue) ? undefined : ticket;

    const pullRead = kept === undefined ? await this.search(pullKey, keptPullSchema, () => this.readPull(pr, due)) : undefined;
    const issueRead = kept !== undefined && due !== undefined && issueKey !== undefined ? await this.search(issueKey, keptIssueSchema, () => this.readIssue(due)) : undefined;
    const limited = pullRead?.limited === true || issueRead?.limited === true;
    const pull: PullParts | undefined = kept ?? pullRead?.value ?? pullRead?.got?.pull;
    const taken = pullRead?.got?.issue;
    // Kept under its own key, since it changes and the pull request does not.
    if (issueKey !== undefined && taken?.complete === true && !limited) await this.deps.cache.put(issueKey, taken.issue);
    const issue = issueRead?.value ?? withKeptTitle(taken ?? issueRead?.got?.issue, keptIssue);

    const change = changeText(pull?.entry ?? { kind: "unread" }, issue?.title ?? pull?.title);
    const next = issue !== undefined && this.current(issue) ? issue.next : undefined;
    return {
      ...(change !== undefined ? { change } : {}),
      ...(pull?.review !== undefined ? { review: pull.review } : {}),
      ...(pull?.checks !== undefined ? { checks: pull.checks } : {}),
      ...(pull?.size !== undefined ? { size: pull.size } : {}),
      ...(next !== undefined ? { next } : {}),
      ...(limited ? { limited: true as const } : {}),
    };
  }

  /** The kept value under `key`; undefined when there is none, or it is not of this shape and is read again. */
  private async peek<T>(key: string, schema: z.ZodType<T>): Promise<T | undefined> {
    return schema.safeParse(await this.deps.cache.peek<unknown>(key)).data;
  }

  /** The first request, for the pull request and the issue that is `due`, then the second for the changelog entry when there is one. */
  private async readPull(pr: ChangeRef, due: TicketRef | undefined): Promise<Got<KeptPull> & { readonly pull: PullParts; readonly issue?: IssueRead }> {
    const client = await this.deps.client();
    const { data, errors } = await ask(client, due === undefined ? PULL_QUERY : PULL_AND_ISSUE_QUERY, { ...githubParts(pr), ...(due === undefined ? {} : issueVariables(due)) });
    const issue = due === undefined ? {} : { issue: issueOf(data, errors, this.deps.clock.now()) };
    const { parts, entryAt, complete } = pullOf(data, errors);
    let pull = parts;
    if (entryAt !== undefined) {
      try {
        pull = { ...parts, entry: await readEntry(client, pr, entryAt) };
      } catch (failure) {
        return { pull: parts, ...issue, failure };
      }
    }
    return { pull, ...issue, whole: complete ? keptPullSchema.safeParse(pull).data : undefined };
  }

  /** The one request for a ticket's issue, when its pull request is kept. */
  private async readIssue(ticket: TicketRef): Promise<Got<KeptIssue> & { readonly issue: IssueRead }> {
    const { data, errors } = await ask(await this.deps.client(), ISSUE_QUERY, issueVariables(ticket));
    const issue = issueOf(data, errors, this.deps.clock.now());
    return { issue, whole: issue.complete ? issue.issue : undefined };
  }

  /**
   * One read through the cache, which keeps only a `whole` value. Never
   * rejects: `value` is what the cache holds now, `got` what the requests gave
   * even when it was not whole, and `limited` says GitHub is rate limited.
   */
  private async search<T, G extends Got<T>>(key: string, schema: z.ZodType<T>, read: () => Promise<G>): Promise<{ value?: T | undefined; got?: G; limited: boolean }> {
    const seen: { got?: G } = {};
    try {
      const result = await this.deps.cache.search<unknown>(key, async () => {
        const got = await read();
        seen.got = got;
        // The cache keeps whatever is returned here, and pauses when it is thrown a rate limit.
        if (got.whole === undefined) throw got.failure ?? new IncompleteRead();
        return got.whole;
      });
      return { ...seen, value: schema.safeParse(result.value).data, limited: !result.fresh };
    } catch (error) {
      return { ...seen, limited: error instanceof RateLimitedError };
    }
  }

  private current(issue: KeptIssue): boolean {
    const age = this.deps.clock.now() - issue.at;
    return age >= 0 && age < this.deps.issueTtlMs;
  }
}

function issueVariables(ticket: TicketRef): Record<string, string | number> {
  const { owner, repo, number } = githubParts(ticket);
  return { ticketOwner: owner, ticketRepo: repo, ticketNumber: number };
}
