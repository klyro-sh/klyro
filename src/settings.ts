import { appendFile, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Clock } from "./clock.js";
import { ConfigError, getConfigValue, type KlyroConfig, loadConfig, parseConfig, type RawConfig, runtimeEntries, saveConfig, setConfigValue } from "./config.js";
import { ensurePrivateDir, isNotFound } from "./fsutil.js";
import { withLock } from "./lock.js";
import { formatTicketRef, parseTicketRef } from "./refs.js";
import { Refusal } from "./refusal.js";
import { changeSize, checkAdditions, checkRole, isSessionRole, readAdditions, RoleError, SMALL_WORKER, writeAdditions } from "./roles.js";
import { configRuntimeOf, helperAgentChoices, sessionRoleRuntime } from "./runtimes/catalog.js";
import { DEFAULT_RUNTIME_ID } from "./runtimes/types.js";
import type { SwitchName, TrackRegistry, TrackSwitches } from "./tracks/registry.js";
import { actionCommand } from "./web/shared-actions.js";
import { configCommand, type LoggedChange, type SettingsHistoryEntry, type SettingsHistoryView } from "./web/shared-admin.js";
import { changeCommand, REMOTE_CONTROL, type RemoteControl, ROLE_KEYS, roleCommand, type RoleKey, type SettingsLogEntry } from "./web/shared.js";

export interface SettingsDeps {
  readonly configFile: string;
  readonly registry: Pick<TrackRegistry, "setSwitch" | "setName">;
  /**
   * One JSON line per change (`SettingsLogLine`): when, from where, the
   * command, and in `change` the setting with its value before and after. A
   * line from before `change` existed has none, and an older Klyro still reads
   * a line with it, since its `recent` picks only the fields it knows. A line
   * is written after the change's lock is free, so the lines of two changes at
   * the same moment can be in either order; each one's `before` and `after` are
   * still right.
   */
  readonly logFile: string;
  readonly clock: Clock;
  /** Holds `prompts/<role>.md`; role changes need it. */
  readonly configDir?: string;
  /** The shipped plugin, whose agents are roles; role changes need it. */
  readonly pluginDir?: string;
}

/** A line as written to settings.log. `recent`, which a phone may read, leaves `change` out; `history` gives it. */
export type SettingsLogLine = SettingsHistoryEntry;

type Providers = KlyroConfig["providers"];

/** Where a change came from. */
export type ChangeSource = "page" | "cli" | "remote";

/**
 * Changes settings and track switches for the CLI and the web page alike, so
 * both run the same checks, take the same lock and write the same log line.
 */
export class SettingsService {
  /** The last config change asked for: changes through one instance take turns here, and wait at the lock only for another process or instance. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: SettingsDeps) {}

  /**
   * Sets one config key; returns the value now in use and the command it ran.
   * `removed` is true when the change removed a runtime (`runtimes.<id>` set to
   * null), which leaves no value. A page adds a runtime but never replaces one.
   */
  async setConfig(key: string, value: string, by: ChangeSource): Promise<{ value: unknown; command: string; removed: boolean }> {
    const { config, change } = await this.withConfigLock(async () => {
      const { raw, config: old } = await loadConfig(this.deps.configFile);
      const changed = setConfigValue(raw, key, value);
      const next = parseConfig(changed);
      // Under the lock, so of two adds of one id only the first is written.
      const id = runtimeOfKey(key);
      if (by !== "cli" && id !== undefined && hasRuntime(old, id) && hasRuntime(next, id)) {
        throw new Refusal(`a runtime with the id ${id} is configured already, so nothing changed; change its settings, or remove it first`);
      }
      await saveConfig(this.deps.configFile, changed);
      return { config: next, change: configChange(key, old, next) };
    });
    // The CLI accepts any key; the command is logged as typed.
    const command = changeCommand({ kind: "config", key: key as never, value });
    await this.log(by, command, { change });
    const id = runtimeOfKey(key);
    if (id !== undefined && !hasRuntime(config, id)) return { value: undefined, command, removed: true };
    return { value: getConfigValue(config, key), command, removed: false };
  }

