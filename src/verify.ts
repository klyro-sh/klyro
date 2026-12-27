import { createHash } from "node:crypto";
import { lstat, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { z } from "zod";
import type { Clock } from "./clock.js";
import type { Runner, RunResult } from "./exec.js";
import { isNotFound, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsutil.js";
import { LINE_END, safeText } from "./text.js";

/**
 * The checks behind `klyro verify`: the installed dependencies are the ones
 * package-lock.json names, and npm's registry signatures verify. The lock's
 * sha512 integrity is the anchor: an installed package is compared with a
 * tarball only when that tarball's bytes hash to it. Nothing in the clone is
 * written, and nothing installed is trusted.
 */

const REGISTRY = "https://registry.npmjs.org/";
const PACK_TIMEOUT_MS = 10 * 60_000;
const SIGNATURES_TIMEOUT_MS = 5 * 60_000;
const TAR_TIMEOUT_MS = 2 * 60_000;
/** How many problems the line of a failed check lists. */
const MAX_LISTED = 5;

export interface VerifyDeps {
  readonly run: Runner;
  /** The clone to check. */
  readonly root: string;
  readonly stateDir: string;
  readonly clock: Clock;
  /** Puts the tarball of each URL into `dir`, under any file name. */
  fetchTarballs(urls: readonly string[], dir: string): Promise<RunResult>;
}

export interface VerifyCheck {
  readonly name: "dependencies" | "signatures";
  readonly status: "pass" | "fail";
  /** Already safe to print. */
  readonly detail: string;
}

export interface VerifyResult {
  readonly at: string;
  readonly root: string;
  /** The lockDigest of the clone when the run began; absent when package-lock.json could not be read. */
  readonly lock?: string;
  readonly checks: readonly VerifyCheck[];
}

type Outcome = Pick<VerifyCheck, "status" | "detail">;

const pass = (detail: string): Outcome => ({ status: "pass", detail });
const fail = (detail: string): Outcome => ({ status: "fail", detail });

/** Runs every check, one after the other. A check that throws has failed; the others still run. */
export async function runVerify(deps: VerifyDeps): Promise<VerifyResult> {
  // Read before the checks, so that a lock file that changes while they run does not pass for the one they were about.
  const lock = await lockDigest(deps.root);
  const checks = [
    await check("dependencies", () => checkDependencies(deps)),
    await check("signatures", () => checkSignatures(deps)),
  ];
  return { at: new Date(deps.clock.now()).toISOString(), root: deps.root, ...(lock !== undefined ? { lock } : {}), checks };
}

async function check(name: VerifyCheck["name"], body: () => Promise<Outcome>): Promise<VerifyCheck> {
  const { status, detail } = await body().catch((error: unknown) => fail(`error: ${messageOf(error)}`));
  return { name, status, detail: safeText(detail) };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keeps the last result in `<state>/verify.json`, in place of the one before. */
export async function recordVerify(stateDir: string, result: VerifyResult): Promise<void> {
  await writeFileAtomic(verifyFile(stateDir), `${JSON.stringify(result)}\n`, PRIVATE_FILE_MODE);
}

function verifyFile(stateDir: string): string {
  return join(stateDir, "verify.json");
}

/** The sha512, in hex, of the bytes of the clone's package-lock.json, or undefined when it cannot be read. */
export async function lockDigest(root: string): Promise<string | undefined> {
  try {
    return createHash("sha512").update(await readFile(join(root, "package-lock.json"))).digest("hex");
  } catch {
    return undefined;
  }
}

/** What verify.json must hold. The stored details are not read: they can name local paths. */
const lastVerifySchema = z.object({
  at: z.iso.datetime(),
  root: z.string(),
  // Absent in a file an earlier version wrote.
  lock: z.string().optional(),
  checks: z
    .array(z.object({ name: z.enum(["dependencies", "signatures"]), status: z.enum(["pass", "fail"]) }))
    .length(2)
    .refine(([first, second]) => first?.name !== second?.name),
});

export type LastVerify = z.infer<typeof lastVerifySchema>;

/** The result the last run kept. It gives no reason for an unreadable file, since an error's text can name a path. */
export async function readLastVerify(stateDir: string): Promise<LastVerify | "none" | "unreadable"> {
  try {
    return lastVerifySchema.parse(JSON.parse(await readFile(verifyFile(stateDir), "utf8")));
  } catch (error) {
    return isNotFound(error) ? "none" : "unreadable";
  }
}

/** Fetches tarballs with `npm pack`, from npm's cache where it holds them. */
export function packTarballs(run: Runner): VerifyDeps["fetchTarballs"] {
  // npm 12 refuses a URL without --allow-remote=all; every URL passed here is on the registry.
  const options = ["--loglevel=error", "--prefer-offline", "--ignore-scripts", "--allow-remote=all", `--registry=${REGISTRY}`];
  return async (urls, dir) => {
    // Makes `dir` npm's project. Otherwise npm looks for one in the folders above, and would take its config from a
    // shared temp folder. --prefix would do that too, but it also hides the owner's global npm config.
    await writeFile(join(dir, "package.json"), "{}\n");
    return run("npm", ["pack", ...options, "--no-workspaces", "--pack-destination", dir, ...urls], { cwd: dir, timeoutMs: PACK_TIMEOUT_MS });
  };
}

/** Why an npm run failed, in one line. */
function npmReason({ code, stderr }: RunResult): string {
  const said = stderr.split(LINE_END).find((line) => line.startsWith("npm error") && !line.startsWith("npm error code"));
  return said ?? firstLine(stderr) ?? `exit ${code}`;
}

function firstLine(text: string): string | undefined {
  return text.split(LINE_END).find((line) => line.trim() !== "");
}

async function checkSignatures({ run, root }: VerifyDeps): Promise<Outcome> {
  const args = ["audit", "signatures", "--no-json", "--no-color", "--loglevel=error", `--registry=${REGISTRY}`];
  const result = await run("npm", args, { cwd: root, timeoutMs: SIGNATURES_TIMEOUT_MS });
  const lines = result.stdout.split(LINE_END);
  if (result.code === 0) {
    const verified = lines.find((line) => line.includes("verified registry signature"));
    return verified === undefined ? fail("npm reported no verified registry signatures") : pass(verified);
  }
  if (result.code === 127) return fail("npm not found");
  // npm prints what it found wrong to stdout.
  return fail(lines.find((line) => /missing|invalid/.test(line)) ?? npmReason(result));
}

type Kind = "file" | "folder" | "symlink" | "other";

/** What is at `path`, without following a link there, or undefined when nothing is. */
async function kindAt(path: string): Promise<Kind | undefined> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return "symlink";
    if (info.isDirectory()) return "folder";
    return info.isFile() ? "file" : "other";
  } catch (error) {
    if (isNotFound(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** The names in a folder, sorted, each with its kind. Those in `ignored` are left out unread, so they may come and go. */
async function childrenOf(dir: string, ignored: ReadonlySet<string> = new Set()): Promise<{ readonly name: string; readonly kind: Kind }[]> {
  const children = [];
  for (const name of (await readdir(dir)).sort()) {
    if (ignored.has(name)) continue;
    const kind = await kindAt(join(dir, name));
    if (kind === undefined) throw new Error(`${join(dir, name)} went away while it was checked`);
    children.push({ name, kind });
  }
  return children;
}

const NAME = "[A-Za-z0-9~-][A-Za-z0-9._~-]*";
const PACKAGE = `node_modules/(?:@${NAME}/)?${NAME}`;
const KEY = new RegExp(`^${PACKAGE}(?:/${PACKAGE})*$`);

const lockSchema = z.object({
  // Not z.record: every key must reach the check, whatever its name.
  packages: z.custom<Readonly<Record<string, unknown>>>((value) => typeof value === "object" && value !== null && !Array.isArray(value)),
});

/** A field of another type than npm writes counts as absent. */
const entrySchema = z.object({
  resolved: z.string().optional().catch(undefined),
  integrity: z.string().optional().catch(undefined),
  link: z.boolean().optional().catch(undefined),
  inBundle: z.boolean().optional().catch(undefined),
  optional: z.boolean().optional().catch(undefined),
  bin: z.record(z.string(), z.string()).optional().catch(undefined),
});

interface LockEntry {
  readonly key: string;
  readonly bin: ReadonlyMap<string, string>;
  readonly optional: boolean;
  /** Where its tarball is and what it hashes to; absent when the entry cannot be checked. */
  readonly tarball?: { readonly url: string; readonly integrity: string };
}

/** The entries of package-lock.json but the clone's own, or why they cannot be read. */
async function readLock(root: string): Promise<readonly (readonly [string, unknown])[] | string> {
  let text: string;
  try {
    text = await readFile(join(root, "package-lock.json"), "utf8");
  } catch (error) {
    if (isNotFound(error)) return "cannot read package-lock.json: not found";
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  const lock = lockSchema.safeParse(json);
  if (!lock.success) return "cannot read package-lock.json: no packages";
  return Object.entries(lock.data.packages).filter(([key]) => key !== "");
}

function parseEntry(key: string, value: unknown): LockEntry {
  const parsed = entrySchema.safeParse(value);
  if (!parsed.success) return { key, bin: new Map(), optional: false };
  const { resolved, integrity, link, inBundle, optional, bin } = parsed.data;
  const checkable = link !== true && inBundle !== true && resolved?.startsWith(REGISTRY) === true && integrity?.startsWith("sha512-") === true;
  return {
    key,
    bin: new Map(Object.entries(bin ?? {})),
    optional: optional === true,
    ...(checkable ? { tarball: { url: resolved, integrity } } : {}),
  };
}

type Installed = LockEntry & Required<Pick<LockEntry, "tarball">>;

async function checkDependencies(deps: VerifyDeps): Promise<Outcome> {
  const { root } = deps;
  const lock = await readLock(root);
  if (typeof lock === "string") return fail(lock);
  const top = await kindAt(join(root, "node_modules"));
  if (top !== "folder") return fail(`node_modules: ${top === undefined ? "missing" : `unexpected ${top}`}`);

  const problems: string[] = [];
  const entries: LockEntry[] = [];
  /** The keys whose folder is a real one. */
  const folders: string[] = [];
  const toCompare: Installed[] = [];
  let skipped = 0;
  for (const [key, value] of lock) {
    if (!KEY.test(key)) {
      problems.push(`${key}: not checkable`);
      continue;
    }
    const entry = parseEntry(key, value);
    entries.push(entry);
    const { tarball } = entry;
    if (tarball === undefined) problems.push(`${key}: not checkable`);
    const kind = await kindAt(join(root, key));
    if (kind === "folder") folders.push(key);
    if (tarball === undefined) continue;
    if (kind === "folder") toCompare.push({ ...entry, tarball });
    else if (kind !== undefined) problems.push(`${key}: unexpected ${kind}`);
    else if (entry.optional) skipped += 1;
    else problems.push(`${key}: missing`);
  }

  const { compared, problems: differences, fetchProblem } = await comparePackages(deps, toCompare);
  if (fetchProblem !== undefined) problems.unshift(fetchProblem);
  problems.push(...differences, ...(await strayEntries(root, entries, folders)));

  if (problems.length > 0) return fail(listed(problems));
  if (compared === 0) return fail("no packages to check");
  return pass(`${compared} packages match package-lock.json${skipped > 0 ? ` (${skipped} optional not installed)` : ""}`);
}

/** The first problems and how many more there are, each once: the lock's walk and the folders' can meet the same one. */
function listed(found: readonly string[]): string {
  const problems = [...new Set(found)];
  const more = problems.length - MAX_LISTED;
  return `${problems.slice(0, MAX_LISTED).join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}

interface Comparison {
  /** How many packages were compared with their tarball. */
  readonly compared: number;
  readonly problems: readonly string[];
  /** Why no tarball could be fetched; nothing was compared then. */
  readonly fetchProblem?: string;
}

/** Compares each installed package with the tarball its integrity names. */
async function comparePackages(deps: VerifyDeps, entries: readonly Installed[]): Promise<Comparison> {
  if (entries.length === 0) return { compared: 0, problems: [] };
  return withTempDir(async (dir) => {
    const fetched = await deps.fetchTarballs([...new Set(entries.map((entry) => entry.tarball.url))], dir);
    if (fetched.code !== 0) return { compared: 0, problems: [], fetchProblem: `could not fetch tarballs: ${npmReason(fetched)}` };
    const tarballs = await byIntegrity(dir);
    const problems: string[] = [];
    let compared = 0;
    for (const { key, tarball } of entries) {
      const file = tarballs.get(tarball.integrity);
      if (file === undefined) {
        problems.push(`${key}: no tarball matches package-lock.json`);
        continue;
      }
      await withTempDir(async (extracted) => {
        const tar = await deps.run("tar", ["-xzf", file, "-C", extracted, "--strip-components=1"], { timeoutMs: TAR_TIMEOUT_MS });
        if (tar.code !== 0) {
          problems.push(`${key}: could not extract: ${firstLine(tar.stderr) ?? `exit ${tar.code}`}`);
          return;
        }
        problems.push(...(await differences(join(deps.root, key), extracted)).map((problem) => `${key}: ${problem}`));
        compared += 1;
      });
    }
    return { compared, problems };
  });
}

async function withTempDir<T>(body: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "klyro-verify-"));
  try {
    return await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The files in `dir` by the integrity of their bytes. */
async function byIntegrity(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const { name, kind } of await childrenOf(dir)) {
    if (kind !== "file") continue;
    const file = join(dir, name);
    files.set(`sha512-${createHash("sha512").update(await readFile(file)).digest("base64")}`, file);
  }
  return files;
}

interface Tree {
  /** Paths relative to the folder. */
  readonly files: ReadonlySet<string>;
  /** What is neither a file nor a folder. */
  readonly others: readonly { readonly path: string; readonly kind: Kind }[];
}

/** Everything under `dir`, never following a link, but for the top-level names in `skip`. */
async function walk(dir: string, skip: readonly string[] = []): Promise<Tree> {
  const files = new Set<string>();
  const others: { path: string; kind: Kind }[] = [];
  const visit = async (prefix: string): Promise<void> => {
    for (const { name, kind } of await childrenOf(join(dir, prefix))) {
      const path = `${prefix}${name}`;
      if (skip.includes(path)) continue;
      if (kind === "folder") await visit(`${path}/`);
      else if (kind === "file") files.add(path);
      else others.push({ path, kind });
    }
  };
  await visit("");
  return { files, others };
}

/** How an installed package differs from its extracted tarball. */
async function differences(installedDir: string, tarballDir: string): Promise<string[]> {
  // The packages in its own node_modules are lock entries of their own.
  const installed = await walk(installedDir, ["node_modules"]);
  const tarball = await walk(tarballDir);
  const problems = installed.others.map(({ path, kind }) => `unexpected ${kind} ${path}`);
  // npm drops a tarball's symlinks when it installs it.
  problems.push(...tarball.others.filter(({ kind }) => kind !== "symlink").map(({ path, kind }) => `unexpected ${kind} in tarball ${path}`));
  problems.push(...[...installed.files].filter((path) => !tarball.files.has(path)).map((path) => `extra file ${path}`));
  for (const path of tarball.files) {
    if (!installed.files.has(path)) problems.push(`missing file ${path}`);
    else if (!(await readFile(join(installedDir, path))).equals(await readFile(join(tarballDir, path)))) problems.push(`changed file ${path}`);
  }
  return problems;
}

/** What npm, the ./zuke launcher, vite and vitest write into the top node_modules; their contents are not read. */
const TOOL_ENTRIES: ReadonlySet<string> = new Set([".package-lock.json", ".zuke-installed", ".vite", ".vite-temp", ".vitest-cache"]);

/** What lies in any node_modules folder that the lock does not name. `folders` are the keys installed as real folders. */
async function strayEntries(root: string, entries: readonly LockEntry[], folders: readonly string[]): Promise<string[]> {
  const keys = new Set(entries.map((entry) => entry.key));
  const bins = binTargets(root, entries);
  const problems: string[] = [];

  const visitPackage = (path: string, kind: Kind): void => {
    if (kind !== "folder") problems.push(`${path}: unexpected ${kind}`);
    else if (!keys.has(path)) problems.push(`${path}: not in package-lock.json`);
  };
  const visitScope = async (scope: string): Promise<void> => {
    for (const { name, kind } of await childrenOf(join(root, scope))) {
      if (name.startsWith(".")) problems.push(`${scope}/${name}: unexpected ${kind}`);
      else visitPackage(`${scope}/${name}`, kind);
    }
  };
  const visitBin = async (bin: string): Promise<void> => {
    for (const { name, kind } of await childrenOf(join(root, bin))) {
      const path = `${bin}/${name}`;
      const target = kind === "symlink" ? await readlink(join(root, path)) : undefined;
      if (target === undefined || bins.get(path)?.has(target) !== true) problems.push(`${path}: unexpected bin`);
    }
  };
  const visitModules = async (modules: string): Promise<void> => {
    for (const { name, kind } of await childrenOf(join(root, modules), modules === "node_modules" ? TOOL_ENTRIES : undefined)) {
      const path = `${modules}/${name}`;
      if (name === ".bin" && kind === "folder") await visitBin(path);
      else if (name.startsWith("@") && kind === "folder") await visitScope(path);
      else if (name.startsWith(".")) problems.push(`${path}: unexpected ${kind}`);
      else visitPackage(path, kind);
    }
  };

  await visitModules("node_modules");
  for (const key of folders) {
    const nested = `${key}/node_modules`;
    const kind = await kindAt(join(root, nested));
    if (kind === "folder") await visitModules(nested);
    else if (kind !== undefined) problems.push(`${nested}: unexpected ${kind}`);
  }
  return problems;
}

/** The node_modules folder a key's package sits in. */
function modulesOf(key: string): string {
  return key.replace(/\/(?:@[^/]+\/)?[^/]+$/, "");
}

/**
 * The texts each `.bin` link may hold, by the link's path in the clone: the
 * relative path npm writes, straight to the file. Another text for the same
 * path is refused, since a `..` after a symlink leads elsewhere on disk.
 */
function binTargets(root: string, entries: readonly LockEntry[]): Map<string, Set<string>> {
  const targets = new Map<string, Set<string>>();
  for (const { key, bin } of entries) {
    const folder = `${modulesOf(key)}/.bin`;
    for (const [name, file] of bin) {
      const link = `${folder}/${name}`;
      targets.set(link, (targets.get(link) ?? new Set()).add(relative(resolve(root, folder), resolve(root, key, file))));
    }
  }
  return targets;
}
