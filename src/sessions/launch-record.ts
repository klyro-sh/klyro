import { join, sep } from "node:path";
import { z } from "zod";
import type { Runner } from "../exec.js";
import { ticketPathSegments } from "../refs.js";
import { parseIssueRef, toTicketRef } from "../tickets/ref.js";
import { TRIAGE_SESSION } from "../triage-cost.js";
import { Workspaces } from "./git.js";
import { ROLES, type SessionRecord } from "./registry.js";
import { settingsFile } from "./sandbox.js";
import { SessionService } from "./service.js";

/**
 * How a session started, kept in `sessions/<session>/launch.json` so a later
 * restore can start it again the same way. Klyro writes it when the session
 * starts (`SessionService.launch`) and it goes with the session's folder when
 * the session stops. A restore never trusts it: `checkLaunchRecord` compares
 * every field with what Klyro derives from the ref and the current config.
 */
export const launchRecordSchema = z.strictObject({
  version: z.literal(1),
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
  readonly codex?: readonly string[];
  /** `sessions.claude`. */
  readonly claude: string;
  /** `sessions.permissionMode`. */
  readonly permissionMode: string | null;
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
}

export type LaunchCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export const LAUNCH_MISMATCH = "its launch record does not match how Klyro starts sessions";
export const SETTINGS_CHANGED = "its settings file is missing or changed since it started";
export const LOOSER = "its permissions are looser than the current config; start it again";

/** The flags `launch` passes, in its order. */
const FLAGS = ["--name", "--model", "--effort", "--permission-mode", "--plugin-dir", "--settings", "--append-system-prompt"] as const;
type Flag = (typeof FLAGS)[number];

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
  // 1. The program.
  const [program, ...rest] = record.argv;
  if (current.codex) {
    if (JSON.stringify(record.argv) !== JSON.stringify(current.codex) || !record.sandbox) return mismatch;
    // Reuse the same role, folder, environment and settings checks. No value
    // parsed out of a persisted Codex command is ever executed independently.
    const { codex: _, ...base } = current;
    const argv = [base.claude, "--name", registryRecord.name,
      ...(base.pluginDir ? ["--plugin-dir", base.pluginDir] : []),
      "--settings", settingsFile(base.stateDir, registryRecord.name)];
    return check({ ...record, argv }, registryRecord, { ...base, permissionMode: null, model: null, effort: null, appendSystemPrompt: null });
  }
  if (program !== current.claude) return mismatch;
  // 2. Known flags as pairs, each once, in launch's order, with --name.
  if (rest.length % 2 !== 0) return mismatch;
  const flags = new Map<Flag, string>();
  let last = -1;
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i] as Flag;
    const value = rest[i + 1];
    const at = FLAGS.indexOf(flag);
    if (at <= last || value === undefined) return mismatch;
    if (value.startsWith("-") && flag !== "--append-system-prompt") return mismatch;
    flags.set(flag, value);
    last = at;
  }
  const name = flags.get("--name");
  if (name === undefined) return mismatch;
  // 3. The role.
  const { role } = registryRecord;
  if (!(ROLES as readonly string[]).includes(role)) return mismatch;
  // 4. The name Klyro derives for the role and ref, and 5. the folder.
  let cwd: string;
  if (role === "triage") {
    if (registryRecord.name !== TRIAGE_SESSION || registryRecord.ref !== "friction") return mismatch;
    cwd = join(current.stateDir, "triage");
  } else {
    const ref = parseIssueRef(registryRecord.ref);
    if (registryRecord.name !== SessionService.nameFor(role, ref)) return mismatch;
    cwd =
      role === "worker"
        ? new Workspaces(noRun, current.stateDir).worktreePath(ref)
        : join(current.stateDir, "managers", ...ticketPathSegments(toTicketRef(ref)));
  }
  if (record.cwd !== cwd || registryRecord.cwd !== cwd) return mismatch;
  if (role === "worker" ? registryRecord.worktree?.path !== cwd : registryRecord.worktree !== undefined) return mismatch;
  // 6. --name.
  if (name !== registryRecord.name) return mismatch;
  // 7. --plugin-dir: the shipped folder or one generated copy.
  const plugin = flags.get("--plugin-dir");
  const generated = plugin !== undefined && isGeneratedPlugin(plugin, current.stateDir);
  if (plugin !== undefined && plugin !== current.shippedPluginDir && !generated) return mismatch;
  if (registryRecord.plugin !== (generated ? plugin : undefined)) return mismatch;
  // 8. --settings.
  if (flags.get("--settings") !== settingsFile(current.stateDir, name)) return mismatch;
  // 9. Exactly the variables launch sets.
  const env: Record<string, string> = {
    KLYRO_SESSION: registryRecord.name,
    KLYRO_ROLE: role,
    KLYRO_REF: registryRecord.ref,
    KLYRO_ROOT: cwd,
    ...(registryRecord.track !== undefined ? { KLYRO_TRACK: registryRecord.track } : {}),
    ...(role === "worker" ? { COMPOSE_PROJECT_NAME: registryRecord.name } : {}),
    ...(current.node !== null ? { KLYRO_NODE: current.node } : {}),
  };
  const keys = Object.keys(record.env);
  if (keys.length !== Object.keys(env).length || keys.some((key) => !Object.hasOwn(env, key) || env[key] !== record.env[key])) return mismatch;

  if (current.settingsFileSha256 !== record.settingsSha256) return refuse(SETTINGS_CHANGED);

  // The owner's stricter config wins.
  const value = (flag: Flag) => flags.get(flag) ?? null;
  if (
    value("--permission-mode") !== current.permissionMode ||
    (current.sandbox && !record.sandbox) ||
    current.settingsSha256 !== record.settingsSha256 ||
    value("--plugin-dir") !== current.pluginDir ||
    !ownerPair(value("--model"), value("--effort"), current) ||
    value("--append-system-prompt") !== current.appendSystemPrompt
  ) {
    return refuse(LOOSER);
  }
  return { ok: true };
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
