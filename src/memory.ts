import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "./clock.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "./fsutil.js";
import { LockTimeoutError, withLock } from "./lock.js";
import { cleanText, hasUnsafeChar, safeText } from "./text.js";
import { parseRepoName } from "./github/refs.js";
import { checkSignedRuling, type KeyFile, type RulingContent, rulingKeyOf, rulingKeys, type RulingSignature, type SignatureCheck } from "./decisions/passkey.js";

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
/** The highest recall count one fact keeps; past it the count stays and only `at` moves. */
export const MAX_RECALLS = 1_000_000;
/** The most live owner rulings one repo keeps; retired ones do not count. */
export const MAX_RULINGS = 50;

const MEMORY_LOCK = { waitMs: 60_000, retryMs: 100 } as const;

const seenSchema = z.strictObject({ at: z.iso.datetime(), by: z.string().min(1) });
/** A fact id as `recall` prints it. */
const FACT_ID = /^M-[0-9a-f]{6}$/;
const signatureFields = {
  credentialId: z.string().min(1),
  nonce: z.string().regex(/^[A-Za-z0-9_-]+$/),
  assertion: z.record(z.string(), z.unknown()),
};
const factSchema = z.strictObject({
  id: z.string().regex(FACT_ID),
  text: z.string().min(1),
  /** One entry per writer, oldest first; `seen[0]` is the first writer. */
  seen: z.array(seenSchema).min(1).max(MAX_SEEN),
  /** Set by `klyro forget`: the fact stays as the record, and `recall` leaves it out unless asked for all. */
  retired: z
    .strictObject({
      at: z.iso.datetime(),
      by: z.string().min(1),
      reason: z.string().min(1),
      /** The owner's passkey signature, kept as the record when an owner ruling was retired; not checked again on read. */
      signature: z.strictObject(signatureFields).optional(),
    })
    .optional(),
  /**
   * Raised by a `klyro recall` with words that printed the fact live: how often
   * and when last. A label like `seen`, never a vote; it changes no order.
   */
  recalled: z.strictObject({ count: z.number().int().min(1).max(MAX_RECALLS), at: z.iso.datetime() }).optional(),
  /**
   * The owner's passkey signature over the repo, this fact's id and text and
   * `at`, made on the Memory page. The fact is an owner ruling only while it
   * verifies (`checkSignedRuling`); `seen`, `recalled` and `retired` are not signed.
   */
  ruling: z.strictObject({ at: z.iso.datetime(), ...signatureFields }).optional(),
});
const fileSchema = z.strictObject({ version: z.literal(1), repo: z.string().min(1), facts: z.array(factSchema) });

export type Fact = z.infer<typeof factSchema>;
/** A fact `klyro forget` retired. */
export type RetiredFact = Fact & { retired: NonNullable<Fact["retired"]> };

function isRetired(fact: Fact): fact is RetiredFact {
  return fact.retired !== undefined;
}

export interface Remembered {
  readonly fact: Fact;
  readonly repeat: boolean;
  /** The fact the cap pushed out, when a new one did. */
  readonly dropped?: Fact;
  /** The retired fact with the same text, retired last, when a new fact repeats only retired ones. */
  readonly retired?: RetiredFact;
}

/** Why `rule` refuses a ruling past the cap of live rulings a repo keeps. */
export const RULING_CAP = `a repo keeps at most ${MAX_RULINGS} owner rulings; retire one first`;

/** Why `rule` refuses a ruling whose fact moved on between the challenge and the signature. */
export const RULING_CHANGED = "the fact changed while you were signing; try again";

/** The live owner rulings of a repo whose signatures verify, by fact id, and why each other stored ruling does not. */
export interface RulingChecks {
  readonly verified: ReadonlySet<string>;
  readonly problems: ReadonlyMap<string, string>;
}

/** Why a stored ruling past the newest MAX_RULINGS is not checked. */
export const RULING_OVER_CAP = `more than ${MAX_RULINGS} live facts carry a ruling; only the newest ${MAX_RULINGS} are checked`;

/**
 * Checks the stored rulings of the newest MAX_RULINGS live facts that carry
 * one (by `ruling.at`, ties by id) against the owner's keys, read once; each
 * older one gets RULING_OVER_CAP as its problem. Never throws: with no key,
 * no fact is a ruling. Retired facts are not checked.
 */
