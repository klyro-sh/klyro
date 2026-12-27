/**
 * What stands against each pull request of the triage and since when, in
 * `<state>/triage-trouble.json` (SPEC.md "Triage pull requests"). The clerk's
 * part for these pull requests (src/pipeline/triage-changes.ts) finds the
 * causes; this keeps them between runs and makes the Inbox items of them. Only
 * the clerk writes the file. It holds refs, shas and times, and no text of
 * GitHub's.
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

const time = z.iso.datetime();
/** Loose: a field a newer Klyro added is written back as it was. */
const entrySchema = z.looseObject({
  change: z.string().refine(isChangeKey, "not owner/repo#n"),
  head: z.string().regex(/^[0-9a-f]{40,64}$/, "not a full sha"),
  /** When the clerk first saw each standing cause on this head. */
  causes: z.strictObject({ checks: time.optional(), changes: time.optional(), conflict: time.optional() }),
  /** When the clerk first found a cause due. The item stands while this is set. */
  raisedAt: time.optional(),
});
const fileSchema = z.strictObject({
  version: z.literal(1),
  changes: z.array(entrySchema).refine((list) => new Set(list.map((e) => e.change.toLowerCase())).size === list.length, "names a pull request twice"),
});
type Entry = z.infer<typeof entrySchema>;

function triageTroubleFile(stateDir: string): string {
  return join(stateDir, "triage-trouble.json");
}

/** The entries, or undefined when the file cannot be read or does not parse. A missing file holds none. */
async function load(stateDir: string): Promise<Entry[] | undefined> {
  try {
    const parsed = fileSchema.safeParse(JSON.parse(await readFile(triageTroubleFile(stateDir), "utf8")));
    return parsed.success ? parsed.data.changes : undefined;
  } catch (error) {
    return isNotFound(error) ? [] : undefined;
  }
}

export interface TriageTroubleDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  readonly dryRun?: boolean | undefined;
}

/** The record during one clerk run. Its methods never throw. */
export class TriageTrouble {
  /** The entries as the file holds them. */
  private stored: string;

  private constructor(
    private readonly deps: TriageTroubleDeps,
    private entries: Entry[],
    /** The file could not be read, so it is left as it is. */
    private readonly unreadable: boolean,
  ) {
    this.stored = JSON.stringify(entries);
  }

  static async open(deps: TriageTroubleDeps): Promise<TriageTrouble> {
    const entries = await load(deps.stateDir);
    return new TriageTrouble(deps, entries ?? [], entries === undefined);
  }

  /** The head a read shows: another one than the record's starts the causes afresh. */
  sawHead(change: ChangeRef, head: string): void {
    const entry = this.find(change);
    if (entry !== undefined && entry.head !== head) this.clear(change, head);
  }

  /** Nothing stands against it now. */
  clear(change: ChangeRef, head: string): void {
    const entry = this.find(change);
    if (entry === undefined) return;
    entry.head = head;
    entry.causes = {};
    delete entry.raisedAt;
  }

  /** What a full read of this head shows, and whether a cause is due by now. */
  judge(change: ChangeRef, head: string, read: TroubleRead): void {
    this.sawHead(change, head);
    let entry = this.find(change);
    if (entry === undefined) {
      if (!CAUSES.some((cause) => read[cause] === true)) return;
      entry = { change: formatChangeRef(change), head, causes: {} };
      this.entries.push(entry);
    }
    const now = this.deps.clock.now();
    const at = new Date(now).toISOString();
    for (const cause of CAUSES) {
      if (read[cause] === true) entry.causes[cause] ??= at;
      else if (read[cause] === false) delete entry.causes[cause];
    }
    const since = oldest(entry);
    if (since === undefined || now - since < TROUBLE_MS) delete entry.raisedAt;
    else entry.raisedAt ??= at;
  }

  /** It is merged or closed. Saved at once, so its entry goes before the pull request leaves the triage's record. */
  async remove(change: ChangeRef): Promise<void> {
    this.entries = this.entries.filter((entry) => !sameChange(parseChangeRef(entry.change), change));
    await this.save();
  }

  /** Drops every pull request that is not on the triage's record. */
  keepOnly(recorded: readonly ChangeRef[]): void {
    this.entries = this.entries.filter((entry) => recorded.some((change) => sameChange(change, parseChangeRef(entry.change))));
  }

  /** Saves the record and puts its items in place of the ones in `state`; `act` gets a line for each new one. */
  async raise(state: Pick<ClerkState, "escalated">, session: string, act: (line: string) => void): Promise<void> {
    const saved = await this.save();
    const before = new Map(Object.entries(state.escalated).filter(([key]) => isTriageStuckKey(key)));
    for (const key of before.keys()) delete state.escalated[key];
    for (const { change, head, causes, raisedAt } of this.entries) {
      const since = oldest({ causes });
      if (raisedAt === undefined || since === undefined) continue;
      const key = triageStuckKey(parseChangeRef(change));
      const words = CAUSES.filter((cause) => causes[cause] !== undefined).map((cause) => CAUSE_WORDS[cause]);
      const text = `${change} of the triage has stood still on ${head.slice(0, 7)} for over a day: ${words.join("; ")}. Fix it, close it, or tell the triage what to do.`;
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

  private find(change: ChangeRef): Entry | undefined {
    return this.entries.find((entry) => sameChange(parseChangeRef(entry.change), change));
  }

  /** Writes the record when it changed. False when that failed; a file that could not be read is never written. */
  private async save(): Promise<boolean> {
    const text = JSON.stringify(this.entries);
    if (this.deps.dryRun === true || this.unreadable || text === this.stored) return true;
    const { stateDir, clock } = this.deps;
    try {
      await withLock(join(stateDir, "triage-trouble.lock"), { clock, waitMs: 10_000, retryMs: 100 }, () =>
        writeFileAtomic(triageTroubleFile(stateDir), `${JSON.stringify({ version: 1, changes: this.entries }, null, 2)}\n`),
      );
    } catch {
      return false;
    }
    this.stored = text;
    return true;
  }
}

/** When its oldest standing cause began (epoch ms). */
function oldest({ causes }: Pick<Entry, "causes">): number | undefined {
  const times = CAUSES.flatMap((cause) => (causes[cause] !== undefined ? [Date.parse(causes[cause])] : []));
  return times.length > 0 ? Math.min(...times) : undefined;
}
