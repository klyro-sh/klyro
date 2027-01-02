import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { type AskRun, readAskRuns } from "./ask-runs.js";
import type { KlyroEvent } from "./events/bus.js";
import { isNotFound } from "./fsutil.js";
import { countResult, groupHelperRuns, type HelperRunGroup, readHelperRuns } from "./helper-runs.js";
import { parseTicketRef, ticketAtPath, ticketIdentity, ticketPathSegments } from "./refs.js";
import { TRANSCRIPT_ROLES, type TranscriptRole, type TranscriptSources } from "./runtimes/index.js";
import type { TranscriptFile, TranscriptSource, UsageLine } from "./runtimes/types.js";
import { readSessionRuntimes, type SessionStart } from "./session-runtimes.js";
import { safeText, tableText } from "./text.js";

const DAY = 24 * 60 * 60_000;
/** A request with a larger context than this counts as "Over 200k". */
const LARGE_CONTEXT = 200_000;

/** The roles' rows, always shown and in this order. */
const ROLES = ["Manager", "Worker", "Triage"] as const;
export type Role = (typeof ROLES)[number];
const ROW: Readonly<Record<TranscriptRole, Role>> = { manager: "Manager", worker: "Worker", triage: "Triage" };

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

/** Tokens in units of their model's uncached input token, and the part of them that cached input makes. */
export interface Weighted {
  readonly total: number;
  readonly cached: number;
}

/** What one row's requests on one runtime and model spent. */
export interface RuntimeCostRow extends TokenCostRow {
  /** The runtime id, or `unknown`. */
  readonly runtime: string;
  /** The model id as the transcript source cleaned it, or `unknown`. */
  readonly model: string;
  /** Undefined when the weights of any of its requests are not known. */
  readonly weighted?: { readonly now: Weighted; readonly before: Weighted };
}

/** How large the context of a role's own requests was in one period, and how often its sessions compacted. */
export interface ContextUse {
  /** Those with a context above 0. */
  readonly requests: number;
  /** Their contexts' sum. */
  readonly tokens: number;
  /** Those with a context above 200,000 tokens. */
  readonly over: number;
  /** Undefined when a request ran on a runtime whose transcripts record no compactions. */
  readonly compactions?: {
    readonly count: number;
    /** The median context when a session compacted. */
    readonly before?: number;
    /** The median context of the first request after a compaction. */
    readonly after?: number;
  };
}

export interface ContextRow {
  readonly label: Role;
  readonly now: ContextUse;
  readonly before: ContextUse;
}

/** What workers spent between their PR's `pr-opened` and `merged` events. */
export interface WaitingSpend {
  readonly tokens: number;
  readonly tickets: number;
}

export interface TokenCost {
  readonly rows: readonly TokenCostRow[];
  /** One per role, from its sessions' own transcripts, without their helpers. */
  readonly context: readonly ContextRow[];
  /** The same requests by row, runtime and model: the rows' order, then the most spent first. */
  readonly byRuntime: readonly RuntimeCostRow[];
  /** What the sources that report compactions say about their spend, each once. */
  readonly compactionNotes: readonly string[];
  /** The price lists the weights are from, each once. */
  readonly priceLists: readonly string[];
  readonly merged: number;
  readonly mergedBefore: number;
  readonly waiting: { readonly now: WaitingSpend; readonly before: WaitingSpend };
  /** Tickets claimed or merged in the period with no worker transcript, as the events write them. */
  readonly unknown: readonly string[];
  /** How many such tickets the earlier period has. */
  readonly unknownBefore: number;
  /** Transcripts and folders that could not be read. */
  readonly unreadable: number;
  /** The runtime ids, sorted, whose runtime reports no token usage. */
  readonly noUsage: readonly string[];
  /** The roles on those runtimes: their spend is unknown, never zero. */
  readonly unknownRoles: readonly Role[];
  /** The runtime ids of `unknownRoles`. */
  readonly unknownRoleIds: Readonly<Partial<Record<Role, string>>>;
  /** The period's runs through `klyro helper` that started; their spend is unknown. */
  readonly helperRuns: readonly HelperRunGroup[] | "unreadable";
  /** The one-shot calls of both periods, the most calls in the period first. In no other row or sum. */
  readonly askRuns: readonly AskCostRow[] | "unreadable";
}

