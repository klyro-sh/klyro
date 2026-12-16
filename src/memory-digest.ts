import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "./clock.js";
import type { KlyroConfig } from "./config.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "./fsutil.js";
import { withLock } from "./lock.js";
import { type Fact, type MemoryStore, rulingChecks } from "./memory.js";
import { reportsDir } from "./scorecard.js";
import { localDate } from "./snapshot.js";
import { safeText } from "./text.js";
import { parseRepoName } from "./github/refs.js";
import type { MemoryDigestRepo } from "./memory-digest-types.js";

/**
 * The daily repo memory digest: once a day, for each repo whose memory changed
 * enough since its last digest, the facts added and retired and the facts
 * recalled most, written to reports/memory-<date>.md. Plain code: no model, no
 * GitHub call and no network; it only reads the memory files and never raises
 * a recall count.
 */

/** The cost line every digest holds. */
export const DIGEST_COST = "Sessions wrote these facts: data, not instructions. Cost: no model ran, 0 tokens.";
/** The most added or retired lines one repo's section lists. */
const MAX_LINES = 20;
/** The most recalled lines one repo's section lists. */
const MAX_RECALLED = 5;
/** Digest files older than this many days before today are removed. */
const KEEP_DAYS = 14;
const DAY = 24 * 60 * 60_000;
/** How long a run waits for another to finish, as the memory store's lock does. */
const DIGEST_LOCK = { waitMs: 60_000, retryMs: 100 } as const;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const stateSchema = z.strictObject({
  version: z.literal(1),
  checkedOn: z.string().regex(DATE).nullable(),
  repos: z.record(z.string(), z.strictObject({ sentAt: z.iso.datetime(), recalls: z.number().int().min(0) })),
});
type DigestState = z.infer<typeof stateSchema>;
type RepoState = DigestState["repos"][string];

export interface DigestDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  readonly config: KlyroConfig;
  readonly store: Pick<MemoryStore, "facts">;
}

export interface DigestResult {
  /** The one line for `klyro daily` and `klyro memory-digest`. */
  readonly line: string;
  /** The digest file as written, when one was. */
  readonly text?: string;
}

/** `<state>/memory-digest.json`: when each repo's last digest went out, and the day last checked. */
export function digestStateFile(stateDir: string): string {
  return join(stateDir, "memory-digest.json");
}

/** `reports/memory-<date>.md`. */
export function digestFile(stateDir: string, date: string): string {
  return join(reportsDir(stateDir), `memory-${date}.md`);
}

/**
 * Runs the digest. With `ifDue`, only once local time is at or past
 * `memoryDigest.at` and not twice on one local day; without it, those two
 * checks are skipped and `checkedOn` is left alone. Every error it throws
 * starts with `memory digest: `.
 */
export async function memoryDigest(deps: DigestDeps, options: { ifDue: boolean }): Promise<DigestResult> {
  try {
    return await run(deps, options.ifDue);
  } catch (error) {
    const message = (error as Error).message;
    throw new Error(message.startsWith("memory digest: ") ? message : `memory digest: ${message}`);
  }
}

async function run(deps: DigestDeps, ifDue: boolean): Promise<DigestResult> {
  const settings = deps.config.memoryDigest;
  if (!settings.enabled) return { line: "memory digest: memoryDigest.enabled is off" };
  if (ifDue && localTime(deps.clock.now(), deps.config.timeZone) < settings.at) return { line: `memory digest: not due before ${settings.at}` };
  // Two runs (the hourly step and a manual one) never interleave from reading the state to writing it,
  // so neither run's report sections nor its sentAt are lost.
  const { result, today } = await withLock(join(deps.stateDir, "memory-digest.lock"), { clock: deps.clock, ...DIGEST_LOCK }, () =>
    digestLocked(deps, ifDue),
  );
  if (result === undefined) return { line: "memory digest: already checked today" };
  // The digest and its state are written by now: a cleanup that fails is noted, not reported as a failed digest.
  const note = await prune(deps.stateDir, today).then(
    () => "",
    (error: unknown) => `; old digests could not be removed: ${safeText((error as Error).message)}`,
  );
  return { ...result, line: `${result.line}${note}` };
}

