import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { chmod, lstat, mkdir, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Clock } from "./clock.js";
import type { KlyroConfig } from "./config.js";
import type { Runner } from "./exec.js";
import { ensurePrivateDir, isNotFound, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./fsutil.js";
import { localDate } from "./local-time.js";
import type { KlyroPaths } from "./paths.js";

/** Not in a snapshot: clones, worktrees, the copies of scanned repositories (`checked`), logs, caches, Klyro's short-lived folders (`run`) and the certificates of the egress proxy (`egress-ca`), whose authorities end with its process, are fetched or rebuilt, or are not Klyro's state. */
export const SNAPSHOT_SKIPS = new Set(["repos", "worktrees", "checked", "run", "logs", "cache", "sent", "triage", "egress-ca"]);
/**
 * Also not in a snapshot: the egress proxy's session files, which hold a token,
 * and the temporary files `writeFileAtomic` makes of them. Patterns, not paths
 * read beforehand, so that a file made while `tar` runs stays out too.
 */
export const EGRESS_FILE_PATTERNS = ["state/sessions/*/egress.json", "state/sessions/*/.egress.json.*.tmp"];
/** How long `tar` may take: a large state folder needs more than the 30 seconds a program gets by default. */
const TAR_TIMEOUT_MS = 10 * 60_000;
const NAME = /^klyro-snapshot-(\d{4}-\d{2}-\d{2})\.tar\.gz$/;
/** The Now view warns when the newest snapshot is older than this. */
export const SNAPSHOT_STALE_MS = 2 * 24 * 60 * 60_000;

export interface SnapshotDeps {
  readonly paths: KlyroPaths;
  readonly config: KlyroConfig;
  readonly run: Runner;
  readonly clock: Clock;
  /** Klyro's own install folder; snapshots must not go inside it. */
  readonly installDir?: string;
  readonly home?: string;
}

export interface SnapshotResult {
  readonly file?: string;
  readonly skipped?: string;
  readonly removed: readonly string[];
}

export class SnapshotError extends Error {}

/**
 * The folder snapshots go to, checked to be outside every folder Klyro owns.
 * Links are resolved first, so a link into the state folder is caught too.
 */
export async function snapshotDir(deps: Pick<SnapshotDeps, "paths" | "config" | "installDir" | "home">): Promise<string> {
  const dir = resolve(deps.config.snapshots.dir ?? join(deps.home ?? homedir(), "klyro-snapshots"));
  const real = await realPath(dir);
  for (const own of [deps.paths.stateDir, deps.paths.configDir, deps.installDir]) {
    if (own === undefined) continue;
    const rel = relative(await realPath(resolve(own)), real);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      throw new SnapshotError(`snapshots.dir ${dir} is inside ${own}; pick a folder outside Klyro's own`);
    }
  }
  return dir;
}

/** realpath, for a path that may not exist yet: its nearest existing parent is resolved. */
async function realPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isNotFound(error) || dirname(path) === path) return path;
    return join(await realPath(dirname(path)), basename(path));
  }
}

/**
 * The checkouts `klyro brief checkout` made in managers' folders, as paths
 * relative to the state directory: folders named `code-…` that hold a `.git`,
 * at any depth. It follows no link and does not look inside a checkout. It
 * never throws: what it cannot read adds nothing, and so stays in the archive.
 */
async function managerCheckouts(stateDir: string): Promise<string[]> {
  const found: string[] = [];
  // readdir would follow a link in the place of managers/ itself.
  if (!(await lstat(join(stateDir, "managers")).then((info) => info.isDirectory(), () => false))) return found;
  const pending = ["managers"];
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    const entries: Dirent[] = await readdir(join(stateDir, folder), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = `${folder}/${entry.name}`;
      const checkout = entry.name.startsWith("code-") && (await lstat(join(stateDir, path, ".git")).then(() => true, () => false));
      (checkout ? found : pending).push(path);
    }
  }
  return found.sort();
}

/** `path` as an exclude pattern that matches only itself, in bsdtar (which reads a last `$` as an anchor) and GNU tar. */
function literalPattern(path: string): string {
  return path.replace(/[\\*?[\]^$]/g, "\\$&");
}

/**
 * Writes klyro-snapshot-<date>.tar.gz of the state directory (less clones,
 * worktrees, the copies of scanned repositories, the checkouts in managers'
 * folders, the egress proxy's session files and certificates, short-lived folders, logs and
 * caches) plus config.json and tracks.json, then removes
 * snapshots older than snapshots.keepDays. `ifDue` skips a day that has one.
 * `tar` gets 10 minutes. Runs may overlap: each writes files of its own and
 * the last rename wins.
 */
