import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { chatQuestionsLine } from "./chat-questions.js";
import type { Clock } from "./clock.js";
import type { DecisionStore } from "./decisions/store.js";
import type { EventBus, KlyroEvent } from "./events/bus.js";
import { type FindingStore, isClosed, type LoggedFinding } from "./findings.js";
import type { FrictionEntry, FrictionLog } from "./friction.js";
import { ensurePrivateDir, writeFileAtomic } from "./fsutil.js";
import { localDate } from "./local-time.js";
import { safeText, sharesWords } from "./text.js";
import type { TranscriptSources } from "./runtimes/index.js";
import { readTokenCost, tokenCostLines } from "./token-cost.js";
import type { TrackRegistry } from "./tracks/registry.js";
import { describeRun, type TriageRun } from "./triage-cost.js";

const DAY = 24 * 60 * 60_000;

export interface ScorecardDeps {
  readonly registry: Pick<TrackRegistry, "list">;
  readonly events: Pick<EventBus, "read">;
  readonly decisions: Pick<DecisionStore, "list">;
  readonly friction: Pick<FrictionLog, "read">;
  readonly findings: Pick<FindingStore, "list">;
  readonly clock: Clock;
  readonly stateDir: string;
  readonly timeZone: string;
  /** The triage's runs and stop rule, for its cost report. A function, since it reads transcripts: called only when a scorecard is due. */
  readonly triage?: () => Promise<{ readonly runs: readonly TriageRun[]; readonly paused: boolean; readonly idleRuns: number }>;
  /** The roles' runtimes' transcript sources (`transcriptSources`), for the token cost section; left out, so is the section. */
  readonly transcripts?: TranscriptSources;
}

export interface Recurrence {
  readonly fixed: FrictionEntry;
  readonly later: FrictionEntry;
  readonly verdict: "recurred" | "possibly recurred";
}

/**
 * Fixes that did not hold: an entry the triage marked fixed (or sent as a PR)
 * that came back later. "Recurred" when the later entry names it or repeats
 * its text; "possibly recurred" when they share enough words (`sharesWords`).
 * A "reopens <id>" entry the triage wrote is bookkeeping, not a new sighting,
 * so it never counts.
 */
export function recurrences(entries: readonly FrictionEntry[]): Recurrence[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const out: Recurrence[] = [];
  for (const mark of entries) {
    if (mark.handles === undefined || (mark.status !== "fixed" && mark.status !== "pr")) continue;
    const fixed = byId.get(mark.handles);
    if (fixed === undefined) continue;
    for (const later of entries) {
      if (later.handles !== undefined || later.at <= mark.at || later.status === "expected" || isReopen(later)) continue;
      const text = `${later.what} ${later.cause} ${later.detail}`;
      if (text.includes(fixed.id) || later.what.trim().toLowerCase() === fixed.what.trim().toLowerCase()) {
        out.push({ fixed, later, verdict: "recurred" });
        continue;
      }
      if (sharesWords(fixed.what, later.what)) out.push({ fixed, later, verdict: "possibly recurred" });
    }
  }
  return out;
}