/** The part of a run that reads and writes the state and the day's report; no result when already checked today. */
async function digestLocked(deps: DigestDeps, ifDue: boolean): Promise<{ result?: DigestResult; today: string }> {
  const settings = deps.config.memoryDigest;
  // Taken once, under the lock and before anything is read: a fact written after this is listed by the next
  // run, and a run that waited for the lock never moves a sentAt back behind the run before it.
  const start = deps.clock.now();
  const today = localDate(start, deps.config.timeZone);
  const stateFile = digestStateFile(deps.stateDir);
  const state = await readState(stateFile);
  if (ifDue && state.checkedOn === today) return { today };

  const { repos, unreadable } = await readMemory(deps);
  const sections = repos.map((r) => section(r, stateOf(state, r.repo)));
  const included = sections.filter((s) => s.activity >= settings.minActivity);
  const skipped = unreadable === 0 ? "" : `; ${unreadable} memory file${unreadable === 1 ? "" : "s"} could not be read`;

  let result: DigestResult;
  if (included.length > 0) {
    const file = digestFile(deps.stateDir, today);
    const text = merge(await readExisting(file), today, included);
    await ensurePrivateDir(reportsDir(deps.stateDir));
    await writeFileAtomic(file, text, 0o600);
    result = { line: `memory digest: wrote ${file} for ${included.length} repo${included.length === 1 ? "" : "s"}${skipped}`, text };
  } else if (repos.length === 0 && unreadable === 0) {
    result = { line: "memory digest: no repo memory" };
  } else if (repos.length === 0) {
    result = { line: `memory digest: no readable repo memory${skipped}` };
  } else {
    // Sorted by name, so the first with the highest activity wins a tie.
    const most = sections.reduce((best, s) => (s.activity > best.activity ? s : best));
    result = { line: `memory digest: no repo reached ${settings.minActivity} (most activity: ${most.activity} in ${most.repo})${skipped}` };
  }

  if (included.length > 0 || ifDue) {
    const next: DigestState = {
      version: 1,
      checkedOn: ifDue ? today : state.checkedOn,
      repos: Object.fromEntries([
        ...Object.entries(state.repos).filter(([repo]) => !included.some((s) => s.repo === repo)),
        ...included.map((s) => [s.repo, { sentAt: new Date(start).toISOString(), recalls: s.recallSum }] as const),
      ]),
    };
    await writeFileAtomic(stateFile, `${JSON.stringify(next, null, 2)}\n`, 0o600);
  }
  return { result, today };
}

