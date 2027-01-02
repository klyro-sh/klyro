import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { appendPrivateLine, isNotFound, readTail, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { formatTicketRef, parseTicketRef } from "../refs.js";
import { SECRET_NAME } from "../secret-store/store.js";
import { SAFE_NAME } from "../sessions/activity.js";

/**
 * The log of what workers did with their secrets, `<state>/secrets-audit.jsonl`
 * (SPEC.md "Audit"): a line before each run of a broker command and one after
 * it, which `klyro worker run` writes and `klyro secret audit` reads. It holds
 * names only: no value, no argument or output of a program, and no path. A
 * worker decides how often it runs a command, so past a size the session with
 * the most bytes loses its oldest runs, and the first line says how many went.
 */

/** Past this size the file is cut. */
export const MAX_AUDIT_BYTES = 8 * 1024 * 1024;
/** What a cut leaves at most. */
export const KEPT_AUDIT_BYTES = 4 * 1024 * 1024;
/** How many sessions the `cut` line names. */
export const MAX_CUT_SESSIONS = 50;
/** Room for the `cut` line: 50 names of 200 characters at most, each with its number. */
const CUT_LINE_BYTES = 16 * 1024;
/** A run waits this long at a lock another process holds. */
const LOCK = { waitMs: 2_000, retryMs: 50 } as const;

const session = z.string().regex(SAFE_NAME);
const count = z.int().min(1);

const runSchema = z.strictObject({
  kind: z.literal("run"),
  at: z.iso.datetime(),
  /** A random id, which the run's `end` repeats. */
  run: z.uuid(),
  session,
  ticket: z.string().refine(isTicketKey),
  command: z.string().regex(SECRET_NAME),
  secrets: z.array(z.string().regex(SECRET_NAME)).min(1),
});
const endSchema = z.strictObject({
  kind: z.literal("end"),
  at: z.iso.datetime(),
  run: z.uuid(),
  session,
  /** The program's exit code, `ended` when Klyro ended it, or `not-started` when it never ran. */
  outcome: z.union([z.int().min(0), z.enum(["ended", "not-started"])]),
});
const cutSchema = z
  .strictObject({
    kind: z.literal("cut"),
    /** All lines removed so far. */
    lines: count,
    /** The sessions that lost the most, the most first. */
    sessions: z.array(z.strictObject({ session, lines: count })).max(MAX_CUT_SESSIONS),
  })
  .refine(({ lines, sessions }) => lines >= sum(sessions));
const lineSchema = z.union([runSchema, endSchema, cutSchema]);

type Line = z.infer<typeof lineSchema>;
type RunLine = z.infer<typeof runSchema>;
type EndLine = z.infer<typeof endSchema>;
export type AuditCut = Omit<z.infer<typeof cutSchema>, "kind">;
export type AuditOutcome = EndLine["outcome"];

/** A run, with its end once that is in the log. */
export interface AuditRun extends Omit<RunLine, "kind"> {
  readonly end?: Pick<EndLine, "at" | "outcome">;
}

export interface AuditEntries {
  /** In the file's order. */
  readonly runs: readonly AuditRun[];
  /** What was removed so far to keep the file small; missing when nothing was. */
  readonly cut?: AuditCut;
  /** How many lines of the file could not be read. */
  readonly unreadable: number;
}

function isTicketKey(text: string): boolean {
  try {
    return formatTicketRef(parseTicketRef(text)) === text;
  } catch {
    return false;
  }
}

function sum(sessions: readonly { readonly lines: number }[]): number {
  return sessions.reduce((all, { lines }) => all + lines, 0);
}

export function secretAuditFile(stateDir: string): string {
  return join(stateDir, "secrets-audit.jsonl");
}

/** Every entry, none when there is no file. Throws when something else than a file that can be read is in its place. */
export async function readSecretAudit(stateDir: string): Promise<AuditEntries> {
  const { lines, cut, unreadable } = await readLines(secretAuditFile(stateDir));
  const ends = new Map(lines.flatMap(({ line }) => (line.kind === "end" ? [[endKey(line), line] as const] : [])));
  const runs = lines.flatMap(({ line }): AuditRun[] => {
    if (line.kind !== "run") return [];
    const { kind: _, ...run } = line;
    const end = ends.get(endKey(line));
    return [{ ...run, ...(end !== undefined ? { end: { at: end.at, outcome: end.outcome } } : {}) }];
  });
  return { runs, ...(cut !== undefined ? { cut } : {}), unreadable };
}

export interface SecretAuditDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  /** Writes the cut file; `writeFileAtomic`, unless a test passes its own. */
  readonly write?: (file: string, content: string) => Promise<void>;
}

/** Adds the lines of broker runs. */
export class SecretAudit {
  private readonly file: string;

  constructor(private readonly deps: SecretAuditDeps) {
    this.file = secretAuditFile(deps.stateDir);
  }

  /** The line of a run that is about to start. Throws when a read would not take it, when it cannot be written, or when the lock stays held for 2 seconds. */
  run(run: Omit<RunLine, "kind" | "at">): Promise<void> {
    const { run: id, session, ticket, command, secrets } = run;
    return this.append((at) => ({ kind: "run", at, run: id, session, ticket, command, secrets }));
  }

