import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Runner, RunResult } from "../exec.js";

/**
 * Config for every git call Klyro runs outside the sandbox on a repo a worker
 * could write to (its worktree, and the shared `.git` of Klyro's clone). On
 * the command line it wins over the repo's own config, so the repo cannot
 * name a program for git to run: no hooks, no fsmonitor program, no untracked
 * cache, no askpass program, no global attributes file, no recursing into
 * submodules (a nested repo's own config can name a filter), and no automatic gc or maintenance
 * (`gc.recentObjectsHook` and friends run programs).
 */
export const SAFE_GIT_CONFIG: readonly string[] = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=",
  "-c", "core.untrackedCache=false",
  "-c", "core.attributesFile=/dev/null",
  // Set but empty, so git does not fall back to SSH_ASKPASS.
  "-c", "core.askPass=",
  "-c", "diff.ignoreSubmodules=all",
  // .gitmodules can override the line above; `short` still starts no git inside a submodule.
  "-c", "diff.submodule=short",
  "-c", "submodule.recurse=false",
  "-c", "maintenance.auto=false",
  "-c", "gc.auto=0",
];

/**
 * For a status, diff or log whose result counts: a submodule at another commit
 * is a change, whatever `diff.ignoreSubmodules` or .gitmodules says. What is
 * inside it is not looked at, since its own config is the worker's.
 */
export const SUBMODULE_COMMITS = "--ignore-submodules=dirty";

/** Network calls reach GitHub over HTTPS only, never `ext::` or `file://` transports a config could name. */
export const SAFE_GIT_NETWORK: readonly string[] = [
  "-c", "protocol.allow=never",
  "-c", "protocol.https.allow=always",
  // TLS stays verified and github.com resolves as DNS says (an empty value clears the list).
  "-c", "http.sslVerify=true",
  "-c", "http.curloptResolve=",
];

/** gh's credentials only, whatever helper a repo config names. */
export const GH_CREDENTIALS: readonly string[] = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

/**
 * The environment for such a call: the caller's without any `GIT_*`
 * variable (GIT_SSH_COMMAND, GIT_DIR, GIT_CONFIG_* and friends run programs
 * or point git elsewhere), no system attributes and no prompt. A commit is
 * read as it is: a worker can write `refs/replace/*` in the clone, which
 * would show other content under the same sha.
 */
export function safeGitEnv(base: Readonly<Record<string, string | undefined>> = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) if (!key.startsWith("GIT_") && value !== undefined) env[key] = value;
  delete env.SSH_ASKPASS;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ATTR_NOSYSTEM = "1";
  env.GIT_NO_REPLACE_OBJECTS = "1";
  return env;
}

/**
 * `safeGitEnv` for a command a worker starts: its HOME and XDG_CONFIG_HOME
 * would name the "global" git config this unsandboxed git reads, so the
 * owner's real home comes from the system.
 */
export function ownerGitEnv(base: Readonly<Record<string, string | undefined>> = process.env): NodeJS.ProcessEnv {
  const env = safeGitEnv(base);
  env.HOME = userInfo().homedir;
  delete env.XDG_CONFIG_HOME;
  return env;
}

/**
 * Repo config keys git or Klyro set, or that only shape what git reads.
 * Anything else in a Klyro clone's config (a filter, hooks path, fsmonitor,
 * ssh command, include, alias, upload-pack...) was put there by someone else,
 * and could make a git call run a program; Klyro then leaves that repo alone.
 */
const ALLOWED_KEYS: readonly RegExp[] = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|safecrlf|eol)$/,
  /^remote\..+\.(url|pushurl|fetch|gh-resolved|tagopt|prune)$/,
  /^branch\..+\.(remote|merge|rebase|pushremote|vscode-merge-base|description)$/,
  /^extensions\.(objectformat|worktreeconfig)$/,
  /^user\.(name|email)$/,
  /^(pull\.(rebase|ff)|fetch\.prune|rebase\.(autosquash|autostash|updaterefs)|rerere\.enabled|init\.defaultbranch|push\.(default|autosetupremote))$/,
  // Named keys only: other gc keys (gc.recentObjectsHook) run programs.
  /^gc\.(auto|autodetach)$/,
];