export async function takeSnapshot(deps: SnapshotDeps, options: { ifDue?: boolean } = {}): Promise<SnapshotResult> {
  const dir = await snapshotDir(deps);
  // A folder Klyro creates is owner-only; one the owner already has keeps its
  // permissions. Each archive is owner-only either way.
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const today = localDate(deps.clock.now(), deps.config.timeZone);
  const file = join(dir, `klyro-snapshot-${today}.tar.gz`);
  const exists = await stat(file).then(
    () => true,
    () => false,
  );
  if (exists && options.ifDue === true) return { skipped: `today's snapshot exists: ${file}`, removed: await prune(dir, today, deps.config.snapshots.keepDays, deps.clock.now()) };

  const stateEntries = (await readdir(deps.paths.stateDir).catch(() => [])).filter((name) => !SNAPSHOT_SKIPS.has(name) && !name.endsWith(".lock")).sort();
  const configEntries = [];
  for (const name of ["config.json", "tracks.json"]) {
    if (await stat(join(deps.paths.configDir, name)).then(() => true, () => false)) configEntries.push(name);
  }
  if (stateEntries.length === 0 && configEntries.length === 0) return { skipped: "nothing to snapshot yet", removed: [] };

  // config/ and state/ inside the archive keep the two folders apart. A staging
  // folder holds two links named so; tar resolves them as path parts only, and
  // stores any link inside the state as a link, never following it.
  const id = randomBytes(6).toString("hex");
  const staging = join(dir, `.staging-${process.pid}-${id}`);
  const tmp = `${file}.${id}.tmp`;
  try {
    await ensurePrivateDir(staging);
    await symlink(deps.paths.configDir, join(staging, "config"));
    await symlink(deps.paths.stateDir, join(staging, "state"));
    const operands = [...configEntries.map((n) => `config/${n}`), ...stateEntries.map((n) => `state/${n}`)];
    // Made first, so the archive is owner-only while tar writes it too.
    await writeFile(tmp, "", { mode: PRIVATE_FILE_MODE, flag: "wx" });
    // Lock files at any depth stay out: a restored lock would make writers wait for a holder that is gone.
    const checkouts = (await managerCheckouts(deps.paths.stateDir)).flatMap((path) => ["--exclude", literalPattern(`state/${path}`)]);
    const result = await deps.run("tar", ["-czf", tmp, "--exclude", "*.lock", "--exclude", ".lock", ...EGRESS_FILE_PATTERNS.flatMap((pattern) => ["--exclude", pattern]), ...checkouts, "-C", staging, ...operands], { timeoutMs: TAR_TIMEOUT_MS });
    if (result.code !== 0) throw new SnapshotError(`tar failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    await chmod(tmp, PRIVATE_FILE_MODE);
    await rename(tmp, file);
  } finally {
    // After the rename there is no temporary archive. What cannot be removed here, a later run's prune removes.
    await Promise.allSettled([rm(tmp, { force: true }), rm(staging, { recursive: true, force: true })]);
  }
  return { file, removed: await prune(dir, today, deps.config.snapshots.keepDays, deps.clock.now()) };
}

/** A staging folder or half-written archive this old was left by a run that died. */
const LEFTOVER_AFTER_MS = 60 * 60_000;
/** Both names with the random part of their run, and without it, as Klyro wrote them before. */
const LEFTOVER = /^(\.staging-\d+(-[0-9a-f]{12})?|klyro-snapshot-\d{4}-\d{2}-\d{2}\.tar\.gz(\.[0-9a-f]{12})?\.tmp)$/;

async function prune(dir: string, today: string, keepDays: number, now: number): Promise<string[]> {
  const cutoff = Date.parse(`${today}T00:00:00Z`) - keepDays * 24 * 60 * 60_000;
  const removed: string[] = [];
  for (const name of await readdir(dir)) {
    const date = NAME.exec(name)?.[1];
    if (date !== undefined && Date.parse(`${date}T00:00:00Z`) <= cutoff) {
      await rm(join(dir, name), { force: true });
      removed.push(name);
    } else if (LEFTOVER.test(name)) {
      const info = await stat(join(dir, name)).catch(() => undefined);
      if (info !== undefined && now - info.mtimeMs > LEFTOVER_AFTER_MS) {
        await rm(join(dir, name), { recursive: true, force: true });
        removed.push(name);
      }
    }
  }
  return removed;
}

/** The newest snapshot's date and age, for the Now view's warning. */
export async function newestSnapshot(dir: string): Promise<{ name: string; mtimeMs: number } | undefined> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  const newest = names.filter((n) => NAME.test(n)).sort().at(-1);
  if (newest === undefined) return undefined;
  return { name: newest, mtimeMs: (await stat(join(dir, newest))).mtimeMs };
}