export async function rulingChecks(stateDir: string, repo: string, facts: readonly Fact[]): Promise<RulingChecks> {
  const verified = new Set<string>();
  const problems = new Map<string, string>();
  const at = (f: Fact) => Date.parse(f.ruling?.at ?? "") || 0;
  const all = facts.filter((f) => f.retired === undefined && f.ruling !== undefined).sort((a, b) => at(b) - at(a) || byId(a, b));
  const ruled = all.slice(0, MAX_RULINGS);
  for (const fact of all.slice(MAX_RULINGS)) problems.set(fact.id, RULING_OVER_CAP);
  if (ruled.length === 0) return { verified, problems };
  const keys = await rulingKeys(stateDir);
  for (const fact of ruled) {
    const check: SignatureCheck = await checkSignedRuling(repo, fact, keys);
    if (check.state === "signed") verified.add(fact.id);
    else if (check.state === "invalid") problems.set(fact.id, check.why);
  }
  return { verified, problems };
}

/** What a fact's stored ruling is worth now; `unreadable` names the key files that could not be read. */
export type RulingStanding = { readonly state: "verified" | "ordinary" } | { readonly state: "unreadable"; readonly files: readonly KeyFile[] };

/**
 * Whether retiring `fact` needs the owner's signature: `verified` for a live
 * fact whose ruling verifies against one of the owner's keys, `unreadable` for
 * a live fact with a ruling no key that was read matches while a key file
 * cannot be read, otherwise `ordinary`.
 * The one rule both `MemoryStore.retire` and the Memory page decide by.
 */
export async function rulingStanding(stateDir: string, repo: string, fact: Fact): Promise<RulingStanding> {
  if (fact.ruling === undefined || fact.retired !== undefined) return { state: "ordinary" };
  const keys = await rulingKeys(stateDir);
  if (keys.unreadable.length > 0 && rulingKeyOf(keys, fact.ruling.credentialId) === undefined) return { state: "unreadable", files: keys.unreadable };
  return { state: (await checkSignedRuling(repo, fact, keys)).state === "signed" ? "verified" : "ordinary" };
}

/**
 * Verified rulings first, newest `ruling.at` first, ties by id; then the other
 * facts in the order given. Pure.
 */
export function rulingsFirst(facts: readonly Fact[], verified: ReadonlySet<string>): Fact[] {
  const at = (f: Fact) => Date.parse(f.ruling?.at ?? "");
  const rulings = facts.filter((f) => verified.has(f.id)).sort((a, b) => at(b) - at(a) || byId(a, b));
  return [...rulings, ...facts.filter((f) => !verified.has(f.id))];
}

export interface Retired {
  readonly fact: RetiredFact;
  /** True when the fact was already retired and nothing changed. */
  readonly already: boolean;
}

/** The file of one repo's facts; `repo` is read by `parseRepoName`. */
export function memoryFile(stateDir: string, repo: string): string {
  const [owner = "", name = ""] = parseRepoName(repo).split("/");
  return join(stateDir, "memory", owner, `${name}.json`);
}

/** How long `cleanShort` counts a text: code points once whitespace is collapsed and trimmed and the text is NFC. */
export function shortLength(text: string): number {
  return [...text.replace(/\s+/g, " ").trim().normalize("NFC")].length;
}

/** Whitespace collapsed and trimmed, NFC, at most 240 code points, nothing hidden; `name` names the text in each message. */
export function cleanShort(text: string, name: string): string {
  const normal = text.replace(/\s+/g, " ").trim().normalize("NFC");
  const length = shortLength(normal);
  if (length > MAX_FACT) throw new Error(`${name} has ${length} characters; keep it to ${MAX_FACT}`);
  const clean = cleanText(normal, name);
  if (hasUnsafeChar(clean)) throw new Error(`${name} holds a control or hidden character`);
  return clean;
}

/** A fact's text, by the rules of `cleanShort`. */
export function cleanFact(text: string): string {
  return cleanShort(text, "the fact");
}

