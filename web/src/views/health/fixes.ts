// The words and the rows of the Health tab's "Automatic fixes": what the stall watchdog's log says, one row per stall.
import type { StallFixAction, StallFixCause, StallFixOutcome, StallFixRow } from "../../../../src/web/shared-admin";
import type { BadgeTone } from "../../components";

/** How a stall stands, in the order the summary counts them. */
export const FIX_STATES = ["not-solved", "waiting", "solved", "told", "ended"] as const;
export type FixState = (typeof FIX_STATES)[number];

interface StateWords {
  readonly word: string;
  readonly tone: BadgeTone;
  /** What the summary says after the number of such rows. */
  readonly counted: (count: number) => string;
}

export const FIX_STATE_WORDS: Readonly<Record<FixState, StateWords>> = {
  "not-solved": { word: "Not solved", tone: "warn", counted: () => "not solved" },
  waiting: { word: "Waiting", tone: "neutral", counted: () => "waiting" },
  solved: { word: "Solved", tone: "good", counted: () => "solved" },
  told: { word: "Manager told", tone: "neutral", counted: () => "told to a manager" },
  ended: { word: "Session ended", tone: "neutral", counted: (count) => `ended with ${count === 1 ? "its" : "their"} session` },
};

const STATE_OF: Readonly<Record<StallFixOutcome, FixState>> = {
  raised: "not-solved",
  "not-cleared": "not-solved",
  pending: "waiting",
  cleared: "solved",
  ended: "ended",
  reported: "told",
};

const PROBLEMS: Readonly<Record<StallFixCause, string>> = {
  "review-finding": "The worker had not acted on the review of its pull request",
  "api-error": "The worker stopped on an error of the AI service",
  "unsent-prompt": "A line was typed to the session and not sent",
  "ready-short": "The track had too few tickets ready to start",
  unclassified: "The session stopped for no reason Klyro knows",
  "folder-trust": "The session waited for its folder to be trusted",
  "permission-prompt": "The session waited for a permission",
  menu: "The session waited at a menu",
  "owner-error": "The session stopped on an error only you can fix",
  "usage-limit": "The session reached a usage limit",
  "runtime-login": "The AI runtime was signed out",
  "gh-login": "The session had no GitHub sign-in",
  passkey: "The session needed your passkey",
};

/** What Klyro did, and how strong it is: a row says its strongest deed. */
const DEEDS: Readonly<Record<StallFixAction, { readonly strength: number; readonly deed: string }>> = {
  raise: { strength: 4, deed: "Klyro left it to its manager" },
  restart: { strength: 3, deed: "Klyro restarted it with its conversation" },
  message: { strength: 2, deed: "Klyro sent it a message" },
  report: { strength: 1, deed: "Klyro told its manager" },
};

/** One stall, with every entry the log has of it. */
export interface FixRow {
  /** Made from what groups the row, so it stays the same when the page reads again. */
  readonly key: string;
  readonly state: FixState;
  readonly sentence: string;
  /** Its newest entry, whose session, track, ticket and time are the row's. */
  readonly newest: StallFixRow;
  /** Newest first. */
  readonly entries: readonly StallFixRow[];
}

/** The rows of the log's entries: "Not solved" first, then "Waiting", then the rest, each newest first. */
export function fixRows(fixes: readonly StallFixRow[]): FixRow[] {
  // The sort is stable, so entries of the same time keep the server's order.
  const newestFirst = [...fixes].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const groups = new Map<string, [StallFixRow, ...StallFixRow[]]>();
  for (const fix of newestFirst) {
    const key = groupKey(fix) ?? ownKey(fix, groups);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [fix]);
    else group.push(fix);
  }
  const rows = [...groups].map(([key, entries]): FixRow => ({ key, state: stateOf(entries), sentence: sentenceOf(entries), newest: entries[0], entries }));
  const place = ({ state }: FixRow) => (state === "not-solved" ? 0 : state === "waiting" ? 1 : 2);
  return rows.sort((a, b) => place(a) - place(b));
}

/** What the entries of one stall share, or undefined for an entry that is a row of its own. */
function groupKey({ cause, session, track, pr, head }: StallFixRow): string | undefined {
  if (cause === "ready-short") return JSON.stringify([cause, track.toLowerCase()]);
  const name = session.toLowerCase();
  // Whatever the head: Klyro leaves it to the manager only after messages on several heads.
  if (cause === "review-finding" && pr !== undefined) return JSON.stringify([cause, name, "pr", pr.toLowerCase()]);
  return head === undefined ? undefined : JSON.stringify([cause, name, "head", head]);
}

function ownKey({ cause, session, at }: StallFixRow, taken: ReadonlyMap<string, unknown>): string {
  for (let n = 0; ; n += 1) {
    const key = JSON.stringify([cause, session.toLowerCase(), "at", at, n]);
    if (!taken.has(key)) return key;
  }
}

function stateOf(entries: readonly StallFixRow[]): FixState {
  const settles = entries.find((e) => e.action === "raise") ?? entries.find((e) => e.action === "message" || e.action === "restart");
  return STATE_OF[settles?.outcome ?? "reported"];
}

function sentenceOf(entries: readonly [StallFixRow, ...StallFixRow[]]): string {
  const strongest = entries.reduce((best, e) => (DEEDS[e.action].strength > DEEDS[best.action].strength ? e : best));
  const { action, cause, count } = strongest;
  // The watchdog logs a compaction as this pair (isCompaction in src/pipeline/watchdog.ts).
  if (cause === "unclassified" && action === "message") return "The worker's conversation was almost full, so Klyro had it summarised.";
  if (cause === "api-error" && action === "raise" && count === undefined) return `${PROBLEMS[cause]}, and Klyro could not restart it, so its manager decides.`;
  const told = action === "message" && entries.some((e) => e.action === "report") ? " and told its manager" : "";
  const times = cause === "ready-short" && entries.length > 1 ? ` ${entries.length} times` : "";
  return `${PROBLEMS[cause]}, so ${DEEDS[action].deed}${told}${times}.`;
}

const DAY_MS = 24 * 60 * 60_000;

/** How many rows there are, over how many days, and how they stand, such as "3 in the last 2 days: 1 not solved, 2 solved." */
export function fixSummary(rows: readonly FixRow[], now: number): string {
  const oldest = Math.min(...rows.map((r) => Date.parse(r.newest.at)));
  const days = Math.ceil((now - oldest) / DAY_MS);
  const counts = FIX_STATES.flatMap((state) => {
    const count = rows.filter((r) => r.state === state).length;
    return count === 0 ? [] : [`${count} ${FIX_STATE_WORDS[state].counted(count)}`];
  });
  return `${rows.length} in the last ${days <= 1 ? "day" : `${days} days`}: ${counts.join(", ")}.`;
}
