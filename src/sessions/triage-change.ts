import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import type { ChangeOrigin, CodeHost } from "../codehost/codehost.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { changeFromParts, githubParts, parsePullRef, parseRepo } from "../github/refs.js";
import { withLock } from "../lock.js";
import { type ChangeRef, changeRepoKey, formatChangeRef, parseChangeRef, sameChange } from "../refs.js";
import { Refusal } from "../refusal.js";
import { safeText } from "../text.js";
import { marksFor } from "../tracker/marks.js";

/**
 * The record of the triage's pull requests, which the clerk follows
 * (src/pipeline/triage-changes.ts), and `klyro triage follow`: it records a pull request the triage opened in
 * `triage-changes.json` and sets the triage's label on it. The record is what
 * counts; the label is for people to see, as others can set one too. The
 * record is no permission to merge: a session names its own role, so whoever
 * reads the record checks the pull request again.
 */

/** Whether `text` is a change as Klyro writes it: the short form, never a link. */
export function isChangeKey(text: string): boolean {
  try {
    return formatChangeRef(parseChangeRef(text)) === text;
  } catch {
    return false;
  }
}

const changeSchema = z.strictObject({
  change: z.string().refine(isChangeKey, "not owner/repo#n"),
  at: z.iso.datetime(),
  by: z.enum(["triage", "owner"]),
});
const fileSchema = z.strictObject({ version: z.literal(1), changes: z.array(changeSchema) });

type StoredChange = z.infer<typeof changeSchema>;

/** A pull request on record as the triage's. */
export interface TriageChange {
  readonly change: ChangeRef;
  readonly at: string;
  readonly by: StoredChange["by"];
}

function triageChangesFile(stateDir: string): string {
  return join(stateDir, "triage-changes.json");
}

async function load(stateDir: string): Promise<StoredChange[]> {
  const file = triageChangesFile(stateDir);
  const broken = (why: string) => new Error(`${file} cannot be read as the triage's pull requests (${safeText(why)}); nothing was changed: fix it or move it away`);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return [];
    throw broken((error as Error).message);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw broken((error as Error).message);
  }
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) throw broken(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return parsed.data.changes;
}

/** The pull requests on record as the triage's, oldest first. Throws, with the file's path, on a file that does not parse. */
export async function readTriageChanges(stateDir: string): Promise<TriageChange[]> {
  return (await load(stateDir)).map(({ change, at, by }) => ({ change: parseChangeRef(change), at, by }));
}

export interface TriageFollowDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  /** `selfImprovement.repo` of the config, as `owner/repo`. */
  readonly repo: string;
  /** Who runs the command. */
  readonly by: TriageChange["by"];
  /** Signs in; called only once the local checks passed. */
  readonly host: (change: ChangeRef) => Promise<Pick<CodeHost, "owner" | "changeOrigin" | "markTriageChange">>;
}

/** Adds the pull request to the record; false when it is there already, and then the file is not written. */
async function record({ stateDir, clock, by }: TriageFollowDeps, change: ChangeRef): Promise<boolean> {
  return withLock(join(stateDir, "triage-changes.lock"), { clock, waitMs: 60_000, retryMs: 100 }, async () => {
    const changes = await load(stateDir);
    if (changes.some((entry) => sameChange(parseChangeRef(entry.change), change))) return false;
    const entry: StoredChange = { change: formatChangeRef(change), at: new Date(clock.now()).toISOString(), by };
    await writeFileAtomic(triageChangesFile(stateDir), `${JSON.stringify({ version: 1, changes: [...changes, entry] }, null, 2)}\n`);
    return true;
  });
}

/** Takes a pull request off the record; one that is not on it changes nothing. */
export async function forgetTriageChange({ stateDir, clock }: Pick<TriageFollowDeps, "stateDir" | "clock">, change: ChangeRef): Promise<void> {
  await withLock(join(stateDir, "triage-changes.lock"), { clock, waitMs: 60_000, retryMs: 100 }, async () => {
    const changes = await load(stateDir);
    const left = changes.filter((entry) => !sameChange(parseChangeRef(entry.change), change));
    if (left.length === changes.length) return;
    await writeFileAtomic(triageChangesFile(stateDir), `${JSON.stringify({ version: 1, changes: left }, null, 2)}\n`);
  });
}

const notOpen = ({ state }: ChangeOrigin): string | undefined => (state === "open" ? undefined : `is not open: it is ${state}`);
const notIntoDefault = ({ baseRef, defaultBranch }: ChangeOrigin): string | undefined =>
  baseRef === defaultBranch ? undefined : `goes into ${safeText(baseRef)}, not into the default branch ${safeText(defaultBranch)}`;

