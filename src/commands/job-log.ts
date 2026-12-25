import type { CiStep } from "../codehost/codehost.js";
import { cut, LINE_END, safeText } from "../text.js";

/**
 * Which lines of a CI job's log `klyro change checks --log` prints, and how.
 * Code in the change wrote the log, so nothing in it is trusted: only the lines
 * of one page are cleaned, and each is cut.
 */

/** The largest log that is read. */
export const MAX_LOG_BYTES = 50 * 1024 * 1024;
/** How long the log's request and its download may take together. */
export const LOG_TIMEOUT_MS = 2 * 60_000;
/** The most lines of a page. */
const PAGE_LINES = 500;
/** The most characters the texts of a page's lines hold together: a session's runtime shortens a longer output. */
const PAGE_CHARS = 20_000;
/** The most characters of one line. */
const LINE_CHARS = 2_000;

/** The time GitHub puts before a line, to the second in the first group. */
const LEADING_TIME = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.[0-9]+)?Z(?: |$)/;
/** A whole terminal sequence. An unfinished one stays, for `safeText` to escape. */
const TERMINAL_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

export interface LogPage {
  /** The set the page is taken from: the failed steps' lines, or every line because no step failed or because theirs could not be told apart. */
  readonly from: "failed-steps" | "no-failed-step" | "not-told-apart";
  /** How many older lines of the set are not in the page. */
  readonly earlier: number;
  /** How many newer ones are not. */
  readonly later: number;
  /** Oldest first, each safe to print on one line. */
  readonly lines: readonly string[];
}

export function failedSteps(steps: readonly CiStep[]): CiStep[] {
  return steps.filter((step) => step.conclusion === "failure" || step.conclusion === "timed_out");
}

/** The log's lines. Bytes that are not UTF-8 become U+FFFD; the decoder drops a byte order mark at the start. */
function linesOf(pieces: readonly Uint8Array[]): string[] {
  const decoder = new TextDecoder();
  const text = pieces.map((piece) => decoder.decode(piece, { stream: true })).join("") + decoder.decode();
  const lines = text.split(LINE_END);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** A step's time in the form LEADING_TIME's first group has, so that the two compare as text. */
function toSecond(time: string | null): string | undefined {
  const at = time === null ? Number.NaN : Date.parse(time);
  return Number.isNaN(at) ? undefined : new Date(at).toISOString().slice(0, 19);
}

/** The lines written while one of `failed` ran; undefined when that cannot be told. */
function linesDuring(lines: readonly string[], failed: readonly CiStep[]): string[] | undefined {
  const spans: Array<{ readonly start: string; readonly end: string }> = [];
  for (const step of failed) {
    const start = toSecond(step.startedAt);
    const end = toSecond(step.completedAt);
    if (start === undefined || end === undefined) return undefined;
    spans.push({ start, end });
  }
  let inside = false;
  const during = lines.filter((line) => {
    const time = LEADING_TIME.exec(line)?.[1];
    // A line without a time belongs where the one before it does.
    if (time !== undefined) inside = spans.some(({ start, end }) => start <= time && time <= end);
    return inside;
  });
  return during.length === 0 ? undefined : during;
}

/** One line as it is printed. */
function cleanLine(line: string): string {
  const text = line.replace(LEADING_TIME, "").replace(TERMINAL_SEQUENCE, "").replaceAll("\t", "  ");
  // `safeText` never shortens, so what is past the limit already cannot be in the line: it is not escaped first.
  return cut(safeText(text.slice(0, LINE_CHARS + 1)), LINE_CHARS);
}

/** The page of the log that ends before its `skip` newest lines. */
export function logPage(pieces: readonly Uint8Array[], steps: readonly CiStep[], skip: number): LogPage {
  const all = linesOf(pieces);
  const failed = failedSteps(steps);
  const during = failed.length === 0 ? undefined : linesDuring(all, failed);
  const from = during !== undefined ? "failed-steps" : failed.length === 0 ? "no-failed-step" : "not-told-apart";
  const set = during ?? all;

  const later = Math.min(skip, set.length);
  let earlier = set.length - later;
  let chars = 0;
  const newestFirst: string[] = [];
  while (earlier > 0 && newestFirst.length < PAGE_LINES) {
    const line = cleanLine(set[earlier - 1] ?? "");
    chars += line.length;
    if (chars > PAGE_CHARS) break;
    newestFirst.push(line);
    earlier -= 1;
  }
  return { from, earlier, later, lines: newestFirst.reverse() };
}
