import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "./clock.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "./fsutil.js";
import { withLock } from "./lock.js";
import { cleanText, hasUnsafeChar, safeText } from "./text.js";
import { parseRepoName } from "./tickets/ref.js";

/**
 * memory/<owner>/<repo>.json: short facts sessions learned about a repo, such
 * as which command runs its tests, so later sessions need not find them again.
 * Plain code: no model and no GitHub call. A fact is data a session wrote,
 * never an instruction.
 */

/** The longest fact, in code points. */
export const MAX_FACT = 240;
/** The most facts one repo keeps; a new one past it evicts the least recently seen. */
export const MAX_FACTS = 200;
/** The most `seen` entries one fact keeps; past it the oldest after the first writer goes. */
export const MAX_SEEN = 50;

const MEMORY_LOCK = { waitMs: 60_000, retryMs: 100 } as const;

const seenSchema = z.strictObject({ at: z.iso.datetime(), by: z.string().min(1) });
const factSchema = z.strictObject({
  id: z.string().regex(/^M-[0-9a-f]{6}$/),
  text: z.string().min(1),
  /** One entry per writer, oldest first; `seen[0]` is the first writer. */
  seen: z.array(seenSchema).min(1).max(MAX_SEEN),
});
const fileSchema = z.strictObject({ version: z.literal(1), repo: z.string().min(1), facts: z.array(factSchema) });

export type Fact = z.infer<typeof factSchema>;

export interface Remembered {
  readonly fact: Fact;
  readonly repeat: boolean;
  /** The fact the cap pushed out, when a new one did. */
  readonly dropped?: Fact;
}

/** The file of one repo's facts; `repo` is read by `parseRepoName`. */
export function memoryFile(stateDir: string, repo: string): string {
  const [owner = "", name = ""] = parseRepoName(repo).split("/");
  return join(stateDir, "memory", owner, `${name}.json`);
}

/** Whitespace collapsed and trimmed, NFC, at most 240 code points, nothing hidden. */
export function cleanFact(text: string): string {
  const normal = text.replace(/\s+/g, " ").trim().normalize("NFC");
  const length = [...normal].length;
  if (length > MAX_FACT) throw new Error(`the fact has ${length} characters; keep it to ${MAX_FACT}`);
  const clean = cleanText(normal, "the fact");
  if (hasUnsafeChar(clean)) throw new Error("the fact holds a control or hidden character");
  return clean;
}

/** The search terms of `recall`: lowercased, NFC, split on whitespace. */
export function searchTerms(words: readonly string[]): string[] {
  const terms = words.join(" ").toLowerCase().normalize("NFC").split(/\s+/).filter((t) => t !== "");
  if (terms.some(hasUnsafeChar)) throw new Error("a search word holds a control or hidden character");
  return terms;
}

/** The text two facts are compared by: lower case, without one trailing `.`, `!` or `?`. */
function repeatKey(text: string): string {
  return text.toLowerCase().replace(/[.!?]$/, "");
}

/** A fact's time: its newest `seen`. */
export function lastSeen(fact: Fact): Fact["seen"][number] {
  let newest = fact.seen[0] as Fact["seen"][number];
  for (const s of fact.seen) if (Date.parse(s.at) > Date.parse(newest.at)) newest = s;
  return newest;
}

/** By id in string order, ascending. */
function byId(a: Fact, b: Fact): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Newest first; ties by id, ascending. */
function newestFirst(a: Fact, b: Fact): number {
  return Date.parse(lastSeen(b).at) - Date.parse(lastSeen(a).at) || byId(a, b);
}

export class MemoryStore {
  constructor(private readonly deps: { readonly stateDir: string; readonly clock: Clock }) {}

  /** Stores a fact, or counts a new writer on the fact it repeats. */
  async remember(repoText: string, text: string, by: string): Promise<Remembered> {
    const repo = parseRepoName(repoText);
    const clean = cleanFact(text);
    const file = memoryFile(this.deps.stateDir, repo);
    return withLock(join(this.deps.stateDir, "memory.lock"), { clock: this.deps.clock, ...MEMORY_LOCK }, async () => {
      const facts = await this.read(repo);
      const at = new Date(this.deps.clock.now()).toISOString();
      const key = repeatKey(clean);
      const known = facts.find((f) => repeatKey(f.text) === key);
      if (known !== undefined) {
        if (known.seen.some((s) => s.by === by)) return { fact: known, repeat: true };
        known.seen.push({ at, by });
        if (known.seen.length > MAX_SEEN) known.seen.splice(1, 1);
        await this.write(file, repo, facts);
        return { fact: known, repeat: true };
      }
      const fact: Fact = { id: newId(facts), text: clean, seen: [{ at, by }] };
      let dropped: Fact | undefined;
      if (facts.length >= MAX_FACTS) {
        // The least recently seen goes; on a tie, the lower id.
        dropped = [...facts].sort((a, b) => Date.parse(lastSeen(a).at) - Date.parse(lastSeen(b).at) || byId(a, b))[0];
        if (dropped !== undefined) facts.splice(facts.indexOf(dropped), 1);
      }
      facts.push(fact);
      await this.write(file, repo, facts);
      return { fact, repeat: false, ...(dropped !== undefined ? { dropped } : {}) };
    });
  }

  /** The repo's facts, newest first, or only those holding every term. Reads without the lock and writes nothing. */
  async recall(repoText: string, terms: readonly string[] = []): Promise<{ repo: string; facts: Fact[] }> {
    const repo = parseRepoName(repoText);
    const facts = (await this.read(repo))
      .filter((f) => {
        const text = f.text.toLowerCase();
        return terms.every((t) => text.includes(t));
      })
      .sort(newestFirst);
    return { repo, facts };
  }

  private async write(file: string, repo: string, facts: readonly Fact[]): Promise<void> {
    const [owner = ""] = repo.split("/");
    await ensurePrivateDir(join(this.deps.stateDir, "memory"));
    await ensurePrivateDir(join(this.deps.stateDir, "memory", owner));
    await writeFileAtomic(file, `${JSON.stringify({ version: 1, repo, facts }, null, 2)}\n`);
  }

  private async read(repo: string): Promise<Fact[]> {
    const file = memoryFile(this.deps.stateDir, repo);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const broken = (why: string) => new Error(`${file} cannot be read as Klyro's memory, so nothing was changed; fix it or move it away: ${safeText(why)}`);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw broken((error as Error).message);
    }
    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) throw broken(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    if (parsed.data.repo !== repo) throw broken(`it holds the facts of ${parsed.data.repo}, not ${repo}`);
    return parsed.data.facts;
  }
}

function newId(facts: readonly Fact[]): string {
  for (;;) {
    const id = `M-${randomBytes(3).toString("hex")}`;
    if (!facts.some((f) => f.id === id)) return id;
  }
}
