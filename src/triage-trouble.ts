/**
 * What stands against each pull request of the triage and since when, in
 * `<state>/triage-trouble.json` (SPEC.md "Triage pull requests"). The clerk's
 * part for these pull requests (src/pipeline/triage-changes.ts) finds the
 * causes; this keeps them between runs, with what the triage was told of them
 * (src/pipeline/triage-tell.ts tells it), and makes the Inbox items of them.
 * Only the clerk writes the file. It holds refs, shas, times and the id of a
 * review, and no text of GitHub's.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "./clock.js";
import { isNotFound, writeFileAtomic } from "./fsutil.js";
import { withLock } from "./lock.js";
import type { ClerkState } from "./pipeline/state.js";
import { type ChangeRef, formatChangeRef, parseChangeRef, sameChange } from "./refs.js";
import { isChangeKey } from "./sessions/triage-change.js";

/** How long a cause stands before the owner gets an item. */
export const TROUBLE_MS = 24 * 60 * 60_000;

/** The stop rule of what the triage is told: a pull request gets this many notices in its life. */
export const MAX_NOTICES = 5;
/** How long an entry off the triage's record stays after its last change, only for what was told. */
const KEPT_MS = 30 * 24 * 60 * 60_000;

/** The state of these items in `escalated` of clerk.json. */
export const TRIAGE_STUCK = "triage-stuck";
const KEY_PREFIX = `${TRIAGE_STUCK}:`;

/** The key of a pull request's entry in `escalated`, which is its Inbox item's id too; with none, of the item about the file itself. */
export const triageStuckKey = (change?: ChangeRef): string => `${KEY_PREFIX}${change === undefined ? "record" : formatChangeRef(change).toLowerCase()}`;
const RECORD_KEY = triageStuckKey();

/** Whether an entry of `escalated` is one of these items, which stay until the triage's pull requests were followed. */
export const isTriageStuckKey = (key: string): boolean => key.startsWith(KEY_PREFIX);

/** Each cause in the item's words, in the order the item names them. */
const CAUSE_WORDS = {
  checks: "its checks failed",
  changes: "changes are asked for",
  conflict: "it conflicts with its base branch",
} as const;
type Cause = keyof typeof CAUSE_WORDS;
const CAUSES = Object.keys(CAUSE_WORDS) as Cause[];

/** What a full read shows of each cause: true begins it, false ends it, undefined does neither. */
export type TroubleRead = Readonly<Record<Cause, boolean | undefined>>;

/** Why no session could be started, in the item's words. */
const NO_START_WORDS = {
  off: "the triage is off (selfImprovement.enabled)",
  paused: "the triage is paused by its stop rule",
} as const;
export type NoStart = keyof typeof NO_START_WORDS;

const time = z.iso.datetime();
const sha = z.string().regex(/^[0-9a-f]{40,64}$/, "not a full sha");
/** Loose: a field a newer Klyro added is written back as it was. */
const entrySchema = z.looseObject({
  change: z.string().refine(isChangeKey, "not owner/repo#n"),
  head: sha,
  /** When the clerk first saw each standing cause on this head. */
  causes: z.strictObject({ checks: time.optional(), changes: time.optional(), conflict: time.optional() }),
  /** When the clerk first found a cause due. The item stands while this is set. */
  raisedAt: time.optional(),
  /** The standing causes the triage was not told of. */
  untold: z.array(z.enum(CAUSES)).optional(),
  /** The last `off` or `paused` that a try to start a session answered; a try that throws leaves it as it was. On every entry with an untold cause, also one that try was not for. */
  noStart: z.enum(["off", "paused"]).optional(),
  // What was told. These outlast a new head and the end of the causes; `changedAt` is there with them.
  notices: z.number().int().min(0).optional(),
  /** The head each cause was last told on. */
  toldOn: z.strictObject({ checks: sha.optional(), changes: sha.optional(), conflict: sha.optional() }).optional(),
  /** The id of the request for changes that was last told. */
  toldReview: z.string().optional(),
  /** When the entry last changed. */
  changedAt: time.optional(),
});
const fileSchema = z.strictObject({
  version: z.literal(1),
  changes: z.array(entrySchema).refine((list) => new Set(list.map((e) => e.change.toLowerCase())).size === list.length, "names a pull request twice"),
});
type Entry = z.infer<typeof entrySchema>;

