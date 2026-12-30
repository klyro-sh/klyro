import { join } from "node:path";
import type { Clock } from "../clock.js";
import type { TicketRef } from "../refs.js";
import type { Ticket, Track } from "../tickets/model.js";
import type { TicketStatus } from "../tickets/status.js";
import { readStatus } from "./labels.js";
import type { BodyHistory, FollowUpOptions, ListedTicket, OpenedFollowUp, ReadCache, ResultComment, SetStatusOptions, TicketBrief, TicketConversation, TicketText, TicketWithParent, Tracker } from "../tracker/tracker.js";
import { fetchViewer, type GitHubClient } from "./client.js";
import {
  addIssueBlocker,
  closeIssue,
  commentOnIssue,
  createFollowUpIssue,
  createNewIssue,
  createTicket,
  createTrackIssue,
  fetchBodyHistory,
  fetchIssueBrief,
  fetchIssueBriefs,
  fetchIssueConversation,
  fetchIssueText,
  fetchResultComment,
  fetchTicket,
  fetchTrack,
  linkSubIssue,
  listOpenIssuesBy,
  markTrack,
  setTicketStatus,
  setUrgentLabel,
  unmarkTrack,
  updateIssueBody,
} from "./issues.js";
import { ticketFromParts } from "./refs.js";
import { SearchCache } from "./search-cache.js";

export type { GitHubClient } from "./client.js";
/** Whether an Octokit error is a rate limit, and until when; the doctor reads it for its per-repo token check. */
export { rateLimitedUntil } from "./search-cache.js";

/**
 * The GitHub Issues tracker: each method calls the src/github/issues.ts
 * function of the same job with the same arguments. It is the only module in
 * src that imports issues.ts (test/tracker-boundary.test.ts checks it).
 */
export class GitHubTracker implements Tracker {
  readonly provider = "github" as const;

  constructor(private readonly client: GitHubClient) {}

  async owner(): Promise<string> {
    return (await fetchViewer(this.client)).login;
  }

  readTrack(ref: TicketRef, now: () => number): Promise<Track> {
    return fetchTrack(this.client, ref, now);
  }

  readTicket(ref: TicketRef): Promise<TicketWithParent> {
    return fetchTicket(this.client, ref);
  }

  markTrack(ref: TicketRef): Promise<void> {
    return markTrack(this.client, ref);
  }

  unmarkTrack(ref: TicketRef): Promise<void> {
    return unmarkTrack(this.client, ref);
  }

  async readText(ref: TicketRef): Promise<TicketText> {
    const { labels, ...text } = await fetchIssueText(this.client, ref);
    return { ...text, status: readStatus(labels, text.closed) };
  }

  readConversation(ref: TicketRef): Promise<TicketConversation> {
    return fetchIssueConversation(this.client, ref);
  }

  async readBrief(ref: TicketRef): Promise<TicketBrief> {
    const { labels, ...brief } = await fetchIssueBrief(this.client, ref);
    return { ...brief, status: readStatus(labels, brief.closed) };
  }

  async readBriefs(refs: readonly TicketRef[]): Promise<Array<PromiseSettledResult<TicketBrief>>> {
    return (await fetchIssueBriefs(this.client, refs)).map((r) => {
      if (r.status === "rejected") return r;
      const { labels, ...brief } = r.value;
      return { status: "fulfilled", value: { ...brief, status: readStatus(labels, brief.closed) } };
    });
  }

  readBodyHistory(ref: TicketRef): Promise<BodyHistory> {
    return fetchBodyHistory(this.client, ref);
  }

  writeBody(ref: TicketRef, body: string): Promise<void> {
    return updateIssueBody(this.client, ref, body);
  }

  setStatus(ref: TicketRef, status: TicketStatus, options?: SetStatusOptions): Promise<void> {
    return setTicketStatus(this.client, ref, status, options);
  }

  setUrgent(ticket: Pick<Ticket, "ref" | "labels">, on: boolean): Promise<void> {
    return setUrgentLabel(this.client, ticket, on);
  }

  comment(ref: TicketRef, body: string): Promise<{ id: number; url: string }> {
    return commentOnIssue(this.client, ref, body);
  }

  readResult(ref: TicketRef): Promise<ResultComment | undefined> {
    return fetchResultComment(this.client, ref);
  }

  createTicket(track: TicketRef, repo: { owner: string; repo: string }, title: string, body: string): Promise<TicketRef> {
    return createTicket(this.client, track, repo, title, body);
  }

  createUnlinked(repo: { owner: string; repo: string }, title: string, body: string): Promise<{ ref: TicketRef; url: string }> {
    return createNewIssue(this.client, repo, title, body);
  }

  createFollowUp(repo: { owner: string; repo: string }, title: string, body: string, options?: FollowUpOptions): Promise<OpenedFollowUp> {
    return createFollowUpIssue(this.client, repo, title, body, options);
  }

  createTrack(repo: { owner: string; repo: string }, title: string, body: string): Promise<{ ref: TicketRef; url: string }> {
    return createTrackIssue(this.client, repo, title, body);
  }

  async listOpenBy(repo: { owner: string; repo: string }, creator: string, since: string): Promise<ListedTicket[]> {
    const items = await listOpenIssuesBy(this.client, repo, creator, since);
    return items.map((item) => ({
      ref: ticketFromParts({ ...repo, number: item.number }),
      title: item.title,
      ...(item.author !== undefined ? { author: item.author } : {}),
      body: item.body,
      createdAt: item.createdAt,
      url: item.url,
    }));
  }

  linkTicket(track: TicketRef, ticket: TicketRef): Promise<void> {
    return linkSubIssue(this.client, track, ticket);
  }

  addBlocker(ticket: TicketRef, blocker: TicketRef): Promise<boolean> {
    return addIssueBlocker(this.client, ticket, blocker);
  }

  closeTicket(ref: TicketRef): Promise<void> {
    return closeIssue(this.client, ref);
  }
}

/**
 * GitHub's read cache: kept answers and the rate-limit pause in
 * <cacheDir>/graphql. GraphQL reads have their own rate limit, separate from
 * search's, so they keep their own pause; they need no spacing.
 */
export function githubReadCache(cacheDir: string, clock: Clock): ReadCache {
  return new SearchCache({ dir: join(cacheDir, "graphql"), clock, spacingMs: 0 });
}
