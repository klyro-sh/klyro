import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { RUNTIME_ID } from "./config.js";
import { appendPrivateLine, isNotFound, readTail } from "./fsutil.js";
import { formatTicketRef, parseTicketRef } from "./refs.js";
import { READ_ONLY_HELPERS } from "./runtimes/catalog.js";
import { STARTED_ROLES } from "./runtimes/choices.js";
import { SAFE_NAME } from "./sessions/activity.js";
import { localDate, localTime } from "./local-time.js";

/**
 * `<state>/helper-runs.jsonl`: each call of `klyro helper` that reached its
 * checks, for the owner's reports only (klyro-sh/klyro#590). A session can
 * write to it too, so every field is checked against a fixed form when it is
 * read, and nothing decides on it.
 */
export function helperRunsFile(stateDir: string): string {
  return join(stateDir, "helper-runs.jsonl");
}

/** The most the reports read, from the file's end, so the newest runs are always read. */
const RUNS_READ_BYTES = 4 * 1024 * 1024;
const DAY = 24 * 60 * 60_000;
const LATEST = 20;
/** What a triage session's record holds in place of a ticket. */
const TRIAGE_REF = "friction";

const runSchema = z
  .object({
    /** When the call reached the helper's checks, in epoch ms, and how long it took. */
    at: z.number().min(0),
    ms: z.number().min(0),
    session: z.string().regex(SAFE_NAME),
    role: z.enum(STARTED_ROLES),
    ref: z.string(),
    helper: z.enum(READ_ONLY_HELPERS),
    runtime: z.string().regex(RUNTIME_ID),
    /**
     * `failed`: the runtime gave an error. `stopped`: a signal ended a started
     * run. `refused`: nothing started, since a check refused it or an error,
     * such as a plugin that cannot be built, kept Klyro from preparing it.
     */
    result: z.enum(["ok", "failed", "stopped", "refused"]),
  })
  .transform((run, ctx) => {
    if (run.role === "triage" && run.ref === TRIAGE_REF) return run;
    try {
      // The ref as Klyro writes it, never the stored text.
      return { ...run, ref: formatTicketRef(parseTicketRef(run.ref)) };
    } catch {
      ctx.addIssue({ code: "custom", message: "not a ticket" });
      return z.NEVER;
    }
  });

export type HelperRun = Readonly<z.output<typeof runSchema>>;

/** Appends one run (appendPrivateLine). `helper` is any name here; the reader keeps only the ones Klyro ships. */
export function recordHelperRun(stateDir: string, run: Omit<HelperRun, "helper"> & { readonly helper: string }): Promise<void> {
  const { at, ms, session, role, ref, helper, runtime, result } = run;
  return appendPrivateLine(helperRunsFile(stateDir), JSON.stringify({ at, ms, session, role, ref, helper, runtime, result }));
}

/** The valid runs of the `days` days up to `now`, read as `readRunLines` reads. */
export function readHelperRuns(stateDir: string, now: number, days: number): Promise<HelperRun[]> {
  return readRunLines(helperRunsFile(stateDir), runSchema, now, days);
}

/**
 * The lines of a run record that `schema` takes and whose `at` is in the
 * `days` days up to `now`, from the file's last part and in file order. Only
 * a missing file means none: anything else that cannot be read is an error
 * that names the file.
 */
export async function readRunLines<Run extends { readonly at: number }>(file: string, schema: z.ZodType<Run>, now: number, days: number): Promise<Run[]> {
  let text: string;
  try {
    // readTail gives no text for a folder or a FIFO, which would read as no runs.
    if (!(await lstat(file)).isFile()) throw new Error("it is not a regular file");
    text = await readTail(file, RUNS_READ_BYTES);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw new Error(`${file} cannot be read: ${(error as Error).message}`);
  }
  const runs: Run[] = [];
  for (const line of text.split("\n")) {
    try {
      const parsed = schema.safeParse(JSON.parse(line));
      if (parsed.success && parsed.data.at >= now - days * DAY && parsed.data.at <= now) runs.push(parsed.data);
    } catch {
      // An empty or torn line: skip it.
    }
  }
  return runs;
}

/** One helper's runs on one runtime. */
export interface HelperRunGroup {
  readonly helper: HelperRun["helper"];
  readonly runtime: string;
  readonly runs: readonly HelperRun[];
}

/** The runs by helper, in the order of READ_ONLY_HELPERS, then by runtime id. */
export function groupHelperRuns(runs: readonly HelperRun[]): HelperRunGroup[] {
  return READ_ONLY_HELPERS.flatMap((helper) => {
    const own = runs.filter((run) => run.helper === helper);
    return [...new Set(own.map((run) => run.runtime))].sort().map((runtime) => ({ helper, runtime, runs: own.filter((run) => run.runtime === runtime) }));
  });
}

export function countResult(runs: readonly HelperRun[], result: HelperRun["result"]): number {
  return runs.filter((run) => run.result === result).length;
}

/** The report of `klyro stats --helpers` as Markdown lines. */
export function helperRunLines(runs: readonly HelperRun[], days: number, timeZone: string): string[] {
  const period = `${days} day${days === 1 ? "" : "s"}`;
  if (runs.length === 0) return [`No helper ran through klyro helper in the last ${period}.`];
  const when = (at: number) => `${localDate(at, timeZone)} ${localTime(at, timeZone)}`;
  const row = (cells: ReadonlyArray<string | number>) => `| ${cells.join(" | ")} |`;
  // A run is written when it ends, so the file's order is not that of the starts; the later line first when two started at once.
  const latest = [...runs].reverse().sort((a, b) => b.at - a.at).slice(0, LATEST);
  return [
    `The last ${period}.`,
    "",
    "| Helper | Runtime | Runs | OK | Failed | Stopped | Refused | Median time | Last run |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...groupHelperRuns(runs).map(({ helper, runtime, runs: own }) =>
      row([
        helper,
        runtime,
        own.length,
        countResult(own, "ok"),
        countResult(own, "failed"),
        countResult(own, "stopped"),
        countResult(own, "refused"),
        medianTime(own.filter((run) => run.result !== "refused").map((run) => run.ms)),
        when(own.reduce((last, run) => Math.max(last, run.at), 0)),
      ]),
    ),
    "",
    "Latest runs:",
    "",
    "| When | Helper | Runtime | Role | Ticket | Time | Result |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...latest.map((run) => row([when(run.at), run.helper, run.runtime, run.role, run.ref, duration(run.ms), run.result])),
  ];
}

function medianTime(times: readonly number[]): string {
  const sorted = [...times].sort((a, b) => a - b);
  const upper = sorted[Math.floor(sorted.length / 2)];
  const lower = sorted[Math.floor((sorted.length - 1) / 2)];
  return upper === undefined || lower === undefined ? "n/a" : duration(lower / 2 + upper / 2);
}

/** `45 s` or `3 min 20 s`. */
function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}