function triageTroubleFile(stateDir: string): string {
  return join(stateDir, "triage-trouble.json");
}

/** The entries with the file's text, or undefined when the file cannot be read or does not parse. A missing file holds none. */
async function load(stateDir: string): Promise<{ readonly entries: Entry[]; readonly text?: string } | undefined> {
  try {
    const text = await readFile(triageTroubleFile(stateDir), "utf8");
    const parsed = fileSchema.safeParse(JSON.parse(text));
    return parsed.success ? { entries: parsed.data.changes, text } : undefined;
  } catch (error) {
    return isNotFound(error) ? { entries: [] } : undefined;
  }
}

const wordsOf = (causes: readonly Cause[]): string => CAUSES.filter((cause) => causes.includes(cause)).map((cause) => CAUSE_WORDS[cause]).join("; ");
const standingOf = ({ causes }: Pick<Entry, "causes">): Cause[] => CAUSES.filter((cause) => causes[cause] !== undefined);
const troubleLine = (change: string, head: string, causes: readonly Cause[]): string => `${change} on ${head.slice(0, 7)}: ${wordsOf(causes)}`;

/** One line for each pull request something stands against that may still get a notice, for the daily triage's prompt. None when the record cannot be read. */
export async function standingTrouble(stateDir: string): Promise<string[]> {
  const { entries } = (await load(stateDir)) ?? { entries: [] };
  return entries.filter((entry) => standingOf(entry).length > 0 && (entry.notices ?? 0) < MAX_NOTICES).map((entry) => troubleLine(entry.change, entry.head, standingOf(entry)));
}

/** What one pull request adds to a notice, as `mark` counts it. */
export interface TroubleNotice {
  readonly change: string;
  /** Klyro's own words, with the ref, the short sha and the causes. */
  readonly line: string;
}

export interface TriageTroubleDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  readonly dryRun?: boolean | undefined;
}

/** The notices one `mark` counted. When there are any, one of `told` and `untell` says how the telling went. Neither throws. */
export interface MarkedNotices {
  /** Empty when there is nothing to tell. */
  readonly notices: readonly TroubleNotice[];
  /** The notices went out, so whatever kept a session from starting is over. */
  told(): void;
  /**
   * The notices did not go out, or their send failed: puts back what `mark`
   * changed, and keeps why no session starts on every entry with an untold
   * cause. False when that could not be written.
   */
  untell(why?: NoStart): Promise<boolean>;
}

/**
 * The record during one clerk run. Its methods never throw. The order: the
 * reads of every pull request, then `mark` and the telling, and `raise` last,
 * since the items depend on what was told.
 */
export class TriageTrouble {
  /** The entries as the file holds them. */
  private stored: string;
  /** The entries as the run found them, with the file's text, so that putting them back gives the same file. */
  private readonly found: { readonly entries: string; readonly text: string | undefined };
  /** The time of every change of this run, whatever a wait for a lock takes. */
  private readonly now: number;
  /** What this run's own full reads found standing, by the entry's key, with the id of the request for changes. */
  private readonly seen = new Map<string, { readonly causes: readonly Cause[]; readonly review: string | undefined }>();

  private constructor(
    private readonly deps: TriageTroubleDeps,
    private entries: Entry[],
    /** The file could not be read, so it is left as it is. */
    private readonly unreadable: boolean,
    text: string | undefined,
  ) {
    this.stored = JSON.stringify(entries);
    this.found = { entries: this.stored, text };
    this.now = deps.clock.now();
  }

  static async open(deps: TriageTroubleDeps): Promise<TriageTrouble> {
    const read = await load(deps.stateDir);
    return new TriageTrouble(deps, read?.entries ?? [], read === undefined, read?.text);
  }

  /** The head a read shows: another one than the record's starts the causes afresh. */
  sawHead(change: ChangeRef, head: string): void {
    const entry = this.find(change);
    if (entry !== undefined && entry.head !== head) this.clear(change, head);
  }

  /** Nothing stands against it now. What was told stays. */
  clear(change: ChangeRef, head: string): void {
    const entry = this.find(change);
    this.seen.delete(keyOf(formatChangeRef(change)));
    if (entry !== undefined) this.change(entry, () => reset(entry, head));
  }