/** What the one-shot calls of one purpose, runtime and model spent. */
export interface AskCostRow {
  readonly purpose: AskRun["purpose"];
  readonly runtime: string;
  /** Null when none was configured. */
  readonly model: string | null;
  readonly now: AskUse;
  readonly before: AskUse;
}

/** One-shot calls of one period. */
export interface AskUse {
  readonly calls: number;
  readonly failed: number;
  /** The sum of the calls whose spend is known; its `requests` is how many those are. */
  readonly spent: Spend;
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
  readonly model?: string;
  /** Undefined when its source knows no weights for its model. */
  readonly weighted?: Weighted;
}

/** One compaction, with the sizes of the context around it that are known. */
interface Compaction {
  readonly key: string;
  readonly at: number;
  readonly before?: number;
  /** The context of the first request after it in the same transcript. */
  after?: number;
}

/** One transcript that counts: whose row it belongs to, its requests and its compactions. */
interface Source {
  readonly file: string;
  /** When its session's own transcript starts; the earlier session keeps a request two files hold. */
  readonly sessionStart: number;
  readonly label: string;
  /** The runtime id of its session, or `unknown`; a helper has that of the session that started it. */
  readonly runtime: string;
  /** The worker's ticket, lower case; a helper has the ticket of the worker that started it. */
  readonly ticket?: string;
  readonly requests: readonly Request[];
  readonly compactions: readonly Compaction[];
  /** Whether its transcripts record compactions at all. */
  readonly reportsCompactions: boolean;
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
 * before, from the transcripts of the roles' runtimes. Only numbers (tokens,
 * and the size of the context at a compaction), timestamps, request and
 * compaction ids, the working folder, the model id and a helper's type are
 * taken from them. A role whose runtime has no transcript source is unknown.
 */
