import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import type { RunResult } from "../exec.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { withRunFolder } from "../run-folder.js";
import { LEFT_OUT, type StoredValues } from "../secret-store/forms.js";
import type { SecretStore } from "../secret-store/store.js";
import type { WorktreeGit } from "../sessions/safe-git.js";
import { cut, safeText, withoutPaths } from "../text.js";
import type { CheckedRepo } from "./checked.js";
import { probeCveLite, probedVersion } from "./cve-lite.js";
import { JAVASCRIPT, type OwnFolder, type Place, PYTHON, withLockfile } from "./cve-lite-folder.js";
import { exitText, parseProblem, startProblem, TOOL } from "./cve-lite-run.js";
import { DIFF_MAX_BYTES, firstLine, ScanError } from "./diff.js";
import { commitFile, LOCKFILES } from "./scan.js";
import { FILE_NAME, openStoredSecrets } from "./stored-secrets.js";

/**
 * The SBOM of one commit, made with `cve-lite`, and those of the two commits a
 * pull request lies between, made after `klyro check scan` saved its result.
 * `sbom-default.ts` makes those of the default branches. Plain code: no model
 * runs, and nothing here can change what the scan found. A JavaScript lockfile
 * is read offline; a Python one only online, so only when the pull request
 * changes it.
 */

/** For both commits of a scan together, or for one of a default branch, from before the first checkout. */
export const SBOM_TIME_MS = 5 * 60_000;
const MB = 1024 * 1024;
/** Per commit. */
const MAX_LOCKFILES = 20;
/** What a run prints is not read, but a run that prints more is stopped. */
const MAX_OUTPUT_BYTES = 64 * MB;
const MAX_DOCUMENT_MB = 32;
const MAX_RECORD_MB = 64;
const MAX_LEFT_OUT = 200;
/** How many names or problems one printed line lists. */
const MAX_LISTED = 5;
const TEXT_MAX = 200;

export const OUT_OF_TIME = "out of time";
export const NOT_READ = "not read: the pull request does not change it, and reading it would send its package names out";
const NOASSERTION = "NOASSERTION";
const DECLARED = "Declared license: ";

const packageSchema = z.object({ name: z.string(), version: z.string(), purl: z.string(), licence: z.string().optional() });
export type SbomPackage = z.infer<typeof packageSchema>;

const documentSchema = z.record(z.string(), z.unknown());
const readLockfileSchema = z.object({
  file: z.string(),
  packages: z.array(packageSchema),
  cyclonedx: documentSchema,
  spdx: documentSchema,
  /** What the tool says it could not look at, when it calls its own run partial. */
  incomplete: z.array(z.string()).optional(),
  /** The version that made this entry, when it is not the record's: a later run failed, and this one was kept. */
  tool: z.string().optional(),
});
type ReadLockfile = z.infer<typeof readLockfileSchema>;
const problemSchema = z.object({ file: z.string(), problem: z.string() });
type Problem = z.infer<typeof problemSchema>;
const lockfileSchema = z.union([readLockfileSchema, problemSchema]);
export type SbomLockfile = z.infer<typeof lockfileSchema>;

const sbomRecordSchema = z.strictObject({
  version: z.literal(1),
  repo: z.string(),
  commit: z.string(),
  at: z.iso.datetime(),
  /** The version of cve-lite. */
  tool: z.string(),
  lockfiles: z.array(lockfileSchema),
  /** The lockfiles of the commit that the tool does not read. */
  leftOut: z.array(z.string()),
  /** How many more there are than `leftOut` names. */
  leftOutMore: z.number().int().positive().optional(),
});
export type SbomRecord = z.infer<typeof sbomRecordSchema>;

/**
 * The SBOM of a repo at a commit, or undefined when there is none.
 *
 * Its names, versions, licences and paths are other people's text, kept as the
 * tool wrote them but for stored secrets and sign-ins in addresses. Each caller
 * escapes and cuts them wherever it shows them.
 */
export async function loadSbom(stateDir: string, repo: string, commit: string): Promise<SbomRecord | undefined> {
  return readSbom(commitFile(stateDir, "sboms", repo, commit));
}

/** The record in such a file, or undefined when there is none. */
export async function readSbom(file: string): Promise<SbomRecord | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  try {
    return sbomRecordSchema.parse(JSON.parse(text));
  } catch {
    // The parser would quote the file.
    throw new ScanError(`the stored SBOM ${file} does not parse; remove the file`);
  }
}