function notTheOwners({ author, head }: ChangeOrigin, owner: string): string | undefined {
  if (author.toLowerCase() !== owner.toLowerCase()) return `was opened by ${safeText(author)}, not by your login ${safeText(owner)}`;
  if (head === "fork") return "comes from a fork, which Klyro cannot merge";
  if (head === "gone") return "comes from a repository that is gone";
  return undefined;
}
const aWorkers = ({ headRef }: ChangeOrigin): string | undefined =>
  headRef.startsWith("klyro/") ? `comes from the branch ${safeText(headRef)}: a branch that starts with klyro/ is a worker's` : undefined;

/** Why a pull request cannot be the triage's; undefined when it can. */
const notTheTriages = (origin: ChangeOrigin, owner: string): string | undefined =>
  notOpen(origin) ?? notTheOwners(origin, owner) ?? notIntoDefault(origin) ?? aWorkers(origin);

/** Why the clerk does not follow a recorded pull request that is open; undefined when it does. The record is no proof: a session can write it. */
export function notFollowed(change: ChangeRef, origin: ChangeOrigin, owner: string, repo: string): string | undefined {
  if (changeRepoKey(change) !== repo.toLowerCase()) return `is not in ${safeText(repo)} (selfImprovement.repo)`;
  return notTheOwners(origin, owner) ?? notIntoDefault(origin) ?? aWorkers(origin);
}

const messageOf = (error: unknown): string => safeText(error instanceof Error ? error.message : String(error));

/** The answer of one read; a failure names what could not be read. */
async function readOf<T>(what: string, read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    throw new Error(`could not read ${what}, so nothing was recorded: ${messageOf(error)}`, { cause: error });
  }
}

/**
 * The pull request `text` names, as the record writes it. Refuses one that is
 * not on record: the label is no proof, since others can set it.
 */
export async function recordedTriageChange(stateDir: string, text: string): Promise<ChangeRef> {
  const typed = parsePullRef(text);
  const recorded = (await readTriageChanges(stateDir)).find(({ change }) => sameChange(change, typed));
  if (recorded !== undefined) return recorded.change;
  const name = formatChangeRef(typed);
  throw new Refusal(`${name} is not on record as the triage's; run \`klyro triage follow ${name}\` first`);
}

/**
 * Reads a recorded pull request fresh, for the quality gate. Refuses one that
 * is not open (a draft is), and one that goes into another branch than the
 * default one: results measured against that branch would stay on the head
 * after a change back.
 */
export async function readOpenTriageChange(host: Pick<CodeHost, "changeOrigin">, change: ChangeRef): Promise<ChangeOrigin> {
  const name = formatChangeRef(change);
  let origin: ChangeOrigin | undefined;
  try {
    origin = await host.changeOrigin(change);
  } catch (error) {
    throw new Error(`could not read ${name}: ${messageOf(error)}`, { cause: error });
  }
  if (origin === undefined) throw new Refusal(`${name} is no pull request that your sign-in can read`);
  const refused = notOpen(origin) ?? notIntoDefault(origin);
  if (refused !== undefined) throw new Refusal(`${name} ${refused}`);
  return origin;
}

/** `klyro triage follow <change>`. Returns the line to print. */
export async function followTriageChange(deps: TriageFollowDeps, text: string): Promise<string> {
  const typed = githubParts(parsePullRef(text));
  const repo = parseRepo(deps.repo);
  if (`${typed.owner}/${typed.repo}`.toLowerCase() !== `${repo.owner}/${repo.repo}`.toLowerCase()) {
    throw new Refusal(`${typed.owner}/${typed.repo}#${typed.number} is not in ${deps.repo} (selfImprovement.repo), where the triage opens its pull requests`);
  }
  // The repo's name as the config writes it, whatever was typed.
  const change = changeFromParts({ ...repo, number: typed.number });
  const name = formatChangeRef(change);
  const host = await deps.host(change);
  const [origin, owner] = await Promise.all([readOf(name, host.changeOrigin(change)), readOf("your login", host.owner())]);
  if (origin === undefined) throw new Refusal(`${name} is no pull request that your sign-in can read`);
  const refused = notTheTriages(origin, owner);
  if (refused !== undefined) throw new Refusal(`${name} ${refused}`);

  const added = await record(deps, change);
  const label = marksFor(change.provider).triage;
  if (!origin.triageMark) {
    try {
      await host.markTriageChange(change);
    } catch (error) {
      throw new Error(`${name} is on record as the triage's, but the label ${label} is not set: ${messageOf(error)}. Run the same command again to set it.`, { cause: error });
    }
  }
  if (added) return `Recorded ${name} as the triage's, with the label ${label}.`;
  return `${name} is already recorded as the triage's.${origin.triageMark ? "" : ` The label ${label} was missing and is set again.`}`;
}
