import { createHash } from "node:crypto";
import { recordSent } from "../away.js";
import type { Dirent } from "node:fs";
import { readdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import type { KlyroConfig } from "../config.js";
import { agentOverrides, checkAdditions, readAdditions, readAgents, RoleError, sessionParams, sessionSystemText } from "../roles.js";
import { READ_ONLY_HELPERS, routedHelpers } from "../runtimes/catalog.js";
import { ensurePrivateDir, isNotFound, temporaryFor, writeFileAtomic } from "../fsutil.js";
import { proxyAnswers, waitForProxy } from "../egress/ready.js";
import { createEgressFile, portFree, readEgressFile, removeEgressFile, renewEgressFile } from "../egress/session-file.js";
import { LockTimeoutError, withLock } from "../lock.js";
import { formatTicketRef, parseTicketRef, sameTicket, type TicketRef, ticketIdentity, ticketPathSegments } from "../refs.js";
import {
  activityFile,
  BACKGROUND_SHELL_MAX_MS,
  deriveActivity,
  readActivity,
  SAFE_NAME,
  sessionDir,
  type SessionActivity,
  screenChangedAt,
} from "./activity.js";
import { dropCanary, failCanary, holdPrompt, readCanary, type UndoCanary, unproven } from "./canary.js";
import type { Workspaces } from "./git.js";
import type { SessionRole, StartedRole } from "../runtimes/choices.js";
import { failsClosed } from "../runtimes/hook-adapters.js";
import { DEFAULT_RUNTIME_ID, type DeliveryInput, type KnownRuntime, recordedKind, resolveRuntime, roleRuntime, type SecurityPolicy, sessionScreen, sessionTranscripts, type TranscriptRole } from "../runtimes/index.js";
import { confinedRole, roleRefusal } from "../runtimes/capabilities.js";
import { capabilitySettings } from "../runtimes/catalog.js";
import type { RuntimeScreen, ScreenReader, ScreenState, TranscriptSource, TrustProblem } from "../runtimes/types.js";
import type { Env } from "../paths.js";
import { safeText } from "../text.js";
import { launchRecordFile, type LaunchRecord, SessionError } from "./launch-file.js";
import { type EgressUse, type LaunchCurrent, SETTINGS_CHANGED } from "./launch-record.js";
import type { SessionRecord, SessionRegistry } from "./registry.js";
import { handoffDir } from "./handoff.js";
import type { HoldReason } from "./triage-hold-reasons.js";
import { recordSessionRuntime, sessionRuntimesFile } from "../session-runtimes.js";
import { credentialFiles, recordCredentialFiles, sessionEnvFolders } from "./credential-files.js";
import { buildSecurityPolicy, ownMcpAddresses, sandboxAtStart, type SandboxSupport, settingsFile, unlistedState } from "./sandbox.js";
import { lastNonBlank, plainScreen } from "./screen-redact.js";
import { lookUpSecrets, type NeededSecret, NO_SECRETS, onSandboxedCodex, refuseBesideSecrets, refuseWithout, type SecretSources, type SecretsLookup, withoutWorkersOutside } from "./session-secrets.js";
import { asleepClause, liveWorkers, workerSlots } from "./slots.js";
import type { Tmux, TmuxSession } from "./tmux.js";

/** The one triage session's tmux name. */
import { TRIAGE_SESSION } from "../triage-cost.js";
export { TRIAGE_SESSION };

export { launchRecordFile, SessionError };

export type SessionState = "running" | "needs-trust" | "needs-attention" | "exited" | "gone";

/** Said by every `answerTrust` failure after the key that moves the cursor to the trust option was sent. */
export const CURSOR_MOVED = "the cursor may now be on the trust option; check it before pressing Enter";

/** Said by `answerTrust` when the confirm key was pressed with the cursor on the trust option and tmux failed: the key may have arrived. */
export const KEY_MAY_BE_SENT = "the key that trusts the folder may have been sent";

/** An `answerTrust` failure after a key went out: the prompt may be answered, so no second key may follow. */
export class TrustKeySentError extends SessionError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TrustKeySentError";
  }
}

/** How long after `Down` `answerTrust` waits for the cursor to reach the trust option, and how often it looks. */
const TRUST_POLL_MS = 2_000;
const TRUST_POLL_EVERY_MS = 100;

/** How long `list` and `capture` wait for the registry's lock to record `leftTrustAt`; past it they skip. */
const LEFT_TRUST_WAIT_MS = 5_000;

export interface SessionView {
  readonly record: SessionRecord;
  /**
   * running: the program is up; needs-trust: Claude Code waits for the owner
   * to trust the folder; needs-attention: another Claude Code menu waits for
   * a choice; exited: it ended and its screen is kept; gone: no tmux session.
   */
  readonly state: SessionState;
  readonly exitCode?: number;
  /**
   * What the session is doing, from its hook record and its transcript's age
   * (src/sessions/activity.ts). Set by `list`; only "working" means it works.
   */
  readonly activity?: SessionActivity;
  /** Why Klyro ended this run (`endUnproven`), for an exited or gone session. Set by `list`. */
  readonly endedReason?: string;
}

/** A worker that was started, with what the owner should know about its secrets (src/sessions/session-secrets.ts). */
export interface StartedWorker extends SessionView {
  readonly notes: readonly string[];
}

/** What a session's screen says about its input box, right before a line is typed into it. */
type InputBoxReading =
  /** The capture failed, with tmux's own error. */
  | { readonly found: "unreadable"; readonly error: unknown }
  /** A menu or the folder-trust prompt on the screen, as the session's state. */
  | { readonly found: "menu"; readonly state: SessionState }
  | { readonly found: "menu-in-box" }
  /** `typed`: the reader holds back all the same, since it cannot tell. */
  | { readonly found: "no-box"; readonly typed: boolean; readonly turnEnded: boolean }
  | { readonly found: "typed"; readonly turnEnded: boolean }
  | { readonly found: "empty"; readonly turnEnded: boolean };

/** What holds a stop back for each reading of the input box. */
const BOX_HOLDS = {
  unreadable: "screen-unreadable",
  menu: "menu",
  "menu-in-box": "menu",
  "no-box": "no-input-box",
  typed: "typed-text",
  empty: undefined,
} as const satisfies Record<InputBoxReading["found"], HoldReason | undefined>;

/** Whether the screen says that the last turn ended at the usage limit or on a lost sign-in. `usageLimit` reads the session's own words too, so a reader with `endedTurn` is not asked. */
function saysTurnEnded(reader: ScreenReader, screen: string): boolean {
  const tail = lastNonBlank(screen, 15);
  return reader.endedTurn === undefined ? reader.usageLimit(tail) : reader.endedTurn(tail) !== undefined;
}

/** Why `send` types nothing when it checks the box, or undefined on an empty box. Holds neither the typed text nor tmux's error. */
function sendRefusal(name: string, box: InputBoxReading): string | undefined {
  switch (box.found) {
    case "typed":
      return `${name} has text typed in its input box that was not sent; nothing was typed. Send or clear that line in its terminal first.`;
    case "no-box":
      return `No empty input box was found on ${name}'s screen: it may hold a long text that was not sent; nothing was typed. Look at its terminal first.`;
    case "menu":
    case "menu-in-box":
      return `${name} shows a menu or prompt that waits for a choice; nothing was typed.`;
    case "unreadable":
      return `${name}'s screen could not be read; nothing was typed.`;
    case "empty":
      return undefined;
  }
}

/** What the service needs from tmux and git; tests pass fakes. */
export type TmuxHost = Pick<Tmux, "newSession" | "list" | "send" | "capture" | "kill" | "attachCommand"> & Partial<Pick<Tmux, "sendKey" | "sendNamedKey">>;
export type WorkspaceHost = Pick<Workspaces, "ensureWorktree" | "removeWorktree">;

export interface SessionServiceDeps {
  readonly tmux: TmuxHost;
  readonly workspaces: WorkspaceHost;
  readonly registry: SessionRegistry;
  readonly config: KlyroConfig;
  readonly stateDir: string;
  readonly clock: Clock;
  /** Klyro's plugin folder, passed as `--plugin-dir` when the role's runtime has `plugin` on (`runtimes.<id>.plugin`). */
  readonly pluginDir?: string;
  /** The Node binary the plugin's hooks and `klyro` shim run with. */
  readonly node?: string;
  /** Wraps the session's command so the machine does not idle-sleep while it works (caffeinate on macOS, systemd-inhibit on Linux). */
  readonly keepAwake?: (argv: readonly string[]) => string[] | Promise<string[]>;
  /**
   * With it, and `sessions.sandbox.enabled` on, each session starts with
   * Klyro's own settings file (`--settings`): deny rules for credentials, and
   * for a worker the Bash sandbox (src/sessions/sandbox.ts).
   */
  readonly sandbox?: SandboxHost;
  /** How the egress proxy's ports are looked at; default the real ones. Tests pass stubs, which bind and ask no port. */
  readonly egressPorts?: {
    readonly free: (port: number) => Promise<boolean>;
    readonly answers: (port: number) => Promise<boolean>;
  };
  /**
   * Runs once a worker is stopped, inside the sessions lock: the janitor's
   * cleanup of what the session left (its files, and its Docker resources
   * unless its worktree is kept). An error here never fails the stop.
   */
  readonly ended?: (record: SessionRecord, options: { readonly keepWorktree: boolean }) => Promise<void>;
  /**
   * With it, each session gets the owner's additions for its role, and loads
   * a generated plugin when a helper agent has a model or additions of the
   * owner's (src/roles.ts).
   */
  readonly roles?: RolesHost;
  /** The owner's environment, from which a runtime finds its transcripts and its credential files (read, never written); default none. */
  readonly env?: Env;
  /** Where a worker's secrets come from; without it no session gets any. */
  readonly secrets?: SecretSources;
  /** The owner's home folder, for a `~/` path on a session's screen and in the deny rules. */
  readonly home?: string;
  /** The screen reader and display name of the runtime a session runs on, as one pair; default `sessionScreen`. Tests pass stubs. */
  readonly screens?: (record: SessionRecord) => RuntimeScreen;
  /** The runtime configured under an id, for everything but screens; default `resolveRuntime`. Tests pass stubs. */
  readonly resolveRuntime?: (config: KlyroConfig, id: string) => KnownRuntime;
  /** Hears of a problem that stops nothing, such as a start the cost reports will not know; default standard error. */
  readonly warn?: (message: string) => void;
}

/** What a session's security policy and settings are built from. */
export type SessionSettingsDeps = Pick<SessionServiceDeps, "sandbox" | "config" | "stateDir" | "env" | "home" | "resolveRuntime">;

/** What a trust answer was given for: one session instance and its folder. */
export interface TrustPromptTarget {
  readonly folder: string;
  readonly role: "worker" | "manager";
  readonly startedAt: string;
}

export interface RolesHost {
  /** Holds `prompts/<role>.md`. */
  readonly configDir: string;
  /** The clone's dist/bin.js, which a generated plugin's hooks run. */
  readonly bin: string;
}

export interface SandboxHost {
  readonly configDir: string;
  /** Whether Claude Code's Bash sandbox can run on this machine; probed when a worker starts. */
  readonly support: () => Promise<SandboxSupport>;
}

export interface StartOptions {
  /** The first message. Without one, a short default points the session at its issue. */
  readonly prompt?: string;
  /** The track a worker's ticket belongs to, kept on its record so `klyro worker ask` knows whom to ask. */
  readonly track?: TicketRef;
  /** A worker only: `"small"` starts it on `sessions.worker.small`'s model and effort; the runner sets it from the brief. */
  readonly size?: "small";
}

