/**
 * GitHub's refs: an issue or a pull request, keyed `owner/repo#n`. The only
 * place that reads that text. Like src/refs.ts, it imports nothing from node
 * (its one import, src/text.ts, has none), so the web app reads refs with the
 * same rules.
 */
import type { ChangeRef, RefCodec, TicketRef } from "../refs.js";
import { safeText } from "../text.js";

// GitHub names never start with "-", and refusing one keeps it from reading as a flag.
const NAME = "[A-Za-z0-9_.][A-Za-z0-9_.-]*";
const NAME_ONLY = new RegExp(`^${NAME}$`);
const SHORT = new RegExp(`^(${NAME})/(${NAME})#(\\d+)$`);
const REPO = new RegExp(`^${NAME}/${NAME}$`);
const URL_FORM = new RegExp(`^https://github\\.com/(${NAME})/(${NAME})/issues/(\\d+)/?(?:[?#].*)?$`);
const PULL_URL = new RegExp(`^https://github\\.com/(${NAME})/(${NAME})/pull/(\\d+)$`);
/** A GitHub Actions run page: no query, fragment, attempt or job suffix, a run id of 1 to 16 digits. */
const RUN_URL = new RegExp(`^https://github\\.com/(${NAME})/(${NAME})/actions/runs/[1-9]\\d{0,15}$`);
/** An issue's, pull request's, run's or job's number in an address. */
const PAGE_NUMBER = "[1-9]\\d{0,15}";
/** The pages of a repository that only show something, with a fragment or without, and with no query. */
const PAGE_URL = new RegExp(
  `^https://github\\.com/(${NAME})/(${NAME})/(?:issues/${PAGE_NUMBER}|pull/${PAGE_NUMBER}(?:/files)?|commit/[0-9a-fA-F]{7,40}|actions/runs/${PAGE_NUMBER}(?:/job/${PAGE_NUMBER})?|(?:releases/tag|blob|tree)/[^?#]+)(?:#.*)?$`,
);
/** An issue's or a pull request's own address, with whatever a browser shows after its number. */
const NUMBERED_URL = new RegExp(`^https://github\\.com/(${NAME})/(${NAME})/(?:issues|pull)/(${PAGE_NUMBER})(?:[/?#].*)?$`);
/** A number as Klyro writes it in a folder name: decimal, no leading zero. */
const NUMBER_SEGMENT = /^[1-9]\d*$/;

export class TicketRefError extends Error {
  constructor(text: string) {
    super(`"${text}" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link`);
    this.name = "TicketRefError";
  }
}

/** A text that `parsePullRef` cannot read as a pull request. */
export class ChangeRefError extends Error {
  constructor(text: string) {
    super(`"${safeText(text)}" is not a pull request: use owner/repo#123 or its link, https://github.com/owner/repo/pull/123, with nothing after the number`);
    this.name = "ChangeRefError";
  }
}