  /**
   * Sets `providers.linear` and `providers.tracker` in one write, or one of
   * them, for a plan made from the settings in `planned`: refuses when either
   * is another by now. Each value that changed leaves its own line in
   * settings.log; when none would, nothing is written.
   */
  async setProviders(
    values: { readonly linear?: NonNullable<Providers["linear"]>; readonly tracker: Providers["tracker"] },
    planned: Pick<Providers, "linear" | "tracker">,
    by: ChangeSource,
  ): Promise<{ readonly warning?: string }> {
    // The mapping first: the Linear tracker is not valid without it.
    const tracker = { key: "providers.tracker", value: values.tracker } as const;
    const wanted = values.linear === undefined ? [tracker] : [{ key: "providers.linear", value: JSON.stringify(values.linear) } as const, tracker];
    const lines = await this.withConfigLock(async () => {
      const { raw, config: old } = await loadConfig(this.deps.configFile);
      if (!isDeepStrictEqual(old.providers.linear, planned.linear) || old.providers.tracker !== planned.tracker) {
        throw new Refusal("The settings changed meanwhile; run it again. Nothing was changed.");
      }
      const changed = wanted.reduce((next, { key, value }) => setConfigValue(next, key, value), raw);
      const next = parseConfig(changed);
      const changes = wanted
        .map(({ key, value }) => ({ command: configCommand(key, value), change: configChange(key, old, next) }))
        .filter(({ change }) => !isDeepStrictEqual(change.before, change.after));
      if (changes.length > 0) await saveConfig(this.deps.configFile, changed);
      return changes;
    });
    if (lines.length === 0) return {};
    try {
      await this.append(by, lines);
      return {};
    } catch (error) {
      return { warning: unloggedWarning(error) };
    }
  }

  async setSwitch(track: string, name: string, value: string, by: ChangeSource): Promise<{ switches: TrackSwitches; command: string }> {
    const ref = parseTicketRef(track);
    const { switches, before } = await this.deps.registry.setSwitch(ref, name, value);
    const issue = formatTicketRef(ref);
    const command = changeCommand({ kind: "switch", track: issue, name: name as never, value });
    // The registry refused any name that is not a switch.
    await this.log(by, command, { change: { setting: `track.${name}`, track: issue, before, after: switches[name as SwitchName] } });
    return { switches, command };
  }

  /** Sets a track's short name; "" goes back to the derived one. The name and the command are as stored, not as typed. */
  async setTrackName(track: string, name: string, by: ChangeSource): Promise<{ name: string | undefined; command: string }> {
    const ref = parseTicketRef(track);
    const { name: stored, before } = await this.deps.registry.setName(ref, name);
    const issue = formatTicketRef(ref);
    const command = actionCommand({ kind: "track-name", issue, name: stored ?? "" });
    await this.log(by, command, { change: { setting: "track.name", track: issue, before, after: stored } });
    return { name: stored, command };
  }

  /**
   * Sets one of a role's settings: `sessions.<role>.<key>` for a session,
   * `sessions.agents.<role>` (model only) for a helper agent. "default"
   * returns to Klyro's default, and an empty value means "default" for every
   * key. For model and effort that default is null, as "null" is; for
   * autoCompactPercent it is the role's percentage, and "claude" (or "null")
   * stores null, Claude Code's own threshold. The Settings page's emptied
   * auto-compact field saves null through setConfig instead, as it says there.
   */
  async setRole(role: string, key: string, value: string, by: ChangeSource): Promise<{ command: string }> {
    if (role === SMALL_WORKER) return this.setSmallWorker(key, value, by);
    const { pluginDir } = this.roleDeps();
    await checkRole(pluginDir, role);
    if (!isRoleKey(key)) throw new RoleError(`a role has ${ROLE_KEYS.join(", ")}, not "${key}"`);
    if (key === "autoCompactPercent" || key === "remoteControl") return this.setSessionKey(role, key, value, by);
    const unset = value === "default" || value === "null" || value === "";
    const setting = isSessionRole(role) ? `sessions.${role}.${key}` : `sessions.agents.${role}`;
    const change = await this.withConfigLock(async () => {
      const { raw, config } = await loadConfig(this.deps.configFile);
      let changed: RawConfig;
      if (isSessionRole(role)) {
        changed = setConfigValue(raw, setting, unset ? "null" : value);
      } else {
        if (key !== "model") throw new RoleError("a helper agent's effort is not a setting; only its model is");
        const { models, acceptsOtherModels } = helperAgentChoices({ ...config, runtimeOf: configRuntimeOf(config) }, role);
        if (!unset && !acceptsOtherModels && !models.includes(value)) throw new RoleError(`a helper agent's model is one of ${models.join(", ")} or default`);
        changed = structuredClone(raw);
        const sessions = (isRecord(changed.sessions) ? changed.sessions : (changed.sessions = {})) as RawConfig;
        const agents = (isRecord(sessions.agents) ? sessions.agents : (sessions.agents = {})) as RawConfig;
        if (unset) delete agents[role];
        else agents[role] = value;
      }
      await saveConfig(this.deps.configFile, changed);
      return configChange(setting, config, parseConfig(changed));
    });
    const command = roleCommand({ kind: "set", role, key, value: unset ? "default" : value });
    await this.log(by, command, { change });
    return { command };
  }