export interface ListOptions {
  /** False: write no `exited.json` and record no `leftTrustAt`, as a dry run needs. */
  readonly record?: boolean;
}

/** What `resume` starts: the recorded command with its resume flags, its folder and variables, and the prompt. */
export interface ResumeStart {
  /** The runtime id the session runs on, which passes the prompt (`promptArgs`). */
  readonly runtime: string;
  /** The command before the prompt. */
  readonly argv: readonly string[];
  /** The launch record's command line, checked: what `argv` was before the resume flags. */
  readonly launchArgv: readonly string[];
  /** The launch record's settings hash, checked; `prepareSession` gets only bytes with this hash. */
  readonly settingsSha256: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly prompt: string;
  /** Set for a session that uses the egress proxy (`LaunchCurrent.egress`). */
  readonly egress?: EgressUse;
  /** Secrets the start must have; without one of them it is `prepare-failed`, with nothing written or stopped. */
  readonly needs?: readonly NeededSecret[];
}

/** Which session `restart` may stop: one still in the run of API errors that began at this time (epoch milliseconds), or one that can be interrupted (`idleHold`). */
export type RestartFrom = number | "idle";

/** Why an idle session cannot be interrupted now, in fixed words; `turn-ended`: its screen says that the turn ended at the usage limit or on a lost sign-in. */
export type IdleHold = Exclude<HoldReason, "idle-recently" | "not-stopped"> | "turn-ended";

export type ResumeOutcome =
  | { readonly kind: "started"; readonly startedAt: string }
  /** The record is gone or another run, or tmux has a session of that name: nothing started. */
  | { readonly kind: "not-gone" }
  /** The runtime no longer resolves or could not prepare the session, or its egress proxy is not usable; nothing was stopped or started and the record is as it was. */
  | { readonly kind: "prepare-failed"; readonly message: string }
  /** tmux refused; nothing started and the record is as it was. */
  | { readonly kind: "tmux-failed"; readonly message: string }
  /** It started, but its record still names the old run. */
  | { readonly kind: "record-failed"; readonly message: string }
  /** `restart` only: the session is no longer stalled on that run of failures, or no longer idle; nothing was stopped. */
  | { readonly kind: "not-stalled" }
  /** `restart` only: tmux could not end it, or a check before the kill failed; nothing started. */
  | { readonly kind: "kill-failed"; readonly message: string };

/** How long a triage session's turn must have ended before it counts as finished: time for an owner who reads its report to answer. */
export const TRIAGE_FINISHED_MS = 60 * 60_000;

/** What `stopFinishedTriage` found and did. */
export type FinishedTriageOutcome =
  /** No triage session is there, or its program has ended. */
  | { readonly kind: "none" }
  /** `recordLeft`: the session ended, but its record could not be removed; the next start replaces it. */
  | { readonly kind: "stopped"; readonly recordLeft: boolean }
  /** It is not finished, or something that would tell cannot be read: nothing was touched. */
  | { readonly kind: "held"; readonly startedAt: string; readonly reason: HoldReason }
  /** `error` is tmux's own, for the daily line alone. */
  | { readonly kind: "stop-failed"; readonly startedAt: string; readonly reason: "not-stopped"; readonly error: string };

/** How long `restart` and `stopFinishedTriage` wait for tmux to stop listing a killed session, and how often they look. */
const KILL_WAIT_MS = 5_000;
const KILL_POLL_MS = 200;
const STILL_LISTED = "tmux still lists it 5 s after the kill";

/** `sessions/<session>/exited.json`: a pane `list` saw exited, for the run that started at `startedAt`. */
export interface Exited {
  readonly at: string;
  readonly startedAt: string;
  readonly exitCode?: number | undefined;
  /** Why Klyro ended it itself (`endUnproven`); unset for a session that ended in any other way. */
  readonly reason?: string | undefined;
}

const exitedSchema = z.object({ at: z.string(), startedAt: z.string(), exitCode: z.number().int().optional(), reason: z.string().optional() });

export function exitedFile(stateDir: string, session: string): string {
  return join(sessionDir(stateDir, session), "exited.json");
}

/** Why Klyro ended this run of the session itself, or undefined when it did not. */
export async function endedReason(stateDir: string, record: Pick<SessionRecord, "name" | "startedAt">): Promise<string | undefined> {
  // A name that is no folder's (an entry another tool wrote) has no such file.
  if (!SAFE_NAME.test(record.name)) return undefined;
  const exited = await readExited(exitedFile(stateDir, record.name));
  return exited?.startedAt === record.startedAt ? exited.reason : undefined;
}

