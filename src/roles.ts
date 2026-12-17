import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_MODELS, type KlyroConfig } from "./config.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "./fsutil.js";
import { configRuntimeOf, helperAgentChoices, runtimeChoices, sessionRoleRuntime } from "./runtimes/catalog.js";
import { RoleError } from "./role-error.js";
import { resolveRuntime, roleRuntime } from "./runtimes/index.js";
import { frontmatter } from "./runtimes/claude-code/plugin.js";
import { additionsBlock, effectivePrompt, type RoleView, type RolesView } from "./web/shared.js";

export { additionsBlock, effectivePrompt };

/**
 * Per-role settings and the owner's prompt additions (SPEC "Roles").
 *
 * Roles are the three sessions Klyro starts (manager, worker, triage) and the
 * helper agents shipped in `plugin/agents/`. The shipped prompts stay in the
 * repo and are never changed here: an install changes only by pulling merged
 * PRs. The owner's additions live in `<config>/prompts/<role>.md` and reach a
 * session as `--append-system-prompt` text, and a helper agent through the
 * runtime's delivery (`agentOverrides`; for Claude Code, a generated copy of
 * the plugin, src/runtimes/claude-code/plugin.ts).
 */

export const SESSION_ROLES = ["manager", "worker", "triage"] as const;
export type SessionRole = (typeof SESSION_ROLES)[number];
/** The worker variant for a `size: small` brief: a model and an effort only, and the worker's prompt. */
export const SMALL_WORKER = "worker.small";
export type AgentModel = (typeof AGENT_MODELS)[number];
export { AGENT_MODELS };

/** The most characters an owner's additions may hold. */
export const MAX_ADDITIONS = 4_000;

export { RoleError };

export function isSessionRole(role: string): role is SessionRole {
  return (SESSION_ROLES as readonly string[]).includes(role);
}

export interface AgentFile {
  readonly name: string;
  /** Its file name in `agents/`. */
  readonly file: string;
  /** The frontmatter's model, when it names one. */
  readonly model?: string;
  readonly tools?: string;
  readonly text: string;
}

/** The helper agents the plugin ships, by name. */
export async function readAgents(pluginDir: string): Promise<AgentFile[]> {
  const dir = join(pluginDir, "agents");
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  const agents: AgentFile[] = [];
  for (const file of files) {
    const text = await readFile(join(dir, file), "utf8");
    const front = frontmatter(text);
    const name = /^name:\s*(\S+)\s*$/m.exec(front ?? "")?.[1] ?? file.replace(/\.md$/, "");
    const model = /^model:\s*(\S+)\s*$/m.exec(front ?? "")?.[1];
    const tools = /^tools:\s*(.+?)\s*$/m.exec(front ?? "")?.[1];
    agents.push({ name, file, text, ...(model !== undefined ? { model } : {}), ...(tools !== undefined ? { tools } : {}) });
  }
  return agents;
}

/** Every role the owner can tune: the sessions, then the helper agents. */
export async function roleNames(pluginDir: string): Promise<string[]> {
  return [...SESSION_ROLES, ...(await readAgents(pluginDir)).map((a) => a.name)];
}

/** Refuses a name that is not a session role or a shipped helper agent, so it never reaches a path. */
export async function checkRole(pluginDir: string, role: string): Promise<void> {
  if (role === SMALL_WORKER) throw new RoleError(`${SMALL_WORKER} uses the worker's prompt; use worker`);
  const names = await roleNames(pluginDir);
  if (!names.includes(role)) throw new RoleError(`"${role}" is not a role; roles are ${names.join(", ")}`);
}

/** `<config>/prompts`: each role's additions. */
export function promptsDir(configDir: string): string {
  return join(configDir, "prompts");
}

export function additionsFile(configDir: string, role: string): string {
  return join(promptsDir(configDir), `${role}.md`);
}

/** The owner's additions for one role; "" when there are none. */
export async function readAdditions(configDir: string, role: string): Promise<string> {
  try {
    return (await readFile(additionsFile(configDir, role), "utf8")).trim();
  } catch (error) {
    if (isNotFound(error)) return "";
    throw error;
  }
}

/**
 * Checks an owner's additions and returns them as stored: line endings made
 * plain, trimmed. Control characters (other than newline and tab) and the
 * Unicode direction overrides that can hide text are refused, not stripped,
 * so what the owner saw is what is stored.
 */
export function checkAdditions(text: string): string {
  const normal = text.replace(/\r\n?/g, "\n").trim();
  if (normal.length > MAX_ADDITIONS) throw new RoleError(`additions hold at most ${MAX_ADDITIONS} characters; these hold ${normal.length}`);
  const control = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.exec(normal);
  if (control !== null) {
    const code = control[0].codePointAt(0)?.toString(16).padStart(4, "0") ?? "";
    throw new RoleError(`additions may not hold control or hidden characters (U+${code.toUpperCase()})`);
  }
  return normal;
}

/** Characters added and removed between two texts, from their common start and end. */
export function changeSize(before: string, after: string): { added: number; removed: number } {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  return { added: after.length - start - end, removed: before.length - start - end };
}

/**
 * What Klyro ships for a role: for a session, the shared rules, the
 * `appendix` of its runtime (`delivery.rulesAppendix`, a file under
 * `plugin/rules/`) and its skill; for a helper, the agent file, and
 * `appendix` is null.
 */