function isReopen(entry: FrictionEntry): boolean {
  return /^reopens\s/i.test(entry.what.trim());
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function hours(ms: number | undefined): string {
  if (ms === undefined) return "n/a";
  return ms < 60 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / (60 * 60_000)).toFixed(1)} h`;
}

export interface StageTimes {
  readonly building?: number;
  readonly review?: number;
  readonly owner?: number;
}

/** Median time per stage for tickets merged in [from, to), from each ticket's events. */
export function stageTimes(events: readonly KlyroEvent[], from: number, to: number): StageTimes & { readonly merged: number } {
  const byTicket = new Map<string, KlyroEvent[]>();
  for (const e of events) {
    if (e.ticket === undefined) continue;
    const key = e.ticket.toLowerCase();
    byTicket.set(key, [...(byTicket.get(key) ?? []), e]);
  }
  const building: number[] = [];
  const review: number[] = [];
  const owner: number[] = [];
  let merged = 0;
  for (const list of byTicket.values()) {
    const first = (type: KlyroEvent["type"]) => {
      const found = list.find((e) => e.type === type);
      return found === undefined ? undefined : Date.parse(found.at);
    };
    const mergedAt = first("merged");
    if (mergedAt === undefined || mergedAt < from || mergedAt >= to) continue;
    merged += 1;
    const claimed = first("claimed");
    const opened = first("pr-opened");
    const asked = first("merge-needs-approval");
    if (claimed !== undefined && opened !== undefined) building.push(opened - claimed);
    if (opened !== undefined) review.push((asked ?? mergedAt) - opened);
    if (asked !== undefined) owner.push(mergedAt - asked);
  }
  const b = median(building);
  const r = median(review);
  const o = median(owner);
  return { merged, ...(b !== undefined ? { building: b } : {}), ...(r !== undefined ? { review: r } : {}), ...(o !== undefined ? { owner: o } : {}) };
}

/** The `## Findings` line: counts only, never a finding's text or the store's error, which quotes the file and its path. */
export async function findingsLine(findings: Pick<FindingStore, "list">, from: number, before: number, now: number): Promise<string> {
  let all: LoggedFinding[];
  try {
    all = await findings.list({ all: true });
  } catch {
    return "- findings.json cannot be read; `klyro finding list` says why.";
  }
  const count = (at: (f: LoggedFinding) => string | undefined, start: number, end: number, endInclusive: boolean) =>
    all.filter((f) => {
      const text = at(f);
      if (text === undefined) return false;
      const t = Date.parse(text);
      return t >= start && (endInclusive ? t <= end : t < end);
    }).length;
  const both = (at: (f: LoggedFinding) => string | undefined) => `${count(at, from, now, true)} (before: ${count(at, before, from, false)})`;
  const open = all.filter((f) => !isClosed(f)).length;
  return `- Added: ${both((f) => f.seen[0]?.at)}; promoted: ${both((f) => f.promoted?.at)}; dismissed: ${both((f) => f.dismissed?.at)}; fixed: ${both((f) => f.fixed?.at)}; expired: ${both((f) => f.expired?.at)}; open now: ${open}.`;
}

/** `<state>/reports`: the weekly scorecards. */
export function reportsDir(stateDir: string): string {
  return join(stateDir, "reports");
}