/** The `exited.json` at `file`, or undefined when there is none or it does not parse. */
export async function readExited(file: string): Promise<Exited | undefined> {
  try {
    const parsed = exitedSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface StopOptions {
  /** Keep the worker's worktree, so a later start picks up where it left off. */
  readonly keepWorktree?: boolean;
  /** Remove the worktree even with changes that are not committed. They are lost. */
  readonly force?: boolean;
}

/** Starts, lists, messages and stops Klyro's `claude` sessions under tmux. */
export class SessionService {
  constructor(private readonly deps: SessionServiceDeps) {}

  /** The screen reader and name of the runtime a session runs on, whatever its role is bound to now, from one source so the two never disagree. */
  private runtimeScreenOf(record: SessionRecord): RuntimeScreen {
    return (this.deps.screens ?? sessionScreen)(record);
  }

  /** The screen reader for a session. */
  private screenOf(record: SessionRecord): ScreenReader {
    return this.runtimeScreenOf(record).reader;
  }

  /** The name owner texts give the runtime a session runs on, such as `Claude Code`. */
  private displayNameOf(record: SessionRecord): string {
    return this.runtimeScreenOf(record).runtimeName;
  }

  /** The transcripts of the runtime a session runs on, whatever its role is bound to now. */
  private transcriptsOf(record: SessionRecord): TranscriptSource {
    return sessionTranscripts(record, this.deps.env ?? {}, this.deps.home ?? homedir());
  }

  /**
   * tmux reserves `.` and `:` in targets, so names keep to a plain set. The
   * readable part can be the same for two issues (`a-b/c#1`, `a/b-c#1`), so
   * a short hash of the issue keeps each name to one issue.
   */
  static nameFor(role: StartedRole, ref: TicketRef): string {
    const key = ticketIdentity(ref);
    const slug = ticketPathSegments(ref).join("-").toLowerCase().replace(/[^a-z0-9_-]/g, "-");
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 6);
    return `klyro-${role}-${slug}-${hash}`;
  }

  /** One start or stop at a time across every klyro process. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(join(this.deps.stateDir, "sessions.lock"), { clock: this.deps.clock }, fn);
  }

  /** Starts the worker for a ticket in the ticket's own worktree. Its secrets are looked up before the lock, since their store can keep it waiting. */
  async startWorker(ref: TicketRef, options: StartOptions = {}): Promise<StartedWorker> {
    const found = await this.secretsAtStart(ref, options);
    return this.locked(() => this.startWorkerLocked(ref, options, found));
  }

  private async secretsAtStart(ticket: TicketRef, { track, size }: StartOptions): Promise<SecretsLookup> {
    const { deps } = this;
    // Asked before anything is probed: a session that cannot use the proxy starts as if there were no secrets.
    if (deps.secrets === undefined || track === undefined || !deps.config.sessions.network.egressProxy) return NO_SECRETS;
    const runtime = this.runtimeOf(roleRuntime(deps.config, "worker", size));
    if (runtime.security.egressProxy !== true) return NO_SECRETS;
    const hosts = egressHosts(deps, await sessionSecurityPolicy(deps, "worker", runtime), runtime);
    return hosts === undefined ? NO_SECRETS : lookUpSecrets(deps.secrets, { track, ticket, hosts, env: deps.env ?? {} });
  }

  private async startWorkerLocked(ref: TicketRef, options: StartOptions, found: SecretsLookup): Promise<StartedWorker> {
    const name = SessionService.nameFor("worker", ref);
    await this.refuseIfRunning(name);
    const limit = this.deps.config.maxWorkingSessions;
    const { taken, asleep } = workerSlots(liveWorkers(await this.list()), limit, this.deps.clock.now());
    if (taken >= limit) {
      throw new SessionError(
        `${taken} workers are running, the most maxWorkingSessions allows (${limit})${asleepClause(asleep)}; stop one or raise the limit`,
      );
    }
    const runtime = this.runtimeOf(roleRuntime(this.deps.config, "worker", options.size));
    // Before the worktree: a worker refused for its runtime or a missing sandbox leaves nothing behind.
    const settings = await writeSessionSettings(this.deps, name, "worker", runtime, found);
    const rest = () => this.startInWorktree(ref, options, name, runtime, settings);
    const started = await (settings.egress ? orDropEgressFile(this.deps, name, rest) : rest());
    return { ...started, notes: settings.notes };
  }

  private async startInWorktree(ref: TicketRef, options: StartOptions, name: string, runtime: KnownRuntime, settings: WrittenSettings): Promise<SessionView> {
    const worktree = await this.deps.workspaces.ensureWorktree(ref);
    const prompt = options.prompt ?? workerPrompt(formatTicketRef(ref), worktree.branch, runtime);
    return this.launch({
      name,
      role: "worker",
      ref: formatTicketRef(ref),
      cwd: worktree.path,
      worktree,
      prompt,
      runtime,
      settings,
      ...(options.track !== undefined ? { track: formatTicketRef(options.track) } : {}),
      ...(options.size !== undefined ? { size: options.size } : {}),
    });
  }

  /** Starts the manager for a track, in its own folder under the state directory. */
  startManager(ref: TicketRef, options: StartOptions = {}): Promise<SessionView> {
    return this.locked(() => this.startManagerLocked(ref, options));
  }

  private async startManagerLocked(ref: TicketRef, options: StartOptions): Promise<SessionView> {
    const name = SessionService.nameFor("manager", ref);
    await this.refuseIfRunning(name);
    const cwd = join(this.deps.stateDir, "managers", ...ticketPathSegments(ref));
    await ensurePrivateDir(cwd);
    const prompt =
      options.prompt ??
      `You are the Klyro manager for the track ${formatTicketRef(ref)}. Load the klyro:manager skill and follow it.`;
    return this.launch({ name, role: "manager", ref: formatTicketRef(ref), cwd, prompt });
  }

  /** Starts the daily friction triage, in its own folder under the state directory. */
  startTriage(prompt: string): Promise<SessionView> {
    return this.locked(async () => {
      const name = TRIAGE_SESSION;
      await this.refuseIfRunning(name);
      const cwd = join(this.deps.stateDir, "triage");
      await ensurePrivateDir(cwd);
      return this.launch({ name, role: "triage", ref: "friction", cwd, prompt });
    });
  }

  /**
   * Every session Klyro started, with what tmux says about it. It records what
   * it sees: `leftTrustAt` for a session past the trust prompt, and
   * `exited.json` for an exited pane, so a restore after a reboot knows the
   * session had ended. With `record: false` it records neither (a dry run).
   */
  async list(options: ListOptions = {}): Promise<SessionView[]> {
    const record = options.record !== false;
    const [records, live] = await Promise.all([this.deps.registry.list(), this.deps.tmux.list()]);
    const byName = new Map(live.map((s) => [s.name, s]));
    const views = await Promise.all(records.map(async (r) => this.withEndedReason(await this.withScreen(view(r, byName.get(r.name)), record))));
    if (record) await Promise.all(views.filter((v) => v.state === "exited").map((v) => this.recordExited(v)));
    return views;
  }

  private async withEndedReason(v: SessionView): Promise<SessionView> {
    if (v.state !== "exited" && v.state !== "gone") return v;
    const reason = await endedReason(this.deps.stateDir, v.record);
    return reason === undefined ? v : { ...v, endedReason: reason };
  }

  /** Refuses to type into a session whose canary has not passed: it must get nothing before its hooks are proven. */
  private async refuseUnproven({ name, startedAt }: SessionRecord): Promise<void> {
    if (!unproven(await readCanary(this.deps.stateDir, name), startedAt)) return;
    throw new SessionError(`${name} has not passed Klyro's check of its hooks, which comes before its task; nothing was typed. Klyro ends the session when the check does not pass.`);
  }

  /** Writes `exited.json` for an exited pane, once per run of the session. A failure is ignored. */
  private async recordExited(v: SessionView): Promise<void> {
    try {
      const file = exitedFile(this.deps.stateDir, v.record.name);
      if ((await readExited(file))?.startedAt === v.record.startedAt) return;
      const exited: Exited = {
        at: new Date(this.deps.clock.now()).toISOString(),
        startedAt: v.record.startedAt,
        ...(v.exitCode !== undefined ? { exitCode: v.exitCode } : {}),
      };
      await writeFileAtomic(file, `${JSON.stringify(exited, null, 2)}\n`);
    } catch {
      // `list` never fails for it: the pane still shows the session exited.
    }
  }

  /**
   * Reads a running session's screen once: a prompt at its bottom sets the
   * state, and whether it changed since the last look counts as a sign of life.
   * Then adds what the session is doing; anything that cannot be read counts as none.
   */
  private async withScreen(v: SessionView, recordSeen: boolean): Promise<SessionView> {
    const now = this.deps.clock.now();
    let state = v.state;
    let changedAt: number | undefined;
    let read = false;
    if (v.state === "running") {
      const screen = await this.deps.tmux.capture(v.record.name).catch(() => undefined);
      if (screen !== undefined) {
        read = true;
        const reader = this.screenOf(v.record);
        state = sessionState(reader.state(screen));
        changedAt = await screenChangedAt(this.deps.stateDir, v.record.name, screen, now, reader).catch(() => undefined);
      }
    }
    const record = await readActivity(this.deps.stateDir, v.record.name).catch(() => undefined);
    // Past the trust prompt: a live session not at the prompt that has had a turn. A blank
    // screen right after launch reads as running before the prompt is drawn, so the screen alone never counts.
    const seen = ((state === "running" && read) || state === "needs-attention" || state === "exited") && hadTurn(record, v.record.startedAt);
    const marked = seen && recordSeen ? await this.markLeftTrust(v.record) : v.record;
    const path = record?.transcriptPath;
    const transcriptAt = path === undefined ? undefined : await this.transcriptsOf(v.record).lastWorkAt(path);
    const activity = deriveActivity({
      tmux: state,
      ...(record !== undefined ? { record } : {}),
      ...(transcriptAt !== undefined ? { transcriptAt } : {}),
      ...(changedAt !== undefined ? { screenChangedAt: changedAt } : {}),
      startedAt: Date.parse(v.record.startedAt),
      now,
    });
    // A shell started before this run of the session died with the earlier run, so only this run's count.
    const since = Math.max(Date.parse(v.record.startedAt), now - BACKGROUND_SHELL_MAX_MS);
    const background =
      (activity.state === "idle" || activity.state === "waiting-manager") && path !== undefined && Number.isFinite(since)
        ? await this.transcriptsOf(v.record).backgroundShells?.(path, since).catch(() => 0)
        : undefined;
    return { ...v, record: marked, state, activity: background !== undefined && background > 0 ? { ...activity, background } : activity };
  }

  /**
   * Records, once, that a session got past the folder-trust prompt. Best-effort:
   * it never takes the sessions lock (`startWorkerLocked` lists while holding
   * it), waits at most LEFT_TRUST_WAIT_MS for the registry's own lock, and a
   * failure leaves the record as it was.
   */
  private async markLeftTrust(record: SessionRecord): Promise<SessionRecord> {
    if (record.leftTrustAt !== undefined) return record;
    const at = new Date(this.deps.clock.now()).toISOString();
    try {
      const set = await this.deps.registry.markLeftTrust(record.name, record.startedAt, at, { waitMs: LEFT_TRUST_WAIT_MS });
      return set ? { ...record, leftTrustAt: at } : record;
    } catch {
      return record;
    }
  }

  /**
   * The screen reader for the session named `nameOrRef`, or running that
   * ticket or track, from the registry alone (no tmux): that of the runtime
   * it runs on. Matched as `find` matches, and refused where `find` refuses.
   */
  async screenReaderOf(nameOrRef: string): Promise<ScreenReader> {
    const record = matchSession(await this.deps.registry.list(), (r) => r, nameOrRef);
    return this.screenOf(record);
  }

  /** Finds a session by its name, or by the ticket or track it runs. */
  async find(nameOrRef: string): Promise<SessionView> {
    return matchSession(await this.list(), (v) => v.record, nameOrRef);
  }

  /**
   * Reads the session's screen once, with styles, and says what a line typed
   * now would meet. A menu or prompt comes first, then a missing box, then a
   * typed line: a reader may call a screen with no box typed text. What is
   * typed there is never returned.
   */
  private async readInputBox(record: SessionRecord): Promise<InputBoxReading> {
    let screen: string;
    try {
      screen = await this.deps.tmux.capture(record.name, undefined, { styles: true });
    } catch (error) {
      return { found: "unreadable", error };
    }
    const reader = this.screenOf(record);
    const state = sessionState(reader.state(plainScreen(screen)));
    if (state !== "running") return { found: "menu", state };
    if (reader.boxShowsMenu(screen)) return { found: "menu-in-box" };
    const typed = reader.typedText(screen) !== undefined;
    const turnEnded = saysTurnEnded(reader, screen);
    if (!reader.boxFound(screen)) return { found: "no-box", typed, turnEnded };
    return { found: typed ? "typed" : "empty", turnEnded };
  }

  /**
   * Types a message into a running session and submits it. With `emptyBox`,
   * it first reads the screen once more and types nothing unless the input
   * box is there and empty, so the message never joins a line already typed.
   * A runtime that takes some texts as commands (`messageProblem`) gets none
   * of them, and always that check of the box.
   */
  async send(nameOrRef: string, text: string, options: { readonly emptyBox?: boolean } = {}): Promise<SessionView> {
    if (text.trim() === "") throw new SessionError("the message is empty");
    const session = await this.find(nameOrRef);
    if (session.state === "needs-trust") {
      throw new SessionError(
        `${session.record.name} waits for you to trust its folder; \`klyro session attach ${session.record.name}\` and answer ${this.displayNameOf(session.record)}'s prompt first`,
      );
    }
    if (session.state === "needs-attention") {
      throw new SessionError(
        `${session.record.name} shows a ${this.displayNameOf(session.record)} menu waiting for a choice; \`klyro session attach ${session.record.name}\` and answer it first`,
      );
    }
    if (session.state !== "running") throw new SessionError(`${session.record.name} is ${session.state}; start it again first`);
    await this.refuseUnproven(session.record);
    const reader = this.screenOf(session.record);
    const problem = reader.messageProblem?.(text);
    if (problem !== undefined) throw new SessionError(problem);
    if (options.emptyBox === true || reader.messageProblem !== undefined) {
      const box = await this.readInputBox(session.record);
      const refusal = sendRefusal(session.record.name, box);
      // tmux's own error is the cause, for whoever debugs it: the page gets the text alone.
      if (refusal !== undefined) throw new SessionError(refusal, box.found === "unreadable" ? { cause: box.error } : undefined);
    }
    await recordSent(this.deps.stateDir, session.record.name, text);
    await this.deps.tmux.send(session.record.name, text);
    return session;
  }

  /**
   * Types `/compact` into a running session that is idle or waits on its
   * manager, with an empty input box and no menu. It checks no caller:
   * `klyro session compact` and the stall watchdog do. The screen is read once,
   * right before the send; a typed line is never put in the refusal.
   */
  async compact(nameOrRef: string): Promise<SessionView> {
    const session = await this.find(nameOrRef);
    const name = session.record.name;
    if (session.state !== "running") throw new SessionError(`${name} is ${session.state}; only an idle session is compacted`);
    await this.refuseUnproven(session.record);
    const activity = session.activity?.state;
    if (activity === undefined) throw new SessionError(`${name} has no activity record; only an idle session is compacted`);
    if (activity !== "idle" && activity !== "waiting-manager") throw new SessionError(`${name} is ${activity}; only an idle session is compacted`);
    // One read decides, right before the send: the screen shown now, not the one `find` saw.
    const box = await this.readInputBox(session.record);
    if (box.found === "unreadable") throw box.error;
    if (box.found === "menu") {
      throw new SessionError(`${name} shows a ${this.displayNameOf(session.record)} menu or prompt waiting for a choice (${box.state}); nothing was typed`);
    }
    if (box.found === "menu-in-box") throw new SessionError(`${name} shows a menu in its input box; nothing was typed`);
    if (box.found === "typed" || (box.found === "no-box" && box.typed)) throw new SessionError(`${name} has text typed in its input box; nothing was typed`);
    await recordSent(this.deps.stateDir, name, "/compact");
    await this.deps.tmux.send(name, "/compact");
    return session;
  }

  /**
   * Picks option `option` of the Claude Code menu a session shows, such as a
   * tool permission prompt. It works only while the screen shows a menu that
   * lists that option (never the folder-trust prompt, which is the owner's),
   * and presses that one digit key, nothing else.
   */
  async choose(nameOrRef: string, option: number): Promise<SessionView> {
    if (!Number.isInteger(option) || option < 1 || option > 9) throw new SessionError("the option is a number from 1 to 9, as the menu shows it");
    if (this.deps.tmux.sendKey === undefined) throw new SessionError("this tmux host cannot send a key");
    const session = await this.find(nameOrRef);
    if (session.state === "exited" || session.state === "gone") throw new SessionError(`${session.record.name} is ${session.state}`);
    // One read decides, right before the key: the menu shown now, not the one `find` saw.
    const screen = await this.deps.tmux.capture(session.record.name);
    const reader = this.screenOf(session.record);
    const state = sessionState(reader.state(screen));
    if (state === "needs-trust") {
      throw new SessionError(`${session.record.name} waits for the owner to trust its folder; only the owner answers that`);
    }
    const options = state === "needs-attention" ? reader.menuOptions(screen) : [];
    if (options.length === 0) throw new SessionError(`${session.record.name} shows no menu that waits for a choice`);
    if (!options.includes(option)) {
      throw new SessionError(`${session.record.name}'s menu has no option ${option}; read it with \`klyro session peek ${session.record.name}\``);
    }
    await this.deps.tmux.sendKey(session.record.name, String(option));
    return session;
  }

  /**
   * The screen of the session named `name`, or undefined on any error. For
   * the clerk's stall watchdog: it asks tmux only, without listing sessions
   * again or touching the registry. With `styles`, the screen keeps its SGR
   * escape codes.
   */
  async readScreen(name: string, options?: { readonly styles?: boolean }): Promise<string | undefined> {
    try {
      return await this.deps.tmux.capture(name, undefined, options);
    } catch {
      return undefined;
    }
  }

  async capture(nameOrRef: string, lines?: number, options?: { readonly styles?: boolean }): Promise<string> {
    const session = await this.find(nameOrRef);
    if (session.state === "gone") throw new SessionError(`${session.record.name} has no tmux session left to read`);
    const screen = await this.deps.tmux.capture(session.record.name, lines, options);
    // Only a whole screen tells: a few lines from its bottom may miss the prompt.
    // A styled capture holds SGR codes, which can split the prompt's words.
    if (lines === undefined && this.screenOf(session.record).state(options?.styles === true ? plainScreen(screen) : screen) !== "needs-trust") {
      const activity = await readActivity(this.deps.stateDir, session.record.name).catch(() => undefined);
      if (hadTurn(activity, session.record.startedAt)) await this.markLeftTrust(session.record);
    }
    return screen;
  }

  /**
   * Checks (a) to (g): whether the session `name` shows the real folder-trust
   * prompt for exactly `expected`, with the cursor on `cursorOn`, by default
   * the option the prompt of the session's runtime starts on. The files are read first and the
   * screen last, once. Returns the failed checks; sends no key.
   */
  async trustProblems(name: string, expected: TrustPromptTarget, cursorOn?: "no" | "trust"): Promise<TrustProblem[]> {
    const problems: TrustProblem[] = [];
    const add = (check: TrustProblem["check"], text: string) => problems.push({ check, text: `(${check}) ${text}` });
    const [record, live] = await Promise.all([this.deps.registry.get(name), this.deps.tmux.list()]);
    // (a) The exact session instance, still running.
    if (record === undefined || live.find((l) => l.name === name)?.alive !== true) {
      add("a", notLive(name));
      return problems;
    }
    const other = otherStart(record, expected);
    if (other !== undefined) add("a", other);
    if (record.role !== expected.role) add("a", `${name} is a ${record.role}, not a ${expected.role}`);
    // (b) The folder is the session's own.
    const realCwd = await realpath(record.cwd).catch(() => undefined);
    if (realCwd === undefined) add("b", `${name}'s folder ${record.cwd} cannot be resolved`);
    else if (expected.folder !== record.cwd && expected.folder !== realCwd) add("b", `${expected.folder} is not ${name}'s folder`);
    const { reader, kind } = this.runtimeScreenOf(record);
    const cursor = cursorOn ?? reader.trust.startsOn;
    // The names of its clone the prompt may show, the real one last. Claude Code's prompt names no clone, so none is looked at there.
    const clones: Array<string | undefined> = [];
    if (record.worktree !== undefined && kind !== "claude-code") {
      const { repoDir } = record.worktree;
      const realClone = await realpath(repoDir).catch(() => undefined);
      if (realClone === undefined) add("b", `${name}'s clone ${repoDir} cannot be resolved`);
      clones.push(repoDir);
      if (realClone !== undefined && realClone !== repoDir) clones.push(realClone);
    } else clones.push(undefined);
    // (e) The session never got past the prompt: one that had a turn can only show a look-alike.
    for (const text of await this.pastTrustSigns(record, realCwd)) add("e", text);
    // The screen last, so nothing is awaited after it.
    const screen = await this.deps.tmux.capture(name).catch(() => undefined);
    if (screen === undefined) {
      add("c", `${name}'s screen cannot be read`);
      return problems;
    }
    if (reader.state(screen) !== "needs-trust") add("c", `${name} does not show the folder-trust prompt`);
    const read = clones.map((clone) => reader.trust.read(screen, expected.folder, this.deps.home ?? homedir(), cursor, clone));
    return read.some((found) => found.length === 0) ? problems : [...problems, ...(read.at(-1) ?? [])];
  }

  /**
   * Answers the folder-trust prompt of `name` with its trust option (Claude
   * Code's "Yes, I trust this folder"): once every check passes with the
   * cursor on the no option, it presses the session's runtime's `trust.keys.toTrust`
   * (`Down` on Claude Code), waits until a capture passes every check with the
   * cursor on the trust option, and presses `trust.keys.confirm` (`Enter`)
   * straight after it. On a runtime whose cursor starts on the trust option
   * (Codex CLI) it checks once and presses only the confirm key. With no
   * record of that start it presses nothing. The only code that answers
   * the trust prompt; the clerk calls it on the owner's signed trust answer
   * (src/pipeline/trust.ts).
   */
  async answerTrust(name: string, expected: TrustPromptTarget): Promise<void> {
    const tmux = this.deps.tmux;
    if (tmux.sendNamedKey === undefined) throw new SessionError("this tmux host cannot send a named key");
    const sendNamedKey = tmux.sendNamedKey.bind(tmux);
    if (!SAFE_NAME.test(name)) throw new SessionError(`"${name}" is not a Klyro session name`);
    const clock = this.deps.clock;
    try {
      await withLock(join(this.deps.stateDir, `trust-${name}.lock`), { clock, waitMs: 0 }, async () => {
        const record = await this.deps.registry.get(name);
        const other = record === undefined ? notLive(name) : otherStart(record, expected);
        if (record === undefined || other !== undefined) throw new SessionError(`${name}'s folder-trust prompt is not answered: (a) ${other}`);
        const trust = this.screenOf(record).trust;
        const before = await this.trustProblems(name, expected, trust.startsOn);
        if (before.length > 0) throw new SessionError(`${name}'s folder-trust prompt is not answered: ${before.map((p) => p.text).join("; ")}`);
        if (trust.startsOn === "trust") {
          // No await between the passing capture and the key.
          try {
            await sendNamedKey(name, trust.keys.confirm);
          } catch (error) {
            throw new TrustKeySentError(`${name}'s folder-trust prompt may still be open: ${(error as Error).message}; ${KEY_MAY_BE_SENT}`, { cause: error });
          }
          return;
        }
        await sendNamedKey(name, trust.keys.toTrust);
        const deadline = clock.now() + TRUST_POLL_MS;
        let first = true;
        for (;;) {
          if (!first) {
            if (clock.now() + TRUST_POLL_EVERY_MS > deadline) {
              throw new TrustKeySentError(`${name}'s folder-trust prompt is not answered: (g) the cursor did not reach "${trust.option}" in time; ${CURSOR_MOVED}`);
            }
            await clock.sleep(TRUST_POLL_EVERY_MS);
          }
          first = false;
          const after = await this.trustProblems(name, expected, "trust");
          if (after.length === 0) {
            // No await between the passing capture and Enter.
            await sendNamedKey(name, trust.keys.confirm);
            return;
          }
          if (after.length === 1 && after[0]?.cursorStillOnNo === true) continue;
          throw new TrustKeySentError(`${name}'s folder-trust prompt is not answered: ${after.map((p) => p.text).join("; ")}; ${CURSOR_MOVED}`);
        }
      });
    } catch (error) {
      if (error instanceof LockTimeoutError) throw new SessionError(`${name}'s folder-trust prompt is already being answered`);
      throw error;
    }
  }

  /** Check (e): signs that the session got past its trust prompt. */
  private async pastTrustSigns(record: SessionRecord, realCwd: string | undefined): Promise<string[]> {
    const found: string[] = [];
    if (record.leftTrustAt !== undefined) found.push(`Klyro saw ${record.name} past the trust prompt at ${record.leftTrustAt}`);
    const started = Date.parse(record.startedAt);
    const written = await this.transcriptsOf(record).writtenAfter([record.cwd, ...(realCwd !== undefined ? [realCwd] : [])], started);
    if (written) found.push(`${record.name}'s folder has a transcript written after it started`);
    // An extra signal only: the session's hooks write it, and /clear or a resume sets it back to start.
    // A record an earlier run of the same name left (only stop removes it) is not this run's turn.
    const activity = await readActivity(this.deps.stateDir, record.name).catch(() => undefined);
    if (activity !== undefined && hadTurn(activity, record.startedAt)) found.push(`${record.name} has had a turn (its last hook event is ${activity.event})`);
    return found;
  }

  /**
   * Ends a session and forgets it. A worker's worktree is removed unless
   * `keepWorktree` is set; git refuses when it has changes that are not
   * committed, and then the session is still ended but stays listed, so
   * nothing is lost and stopping again with `force` or `keepWorktree` finishes.
   */
  stop(nameOrRef: string, options: StopOptions = {}): Promise<SessionView> {
    return this.locked(() => this.stopLocked(nameOrRef, options));
  }

  private async stopLocked(nameOrRef: string, options: StopOptions): Promise<SessionView> {
    const session = await this.find(nameOrRef);
    await this.deps.tmux.kill(session.record.name);
    // Here, not with the folder below: the port and the token end also when git refuses. The janitor removes what this leaves.
    await dropEgressFile(this.deps, session.record.name);
    const { worktree } = session.record;
    if (worktree !== undefined && options.keepWorktree !== true) {
      await this.deps.workspaces.removeWorktree(worktree, options.force === true);
    }
    await this.forget(session.record);
    if (session.record.role === "worker") {
      await this.deps.ended?.(session.record, { keepWorktree: options.keepWorktree === true }).catch(() => undefined);
    }
    return session;
  }

  /**
   * Ends the run of a worker that began at `startedAt` and whose canary did
   * not pass (src/sessions/canary.ts), for the clerk. Returns the reason
   * recorded, or undefined, with nothing done, when the canary passed
   * meanwhile or the record is of another run. The canary is failed and
   * `exited.json` written first, so no restore starts it again; when either
   * cannot be written nothing is stopped, and it throws. It also throws when
   * tmux does not end the session; a later call then tries again. The
   * session's record and worktree stay.
   */
  endUnproven(name: string, startedAt: string, reason: string): Promise<string | undefined> {
    return this.locked(async () => {
      const record = await this.deps.registry.get(name);
      if (record === undefined || record.startedAt !== startedAt) return undefined;
      const prompt = workerPrompt(record.ref, record.worktree?.branch ?? "", this.runtimeOf(roleRuntime(this.deps.config, record.role)));
      const stands = await failCanary(this.deps, { session: name, startedAt, worktree: record.cwd, prompt }, reason);
      if (stands === undefined) return undefined;
      const exited: Exited = { at: new Date(this.deps.clock.now()).toISOString(), startedAt, reason: stands };
      await writeFileAtomic(exitedFile(this.deps.stateDir, name), `${JSON.stringify(exited, null, 2)}\n`);
      await this.deps.tmux.kill(name);
      if (!(await this.leftTmux(name))) throw new SessionError(STILL_LISTED);
      await dropEgressFile(this.deps, name);
      return stands;
    });
  }

  /** Removes an ended session's record and the files Klyro keeps for it, never the folder it worked in. */
  private async forget(record: SessionRecord): Promise<void> {
    await this.deps.registry.remove(record.name);
    // A later session of this name starts with no activity record.
    try {
      await rm(dirname(activityFile(this.deps.stateDir, record.name)), { recursive: true, force: true });
    } catch {
      // A leftover record is older than the next start, so it does not count.
    }
    // The files it wrote for its helpers; the janitor removes what this leaves.
    try {
      await rm(handoffDir(this.deps.stateDir, record.name), { recursive: true, force: true });
    } catch {
      // Never fails the stop: handoffDir throws on a name that has no handoff folder.
    }
  }

  /**
   * Stops the triage session when it has finished, so the next one can start.
   * The look and the stop are under one hold of the sessions lock. It touches
   * nothing while the session is at work, waits on someone, or cannot be
   * read, and keeps the record and the session's files when the stop fails,
   * so a later call finds the session again. The folder it worked in stays.
   */
  stopFinishedTriage(): Promise<FinishedTriageOutcome> {
    return this.locked(async () => {
      const session = (await this.list()).find((v) => v.record.name === TRIAGE_SESSION && v.record.role === "triage");
      if (session === undefined || session.state === "exited" || session.state === "gone") return { kind: "none" };
      const { record } = session;
      const reason = await this.triageHold(session);
      if (reason !== undefined) return { kind: "held", startedAt: record.startedAt, reason };
      const failed = (error: string) => ({ kind: "stop-failed", startedAt: record.startedAt, reason: "not-stopped", error }) as const;
      try {
        await this.deps.tmux.kill(record.name);
        if (!(await this.leftTmux(record.name))) return failed(STILL_LISTED);
      } catch (error) {
        return failed((error as Error).message);
      }
      const recordLeft = await this.forget(record).then(
        () => false,
        () => true,
      );
      return { kind: "stopped", recordLeft };
    });
  }

  /**
   * Why the triage session does not count as finished, or undefined when it
   * does. The screen is read right before the stop, and the activity once
   * more after it: a message sent since the first look leaves the input box
   * empty again, and only the activity shows its turn.
   */
  private async triageHold({ record, activity }: SessionView): Promise<HoldReason | undefined> {
    if (activity === undefined) return "activity-unreadable";
    if (activity.state !== "idle") return activity.state;
    const source = this.transcriptsOf(record);
    const look = await this.idleLongEnough(record, source);
    if (typeof look === "string") return look;
    const held = (await this.shellHold(record, source, look.transcriptPath)) ?? BOX_HOLDS[(await this.readInputBox(record)).found];
    if (held !== undefined) return held;
    const again = await this.idleLongEnough(record, source);
    return typeof again === "string" ? again : undefined;
  }

  /**
   * Whether background shells of this run are open, however old: `list` stops counting one after
   * BACKGROUND_SHELL_MAX_MS. A count that cannot be read is no count of none; a runtime without counts has no shells.
   */
  private async shellHold(record: SessionRecord, source: TranscriptSource, transcriptPath: string | undefined): Promise<"shells-unreadable" | "background-shell" | undefined> {
    if (source.openBackgroundShells === undefined) return undefined;
    const open = transcriptPath === undefined ? undefined : await source.openBackgroundShells(transcriptPath, Date.parse(record.startedAt)).catch(() => undefined);
    if (open === undefined) return "shells-unreadable";
    return open > 0 ? "background-shell" : undefined;
  }

  /**
   * Why a session that runs cannot be interrupted now without losing work, or
   * undefined when it can: its turn has ended and waits on nobody, no
   * background shell runs, and its input box is there and empty. Everything is
   * read afresh, the activity once more at the end. A turn that ended at the
   * usage limit or on a lost sign-in comes before a shell or the box.
   */
  async idleHold(record: SessionRecord): Promise<IdleHold | undefined> {
    const source = this.transcriptsOf(record);
    const look = await this.idleNow(record, source);
    if (typeof look === "string") return look;
    const shells = await this.shellHold(record, source, look.transcriptPath);
    const box = await this.readInputBox(record);
    if ("turnEnded" in box && box.turnEnded) return "turn-ended";
    const held = shells ?? BOX_HOLDS[box.found];
    if (held !== undefined) return held;
    const again = await this.idleNow(record, source);
    return typeof again === "string" ? again : undefined;
  }

  /** The transcript, where one is known, of a session whose activity, read now, is idle; or what it does instead. */
  private async idleNow(record: SessionRecord, source: TranscriptSource): Promise<Exclude<IdleHold, "turn-ended"> | { readonly transcriptPath: string | undefined }> {
    const last = await readActivity(this.deps.stateDir, record.name).catch(() => undefined);
    if (last === undefined) return "activity-unreadable";
    const { transcriptPath } = last;
    const transcriptAt = transcriptPath === undefined ? undefined : await source.lastWorkAt(transcriptPath).catch(() => undefined);
    const { state } = deriveActivity({ tmux: "running", record: last, ...(transcriptAt === undefined ? {} : { transcriptAt }), startedAt: Date.parse(record.startedAt), now: this.deps.clock.now() });
    return state === "idle" ? { transcriptPath } : state;
  }

  /** The transcript of a session whose activity, read now, has been idle for TRIAGE_FINISHED_MS, or why it does not count as that. */
  private async idleLongEnough(record: SessionRecord, source: TranscriptSource): Promise<HoldReason | { readonly transcriptPath: string }> {
    const last = await readActivity(this.deps.stateDir, record.name).catch(() => undefined);
    const transcriptPath = last?.transcriptPath;
    if (last === undefined || transcriptPath === undefined) return "activity-unreadable";
    const transcriptAt = await source.lastWorkAt(transcriptPath).catch(() => undefined);
    if (transcriptAt === undefined) return "activity-unreadable";
    const now = this.deps.clock.now();
    const { state, since } = deriveActivity({ tmux: "running", record: last, transcriptAt, startedAt: Date.parse(record.startedAt), now });
    if (state !== "idle") return state;
    // Written so that a time that is no number holds too.
    return now - since >= TRIAGE_FINISHED_MS ? { transcriptPath } : "idle-recently";
  }

  /**
   * What a restore compares a launch record with (`checkLaunchRecord`): what
   * a start of this session would use now, from the same deps. Writes
   * nothing. Throws when the owner's additions are not valid, the role's
   * runtime lacks a capability it needs, a worker's sandbox is refused, a
   * session that should use the egress proxy has no good egress file, or its
   * secrets cannot be looked up, which can take a while: call it without the
   * sessions lock.
   */
  async launchCurrent(registryRecord: SessionRecord): Promise<LaunchCurrent> {
    const deps = this.deps;
    const { config, stateDir } = deps;
    const role = registryRecord.role;
    const runtimeId = roleRuntime(config, role);
    const runtime = this.runtimeOf(runtimeId);
    const policy = await sessionSecurityPolicy(deps, role, runtime);
    const egress = await egressNow(deps, registryRecord, policy, runtime);
    const settings = runtime.security.render(egress === undefined ? policy : withEgressPort(policy, egress.port));
    const file = await readFile(settingsFile(stateDir, registryRecord.name)).catch(() => undefined);
    const shipped = deps.pluginDir;
    const plugin = shipped === undefined ? null : (await runtime.delivery.plan(() => this.deliveryInput(shipped, role, runtime))).pluginDir;
    const additions = deps.roles === undefined ? "" : checkAdditions(await readAdditions(deps.roles.configDir, role));
    const params = sessionParams(config, role);
    // A worker may have started small; a restore accepts either pair the owner set.
    const small = role === "worker" ? sessionParams(config, "worker", "small") : undefined;
    return {
      runtime: runtimeId,
      parser: runtime,
      command: runtime.command,
      options: runtime.launchOptions(),
      sessionEnv: runtimeSessionEnv(runtime, stateDir),
      sandbox: policy.sandbox !== null,
      settingsSha256: sha256(settingsBytes(settings)),
      settingsFileSha256: file === undefined ? null : sha256(file),
      shippedPluginDir: deps.pluginDir ?? null,
      pluginDir: plugin,
      node: deps.node ?? null,
      model: params.model,
      effort: params.effort,
      ...(small !== undefined ? { small } : {}),
      appendSystemPrompt: this.systemText(role, additions, plugin, runtime),
      stateDir,
      configDir: deps.roles?.configDir ?? null,
      ...(egress !== undefined ? { egress } : {}),
    };
  }

  /**
   * Starts a registered session again whose tmux session is gone, with the
   * command its restore built (src/sessions/restore.ts), under the sessions
   * lock every start and stop takes. Under the lock it checks again that the
   * record is the run the scan saw and that tmux has no session of that name;
   * otherwise it starts nothing and returns `not-gone`. A resumed session is a
   * new run: its record gets a new `startedAt`, the kind it runs on and no `leftTrustAt`, written
   * only once tmux started it. Its egress file is renewed and the runtime
   * prepares the session first; when either fails, or the runtime no longer
   * resolves, nothing was started and it returns `prepare-failed`. Throws
   * `LockTimeoutError` when the lock wait ends.
   */
  resume(name: string, startedAt: string, start: ResumeStart): Promise<ResumeOutcome> {
    return this.locked(async () => {
      const record = await this.deps.registry.get(name);
      if (record === undefined || record.startedAt !== startedAt) return { kind: "not-gone" };
      if ((await this.deps.tmux.list()).some((s) => s.name === name)) return { kind: "not-gone" };
      let runtime: KnownRuntime;
      let first: FirstPrompt;
      try {
        runtime = this.resumeRuntime(start);
        await this.renewEgress(record, start);
        await this.prepareAgain(runtime, record, start);
        first = await this.firstPromptAgain(record, start, runtime);
      } catch (error) {
        return { kind: "prepare-failed", message: (error as Error).message };
      }
      return this.startAgain(name, record, start, runtime, first);
    });
  }

  /**
   * Restarts a running session with its own conversation: one stalled on an
   * API error, for the stall watchdog (src/pipeline/watchdog.ts), or an idle
   * one whose secret the owner added (src/pipeline/secret-answers.ts). Under the
   * sessions lock it checks that the record is the run the scan saw and that
   * the activity record is still the stop-failure of the run of failures
   * starting at `from`, or for `idle` that nothing holds the session back
   * (`idleHold`), which it checks once more right before the kill. It resolves the
   * runtime, renews the session's egress file and lets the runtime prepare the session, kills the tmux
   * session, waits until tmux no longer lists it, and starts it again as
   * `resume` does. A session whose runtime does not resolve or cannot prepare
   * it, or whose egress proxy does not answer, is not killed, and returns
   * `prepare-failed`; an error in the checks or the kill returns `kill-failed`, and one after the kill
   * `tmux-failed`. It never removes the worktree, the record, the activity
   * folder or `failures.json`. Throws only from the sessions
   * lock: `LockTimeoutError` when its wait ends, or another error taking it
   * (before any kill) or releasing it (after one).
   */
  restart(name: string, startedAt: string, from: RestartFrom, start: ResumeStart): Promise<ResumeOutcome> {
    return this.locked(async () => {
      let record: SessionRecord | undefined;
      // Nothing is killed before these checks pass, so an error in them is a kill that did not happen.
      try {
        record = await this.deps.registry.get(name);
        if (record === undefined || record.startedAt !== startedAt) return { kind: "not-gone" };
        // Someone may have sent it a message since the scan, or it failed again in a new run.
        if (!(await this.mayRestart(record, from))) return { kind: "not-stalled" };
        if (!(await this.deps.tmux.list()).some((s) => s.name === name)) return { kind: "not-gone" };
      } catch (error) {
        return { kind: "kill-failed", message: (error as Error).message };
      }
      let runtime: KnownRuntime;
      let prepared: boolean;
      try {
        runtime = this.resumeRuntime(start);
        const waited = await this.renewEgress(record, start);
        prepared = (await this.prepareAgain(runtime, record, start)) || waited;
      } catch (error) {
        return { kind: "prepare-failed", message: (error as Error).message };
      }
      let first: FirstPrompt;
      try {
        // The preparation and the wait for the proxy can take a while, and the session may have gone on meanwhile.
        if (from !== "idle" && prepared && !(await this.mayRestart(record, from))) return { kind: "not-stalled" };
      } catch (error) {
        return { kind: "kill-failed", message: (error as Error).message };
      }
      // Before the kill, so that a record that cannot be written leaves the old process as it is. Until the kill that
      // process is held by the new record: its calls are refused, which is the safe side, and a turn that ends then gets the canary prompt.
      try {
        first = await this.firstPromptAgain(record, start, runtime);
      } catch (error) {
        return { kind: "prepare-failed", message: (error as Error).message };
      }
      // The old process goes on when it is not killed, so it gets its own canary back.
      const putBack = async (): Promise<void> => {
        await first.undo?.().catch((error: unknown) => this.warn(`${name}: the record of its check of the hooks could not be put back: ${(error as Error).message}`));
      };
      const notKilled = async (message: string): Promise<ResumeOutcome> => {
        await putBack();
        return { kind: "kill-failed", message };
      };
      // The last look before the kill: a turn or a typed line that began since would be lost.
      try {
        if (from === "idle" && !(await this.mayRestart(record, from))) {
          await putBack();
          return { kind: "not-stalled" };
        }
        await this.deps.tmux.kill(name);
      } catch (error) {
        return notKilled((error as Error).message);
      }
      // Killed: an error from here on is a start that did not happen, never a throw the caller would take for no kill.
      try {
        if (!(await this.leftTmux(name))) return await notKilled(STILL_LISTED);
        return await this.startAgain(name, record, start, runtime, first);
      } catch (error) {
        return { kind: "tmux-failed", message: (error as Error).message };
      }
    });
  }

  /** Waits, after a kill, until tmux no longer lists the session; false when it still does after KILL_WAIT_MS. */
  private async leftTmux(name: string): Promise<boolean> {
    const deadline = this.deps.clock.now() + KILL_WAIT_MS;
    while ((await this.deps.tmux.list()).some((s) => s.name === name)) {
      if (this.deps.clock.now() >= deadline) return false;
      await this.deps.clock.sleep(KILL_POLL_MS);
    }
    return true;
  }

  /** Whether `restart` may still stop the session. */
  private async mayRestart(record: SessionRecord, from: RestartFrom): Promise<boolean> {
    return from === "idle" ? (await this.idleHold(record)) === undefined : this.stalledOn(record.name, from);
  }

  /** Whether the session's last activity record is still the stop-failure of the run of failures that began at `runAt`. */
  private async stalledOn(name: string, runAt: number): Promise<boolean> {
    const activity = await readActivity(this.deps.stateDir, name).catch(() => undefined);
    return activity !== undefined && activity.event === "stop-failure" && Date.parse(activity.runAt ?? activity.at) === runAt;
  }

  /**
   * The runtime a restore or a restart starts on. Throws, for a config problem, with a text that names the runtime and
   * what to do, and for a kind that runs no sessions: here, while nothing was killed yet, and not once the record is written.
   */
  private resumeRuntime(start: ResumeStart): KnownRuntime {
    let runtime: KnownRuntime;
    try {
      runtime = this.runtimeOf(start.runtime);
    } catch {
      throw new SessionError(`its runtime ${start.runtime} is no longer in the config; add runtimes.${start.runtime} back, or start the session again`);
    }
    recordedKind(runtime.kind);
    return runtime;
  }

  /**
   * Lets the runtime prepare a session that starts again; false, with nothing
   * read, for a runtime without `prepareSession`. The settings file decides
   * the session's permissions, so it is read once and the bytes parsed are the
   * bytes whose hash was checked. Throws with the reason nothing may start.
   */
  private async prepareAgain(runtime: KnownRuntime, record: SessionRecord, start: ResumeStart): Promise<boolean> {
    if (runtime.prepareSession === undefined) return false;
    const bytes = await readFile(settingsFile(this.deps.stateDir, record.name)).catch(() => undefined);
    if (bytes === undefined || sha256(bytes) !== start.settingsSha256) throw new SessionError(SETTINGS_CHANGED);
    await this.prepare(runtime, { name: record.name, role: record.role, cwd: start.cwd, argv: start.launchArgv, settings: bytes.toString("utf8") });
    return true;
  }

  /**
   * Brings the egress file of a session that starts again up to date and waits
   * for its proxy; false, with nothing done, for a session without one. Throws
   * with the reason nothing may start, such as another session's secrets.
   */
  private async renewEgress({ name, role }: SessionRecord, { egress, needs = [] }: ResumeStart): Promise<boolean> {
    const { stateDir, clock } = this.deps;
    const runtimeOf = (id: string) => this.runtimeOf(id);
    if (egress === undefined) {
      if (needs.length > 0) throw new SessionError("it does not use Klyro's egress proxy, so it can get no secret");
      if (role === "worker") await refuseBesideSecrets(this.deps, name, () => onSandboxedCodex(stateDir, name, runtimeOf));
      return false;
    }
    const found = await withoutWorkersOutside(this.deps, name, egress.found, runtimeOf);
    const { secrets, notes } = found;
    refuseWithout(needs, found, egress.hosts);
    const { port } = await renewEgressFile({ stateDir, session: name, hosts: egress.hosts, secrets, clock });
    for (const note of notes) this.warn(`${name}: ${safeText(note)}`);
    if (port !== egress.port) throw new SessionError("its egress file names another port than its settings; start it again");
    await egressAnswers(this.deps, port);
    return true;
  }

  /** Calls the runtime's `prepareSession`, where it has one, and passes its warnings on. `settings` is the settings file's text. */
  private async prepare(runtime: KnownRuntime, session: { name: string; role: StartedRole; cwd: string; argv: readonly string[]; settings: string }): Promise<void> {
    if (runtime.prepareSession === undefined) return;
    const { warnings } = await runtime.prepareSession({
      argv: [...session.argv],
      role: session.role,
      cwd: session.cwd,
      settings: JSON.parse(session.settings) as Record<string, unknown>,
      stateDir: this.deps.stateDir,
      home: this.deps.home ?? homedir(),
      path: this.deps.env?.PATH,
      node: this.deps.node,
      bin: this.deps.roles?.bin,
    });
    for (const warning of warnings) this.warn(`${session.name}: ${safeText(warning)}`);
  }

  /**
   * The start time and first message of a new process, made before it: for a
   * worker on a kind that fails closed the canary prompt, with `prompt` held
   * in its record; for any other session `prompt`, once the canary an earlier
   * run of the name left is gone. Throws when that cannot be written.
   */
  private async firstPrompt(session: Pick<SessionRecord, "name" | "role">, worktree: string, prompt: string, runtime: KnownRuntime): Promise<FirstPrompt> {
    const startedAt = new Date(this.deps.clock.now()).toISOString();
    try {
      if (session.role === "worker" && failsClosed(runtime.kind)) {
        return { startedAt, ...(await holdPrompt(this.deps, { session: session.name, startedAt, worktree, prompt })) };
      }
      await dropCanary(this.deps, session.name);
      return { startedAt, prompt };
    } catch (error) {
      throw new SessionError(`the record of the check of its hooks could not be written, so nothing was started: ${(error as Error).message}`, { cause: error });
    }
  }

  /** `firstPrompt` of a session that starts again. A worker whose last check did not pass never got its task, so that is held again, not the restore's prompt. */
  private async firstPromptAgain(record: SessionRecord, start: ResumeStart, runtime: KnownRuntime): Promise<FirstPrompt> {
    // No other role is ever checked, so a record in its folder says nothing about its prompt.
    if (record.role !== "worker") return this.firstPrompt(record, start.cwd, start.prompt, runtime);
    const before = await readCanary(this.deps.stateDir, record.name);
    let { prompt } = start;
    if (before.kind === "unreadable") prompt = workerPrompt(record.ref, record.worktree?.branch ?? "", runtime);
    else if (before.kind === "ok" && before.canary.state !== "passed") prompt = before.canary.prompt;
    return this.firstPrompt(record, start.cwd, prompt, runtime);
  }

  /** The start steps `resume` and `restart` share, under the sessions lock, once tmux no longer lists the session. */
  private async startAgain(name: string, record: SessionRecord, start: ResumeStart, runtime: KnownRuntime, { startedAt, prompt }: FirstPrompt): Promise<ResumeOutcome> {
    const kind = recordedKind(runtime.kind);
    const argv = [...start.argv, ...runtime.promptArgs(prompt)];
    const command = this.deps.keepAwake !== undefined ? await this.deps.keepAwake(argv) : argv;
    // Klyro's prompt, not the owner's: it must not end away mode.
    await recordSent(this.deps.stateDir, name, prompt);
    await rm(exitedFile(this.deps.stateDir, name), { force: true });
    try {
      await this.deps.tmux.newSession({ name, cwd: start.cwd, command, env: { ...start.env } });
    } catch (error) {
      return { kind: "tmux-failed", message: (error as Error).message };
    }
    const { leftTrustAt: _left, kind: _kind, ...rest } = record;
    try {
      await this.deps.registry.put({ ...rest, startedAt, ...kind });
    } catch (error) {
      return { kind: "record-failed", message: (error as Error).message };
    }
    return { kind: "started", startedAt };
  }

  /** The runtime configured under `id`, from the service's config. Throws for an id the config does not name. */
  runtimeOf(id: string): KnownRuntime {
    return runtimeFrom(this.deps, id);
  }

  /** Why the runtime a role is bound to now may not run it, or undefined when it may (src/runtimes/capabilities.ts). */
  capabilityRefusalFor(role: StartedRole): string | undefined {
    return roleRefusal(role, this.runtimeOf(roleRuntime(this.deps.config, role)), this.deps.config);
  }

  /** Whether the sandbox of the worker's runtime can run here, and its model server on this machine works; or undefined when the service has no sandbox host. */
  async sandboxSupport(): Promise<SandboxSupport | undefined> {
    return this.deps.sandbox?.support();
  }

  /** The transcripts of the runtime a role is bound to now, or undefined when it has none. Those of a session that runs are `transcriptsOf`'s. */
  transcriptsFor(role: TranscriptRole): TranscriptSource | undefined {
    return this.runtimeOf(roleRuntime(this.deps.config, role)).transcripts?.(this.deps.env ?? {}, this.deps.home ?? homedir());
  }

  get stateDir(): string {
    return this.deps.stateDir;
  }

  attachCommand(name: string): readonly string[] {
    return this.deps.tmux.attachCommand(name);
  }

  /** The owner's additions for a session role, checked again: the file may have been edited by hand. */
  private async additions(role: StartedRole): Promise<string> {
    if (this.deps.roles === undefined) return "";
    try {
      return checkAdditions(await readAdditions(this.deps.roles.configDir, role));
    } catch (error) {
      if (!(error instanceof RoleError)) throw error;
      throw new SessionError(`the owner's additions for ${role} are not valid (${error.message}); fix them with \`klyro role prompt ${role}\``);
    }
  }

  /**
   * What a runtime's delivery reads, for the launch and the launch-record check
   * alike: the shipped helper agents, the owner's change to each, and those a
   * session of `role` does not get. It is read only when the delivery calls
   * for it. With no `roles` (no config folder) there is no helper-agent
   * change, so the delivery keeps the shipped plugin and nothing is read.
   */
  private async deliveryInput(pluginDir: string, role: StartedRole, runtime: KnownRuntime): Promise<DeliveryInput> {
    const { roles, stateDir, config } = this.deps;
    if (roles === undefined) return { pluginDir, stateDir, bin: "", agents: [], overrides: new Map(), leaveOut: this.leftOut(role, runtime) };
    const agents = await readAgents(pluginDir);
    return { pluginDir, stateDir, bin: roles.bin, agents, overrides: await agentOverrides(config, roles.configDir, agents), leaveOut: this.leftOut(role, runtime) };
  }

  /**
   * The helper agents a session of `role` runs through `klyro helper`: all the
   * read-only ones on a runtime without `helper-agents`, else those bound
   * elsewhere, and none with no `roles`, whose sessions load the shipped plugin.
   */
  private leftOut(role: StartedRole, runtime: KnownRuntime): readonly string[] {
    if (!runtime.capabilities.has("helper-agents")) return READ_ONLY_HELPERS;
    return this.deps.roles === undefined ? [] : routedHelpers(this.deps.config, role);
  }

  /**
   * `sessionSystemText` of a session that loads `plugin`. On a runtime with
   * `helper-agents`, one that loads none is told of no helpers; on another
   * runtime the session never has them as agents, so it always is.
   */
  private systemText(role: StartedRole, additions: string, plugin: string | null, runtime: KnownRuntime): string | null {
    const helperAgents = runtime.capabilities.has("helper-agents");
    return sessionSystemText(role, additions, helperAgents && plugin === null ? [] : this.leftOut(role, runtime), helperAgents);
  }

  /** The plugin folder to load, as the runtime's delivery builds it: for Claude Code, the shipped one or a generated copy with the owner's agent settings. */
  private async plugin(runtime: KnownRuntime, role: StartedRole): Promise<string | null> {
    const { pluginDir } = this.deps;
    if (pluginDir === undefined) return null;
    const inUse = (await this.deps.registry.list()).flatMap((r) => (r.plugin !== undefined ? [r.plugin] : []));
    try {
      return (await runtime.delivery.prepare(() => this.deliveryInput(pluginDir, role, runtime), { inUse, now: this.deps.clock.now() })).pluginDir;
    } catch (error) {
      if (error instanceof RoleError) throw new SessionError(error.message);
      throw error;
    }
  }

  private async refuseIfRunning(name: string): Promise<void> {
    const live = (await this.deps.tmux.list()).find((s) => s.name === name);
    if (live?.alive === true) throw new SessionError(`${name} is already running`);
    // An exited pane kept for reading would block a new session of that name.
    if (live !== undefined) await this.deps.tmux.kill(name);
  }

  private async launch(input: {
    name: string;
    role: StartedRole;
    ref: string;
    cwd: string;
    worktree?: SessionRecord["worktree"];
    prompt: string;
    track?: string;
    /** The runtime to start on, when the caller resolved it already; `settings` were written for it. */
    runtime?: KnownRuntime;
    /** Set when the caller wrote the settings already (a worker, before its worktree). */
    settings?: WrittenSettings;
    /** A worker only: start on `sessions.worker.small`'s model and effort. */
    size?: "small";
  }): Promise<SessionView> {
    const runtime = input.runtime ?? this.runtimeOf(roleRuntime(this.deps.config, input.role, input.size));
    const kind = recordedKind(runtime.kind);
    // The triage session uses the manager's model and effort for what it leaves unset.
    const role = sessionParams(this.deps.config, input.role, input.size);
    const settings = input.settings ?? await writeSessionSettings(this.deps, input.name, input.role, runtime);
    const additions = await this.additions(input.role);
    const plugin = await this.plugin(runtime, input.role);
    const launchArgv = runtime.launchArgs({
      name: input.name,
      model: role.model,
      effort: role.effort,
      settingsFile: settings.file,
      pluginDir: plugin,
      appendSystemPrompt: this.systemText(input.role, additions, plugin, runtime),
      confined: confinedRole(input.role),
    });
    const ref = input.ref;
    const env: Record<string, string> = {
      ...runtimeSessionEnv(runtime, this.deps.stateDir),
      KLYRO_SESSION: input.name,
      KLYRO_ROLE: input.role,
      KLYRO_REF: ref,
      // The folder the session started in; the guard keeps .env files outside it from the session.
      KLYRO_ROOT: input.cwd,
      ...(input.track !== undefined ? { KLYRO_TRACK: input.track } : {}),
      // A worker's `docker compose` runs as a project named for it, so the janitor can find what it made.
      ...(input.role === "worker" ? { COMPOSE_PROJECT_NAME: input.name } : {}),
      ...(this.deps.node !== undefined ? { KLYRO_NODE: this.deps.node } : {}),
      // A manager may decide without asking only on the folders it was started with (src/commands/decisions.ts).
      ...(input.role === "manager" && this.deps.roles !== undefined ? { KLYRO_CONFIG_DIR: this.deps.roles.configDir, KLYRO_STATE_DIR: this.deps.stateDir } : {}),
    };
    // Before anything is recorded: a session its runtime refuses leaves no record of a start.
    try {
      await this.prepare(runtime, { name: input.name, role: input.role, cwd: input.cwd, argv: launchArgv, settings: settings.bytes });
    } catch (error) {
      throw new SessionError((error as Error).message);
    }
    const { startedAt, prompt } = await this.firstPrompt(input, input.cwd, input.prompt, runtime);
    // The runtime ends the options first, so a prompt that starts with `-` stays a prompt.
    const argv = [...launchArgv, ...runtime.promptArgs(prompt)];
    const command = this.deps.keepAwake !== undefined ? await this.deps.keepAwake(argv) : argv;
    const record: SessionRecord = {
      name: input.name,
      role: input.role,
      ref,
      cwd: input.cwd,
      ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
      ...(input.track !== undefined ? { track: input.track } : {}),
      ...(plugin !== null && plugin !== this.deps.pluginDir ? { plugin } : {}),
      startedAt,
      ...kind,
    };
    // How it starts, kept for a later restore to check (src/sessions/launch-record.ts). A failed write starts nothing.
    // The runtime id only off the default, so a default setup's record stays readable by an older Klyro.
    const launchRecord: LaunchRecord = { version: 1, ...(runtime.id !== DEFAULT_RUNTIME_ID ? { runtime: runtime.id } : {}), argv: launchArgv, env, cwd: input.cwd, sandbox: settings.sandbox, settingsSha256: settings.sha256 };
    await writeFileAtomic(launchRecordFile(this.deps.stateDir, input.name), `${JSON.stringify(launchRecord, null, 2)}\n`);
    await this.noteRuntime(input.cwd, runtime.id);
    // Recorded first: a session that starts is never left untracked.
    await this.deps.registry.put(record);
    // The first prompt is Klyro's, not the owner's: it must not end away mode.
    await recordSent(this.deps.stateDir, input.name, prompt);
    // A new run: an earlier run's exit no longer says anything about this one.
    await rm(exitedFile(this.deps.stateDir, input.name), { force: true });
    try {
      await this.deps.tmux.newSession({
        name: input.name,
        cwd: input.cwd,
        command,
        env,
      });
    } catch (error) {
      // Forget the record only when no session of that name exists.
      const live = await this.deps.tmux.list().catch(() => []);
      if (!live.some((s) => s.name === input.name)) await this.deps.registry.remove(input.name);
      throw error;
    }
    return { record, state: "running" };
  }

  /** Notes the start's runtime for the cost reports; a failure only leaves that session's runtime unknown there. */
  private async noteRuntime(cwd: string, runtime: string): Promise<void> {
    try {
      await recordSessionRuntime(this.deps.stateDir, { at: this.deps.clock.now(), cwd, runtime });
    } catch (error) {
      this.warn(`could not note the session's runtime in ${sessionRuntimesFile(this.deps.stateDir)}, so the cost report may not know it: ${(error as Error).message}`);
    }
  }

  /** Says a problem that stops nothing. */
  private warn(message: string): void {
    warnWith(this.deps, message);
  }
}

/** What a new process of a session starts with. */
interface FirstPrompt {
  /** For the session's record and its canary alike. */
  readonly startedAt: string;
  readonly prompt: string;
  /** Set when a canary was made. */
  readonly undo?: UndoCanary;
}

/** A worker's first message, unless its caller gives another. */
function workerPrompt(ref: string, branch: string, runtime: KnownRuntime): string {
  const playbook = runtime.delivery.playbookInText === true ? "Follow the worker playbook in this session's instructions" : "Load the klyro:worker skill and follow it";
  return `You are the Klyro worker for ${ref}. ${playbook} to deliver this ticket as one pull request from branch ${branch}.`;
}

/** A running session's state from what its screen shows: a menu waits on `needs-attention`. */
function sessionState(state: ScreenState): SessionState {
  return state === "menu" ? "needs-attention" : state;
}

/** Check (a)'s text for a session that has no record or does not run. */
function notLive(name: string): string {
  return `${name} is not a live Klyro session`;
}

/** Check (a)'s text for a record of another start than the expected one, or undefined when it is that start. */
function otherStart({ name, startedAt }: SessionRecord, expected: TrustPromptTarget): string | undefined {
  return startedAt === expected.startedAt ? undefined : `${name} started at ${startedAt}, not ${expected.startedAt}: it was restarted`;
}

/**
 * Whether this run of a session had a turn: its hooks recorded an event other
 * than start, at or after the run began. A record left by an earlier run of the
 * same name (only `stop` removes it) does not count.
 */
function hadTurn(activity: { readonly event: string; readonly at: string } | undefined, startedAt: string): boolean {
  return activity !== undefined && activity.event !== "start" && Date.parse(activity.at) >= Date.parse(startedAt);
}

/** The variables Klyro sets for every session, or that a session takes from the owner's environment. */
const KLYRO_VARIABLES: ReadonlySet<string> = new Set(["PATH", "HOME", "COMPOSE_PROJECT_NAME"]);

/** A variable name tmux's `-e NAME=value` passes as it is: with a `=` in it, the name would end early and could be one of Klyro's. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The variables a runtime's sessions need (`sessionEnv`). Throws on a name that is not a variable's, or that would take over one of Klyro's. */
function runtimeSessionEnv(runtime: KnownRuntime, stateDir: string): Readonly<Record<string, string>> {
  const env = runtime.sessionEnv?.(stateDir) ?? {};
  const malformed = Object.keys(env).filter((name) => !VARIABLE_NAME.test(name));
  if (malformed.length > 0) throw new SessionError(`the runtime ${runtime.id} names ${malformed.map((name) => JSON.stringify(name)).join(", ")} for a session, which is not a variable name; this is a bug in the runtime`);
  const taken = Object.keys(env).filter((name) => name.startsWith("KLYRO_") || KLYRO_VARIABLES.has(name));
  if (taken.length > 0) throw new SessionError(`the runtime ${runtime.id} may not set ${taken.join(", ")} for a session: Klyro sets it; this is a bug in the runtime`);
  return env;
}

/** The runtime configured under `id`: the one place this file resolves one. */
function runtimeFrom(deps: SessionSettingsDeps, id: string): KnownRuntime {
  return (deps.resolveRuntime ?? resolveRuntime)(deps.config, id);
}

/**
 * Whether an entry of the state folder comes and goes: a lock, a temporary
 * file of `writeFileAtomic` or doctor's probe (src/doctor.ts). Only a regular
 * file does; a folder or a link with such a name is an entry like any other.
 */
function passing(entry: Dirent): boolean {
  return entry.isFile() && (entry.name.endsWith(".lock") || temporaryFor(entry.name) !== undefined || /^\.doctor-[0-9a-f]{8}$/.test(entry.name));
}

/**
 * The names of what stands directly below the state folder, without what
 * comes and goes, for a track author's policy: it closes each one that no list
 * names. Refuses where a rule could not: the folder cannot be read, or an entry
 * in no list is a link, whose target a rule on its name leaves open, or has a
 * character in its name that could mean something else in a rule.
 */
async function authorStateEntries(folders: { readonly stateDir: string; readonly configDir: string; readonly realPaths: Readonly<Record<string, string>> }): Promise<string[]> {
  const { stateDir } = folders;
  const entries = await readdir(stateDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (isNotFound(error)) return [];
    throw new SessionError(`no track-author starts: Klyro could not read its state folder ${stateDir} (${error.code ?? "error"}), so it cannot close what stands there`);
  });
  const kept = entries.filter((entry) => !passing(entry));
  const links = new Set(kept.filter((entry) => entry.isSymbolicLink()).map((entry) => entry.name));
  const names = kept.map((entry) => entry.name);
  for (const name of unlistedState(folders, names)) {
    const why = !/^[A-Za-z0-9._-]+$/.test(name) ? "has a name that a deny rule could misread" : links.has(name) ? "is a link, and a deny rule on it leaves its target open" : undefined;
    if (why !== undefined) throw new SessionError(`no track-author starts: "${safeText(name)}" in Klyro's state folder ${why}; move or rename it`);
  }
  return names;
}

