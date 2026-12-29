import { appendFile, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RUNTIME_ID } from "./config.js";
import { type FrictionEntry, OUTCOMES, type Outcome } from "./friction.js";
import { ensurePrivateDir, isNotFound } from "./fsutil.js";
import type { TranscriptSource } from "./runtimes/types.js";
import { localDate } from "./local-time.js";
import { tableText } from "./text.js";

/** The triage session's name, as tmux and `klyro friction handle` know it. */
export const TRIAGE_SESSION = "klyro-triage";
/** `<state>/triage-runs.jsonl`: one line per triage run. */
export function triageRunsFile(stateDir: string): string {
  return join(stateDir, "triage-runs.jsonl");
}

/** `<state>/triage.resumed`: when the owner last resumed triage. */
export function triageResumedFile(stateDir: string): string {
  return join(stateDir, "triage.resumed");
}
/** Outcomes that count as acting on a finding: a fix, a PR or an issue. Duplicates and declines do not. */
const ACTED: ReadonlySet<Outcome> = new Set(["fixed", "pr", "issue"]);

export interface TriageUsage {
  /** Model requests the session made. */
  readonly requests: number;
  /** Input tokens, cached ones included. */
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface TriageRun {
  readonly startedAt: number;
  /** Entries that waited when it started. */
  readonly pending: number;
  /** Set on a run the clerk started for pull requests of the triage: how many. */
  readonly pulls?: number;
  /** Set on a run the clerk started for failures on `main`: how many. */
  readonly failures?: number;
  readonly handled: Readonly<Record<Outcome, number>>;
  /** Entries it fixed or sent as a PR or an issue. */
  readonly acted: number;
  /** What it spent, from its runtime's transcripts; missing when none was found or the runtime reports no usage. */
  readonly usage?: TriageUsage;
  /** Set when the triage's runtime has no transcript source, so its spend cannot be known. */
  readonly noUsage?: true;
  /** The runtime id it started on; missing on a line written before Klyro noted it. */
  readonly runtime?: string;
  /** The distinct models of its counted requests, sorted; missing when none names one. */
  readonly models?: readonly string[];
}

/** `forced`: an owner-reported entry started it after the triage had already run that day. `runtime`: the id it started on. */
export async function recordTriageStart(stateDir: string, at: number, pending: number, forced = false, runtime?: string): Promise<void> {
  await appendStart(stateDir, { at, pending, ...(forced ? { forced } : {}), ...(runtime !== undefined ? { runtime } : {}) });
}

/** A run the clerk started for pull requests of the triage. `pulls`: how many. No friction entry waited for it. */
export async function recordTriageStartForPulls(stateDir: string, run: { readonly at: number; readonly runtime: string; readonly pulls: number }): Promise<void> {
  await appendStart(stateDir, { at: run.at, pending: 0, runtime: run.runtime, pulls: run.pulls });
}

/** A run the clerk started for failures on `main`. `failures`: how many issues. No friction entry waited for it. */
export async function recordTriageStartForFailures(stateDir: string, run: { readonly at: number; readonly runtime: string; readonly failures: number }): Promise<void> {
  await appendStart(stateDir, { at: run.at, pending: 0, runtime: run.runtime, failures: run.failures });
}

/** How many sessions started for failures on `main` after `since`. Throws when the runs cannot be read, so that a limit on them holds. */
export async function failureStartsSince(stateDir: string, since: number): Promise<number> {
  const text = await readFile(triageRunsFile(stateDir), "utf8").catch((error: unknown) => {
    if (isNotFound(error)) return "";
    throw error;
  });
  return parseStarts(text).filter((s) => s.failures !== undefined && s.at > since).length;
}

async function appendStart(
  stateDir: string,
  line: { readonly at: number; readonly pending: number; readonly forced?: boolean; readonly runtime?: string; readonly pulls?: number; readonly failures?: number },
): Promise<void> {
  await ensurePrivateDir(stateDir);
  await appendFile(triageRunsFile(stateDir), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

/** When the newest recorded run for the friction log started; -Infinity when none is recorded. One for pull requests or failures on `main` read no entry. */
export async function newestTriageStart(stateDir: string): Promise<number> {
  return (await readStarts(stateDir)).filter(isForFriction).at(-1)?.at ?? Number.NEGATIVE_INFINITY;
}

/** Forced starts on the local date of `now`, for the daily cap. */
export async function forcedStartsToday(stateDir: string, now: number, timeZone: string): Promise<number> {
  const today = localDate(now, timeZone);
  return (await readStarts(stateDir)).filter((s) => s.forced && localDate(s.at, timeZone) === today).length;
}

/**
 * Every recorded triage run with what it did and spent. A friction line the
 * triage session wrote belongs to the latest run that started before it; a
 * transcript belongs to the latest run that started before its first message.
 */
export async function readTriageRuns(deps: {
  readonly stateDir: string;
  readonly friction: readonly FrictionEntry[];
  /** The triage role's runtime's transcripts; without it every run's spend is unknown. */
  readonly transcripts?: TranscriptSource;
  /** Read what each run spent; off where only the stop rule is needed, since transcripts can be large. */
  readonly usage?: boolean;
  /** Read only transcripts changed since this time. */
  readonly usageSince?: number;
}): Promise<TriageRun[]> {
  const starts = await readStarts(deps.stateDir);
  if (starts.length === 0) return [];
  const owner = (at: number): number => {
    let index = -1;
    for (let i = 0; i < starts.length && (starts[i]?.at ?? Infinity) <= at; i++) index = i;
    return index;
  };
  const handled = starts.map(() => Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>);
  for (const entry of deps.friction) {
    if (entry.handles === undefined || entry.session !== TRIAGE_SESSION) continue;
    const outcome = entry.status as Outcome;
    const run = handled[owner(Date.parse(`${entry.at.replace(" ", "T")}Z`))];
    if (run !== undefined && (OUTCOMES as readonly string[]).includes(outcome)) run[outcome] += 1;
  }
  const usage = new Map<number, TriageUsage>();
  const models = starts.map(() => new Set<string>());
  const source = deps.transcripts;
  const transcripts = deps.usage === false || source === undefined ? [] : await readTranscripts(source, join(deps.stateDir, "triage"), deps.usageSince ?? 0);
  for (const transcript of transcripts) {
    const index = owner(transcript.firstAt);
    if (index === -1) continue;
    for (const model of transcript.models) models[index]?.add(model);
    const kept = usage.get(index);
    usage.set(index, {
      requests: (kept?.requests ?? 0) + transcript.requests,
      inputTokens: (kept?.inputTokens ?? 0) + transcript.inputTokens,
      outputTokens: (kept?.outputTokens ?? 0) + transcript.outputTokens,
    });
  }
  return starts.map((start, i) => {
    const counts = handled[i] ?? (Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>);
    const spent = usage.get(i);
    const used = [...(models[i] ?? [])].sort();
    return {
      startedAt: start.at,
      pending: start.pending,
      ...(start.pulls !== undefined ? { pulls: start.pulls } : {}),
      ...(start.failures !== undefined ? { failures: start.failures } : {}),
      handled: counts,
      acted: OUTCOMES.filter((o) => ACTED.has(o)).reduce((sum, o) => sum + counts[o], 0),
      ...(spent !== undefined ? { usage: spent } : {}),
      ...(source === undefined && deps.usage !== false ? { noUsage: true as const } : {}),
      ...(start.runtime !== undefined ? { runtime: start.runtime } : {}),
      ...(used.length > 0 ? { models: used } : {}),
    };
  });
}

export interface TriagePause {
  readonly paused: boolean;
  /** Runs in a row, newest last, that acted on nothing since the last resume. */
  readonly idleRuns: number;
}

/**
 * The stop rule: after `stopAfter` runs in a row that fixed nothing and sent
 * no PR or issue, the triage stops starting sessions until the owner resumes
 * it. `stopAfter` 0 never stops. Runs before the last resume do not count, nor
 * does one the clerk started for pull requests or for failures on `main`, which
 * have limits of their own (`MAX_NOTICES` in ./triage-trouble.ts, and
 * ./pipeline/main-failure.ts).
 */
export function triagePause(runs: readonly TriageRun[], stopAfter: number, resumedAt: number, newestInFlight = false): TriagePause {
  let idleRuns = 0;
  // A run still working has not had its chance to act yet.
  const finished = (newestInFlight ? runs.slice(0, -1) : runs).filter(isForFriction);
  for (const run of [...finished].reverse()) {
    if (run.startedAt <= resumedAt || run.acted > 0) break;
    idleRuns += 1;
  }
  return { paused: stopAfter > 0 && idleRuns >= stopAfter, idleRuns };
}

/** Whether a run was for the friction log, and not one the clerk started for something it named. */
function isForFriction(run: { readonly pulls?: number; readonly failures?: number }): boolean {
  return run.pulls === undefined && run.failures === undefined;
}

export async function readResumedAt(stateDir: string): Promise<number> {
  const text = await readFile(triageResumedFile(stateDir), "utf8").catch(() => "");
  const at = Number(text.trim());
  return Number.isFinite(at) && text.trim() !== "" ? at : Number.NEGATIVE_INFINITY;
}

export async function resumeTriage(stateDir: string, at: number): Promise<void> {
  await ensurePrivateDir(stateDir);
  await writeFile(triageResumedFile(stateDir), `${at}\n`, { mode: 0o600 });
}

/** The most models a run's line names. */
const SHOWN_MODELS = 5;

/** One line per run, for the scorecard: what it handled against what it spent, and on which runtime and models. */
export function describeRun(run: TriageRun, timeZoneDate: (ms: number) => string): string {
  const handled = OUTCOMES.filter((o) => run.handled[o] > 0).map((o) => `${run.handled[o]} ${o}`);
  const spent =
    run.usage === undefined
      ? run.noUsage === true
        ? "spend unknown (runtime reports no token usage)"
        : "spend unknown (no transcript found)"
      : `${run.usage.requests} model requests, ${thousands(run.usage.inputTokens)} input and ${thousands(run.usage.outputTokens)} output tokens`;
  const models = run.models ?? [];
  const more = models.length > SHOWN_MODELS ? `, +${models.length - SHOWN_MODELS} more` : "";
  const on = `${run.runtime !== undefined ? ` on ${tableText(run.runtime)}` : ""}${models.length > 0 ? ` (${models.slice(0, SHOWN_MODELS).join(", ")}${more})` : ""}`;
  const input =
    run.failures !== undefined
      ? `for ${run.failures} failure${run.failures === 1 ? "" : "s"} on main`
      : run.pulls !== undefined
        ? `for ${run.pulls} pull request${run.pulls === 1 ? "" : "s"}`
        : `${run.pending} waited`;
  return `- ${timeZoneDate(run.startedAt)}: ${input}; handled ${handled.length === 0 ? "none" : handled.join(", ")}; ${spent}${on}.`;
}

function thousands(n: number): string {
  return n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n);
}

interface TriageStart {
  readonly at: number;
  readonly pending: number;
  readonly forced: boolean;
  readonly runtime?: string;
  readonly pulls?: number;
  readonly failures?: number;
}

async function readStarts(stateDir: string): Promise<TriageStart[]> {
  return parseStarts(await readFile(triageRunsFile(stateDir), "utf8").catch(() => ""));
}

/** A field that counts what a run was for; anything but a whole number above 0 is none. */
const counted = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined);

function parseStarts(text: string): TriageStart[] {
  const starts: TriageStart[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const value = JSON.parse(line) as { at?: unknown; pending?: unknown; forced?: unknown; runtime?: unknown; pulls?: unknown; failures?: unknown };
      if (typeof value.at !== "number" || typeof value.pending !== "number") continue;
      // A session can write to the file, so only a runtime id counts as one.
      const runtime = typeof value.runtime === "string" && RUNTIME_ID.test(value.runtime) ? { runtime: value.runtime } : {};
      const pulls = counted(value.pulls);
      const failures = counted(value.failures);
      starts.push({ at: value.at, pending: value.pending, forced: value.forced === true, ...runtime, ...(pulls !== undefined ? { pulls } : {}), ...(failures !== undefined ? { failures } : {}) });
    } catch {
      // A torn last line from a crash: skip it.
    }
  }
  return starts.sort((a, b) => a.at - b.at);
}

