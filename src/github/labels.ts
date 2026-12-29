/** GitHub's labels for Klyro's state: the only place their names are spelt (src/tracker/marks.ts reads them). */
import { STATUSES, type ReadStatus, type TicketStatus } from "../tickets/status.js";
import type { TrackerMarks } from "../tracker/marks.js";

export const STATUS_PREFIX = "klyro:";
export const TRACK_LABEL = "klyro:track";
export const ASK_BEFORE_MERGE_LABEL = "klyro:ask-before-merge";
export const URGENT_LABEL = "klyro:urgent";
export const TRIAGE_LABEL = "klyro:triage";

export interface LabelSpec {
  readonly name: string;
  /** Six hex digits, no `#`, as GitHub takes it. */
  readonly color: string;
  readonly description: string;
}

const STATUS_SPECS: Record<TicketStatus, Omit<LabelSpec, "name">> = {
  new: { color: "ededed", description: "Klyro: not yet briefed" },
  ready: { color: "0e8a16", description: "Klyro: briefed, startable once unblocked" },
  working: { color: "1d76db", description: "Klyro: a worker has claimed it" },
  review: { color: "fbca04", description: "Klyro: PR open, waiting on CI or review" },
  held: { color: "d93f0b", description: "Klyro: waiting on the owner" },
  done: { color: "5319e7", description: "Klyro: PR merged" },
};

export function statusLabel(status: TicketStatus): string {
  return `${STATUS_PREFIX}${status}`;
}
/** The urgent label, which only the owner's `klyro ticket priority` or the page sets (src/github/issues.ts). */
export const URGENT_SPEC: LabelSpec = { name: URGENT_LABEL, color: "b60205", description: "Klyro: brief and claim it before other tickets" };
/** The label of what the triage opened, for people to see: Klyro reads its own record (src/sessions/triage-change.ts). Created only where it is about to be set, so not in KLYRO_LABELS. */
export const TRIAGE_SPEC: LabelSpec = { name: TRIAGE_LABEL, color: "c5def5", description: "Klyro: opened by the daily triage" };
/** The label with which people keep a pull request for the owner's go-ahead. */
export const ASK_BEFORE_MERGE_SPEC: LabelSpec = { name: ASK_BEFORE_MERGE_LABEL, color: "b60205", description: "Klyro: ask the owner before merging" };
/** Every label a track's repo is given at once. */
export const KLYRO_LABELS: readonly LabelSpec[] = [
  ...STATUSES.map((status) => ({ name: statusLabel(status), ...STATUS_SPECS[status] })),
  { name: TRACK_LABEL, color: "000000", description: "Klyro: a track; its sub-issues are the tickets" },
  ASK_BEFORE_MERGE_SPEC,
  URGENT_SPEC,
];
/**
 * Reads a ticket's status from its labels and whether the issue is closed.
 *
 * A closed issue is done, whatever its labels say. An open issue with no
 * status label is new. Several status labels are a problem; the most advanced
 * one is used until it is fixed, so a ticket is never started twice.
 */
export function readStatus(labels: readonly string[], closed: boolean): ReadStatus {
  if (closed) return { status: "done" };
  const found = STATUSES.filter((status) => labels.some((label) => label.toLowerCase() === statusLabel(status)));
  if (found.length === 0) return { status: "new" };
  const status = found.at(-1) as TicketStatus;
  if (found.length === 1) return { status };
  return {
    status,
    problem: `has ${found.length} status labels (${found.map(statusLabel).join(", ")}); reading it as ${status}`,
  };
}

/** GitHub's marks for Klyro's state are labels (src/tracker/marks.ts). */
export const GITHUB_MARKS: TrackerMarks = {
  track: TRACK_LABEL,
  askBeforeMerge: ASK_BEFORE_MERGE_LABEL,
  urgent: URGENT_LABEL,
  triage: TRIAGE_LABEL,
  status: statusLabel,
  marked: (ticket) => STATUSES.filter((status) => ticket.labels.some((label) => label.toLowerCase() === statusLabel(status))),
};
