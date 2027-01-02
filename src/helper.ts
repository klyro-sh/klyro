import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { withoutFrontmatter } from "./agent-frontmatter.js";
import type { KlyroConfig } from "./config.js";
import type { Runner } from "./exec.js";
import { type Env, resolvePaths } from "./paths.js";
import { isInside, isReallyInside } from "./paths-inside.js";
import { Refusal } from "./refusal.js";
import { additionsBlock, agentOverrides, type AgentFile, readAgents } from "./roles.js";
import { DEFAULT_TEMP_ROOTS, safeCommand, safePath, sessionWritableRoots } from "./runtime-command.js";
import { boundRuntime, helperRuntime, missingHelperCapabilities } from "./runtimes/catalog.js";
import { buildHelperPlugin, HELPER_PLUGIN_PREFIX, rolePluginRoot } from "./runtimes/claude-code/plugin.js";
import { type AskResult, INHERITED_ENV_PREFIXES, type KnownRuntime, resolveRuntime, type RuntimeDeps } from "./runtimes/index.js";
import type { SecretStore } from "./secret-store/store.js";
import { GITHUB_TOKEN_VARIABLES } from "./secrets.js";
import { SAFE_NAME } from "./sessions/activity.js";
import type { SessionRecord } from "./sessions/registry.js";
import { settingsFile } from "./sessions/sandbox.js";

/**
 * Running a helper agent as its own process (SPEC "Helper agents on another
 * runtime"), behind `klyro helper`. The caller is a session, so nothing it
 * sets is trusted: its role, folder and settings file come from Klyro's
 * registry, and every check here runs before any process starts.
 */

/** The most bytes a helper's prompt may hold, in UTF-8. */
export const MAX_HELPER_PROMPT_BYTES = 100_000;
const HELPER_TIMEOUT_MS = 30 * 60_000;
/** The tools of a read-only helper; one that names any other stays in its session. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["Read", "Grep", "Glob"]);

export interface HelperDeps {
  readonly run: Runner;
  readonly config: KlyroConfig;
  /** The caller's environment. */
  readonly env: Env;
  /** The real home folder, never the caller's `HOME`. */
  readonly home: string;
  readonly stateDir: string;
  readonly configDir: string;
  /** The shipped plugin, for the helper's file. */
  readonly pluginDir: string;
  /** The CLI and the Node that the `guard-helper` hook runs. */
  readonly bin: string;
  readonly node: string;
  /** The folder the caller is in. */
  readonly cwd: () => string;
  readonly sessions: { get(name: string): Promise<SessionRecord | undefined> };
  readonly signal: AbortSignal;
  /** The clock a runtime times its run with. */
  readonly clock: NonNullable<RuntimeDeps["clock"]>;
  /** The owner's secrets, for a runtime that calls its provider with the owner's key. The session never gets a value. */
  readonly secrets: Pick<SecretStore, "list" | "read">;
  /** Reads a model server on this machine; the global `fetch` when left out. */
  readonly localFetch?: typeof fetch | undefined;
  /** The temp folders a session can write; only tests set it. Defaults to `DEFAULT_TEMP_ROOTS`. */
  readonly tempRoots?: readonly string[];
  /** Defaults to `resolveRuntime`. */
  readonly resolve?: (config: KlyroConfig, id: string, deps: Pick<RuntimeDeps, "clock" | "request" | "stateDir" | "secrets" | "home">) => KnownRuntime;
  /** Defaults to `buildHelperPlugin`. */
  readonly buildPlugin?: () => Promise<string>;
}

export interface HelperRequest {
  /** The runtime id it runs on. */
  readonly runtime: string;
  readonly prompt: string;
  /** The helper's own file and tools, checked once by `readOnlyHelper`. */
  readonly helper: ReadOnlyHelper;
  /** The calling session, checked once by `callingSession`. */
  readonly session: CallingSession;
}

/** A helper agent Klyro ships whose tools only read. */
export interface ReadOnlyHelper {
  readonly agent: AgentFile;
  readonly tools: readonly string[];
}

/** The calling session, as Klyro's registry knows it, with its settings file's real path. */
export interface CallingSession {
  readonly record: SessionRecord;
  readonly settingsFile: string;
}

/**
 * Klyro's state and config folders, when the caller's environment names the
 * default ones under the real `home`; otherwise a refusal that names the
 * variable. A caller could else point the command at a forged registry.
 * `caller` is the command that asks, for the refusals.
 */
