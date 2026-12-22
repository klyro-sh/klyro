/**
 * Overlaps: two tickets of one repo that change the same files conflict at
 * merge time, and the second worker redoes work. Plain code, no model: it
 * compares the file names each ticket's brief or PR names, and lists the
 * pairs that share one. The manager runs it before it readies a ticket
 * (`klyro overlaps --ticket`), and accepts a pair that may run together.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import type { LinkedChange } from "../codehost/codehost.js";
import { withLock } from "../lock.js";
import { type Brief, Fences } from "../tickets/brief.js";
import type { Ticket } from "../tickets/model.js";
import { type ChangeRef, compareTickets, formatChangeRef, formatTicketRef, parseTicketRef, sameChange, sameTicket, type TicketRef, ticketIdentity, ticketRepoKey } from "../refs.js";
import type { TicketStatus } from "../tickets/status.js";
import type { TrackRegistry } from "../tracks/registry.js";
import type { BriefRead, TrackService } from "../tracks/service.js";
import { cleanText, safeText } from "../text.js";
import type { PullFile } from "./dependencies.js";

// ---------------------------------------------------------------------------
// The files a brief names

/** The inline code spans of markdown text, outside code fences. */
export function codeSpans(text: string): string[] {
  const fences = new Fences();
  const kept = text
    .split(/\r?\n/)
    .map((line) => (fences.step(line) ? "" : line))
    .join("\n");
  const spans: string[] = [];
  // A code span never crosses a blank line, so a stray backtick cannot swallow the next paragraph's span.
  for (const paragraph of kept.split(/\n[ \t]*\n/)) {
    for (const match of paragraph.matchAll(/(`+)([\s\S]*?[^`])\1(?!`)/g)) spans.push((match[2] ?? "").trim());
  }
  return spans;
}

const PATH_CHARS = /^[A-Za-z0-9_.@+\-/[\]()]+$/;

/**
 * The repo path a code span names, or undefined when it names none: a
 * leading `./` and a trailing line reference (`:12`, `:12-30`) are dropped,
 * and what is left needs only path characters, a `/`, no leading `/`, no
 * empty or `.` segment, no `..` (a parent folder, or a git range such as
 * `origin/main..HEAD`) except in a route folder's `[...name]`, and a last
 * segment with an extension.
 */
export function repoPath(span: string): string | undefined {
  let path = span.trim();
  if (path.startsWith("./")) path = path.slice(2);
  path = path.replace(/:\d+(?:-\d+)?$/, "");
  if (!PATH_CHARS.test(path) || !path.includes("/") || path.startsWith("/") || /(?<![[.])\.\./.test(path)) return undefined;
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === ".")) return undefined;
  if (!/^.+\.[A-Za-z0-9]/.test(segments.at(-1) ?? "")) return undefined;
  return path;
}

/**
 * The repo paths a brief's `## Goal` and `## Acceptance` name in inline code,
 * each once, in order: a span that is a path, or a path among the words of a
 * span, such as a command's arguments (`rg x src/a.ts`), quotes and a
 * trailing `,` or `;` dropped.
 */
export function briefFiles(brief: Brief): string[] {
  const files = new Set<string>();
  for (const section of [brief.sections.Goal, brief.sections.Acceptance]) {
    for (const span of codeSpans(section)) {
      const whole = repoPath(span);
      if (whole !== undefined) {
        files.add(whole);
        continue;
      }
      for (const word of span.split(/\s+/)) {
        const path = repoPath(word.replace(/^["']+/, "").replace(/["',;]+$/, ""));
        if (path !== undefined) files.add(path);
      }
    }
  }
  return [...files];
}

const LOCKFILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "go.sum",
  "composer.lock",
]);

/**
 * Files nearly every PR touches, so sharing one says nothing: markdown files
 * in the repo's root, everything under `changes/`, and lockfiles anywhere.
 */
export function isSharedFile(path: string): boolean {
  if (!path.includes("/") && /\.md$/i.test(path)) return true;
  if (path.startsWith("changes/")) return true;
  return LOCKFILES.has(path.split("/").at(-1) ?? "");
}

/** The files left to compare once the shared ones are dropped. */
function withoutShared(files: Iterable<string>): Set<string> {
  return new Set([...files].filter((f) => !isSharedFile(f)));
}

// ---------------------------------------------------------------------------
// Accepted pairs: overlaps.json

const acceptedSchema = z.strictObject({
  /** The two tickets, `owner/repo#n` in lower case, sorted. */
  pair: z.tuple([z.string().min(1), z.string().min(1)]),
  at: z.iso.datetime(),
  reason: z.string().min(1),
});
const acceptedFileSchema = z.strictObject({ version: z.literal(1), accepted: z.array(acceptedSchema) });

export type AcceptedPair = z.infer<typeof acceptedSchema>;

export function overlapsFile(stateDir: string): string {
  return join(stateDir, "overlaps.json");
}

/** The key a pair is stored under: both refs in lower case, sorted. */
export function pairKey(a: TicketRef, b: TicketRef): [string, string] {
  const [first = "", second = ""] = [ticketIdentity(a), ticketIdentity(b)].sort();
  return [first, second];
}

function sameRepo(a: TicketRef, b: TicketRef): boolean {
  return ticketRepoKey(a) === ticketRepoKey(b);
}

/** The pairs of tickets the owner or the manager said may run together, whatever files they share. */
export class OverlapStore {
  constructor(private readonly deps: { readonly stateDir: string; readonly clock: Clock }) {}

  /** The accepted pairs. A file that does not parse means none, with `problem` saying so. */
  async read(): Promise<{ accepted: AcceptedPair[]; problem?: string }> {
    try {
      return { accepted: await this.load() };
    } catch (error) {
      return { accepted: [], problem: `${(error as Error).message}; no pair counts as accepted` };
    }
  }

  /** Records that two tickets may run together; accepting the pair again replaces its entry. */
  async accept(a: TicketRef, b: TicketRef, reason: string): Promise<AcceptedPair> {
    const why = cleanText(reason, "--reason");
    if (sameTicket(a, b)) throw new Error(`${formatTicketRef(a)} is named twice; accept a pair of two tickets`);
    if (!sameRepo(a, b)) throw new Error(`${formatTicketRef(a)} and ${formatTicketRef(b)} are in two repos, so they never overlap`);
    return withLock(join(this.deps.stateDir, "overlaps.lock"), { clock: this.deps.clock, waitMs: 60_000, retryMs: 100 }, async () => {
      let accepted: AcceptedPair[];
      try {
        accepted = await this.load();
      } catch (error) {
        throw new Error(`${(error as Error).message}; nothing was changed: fix it or move it away`);
      }
      const pair = pairKey(a, b);
      const entry: AcceptedPair = { pair, at: new Date(this.deps.clock.now()).toISOString(), reason: why };
      const kept = accepted.filter((e) => e.pair[0] !== pair[0] || e.pair[1] !== pair[1]);
      kept.push(entry);
      await writeFileAtomic(overlapsFile(this.deps.stateDir), `${JSON.stringify({ version: 1, accepted: kept }, null, 2)}\n`);
      return entry;
    });
  }

  private async load(): Promise<AcceptedPair[]> {
    const file = overlapsFile(this.deps.stateDir);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const broken = (why: string) => new Error(`${file} cannot be read as Klyro's accepted overlaps (${safeText(why)})`);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw broken((error as Error).message);
    }
    const parsed = acceptedFileSchema.safeParse(raw);
    if (!parsed.success) throw broken(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return parsed.data.accepted;
  }
}

// ---------------------------------------------------------------------------
// The check

/** The GitHub reads the check makes for PRs; tests pass a fake. */
export interface OverlapPulls {
  /** Who closes each ticket on merge, open ones first: one result per ticket, in order. Never rejects. */
  linked(tickets: readonly TicketRef[]): Promise<Array<PromiseSettledResult<LinkedChange[]>>>;
  files(pull: ChangeRef): Promise<PullFile[]>;
  /** The signed-in GitHub login: only PRs it opened count. */
  viewer(): Promise<string>;
}

export interface OverlapDeps {
  readonly tracks: Pick<TrackService, "read" | "readBriefs">;
  readonly registry: Pick<TrackRegistry, "list">;
  readonly pulls: OverlapPulls;
  readonly accepted: Pick<OverlapStore, "read">;
}

/** A ticket checked with the files of a brief not yet published. */
export interface DraftTicket {
  readonly ticket: Ticket;
  readonly files: readonly string[];
}

export interface OverlapSide {
  readonly ref: string;
  readonly status: TicketStatus;
  /** The PR counted for it, when there is one. */
  readonly pull?: string;
}

export interface Overlap {
  /** The ticket with the lower issue number. */
  readonly a: OverlapSide;
  readonly b: OverlapSide;
  /** Every file both name, sorted. */
  readonly files: readonly string[];
  readonly accepted?: { readonly reason: string; readonly at: string };
  /** One ticket is directly blocked by the other, still open. */
  readonly blocked?: { readonly ticket: string; readonly by: string };
}

export interface OverlapReport {
  readonly overlaps: Overlap[];
  readonly notes: string[];
}

interface Compared {
  readonly ticket: Ticket;
  readonly track?: TicketRef;
  readonly pull?: ChangeRef;
  readonly files: ReadonlySet<string>;
}

/** Statuses compared at all; `review` and `held` only with the owner's open PR. */
const COMPARED: ReadonlySet<TicketStatus> = new Set(["ready", "working", "review", "held"]);

/** Statuses of a ticket in flight, the ones that hold a ready ticket; `review` and `held` only with the owner's open PR. */
const IN_FLIGHT: ReadonlySet<TicketStatus> = new Set(["working", "review", "held"]);

/** A ticket in flight, with its files as the check finds them, shared files dropped. */
export interface InFlightTicket {
  readonly ticket: Ticket;
  readonly track: TicketRef;
  /** The owner's open PR counted for it, when there is one. */
  readonly pull?: ChangeRef;
  readonly files: ReadonlySet<string>;
}

/** What `OverlapChecker.inFlight` gives the runner. */
export interface InFlight {
  readonly tickets: readonly InFlightTicket[];
  readonly accepted: readonly AcceptedPair[];
  /** What could not be read, as `check` words it. */
  readonly notes: readonly string[];
}

/** An unaccepted overlap that holds a ready ticket. */
export interface Hold {
  readonly other: OverlapSide;
  /** Every file both name, sorted. */
  readonly files: readonly string[];
}

/**
 * The unaccepted overlaps of `ticket`, with `files` (its brief's), with the
 * tickets in `flight` of its repo, sorted by the other ticket's issue number.
 * Shared files are dropped on both sides, and `ticket` itself is skipped.
 */
export function heldBy(ticket: TicketRef, files: Iterable<string>, flight: Pick<InFlight, "tickets" | "accepted">): Hold[] {
  const mine = withoutShared(files);
  const holds: Array<Hold & { readonly ticket: TicketRef }> = [];
  for (const other of flight.tickets) {
    if (!sameRepo(other.ticket.ref, ticket) || sameTicket(other.ticket.ref, ticket)) continue;
    const shared = [...mine].filter((f) => other.files.has(f) && !isSharedFile(f)).sort();
    if (shared.length === 0) continue;
    const key = pairKey(ticket, other.ticket.ref);
    if (flight.accepted.some((e) => e.pair[0] === key[0] && e.pair[1] === key[1])) continue;
    const side: OverlapSide = {
      ref: formatTicketRef(other.ticket.ref),
      status: other.ticket.status,
      ...(other.pull !== undefined ? { pull: formatChangeRef(other.pull) } : {}),
    };
    holds.push({ other: side, files: shared, ticket: other.ticket.ref });
  }
  return holds.sort((x, y) => compareTickets(x.ticket, y.ticket)).map(({ other, files: shared }) => ({ other, files: shared }));
}

/** The mark that ends a pair's `overlap` event: the same for both orders and any case. */
export function overlapMark(a: TicketRef, b: TicketRef): string {
  return `[overlap ${createHash("sha256").update(pairKey(a, b).join(" ")).digest("hex").slice(0, 16)}]`;
}

/** What an error says, for a thrown value that is not an Error too. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Compares the open tickets of every registered track, paused and closed
 * tracks included. What cannot be read becomes a note; nothing here fails
 * the check.
 */
export class OverlapChecker {
  constructor(private readonly deps: OverlapDeps) {}

  /**
   * Every overlapping pair; with `track`, only pairs with a ticket of it;
   * with `draft`, only that ticket's pairs, with its files as given (its own
   * PR is neither read nor shown).
   */
  async check(options: { track?: TicketRef; draft?: DraftTicket } = {}): Promise<OverlapReport> {
    const notes: string[] = [];
    const candidates = await this.openTickets(notes, options.draft?.ticket.ref);

    const compared: Compared[] = [];
    if (options.draft !== undefined) {
      compared.push({ ticket: options.draft.ticket, files: withoutShared(options.draft.files) });
    }
    const viewer = new ViewerOnce(this.deps.pulls, notes);
    // Only tickets of one repo overlap, so a draft is compared with its own repo's alone.
    const draftRef = options.draft?.ticket.ref;
    const read = candidates.filter(({ ticket }) => COMPARED.has(ticket.status) && (draftRef === undefined || sameRepo(ticket.ref, draftRef)));
    const reads = await this.prefetch(read.map((c) => c.ticket), viewer);
    for (const { ticket, track } of read) {
      const got = await this.filesOf(ticket, reads, notes);
      if (got !== undefined) compared.push({ ticket, track, ...(got.pull !== undefined ? { pull: got.pull } : {}), files: withoutShared(got.files) });
    }

    const accepted = await this.deps.accepted.read();
    if (accepted.problem !== undefined) notes.push(accepted.problem);

    const overlaps: Overlap[] = [];
    for (const [i, left] of compared.entries()) {
      for (const right of compared.slice(i + 1)) {
        if (!sameRepo(left.ticket.ref, right.ticket.ref) || sameTicket(left.ticket.ref, right.ticket.ref)) continue;
        if (left.pull !== undefined && right.pull !== undefined && sameChange(left.pull, right.pull)) continue;
        const draft = options.draft;
        if (draft !== undefined && !sameTicket(left.ticket.ref, draft.ticket.ref) && !sameTicket(right.ticket.ref, draft.ticket.ref)) continue;
        const track = options.track;
        if (track !== undefined && !(left.track !== undefined && sameTicket(left.track, track)) && !(right.track !== undefined && sameTicket(right.track, track))) continue;
        const files = [...left.files].filter((f) => right.files.has(f)).sort();
        if (files.length === 0) continue;
        const [a, b] = compareTickets(left.ticket.ref, right.ticket.ref) <= 0 ? [left, right] : [right, left];
        overlaps.push(pairOf(a, b, files, accepted.accepted));
      }
    }
    overlaps.sort((x, y) => {
      const [xa, xb, ya, yb] = [x.a.ref, x.b.ref, y.a.ref, y.b.ref].map(parseTicketRef) as [TicketRef, TicketRef, TicketRef, TicketRef];
      const rx = ticketRepoKey(xa);
      const ry = ticketRepoKey(ya);
      return rx < ry ? -1 : rx > ry ? 1 : compareTickets(xa, ya) || compareTickets(xb, yb);
    });
    return { overlaps, notes };
  }

  /**
   * The tickets in flight, for the runner: open `working` tickets, and
   * `review` or `held` ones with the owner's open PR, of every registered
   * track, each with its files as `check` finds them, plus the accepted
   * pairs. Other statuses are dropped before any PR or brief read.
   */
  async inFlight(): Promise<InFlight> {
    const notes: string[] = [];
    const viewer = new ViewerOnce(this.deps.pulls, notes);
    const tickets: InFlightTicket[] = [];
    const read = (await this.openTickets(notes)).filter(({ ticket }) => IN_FLIGHT.has(ticket.status));
    const reads = await this.prefetch(read.map((c) => c.ticket), viewer);
    for (const { ticket, track } of read) {
      const got = await this.filesOf(ticket, reads, notes);
      if (got !== undefined) tickets.push({ ticket, track, ...(got.pull !== undefined ? { pull: got.pull } : {}), files: withoutShared(got.files) });
    }
    const accepted = await this.deps.accepted.read();
    if (accepted.problem !== undefined) notes.push(accepted.problem);
    return { tickets, accepted: accepted.accepted, notes };
  }

  /** The open tickets of every registered track, each once, but `skip`; a track that cannot be read becomes a note. */
  private async openTickets(notes: string[], skip?: TicketRef): Promise<Array<{ ticket: Ticket; track: TicketRef }>> {
    const candidates: Array<{ ticket: Ticket; track: TicketRef }> = [];
    const seen = new Set<string>();
    for (const entry of await this.deps.registry.list()) {
      const name = formatTicketRef(entry.ref);
      let view;
      try {
        view = await this.deps.tracks.read(entry.ref);
      } catch (error) {
        notes.push(`${name}: the track could not be read (${errorMessage(error)}); its tickets are not compared`);
        continue;
      }
      if (!view.fresh) notes.push(`${name}: GitHub is rate limited; its tickets are from the copy read at ${view.track.fetchedAt}`);
      for (const ticket of view.track.tickets) {
        const key = formatTicketRef(ticket.ref).toLowerCase();
        if (ticket.closed || seen.has(key)) continue;
        if (skip !== undefined && sameTicket(ticket.ref, skip)) continue;
        seen.add(key);
        candidates.push({ ticket, track: entry.ref });
      }
    }
    return candidates;
  }

  /**
   * Reads what `filesOf` needs of every ticket in a few requests, not a few
   * per ticket: the owner's open PR of each, then the briefs of those whose
   * files come from one. Failures are kept per ticket for `filesOf` to note.
   */
  private async prefetch(tickets: readonly Ticket[], viewer: ViewerOnce): Promise<Prefetched> {
    const reads: Prefetched = { pulls: new Map(), briefs: new Map() };
    if (tickets.length === 0) return reads;
    const login = await viewer.get();
    if (login !== undefined) {
      const linked = await this.deps.pulls.linked(tickets.map((t) => t.ref));
      for (const [i, ticket] of tickets.entries()) {
        const result = linked[i];
        if (result === undefined) continue;
        reads.pulls.set(ticketIdentity(ticket.ref), result.status === "rejected" ? { error: result.reason } : { pull: countedPull(ticket.ref, result.value, login) });
      }
    }
    const wanted = tickets.filter((t) => {
      const read = reads.pulls.get(ticketIdentity(t.ref));
      return read === undefined || read.error !== undefined || needsBrief(t, read.pull);
    });
    if (wanted.length === 0) return reads;
    const briefs = await this.deps.tracks.readBriefs(wanted.map((t) => t.ref));
    for (const [i, ticket] of wanted.entries()) {
      const result = briefs[i];
      if (result !== undefined) reads.briefs.set(ticketIdentity(ticket.ref), result);
    }
    return reads;
  }

  /** A ticket's files and counted PR, or undefined when it is not compared. */
  private async filesOf(ticket: Ticket, reads: Prefetched, notes: string[]): Promise<{ files: ReadonlySet<string>; pull?: ChangeRef } | undefined> {
    const name = formatTicketRef(ticket.ref);
    const byBrief = async (): Promise<{ files: ReadonlySet<string> } | undefined> => {
      const files = await this.readBriefFiles(ticket.ref, reads, notes);
      if (files !== undefined) return { files: new Set(files) };
      notes.push(`${name}: neither its brief nor a pull request gives files to compare; it is left out`);
      return undefined;
    };

    const linked = reads.pulls.get(ticketIdentity(ticket.ref));
    // No login, already noted: whose a PR is cannot be told.
    if (linked === undefined) return byBrief();
    if (linked.error !== undefined) {
      notes.push(`${name}: its pull requests could not be read (${errorMessage(linked.error)}); its brief's files are compared`);
      return byBrief();
    }
    const { pull } = linked;
    if (pull === undefined) return needsBrief(ticket, pull) ? byBrief() : undefined;

    let pullFiles: Set<string>;
    try {
      pullFiles = new Set((await this.deps.pulls.files(pull.ref)).flatMap((f) => (f.previousFilename !== undefined ? [f.filename, f.previousFilename] : [f.filename])));
    } catch (error) {
      notes.push(`${name}: the files of ${formatChangeRef(pull.ref)} could not be read (${errorMessage(error)}); its brief's files are compared`);
      const brief = await byBrief();
      return brief === undefined ? undefined : { ...brief, pull: pull.ref };
    }
    if (!needsBrief(ticket, pull)) return { files: pullFiles, pull: pull.ref };
    for (const file of (await this.readBriefFiles(ticket.ref, reads, notes)) ?? []) pullFiles.add(file);
    return { files: pullFiles, pull: pull.ref };
  }

  /** The files a ticket's brief names, or undefined, with a note, when the brief cannot be used. */
  private async readBriefFiles(ref: TicketRef, reads: Prefetched, notes: string[]): Promise<string[] | undefined> {
    const name = formatTicketRef(ref);
    // Not read ahead: only a PR whose files could not be read falls back to its brief here.
    const result = reads.briefs.get(ticketIdentity(ref)) ?? (await this.deps.tracks.readBriefs([ref]))[0];
    if (result === undefined || result.status === "rejected") {
      notes.push(`${name}: its brief could not be read (${errorMessage(result?.reason ?? "no answer")})`);
      return undefined;
    }
    const read = result.value;
    if (read.text === undefined) {
      notes.push(`${name}: it has no brief`);
      return undefined;
    }
    if (read.brief === undefined) {
      notes.push(`${name}: its brief does not parse`);
      return undefined;
    }
    if (read.review === "untrusted") {
      notes.push(`${name}: its brief was last edited by someone other than the owner; its files are not compared`);
      return undefined;
    }
    return briefFiles(read.brief);
  }
}

/** What `prefetch` read, by `ticketIdentity`. A ticket with no `pulls` entry has no login to match its PRs with. */
interface Prefetched {
  readonly pulls: Map<string, { readonly pull?: LinkedChange | undefined; readonly error?: unknown }>;
  readonly briefs: Map<string, PromiseSettledResult<BriefRead>>;
}

/** The owner's open PR in the ticket's own repo, the first one listed. */
function countedPull(ticket: TicketRef, linked: readonly LinkedChange[], login: string): LinkedChange | undefined {
  return linked.find((p) => p.state === "open" && p.author.toLowerCase() === login.toLowerCase() && sameRepo(parseTicketRef(formatChangeRef(p.ref)), ticket));
}

/** Whether a ticket's files come from its brief, alone or with its PR's. */
function needsBrief(ticket: Ticket, pull: LinkedChange | undefined): boolean {
  if (pull === undefined) return ticket.status !== "review" && ticket.status !== "held";
  return pull.draft || ticket.status === "ready";
}

/** The signed-in login, read once; a failure is noted once and leaves it undefined. */
class ViewerOnce {
  private result: Promise<string | undefined> | undefined;
  constructor(
    private readonly pulls: Pick<OverlapPulls, "viewer">,
    private readonly notes: string[],
  ) {}
  get(): Promise<string | undefined> {
    this.result ??= this.pulls.viewer().then(
      (login) => login,
      (error: unknown) => {
        this.notes.push(`the GitHub login could not be read (${errorMessage(error)}); tickets are compared by their briefs' files`);
        return undefined;
      },
    );
    return this.result;
  }
}

function side(c: Compared): OverlapSide {
  return { ref: formatTicketRef(c.ticket.ref), status: c.ticket.status, ...(c.pull !== undefined ? { pull: formatChangeRef(c.pull) } : {}) };
}

function blockedBy(ticket: Ticket, other: TicketRef): boolean {
  return ticket.blockedBy.some((b) => !b.closed && sameTicket(b.ref, other));
}

function pairOf(a: Compared, b: Compared, files: string[], accepted: readonly AcceptedPair[]): Overlap {
  const key = pairKey(a.ticket.ref, b.ticket.ref);
  const entry = accepted.find((e) => e.pair[0] === key[0] && e.pair[1] === key[1]);
  const [blocked, by] = blockedBy(a.ticket, b.ticket.ref) ? [a, b] : blockedBy(b.ticket, a.ticket.ref) ? [b, a] : [];
  return {
    a: side(a),
    b: side(b),
    files,
    ...(entry !== undefined ? { accepted: { reason: entry.reason, at: entry.at } } : {}),
    ...(blocked !== undefined && by !== undefined ? { blocked: { ticket: formatTicketRef(blocked.ticket.ref), by: formatTicketRef(by.ticket.ref) } } : {}),
  };
}

/** The most files a line lists; the rest are counted. */
export const MAX_LISTED_FILES = 10;

/** One line per pair, for the terminal: GitHub text goes through `safeText`. */
export function overlapLine(o: Overlap): string {
  const accepted = o.accepted !== undefined ? ` [accepted: ${safeText(o.accepted.reason)}]` : "";
  const blocked = o.blocked !== undefined ? ` [${o.blocked.ticket} is blocked by ${o.blocked.by}]` : "";
  return `${sideLabel(o.a)} and ${sideLabel(o.b)}: ${listFiles(o.files)}${accepted}${blocked}`;
}

/** A side as a line names it: `o/r#2 (working, o/r#10)`. */
export function sideLabel(s: OverlapSide): string {
  return `${s.ref} ${statusLabel(s)}`;
}

/** A side's status and counted PR, as a line shows them after its ref: `(working, o/r#10)`. */
export function statusLabel(s: Pick<OverlapSide, "status" | "pull">): string {
  return `(${s.status}${s.pull !== undefined ? `, ${s.pull}` : ""})`;
}

/** At most `MAX_LISTED_FILES` files, comma-separated, then how many more; each through `safeText`. */
export function listFiles(files: readonly string[]): string {
  const listed = files.slice(0, MAX_LISTED_FILES).map(safeText).join(", ");
  return files.length > MAX_LISTED_FILES ? `${listed} and ${files.length - MAX_LISTED_FILES} more` : listed;
}

/** The report as the command prints it. */
export function overlapLines(report: OverlapReport): string[] {
  const lines = report.overlaps.length === 0 ? ["No overlaps."] : report.overlaps.map(overlapLine);
  return [...lines, ...report.notes.map((n) => `  ${safeText(n)}`)];
}
