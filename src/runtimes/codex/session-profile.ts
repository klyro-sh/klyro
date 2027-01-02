import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, normalize } from "node:path";
import { bothNames, PATTERN_CHARACTERS, realName } from "../../sessions/credential-files.js";
import { isProtectedPath } from "../../sessions/protected-paths.js";
import { CLONE_PROTECTED } from "../../sessions/sandbox.js";
import { safeText } from "../../text.js";
import { profileName } from "./sandbox.js";
import { type CodexSessionSettings, codexSessionSettingsSchema, NEEDS_SANDBOX } from "./session-settings.js";
import { tomlString } from "./toml.js";

/**
 * The permission profile of a worker's session on Codex, written from Codex's
 * source at tag `rust-v0.180.0`: the text of one config file, which Codex
 * reads as `<CODEX_HOME>/<name>.config.toml` with `--profile <name>`.
 * src/runtimes/codex/session-file.ts writes it there. A real Codex
 * (0.180.0, one Mac) has tried a text made here only in the check of
 * session-readiness.ts, never a worker's own.
 *
 * In Codex the deepest entry that holds a path decides, whatever the order.
 */

/** Where the session runs. Every path but `stateDir` is a real one. */
export interface SessionPlace {
  /** The owner's home folder, which `~/` means. */
  readonly home: string;
  /** Klyro's state folder by the name it was given. */
  readonly stateDir: string;
  /** Klyro's state folder by its real name. */
  readonly realStateDir: string;
  /** Below `<state>/worktrees`. */
  readonly worktree: string;
  /** `<state>/repos/<owner>/<repo>`. */
  readonly clone: string;
  /** What the worktree's `.git` file names, letter by letter: `<clone>/.git/worktrees/<id>`. */
  readonly gitDir: string;
}

/** Only tests set these. */
export interface SessionProfileOptions {
  readonly name?: string;
  readonly realpath?: (path: string) => string;
  readonly platform?: NodeJS.Platform;
}

export interface SessionProfile {
  /** The random name the profile and its file go by. */
  readonly name: string;
  readonly text: string;
  /** The writable folders, as the policy writes them, that a link is on the way to: the session cannot write there. */
  readonly leftOut: readonly string[];
}

type Mode = "deny" | "read" | "write";
type Entries = ReadonlyMap<string, Mode>;

const STRENGTH: Readonly<Record<Mode, number>> = { write: 0, read: 1, deny: 2 };

/** Whether `path` is `folder` or inside it, letter by letter, as Codex compares them. */
const inside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** Whether a plain name holds the path: absolute, not `/`, in its shortest form and without a pattern or control character. */
const isPlain = (path: string) =>
  isAbsolute(path) && path !== "/" && !path.endsWith("/") && normalize(path) === path && !PATTERN_CHARACTERS.test(path);

/** `path` as an absolute one, with a leading `~/` taken as the home folder; undefined for one Codex has no entry for. */
function plainPath(path: string, home: string): string | undefined {
  // The rest is checked before it is joined, since `join` would hide a `..` or a second slash.
  const absolute = path.startsWith("~/") ? `${home}/${path.slice(2)}` : path;
  return isPlain(absolute) ? absolute : undefined;
}

/** The place, once each path in it is real and where Klyro puts it. */
function checkPlace(place: SessionPlace, realpath: (path: string) => string): void {
  const { home, stateDir, realStateDir, worktree, clone, gitDir } = place;
  const refuse = (what: string, path: string, problem: string) => new Error(`No Codex profile: the ${what} ${safeText(path)} ${problem}`);
  if (!isPlain(stateDir)) throw refuse("state folder", stateDir, "is not a plain absolute path");
  for (const [what, path] of [["home folder", home], ["state folder", realStateDir], ["worktree", worktree], ["clone", clone], ["git folder", gitDir]] as const) {
    if (!isPlain(path)) throw refuse(what, path, "is not a plain absolute path");
    if (realpath(path) !== path) throw refuse(what, path, "is not a real path");
  }
  if (realpath(stateDir) !== realStateDir) throw refuse("state folder", stateDir, `does not lead to ${safeText(realStateDir)}`);
  if (!worktree.startsWith(`${realStateDir}/worktrees/`)) throw refuse("worktree", worktree, "is not below Klyro's worktrees");
  if (dirname(dirname(clone)) !== `${realStateDir}/repos`) throw refuse("clone", clone, "is not one of Klyro's clones");
  if (dirname(gitDir) !== `${clone}/.git/worktrees`) throw refuse("git folder", gitDir, "is not one of a worktree of this clone");
}