/** Writes reports/scorecard-<date>.md for the last `days` days against the `days` before. */
export async function writeScorecard(deps: ScorecardDeps, options: { days?: number; ifDue?: boolean } = {}): Promise<{ file?: string; skipped?: string; text?: string }> {
  const days = options.days ?? 7;
  const now = deps.clock.now();
  const dir = reportsDir(deps.stateDir);
  if (options.ifDue === true) {
    const recent = (await readdir(dir).catch(() => [] as string[])).some((name) => {
      const date = /^scorecard-(\d{4}-\d{2}-\d{2})\.md$/.exec(name)?.[1];
      return date !== undefined && now - Date.parse(`${date}T12:00:00Z`) < 7 * DAY - 12 * 60 * 60_000;
    });
    if (recent) return { skipped: "a scorecard from the last 7 days exists" };
  }
  const from = now - days * DAY;
  const before = from - days * DAY;

  const events: KlyroEvent[] = [];
  for (const entry of await deps.registry.list()) events.push(...(await deps.events.read(entry.ref).catch(() => [])));
  const thisPeriod = stageTimes(events, from, now);
  const lastPeriod = stageTimes(events, before, from);

  const allDecisions = await deps.decisions.list();
  const decisionsIn = (start: number, end: number) => {
    const posted = allDecisions.filter((d) => Date.parse(d.postedAt) >= start && Date.parse(d.postedAt) < end);
    const answerTimes = posted.flatMap((d) => (d.answer !== undefined ? [Date.parse(d.answer.at) - Date.parse(d.postedAt)] : []));
    return { posted: posted.length, answered: answerTimes.length, median: median(answerTimes) };
  };
  const decisionsNow = decisionsIn(from, now + 1);
  const decisionsBefore = decisionsIn(before, from);

  const friction = await deps.friction.read();
  const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  const since = stamp(from);
  const newEntries = friction.filter((e) => e.handles === undefined && e.at >= since);
  const newBefore = friction.filter((e) => e.handles === undefined && e.at >= stamp(before) && e.at < since);
  const handled = new Set(friction.flatMap((e) => (e.handles !== undefined ? [e.handles] : [])));
  const pending = friction.filter((e) => e.handles === undefined && e.status !== "expected" && !handled.has(e.id));
  const notHeld = recurrences(friction).filter((r) => r.later.at >= since);

  const findings = await findingsLine(deps.findings, from, before, now);

  const date = localDate(now, deps.timeZone);
  const triage = await deps.triage?.();
  const tokenCost =
    deps.transcripts === undefined ? undefined : await readTokenCost({ transcripts: deps.transcripts, stateDir: deps.stateDir, events, now, days });
  const triageRuns = (triage?.runs ?? []).filter((r) => r.startedAt >= from);
  const acted = triageRuns.reduce((sum, r) => sum + r.acted, 0);
  const tokens = triageRuns.reduce((sum, r) => sum + (r.usage?.inputTokens ?? 0) + (r.usage?.outputTokens ?? 0), 0);
  const unknown = triageRuns.filter((r) => r.usage === undefined).length;
  const lines = [
    `# Klyro scorecard, ${date}`,
    "",
    `The last ${days} days, against the ${days} days before.`,
    "",
    "## Throughput",
    "",
    `- Tickets merged: ${thisPeriod.merged} (before: ${lastPeriod.merged}).`,
    "",
    "## Time per stage (median per merged ticket)",
    "",
    "| Stage | This period | Before |",
    "| --- | --- | --- |",
    `| Building (claimed to PR opened) | ${hours(thisPeriod.building)} | ${hours(lastPeriod.building)} |`,
    `| Review and CI (PR opened to ready) | ${hours(thisPeriod.review)} | ${hours(lastPeriod.review)} |`,
    `| Waiting on the owner (asked to merged) | ${hours(thisPeriod.owner)} | ${hours(lastPeriod.owner)} |`,
    "",
    "## Decisions",
    "",
    `- Posted: ${decisionsNow.posted} (before: ${decisionsBefore.posted}); answered: ${decisionsNow.answered} (before: ${decisionsBefore.answered}).`,
    `- Median time to an answer: ${hours(decisionsNow.median)} (before: ${hours(decisionsBefore.median)}).`,
    await chatQuestionsLine(deps.stateDir, allDecisions, from, before, now),
    "",
    "## Friction",
    "",
    `- New entries: ${newEntries.length} (before: ${newBefore.length}); waiting for triage now: ${pending.length}.`,
    "",
    "## Fixes that did not hold",
    "",
    ...(notHeld.length === 0
      ? ["None."]
      : notHeld.map((r) => `- ${r.verdict}: ${r.fixed.id} (${safeText(r.fixed.what)}) came back as ${r.later.id} on ${safeText(r.later.at)} (${safeText(r.later.what)}).`)),
    "",
    "## Findings",
    "",
    findings,
    "",
    "## Triage cost",
    "",
    triageRuns.length === 0
      ? "- No triage runs."
      : `- Runs: ${triageRuns.length}; entries fixed or sent as a PR or issue: ${acted}; tokens: ${tokens}${unknown > 0 ? ` (spend unknown for ${unknown} run${unknown === 1 ? "" : "s"})` : ""}.`,
    ...triageRuns.map((r) => describeRun(r, (ms) => localDate(ms, deps.timeZone))),
    ...(triage?.paused === true ? [`- Paused: the last ${triage.idleRuns} runs acted on nothing. \`klyro triage --resume\` turns it back on.`] : []),
    "",
    ...(tokenCost !== undefined ? ["## Token cost", "", ...tokenCostLines(tokenCost), ""] : []),
  ];
  const text = lines.join("\n");
  await ensurePrivateDir(dir);
  const file = join(dir, `scorecard-${date}.md`);
  // A rename, so the feed's one stat of reports/ sees a rewrite of the same day's card too.
  await writeFileAtomic(file, text, 0o600);
  return { file, text };
}
