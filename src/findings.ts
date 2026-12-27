import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { type Clock, DAY } from "./clock.js";
import { isNotFound, writeFileAtomic } from "./fsutil.js";
import { LockTimeoutError, withLock } from "./lock.js";
import { formatTicketRef, parseTicketRef, sameTicket, type TicketRef, ticketRepoKey } from "./refs.js";
import { cleanText, hasUnsafeChar, safeText, sharesWords } from "./text.js";

/**
 * findings.json: small problems a session noticed outside its ticket, too
 * minor for a ticket of their own. A report of a known one joins it, so the
 * count says how often it was seen. The janitor closes one that a single
 * session saw and none reported again for `janitor.findingDays` (`expire`), and
 * the clerk one that a ticket took in, once that ticket's PR merged (`settle`).
 */

/** From no rating to the highest: a repeat only ever moves a finding to the right. */
export const FINDING_PRIORITIES = ["unrated", "lowest", "low"] as const;
export type FindingPriority = (typeof FINDING_PRIORITIES)[number];

const MAX_WHERE = 300;

const findingSchema = z.strictObject({
  id: z.string().regex(/^N-[0-9a-f]{6}$/),
  /** owner/repo in lower case. */
  repo: z.string().min(1),
  priority: z.enum(FINDING_PRIORITIES),
  /** Relative to the repo's root. Only stored and compared, never opened. */
  file: z.string().min(1),
  line: z.int().min(1).optional(),
  what: z.string().min(1),
  /** One item per session that reported it, the first one first. `last` is when that session last reported it again. */
  seen: z.array(z.strictObject({ at: z.iso.datetime(), session: z.string().min(1), ticket: z.string().optional(), last: z.iso.datetime().optional() })).min(1),
  dismissed: z.strictObject({ at: z.iso.datetime(), by: z.string().min(1), reason: z.string().min(1) }).optional(),
  /**
   * A promotion to a ticket (`klyro finding promote`). `at` is set only once
   * the issue is linked to the track, so a record without it is unfinished.
   */
  promoted: z
    .strictObject({
      /** owner/repo#n */
      track: z.string().min(1),
      by: z.string().min(1),
      startedAt: z.iso.datetime(),
      /** The issue body as computed when the record was written, and its sha256 in hex. */
      body: z.string().min(1),
      bodyHash: z.string().regex(/^[0-9a-f]{64}$/),
      /** owner/repo#n */
      issue: z.string().min(1).optional(),
      url: z.string().min(1).optional(),
      at: z.iso.datetime().optional(),
    })
    .optional(),
  /** Closed by the janitor: when, and `janitor.findingDays` then. A new report or a dismiss removes it. */
  expired: z.strictObject({ at: z.iso.datetime(), days: z.int().min(1) }).optional(),
  /** The ticket whose brief took it in (`klyro finding take`), as `formatTicketRef` writes it; `at` is just before that ticket was read. Still open. */
  taken: z.strictObject({ ticket: z.string().min(1), by: z.string().min(1), at: z.iso.datetime() }).optional(),
  /** Closed by the clerk: the ticket that took it in, and its merged PR. A new report removes it. */
  fixed: z.strictObject({ ticket: z.string().min(1), pr: z.string().min(1), at: z.iso.datetime() }).optional(),
});
const fileSchema = z.strictObject({ version: z.literal(1), findings: z.array(findingSchema) });

export type LoggedFinding = z.infer<typeof findingSchema>;

export type TakenLink = NonNullable<LoggedFinding["taken"]>;

/** A finding right after a report, which opens an expired or a fixed one: never either. */
export type ReportedFinding = Omit<LoggedFinding, "expired" | "fixed"> & { readonly expired?: never; readonly fixed?: never };

export interface NewFinding {
  readonly repo: string;
  readonly priority: FindingPriority;
  readonly file: string;
  readonly line?: number;
  readonly what: string;
  readonly session: string;
  readonly ticket?: string;
}

export function findingsFile(stateDir: string): string {
  return join(stateDir, "findings.json");
}

/** The lock options of `findings.lock`, shared by the per-finding promote lock. */
export const FINDINGS_LOCK = { waitMs: 60_000, retryMs: 100 } as const;

/** The pattern of a finding id, for a regular expression that holds one. */
export const FINDING_ID_PATTERN = "N-[0-9a-f]{6}";
/** A finding id; it names a lock file, so nothing else passes. */
export const FINDING_ID = new RegExp(`^${FINDING_ID_PATTERN}$`);

