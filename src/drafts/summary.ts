import { markedLines, othersLines } from "../text.js";
import type { CheckResult } from "./check.js";
import type { DraftTicket } from "./model.js";
import type { CheckProblem } from "./problems.js";
import type { DraftView } from "./service.js";

/**
 * What `klyro draft approve` prints of a draft (SPEC "Authoring commands"). A
 * line with no mark is Klyro's own; everything that comes from the draft, or
 * can repeat a part of it, stands on marked lines of its own.
 */

/** The most columns of a text on one marked line, so that with its mark it fits a terminal of 80. */
const MAX_COLUMNS = 76;

/**
 * What a line is never cut inside: an escape as `safeText` writes it, or one code point.
 * Found in the escaped text, because the lines of a change come here escaped already.
 */
const UNIT = /\\u[0-9a-f]{4}|./gsu;

/** One escaped line in pieces of at most MAX_COLUMNS, where every code point outside printable ASCII counts as two columns. */
function pieces(line: string): string[] {
  const done: string[] = [];
  let piece = "";
  let columns = 0;
  for (const [unit] of line.matchAll(UNIT)) {
    const width = /^[ -~]+$/.test(unit) ? unit.length : 2;
    if (columns + width > MAX_COLUMNS) {
      done.push(piece);
      piece = "";
      columns = 0;
    }
    piece += unit;
    columns += width;
  }
  return [...done, piece];
}

/** A text of the draft: escaped, nothing dropped, and each printed line behind the mark. `klyro draft publish` prints texts with it too. */
export const quoted = (text: string): string[] => othersLines(text).flatMap(pieces).flatMap(markedLines);

export const orNone = (lines: readonly string[]): readonly string[] => (lines.length === 0 ? ["None"] : lines);

/** A part under its heading, with an empty line before it. */
export const part = (heading: string, lines: readonly string[]): string[] => ["", heading, ...lines];

const problems = (word: string, found: readonly CheckProblem[]): string[] => found.flatMap(({ where, message }) => [word, ...quoted(where), ...quoted(message)]);

/** What blocks a review: the errors, then the checks that could not run. */
const blocking = ({ errors, notRun }: CheckResult): string[] => [...problems("Error", errors), ...problems("Could not run", notRun)];

const revisionLine = ({ id, revision: { number, hash } }: DraftView): string => `Draft ${id}, revision ${number}, hash ${hash}`;

export const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The tickets under their repositories: the draft's own list first, in its order, then any that is not in it. */
function ticketLines(repositories: readonly string[], tickets: readonly DraftTicket[]): string[] {
  const groups = new Map(repositories.map((name) => [name.toLowerCase(), { name, tickets: [] as DraftTicket[] }]));
  for (const ticket of tickets) {
    const key = ticket.repository.toLowerCase();
    const group = groups.get(key) ?? { name: ticket.repository, tickets: [] };
    group.tickets.push(ticket);
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter((group) => group.tickets.length > 0)
    .flatMap((group) => ["Repository", ...quoted(group.name), ...group.tickets.flatMap(({ id, title }) => ["Ticket", ...quoted(id), ...quoted(title)])]);
}

function changeLines(changes: readonly string[] | undefined): readonly string[] {
  if (changes === undefined) return ["Klyro could not work out what changed."];
  return changes.length === 0 ? ["Nothing changed."] : changes.flatMap(quoted);
}

/** The summary of the newest revision. Its last line is `address`, the page that shows the whole revision and takes the signature. */
export function approvalSummary(view: DraftView, checks: CheckResult, address: string): string[] {
  const { approval } = view;
  const { title, objective, repositories, references, tickets, openQuestions } = view.revision.content;
  const { errors, notRun, warnings } = checks;
  return [
    revisionLine(view),
    ...(approval === undefined ? [] : part(`You approved revision ${approval.revision} before. That approval does not count:`, quoted(approval.why ?? ""))),
    ...part("Title", quoted(title)),
    ...part("Objective", objective === "" ? ["None"] : quoted(objective)),
    ...part("Tickets", orNone(ticketLines(repositories, tickets))),
    ...part("Repositories to change", orNone(repositories.flatMap(quoted))),
    ...part("Repositories only read", orNone(references.flatMap(quoted))),
    ...part("Open questions", orNone(openQuestions.flatMap((q) => [...quoted(q.question), `Blocks: ${q.blocking ? "yes" : "no"}`]))),
    ...part("Checks", orNone([...blocking(checks), ...problems("Warning", warnings)])),
    ...(approval === undefined ? [] : part(`Changes since revision ${approval.revision}`, changeLines(approval.changes))),
    "",
    `The checks found ${count(errors.length, "error", "errors")}, ${count(notRun.length, "check that could not run", "checks that could not run")} and ${count(warnings.length, "warning", "warnings")}.`,
    "This is a summary, not the whole revision. Read all of it, and sign it, on this page:",
    address,
  ];
}

/** Why the newest revision of a draft in the state `draft` cannot be approved yet. */
export function notInReviewReport(view: DraftView, checks: CheckResult): string[] {
  const found = blocking(checks);
  return [revisionLine(view), ...(found.length > 0 ? found : ["This revision passes its checks, but it is not in review. A review must be asked for first."])];
}