export async function shippedPrompt(pluginDir: string, role: string, appendix: string | null): Promise<string> {
  if (isSessionRole(role)) {
    const rules = await readFile(join(pluginDir, "rules", "KLYRO-RULES.md"), "utf8");
    const extra = appendix === null ? "" : await readFile(join(pluginDir, "rules", appendix), "utf8");
    const skill = await readFile(join(pluginDir, "skills", role, "SKILL.md"), "utf8").catch(() => "");
    return [[rules.trim(), extra.trim()].filter((t) => t !== "").join("\n\n"), skill.trim()].filter((t) => t !== "").join("\n\n---\n\n");
  }
  const agent = (await readAgents(pluginDir)).find((a) => a.name === role);
  if (agent === undefined) throw new RoleError(`"${role}" is not a role`);
  return agent.text.trim();
}

/**
 * The model and effort a session role starts with; the triage falls back to
 * the manager's for these two only. A worker with `size: "small"` uses
 * `sessions.worker.small`'s, each falling back on the worker's own.
 */
export function sessionParams(config: KlyroConfig, role: SessionRole, size?: "small"): { model: string | null; effort: string | null } {
  const own = config.sessions[role];
  if (role === "worker" && size === "small") {
    const { small } = config.sessions.worker;
    return { model: small.model ?? own.model, effort: small.effort ?? own.effort };
  }
  if (role !== "triage") return { model: own.model, effort: own.effort };
  return { model: own.model ?? config.sessions.manager.model, effort: own.effort ?? config.sessions.manager.effort };
}

/** What one agent changes in the generated plugin. */
export interface AgentOverride {
  /** A model the config's schema and catalog check passed (src/config.ts, src/runtimes/catalog.ts): no newline, no frontmatter. */
  readonly model?: string;
  readonly additions?: string;
}

/**
 * Each helper agent's change: its model from `sessions.agents` and the
 * owner's additions, for the agents that have one. The runtime's delivery
 * builds what a session loads from it (src/runtimes/*); klyro-sh/klyro#270
 * routes each agent to its own runtime through this map.
 */
export async function agentOverrides(config: KlyroConfig, configDir: string, agents: readonly AgentFile[]): Promise<Map<string, AgentOverride>> {
  const overrides = new Map<string, AgentOverride>();
  for (const agent of agents) {
    const model = config.sessions.agents[agent.name];
    const additions = checkStored(agent.name, await readAdditions(configDir, agent.name));
    if (model === undefined && additions === "") continue;
    overrides.set(agent.name, { ...(model !== undefined ? { model } : {}), ...(additions !== "" ? { additions } : {}) });
  }
  return overrides;
}

function checkStored(role: string, additions: string): string {
  try {
    return checkAdditions(additions);
  } catch (error) {
    throw new RoleError(`the owner's additions for ${role} are not valid (${(error as Error).message}); fix them with \`klyro role prompt ${role}\``);
  }
}

/** Writes or removes a role's additions file, owner-only. */
export async function writeAdditions(configDir: string, role: string, additions: string): Promise<void> {
  const file = additionsFile(configDir, role);
  if (additions === "") {
    await rm(file, { force: true });
    return;
  }
  await ensurePrivateDir(promptsDir(configDir));
  await writeFileAtomic(file, `${additions}\n`);
}

/** The rules appendix of the runtime a session role runs on. */
export function rulesAppendix(config: KlyroConfig, role: SessionRole): string | null {
  return resolveRuntime(config, roleRuntime(config, role)).delivery.rulesAppendix;
}

/** Every role with its parameters, its shipped prompt and the owner's additions, for the Settings page and `klyro role list`. */
export async function rolesView(input: { pluginDir: string; configDir: string; config: KlyroConfig; passkey: boolean }): Promise<RolesView> {
  const roles: RoleView[] = [];
  const { config } = input;
  const runtimeOf = configRuntimeOf(config);
  for (const role of SESSION_ROLES) {
    const own = input.config.sessions[role];
    roles.push({
      name: role,
      kind: "session",
      model: own.model,
      effort: own.effort,
      autoCompactPercent: own.autoCompactPercent,
      remoteControl: own.remoteControl,
      choices: runtimeChoices(sessionRoleRuntime(config, role), runtimeOf),
      shipped: await shippedPrompt(input.pluginDir, role, rulesAppendix(input.config, role)),
      additions: await readAdditions(input.configDir, role),
    });
  }
  // A helper agent runs inside its session's runtime: offer only the models every such runtime lists, as saving checks (src/settings.ts).
  const agentChoices = helperAgentChoices({ ...config, runtimeOf });
  for (const agent of await readAgents(input.pluginDir)) {
    roles.push({
      name: agent.name,
      kind: "agent",
      model: input.config.sessions.agents[agent.name] ?? null,
      ...(agent.model !== undefined ? { shippedModel: agent.model } : {}),
      ...(agent.tools !== undefined ? { tools: agent.tools } : {}),
      choices: agentChoices,
      shipped: agent.text.trim(),
      additions: await readAdditions(input.configDir, agent.name),
    });
  }
  return { roles, maxAdditions: MAX_ADDITIONS, passkey: input.passkey };
}