/** The first config key no allowed pattern covers, or undefined. Reads the file with `git config --file`, which runs nothing. */
export async function unexpectedConfig(run: Runner, file: string): Promise<string | undefined> {
  const exists = await lstat(file).then(() => true, () => false);
  if (!exists) return undefined;
  const listed = await run("git", ["config", "--file", file, "--no-includes", "--name-only", "--list"], { env: safeGitEnv(), timeoutMs: 30_000 });
  if (listed.code !== 0) return `(unreadable: ${listed.stderr.trim().split("\n")[0] ?? ""})`;
  for (const key of listed.stdout.split("\n").map((k) => k.trim().toLowerCase())) {
    if (key !== "" && !ALLOWED_KEYS.some((re) => re.test(key))) return key;
  }
  return undefined;
}

/**
 * Why a Klyro clone's `.git` cannot be trusted for an unsandboxed git call,
 * or undefined. `.git` must be a real folder (not a link or a pointer file),
 * with no `commondir` (which would send git to another repo's config), no
 * `info/attributes` (which could name a filter for every file), and a
 * config of allowed keys only.
 */
export async function cloneProblem(run: Runner, repoDir: string): Promise<string | undefined> {
  const gitDir = join(repoDir, ".git");
  const info = await lstat(gitDir).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) return `${gitDir} is not a plain folder`;
  if (await lstat(join(gitDir, "commondir")).then(() => true, () => false)) return `${gitDir}/commondir points git at another repo`;
  const attributes = await readPlain(join(gitDir, "info", "attributes"));
  if (attributes !== undefined && attributes !== "") return `${gitDir}/info/attributes sets attributes, which Klyro does not set`;
  if ((await lstat(join(gitDir, "info", "attributes")).then((i) => !i.isFile(), () => false))) return `${gitDir}/info/attributes is not a plain file`;
  // Alternates make fetch and push read another repo's objects, and run core.alternateRefsCommand.
  for (const file of ["alternates", "http-alternates"]) {
    const text = await readPlain(join(gitDir, "objects", "info", file));
    const there = await lstat(join(gitDir, "objects", "info", file)).then(() => true, () => false);
    if (there && (text === undefined || text !== "")) return `${gitDir}/objects/info/${file} names other object stores, which Klyro does not set`;
  }
  for (const file of ["config", "config.worktree"]) {
    const key = await unexpectedConfig(run, join(gitDir, file));
    if (key !== undefined) return `${join(gitDir, file)} sets ${key}, which Klyro does not set`;
  }
  return undefined;
}

/** Reads a small text file, trimmed; undefined when it is missing or not a plain file. */
export async function readPlain(path: string): Promise<string | undefined> {
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined || !info.isFile()) return undefined;
  return (await readFile(path, "utf8").catch(() => undefined))?.trim();
}

/**
 * Checks a clone again right before a git call and returns the options that
 * call needs: the clone may have changed since the last check (another live
 * worker writes the same `.git`). Besides refusing an unexpected key, every
 * filter, diff or merge driver the repo's config (or the worktree's own
 * `config.worktree`, in `admin`) names at this moment is turned off on the
 * command line, so a driver added after this read and before git runs is
 * the only window left.
 */
export async function guardRepo(run: Runner, repoDir: string, admin?: string): Promise<{ problem: string } | { args: string[] }> {
  const problem = await cloneProblem(run, repoDir);
  if (problem !== undefined) return { problem };
  if (admin !== undefined) {
    const key = await unexpectedConfig(run, join(admin, "config.worktree"));
    if (key !== undefined) return { problem: `${join(admin, "config.worktree")} sets ${key}, which Klyro does not set` };
  }
  const args: string[] = [];
  const seen = new Set<string>();
  for (const file of [join(repoDir, ".git", "config"), ...(admin !== undefined ? [join(admin, "config.worktree")] : [])]) {
    if (!(await lstat(file).then(() => true, () => false))) continue;
    const listed = await run("git", ["config", "--file", file, "--no-includes", "--name-only", "--get-regexp", "^(filter|diff|merge)\\."], {
      env: safeGitEnv(),
      timeoutMs: 30_000,
    });
    for (const key of listed.stdout.split("\n").map((k) => k.trim())) {
      const match = /^(filter|diff|merge)\.(.+)\.[^.]+$/i.exec(key);
      const [, section = "", name = ""] = match ?? [];
      const id = `${section.toLowerCase()}.${name}`;
      if (match === null || seen.has(id)) continue;
      seen.add(id);
      args.push(...driverOff(section.toLowerCase(), name));
    }
  }
  return { args };
}

/** Command-line config that turns a named filter, diff or merge driver into one that runs nothing. */
export function driverOff(section: string, name: string): string[] {
  const keys =
    section === "filter" ? ["clean=", "smudge=", "process=", "required=false"] : section === "diff" ? ["textconv=", "command="] : ["driver="];
  return keys.flatMap((k) => ["-c", `${section}.${name}.${k}`]);
}

