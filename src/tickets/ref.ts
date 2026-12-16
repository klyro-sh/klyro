import { formatGitHubRef, parseGitHubRef } from "../github/refs.js";
import { parseTicketRef, ticketRepo, type ChangeRef, sameTicket, type TicketRef } from "../refs.js";

export { IssueRefError, parseRepo, parseRepoName, refFromNameWithOwner } from "../github/refs.js";

/**
 * A GitHub issue, keyed `owner/repo#number`. Tracks and tickets are both issues.
 * Kept in memory until the model moves to `TicketRef` and `ChangeRef`
 * (src/refs.ts); new code reads and builds refs through those helpers.
 */
export interface IssueRef {
  readonly linear?: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

/** Reads `owner/repo#123` or a github.com issue link. */
export function parseIssueRef(text: string): IssueRef {
  const ref = parseTicketRef(text);
  if (ref.provider === "github") return parseGitHubRef(text);
  const [owner = "", repo = ""] = ticketRepo(ref).split("/");
  return { owner, repo, number: Number(ref.key.split("-")[1]), linear: ref.key };
}

export function formatIssueRef(ref: IssueRef): string {
  return ref.linear ?? formatGitHubRef(ref);
}

/** GitHub owner and repo names are case-insensitive. */
export function sameIssue(a: IssueRef, b: IssueRef): boolean {
  return sameTicket(toTicketRef(a), toTicketRef(b));
}

// Temporary, until the last caller of IssueRef moves to TicketRef and ChangeRef (#157, part 3).

/** The issue as a ticket ref. Temporary until part 3 of #157. */
export function toTicketRef(issue: IssueRef): TicketRef {
  return issue.linear ? parseTicketRef(issue.linear) : { kind: "ticket", provider: "github", key: formatIssueRef(issue) };
}

/** The ticket ref as an issue. Temporary until part 3 of #157. */
export function fromTicketRef(ticket: TicketRef): IssueRef {
  return parseIssueRef(ticket.key);
}

/** The pull request as a change ref. Temporary until part 3 of #157. */
export function toChangeRef(pull: IssueRef): ChangeRef {
  if (pull.linear) throw new Error("Expected a GitHub pull request");
  return { kind: "change", provider: "github", key: formatIssueRef(pull) };
}

/** The change ref as a pull request. Temporary until part 3 of #157. */
export function fromChangeRef(change: ChangeRef): IssueRef {
  return parseIssueRef(change.key);
}