/**
 * The security policy a session of this role gets. With the sandbox off (or
 * no sandbox host), no rules: only the role's own settings and Klyro's own
 * MCP addresses, which every session gets. A worker where the sandbox cannot
 * run is refused, unless `sessions.sandbox.whenUnavailable` is "guard-only"
 * and the runtime's deny rules hold without the sandbox (`sandboxRequired`).
 * One whose model server on this machine failed its check is refused too.
 * A track author is refused wherever it would have no sandbox, whatever the
 * settings say, and where a deny rule could not close what stands in the state
 * folder (`authorStateEntries`).
 *
 * @param runtime The runtime the session is launched on. One that may not run
 *   the role (`roleRefusal`) is refused before any other work.
 */
export async function sessionSecurityPolicy(deps: SessionSettingsDeps, role: SessionRole, runtime: KnownRuntime): Promise<SecurityPolicy> {
  const { sandbox: host, config, stateDir } = deps;
  const refusal = roleRefusal(role, runtime, config);
  if (refusal !== undefined) throw new SessionError(refusal);
  const author = role === "track-author";
  if (author && host === undefined) throw new SessionError("no track-author starts without its sandbox: this Klyro was started without a sandbox host, which says whether the machine can run one");
  const options = config.sessions.sandbox;
  const { autoCompactPercent, remoteControl } = capabilitySettings(config.sessions[role], runtime.capabilities);
  const base = { autoCompactPercent, remoteControl, ownMcpAddresses: ownMcpAddresses(config.inbox.port) };
  if (host === undefined || !options.enabled) return { role, ...base, rules: null, sandbox: null };
  const start = role === "worker" || role === "track-author" ? await sandboxAtStart(role, options, runtime, () => host.support()) : undefined;
  if (start !== undefined && "detail" in start) {
    if (start.kind === "model-server") throw new SessionError(`no worker starts on runtime ${runtime.id}: ${start.detail}`);
    if (author) throw new SessionError(`no track-author starts without its sandbox, whatever sessions.sandbox.whenUnavailable says: ${start.detail}`);
    if (start.kind === "required") throw new SessionError(`no worker starts on runtime ${runtime.id} without its sandbox, whatever sessions.sandbox.whenUnavailable says: ${start.detail}`);
    throw new SessionError(`no worker starts without the Bash sandbox: ${start.detail}; or set sessions.sandbox.whenUnavailable to "guard-only" to run workers with the guard alone`);
  }
  const sandbox = start?.kind === "on";
  // Seatbelt matches real paths: a state or config folder behind a symlink is denied by both names.
  const real = async (path: string) => {
    const resolved = await realpath(path).catch(() => path);
    return resolved !== path ? { [path]: resolved } : {};
  };
  const folders = { stateDir, configDir: host.configDir, realPaths: { ...(await real(stateDir)), ...(await real(host.configDir)) } };
  return buildSecurityPolicy({
    role,
    ...folders,
    ...(author ? { stateEntries: await authorStateEntries(folders) } : {}),
    credentialFiles: credentialFiles(stateDir, deps.env),
    sessionEnvFolders: sessionEnvFolders(stateDir, deps.home ?? homedir(), deps.env),
    sandbox,
    failIfUnavailable: sandbox,
    allowDomains: config.sessions.network.allow,
    writable: options.writable,
    ...base,
  });
}