export interface SbomToolOptions {
  /** How cve-lite starts for a commit whose files are in `dir`: as the scan starts it. */
  readonly place: (dir: string) => Place;
  readonly stateDir: string;
  readonly secretStore: SecretStore;
}

export interface SbomOptions extends SbomToolOptions {
  readonly clock: Clock;
  /** Klyro's copy of the repo, which holds both commits. */
  readonly checked: CheckedRepo;
  readonly repo: string;
  readonly mergeBase: string;
  readonly head: string;
}

/** What every SBOM needs before the first one is made. */
export interface SbomTool {
  readonly values: StoredValues | undefined;
  /** The version of cve-lite. */
  readonly tool: string;
}

/** What the records of one repo that are made together share. */
export interface SbomMaking extends SbomTool, Pick<SbomOptions, "place" | "clock" | "stateDir" | "checked" | "repo"> {
  /**
   * What becomes of a Python lockfile of the commit, which the tool reads only
   * online: `online` reads it so, anything else is its entry. `name` is its
   * path as it may be stored.
   */
  readonly python: (lockfile: string, name: string, commit: string) => Promise<"online" | SbomLockfile>;
  readonly timeLeft: () => number;
}

/** The record as it was stored and the line about it, or why there is none; both safe for a terminal. */
export type SbomMade = { readonly record: SbomRecord; readonly line: string } | { readonly none: string };

/** Makes and stores the SBOMs when the pull request changes a lockfile the tool reads. The lines to print, safe for a terminal. Never throws. */
export async function makeSboms(options: SbomOptions): Promise<string[]> {
  try {
    return await makeBoth(options);
  } catch (error) {
    return [`No SBOM: it could not be made (${codeOf(error)})`];
  }
}

/** Only the code: another error's own text could hold anything. */
export const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";

/** The lockfiles that differ between two commits, those the tool leaves out too. Throws when git cannot compare them. */
export async function changedLockfiles(git: WorktreeGit, from: string, to: string): Promise<string[]> {
  return (await changedFiles(git, from, to)).filter((file) => isRead(file) || isLeftOut(file));
}

/** The files that differ between two commits, without those below a `node_modules` folder; a renamed one under both its names. */
export const changedFiles = (git: WorktreeGit, from: string, to: string) => filesOf(git, ["diff", "--name-only", "--no-renames", "-z", from, to]);

/** Whether the tool reads a file, by its name. */
export const isRead = (file: string) => JAVASCRIPT.has(basename(file)) || PYTHON.has(basename(file));
const isLeftOut = (file: string) => !isRead(file) && (LOCKFILES.has(basename(file)) || basename(file) === "bun.lockb");

/** Whether these files hold a lockfile that the tool reads: without one a scan makes no SBOM. */
export const holdLockfile = (files: readonly string[]) => files.some(isRead);

/** Asks the tool for its version and reads the stored secrets, or says why no SBOM can be made, safe for a terminal. */
export async function prepareSbomTool(options: SbomToolOptions): Promise<SbomTool | { readonly problem: string }> {
  const probe = await withRunFolder(options.stateDir, "sbom", (folder) => probeCveLite(quietPlace(options, join(folder, "files"))));
  if (probe.code === 127) return { problem: `${TOOL} is not installed` };
  const stored = await openStoredSecrets(options.secretStore);
  if (stored.values === undefined && stored.run.status === "error") return { problem: shown(stored.run.detail, undefined) };
  const probed = probedVersion(probe, cleaner(stored.values));
  if ("problem" in probed) return { problem: `${TOOL}: ${shown(probed.problem, stored.values)}` };
  return { values: stored.values, tool: probed.version };
}

async function makeBoth(options: SbomOptions): Promise<string[]> {
  const files = await changedFiles(options.checked.git, options.mergeBase, options.head);
  if (!holdLockfile(files)) return [];
  const changed = new Set(files);
  const tool = await prepareSbomTool(options);
  if ("problem" in tool) return [`No SBOM: ${tool.problem}`];

  const started = options.clock.now();
  const making: SbomMaking = {
    ...options,
    ...tool,
    python: async (lockfile, name) => (changed.has(lockfile) ? "online" : { file: name, problem: NOT_READ }),
    timeLeft: () => started + SBOM_TIME_MS - options.clock.now(),
  };
  const lines: string[] = [];
  for (const commit of [options.head, options.mergeBase]) {
    const made = await makeSbom(making, commit);
    lines.push("none" in made ? `No SBOM of ${commit.slice(0, 7)}: ${made.none}` : made.line);
  }
  return lines;
}