export async function readTokenCost(input: {
  readonly transcripts: TranscriptSources;
  readonly stateDir: string;
  readonly events: readonly KlyroEvent[];
  readonly now: number;
  readonly days: number;
}): Promise<TokenCost | TokenCostUnavailable> {
  const { now, stateDir } = input;
  const { sources, noUsage, roleIds } = input.transcripts;
  // With no source at all, nothing is read, so no role's spend is known.
  const unknownRoles = sources.length === 0 ? [...ROLES] : input.transcripts.unknownRoles.map((role) => ROW[role]);
  const from = now - input.days * DAY;
  const before = from - input.days * DAY;
  const inNow = (at: number | undefined): boolean => at !== undefined && at >= from && at < now;
  const inBefore = (at: number | undefined): boolean => at !== undefined && at >= before && at < from;

  const tickets = ticketSpans(input.events);
  const named = resolve(stateDir);
  const roots = [...new Set([named, await realpath(named).catch(() => named)])];
  const needed = [...tickets].filter(([, t]) => t.active.some((at) => inNow(at) || inBefore(at))).map(([key]) => key);

  const reader = new TranscriptReader(roots, before, new Set(unknownRoles), input.transcripts.runtimeIds, sources.length === 0 ? [] : await readSessionRuntimes(stateDir));
  for (const source of sources) {
    const problem = await reader.read(source, needed);
    if (problem !== undefined) return { unavailable: problem };
  }

  const rows = new Map<string, { now: Spend; before: Spend }>(ROLES.map((role) => [role, { now: ZERO, before: ZERO }]));
  const contexts = new Map<string, Record<Period, ContextTally>>(ROLES.map((role) => [role, { now: new ContextTally(), before: new ContextTally() }]));
  const byRuntime = new Map<string, RuntimeCostRow>();
  const waitingTokens = new Map<string, number>();
  const seen = new Set<string>();
  const periodOf = (at: number): Period | undefined => (inNow(at) ? "now" : inBefore(at) ? "before" : undefined);
  for (const source of reader.sources.sort((a, b) => a.sessionStart - b.sessionStart || (a.file < b.file ? -1 : 1))) {
    const span = source.ticket === undefined ? undefined : tickets.get(source.ticket);
    // A helper's row has no context numbers.
    const context = contexts.get(source.label);
    for (const compaction of source.compactions) {
      if (seen.has(compaction.key)) continue;
      seen.add(compaction.key);
      const period = periodOf(compaction.at);
      if (period !== undefined) context?.[period].addCompaction(compaction);
    }
    for (const request of source.requests) {
      if (seen.has(request.key)) continue;
      seen.add(request.key);
      const period = periodOf(request.at);
      if (period !== undefined) {
        context?.[period].addRequest(request, source.reportsCompactions);
        const row = rows.get(source.label) ?? { now: ZERO, before: ZERO };
        rows.set(source.label, { ...row, [period]: add(row[period], { requests: 1, ...request }) });
        const { label, runtime } = source;
        const model = request.model ?? UNKNOWN;
        const key = JSON.stringify([label, runtime, model]);
        const part = byRuntime.get(key) ?? { label, runtime, model, now: ZERO, before: ZERO, weighted: { now: NO_WEIGHT, before: NO_WEIGHT } };
        const { weighted, ...spend } = part;
        byRuntime.set(key, {
          ...spend,
          [period]: add(part[period], { requests: 1, ...request }),
          // One request without weights leaves the row's sum unknown, whatever the others weigh.
          ...(weighted !== undefined && request.weighted !== undefined ? { weighted: { ...weighted, [period]: addWeighted(weighted[period], request.weighted) } } : {}),
        });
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
  const ordered = [...ROLES.map((role) => ({ label: role, ...(rows.get(role) ?? { now: ZERO, before: ZERO }) })), ...helpers.map(([label, row]) => ({ label, ...row }))];
  const position = new Map(ordered.map((row, i) => [row.label, i]));
  const place = (row: RuntimeCostRow): number => position.get(row.label) ?? ordered.length;
  return {
    rows: ordered,
    context: ROLES.map((role) => ({ label: role, now: contexts.get(role)?.now.use() ?? NO_CONTEXT, before: contexts.get(role)?.before.use() ?? NO_CONTEXT })),
    byRuntime: [...byRuntime.values()].sort(
      (a, b) => place(a) - place(b) || total(b.now) - total(a.now) || total(b.before) - total(a.before) || compareText(a.runtime, b.runtime) || compareText(a.model, b.model),
    ),
    compactionNotes: [...new Set(sources.flatMap((source) => (source.reportsCompactions ? (source.compactionNote ?? []) : [])))],
    priceLists: [...new Set(sources.flatMap((source) => source.tokenWeights?.priceList ?? []))],
    merged: [...tickets.values()].filter((t) => inNow(t.merged)).length,
    mergedBefore: [...tickets.values()].filter((t) => inBefore(t.merged)).length,
    waiting: { now: waiting(inNow), before: waiting(inBefore) },
    unknown: missing(inNow),
    unknownBefore: missing(inBefore).length,
    unreadable: reader.unreadable,
    noUsage,
    unknownRoles: ROLES.filter((role) => unknownRoles.includes(role)),
    unknownRoleIds: Object.fromEntries(TRANSCRIPT_ROLES.filter((role) => unknownRoles.includes(ROW[role])).map((role) => [ROW[role], roleIds[role]])),
    helperRuns: await readHelperRuns(stateDir, now, input.days).then((runs) => groupHelperRuns(runs.filter((run) => run.result !== "refused")), () => "unreadable" as const),
    askRuns: await readAskRuns(stateDir, now, 2 * input.days).then((runs) => askCostRows(runs, periodOf), () => "unreadable" as const),
  };
}

function askCostRows(runs: readonly AskRun[], periodOf: (at: number) => Period | undefined): AskCostRow[] {
  const rows = new Map<string, AskCostRow>();
  for (const { at, purpose, runtime, model, result, spent } of runs) {
    const period = periodOf(at);
    if (period === undefined) continue;
    const key = JSON.stringify([purpose, runtime, model]);
    const row = rows.get(key) ?? { purpose, runtime, model, now: NO_ASKS, before: NO_ASKS };
    const use = row[period];
    rows.set(key, {
      ...row,
      [period]: {
        calls: use.calls + 1,
        failed: use.failed + (result === "failed" ? 1 : 0),
        spent: spent === undefined ? use.spent : add(use.spent, { requests: 1, ...spent }),
      },
    });
  }
  return [...rows.values()].sort((a, b) => b.now.calls - a.now.calls || compareText(a.runtime, b.runtime) || compareText(askModel(a), askModel(b)));
}

/** The report as Markdown lines, for the scorecard and `klyro stats --cost`. */
export function tokenCostLines(cost: TokenCost | TokenCostUnavailable): string[] {
  if ("unavailable" in cost) return [`Not available: ${cost.unavailable}.`];
  const unknown = new Set<string>(cost.unknownRoles);
  const known = cost.rows.filter((row) => !unknown.has(row.label));
  const all = known.reduce((sum, row) => ({ now: add(sum.now, row.now), before: add(sum.before, row.before) }), { now: ZERO, before: ZERO });
  const line = ({ label, now, before }: TokenCostRow): string => {
    if (unknown.has(label)) return `| ${[label, ...Array<string>(7).fill("unknown")].join(" | ")} |`;
    const perTicket = cost.merged === 0 ? "n/a" : short(total(now) / cost.merged);
    return `| ${[label, short(now.requests), short(now.newInput), short(now.cachedInput), short(now.output), short(total(now)), perTicket, short(total(before))].join(" | ")} |`;
  };
  const { now, before } = cost.waiting;
  // A worker runtime without usage leaves the workers' spend and their tickets' transcripts unknown, not missing.
  const workersUnknown = unknown.has("Worker");
  const waitingLine = workersUnknown
    ? "Spent by workers after their PR was ready and before it merged: unknown."
    : `Spent by workers after their PR was ready and before it merged: ${short(now.tokens)} tokens on ${now.tickets} merged tickets (before: ${short(before.tokens)} on ${before.tickets}).`;
  return [
    "| Role | Requests | New input | Cached input | Output | Total | Per merged ticket | Total before |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...cost.rows.map(line),
    // With every role unknown nothing was summed, so All is unknown too, never 0.
    known.length === 0 ? `| ${["All", ...Array<string>(7).fill("unknown")].join(" | ")} |` : line({ label: "All", ...all }),
    "",
    waitingLine,
    ...(cost.unknown.length > 0 && !workersUnknown ? ["", `Spend unknown, no transcript found: ${cost.unknown.map(safeText).join(", ")}.`] : []),
    ...(cost.unknownBefore > 0 && !workersUnknown ? ["", `The period before is incomplete: no transcript found for ${count(cost.unknownBefore, "ticket")}.`] : []),
    ...(cost.unreadable > 0 ? ["", `${count(cost.unreadable, "transcript")} could not be read.`] : []),
    ...(cost.noUsage.length > 0 ? ["", `Spend unknown, runtime ${cost.noUsage.map(safeText).join(", ")} reports no token usage.`] : []),
    ...helperRunsLine(cost.helperRuns),
    ...askRunsLines(cost.askRuns),
    ...contextLines(cost),
    ...byRuntimeLines(cost),
  ];
}

/** The spend no transcript shows: a helper run through `klyro helper` saves none. */
function helperRunsLine(groups: TokenCost["helperRuns"]): string[] {
  const line = (text: string) => ["", `Spend unknown, helpers run through klyro helper: ${text}.`];
  if (groups === "unreadable") return line("helper-runs.jsonl could not be read");
  if (groups.length === 0) return [];
  const part = ({ helper, runtime, runs }: HelperRunGroup): string => {
    const failed = countResult(runs, "failed");
    return `${helper} on ${runtime} (${count(runs.length, "run")}${failed > 0 ? `, ${failed} failed` : ""})`;
  };
  return line(groups.map(part).join(", "));
}

const PURPOSES: Readonly<Record<AskRun["purpose"], string>> = { "blind-pick": "blind pick", lookout: "lookout" };
/** The most rows of "One-shot calls", since a session can write lines with any model into the record. */
const ASK_ROWS = 20;

/** The one-shot calls, which leave no transcript; nothing when none was recorded in either period. */
function askRunsLines(rows: TokenCost["askRuns"]): string[] {
  if (rows === "unreadable") return ["", "Spend unknown, one-shot calls: ask-runs.jsonl could not be read."];
  if (rows.length === 0) return [];
  const shown = rows.slice(0, ASK_ROWS);
  const allUnknown = ({ calls, spent }: AskUse): boolean => calls > 0 && spent.requests === 0;
  const someUnknown = ({ calls, spent }: AskUse): boolean => spent.requests > 0 && spent.requests < calls;
  const line = (row: AskCostRow): string => {
    const { purpose, runtime, now, before } = row;
    const { newInput, cachedInput, output } = now.spent;
    const spent = [newInput, cachedInput, output, total(now.spent)].map((n) => (allUnknown(now) ? UNKNOWN : short(n)));
    const totalBefore = allUnknown(before) ? UNKNOWN : `${short(total(before.spent))}${someUnknown(before) ? "+" : ""}`;
    return `| ${[PURPOSES[purpose], tableText(runtime), askModel(row), short(now.calls), short(now.failed), ...spent, totalBefore].join(" | ")} |`;
  };
  return [
    "",
    "One-shot calls:",
    "",
    "| Purpose | Runtime | Model | Calls | Failed | New input | Cached input | Output | Total | Total before |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...shown.map(line),
    ...(rows.length > shown.length ? ["", `and ${rows.length - shown.length} more`] : []),
    ...shown
      .filter(({ now }) => someUnknown(now))
      .flatMap((row) => ["", `Spend unknown for ${row.now.calls - row.now.spent.requests} of ${row.now.calls} calls of the ${PURPOSES[row.purpose]} on ${row.runtime} (${askModel(row)}).`]),
  ];
}

/** The model's name in the report; the reader of the record cleaned it. */
function askModel({ model }: AskCostRow): string {
  return model ?? "default";
}

/** The columns of "Context and compaction" after the role. */
const CONTEXT_COLUMNS: readonly (readonly [string, (use: ContextUse) => string])[] = [
  ["Requests", (use) => short(use.requests)],
  ["Context per request", (use) => (use.requests === 0 ? NOTHING : short(use.tokens / use.requests))],
  ["Over 200k", (use) => share(use.over, use.requests)],
  ["Compactions", ({ compactions }) => (compactions === undefined ? UNKNOWN : short(compactions.count))],
  ["Requests per compaction", ({ requests, compactions }) => (compactions === undefined ? UNKNOWN : compactions.count === 0 ? NOTHING : String(Math.round(requests / compactions.count)))],
  ["Before", ({ compactions }) => (compactions === undefined ? UNKNOWN : shortOrNothing(compactions.before))],
  ["After", ({ compactions }) => (compactions === undefined ? UNKNOWN : shortOrNothing(compactions.after))],
];

/** How large the roles' contexts were, and what their compactions did to them. */
function contextLines(cost: TokenCost): string[] {
  const line = ({ label, now, before }: ContextRow): string => {
    const known = !cost.unknownRoles.includes(label);
    return `| ${[label, ...CONTEXT_COLUMNS.map(([, cell]) => (known ? withBefore(cell(now), cell(before)) : UNKNOWN))].join(" | ")} |`;
  };
  return [
    "",
    "Context and compaction (in brackets: the period before):",
    "",
    `| Role | ${CONTEXT_COLUMNS.map(([name]) => name).join(" | ")} |`,
    `| --- |${" --- |".repeat(CONTEXT_COLUMNS.length)}`,
    ...cost.context.map(line),
    ...cost.compactionNotes.flatMap((note) => ["", note]),
  ];
}

/** The report's last table; nothing when no request was summed, as when every role is unknown. */
function byRuntimeLines(cost: TokenCost): string[] {
  if (cost.byRuntime.length === 0) return [];
  const perTicket = (weighted: Weighted, merged: number): string => (merged === 0 ? NOTHING : short(weighted.total / merged));
  const weightCells = (weighted: RuntimeCostRow["weighted"]): string[] =>
    weighted === undefined
      ? [UNKNOWN, UNKNOWN, UNKNOWN]
      : [
          withBefore(short(weighted.now.total), short(weighted.before.total)),
          withBefore(share(weighted.now.cached, weighted.now.total), share(weighted.before.cached, weighted.before.total)),
          withBefore(perTicket(weighted.now, cost.merged), perTicket(weighted.before, cost.mergedBefore)),
        ];
  const line = ({ label, runtime, model, now, before, weighted }: RuntimeCostRow): string =>
    `| ${[label, tableText(runtime), model, short(now.requests), short(now.newInput), short(now.cachedInput), short(now.output), short(total(now)), ...weightCells(weighted), short(total(before))].join(" | ")} |`;
  const unknownLine = (role: Role): string => `| ${[role, tableText(cost.unknownRoleIds[role] ?? UNKNOWN), ...Array<string>(10).fill(UNKNOWN)].join(" | ")} |`;
  const known = new Map<string, string[]>();
  for (const row of cost.byRuntime) {
    const lines = known.get(row.label) ?? [];
    known.set(row.label, lines);
    lines.push(line(row));
  }
  return [
    "",
    "By runtime and model:",
    "",
    "| Role | Runtime | Model | Requests | New input | Cached input | Output | Total | Weighted | Cached share | Weighted per merged ticket | Total before |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...cost.rows.flatMap(({ label }) => {
      const role = cost.unknownRoles.find((r) => r === label);
      return role !== undefined ? [unknownLine(role)] : (known.get(label) ?? []);
    }),
    ...cost.priceLists.flatMap((list) => ["", `Weighted: in uncached input tokens of the same model, by the ratios of ${list}. Not a price.`]),
    "",
    `Merged tickets: ${cost.merged} (before: ${cost.mergedBefore}).`,
  ];
}

/** A runtime or model nothing names. */
const UNKNOWN = "unknown";
/** A cell with nothing to average or divide. */
const NOTHING = "n/a";

type Period = "now" | "before";

const ZERO: Spend = { requests: 0, newInput: 0, cachedInput: 0, output: 0 };

const NO_ASKS: AskUse = { calls: 0, failed: 0, spent: ZERO };
const NO_WEIGHT: Weighted = { total: 0, cached: 0 };
const NO_CONTEXT: ContextUse = { requests: 0, tokens: 0, over: 0, compactions: { count: 0 } };

/** Collects one role's `ContextUse` of one period. */
class ContextTally {
  private requests = 0;
  private tokens = 0;
  private over = 0;
  private compactions = 0;
  private readonly before: number[] = [];
  private readonly after: number[] = [];
  /** A request ran where compactions leave no record. */
  private unrecorded = false;

  addRequest(request: Request, reportsCompactions: boolean): void {
    if (!reportsCompactions) this.unrecorded = true;
    const context = contextOf(request);
    if (context === 0) return;
    this.requests += 1;
    this.tokens += context;
    if (context > LARGE_CONTEXT) this.over += 1;
  }

  addCompaction({ before, after }: Compaction): void {
    this.compactions += 1;
    if (before !== undefined) this.before.push(before);
    if (after !== undefined) this.after.push(after);
  }

  use(): ContextUse {
    const before = median(this.before);
    const after = median(this.after);
    const compactions = { count: this.compactions, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) };
    return { requests: this.requests, tokens: this.tokens, over: this.over, ...(this.unrecorded ? {} : { compactions }) };
  }
}

