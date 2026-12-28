/**
 * Where each pull request of the triage stands, in
 * `<state>/triage-standing.json` (SPEC.md "Triage pull requests"): what the
 * clerk's last run saw, for the Board to show and for nothing else. The clerk's
 * part for these pull requests (src/pipeline/triage-changes.ts) fills it from
 * the reads it makes anyway. ./triage-trouble.ts is another record: it keeps
 * causes over unclear reads and decides who is told. Only the clerk writes the
 * file, and no merge rests on it.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ChangeOrigin, LinkedPull } from "./codehost/codehost.js";
import { isNotFound, writeFileAtomic } from "./fsutil.js";
import { errorReason } from "./pipeline/errors.js";
import { hasConflicts, type Readiness } from "./pipeline/merge-rules.js";
import { type ChangeRef, formatChangeRef, parseChangeRef, sameChange } from "./refs.js";
import { isChangeKey } from "./sessions/triage-change.js";
import { MAX_SHOWN, shown } from "./shown.js";
import { TRIAGE_STANDINGS, type TriageStandingName } from "./web/shared.js";

const entrySchema = z.object({
  change: z.string().refine(isChangeKey, "not owner/repo#n"),
  head: z.string().regex(/^[0-9a-f]{40,64}$/, "not a full sha"),
  /** Escaped and cut by `shown` before it is stored, so whoever reads it shows it as it is. None on one Klyro does not follow, whose text may be a stranger's. */
  title: z.string().max(MAX_SHOWN).optional(),
  /** None while only the first read of this head worked. */
  standing: z.enum(TRIAGE_STANDINGS).optional(),
});
const fileSchema = z.object({ version: z.literal(1), changes: z.array(entrySchema) });
export type TriageStandingEntry = z.infer<typeof entrySchema>;

function triageStandingFile(stateDir: string): string {
  return join(stateDir, "triage-standing.json");
}

/** The entries, and whether the file is there but cannot be read or does not parse: then it counts as an empty one. A missing file is not broken. */
export interface TriageStandingsRead {
  readonly entries: readonly TriageStandingEntry[];
  readonly broken: boolean;
}

async function load(stateDir: string): Promise<{ readonly entries: TriageStandingEntry[]; readonly broken: boolean }> {
  try {
    const parsed = fileSchema.safeParse(JSON.parse(await readFile(triageStandingFile(stateDir), "utf8")));
    return parsed.success ? { entries: parsed.data.changes, broken: false } : { entries: [], broken: true };
  } catch (error) {
    return { entries: [], broken: !isNotFound(error) };
  }
}

/**
 * What the clerk last saw of each pull request of the triage. It never fails: a
 * broken file gives no entries and says so, for the Board to show, until the
 * clerk's next run writes it afresh. When that write fails, the run notes it.
 */
export async function readTriageStandings(stateDir: string): Promise<TriageStandingsRead> {
  return load(stateDir);
}

/** What a read of a pull request's origin showed, with what the owner's answers say about that head. */
export interface OriginSeen {
  readonly origin: Pick<ChangeOrigin, "state" | "draft" | "headSha" | "baseRef" | "title">;
  /** Whether Klyro follows it, by this read. "unknown" while that cannot be told. */
  readonly followed: "yes" | "no" | "unknown";
  /** The owner answered "hold" about this head, or took its question back. */
  readonly held: boolean;
}

/** What a full read of a pull request showed. */
export interface FullSeen {
  readonly pull: LinkedPull;
  readonly changesAsked: boolean;
  readonly ready: Pick<Readiness, "unmet" | "mergeable">;
}

/** The newest read of each kind in one run, each a whole value; `record` weighs them. */
export interface TriageSeen {
  /** None when GitHub could not be asked, or shows no such pull request. */
  origin?: OriginSeen;
  full?: FullSeen;
}

/** The record during one clerk run. No method but `open` and `save` reads or writes a file, and none throws. */
export class TriageStandings {
  /** The entries as the file holds them; undefined when it is to be written afresh. */
  private readonly stored: string | undefined;