/** The lock a promotion holds for its whole run, and a dismiss of an unfinished one waits for. */
export function promoteLockFile(stateDir: string, id: string): string {
  if (!FINDING_ID.test(id)) throw notListed(id);
  return join(stateDir, `findings-promote-${id}.lock`);
}

/** Where a finding stands: dismissed, promoted with the issue linked, fixed, expired, or still open, in a ticket or not. The CLI and the MCP server both read it. */
export function findingState(finding: ReportedFinding): "open" | "dismissed" | "promoted";
export function findingState(finding: LoggedFinding): "open" | "dismissed" | "promoted" | "fixed" | "expired";
export function findingState(finding: LoggedFinding | ReportedFinding): "open" | "dismissed" | "promoted" | "fixed" | "expired" {
  if (finding.dismissed !== undefined) return "dismissed";
  if (finding.promoted?.at !== undefined) return "promoted";
  if (finding.fixed !== undefined) return "fixed";
  return finding.expired !== undefined ? "expired" : "open";
}

/** Throws when a finding expired: one is promoted only once a new report opened it again. */
export function refuseExpired(finding: LoggedFinding): void {
  if (finding.expired === undefined) return;
  throw new Error(`${finding.id} expired on ${new Date(finding.expired.at).toISOString().slice(0, 10)}; report it again with klyro finding add to open it.`);
}

/** Throws when a merged PR fixed the finding: it is closed until a new report opens it again. */
export function refuseFixed(finding: LoggedFinding): void {
  if (finding.fixed !== undefined) throw new Error(`${finding.id} is already fixed by ${finding.fixed.pr}, for ${finding.fixed.ticket}`);
}

/** Throws when a ticket took the finding in: it needs no ticket of its own. */
export function refuseTaken(finding: LoggedFinding): void {
  if (finding.taken === undefined) return;
  throw new Error(`${finding.id} is in ${finding.taken.ticket}; release it first with klyro finding release ${finding.id}`);
}

/** The error for an id that is in no finding, or is none. */
export function notListed(id: string): Error {
  return new Error(`${safeText(id)} is not a finding; see klyro finding list`);
}

/** Throws what `check` throws, with a note that a command on several findings then changed none of them. */
export function allOrNone<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    throw new Error(`${(error as Error).message}; nothing was changed`, { cause: error });
  }
}

/** Whether a stored ref names `ticket`; one that does not parse names none. */
export function namesTicket(text: string, ticket: TicketRef): boolean {
  try {
    return sameTicket(parseTicketRef(text), ticket);
  } catch {
    return false;
  }
}

/** Dismissed, promoted with the issue linked, fixed, or expired. */
export function isClosed(finding: LoggedFinding): boolean {
  return findingState(finding) !== "open";
}

/** Reads `--priority`. */
export function parsePriority(text: string): FindingPriority {
  const priority = FINDING_PRIORITIES.find((p) => p === text);
  if (priority === undefined) {
    throw new Error(`--priority must be low, lowest or unrated, not "${safeText(text)}": medium and above belongs in a ticket, so name it on a FOLLOW-UP: line`);
  }
  return priority;
}

/** Reads `--where`: a path inside the repo, with an optional line number. */
export function parseWhere(text: string): { file: string; line?: number } {
  const refuse = (why: string) => new Error(`--where "${safeText(text)}" ${why}: use a path from the repo's root, such as src/a.ts or src/a.ts:12`);
  const where = text.startsWith("./") ? text.slice(2) : text;
  if ([...where].length > MAX_WHERE) throw refuse(`is longer than ${MAX_WHERE} characters`);
  if (hasUnsafeChar(where)) throw refuse("holds a control or hidden character");
  const colon = where.lastIndexOf(":");
  const file = colon === -1 ? where : where.slice(0, colon);
  if (file.includes(":")) throw refuse("holds more than one `:`");
  if (file.startsWith("~") || file.split("/").some((part) => part === "" || part === "." || part === "..")) throw refuse("is not a path inside the repo");
  if (colon === -1) return { file };
  const digits = where.slice(colon + 1);
  const line = Number(digits);
  if (!/^\d+$/.test(digits) || !Number.isSafeInteger(line) || line < 1) throw refuse("has no whole line number from 1 up after the `:`");
  return { file, line };
}