/** The path a rule closes for this session. Throws on one the profile cannot hold, so no rule is lost. */
function rulePath(rule: { readonly kind: "read" | "edit"; readonly path: string }, place: SessionPlace): string {
  const refusal = () => new Error(`No Codex profile: Codex cannot hold the ${rule.kind} rule for ${safeText(rule.path)}`);
  const clones = [place.stateDir, place.realStateDir].map((state) => `${state}/repos/*/*/.git/`).find((start) => rule.path.startsWith(start));
  let path = rule.path;
  if (clones !== undefined) {
    const file = rule.path.slice(clones.length);
    // A read rule would have to be `deny`, and there is none for a clone.
    if (rule.kind !== "edit" || !CLONE_PROTECTED.includes(file)) throw refusal();
    // A function, since `replace` reads a `$` in a text as a pattern of its own.
    path = `${place.clone}/.git/${file.replace(/^worktrees\/\*\//, () => `worktrees/${basename(place.gitDir)}/`)}`;
  }
  const plain = plainPath(path.endsWith("/**") ? path.slice(0, -3) : path, place.home);
  if (plain === undefined) throw refusal();
  return plain;
}

/** What the rules close, each path by both its names. */
function closedPaths(rules: NonNullable<CodexSessionSettings["rules"]>, place: SessionPlace, realpath: (path: string) => string): Map<string, Mode> {
  const closed = new Map<string, Mode>();
  for (const rule of rules) {
    if (rule.kind === "command") continue;
    for (const path of bothNames(rulePath(rule, place), realpath)) {
      if (!isPlain(path)) throw new Error(`No Codex profile: the rule for ${safeText(rule.path)} leads to ${safeText(path)}, which Codex cannot hold`);
      put(closed, path, rule.kind === "read" ? "deny" : "read");
    }
  }
  return closed;
}

/**
 * Closes the folder of the macOS Keychain's files, by both its names, whatever
 * the policy says: `gh` keeps its sign-in in the Keychain. Codex still lets a
 * command look up the Keychain's service, which no file rule closes, so the
 * check before a start tries the sign-in itself (`session-keychain.ts`).
 */
function closeKeychain(closed: Map<string, Mode>, home: string, realpath: (path: string) => string): void {
  for (const path of bothNames(`${home}/Library/Keychains`, realpath)) {
    if (!isPlain(path)) throw new Error(`No Codex profile: ~/Library/Keychains leads to ${safeText(path)}, which Codex cannot hold`);
    put(closed, path, "deny");
  }
}

/** Sets the entry of `path`, unless a stricter one is there. */
function put(entries: Map<string, Mode>, path: string, mode: Mode): void {
  const known = entries.get(path);
  if (known === undefined || STRENGTH[mode] > STRENGTH[known]) entries.set(path, mode);
}

/**
 * The folders of `sandbox.writable` the profile opens, and those it leaves
 * out. One that would open a closed path or Klyro's state throws by its
 * written name, before anything is resolved.
 */
function writableFolders(writable: readonly string[], closed: Entries, place: SessionPlace, realpath: (path: string) => string, platform: NodeJS.Platform) {
  const states = [place.stateDir, place.realStateDir];
  // The state folder holds the clones and the worktrees too.
  const kept = [...closed.keys(), ...states];
  const open: string[] = [];
  const leftOut: string[] = [];
  for (const folder of writable) {
    const path = plainPath(folder, place.home);
    const refusal = (problem: string) => new Error(`sessions.sandbox.writable: ${safeText(folder)} ${problem}`);
    if (path === undefined) throw refusal("is not a plain absolute path or one below ~/, which Codex needs");
    if (isProtectedPath(path, kept, platform) || kept.some((other) => isProtectedPath(other, [path], platform))) {
      throw refusal("is, holds or lies in a folder that Klyro keeps closed to a session");
    }
    if (isItsRealPath(path, realpath)) open.push(path);
    else leftOut.push(folder);
  }
  return { open, leftOut };
}

/**
 * The folders of `writable`, as written, that a profile leaves out since a link
 * is on the way to them. `home` is made real first, as a session's start does,
 * so a home folder behind a link closes nothing. One that is no plain path is
 * skipped: `writableFolders` refuses the start for it. Only tests set `realpath`.
 */
export function closedFolders(writable: readonly string[], home: string, realpath: (path: string) => string = (path) => realpathSync(path)): readonly string[] {
  const realHome = realName(home, realpath);
  return writable.filter((folder) => {
    const path = plainPath(folder, realHome);
    return path !== undefined && !isItsRealPath(path, realpath);
  });
}

/** Whether no link is on the way to `path`, or to what is there of it. False when that cannot be told, as for a link to itself. */
function isItsRealPath(path: string, realpath: (path: string) => string): boolean {
  try {
    return bothNames(path, realpath).length === 1;
  } catch {
    return false;
  }
}

