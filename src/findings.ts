import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "./clock.js";
import { isNotFound, writeFileAtomic } from "./fsutil.js";
import { withLock } from "./lock.js";
import { safeText, sharesWords } from "./text.js";

/**
 * findings.json: small problems a session noticed outside its ticket, too
 * minor for a ticket of their own. A report of a known one joins it, so the
 * count says how often it was seen.
 */

/** From no rating to the highest: a repeat only ever moves a finding to the right. */
export const FINDING_PRIORITIES = ["unrated", "lowest", "low"] as const;
export type FindingPriority = (typeof FINDING_PRIORITIES)[number];

const MAX_TEXT = 500;
const MAX_WHERE = 300;

const findingSchema = z.strictObject({
  id: z.string().regex(/^N-[0-9a-f]{6}$/),
  /** owner/repo in lower case. */
  repo: z.string().min(1),
  priority: z.enum(FINDING_PRIORITIES),
  /** Relative to the repo's root. Only stored and compared, never opened. */
  file: z.string().min(1),
  line: z.int().min(1).optional(),
  what: z.string().min(1),
  /** One item per session that reported it, the first one first. */
  seen: z.array(z.strictObject({ at: z.iso.datetime(), session: z.string().min(1), ticket: z.string().optional() })).min(1),
  dismissed: z.strictObject({ at: z.iso.datetime(), by: z.string().min(1), reason: z.string().min(1) }).optional(),
});
const fileSchema = z.strictObject({ version: z.literal(1), findings: z.array(findingSchema) });

export type LoggedFinding = z.infer<typeof findingSchema>;

export interface NewFinding {
  readonly repo: string;
  readonly priority: FindingPriority;
  readonly file: string;
  readonly line?: number;
  readonly what: string;
  readonly session: string;
  readonly ticket?: string;
}

export function findingsFile(stateDir: string): string {
  return join(stateDir, "findings.json");
}

/** Reads `--priority`. */
export function parsePriority(text: string): FindingPriority {
  const priority = FINDING_PRIORITIES.find((p) => p === text);
  if (priority === undefined) {
    throw new Error(`--priority must be low, lowest or unrated, not "${safeText(text)}": medium and above belongs in a ticket, so name it on a FOLLOW-UP: line`);
  }
  return priority;
}

/** Reads `--where`: a path inside the repo, with an optional line number. */
export function parseWhere(text: string): { file: string; line?: number } {
  const refuse = (why: string) => new Error(`--where "${safeText(text)}" ${why}: use a path from the repo's root, such as src/a.ts or src/a.ts:12`);
  const where = text.startsWith("./") ? text.slice(2) : text;
  if ([...where].length > MAX_WHERE) throw refuse(`is longer than ${MAX_WHERE} characters`);
  if (/\p{Cc}/u.test(where)) throw refuse("holds a control character");
  const colon = where.lastIndexOf(":");
  const file = colon === -1 ? where : where.slice(0, colon);
  if (file.includes(":")) throw refuse("holds more than one `:`");
  if (file.startsWith("~") || file.split("/").some((part) => part === "" || part === "." || part === "..")) throw refuse("is not a path inside the repo");
  if (colon === -1) return { file };
  const digits = where.slice(colon + 1);
  const line = Number(digits);
  if (!/^\d+$/.test(digits) || !Number.isSafeInteger(line) || line < 1) throw refuse("has no whole line number from 1 up after the `:`");
  return { file, line };
}

/** One line of text, 1 to 500 characters. */
export function cleanText(text: string, name: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const length = [...clean].length;
  if (length === 0) throw new Error(`${name} is empty`);
  if (length > MAX_TEXT) throw new Error(`${name} has ${length} characters; keep it to ${MAX_TEXT}`);
  return clean;
}

function firstSeen(finding: LoggedFinding): number {
  return Date.parse(finding.seen[0]?.at ?? "");
}

/** An unrated finding still needs a look, a lowest one does not. */
const LIST_ORDER: readonly FindingPriority[] = ["low", "unrated", "lowest"];

