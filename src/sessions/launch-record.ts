import { join, sep } from "node:path";
import { z } from "zod";
import type { Runner } from "../exec.js";
import { parseTicketRef, ticketPathSegments } from "../refs.js";
import { STARTED_ROLES } from "../runtimes/choices.js";
import { type AgentRuntime, DEFAULT_RUNTIME_ID } from "../runtimes/types.js";
import { TRIAGE_SESSION } from "../triage-cost.js";
import { Workspaces } from "./git.js";
import type { SessionRecord } from "./registry.js";
import { settingsFile } from "./sandbox.js";
import { SessionService } from "./service.js";
import type { SecretsLookup } from "./session-secrets.js";

/**
 * How a session started, kept in `sessions/<session>/launch.json` so a later
 * restore can start it again the same way. Klyro writes it when the session
 * starts (`SessionService.launch`) and it goes with the session's folder when
 * the session stops. A restore never trusts it: `checkLaunchRecord` compares
 * every field with what Klyro derives from the ref and the current config.
 */
export const launchRecordSchema = z.strictObject({
  version: z.literal(1),
  /** The runtime id the session started on; absent means `claude-code`, and Klyro writes it only for another id. */
  runtime: z.string().min(1).optional(),
  /** The `claude` command as `launch` built it, without `--` and the first prompt, and before the keep-awake wrapper. */
  argv: z.array(z.string()).min(1),
  /** The variables passed to the tmux session. */
  env: z.record(z.string(), z.string()),
  cwd: z.string().min(1),
  /** Whether the settings file turns the Bash sandbox on. */
  sandbox: z.boolean(),
  /** The sha256 of the settings file's bytes as written, lowercase hex. */
  settingsSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export type LaunchRecord = z.infer<typeof launchRecordSchema>;

/** What the caller read now, to compare a launch record with. */
export interface LaunchCurrent {
  /** The runtime id the record's role uses now (`roleRuntime`). */
  readonly runtime: string;
  /**
   * That runtime, which reads the record's argv. Never one resolved from the
   * record's own `runtime`: that is the untrusted input being checked.
   */
  readonly parser: Pick<AgentRuntime, "parseLaunchArgs">;
  /** That runtime's command (`runtimes.<id>.command`). */
  readonly command: string;
  /** That runtime's own settings its argv carries (`launchOptions()`), such as Claude Code's permission mode. */
  readonly options: Readonly<Record<string, string | null>>;
  /** That runtime's own variables (`sessionEnv`), empty when it has none. */
  readonly sessionEnv: Readonly<Record<string, string>>;
  /** Whether a start of this role now would turn the Bash sandbox on. */
  readonly sandbox: boolean;
  /** The sha256 of `settingsBytes(sessionSettingsJson(…))` now. */
  readonly settingsSha256: string;
  /** The sha256 of the file at `settingsFile(stateDir, name)` now, or null when there is none. */
  readonly settingsFileSha256: string | null;
  /** The service's `pluginDir`, or null. */
  readonly shippedPluginDir: string | null;
  /** The folder `launch` would pass as `--plugin-dir` now, or null when it would pass none. */
  readonly pluginDir: string | null;
  /** The service's `node`, or null. */
  readonly node: string | null;
  /** `sessionParams(config, role)` now. */
  readonly model: string | null;
  readonly effort: string | null;
  /** A worker only: `sessionParams(config, "worker", "small")` now, the other pair a worker may have started with. */
  readonly small?: { readonly model: string | null; readonly effort: string | null };
  /** The `--append-system-prompt` value `launch` would pass now, or null. */
  readonly appendSystemPrompt: string | null;
  readonly stateDir: string;
  /** The config folder `launch` would pass a manager now, or null when it would pass neither folder. */
  readonly configDir: string | null;
  /** Set for a session that uses the egress proxy: the port its egress file names, which `settingsSha256` was made with, and the hosts of its policy now. */
  readonly egress?: EgressUse;
}

/** What a session that uses Klyro's egress proxy needs of it: its port, the hosts it may reach, and what was found of its secrets. */
export interface EgressUse {
  readonly port: number;
  readonly hosts: readonly string[];
  readonly found: SecretsLookup;
}

export type LaunchCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export const LAUNCH_MISMATCH = "its launch record does not match how Klyro starts sessions";
export const SETTINGS_CHANGED = "its settings file is missing or changed since it started";
export const LOOSER = "its permissions are looser than the current config; start it again";

/** `Workspaces.worktreePath` runs no program; this runner is never called. */
const noRun: Runner = () => Promise.reject(new Error("no program runs while a launch record is checked"));

/**
 * Whether a launch record may be replayed: it returns `{ ok: true }` only
 * when the record starts the session Klyro would start for its ref, in its
 * folder, with the settings file it wrote and with nothing looser than the
 * current config. Pure: no I/O and no clock, and it never throws. The checks
 * run in order and the first failure is the reason.
 */
export function checkLaunchRecord(record: LaunchRecord, registryRecord: SessionRecord, current: LaunchCurrent): LaunchCheck {
  try {
    return check(record, registryRecord, current);
  } catch {
    return refuse(LAUNCH_MISMATCH);
  }
}

function check(record: LaunchRecord, registryRecord: SessionRecord, current: LaunchCurrent): LaunchCheck {
  const mismatch = refuse(LAUNCH_MISMATCH);
  // 1. The runtime, even when the record's id still resolves.
  if ((record.runtime ?? DEFAULT_RUNTIME_ID) !== current.runtime) return mismatch;
  // 2. The argv as that runtime builds it: its known options, each once, in its order, with a name.
  const parsed = current.parser.parseLaunchArgs(record.argv);
  if (parsed === undefined) return mismatch;
  // 3. Its program.
  if (parsed.program !== current.command) return mismatch;
  const { name } = parsed;
  // 4. The role.
  const { role } = registryRecord;
  if (!(STARTED_ROLES as readonly string[]).includes(role)) return mismatch;
  // 5. The name Klyro derives for the role and ref, and 6. the folder.
  let cwd: string;
  if (role === "triage") {
    if (registryRecord.name !== TRIAGE_SESSION || registryRecord.ref !== "friction") return mismatch;
    cwd = join(current.stateDir, "triage");
  } else {
    const ref = parseTicketRef(registryRecord.ref);
    if (registryRecord.name !== SessionService.nameFor(role, ref)) return mismatch;
    cwd =
      role === "worker"
        ? new Workspaces(noRun, current.stateDir).worktreePath(ref)
        : join(current.stateDir, "managers", ...ticketPathSegments(ref));
  }
  if (record.cwd !== cwd || registryRecord.cwd !== cwd) return mismatch;
  if (role === "worker" ? registryRecord.worktree?.path !== cwd : registryRecord.worktree !== undefined) return mismatch;
  // 7. Its name.
  if (name !== registryRecord.name) return mismatch;
  // 8. Its plugin folder: the shipped folder or one generated copy.
  const plugin = parsed.pluginDir;
  const generated = plugin !== null && isGeneratedPlugin(plugin, current.stateDir);
  if (plugin !== null && plugin !== current.shippedPluginDir && !generated) return mismatch;
  if (registryRecord.plugin !== (generated ? plugin : undefined)) return mismatch;
  // 9. Its settings file.
  if (parsed.settingsFile !== settingsFile(current.stateDir, name)) return mismatch;
  // 10. Exactly the variables launch sets, the runtime's own included. A manager's two folder variables come together; a record written before Klyro set them has neither.
  const folders = role === "manager" && (Object.hasOwn(record.env, "KLYRO_CONFIG_DIR") || Object.hasOwn(record.env, "KLYRO_STATE_DIR"));
  const env: Record<string, string> = {
    ...current.sessionEnv,
    KLYRO_SESSION: registryRecord.name,
    KLYRO_ROLE: role,
    KLYRO_REF: registryRecord.ref,
    KLYRO_ROOT: cwd,
    ...(registryRecord.track !== undefined ? { KLYRO_TRACK: registryRecord.track } : {}),
    ...(role === "worker" ? { COMPOSE_PROJECT_NAME: registryRecord.name } : {}),
    ...(current.node !== null ? { KLYRO_NODE: current.node } : {}),
    ...(folders && current.configDir !== null ? { KLYRO_CONFIG_DIR: current.configDir, KLYRO_STATE_DIR: current.stateDir } : {}),
  };
  const keys = Object.keys(record.env);
  if (keys.length !== Object.keys(env).length || keys.some((key) => !Object.hasOwn(env, key) || env[key] !== record.env[key])) return mismatch;

  if (current.settingsFileSha256 !== record.settingsSha256) return refuse(SETTINGS_CHANGED);

  // The owner's stricter config wins.
  if (
    !sameOptions(parsed.options, current.options) ||
    (current.sandbox && !record.sandbox) ||
    current.settingsSha256 !== record.settingsSha256 ||
    parsed.pluginDir !== current.pluginDir ||
    !ownerPair(parsed.model, parsed.effort, current) ||
    parsed.appendSystemPrompt !== current.appendSystemPrompt
  ) {
    return refuse(LOOSER);
  }
  return { ok: true };
}

/** Whether two option sets agree in every key either has, a missing key counted as null. */
function sameOptions(a: Readonly<Record<string, string | null>>, b: Readonly<Record<string, string | null>>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const at = (options: Readonly<Record<string, string | null>>, key: string) => (Object.hasOwn(options, key) ? (options[key] ?? null) : null);
  return [...keys].every((key) => at(a, key) === at(b, key));
}

/** Whether a launch's model and effort are the role's pair now, or a worker's small pair now. */
function ownerPair(model: string | null, effort: string | null, current: LaunchCurrent): boolean {
  if (model === current.model && effort === current.effort) return true;
  return current.small !== undefined && model === current.small.model && effort === current.small.effort;
}

/** A folder directly under `<state>/role-plugin/`: one path segment, never `.` or `..`. */
function isGeneratedPlugin(dir: string, stateDir: string): boolean {
  const root = `${join(stateDir, "role-plugin")}${sep}`;
  if (!dir.startsWith(root)) return false;
  const segment = dir.slice(root.length);
  return segment !== "" && segment !== "." && segment !== ".." && !segment.includes("/") && !segment.includes(sep);
}

function refuse(reason: string): LaunchCheck {
  return { ok: false, reason };
}