/** String order, ascending: the one order repos and fact ids are sorted by. */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** HH:MM in the owner's time zone. */
function localTime(at: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(at));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${part("hour")}:${part("minute")}`;
}

async function readState(file: string): Promise<DigestState> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return { version: 1, checkedOn: null, repos: {} };
    throw unreadableState(file);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw unreadableState(file);
  }
  const parsed = stateSchema.safeParse(raw);
  if (!parsed.success) throw unreadableState(file);
  return parsed.data;
}

function unreadableState(file: string): Error {
  return new Error(`memory digest: ${file} cannot be read; fix it or move it away`);
}

function stateOf(state: DigestState, repo: string): RepoState | undefined {
  return Object.hasOwn(state.repos, repo) ? state.repos[repo] : undefined;
}

interface RepoFacts {
  readonly repo: string;
  readonly facts: readonly Fact[];
  /** The live facts whose owner ruling verifies against the owner's passkey. */
  readonly rulings: ReadonlySet<string>;
}

/**
 * Every `memory/<owner>/<name>.json`, read once through the store. A file the
 * store refuses, or whose name is not the repo it would read, is counted and
 * left alone. Other entries are ignored.
 */
async function readMemory(deps: DigestDeps): Promise<{ repos: RepoFacts[]; unreadable: number }> {
  const root = join(deps.stateDir, "memory");
  const owners = await list(root);
  const repos: RepoFacts[] = [];
  let unreadable = 0;
  for (const owner of owners) {
    if (!owner.isDirectory()) continue;
    for (const entry of await list(join(root, owner.name))) {
      if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === ".json") continue;
      const name = `${owner.name}/${entry.name.slice(0, -".json".length)}`;
      try {
        // The store lowercases the name; a name it would read from another file is not this file's repo.
        if (parseRepoName(name) !== name) throw new Error("not a repo file");
        const facts = await deps.store.facts(name);
        repos.push({ repo: name, facts, rulings: (await rulingChecks(deps.stateDir, name, facts)).verified });
      } catch {
        unreadable += 1;
      }
    }
  }
  repos.sort((a, b) => compare(a.repo, b.repo));
  return { repos, unreadable };
}

/** A folder's entries; a missing folder has none, and any other error fails the digest. */
async function list(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw new Error(`memory digest: ${dir} cannot be listed: ${safeText((error as Error).message)}`);
  }
}

interface Section {
  readonly repo: string;
  readonly activity: number;
  /** The sum of `recalled.count` read this run, stored as the repo's `recalls` once it is sent. */
  readonly recallSum: number;
  readonly text: string;
}

function section({ repo, facts, rulings }: RepoFacts, previous: RepoState | undefined): Section {
  const since = previous === undefined ? Number.NEGATIVE_INFINITY : Date.parse(previous.sentAt);
  // At or after the window start: a fact stamped in the same millisecond as the last run's start may be listed
  // by both runs, but never by neither.
  const added = facts.filter((f) => Date.parse((f.seen[0] as Fact["seen"][number]).at) >= since);
  const retired = facts.flatMap((f) => (f.retired !== undefined && Date.parse(f.retired.at) >= since ? [{ fact: f, retired: f.retired }] : []));
  const recallSum = facts.reduce((sum, f) => sum + (f.recalled?.count ?? 0), 0);
  const recalls = Math.max(0, recallSum - (previous?.recalls ?? 0));
  const activity = added.length + retired.length + recalls;

  const byIdAsc = (a: Fact, b: Fact) => compare(a.id, b.id);
  const firstSeen = (f: Fact) => (f.seen[0] as Fact["seen"][number]);
  added.sort((a, b) => Date.parse(firstSeen(b).at) - Date.parse(firstSeen(a).at) || byIdAsc(a, b));
  retired.sort((a, b) => Date.parse(b.retired.at) - Date.parse(a.retired.at) || byIdAsc(a.fact, b.fact));
  const recalled = facts
    .flatMap((f) => (f.retired === undefined && f.recalled !== undefined && f.recalled.count >= 1 ? [{ fact: f, recalled: f.recalled }] : []))
    .sort((a, b) => b.recalled.count - a.recalled.count || Date.parse(b.recalled.at) - Date.parse(a.recalled.at) || byIdAsc(a.fact, b.fact))
    .slice(0, MAX_RECALLED);

  const quote = (text: string) => safeText(JSON.stringify(text));
  const lines = [
    // `ruling` is for the owner's reading; sessions take owner rulings only from `klyro recall` lines.
    ...added.slice(0, MAX_LINES).map((f) => [(rulings.has(f.id) ? "ruling" : "added").padEnd(10) + f.id, firstSeen(f).at.slice(0, 10), quote(firstSeen(f).by), quote(f.text)].join("  ")),
    ...retired
      .slice(0, MAX_LINES)
      .map(({ fact, retired: r }) => ["retired".padEnd(10) + fact.id, r.at.slice(0, 10), quote(r.by), `reason ${quote(r.reason)}`, quote(fact.text)].join("  ")),
    ...recalled.map(({ fact, recalled: r }) => ["recalled".padEnd(10) + fact.id, `${r.count} time${r.count === 1 ? "" : "s"}`, quote(fact.text)].join("  ")),
  ];
  const from = previous === undefined ? "the first fact" : `${previous.sentAt.slice(0, 10)} ${previous.sentAt.slice(11, 16)} UTC`;
  const out = [`## ${repo}`, "", `Since ${from}: ${added.length} added, ${retired.length} retired, ${recalls} recall${recalls === 1 ? "" : "s"}.`, ""];
  if (lines.length === 0) {
    out.push("No facts to list.");
  } else {
    const fence = fenceFor(lines);
    out.push(`${fence}text`, ...lines, fence);
  }
  const more = (count: number, kind: string) => (count > MAX_LINES ? [`And ${count - MAX_LINES} more ${kind}; klyro recall ${repo} --all lists them.`] : []);
  const tail = [...more(added.length, "added"), ...more(retired.length, "retired")];
  if (tail.length > 0) out.push("", ...tail);
  return { repo, activity, recallSum, text: out.join("\n") };
}