/** Why `trustWorktree` refuses a folder that Klyro's clone has no record of, such as a checkout of the owner's. */
export const NOT_A_WORKTREE = "it is not a worktree of Klyro's clone";

/** Where git keeps a linked worktree's own files in Klyro's clone, once its pointers check out. */
export interface TrustedWorktree {
  readonly admin: string;
  readonly branch?: string;
}

/**
 * A worktree's folder in Klyro's clone, found from the clone's side and
 * checked both ways; or why it cannot be trusted. Its own `.git` file, which
 * a sandboxed worker can rewrite, is only compared, never followed. Runs
 * git only to read config files, which starts no program.
 */
export async function trustWorktree(run: Runner, repoDir: string, path: string): Promise<TrustedWorktree | string> {
  const problem = await cloneProblem(run, repoDir);
  if (problem !== undefined) return `Klyro's clone cannot be trusted: ${problem}`;
  const commonDir = join(repoDir, ".git");
  const real = await realpath(path).catch(() => path);
  const pointers = new Set([join(path, ".git"), join(real, ".git")]);
  const admins: string[] = [];
  const ids = await readdir(join(commonDir, "worktrees"), { withFileTypes: true }).catch(() => []);
  for (const id of ids.filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    const admin = join(commonDir, "worktrees", id);
    const gitdir = await readPlain(join(admin, "gitdir"));
    if (gitdir !== undefined && pointers.has(gitdir)) admins.push(admin);
  }
  if (admins.length === 0) return NOT_A_WORKTREE;
  const [admin] = admins;
  if (admins.length > 1 || admin === undefined) return "git pointer altered: several worktree records name it";
  const realAdmin = await realpath(admin).catch(() => admin);
  const pointer = await readPlain(join(path, ".git"));
  if (pointer !== `gitdir: ${admin}` && pointer !== `gitdir: ${realAdmin}`) return "git pointer altered: its .git does not point at its record in Klyro's clone";
  const adminInfo = await lstat(admin).catch(() => undefined);
  const common = await readPlain(join(admin, "commondir"));
  const realCommon = await realpath(commonDir).catch(() => commonDir);
  const commonReal = common === undefined ? undefined : await realpath(resolve(admin, common)).catch(() => undefined);
  if (adminInfo?.isDirectory() !== true || commonReal !== realCommon) return "git pointer altered: its record does not point back at Klyro's clone";
  const key = await unexpectedConfig(run, join(admin, "config.worktree"));
  if (key !== undefined) return `its git config sets ${key}, which Klyro does not set`;
  const head = await readPlain(join(admin, "HEAD"));
  const branch = head?.startsWith("ref: refs/heads/") === true ? head.slice("ref: refs/heads/".length) : undefined;
  return { admin, ...(branch !== undefined ? { branch } : {}) };
}

/** A file that is missing, which git reads as an empty index, in a folder only root can write. */
const NO_INDEX = "/dev/klyro-no-index";

/** Runs git in one worktree of Klyro's clone; see `openWorktree`. */
export type WorktreeGit = (args: readonly string[], timeoutMs?: number) => Promise<RunResult>;

export interface OpenWorktree {
  /** The worktree's top folder. */
  readonly top: string;
  readonly git: WorktreeGit;
  /**
   * The environment for a program that starts `git log` itself (gitleaks): its
   * git gets the same git folder, config and limits as `git`, but an empty
   * index: git then sees no submodule on disk, and never starts git inside
   * one, whose config is the worker's. Ask for it right before each start,
   * since it checks the clone again.
   */
  readonly historyEnv: () => Promise<{ problem: string } | { env: NodeJS.ProcessEnv }>;
}

/**
 * Git for a command that runs outside the sandbox in a folder the caller
 * names (`--dir`). Returns a function that runs git there and the environment
 * for programs that start git, or the reason no git may run there.
 *
 * The folder must lie in a worktree of Klyro's clone `repoDir`; any other
 * checkout is refused, because a worker could write its git config while git
 * runs. What can name a program for these calls is then only what a worker
 * cannot write:
 * - the clone's config, attributes and hooks (`CLONE_PROTECTED` in sandbox.ts
 *   denies them to workers), checked again before every call;
 * - the owner's own git config, read from the owner's real home whatever HOME
 *   the caller set. Its filter, diff and merge drivers are turned off, since
 *   the worktree's `.gitattributes` could name one.
 *
 * Every call names the git folder and the worktree, so the worktree's `.git`
 * file is compared and never followed, and runs from the worktree's top with
 * no `GIT_*` variables and no fetch of missing objects. For the network, add
 * `SAFE_GIT_NETWORK` and `GH_CREDENTIALS` and pin the URL, as `klyro worker
 * fetch` does. A submodule's own config is the worker's: keep git out of it
 * (`--ignore-submodules=dirty` for status).
 */