interface TranscriptUsage extends TriageUsage {
  readonly firstAt: number;
  /** The distinct models of its requests. */
  readonly models: readonly string[];
}

/** What each transcript summed to, kept until the file changes: the Improve page asks on every load, and a transcript can be large. */
const summed = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly usage: TranscriptUsage | undefined }>();

async function transcriptUsage(source: TranscriptSource, file: string, since: number): Promise<TranscriptUsage | undefined> {
  const info = await stat(file).catch(() => undefined);
  if (info === undefined || info.mtimeMs < since) {
    summed.delete(file);
    return undefined;
  }
  const kept = summed.get(file);
  if (kept !== undefined && kept.mtimeMs === info.mtimeMs && kept.size === info.size) return kept.usage;
  const text = await readFile(file, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  const usage = summarise(source, text);
  summed.set(file, { mtimeMs: info.mtimeMs, size: info.size, usage });
  return usage;
}

/**
 * Sums the usage in the triage runtime's transcripts for the triage folder.
 * One response can span several lines with the same request id; each request
 * counts once.
 */
async function readTranscripts(source: TranscriptSource, cwd: string, since: number): Promise<TranscriptUsage[]> {
  const names = new Set([cwd, await realpath(cwd).catch(() => cwd)].map((path) => source.folderOf(path)));
  const found: TranscriptUsage[] = [];
  for (const name of names) {
    for (const { file } of await source.list(name)) {
      const usage = await transcriptUsage(source, file, since);
      if (usage !== undefined) found.push(usage);
    }
  }
  return found;
}

function summarise(source: TranscriptSource, text: string): TranscriptUsage | undefined {
  const seen = new Set<string>();
  let firstAt = Number.POSITIVE_INFINITY;
  let requests = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const models = new Set<string>();
  for (const line of source.usageLines(text)) {
    if (line.at !== undefined) firstAt = Math.min(firstAt, line.at);
    const usage = line.usage;
    if (usage === undefined) continue;
    const id = line.requestId ?? line.messageId ?? `${line.length}:${line.at}`;
    if (seen.has(id)) continue;
    seen.add(id);
    requests += 1;
    inputTokens += usage.input + usage.cacheCreation + usage.cacheRead;
    outputTokens += usage.output;
    if (line.model !== undefined) models.add(line.model);
  }
  return Number.isFinite(firstAt) ? { firstAt, requests, inputTokens, outputTokens, models: [...models] } : undefined;
}
