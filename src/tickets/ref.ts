import { safeText } from "../text.js";

/** A GitHub issue, keyed `owner/repo#number`. Tracks and tickets are both issues. */
export interface IssueRef {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

// GitHub names never start with "-", and refusing one keeps it from reading as a flag.
const NAME = "[A-Za-z0-9_.][A-Za-z0-9_.-]*";
const SHORT = new RegExp(`^(${NAME})/(${NAME})#(\\d+)$`);
const REPO = new RegExp(`^${NAME}/${NAME}$`);
const URL_FORM = new RegExp(`^https://github\\.com/(${NAME})/(${NAME})/issues/(\\d+)/?(?:[?#].*)?$`);

export class IssueRefError extends Error {
  constructor(text: string) {
    super(`"${text}" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link`);
    this.name = "IssueRefError";
  }
}

/** Reads `owner/repo#123` or a github.com issue link. */
export function parseIssueRef(text: string): IssueRef {
  const trimmed = text.trim();
  const match = SHORT.exec(trimmed) ?? URL_FORM.exec(trimmed);
  if (match === null) throw new IssueRefError(text);
  const [, owner = "", repo = "", digits = ""] = match;
  const number = Number(digits);
  if (!Number.isSafeInteger(number) || number < 1 || owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw new IssueRefError(text);
  }
  return { owner, repo, number };
}

export function formatIssueRef(ref: IssueRef): string {
  return `${ref.owner}/${ref.repo}#${ref.number}`;
}

/** GitHub owner and repo names are case-insensitive. */
export function sameIssue(a: IssueRef, b: IssueRef): boolean {
  return (
    a.number === b.number &&
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase()
  );
}

/** Reads `owner/repo`, by the same name rules as an issue, in lower case: GitHub's names ignore case. */
export function parseRepoName(text: string): string {
  if (!REPO.test(text) || text.split("/").some((name) => name === "." || name === "..")) {
    throw new Error(`"${safeText(text)}" is not a repository: use owner/repo`);
  }
  return text.toLowerCase();
}

/** Reads `owner/repo` by the same name rules, keeping its case for GitHub calls. */
export function parseRepo(text: string): { owner: string; repo: string } {
  parseRepoName(text.trim());
  const [owner = "", repo = ""] = text.trim().split("/");
  return { owner, repo };
}

/** Splits `owner/repo` as GitHub's `nameWithOwner` gives it. */
export function refFromNameWithOwner(nameWithOwner: string, number: number): IssueRef {
  const slash = nameWithOwner.indexOf("/");
  if (slash <= 0 || slash === nameWithOwner.length - 1) {
    throw new Error(`Unexpected repository name from GitHub: "${nameWithOwner}"`);
  }
  return { owner: nameWithOwner.slice(0, slash), repo: nameWithOwner.slice(slash + 1), number };
}