export async function openWorktree(run: Runner, repoDir: string, dir: string): Promise<{ problem: string } | OpenWorktree> {
  const top = await checkoutTop(dir);
  if (top === undefined) return { problem: "it is not in a git worktree" };
  const trusted = await trustWorktree(run, repoDir, top);
  if (typeof trusted === "string") return { problem: trusted };
  const env = { ...ownerGitEnv(), GIT_NO_LAZY_FETCH: "1" };
  const guarded = async (options: readonly string[], args: readonly string[], timeoutMs = 30_000): Promise<RunResult> => {
    const guard = await guardRepo(run, repoDir, trusted.admin);
    if ("problem" in guard) return { code: 1, stdout: "", stderr: `Klyro's clone cannot be trusted: ${guard.problem}` };
    return run("git", [`--git-dir=${trusted.admin}`, `--work-tree=${top}`, ...SAFE_GIT_CONFIG, ...options, ...guard.args, ...args], { cwd: top, env, timeoutMs });
  };
  // Reading config starts no program; git exits 1 when no key matches, higher when it cannot read it.
  const listed = await guarded([], ["config", "--includes", "--null", "--name-only", "--get-regexp", "^(filter|diff|merge)\\."]);
  if (listed.code > 1) return { problem: `its git config cannot be read: ${listed.stderr.trim()}` };
  const named = new Map<string, string[]>();
  for (const key of listed.stdout.split("\0")) {
    const [, section = "", name = ""] = /^(filter|diff|merge)\.(.+)\.[^.]+$/is.exec(key) ?? [];
    if (name === "") continue;
    // `-c` ends the key at the first "=", so such a driver cannot be turned off.
    if (name.includes("=")) return { problem: `your git config names a ${section} driver "${name}", which Klyro cannot turn off` };
    named.set(`${section}.${name}`, driverOff(section, name));
  }
  const drivers = [...named.values()].flat();
  const git: WorktreeGit = (args, timeoutMs) => guarded(drivers, args, timeoutMs);
  const historyEnv = async () => {
    // Attributes come from the empty tree, so the worktree's `.gitattributes` names no driver and hides no file from a
    // `git log -p`. A git too old for GIT_ATTR_SOURCE ignores it; the drivers are off as well.
    const tree = await git(["hash-object", "-t", "tree", "--no-filters", "/dev/null"]);
    if (tree.code !== 0) return { problem: tree.stderr.trim() };
    const guard = await guardRepo(run, repoDir, trusted.admin);
    if ("problem" in guard) return { problem: `Klyro's clone cannot be trusted: ${guard.problem}` };
    // That older git runs a textconv even when it is empty, and then fails: `cat` leaves the text as it is.
    const off = [...drivers, ...guard.args].map((o) => (o.endsWith(".textconv=") ? `${o}cat` : o));
    const config = configEnv([...SAFE_GIT_CONFIG, ...SAFE_GIT_NETWORK, ...off]);
    return { env: { ...env, ...config, GIT_DIR: trusted.admin, GIT_WORK_TREE: top, GIT_INDEX_FILE: NO_INDEX, GIT_ATTR_SOURCE: tree.stdout.trim() } };
  };
  return { top, git, historyEnv };
}

/** The environment for a program that needs no git but may start it: that git finds no repo, whatever folder it runs in. */
export function noRepoEnv(): NodeJS.ProcessEnv {
  return { ...ownerGitEnv(), GIT_DIR: "/dev/null" };
}

/** `-c key=value` options as the variables git reads the same config from, with the same precedence. */
function configEnv(options: readonly string[]): Record<string, string> {
  const pairs = options.filter((o) => o !== "-c");
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach((pair, i) => {
    const at = pair.indexOf("=");
    env[`GIT_CONFIG_KEY_${i}`] = pair.slice(0, at);
    env[`GIT_CONFIG_VALUE_${i}`] = pair.slice(at + 1);
  });
  return env;
}

/** The nearest folder from `dir` up that holds a `.git`, as git would find it. */
export async function checkoutTop(dir: string): Promise<string | undefined> {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (await lstat(join(at, ".git")).then(() => true, () => false)) return at;
    if (dirname(at) === at) return undefined;
  }
}