function listOrder(a: LoggedFinding, b: LoggedFinding): number {
  return LIST_ORDER.indexOf(a.priority) - LIST_ORDER.indexOf(b.priority) || b.seen.length - a.seen.length || firstSeen(a) - firstSeen(b);
}

export class FindingStore {
  constructor(private readonly deps: { readonly stateDir: string; readonly clock: Clock }) {}

  /** Records a finding, or counts it on the one it repeats. */
  async add(input: NewFinding): Promise<{ finding: LoggedFinding; repeat: boolean }> {
    const what = cleanText(input.what, "the finding's text");
    return this.change((findings) => {
      const sighting = { at: this.now(), session: input.session, ...(input.ticket !== undefined ? { ticket: input.ticket } : {}) };
      const known = findRepeated(findings, input.repo, input.file, what);
      if (known !== undefined) {
        if (input.line !== undefined) known.line = input.line;
        if (FINDING_PRIORITIES.indexOf(input.priority) > FINDING_PRIORITIES.indexOf(known.priority)) known.priority = input.priority;
        if (!known.seen.some((s) => s.session === input.session)) known.seen.push(sighting);
        return { finding: known, repeat: true };
      }
      const finding: LoggedFinding = {
        id: newId(findings),
        repo: input.repo,
        priority: input.priority,
        file: input.file,
        ...(input.line !== undefined ? { line: input.line } : {}),
        what,
        seen: [sighting],
      };
      findings.push(finding);
      return { finding, repeat: false };
    });
  }

  /** Open findings, the ones most worth a look first; with `all`, dismissed ones too. */
  async list(options: { repo?: string; all?: boolean } = {}): Promise<LoggedFinding[]> {
    const findings = await this.read();
    return findings.filter((f) => (options.all === true || f.dismissed === undefined) && (options.repo === undefined || f.repo === options.repo)).sort(listOrder);
  }

  async dismiss(id: string, reason: string, by: string): Promise<LoggedFinding> {
    const why = cleanText(reason, "--reason");
    return this.change((findings) => {
      const finding = findings.find((f) => f.id === id);
      if (finding === undefined) throw new Error(`${safeText(id)} is not a finding; see \`klyro finding list\``);
      if (finding.dismissed !== undefined) throw new Error(`${id} is already dismissed: ${safeText(finding.dismissed.reason)}`);
      finding.dismissed = { at: this.now(), by, reason: why };
      return finding;
    });
  }

  private now(): string {
    return new Date(this.deps.clock.now()).toISOString();
  }

  /** Changes the list under the lock; when `fn` throws, nothing is written. */
  private async change<T>(fn: (findings: LoggedFinding[]) => T): Promise<T> {
    return withLock(join(this.deps.stateDir, "findings.lock"), { clock: this.deps.clock, waitMs: 60_000, retryMs: 100 }, async () => {
      const findings = await this.read();
      const result = fn(findings);
      await writeFileAtomic(findingsFile(this.deps.stateDir), `${JSON.stringify({ version: 1, findings }, null, 2)}\n`);
      return result;
    });
  }

  private async read(): Promise<LoggedFinding[]> {
    const file = findingsFile(this.deps.stateDir);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const broken = (why: string) => new Error(`${file} cannot be read as Klyro's findings, so nothing was changed; fix it or move it away: ${safeText(why)}`);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw broken((error as Error).message);
    }
    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) throw broken(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return parsed.data.findings;
  }
}

/** The finding a new report repeats: the oldest open one, else the oldest dismissed one. */
function findRepeated(findings: readonly LoggedFinding[], repo: string, file: string, what: string): LoggedFinding | undefined {
  const matches = findings
    .filter((f) => f.repo === repo && f.file === file && (f.what.toLowerCase() === what.toLowerCase() || sharesWords(f.what, what)))
    .sort((a, b) => firstSeen(a) - firstSeen(b));
  return matches.find((f) => f.dismissed === undefined) ?? matches[0];
}

function newId(findings: readonly LoggedFinding[]): string {
  for (;;) {
    const id = `N-${randomBytes(3).toString("hex")}`;
    if (!findings.some((f) => f.id === id)) return id;
  }
}
