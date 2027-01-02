import { constants } from "node:fs";
import { open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { REMOTE_KEYS_NAME } from "../paths.js";
import { type Clock, DAY } from "../clock.js";
import type { CodeHostSignIn, CodeHostView } from "../codehost/sign-in-row.js";
import { publicKeyKind } from "../crypto/passkey-algorithm.js";
import { configSchema, GATE_NAMES, gateLooser, getConfigValue, GLOBAL_GATE_NAMES, type KlyroConfig, LEGACY_RUNTIME_KEYS, loadConfig, parseConfig, type RawConfig, runtimeEntries } from "../config.js";
import { SESSION_ROLES } from "../runtimes/choices.js";
import { configRuntimeOf, inboxBlindPickRuntime, type RuntimeOf, sessionRoleRuntime } from "../runtimes/catalog.js";
import { OPENCODE_DEFAULT_COMMAND } from "../runtimes/opencode/settings.js";
import type { RuntimeKind } from "../runtimes/types.js";
import type { PasskeyStore } from "../decisions/passkey.js";
import type { EnrollmentStore, RemoteKeyStore } from "../decisions/remote-keys.js";
import type { IdentityStore } from "../identity/store.js";
import { type FindingStore, isClosed, type LoggedFinding } from "../findings.js";
import type { FrictionEntry } from "../friction.js";
import type { DisconnectPlan, LinearConnection, LinearConnectionChange } from "../linear/connect.js";
import type { LinearKey, LinearKeyChange } from "../linear/key.js";
import { safeText } from "../text.js";
import { formatTicketRef, parseTicketRef, type TicketRef, ticketRepoKey } from "../refs.js";
import type { TrackRegistry } from "../tracks/registry.js";
import { ensurePrivateDir, writeFileAtomic } from "../fsutil.js";
import { type RemoteAdminDeps, removeRemotePasskey, remoteOff, remoteSetup, remoteState } from "../remote/admin.js";
import type { ChangeSource } from "../settings.js";
import { latestDigest, parseDigest } from "../memory-digest.js";
import { cleanFact, cleanShort, type Fact, lastSeen, liveRepeat, type MemoryStore, memoryRepos, newFactId, pickFacts, type RulingChecks, rulingChecks, rulingStanding, rulingsFirst, searchTerms } from "../memory.js";
import type { KeyFile, Signer } from "../decisions/passkey.js";
import { parseRepoName } from "../github/refs.js";
import { actionCommand, type CommandResult } from "./shared-actions.js";
import { reportsDir } from "../scorecard.js";
import type { TriageRun } from "../triage-cost.js";
import {
  type ActionResult,
  type ConfigField,
  type ConfigFieldType,
  type ConfigView,
  configChangeSigned,
  EXPIRED_SHOWN_DAYS,
  type FindingRow,
  type FrictionRow,
  HEALTH_COMMANDS,
  type HealthAction,
  type HealthCheck,
  type HealthView,
  type ImproveView,
  type JobsRun,
  type LinearConnectionAction,
  type LinearConnectView,
  type LinearDisconnectView,
  type LinearSeen,
  type LinearTeamsView,
  MAX_LINEAR_STOPS,
  type MemoryDigestView,
  type MemoryFactRow,
  type MemoryRepoRow,
  type MemoryRetireChallenge,
  type MemoryRulingChallenge,
  type MemoryRulingContent,
  type MemoryRulingResult,
  type MemoryView,
  type PasskeyStatus,
  type RemoteView,
  SIGNAL_ROWS,
  type SignalRow,
  STALL_FIX_ROWS,
  type StallFixRow,
} from "./shared-admin.js";
import { newestSignals, type RaisedSignal, SignalStore, signalText } from "../pipeline/signals.js";
import type { StallFix } from "../pipeline/state.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { LockTimeoutError, withLock } from "../lock.js";
import type { ReadCache } from "../tracker/tracker.js";
import { keptTicketTitles } from "../tracks/service.js";
import type { LinearKeyView } from "./shared-linear-key.js";
import { type CheckRuntimes, RuntimeChecks } from "./runtime-checks.js";
import type { RuntimesView } from "./shared-runtime-status.js";
import { findingRelated, refKey, titleText } from "./views.js";

/** The actions that run in this process and report their lines; install and uninstall run apart from it. */
export type InProcessAction = Exclude<HealthAction, "install" | "uninstall">;

export interface AdminDeps {
  readonly clock: Clock;
  readonly configFile: string;
  readonly stateDir: string;
  /** The doctor's checks, kept for a few minutes unless `refresh`. */
  readonly health: (refresh: boolean) => Promise<readonly HealthCheck[]>;
  /** The status of every configured runtime, as `klyro runtime list` reads it. */
  readonly runtimes: CheckRuntimes;
  /** Klyro's sign-in to the code host and the sessions', asked anew at each call. */
  readonly codeHost: () => Promise<CodeHostSignIn>;
  /** What each in-process action runs: the same function its `klyro` command calls. */
  readonly actions: Readonly<Record<InProcessAction, () => Promise<readonly string[]>>>;
  /**
   * Starts `klyro <args>` apart from this server, its output appended to
   * `log`: installing or removing the jobs restarts or stops the inbox job
   * this server runs in.
   */
  readonly launch: (args: readonly string[], log: string) => Promise<void>;
  readonly friction: () => Promise<readonly FrictionEntry[]>;
  /** The findings, as `klyro finding list` reads them. */
  readonly findings: Pick<FindingStore, "list">;
  /** The registered tracks, offered to promote a finding of their repo. No GitHub call. */
  readonly registry: Pick<TrackRegistry, "list">;
  /** The triage's runs and its stop rule, as `klyro scorecard` reads them. */
  readonly triage: () => Promise<{ readonly runs: readonly TriageRun[]; readonly paused: boolean; readonly idleRuns: number }>;
  readonly remote: RemoteAdminDeps;
  readonly remoteKeys: Pick<RemoteKeyStore, "list" | "remove">;
  /** Removes what a removed remote passkey leaves: the devices it signed in, the clients it approved and their app signing keys; the two stores say what remains when a step fails. */
  readonly identity: Pick<IdentityStore, "removeForCredential" | "clients" | "appKeys">;
  readonly enrollment: Pick<EnrollmentStore, "issue">;
  /** The owner's Linear API key: the service behind `klyro linear key`. */
  readonly linearKey: Pick<LinearKey, "view" | "set" | "remove">;
  /** Connects a Linear team and disconnects it: the service behind `klyro linear connect` and `disconnect`. */
  readonly linearConnection: Pick<LinearConnection, "teams" | "prepare" | "connect" | "prepareDisconnect" | "disconnect">;
  /** The registered tracks, read without the config, which `registry` needs: a broken one does not hide them. */
  readonly linearTracks: () => Promise<readonly TicketRef[]>;
  readonly passkeys: Pick<PasskeyStore, "read">;
  /** The clerk's state as clerk.json holds it, for the stall watchdog's fix log. */
  readonly clerkState: () => Promise<{ readonly stallFixes: readonly StallFix[] }>;
  /** The kept reads of the tracks, for the titles of the tickets in the fix log. No GitHub call. */
  readonly cache: Pick<ReadCache, "peek">;
  /** The repo memory `klyro recall` and `klyro forget` use. */
  readonly memory: Pick<MemoryStore, "facts" | "retire" | "rule">;
}

/** The owner-ruling methods of the signer of the page asking; over Tailscale, `rulingReady` also needs a passkey on the Mac. */
export type RulingSigner = Pick<Signer, "rulingReady" | "rulingOptions" | "verifyRuling" | "rulingRetireOptions" | "verifyRulingRetire">;

/**
 * Why the page cannot retire a fact with a ruling while a key file cannot be
 * read, for the files at fault. Registering again would read the same file and
 * fail, so it names what removes an unreadable one: `klyro passkey remove` for
 * the Mac's passkey, deleting `remote-keys.json` (without its path) for the
 * devices'. With no such file the fact is an ordinary one and retires without
 * a signature.
 */
export function rulingKeyUnreadableOnPage(id: string, files: readonly KeyFile[]): string {
  const devices =
    `delete ${REMOTE_KEYS_NAME} from Klyro's state folder in a terminal on Klyro's machine, then retire it, and enroll the devices again; rulings and answers they signed then stop counting`;
  if (!files.includes("remote-keys")) {
    return `${id} has an owner ruling and Klyro cannot read your passkey to check it; remove the passkey in a terminal with klyro passkey remove, then retire it, and register a new passkey under Passkey in Settings`;
  }
  if (!files.includes("passkey")) return `${id} has an owner ruling and Klyro cannot read your devices' passkeys to check it; ${devices}`;
  return `${id} has an owner ruling and Klyro can read neither your passkey nor your devices' passkeys to check it; remove the passkey in a terminal with klyro passkey remove, and register a new passkey under Passkey in Settings; also ${devices}`;
}

/** What the Memory page asks for: a repo, words to match and whether retired facts show. */
export interface MemoryQuery {
  readonly repo?: string;
  readonly words?: string;
  readonly all: boolean;
}

/** The longest `words` the Memory page sends. */
const MEMORY_WORDS_MAX = 200;

const JOBS_DIR = "admin";
const JOBS_FILE = "jobs.json";
const JOBS_LOG = "jobs.log";
/** A second install or uninstall waits this long after the last one started. */
const JOBS_BUSY_MS = 2 * 60_000;
const JOBS_LOCK = "jobs.lock";
const FRICTION_SHOWN = 200;
const SCORECARD_MAX = 200_000;

/**
 * What the Health and Improve pages and the admin sections of Settings read
 * and do. Every action calls the code its `klyro` command calls; this class
 * only gathers what the pages show. Signatures are checked by the server
 * before it calls a method that needs one.
 */
export class AdminService {
  private readonly runtimeChecks = new RuntimeChecks((config, force) => this.deps.runtimes(config, force));

  /** The check of the code host's sign-in that runs now. */
  private codeHostCheck: Promise<CodeHostSignIn> | undefined;

  constructor(private readonly deps: AdminDeps) {}

  /** Every configured runtime's status; reads share a check in flight. `refresh` asks each program again. */
  async runtimes(refresh: boolean): Promise<RuntimesView> {
    const { config } = await loadConfig(this.deps.configFile);
    return { runtimes: await this.runtimeChecks.read(config, refresh) };
  }

  /** The sign-in to the code host; reads share a check in flight and nothing is kept after it, so the next read shows a new sign-in. */
  async codeHost(): Promise<CodeHostView> {
    this.codeHostCheck ??= this.deps.codeHost().finally(() => {
      this.codeHostCheck = undefined;
    });
    return { signIn: await this.codeHostCheck };
  }

  async health(refresh: boolean): Promise<HealthView> {
    const checks = await this.deps.health(refresh);
    const { registered } = await this.passkey();
    return { at: new Date(this.deps.clock.now()).toISOString(), checks, passkey: registered, ...(await this.stallFixes()), ...(await this.signals()) };
  }

  /** The stall watchdog's last STALL_FIX_ROWS fixes from clerk.json, newest first, with the titles kept reads have; none, and `fixesUnread`, when the file is there and cannot be opened. */
  private async stallFixes(): Promise<Pick<HealthView, "fixes" | "fixesUnread">> {
    let fixes: readonly StallFix[];
    try {
      ({ stallFixes: fixes } = await this.deps.clerkState());
    } catch {
      return { fixes: [], fixesUnread: true };
    }
    const titleOf = this.keptTitles();
    const row = async (f: StallFix): Promise<StallFixRow> => {
      const title = await titleOf(f);
      return {
        at: new Date(f.at).toISOString(),
        session: f.session,
        track: f.track,
        ...(f.ticket !== undefined ? { ticket: f.ticket } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(f.pr !== undefined ? { pr: f.pr } : {}),
        ...(f.head !== undefined ? { head: f.head } : {}),
        cause: f.cause,
        action: f.action,
        what: f.what,
        outcome: f.outcome,
        ...(f.count !== undefined ? { count: f.count } : {}),
      };
    };
    return { fixes: await Promise.all(fixes.slice(-STALL_FIX_ROWS).reverse().map(row)) };
  }

  /** What the clerk's last run found slow, from signals.json; none, and `signalsUnread`, when the file is there and cannot be used. */
  private async signals(): Promise<Pick<HealthView, "signals" | "signalsUnread">> {
    const { signals, unread } = await new SignalStore({ stateDir: this.deps.stateDir }).read();
    const titleOf = this.keptTitles();
    const row = async (s: RaisedSignal): Promise<SignalRow> => {
      const title = await titleOf(s);
      return {
        kind: s.kind,
        ...(s.ticket !== undefined ? { ticket: s.ticket } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(s.track !== undefined ? { track: s.track } : {}),
        ...(s.pr !== undefined ? { pr: s.pr } : {}),
        ...(s.runtime !== undefined ? { runtime: s.runtime } : {}),
        count: s.count,
        since: new Date(s.since).toISOString(),
        ...(s.worseAt !== undefined ? { worseAt: new Date(s.worseAt).toISOString() } : {}),
        text: signalText(s),
      };
    };
    return { signals: await Promise.all(newestSignals(signals).slice(0, SIGNAL_ROWS).map(row)), ...(unread ? { signalsUnread: true as const } : {}) };
  }

  /** Finds a ticket's title in the kept read of its track, each track read once. A failed read costs the titles, never the checks. */
  private keptTitles(): (of: { readonly track?: string | undefined; readonly ticket?: string | undefined }) => Promise<string | undefined> {
    const kept = new Map<string, Promise<ReadonlyMap<string, string>>>();
    return async (of) => {
      const track = of.track === undefined ? undefined : refKey(of.track);
      const ticket = of.ticket === undefined ? undefined : refKey(of.ticket);
      if (track === undefined || ticket === undefined) return undefined;
      const titles = kept.get(track) ?? keptTicketTitles(this.deps.cache, parseTicketRef(track)).catch(() => new Map<string, string>());
      kept.set(track, titles);
      return titleText((await titles).get(ticket));
    };
  }

  /** Runs one Health action; a failure is reported in its lines, not thrown. */
  async run(action: HealthAction): Promise<ActionResult> {
    const command = HEALTH_COMMANDS[action];
    if (action === "install" || action === "uninstall") {
      const dir = join(this.deps.stateDir, JOBS_DIR);
      const log = join(dir, JOBS_LOG);
      const busy = (started: string): ActionResult => ({ command, ok: false, lines: [`\`${started}\` started less than ${JOBS_BUSY_MS / 60_000} minutes ago; wait for it, or read ${log}.`] });
      // The check and the record are one step under a lock, so two clicks cannot both start a run.
      let failed: ActionResult | undefined;
      try {
        failed = await withLock(join(dir, JOBS_LOCK), { clock: this.deps.clock, waitMs: 0 }, async () => {
          const last = await this.jobs();
          const since = last === undefined ? Infinity : this.deps.clock.now() - Date.parse(last.startedAt);
          if (since >= 0 && since < JOBS_BUSY_MS) return busy(last?.command ?? command);
          await ensurePrivateDir(dir);
          await writeFile(log, "", { mode: 0o600 });
          const jobs = join(dir, JOBS_FILE);
          await writeFileAtomic(jobs, `${JSON.stringify({ command, startedAt: new Date(this.deps.clock.now()).toISOString() })}\n`);
          try {
            await this.deps.launch([action], log);
          } catch (error) {
            await rm(jobs, { force: true });
            return { command, ok: false, lines: [`\`${command}\` did not start: ${(error as Error).message}`] };
          }
          return undefined;
        });
      } catch (error) {
        if (error instanceof LockTimeoutError) return busy(command);
        throw error;
      }
      if (failed !== undefined) return failed;
      const note = action === "install" ? "the page reloads once the inbox job is back" : "the inbox job stops too, so this page stops answering until you install the jobs again";
      return {
        command,
        ok: true,
        started: true,
        lines: [`Started \`${command}\`; ${note}.`, `Its output goes to ${log}. If this page does not come back, run \`klyro install\` in a terminal.`],
      };
    }
    try {
      return { command, ok: true, lines: [...(await this.deps.actions[action]())] };
    } catch (error) {
      return { command, ok: false, lines: [(error as Error).message] };
    }
  }

  /** The last `klyro install` or `uninstall` the page started, and its output. */
  async jobs(): Promise<JobsRun | undefined> {
    const dir = join(this.deps.stateDir, JOBS_DIR);
    const started = await readFile(join(dir, JOBS_FILE), "utf8").then(
      (text) => z.strictObject({ command: z.string(), startedAt: z.string() }).parse(JSON.parse(text)),
      () => undefined,
    );
    if (started === undefined) return undefined;
    const text = await readFile(join(dir, JOBS_LOG), "utf8").catch(() => "");
    return { ...started, lines: text.split("\n").filter((l) => l !== "").slice(-200) };
  }

  async improve(): Promise<ImproveView> {
    const [{ config }, entries, triage] = await Promise.all([loadConfig(this.deps.configFile), this.deps.friction(), this.deps.triage()]);
    const handledBy = new Map<string, FrictionEntry>();
    for (const e of entries) if (e.handles !== undefined) handledBy.set(e.handles, e);
    const own = entries.filter((e) => e.handles === undefined);
    const friction: FrictionRow[] = own
      .slice(-FRICTION_SHOWN)
      .reverse()
      .map((e) => {
        const h = handledBy.get(e.id);
        return {
          id: e.id,
          at: e.at,
          session: e.session,
          what: e.what,
          workaround: e.workaround,
          cause: e.cause,
          status: e.status,
          detail: e.detail,
          ...(h !== undefined ? { handled: { outcome: h.status, detail: h.detail, at: h.at, by: h.session } } : {}),
        };
      });
    const pending = own.filter((e) => e.status !== "expected" && !handledBy.has(e.id)).length;
    const scorecard = await this.newestScorecard();
    return {
      enabled: config.selfImprovement.enabled,
      friction,
      pending,
      runs: [...triage.runs].reverse().map((r) => ({
        startedAt: new Date(r.startedAt).toISOString(),
        pending: r.pending,
        handled: r.handled,
        acted: r.acted,
        ...(r.usage !== undefined ? { usage: r.usage } : {}),
      })),
      triage: { paused: triage.paused, idleRuns: triage.idleRuns, stopAfter: config.selfImprovement.triageStopAfter },
      ...(scorecard !== undefined ? { scorecard } : {}),
      ...(await this.findings()),
    };
  }

  /**
   * The newest memory digest, parsed. Reads only `reports/` and the config and
   * writes nothing; a digest that cannot be listed, opened or parsed is an
   * `error`, not a failed request.
   */
  async memoryDigest(): Promise<MemoryDigestView> {
    const { config } = await loadConfig(this.deps.configFile);
    const base = { enabled: config.memoryDigest.enabled, at: config.memoryDigest.at };
    let latest: { file: string; date: string } | undefined;
    try {
      latest = await latestDigest(this.deps.stateDir);
    } catch (error) {
      return { ...base, error: safeText(`${reportsDir(this.deps.stateDir)} could not be listed: ${errorMessage(error)}`) };
    }
    if (latest === undefined) return base;
    try {
      const repos = parseDigest(await readDigestFile(latest.file), latest.date);
      return {
        ...base,
        digest: {
          file: safeText(latest.file),
          date: latest.date,
          repos: repos.map((r) => ({ ...r, repo: safeText(r.repo), since: safeText(r.since), lines: r.lines.map(safeText) })),
        },
      };
    } catch (error) {
      return { ...base, error: safeText(`${latest.file} could not be shown: ${errorMessage(error)}`) };
    }
  }

  /**
   * One repo's facts, filtered and ordered as `klyro recall` does, and every
   * repo with a memory file. Reads through the store without its lock and
   * writes nothing, so it never counts a recall. A file or folder that cannot
   * be read is an `error`, not a failed request; a bad repo or words is a 400.
   */
  async memory(query: MemoryQuery): Promise<MemoryView> {
    let wanted: string | undefined;
    let terms: string[];
    try {
      if (query.repo !== undefined) wanted = parseRepoName(query.repo);
      const words = query.words ?? "";
      if (words.length > MEMORY_WORDS_MAX) throw new Error(`the words have ${words.length} characters; keep them to ${MEMORY_WORDS_MAX}`);
      terms = searchTerms([words]);
    } catch (error) {
      throw new InvalidRequest(safeText(errorMessage(error)));
    }
    let names: string[];
    try {
      names = await memoryRepos(this.deps.stateDir);
    } catch (error) {
      return { repos: [], facts: [], error: safeText(`${join(this.deps.stateDir, "memory")} could not be listed: ${errorMessage(error)}`) };
    }
    const factsOf = (name: string): Promise<Fact[] | Error> => this.deps.memory.facts(name).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
    const read = new Map<string, Fact[] | Error>();
    const repos: MemoryRepoRow[] = [];
    for (const name of names) {
      const facts = await factsOf(name);
      read.set(name, facts);
      if (facts instanceof Error) repos.push({ repo: safeText(name), error: safeText(facts.message) });
      else {
        const retired = facts.filter((f) => f.retired !== undefined).length;
        repos.push({ repo: safeText(name), live: facts.length - retired, retired });
      }
    }
    const repo = wanted ?? names[0];
    if (repo === undefined) return { repos, facts: [] };
    let facts = read.get(repo);
    if (facts === undefined) facts = await factsOf(repo);
    if (facts instanceof Error) return { repos, repo: safeText(repo), facts: [], error: safeText(facts.message) };
    const checks = await rulingChecks(this.deps.stateDir, repo, facts);
    return { repos, repo: safeText(repo), facts: rulingsFirst(pickFacts(facts, terms, query.all), checks.verified).map((f) => memoryFactRow(f, checks)) };
  }

  /**
   * Retires one fact for the owner, as `klyro forget` does. A live fact whose
   * owner ruling verifies needs `signed`: the time its retire challenge named
   * and the passkey's assertion over it, checked by `signer`, the asking page's
   * own. Every error is a refusal: a 409 with its own text, made safe.
   */
  async forgetFact(
    repoText: string,
    id: string,
    reason: string,
    signed: { readonly at?: string | undefined; readonly assertion?: unknown },
    signer: RulingSigner,
  ): Promise<CommandResult> {
    try {
      const repo = parseRepoName(repoText);
      const facts = await this.deps.memory.facts(repo);
      const fact = facts.find((f) => f.id === id);
      let signature;
      // The same rule `MemoryStore.retire` decides by, here to ask for the passkey or say what to do
      // in the page's words. The store decides again under the lock, and only its answer counts.
      const standing = fact === undefined ? undefined : await rulingStanding(this.deps.stateDir, repo, fact);
      if (standing?.state === "unreadable") throw new Error(rulingKeyUnreadableOnPage(id, standing.files));
      if (standing?.state === "verified") {
        // Before the missing assertion: with no key to sign with, the owner needs to hear how to get one.
        await signer.rulingReady();
        if (signed.at === undefined || signed.assertion === undefined) throw new Error("retiring an owner ruling needs your passkey");
        signature = await signer.verifyRulingRetire({ repo, id, reason: cleanShort(reason, "the reason"), at: signed.at }, signed.assertion as never);
      }
      const { fact: done, already } = await this.deps.memory.retire(repo, id, reason, "owner", signature);
      const command = actionCommand({ kind: "memory-forget", repo, id, reason });
      if (already) return { command, text: `${done.id} is already retired, since ${done.retired.at.slice(0, 10)}.` };
      return { command, text: `Retired ${done.id} for ${repo}.` };
    } catch (error) {
      throw new Refusal(safeText(errorMessage(error)));
    }
  }

  /**
   * The passkey options and exact content for retiring one owner ruling, only
   * for a live fact whose ruling verifies.
   */
  async forgetChallenge(repoText: string, id: string, reason: string, signer: RulingSigner): Promise<MemoryRetireChallenge> {
    try {
      await signer.rulingReady();
      const repo = parseRepoName(repoText);
      const clean = cleanShort(reason, "the reason");
      const facts = await this.deps.memory.facts(repo);
      const fact = facts.find((f) => f.id === id);
      const standing = fact === undefined ? undefined : await rulingStanding(this.deps.stateDir, repo, fact);
      if (standing?.state === "unreadable") throw new Error(rulingKeyUnreadableOnPage(id, standing.files));
      if (standing?.state !== "verified") {
        throw new Error(`${id} is not an owner ruling; retire it without a passkey`);
      }
      const retire = { repo, id, reason: clean, at: new Date(this.deps.clock.now()).toISOString() };
      return { options: (await signer.rulingRetireOptions(retire)) as unknown as Record<string, unknown>, retire };
    } catch (error) {
      throw new Refusal(safeText(errorMessage(error)));
    }
  }

  /**
   * The passkey options and exact content for one owner ruling: the live fact
   * the text repeats, with its own id and stored text, or a new fact id.
   */
  async rulingChallenge(repoText: string, text: string, signer: RulingSigner): Promise<MemoryRulingChallenge> {
    let repo: string;
    let clean: string;
    try {
      repo = parseRepoName(repoText);
      clean = cleanFact(text);
    } catch (error) {
      throw new InvalidRequest(safeText(errorMessage(error)));
    }
    try {
      await signer.rulingReady();
      const facts = await this.deps.memory.facts(repo);
      const known = liveRepeat(facts, clean);
      const ruling = { repo, id: known?.id ?? newFactId(facts), text: known?.text ?? clean, at: new Date(this.deps.clock.now()).toISOString() };
      return { options: (await signer.rulingOptions(ruling)) as unknown as Record<string, unknown>, ruling };
    } catch (error) {
      throw new Refusal(safeText(errorMessage(error)));
    }
  }

  /** Checks the owner's signature over exactly `content` and stores the ruling. */
  async rule(content: MemoryRulingContent, assertion: unknown, signer: RulingSigner): Promise<MemoryRulingResult> {
    try {
      await signer.rulingReady();
      const { repo, id, text, at } = content;
      const signature = await signer.verifyRuling({ repo, id, text, at }, assertion as never);
      const fact = await this.deps.memory.rule({ repo, id, text, at }, signature);
      return { id: fact.id, text: safeText(`${fact.id} is an owner ruling for ${repo}.`) };
    } catch (error) {
      throw new Refusal(safeText(errorMessage(error)));
    }
  }

  /**
   * The open findings, each with the tracks Promote offers, and how many the
   * janitor closed in the last 30 days. An unreadable
   * findings.json or tracks.json is reported, not thrown, so the rest of the
   * page still shows; findings.json's error wins when both fail.
   */
  private async findings(): Promise<Pick<ImproveView, "findings" | "findingsError" | "expired">> {
    let all: LoggedFinding[];
    try {
      all = await this.deps.findings.list({ all: true });
    } catch (error) {
      return { findings: [], findingsError: safeText(error instanceof Error ? error.message : String(error)) };
    }
    let tracks: string[] | undefined;
    let findingsError: string | undefined;
    try {
      tracks = (await this.deps.registry.list()).map((e) => formatTicketRef(e.ref));
    } catch (error) {
      findingsError = safeText(error instanceof Error ? error.message : String(error));
    }
    const findings = all.filter((f) => !isClosed(f)).map((f) => findingRow(f, tracks));
    const since = this.deps.clock.now() - EXPIRED_SHOWN_DAYS * DAY;
    const count = all.filter((f) => f.expired !== undefined && Date.parse(f.expired.at) >= since).length;
    return { findings, ...(findingsError !== undefined ? { findingsError } : {}), ...(count > 0 ? { expired: { count } } : {}) };
  }

  private async newestScorecard(): Promise<{ file: string; text: string } | undefined> {
    const dir = reportsDir(this.deps.stateDir);
    const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => /^scorecard-\d{4}-\d{2}-\d{2}\.md$/.test(n)).sort();
    const newest = names.at(-1);
    if (newest === undefined) return undefined;
    const text = await readFile(join(dir, newest), "utf8").catch(() => undefined);
    return text === undefined ? undefined : { file: join(dir, newest), text: text.slice(0, SCORECARD_MAX) };
  }

  async config(passkey: boolean): Promise<ConfigView> {
    const { config, raw } = await loadConfig(this.deps.configFile);
    return { configFile: this.deps.configFile, stateDir: this.deps.stateDir, fields: configFields(config, raw), file: JSON.stringify(raw, null, 2), passkey };
  }

  async passkey(): Promise<PasskeyStatus> {
    const key = await this.deps.passkeys.read();
    return key === undefined ? { registered: false } : { registered: true, registeredAt: key.registeredAt, ...publicKeyKind(key.publicKey) };
  }

  async remote(localUrl: string): Promise<RemoteView> {
    const [state, keys, passkey] = await Promise.all([remoteState(this.deps.remote), this.deps.remoteKeys.list(), this.passkey()]);
    return {
      enabled: state.enabled,
      login: state.login,
      localUrl,
      ...(state.origin !== undefined ? { remoteUrl: `${state.origin}/inbox` } : {}),
      ...(state.route !== undefined ? { route: state.route } : {}),
      httpsPort: state.httpsPort,
      keys: keys.map((k) => ({ id: k.id, label: k.label, origin: k.origin, registeredAt: k.registeredAt, ...publicKeyKind(k.publicKey) })),
      passkey,
      full: state.full,
    };
  }

  remoteSetup(httpsPort: number | undefined): Promise<string[]> {
    return remoteSetup(this.deps.remote, httpsPort !== undefined ? { httpsPort } : {}, "page");
  }

  remoteOff(by: ChangeSource): Promise<string[]> {
    return remoteOff(this.deps.remote, by);
  }

  /** A one-time code for one device's passkey; shown once, only its hash is kept. */
  async enroll(): Promise<{ code: string; expires: string; url: string }> {
    const state = await remoteState(this.deps.remote);
    if (!state.enabled || state.origin === undefined) throw new Refusal("remote access is off; set it up first");
    const { code, expires } = await this.deps.enrollment.issue();
    return { code, expires: new Date(expires).toISOString(), url: `${state.origin}/inbox` };
  }

  /** Whether a usable Linear API key is set, the tracker and the registered Linear tracks; never the value. */
  async linearKey(): Promise<LinearKeyView> {
    return this.deps.linearKey.view();
  }

  /** Sets the Linear API key, or removes it without a value. */
  async changeLinearKey(value: string | undefined, by: ChangeSource): Promise<LinearKeyChange> {
    return value === undefined ? this.deps.linearKey.remove(by) : this.deps.linearKey.set(value, by);
  }

  /** The teams the Linear key can read, and the repos to offer for one. */
  async linearTeams(): Promise<LinearTeamsView> {
    const { workspace, teams } = await this.deps.linearConnection.teams();
    // Only a help to pick one: what cannot be read is left out.
    const [ofTracks, ofMapping] = await Promise.all([
      this.deps.linearTracks().then((refs) => refs.map(ticketRepoKey)).catch(() => []),
      loadConfig(this.deps.configFile).then(({ config }) => config.providers.linear?.repo).catch(() => undefined),
    ]);
    return {
      workspace: safeText(workspace),
      teams: teams.map(({ id, prefix, name }) => ({ id: safeText(id), prefix: safeText(prefix), name: safeText(name) })),
      repos: [...new Set([...ofTracks, ...(ofMapping !== undefined ? [ofMapping] : [])])].sort(),
    };
  }

  /** Tests a team and a repo, and says what saving them would do. It changes nothing. */
  async planLinearConnect(team: string, repo: string): Promise<LinearConnectView> {
    const plan = await this.deps.linearConnection.prepare(team, repo);
    const { mapping, teamName, replaces, note } = plan;
    return {
      mapping: { ...mapping, workspace: safeText(mapping.workspace), prefix: safeText(mapping.prefix) },
      teamName: safeText(teamName),
      replaces,
      ...(note !== undefined ? { note } : {}),
      ...planned(plan),
    };
  }

  /** Says what disconnecting Linear would do. It changes nothing. */
  async planLinearDisconnect(): Promise<LinearDisconnectView> {
    return planned(await this.deps.linearConnection.prepareDisconnect());
  }

  /** Saves what the owner signed, once a new plan shows that it is still what they were shown. */
  async saveLinearConnection(action: LinearConnectionAction, by: ChangeSource): Promise<LinearConnectionChange> {
    const { linearConnection } = this.deps;
    if (action.id === "linear-connect") {
      const plan = await linearConnection.prepare(action.mapping.team, action.mapping.repo);
      needSame({ mapping: plan.mapping, seen: seenOf(plan) }, { mapping: action.mapping, seen: action.seen });
      return linearConnection.connect(plan, by);
    }
    const plan = await linearConnection.prepareDisconnect();
    needSame(seenOf(plan), action.seen);
    return linearConnection.disconnect(plan, by);
  }

  async removeRemoteKey(id: string): Promise<string[]> {
    const removed = await removeRemotePasskey(this.deps, id);
    if (removed === undefined) throw new Refusal(`no remote passkey matches ${id}`);
    return removed.lines;
  }
}

/** What the owner is shown of a plan and signs. */
function seenOf({ providers: { tracker, linear }, stops }: DisconnectPlan): LinearSeen {
  return { tracker, linear, stops };
}

/** What every plan answers. One the page could not save is refused here, before the owner signs it. */
function planned(plan: DisconnectPlan): LinearDisconnectView {
  if (plan.changes && plan.stops !== null && plan.stops.length > MAX_LINEAR_STOPS) {
    throw new Refusal(`This stops ${plan.stops.length} registered tracks, more than the ${MAX_LINEAR_STOPS} the page can save. Use \`klyro linear connect\` or \`klyro linear disconnect\` in a terminal. Nothing was changed.`);
  }
  return { changes: plan.changes, seen: seenOf(plan) };
}

function needSame(now: unknown, signed: unknown): void {
  if (!isDeepStrictEqual(now, signed)) throw new Refusal("The settings, the tracks or the team in Linear changed since the test. Test it again. Nothing was changed.");
}

/** One fact for the Memory page. Text a session wrote passes through `safeText`. */
function memoryFactRow(f: Fact, checks: RulingChecks): MemoryFactRow {
  const problem = checks.problems.get(f.id);
  const saved = f.seen[0] ?? lastSeen(f);
  const newest = lastSeen(f);
  return {
    id: f.id,
    text: safeText(f.text),
    savedAt: saved.at,
    savedBy: safeText(saved.by),
    lastSeenAt: newest.at,
    lastSeenBy: safeText(newest.by),
    seen: f.seen.length,
    ...(f.recalled !== undefined ? { recalled: { count: f.recalled.count, at: f.recalled.at } } : {}),
    ...(f.retired !== undefined ? { retired: { at: f.retired.at, by: safeText(f.retired.by), reason: safeText(f.retired.reason) } } : {}),
    ...(checks.verified.has(f.id) && f.ruling !== undefined ? { ruling: { at: f.ruling.at } } : {}),
    ...(problem !== undefined ? { rulingProblem: safeText(problem) } : {}),
  };
}

/** One open finding for the page; `tracks` undefined when tracks.json could not be read. Text a session wrote passes through `safeText`. */
function findingRow(f: LoggedFinding, tracks: readonly string[] | undefined): FindingRow {
  const unfinished = f.promoted !== undefined && f.promoted.at === undefined ? f.promoted : undefined;
  const ofRepo = (track: string) => {
    try {
      return ticketRepoKey(parseTicketRef(track)) === f.repo;
    } catch {
      // A track that does not parse matches no repo.
      return false;
    }
  };
  // A promotion with an issue can finish only on its own track: promote refuses any other.
  const offered = tracks === undefined || f.taken !== undefined ? [] : unfinished?.issue !== undefined ? [safeText(unfinished.track)] : tracks.filter(ofRepo);
  return {
    id: f.id,
    repo: safeText(f.repo),
    priority: f.priority,
    where: safeText(f.line === undefined ? f.file : `${f.file}:${f.line}`),
    what: safeText(f.what),
    seen: f.seen.length,
    firstSeen: f.seen[0]?.at ?? "",
    lastSeen: f.seen.at(-1)?.at ?? "",
    ...(unfinished !== undefined ? { promotion: { track: safeText(unfinished.track), ...(unfinished.issue !== undefined ? { issue: safeText(unfinished.issue) } : {}) } } : {}),
    ...(f.taken !== undefined ? { taken: { ticket: safeText(f.taken.ticket) } } : {}),
    tracks: offered,
    related: findingRelated(f.id, unfinished, f.taken?.ticket),
  };
}

type JsonSchema = {
  type?: string;
  anyOf?: JsonSchema[];
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, JsonSchema>;
  additionalProperties?: JsonSchema | boolean;
  items?: JsonSchema;
  minimum?: number;
  maximum?: number;
  default?: unknown;
};

/** Keys edited in another section, shown read-only here. */
const ELSEWHERE: Readonly<Record<string, string>> = {
  "sessions.agents": "Set each helper agent's model in the Roles section.",
  // Each runtime and each of its settings is a key of its own, so no write from a page replaces every runtime at once.
  runtimes: "Change a runtime under Safety in Settings.",
};

/**
 * Every setting in the config schema, in the schema's order and groups, with
 * the type, choices and range the schema allows: the Settings page builds its
 * rows from these. A key with no row there needs a place in WITHOUT_ROW
 * (web/src/views/settings/areas.ts).
 */
export function configFields(config: KlyroConfig, raw: RawConfig, runtimeOf: RuntimeOf = configRuntimeOf(config)): ConfigField[] {
  const root = z.toJSONSchema(configSchema, { io: "input", unrepresentable: "any" }) as JsonSchema;
  const catalog = catalogChoices(config, runtimeOf);
  const looser = new Set([...GATE_NAMES, ...GLOBAL_GATE_NAMES].filter((name) => gateLooser(name, config.gates[name])).map((name) => `gates.${name}`));
  if (config.selfImprovement.autoMerge) looser.add("selfImprovement.autoMerge");
  if (!config.selfImprovement.requireSignature) looser.add("selfImprovement.requireSignature");
  if (!config.selfImprovement.qualityGate) looser.add("selfImprovement.qualityGate");
  const fields: ConfigField[] = [];
  const walk = (schema: JsonSchema, path: readonly string[]) => {
    for (const [name, child] of Object.entries(schema.properties ?? {})) {
      const keyPath = [...path, name];
      const key = keyPath.join(".");
      // An old key is still read but never set from the page: its runtimes.claude-code key is.
      if (key === "version" || Object.hasOwn(LEGACY_RUNTIME_KEYS, key)) continue;
      const nested = child.type === "object" && child.properties !== undefined && ELSEWHERE[key] === undefined;
      if (nested) {
        walk(child, keyPath);
        continue;
      }
      const entry = field(key, keyPath, child, { value: getConfigValue(config, key), default: child.default, set: isSet(raw, keyPath) }, catalog[key]);
      fields.push(looser.has(key) ? { ...entry, looser: true } : entry);
      if (key === "runtimes") fields.push(...runtimeFields(child, config, raw));
    }
  };
  walk(root, []);
  return fields;
}

/**
 * Every configured runtime's settings, `claude-code` first, then the others in
 * the config's order: each one its entry's schema has but the `kind` and other
 * kinds' own. They lie under the `runtimes` record, so the schema walk does not
 * reach them. Each shows the value in use, whichever key sets it: its own,
 * else, for `claude-code`, the old key it replaced, else its kind's default.
 */
function runtimeFields(runtimes: JsonSchema, config: KlyroConfig, raw: RawConfig): ConfigField[] {
  const entry = typeof runtimes.additionalProperties === "object" ? (runtimes.additionalProperties.properties ?? {}) : {};
  return Object.entries(runtimeEntries(config)).flatMap(([id, used]) => {
    const defaults = kindDefaults(used.kind);
    return Object.entries(entry)
      .filter(([setting]) => setting !== "kind" && Object.hasOwn(used, setting))
      .map(([setting, schema]) => {
        const path = ["runtimes", id, setting];
        const key = path.join(".");
        const old = Object.entries(LEGACY_RUNTIME_KEYS).find(([, replacement]) => replacement === key)?.[0];
        const valueIn = (settings: object): unknown => (settings as Readonly<Record<string, unknown>>)[setting];
        return field(key, path, schema, { value: valueIn(used), default: valueIn(defaults), set: isSet(raw, path) || (old !== undefined && isSet(raw, old.split("."))) });
      });
  });
}

/** The settings of a runtime whose entry names only its kind; none for `local-pi`, which always names its server, and only the program for `opencode`, which always names its provider. */
function kindDefaults(kind: RuntimeKind): object {
  if (kind === "local-pi") return {};
  if (kind === "opencode") return { command: OPENCODE_DEFAULT_COMMAND };
  return runtimeEntries(parseConfig({ runtimes: { plain: { kind } } })).plain ?? {};
}

/**
 * The choices of the keys the schema holds as plain strings because the
 * role's runtime decides them: each effort, from that runtime's catalog, and
 * each model where the runtime takes no model outside its list.
 */
function catalogChoices(config: KlyroConfig, runtimeOf: RuntimeOf): Readonly<Record<string, readonly string[]>> {
  const catalog = (id: string) => runtimeOf(id).catalog;
  const choices: Record<string, readonly string[]> = {};
  const add = (prefix: string, id: string, keys: readonly ("model" | "effort")[]) => {
    const { models, acceptsOtherModels, effortLevels } = catalog(id);
    for (const key of keys) {
      if (key === "effort") choices[`${prefix}.effort`] = effortLevels;
      else if (!acceptsOtherModels) choices[`${prefix}.model`] = models;
    }
  };
  for (const role of SESSION_ROLES) add(`sessions.${role}`, sessionRoleRuntime(config, role), ["model", "effort"]);
  add("sessions.worker.small", sessionRoleRuntime(config, "worker"), ["model", "effort"]);
  const blind = catalog(inboxBlindPickRuntime(config));
  if (!blind.acceptsOtherModels) choices["inbox.blindPickModel"] = blind.models;
  return choices;
}

/** What a field shows: the value in use, its default (undefined when there is none), and whether the file sets it. */
interface FieldState {
  readonly value: unknown;
  readonly default: unknown;
  readonly set: boolean;
}

function field(key: string, path: readonly string[], schema: JsonSchema, state: FieldState, catalog?: readonly string[]): ConfigField {
  const options = schema.anyOf ?? [schema];
  const nullable = options.some((o) => o.type === "null");
  const main = options.find((o) => o.type !== "null") ?? schema;
  let type: ConfigFieldType;
  let choices: readonly string[] | undefined;
  if (catalog !== undefined) {
    type = "enum";
    choices = catalog;
  } else if (main.enum !== undefined) {
    type = "enum";
    choices = main.enum.map(String);
  } else if (main.type === "boolean") type = "boolean";
  else if (main.type === "integer") type = "integer";
  else if (main.type === "number") type = "number";
  else if (main.type === "string") type = "string";
  else if (main.type === "array") {
    type = "list";
    if (main.items?.enum !== undefined) choices = main.items.enum.map(String);
  } else type = "object";
  // A runtime with no effort setting has nothing to pick: the Settings and Roles pages hide that row, so here it is read-only.
  const readOnly = ELSEWHERE[key] ?? (catalog?.length === 0 && key.endsWith(".effort") ? "This role's runtime has no effort setting." : undefined);
  return {
    key,
    group: path.length === 1 ? "general" : (path[0] ?? "general"),
    type,
    nullable,
    ...(choices !== undefined ? { choices } : {}),
    ...(main.minimum !== undefined ? { min: main.minimum } : {}),
    ...(main.maximum !== undefined ? { max: main.maximum } : {}),
    value: JSON.stringify(state.value),
    // The time zone's default is the machine's own, so it is not one value to show.
    ...(state.default !== undefined && key !== "timeZone" ? { default: JSON.stringify(state.default) } : {}),
    set: state.set,
    signed: configChangeSigned(key),
    ...(readOnly !== undefined ? { readOnly } : {}),
  };
}

function isSet(raw: RawConfig, path: readonly string[]): boolean {
  let node: unknown = raw;
  for (const key of path) {
    if (typeof node !== "object" || node === null || Array.isArray(node) || !Object.hasOwn(node, key)) return false;
    node = (node as Record<string, unknown>)[key];
  }
  return true;
}

/** The most a digest file may hold: 1 MiB. */
const DIGEST_MAX_BYTES = 1_048_576;

/**
 * A digest file's text, read through one handle that refuses a symlink
 * (O_NOFOLLOW), never blocks on a FIFO (O_NONBLOCK), and must be a regular
 * file of at most 1 MiB.
 */
async function readDigestFile(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > DIGEST_MAX_BYTES) throw new Error("larger than 1 MiB");
    // Sized to the file plus one byte, never past the cap plus one: a small digest does not cost 1 MiB.
    const buffer = Buffer.alloc(Math.min(stat.size + 1, DIGEST_MAX_BYTES + 1));
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    if (read > DIGEST_MAX_BYTES) throw new Error("larger than 1 MiB");
    // The buffer is one byte past the stat size, so a byte there means the file grew while it was read.
    if (read > stat.size) throw new Error("changed while it was read");
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    await handle.close();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