/** Makes and stores one commit's record. Never throws. */
export async function makeSbom(making: SbomMaking, commit: string): Promise<SbomMade> {
  const made = await makeOne(making, commit).catch((error: unknown) => ({ none: `it could not be made or written (${codeOf(error)})` }));
  return "none" in made ? { none: shown(made.none, making.values) } : made;
}

/** The tool's place, with its question to npm for updates turned off: `advisories init` would ask it. */
function quietPlace({ place }: Pick<SbomToolOptions, "place">, dir: string): Place {
  const at = place(dir);
  return { ...at, run: (program, args, options) => at.run(program, args, { ...options, env: { ...options?.env, NO_UPDATE_NOTIFIER: "1" } }) };
}

/** The paths git lists, without those below a `node_modules` folder. */
async function filesOf(git: WorktreeGit, args: readonly string[]): Promise<string[]> {
  const listed = await git(args, 60_000, DIFF_MAX_BYTES);
  if (listed.code !== 0) throw Object.assign(new Error("git could not list files"), { code: `git ${args[0]} exit ${listed.code}` });
  return listed.stdout.split("\0").filter((file) => file !== "" && !dirname(file).split("/").includes("node_modules"));
}

async function makeOne(making: SbomMaking, commit: string): Promise<SbomMade> {
  const { values, stateDir, repo, tool, clock } = making;
  if (making.timeLeft() <= 0) return { none: OUT_OF_TIME };
  const files = await filesOf(making.checked.git, ["ls-tree", "-r", "-z", "--name-only", commit]);
  const lockfiles = files.filter(isRead);
  if (lockfiles.length > MAX_LOCKFILES) return { none: `it has ${lockfiles.length} lockfiles, over ${MAX_LOCKFILES}` };
  const others = files.filter(isLeftOut);
  const nameOf = (file: string) => (values?.holds(file) === true ? FILE_NAME : file);
  const leftOut = others.slice(0, MAX_LEFT_OUT).map(nameOf);
  const more = others.length - leftOut.length;
  const about: About = { commit, leftOut, more };

  // The same commit has the same lockfiles in the same order, so an earlier entry is found by its place: two can have FILE_NAME as their name.
  const before = await loadSbom(stateDir, repo, commit).catch(() => undefined);
  const earlier = lockfiles.map((file, i): ReadLockfile | undefined => {
    const entry = before?.lockfiles.length === lockfiles.length ? before.lockfiles[i] : undefined;
    if (entry === undefined || !("packages" in entry) || entry.file !== nameOf(file)) return undefined;
    // A secret stored since then: what holds it is not kept.
    return values?.holds(JSON.stringify(entry)) === true ? undefined : { ...entry, tool: entry.tool ?? before?.tool ?? "" };
  });

  const entries: SbomLockfile[] = [];
  /** The problems of the runs after which an earlier entry was kept. The record does not hold them. */
  const failedAgain: Problem[] = [];
  let bytes = 0;
  const readAll = async (dir: string): Promise<void> => {
    for (const [i, file] of lockfiles.entries()) {
      const kept = earlier[i];
      const entry = kept?.tool === tool ? kept : await readLockfile(making, about, dir, file, nameOf(file));
      const chosen = "problem" in entry && kept !== undefined ? kept : entry;
      if (chosen !== entry && "problem" in entry) failedAgain.push(entry);
      entries.push(chosen);
      // Counted on the way, so that not every document of a commit over the limit is in memory at once.
      bytes += Buffer.byteLength(JSON.stringify(chosen));
      if (bytes > MAX_RECORD_MB * MB) return;
    }
  };
  if (earlier.some((entry) => entry?.tool !== tool)) await making.checked.withFiles(commit, readAll);
  else await readAll("");

  const record: SbomRecord = {
    version: 1,
    repo,
    commit,
    at: new Date(clock.now()).toISOString(),
    tool,
    lockfiles: entries.map((entry) => ("packages" in entry ? withoutOwnTool(entry, tool) : entry)),
    leftOut,
    ...(more > 0 ? { leftOutMore: more } : {}),
  };
  const text = `${JSON.stringify(record)}\n`;
  if (bytes > MAX_RECORD_MB * MB || Buffer.byteLength(text) > MAX_RECORD_MB * MB) return { none: `it is over ${MAX_RECORD_MB} MB` };
  if (values?.holds(text) === true) return { none: LEFT_OUT };
  const file = commitFile(stateDir, "sboms", repo, commit);
  await ensurePrivateDir(dirname(dirname(file)));
  await ensurePrivateDir(dirname(file));
  await writeFileAtomic(file, text);
  return { record, line: recordLine(record, failedAgain, values) };
}

