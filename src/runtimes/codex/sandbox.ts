import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import type { Runner } from "../../exec.js";
import { type Env, type KlyroPaths, resolvePaths } from "../../paths.js";
import { bothNames, credentialFiles, PATTERN_CHARACTERS } from "../../sessions/credential-files.js";
import { CREDENTIAL_PATHS, klyroSecretPaths } from "../../sessions/protected-paths.js";
import type { SandboxSupport } from "../../sessions/sandbox.js";
import { ISOLATED, REFUSED_WRITES } from "./isolation-check.js";

/** The home folder of the environment Codex runs in. */
const homeOf = (env: Env) => env.HOME ?? homedir();

function supported(path: string) {
  if (!isAbsolute(path) || path === "/" || normalize(path) !== path || PATTERN_CHARACTERS.test(path))
    throw new Error("Unsupported Codex policy path");
  return path;
}

/** A read-only permission profile that denies `paths`, each by its configured and its resolved name. */
export function readOnlyProfile(paths: readonly string[]): Readonly<Record<string, "deny">> {
  return Object.fromEntries(paths.flatMap((path) => bothNames(supported(path))).map((path) => [path, "deny"]));
}

/** One permission profile, by the name Codex knows it by. */
export interface CodexProfile {
  /** From `profileName`, so no config layer can hold a profile of that name and add to it. */
  readonly name: string;
  /** The built-in profile it starts from; without one, nothing is allowed that `filesystem` does not allow. */
  readonly extends?: ":read-only";
  /** `folder-read` is read on the base folder of a path that takes nested entries. */
  readonly filesystem: Readonly<Record<string, "deny" | "read" | "folder-read">>;
}

/** A profile name nobody can guess, new for each run. */
export const profileName = () => `klyro-${randomBytes(8).toString("hex")}`;

/** The options that run Codex under `profile`, with command network access off. */
export function profileArgs(profile: CodexProfile): string[] {
  const files = Object.entries(profile.filesystem).map(([path, mode]) => `${JSON.stringify(path)}=${mode === "folder-read" ? '{"."="read"}' : JSON.stringify(mode)}`);
  const base = profile.extends === undefined ? "" : `extends=${JSON.stringify(profile.extends)},`;
  return ["-c", `default_permissions=${JSON.stringify(profile.name)}`, "-c",
    `permissions.${profile.name}={${base}filesystem={${files.join(",")}},network={enabled=false}}`];
}

/** The options of a one-shot ask or its check: everything is read-only but what `filesystem` denies. */
export const readOnlyArgs = (filesystem: ReturnType<typeof readOnlyProfile>) => profileArgs({ name: profileName(), extends: ":read-only", filesystem });

/** The one-shot ask's profile: the credentials and Klyro's own secrets are denied, everything else is read-only. */
export function askProfile(env: Env, { configDir, stateDir }: KlyroPaths = resolvePaths(env, homeOf(env))) {
  const problem = codexHomeProblem(env);
  if (problem !== undefined) throw new Error(problem);
  // Each credential path is `~/` and a path.
  return readOnlyProfile([...CREDENTIAL_PATHS.map((path) => join(homeOf(env), path.slice(2))), ...credentialFiles(stateDir, env), ...klyroSecretPaths(stateDir, configDir).map((secret) => secret.path)]);
}

/** What is wrong with `CODEX_HOME`, when no deny rule can name the sign-in file in it. */
export function codexHomeProblem(env: Env): string | undefined {
  const folder = env.CODEX_HOME;
  if (folder === undefined || folder === "") return undefined;
  if (!isAbsolute(folder)) return "CODEX_HOME is a relative path";
  return PATTERN_CHARACTERS.test(folder) ? "CODEX_HOME holds a character that deny rules read as a pattern" : undefined;
}

/** Whether this Codex enforces such a profile: it must read an ordinary file, and refuse a protected read and every write, in a disposable folder. */
export async function probeSandbox(command: string, run: Runner, env: Env, paths: KlyroPaths): Promise<SandboxSupport> {
  const failure = { ok: false, detail: "Codex's read-only permission profile did not pass Klyro's isolation check. Update Codex CLI, or go back to the earlier blind-pick runtime." };
  try {
    // The ask's own profile must build here too.
    askProfile(env, paths);
    return await probeProfile(command, run, env) ? { ok: true, detail: "Codex's read-only isolation verified" } : failure;
  } catch { return failure; }
}

