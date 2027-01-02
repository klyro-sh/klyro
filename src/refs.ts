/**
 * Refs to tickets and changes, whatever tracker or code host holds them.
 * Klyro keeps a ref as its provider and a key the provider wrote; every rule
 * about the key's text lives in the provider's codec (GitHub's in
 * src/github/refs.ts), and code elsewhere reads and builds refs only through
 * the helpers here. It also holds the neutral shape of a repo's name
 * (`REPO_KEY`, `parseRepoText`), which the config's keys share; a host's own
 * rules for names stay with the host. It imports nothing from node, so the web app uses it too.
 *
 * GitHub tickets retain their bare keys. Linear tickets carry an explicit workspace and repo.
 */
import { linearAddressed, linearParts, linearRefs } from "./linear/refs.js";
import { githubAddressedKey, githubRefs } from "./github/refs.js";
import { safeText } from "./text.js";
export { ChangeRefError, TicketRefError } from "./github/refs.js";

/** The id of each provider Klyro has: a tracker, a code host, or both. */
export const PROVIDER_IDS = ["github"] as const;
/** A provider Klyro has, as config and refs name it. */
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** The id of each provider that can hold tickets. */
export const TRACKER_IDS = [...PROVIDER_IDS, "linear"] as const;
export type TrackerId = (typeof TRACKER_IDS)[number];
const TRACKER_NAMES: Readonly<Record<TrackerId, string>> = { github: "GitHub", linear: "Linear" };

/** A ticket: an issue, for GitHub. */
export interface TicketRef {
  readonly kind: "ticket";
  readonly provider: TrackerId;
  readonly key: string;
}

/** A change: a pull request, for GitHub. */
export interface ChangeRef {
  readonly kind: "change";
  readonly provider: ProviderId;
  readonly key: string;
}

/** What a provider knows about its keys. Each function takes a key its own parser wrote. */
export interface RefCodec {
  /** The key of ticket text; throws on text that is not one. */
  parseTicket(text: string): string;
  /** The key of change text; throws on text that is not one. */
  parseChange(text: string): string;
  /** The string two refs are equal by. */
  identity(key: string): string;
  /** The repository as written. */
  repo(key: string): string;
  /** The string two repositories are equal by. */
  repoKey(key: string): string;
  /** The short id within its repository, such as a number. */
  shortId(key: string): string;
  /** Orders two refs of one repository. */
  compare(a: string, b: string): number;
  /** The folder names a ref's working folders are made of. */
  pathSegments(key: string): string[];
  /** The key `pathSegments` made, or undefined for folder names the parser would refuse. */
  fromPathSegments(segments: readonly string[]): string | undefined;
  /** The line of a change's body that closes the ticket when the change merges. */
  closingLine(key: string): string;
  ticketUrl(key: string): string;
  changeUrl(key: string): string;
  /** The URL as given when it is a CI run page of the ref's own repository (names ignore case); undefined otherwise. */
  runUrl(key: string, url: string): string | undefined;
  /** The URL as given when it is a CI run page of any repository on this code host; undefined otherwise. */
  hostRunUrl(url: string): string | undefined;
}

const CODECS: Readonly<Record<TrackerId, RefCodec>> = { linear: linearRefs, github: githubRefs };

function codec(ref: { readonly provider: TrackerId }): RefCodec {
  return CODECS[ref.provider];
}

/** The shape of a repo's name on any code host, `owner/repo` in lowercase: a key of the config's `providers.repoCodeHosts`. */
export const REPO_KEY = /^[a-z0-9_-]+\/[a-z0-9._-]+$/;
const REPO_TEXT = new RegExp(REPO_KEY.source, "i");

/** Reads a repo's name as a person types it, whatever code host holds it: trimmed, in the case typed. The host's own rules for names are checked by the host. */
export function parseRepoText(text: string): string {
  const repo = text.trim();
  if (!REPO_TEXT.test(repo)) throw new Error(`"${safeText(repo)}" is not a repository: use owner/repo`);
  return repo;
}

/** The tracker a ref's text belongs to, by its prefix alone. */
function trackerOf(text: string): TrackerId {
  return text.startsWith("linear:") ? "linear" : "github";
}

/** The name, for a person, of the tracker a ref's text belongs to. It does not parse the text, which may be no ticket, such as the triage session's. */
export function trackerName(text: string): string {
  return TRACKER_NAMES[trackerOf(text)];
}

/** Reads an explicit Linear key, a GitHub owner/repo#123 key or a GitHub issue link. */
export function parseTicketRef(text: string): TicketRef {
  if (trackerOf(text) === "linear") return { kind: "ticket", provider: "linear", key: linearRefs.parseTicket(text) };
  return { kind: "ticket", provider: "github", key: githubRefs.parseTicket(text) };
}

/** Reads change text as GitHub's: `owner/repo#123`, the same text as a ticket. */
export function parseChangeRef(text: string): ChangeRef {
  return { kind: "change", provider: "github", key: githubRefs.parseChange(text) };
}

/** What an address names. On GitHub that is the issue and the pull request with the number, which it numbers together. */
export type AddressedId = { readonly provider: "github"; readonly key: string } | { readonly provider: "linear"; readonly workspace: string; readonly id: string };