function withoutOwnTool({ tool, ...entry }: ReadLockfile, own: string): ReadLockfile {
  return tool === undefined || tool === own ? entry : { ...entry, tool };
}

/** What each document of a commit says of itself, beside its lockfile. */
interface About {
  readonly commit: string;
  readonly leftOut: readonly string[];
  readonly more: number;
}

/** Runs the tool on one lockfile of the commit in `dir`. `name` is its path as it may be stored. */
async function readLockfile(making: SbomMaking, about: About, dir: string, lockfile: string, name: string): Promise<SbomLockfile> {
  const python = PYTHON.has(basename(lockfile));
  if (python) {
    const entry = await making.python(lockfile, name, about.commit);
    if (entry !== "online") return entry;
  }
  if (making.timeLeft() <= 0) return { file: name, problem: OUT_OF_TIME };
  const place = quietPlace(making, dir);
  const clean = cleaner(making.values);
  const run = async (folder: OwnFolder): Promise<Documents | { readonly problem: string }> => {
    const { work, cache, out, env } = folder;
    const start = async (args: readonly string[]): Promise<RunResult | undefined> => {
      const timeoutMs = making.timeLeft();
      if (timeoutMs <= 0) return undefined;
      const result = await place.run(TOOL, args, { timeoutMs, cwd: work, env, maxOutputBytes: MAX_OUTPUT_BYTES });
      return result.code === 124 ? undefined : result;
    };
    const formats = ["--sbom", "cyclonedx,spdx", "--sbom-inventory-only", "--output", out];
    let result: RunResult | undefined;
    if (python) result = await start([join(work, basename(lockfile)), "--python", "--no-cache", "--cache-dir", cache, ...formats]);
    else {
      // Against a database with no advisory in it the tool sends nothing out.
      const database = join(cache, "advisories.db");
      const made = await start(["advisories", "init", "--output", database]);
      if (made === undefined) return { problem: OUT_OF_TIME };
      if (made.code !== 0) return { problem: `it could not make an empty advisory database: ${exitText(made, clean)}` };
      result = await start([work, "--offline-db", database, "--no-early-cve", ...formats]);
    }
    if (result === undefined) return { problem: OUT_OF_TIME };
    // 1 stands for a finding too, and for most of its own errors: what it wrote tells them apart.
    if (result.code !== 0 && result.code !== 1) return { problem: exitText(result, clean) };
    return readDocuments(out, result, making);
  };
  const read = await withLockfile(place, lockfile, run).catch((error: unknown) => ({ problem: startProblem(error) }));
  if ("problem" in read) return { file: name, problem: oneLine(read.problem, making.values) };
  try {
    return entryOf(read, name, about);
  } catch (error) {
    // Such as a document nested too deep to walk.
    return { file: name, problem: `its SBOM could not be read (${codeOf(error)})` };
  }
}

/** What a text loses before anything cuts it: a cut one can hold a part of a secret or of a sign-in. */
const cleaner = (values: StoredValues | undefined) => (text: string) => withoutSignIn(values?.clean(text) ?? text);

/** One line of a text that may hold anything, for the record: without a path of this machine too. */
const oneLine = (text: string, values: StoredValues | undefined) => cut(firstLine(withoutPaths(cleaner(values)(text))), TEXT_MAX);

/** The first line of a text that may hold anything, for a printed line. */
export const shownCause = (text: string, values: StoredValues | undefined) => shown(oneLine(text, values), values);

/** A text of a printed line. */
const shown = (text: string, values: StoredValues | undefined) => cut(safeText(cleaner(values)(text)), TEXT_MAX);

const property = z.looseObject({ name: z.string(), value: z.string().optional() });