/** The mean of the two in the middle when there is an even number of them; undefined for none. */
function median(values: readonly number[]): number | undefined {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  const low = sorted[Math.ceil(middle) - 1];
  const high = sorted[Math.floor(middle)];
  return low === undefined || high === undefined ? undefined : (low + high) / 2;
}

/** Everything a request sent: uncached input, cache writes and cached input. */
function contextOf(request: Request): number {
  return request.newInput + request.cachedInput;
}

function add(a: Spend, b: Spend): Spend {
  return { requests: a.requests + b.requests, newInput: a.newInput + b.newInput, cachedInput: a.cachedInput + b.cachedInput, output: a.output + b.output };
}

function addWeighted(a: Weighted, b: Weighted): Weighted {
  return { total: a.total + b.total, cached: a.cached + b.cached };
}

function total(spend: Spend): number {
  return spend.newInput + spend.cachedInput + spend.output;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function short(value: number): string {
  const n = Math.round(value);
  if (n >= 10_000_000) return `${Math.round(n / 1_000_000)}M`;
  return n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n);
}

function shortOrNothing(value: number | undefined): string {
  return value === undefined ? NOTHING : short(value);
}

function share(part: number, whole: number): string {
  return whole === 0 ? NOTHING : `${Math.round((part / whole) * 100)}%`;
}