  /** What a full read of this head shows. `review` is the id of the newest request for changes that stands. */
  judge(change: ChangeRef, head: string, read: TroubleRead, review?: string): void {
    this.sawHead(change, head);
    let entry = this.find(change);
    if (entry === undefined) {
      if (!CAUSES.some((cause) => read[cause] === true)) return;
      entry = { change: formatChangeRef(change), head, causes: {} };
      this.entries.push(entry);
    }
    const { causes } = entry;
    this.change(entry, () => {
      for (const cause of CAUSES) {
        if (read[cause] === true) causes[cause] ??= this.at;
        else if (read[cause] === false) delete causes[cause];
      }
      const told = (cause: Cause) => (cause === "changes" && review !== undefined ? entry.toldReview === review : entry.toldOn?.[cause] === head);
      setUntold(entry, standingOf(entry).filter((cause) => !told(cause)));
    });
    this.seen.set(keyOf(entry.change), { causes: CAUSES.filter((cause) => read[cause] === true), review });
  }

  /**
   * Counts one notice for each pull request with an untold cause that this
   * run's own read found, and saves that before anything is told. Undefined
   * when the record could not be written and stays as it was.
   */
  async mark(): Promise<MarkedNotices | undefined> {
    const before = structuredClone(this.entries);
    const notices: TroubleNotice[] = [];
    const marked: MarkedNotices = { notices, told: () => this.told(), untell: (why) => this.untell(before, why) };
    if (this.unreadable) return marked;
    for (const entry of this.entries) {
      const seen = this.seen.get(keyOf(entry.change));
      const causes = entry.untold?.filter((cause) => seen?.causes.includes(cause) === true) ?? [];
      const count = (entry.notices ?? 0) + 1;
      if (causes.length === 0 || count > MAX_NOTICES) continue;
      entry.notices = count;
      this.change(entry, () => {
        entry.toldOn = { ...entry.toldOn, ...Object.fromEntries(causes.map((cause) => [cause, entry.head])) };
        if (causes.includes("changes") && seen?.review !== undefined) entry.toldReview = seen.review;
        setUntold(entry, entry.untold?.filter((cause) => !causes.includes(cause)) ?? []);
      });
      notices.push({ change: entry.change, line: `${troubleLine(entry.change, entry.head, causes)} (notice ${count} of ${MAX_NOTICES})` });
    }
    if (notices.length === 0) return marked;
    if (!(await this.save())) {
      this.entries = before;
      return undefined;
    }
    return marked;
  }

  private told(): void {
    for (const entry of this.entries) if (entry.noStart !== undefined) this.change(entry, () => delete entry.noStart);
  }

  private async untell(before: Entry[], why: NoStart | undefined): Promise<boolean> {
    this.entries = before;
    if (why !== undefined) for (const entry of this.entries) if (entry.untold !== undefined) this.change(entry, () => (entry.noStart = why));
    return this.save();
  }

  /** It is merged or closed. Saved at once, so its entry goes before the pull request leaves the triage's record. */
  async remove(change: ChangeRef): Promise<void> {
    this.entries = this.entries.filter((entry) => !sameChange(parseChangeRef(entry.change), change));
    await this.save();
  }

  /** Drops every pull request that is not on the triage's record, but keeps for a time what was told of it. */
  keepOnly(recorded: readonly ChangeRef[]): void {
    this.entries = this.entries.filter((entry) => {
      if (recorded.some((change) => sameChange(change, parseChangeRef(entry.change)))) return true;
      if ((entry.notices ?? 0) === 0) return false;
      this.change(entry, () => reset(entry, entry.head));
      entry.changedAt ??= this.at;
      return this.now - Date.parse(entry.changedAt) < KEPT_MS;
    });
  }

