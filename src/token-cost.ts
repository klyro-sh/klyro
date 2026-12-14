import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { KlyroEvent } from "./events/bus.js";
import { isNotFound } from "./fsutil.js";
import { ticketFromPathSegments, ticketIdentity } from "./refs.js";
import { safeText } from "./text.js";
import { listTranscripts, parseTranscriptLine, projectFolderName, type TranscriptFile } from "./transcripts.js";

const DAY = 24 * 60 * 60_000;

/** The roles' rows, always shown and in this order. */
const ROLES = ["Manager", "Worker", "Triage"] as const;
type Role = (typeof ROLES)[number];

export interface Spend {
  readonly requests: number;
  /** Input tokens read for the first time, those written to the cache included. */
  readonly newInput: number;
  readonly cachedInput: number;
  readonly output: number;
}

export interface TokenCostRow {
  /** A role, or `helper: <type>` with the type cleaned for a table. */
  readonly label: string;
  readonly now: Spend;
  readonly before: Spend;
}

/** What workers spent between their PR's `pr-opened` and `merged` events. */
export interface WaitingSpend {
  readonly tokens: number;
  readonly tickets: number;
}

export interface TokenCost {
  readonly rows: readonly TokenCostRow[];
  readonly merged: number;
  readonly waiting: { readonly now: WaitingSpend; readonly before: WaitingSpend };
  /** Tickets claimed or merged in the period with no worker transcript, as the events write them. */
  readonly unknown: readonly string[];
  /** How many such tickets the earlier period has. */
  readonly unknownBefore: number;
  /** Transcripts and folders that could not be read. */
  readonly unreadable: number;
}

/** Why nothing could be read: the error code and the folder. */
export interface TokenCostUnavailable {
  readonly unavailable: string;
}

/** One model request, with the numbers the report sums. */
interface Request {
  readonly key: string;
  readonly at: number;
  readonly newInput: number;
  readonly cachedInput: number;
  readonly output: number;
}

/** One transcript that counts: whose row it belongs to, and its requests. */
interface Source {
  readonly file: string;
  /** When its session's own transcript starts; the earlier session keeps a request two files hold. */
  readonly sessionStart: number;
  readonly label: string;
  /** The worker's ticket, lower case; a helper has the ticket of the worker that started it. */
  readonly ticket?: string;
  readonly requests: readonly Request[];
}

interface TicketSpan {
  /** As the event writes it. */
  readonly name: string;
  opened?: number;
  merged?: number;
  /** When it was claimed or merged, every time. */
  readonly active: number[];
}

/**
 * Sums what Klyro's sessions spent in the last `days` days and the `days`
 * before, from Claude Code's transcripts. Only numbers, timestamps, request
 * ids, the working folder and a helper's type are taken from them.
 */