  private constructor(
    private readonly stateDir: string,
    private entries: TriageStandingEntry[],
    broken: boolean,
  ) {
    this.stored = broken ? undefined : JSON.stringify(entries);
  }

  static async open(stateDir: string): Promise<TriageStandings> {
    const { entries, broken } = await load(stateDir);
    return new TriageStandings(stateDir, entries, broken);
  }

  /** Drops every pull request that is not on the triage's record. */
  keepOnly(recorded: readonly ChangeRef[]): void {
    this.entries = this.entries.filter((entry) => recorded.some((change) => sameChange(change, parseChangeRef(entry.change))));
  }

  /**
   * Puts down where a pull request stands after everything a run read of it.
   * Called once per pull request and run, however the run ended for it, so no
   * early return can leave an entry behind.
   */
  record(change: ChangeRef, seen: TriageSeen): void {
    if (seen.origin === undefined) return;
    const { origin, followed } = seen.origin;
    if (origin.state !== "open" || (seen.full !== undefined && seen.full.pull.state !== "open")) return this.remove(change);
    const head = origin.headSha;
    if (followed === "no") return this.put(change, { head, standing: "not-followed" });
    const before = this.find(change);
    const known = before?.head === head;
    const standing = standingOf(seen.origin, seen.full, known ? before.standing : undefined);
    if (standing !== undefined) this.put(change, { head, title: shown(origin.title), standing });
    else if (!known) this.put(change, { head, title: shown(origin.title) });
  }

  /** Writes the file when something changed; a failure is a note. */
  async save(note: (line: string) => void): Promise<void> {
    if (JSON.stringify(this.entries) === this.stored) return;
    try {
      await writeFileAtomic(triageStandingFile(this.stateDir), `${JSON.stringify({ version: 1, changes: this.entries }, null, 2)}\n`);
    } catch (error) {
      note(`where the triage's pull requests stand could not be written for the Board (${errorReason(error)}); tried again next run`);
    }
  }

  private remove(change: ChangeRef): void {
    this.entries = this.entries.filter((entry) => !sameChange(parseChangeRef(entry.change), change));
  }

  private find(change: ChangeRef): TriageStandingEntry | undefined {
    return this.entries.find((entry) => sameChange(parseChangeRef(entry.change), change));
  }

  /** Puts the entry in the place of the one before it, so that the same facts give the same file. */
  private put(change: ChangeRef, facts: Omit<TriageStandingEntry, "change">): void {
    const entry = { change: formatChangeRef(change), ...facts };
    const at = this.entries.findIndex((e) => sameChange(parseChangeRef(e.change), change));
    if (at === -1) this.entries.push(entry);
    else this.entries[at] = entry;
  }
}

/**
 * The first of the table's rows that fits one Klyro follows (SPEC.md "Triage
 * pull requests"). Undefined when the reads cannot tell. `before` is the
 * standing on the same head.
 */
function standingOf({ origin, followed, held }: OriginSeen, full: FullSeen | undefined, before: TriageStandingName | undefined): TriageStandingName | undefined {
  if (followed === "yes" && origin.draft) return "draft";
  // One that changed between the reads is judged on the next run.
  if (full === undefined || full.pull.headSha !== origin.headSha || full.pull.baseRef !== origin.baseRef || full.pull.draft) return undefined;
  if (followed === "yes" && held) return "held";
  const { pull, changesAsked, ready } = full;
  if (hasConflicts(pull)) return "conflict";
  if (pull.checks === "failure") return "checks-failed";
  if (changesAsked) return "changes";
  if (pull.checks === "pending") return "checks-running";
  // GitHub works the merge state out again whenever the base branch moves, which says nothing new about this head.
  if (pull.mergeState === "unknown" && (before === "conflict" || (before === "ready" && ready.unmet.length === 0))) return before;
  return ready.unmet.length > 0 || !ready.mergeable ? "waiting" : "ready";
}