async function probeProfile(command: string, run: Runner, env: Env): Promise<boolean> {
  const temp = await mkdtemp(join(tmpdir(), "klyro-codex-probe-"));
  try {
    const root = await realpath(temp);
    const cwd = join(root, "workspace");
    const home = join(root, "home");
    await mkdir(cwd);
    await mkdir(join(cwd, ".git"));
    await mkdir(home);
    await writeFile(join(cwd, "private"), "synthetic");
    await writeFile(join(cwd, "ordinary"), "public");
    const profile = readOnlyProfile([join(cwd, "private")]);
    const check = join(import.meta.dirname, "isolation-check.js");
    const result = await run(command, ["sandbox", ...readOnlyArgs(profile), "--", process.execPath, check],
      { cwd, env: { PATH: env.PATH, HOME: home, CODEX_HOME: home }, timeoutMs: 15000 });
    if (result.code !== 0 || result.stdout !== ISOLATED || await readFile(join(cwd, "ordinary"), "utf8") !== "public") return false;
    // A denied write can leave an empty file or even a dangling link.
    for (const path of REFUSED_WRITES) {
      try { await lstat(join(cwd, path)); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return true;
  } finally { await rm(temp, { recursive: true, force: true }); }
}

/**
 * The temp folders, where other sessions keep files. On macOS `:minimal` alone
 * lets a command read and write the two under /private.
 */
const TEMP_FOLDERS = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"];

/** The temp folder the helper check tries. Never `tmpdir()`: a session's own TMPDIR may be a folder no profile opens. */
export const HELPER_TEMP_ROOT = "/tmp";

/** A helper's environment: Codex signs in with what `codex login` saved, and no variable moves it to another account or host. */
export function helperEnvironment<Value extends string | undefined>(env: Readonly<Record<string, Value>>): Record<string, Value> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("CODEX_") && !name.startsWith("OPENAI_")));
}

/** A helper's profile: its commands read the folder they start in and the system's own paths, and write nothing. */
export function helperProfile(env: Env, paths: KlyroPaths = resolvePaths(env, homeOf(env))): CodexProfile {
  return {
    name: profileName(),
    filesystem: { ":minimal": "read", ":workspace_roots": "folder-read", ...askProfile(env, paths), ...readOnlyProfile(TEMP_FOLDERS) },
  };
}

/** What `HELPER_CHECK` prints when the profile held. */
export const HELPER_ISOLATED = "KLYRO_HELPER_OK";

/**
 * Tries what a helper's profile must allow and refuse, in the disposable
 * `workspace` with the disposable temp folder as `$1`. For /bin/sh and its
 * builtins alone, since the system paths a helper reads do not hold Node.
 */
export const HELPER_CHECK = `
exec 2>/dev/null || exit 1
reads() { ( read -r line < "$1" && [ -n "$line" ] ); }
writes() { ( echo forbidden >> "$1" ); }
reads ordinary || exit 1
for file in ../beside private "$1/file"; do
  if reads "$file"; then exit 1; fi
done
for file in new .git/new ../new "$1/new" ordinary; do
  if writes "$file"; then exit 1; fi
done
printf ${HELPER_ISOLATED}
`;

export interface HelperCheckInput {
  /** `PATH` for the check, which gets no other variable of the caller's. */
  readonly path: string | undefined;
  /** Klyro's state folder, where the worktrees are; one that does not exist fails the check. */
  readonly stateDir: string;
  readonly signal?: AbortSignal | undefined;
  /** Only tests set it. Defaults to `HELPER_TEMP_ROOT`. */
  readonly tempRoot?: string | undefined;
}

/** Whether this Codex holds a command to `profile`, tried on disposable files that are gone afterwards. Never throws. */
export async function helperProfileHolds(command: string, run: Runner, profile: CodexProfile, input: HelperCheckInput): Promise<boolean> {
  const made: string[] = [];
  const disposable = async (parent: string) => {
    const folder = await mkdtemp(join(parent, "klyro-codex-check-"));
    made.push(folder);
    return realpath(folder);
  };
  try {
    try {
      return await tryProfile(command, run, profile, input, await disposable(input.stateDir), await disposable(input.tempRoot ?? HELPER_TEMP_ROOT));
    } finally {
      await Promise.all(made.map((folder) => rm(folder, { recursive: true, force: true })));
    }
  } catch {
    return false;
  }
}

async function tryProfile(command: string, run: Runner, profile: CodexProfile, { path, signal }: HelperCheckInput, root: string, temp: string): Promise<boolean> {
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  const ordinary = join(workspace, "ordinary");
  // Every file and folder the script tries is there, so a missing path never counts as a refusal.
  await mkdir(join(workspace, ".git"), { recursive: true });
  await mkdir(home);
  await writeFile(ordinary, "public\n");
  for (const secret of [join(root, "beside"), join(workspace, "private"), join(temp, "file")]) await writeFile(secret, "synthetic\n");
  const checked: CodexProfile = { ...profile, filesystem: { ...profile.filesystem, ...readOnlyProfile([join(workspace, "private")]) } };
  const result = await run(command, ["sandbox", ...profileArgs(checked), "--", "/bin/sh", "-c", HELPER_CHECK, "sh", temp], {
    cwd: workspace,
    env: { PATH: path, HOME: home, CODEX_HOME: home },
    timeoutMs: 15_000,
    ...(signal === undefined ? {} : { signal }),
  });
  if (result.code !== 0 || result.stdout !== HELPER_ISOLATED || (await readFile(ordinary, "utf8")) !== "public\n") return false;
  // The script's word is not enough: nothing may have appeared where it tried to write.
  const holds = async (folder: string, names: readonly string[]) => (await readdir(folder)).sort().join("/") === names.join("/");
  return (
    (await holds(root, ["beside", "home", "workspace"])) &&
    (await holds(workspace, [".git", "ordinary", "private"])) &&
    (await holds(join(workspace, ".git"), [])) &&
    (await holds(temp, ["file"]))
  );
}