export async function readTokenCost(input: {
  readonly projectsDir: string;
  readonly stateDir: string;
  readonly events: readonly KlyroEvent[];
  readonly now: number;
  readonly days: number;
}): Promise<TokenCost | TokenCostUnavailable> {
  const { now, stateDir, projectsDir } = input;
  const from = now - input.days * DAY;
  const before = from - input.days * DAY;
  const inNow = (at: number | undefined): boolean => at !== undefined && at >= from && at < now;
  const inBefore = (at: number | undefined): boolean => at !== undefined && at >= before && at < from;

  const tickets = ticketSpans(input.events);
  const named = resolve(stateDir);
  const roots = [...new Set([named, await realpath(named).catch(() => named)])];
  const needed = [...tickets].filter(([, t]) => t.active.some((at) => inNow(at) || inBefore(at))).map(([key]) => key);

  const reader = new TranscriptReader(roots, before);
  const problem = await reader.read(projectsDir, needed);
  if (problem !== undefined) return { unavailable: problem };

  const rows = new Map<string, { now: Spend; before: Spend }>(ROLES.map((role) => [role, { now: ZERO, before: ZERO }]));
  const waitingTokens = new Map<string, number>();
  const seen = new Set<string>();
  for (const source of reader.sources.sort((a, b) => a.sessionStart - b.sessionStart || (a.file < b.file ? -1 : 1))) {
    const span = source.ticket === undefined ? undefined : tickets.get(source.ticket);
    for (const request of source.requests) {
      if (seen.has(request.key)) continue;
      seen.add(request.key);
      const period = inNow(request.at) ? "now" : inBefore(request.at) ? "before" : undefined;
      if (period !== undefined) {
        const row = rows.get(source.label) ?? { now: ZERO, before: ZERO };
        rows.set(source.label, { ...row, [period]: add(row[period], { requests: 1, ...request }) });
      }
      if (source.ticket !== undefined && span?.opened !== undefined && span.merged !== undefined && request.at >= span.opened && request.at < span.merged) {
        waitingTokens.set(source.ticket, (waitingTokens.get(source.ticket) ?? 0) + total({ requests: 1, ...request }));
      }
    }
  }

  const waiting = (inPeriod: (at: number | undefined) => boolean): WaitingSpend => {
    const counted = [...tickets].filter(([key, t]) => inPeriod(t.merged) && t.opened !== undefined && reader.tickets.has(key));
    return { tokens: counted.reduce((sum, [key]) => sum + (waitingTokens.get(key) ?? 0), 0), tickets: counted.length };
  };
  const missing = (inPeriod: (at: number) => boolean): string[] =>
    [...tickets].filter(([key, t]) => t.active.some(inPeriod) && !reader.tickets.has(key)).map(([, t]) => t.name);

  const helpers = [...rows].filter(([label]) => !(ROLES as readonly string[]).includes(label));
  helpers.sort(([a, x], [b, y]) => total(y.now) - total(x.now) || (a < b ? -1 : 1));
  return {
    rows: [...ROLES.map((role) => ({ label: role, ...(rows.get(role) ?? { now: ZERO, before: ZERO }) })), ...helpers.map(([label, row]) => ({ label, ...row }))],
    merged: [...tickets.values()].filter((t) => inNow(t.merged)).length,
    waiting: { now: waiting(inNow), before: waiting(inBefore) },
    unknown: missing(inNow),
    unknownBefore: missing(inBefore).length,
    unreadable: reader.unreadable,
  };
}

/** The report as Markdown lines, for the scorecard and `klyro stats --cost`. */
export function tokenCostLines(cost: TokenCost | TokenCostUnavailable): string[] {
  if ("unavailable" in cost) return [`Not available: ${cost.unavailable}.`];
  const all = cost.rows.reduce((sum, row) => ({ now: add(sum.now, row.now), before: add(sum.before, row.before) }), { now: ZERO, before: ZERO });
  const line = ({ label, now, before }: TokenCostRow): string => {
    const perTicket = cost.merged === 0 ? "n/a" : short(total(now) / cost.merged);
    return `| ${[label, short(now.requests), short(now.newInput), short(now.cachedInput), short(now.output), short(total(now)), perTicket, short(total(before))].join(" | ")} |`;
  };
  const { now, before } = cost.waiting;
  return [
    "| Role | Requests | New input | Cached input | Output | Total | Per merged ticket | Total before |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...cost.rows.map(line),
    line({ label: "All", ...all }),
    "",
    `Spent by workers after their PR was ready and before it merged: ${short(now.tokens)} tokens on ${now.tickets} merged tickets (before: ${short(before.tokens)} on ${before.tickets}).`,
    ...(cost.unknown.length > 0 ? ["", `Spend unknown, no transcript found: ${cost.unknown.map(safeText).join(", ")}.`] : []),
    ...(cost.unknownBefore > 0 ? ["", `The period before is incomplete: no transcript found for ${count(cost.unknownBefore, "ticket")}.`] : []),
    ...(cost.unreadable > 0 ? ["", `${count(cost.unreadable, "transcript")} could not be read.`] : []),
  ];
}

const ZERO: Spend = { requests: 0, newInput: 0, cachedInput: 0, output: 0 };

