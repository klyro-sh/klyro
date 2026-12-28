import { MAX_DISMISSED_FINDINGS, MAX_TICKET_FINDINGS } from "../../../../src/web/shared-actions";
import type { FindingRow } from "../../../../src/web/shared-admin";

/**
 * Which findings on System > Improve can be selected, which stay selected, and
 * why the selected ones cannot go into one ticket or be dismissed at once.
 */

/** One in a ticket, or with an unfinished promotion, is closed only on its own: among many, its ticket's link would go or the whole action be refused. */
export const canSelect = (row: FindingRow): boolean => row.taken === undefined && row.promotion === undefined;

/** The ticked findings whose rows show and can still be selected, in the order of the page. */
export function stillSelected(ticked: ReadonlySet<string>, shown: readonly FindingRow[]): FindingRow[] {
  return shown.filter((row) => ticked.has(row.id) && canSelect(row));
}

/** Why a button is off, in one sentence, which ends in `command` when there is one. */
export interface Reason {
  readonly text: string;
  readonly command?: string;
}

/** Why no ticket can be made of `rows`; undefined when one can. */
export function noTicketReason(rows: readonly FindingRow[], tracksFailed: boolean): Reason | undefined {
  const repos = new Set(rows.map((row) => row.repo));
  if (repos.size > 1) return { text: `A ticket takes problems of one repo; these are of ${repos.size}.` };
  if (rows.length > MAX_TICKET_FINDINGS) return { text: `A ticket takes at most ${MAX_TICKET_FINDINGS} problems.` };
  const [first] = rows;
  if (first === undefined || first.tracks.length > 0) return undefined;
  return tracksFailed ? { text: "The tracks could not be read." } : { text: `No track of ${first.repo}; add one with`, command: "klyro track add" };
}

/** Why `rows` cannot be dismissed at once; undefined when they can. */
export function noDismissReason(rows: readonly FindingRow[]): Reason | undefined {
  return rows.length > MAX_DISMISSED_FINDINGS ? { text: `At most ${MAX_DISMISSED_FINDINGS} problems are dismissed at once.` } : undefined;
}