export function helperPaths(env: Env, home: string, caller = "this command"): { readonly stateDir: string; readonly configDir: string } {
  const refuse = (name: string, expected: string) => new Refusal(`${name} must be ${expected} for ${caller}, which trusts only Klyro's default folders`);
  if (env.HOME === undefined || resolve(env.HOME) !== resolve(home)) throw refuse("HOME", resolve(home));
  const stateDir = join(resolve(home), ".local", "state", "klyro");
  const configDir = join(resolve(home), ".config", "klyro");
  // resolvePaths ignores a relative or empty value, so the variable that decided is the first absolute one.
  const paths = resolvePaths(env, home);
  if (resolve(paths.stateDir) !== stateDir) throw env.KLYRO_STATE_DIR?.startsWith("/") ? refuse("KLYRO_STATE_DIR", stateDir) : refuse("XDG_STATE_HOME", dirname(stateDir));
  if (resolve(paths.configDir) !== configDir) throw env.KLYRO_CONFIG_DIR?.startsWith("/") ? refuse("KLYRO_CONFIG_DIR", configDir) : refuse("XDG_CONFIG_HOME", dirname(configDir));
  return { stateDir, configDir };
}

/** Refuses unless the folders the caller works with are the ones `helperPaths` trusts. */
export function requireDefaultFolders(deps: Pick<HelperDeps, "env" | "home" | "stateDir" | "configDir">, caller: string): void {
  const trusted = helperPaths(deps.env, deps.home, caller);
  if (resolve(deps.stateDir) !== trusted.stateDir) throw new Refusal(`Klyro's state folder is ${deps.stateDir}, not ${trusted.stateDir}`);
  if (resolve(deps.configDir) !== trusted.configDir) throw new Refusal(`Klyro's config folder is ${deps.configDir}, not ${trusted.configDir}`);
}

/** The session that calls, checked in Klyro's registry; `name` is what it runs and `use` what only a session can do with it, for the refusals. */
export async function callingSession(deps: Pick<HelperDeps, "env" | "sessions" | "stateDir" | "cwd">, name: string, use = "run a helper"): Promise<CallingSession> {
  const refuse = (reason: string) => new Refusal(`${name} did not run: ${reason}`);
  const session = deps.env.KLYRO_SESSION;
  if (session === undefined || session === "") throw refuse(`KLYRO_SESSION is not set; only a Klyro session can ${use}`);
  if (!SAFE_NAME.test(session)) throw refuse(`KLYRO_SESSION is not a session name: ${session}`);
  const record = await deps.sessions.get(session);
  if (record === undefined) throw refuse(`KLYRO_SESSION names ${session}, which is not a session Klyro started`);
  const settings = await realOrUndefined(settingsFile(deps.stateDir, record.name));
  if (settings === undefined || !(await isFile(settings))) throw refuse(`the session ${session} has no settings file`);
  const sessionsDir = await realOrUndefined(join(deps.stateDir, "sessions"));
  if (sessionsDir === undefined || !isInside(sessionsDir, settings)) throw refuse(`the settings file of the session ${session} is outside Klyro's sessions folder`);
  if (!(await isReallyInside(record.cwd, deps.cwd()))) throw refuse(`this command does not run in the folder of the session ${session} (${record.cwd})`);
  return { record, settingsFile: settings };
}

/** The helper `name`, refused when Klyro ships no such agent or its tools do more than read. */
export async function readOnlyHelper(deps: Pick<HelperDeps, "pluginDir">, name: string): Promise<ReadOnlyHelper> {
  const refuse = (reason: string) => new Refusal(`${name} did not run: ${reason}`);
  const agent = (await readAgents(deps.pluginDir)).find((a) => a.name === name);
  if (agent === undefined) throw refuse("it is not a helper agent Klyro ships");
  const tools = readOnlyTools(agent);
  if (typeof tools === "string") throw refuse(tools);
  return { agent, tools };
}

/**
 * Runs one read-only helper to its reply, on the runtime asked for and on no
 * other. It throws only with nothing started: a refusal when a check fails, or
 * the error that kept it from preparing the run. Whatever goes wrong from the
 * runtime's start on is the result's `error`.
 */
