import { createHash, randomBytes } from "node:crypto";
import { chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { ensurePrivateDir, isNotFound } from "../../fsutil.js";
import { frontmatter } from "../../agent-frontmatter.js";
import { RoleError } from "../../role-error.js";
import { additionsBlock } from "../../web/shared.js";
import type { DeliveryAgent, DeliveryInput, DeliveryOverride, RuntimeDelivery } from "../types.js";
import { CLAUDE_CODE_RULES_APPENDIX } from "./rules.js";

/**
 * How a Claude Code session gets the role's rules, skill, the owner's
 * additions and the helper agents: Klyro's Claude Code plugin, loaded with
 * `--plugin-dir`. The shipped plugin is loaded as it is unless a helper
 * agent has a model or additions of the owner's, or runs on another runtime;
 * then a generated copy in the state directory carries the first and leaves
 * out the second (buildRolePlugin). This module imports
 * nothing of the config, the roles service or the runtime registry, so
 * src/runtimes/claude-code/index.ts can load it without an import cycle.
 */

/** Where generated plugin folders go. Sessions may not edit it (src/sessions/sandbox.ts). */
export function rolePluginRoot(stateDir: string): string {
  return join(stateDir, "role-plugin");
}

/** What `rolePluginTarget` found: the folder a session would load, and what a generated copy needs. */
export interface RolePluginTarget {
  /** The shipped folder, or `<state>/role-plugin/<hash>`. */
  readonly dir: string;
  /** Set for a generated copy: the full hash, each agent's change and the agents left out. */
  readonly generated?: {
    readonly digest: string;
    readonly agents: readonly DeliveryAgent[];
    readonly overrides: ReadonlyMap<string, DeliveryOverride>;
    readonly leaveOut: readonly string[];
  };
}

/**
 * The plugin folder a new session would load, without building it: the
 * shipped one when no helper agent has a model or additions of the owner's
 * and none is left out, otherwise `<state>/role-plugin/<hash>`. It reads the
 * shipped files, and writes and prunes nothing. The folder depends on the
 * session's role only through `leaveOut`: a helper on the runtime of one role
 * may be on another runtime than the next role's.
 */
export async function rolePluginTarget(input: DeliveryInput): Promise<RolePluginTarget> {
  const { agents, overrides, leaveOut } = input;
  if (overrides.size === 0 && leaveOut.length === 0) return { dir: input.pluginDir };

  const files = await listFiles(input.pluginDir);
  const hash = createHash("sha256");
  hash.update(`klyro-role-plugin\0${input.bin}\0`);
  hash.update(JSON.stringify([...overrides].sort(([a], [b]) => a.localeCompare(b))));
  // Only when there is one, so a copy with nothing left out keeps the name it had before helpers could be.
  if (leaveOut.length > 0) hash.update(`\0leave-out\0${JSON.stringify([...leaveOut].sort())}`);
  for (const file of files) {
    hash.update(`\0${file}\0`);
    hash.update(await readFile(join(input.pluginDir, file)));
  }
  const digest = hash.digest("hex");
  return { dir: join(rolePluginRoot(input.stateDir), digest.slice(0, 20)), generated: { digest, agents, overrides, leaveOut } };
}

/**
 * Returns the plugin folder a new session loads (`rolePluginTarget`), and
 * builds a generated copy when one is needed: those agents' frontmatter model
 * replaced and the additions appended, and the file of each agent in
 * `leaveOut` gone. The hash covers every shipped file, every override and the
 * agents left out, so an update or a change makes a new copy and an unchanged
 * setup reuses the last one. The copy is built under a temporary name and
 * renamed into place, so a session never loads a half-written one. Copies no
 * running session uses are removed.
 */
export async function buildRolePlugin(input: DeliveryInput & { readonly inUse?: readonly string[]; readonly now?: number }): Promise<string> {
  const planned = await rolePluginTarget(input);
  if (planned.generated === undefined) return planned.dir;
  const { digest, agents, overrides, leaveOut } = planned.generated;
  const root = rolePluginRoot(input.stateDir);
  const target = planned.dir;
  await ensurePrivateDir(root);
  if (!(await isBuilt(target, digest))) {
    await buildInPlace(root, target, () => isBuilt(target, digest), async (tmp) => {
      await cp(input.pluginDir, tmp, { recursive: true });
      await rewriteForCopy(tmp, input.bin);
      for (const agent of agents) {
        if (leaveOut.includes(agent.name)) {
          await rm(join(tmp, "agents", agent.file));
          continue;
        }
        const override = overrides.get(agent.name);
        if (override !== undefined) await rewriteAgent(join(tmp, "agents", agent.file), agent.name, override);
      }
      await writeFile(join(tmp, BUILT), digest);
    });
  }
  await prune(root, new Set([target, ...(input.inUse ?? [])]), input.now ?? Date.now());
  return target;
}

/** What `buildHelperPlugin` needs: the state folder, and the CLI and Node its hook runs, each an absolute path. */
export interface HelperPluginInput {
  readonly stateDir: string;
  readonly bin: string;
  readonly node: string;
}

/** Names the helper plugin's folders under `rolePluginRoot`; `prune` never removes one, as a helper may be running with it. */
export const HELPER_PLUGIN_PREFIX = "helper-";

/**
 * The plugin a helper run as its own process loads (`klyro helper`,
 * src/helper.ts), and returns its folder: the `guard-helper` hook and nothing
 * else. The role plugin's lifecycle hooks act as the calling session (its
 * away mode, activity and waits), so a helper never loads it. The hash covers
 * the exact files written, so a changed hook gets a new folder.
 */
export async function buildHelperPlugin(input: HelperPluginInput): Promise<string> {
  for (const path of [input.bin, input.node]) if (!isAbsolute(path)) throw new RoleError(`the helper plugin's hook needs an absolute path, not ${path}`);
  const manifest = `${JSON.stringify({ name: "klyro-helper", version: "0.1.0", description: "The read guard of a Klyro helper that runs as its own process." }, null, 2)}\n`;
  const command = `"${shellEscape(input.node)}" "${shellEscape(input.bin)}" hook guard-helper`;
  const hooks = `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Read|Grep|Glob", hooks: [{ type: "command", command, timeout: 30 }] }] } }, null, 2)}\n`;
  const digest = createHash("sha256").update(["klyro-helper-plugin", input.bin, input.node, manifest, hooks].join("\0")).digest("hex");
  const root = rolePluginRoot(input.stateDir);
  const target = join(root, `${HELPER_PLUGIN_PREFIX}${digest.slice(0, 20)}`);
  const built = async () => {
    try {
      return (await readFile(join(target, BUILT), "utf8")) === digest && (await readFile(join(target, "hooks", "hooks.json"), "utf8")) === hooks;
    } catch {
      return false;
    }
  };
  await ensurePrivateDir(root);
  if (await built()) return target;
  await buildInPlace(root, target, built, async (tmp) => {
    await mkdir(join(tmp, ".claude-plugin"), { recursive: true });
    await mkdir(join(tmp, "hooks"));
    await writeFile(join(tmp, ".claude-plugin", "plugin.json"), manifest);
    await writeFile(join(tmp, "hooks", "hooks.json"), hooks);
    await writeFile(join(tmp, BUILT), digest);
  });
  return target;
}

/** Claude Code's delivery: the plugin above, with the rules appendix of src/runtimes/claude-code/rules.ts. Its start-context cap, CLAUDE_CODE_CONTEXT_LIMIT there, is applied by the SessionStart hook. */
export const CLAUDE_CODE_DELIVERY: RuntimeDelivery = {
  rulesAppendix: CLAUDE_CODE_RULES_APPENDIX,
  plan: async (input) => {
    const target = await rolePluginTarget(await input());
    return { pluginDir: target.dir, generated: target.generated !== undefined };
  },
  prepare: async (input, options) => ({ pluginDir: await buildRolePlugin({ ...(await input()), ...options }) }),
};

/**
 * A runtime with `plugin: false` loads no plugin, so it never calls `input`: no
 * helper agent or additions file is read. The SessionStart hook that adds the
 * rules ships in the plugin, so its sessions get no Klyro rules and no appendix.
 */
export const CLAUDE_CODE_NO_PLUGIN_DELIVERY: RuntimeDelivery = {
  rulesAppendix: null,
  plan: async () => ({ pluginDir: null, generated: false }),
  prepare: async () => ({ pluginDir: null }),
};

const BUILT = ".klyro-generated";
const TMP = ".tmp-";
/** A temporary folder this old belongs to a run that died. */
const STALE_TMP_MS = 60 * 60_000;

/**
 * A copy is reused only when its marker names the hash it was built for and
 * the files its hooks and shim need are there: a copy cut short by a crash
 * must never load, because a missing guard hook lets every call run.
 */
async function isBuilt(dir: string, digest: string): Promise<boolean> {
  try {
    if ((await readFile(join(dir, BUILT), "utf8")) !== digest) return false;
    await stat(join(dir, "hooks", "hooks.json"));
    await stat(join(dir, "bin", "klyro"));
    return true;
  } catch {
    return false;
  }
}

/** Fills a temporary folder with `fill` and renames it to `target`; `built` says whether `target` is already complete. */
async function buildInPlace(root: string, target: string, built: () => Promise<boolean>, fill: (tmp: string) => Promise<void>): Promise<void> {
  // A folder left half-built or half-removed by a run that died is never reused.
  await removeAside(root, target);
  const tmp = join(root, `${TMP}${randomBytes(6).toString("hex")}`);
  try {
    await fill(tmp);
    await rename(tmp, target).catch(async (error: unknown) => {
      // Another start built the same copy first.
      if (!(await built())) throw error;
    });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Moves a folder out of the way under a temporary name, then removes it, so it never stays half-removed under its own name. */
async function removeAside(root: string, dir: string): Promise<void> {
  const aside = join(root, `${TMP}${randomBytes(6).toString("hex")}`);
  try {
    await rename(dir, aside);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  await rm(aside, { recursive: true, force: true }).catch(() => undefined);
}

async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, base)));
    else if (entry.isFile()) out.push(relative(base, full));
  }
  return out;
}

