/**
 * Whether a draft that cannot be read published a track (SPEC "After
 * publishing"). The record of publishing is in the draft, so only the track's
 * event log can still say it. The runner asks before it claims a ticket on no
 * record (`src/pipeline/section-gate.ts`), and `klyro ticket add` before it
 * opens one (`added-ticket.ts`); each words its own answer.
 */
import type { KlyroEvent } from "../events/bus.js";
import type { DraftProblem } from "./store.js";

/** What a read of the drafts could not read. */
export interface UnreadDrafts {
  readonly problems: readonly DraftProblem[];
  /** Set when the drafts could not be read at all, so that any track may be published. */
  readonly failure?: string;
}

export type UnreadOutcome =
  /** Every draft could be read; the log was not asked. */
  | { readonly kind: "all-read" }
  /** The log says that one of these published the track. */
  | { readonly kind: "published"; readonly problems: readonly string[] }
  /** The log names none of these. It keeps only its newest events, so one of them may still have published the track. */
  | { readonly kind: "not-named"; readonly problems: readonly string[] }
  /** The log cannot be read either. */
  | { readonly kind: "no-log"; readonly problems: readonly string[]; readonly error: unknown };

/** The one rule for a track or a ticket that is on no record that could be read. `log` reads the track's events. */
export async function unreadOutcome({ problems, failure }: UnreadDrafts, log: () => Promise<readonly KlyroEvent[]>): Promise<UnreadOutcome> {
  if (failure === undefined && problems.length === 0) return { kind: "all-read" };
  const all = failure === undefined ? problems.map(({ problem }) => problem) : [failure];
  let published: readonly KlyroEvent[];
  try {
    published = (await log()).filter(({ type }) => type === "track-published");
  } catch (error) {
    return { kind: "no-log", problems: all, error };
  }
  if (failure !== undefined) return { kind: published.length > 0 ? "published" : "not-named", problems: all };
  const named = problems.filter(({ draft }) => published.some(({ detail }) => detail.includes(draft))).map(({ problem }) => problem);
  return named.length > 0 ? { kind: "published", problems: named } : { kind: "not-named", problems: all };
}