function firstSeen(finding: LoggedFinding): number {
  return Date.parse(finding.seen[0]?.at ?? "");
}

/** An unrated finding still needs a look, a lowest one does not. */
const LIST_ORDER: readonly FindingPriority[] = ["low", "unrated", "lowest"];

function listOrder(a: LoggedFinding, b: LoggedFinding): number {
  return LIST_ORDER.indexOf(a.priority) - LIST_ORDER.indexOf(b.priority) || b.seen.length - a.seen.length || firstSeen(a) - firstSeen(b);
}

/** Since when nobody reported an open finding again, epoch ms; undefined for one that never expires: several sessions saw it, a ticket took it in, or it has a promotion, finished or not. */
function quietSince(finding: LoggedFinding): number | undefined {
  const [only, ...others] = finding.seen;
  if (isClosed(finding) || finding.promoted !== undefined || finding.taken !== undefined || only === undefined || others.length > 0) return undefined;
  return Date.parse(only.last ?? only.at);
}

/** findings.json is there but could not be read or parsed. */
export class FindingsUnreadableError extends Error {}

/** A finding `expire` closed, or would close: its id and the whole days since its last report. */
export interface ExpiredFinding {
  readonly id: string;
  readonly days: number;
}

/** What the clerk decided about one link: the PR that merged, or none when the ticket closed without a merge. */
export interface Settlement {
  readonly id: string;
  /** The link as the clerk read it; another one by now is left alone. */
  readonly taken: TakenLink;
  readonly pr?: string;
}

export class FindingStore {
  constructor(private readonly deps: { readonly stateDir: string; readonly clock: Clock }) {}

  /** Records a finding, or counts it on the one it repeats; an expired or fixed one is open again. */
  async add(input: NewFinding): Promise<{ finding: ReportedFinding; repeat: boolean }> {
    const what = cleanText(input.what, "the finding's text");
    if (hasUnsafeChar(what)) throw new Error("the finding's text holds a control or hidden character");
    return this.change((findings) => {
      const sighting = { at: this.now(), session: input.session, ...(input.ticket !== undefined ? { ticket: input.ticket } : {}) };
      const known = findRepeated(findings, input.repo, input.file, what);
      if (known !== undefined) {
        if (input.line !== undefined) known.line = input.line;
        if (FINDING_PRIORITIES.indexOf(input.priority) > FINDING_PRIORITIES.indexOf(known.priority)) known.priority = input.priority;
        const own = known.seen.find((s) => s.session === input.session);
        if (own === undefined) known.seen.push(sighting);
        else own.last = sighting.at;
        delete known.expired;
        delete known.fixed;
        const { expired: _, fixed: __, ...reported } = known;
        return { finding: reported, repeat: true };
      }
      const finding: ReportedFinding = {
        id: newId(findings),
        repo: input.repo,
        priority: input.priority,
        file: input.file,
        ...(input.line !== undefined ? { line: input.line } : {}),
        what,
        seen: [sighting],
      };
      findings.push(finding);
      return { finding, repeat: false };
    });
  }

  /** Open findings, the ones most worth a look first; with `all`, closed ones too. */
  async list(options: { repo?: string; all?: boolean } = {}): Promise<LoggedFinding[]> {
    const findings = await this.read();
    return findings.filter((f) => (options.all === true || !isClosed(f)) && (options.repo === undefined || f.repo === options.repo)).sort(listOrder);
  }

  /**
   * Closes the open findings one session saw and none reported again for
   * `days` days, in one write; writes nothing when there are none. A dry run
   * only says which. It reads dates, counts and records, never a text. It
   * closes none unless `days` is a whole number from 1 up: 0 is off, and the
   * file's schema refuses anything else.
   */
  async expire(days: number, options: { dryRun?: boolean } = {}): Promise<ExpiredFinding[]> {
    if (!Number.isSafeInteger(days) || days < 1) return [];
    const due = (findings: readonly LoggedFinding[]) => {
      const now = this.deps.clock.now();
      return findings.flatMap((finding) => {
        const since = quietSince(finding);
        return since !== undefined && now - since >= days * DAY ? [{ finding, days: Math.floor((now - since) / DAY) }] : [];
      });
    };
    const shown = (list: ReturnType<typeof due>) => list.map((d) => ({ id: d.finding.id, days: d.days }));
    if (options.dryRun === true) return shown(due(await this.read()));
    const closed = await this.changeSome((findings) => {
      const closing = due(findings);
      for (const { finding } of closing) finding.expired = { at: this.now(), days };
      return closing;
    });
    return shown(closed);
  }