/** The settings a session of this role gets on its runtime, without writing them. */
export async function sessionSettingsJson(
  deps: SessionSettingsDeps,
  _name: string,
  role: SessionRole,
  runtime: KnownRuntime = runtimeFrom(deps, roleRuntime(deps.config, role)),
): Promise<Record<string, unknown>> {
  return runtime.security.render(await sessionSecurityPolicy(deps, role, runtime));
}

function sha256(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The bytes a settings file holds: the one place its contents and their hash come from. */
export function settingsBytes(settings: Record<string, unknown>): string {
  return `${JSON.stringify(settings, null, 2)}\n`;
}

/** A settings file as written: its path, its bytes and their sha256, and whether it turns the Bash sandbox on. */
interface WrittenSettings {
  readonly file: string;
  readonly bytes: string;
  readonly sha256: string;
  readonly sandbox: boolean;
  /** Whether the session uses the egress proxy, so that its egress file is there. */
  readonly egress: boolean;
  /** What the owner should know about its secrets. */
  readonly notes: readonly string[];
}

/** The hosts a session with this policy reaches through the egress proxy, or undefined when it does not use it: only a sandboxed worker does, on a runtime that can. */
function egressHosts({ config }: SessionServiceDeps, policy: SecurityPolicy, runtime: KnownRuntime): readonly string[] | undefined {
  if (!config.sessions.network.egressProxy || policy.role !== "worker" || runtime.security.egressProxy !== true) return undefined;
  return policy.sandbox?.allowedHosts;
}

function withEgressPort(policy: SecurityPolicy, egressPort: number): SecurityPolicy {
  return policy.sandbox === null ? policy : { ...policy, sandbox: { ...policy.sandbox, egressPort } };
}

/** What a restore of this session needs of the egress proxy, from its file and a new lookup of its secrets, or undefined when it does not use it. Throws when the file is missing or bad, or the lookup fails. */
async function egressNow(deps: SessionServiceDeps, { name, ref, track }: SessionRecord, policy: SecurityPolicy, runtime: KnownRuntime): Promise<EgressUse | undefined> {
  const hosts = egressHosts(deps, policy, runtime);
  if (hosts === undefined) return undefined;
  const read = await readEgressFile(deps.stateDir, name);
  if (read.kind !== "ok") {
    throw new SessionError(`the egress proxy is on and this session has no usable egress file (${read.kind === "bad" ? read.reason : "missing"}); start it again`);
  }
  const { secrets, env = {} } = deps;
  const found = secrets === undefined || track === undefined ? NO_SECRETS : await lookUpSecrets(secrets, { track: parseTicketRef(track), ticket: parseTicketRef(ref), hosts, env });
  return { port: read.port, hosts, found };
}

/** Waits until the egress proxy answers on a session's port; throws with what to do when it does not. */
async function egressAnswers({ clock, stateDir, egressPorts }: SessionServiceDeps, port: number): Promise<void> {
  if (await waitForProxy({ port, clock, answers: egressPorts?.answers ?? proxyAnswers })) return;
  throw new SessionError(`Klyro's egress proxy does not answer on port ${port}; run \`klyro install\`, and see ${join(stateDir, "logs", "egress.out.log")}`);
}

function warnWith({ warn }: SessionServiceDeps, message: string): void {
  if (warn !== undefined) warn(message);
  else process.stderr.write(`${message}\n`);
}

/** Removes the egress file of a session that ended or did not start. A failure stops nothing, but is said, since the port stays open. */
async function dropEgressFile(deps: SessionServiceDeps, name: string): Promise<void> {
  await removeEgressFile(deps.stateDir, name).catch((error: unknown) => {
    warnWith(deps, `${name}: could not remove its egress file, so the egress proxy keeps its port open until the janitor removes the folder: ${(error as Error).message}`);
  });
}

/** Runs the rest of a start whose egress file is made. When it fails and tmux has no session of that name, the file goes too, and with it the port and the token. */
async function orDropEgressFile<T>(deps: SessionServiceDeps, name: string, rest: () => Promise<T>): Promise<T> {
  try {
    return await rest();
  } catch (error) {
    const live = await deps.tmux.list().catch(() => []);
    if (!live.some((s) => s.name === name)) await dropEgressFile(deps, name);
    throw error;
  }
}

/**
 * Writes the settings a session starts with. For one that uses the egress
 * proxy it first makes the egress file and waits for its port; for any other
 * it removes the egress file an earlier run left. A worker outside the proxy
 * is refused while another session has secrets, and a worker with secrets in
 * `found` gets none while one outside runs.
 */
async function writeSessionSettings(deps: SessionServiceDeps, name: string, role: StartedRole, runtime: KnownRuntime, found = NO_SECRETS): Promise<WrittenSettings> {
  // Before the policy, and with the deny rules off too: the guard and `klyro check report` read the record.
  await recordCredentialFiles(deps.stateDir, deps.env ?? {}, deps.clock);
  const policy = await sessionSecurityPolicy(deps, role, runtime);
  const write = async (rendered: SecurityPolicy, egress: boolean, notes: readonly string[] = []): Promise<WrittenSettings> => {
    const bytes = settingsBytes(runtime.security.render(rendered));
    const file = settingsFile(deps.stateDir, name);
    await ensurePrivateDir(dirname(file));
    await writeFileAtomic(file, bytes);
    return { file, bytes, sha256: sha256(bytes), sandbox: policy.sandbox !== null, egress, notes };
  };
  const hosts = egressHosts(deps, policy, runtime);
  if (hosts === undefined) {
    await removeEgressFile(deps.stateDir, name);
    // Codex's sandbox takes no local address, so a worker in it reaches no session's port.
    if (role === "worker" && !(runtime.kind === "codex" && policy.sandbox !== null)) await refuseBesideSecrets(deps, name);
    return write(policy, false);
  }
  const { stateDir, clock, egressPorts } = deps;
  const { secrets, notes } = await withoutWorkersOutside(deps, name, found, (id) => runtimeFrom(deps, id));
  const { port } = await createEgressFile({ stateDir, session: name, hosts, secrets, clock, portFree: egressPorts?.free ?? portFree }).catch((error: unknown) => {
    throw new SessionError(`no egress proxy for ${name}: ${(error as Error).message}`, { cause: error });
  });
  return orDropEgressFile(deps, name, async () => {
    await egressAnswers(deps, port);
    return write(withEgressPort(policy, port), true, notes);
  });
}

/**
 * The one item whose session is named `nameOrRef`, or runs that ticket or
 * track (triage aside); `find` and `screenReaderOf` both match through it.
 */
function matchSession<T>(items: readonly T[], recordOf: (item: T) => SessionRecord, nameOrRef: string): T {
  const byName = items.find((item) => recordOf(item).name === nameOrRef);
  if (byName !== undefined) return byName;
  let ref: TicketRef | undefined;
  try {
    ref = parseTicketRef(nameOrRef);
  } catch {
    ref = undefined;
  }
  const matches = ref === undefined ? [] : items.filter((item) => recordOf(item).role !== "triage" && sameTicket(parseTicketRef(recordOf(item).ref), ref));
  if (matches.length === 1 && matches[0] !== undefined) return matches[0];
  if (matches.length > 1) {
    throw new SessionError(`${nameOrRef} has several sessions: ${matches.map((m) => recordOf(m).name).join(", ")}; name one`);
  }
  throw new SessionError(`no Klyro session is named or runs ${nameOrRef}; \`klyro session list\` shows them`);
}

function view(record: SessionRecord, live: TmuxSession | undefined): SessionView {
  if (live === undefined) return { record, state: "gone" };
  if (live.alive) return { record, state: "running" };
  return { record, state: "exited", ...(live.exitCode !== undefined ? { exitCode: live.exitCode } : {}) };
}