/** Reads the address of an issue or a pull request on GitHub, or of an issue on Linear, whatever follows its number or id. */
export function addressedId(text: string): AddressedId | undefined {
  const key = githubAddressedKey(text);
  if (key !== undefined) return { provider: "github", key };
  const issue = linearAddressed(text);
  return issue === undefined ? undefined : { provider: "linear", ...issue };
}

/** The workspace and the id of a Linear ticket, as `addressedId` gives them; undefined for a ticket of another tracker. */
export function linearIssue(ref: TicketRef): { readonly workspace: string; readonly id: string } | undefined {
  if (ref.provider !== "linear") return undefined;
  const { workspace, id } = linearParts(ref.key);
  return { workspace, id };
}

/** The ref as Klyro writes it in stored files and output: the bare key. */
export function formatTicketRef(ref: TicketRef): string {
  return ref.key;
}

export function formatChangeRef(ref: ChangeRef): string {
  return ref.key;
}

export function ticketIdentity(ref: TicketRef): string {
  return codec(ref).identity(ref.key);
}

export function changeIdentity(ref: ChangeRef): string {
  return codec(ref).identity(ref.key);
}

export function sameTicket(a: TicketRef, b: TicketRef): boolean {
  return a.provider === b.provider && ticketIdentity(a) === ticketIdentity(b);
}

/**
 * Whether two texts name the same ticket, by the rules of a ticket ref; false
 * when either is none. A GitHub change is written as a ticket is, so two of
 * those compare too; for parsed changes use `sameChange`.
 */
export function sameRef(a: string, b: string): boolean {
  try {
    return ticketIdentity(parseTicketRef(a)) === ticketIdentity(parseTicketRef(b));
  } catch {
    return false;
  }
}

export function sameChange(a: ChangeRef, b: ChangeRef): boolean {
  return a.provider === b.provider && changeIdentity(a) === changeIdentity(b);
}

/** The ticket's repository as written. */
export function ticketRepo(ref: TicketRef): string {
  return codec(ref).repo(ref.key);
}

/** The change's repository as written. */
export function changeRepo(ref: ChangeRef): string {
  return codec(ref).repo(ref.key);
}

/** The string two tickets' repositories are equal by. */
export function ticketRepoKey(ref: TicketRef): string {
  return codec(ref).repoKey(ref.key);
}

/** The string two changes' repositories are equal by, the same as `ticketRepoKey` gives for a ticket there. */
export function changeRepoKey(ref: ChangeRef): string {
  return codec(ref).repoKey(ref.key);
}

export function ticketShortId(ref: TicketRef): string {
  return codec(ref).shortId(ref.key);
}

export function changeShortId(ref: ChangeRef): string {
  return codec(ref).shortId(ref.key);
}

/** Orders two tickets of one repository. Two trackers can hold tickets of one repository and share no numbering, so theirs go by tracker. */
export function compareTickets(a: TicketRef, b: TicketRef): number {
  if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
  return codec(a).compare(a.key, b.key);
}

/** A ref's text without its owner, whatever it names: `klyro-sh/klyro#221` reads `klyro#221`. */
export function shortRef(ref: string): string {
  return ref.slice(ref.indexOf("/") + 1);
}

/** The folder names of a ticket's working folders, such as its worktree. */
export function ticketPathSegments(ref: TicketRef): string[] {
  return codec(ref).pathSegments(ref.key);
}

/** The ticket whose `ticketPathSegments` these are, or undefined for names the parser refuses. */
export function ticketFromPathSegments(provider: TrackerId, segments: readonly string[]): TicketRef | undefined {
  const key = CODECS[provider].fromPathSegments(segments);
  return key === undefined ? undefined : { kind: "ticket", provider, key };
}

/**
 * The ticket whose working folder is at, or holds, the path of these folder
 * names, whichever tracker it is in: `<owner>/<repo>/<n>` for GitHub,
 * `<owner>/<repo>/<workspace>/<ID>` for Linear.
 */
export function ticketAtPath(segments: readonly string[]): TicketRef | undefined {
  return ticketFromPathSegments("github", segments.slice(0, 3)) ?? ticketFromPathSegments("linear", segments.slice(0, 4));
}

/** The line a change's body holds on its own to close the ticket when the change merges. */
export function ticketClosingLine(ref: TicketRef): string {
  return codec(ref).closingLine(ref.key);
}

export function ticketUrl(ref: TicketRef): string {
  return codec(ref).ticketUrl(ref.key);
}

export function changeUrl(ref: ChangeRef): string {
  return codec(ref).changeUrl(ref.key);
}

/** The URL as given when it is a CI run page of the change's own repository; undefined otherwise. */
export function changeRunUrl(ref: ChangeRef, url: string): string | undefined {
  return codec(ref).runUrl(ref.key, url);
}

/**
 * The URL as given when it is a CI run page on the ticket's code host, of any
 * repository there: a ticket's PR may live in another repository.
 */
export function ticketHostRunUrl(ref: TicketRef, url: string): string | undefined {
  return codec(ref).hostRunUrl(url);
}