const PLUGIN_BIN = "${CLAUDE_PLUGIN_ROOT}/../dist/bin.js";

/** Escapes text for the inside of a double-quoted shell word. */
function shellEscape(text: string): string {
  return text.replace(/[\\"$`]/g, (c) => `\\${c}`);
}

/**
 * The shipped plugin finds Klyro's CLI beside itself (`../dist/bin.js`);
 * the copy lives in the state directory, so its hooks and `klyro` shim name
 * the clone's CLI by its absolute path. A hook left pointing elsewhere would
 * fail, and the guard hooks fail open, so a copy that still has a relative
 * path is refused.
 */
async function rewriteForCopy(dir: string, bin: string): Promise<void> {
  const hooksFile = join(dir, "hooks", "hooks.json");
  const quoted = shellEscape(bin);
  const hooks = (await readFile(hooksFile, "utf8")).replaceAll(PLUGIN_BIN, JSON.stringify(quoted).slice(1, -1));
  if (hooks.includes("${CLAUDE_PLUGIN_ROOT}/..")) throw new RoleError("the plugin's hooks name a path outside the plugin that the generated copy cannot keep");
  await writeFile(hooksFile, hooks);
  const shim = join(dir, "bin", "klyro");
  await writeFile(shim, `#!/bin/sh\n# Klyro's CLI for sessions (generated copy of the plugin).\nexec "\${KLYRO_NODE:-node}" '${bin.replaceAll("'", `'\\''`)}' "$@"\n`);
  await chmod(shim, 0o755);
}

async function rewriteAgent(path: string, name: string, override: DeliveryOverride): Promise<void> {
  let text = await readFile(path, "utf8");
  if (override.model !== undefined) {
    const front = frontmatter(text);
    if (front === undefined) throw new RoleError(`${name}'s agent file has no frontmatter`);
    const next = /^model:.*$/m.test(front) ? front.replace(/^model:.*$/m, `model: ${override.model}`) : `${front}\nmodel: ${override.model}`;
    text = text.replace(front, next);
  }
  if (override.additions !== undefined) text = `${text.trimEnd()}\n\n${additionsBlock(name, override.additions)}\n`;
  await writeFile(path, text);
}

async function prune(root: string, keep: ReadonlySet<string>, now: number): Promise<void> {
  for (const entry of await readdir(root)) {
    const dir = join(root, entry);
    if (keep.has(dir) || entry.startsWith(HELPER_PLUGIN_PREFIX)) continue;
    if (entry.startsWith(TMP)) {
      const age = await stat(dir).then((s) => now - s.mtimeMs, () => 0);
      if (age > STALE_TMP_MS) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      continue;
    }
    await removeAside(root, dir).catch(() => undefined);
  }
}