/** Only the fields Klyro uses, as 1.51.0 writes them. */
const cyclonedxSchema = z.looseObject({
  bomFormat: z.literal("CycloneDX"),
  metadata: z.looseObject({ properties: z.array(property).optional() }),
  components: z.array(z.looseObject({ name: z.string(), version: z.string(), purl: z.string() })),
});
const spdxSchema = z.looseObject({
  spdxVersion: z.string(),
  comment: z.string().optional(),
  creationInfo: z.looseObject({}).optional(),
  packages: z.array(
    z.looseObject({
      licenseDeclared: z.string().optional(),
      licenseComments: z.string().optional(),
      externalRefs: z.array(z.looseObject({ referenceType: z.string(), referenceLocator: z.string() })).optional(),
    }),
  ),
});
interface Documents {
  readonly cyclonedx: z.infer<typeof cyclonedxSchema>;
  readonly spdx: z.infer<typeof spdxSchema>;
}

/** The two documents of a run, from its own output folder only: whatever path the tool prints is not looked at. */
async function readDocuments(out: string, result: RunResult, { values, tool }: SbomMaking): Promise<Documents | { readonly problem: string }> {
  const names = await readdir(out);
  const texts: string[] = [];
  for (const ending of [".cdx.json", ".spdx.json"]) {
    const [name, ...others] = names.filter((n) => n.endsWith(ending));
    if (name === undefined) return { problem: `it wrote no *${ending} file: ${exitText(result, cleaner(values))}` };
    if (others.length > 0) return { problem: `it wrote ${others.length + 1} *${ending} files` };
    const stat = await lstat(join(out, name));
    if (!stat.isFile()) return { problem: `its *${ending} file is no regular file` };
    if (stat.size > MAX_DOCUMENT_MB * MB) return { problem: `its *${ending} file is over ${MAX_DOCUMENT_MB} MB` };
    texts.push(await readFile(join(out, name), "utf8"));
  }
  if (values !== undefined && texts.some((text) => values.holds(text))) return { problem: LEFT_OUT };
  const [cyclonedxText = "", spdxText = ""] = texts;
  try {
    const cyclonedx = cyclonedxSchema.parse(JSON.parse(cyclonedxText));
    const spdx = spdxSchema.parse(JSON.parse(spdxText));
    return cyclonedx.components.length > 0 ? { cyclonedx, spdx } : { problem: "it read no package there" };
  } catch (error) {
    // JSON.parse quotes the text, cut anywhere: a part of a sign-in could stand there.
    return { problem: `its SBOM did not parse (${TOOL} ${tool}): ${error instanceof z.ZodError ? parseProblem(error) : "it is no JSON"}` };
  }
}

function entryOf(read: Documents, file: string, about: About): ReadLockfile {
  const cyclonedx = withoutSignIns(cyclonedxInventory(read.cyclonedx, file, about));
  const spdx = withoutSignIns(spdxInventory(read.spdx, file, about));
  const licences = licencesOf(spdx);
  const packages = new Map<string, SbomPackage>();
  for (const { name, version, purl } of cyclonedx.components) {
    const licence = licences.get(purl);
    if (!packages.has(purl)) packages.set(purl, { name, version, purl, ...(licence !== undefined ? { licence } : {}) });
  }
  const properties = cyclonedx.metadata.properties ?? [];
  const partial = properties.some((p) => p.name === "cve-lite:scan:status" && p.value === "partial");
  const reasons = properties.flatMap((p) => (p.name === "cve-lite:scan:incomplete-reason" && p.value !== undefined ? [p.value] : []));
  return { file, packages: [...packages.values()], cyclonedx, spdx, ...(partial ? { incomplete: reasons } : {}) };
}

/** Without the vulnerabilities and the database: an empty list from an empty database would read as "none known". */
function cyclonedxInventory({ vulnerabilities: _, ...document }: Documents["cyclonedx"], file: string, { commit, leftOut, more }: About): Documents["cyclonedx"] {
  const own = (document.metadata.properties ?? []).filter((p) => !p.name.startsWith("cve-lite:advisory-db:"));
  const properties = [
    ...own,
    { name: "klyro:lockfile", value: file },
    { name: "klyro:commit", value: commit },
    ...leftOut.map((name) => ({ name: "klyro:left-out", value: name })),
    ...(more > 0 ? [{ name: "klyro:left-out-more", value: String(more) }] : []),
  ];
  return { ...document, metadata: { ...document.metadata, properties } };
}