function add(a: Spend, b: Spend): Spend {
  return { requests: a.requests + b.requests, newInput: a.newInput + b.newInput, cachedInput: a.cachedInput + b.cachedInput, output: a.output + b.output };
}

function total(spend: Spend): number {
  return spend.newInput + spend.cachedInput + spend.output;
}

function short(value: number): string {
  const n = Math.round(value);
  if (n >= 10_000_000) return `${Math.round(n / 1_000_000)}M`;
  return n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n);
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** Each ticket's first `pr-opened` and `merged` events, as the scorecard's stage times take them, by its lower-case name. */
function ticketSpans(events: readonly KlyroEvent[]): Map<string, TicketSpan> {
  const tickets = new Map<string, TicketSpan>();
  for (const event of events) {
    if (event.ticket === undefined || (event.type !== "claimed" && event.type !== "pr-opened" && event.type !== "merged")) continue;
    const key = event.ticket.toLowerCase();
    const ticket = tickets.get(key) ?? { name: event.ticket, active: [] };
    tickets.set(key, ticket);
    const at = Date.parse(event.at);
    if (event.type === "pr-opened") ticket.opened ??= at;
    else ticket.active.push(at);
    if (event.type === "merged") ticket.merged ??= at;
  }
  return tickets;
}

/** Reads the transcripts of Klyro's own sessions, one file at a time: they can be large. */
class TranscriptReader {
  readonly sources: Source[] = [];
  /** Tickets with a worker transcript, lower case. */
  readonly tickets = new Set<string>();
  unreadable = 0;

  /**
   * `roots`: the state folder as named and by its real path. A file last
   * changed before `since` is not summed.
   */
  constructor(
    private readonly roots: readonly string[],
    private readonly since: number,
  ) {}

  /** Reads every project folder that may be Klyro's; returns the reason when the projects folder itself cannot be listed. */
  async read(projectsDir: string, needed: readonly string[]): Promise<string | undefined> {
    let names: string[];
    try {
      names = (await readdir(projectsDir, { withFileTypes: true })).filter((e) => !e.isFile()).map((e) => e.name);
    } catch (error) {
      const folder = safeText(projectsDir);
      if (isNotFound(error)) return `there is no Claude Code transcripts folder at ${folder} (ENOENT); check CLAUDE_CONFIG_DIR if Claude Code keeps its files elsewhere`;
      return `Claude Code's transcripts folder ${folder} cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}); check its permissions`;
    }
    const prefixes = this.roots.flatMap((root) => ["managers", "worktrees", "triage"].map((folder) => projectFolderName(join(root, folder))));
    // Where the worker of a ticket in either period runs: there an old transcript is still read, to know that it exists.
    const ticketFolders = new Set(this.roots.flatMap((root) => needed.map((ticket) => projectFolderName(join(root, "worktrees", ticket.replace("#", "/"))))));
    for (const name of names) {
      if (!prefixes.some((prefix) => name.startsWith(prefix))) continue;
      const sessions = new Map<string, TranscriptFile[]>();
      for (const found of await listTranscripts(join(projectsDir, name), (error) => this.failed(error))) {
        sessions.set(found.session, [...(sessions.get(found.session) ?? []), found]);
      }
      for (const files of sessions.values()) await this.readSession(files, ticketFolders.has(name));
    }
    return undefined;
  }

  private async readSession(files: readonly TranscriptFile[], always: boolean): Promise<void> {
    // Without the session's own transcript nothing says where it ran.
    const own = files.find((f) => !f.helper)?.file;
    if (own === undefined) return;
    const ownIsNew = await this.isNew(own);
    if (ownIsNew === undefined) return;
    const helpers: string[] = [];
    for (const { file, helper } of files) if (helper && (await this.isNew(file))) helpers.push(file);
    if (!ownIsNew && helpers.length === 0 && !always) return;

    const session = await this.parse(own);
    const place = session?.cwd === undefined ? undefined : this.place(session.cwd);
    if (session === undefined || place === undefined) return;
    if (place.ticket !== undefined) this.tickets.add(place.ticket);
    const shared = { sessionStart: session.firstAt, ...(place.ticket !== undefined ? { ticket: place.ticket } : {}) };
    if (ownIsNew) this.sources.push({ ...shared, file: own, label: place.role, requests: session.requests });
    for (const file of helpers) {
      const helper = await this.parse(file);
      if (helper !== undefined) this.sources.push({ ...shared, file, label: `helper: ${await helperType(file)}`, requests: helper.requests });
    }
  }