/** A cell that also shows the period before. */
function withBefore(now: string, before: string): string {
  return `${now} (${before})`;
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
  /** The recorded starts by every name their folder has. */
  private readonly starts = new Map<string, SessionStart[]>();

  /**
   * `roots`: the state folder as named and by its real path. A file last
   * changed before `since` is not summed.
   */
  constructor(
    private readonly roots: readonly string[],
    private readonly since: number,
    /** Roles whose spend is unknown: their sessions, and the helpers those started, are not summed. */
    private readonly skip: ReadonlySet<Role>,
    /** The runtime ids that share each source's location. */
    private readonly runtimeIds: TranscriptSources["runtimeIds"],
    starts: readonly SessionStart[],
  ) {
    for (const start of starts) {
      for (const name of this.namesOf(start.cwd)) {
        const known = this.starts.get(name);
        if (known === undefined) this.starts.set(name, [start]);
        else known.push(start);
      }
    }
  }

  /** Reads every project folder of `source` that may be Klyro's; returns the reason when its folders cannot be listed. */
  async read(source: TranscriptSource, needed: readonly string[]): Promise<string | undefined> {
    const folders = await source.folders();
    if ("unavailable" in folders) return folders.unavailable;
    const prefixes = this.roots.flatMap((root) => ["managers", "worktrees", "triage"].map((folder) => source.folderOf(join(root, folder))));
    // Where the worker of a ticket in either period runs: there an old transcript is still read, to know that it exists.
    const ticketFolders = new Set(this.roots.flatMap((root) => needed.map((ticket) => source.folderOf(join(root, "worktrees", ...ticketPathSegments(parseTicketRef(ticket)))))));
    for (const name of folders.names) {
      if (!prefixes.some((prefix) => name.startsWith(prefix))) continue;
      const sessions = new Map<string, TranscriptFile[]>();
      for (const found of await source.list(name, (error) => this.failed(error))) {
        sessions.set(found.session, [...(sessions.get(found.session) ?? []), found]);
      }
      for (const files of sessions.values()) await this.readSession(source, files, ticketFolders.has(name));
    }
    return undefined;
  }

  private async readSession(source: TranscriptSource, files: readonly TranscriptFile[], always: boolean): Promise<void> {
    // Without the session's own transcript nothing says where it ran.
    const own = files.find((f) => !f.helper)?.file;
    if (own === undefined) return;
    const ownIsNew = await this.isNew(own);
    if (ownIsNew === undefined) return;
    const helpers: string[] = [];
    for (const { file, helper } of files) if (helper && (await this.isNew(file))) helpers.push(file);
    if (!ownIsNew && helpers.length === 0 && !always) return;

    const session = await this.parse(source, own);
    const place = session?.cwd === undefined ? undefined : this.place(session.cwd);
    if (session === undefined || place === undefined || this.skip.has(place.role)) return;
    if (place.ticket !== undefined) this.tickets.add(place.ticket);
    const runtime = this.runtimeOf(source, session.cwd ?? "", session.firstAt);
    const shared = { sessionStart: session.firstAt, runtime, reportsCompactions: source.reportsCompactions === true, ...(place.ticket !== undefined ? { ticket: place.ticket } : {}) };
    if (ownIsNew) this.sources.push({ ...shared, file: own, label: place.role, requests: session.requests, compactions: session.compactions });
    for (const file of helpers) {
      const helper = await this.parse(source, file);
      if (helper !== undefined) this.sources.push({ ...shared, file, label: `helper: ${(await source.helperType(file)) ?? "unknown"}`, requests: helper.requests, compactions: helper.compactions });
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

  private async parse(source: TranscriptSource, file: string): Promise<ParsedTranscript | undefined> {
    try {
      return parseTranscript(source, await readFile(file, "utf8"));
    } catch (error) {
      this.failed(error);
      return undefined;
    }
  }

  /** Something that is not there (a session without helpers, a file Claude Code just deleted) is no error. */
  private failed(error: unknown): void {
    if (!isNotFound(error)) this.unreadable += 1;
  }

  /** `cwd` under each name of the state folder, or only itself when it is outside. */
  private namesOf(cwd: string): ReadonlySet<string> {
    const names = new Set([cwd]);
    for (const root of this.roots) {
      if (cwd.startsWith(`${root}${sep}`)) for (const other of this.roots) names.add(`${other}${cwd.slice(root.length)}`);
    }
    return names;
  }

  /**
   * The runtime of the session that ran in `cwd` from `firstAt`: the one its
   * latest recorded start names, if that id's transcripts are in `source`;
   * else the only id whose transcripts are there; else unknown. An older start
   * is never used: it was another session's.
   */
  private runtimeOf(source: TranscriptSource, cwd: string, firstAt: number): string {
    const ids = this.runtimeIds[source.location] ?? [];
    let latest: SessionStart | undefined;
    for (const name of this.namesOf(cwd)) {
      for (const start of this.starts.get(name) ?? []) if (start.at <= firstAt && (latest === undefined || start.at >= latest.at)) latest = start;
    }
    if (latest !== undefined && ids.includes(latest.runtime)) return latest.runtime;
    return ids.length === 1 && ids[0] !== undefined ? ids[0] : UNKNOWN;
  }

  /** Whose session ran in `cwd`. It is only compared as text, never opened. */
  private place(cwd: string): { readonly role: Role; readonly ticket?: string } | undefined {
    for (const root of this.roots) {
      if (!cwd.startsWith(`${root}${sep}`)) continue;
      const [folder, ...rest] = cwd.slice(root.length + 1).split(sep);
      if (folder === "triage") return { role: "Triage" };
      // A cwd deeper than the ticket's own folder is still its session's.
      const ticket = ticketAtPath(rest);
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
  readonly compactions: readonly Compaction[];
}

/** What a request's tokens weigh; undefined when `source` knows no weights for its model. */
function weigh(source: TranscriptSource, model: string | undefined, usage: NonNullable<UsageLine["usage"]>): Weighted | undefined {
  const weights = model === undefined ? undefined : source.tokenWeights?.of(model);
  if (weights === undefined) return undefined;
  const { cacheCreation1h = 0 } = usage;
  const cached = usage.cacheRead * weights.cacheRead;
  const written = (usage.cacheCreation - cacheCreation1h) * weights.cacheWrite5m + cacheCreation1h * weights.cacheWrite1h;
  return { total: usage.input + written + cached + usage.output * weights.output, cached };
}

function parseTranscript(source: TranscriptSource, text: string): ParsedTranscript {
  let cwd: string | undefined;
  let firstAt = Number.POSITIVE_INFINITY;
  const requests: Request[] = [];
  const compactions: Compaction[] = [];
  /** The compactions no request has followed yet. */
  let open: Compaction[] = [];
  const keys = new Set<string>();
  for (const line of source.usageLines(text)) {
    const at = line.at;
    if (at === undefined) continue;
    firstAt = Math.min(firstAt, at);
    if (cwd === undefined && line.cwd !== undefined) cwd = line.cwd;
    if (line.compaction !== undefined) {
      const { id, before } = line.compaction;
      const compaction: Compaction = { key: `compaction ${id}`, at, ...(before !== undefined ? { before } : {}) };
      compactions.push(compaction);
      open.push(compaction);
      continue;
    }
    const usage = line.usage;
    if (usage === undefined) continue;
    const key = line.requestId !== undefined ? `request ${line.requestId}` : line.messageId !== undefined ? `message ${line.messageId}` : undefined;
    if (key === undefined) continue;
    const weighted = weigh(source, line.model, usage);
    const request: Request = {
      key,
      at,
      newInput: usage.input + usage.cacheCreation,
      cachedInput: usage.cacheRead,
      output: usage.output,
      ...(line.model !== undefined ? { model: line.model } : {}),
      ...(weighted !== undefined ? { weighted } : {}),
    };
    requests.push(request);
    // A line of a request from before the compaction, written again after it, does not show the new context.
    if (contextOf(request) > 0 && !keys.has(key)) {
      for (const compaction of open) compaction.after = contextOf(request);
      open = [];
    }
    keys.add(key);
  }
  return { firstAt, requests, compactions, ...(cwd !== undefined ? { cwd } : {}) };
}