  /**
   * Dismisses findings with one reason, all of them or none when one is
   * refused, and returns them. One with an unfinished promotion is dismissed
   * only on its own: it waits for a running promote first, and keeps its
   * record, issue included.
   */
  async dismiss(ids: readonly string[], reason: string, by: string): Promise<LoggedFinding[]> {
    const why = cleanText(reason, "--reason");
    const wanted = [...new Set(ids)];
    const [id, ...others] = wanted;
    if (id === undefined) return [];
    const several = others.length > 0;
    const checked = <T>(check: () => T): T => (several ? allOrNone(check) : check());
    for (const each of wanted) {
      checked(() => {
        if (!FINDING_ID.test(each)) throw notListed(each);
      });
    }
    const dismiss = () =>
      this.change((findings) => {
        const closing = wanted.map((each) => checked(() => dismissable(findings, each, several)));
        const at = this.now();
        for (const finding of closing) {
          finding.dismissed = { at, by, reason: why };
          delete finding.taken;
          // Dismissed by a person now, so a later report no longer opens it.
          delete finding.expired;
        }
        return closing;
      });
    if (several) return dismiss();
    const known = await this.get(id);
    if (known?.promoted === undefined || known.promoted.at !== undefined) return dismiss();
    try {
      return await withLock(promoteLockFile(this.deps.stateDir, id), { clock: this.deps.clock, ...FINDINGS_LOCK }, dismiss);
    } catch (error) {
      if (error instanceof LockTimeoutError) throw new Error(`a promote of ${id} is still running; run klyro finding dismiss again once it ends`, { cause: error });
      throw error;
    }
  }

  /**
   * Links open findings to the ticket whose brief took them in, all of them or
   * none when one is refused, and returns those that were not in it yet. `since` is when the ticket's read began, epoch ms,
   * so a merge between that read and this write still counts for the link.
   */
  async take(ticket: TicketRef, ids: readonly string[], by: string, since: number): Promise<string[]> {
    const name = formatTicketRef(ticket);
    const wanted = [...new Set(ids)];
    const linked = await this.changeSome((findings) => {
      const linking = wanted.flatMap((id) => {
        const finding = findings.find((f) => f.id === id);
        if (finding === undefined) throw notListed(id);
        refuseUntakable(finding, ticket);
        return finding.taken === undefined ? [finding] : [];
      });
      for (const finding of linking) finding.taken = { ticket: name, by, at: new Date(since).toISOString() };
      return linking;
    });
    return linked.map((f) => f.id);
  }

  /** Removes a finding's link to its ticket. */
  async release(id: string): Promise<void> {
    await this.changeSome((findings) => {
      const finding = findings.find((f) => f.id === id);
      if (finding === undefined) throw notListed(id);
      if (finding.taken === undefined) throw new Error(`${id} is in no ticket`);
      delete finding.taken;
      return [finding];
    });
  }

  /**
   * Ends the links the clerk settled, in one write, and returns those it ended:
   * fixed by the merged PR, or open again without one. A link that was released
   * or changed since the clerk read it stays. A dry run only says which.
   */
  async settle(settlements: readonly Settlement[], options: { dryRun?: boolean } = {}): Promise<Settlement[]> {
    const still = (findings: readonly LoggedFinding[]) =>
      settlements.flatMap((settlement) => {
        const finding = findings.find((f) => f.id === settlement.id);
        return finding !== undefined && isDeepStrictEqual(finding.taken, settlement.taken) ? [{ finding, settlement }] : [];
      });
    if (settlements.length === 0) return [];
    if (options.dryRun === true) return still(await this.read()).map((s) => s.settlement);
    const settled = await this.changeSome((findings) => {
      const ending = still(findings);
      for (const { finding, settlement } of ending) {
        delete finding.taken;
        if (settlement.pr !== undefined) finding.fixed = { ticket: settlement.taken.ticket, pr: settlement.pr, at: this.now() };
      }
      return ending;
    });
    return settled.map((s) => s.settlement);
  }

  /** One finding as stored, read without the lock. */
  async get(id: string): Promise<LoggedFinding | undefined> {
    return (await this.read()).find((f) => f.id === id);
  }