/** Every entry of the profile beyond what `:workspace` says, in the order of the paths. */
function fileEntries(closed: Entries, open: readonly string[], { clone, gitDir }: SessionPlace): [string, Mode][] {
  const entries = new Map(closed);
  for (const path of open) put(entries, path, "write");
  // A commit in a worktree writes to the clone's git folder. Codex keeps the worktree's own part of it closed unless an entry names exactly that.
  put(entries, `${clone}/.git`, "write");
  put(entries, `${clone}/.git/worktrees`, "read");
  put(entries, gitDir, "write");
  const denied = [...closed].flatMap(([path, mode]) => (mode === "deny" ? [path] : []));
  // The deepest entry wins, so a `read` one would open its path in a denied folder.
  const kept = [...entries].filter(([path, mode]) => mode === "deny" || !denied.some((folder) => inside(path, folder)));
  return kept.sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The worktree and its git folders are written to, so none may meet a denied path or lie in a read-only one. */
function checkOpenPlace(closed: Entries, { worktree, clone, gitDir }: SessionPlace, platform: NodeJS.Platform): void {
  for (const path of [worktree, clone, gitDir]) {
    for (const [other, mode] of closed) {
      if (isProtectedPath(path, [other], platform) || (mode === "deny" && isProtectedPath(other, [path], platform))) {
        throw new Error(`No Codex profile: ${safeText(path)} is, holds or lies in ${safeText(other)}, which Klyro keeps closed to a session`);
      }
    }
  }
}

/** A DNS name of two or more labels. The last one starts with a letter, so no form of an IP address passes. */
const DNS_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The host as Codex's list takes it. Throws on one that names this machine or its network, or that is no name. */
function allowedHost(host: string): string {
  const lower = host.toLowerCase();
  const name = lower.startsWith("*.") ? lower.slice(2) : lower;
  if (!DNS_NAME.test(name) || /\.(?:local|localhost)$/.test(name)) {
    throw new Error(`sessions.network.allow: Codex cannot allow ${safeText(JSON.stringify(host))}; it takes a DNS name such as example.com or *.example.com, without a port, and no local name or IP address`);
  }
  return lower;
}

function profileText(name: string, files: readonly [string, Mode][], hosts: readonly string[]): string {
  const table = (header: string, lines: readonly string[]) => [`[${header}]`, ...lines].join("\n");
  const permissions = `permissions.${name}`;
  const online = hosts.length > 0;
  const tables = [
    `# Klyro writes this file for one session.\ndefault_permissions = ${tomlString(name)}`,
    // Without this feature Codex opens the whole network and does not read the list below.
    ...(online ? [table("features", ["network_proxy = true"])] : []),
    table(permissions, [`extends = ${tomlString(":workspace")}`]),
    table(`${permissions}.filesystem`, files.map(([path, mode]) => `${tomlString(path)} = ${tomlString(mode)}`)),
    table(`${permissions}.network`, online
      ? ["enabled = true", "allow_local_binding = false", "allow_upstream_proxy = false", "enable_socks5 = false"]
      : ["enabled = false"]),
    ...(online ? [table(`${permissions}.network.domains`, hosts.map((host) => `${tomlString(host)} = "allow"`))] : []),
  ];
  return `${tables.join("\n\n")}\n`;
}

/**
 * The profile of one worker's session, from the object `security.render` gave
 * and the place the session runs in. It reads the disk only through
 * `realpath`, and writes nothing. It throws rather than leave out a rule, or
 * open what a rule or Klyro keeps closed.
 */
export function sessionProfile(settings: Readonly<Record<string, unknown>>, place: SessionPlace, options: SessionProfileOptions = {}): SessionProfile {
  const { name = profileName(), realpath = (path: string) => realpathSync(path), platform = process.platform } = options;
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("No Codex profile: its name is not a plain word");
  const { role, rules, sandbox } = codexSessionSettingsSchema.parse(settings);
  if (role !== "worker" || rules === null || sandbox === null) throw new Error(NEEDS_SANDBOX);
  checkPlace(place, realpath);
  const closed = closedPaths(rules, place, realpath);
  // With a denied path, Codex runs no command outside its sandbox because of an allow rule.
  if (![...closed.values()].includes("deny")) throw new Error("No Codex profile: the policy denies no path, and without one Codex may run a command outside its sandbox");
  // Only now: before that check, this entry would make up for a policy that denies nothing.
  if (platform === "darwin") closeKeychain(closed, place.home, realpath);
  checkOpenPlace(closed, place, platform);
  const { open, leftOut } = writableFolders(sandbox.writable, closed, place, realpath, platform);
  const hosts = [...new Set(sandbox.allowedHosts.map(allowedHost))];
  return { name, text: profileText(name, fileEntries(closed, open, place), hosts), leftOut };
}