  /**
   * `worker.small`: the model and effort of a worker started on a `size: small`
   * brief (`sessions.worker.small`). Its other settings are the worker's, and
   * "default", "null" or "" stores null, which uses the worker's value. The value is
   * trimmed first, as the Settings page trims it, so blank text unsets it too.
   */
  private async setSmallWorker(key: string, given: string, by: ChangeSource): Promise<{ command: string }> {
    if (key !== "model" && key !== "effort") throw new RoleError(`${SMALL_WORKER} has only a model and an effort; its other settings are the worker's`);
    const value = given.trim();
    const unset = value === "default" || value === "null" || value === "";
    const setting = `sessions.worker.small.${key}`;
    const change = await this.withConfigLock(async () => {
      const { raw, config } = await loadConfig(this.deps.configFile);
      const levels = configRuntimeOf(config)(sessionRoleRuntime(config, "worker")).catalog.effortLevels;
      if (key === "effort" && !unset && !levels.includes(value)) {
        throw new RoleError(`${SMALL_WORKER}'s effort is one of ${levels.join(", ")} or default`);
      }
      const changed = setConfigValue(raw, setting, unset ? "null" : value);
      await saveConfig(this.deps.configFile, changed);
      return configChange(setting, config, parseConfig(changed));
    });
    const command = roleCommand({ kind: "set", role: SMALL_WORKER, key, value: unset ? "default" : value });
    await this.log(by, command, { change });
    return { command };
  }

  /**
   * autoCompactPercent and remoteControl have a default per role, so "default"
   * removes the key from the config instead of storing null.
   */
  private async setSessionKey(role: string, key: "autoCompactPercent" | "remoteControl", value: string, by: ChangeSource): Promise<{ command: string }> {
    if (!isSessionRole(role)) throw new RoleError(`a helper agent has only a model; ${key} is a setting of the manager, worker, triage and track-author`);
    const next = key === "autoCompactPercent" ? autoCompactValue(value) : remoteControlValue(value);
    const setting = `sessions.${role}.${key}`;
    const change = await this.withConfigLock(async () => {
      const { raw, config } = await loadConfig(this.deps.configFile);
      let changed: RawConfig;
      if (next === undefined) {
        changed = structuredClone(raw);
        const own = isRecord(changed.sessions) ? changed.sessions[role] : undefined;
        if (isRecord(own)) delete own[key];
      } else {
        changed = setConfigValue(raw, setting, String(next));
      }
      await saveConfig(this.deps.configFile, changed);
      return configChange(setting, config, parseConfig(changed));
    });
    const command = roleCommand({ kind: "set", role, key, value: next === undefined ? "default" : next === null ? "claude" : String(next) });
    await this.log(by, command, { change });
    return { command };
  }

  /**
   * Sets a role's prompt additions ("" clears them). The text is checked
   * (size, control characters) and the log keeps only how many characters
   * were added and removed, never the text.
   */
  async setPrompt(role: string, text: string, by: ChangeSource): Promise<{ command: string; added: number; removed: number }> {
    const { pluginDir, configDir } = this.roleDeps();
    await checkRole(pluginDir, role);
    const next = checkAdditions(text);
    const size = await this.withConfigLock(async () => {
      const before = await readAdditions(configDir, role);
      await writeAdditions(configDir, role, next);
      return changeSize(before, next);
    });
    const command = roleCommand({ kind: "prompt", role, clear: next === "" });
    await this.log(by, command, { note: `+${size.added}/-${size.removed} characters; applies to sessions started from now on` });
    return { command, ...size };
  }

  private roleDeps(): { pluginDir: string; configDir: string } {
    const { pluginDir, configDir } = this.deps;
    if (pluginDir === undefined || configDir === undefined) throw new RoleError("role settings are not available here");
    return { pluginDir, configDir };
  }

  /** Runs `fn` in its turn, under the lock. The 30 seconds count from that turn on, and a change that fails does not stop the next. */
  private withConfigLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(() => withLock(`${this.deps.configFile}.lock`, { clock: this.deps.clock, waitMs: 30_000, retryMs: 50 }, fn));
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The newest changes first, without their `change`. */
  async recent(limit = 30): Promise<SettingsLogEntry[]> {
    return (await this.newest(limit)).map(({ change: _, ...entry }) => entry);
  }

  /** The newest changes first, each with its `change` where the line holds one, and whether the log has more. A line whose time is no date is skipped: the page puts each under its day. */
  async history(limit: number): Promise<SettingsHistoryView> {
    const lines = await this.newest(limit + 1, ({ at }) => !Number.isNaN(Date.parse(at)));
    return { entries: lines.slice(0, limit), more: lines.length > limit };
  }