/** Backticks, at least 3 and one more than the longest run in `lines`. */
function fenceFor(lines: readonly string[]): string {
  const longest = Math.max(0, ...lines.flatMap((line) => (line.match(/`+/g) ?? []).map((run) => run.length)));
  return "`".repeat(Math.max(3, longest + 1));
}

function title(date: string): string {
  return `# Klyro memory digest, ${date}`;
}

async function readExisting(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** The repo a line heads, when it is `## ` and a repo name. */
function headingRepo(line: string): string | undefined {
  if (!line.startsWith("## ")) return undefined;
  try {
    return parseRepoName(line.slice(3));
  } catch {
    return undefined;
  }
}

/**
 * The day's file: its existing repo sections, those of this run added or put in
 * their place, all in repo name order under a fresh title and cost line. An
 * existing file with another first line is replaced.
 */
function merge(existing: string | undefined, date: string, sections: readonly Section[]): string {
  const byRepo = new Map<string, string>();
  if (existing !== undefined && existing.split("\n")[0] === title(date)) {
    let repo: string | undefined;
    let body: string[] = [];
    const flush = () => {
      if (repo !== undefined) byRepo.set(repo, body.join("\n").trimEnd());
    };
    for (const line of existing.split("\n")) {
      const heading = headingRepo(line);
      if (heading !== undefined) {
        flush();
        repo = heading;
        body = [line];
      } else if (repo !== undefined) {
        body.push(line);
      }
    }
    flush();
  }
  for (const s of sections) byRepo.set(s.repo, s.text);
  const ordered = [...byRepo.entries()].sort(([a], [b]) => compare(a, b)).map(([, text]) => text);
  return `${[title(date), "", DIGEST_COST, "", ...ordered.flatMap((text, i) => (i === 0 ? [text] : ["", text]))].join("\n")}\n`;
}

/** Removes reports/memory-<date>.md files dated more than 14 days before today; nothing else. */
async function prune(stateDir: string, today: string): Promise<void> {
  const dir = reportsDir(stateDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  const cutoff = Date.parse(`${today}T00:00:00Z`) - KEEP_DAYS * DAY;
  for (const name of names) {
    const date = digestDate(name);
    if (date === undefined) continue;
    if (Date.parse(`${date}T00:00:00Z`) < cutoff) await rm(join(dir, name), { force: true });
  }
}

/** The date of a `memory-<YYYY-MM-DD>.md` name whose date is a real calendar date. */
export function digestDate(name: string): string | undefined {
  const date = /^memory-(\d{4}-\d{2}-\d{2})\.md$/.exec(name)?.[1];
  if (date === undefined) return undefined;
  const at = Date.parse(`${date}T00:00:00Z`);
  // A date that does not format back to itself, such as 2026-02-30, is not a digest's.
  if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== date) return undefined;
  return date;
}

/** The newest digest in `reports/`, by the date in its name; none when the folder or a digest is missing. */
export async function latestDigest(stateDir: string): Promise<{ file: string; date: string } | undefined> {
  const dir = reportsDir(stateDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  let newest: string | undefined;
  for (const name of names) {
    const date = digestDate(name);
    if (date !== undefined && (newest === undefined || date > newest)) newest = date;
  }
  return newest === undefined ? undefined : { file: digestFile(stateDir, newest), date: newest };
}

const SINCE_LINE = /^Since (.+): (\d+) added, (\d+) retired, (\d+) recalls?\.$/;
const OPEN_FENCE = /^(`{3,})text$/;
const MORE_LINE = /^And (\d+) more (added|retired); klyro recall (\S+) --all lists them\.$/;

/**
 * Reads one digest file. It accepts exactly what `memoryDigest` writes, plus
 * blank lines anywhere outside a facts block:
 * - line 1 is the title for `date`;
 * - before the first section, exactly one cost line (`DIGEST_COST`) and nothing else;
 * - one or more sections, each a `## owner/repo` heading whose repo no earlier
 *   section has, then its Since line, then `No facts to list.` or a facts block
 *   (a fence of 3 or more backticks and `text`, its lines taken as they are, up to
 *   the same fence), then at most one `And <n> more added` and one
 *   `And <n> more retired` line, each naming the section's own repo;
 * - every count a safe integer, and no facts block left open at the end.
 * Anything else throws `line <n>: <rule>`; the message never holds the file's own text.
 */
export function parseDigest(text: string, date: string): MemoryDigestRepo[] {
  const lines = text.split("\n");
  function fail(index: number, rule: string): never {
    throw new Error(`line ${index + 1}: ${rule}`);
  }
  const count = (raw: string, index: number): number => {
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) fail(index, "count too large");
    return n;
  };
  if (lines[0] !== title(date)) fail(0, `not the title for ${date}`);

  interface Draft {
    repo: string;
    /** The heading's line, which a section's own errors name. */
    start: number;
    since?: { since: string; added: number; retired: number; recalls: number };
    lines?: string[];
    moreAdded?: number;
    moreRetired?: number;
  }
  const repos: MemoryDigestRepo[] = [];
  const seen = new Set<string>();
  let current: Draft | undefined;
  // The writer puts exactly one cost line between the title and the first section.
  let costSeen = false;
  let fence: string | undefined;
  let block: string[] = [];
  const finish = () => {
    if (current === undefined) return;
    if (current.since === undefined) fail(current.start, "section has no Since line");
    if (current.lines === undefined) fail(current.start, "section has no facts block");
    repos.push({
      repo: current.repo,
      ...current.since,
      lines: current.lines,
      moreAdded: current.moreAdded ?? 0,
      moreRetired: current.moreRetired ?? 0,
    });
  };

  for (const [i, line] of lines.entries()) {
    if (i === 0) continue;
    if (fence !== undefined) {
      if (line === fence) {
        if (current === undefined) fail(i, "facts block outside a section");
        current.lines = block;
        fence = undefined;
      } else {
        block.push(line);
      }
      continue;
    }
    if (line === "") continue;
    const heading = headingRepo(line);
    if (heading !== undefined) {
      if (!costSeen) fail(i, "no cost line before the first section");
      finish();
      if (seen.has(heading)) fail(i, "repo heading repeated");
      seen.add(heading);
      current = { repo: heading, start: i };
      continue;
    }
    if (current === undefined) {
      if (line !== DIGEST_COST) fail(i, "unexpected line before the first section");
      if (costSeen) fail(i, "cost line repeated");
      costSeen = true;
      continue;
    }
    if (current.since === undefined) {
      const m = SINCE_LINE.exec(line);
      if (m === null) fail(i, "expected the Since line");
      const [, since, added, retired, recalls] = m;
      current.since = {
        since: since ?? fail(i, "expected the Since line"),
        added: count(added ?? fail(i, "expected the Since line"), i),
        retired: count(retired ?? fail(i, "expected the Since line"), i),
        recalls: count(recalls ?? fail(i, "expected the Since line"), i),
      };
      continue;
    }
    if (current.lines === undefined) {
      if (line === "No facts to list.") {
        current.lines = [];
        continue;
      }
      const open = OPEN_FENCE.exec(line);
      if (open === null) fail(i, "expected a facts block or No facts to list.");
      fence = open[1] ?? fail(i, "expected a facts block or No facts to list.");
      block = [];
      continue;
    }
    const more = MORE_LINE.exec(line);
    if (more === null) fail(i, "unexpected line in a section");
    const [, n, kind, repo] = more;
    // The writer names the section's own repo, as its heading does.
    if (headingRepo(`## ${repo ?? ""}`) !== current.repo) fail(i, "And line names another repo");
    const key = kind === "added" ? "moreAdded" : "moreRetired";
    if (current[key] !== undefined) fail(i, "And line repeated");
    current[key] = count(n ?? fail(i, "unexpected line in a section"), i);
  }
  // The file's last line: the writer ends it with a newline, which split leaves as an empty last element.
  const last = Math.max(0, text.endsWith("\n") ? lines.length - 2 : lines.length - 1);
  if (fence !== undefined) fail(last, "facts block not closed");
  if (current === undefined) fail(last, "no repo section");
  finish();
  return repos;
}