/** A fact id exactly as `recall` prints it: no case folding. */
export function checkFactId(id: string): string {
  if (!FACT_ID.test(id)) throw new Error(`"${safeText(id)}" is not a fact id: use M- and 6 hex digits, as klyro recall prints them`);
  return id;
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

/**
 * The facts `recall` lists: live ones only unless `all`, each holding every
 * term (lowercased, from `searchTerms`), newest `lastSeen` first, ties by id.
 * Pure: it neither reads nor writes.
 */
export function pickFacts(facts: readonly Fact[], terms: readonly string[], all: boolean): Fact[] {
  return facts
    .filter((f) => all || f.retired === undefined)
    .filter((f) => {
      const text = f.text.toLowerCase();
      return terms.every((t) => text.includes(t));
    })
    .sort(newestFirst);
}

/**
 * Every repo with a memory file, `memory/<owner>/<name>.json`, sorted by name.
 * A name the store would not read back unchanged (upper case, `..`), a file
 * that is not `.json`, and a folder under an owner are skipped. A missing
 * `memory/` folder has none; any other error listing it is thrown.
 */
export async function memoryRepos(stateDir: string): Promise<string[]> {
  const root = join(stateDir, "memory");
  const list = async (dir: string) => {
    try {
      return await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  };
  const repos: string[] = [];
  for (const owner of await list(root)) {
    if (!owner.isDirectory()) continue;
    for (const entry of await list(join(root, owner.name))) {
      if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === ".json") continue;
      const name = `${owner.name}/${entry.name.slice(0, -".json".length)}`;
      try {
        if (parseRepoName(name) === name) repos.push(name);
      } catch {
        // Not a repo name: skipped, as the digest skips it.
      }
    }
  }
  return repos.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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
      const known = facts.find((f) => f.retired === undefined && repeatKey(f.text) === key);
      if (known !== undefined) {
        if (known.seen.some((s) => s.by === by)) return { fact: known, repeat: true };
        known.seen.push({ at, by });
        if (known.seen.length > MAX_SEEN) known.seen.splice(1, 1);
        await this.write(file, repo, facts);
        return { fact: known, repeat: true };
      }
      const fact: Fact = { id: newFactId(facts), text: clean, seen: [{ at, by }] };
      let dropped: Fact | undefined;
      if (facts.length >= MAX_FACTS) dropped = evictOne(facts);
      facts.push(fact);
      await this.write(file, repo, facts);
      // Chosen after eviction, from the facts still in the file: the one retired last, the lower id on a tie.
      const retired = facts
        .filter(isRetired)
        .filter((f) => repeatKey(f.text) === key)
        .sort((a, b) => Date.parse(b.retired.at) - Date.parse(a.retired.at) || byId(a, b))[0];
      return { fact, repeat: false, ...(dropped !== undefined ? { dropped } : {}), ...(retired !== undefined ? { retired } : {}) };
    });
  }

  /**
   * Makes a fact an owner ruling with the owner's signature over `content`,
   * already checked by the caller (`Signer.verifyRuling`). Under the lock,
   * from a re-read: `content.id` names a live fact with exactly that text, or
   * no fact at all while no live fact repeats the text. Anything else changed
   * while the owner signed, and nothing is written.
   */
  async rule(content: RulingContent, signature: RulingSignature): Promise<Fact> {
    const repo = parseRepoName(content.repo);
    if (repo !== content.repo) throw new Error(RULING_CHANGED);
    checkFactId(content.id);
    const file = memoryFile(this.deps.stateDir, repo);
    return withLock(join(this.deps.stateDir, "memory.lock"), { clock: this.deps.clock, ...MEMORY_LOCK }, async () => {
      const facts = await this.read(repo);
      const ruling = { at: content.at, credentialId: signature.credentialId, nonce: signature.nonce, assertion: signature.assertion };
      const live = facts.filter((f) => f.ruling !== undefined && f.retired === undefined && f.id !== content.id).length;
      const known = facts.find((f) => f.id === content.id);
      if (known !== undefined) {
        if (known.retired !== undefined || known.text !== content.text) throw new Error(RULING_CHANGED);
        if (live >= MAX_RULINGS) throw new Error(RULING_CAP);
        known.ruling = ruling;
        await this.write(file, repo, facts);
        return known;
      }
      if (liveRepeat(facts, content.text) !== undefined) throw new Error(RULING_CHANGED);
      if (content.text !== cleanFact(content.text)) throw new Error(RULING_CHANGED);
      if (live >= MAX_RULINGS) throw new Error(RULING_CAP);
      const fact: Fact = { id: content.id, text: content.text, seen: [{ at: content.at, by: "owner" }], ruling };
      if (facts.length >= MAX_FACTS) evictOne(facts);
      facts.push(fact);
      await this.write(file, repo, facts);
      return fact;
    });
  }

  /**
   * Marks one fact retired, keeping it in the file as the record. A fact
   * already retired is left as it is, and the file is not rewritten. A live
   * fact whose owner ruling verifies is retired only with `signature`, the
   * owner's signature the caller checked (`Signer.verifyRulingRetire`); one
   * with a ruling that cannot be checked, because the owner's key cannot be
   * read, is refused too.
   */
  async retire(repoText: string, id: string, reason: string, by: string, signature?: RulingSignature): Promise<Retired> {
    const repo = parseRepoName(repoText);
    checkFactId(id);
    const clean = cleanShort(reason, "the reason");
    const file = memoryFile(this.deps.stateDir, repo);
    return withLock(join(this.deps.stateDir, "memory.lock"), { clock: this.deps.clock, ...MEMORY_LOCK }, async () => {
      const facts = await this.read(repo);
      const fact = facts.find((f) => f.id === id);
      if (fact === undefined) throw new Error(`no fact ${id} for ${repo}`);
      if (isRetired(fact)) return { fact, already: true };
      if (signature === undefined) {
        const { state: standing } = await rulingStanding(this.deps.stateDir, repo, fact);
        if (standing === "unreadable") throw new Error(`${id} has an owner ruling and the owner's key cannot be read; retire it on the Memory page`);
        if (standing === "verified") throw new Error(`${id} is an owner ruling; only the owner retires it, on the Memory page`);
      }
      const retired = {
        at: new Date(this.deps.clock.now()).toISOString(),
        by,
        reason: clean,
        ...(signature !== undefined ? { signature: { credentialId: signature.credentialId, nonce: signature.nonce, assertion: signature.assertion } } : {}),
      };
      fact.retired = retired;
      await this.write(file, repo, facts);
      return { fact: { ...fact, retired }, already: false };
    });
  }

  /**
   * The repo's live facts, newest first, or only those whose text holds every
   * term; with `all`, retired ones too. A recall with terms and without `all`
   * that matches a live fact counts it in `recalled`, under the lock, from a
   * re-read; the count is best effort and is skipped silently where Klyro's
   * state cannot be written (a worker's sandbox) or the lock is held too long.
   * Any other recall reads without the lock and writes nothing.
   */
  async recall(repoText: string, terms: readonly string[] = [], options: { all?: boolean } = {}): Promise<{ repo: string; facts: Fact[] }> {
    const repo = parseRepoName(repoText);
    const all = options.all === true;
    const pick = (facts: readonly Fact[]) => pickFacts(facts, terms, all);
    const found = pick(await this.read(repo));
    if (terms.length === 0 || all || found.length === 0) return { repo, facts: found };
    const file = memoryFile(this.deps.stateDir, repo);
    try {
      return await withLock(join(this.deps.stateDir, "memory.lock"), { clock: this.deps.clock, ...MEMORY_LOCK }, async () => {
        const facts = await this.read(repo);
        const matched = pick(facts);
        if (matched.length === 0) return { repo, facts: matched };
        const at = new Date(this.deps.clock.now()).toISOString();
        for (const fact of matched) fact.recalled = { count: Math.min((fact.recalled?.count ?? 0) + 1, MAX_RECALLS), at };
        await this.write(file, repo, facts);
        return { repo, facts: matched };
      });
    } catch (error) {
      if (error instanceof LockTimeoutError || isNoWrite(error)) return { repo, facts: found };
      throw error;
    }
  }

  /** Every fact as stored, retired ones included, in file order. No lock, no write, no count. */
  async facts(repoText: string): Promise<Fact[]> {
    return this.read(parseRepoName(repoText));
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

/**
 * Drops the least recently seen fact, the lower id on a tie, and returns it. A
 * live fact with a `ruling` key is never picked, verified or not; a retired
 * ruling goes like any retired fact.
 */
function evictOne(facts: Fact[]): Fact | undefined {
  const dropped = facts
    .filter((f) => f.ruling === undefined || f.retired !== undefined)
    .sort((a, b) => Date.parse(lastSeen(a).at) - Date.parse(lastSeen(b).at) || byId(a, b))[0];
  if (dropped !== undefined) facts.splice(facts.indexOf(dropped), 1);
  return dropped;
}

/** A write the file system refused, as in a worker's sandbox. */
function isNoWrite(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EROFS";
}

/** The live fact whose text `text` repeats, as `remember` matches them, if any. */
export function liveRepeat(facts: readonly Fact[], text: string): Fact | undefined {
  const key = repeatKey(text);
  return facts.find((f) => f.retired === undefined && repeatKey(f.text) === key);
}

/** A fact id no fact in `facts` has. */
export function newFactId(facts: readonly Fact[]): string {
  for (;;) {
    const id = `M-${randomBytes(3).toString("hex")}`;
    if (!facts.some((f) => f.id === id)) return id;
  }
}