/** An issue or pull request's parts, as the parser read them. */
export interface GitHubRefParts {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

function validName(name: string): boolean {
  return NAME_ONLY.test(name) && name !== "." && name !== "..";
}

/** Reads `owner/repo#123` or a github.com issue link. */
export function parseGitHubRef(text: string): GitHubRefParts {
  const trimmed = text.trim();
  const read = partsOf(SHORT.exec(trimmed) ?? URL_FORM.exec(trimmed));
  if (read === undefined) throw new TicketRefError(text);
  return read;
}

/** Reads `owner/repo#123` alone, by the rules of `parseGitHubRef`: no link and no space around it. */
export function githubShortRef(text: string): GitHubRefParts | undefined {
  return partsOf(SHORT.exec(text));
}

/**
 * The address as given when it names a page of a repository that is safe to
 * link to from other people's text: an issue, a pull request or its files, a
 * commit, a run or its job, a release, a file or a folder. Undefined for any
 * other: a sign-in or approval page, a form filled in by a query, a download,
 * and an address a browser would read as another one.
 */
export function githubPageUrl(text: string): string | undefined {
  const match = PAGE_URL.exec(text);
  if (match === null || !validName(match[1] ?? "") || !validName(match[2] ?? "") || text.includes("\\")) return undefined;
  try {
    // A browser resolves "..", "%2e%2e" and "\" as steps to another page.
    return new URL(text).href === text ? text : undefined;
  } catch {
    return undefined;
  }
}

/** The key of the issue or pull request whose address this is, whatever follows its number; GitHub numbers the two together. */
export function githubAddressedKey(text: string): string | undefined {
  const read = partsOf(NUMBERED_URL.exec(text));
  return read === undefined ? undefined : formatGitHubRef(read);
}

/** The parts a pattern above matched; undefined for no match, a number no issue has and a name no repo has. */
function partsOf(match: RegExpExecArray | null): GitHubRefParts | undefined {
  const [, owner = "", repo = "", digits = ""] = match ?? [];
  const number = Number(digits);
  if (!Number.isSafeInteger(number) || number < 1 || !validName(owner) || !validName(repo)) return undefined;
  return { owner, repo, number };
}

/**
 * Reads a pull request as `owner/repo#123` or as its own link, with nothing
 * after the number. `parseChangeRef` (src/refs.ts) takes no link; this is for
 * a command a person or a session hands the link GitHub gave.
 */
export function parsePullRef(text: string): ChangeRef {
  const trimmed = text.trim();
  const read = partsOf(SHORT.exec(trimmed) ?? PULL_URL.exec(trimmed));
  if (read === undefined) throw new ChangeRefError(text);
  return changeFromParts(read);
}

export function formatGitHubRef(ref: GitHubRefParts): string {
  return `${ref.owner}/${ref.repo}#${ref.number}`;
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
export function refFromNameWithOwner(nameWithOwner: string, number: number): GitHubRefParts {
  const slash = nameWithOwner.indexOf("/");
  if (slash <= 0 || slash === nameWithOwner.length - 1) {
    throw new Error(`Unexpected repository name from GitHub: "${nameWithOwner}"`);
  }
  return { owner: nameWithOwner.slice(0, slash), repo: nameWithOwner.slice(slash + 1), number };
}

/**
 * The parts of a ref's key, split at its last "#" as `refFromNameWithOwner`
 * splits a name GitHub gave. It checks no name, so a key built from GitHub's
 * answer, which the parser might refuse, is carried as it is.
 */
export function githubParts(ref: TicketRef | ChangeRef): GitHubRefParts {
  const hash = ref.key.lastIndexOf("#");
  return refFromNameWithOwner(ref.key.slice(0, hash), Number(ref.key.slice(hash + 1)));
}

/** A ticket keyed by the parts as given, unchecked: for parts GitHub or Klyro wrote. */
export function ticketFromParts(parts: GitHubRefParts): TicketRef {
  return { kind: "ticket", provider: "github", key: formatGitHubRef(parts) };
}

/** A change keyed by the parts as given, unchecked: for parts GitHub or Klyro wrote. */
export function changeFromParts(parts: GitHubRefParts): ChangeRef {
  return { kind: "change", provider: "github", key: formatGitHubRef(parts) };
}

/** A key is always written by `parseKey`, so it parses; the short form only, never a link. */
function parts(key: string): GitHubRefParts {
  const match = SHORT.exec(key);
  if (match === null) throw new TicketRefError(key);
  return parseGitHubRef(key);
}

/** The key of a ref: `owner/repo#n`, names as written, n in decimal. A link reads as its short form. */
function parseKey(text: string): string {
  return formatGitHubRef(parseGitHubRef(text));
}

function repoBase(key: string): string {
  const { owner, repo } = parts(key);
  return `https://github.com/${owner}/${repo}`;
}

export const githubRefs: RefCodec = {
  parseTicket: parseKey,
  // The same text as a ticket: a /pull/ link is not read.
  parseChange: parseKey,
  identity: (key) => key.toLowerCase(),
  repo: (key) => {
    const { owner, repo } = parts(key);
    return `${owner}/${repo}`;
  },
  repoKey: (key) => {
    const { owner, repo } = parts(key);
    return `${owner}/${repo}`.toLowerCase();
  },
  shortId: (key) => String(parts(key).number),
  compare: (a, b) => parts(a).number - parts(b).number,
  pathSegments: (key) => {
    const { owner, repo, number } = parts(key);
    return [owner.toLowerCase(), repo.toLowerCase(), String(number)];
  },
  fromPathSegments: (segments) => {
    if (segments.length !== 3) return undefined;
    const [owner = "", repo = "", digits = ""] = segments;
    if (!validName(owner) || !validName(repo) || !NUMBER_SEGMENT.test(digits)) return undefined;
    const number = Number(digits);
    if (!Number.isSafeInteger(number)) return undefined;
    return formatGitHubRef({ owner, repo, number });
  },
  closingLine: (key) => `Closes ${key}`,
  ticketUrl: (key) => `${repoBase(key)}/issues/${parts(key).number}`,
  changeUrl: (key) => `${repoBase(key)}/pull/${parts(key).number}`,
  runUrl: (key, url) => {
    const match = RUN_URL.exec(url);
    if (match === null) return undefined;
    const { owner, repo } = parts(key);
    return `${match[1]}/${match[2]}`.toLowerCase() === `${owner}/${repo}`.toLowerCase() ? url : undefined;
  },
  hostRunUrl: (url) => {
    const match = RUN_URL.exec(url);
    // "." and ".." are not repository names: a URL with them would leave the run page.
    return match !== null && validName(match[1] ?? "") && validName(match[2] ?? "") ? url : undefined;
  },
};

/**
 * The number of the pull request of `repo` that `url` links to; undefined for
 * any other link, also one with a number too large for a pull request to have.
 */
export function attachedPullNumber(url: string, repo: string): number | undefined {
  const [, linkedRepo, digits] = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(url) ?? [];
  if (linkedRepo?.toLowerCase() !== repo.toLowerCase()) return undefined;
  const number = Number(digits);
  return Number.isSafeInteger(number) ? number : undefined;
}
