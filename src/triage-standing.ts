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

/** The entries, and whether the file is there but holds no record: then it counts as an empty one. */
async function load(stateDir: string): Promise<{ readonly entries: TriageStandingEntry[]; readonly broken: boolean }> {
  try {
    const parsed = fileSchema.safeParse(JSON.parse(await readFile(triageStandingFile(stateDir), "utf8")));
    return parsed.success ? { entries: parsed.data.changes, broken: false } : { entries: [], broken: true };
  } catch (error) {
    return { entries: [], broken: !isNotFound(error) };
  }
}

/** What the clerk last saw of each pull request of the triage; none when the file cannot be read. */
export async function readTriageStandings(stateDir: string): Promise<readonly TriageStandingEntry[]> {
  return (await load(stateDir)).entries;
}

type OriginRead = Pick<ChangeOrigin, "state" | "draft" | "headSha" | "title">;

/** What a full read of a pull request shows, as `judge` weighs it. */
export interface StandingRead {
  readonly pull: LinkedPull;
  /** The owner answered "hold" about this head, or took its question back. */
  readonly held: boolean;
  readonly changesAsked: boolean;
  readonly ready: Pick<Readiness, "unmet" | "mergeable">;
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

  /** GitHub shows it as merged or closed. */
  remove(change: ChangeRef): void {
    this.entries = this.entries.filter((entry) => !sameChange(parseChangeRef(entry.change), change));
  }

  /**
   * What a read of its origin alone shows, in the order of the table's rows.
   * One that may be followed but is not `judged` keeps its entry, or has the
   * new head without a standing.
   */
  first(change: ChangeRef, origin: OriginRead, { followed, judged, held = false }: { readonly followed: boolean; readonly judged: boolean; readonly held?: boolean }): void {
    const { state, draft, headSha: head } = origin;
    if (state !== "open") return this.remove(change);
    if (!followed) return this.put(change, { head, standing: "not-followed" });
    const title = shown(origin.title);
    if (judged && (draft || held)) this.put(change, { head, title, standing: draft ? "draft" : "held" });
    else if (this.find(change)?.head !== head) this.put(change, { head, title });
  }

  /** What a full read of this head shows: the first of the table's rows that fits (SPEC.md "Triage pull requests"). */
  judge(change: ChangeRef, title: string, read: StandingRead): void {
    const { pull } = read;
    const before = this.find(change);
    const standing = standingOf(read, before?.head === pull.headSha ? before.standing : undefined);
    if (standing !== undefined) this.put(change, { head: pull.headSha, title: shown(title), standing });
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

/** Undefined keeps the entry as it is. `before` is the standing on the same head. */
function standingOf({ pull, held, changesAsked, ready }: StandingRead, before: TriageStandingName | undefined): TriageStandingName | undefined {
  if (held) return "held";
  if (hasConflicts(pull)) return "conflict";
  if (pull.checks === "failure") return "checks-failed";
  if (changesAsked) return "changes";
  if (pull.checks === "pending") return "checks-running";
  // GitHub works the merge state out again whenever the base branch moves, which says nothing new about this head.
  if (pull.mergeState === "unknown" && (before === "conflict" || (before === "ready" && ready.unmet.length === 0))) return undefined;
  return ready.unmet.length > 0 || !ready.mergeable ? "waiting" : "ready";
}