  /** The line of how a run ended. Throws as `run` does. */
  end({ run, session, outcome }: Omit<EndLine, "kind" | "at">): Promise<void> {
    return this.append((at) => ({ kind: "end", at, run, session, outcome }));
  }

  private async append(lineAt: (at: string) => RunLine | EndLine): Promise<void> {
    await withLock(`${this.file}.lock`, { clock: this.deps.clock, ...LOCK }, async () => {
      // Checked as a read checks it: a line no read takes would be a run without a trace.
      const line = JSON.stringify(lineSchema.parse(lineAt(new Date(this.deps.clock.now()).toISOString())));
      // A write cut short, as on a full disk, must not take this line with it.
      await appendPrivateLine(this.file, (await this.endsTorn()) ? `\n${line}` : line);
      // The line is saved: a cut that fails is tried again after the next one.
      await this.cut().catch(() => undefined);
    });
  }

  private async endsTorn(): Promise<boolean> {
    try {
      const last = await readTail(this.file, 1);
      return last !== "" && last !== "\n";
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  private async cut(): Promise<void> {
    if ((await stat(this.file)).size <= MAX_AUDIT_BYTES) return;
    const { write = writeFileAtomic } = this.deps;
    await write(this.file, cutText(await readLines(this.file)));
  }
}

interface FileLine {
  readonly text: string;
  readonly line: RunLine | EndLine;
}

interface FileLines {
  readonly lines: readonly FileLine[];
  readonly cut?: AuditCut;
  readonly unreadable: number;
}

async function readLines(file: string): Promise<FileLines> {
  const texts = (await readRegularFile(file)).split("\n").filter((text) => text !== "");
  const lines: FileLine[] = [];
  let cut: AuditCut | undefined;
  let unreadable = 0;
  for (const [i, text] of texts.entries()) {
    const line = parseLine(text);
    if (line === undefined) unreadable += 1;
    else if (line.kind !== "cut") lines.push({ text, line });
    else if (i === 0) cut = { lines: line.lines, sessions: line.sessions };
    // Klyro writes it as the first line only.
    else unreadable += 1;
  }
  return { lines, ...(cut !== undefined ? { cut } : {}), unreadable };
}

/** The text of a file, "" when there is none. It follows no link, waits at no pipe, and throws for anything but a regular file. */
async function readRegularFile(file: string): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isNotFound(error)) return "";
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) throw new Error("it is not a regular file");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

function parseLine(text: string): Line | undefined {
  try {
    return lineSchema.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/** An `end` belongs to the run of the same id and session. */
const endKey = ({ run, session }: RunLine | EndLine): string => `${session} ${run}`;

/** What is left of a session while a cut goes on. */
interface SessionLines {
  bytes: number;
  /** Its runs, the oldest first, each with the places of its lines. */
  readonly runs: { readonly places: number[]; bytes: number }[];
  /** How many of `runs` went. */
  gone: number;
}

/**
 * The text of the file after a cut. Lines that cannot be read and ends without
 * their run go first, then the oldest run of the session with the most bytes,
 * until the rest fits: a session that floods the log loses its own lines.
 */
function cutText({ lines, cut, unreadable }: FileLines): string {
  const sessions = new Map<string, SessionLines>();
  const runs = new Map<string, SessionLines["runs"][number]>();
  const lost = new Map(cut?.sessions.map(({ session, lines }) => [session, lines]));
  const lose = (session: string, n: number): void => void lost.set(session, (lost.get(session) ?? 0) + n);
  const removed = new Set<number>();
  let total = CUT_LINE_BYTES;

  for (const [place, { text, line }] of lines.entries()) {
    const bytes = Buffer.byteLength(text) + 1;
    let run = runs.get(endKey(line));
    let own = sessions.get(line.session);
    if (line.kind === "run" && run === undefined) {
      runs.set(endKey(line), (run = { places: [], bytes: 0 }));
      if (own === undefined) sessions.set(line.session, (own = { bytes: 0, runs: [], gone: 0 }));
      own.runs.push(run);
    }
    if (run === undefined || own === undefined) {
      removed.add(place);
      lose(line.session, 1);
      continue;
    }
    run.places.push(place);
    run.bytes += bytes;
    own.bytes += bytes;
    total += bytes;
  }

  while (total > KEPT_AUDIT_BYTES) {
    let largest: [string, SessionLines] | undefined;
    for (const one of sessions) if (largest === undefined || one[1].bytes > largest[1].bytes) largest = one;
    const oldest = largest?.[1].runs[largest[1].gone];
    if (largest === undefined || oldest === undefined) break;
    const [name, own] = largest;
    own.gone += 1;
    own.bytes -= oldest.bytes;
    total -= oldest.bytes;
    for (const place of oldest.places) removed.add(place);
    lose(name, oldest.places.length);
  }

  const kept = lines.flatMap(({ text }, place) => (removed.has(place) ? [] : [text]));
  const all = (cut?.lines ?? 0) + unreadable + removed.size;
  const most = [...lost].map(([session, lines]) => ({ session, lines })).sort((a, b) => b.lines - a.lines);
  const first = all === 0 ? [] : [JSON.stringify({ kind: "cut", lines: all, sessions: most.slice(0, MAX_CUT_SESSIONS) })];
  return [...first, ...kept].map((text) => `${text}\n`).join("");
}