  /** Undefined when the file cannot be looked at; it is then already counted. */
  private async isNew(file: string): Promise<boolean | undefined> {
    try {
      return (await stat(file)).mtimeMs >= this.since;
    } catch (error) {
      this.failed(error);
      return undefined;
    }
  }

  private async parse(file: string): Promise<ParsedTranscript | undefined> {
    try {
      return parseTranscript(await readFile(file, "utf8"));
    } catch (error) {
      this.failed(error);
      return undefined;
    }
  }

  /** Something that is not there (a session without helpers, a file Claude Code just deleted) is no error. */
  private failed(error: unknown): void {
    if (!isNotFound(error)) this.unreadable += 1;
  }

  /** Whose session ran in `cwd`. It is only compared as text, never opened. */
  private place(cwd: string): { readonly role: Role; readonly ticket?: string } | undefined {
    for (const root of this.roots) {
      if (!cwd.startsWith(`${root}${sep}`)) continue;
      const [folder, ...rest] = cwd.slice(root.length + 1).split(sep);
      if (folder === "triage") return { role: "Triage" };
      // A cwd deeper than the ticket's own folder is still its session's.
      const ticket = ticketFromPathSegments("github", rest.slice(0, 3));
      if (ticket === undefined) continue;
      if (folder === "managers") return { role: "Manager" };
      if (folder === "worktrees") return { role: "Worker", ticket: ticketIdentity(ticket) };
    }
    return undefined;
  }
}

interface ParsedTranscript {
  readonly cwd?: string;
  readonly firstAt: number;
  readonly requests: readonly Request[];
}

function parseTranscript(text: string): ParsedTranscript {
  let cwd: string | undefined;
  let firstAt = Number.POSITIVE_INFINITY;
  const requests: Request[] = [];
  for (const line of text.split("\n")) {
    const record = parseTranscriptLine(line);
    if (record === undefined) continue;
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
    if (!Number.isFinite(at)) continue;
    firstAt = Math.min(firstAt, at);
    if (cwd === undefined && typeof record.cwd === "string") cwd = record.cwd;
    const usage = record.message?.usage;
    if (record.type !== "assistant" || typeof usage !== "object" || usage === null) continue;
    const key = typeof record.requestId === "string" ? `request ${record.requestId}` : typeof record.message?.id === "string" ? `message ${record.message.id}` : undefined;
    if (key === undefined) continue;
    requests.push({
      key,
      at,
      newInput: tokens(usage.input_tokens) + tokens(usage.cache_creation_input_tokens),
      cachedInput: tokens(usage.cache_read_input_tokens),
      output: tokens(usage.output_tokens),
    });
  }
  return { firstAt, requests, ...(cwd !== undefined ? { cwd } : {}) };
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** A helper's type from the `agent-<id>.meta.json` beside its transcript, cut and escaped for a Markdown table. */
async function helperType(transcript: string): Promise<string> {
  let type: unknown;
  try {
    type = (JSON.parse(await readFile(transcript.replace(/\.jsonl$/, ".meta.json"), "utf8")) as { agentType?: unknown } | null)?.agentType;
  } catch {
    // Missing or broken: its tokens still count.
  }
  if (typeof type !== "string" || type.trim() === "") return "unknown";
  return safeText([...type.slice(0, 120)].slice(0, 60).join("").replaceAll("\\", "\\\\").replaceAll("|", "\\|"));
}