export async function runHelperAgent(deps: HelperDeps, request: HelperRequest): Promise<AskResult> {
  const { prompt, helper: { agent, tools }, session: { record, settingsFile: settings } } = request;
  const name = agent.name;
  const refuse = (reason: string) => new Refusal(`${name} did not run: ${reason}`);
  // A worker cannot send its folder's text to a provider the owner did not choose for this helper.
  const own = helperRuntime(deps.config, name, record.role);
  if (record.role === "worker" && request.runtime !== own) throw refuse(`a worker's helper runs only on ${own}`);
  let runtime: KnownRuntime;
  try {
    runtime = (deps.resolve ?? resolveRuntime)(deps.config, request.runtime, { clock: deps.clock, request: deps.localFetch, stateDir: deps.stateDir, secrets: deps.secrets, home: deps.home });
  } catch (error) {
    throw refuse(`the runtime ${request.runtime} is not configured (${(error as Error).message})`);
  }
  // A worker's helper is held to the worker's level, whatever sessions.sandbox says.
  const missing = [...(runtime.runHelper === undefined ? ["runHelper"] : []), ...missingHelperCapabilities(runtime.capabilities, record.role)];
  if (runtime.runHelper === undefined || missing.length > 0) throw refuse(`the runtime ${request.runtime} lacks ${missing.join(", ")}`);
  // Such a runtime may be there for the blind pick alone, so it reads code only where the owner bound the helper to it,
  // or put the session's role on it and bound the helper nowhere: what `own` says.
  if (runtime.capabilities.has("helper-confinement") && request.runtime !== own) {
    throw refuse(`the runtime ${request.runtime} runs only a helper that is bound to it, or an unbound one of a session whose role runs on it; the owner can set sessions.agentRuntimes.${name}`);
  }
  for (const [what, path] of [["Klyro's CLI", deps.bin], ["Node", deps.node]] as const) {
    if (!(await isFile(path))) throw refuse(`${what} is not at ${path}, so its read guard could not start`);
  }
  if (prompt.trim() === "") throw refuse("the prompt is empty");
  if (Buffer.byteLength(prompt, "utf8") > MAX_HELPER_PROMPT_BYTES) throw refuse(`the prompt is over ${MAX_HELPER_PROMPT_BYTES} bytes`);

  const override = (await agentOverrides(deps.config, deps.configDir, [agent])).get(name);
  // The shipped file's model only where the runtime lists it, since that name may mean nothing there. The owner's always,
  // but for an unbound helper on a runtime without helper agents: the config checked that name for other runtimes.
  const listed = (model: string | undefined) => (model !== undefined && runtime.catalog.models.includes(model) ? model : null);
  const checkedElsewhere = boundRuntime(deps.config.sessions, name) === null && !runtime.capabilities.has("helper-agents");
  const model = (checkedElsewhere ? listed(override?.model) : override?.model) ?? listed(agent.model);
  const text = withoutFrontmatter(agent.text).trim();
  const start = await commandToStart(deps, record, runtime, refuse);
  const helperPluginDir = await helperPlugin(deps, refuse);
  // The last await before the start: a signal that came during the checks starts nothing.
  deps.signal.throwIfAborted();
  const input = {
    command: start.file,
    system: override?.additions !== undefined ? `${text}\n\n${additionsBlock(name, override.additions)}` : text,
    prompt,
    model,
    tools,
    settingsFile: settings,
    pluginDir: helperPluginDir,
    cwd: record.cwd,
    env: helperEnv(deps, record, start.path),
    timeoutMs: HELPER_TIMEOUT_MS,
    signal: deps.signal,
  };
  try {
    return await runtime.runHelper(deps.run, input);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The folders the session can write, and the caller's `PATH` without them: where a program it asks for may be looked up. */
export async function programFolders(
  deps: Pick<HelperDeps, "config" | "env" | "home" | "stateDir" | "tempRoots">,
  record: Pick<SessionRecord, "cwd">,
): Promise<{ readonly roots: readonly string[]; readonly path: string }> {
  const roots = await sessionWritableRoots({
    cwd: record.cwd,
    stateDir: deps.stateDir,
    home: deps.home,
    tempRoots: deps.tempRoots ?? DEFAULT_TEMP_ROOTS,
    writable: deps.config.sessions.sandbox.writable,
  });
  return { roots, path: await safePath(deps.env.PATH, roots) };
}

/** The runtime's program and the `PATH` it gets, neither of them in a folder a session can write. */
async function commandToStart(deps: HelperDeps, record: SessionRecord, runtime: KnownRuntime, refuse: (reason: string) => Refusal): Promise<{ readonly file: string; readonly path: string }> {
  const { roots, path } = await programFolders(deps, record);
  // An empty PATH means the current folder to some programs, and that is the session's own. Named with the
  // command's own problem, so the owner fixes both at once.
  const noPath = path === "" ? ["PATH names no folder outside the ones a session can write; add one"] : [];
  const found = await safeCommand(runtime.command, path, roots, runtime.id);
  if ("reason" in found) throw refuse([found.reason, ...noPath].join(". Also, "));
  if (noPath[0] !== undefined) throw refuse(noPath[0]);
  return { file: found.file, path };
}

/** The helper's tools, or why it may not run as its own process. */
function readOnlyTools(agent: AgentFile): readonly string[] | string {
  if (agent.tools === undefined) return "its file names no tools";
  const tools = agent.tools.split(",").map((t) => t.trim());
  if (tools.includes("")) return `its tools line has an empty name: ${agent.tools}`;
  const other = tools.filter((t) => !READ_ONLY_TOOLS.has(t));
  return other.length > 0 ? `only a helper with Read, Grep and Glob runs as its own process, and it has ${other.join(", ")}` : tools;
}

/** The real path of the helper plugin, which must be one Klyro generated. */
async function helperPlugin(deps: HelperDeps, refuse: (reason: string) => Refusal): Promise<string> {
  const { stateDir, bin, node } = deps;
  const built = await (deps.buildPlugin ?? (() => buildHelperPlugin({ stateDir, bin, node })))();
  const dir = await realOrUndefined(built);
  const root = await realOrUndefined(rolePluginRoot(stateDir));
  if (dir === undefined || root === undefined || dirname(dir) !== root || !basename(dir).startsWith(HELPER_PLUGIN_PREFIX) || !(await stat(dir)).isDirectory()) {
    throw refuse(`the helper plugin ${built} is not a generated folder in ${rolePluginRoot(stateDir)}`);
  }
  return dir;
}

/**
 * Variables that would change the helper, its hook or where they read Klyro's
 * state; each one Klyro needs is set again. The hook starts through a shell,
 * so the ones that make a shell run a file or a function first, or read a
 * command another way, go too. So do the ones that load code into Node or Bun,
 * git's own, which can name a program or a repository, and ripgrep's config
 * file, which can name a program that Grep would run on each file. The owner's
 * GitHub token goes as well: a session started before Klyro dropped it may
 * still hold one, and no helper needs it.
 */
const DROPPED: ReadonlySet<string> = new Set([
  "COMPOSE_PROJECT_NAME", "TMPDIR", "NODE_OPTIONS", "NODE_PATH", "XDG_STATE_HOME", "XDG_CONFIG_HOME",
  "BASH_ENV", "ENV", "ZDOTDIR", "SHELLOPTS", "BASHOPTS", "CDPATH", "IFS", "RIPGREP_CONFIG_PATH",
  ...GITHUB_TOKEN_VARIABLES,
]);
const DROPPED_PREFIXES: readonly string[] = [...INHERITED_ENV_PREFIXES, "KLYRO_", "LD_", "DYLD_", "BASH_FUNC_", "GIT_", "BUN_"];

/** A helper's environment. As noRepoEnv does: git finds no repository, so it never reads the worktree's config, which can name a program. */
function helperEnv(deps: HelperDeps, record: SessionRecord, path: string): Record<string, string> {
  return { ...sessionProgramEnv(deps, record, path), GIT_DIR: "/dev/null" };
}

/**
 * The environment of a program Klyro starts for a session outside its sandbox:
 * the caller's without what could steer the program, the filtered `path`, and
 * the session's own variables from its record.
 */
export function sessionProgramEnv(deps: Pick<HelperDeps, "env" | "home" | "node" | "stateDir" | "configDir">, record: SessionRecord, path: string): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(deps.env)) {
    if (value !== undefined && !DROPPED.has(key) && !DROPPED_PREFIXES.some((prefix) => key.startsWith(prefix))) kept[key] = value;
  }
  return {
    ...kept,
    PATH: path,
    HOME: deps.home,
    KLYRO_SESSION: record.name,
    KLYRO_ROLE: record.role,
    KLYRO_REF: record.ref,
    KLYRO_ROOT: record.cwd,
    ...(record.track !== undefined ? { KLYRO_TRACK: record.track } : {}),
    KLYRO_NODE: deps.node,
    KLYRO_STATE_DIR: deps.stateDir,
    KLYRO_CONFIG_DIR: deps.configDir,
  };
}

async function realOrUndefined(path: string): Promise<string | undefined> {
  return realpath(path).catch(() => undefined);
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isFile(), () => false);
}