  /**
   * Works out which items are due, saves the record and puts the items in place
   * of the ones in `state`; `act` gets a line for each new one. `live`: whether
   * a triage session is there.
   */
  async raise(state: Pick<ClerkState, "escalated">, session: string, live: boolean, act: (line: string) => void): Promise<void> {
    for (const entry of this.entries) {
      const since = oldest(entry);
      // Only a read raises an item for its age, and only a read ends it.
      const aged = since !== undefined && this.now - since >= TROUBLE_MS && (entry.raisedAt !== undefined || this.seen.has(keyOf(entry.change)));
      if (aged || whyUntold(entry, live) !== undefined) entry.raisedAt ??= this.at;
      else delete entry.raisedAt;
    }
    const saved = await this.save();
    const before = new Map(Object.entries(state.escalated).filter(([key]) => isTriageStuckKey(key)));
    for (const key of before.keys()) delete state.escalated[key];
    for (const entry of this.entries) {
      const { change, head, raisedAt } = entry;
      const since = oldest(entry);
      if (raisedAt === undefined || since === undefined) continue;
      const key = triageStuckKey(parseChangeRef(change));
      const why = whyUntold(entry, live);
      const text = `${change} of the triage has stood still on ${head.slice(0, 7)}${why === undefined ? " for over a day" : `, and ${why}`}: ${wordsOf(standingOf(entry))}. Fix it, close it, or tell the triage what to do.`;
      state.escalated[key] = { track: change, session, state: TRIAGE_STUCK, since, at: Date.parse(raisedAt), text };
      if (!before.has(key)) act(`raise in the inbox that ${change} of the triage stands still`);
    }
    const problem = this.unreadable
      ? { what: "read", fix: "Remove that file, and Klyro starts it afresh." }
      : saved
        ? undefined
        : { what: "written", fix: "Check the disk and the file's permissions." };
    if (problem === undefined) return;
    const now = this.deps.clock.now();
    const { since, at } = before.get(RECORD_KEY) ?? { since: now, at: now };
    const text = `Klyro cannot tell which pull requests of the triage stand still: triage-trouble.json in its state folder cannot be ${problem.what}. ${problem.fix}`;
    state.escalated[RECORD_KEY] = { track: "triage", session, state: TRIAGE_STUCK, since, at, text };
    if (!before.has(RECORD_KEY)) act(`raise in the inbox that triage-trouble.json cannot be ${problem.what}`);
  }

  private get at(): string {
    return new Date(this.now).toISOString();
  }

  /** Changes an entry, and notes when on one the triage was told of. */
  private change(entry: Entry, apply: () => void): void {
    const before = JSON.stringify(entry);
    apply();
    if ((entry.notices ?? 0) > 0 && JSON.stringify(entry) !== before) entry.changedAt = this.at;
  }

  private find(change: ChangeRef): Entry | undefined {
    return this.entries.find((entry) => sameChange(parseChangeRef(entry.change), change));
  }

  /** Writes the record when it changed. False when that failed; a file that could not be read is never written. */
  private async save(): Promise<boolean> {
    const text = JSON.stringify(this.entries);
    if (this.deps.dryRun === true || this.unreadable || text === this.stored) return true;
    const { stateDir, clock } = this.deps;
    const { found } = this;
    const file = text === found.entries && found.text !== undefined ? found.text : `${JSON.stringify({ version: 1, changes: this.entries }, null, 2)}\n`;
    try {
      await withLock(join(stateDir, "triage-trouble.lock"), { clock, waitMs: 10_000, retryMs: 100 }, () =>
        writeFileAtomic(triageTroubleFile(stateDir), file),
      );
    } catch {
      return false;
    }
    this.stored = text;
    return true;
  }
}

const keyOf = (change: string): string => change.toLowerCase();

function reset(entry: Entry, head: string): void {
  entry.head = head;
  entry.causes = {};
  delete entry.raisedAt;
  setUntold(entry, []);
}

/** Why no session was started goes with the last untold cause. */
function setUntold(entry: Entry, causes: Cause[]): void {
  if (causes.length > 0) {
    entry.untold = causes;
    return;
  }
  delete entry.untold;
  delete entry.noStart;
}

/** Why the triage will not hear of a cause it was not told of; undefined when it was told of all, or may still be told. */
function whyUntold({ untold, notices = 0, noStart }: Entry, live: boolean): string | undefined {
  if (untold === undefined || untold.length === 0) return undefined;
  if (notices >= MAX_NOTICES) return `the triage was told ${MAX_NOTICES} times`;
  return noStart !== undefined && !live ? NO_START_WORDS[noStart] : undefined;
}

/** When its oldest standing cause began (epoch ms). */
function oldest({ causes }: Pick<Entry, "causes">): number | undefined {
  const times = CAUSES.flatMap((cause) => (causes[cause] !== undefined ? [Date.parse(causes[cause])] : []));
  return times.length > 0 ? Math.min(...times) : undefined;
}