  private now(): string {
    return new Date(this.deps.clock.now()).toISOString();
  }

  /** Reads the list under the lock, so it sees no write half done, and writes nothing. */
  async readLocked<T>(fn: (findings: readonly LoggedFinding[]) => T): Promise<T> {
    return this.locked(async () => fn(await this.read()));
  }

  /** Changes the list under the lock; when `fn` throws, nothing is written. */
  async change<T>(fn: (findings: LoggedFinding[]) => T): Promise<T> {
    return this.locked(async () => {
      const findings = await this.read();
      const result = fn(findings);
      await this.write(findings);
      return result;
    });
  }

  /** As `change`, for an `fn` that returns what it changed: writes nothing when that is empty. */
  private async changeSome<T>(fn: (findings: LoggedFinding[]) => T[]): Promise<T[]> {
    return this.locked(async () => {
      const findings = await this.read();
      const changed = fn(findings);
      if (changed.length > 0) await this.write(findings);
      return changed;
    });
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(join(this.deps.stateDir, "findings.lock"), { clock: this.deps.clock, ...FINDINGS_LOCK }, fn);
  }

  private write(findings: readonly LoggedFinding[]): Promise<void> {
    return writeFileAtomic(findingsFile(this.deps.stateDir), `${JSON.stringify({ version: 1, findings }, null, 2)}\n`);
  }

  private async read(): Promise<LoggedFinding[]> {
    const file = findingsFile(this.deps.stateDir);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw new FindingsUnreadableError((error as Error).message, { cause: error });
    }
    const broken = (why: string) => new FindingsUnreadableError(`${file} cannot be read as Klyro's findings, so nothing was changed; fix it or move it away: ${safeText(why)}`);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw broken((error as Error).message);
    }
    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) throw broken(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return parsed.data.findings;
  }
}

/** The finding, or why it cannot be dismissed; among several, one with an unfinished promotion cannot. */
function dismissable(findings: readonly LoggedFinding[], id: string, several: boolean): LoggedFinding {
  const finding = findings.find((f) => f.id === id);
  if (finding === undefined) throw notListed(id);
  if (finding.dismissed !== undefined) throw new Error(`${id} is already dismissed: ${safeText(finding.dismissed.reason)}`);
  if (finding.promoted?.at !== undefined) throw new Error(`${id} is already promoted to ${finding.promoted.issue ?? finding.promoted.track}`);
  refuseFixed(finding);
  if (several && finding.promoted !== undefined) throw new Error(`${id} has an unfinished promotion; dismiss it on its own`);
  return finding;
}

/** Throws when the ticket cannot take the finding in: another repo's, closed, being promoted, or in another ticket. */
export function refuseUntakable(finding: LoggedFinding, ticket: TicketRef): void {
  const { id, repo, dismissed, promoted, taken } = finding;
  if (repo !== ticketRepoKey(ticket)) throw new Error(`${id} is a finding of ${safeText(repo)}, not of the repo of ${formatTicketRef(ticket)}`);
  if (dismissed !== undefined) throw new Error(`${id} is dismissed: ${safeText(dismissed.reason)}`);
  if (promoted?.at !== undefined) throw new Error(`${id} is already promoted to ${promoted.issue ?? promoted.track}`);
  if (promoted !== undefined) throw new Error(`${id} has an unfinished promotion to ${promoted.track}; finish it with klyro finding promote, or dismiss the finding`);
  refuseFixed(finding);
  refuseExpired(finding);
  if (taken !== undefined && !namesTicket(taken.ticket, ticket)) refuseTaken(finding);
}

/** The finding a new report repeats: the oldest open one, else the oldest closed one. */
function findRepeated(findings: readonly LoggedFinding[], repo: string, file: string, what: string): LoggedFinding | undefined {
  const matches = findings
    .filter((f) => f.repo === repo && f.file === file && (f.what.toLowerCase() === what.toLowerCase() || sharesWords(f.what, what)))
    .sort((a, b) => firstSeen(a) - firstSeen(b));
  return matches.find((f) => !isClosed(f)) ?? matches[0];
}

function newId(findings: readonly LoggedFinding[]): string {
  for (;;) {
    const id = `N-${randomBytes(3).toString("hex")}`;
    if (!findings.some((f) => f.id === id)) return id;
  }
}