  /** The newest `limit` lines that `keep` takes, the newest first. A line that does not parse is skipped. */
  private async newest(limit: number, keep: (line: SettingsLogLine) => boolean = () => true): Promise<SettingsLogLine[]> {
    let text: string;
    try {
      text = await readFile(this.deps.logFile, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const lines: SettingsLogLine[] = [];
    for (const written of text.split("\n").reverse()) {
      if (lines.length >= limit) break;
      const line = readLine(written);
      if (line !== undefined && keep(line)) lines.push(line);
    }
    return lines;
  }

  /** Writes the log line of a change made outside this service, such as uninstalling the jobs from a phone. Call it after the change succeeded. */
  record(by: ChangeSource, command: string): Promise<void> {
    return this.log(by, command);
  }

  private log(by: ChangeSource, command: string, more: Pick<SettingsLogLine, "note" | "change"> = {}): Promise<void> {
    return this.append(by, [{ command, ...more }]);
  }

  /** Adds the lines of one change in one write. */
  private async append(by: ChangeSource, lines: ReadonlyArray<Pick<SettingsLogLine, "command" | "note" | "change">>): Promise<void> {
    await ensurePrivateDir(dirname(this.deps.logFile));
    const at = new Date(this.deps.clock.now()).toISOString();
    const text = lines.map((line): string => `${JSON.stringify({ at, by, ...line } satisfies SettingsLogLine)}\n`).join("");
    await appendFile(this.deps.logFile, text, { mode: 0o600 });
  }
}

/** What to say when a change is made and its line in settings.log could not be written. */
export function unloggedWarning(error: unknown): string {
  return `The change is made, but settings.log has no line for it: ${(error as Error).message}`;
}

/** One line of the log with only the fields Klyro knows; undefined for an empty, torn or foreign one. */
function readLine(text: string): SettingsLogLine | undefined {
  let line: unknown;
  try {
    line = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(line)) return undefined;
  const { at, by, command, note } = line;
  if (typeof at !== "string" || typeof command !== "string" || (by !== "page" && by !== "cli" && by !== "remote")) return undefined;
  const change = readChange(line.change);
  return { at, by, command, ...(typeof note === "string" ? { note } : {}), ...(change !== undefined ? { change } : {}) };
}

/** A line's `change`, or undefined when it has none or a broken one. A side that is left out stays out, and null stays null. */
function readChange(change: unknown): LoggedChange | undefined {
  if (!isRecord(change)) return undefined;
  const { setting, track } = change;
  if (typeof setting !== "string" || (track !== undefined && typeof track !== "string")) return undefined;
  return {
    setting,
    ...(track !== undefined ? { track } : {}),
    ...(change.before !== undefined ? { before: change.before } : {}),
    ...(change.after !== undefined ? { after: change.after } : {}),
  };
}

/** The change of one config key, from the config before and after it. */
function configChange(setting: string, before: KlyroConfig, after: KlyroConfig): LoggedChange {
  return { setting, before: valueInUse(before, setting), after: valueInUse(after, setting) };
}

/** The value Klyro uses for a key, or undefined where the config has none: a runtime or a helper agent's model that is not there. */
function valueInUse(config: KlyroConfig, key: string): unknown {
  // An unset setting of a runtime is not in the parsed config: its value is the old key's or its kind's default.
  const ofRuntime = key.startsWith("runtimes.") && runtimeOfKey(key) === undefined;
  try {
    return getConfigValue(ofRuntime ? { ...config, runtimes: runtimeEntries(config) } : config, key);
  } catch (error) {
    if (error instanceof ConfigError) return undefined;
    throw error;
  }
}

/** The id of a key that names a whole runtime, `runtimes.<id>`. */
function runtimeOfKey(key: string): string | undefined {
  const [group, id, ...rest] = key.split(".");
  return group === "runtimes" && rest.length === 0 ? id : undefined;
}

/** Whether the config has a runtime of this id; the built-in one needs no entry. */
function hasRuntime(config: KlyroConfig, id: string): boolean {
  return id === DEFAULT_RUNTIME_ID || Object.hasOwn(config.runtimes, id);
}

function isRoleKey(key: string): key is RoleKey {
  return (ROLE_KEYS as readonly string[]).includes(key);
}

/** The percentage to store, null for Claude Code's own threshold, or undefined for the role's default. */
function autoCompactValue(value: string): number | null | undefined {
  if (value === "default" || value === "") return undefined;
  if (value === "claude" || value === "null") return null;
  if (!/^[1-9]\d?$|^100$/.test(value)) throw new RoleError(`autoCompactPercent is a whole number from 1 to 100, claude (Claude Code's own threshold) or default, not "${value}"`);
  return Number(value);
}

/** The value to store, or undefined for the role's default. */
function remoteControlValue(value: string): RemoteControl | undefined {
  if (value === "default" || value === "") return undefined;
  const known = REMOTE_CONTROL.find((v) => v === value);
  if (known === undefined) throw new RoleError(`remoteControl is ${REMOTE_CONTROL.join(", ")} or default, not "${value}"`);
  return known;
}

function isRecord(value: unknown): value is RawConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