function spdxInventory(document: Documents["spdx"], file: string, { commit, leftOut, more }: About): Documents["spdx"] {
  const { comment: _, ...creationInfo } = document.creationInfo ?? {};
  const missing = leftOut.length > 0 ? ` Partial: these lockfiles of the commit are left out: ${leftOut.join(", ")}${more > 0 ? ` and ${more} more` : ""}.` : "";
  const own = `Made by Klyro from ${file} at commit ${commit}.${missing}`;
  const comment = document.comment !== undefined && document.comment !== "" ? `${document.comment} ${own}` : own;
  return { ...document, comment, ...(document.creationInfo !== undefined ? { creationInfo } : {}) };
}

/** The licence each package declares, by its purl. The CycloneDX document holds none. */
function licencesOf(spdx: Documents["spdx"]): Map<string, string> {
  const licences = new Map<string, string>();
  for (const { licenseDeclared, licenseComments, externalRefs } of spdx.packages) {
    const comment = licenseComments?.startsWith(DECLARED) === true ? licenseComments.slice(DECLARED.length) : "";
    const licence = licenseDeclared !== undefined && licenseDeclared !== NOASSERTION ? licenseDeclared : comment;
    if (licence === "") continue;
    for (const ref of externalRefs ?? []) if (ref.referenceType === "purl" && !licences.has(ref.referenceLocator)) licences.set(ref.referenceLocator, licence);
  }
  return licences;
}

/**
 * The start of an address's host part and all of that part, which ends where a
 * URL parser ends it; the last `@` in it ends the sign-in. Both patterns match
 * with no `@` too, so that a long text is read once and not again from each slash.
 */
const HOST_PART = /((?::|%(?:25)*3A)[\\/]+|[\\/]{2,})([^\s\\/?#]*)/gi;
/**
 * The same for an address that is percent-encoded, also more than once. Only a
 * character encoded as often as the address's own slashes ends the part: one
 * encoded more often is a part of the sign-in, such as a slash in a password.
 */
const ENCODED_HOST_PART = /((?:(?::|%(?:25)*3A)%((?:25)*)(?:2F|5C)|%((?:25)*)(?:2F|5C)%\3(?:2F|5C))(?:%\2\3(?:2F|5C))*)((?:[^\s\\/?#%]+|%(?!\2\3(?:2F|5C|3F|23|20|0[9AD])))*)/gi;
const LAST_AT = /^.*(?:@|%(?:25)*40)/is;

function withoutSignIn(text: string): string {
  return text
    .replace(HOST_PART, (_all, start: string, host: string) => `${start}${host.replace(LAST_AT, "")}`)
    .replace(ENCODED_HOST_PART, (_all, start: string, _depth: string, _otherDepth: string, host: string) => `${start}${host.replace(LAST_AT, "")}`);
}

/** A document with no sign-in in an address of any of its texts. */
function withoutSignIns<T>(value: T): T {
  if (typeof value === "string") return withoutSignIn(value) as T;
  if (Array.isArray(value)) return value.map(withoutSignIns) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, withoutSignIns(part)])) as T;
}

const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;

function recordLine(record: SbomRecord, failedAgain: readonly Problem[], values: StoredValues | undefined): string {
  const read = record.lockfiles.filter((entry) => "packages" in entry);
  const reason = ({ file, problem }: Problem) => `${shown(file, values)} (${shown(problem, values)})`;
  const failed = record.lockfiles.flatMap((entry) => ("problem" in entry ? [reason(entry)] : []));
  const packages = read.reduce((sum, entry) => sum + entry.packages.length, 0);
  const listed = (items: readonly string[], more = 0) => {
    const rest = items.length + more - MAX_LISTED;
    return `${items.slice(0, MAX_LISTED).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
  };
  return [
    `SBOM of ${record.commit.slice(0, 7)}: ${counted(read.length, "lockfile")}, ${counted(packages, "package")}`,
    ...(failed.length > 0 ? [`without ${listed(failed)}`] : []),
    ...(failedAgain.length > 0 ? [`an earlier version's is kept for ${listed(failedAgain.map(reason))}`] : []),
    ...(record.leftOut.length > 0 ? [`left out: ${listed(record.leftOut.map((name) => shown(name, values)), record.leftOutMore)}`] : []),
  ].join("; ");
}
